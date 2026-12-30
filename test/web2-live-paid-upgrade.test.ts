/** Failure modes this file covers, written before the code:
 * - an upgrade changes the owner, host, writer, gateway, readers, key path or
 *   origins a paid purchase was bound to, or switches the kind of Live;
 * - the signer accepts a paid selection that the installed release never had;
 * - a successor drops or alters the paid order ledger;
 * - the writer is stopped during a capture, an upload, an open quote or a
 *   purchase that no broadcast has consumed;
 * - an ended broadcast or an abandoned quote blocks every later upgrade;
 * - a purchase the server released as too short to start blocks them too;
 * - a damaged, foreign or inconclusive release record frees a paid order;
 * - a record sets its own, easier, storage minimum;
 * - one unrelated media write during the check hides a valid release;
 * - checking the state opens or changes the running writer's own database;
 * - a free live is cut off because only paid ones are looked at, or a site
 *   whose free live has ended can never be upgraded, or one whose live never
 *   sent a heartbeat and was left;
 * - the copy of the database fills /tmp, which can be memory;
 * - a large database can never be read, or the operator is told a wrong reason;
 * - Ctrl-C leaves a copy of the database in the temporary folder. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { privateKeyToAccount } from "viem/accounts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { profileDigest } from "../deploy/linux/profile-canonical.ts";
import { hashJson } from "../packages/community/common.ts";
import { applyWeb2LiveToGraph, requireLiveContinuity, verifyLiveSigningPolicy } from "../deploy/linux/web2-live-release.ts";
import {
  giveUpLiveConsequenceDigest,
  inspectFreeLiveState,
  inspectPaidLiveState,
  matchesGiveUpLiveDetail,
  parseWeb2GiveUpLiveTransition,
  requireNoFreeLive,
  requireSettledPaidLive,
  type Web2GiveUpLiveTransition,
} from "../deploy/linux/web2-live-paid-state.ts";
import { closedPaidOrders } from "../deploy/linux/web2-live-paid-release.ts";
import { validateWeb2PolicyFeatures, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { privateDirectories } from "./fixtures/private-directories.ts";
import { makeUpMigration } from "./fixtures/web2-next-migration.ts";

const feedKey = "33".repeat(32);
const feedOwner = privateKeyToAccount(`0x${feedKey}`).address.slice(2).toLowerCase();
const paid = {
  schema: "pirate.web2-live-policy/1", enabled: true,
  hostWallet: "0x" + "11".repeat(20), swarmNodeUrl: "https://writer.example",
  swarmGatewayUrl: "https://gateway.example", feedKeyFile: "/run/live/feed",
  nodeAuthTokenFile: "/run/live/token",
  paidOwner: "0x" + "22".repeat(20), gnosisRpcUrls: ["https://left.example", "https://right.example"],
} as const;
const { paidOwner: _owner, gnosisRpcUrls: _readers, ...common } = paid;
const fixed = { ...common, postageBatchId: "55".repeat(32) };

type Change = { live?: object; generation?: number; target?: object; graph?: object; liveClient?: object };
function policy(change: Change = {}) {
  const live = Object.hasOwn(change, "live") ? change.live : { ...paid };
  const generation = change.generation ?? 1;
  return {
    installationId: "paid-upgrade", hostFingerprint: "host", generation, live,
    ...(change.liveClient ? { liveClient: change.liveClient } : {}),
    target: change.target ?? (generation > 1 && live ? { livePolicyDigest: profileDigest(live) } : {}),
    graph: {
      installationId: "paid-upgrade", durableScope: "scope",
      stateRoots: {}, requiredRoles: [], applicationBindings: [], secretBindings: [], actors: [],
      maintenanceConfiguration: { intervalSeconds: 60 },
      allowedOrigins: ["https://community.example", paid.swarmNodeUrl, ...paid.gnosisRpcUrls],
      ...change.graph,
    },
  } as unknown as Web2RuntimeBindingPolicy;
}

test("a paid installation upgrades only with its exact paid selection", () => {
  const prior = policy();
  const next = policy({ generation: 2 });
  requireLiveContinuity(prior, next);
  requireLiveContinuity(next, policy({ generation: 3 }));

  const other = "https://other.example";
  const origins = [...next.graph.allowedOrigins, other];
  for (const change of [
    { paidOwner: "0x" + "44".repeat(20) }, { hostWallet: "0x" + "44".repeat(20) },
    { swarmNodeUrl: other }, { swarmGatewayUrl: other },
    { gnosisRpcUrls: [paid.gnosisRpcUrls[1], paid.gnosisRpcUrls[0]] },
    { gnosisRpcUrls: [paid.gnosisRpcUrls[0], other] },
    { feedKeyFile: "/run/live/feed-2" }, { nodeAuthTokenFile: "/run/live/token-2" },
  ]) {
    const live = { ...paid, ...change };
    const graph = { allowedOrigins: origins };
    // Even with a matching digest, and with the origins already allowed before.
    assert.throws(() => requireLiveContinuity(policy({ graph }), policy({ generation: 2, live, graph })),
      /web2_live_selection_changed/, JSON.stringify(change));
  }
  assert.throws(() => requireLiveContinuity(prior, policy({ generation: 2, graph: { allowedOrigins: origins } })),
    /web2_live_selection_changed/);
  for (const [before, after] of [
    [prior, policy({ generation: 2, live: fixed })],
    [policy({ live: fixed }), next],
    [policy({ live: undefined }), next],
    [prior, policy({ generation: 2, live: undefined })],
    [prior, policy({ generation: 2, live: { schema: paid.schema, enabled: false }, target: {} })],
  ] as const) assert.throws(() => requireLiveContinuity(before, after), /web2_live_paid_fresh_only/);
});

test("a paid successor must commit its selection and keep the paid clock", () => {
  const prior = policy();
  for (const bad of [
    policy({ generation: 2, target: {} }),
    policy({ generation: 2, target: { livePolicyDigest: profileDigest(fixed) } }),
    policy({ generation: 2, graph: { maintenanceConfiguration: { intervalSeconds: 300 } } }),
    policy({ generation: 2, liveClient: { schema: "pirate.local-bee-client/1" } }),
  ]) assert.throws(() => requireLiveContinuity(prior, bad), /web2_live_/);
});

type Row = { name: string; sql: string; sha256: string; statements: string[] };
const migrations = "apps/community-wizard/infra/migrations";
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("a committed paid successor still needs the exact executable paid ledger", async t => {
  const rows: Row[] = JSON.parse(execFileSync("python3", [
    "-IB", "deploy/linux/split-migrations.py", migrations,
    JSON.stringify(["0028_study_grader_v5.sql", "0029_live.sql", "0031_live_paid_orders.sql"]),
  ], { encoding: "utf8" }));
  const check = (plan: Row[], inventory = plan) => {
    const bytes = Buffer.from(JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations: plan }));
    const files = Object.fromEntries(inventory.map(row => ["sql/" + row.name, row.sha256]));
    files["migration-plan.json"] = hash(bytes);
    return validateWeb2PolicyFeatures(policy({ generation: 2 }), { files } as never, bytes);
  };
  await check(rows);
  await assert.rejects(check(rows.slice(0, -1), rows), /web2_live_paid_ledger_required/);
  await assert.rejects(check(rows, rows.slice(0, -1)), /web2_live_paid_ledger_required/);
  await assert.rejects(check([...rows.slice(0, -1), { ...rows[2]!, statements: ["SELECT 1;"] }]),
    /web2_live_paid_ledger_required/);
  // A migration of a later release passes once it is reviewed, and not before.
  const { migration, review } = makeUpMigration("live_paid_orders");
  const later = [...rows, migration];
  await assert.rejects(check(later), /web2_live_paid_ledger_required/);
  t.after(review());
  await check(later);
  await check(rows);
  await assert.rejects(check(rows, later), /web2_live_paid_ledger_required/);
});

async function scratch(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paid-upgrade-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the signer proves a paid successor from the installed signed release", async t => {
  const dir = await scratch(t);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = privateKey.export({ format: "der", type: "pkcs8" });
  const trust = { keyId: "issuer", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const currentAdmissionFile = join(dir, "admission.json");
  const at = (p: Web2RuntimeBindingPolicy) => ({ ...p, bindingDirectory: dir, currentAdmissionFile });
  const install = async (installed: Web2RuntimeBindingPolicy, admitted = installed.generation) => {
    const artifact = (generation: number) => "0x" + hash("release-" + generation);
    const graph = applyWeb2LiveToGraph(
      { ...installed.graph, directoryRuntimeBinding: "{}" }, installed.live).graph;
    await writeFile(currentAdmissionFile, JSON.stringify(signRecord({
      schema: "pirate.linux-web2-host-admission/1", installationId: "paid-upgrade", hostFingerprint: "host",
      generation: admitted, releaseArtifactDigest: artifact(admitted),
    }, trust, key)), { mode: 0o600 });
    await writeFile(join(dir, "web2-launch.json"), JSON.stringify({
      schema: "pirate.linux-web2-launch/1", minimumGeneration: installed.generation, currentAdmissionFile,
      release: signRecord({
        schema: "pirate.complete-linux-web2-release/1", artifactDigest: artifact(installed.generation), graph,
      }, trust, key),
    }), { mode: 0o600 });
  };
  const next = at(policy({ generation: 2 }));
  await install(policy());
  await verifyLiveSigningPolicy(next, trust);
  // Stage 4 writes the admission first. A crash there must stay resumable.
  await install(policy(), 2);
  await verifyLiveSigningPolicy(next, trust);
  await install(policy({ generation: 2 }));
  await verifyLiveSigningPolicy(next, trust);

  // A matching digest alone proves nothing about what was installed.
  for (const installed of [
    policy({ live: fixed }), policy({ live: undefined }),
    policy({ live: { ...paid, paidOwner: "0x" + "44".repeat(20) } }),
    policy({ live: { ...paid, feedKeyFile: "/run/live/feed-2" } }),
  ]) {
    await install(installed);
    await assert.rejects(verifyLiveSigningPolicy(next, trust), /web2_live_selection_uncommitted/);
  }
  await install(policy());
  await assert.rejects(verifyLiveSigningPolicy(at(policy({ generation: 3 })), trust), /web2_live_selection_uncommitted/);
});

const now = 1_800_000_000_000;
const community = "0x" + "aa".repeat(32);

async function database(t: TestContext) {
  const dir = await scratch(t);
  const root = join(dir, "database");
  await mkdir(join(root, "d1"), { recursive: true, mode: 0o700 });
  const feedKeyFile = join(dir, "feed");
  await writeFile(feedKeyFile, feedKey, { mode: 0o600 });
  const db = new DatabaseSync(join(root, "d1", "application.sqlite"));
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode=WAL");
  for (const table of ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"])
    db.exec(`CREATE TABLE ${table} (id INTEGER)`);
  for (const name of ["0029_live.sql", "0031_live_paid_orders.sql"])
    db.exec(await readFile(join(migrations, name), "utf8"));
  const objects = join(dir, "objects");
  await mkdir(objects, { mode: 0o700 });
  const maintenance = join(dir, "maintenance");
  await mkdir(maintenance, { mode: 0o700 });
  const target = { maintenanceDirectory: maintenance };
  const p = policy({ live: { ...paid, feedKeyFile }, target, graph: { stateRoots: { database: root, objects } } });
  const { requireSettledPaidLive } = await import("../deploy/linux/web2-live-paid-state.ts");
  return {
    db, root, objects, target, policy: p, feedKeyFile,
    check: (at = now, selected = p) => requireSettledPaidLive(selected, at),
    order(setup: string, change: { expires?: number; tx?: string; owner?: string; host?: string } = {}) {
      const { expires = now - 1, tx, owner = paid.paidOwner, host = paid.hostWallet } = change;
      db.prepare(`INSERT INTO live_paid_orders VALUES (?,?,'account',?,?,?,?,'1','1',1,2048,?,?,?,?,?)`).run(
        community, setup, host, owner, "0x" + "66".repeat(20), "nonce-" + setup, expires,
        ...(tx ? [tx, 5, "0x" + "77".repeat(32), 0] : [null, null, null, null]));
    },
    broadcast(setup: string, state: string, json: object = {}, final: number | null = 1, owner = feedOwner) {
      db.prepare(`INSERT INTO live_broadcasts VALUES (?,?,?,'account',NULL,?,?,?,?,0,NULL,1,1)`)
        .run(community, "b-" + setup, setup, "p-" + setup, "s-" + setup, state, JSON.stringify(json));
      db.prepare(`INSERT INTO live_swarm_publications
        (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,final_sequence,created_at_ms,updated_at_ms)
        VALUES (?,?,?,'topic',?,2,?,1,1)`).run(community, "b-" + setup, owner, paid.swarmGatewayUrl, final);
    },
    event(setup: string, status: string) {
      db.prepare(`INSERT INTO live_swarm_publication_events
        (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms)
        VALUES (?,?,1,'segment-1.m4s','media',?,1,1)`).run(community, "b-" + setup, status);
    },
  };
}

test("settled paid history does not block an upgrade", async t => {
  const f = await database(t);
  await f.check();
  f.order("sung", { tx: "0x" + "01".repeat(32) });
  f.broadcast("sung", "ended");
  f.event("sung", "confirmed");
  // Rows are never deleted, so an abandoned quote must not hold upgrades forever.
  f.order("abandoned");
  // Nothing resumes a cancelled broadcast, whatever its last upload was doing.
  // Its paid storage is retired when a later broadcast uses it.
  f.broadcast("sung:retired:1", "unpublished", {}, null);
  f.event("sung:retired:1", "uploading");
  await f.check();
  // A returned site keeps the finished and expired orders of its former writer.
  const former = { owner: "0x" + "88".repeat(20) };
  f.order("former-sung", { ...former, tx: "0x" + "03".repeat(32) });
  f.broadcast("former-sung", "ended");
  f.order("former-abandoned", former);
  await f.check();
  // Only a paid selection owns this state.
  f.order("open", { expires: now + 1 });
  await assert.rejects(f.check(), /web2_live_paid_/);
  await f.check(now, policy({ live: undefined }));
  await f.check(now, policy({ live: fixed }));
});

test("an upgrade refuses a capture, upload, open quote or unconsumed purchase", async t => {
  const cases: [string, RegExp, (f: Awaited<ReturnType<typeof database>>) => void][] = [
    ["preparing capture", /web2_live_paid_capture_active/, f => f.broadcast("x", "preparing", {}, null)],
    ["live capture", /web2_live_paid_capture_active/, f => f.broadcast("x", "live", {}, null)],
    ["replay still closing", /web2_live_paid_replay_unsettled/, f => f.broadcast("x", "ended", { replayPending: true }, null)],
    ["pending upload", /web2_live_paid_replay_unsettled/, f => { f.broadcast("x", "ended", {}, null); f.event("x", "pending"); }],
    ["upload in flight", /web2_live_paid_replay_unsettled/, f => { f.broadcast("x", "ended", {}, null); f.event("x", "uploading"); }],
    ["open quote", /web2_live_paid_quote_open/, f => f.order("x", { expires: now + 1 })],
    ["unconsumed purchase", /web2_live_paid_purchase_outstanding/, f => f.order("x", { tx: "0x" + "01".repeat(32) })],
    ["purchase after unpublished start", /web2_live_paid_purchase_outstanding/, f => {
      f.order("x", { tx: "0x" + "01".repeat(32) }); f.broadcast("x", "unpublished", {}, null); f.event("x", "uploading");
    }],
    ["order for another owner", /web2_live_paid_state_mismatch/, f => f.order("x", { owner: "0x" + "88".repeat(20), expires: now + 1 })],
    ["purchase for another owner", /web2_live_paid_state_mismatch/, f => f.order("x", { owner: "0x" + "88".repeat(20), tx: "0x" + "01".repeat(32) })],
    ["cancelled start for another owner", /web2_live_paid_state_mismatch/, f => {
      f.order("x", { owner: "0x" + "88".repeat(20), tx: "0x" + "01".repeat(32) }); f.broadcast("x", "unpublished", {}, null);
    }],
    ["order for another host", /web2_live_paid_state_mismatch/, f => f.order("x", { host: "0x" + "88".repeat(20), expires: now + 1 })],
    ["feed key replaced at the same path", /web2_live_paid_state_mismatch/, f => f.broadcast("x", "ended", {}, 1, "99".repeat(20))],
    ["unreadable broadcast", /web2_live_paid_state_unavailable/, f => {
      f.broadcast("x", "ended"); f.db.exec("UPDATE live_broadcasts SET broadcast_json='{'");
    }],
    ["missing order ledger", /web2_live_paid_state_unavailable/, f => f.db.exec("DROP TABLE live_paid_orders")],
  ];
  for (const [label, expected, arrange] of cases) {
    const f = await database(t);
    arrange(f);
    await assert.rejects(f.check(), expected, label);
  }
});

test("community-upgrade does not stop a site while a free live is prepared or on air", async t => {
  const f = await database(t);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "site", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const signed = (body: object) => signRecord(body, trust, privateKey.export({ format: "der", type: "pkcs8" }));
  const site = join(f.root, "../site"), service = join(site, "service.json");
  await mkdir(join(site, "service-secrets"), { recursive: true, mode: 0o700 });
  await writeFile(service, JSON.stringify({ trust, release: signed({ root: "/srv/release" }) }), { mode: 0o600 });
  const ask = async (live: object | undefined) => {
    await writeFile(join(site, "service-secrets/backend.json"), JSON.stringify({ bindingPolicy: signed({
      target: f.target, graph: { releaseRoot: "/srv/release", stateRoots: { database: f.root } }, ...(live ? { live } : {}),
    }) }), { mode: 0o600 });
    // The copy never goes to the temporary folder, which is not even there.
    return JSON.parse(execFileSync(process.execPath, ["deploy/linux/web2-upgrade-host-facts.ts", "live-work"],
      { input: JSON.stringify({ service }), encoding: "utf8", env: { ...process.env, TMPDIR: join(site, "absent") } }));
  };
  assert.deepEqual(await ask(fixed), { code: null });
  for (const state of ["preparing", "live"]) {
    f.broadcast(state, state, { hostCapture: { id: "capture", lastAtMs: 1 } }, null);
    assert.deepEqual(await ask(fixed), { code: "web2_live_capture_active" });
    assert.deepEqual(await ask(undefined), { code: null });
    f.db.prepare("UPDATE live_broadcasts SET admission_state='ended'").run();
    // Its replay is finished by the new version.
    f.event(state, "pending");
    assert.deepEqual(await ask(fixed), { code: null });
  }
  // A page without heartbeats: nobody ends its live. It runs while media arrives.
  const minutes = (ago: number) => Date.now() - ago * 60_000;
  const started = f.db.prepare("UPDATE live_broadcasts SET created_at_ms=? WHERE setup_id='old'");
  const received = f.db.prepare("UPDATE live_swarm_publication_events SET received_at_ms=? WHERE broadcast_id='b-old'");
  f.broadcast("old", "live", {}, null);
  assert.deepEqual(await ask(fixed), { code: null });
  started.run(minutes(5));
  assert.deepEqual(await ask(fixed), { code: "web2_live_capture_active" });
  started.run(minutes(300));
  f.event("old", "confirmed");
  received.run(minutes(5));
  assert.deepEqual(await ask(fixed), { code: "web2_live_capture_active" });
  received.run(minutes(15));
  assert.deepEqual(await ask(fixed), { code: null });

  const file = join(f.root, "d1/application.sqlite");
  // A writer that never stops, then a database for which no disk has room. The
  // file is sparse, so it takes no space here.
  const { size } = await stat(file);
  let writing = true;
  const writes = (async () => { for (let tick = 1; writing; tick++) await utimes(file, tick, tick); })();
  const live = async () => (await import("../deploy/linux/web2-live-paid-state.ts"))
    .requireNoFreeLive(policy({ live: fixed, target: f.target, graph: { stateRoots: { database: f.root } } }), Date.now());
  try {
    await assert.rejects(live(), { message: "web2_live_state_unavailable", cause: "busy" });
  } finally { writing = false; await writes; }
  await truncate(file, 4 * 1024 ** 4);
  assert.deepEqual(await ask(fixed), { code: "web2_live_state_unavailable", why: "full" });
  await truncate(file, size);
  assert.deepEqual(await ask(fixed), { code: null });

  assert.deepEqual(await readdir(f.target.maintenanceDirectory), []);

  f.db.exec("DROP TABLE _pirate_web2_schema");
  assert.deepEqual(await ask(fixed), { code: "web2_live_state_unavailable" });
});

test("an interrupted look leaves no copy of the database", async t => {
  const f = await database(t);
  const temporary = join(f.root, "../temporary"), file = join(f.root, "d1/application.sqlite");
  await mkdir(temporary, { mode: 0o700 });
  await truncate(file, 1024 ** 3);  // Sparse here. Its copy lasts long enough to interrupt it.
  const module = JSON.stringify(join(import.meta.dirname, "../deploy/linux/web2-host-inspect.ts"));
  const look = (own = "") => `${own} import(${module}).then(m => m.withPrivateSqliteSnapshot(${JSON.stringify(file)}, "a", "b", () => 0))
    .catch(() => process.exit(7));`;
  const copies = async () => (await readdir(temporary, { recursive: true })).filter(name => name.endsWith("snapshot.sqlite"));
  const interrupt = async (signal: NodeJS.Signals, script: string) => {
    const child = spawn(process.execPath, ["-e", script], { env: { ...process.env, TMPDIR: temporary }, stdio: "ignore" });
    const ended = new Promise<unknown[]>(resolve => child.once("exit", (...how) => resolve(how)));
    while (!(await copies()).length && child.exitCode === null) await delay(5);
    // A program that handles the signal goes on, so let its copy fail at once.
    if (script.startsWith("process")) await utimes(file, 1, 1);
    child.kill(signal);
    return ended;
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    assert.deepEqual(await interrupt(signal, look()), [null, signal]);
    assert.deepEqual(await readdir(temporary), []);
  }
  // As web2-upgrade-cli.ts, which must finish its own way.
  assert.deepEqual(await interrupt("SIGINT", look(`process.once("SIGINT", () => {});`)), [7, null]);
  assert.deepEqual(await readdir(temporary), []);
});

test("a database of more than 512 MiB is read like any other", async t => {
  const f = await database(t);
  f.db.exec("CREATE TABLE padding (bytes BLOB); PRAGMA wal_autocheckpoint=1000");
  for (let part = 0; part < 6; part++) f.db.exec("INSERT INTO padding VALUES (zeroblob(100 * 1024 * 1024)); PRAGMA wal_checkpoint(TRUNCATE)");
  assert((await stat(join(f.root, "d1/application.sqlite"))).size > 512 * 1024 ** 2);
  await f.check();
  f.broadcast("x", "live", {}, null);
  await assert.rejects(f.check(), /web2_live_paid_capture_active/);
});

test("an upgrade accepts expired pending rows from older releases without changing them", async t => {
  const f = await database(t);
  for (const until of [now - 1, now]) f.broadcast(String(until), "ended", { replayPending: true, replayUntilMs: until }, null);
  const rows = () => f.db.prepare("SELECT broadcast_json FROM live_broadcasts ORDER BY setup_id").all();
  const before = rows();
  await f.check();
  assert.deepEqual(rows(), before);
  for (const [i, bad] of [null, -1, 0, 0.5, true, false, String(now), 9e15].entries()) {
    f.broadcast("invalid-" + i, "ended", { replayPending: true, replayUntilMs: bad }, null);
    await assert.rejects(f.check(), /web2_live_paid_replay_unsettled/);
    f.db.exec("DELETE FROM live_broadcasts WHERE setup_id LIKE 'invalid-%'");
  }
  f.event(String(now), "uploading");
  await f.check();
  f.broadcast("still-open", "ended", { replayPending: true, replayUntilMs: now + 1 }, null);
  f.event("still-open", "uploading");
  await assert.rejects(f.check(), /web2_live_paid_replay_unsettled: replay pending until/);
});

test("a left-behind upload event stops blocking when its replay expires while active lives and open payments still block", async t => {
  const f = await database(t);
  const future = now + 3_600_000;
  const futureIso = new Date(future).toISOString();

  // 1. Ended broadcast whose replay has expired: left-behind pending/uploading events stop blocking.
  f.broadcast("expired-pending", "ended", { replayUntilMs: now - 1 }, null);
  f.event("expired-pending", "pending");
  f.broadcast("expired-uploading", "ended", { replayUntilMs: now }, null);
  f.event("expired-uploading", "uploading");
  assert.deepEqual(await inspectPaidLiveState(f.policy, now), { code: null });

  // 2. Ended broadcast whose replay has NOT expired: left-behind event blocks and names until time.
  f.broadcast("active-replay-upload", "ended", { replayUntilMs: future }, null);
  f.event("active-replay-upload", "uploading");
  const blockedUpload = await inspectPaidLiveState(f.policy, now);
  assert.equal(blockedUpload.code, `web2_live_paid_replay_unsettled: replay pending until ${futureIso} (replayUntilMs ${future})`);
  assert.equal(blockedUpload.until, futureIso);
  f.db.exec("DELETE FROM live_swarm_publication_events WHERE broadcast_id='b-active-replay-upload'");
  f.db.exec("DELETE FROM live_broadcasts WHERE broadcast_id='b-active-replay-upload'");

  // 3. Running Live still blocks even if its replayUntilMs is in the past.
  f.broadcast("running-live", "live", { replayUntilMs: now - 1 }, null);
  f.event("running-live", "uploading");
  const blockedLive = await inspectPaidLiveState(f.policy, now);
  assert.equal(blockedLive.code, "web2_live_paid_capture_active");
  f.db.exec("DELETE FROM live_swarm_publication_events WHERE broadcast_id='b-running-live'");
  f.db.exec("DELETE FROM live_broadcasts WHERE broadcast_id='b-running-live'");

  // 4. Open quote blocks and names its expiry time; open paid purchase still blocks.
  const quoteEnd = now + 60_000;
  f.order("open-quote", { expires: quoteEnd });
  const blockedQuote = await inspectPaidLiveState(f.policy, now);
  assert.equal(blockedQuote.code, "web2_live_paid_quote_open");
  assert.equal(blockedQuote.until, new Date(quoteEnd).toISOString());
  f.order("open-paid", { tx: "0x" + "01".repeat(32) });
  const blockedPaid = await inspectPaidLiveState(f.policy, now);
  assert.equal(blockedPaid.code, "web2_live_paid_purchase_outstanding");
});

test("an upgrade refused for a replay says until when", async t => {
  const f = await database(t);
  const message = () => f.check().then(() => assert.fail("the upgrade was allowed"), (error: Error) => error.message);
  const until = now + 3_600_000;
  f.broadcast("first", "ended", { replayPending: true, replayUntilMs: until - 1 }, null);
  f.broadcast("last", "ended", { replayPending: true, replayUntilMs: until }, null);
  f.broadcast("settled", "ended", { replayUntilMs: until + 1 });
  assert.equal(await message(),
    `web2_live_paid_replay_unsettled: replay pending until ${new Date(until).toISOString()} (replayUntilMs ${until})`);
  // An unusable deadline still refuses, without repeating the stored value.
  f.broadcast("damaged", "ended", { replayPending: true, replayUntilMs: "secret" }, null);
  assert.equal(await message(), "web2_live_paid_replay_unsettled");
  f.db.exec("DELETE FROM live_broadcasts WHERE setup_id='damaged'");
  // The deadline does not cover an upload that is still running.
  f.broadcast("upload", "ended", {}, null);
  f.event("upload", "pending");
  assert.equal(await message(), "web2_live_paid_replay_unsettled");
});

// On f4 the installed release could not close a recording with one long piece. The release that can
// must not wait three days for the deadline.
test("a replay that nothing has begun to close does not keep out the release that closes it", async t => {
  const f = await database(t);
  const stuck = { replayPending: true, endReason: "grace_expired", replayUntilMs: now + 259_200_000, recovery: { source: 536, closing: 538 } };
  const playlist = (setup: string, sequence: number, status: string, slot: string | null) => f.db.prepare(`INSERT INTO live_swarm_publication_events
    (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,feed_index)
    VALUES (?,?,?,'live.m3u8','playlist',?,1,1,?)`).run(community, "b-" + setup, sequence, status, slot);
  f.broadcast("stuck", "ended", stuck, null);
  f.event("stuck", "confirmed");
  // f4's rows: 20 playlists skipped before they had a feed slot, 245 confirmed, the last of them the source.
  for (let n = 0; n < 265; n++)
    playlist("stuck", 8 + 2 * n, n < 20 ? "skipped" : "confirmed", n < 20 ? null : (n - 20).toString(16).padStart(16, "0"));
  const rows = () => f.db.prepare("SELECT broadcast_json FROM live_broadcasts").all(), before = rows();
  await f.check();
  assert.deepEqual(rows(), before);
  const refuses = async (setup: string) => {
    await assert.rejects(f.check(), /^Error: web2_live_paid_replay_unsettled/);
    f.db.prepare("DELETE FROM live_swarm_publication_events WHERE broadcast_id=?").run("b-" + setup);
    f.db.prepare("DELETE FROM live_broadcasts WHERE setup_id=?").run(setup);
    await f.check();
  };
  // Its closing write may be on the way.
  f.broadcast("closing", "ended", { ...stuck, recovery: { ...stuck.recovery, intent: { index: "1", hash: "a", sentAtMs: now } } }, null);
  await refuses("closing");
  // The outcome of its last feed write is unknown.
  f.broadcast("written", "ended", stuck, null);
  playlist("written", 2, "failed", "0000000000000001");
  await refuses("written");
  // An older release gave such a write up at the end. It may still be public.
  f.broadcast("given-up", "ended", stuck, null);
  playlist("given-up", 2, "skipped", "0000000000000001");
  await refuses("given-up");
  f.broadcast("storing", "ended", stuck, null);
  f.event("storing", "uploading");
  await refuses("storing");
  f.broadcast("undated", "ended", { ...stuck, replayUntilMs: 0.5 }, null);
  await refuses("undated");
  // Recovery of the new release would pass these by, so nothing would ever close them.
  f.broadcast("other-end", "ended", { ...stuck, endReason: "host_ended" }, null);
  await refuses("other-end");
  f.broadcast("unmarked", "ended", { ...stuck, replayPending: "yes" }, null);
  await refuses("unmarked");
  f.broadcast("sealed", "ended", stuck, 1);
  await refuses("sealed");
});

test("an upgrade needs exactly one application database to judge paid state", async t => {
  const f = await database(t);
  const empty = join(f.root, "..", "empty");
  await mkdir(empty, { mode: 0o700 });
  const elsewhere = { ...f.policy, graph: { ...f.policy.graph, stateRoots: { database: empty } } };
  await assert.rejects(f.check(now, elsewhere), /web2_live_paid_state_unavailable/);
  const second = new DatabaseSync(join(f.root, "second.sqlite"));
  for (const table of ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"])
    second.exec(`CREATE TABLE ${table} (id INTEGER)`);
  second.close();
  await assert.rejects(f.check(), /web2_live_paid_state_unavailable/);
});

const tx = "0x" + "01".repeat(32);
const release = {
  schema: "pirate.live-paid-release/1", communityId: community, setupId: "short", order: "nonce-short", tx,
  batch: "0x" + "09".repeat(32), minimumSeconds: 345_600, remainingSeconds: 3_600, observedAtMs: now - 1_000,
};
const releaseKey = `live/${community}/paid-release/${hashJson(release.order).slice(2)}.json`;

/** Store through the real bucket worker, under the installed bucket's name. */
async function store(f: Awaited<ReturnType<typeof database>>, objects: Record<string, string>, bucket = "objects-scope") {
  const mf = new Miniflare({
    modules: true, script: "export default { fetch() { return new Response('store'); } }",
    compatibilityDate: "2026-08-06", r2Buckets: { MEDIA: bucket }, r2Persist: f.objects,
  });
  try {
    const media = await mf.getR2Bucket("MEDIA");
    for (const [key, body] of Object.entries(objects)) await media.put(key, body);
  } finally {
    await mf.dispose();
  }
  await privateDirectories(f.objects);
}

test("a purchase released by its own verified record stops blocking an upgrade", async t => {
  const f = await database(t);
  f.order("short", { tx });
  f.broadcast("short", "unpublished", {}, null);
  await assert.rejects(f.check(), /web2_live_paid_purchase_outstanding/);
  await store(f, { [releaseKey]: JSON.stringify(release) });
  await f.check();
  // One release never speaks for another purchase.
  f.order("second", { tx: "0x" + "05".repeat(32) });
  await assert.rejects(f.check(), /web2_live_paid_purchase_outstanding/);
  // A return reads the same records, to tell the owner only of what it ended itself.
  assert.deepEqual(await closedPaidOrders(join(f.root, "d1", "application.sqlite"), f.objects, "scope", now, f.target.maintenanceDirectory), [release.order]);
});

test("an unverified release never frees a paid order", async t => {
  const cases: [string, Record<string, string>, string?][] = [
    ["another transaction", { [releaseKey]: JSON.stringify({ ...release, tx: "0x" + "05".repeat(32) }) }],
    ["another setup", { [releaseKey]: JSON.stringify({ ...release, setupId: "other" }) }],
    ["another order", { [releaseKey]: JSON.stringify({ ...release, order: "nonce-other" }) }],
    ["another community", { [releaseKey]: JSON.stringify({ ...release, communityId: "0x" + "bb".repeat(32) }) }],
    ["unknown version", { [releaseKey]: JSON.stringify({ ...release, schema: "pirate.live-paid-release/2" }) }],
    ["enough storage left", { [releaseKey]: JSON.stringify({ ...release, remainingSeconds: 345_600 }) }],
    ["a lower bar", { [releaseKey]: JSON.stringify({ ...release, minimumSeconds: 7_200 }) }],
    ["a higher bar", { [releaseKey]: JSON.stringify({ ...release, minimumSeconds: 604_800, remainingSeconds: 400_000 }) }],
    ["no reading", { [releaseKey]: JSON.stringify({ ...release, remainingSeconds: undefined }) }],
    ["reading from the future", { [releaseKey]: JSON.stringify({ ...release, observedAtMs: now + 1 }) }],
    ["no batch", { [releaseKey]: JSON.stringify({ ...release, batch: "0x" + "00".repeat(32) }) }],
    ["extra claim", { [releaseKey]: JSON.stringify({ ...release, released: true }) }],
    ["truncated", { [releaseKey]: JSON.stringify(release).slice(0, -1) }],
    ["wrong key", { [releaseKey.replace(".json", ".txt")]: JSON.stringify(release) }],
    ["another bucket", { [releaseKey]: JSON.stringify(release) }, "objects-other"],
  ];
  const f = await database(t);
  f.order("short", { tx });
  for (const [label, objects, bucket] of cases) {
    await rm(f.objects, { recursive: true });
    await mkdir(f.objects, { mode: 0o700 });
    await store(f, objects, bucket);
    await assert.rejects(f.check(), /web2_live_paid_purchase_outstanding/, label);
  }
  // Bytes changed on disk no longer match what the bucket recorded.
  await rm(f.objects, { recursive: true });
  await mkdir(f.objects, { mode: 0o700 });
  await store(f, { [releaseKey]: JSON.stringify({ ...release, setupId: "shorT" }) });
  const blobs = join(f.objects, "objects-scope", "blobs");
  const [blob] = await readdir(blobs);
  await writeFile(join(blobs, blob!), JSON.stringify(release));
  await assert.rejects(f.check(), /web2_live_paid_purchase_outstanding/);
});

test("a release survives a brief media write but not a source that never settles", async t => {
  const f = await database(t);
  f.order("short", { tx });
  await store(f, { [releaseKey]: JSON.stringify(release) });
  const indexes = (await readdir(f.objects, { recursive: true })).filter(name => name.endsWith(".sqlite"));
  assert(indexes.length > 0);
  /** Keep changing the index, as other uploads do, until told to stop. */
  const during = async (stop: Promise<unknown>, check: () => Promise<void>) => {
    let writing = true;
    let tick = 0;
    void stop.then(() => { writing = false; });
    const writes = (async () => {
      while (writing) {
        tick++;
        for (const name of indexes) await utimes(join(f.objects, name), tick, tick);
      }
    })();
    try { await check(); } finally { writing = false; await writes; }
  };
  await during(new Promise(() => {}), () => assert.rejects(f.check(), /web2_live_paid_purchase_outstanding/));
  await during(delay(300), () => f.check());
});

test("a release record cannot stand in for an unconfirmed payment or an open quote", async t => {
  const f = await database(t);
  await store(f, { [releaseKey]: JSON.stringify(release) });
  f.order("short", { expires: now + 1 });
  await assert.rejects(f.check(), /web2_live_paid_quote_open/);
});

test("the check reads a private copy, including the write-ahead log", async t => {
  const f = await database(t);
  f.db.exec("PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
  // Present only in the log, which a copy of the main file alone would miss.
  f.broadcast("x", "live", {}, null);
  // What a killed writer leaves: a log and no shared memory. SQLite would
  // create files beside the original if it were opened in place.
  const root = join(f.root, "..", "killed");
  const directory = join(root, "d1");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of ["application.sqlite", "application.sqlite-wal"])
    await copyFile(join(f.root, "d1", name), join(directory, name));
  const killed = { ...f.policy, graph: { ...f.policy.graph, stateRoots: { ...f.policy.graph.stateRoots, database: root } } };
  const evidence = async () => Object.fromEntries(await Promise.all([".", ...(await readdir(directory)).sort()].map(async name => {
    const { ino, size, mtimeMs, ctimeMs } = await stat(join(directory, name));
    return [name, { ino, size, mtimeMs, ctimeMs }];
  })));
  const before = await evidence();
  assert(before["application.sqlite-wal"]!.size > 0);
  await assert.rejects(f.check(now, killed), /web2_live_paid_capture_active/);
  assert.deepEqual(await evidence(), before);
  // A rollback journal means the main file alone is not a consistent state.
  await writeFile(join(directory, "application.sqlite-journal"), "hot", { mode: 0o600 });
  await assert.rejects(f.check(now, killed), /web2_live_paid_state_unavailable/);
});

test("on a down site, waiting orders stay intact and only the named blocking Live can be given up", async t => {
  const f = await database(t);
  const replayUntilMs = now + 3_600_000;
  const iso = new Date(replayUntilMs).toISOString();

  // Paid unused order and open quote: up site refuses both; down site keeps both untouched.
  f.order("waiting-paid", { tx });
  f.order("waiting-quote", { expires: now + 60_000 });
  await assert.rejects(f.check(now), /web2_live_paid_purchase_outstanding/);
  const downWaiting = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true });
  assert.equal(downWaiting.code, null);
  assert.deepEqual(downWaiting.waitingOrders, { paid: 1, quote: true });
  assert.equal(downWaiting.abandoned, undefined);

  // Active paid capture with a pending upload for the same broadcast_id.
  f.broadcast("live-1", "live", { replayUntilMs, hostCapture: { id: "c1", lastAtMs: now } }, null);
  f.event("live-1", "uploading");
  const blocked = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true });
  assert.equal(blocked.code, "web2_live_paid_capture_active");
  assert.deepEqual(blocked.blocking, {
    id: "b-live-1", paid: true, state: "live", replayUntil: iso, storageFundingUntil: null, paymentState: "spent",
  });

  // Wrong id does not bypass.
  const wrong = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true, abandonLiveId: "other-live" });
  assert.equal(wrong.code, "web2_live_paid_capture_active");
  assert.equal(wrong.blocking?.id, "b-live-1");

  // Exact id bypasses both capture and its pending upload without modifying the database.
  const givenUp = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true, abandonLiveId: "b-live-1" });
  assert.equal(givenUp.code, null);
  assert.equal(givenUp.abandoned?.id, "b-live-1");
  assert.equal(givenUp.abandoned?.code, "web2_live_paid_capture_active");
  assert.equal(givenUp.abandoned?.replayUntil, iso);
  assert.equal(givenUp.abandoned?.storageFundingUntil, null);
  assert.equal(givenUp.abandoned?.paymentState, "spent");
  assert.deepEqual(givenUp.waitingOrders, { paid: 1, quote: true });

  // A second blocking Live (unsettled replay) still refuses when only b-live-1 is named.
  f.broadcast("live-2", "ended", { replayPending: true, replayUntilMs, endReason: "grace_expired", recovery: { source: 1, closing: 2, intent: { index: "00", hash: "ab" } } }, null);
  const secondBlocked = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true, abandonLiveId: "b-live-1" });
  assert.match(secondBlocked.code ?? "", /^web2_live_paid_replay_unsettled/);
  assert.equal(secondBlocked.blocking?.id, "b-live-2");
  assert.equal(secondBlocked.blocking?.replayUntil, iso);
  assert.equal(secondBlocked.blocking?.storageFundingUntil, null);
  assert.equal(secondBlocked.blocking?.paymentState, "spent");

  // Free live active capture: only exact id passes.
  const freePolicy = { ...f.policy, live: fixed };
  const freeBlocked = await inspectFreeLiveState(freePolicy, now);
  assert.equal(freeBlocked.code, "web2_live_capture_active");
  assert.equal(freeBlocked.blocking?.id, "b-live-1");
  assert.equal(freeBlocked.blocking?.paid, false);
  assert.equal(freeBlocked.blocking?.paymentState, "none");
  const freeGivenUp = await inspectFreeLiveState(freePolicy, now, { abandonLiveId: "b-live-1" });
  assert.equal(freeGivenUp.code, null);
  assert.equal(freeGivenUp.abandoned?.id, "b-live-1");
  assert.equal(freeGivenUp.abandoned?.paid, false);

  // State mismatch is never bypassed by abandonLiveId.
  f.db.prepare("UPDATE live_swarm_publications SET feed_owner=?").run("00".repeat(20));
  const mismatch = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true, abandonLiveId: "b-live-1" });
  assert.equal(mismatch.code, "web2_live_paid_state_mismatch");
});

test("down-site live inspection separates replay expiry, unknown funding expiry, and preparing payment state", async t => {
  const f = await database(t);
  const replayUntilMs = now + 3_600_000;
  const iso = new Date(replayUntilMs).toISOString();

  // 1. Paid preparing broadcast without confirmed playlist: replayUntil is replay expiry,
  //    paid storage funding expiry is unknown (null), and payment is releasable on failed start.
  f.broadcast("prep-free", "preparing", { replayUntilMs, hostCapture: { id: "c1", lastAtMs: now } }, null);
  const prepUnconfirmed = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true });
  assert.equal(prepUnconfirmed.code, "web2_live_paid_capture_active");
  assert.deepEqual(prepUnconfirmed.blocking as unknown, {
    id: "b-prep-free", paid: true, state: "preparing", replayUntil: iso, storageFundingUntil: null, paymentState: "releasable",
  });
  assert.equal("storageUntil" in (prepUnconfirmed.blocking as unknown as Record<string, unknown>), false);

  // 2. Paid preparing broadcast WITH a confirmed playlist event: start cannot be retired, payment is spent.
  f.db.prepare(`INSERT INTO live_swarm_publication_events
    (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,feed_index)
    VALUES (?,?,1,'live.m3u8','playlist','confirmed',1,1,'0000000000000000')`).run(community, "b-prep-free");
  const prepConfirmed = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true });
  assert.deepEqual(prepConfirmed.blocking as unknown, {
    id: "b-prep-free", paid: true, state: "preparing", replayUntil: iso, storageFundingUntil: null, paymentState: "spent",
  });

  // 3. Paid live broadcast: payment is spent, funding expiry is unknown (null).
  f.db.prepare("DELETE FROM live_swarm_publication_events").run();
  f.db.prepare("UPDATE live_broadcasts SET admission_state='live' WHERE broadcast_id='b-prep-free'").run();
  const activeLive = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true });
  assert.deepEqual(activeLive.blocking as unknown, {
    id: "b-prep-free", paid: true, state: "live", replayUntil: iso, storageFundingUntil: null, paymentState: "spent",
  });

  // 4. Paid ended broadcast with unsettled replay: replayUntil is replay expiry, funding expiry is null, payment is spent.
  f.db.prepare("UPDATE live_broadcasts SET admission_state='ended', broadcast_json=? WHERE broadcast_id='b-prep-free'")
    .run(JSON.stringify({ replayPending: true, replayUntilMs, endReason: "grace_expired", recovery: { source: 1, closing: 2, intent: { index: "00", hash: "ab" } } }));
  const unsettled = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true });
  assert.match(unsettled.code ?? "", /^web2_live_paid_replay_unsettled/);
  assert.deepEqual(unsettled.blocking as unknown, {
    id: "b-prep-free", paid: true, state: "ended", replayUntil: iso, storageFundingUntil: null, paymentState: "spent",
  });

  // 5. Free live: paymentState is none, replayUntil is read when present, storageFundingUntil is null.
  f.db.prepare("UPDATE live_broadcasts SET admission_state='preparing', broadcast_json=? WHERE broadcast_id='b-prep-free'")
    .run(JSON.stringify({ replayUntilMs, hostCapture: { id: "c1", lastAtMs: now } }));
  const freePolicy = { ...f.policy, live: fixed };
  const freeBlocked = await inspectFreeLiveState(freePolicy, now);
  assert.equal(freeBlocked.code, "web2_live_capture_active");
  assert.deepEqual(freeBlocked.blocking as unknown, {
    id: "b-prep-free", paid: false, state: "preparing", replayUntil: iso, storageFundingUntil: null, paymentState: "none",
  });
});

test("orphan upload events without a matching live_broadcasts row refuse and cannot be bypassed by abandonLiveId", async t => {
  const f = await database(t);
  f.db.prepare(`INSERT INTO live_swarm_publications
    (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,final_sequence,created_at_ms,updated_at_ms)
    VALUES (?,?,?,'topic',?,2,NULL,1,1)`)
    .run(community, "orphan-live-1", feedOwner, paid.swarmGatewayUrl);
  f.db.prepare(`INSERT INTO live_swarm_publication_events
    (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,feed_index)
    VALUES (?,?,1,'seg0.ts','media','uploading',128,?,NULL)`)
    .run(community, "orphan-live-1", now);

  const blocked = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true });
  assert.equal(blocked.code, "web2_live_paid_replay_unsettled");
  assert.equal(blocked.blocking?.id, "orphan-live-1");
  assert.equal(blocked.blocking?.state, null);
  assert.equal(blocked.blocking?.activeUpload, true);
  assert.equal(blocked.abandoned, undefined);

  // Even naming the exact broadcast_id in abandonLiveId MUST refuse when state is unknown/null.
  const bypassed = await inspectPaidLiveState(f.policy, now, { allowWaitingOrders: true, abandonLiveId: "orphan-live-1" });
  assert.equal(bypassed.code, "web2_live_paid_replay_unsettled");
  assert.equal(bypassed.blocking?.id, "orphan-live-1");
  assert.equal(bypassed.blocking?.state, null);
  assert.equal(bypassed.abandoned, undefined);
});

test("a kept target.giveUpLive record parses strictly and authorizes nothing in paid or free Live checks", async t => {
  const f = await database(t);
  const replayUntilMs = now + 3_600_000;
  const iso = new Date(replayUntilMs).toISOString();
  const basePayload = {
    id: "b-kept-1",
    code: "web2_live_paid_capture_active" as const,
    paid: true,
    state: "live" as const,
    replayUntil: iso,
    storageFundingUntil: null,
    paymentState: "spent" as const,
    consequences: [
      "Paid Live b-kept-1 is recorded as running. Giving it up ends that broadcast for good.",
      "Payment: its payment was already used and cannot be reused.",
    ],
  };
  const validGiveUp: Web2GiveUpLiveTransition = {
    schema: "pirate.web2-live-give-up/1",
    ...basePayload,
    consequenceSha256: giveUpLiveConsequenceDigest(basePayload),
    approvalNonce: "a".repeat(64),
  };
  assert.deepEqual(parseWeb2GiveUpLiveTransition(validGiveUp), validGiveUp);
  assert.equal(matchesGiveUpLiveDetail(validGiveUp, {
    id: "b-kept-1", code: "web2_live_paid_capture_active", paid: true, state: "live",
    replayUntil: iso, storageFundingUntil: null, paymentState: "spent",
  }), true);
  assert.equal(matchesGiveUpLiveDetail(validGiveUp, {
    id: "b-kept-1", code: "web2_live_paid_capture_active", paid: true, state: "preparing",
    replayUntil: iso, storageFundingUntil: null, paymentState: "releasable",
  }), false);

  for (const bad of [
    { ...validGiveUp, consequenceSha256: "b".repeat(64) },
    { ...validGiveUp, state: null },
    { ...validGiveUp, paid: false },
    { ...validGiveUp, approvalNonce: "not-hex" },
    { ...validGiveUp, consequences: ["mentions no id"] },
  ]) {
    assert.throws(() => parseWeb2GiveUpLiveTransition(bad), /web2_live_give_up_invalid/);
  }

  // Attach target.giveUpLive as kept history on an installed policy: neither paid nor free checks read it as permission.
  f.broadcast("kept-1", "live", { replayUntilMs, hostCapture: { id: "c1", lastAtMs: now } }, null);
  const paidWithHistory = { ...f.policy, target: { ...f.policy.target, giveUpLive: validGiveUp } };
  await assert.rejects(requireSettledPaidLive(paidWithHistory, now), /web2_live_paid_capture_active/);
  const downNoFlag = await inspectPaidLiveState(paidWithHistory, now, { allowWaitingOrders: true });
  assert.equal(downNoFlag.code, "web2_live_paid_capture_active");
  assert.equal(downNoFlag.abandoned, undefined);

  const freePayload = {
    id: "b-kept-1",
    code: "web2_live_capture_active" as const,
    paid: false,
    state: "live" as const,
    replayUntil: iso,
    storageFundingUntil: null,
    paymentState: "none" as const,
    consequences: ["Free Live b-kept-1 is recorded as running. Giving it up ends that broadcast for good."],
  };
  const freeGiveUp: Web2GiveUpLiveTransition = {
    schema: "pirate.web2-live-give-up/1",
    ...freePayload,
    consequenceSha256: giveUpLiveConsequenceDigest(freePayload),
    approvalNonce: "c".repeat(64),
  };
  const freeWithHistory = { ...f.policy, live: fixed, target: { ...f.policy.target, giveUpLive: freeGiveUp } };
  await assert.rejects(requireNoFreeLive(freeWithHistory, now), /web2_live_capture_active/);
  const freeNoFlag = await inspectFreeLiveState(freeWithHistory, now);
  assert.equal(freeNoFlag.code, "web2_live_capture_active");
  assert.equal(freeNoFlag.abandoned, undefined);
});
