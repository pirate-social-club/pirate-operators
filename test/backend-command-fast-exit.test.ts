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
  options: { awaitExit?: boolean; onIntercept?: () => void } = {},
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
      options.onIntercept?.();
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

function assertUnprovedDiagnostics(
  error: unknown,
  expectedReason: string,
  expectedTerminal: boolean,
  forbidden?: string,
): boolean {
  assert(error instanceof Error);
  assert.match(error.message, /^backend_live_child_identity_unproved\b/);
  assert.match(error.message, new RegExp(`\\breason=${expectedReason}\\b`));
  assert.match(error.message, new RegExp(`\\bterminal=${expectedTerminal}\\b`));
  if (forbidden) assert(!error.message.includes(forbidden));
  return true;
}

test("completedArtifactChild confirms delayed exit beyond 250ms within remaining command deadline", async (t) => {
  const f = await createFixture(t, "artifact-delayed-exit");
  const hook = hookChildRun(t, () => errno("ENOENT"));
  try {
    const result = await runOwnedCommand(
      await f.input("/bin/sleep", "artifact-delayed-ok", ["0.45"], {
        completedArtifactChild: true,
        seconds: 5,
      }),
    );
    assert.equal(hook.wasIntercepted(), true);
    assert.equal(result.facts.code, 0);
    assert.equal(result.facts.signal, null);
    assert.equal(result.facts.owned, null);
    assert.equal(result.facts.completedBeforeNativeObservation, true);
    assert.equal(result.facts.custodyUncertain, false);
  } finally {
    await hook.cleanup();
  }
});

test("non-artifact child keeps 250ms confirmation cap with sanitized diagnostics", async (t) => {
  const f = await createFixture(t, "non-artifact-250ms-cap");
  const hook = hookChildRun(t, () => errno("ENOENT"));
  try {
    await assert.rejects(
      runOwnedCommand(await f.input("/bin/sleep", "non-artifact-delayed", ["30"], { seconds: 5 })),
      (err) => assertUnprovedDiagnostics(err, "wait_timeout", false),
    );
    assert.equal(hook.wasIntercepted(), true);
  } finally {
    await hook.cleanup();
  }
});

test("completedArtifactChild enforces monotonic command deadline timeout and responds to abort", async (t) => {
  const f = await createFixture(t, "artifact-timeout-and-abort");

  const timeoutHook = hookChildRun(t, () => errno("ENOENT"));
  const t0 = performance.now();
  try {
    await assert.rejects(
      runOwnedCommand(
        await f.input("/bin/sleep", "artifact-timeout", ["30"], {
          completedArtifactChild: true,
          seconds: 1,
        }),
      ),
      (err) => assertUnprovedDiagnostics(err, "wait_timeout", false),
    );
    assert.equal(timeoutHook.wasIntercepted(), true);
    assert(performance.now() - t0 >= 700, "timeout must wait past 250ms cap up to 1s budget");
  } finally {
    await timeoutHook.cleanup();
  }

  const abortController = new AbortController();
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  const abortHook = hookChildRun(t, () => errno("ESRCH"), {
    onIntercept: () => {
      abortTimer = setTimeout(() => abortController.abort(), 120);
    },
  });
  try {
    await assert.rejects(
      runOwnedCommand(
        await f.input("/bin/sleep", "artifact-abort", ["30"], {
          completedArtifactChild: true,
          seconds: 10,
          signal: abortController.signal,
        }),
      ),
      (err) => assertUnprovedDiagnostics(err, "cancelled", false),
    );
    assert.equal(abortHook.wasIntercepted(), true);
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    await abortHook.cleanup();
  }
});

test("completedArtifactChild keeps nonzero exit, permission, lifetime, key, and authority checks strict", async (t) => {
  const f = await createFixture(t, "artifact-strict-checks");

  const nonzeroHook = hookChildRun(t, () => errno("ENOENT"), { awaitExit: true });
  try {
    await assert.rejects(
      runOwnedCommand(
        await f.input("/bin/false", "artifact-nonzero", [], { completedArtifactChild: true }),
      ),
      /backend_command_failed_or_custody_uncertain/,
    );
    assert.equal(nonzeroHook.wasIntercepted(), true);
  } finally {
    await nonzeroHook.cleanup();
  }

  const secretToken = "SECRET_SHOULD_NOT_APPEAR_IN_DIAGNOSTICS";
  for (const c of [
    { name: "artifact-perm", error: () => Object.assign(new Error(secretToken), { code: "EACCES" }) },
    {
      name: "artifact-lifetime",
      error: () =>
        new assert.AssertionError({
          message: `backend_process_lifetime_changed_during_observation ${secretToken}`,
        }),
    },
  ]) {
    const hook = hookChildRun(t, c.error, { awaitExit: true });
    try {
      await assert.rejects(
        runOwnedCommand(await f.input("/bin/true", c.name, [], { completedArtifactChild: true })),
        (err) => assertUnprovedDiagnostics(err, "observation_error", true, secretToken),
      );
      assert.equal(hook.wasIntercepted(), true);
    } finally {
      await hook.cleanup();
    }
  }

  const key = randomBytes(32);
  try {
    await assert.rejects(
      runOwnedCommand(
        await f.input("/bin/true", "artifact-key-refused", [], {
          completedArtifactChild: true,
          keyMaterial: key,
        }),
      ),
      /artifact_completion_cannot_authorize_mutation_or_keys/,
    );
    await assert.rejects(
      runCurrentAuthorityCommand(
        await f.input("/bin/true", "artifact-auth-refused", [], { completedArtifactChild: true }),
        async () => {},
      ),
      /artifact_completion_cannot_authorize_mutation_or_keys/,
    );
  } finally {
    key.fill(0);
  }
});

test("a child reaped between UID and namespace reads needs real absence and no key", async (t) => {
  const f = await createFixture(t, "reaped-at-namespace");
  for (const scenario of ["absent", "denied", "unknown", "key"] as const) {
    const key = scenario === "key" ? randomBytes(32) : undefined;
    const input = await f.input(process.execPath, scenario, ["-e", `
      const fs = require("node:fs");
      const timer = setInterval(() => {
        if (fs.existsSync("${scenario}.go")) {
          clearInterval(timer);
          process.stdout.write("finished");
        }
      }, 10);
      setTimeout(() => process.exit(1), 10000).unref();
    `], { completedMetadataChild: true, keyMaterial: key });
    const spawn = t.mock.method(childProcess, "spawn");
    const child = () => spawn.mock.calls[0]?.result as ChildProcess | undefined;
    const lstat = fs.promises.lstat;
    let reaped = false;
    t.mock.method(fs.promises, "lstat", async (path: fs.PathLike) => {
      const result = await lstat(path);
      const current = child();
      if (current && path === "/proc/" + current.pid && !reaped) {
        const exited = once(current, "exit");
        await fs.promises.writeFile(join(input.cwd, scenario + ".go"), "");
        assert.deepEqual(await exited, [0, null]);
        reaped = true;
      }
      return result;
    });
    if (scenario === "denied" || scenario === "unknown") {
      // The kernel can report a real access denial at this boundary too.
      const deny = (path: fs.PathLike) => {
        if (path === "/proc/" + child()?.pid + "/ns/pid")
          throw Object.assign(errno(scenario === "denied" ? "EACCES" : "private-detail"), { syscall: "readlink", path });
      };
      const { readlinkSync } = fs, { readlink } = fs.promises;
      t.mock.method(fs, "readlinkSync", (path: fs.PathLike) => { deny(path); return readlinkSync(path); });
      t.mock.method(fs.promises, "readlink", async (path: fs.PathLike) => { deny(path); return readlink(path); });
    }
    syncBuiltinESMExports();
    try {
      if (scenario === "absent") {
        const result = await runOwnedCommand(input);
        assert.equal(result.facts.childPid, child()?.pid);
        assert.equal(result.facts.completedBeforeNativeObservation, true);
        assert.equal(result.facts.owned, null);
        assert.equal(result.facts.custodyUncertain, false);
        assert.deepEqual(result.facts.descendants, []);
        assert.equal(await readFile(result.stdoutPath, "utf8"), "finished");
      } else {
        const reason = scenario === "key" ? "key_material_disallowed" : "observation_error";
        await assert.rejects(runOwnedCommand(input), (error) => {
          assert(error instanceof Error);
          if (scenario === "key") assert.doesNotMatch(error.message, /errno=/);
          else {
            const expected = scenario === "denied" ? "EACCES" : "unknown";
            assert.match(error.message, new RegExp(`\\berrno=${expected}\\b`));
            assert.doesNotMatch(error.message, /private-detail|readlink|\/proc\//);
          }
          return assertUnprovedDiagnostics(error, reason, true);
        });
      }
      assert(reaped);
      await input.lease.assertHeld();
    } finally {
      const current = child();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      key?.fill(0);
      if (current && current.exitCode === null && current.signalCode === null) {
        current.kill("SIGKILL");
        await once(current, "exit");
      }
    }
  }
});
