// Offline populated-state qualification for same-installation Linux Web2 upgrades:
// wires the supported installed operator CLI (normal control lease + managed key
// agent + signed inputs, zero fixture callbacks) against a real out-of-process
// disposable TLS container with persisted D1/R2 across cold restart, interrupted
// upgrade retries, completion-tail file-write boundaries, durable rollback, and
// fail-closed negative controls.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { deriveDockerBinaryTransition } from "../deploy/linux/web2-docker-transition.ts";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import { type Hex } from "viem";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import { profileDigest } from "../deploy/linux/profile-canonical.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { resolveWeb2ServiceBootCommand } from "../deploy/linux/web2-service-boot.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import { renderPublicIngress } from "../deploy/linux/public-ingress.ts";
import { upgradeWeb2Schema } from "../deploy/linux/web2-initialization.ts";
import type { Web2PreMigrationBackupManifest } from "../deploy/linux/web2-append-only-backup.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import type { Web2LiveOptIn } from "../deploy/linux/web2-live-release.ts";
import { type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import {
  deriveWeb2SuccessorInputs,
  readVerifiedCompletedWeb2Upgrade,
  type CompletedWeb2UpgradeReceipt,
  type Web2RestoreOutcome,
  type Web2StatePreservingUpgradeOutcome,
  type Web2UpgradeJournal,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import type { Web2UpgradeOperationConfiguration } from "../deploy/linux/web2-upgrade-cli.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import {
  QUALIFIED_MIRROR_CID,
  assertInjectedDockerFailureReached,
  createDisposableInstallationFixture,
  createImmutableReleaseTree,
  execFileAsync,
  httpsCall,
  loadMigrationAndSchemaPlan,
  restoreWritable,
  runOperatorCli,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";
import { createInstalledBootEntry, hashTree } from "./fixtures/web2-upgrade-boot-entry.ts";

test("installed operator CLI executes state-preserving upgrade on disposable HTTPS installation, survives cold restart, and replays idempotently", async (t) => {
  const f = await createDisposableInstallationFixture(t);

  // Confirm gen-1 serves populated state with empty mirrors before upgrade.
  const preClientRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/.well-known/pirate-client.json",
  });
  assert.equal(preClientRes.status, 200);
  assert.deepEqual(
    (JSON.parse(preClientRes.body.toString("utf8")) as { mirrors: string[] })
      .mirrors,
    [],
  );

  const originalBefore = await readFile(
    join(f.dirs.plan, "web2-original.json"),
    "utf8",
  );
  const activationBefore = await readFile(f.activationFile, "utf8");

  // Invoke the REAL supported installed operator CLI as an external process!
  const firstRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(
    firstRun.exitCode,
    0,
    `CLI upgrade failed: stderr=${firstRun.stderr} containerLog=${await readFile(f.containerLogFile, "utf8")}`,
  );
  const outcome = JSON.parse(
    firstRun.stdout.trim(),
  ) as Web2StatePreservingUpgradeOutcome;
  assert.equal(outcome.installationId, f.installationId);
  assert.equal(outcome.previousGeneration, 1);
  assert.equal(outcome.generation, 2);
  assert.equal(outcome.originalDigest, nativeDigest(f.gen1OriginalNative));
  assert.equal(
    outcome.previousReleaseSha256,
    f.gen1MigrationPlan.releaseSha256,
  );
  assert.equal(outcome.releaseSha256, f.gen2MigrationPlan.releaseSha256);

  // Foreground control lease MUST be released cleanly after CLI finishes.
  await assert.rejects(
    () => lstat(join(f.dirs.control, "active-web2-service.json")),
    /ENOENT/,
  );

  // Immutable GEN-1 original and publishing activation MUST be untouched byte-for-byte.
  assert.equal(
    await readFile(join(f.dirs.plan, "web2-original.json"), "utf8"),
    originalBefore,
  );
  assert.equal(await readFile(f.activationFile, "utf8"), activationBefore);

  // Durable completion receipt, committed upgrade, and updated launch config exist;
  // transient journal and staging files are removed.
  const completedReceipt = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
    join(f.dirs.plan, "web2-upgrade-completed.json"),
  );
  assert.equal(completedReceipt.upgradeDigest, outcome.upgradeDigest);
  assert.equal(completedReceipt.generation, 2);
  for (const gone of [
    "web2-upgrade-journal.json",
    "web2-upgrade-staged.json",
    "web2-upgrade-bound-runtime.json",
    "web2-upgrade-admission.json",
  ]) {
    await assert.rejects(() => lstat(join(f.dirs.plan, gone)), /ENOENT/);
  }
  const updatedLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    join(f.dirs.plan, "web2-launch.json"),
  );
  assert.equal(updatedLaunch.minimumGeneration, 2);
  assert.equal(updatedLaunch.upgradeDigest, outcome.upgradeDigest);

  const dockerAfterUpgrade = await f.docker.readState();
  assert.deepEqual(dockerAfterUpgrade.counts, {
    create: 1,
    start: 1,
    stop: 1,
    rm: 1,
  });
  assert.equal(dockerAfterUpgrade.containers.length, 1);
  const gen2Container = dockerAfterUpgrade.containers[0]!;
  assert.equal(gen2Container.Name, "/pirate-web2-gen2");
  assert.equal(gen2Container.State.Running, true);
  const firstGen2Pid = gen2Container.State.Pid;
  assert(firstGen2Pid > 0);

  // Retry AFTER clean completion via the operator CLI: MUST return the exact same
  // verified outcome with ZERO container mutations!
  const replayRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(replayRun.exitCode, 0, replayRun.stderr);
  assert.deepEqual(
    JSON.parse(replayRun.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  const dockerAfterReplay = await f.docker.readState();
  assert.deepEqual(dockerAfterReplay.counts, dockerAfterUpgrade.counts);

  // Perform a REAL COLD RESTART of the gen-2 container OS process!
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    gen2Container.Id,
  ]);
  await assert.rejects(() =>
    httpsCall({
      port: f.upstreamPort,
      ca: f.upstreamCa,
      serverName: f.upstreamServerName,
      host: f.originHost,
      path: "/.well-known/pirate-client.json",
    }),
  );
  await execFileAsync(f.docker.docker, [
    "container",
    "start",
    gen2Container.Id,
  ]);
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );
  const dockerAfterRestart = await f.docker.readState();
  const restartedPid = dockerAfterRestart.containers[0]!.State.Pid;
  assert(restartedPid > 0 && restartedPid !== firstGen2Pid);

  // Verify ALL required public and private reads over REAL HTTPS after cold restart!
  const externalOrigin = "https://jazleeuw.eth.limo";

  const clientRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/.well-known/pirate-client.json",
    headers: { origin: externalOrigin },
  });
  assert.equal(clientRes.status, 200);
  assert.equal(clientRes.headers["access-control-allow-origin"], "*");
  assert.equal(
    clientRes.headers["access-control-allow-credentials"],
    undefined,
  );
  const clientBody = JSON.parse(clientRes.body.toString("utf8")) as {
    canonicalOrigin: string;
    communityId: string;
    mirrors: string[];
  };
  assert.equal(clientBody.canonicalOrigin, f.origin);
  assert.equal(clientBody.communityId, f.input.config.communityId);
  assert.deepEqual(clientBody.mirrors, [QUALIFIED_MIRROR_CID]);

  const communityRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/public/community",
    headers: { origin: externalOrigin },
  });
  assert.equal(communityRes.status, 200);
  assert.equal(communityRes.headers["access-control-allow-origin"], "*");

  const feedRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/feed",
    headers: { origin: externalOrigin },
  });
  assert.equal(feedRes.status, 200);
  assert.equal(feedRes.headers["access-control-allow-origin"], "*");
  const feedBody = JSON.parse(feedRes.body.toString("utf8")) as {
    posts: Array<{ manifest: { postId: string; title: string } }>;
  };
  assert.equal(feedBody.posts.length, 1);
  assert.equal(feedBody.posts[0]!.manifest.postId, f.postId);

  const authorsRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/authors?ids=${f.gen1Session.authorId}`,
    headers: { origin: externalOrigin },
  });
  assert.equal(authorsRes.status, 200);
  assert.equal(authorsRes.headers["access-control-allow-origin"], "*");
  const authorsBody = JSON.parse(authorsRes.body.toString("utf8")) as {
    profiles: Array<{ displayName: string; bio: string }>;
  };
  assert.equal(authorsBody.profiles[0]?.displayName, "Harbor Steward");
  assert.equal(
    authorsBody.profiles[0]?.bio,
    "Preserved profile across offline Linux upgrade",
  );

  const proofRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${f.postId}/proof`,
    headers: { origin: externalOrigin },
  });
  assert.equal(proofRes.status, 200);
  assert.equal(proofRes.headers["access-control-allow-origin"], "*");

  // Cookie-free initial (0-1023) AND seek (1024-2047) HTTP 206 audio range reads!
  for (const [start, end] of [
    [0, 1023],
    [1024, 2047],
  ] as const) {
    const audioRes = await httpsCall({
      port: f.upstreamPort,
      ca: f.upstreamCa,
      serverName: f.upstreamServerName,
      host: f.originHost,
      path: `/api/public/posts/${f.postId}/audio`,
      headers: {
        origin: externalOrigin,
        range: `bytes=${start}-${end}`,
      },
    });
    assert.equal(audioRes.status, 206);
    assert.equal(audioRes.headers["access-control-allow-origin"], "*");
    assert.equal(
      audioRes.headers["access-control-allow-credentials"],
      undefined,
    );
    assert.deepEqual(
      new Uint8Array(audioRes.body),
      f.audioBytes.subarray(start, end + 1),
    );
  }

  // Private authenticated reads using the PRE-UPGRADE session cookie (NO CORS leak)!
  const sessionRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/session",
    headers: { cookie: f.sessionCookie, origin: externalOrigin },
  });
  assert.equal(sessionRes.status, 200);
  assert.equal(sessionRes.headers["access-control-allow-origin"], undefined);
  const sessionBody = JSON.parse(sessionRes.body.toString("utf8")) as {
    authenticated: boolean;
    authorId: string;
    mossAddress: string;
  };
  assert.equal(sessionBody.authenticated, true);
  assert.equal(sessionBody.authorId, f.gen1Session.authorId);
  assert.equal(sessionBody.mossAddress, f.gen1Session.mossAddress);

  const profileCrossOrigin = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/profile/owner",
    headers: { cookie: f.sessionCookie, origin: externalOrigin },
  });
  assert.equal(profileCrossOrigin.status, 403);
  assert.equal(
    profileCrossOrigin.headers["access-control-allow-origin"],
    undefined,
  );

  const profileRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/profile/owner",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(profileRes.status, 200);
  assert.equal(profileRes.headers["access-control-allow-origin"], undefined);
  const profileBody = JSON.parse(profileRes.body.toString("utf8")) as {
    accountId: string;
    profile: { authorId: string; displayName: string; bio: string };
  };
  assert.equal(profileBody.accountId, f.gen1Profile.accountId);
  assert.equal(profileBody.profile.displayName, "Harbor Steward");

  const capabilitiesRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/capabilities",
    headers: { cookie: f.sessionCookie, origin: externalOrigin },
  });
  assert.equal(capabilitiesRes.status, 200);
  assert.equal(
    capabilitiesRes.headers["access-control-allow-origin"],
    undefined,
  );
  const capabilitiesBody = JSON.parse(
    capabilitiesRes.body.toString("utf8"),
  ) as { publication: boolean; upload: boolean };
  assert.equal(capabilitiesBody.publication, true);
  assert.equal(capabilitiesBody.upload, true);
});

test("installed CLI upgrades the same installation from 1 to 2 to 3 with original lineage", async (t) => {
  await runInstalledTwoHopUpgrade(t, "clean");
});

test("installed CLI retries 2 to 3 after a lost start reply with the same backup and lineage", async (t) => {
  await runInstalledTwoHopUpgrade(t, "lost-start");
});

test("installed CLI restores the generation 2 service boot files after upgrading to 3", async (t) => {
  await runInstalledTwoHopUpgrade(t, "restore-backup");
});

test("installed CLI journals the start of a stopped generation 2 when a Docker update precedes upgrading to 3", async (t) => {
  await runInstalledTwoHopUpgrade(t, "stopped-predecessor");
});

test("installed CLI retries the 300 to 60 second change on hop two and refuses restore before writes", async (t) => {
  await runInstalledTwoHopUpgrade(t, "lost-start", 60);
});

test("installed CLI retries first Live opt-in at generation 3 with a 300 to 60 second transition after a lost start reply", async (t) => {
  await runInstalledTwoHopUpgrade(t, "lost-start", 60, "live");
});

test("installed CLI upgrades twice, continues and restores with more than 60,000 stored objects", async (t) => {
  await runInstalledTwoHopUpgrade(t, "many-objects");
});

/** Runs a command and says for how many seconds the site did not answer. */
async function whileWatchingSite<T>(
  f: Awaited<ReturnType<typeof createDisposableInstallationFixture>>,
  run: () => Promise<T>,
) {
  let running = true, stopped = 0;
  const watch = (async () => {
    let last = performance.now();
    while (running) {
      const answered = await httpsCall({
        port: f.upstreamPort, ca: f.upstreamCa, serverName: f.upstreamServerName,
        host: f.originHost, path: "/.well-known/pirate-client.json",
      }).then((reply) => reply.status === 200, () => false);
      const now = performance.now();
      if (!answered) stopped += now - last;
      last = now;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  try {
    const result = await run();
    return { result, seconds: (stopped / 1000).toFixed(1) };
  } finally {
    running = false;
    await watch;
  }
}

async function runInstalledTwoHopUpgrade(
  t: TestContext,
  mode: "clean" | "lost-start" | "restore-backup" | "stopped-predecessor" | "many-objects",
  maintenanceIntervalSeconds?: 60,
  optIn?: "live",
) {
  // This installation has the speech-capable bootstrap on both successors.
  const speechModule = {
    "source/deploy/linux/community-speech-bootstrap.ts": await readFile(
      new URL("../deploy/linux/community-speech-bootstrap.ts", import.meta.url), "utf8",
    ),
  };
  // Named like the pieces of a broadcast, which reach this number first.
  const storedObjects = mode === "many-objects" ? Object.fromEntries(
    Array.from({ length: 60_500 }, (_, i) => [
      `live/${"c".repeat(64)}/broadcast/${"b".repeat(64)}/media/segment-${String(i).padStart(8, "0")}.m4s`,
      `piece ${i}`,
    ]),
  ) : {};
  const f = await createDisposableInstallationFixture(t, {
    seedObjects: storedObjects,
    gen2ExtraFiles: {
      ...speechModule,
      ...(optIn === "live" ? { "source/deploy/linux/web2-ens-mirror.ts": "// packaged\n" } : {}),
    },
    studyBaseline: optIn === "live",
  });
  const clock = maintenanceIntervalSeconds === 60 ? {
    version: 1, scope: f.durableScope, name: "maintenance",
    intervalSeconds: 300, retryDelaySeconds: 15, leaseMs: 120_000,
  } : undefined;
  if (clock) {
    // Only this installation needs a complete clock on both sides of hop one.
    const withClock = (body: Web2RuntimeBindingPolicy) => signRecord({
      ...body, graph: { ...body.graph, maintenanceConfiguration: clock },
    }, f.trust, f.signingKey);
    f.priorPolicy = withClock(f.priorPolicy.body);
    f.successorPolicy = withClock(f.successorPolicy.body);
    const path = join(f.dirs.plan, "web2-launch.json");
    const launch = await readPrivateJSON<Web2LaunchConfiguration>(path, 16 * 1024 ** 2);
    const body = launch.release.body;
    const release = signRecord({
      ...body, graph: { ...body.graph, maintenanceConfiguration: clock },
    }, f.trust, f.signingKey);
    const applicationRelease = signRecord(web2ApplicationReleaseBody(release.body), f.trust, f.signingKey);
    f.gen1OriginalNative = { ...f.gen1OriginalNative, release: applicationRelease };
    await writeFile(path, JSON.stringify({ ...launch, release, applicationRelease }) + "\n", { mode: 0o600 });
  }
  const originalPath = join(f.dirs.plan, "web2-original.json");
  const original = await readFile(originalPath, "utf8");
  const activation = await readFile(f.activationFile, "utf8");
  const boot = await createInstalledBootEntry(f);
  const serviceSpeech = { keyRef: "speech-vault-v1", keyGeneration: 1 };
  const speechKeyPath = join(f.root, "two-hop-speech.key");
  await writeFile(speechKeyPath, randomBytes(32), { mode: 0o400 });

  // Both CLI agents probe the same vault key. Each can sign only its own hop.
  const withHopAgent = async <T>(
    successor: Web2RuntimeBindingPolicy,
    bootstrap: SignedRecord<Web2BootstrapRelease>,
    originalPlan: Web2InstallPlan,
    run: (config: Pick<
      Web2UpgradeOperationConfiguration, "keyAuthenticationFile" | "keyAgent"
    >) => Promise<T>,
  ) => {
    const { generation, hostFingerprint, target, ingress, nativeRuntimeDirectory } = successor;
    const { artifactDigest, sourceDigest } = bootstrap.body;
    const targetDigest = web2TargetDigest(target, ingress, nativeRuntimeDirectory);
    const directory = join(f.root, `hop${generation}`);
    const op = join(f.root, `hop-op${generation}`);
    const web2SigningDirectory = join(f.root, `hop-sign${generation}`);
    for (const dir of [directory, op, web2SigningDirectory]) await mkdir(dir, { mode: 0o700 });
    const socket = join(directory, "agent.sock");
    const bootstrapFile = join(directory, "bootstrap.json");
    const bindingPolicyFile = join(directory, "policy.json");
    await writeFile(bindingPolicyFile, JSON.stringify(signRecord(successor, f.trust, f.signingKey)), { mode: 0o600 });
    const signingKeyFile = join(directory, "issuer.pkcs8");
    const keyAuthenticationFile = join(directory, "agent.auth");
    const authenticationKey = randomBytes(32);
    await writeFile(bootstrapFile, JSON.stringify(bootstrap) + "\n", { mode: 0o600 });
    await writeFile(signingKeyFile, f.signingKey, { mode: 0o400 });
    await writeFile(keyAuthenticationFile, authenticationKey, { mode: 0o600 });
    const self = await processIdentity(process.pid);
    assert(self);
    const lease = await acquireOperation(op, `upgrade-gen${generation}`, f.installationId,
      { kind: "test-upgrade" }, self.pidNamespace);
    const release = { generation, bootstrapFile, durableScope: f.durableScope };
    const admission = {
      generation, hostFingerprint,
      releaseArtifactDigest: artifactDigest, targetDigest,
    };
    let agent: Awaited<ReturnType<typeof startManagedKeyAgent>> | undefined;
    try {
      agent = await startManagedKeyAgent({
        directory, socket, installationId: f.installationId, authenticationKey, lease,
        keys: [{
          ref: serviceSpeech.keyRef, generation: serviceSpeech.keyGeneration,
          path: speechKeyPath, bytes: 32,
        }],
        signingKeyFile, trust: f.trust, permittedProfileDigests: new Set<string>(),
        capturedRoots: [f.dirs.plan, f.dirs.database, f.dirs.objects],
        web2Signing: {
          directory: web2SigningDirectory,
          admissions: [
            { purpose: "full-release", ...release },
            { purpose: "application-release", ...release },
            { purpose: "host-admission", ...admission },
            {
              purpose: "install-plan", ...admission,
              durableScope: f.durableScope, releaseSourceDigest: sourceDigest,
              registeredPlan: {
                currentAdmissionFile: join(f.dirs.plan, "web2-upgrade-admission.json"),
                boundRuntimeFile: join(f.dirs.plan, "web2-upgrade-bound-runtime.json"),
                bindingPolicyFile, registrationAuthority: originalPlan.registrationAuthority,
              },
            },
          ],
        },
      });
      return await run({ keyAuthenticationFile, keyAgent: { socket, web2SigningDirectory } });
    } finally {
      try {
        await agent?.close();
      } finally {
        // The fixture owns the operation directory until it removes the whole tree.
        await assert.rejects(lease.release(), {
          message: "backend_release_authority_join_missing_preserve_original_operation",
        });
      }
    }
  };

  const assertPromoted = async (
    receipt: CompletedWeb2UpgradeReceipt,
    release: SignedRecord<Web2BootstrapRelease>,
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>,
  ) => {
    assert.equal(receipt.serviceConfigurationFile, boot.serviceConfigPath);
    assert.equal(receipt.serviceSpeechDigest, canonicalDigest(serviceSpeech));
    const command = await resolveWeb2ServiceBootCommand(boot.serviceConfigPath);
    assert.equal(command.installationId, f.installationId);
    assert.equal(command.releaseRoot, release.body.root);
    assert.equal(command.artifactDigest, release.body.artifactDigest);
    assert.equal(command.node, join(release.body.root, "toolchain/node"));
    assert.equal(command.argv[2], join(release.body.root, "source/deploy/linux/web2-service.ts"));
    assert.equal(command.argv[3], boot.serviceConfigPath);
    for (const [path, expected] of [
      [boot.serviceConfigPath, { ...boot.gen1LocalConfigObj, release }],
      [boot.runtimeProfilePath, {
        ...boot.gen1RuntimeProfileObj,
        backendConfigurationFile: join(release.body.root, "source/backend.ts"),
      }],
      [boot.backendConfigPath, {
        ...boot.gen1BackendConfigObj, bootstrap: release, bindingPolicy, speech: serviceSpeech,
      }],
    ] as const) {
      const actual = await readPrivateJSON<unknown>(path, 16 * 1024 ** 2);
      assert.equal(canonicalDigest(actual), canonicalDigest(expected), path);
    }
  };

  // The product waits 120 s for a started generation. Shorter test windows of 25
  // and 30 s each expired once on a busy disk, and the cause was not reproduced:
  // a slow start is possible but not proven. Both hops use the product's window,
  // and the error now says whether the container ended or was still starting.
  const readback = { expectedPostId: f.postId, timeoutMs: 120_000 };
  assert.equal((await resolveWeb2ServiceBootCommand(boot.serviceConfigPath)).releaseRoot, f.dirs.gen1Release);
  const first = await withHopAgent(
    f.successorPolicy.body, f.gen2Bootstrap, f.gen1OriginalPlanBody,
    async (agentConfig) => {
      const config = await f.writeCliConfig({
        ...agentConfig, serviceConfigurationFile: boot.serviceConfigPath, serviceSpeech, readback,
        ...(clock ? { priorPolicy: f.priorPolicy, successorPolicy: f.successorPolicy } : {}),
      }, join(f.root, "two-hop-gen2.json"));
      const { result, seconds } = await whileWatchingSite(f, () => runOperatorCli(config, "upgrade"));
      if (mode === "many-objects")
        t.diagnostic(`first upgrade: the site was stopped for ${seconds} s`);
      return result;
    },
  );
  assert.equal(first.exitCode, 0, first.stderr);
  const gen2 = await readVerifiedCompletedWeb2Upgrade({
    policy: f.successorPolicy, bootstrap: f.gen2Bootstrap, trust: f.trust,
  });
  assert(gen2);
  assert.equal(gen2.completed.previousGeneration, 1);
  assert.equal(gen2.upgradePlan.generation, 2);
  assert.equal(gen2.upgradeDigest, JSON.parse(first.stdout).upgradeDigest);
  assert.equal(gen2.completed.releaseSha256, f.gen2MigrationPlan.releaseSha256);
  assert.equal(gen2.originalNativeDigest, nativeDigest(f.gen1OriginalNative));
  await assertPromoted(gen2.completed, f.gen2Bootstrap, f.successorPolicy);
  assert.equal(await readFile(originalPath, "utf8"), original);
  assert.equal(await readFile(f.activationFile, "utf8"), activation);
  const nativePath = join(f.dirs.plan, "web2-original-native.json");
  const nativeOriginal = await readFile(nativePath, "utf8");
  const firstBackup = gen2.completed.backupManifestPath;
  assert(firstBackup && gen2.completed.backupManifestSha256);
  if (optIn === "live") {
    // The operator configures a mirror after hop one; hop two must carry it.
    const ensMirrorAdmissionFile = join(f.root, "ens-mirror-admission.json");
    Object.assign(boot.gen1BackendConfigObj, { ensMirrorAdmissionFile });
    const backend = await readPrivateJSON<Record<string, unknown>>(boot.backendConfigPath, 16 * 1024 ** 2);
    await writeFile(boot.backendConfigPath, JSON.stringify({ ...backend, ensMirrorAdmissionFile }) + "\n", { mode: 0o600 });
  }
  const gen2Controls = [
    ["serviceLocalInstallation", boot.serviceConfigPath],
    ["serviceRuntimeProfile", boot.runtimeProfilePath],
    ["serviceBackend", boot.backendConfigPath],
  ] as const;
  const gen2Files = await Promise.all(gen2Controls.map(async ([key, path]) => ({
    key, path, sha256: hash(await readFile(path)),
  })));

  // Keep the image and install a distinct immutable release. Only Live appends SQL.
  const prior = f.successorPolicy.body;
  const root = join(f.root, "release-gen3");
  const releaseSha256 = hash("installed-gen3:" + gen2.completed.releaseSha256);
  const live: Web2LiveOptIn | undefined = optIn === "live" ? {
    schema: "pirate.web2-live-policy/1", enabled: true,
    hostWallet: "0x" + "12".repeat(20),
    swarmNodeUrl: "https://node.example.invalid/api",
    swarmGatewayUrl: "https://gateway.example.invalid/content",
    postageBatchId: "22".repeat(32),
    feedKeyFile: join(f.dirs.secrets, "live-feed.key"),
  } : undefined;
  const gen3Plan = live ? await loadMigrationAndSchemaPlan(releaseSha256, {
    privateDance: true, studyGraderV5: true, liveAfterStudy: true,
  }) : { ...f.gen2MigrationPlan, releaseSha256 };
  const extraFiles: Record<string, string> = { ...speechModule };
  // The new release also brings a new page for the site's ENS name.
  const newAdmission = join(f.root, "ens-mirror-admission-gen3.json");
  if (live) {
    const canonicalOrigin = prior.origin, digest = "ab".repeat(32);
    await writeFile(newAdmission, JSON.stringify(signRecord({
      schema: "pirate.web2-ens-mirror-admission/1", installationId: f.installationId, canonicalOrigin,
      receipt: {
        schema: "pirate.listener-offline-check/1", canonicalOrigin,
        expectedCommunityId: gen2.originalPlan.draft.enrollment.communityId,
        sourceCommit: f.gen2Bootstrap.body.sourceHead, carSha256: digest, releaseManifestSha256: digest,
        rootCid: CID.createV1(0x70, createDigest(0x12, Buffer.from(digest, "hex"))).toString(),
      },
      carFile: join(f.root, "ens-page.car"),
      ensConfig: { rpcUrl: "https://ethereum.example.invalid", keyLabel: "pirate-test", allowCreate: true, ens: "listener-test.eth" },
    }, f.trust, f.signingKey)) + "\n", { mode: 0o600 });
    assert(clock);
    assert.equal(prior.live, undefined);
    assert.equal(prior.liveClient, undefined);
    assert.equal(prior.target.livePolicyDigest, undefined);
    const graph = gen2.launch.release.body.graph;
    assert(![...graph.applicationBindings, ...graph.secretBindings].some(b => b.name.startsWith("LIVE_")));
    assert.equal(f.gen2MigrationPlan.migrations.at(-1)?.name, "0028_study_grader_v5.sql");
    assert.deepEqual(gen3Plan.migrations.slice(0, -1), f.gen2MigrationPlan.migrations);
    assert.equal(gen3Plan.migrations.at(-1)?.name, "0029_live.sql");
    for (const migration of gen3Plan.migrations) extraFiles["sql/" + migration.name] = migration.sql;
    await writeFile(live.feedKeyFile, "11".repeat(32) + "\n", { mode: 0o600, flag: "wx" });
  }
  try {
    const bootstrap = await createImmutableReleaseTree(
      root, f.gen2Bootstrap.body.sourceHead, f.gen2Bootstrap.body.sourceTree,
      f.gen2Bootstrap.body.imageId, gen3Plan,
      "gen2", f.trust, f.signingKey, undefined, extraFiles,
    );
    const oldRoot = prior.graph.releaseRoot;
    const rebase = (path: string) =>
      path === oldRoot || path.startsWith(oldRoot + "/")
        ? root + path.slice(oldRoot.length)
        : path;
    const spec = prior.target.containers[0]!;
    const running = (await f.docker.readState()).containers[0]!;
    assert.equal(running.Name, "/" + spec.name);
    assert.equal(running.State.Running, true);
    const name = "pirate-web2-gen3";
    const argv = spec.argv.map(rebase);
    const oldClient = await readFile(f.docker.docker);
    const newClient = Buffer.concat([oldClient, Buffer.from("// security update\n")]);
    const target = {
      ...prior.target,
      ...(mode === "stopped-predecessor" ? {
        dockerSha256: hash(newClient),
        dockerBinaryTransition: deriveDockerBinaryTransition(prior, bootstrap.body.artifactDigest, hash(newClient)),
      } : {}),
      allowedReadOnlyRoots: prior.target.allowedReadOnlyRoots.map(rebase),
      containers: [{
        ...spec, name, argv,
        configurationDigest: canonicalDigest({
          ...running.Config, Hostname: name, Entrypoint: [argv[0]!], Cmd: argv.slice(1),
        }),
        mounts: spec.mounts.map((m) => ({
          ...m, source: rebase(m.source), target: rebase(m.target),
        })),
      }],
    };
    const generation = gen2.upgradePlan.generation + 1;
    const { artifactDigest, sourceDigest } = bootstrap.body;
    const derived = clock ? deriveWeb2SuccessorInputs({
      ...(live ? { live, ensMirrorAdmissionSha256: hash(await readFile(newAdmission)) } : {}),
      maintenanceIntervalSeconds: 60, priorPolicy: prior, originalPlan: gen2.originalPlan,
      sourceHead: bootstrap.body.sourceHead, sourceTree: bootstrap.body.sourceTree,
      installedReleaseRoot: root, imageId: bootstrap.body.imageId, builtArtifacts: bootstrap.body,
      successorContainers: target.containers, issuedAt: prior.issuedAt, expiresAt: prior.expiresAt,
    }) : undefined;
    const policy = signRecord(derived?.successorPolicyBody ?? {
      ...prior, generation, target,
      bootstrapArtifactDigest: artifactDigest,
      bootstrapSourceDigest: sourceDigest,
      graph: {
        ...prior.graph, releaseRoot: root,
        schemaPath: join(root, "workerd.capnp"),
        migrationPlanFile: join(root, "migration-plan.json"),
      },
    }, f.trust, f.signingKey);
    const targetDigest = web2TargetDigest(policy.body.target, prior.ingress, prior.nativeRuntimeDirectory);
    if (clock) {
      assert(derived);
      assert.deepEqual(policy.body.target.maintenanceTransition, {
        schema: "pirate.web2-maintenance-transition/1", installationId: f.installationId,
        priorGeneration: 2, targetGeneration: 3, schedulerRoot: f.dirs.scheduler,
        priorPolicyBodyDigest: profileDigest(prior), prior: clock, successor: { ...clock, intervalSeconds: 60 },
      });
      assert.deepEqual(gen2.launch.release.body.graph.maintenanceConfiguration, clock);
      assert.equal(gen2.launch.release.body.graph.maintenancePredecessorConfiguration, undefined);
      assert.equal(prior.target.maintenanceTransition, undefined);
      assert.equal(derived.unsignedControllerCommitment.targetDigest, targetDigest);
      assert.notEqual(targetDigest, web2TargetDigest(target, prior.ingress, prior.nativeRuntimeDirectory));
      assert.deepEqual(policy.body.graph.maintenanceConfiguration, { ...clock, intervalSeconds: 60 });
      assert(!Object.hasOwn(policy.body.graph, "maintenancePredecessorConfiguration"));
    }
    if (live) {
      assert.deepEqual(policy.body.live, live);
      assert.deepEqual(policy.body.graph.applicationBindings, prior.graph.applicationBindings);
      assert.deepEqual(policy.body.graph.secretBindings, prior.graph.secretBindings);
      const { livePolicyDigest, ...clockOnly } = policy.body.target;
      assert.equal(livePolicyDigest, canonicalDigest(live));
      assert.notEqual(targetDigest, web2TargetDigest(clockOnly, prior.ingress, prior.nativeRuntimeDirectory));
    }
    const controllerApproval = await f.signControllerApproval(
      generation, artifactDigest as Hex, sourceDigest as Hex, targetDigest,
    );

    await withHopAgent(policy.body, bootstrap, gen2.originalPlan, async (agentConfig) => {
      const writeGen3 = (name: string, ensMirrorAdmissionFile?: string) => f.writeCliConfig({
        ...agentConfig, serviceConfigurationFile: boot.serviceConfigPath,
        priorPolicy: f.successorPolicy, successorBootstrap: bootstrap, successorPolicy: policy,
        controllerApproval, readback, ...(ensMirrorAdmissionFile ? { ensMirrorAdmissionFile } : {}),
      }, join(f.root, name));
      const config = await writeGen3("upgrade-gen3.json", live && newAdmission);
      const runGen3 = () => runOperatorCli(config, "upgrade");
      if (live) {
        // The policy names the bytes of the new admission. Without that file the
        // ENS page would be switched off, so refuse while the old site runs.
        const otherBytes = join(f.root, "ens-mirror-admission-other.json");
        await writeFile(otherBytes, await readFile(newAdmission, "utf8") + "\n", { mode: 0o600 });
        const before = await f.docker.readState();
        for (const [file, code] of [
          [undefined, "web2_upgrade_ens_admission_required"],
          [otherBytes, "web2_upgrade_ens_admission_invalid"],
          [join(f.root, "absent.json"), "web2_upgrade_ens_admission_invalid"],
        ] as const) {
          const refused = await runOperatorCli(await writeGen3("upgrade-gen3-refused.json", file), "upgrade");
          assert.notEqual(refused.exitCode, 0, code);
          assert.match(refused.stderr, new RegExp(code));
        }
        assert.equal((await f.docker.readState()).counts.stop, before.counts.stop);
        for (const { path, sha256 } of gen2Files) assert.equal(hash(await readFile(path)), sha256, path);
        // The finished switch names the new file. Until then, and after a return,
        // gen2Files still hold the old one.
        Object.assign(boot.gen1BackendConfigObj, { ensMirrorAdmissionFile: newAdmission });
      }
      const journalPath = join(f.dirs.plan, "web2-upgrade-journal.json");

      const checkLaunch = (launch: Web2LaunchConfiguration) => {
        if (!clock) return;
        const graph = launch.release.body.graph;
        assert.equal(graph.stateRoots.scheduler, f.dirs.scheduler);
        assert.deepEqual(graph.maintenanceConfiguration, { ...clock, intervalSeconds: 60 });
        assert.deepEqual(graph.maintenancePredecessorConfiguration, clock);
        if (live) {
          const selected = (binding: { name: string }) => binding.name.startsWith("LIVE_");
          assert.deepEqual(graph.allowedOrigins, [...prior.graph.allowedOrigins, new URL(live.swarmNodeUrl).origin]);
          assert.deepEqual(graph.applicationBindings.filter(selected), [
            { name: "LIVE_HOST_WALLET", text: live.hostWallet },
            { name: "LIVE_SWARM_NODE_URL", text: live.swarmNodeUrl },
            { name: "LIVE_SWARM_GATEWAY_URL", text: live.swarmGatewayUrl },
            { name: "LIVE_SWARM_POSTAGE_BATCH_ID", text: live.postageBatchId },
          ]);
          assert.deepEqual(graph.secretBindings.filter(selected), [
            { name: "LIVE_SWARM_FEED_PRIVATE_KEY", path: live.feedKeyFile },
          ]);
        }
        const rendered = renderFullNativeConfig(graph, "serve", hash("gen3-boot"));
        const scheduler = rendered.match(/\(name="scheduler",worker=.*?durableObjectNamespaces=/s)?.[0];
        assert(scheduler);
        for (const [binding, value] of [
          ["MAINTENANCE_CONFIGURATION", graph.maintenanceConfiguration],
          ["MAINTENANCE_PREDECESSOR_CONFIGURATION", graph.maintenancePredecessorConfiguration],
        ] as const) {
          const key = 'name="' + binding + '"';
          assert.equal(rendered.split(key).length - 1, 1);
          assert(scheduler.includes(key + ",text=" + JSON.stringify(JSON.stringify(value))));
        }
      };

      const loseStartReply = async () => {
        const before = await f.docker.readState();
        before.injectLostReply = "start";
        await f.docker.writeState(before);
        const journal = await assertInjectedDockerFailureReached({
          label: "gen3-lost-start-reply",
          result: await runGen3(),
          docker: f.docker,
          injectedField: "injectLostReply",
          journalPath,
          expectedJournalPhase: "starting",
        });
        assert(journal);
        assert.equal(journal.previousGeneration, 2);
        assert.equal(journal.targetGeneration, 3);
        assert.equal(journal.targetReleaseSha256, releaseSha256);
        assert(journal.upgradeDigest);
        assert(journal.backupManifestPath && journal.backupManifestSha256);
        assert.notEqual(journal.backupManifestPath, gen2.completed.backupManifestPath);
        const manifestHash = hash(await readFile(journal.backupManifestPath));

        // The boot entry stays on generation 2 until the new receipt is durable.
        assert.equal(journal.serviceConfigurationFile, boot.serviceConfigPath);
        assert.equal(journal.serviceSpeechDigest, gen2.completed.serviceSpeechDigest);
        assert.equal((await resolveWeb2ServiceBootCommand(boot.serviceConfigPath)).releaseRoot, f.dirs.gen2Release);
        for (const { path, sha256 } of gen2Files) {
          assert.equal(hash(await readFile(path)), sha256, path);
        }

        // Stage 4 has published generation 3, but completion still belongs to 2.
        const promoted = await readPrivateJSON<Web2NativeUpgrade>(
          join(f.dirs.plan, "web2-upgrade.json"), 16 * 1024 ** 2,
        );
        assert.equal(promoted.record.body.generation, 3);
        assert.equal(promoted.previousUpgradeDigest, gen2.upgradeDigest);
        assert.equal(nativeDigest(promoted), journal.upgradeDigest);
        const launch = await readPrivateJSON<Web2LaunchConfiguration>(
          join(f.dirs.plan, "web2-launch.json"), 16 * 1024 ** 2,
        );
        assert.equal(launch.minimumGeneration, 3);
        assert.equal(launch.upgradeDigest, journal.upgradeDigest);
        checkLaunch(launch);
        if (live) {
          assert.equal(journal.targetDigest, targetDigest);
          assert.equal(promoted.record.body.targetDigest, targetDigest);
          assert.equal(journal.appendProfileId, "live-after-study-v1");
        }
        assert.deepEqual(
          await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
            join(f.dirs.plan, "web2-upgrade-completed.json"),
          ),
          gen2.completed,
        );

        const started = await f.docker.readState();
        assert.equal(started.counts.start, before.counts.start + 1);
        assert.equal(started.containers.length, 1);
        assert.equal(started.containers[0]!.Name, "/" + name);
        assert.equal(started.containers[0]!.State.Running, true);
        await waitForUpstreamReady(
          f.upstreamPort, f.upstreamCa, f.upstreamServerName, f.originHost,
        );
        const initialized = await readPrivateJSON<{ generation: number; upgradeDigest: string }>(
          join(f.dirs.readiness, "web2-initialize-receipt.json"),
        );
        assert.equal(initialized.generation, 3);
        assert.equal(initialized.upgradeDigest, journal.upgradeDigest);
        return { journal, manifestHash, counts: started.counts, id: started.containers[0]!.Id };
      };

      if (mode === "stopped-predecessor") {
        const program = f.docker.docker, { Id } = running;
        const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
        const failStart = async () => {
          await execFileAsync(program, ["container", "stop", Id]);
          await writeFile(program, newClient);
          await f.docker.writeState({ ...await f.docker.readState(), injectStartFailure: true });
          const journal = await assertInjectedDockerFailureReached({
            label: "gen2-failed-start", result: await runGen3(), docker: f.docker,
            injectedField: "injectStartFailure", journalPath, expectedJournalPhase: "starting_predecessor",
          });
          // Rollback reads the generation 2 record that the journal names.
          assert(journal?.predecessorDigest);
          const saved = await readPrivateJSON<{ receipt: CompletedWeb2UpgradeReceipt; upgrade: Web2NativeUpgrade }>(
            join(f.dirs.plan, "web2-upgrade-predecessor-" + journal.predecessorDigest + ".json"), 16 * 1024 ** 2,
          );
          assert.equal(canonicalDigest(saved), journal.predecessorDigest);
          assert.deepEqual(saved.receipt, gen2.completed);
          assert.equal(nativeDigest(saved.upgrade), gen2.upgradeDigest);
        };
        await failStart();
        await writeFile(program, oldClient);
        const back = await runOperatorCli(config, "rollback");
        assert.equal(back.exitCode, 0, back.stderr);
        assert.deepEqual((await f.docker.readState()).containers.map((c) => [c.Id, c.State.Running]), [[Id, true]]);
        await assert.rejects(lstat(journalPath), { code: "ENOENT" });
        assert.deepEqual(await readPrivateJSON(completedPath), gen2.completed);
        for (const { path, sha256 } of gen2Files) assert.equal(hash(await readFile(path)), sha256, path);
        // The same upgrade then finishes from the journaled phase, below.
        await failStart();
      }

      let interrupted: Awaited<ReturnType<typeof loseStartReply>> | undefined;
      if (mode === "lost-start") interrupted = await loseStartReply();
      if (mode === "many-objects") {
        // This cut also makes the next run read the backup's manifest again.
        const { result, seconds } = await whileWatchingSite(f, loseStartReply);
        interrupted = result;
        t.diagnostic(`second upgrade: the site was stopped for ${seconds} s`);
      }
      const second = await runGen3();
      assert.equal(second.exitCode, 0, second.stderr);
      const outcome = JSON.parse(second.stdout) as Web2StatePreservingUpgradeOutcome;
      assert.equal(outcome.installationId, f.installationId);
      assert.equal(outcome.previousGeneration, 2);
      assert.equal(outcome.generation, 3);
      assert.equal(outcome.previousReleaseSha256, gen2.completed.releaseSha256);
      assert.equal(outcome.releaseSha256, releaseSha256);
      assert.equal(outcome.originalDigest, gen2.originalNativeDigest);
      assert.notEqual(outcome.upgradeDigest, gen2.upgradeDigest);

      const gen3 = await readVerifiedCompletedWeb2Upgrade({ policy, bootstrap, trust: f.trust });
      assert(gen3);
      assert.equal(gen3.upgradeDigest, outcome.upgradeDigest);
      assert.equal(gen3.completed.previousGeneration, 2);
      assert.equal(gen3.completed.priorPolicyDigest, gen2.completed.successorPolicyDigest);
      assert.equal(gen3.launch.minimumGeneration, 3);
      assert.equal(gen3.upgradePlan.generation, 3);
      assert.equal(gen3.upgrade.previousGeneration, 2);
      assert.equal(gen3.upgrade.previousUpgradeDigest, gen2.upgradeDigest);
      assert.equal(gen3.upgrade.previousPlanDigest, nativeDigest(gen2.upgradePlan));
      assert.equal(gen3.originalPlan.generation, 1);
      assert.equal(gen3.originalNativeDigest, gen2.originalNativeDigest);
      assert.equal(gen3.completed.predecessorBaseline?.samplePost?.postId, f.postId);
      assert.equal(await readFile(originalPath, "utf8"), original);
      assert.equal(await readFile(f.activationFile, "utf8"), activation);
      assert.equal(await readFile(nativePath, "utf8"), nativeOriginal);
      await assertPromoted(gen3.completed, bootstrap, policy);
      if (live) {
        const { bindingPolicy } = await readPrivateJSON<{ bindingPolicy: typeof policy }>(
          boot.backendConfigPath, 16 * 1024 ** 2,
        );
        assert.deepEqual(bindingPolicy.body.live, live);
        assert.equal(bindingPolicy.body.target.livePolicyDigest, canonicalDigest(live));
        assert.equal(gen3.completed.successorPolicyDigest, canonicalDigest(bindingPolicy));
      }

      // The second backup must contain the actual generation-2 boot files.
      const { backupManifestPath, backupManifestSha256 } = gen3.completed;
      assert(backupManifestPath && backupManifestSha256);
      assert.equal(outcome.backupManifestPath, backupManifestPath);
      assert.equal(outcome.backupManifestSha256, backupManifestSha256);
      assert.notEqual(backupManifestPath, firstBackup);
      assert.equal(hash(await readFile(firstBackup)), gen2.completed.backupManifestSha256);
      const bytes = await readFile(backupManifestPath);
      assert.equal(hash(bytes), backupManifestSha256);
      const manifest = JSON.parse(bytes.toString("utf8")) as Web2PreMigrationBackupManifest;
      assert.equal(manifest.previousGeneration, 2);
      assert.equal(manifest.targetGeneration, 3);
      if (live) {
        const { name, sha256 } = gen3Plan.migrations.at(-1)!;
        assert.equal(bootstrap.body.files["sql/" + name], sha256);
        assert.equal(outcome.schemaMigrationMode, "append_only");
        assert.equal(gen3.completed.appendProfileId, "live-after-study-v1");
        assert.equal(manifest.appendProfileId, "live-after-study-v1");
        for (const record of [outcome, gen3.completed, manifest]) {
          assert.deepEqual(record.appendedMigrations, [{ name, sha256 }]);
        }
      }
      if (mode === "many-objects") {
        const inventory = new Map(manifest.objectInventory.map((row) => [row.relativePath, row.sha256]));
        for (const [key, body] of Object.entries(storedObjects))
          assert.equal(inventory.get("r2:" + key), hash(body), key);
        t.diagnostic(`${inventory.size} stored objects, listed in ${bytes.length} bytes`);
      }
      for (const { key, path, sha256 } of gen2Files) {
        const saved = manifest.preservedControlFiles.find((file) => file.key === key);
        assert(saved, key);
        assert.equal(saved.originalPath, path);
        assert.equal(saved.sha256, sha256);
        const copy = join(dirname(backupManifestPath), saved.backupRelPath);
        assert.equal(hash(await readFile(copy)), sha256, key);
      }

      if (interrupted) {
        const { journal, manifestHash, counts, id } = interrupted;
        assert.equal(outcome.upgradeDigest, journal.upgradeDigest);
        assert.equal(gen3.completed.upgradeDigest, journal.upgradeDigest);
        assert.deepEqual(gen3.completed.predecessorBaseline, journal.predecessorBaseline);
        for (const result of [outcome, gen3.completed]) {
          assert.equal(result.backupManifestPath, journal.backupManifestPath);
          assert.equal(result.backupManifestSha256, journal.backupManifestSha256);
        }
        assert(outcome.backupManifestPath);
        assert.equal(hash(await readFile(outcome.backupManifestPath)), manifestHash);
        const recovered = await f.docker.readState();
        assert.deepEqual(recovered.counts, counts);
        assert.equal(recovered.containers.length, 1);
        assert.equal(recovered.containers[0]!.Id, id);
        assert.equal(recovered.containers[0]!.State.Running, true);
        await assert.rejects(() => lstat(journalPath), { code: "ENOENT" });
        await assert.rejects(
          () => lstat(join(f.dirs.plan, "web2-upgrade-staged.json")),
          { code: "ENOENT" },
        );
      }

      if (clock) {
        checkLaunch(gen3.launch);
        assert.equal(gen3.upgradePlan.targetDigest, targetDigest);
        assert.equal(gen3.completed.targetDigest, targetDigest);
        const snapshot = async () => ({
          docker: await f.docker.readState(),
          plan: await hashTree(f.dirs.plan),
          admission: await hashTree(f.dirs.admission),
          maintenance: await hashTree(f.dirs.maintenance),
          resources: await hashTree(f.dirs.resources),
          state: await hashTree(f.dirs.state),
          boot: await Promise.all(gen2Controls.map(async ([, path]) => hash(await readFile(path)))),
        });
        const before = await snapshot();
        const refused = await runOperatorCli(config, "restore-backup", [
          "--expected-manifest-sha256", backupManifestSha256,
        ]);
        assert.notEqual(refused.exitCode, 0);
        assert.match(refused.stderr, /web2_restore_maintenance_transition_forward_only/);
        await assert.rejects(() => lstat(join(f.dirs.plan, "web2-restore-journal.json")), { code: "ENOENT" });
        assert.deepEqual(await snapshot(), before);
      }

      if (mode === "many-objects") {
        // A cut restore leaves its journal, from which the status reads the manifest.
        await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "start" });
        const cut = await runOperatorCli(config, "restore-backup", [
          "--expected-manifest-sha256", backupManifestSha256,
        ]);
        assert.notEqual(cut.exitCode, 0);
        assert.equal((await f.docker.readState()).injectRefusalNoEffect, null, cut.stderr);
        const status = await runOperatorCli(config, "status");
        assert.equal(status.exitCode, 0, status.stderr);
        assert.equal(JSON.parse(status.stdout).state, "restoring");
      }

      if (mode === "restore-backup" || mode === "many-objects") {
        const restore = await runOperatorCli(config, "restore-backup", [
          "--expected-manifest-sha256", backupManifestSha256,
        ]);
        assert.equal(restore.exitCode, 0, restore.stderr);
        const result = JSON.parse(restore.stdout) as Web2RestoreOutcome;
        assert.equal(result.restored, true);
        assert.equal(result.idempotentReplay, false);
        assert.equal(result.installationId, f.installationId);
        assert.equal(result.restoredGeneration, 2);
        assert.equal(result.backupManifestPath, backupManifestPath);
        assert.equal(result.backupManifestSha256, backupManifestSha256);

        const restored = await readVerifiedCompletedWeb2Upgrade({
          policy: f.successorPolicy, bootstrap: f.gen2Bootstrap, trust: f.trust,
        });
        assert(restored);
        assert.deepEqual(restored.completed, gen2.completed);
        await assertPromoted(restored.completed, f.gen2Bootstrap, f.successorPolicy);
        for (const { path, sha256 } of gen2Files) {
          assert.equal(hash(await readFile(path)), sha256, path);
        }
      }
    });
  } finally {
    await restoreWritable(root);
  }
}

for (const lost of ["before the upgrade", "after an interruption"] as const) {
  test(`installed CLI upgrades without the Handshake leaf when it was lost ${lost}, and refuses a changed redirect`, async (t) => {
    const outside = await mkdtemp(join(tmpdir(), "redirect-leaf-"));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const hnsRedirect = await sharedLeaf(outside);
    const f = await createDisposableInstallationFixture(t, { hnsRedirect });
    const journalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
    const notices = (stderr: string) => stderr.split("\n").filter(line => line.includes("hns_redirect_disabled")).map(line => JSON.parse(line));

    // A redirect that the installed policy does not name is a new selection.
    const other = { ...await sharedLeaf(outside), tlsCertSha256: "0".repeat(64) };
    const changed = await f.writeCliConfig({ successorPolicy: signRecord({
      ...f.successorPolicy.body, ingress: { ...f.successorPolicy.body.ingress, hnsRedirect: other },
    }, f.trust, f.signingKey) }, join(f.root, "changed-redirect.json"));
    const refused = await runOperatorCli(changed, "upgrade");
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /hns_tls_cert_changed/);
    assert.equal((await f.docker.readState()).counts.stop, 0);
    await assert.rejects(lstat(journalPath), { code: "ENOENT" });

    if (lost === "after an interruption") {
      const state = await f.docker.readState();
      state.injectLostReply = "stop";
      await f.docker.writeState(state);
      await assertInjectedDockerFailureReached({
        label: "redirect-lost-stop", result: await runOperatorCli(f.cliConfigPath, "upgrade"), docker: f.docker,
        injectedField: "injectLostReply", journalPath, expectedJournalPhase: "stopping",
      });
    }
    await rm(hnsRedirect.tlsCertFile);
    const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.equal(upgraded.exitCode, 0, upgraded.stderr);
    assert.deepEqual(notices(upgraded.stderr), [{ level: "error", event: "hns_redirect_disabled",
      hnsHostname: hnsRedirect.hnsHostname, reason: "ENOENT", action: "continue_without_redirect" }]);
    assert.equal((await f.docker.readState()).counts.stop, 1);
    const completed = await readVerifiedCompletedWeb2Upgrade({
      policy: f.successorPolicy, bootstrap: f.gen2Bootstrap, trust: f.trust,
    });
    assert.equal(completed?.upgradePlan.generation, 2);
  });
}

test("operator CLI reconciles interrupted upgrades, completion-tail file-write boundaries, and durable rollback across failures", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const journalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const stagedPath = join(f.dirs.plan, "web2-upgrade-staged.json");
  const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
  const ingressConfigPath = f.priorPolicy.body.ingress.configurationFile;
  const expectedSuccessorIngress = renderPublicIngress(
    f.successorPolicy.body.ingress,
  );
  const legacyGen1Ingress = expectedSuccessorIngress.replace(
    "  @compressible {\n    not path /api/public/posts/*/audio\n    not header Range *\n  }\n  handle {\n    encode @compressible zstd gzip\n",
    "  handle {\n",
  );
  assert.notEqual(legacyGen1Ingress, expectedSuccessorIngress);
  await writeFile(ingressConfigPath, legacyGen1Ingress, { mode: 0o600 });

  // --- Part A: Durable rollback across failed AND interrupted prior restart ---
  const st0 = await f.docker.readState();
  st0.injectLostReply = "stop";
  await f.docker.writeState(st0);

  const lostStopRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  await assertInjectedDockerFailureReached({
    label: "interrupted-lost-stop",
    result: lostStopRun,
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "stopping",
  });
  assert.equal((await f.docker.readState()).counts.stop, 1);

  // Inject a failed container start during rollback -> journal MUST stay on disk
  // in phase "rolling_back", and forward --action upgrade MUST be refused!
  const stFailRollback = await f.docker.readState();
  stFailRollback.injectStartFailure = true;
  await f.docker.writeState(stFailRollback);

  const failedRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  await assertInjectedDockerFailureReached({
    label: "interrupted-rollback-start-failure",
    result: failedRollback,
    docker: f.docker,
    injectedField: "injectStartFailure",
    journalPath,
    expectedJournalPhase: "rolling_back",
  });

  const forwardDuringRollback = await runOperatorCli(
    f.cliConfigPath,
    "upgrade",
  );
  assert.notEqual(forwardDuringRollback.exitCode, 0);
  assert.match(
    forwardDuringRollback.stderr,
    /web2_upgrade_rollback_in_progress/,
  );

  // Inject a LOST start reply during rollback retry -> gen-1 actually starts,
  // reply is lost -> journal MUST STILL stay on disk in phase "rolling_back"!
  const stLostRollbackStart = await f.docker.readState();
  stLostRollbackStart.injectLostReply = "start";
  await f.docker.writeState(stLostRollbackStart);

  const interruptedRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  await assertInjectedDockerFailureReached({
    label: "interrupted-rollback-lost-start",
    result: interruptedRollback,
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "rolling_back",
  });
  const startsAfterInterruptedRollback = (await f.docker.readState()).counts
    .start;

  // Retry --action rollback -> reconciles already-running gen-1 WITHOUT a duplicate
  // container start, confirms running, and ONLY THEN deletes journal & staged files!
  const completedRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  assert.equal(completedRollback.exitCode, 0, completedRollback.stderr);
  assert.equal(
    (await f.docker.readState()).counts.start,
    startsAfterInterruptedRollback,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(() => lstat(stagedPath), /ENOENT/);
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );

  // --- Part B: Interrupted upgrade recovery across lost stop, rm, create, start ---
  const baseCounts = (await f.docker.readState()).counts;

  // 1b. No-effect refusal on stop leaves gen-1 running and journal in "stopping";
  //     retry then executes stop once cleanly!
  const sNoEffectStop = await f.docker.readState();
  sNoEffectStop.injectRefusalNoEffect = "stop";
  await f.docker.writeState(sNoEffectStop);
  assert.notEqual(
    (await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode,
    0,
  );
  assert.equal((await f.docker.readState()).counts.stop, baseCounts.stop);
  assert.equal((await f.docker.readState()).containers[0]?.State.Running, true);

  // 2. Lost stop reply -> retry reclaims stale maintenance guard without duplicate stop.
  const s1 = await f.docker.readState();
  s1.injectLostReply = "stop";
  await f.docker.writeState(s1);
  assert.notEqual(
    (await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode,
    0,
  );
  assert.equal(
    (await readPrivateJSON<Web2UpgradeJournal>(journalPath)).phase,
    "stopping",
  );
  assert.equal((await f.docker.readState()).counts.stop, baseCounts.stop + 1);

  // 2b. Rollback with a mismatched priorPolicyDigest MUST refuse (bound to journal!).
  const wrongPriorBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.priorPolicy.body),
    issuedAt: f.priorPolicy.body.issuedAt + 1,
  };
  const wrongPriorCfg = join(f.root, "wrong-prior-rollback.json");
  await f.writeCliConfig(
    { priorPolicy: signRecord(wrongPriorBody, f.trust, f.signingKey) },
    wrongPriorCfg,
  );
  const wrongPriorRollback = await runOperatorCli(wrongPriorCfg, "rollback");
  assert.notEqual(wrongPriorRollback.exitCode, 0);
  assert.match(wrongPriorRollback.stderr, /web2_upgrade_journal_conflict/);

  // 3. No-effect create refusal then lost create reply -> test full pre-start rollback
  //    AFTER prior retirement, Stage 4 commit, AND unstarted gen-2 creation!
  //    Removes unstarted gen-2 (Status==="created"), restores backed-up gen-1 admission
  //    and launch config, recreates and starts gen-1, and verifies gen-1 serves HTTPS!
  const sCreateFail = await f.docker.readState();
  sCreateFail.injectRefusalNoEffect = "create";
  await f.docker.writeState(sCreateFail);
  await assertInjectedDockerFailureReached({
    label: "interrupted-create-refusal",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath,
    expectedJournalPhase: "creating",
  });
  assert.equal((await f.docker.readState()).containers.length, 0);
  // Now let create succeed with a lost reply so gen-2 exists in Status==="created" (never started!).
  const sCreateLostBeforeRollback = await f.docker.readState();
  sCreateLostBeforeRollback.injectLostReply = "create";
  await f.docker.writeState(sCreateLostBeforeRollback);
  await assertInjectedDockerFailureReached({
    label: "interrupted-create-lost-before-rollback",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "creating",
  });
  assert.equal((await f.docker.readState()).containers.length, 1);
  assert.equal((await f.docker.readState()).containers[0]!.State.Status, "created");
  // Confirm Stage 4 already overwrote launch config to generation 2 and promoted
  // ingress.Caddyfile to the successor render while preserving backups!
  assert.equal(
    (
      await readPrivateJSON<Web2LaunchConfiguration>(
        join(f.dirs.plan, "web2-launch.json"),
      )
    ).minimumGeneration,
    2,
  );
  assert.equal(
    await readFile(ingressConfigPath, "utf8"),
    expectedSuccessorIngress,
  );
  const postCommitRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  assert.equal(postCommitRollback.exitCode, 0, postCommitRollback.stderr);
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(
    () => lstat(join(f.dirs.plan, "web2-upgrade-prior-ingress.caddyfile")),
    /ENOENT/,
  );
  assert.equal(
    await readFile(ingressConfigPath, "utf8"),
    legacyGen1Ingress,
    "post-commit rollback must restore prior ingress.Caddyfile byte-for-byte",
  );
  assert.equal(
    (
      await readPrivateJSON<Web2LaunchConfiguration>(
        join(f.dirs.plan, "web2-launch.json"),
      )
    ).minimumGeneration,
    1,
  );
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );

  // 4. Now drive a fresh upgrade through lost stop -> lost rm -> lost create -> lost start!
  const postRollbackCounts = (await f.docker.readState()).counts;
  const sStop2 = await f.docker.readState();
  sStop2.injectLostReply = "stop";
  await f.docker.writeState(sStop2);
  await assertInjectedDockerFailureReached({
    label: "interrupted-stop2-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "stopping",
  });
  assert.equal(
    (await f.docker.readState()).counts.stop,
    postRollbackCounts.stop + 1,
  );

  const sRm2 = await f.docker.readState();
  sRm2.injectLostReply = "rm";
  await f.docker.writeState(sRm2);
  await assertInjectedDockerFailureReached({
    label: "interrupted-rm2-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "retiring_prior",
  });
  assert.equal(
    (await f.docker.readState()).counts.stop,
    postRollbackCounts.stop + 1,
  );
  assert.equal(
    (await f.docker.readState()).counts.rm,
    postRollbackCounts.rm + 1,
  );

  const s3 = await f.docker.readState();
  s3.injectLostReply = "create";
  await f.docker.writeState(s3);
  await assertInjectedDockerFailureReached({
    label: "interrupted-create3-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "creating",
  });
  assert.equal(
    (await f.docker.readState()).counts.rm,
    postRollbackCounts.rm + 1,
  );
  assert.equal(
    (await f.docker.readState()).counts.create,
    postRollbackCounts.create + 1,
  );

  const s4 = await f.docker.readState();
  s4.injectLostReply = "start";
  await f.docker.writeState(s4);
  await assertInjectedDockerFailureReached({
    label: "interrupted-start4-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "starting",
  });
  assert.equal(
    (await f.docker.readState()).counts.create,
    postRollbackCounts.create + 1,
  );
  assert.equal(
    (await f.docker.readState()).counts.start,
    postRollbackCounts.start + 1,
  );

  // 4b. Rollback racing live initialization (immediately in phase "starting", even
  //     if web2-initialize-receipt.json has not been persisted yet!) MUST refuse!
  const initReceiptPath = join(f.dirs.readiness, "web2-initialize-receipt.json");
  await rm(initReceiptPath, { force: true });
  const rollbackRacingInit = await runOperatorCli(f.cliConfigPath, "rollback");
  assert.notEqual(rollbackRacingInit.exitCode, 0);
  assert.match(
    rollbackRacingInit.stderr,
    /web2_upgrade_rollback_past_start_boundary/,
  );

  // Wait for gen-2 to finish maintenance.bootstrap initialize (D1 transitioned!).
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );
  assert.equal(
    (await readPrivateJSON<{ upgradeDigest: string }>(initReceiptPath))
      .upgradeDigest.length,
    64,
  );

  // 4c. Simulate crash AFTER D1 committed and BEFORE web2-initialize-receipt.json
  //     was written: stop gen-2 AND remove web2-initialize-receipt.json while journal
  //     is in "starting". Absence of the receipt MUST NOT allow rollback to gen-1!
  const gen2IdBeforeCrash = (await f.docker.readState()).containers[0]!.Id;
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    gen2IdBeforeCrash,
  ]);
  await rm(initReceiptPath, { force: true });
  const rollbackMissingReceipt = await runOperatorCli(
    f.cliConfigPath,
    "rollback",
  );
  assert.notEqual(rollbackMissingReceipt.exitCode, 0);
  assert.match(
    rollbackMissingReceipt.stderr,
    /web2_upgrade_rollback_past_start_boundary/,
  );

  // 5. Forward retry in "starting" restarts gen-2 cleanly -> idempotent D1
  //    upgradeWeb2Schema succeeds -> writes web2-initialize-receipt.json -> passes!
  const countsBeforeRecoveryStart = (await f.docker.readState()).counts;
  const finalRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(finalRun.exitCode, 0, finalRun.stderr);
  const outcome = JSON.parse(
    finalRun.stdout.trim(),
  ) as Web2StatePreservingUpgradeOutcome;
  const countsAtCompletion = (await f.docker.readState()).counts;
  assert.deepEqual(countsAtCompletion, {
    create: countsBeforeRecoveryStart.create,
    start: countsBeforeRecoveryStart.start + 1,
    stop: countsBeforeRecoveryStart.stop,
    rm: countsBeforeRecoveryStart.rm,
  });
  assert.equal(
    (await readPrivateJSON<{ upgradeDigest: string }>(initReceiptPath))
      .upgradeDigest,
    outcome.upgradeDigest,
  );

  // --- Part C: Explicit file-write boundary tests on the completion tail (Probes B, C, D) ---
  const savedCompletedReceipt = await readFile(completedPath, "utf8");
  const parsedReceipt = JSON.parse(
    savedCompletedReceipt,
  ) as CompletedWeb2UpgradeReceipt;
  const syntheticCompletedJournal: Web2UpgradeJournal = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    installationId: parsedReceipt.installationId,
    durableScope: parsedReceipt.durableScope,
    originalPlanDigest: parsedReceipt.originalPlanDigest,
    originalNativeDigest: parsedReceipt.originalDigest,
    previousGeneration: parsedReceipt.previousGeneration,
    targetGeneration: parsedReceipt.generation,
    previousReleaseSha256: parsedReceipt.previousReleaseSha256,
    targetReleaseSha256: parsedReceipt.releaseSha256,
    priorPolicyDigest: parsedReceipt.priorPolicyDigest,
    successorPolicyDigest: parsedReceipt.successorPolicyDigest,
    successorBootstrapDigest: parsedReceipt.successorBootstrapDigest,
    controllerApprovalDigest: parsedReceipt.controllerApprovalDigest,
    targetDigest: parsedReceipt.targetDigest,
    predecessorBaseline: parsedReceipt.predecessorBaseline,
    backupManifestPath: parsedReceipt.backupManifestPath,
    backupManifestSha256: parsedReceipt.backupManifestSha256,
    phase: "completed",
    upgradeDigest: parsedReceipt.upgradeDigest,
  };

  // Probe B: Crash between rm(staged) and rm(journal) with journal.phase="completed" and no completedPath.
  // Must NOT re-sign, must NOT regress phase, must NOT leave maintenance-guard.json!
  await rm(completedPath);
  await writeFile(
    journalPath,
    JSON.stringify(syntheticCompletedJournal, null, 2) + "\n",
    { mode: 0o600 },
  );
  const boundary1Run = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(boundary1Run.exitCode, 0, boundary1Run.stderr);
  assert.deepEqual(
    JSON.parse(boundary1Run.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  assert.equal(
    (await readPrivateJSON<CompletedWeb2UpgradeReceipt>(completedPath))
      .upgradeDigest,
    outcome.upgradeDigest,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(
    () => lstat(join(f.dirs.maintenance, "maintenance-guard.json")),
    /ENOENT/,
  );
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);

  // Probe D: Crash after advance("completed") with staged present and no completedPath.
  await rm(completedPath);
  await writeFile(
    journalPath,
    JSON.stringify(syntheticCompletedJournal, null, 2) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    stagedPath,
    JSON.stringify({ schema: "lingering-staging-file" }) + "\n",
    { mode: 0o600 },
  );
  const probeDRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(probeDRun.exitCode, 0, probeDRun.stderr);
  assert.deepEqual(
    JSON.parse(probeDRun.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  assert.equal(
    (await readPrivateJSON<CompletedWeb2UpgradeReceipt>(completedPath))
      .upgradeDigest,
    outcome.upgradeDigest,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(() => lstat(stagedPath), /ENOENT/);
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);

  // Boundary 2: Crash AFTER web2-upgrade-completed.json written BEFORE transient journal/staging cleanup.
  await writeFile(
    journalPath,
    JSON.stringify(syntheticCompletedJournal, null, 2) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    stagedPath,
    JSON.stringify({ schema: "lingering-staging-file" }) + "\n",
    { mode: 0o600 },
  );
  const boundary2Run = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(boundary2Run.exitCode, 0, boundary2Run.stderr);
  assert.deepEqual(
    JSON.parse(boundary2Run.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(() => lstat(stagedPath), /ENOENT/);
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);

  // Probe C rerun: Lost success reply AFTER clean completion (only web2-upgrade-completed.json remains).
  const boundary3Run = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(boundary3Run.exitCode, 0, boundary3Run.stderr);
  assert.deepEqual(
    JSON.parse(boundary3Run.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  assert.equal(
    await readFile(ingressConfigPath, "utf8"),
    expectedSuccessorIngress,
    "completed upgrade must leave ingress.Caddyfile matching successor renderPublicIngress",
  );
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);
});
