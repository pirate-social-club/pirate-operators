import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  runCurrentAuthorityCommand,
  runOwnedCommand,
  type OwnedCommandInput,
} from "../deploy/linux/backend-command.ts";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";

const binCache = new Map<string, Promise<{ executable: string; executableSha256: string }>>();
function nativeBin(path: string) {
  let entry = binCache.get(path);
  if (!entry) {
    entry = (async () => {
      const executable = await realpath(path);
      return { executable, executableSha256: hash(await readFile(executable)) };
    })();
    binCache.set(path, entry);
  }
  return entry;
}

async function createFixture(t: TestContext, name: string) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "bcfe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const control = join(root, "control");
  const outputDirectory = join(root, "output");
  await mkdir(control, { mode: 0o700 });
  await mkdir(outputDirectory, { mode: 0o700 });
  const holder = await processIdentity(process.pid);
  assert(holder);
  const lease = await acquireOperation(control, name, "fast-exit-fixture", {}, holder.pidNamespace);
  return {
    async input(
      binPath: string,
      cmdName: string,
      argv: string[] = [],
      extra: Partial<OwnedCommandInput> = {},
    ): Promise<OwnedCommandInput> {
      const { executable, executableSha256 } = await nativeBin(binPath);
      return {
        lease,
        executable,
        executableSha256,
        argv,
        environment: { HOME: process.env.HOME },
        cwd: root,
        outputDirectory,
        name: cmdName,
        seconds: 10,
        signal: new AbortController().signal,
        ...extra,
      };
    },
  };
}

function hookChildRun(
  t: TestContext,
  makeError: () => unknown,
  options: { awaitExit?: boolean } = {},
) {
  const spawnSpy = t.mock.method(childProcess, "spawn");
  const originalReadFile = fs.promises.readFile;
  let intercepted = false;
  let readFileActive = true;
  const restoreReadFile = () => {
    if (!readFileActive) return;
    readFileActive = false;
    fs.promises.readFile = originalReadFile;
    syncBuiltinESMExports();
  };
  const spawnedChild = (): ChildProcess | undefined =>
    spawnSpy.mock.calls[0]?.result as ChildProcess | undefined;

  fs.promises.readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
    const target = typeof args[0] === "string" ? args[0] : "";
    const match = /^\/proc\/([0-9]+)\/stat$/.exec(target);
    if (readFileActive && match && Number(match[1]) !== process.pid) {
      intercepted = true;
      restoreReadFile();
      if (options.awaitExit) {
        const child = spawnedChild();
        if (child && child.exitCode === null && child.signalCode === null) {
          await once(child, "exit");
        }
      }
      throw makeError();
    }
    return originalReadFile(...args);
  }) as typeof fs.promises.readFile;
  syncBuiltinESMExports();

  return {
    wasIntercepted: () => intercepted,
    child: spawnedChild,
    async cleanup() {
      restoreReadFile();
      spawnSpy.mock.restore();
      syncBuiltinESMExports();
      const child = spawnedChild();
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    },
  };
}

const errno = (code: string) => Object.assign(new Error(code), { code });

test("non-flag runOwnedCommand succeeds when /proc stat returns ENOENT after fast exit", async (t) => {
  const f = await createFixture(t, "fast-enoent");
  const hook = hookChildRun(t, () => errno("ENOENT"), { awaitExit: true });
  try {
    const result = await runOwnedCommand(await f.input("/bin/echo", "fast-ok", ["-n", "ok"]));
    assert.equal(hook.wasIntercepted(), true);
    assert.equal(result.facts.code, 0);
    assert.equal(result.facts.signal, null);
    assert.equal(result.facts.owned, null);
    assert.equal(result.facts.completedBeforeNativeObservation, true);
    assert.equal(result.facts.custodyUncertain, false);
    assert.equal(await readFile(result.stdoutPath, "utf8"), "ok");
  } finally {
    await hook.cleanup();
  }
});

test("non-flag runCurrentAuthorityCommand confirms pending terminal exit on ESRCH", async (t) => {
  const f = await createFixture(t, "fast-esrch");
  let authorityChecked = 0;
  const hook = hookChildRun(t, () => errno("ESRCH"));
  try {
    const result = await runCurrentAuthorityCommand(
      await f.input("/bin/true", "fast-auth"),
      async () => {
        authorityChecked += 1;
      },
    );
    assert.equal(hook.wasIntercepted(), true);
    assert.equal(authorityChecked, 1);
    assert.equal(result.facts.code, 0);
    assert.equal(result.facts.signal, null);
    assert.equal(result.facts.owned, null);
    assert.equal(result.facts.completedBeforeNativeObservation, true);
  } finally {
    await hook.cleanup();
  }
});

test("non-flag fast-exit race still rejects nonzero child exit code", async (t) => {
  const f = await createFixture(t, "fast-nonzero");
  const hook = hookChildRun(t, () => errno("ENOENT"), { awaitExit: true });
  try {
    await assert.rejects(
      runOwnedCommand(await f.input("/bin/false", "fast-fail")),
      /backend_command_failed_or_custody_uncertain/,
    );
    assert.equal(hook.wasIntercepted(), true);
  } finally {
    await hook.cleanup();
  }
});

test("live child with unproved /proc identity fails closed", async (t) => {
  const f = await createFixture(t, "live-fail-closed");
  const hook = hookChildRun(t, () => errno("ENOENT"));
  try {
    await assert.rejects(
      runOwnedCommand(await f.input("/bin/sleep", "live-child", ["30"])),
      /backend_live_child_identity_unproved/,
    );
    assert.equal(hook.wasIntercepted(), true);
    const child = hook.child();
    assert(child && child.exitCode === null && child.signalCode === null);
  } finally {
    await hook.cleanup();
  }
});

test("permission, key handoff, and changed-lifetime errors fail closed even after exit", async (t) => {
  const f = await createFixture(t, "strict-fail-closed");
  const key = randomBytes(32);
  const cases: Array<{
    name: string;
    error: () => unknown;
    extra?: Partial<OwnedCommandInput>;
  }> = [
    { name: "perm-denied", error: () => errno("EACCES") },
    { name: "key-handoff", error: () => errno("ENOENT"), extra: { keyMaterial: key } },
    {
      name: "lifetime-nonflag",
      error: () =>
        new assert.AssertionError({ message: "backend_process_lifetime_changed_during_observation" }),
    },
    {
      name: "lifetime-metadata",
      error: () =>
        new assert.AssertionError({ message: "backend_process_lifetime_changed_during_observation" }),
      extra: { completedMetadataChild: true },
    },
  ];
  try {
    for (const c of cases) {
      const hook = hookChildRun(t, c.error, { awaitExit: true });
      try {
        await assert.rejects(
          runOwnedCommand(await f.input("/bin/true", c.name, [], c.extra)),
          /backend_live_child_identity_unproved/,
        );
        assert.equal(hook.wasIntercepted(), true);
      } finally {
        await hook.cleanup();
      }
    }
  } finally {
    key.fill(0);
  }
});
