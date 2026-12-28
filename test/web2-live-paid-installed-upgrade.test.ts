/** Failure modes this file covers, written before the code:
 * - the upgrade stops the writer during a capture that is visible beforehand;
 * - work that begins while the writer is stopping is backed up and retired;
 * - a refusal after the stop leaves the host without a way back;
 * - order pins or consumed batches do not survive the upgrade;
 * - a purchase the server released still holds the installed upgrade;
 * - a release that is known only by its digest loses or changes the Live
 *   settings while it is prepared, switched to, or taken back;
 * - `community-upgrade` learns only after the stop that a live is not finished,
 *   or cannot name the reason for the refusal;
 * - an upgrade cut after its receipt, whose container is then lost, can neither
 *   finish nor go back, although the service never opened over its journal;
 * - the old journal of an upgrade that did open the site is put back, and a
 *   restore then erases what was paid since;
 * - a backup from before the upgrade rewinds purchases already spent on chain;
 * - a site that came back with a new writer is refused every upgrade. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hash } from "../deploy/linux/backend-state.ts";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { canonicalDigest, readPrivateJSON, signRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { optionalWeb2Record, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { executeWeb2StatePreservingUpgrade, type Web2UpgradeJournal } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { prepareWeb2UpgradeCandidate, type Web2UpgradeSigningRequest } from "../deploy/linux/web2-upgrade-prepare.ts";
import { hashJson } from "../packages/community/common.ts";
import { shipRelease } from "./fixtures/web2-synthetic-shipment.ts";
import { createInstalledBootEntry } from "./fixtures/web2-upgrade-boot-entry.ts";
import { createDisposableInstallationFixture, OVERLAY_PATHS, runOperatorCli, waitForUpstreamReady } from "./fixtures/web2-upgrade-installation.ts";

const community = "0x" + "aa".repeat(32);
const feedOwner = privateKeyToAccount(`0x${"11".repeat(32)}`).address.slice(2).toLowerCase();

// Paid, then recorded by the server as too short for a replay before it started.
const released = {
  schema: "pirate.live-paid-release/1", communityId: community, setupId: "short", order: "nonce-short",
  tx: "0x" + "04".repeat(32), batch: "0x" + "09".repeat(32),
  minimumSeconds: 345_600, remainingSeconds: 3_600, observedAtMs: 1_700_000_000_000,
};

async function installation(t: TestContext, gen2ExtraFiles?: Record<string, string>) {
  const f = await createDisposableInstallationFixture(t, {
    paidLive: true,
    ...(gen2ExtraFiles ? { gen2ExtraFiles } : {}),
    seedObjects: {
      [`live/${community}/paid-release/${hashJson(released.order).slice(2)}.json`]: JSON.stringify(released),
    },
  });
  const live = f.paidLive!;
  const names = (await readdir(f.dirs.database, { recursive: true })).filter(name => name.endsWith(".sqlite"));
  const sql = <T>(run: (db: DatabaseSync) => T) => {
    for (const name of names) {
      const db = new DatabaseSync(join(f.dirs.database, name), { timeout: 5_000 });
      try {
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='live_paid_orders'").get()) return run(db);
      } finally {
        db.close();
      }
    }
    throw new Error("paid order ledger not found");
  };
  sql(db => {
    const order = db.prepare(`INSERT INTO live_paid_orders VALUES (?,?,'account',?,?,?,?,'1','1',1,2048,1,?,?,?,?)`);
    const payer = "0x" + "66".repeat(20);
    order.run(community, "sung", live.hostWallet, live.paidOwner, payer, "nonce-sung",
      "0x" + "01".repeat(32), 5, "0x" + "02".repeat(32), 0);
    order.run(community, released.setupId, live.hostWallet, live.paidOwner, payer, released.order,
      released.tx, 6, "0x" + "05".repeat(32), 0);
    order.run(community, "abandoned", live.hostWallet, live.paidOwner, payer, "nonce-abandoned", null, null, null, null);
    db.prepare(`INSERT INTO live_broadcasts VALUES (?,'b','sung','account',NULL,'p','s','live',?,0,NULL,1,1)`)
      .run(community, JSON.stringify({ paidAdmission: { writer: { batchId: "0x" + "03".repeat(32) } } }));
    db.prepare(`INSERT INTO live_swarm_publications
      (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,created_at_ms,updated_at_ms)
      VALUES (?,'b',?,'topic',?,2,1,1)`).run(community, feedOwner, live.swarmGatewayUrl);
  });
  const state = (value: "live" | "ended") => sql(db => {
    db.prepare("UPDATE live_broadcasts SET admission_state=?").run(value);
    db.prepare("UPDATE live_swarm_publications SET final_sequence=?").run(value === "ended" ? 1 : null);
  });
  const history = () => sql(db => ["live_paid_orders", "live_broadcasts", "live_swarm_publications"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all().map(row => ({ ...row }))));
  const journal = () => optionalWeb2Record<Web2UpgradeJournal>(join(f.dirs.plan, "web2-upgrade-journal.json"));
  // A feed write of the ended live that the service left behind when it stopped.
  const feedWrite = (status: "pending" | "skipped") => sql(db => {
    db.prepare("UPDATE live_swarm_publications SET final_sequence=NULL").run();
    db.prepare(`INSERT OR REPLACE INTO live_swarm_publication_events
      (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms)
      VALUES (?,'b',1,'segment-1.m4s','media',?,1,1)`).run(community, status);
  });
  // Someone pays on the running version, after the backup of its upgrade.
  const buy = (setup: string) => sql(db => {
    db.prepare(`INSERT INTO live_paid_orders VALUES (?,?,'account',?,?,?,?,'1','1',1,2048,1,?,?,?,?)`)
      .run(community, setup, live.hostWallet, live.paidOwner, "0x" + "66".repeat(20), "nonce-" + setup,
        "0x" + "07".repeat(32), 7, "0x" + "08".repeat(32), 0);
  });
  return { f, live, state, history, journal, feedWrite, buy };
}

type Fixture = Awaited<ReturnType<typeof installation>>["f"];

/** Cut a real upgrade after its receipt and before the record that it opened the
 * site: before the journal says completed, or right after it does. */
async function cutBeforeOpening(f: Fixture, phase: "starting" | "completed") {
  const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
  const sign = async <T>(body: T) => signRecord(body, f.trust, f.signingKey);
  const cut = (): never => { throw new Error("cut_before_opening"); };
  try {
    await assert.rejects(executeWeb2StatePreservingUpgrade({
      lease: { ...control.lease, record: async (name, facts) =>
        phase === "starting" && name === "web2-state-preserving-upgrade-completed" ? cut() : control.lease.record(name, facts) },
      trust: f.trust, chain: f.chain, now: Date.now,
      priorPolicy: f.priorPolicy, successorBootstrap: f.gen2Bootstrap, successorPolicy: f.successorPolicy,
      controllerApproval: f.gen2Approval, allowHeadlessWithoutServiceBoot: true,
      readback: { expectedPostId: f.postId, timeoutMs: 25_000 },
      onPhasePersisted(reached) { if (reached === "completed") cut(); },
      signRelease: sign, signApplicationRelease: sign, signAdmission: sign, signProfile: sign,
    }), /cut_before_opening/);
  } finally { await control.closeControl(); }
}

async function loseContainer(f: Fixture) {
  const docker = await f.docker.readState();
  for (const { State } of docker.containers) if (State.Running && State.Pid > 0) process.kill(State.Pid, "SIGKILL");
  await f.docker.writeState({ ...docker, containers: [] });
}

describe("installed paid Live upgrade", { concurrency: 2 }, () => {
  it("waits for the capture, then keeps the paid selection and every purchase", async t => {
    const { f, live, state, history } = await installation(t);
    const refused = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /web2_live_paid_capture_active/);
    const running = await f.docker.readState();
    assert.equal(running.counts.stop, 0);
    assert.equal(running.containers[0]!.State.Running, true);

    state("ended");
    const before = history();
    const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.equal(upgraded.exitCode, 0, upgraded.stderr);
    const outcome = JSON.parse(upgraded.stdout);
    assert.equal(outcome.generation, 2);
    // The outcome names a mode only when it appended a migration.
    assert.equal(outcome.schemaMigrationMode, undefined);
    assert.deepEqual(history(), before);

    const launch = await readPrivateJSON<Web2LaunchConfiguration>(join(f.dirs.plan, "web2-launch.json"), 16 * 1024 ** 2);
    const graph = launch.release.body.graph;
    assert.equal(launch.minimumGeneration, 2);
    assert.deepEqual(graph.allowedOrigins, f.priorPolicy.body.graph.allowedOrigins);
    assert.deepEqual(Object.fromEntries(graph.applicationBindings.filter(b => b.name.startsWith("LIVE_")).map(b => [b.name, b.text])), {
      LIVE_HOST_WALLET: live.hostWallet, LIVE_SWARM_NODE_URL: live.swarmNodeUrl,
      LIVE_SWARM_GATEWAY_URL: live.swarmGatewayUrl, LIVE_PAID_OWNER: live.paidOwner,
      LIVE_PAID_RPC_A: live.gnosisRpcUrls[0], LIVE_PAID_RPC_B: live.gnosisRpcUrls[1],
    });
    assert.equal(f.successorPolicy.body.target.livePolicyDigest, canonicalDigest(live));

    const restored = await runOperatorCli(f.cliConfigPath, "restore-backup");
    assert.notEqual(restored.exitCode, 0);
    assert.match(restored.stderr, /web2_restore_paid_live_forward_only/);
    assert.deepEqual(history(), before);
  });

  it("upgrades a site that came back with a new writer, and keeps the old purchases", async t => {
    const { f, live, state, history } = await installation(t);
    state("ended");
    let file = "";
    for (const name of await readdir(f.dirs.database, { recursive: true })) {
      if (!name.endsWith(".sqlite")) continue;
      const db = new DatabaseSync(join(f.dirs.database, name), { timeout: 5_000 });
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='live_paid_orders'").get()) {
        file = join(f.dirs.database, name);
        db.prepare("UPDATE live_paid_orders SET owner=?").run("0x" + "88".repeat(20));
        db.exec("CREATE TABLE IF NOT EXISTS karaoke_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      }
      db.close();
    }
    const refused = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /web2_live_paid_state_mismatch/);
    settleCommunity(file, Date.now(), { ...live, copySha256: "a".repeat(64) });
    const before = history();
    const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.equal(upgraded.exitCode, 0, upgraded.stderr);
    assert.deepEqual(history(), before);
  });

  it("goes back to its own backup, with every purchase, when the new version never answered", async t => {
    const { f, state, history, journal } = await installation(t);
    state("ended");
    const before = history();
    const docker = await f.docker.readState();
    docker.injectRefusalNoEffect = "start";
    await f.docker.writeState(docker);
    assert.notEqual((await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode, 0);
    assert.equal((await journal())?.phase, "starting");
    for (const run of ["first", "repeated"]) {
      const restored = await runOperatorCli(f.cliConfigPath, "restore-backup");
      assert.equal(restored.exitCode, 0, `${run}: ${restored.stderr}`);
      assert.deepEqual(history(), before);
    }
    assert.equal(await journal(), null);
  });

  for (const phase of ["starting", "completed"] as const)
    it(`goes back with every purchase when the new container is lost after the receipt, with the journal at ${phase}`, async t => {
      const { f, state, history, journal } = await installation(t);
      state("ended");
      const before = history();
      await cutBeforeOpening(f, phase);
      assert.equal((await journal())?.phase, phase);
      assert.ok((await lstat(join(f.dirs.plan, "web2-upgrade-completed.json"))).isFile());
      await loseContainer(f);
      assert.notEqual((await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode, 0);

      const begun = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened"]);
      assert.doesNotMatch(begun.stderr, /web2_restore_(successor_was_opened|paid_live_forward_only)/);
      const back = await runOperatorCli(f.cliConfigPath, "restore-backup",
        begun.exitCode === 0 ? [] : ["--successor-never-opened", "--allow-absent-pre-swap-successor"]);
      assert.equal(back.exitCode, 0, back.stderr);
      assert.equal(await journal(), null);
      assert.deepEqual(history(), before);
      assert.deepEqual((await f.docker.readState()).containers.map(c => [c.Name, c.State.Running]),
        [["/" + f.priorPolicy.body.target.containers[0]!.name, true]]);
    });

  it("never goes back once the new version has served, although its old journal is there again and its container is lost", async t => {
    const { f, state, history, journal, buy } = await installation(t);
    state("ended");
    await f.docker.writeState({ ...await f.docker.readState(), injectLostReply: "start" });
    assert.notEqual((await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode, 0);
    const cut = await journal();
    assert.equal(cut?.phase, "starting");
    const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.equal(upgraded.exitCode, 0, upgraded.stderr);
    assert.equal(await journal(), null);
    await waitForUpstreamReady(f.upstreamPort, f.upstreamCa, f.upstreamServerName, f.originHost, 60_000);
    buy("later");
    const before = history();
    assert.ok(before[0]!.some(order => order.setup_id === "later"));
    await loseContainer(f);

    for (const phase of ["starting", "completed"] as const) {
      await writeFile(join(f.dirs.plan, "web2-upgrade-journal.json"), JSON.stringify({ ...cut, phase }), { mode: 0o600 });
      assert.notEqual((await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode, 0);
      for (const [flags, code] of [
        [[], /web2_restore_paid_live_forward_only/],
        [["--successor-never-opened"], /web2_restore_successor_was_opened/],
        [["--successor-never-opened", "--allow-absent-pre-swap-successor"], /web2_restore_successor_was_opened/],
      ] as const) {
        const refused = await runOperatorCli(f.cliConfigPath, "restore-backup", [...flags]);
        assert.notEqual(refused.exitCode, 0);
        assert.match(refused.stderr, code);
        await assert.rejects(lstat(join(f.dirs.plan, "web2-restore-journal.json")), { code: "ENOENT" });
        assert.deepEqual(history(), before);
      }
    }
  });

  it("keeps the Live settings through preparation, the way back and the switch with a release known only by its digest", async t => {
    const extra: Record<string, string> = { "source/package-lock.json": "{}\n" };
    for (const path of OVERLAY_PATHS) extra["sql/" + basename(path)] = await readFile(path, "utf8");
    const speech = "deploy/linux/community-speech-bootstrap.ts";
    extra["source/" + speech] = await readFile(speech, "utf8");
    const { f, live, state, history, journal } = await installation(t, extra);
    state("ended");
    const boot = await createInstalledBootEntry(f);
    await writeFile(boot.backendConfigPath, JSON.stringify({
      ...boot.gen1BackendConfigObj, speech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    }), { mode: 0o600 });

    // The folder from the release page. Only its digest is known to be right.
    const release = f.gen2Bootstrap.body, paths = Object.keys(release.files).sort();
    const archiveFile = join(f.root, "release.tar"), list = join(f.root, "release.list");
    const builtArtifactsFile = join(f.root, "built-artifacts.json");
    await writeFile(list, paths.join("\n") + "\n");
    // The modes of every real release.
    const modes: Record<string, number> = { "toolchain/node": 0o555, workerd: 0o555, "source/backend.ts": 0o400 };
    for (const [path, mode] of Object.entries(modes)) await chmod(join(release.root, path), mode);
    await promisify(execFile)("tar", ["--format=ustar", "-cf", archiveFile, "-C", release.root, "--transform=s,^,release/,", "-T", list]);
    await chmod(archiveFile, 0o600);
    await writeFile(builtArtifactsFile, JSON.stringify({
      files: release.files, sourceHashes: release.sourceHashes, execution: release.execution }));
    const lock = release.files["source/package-lock.json"]!;
    const shipped = await shipRelease(join(f.root, "shipment"), {
      archiveFile, builtArtifactsFile, sourceHead: release.sourceHead, sourceTree: release.sourceTree,
      imageId: release.imageId, root: release.root, lockfiles: { root: lock, web: lock, communityWizard: lock },
      fileModesDigest: canonicalDigest(Object.fromEntries(paths.map(path =>
        [path, "0" + (modes[path] ?? 0o444).toString(8)]))),
    });

    const now = Date.now(), prior = f.priorPolicy.body;
    const admission = await readPrivateJSON<SignedRecord<{ expiresAt: number }>>(prior.currentAdmissionFile);
    const signed = {
      successorBootstrapFile: join(f.root, "signed-bootstrap.json"),
      // The key agent of this installation reads the policy here.
      successorPolicyFile: join(f.dirs.secrets, "gen2-policy.json"),
      controllerApprovalFile: join(f.root, "owner-approval.json"),
    };
    const prepare = async (name: string, signedInputs?: typeof signed) => {
      const file = join(f.root, name + ".json");
      await writeFile(file, JSON.stringify({
        schema: "pirate.linux-web2-upgrade-prepare/1", serviceConfigurationFile: boot.serviceConfigPath,
        release: { ...shipped, restartDeadlineAt: now + 3_600_000 },
        candidate: {
          installedReleaseRoot: release.root, imageId: release.imageId,
          successorContainers: f.successorPolicy.body.target.containers.map(
            ({ key, name, configurationDigest }) => ({ key, name, configurationDigest })),
          issuedAt: now - 1_000, expiresAt: Math.max(prior.expiresAt, admission.body.expiresAt),
          signingAdmissionPaths: { bootstrapFile: signed.successorBootstrapFile, bindingPolicyFile: signed.successorPolicyFile },
          readback: { expectedPostId: f.postId, timeoutMs: 120_000 },
        },
        ...(signedInputs ? { signedInputs } : {}),
        outputs: { outputDirectory: join(f.root, name) },
      }), { mode: 0o600 });
      return prepareWeb2UpgradeCandidate(file);
    };
    const first = await prepare("first");
    const request = await readPrivateJSON<Web2UpgradeSigningRequest>(first.outputPaths.signingRequestFile);
    assert.equal(request.shipmentSha256, shipped.shipmentSha256);
    // The key agent of this installation signs only for this target.
    assert.equal(request.targetDigest, f.gen2TargetDigest);
    const next = request.successorPolicyBody;
    assert.deepEqual(next.live, live);
    assert.equal(next.target.livePolicyDigest, canonicalDigest(live));
    assert.deepEqual(next.graph.allowedOrigins, prior.graph.allowedOrigins);
    const sign = (file: string, value: unknown) => writeFile(file, JSON.stringify(value), { mode: 0o600 });
    await sign(signed.successorBootstrapFile, signRecord(request.successorBootstrapBody, f.trust, f.signingKey));
    await sign(signed.successorPolicyFile, signRecord(next, f.trust, f.signingKey));
    await sign(signed.controllerApprovalFile, await f.signControllerApproval(
      2, release.artifactDigest as Hex, release.sourceDigest as Hex, f.gen2TargetDigest));
    const second = await prepare("second", signed);
    assert.deepEqual(second.missingSignatures, []);
    assert.equal(second.planDigest, first.planDigest);
    const operation = join(f.root, "second/operation-config.json");
    const pin = ["--operation-sha256", hash(await readFile(operation))];

    const settings = async () => {
      const { bindingPolicy } = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> }>(
        boot.backendConfigPath, 16 * 1024 ** 2);
      const { graph } = (await readPrivateJSON<Web2LaunchConfiguration>(
        join(f.dirs.plan, "web2-launch.json"), 16 * 1024 ** 2)).release.body;
      const selected = (binding: { name: string }) => binding.name.startsWith("LIVE_");
      return {
        generation: bindingPolicy.body.generation,
        live: bindingPolicy.body.live, origins: graph.allowedOrigins, clock: graph.maintenanceConfiguration,
        application: graph.applicationBindings.filter(selected), secrets: graph.secretBindings.filter(selected),
        feedKey: hash(await readFile(live.feedKeyFile)),
      };
    };
    const before = await settings(), purchases = history();
    assert.equal(before.generation, 1);
    assert.deepEqual(before.live, live);
    assert.equal(before.application.length, 6);

    // The new version never starts, so the command goes back.
    await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "start" });
    assert.notEqual((await runOperatorCli(operation, "upgrade", pin)).exitCode, 0);
    assert.equal((await journal())?.phase, "starting");
    const back = await runOperatorCli(operation, "restore-backup", pin);
    assert.equal(back.exitCode, 0, back.stderr);
    assert.equal(await journal(), null);
    assert.deepEqual(await settings(), before);
    assert.deepEqual(history(), purchases);

    const upgraded = await runOperatorCli(operation, "upgrade", pin);
    assert.equal(upgraded.exitCode, 0, upgraded.stderr);
    assert.deepEqual(await settings(), { ...before, generation: 2 });
    assert.deepEqual(history(), purchases);
    t.diagnostic(JSON.stringify({ shipment: shipped.shipmentSha256, planDigest: first.planDigest, live: canonicalDigest(live) }));
  });

  it("tells community-upgrade about unfinished live work before the stop, under the name that the tool uses after it", async t => {
    const { f, state, feedWrite } = await installation(t);
    const { serviceConfigPath: service } = await createInstalledBootEntry(f);
    const linux = join(import.meta.dirname, "../deploy/linux");
    const ask = async () => {
      const going = promisify(execFile)(process.execPath, [join(linux, "web2-upgrade-host-facts.ts"), "live-work"]);
      going.child.stdin!.end(JSON.stringify({ service }));
      return JSON.parse((await going).stdout);
    };
    const named = async () => {
      const refused = await runOperatorCli(f.cliConfigPath, "upgrade");
      assert.notEqual(refused.exitCode, 0);
      const going = promisify(execFile)("/usr/bin/python3", ["-I", "-B", "-c",
        "import sys; sys.path.insert(0, sys.argv[1]); import host; print(host.refusal(sys.stdin.buffer.read()))",
        join(linux, "web2-upgrade-host")]);
      going.child.stdin!.end(refused.stderr);
      return (await going).stdout.trim();
    };
    assert.deepEqual(await ask(), { code: "web2_live_paid_capture_active" });
    assert.equal(await named(), "web2_live_paid_capture_active");
    state("ended");
    feedWrite("pending");
    assert.deepEqual(await ask(), { code: "web2_live_paid_replay_unsettled" });
    assert.equal(await named(), "web2_live_paid_replay_unsettled");
    // The running service gives the write up when the replay expires.
    feedWrite("skipped");
    assert.deepEqual(await ask(), { code: null });
    const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  });

  it("refuses work that began during the stop and restarts the predecessor", async t => {
    const { f, state, history, journal } = await installation(t);
    state("ended");
    const docker = await f.docker.readState();
    docker.injectLostReply = "stop";
    await f.docker.writeState(docker);
    const interrupted = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.notEqual(interrupted.exitCode, 0);
    assert.equal((await journal())?.phase, "stopping", interrupted.stderr);
    state("live");
    const before = history();
    const refused = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /web2_live_paid_capture_active/);
    const stopped = await journal();
    assert.equal(stopped?.phase, "stopped");
    assert.equal(stopped?.backupManifestPath, undefined);

    const rollback = await runOperatorCli(f.cliConfigPath, "rollback");
    assert.equal(rollback.exitCode, 0, rollback.stderr);
    assert.equal(await journal(), null);
    const running = (await f.docker.readState()).containers;
    assert.deepEqual(running.map(c => [c.Id, c.State.Running]), [[f.gen1ContainerId, true]]);
    assert.deepEqual(history(), before);
  });
});
