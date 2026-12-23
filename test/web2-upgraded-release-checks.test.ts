/** How often an upgraded site reads its whole installed release.
 *
 * After an upgrade, every storing request reads the signed upgrade records
 * again. On 2026-12-23 each of those reads also read all 29,050 release files,
 * three times per request, and a song took twice as long. A site that was
 * never upgraded reads those files at the start and not in a request.
 *
 * This upgrades a populated installation with the shipped command, starts the
 * real service on it and stores objects through its real socket.
 *
 * What can go wrong:
 * 1. a request reads the release again, through the storage service or through
 *    the backend's own reader of the original registration;
 * 2. the start no longer reads it, so that nothing ever does;
 * 3. a changed release file is accepted by the next start;
 * 4. changed upgrade records are accepted by a request, because more than the
 *    release files was remembered. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { communityPinSocket } from "../deploy/linux/community-release-path.ts";
import {
  readPrivateJSON,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import {
  createInstalledArtifactVerificationScope,
  verifyWeb2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";
import { createProductionWeb2BootstrapInputs } from "../deploy/linux/web2-production-bootstrap.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2LocalInstallationConfiguration } from "../deploy/linux/web2-service.ts";
import { hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { videoPinRequest } from "../packages/community-media/video-pin.ts";
import { socketFetch } from "./fixtures/community-pin-socket.ts";
import {
  createBranchBInstallation,
  type BranchBInstallation,
} from "./fixtures/web2-branch-b-installation.ts";
import {
  keyAgentListening,
  prepareKeyAgent,
  saveMediaCredential,
} from "./fixtures/web2-kill-restart-key-agent.ts";
import { runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";
import { storageProvider } from "./fixtures/web2-upgraded-storage-backend.ts";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SERVICE = file("../deploy/linux/web2-service.ts");
const KEY_AGENT = file("../deploy/linux/web2-host-agent-cli.ts");
const LOADER = file("./fixtures/web2-kill-restart-loader.ts");
const BACKEND = file("./fixtures/web2-upgraded-storage-backend.ts");
const READY = "The private setup listener is ready on this server.";
const MAX_RECORD_BYTES = 16 * 1024 ** 2;

/** Every read of a whole release says so on stderr when it begins. */
const wholeReads = (stderr: string) =>
  stderr
    .split("\n")
    .filter(
      (line) =>
        line.includes('"installed-artifact-verification"') &&
        line.includes('"phase":"start"'),
    )
    .map((line) => (JSON.parse(line) as { artifactDigest: string }).artifactDigest);

/** The service refuses a native runtime directory outside `/run`. */
async function createRuntimeDirectory() {
  const parent =
    [process.env.PIRATE_TEST_RUN_PARENT, process.env.XDG_RUNTIME_DIR].find(
      (path) => path?.startsWith("/run/"),
    ) ?? `/run/user/${process.getuid!()}`;
  const path = await realpath(await mkdtemp(join(parent, "web2-checks-")));
  await chmod(path, 0o700);
  return path;
}

const running = (child: ChildProcess) =>
  child.exitCode === null && child.signalCode === null;

async function startChild(
  args: string[],
  ready: (stdout: string) => boolean | Promise<boolean>,
) {
  const child = spawn(process.execPath, args, {
    // The signed target names this HOME. NODE_OPTIONS would be refused.
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TZ: "UTC",
      PIRATE_TEST_BACKEND: BACKEND,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const)
    child[name].setEncoding("utf8").on("data", (text: string) => {
      output[name] += text;
    });
  const stop = async () => {
    if (running(child)) child.kill("SIGTERM");
    const deadline = Date.now() + 30_000;
    while (running(child)) {
      if (Date.now() > deadline) child.kill("SIGKILL");
      await delay(25);
    }
  };
  const deadline = Date.now() + 120_000;
  while (running(child) && !(await ready(output.stdout))) {
    if (Date.now() > deadline) await stop();
    await delay(50);
  }
  return { child, output, stop };
}

async function startService(f: BranchBInstallation) {
  await f.freshSafeBlock();
  return startChild(
    ["--import", LOADER, SERVICE, f.serviceConfigurationFile],
    (stdout) => stdout.includes(READY),
  );
}

test("an upgraded site reads its release at the start and not while it stores", {
  timeout: 900_000,
}, async (t) => {
  const runtimeDirectory = await createRuntimeDirectory();
  t.after(() => rm(runtimeDirectory, { recursive: true, force: true }));
  const f = await createBranchBInstallation(t, { runtimeDirectory });
  const upgraded = await runOperatorCli(await f.writeOperation(), "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  const release = f.gen5Bootstrap.body;

  const { runtimeProfileFile } =
    await readPrivateJSON<Web2LocalInstallationConfiguration>(
      f.serviceConfigurationFile,
      MAX_RECORD_BYTES,
    );
  await writeFile(
    runtimeProfileFile,
    JSON.stringify({
      ...(await readPrivateJSON<object>(runtimeProfileFile)),
      backendConfigurationFile: BACKEND,
    }) + "\n",
  );
  const backendFile = join(
    dirname(f.serviceConfigurationFile),
    "service-secrets/backend.json",
  );
  const backend = await readPrivateJSON<{ keyAuthenticationFile: string }>(
    backendFile,
    MAX_RECORD_BYTES,
  );
  const original = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(f.dirs.plan, "web2-original.json"),
    MAX_RECORD_BYTES,
  );
  const publisherKeyFile = join(f.dirs.secrets, "publisher.key");
  const { configFile, configuration } = await prepareKeyAgent({
    root: f.root,
    trust: f.trust,
    signingKey: f.signingKey,
    bootstrap: f.gen5Bootstrap,
    policy: f.gen5Policy.body,
    registrationAuthority: original.body.registrationAuthority,
    keyAuthenticationFile: backend.keyAuthenticationFile,
    publisherKeyFile,
  });
  await writeFile(
    backendFile,
    JSON.stringify({
      ...backend,
      keyAgent: {
        socket: configuration.socket,
        web2SigningDirectory: configuration.web2SigningDirectory,
      },
    }) + "\n",
  );

  const config = original.body.draft.configuration;
  const publisher = privateKeyToAccount(
    (await readFile(publisherKeyFile, "utf8")).trim() as `0x${string}`,
  );
  const store = async (label: string) => {
    const bytes = new TextEncoder().encode(label);
    const response = await socketFetch(
      communityPinSocket(f.readbackKeyFile),
      await videoPinRequest(
        config,
        publisher,
        hashText(label),
        "video",
        await preparePin(bytes, "video/mp4"),
        bytes,
      ),
    );
    return { status: response.status, body: await response.text() };
  };

  const agent = await startChild(
    [KEY_AGENT, "--action", "serve", "--config", configFile],
    () => keyAgentListening(configuration.socket),
  );
  t.after(agent.stop);
  assert(running(agent.child), agent.output.stderr.slice(-6000));
  await saveMediaCredential({
    configuration,
    serviceControlDirectory: f.dirs.control,
    stateRoot: f.wizardDir,
    send: storageProvider,
  });

  await t.test("the service", async () => {
    const service = await startService(f);
    try {
      assert(running(service.child), service.output.stderr.slice(-6000));
      const atStart = wholeReads(service.output.stderr);
      assert(atStart.includes(release.artifactDigest), "the start reads it");

      await f.freshSafeBlock();
      const replies = [
        await store("first"),
        // The browser sends several at once.
        ...(await Promise.all(["second", "third", "fourth"].map(store))),
      ];
      for (const reply of replies)
        assert.equal(reply.status, 200, JSON.stringify(reply));
      assert.deepEqual(
        wholeReads(service.output.stderr).slice(atStart.length),
        [],
        "whole reads of the release while storing",
      );

      // The records themselves are still read by every request.
      const launchFile = join(f.dirs.plan, "web2-launch.json");
      const launch = await readFile(launchFile);
      const changed = JSON.parse(launch.toString("utf8"));
      changed.release.body.sourceHead = "6".repeat(40);
      await writeFile(launchFile, JSON.stringify(changed));
      assert.equal((await store("changed records")).status, 503);
      await writeFile(launchFile, launch);
      assert.equal((await store("restored records")).status, 200);
    } finally {
      await service.stop();
    }
  });

  await t.test("the backend's reader of the original registration", async (s) => {
    const lines: string[] = [];
    s.mock.method(console, "error", (line: string) => lines.push(line));
    const verificationScope = createInstalledArtifactVerificationScope();
    await verifyWeb2BootstrapRelease(f.gen5Bootstrap, f.trust, verificationScope);
    assert.equal(wholeReads(lines.join("\n")).length, 1);
    await f.freshSafeBlock();
    const inputs = await createProductionWeb2BootstrapInputs(
      backendFile,
      {},
      undefined,
      { serviceStart: false, verificationScope },
    );
    try {
      // This fixture's plan allows an older safe block than its chain policy, so
      // the reader refuses, but only after it has read the upgrade.
      for (let request = 0; request < 3; request++)
        await assert.rejects(inputs.communityStorage!.registeredAttachment!(), {
          code: "web2_original_installation_changed",
        });
      assert.equal(wholeReads(lines.join("\n")).length, 1);
    } finally {
      await inputs.closeControl();
    }
  });

  await t.test("a changed release file stops the next start", async () => {
    const path = join(release.root, "wizard/index.html");
    await chmod(path, 0o600);
    await writeFile(path, "changed\n");
    await chmod(path, 0o444);
    const service = await startService(f);
    await service.stop();
    assert(!service.output.stdout.includes(READY));
    assert.match(service.output.stderr, /complete_release_bytes_changed/);
  });
});
