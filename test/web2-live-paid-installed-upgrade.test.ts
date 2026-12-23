/** Failure modes this file covers, written before the code:
 * - the upgrade stops the writer during a capture that is visible beforehand;
 * - work that begins while the writer is stopping is backed up and retired;
 * - a refusal after the stop leaves the host without a way back;
 * - order pins or consumed batches do not survive the upgrade;
 * - a purchase the server released still holds the installed upgrade;
 * - a backup from before the upgrade rewinds purchases already spent on chain. */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalDigest, readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { optionalWeb2Record } from "../deploy/linux/web2-runtime-binding.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import type { Web2UpgradeJournal } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { hashJson } from "../packages/community/common.ts";
import { createDisposableInstallationFixture, runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

const community = "0x" + "aa".repeat(32);
const feedOwner = privateKeyToAccount(`0x${"11".repeat(32)}`).address.slice(2).toLowerCase();

// Paid, then recorded by the server as too short for a replay before it started.
const released = {
  schema: "pirate.live-paid-release/1", communityId: community, setupId: "short", order: "nonce-short",
  tx: "0x" + "04".repeat(32), batch: "0x" + "09".repeat(32),
  minimumSeconds: 345_600, remainingSeconds: 3_600, observedAtMs: 1_700_000_000_000,
};

async function installation(t: TestContext) {
  const f = await createDisposableInstallationFixture(t, {
    paidLive: true,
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
  return { f, live, state, history, journal };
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
