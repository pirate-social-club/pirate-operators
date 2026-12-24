/** Upgrading a populated Branch B installation in place, through the supported
 * operator command, without losing what its people already have. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { generatePrivateKey } from "viem/accounts";
import {
  fetchCommunityDanceRendererSocket,
  verifyCommunityDanceRendererSocket,
} from "../deploy/linux/community-dance-renderer-socket.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  readPrivateJSON,
  signRecord,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import type { Web2PreMigrationBackupManifest } from "../deploy/linux/web2-append-only-backup.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { resolveWeb2ServiceBootCommand } from "../deploy/linux/web2-service-boot.ts";
import type { Web2LocalInstallationConfiguration } from "../deploy/linux/web2-service.ts";
import { leaseDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";
import type {
  CompletedWeb2UpgradeReceipt,
  Web2UpgradeJournal,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import {
  createBranchBInstallation,
  type BranchBInstallation,
} from "./fixtures/web2-branch-b-installation.ts";
import {
  OPERATOR_CLI_SCRIPT,
  assertCliRefusal,
  assertInjectedDockerFailureReached,
  runOperatorCli,
} from "./fixtures/web2-upgrade-installation.ts";

const runningContainers = async (f: BranchBInstallation) =>
  (await f.docker.readState()).containers
    .filter((row) => row.State.Running)
    .map((row) => ({ id: row.Id, image: row.Image }));
/** Every live Dance renderer of this installation, whoever started it. */
const renderers = async (f: BranchBInstallation) => {
  const configuration = join(f.wizardDir, "dance-renderer/config.json");
  const pids: number[] = [];
  for (const id of await readdir("/proc")) {
    if (!/^[0-9]+$/.test(id)) continue;
    const argv = await readFile(`/proc/${id}/cmdline`, "utf8").catch(() => "");
    if (argv.split("\0").at(-2) === configuration) pids.push(Number(id));
  }
  return pids;
};
const rendererAnswers = async (readbackKeyFile: string) => {
  try {
    const health = await fetchCommunityDanceRendererSocket(
      await verifyCommunityDanceRendererSocket(readbackKeyFile),
      new Request("https://community-dance-renderer.internal/health"),
    );
    return health.ok;
  } catch {
    return false;
  }
};
/** A real renderer that nothing supervises, as a killed command leaves one. */
async function unsupervisedRenderer(
  t: TestContext,
  configuration: string,
  readbackKeyFile: string,
) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(
        new URL(
          "../deploy/linux/community-dance-renderer-main.ts",
          import.meta.url,
        ),
      ),
      configuration,
    ],
    { detached: true, stdio: "ignore" },
  );
  t.after(() => child.kill("SIGKILL"));
  const running = async () =>
    child.exitCode === null &&
    child.signalCode === null &&
    (await rendererAnswers(readbackKeyFile));
  while (!(await running())) {
    assert.equal(child.exitCode, null, "the renderer exited before answering");
    await delay(50);
  }
  return running;
}
const applicationText = (graph: NativeGraph, name: string) =>
  graph.applicationBindings.find((binding) => binding.name === name)?.text;
const launchGraph = async (f: BranchBInstallation) =>
  (
    await readPrivateJSON<Web2LaunchConfiguration>(
      join(f.dirs.plan, "web2-launch.json"),
    )
  ).release.body.graph;

/** Everything a person could notice missing, read once generation 4 is up. */
async function populated(f: BranchBInstallation) {
  const seen = await f.observe();
  for (const [label, read] of Object.entries(seen))
    assert.equal(read.status, 200, `${label}: ${JSON.stringify(read.body)}`);
  const items = (label: string, key: string) =>
    (seen[label]!.body as Record<string, unknown[]>)[key]!.length;
  assert.equal(items("public feed", "posts"), 1);
  assert.equal(items("owner activity", "items"), 1);
  assert.equal(items("study results", "items"), 1);
  assert.equal(items("karaoke results", "items"), 1);
  assert.equal(items("dance catalogue", "choices"), 1);
  for (const [label, bytes] of [
    ["public song audio", f.song.audioBytes],
    ["instrumental stem", f.stemBytes.instrumental],
    ["dance video", f.rendition],
  ] as const)
    assert.equal(
      seen[label]!.body,
      createHash("sha256").update(bytes).digest("hex"),
      label,
    );
  return seen;
}

/** Not people's data: release lineage, and how far the chain has been read. */
const MOVING_TABLES = new Set([
  "_pirate_web2_schema",
  "_pirate_linux_migrations",
  "chain_scan_state",
]);
function assertRowsPreserved(
  before: Record<string, unknown[]>,
  after: Record<string, unknown[]>,
) {
  const lost = Object.entries(before)
    .filter(([table]) => !MOVING_TABLES.has(table))
    .flatMap(([table, rows]) =>
      rows
        .filter((row) => !(after[table] ?? []).includes(row))
        .map((row) => `${table}: ${String(row).slice(0, 400)}`),
    );
  assert.deepEqual(lost, []);
}

test(
  "a Branch B upgrade refuses, with generation 4 still serving, whatever it could not carry forward",
  { timeout: 600_000 },
  async (t) => {
    const f = await createBranchBInstallation(t);
    const before = await populated(f);
    const files = await f.storedFiles();
    const untouched = { create: 0, start: 0, stop: 0, rm: 0 };

    const resign = (
      change: (policy: Web2RuntimeBindingPolicy) => void,
    ): SignedRecord<Web2RuntimeBindingPolicy> => {
      const policy = structuredClone(f.gen5PolicyBody);
      change(policy);
      return signRecord(policy, f.trust, f.signingKey);
    };
    const refuses = async (
      label: string,
      expectedErrorId: string,
      overrides: Parameters<BranchBInstallation["writeOperation"]>[0],
    ) => {
      const running = await runningContainers(f);
      const result = await runOperatorCli(
        await f.writeOperation(overrides),
        "upgrade",
      );
      await assertCliRefusal({
        label,
        result,
        expectedErrorId,
        journalPath: f.journalPath,
        expectedJournalPhase: null,
      });
      assert.deepEqual(await runningContainers(f), running, label);
      assert.deepEqual((await f.docker.readState()).counts, untouched, label);
      return result;
    };

    await refuses("new Study release hash", "web2_upgrade_study_profile_changed", {
      successorPolicy: resign((policy) => {
        policy.privatePractice!.learning!.releaseHash = "0x" + "9".repeat(64);
      }),
    });
    await refuses("new Dance rules", "web2_upgrade_dance_policy_changed", {
      successorPolicy: resign((policy) => {
        policy.privatePractice!.dance!.policy.rubricText = "Anything goes.";
      }),
    });
    await refuses(
      "new Karaoke result signer",
      "web2_upgrade_karaoke_operator_changed",
      {
        successorPolicy: resign((policy) => {
          policy.privatePractice!.learning!.karaokeOperator.address =
            f.member.wallet;
        }),
      },
    );
    // A usable key, under the declared address of the one it replaced.
    const otherKey = generatePrivateKey();
    const otherKeyFile = join(f.dirs.secrets, "another-operator.key");
    await writeFile(otherKeyFile, otherKey, { mode: 0o600 });
    const otherSigner = await refuses(
      "another operator key behind the same address",
      "web2_upgrade_operator_signer_mismatch",
      {
        successorPolicy: resign((policy) => {
          policy.privatePractice!.learning!.karaokeOperator.operatorKeyFile =
            otherKeyFile;
        }),
      },
    );
    assert(
      !(otherSigner.stdout + otherSigner.stderr).includes(otherKey.slice(2)),
      "the refusal repeats no key material",
    );
    await refuses("private practice left out", "web2_upgrade_study_profile_changed", {
      successorPolicy: resign((policy) => {
        delete policy.privatePractice;
      }),
    });
    await refuses("names left out", "web2_upgrade_pirate_names_changed", {
      successorPolicy: resign((policy) => {
        delete policy.pirateNames;
      }),
    });
    await refuses("names under another key", "web2_upgrade_pirate_names_changed", {
      successorPolicy: resign((policy) => {
        if (policy.pirateNames?.enabled) policy.pirateNames.keyId = "replaced";
      }),
    });
    // A killed command left this installation's renderer running. While nothing
    // can say whose it is, no renderer is signalled and nothing else happens.
    const rendererFile = join(f.wizardDir, "dance-renderer/config.json");
    const rendererConfiguration = await readFile(rendererFile, "utf8");
    const abandoned = await unsupervisedRenderer(
      t,
      rendererFile,
      f.readbackKeyFile,
    );
    for (const [label, damage] of [
      ["malformed", () => writeFile(rendererFile, "{")],
      ["not private", () => chmod(rendererFile, 0o644)],
      ["missing", () => rm(rendererFile)],
    ] as const) {
      await damage();
      await refuses(
        `renderer configuration ${label}`,
        "community_dance_renderer_ownership_uncertain",
        {},
      );
      assert(await abandoned(), label);
      await writeFile(rendererFile, rendererConfiguration);
      await chmod(rendererFile, 0o600);
    }

    // Nor is any renderer signalled for a policy that the same issuer signed
    // for another installation, or that only names another one's socket.
    const neighbour = join(f.root, "neighbour");
    const neighbourKeyFile = join(neighbour, "readback.key");
    const neighbourConfiguration = join(neighbour, "config.json");
    await mkdir(neighbour, { mode: 0o700 });
    await writeFile(neighbourKeyFile, "key", { mode: 0o600 });
    await writeFile(
      neighbourConfiguration,
      JSON.stringify({
        ...JSON.parse(rendererConfiguration),
        readbackKeyFile: neighbourKeyFile,
        tempRoot: join(neighbour, "tmp"),
        audioCacheDir: join(neighbour, "audio-cache"),
      }),
      { mode: 0o600 },
    );
    const neighbouring = await unsupervisedRenderer(
      t,
      neighbourConfiguration,
      neighbourKeyFile,
    );
    const namingNeighbour = (
      policy: SignedRecord<Web2RuntimeBindingPolicy>,
      ids: (body: Web2RuntimeBindingPolicy) => { installationId: string }[],
    ) => {
      const body = structuredClone(policy.body);
      for (const part of ids(body)) part.installationId = "linux-web2-neighbour";
      body.graph.readbackKeyFile = neighbourKeyFile;
      return signRecord(body, f.trust, f.signingKey);
    };
    const every = (body: Web2RuntimeBindingPolicy) => [
      body,
      body.target,
      body.graph,
    ];
    const graphOnly = (body: Web2RuntimeBindingPolicy) => [body.graph];
    // The neighbour's service, if it also claimed this installation's identity.
    // Only the control directory, whose lease is held, tells the two apart.
    const neighbourService = join(neighbour, "web2-local-installation.json");
    const neighbourPrior = namingNeighbour(f.gen4Policy, () => []);
    const neighbourSuccessor = namingNeighbour(f.gen5Policy, () => []);
    await mkdir(join(neighbour, "service-secrets"), { mode: 0o700 });
    await writeFile(
      join(neighbour, "service-secrets/backend.json"),
      JSON.stringify({
        ...JSON.parse(
          await readFile(
            join(dirname(f.serviceConfigurationFile), "service-secrets/backend.json"),
            "utf8",
          ),
        ),
        controlDirectory: neighbour,
        bindingPolicy: neighbourPrior,
      }),
      { mode: 0o600 },
    );
    for (const [label, expected, overrides] of [
      [
        "policy for another installation",
        "web2_upgrade_policy_invalid",
        { successorPolicy: namingNeighbour(f.gen5Policy, every) },
      ],
      [
        "graph for another installation",
        "web2_upgrade_policy_invalid",
        { successorPolicy: namingNeighbour(f.gen5Policy, graphOnly) },
      ],
      [
        "successor socket in another installation",
        "web2_upgrade_dance_renderer_socket_changed",
        { successorPolicy: neighbourSuccessor },
      ],
      [
        "prior socket in another installation",
        "web2_upgrade_dance_renderer_socket_changed",
        { priorPolicy: neighbourPrior },
      ],
      [
        "service in another installation",
        "web2_upgrade_service_boot_entry_mismatch",
        {
          serviceConfigurationFile: neighbourService,
          priorPolicy: neighbourPrior,
          successorPolicy: neighbourSuccessor,
        },
      ],
    ] as const) {
      await refuses(label, expected, overrides);
      assert(await neighbouring(), label);
      assert(await abandoned(), label);
    }

    // With its configuration back it is plainly this installation's, so the
    // next command ends it and leaves the other one alone, though refused too.
    await refuses("private practice left out again", "web2_upgrade_study_profile_changed", {
      successorPolicy: resign((policy) => {
        delete policy.privatePractice;
      }),
    });
    assert.deepEqual(await renderers(f), []);
    assert(await neighbouring());

    // Without the boot entry nobody owns the Dance renderer the successor
    // needs. Everything is signed and staged by then, but nothing is stopped.
    const running = await runningContainers(f);
    await assertCliRefusal({
      label: "no Dance renderer",
      result: await runOperatorCli(
        await f.writeOperation({
          serviceConfigurationFile: undefined,
          allowHeadlessWithoutServiceBoot: true,
        }),
        "upgrade",
      ),
      expectedErrorId: "web2_upgrade_dance_renderer_required",
      journalPath: f.journalPath,
      expectedJournalPhase: "staged",
    });
    assert.deepEqual(await runningContainers(f), running);
    assert.deepEqual((await f.docker.readState()).counts, untouched);

    // Going back from there discards what was staged and stops nothing.
    const rolledBack = await runOperatorCli(
      await f.writeOperation(),
      "rollback",
    );
    assert.equal(rolledBack.exitCode, 0, rolledBack.stderr);
    await assert.rejects(lstat(f.journalPath), { code: "ENOENT" });
    assert.deepEqual(await runningContainers(f), running);
    assert.equal((await f.docker.readState()).counts.stop, 0);

    assert.deepEqual(await f.observe(), before);
    assert.deepEqual(await f.storedFiles(), files);
  },
);

test(
  "a populated Branch B installation upgrades in place through interruption, retry, rollback and restart",
  { timeout: 900_000 },
  async (t) => {
    const f = await createBranchBInstallation(t);
    const before = await populated(f);
    const rows = await f.storedRows();
    const files = await f.storedFiles();
    const operation = await f.writeOperation();
    const upgrade = async () => {
      await f.writeOperation();
      return runOperatorCli(operation, "upgrade");
    };
    // Read directly: the running command replaces this file as it advances.
    const journal = async () =>
      JSON.parse(await readFile(f.journalPath, "utf8")) as Web2UpgradeJournal;
    const gen4Graph = await launchGraph(f);

    // The key agent signs the successor plan only for the policy its host
    // admits. Admitting the wrong one leaves generation 4 running.
    await writeFile(f.gen5PolicyFile, JSON.stringify(f.gen4Policy) + "\n", {
      mode: 0o600,
    });
    await assertCliRefusal({
      label: "key agent admits another policy",
      result: await upgrade(),
      expectedErrorId: "web2_record_signing_denied",
      journalPath: f.journalPath,
      expectedJournalPhase: "prepared",
    });
    assert.equal((await f.docker.readState()).counts.stop, 0);
    await writeFile(f.gen5PolicyFile, JSON.stringify(f.gen5Policy) + "\n", {
      mode: 0o600,
    });

    // Killed outright while copying the stopped database, after its renderer
    // had already crashed and been replaced. The replacement outlives it.
    const started = (nodeArguments: string[] = []) => {
      const child = spawn(
        process.execPath,
        [
          ...nodeArguments,
          OPERATOR_CLI_SCRIPT,
          "--config",
          operation,
          "--action",
          "upgrade",
        ],
        { stdio: "ignore" },
      );
      return { child, exited: once(child, "exit") };
    };
    t.after(async () => {
      for (const pid of await renderers(f)) process.kill(pid, "SIGKILL");
    });
    const killed = started();
    const past = async (...phases: Web2UpgradeJournal["phase"][]) => {
      while (
        killed.child.exitCode === null &&
        phases.includes((await journal()).phase)
      )
        await delay(20);
    };
    await past("prepared", "staged");
    const [crashed] = await renderers(f);
    process.kill(crashed!, "SIGKILL");
    let replacement: number | undefined;
    while (killed.child.exitCode === null && !replacement) {
      await delay(20);
      replacement = (await renderers(f)).find((pid) => pid !== crashed);
    }
    await past("stopping", "stopped");
    killed.child.kill("SIGKILL");
    await killed.exited;
    assert.equal(killed.child.signalCode, "SIGKILL");
    assert.deepEqual(await runningContainers(f), []);
    assert.deepEqual(await renderers(f), [replacement]);

    // Retried, and stopped again by Docker just before generation 5 exists.
    const interrupt = await f.docker.readState();
    interrupt.injectRefusalNoEffect = "create";
    await f.docker.writeState(interrupt);
    await assertInjectedDockerFailureReached({
      label: "successor container refused",
      result: await upgrade(),
      docker: f.docker,
      injectedField: "injectRefusalNoEffect",
      journalPath: f.journalPath,
      expectedJournalPhase: "creating",
    });
    assert.deepEqual(await renderers(f), [], "the retry ended the one it found");
    assert(!(await rendererAnswers(f.readbackKeyFile)));

    // The operator goes back. Generation 4 needs the renderer to start too.
    const rolledBack = await runOperatorCli(operation, "rollback");
    assert.equal(rolledBack.exitCode, 0, rolledBack.stderr);
    assert.deepEqual(
      (await runningContainers(f)).map((row) => row.image),
      [f.gen4Policy.body.target.containers[0]!.imageId],
    );
    assert.deepEqual(await f.observe(), before);
    assert.deepEqual(await launchGraph(f), gen4Graph);

    // And forward again, killed the moment the upgrade is recorded complete.
    const receipt = join(f.dirs.plan, "web2-upgrade-completed.json");
    const killOnReceipt = join(f.root, "kill-on-receipt.mjs");
    await writeFile(
      killOnReceipt,
      `import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        await rename(from, to);
        if (to === ${JSON.stringify(receipt)}) process.kill(process.pid, "SIGKILL");
      };
      syncBuiltinESMExports();
      `,
    );
    const finishing = started(["--import", killOnReceipt]);
    await finishing.exited;
    assert.equal(finishing.child.signalCode, "SIGKILL");
    await lstat(receipt);
    assert.equal((await journal()).phase, "starting");
    assert.equal((await renderers(f)).length, 1);

    // Running it again only finishes the record, and ends that renderer too.
    const completed = await upgrade();
    assert.equal(completed.exitCode, 0, completed.stderr);
    assert.deepEqual(await renderers(f), []);
    const [successor, ...others] = await runningContainers(f);
    assert.deepEqual(others, []);
    assert.equal(
      successor!.image,
      f.gen5Policy.body.target.containers[0]!.imageId,
    );
    await assert.rejects(lstat(f.journalPath), { code: "ENOENT" });
    const finished = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
      receipt,
    );

    // Nobody signed in again, and nothing anyone could read has changed.
    assert.deepEqual(await f.observe(), before);
    assertRowsPreserved(rows, await f.storedRows());
    assert.deepEqual(await f.storedFiles(), files);
    const boot = await resolveWeb2ServiceBootCommand(f.serviceConfigurationFile);
    assert.equal(boot.releaseRoot, f.gen5Bootstrap.body.root);

    // Names, practice profiles and the publishing attachment are the ones
    // generation 4 signed; only the release underneath them moved.
    const gen5Graph = await launchGraph(f);
    assert.equal(gen5Graph.releaseRoot, f.gen5Bootstrap.body.root);
    assert.deepEqual(
      gen5Graph.applicationBindings,
      gen4Graph.applicationBindings,
    );
    for (const name of [
      "PIRATE_NAMES_PROXY_CONFIG_JSON",
      "STUDY_PRIVATE_V5_PROFILE",
      "DANCE_PRIVATE_V2_POLICY_JSON",
      "WEB2_PUBLISHING_ATTACHMENT_JSON",
    ])
      assert(applicationText(gen5Graph, name), name);
    assert.deepEqual(gen5Graph.secretBindings, gen4Graph.secretBindings);
    assert.deepEqual(gen5Graph.actors, gen4Graph.actors);

    // Only Study's grader v5 was added, and the database was backed up first.
    assert(finished.backupManifestPath && finished.backupManifestSha256);
    const manifestBytes = await readFile(finished.backupManifestPath);
    assert.equal(
      createHash("sha256").update(manifestBytes).digest("hex"),
      finished.backupManifestSha256,
    );
    const manifest = JSON.parse(
      manifestBytes.toString("utf8"),
    ) as Web2PreMigrationBackupManifest;
    assert.deepEqual(
      manifest.appendedMigrations.map((migration) => migration.name),
      ["0028_study_grader_v5.sql"],
    );
    assert.equal(manifest.trialRestoreVerified.applicationDatabaseVerified, true);

    // Running the command again finds the finished upgrade and touches nothing.
    const counts = (await f.docker.readState()).counts;
    const replayed = await upgrade();
    assert.equal(replayed.exitCode, 0, replayed.stderr);
    assert.deepEqual((await f.docker.readState()).counts, counts);

    // The control service resumes generation 5, twice, beside a Wizard journal
    // that still records the reselection which installed generation 4.
    const { runtimeProfileFile } =
      await readPrivateJSON<Web2LocalInstallationConfiguration>(
        f.serviceConfigurationFile,
      );
    const { frontPort, innerPort } = await readPrivateJSON<{
      frontPort: number;
      innerPort: number;
    }>(runtimeProfileFile);
    const readListener = async (port: number) => {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { connection: "close" },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      return response.text();
    };
    for (const attempt of ["first", "second"]) {
      // The profile owns both ports even while the listeners are stopped.
      await assert.rejects(async () => {
        const competing = await leaseDistinctLoopbackPorts(1, {
          candidatePorts: [frontPort, innerPort],
        });
        await competing.release();
      }, /distinct_loopback_ports_exhausted/);
      const service = await f.restartControlService(
        f.gen5Bootstrap,
        f.gen5Policy,
      );
      try {
        assert((await readListener(frontPort)).includes('action="/pair"'));
        assert.equal(await readListener(innerPort), "ok");
        await verifyCommunityDanceRendererSocket(f.readbackKeyFile);
        assert.equal((await renderers(f)).length, 1);
        assert.deepEqual(await f.observe(), before, `${attempt} restart`);
      } finally {
        await service.close();
      }
    }
    assert.deepEqual(await runningContainers(f), [successor]);
    const wizard = await f.reopenJournal();
    assert.deepEqual(wizard.installationReselection, f.reselection);
    assert.equal(wizard.installPlan?.planDigest, f.gen4Plan.planDigest);

    // The retired generation's service cannot come back over the successor.
    await assert.rejects(
      f.restartControlService(f.gen4Bootstrap, f.gen4Policy),
      { code: "web2_service_stale_policy_after_upgrade" },
    );
    assert.deepEqual(await runningContainers(f), [successor]);

    // The container restarts on its own from the same durable state.
    await f.stopContainer(successor!.id);
    const renderer = await f.restartControlService(
      f.gen5Bootstrap,
      f.gen5Policy,
    );
    try {
      assert.deepEqual(await runningContainers(f), [successor]);
      assert.deepEqual(await f.observe(), before);
    } finally {
      await renderer.close();
    }

    // That backup is a real way back: generation 4 returns with everything.
    const restored = await runOperatorCli(
      await f.writeOperation(),
      "restore-backup",
    );
    assert.equal(restored.exitCode, 0, restored.stderr);
    assert.deepEqual(
      (await runningContainers(f)).map((row) => row.image),
      [f.gen4Policy.body.target.containers[0]!.imageId],
    );
    assert.deepEqual(await f.observe(), before);
    assertRowsPreserved(rows, await f.storedRows());
    assert.deepEqual(await f.storedFiles(), files);
    const original = await f.restartControlService(
      f.gen4Bootstrap,
      f.gen4Policy,
    );
    try {
      assert.deepEqual(await f.observe(), before);
    } finally {
      await original.close();
    }
  },
);
