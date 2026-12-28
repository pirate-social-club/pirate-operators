import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer } from "node:tls";
import { createServer as createHttp } from "node:http";
import { createWriteStream } from "node:fs";
import { copyWriter, readPublicKey, REPORT } from "../deploy/linux/community-copy-format.ts";
import { createKey } from "../harness/community-copy.ts";
import { sendReturn } from "../harness/community-return.ts";
import { runHostCompose } from "../deploy/linux/web2-host-compose-cli.ts";
import { initWeb2HostIssuer, withIssuerKey } from "../deploy/linux/web2-host-issuer.ts";
import { signRecord, verifyRecord } from "../deploy/linux/installed-records.ts";
import { placeHostReturn } from "../deploy/linux/web2-host-return.ts";
import { otherSites } from "../deploy/linux/community-return-other-site.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { recordRelease } from "./fixtures/returned-community.ts";
import { loadMigrationAndSchemaPlan } from "./fixtures/web2-upgrade-installation.ts";
import { assertStartAllowed } from "../deploy/linux/maintenance-guard.ts";
import { settleCommunity, settleOperator, settleTelegram } from "../deploy/linux/community-return-settle.ts";
import { LOST_LIVE } from "../services/return-hold-file.ts";

const NOW = 1_800_000_000_000;
const migration = (name: string) => readFile(`apps/community-wizard/infra/migrations/${name}`, "utf8");
async function folder(t: { after(done: () => Promise<void>): void }) {
  const path = await mkdtemp(join(await realpath(tmpdir()), "community-return-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
function rows(file: string, sql: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
}

// Ways to fail: a paid order can start a second broadcast; a finished one changes;
// a payout that the lost server may have sent can be cancelled and paid again.
test("old broadcasts end, their paid orders stay used, and open payouts wait for a person", async (t) => {
  const file = join(await folder(t), "community.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE setup_schema(version INTEGER)");
  for (const name of ["0011_manual_rewards.sql", "0029_live.sql", "0031_live_paid_orders.sql"]) db.exec(await migration(name));
  db.exec("PRAGMA foreign_keys=OFF"); // The migrations turn it on, and members are not part of this test.
  db.exec("CREATE TABLE community_sessions(session_hash TEXT); CREATE TABLE login_challenges(challenge_id TEXT)");
  db.exec("INSERT INTO community_sessions VALUES('owner'); INSERT INTO login_challenges VALUES('open')");
  const broadcast = db.prepare(`INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,
    admission_state,broadcast_json,created_at_ms,updated_at_ms) VALUES('c',?1,?1,'a',?1,?1,?2,?3,1,1)`);
  broadcast.run("live", "live", JSON.stringify({ id: "live", state: "live" }));
  broadcast.run("replay", "ended", JSON.stringify({ id: "replay", state: "ended", endedAtMs: 5, replayPending: true }));
  broadcast.run("done", "ended", JSON.stringify({ id: "done", state: "ended", endedAtMs: 5 }));
  broadcast.run("failed", "unpublished", JSON.stringify({ id: "failed", state: "ended" }));
  const event = db.prepare(`INSERT INTO live_swarm_publication_events(community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms)
    VALUES('c',?,?,'x','media',?,1,1)`);
  event.run("live", 1, "confirmed"); event.run("live", 2, "uploading"); event.run("replay", 1, "pending"); event.run("done", 1, "failed");
  db.exec(`INSERT INTO live_swarm_publications(community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,lease_owner,
    lease_expires_at_ms,created_at_ms,updated_at_ms) VALUES('c','live','o','t','g',3,'lost-server',9,1,1)`);
  const order = db.prepare(`INSERT INTO live_paid_orders(community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,
    per_chunk,first_block,last_block,expires_ms,tx,height,block_hash,log_index) VALUES('c',?1,'a','h','o','p',?1,'1','1',1,2,3,?2,1,'b',1)`);
  order.run("live", "t1"); order.run("failed", "t2"); order.run("never-started", "t3");
  const payment = db.prepare(`INSERT INTO reward_payments(payment_id,program_id,account_id,sender,recipient,amount_atomic,state,
    minimum_block,prepared_at,dispatch_at,guard_nonce) VALUES(?1,'p','a',?1,'r','5',?2,'1',7,?3,?1)`);
  payment.run("prepared", "prepared", null); payment.run("sent", "submitted", 8);
  payment.run("paid", "confirmed", 8); payment.run("dropped", "cancelled", null);
  db.close();

  assert.deepEqual(settleCommunity(file, NOW), {
    broadcasts: ["live", "replay"], paidWithoutBroadcast: ["failed", "never-started"], payouts: ["prepared", "sent"],
  });
  // Nobody stays signed in, also not from a copy that some other tool wrote.
  assert.deepEqual(rows(file, "SELECT session_hash FROM community_sessions UNION ALL SELECT challenge_id FROM login_challenges"), []);
  const read = () => rows(file, "SELECT broadcast_id,admission_state,revision,broadcast_json FROM live_broadcasts ORDER BY broadcast_id")
    .map((row) => [row.broadcast_id, row.admission_state, row.revision, JSON.parse(String(row.broadcast_json))]);
  const after = read();
  assert.deepEqual(after, [
    ["done", "ended", 0, { id: "done", state: "ended", endedAtMs: 5 }],
    ["failed", "unpublished", 0, { id: "failed", state: "ended" }],
    ["live", "ended", 1, { id: "live", state: "ended", endedAtMs: NOW, updatedAtMs: NOW, replayLostAtMs: NOW }],
    ["replay", "ended", 1, { id: "replay", state: "ended", endedAtMs: 5, updatedAtMs: NOW, replayLostAtMs: NOW }],
  ]);
  assert.deepEqual(rows(file, "SELECT broadcast_id AS id,status FROM live_swarm_publication_events ORDER BY broadcast_id,sequence")
    .map((row) => [row.id, row.status]), [["done", "failed"], ["live", "confirmed"], ["live", "skipped"], ["replay", "skipped"]]);
  assert.deepEqual(rows(file, "SELECT lease_owner,lease_expires_at_ms FROM live_swarm_publications"), [{ lease_owner: null, lease_expires_at_ms: 0 }]);
  assert.deepEqual(rows(file, "SELECT payment_id AS id,state,dispatch_at FROM reward_payments ORDER BY payment_id")
    .map((row) => [row.id, row.state, row.dispatch_at]),
  [["dropped", "cancelled", null], ["paid", "confirmed", 8], ["prepared", "review_required", 7], ["sent", "review_required", 8]]);

  // A power cut in the middle of a return: it runs again.
  assert.deepEqual(settleCommunity(file, NOW + 1).broadcasts, []);
  assert.deepEqual(read(), after);
});

// Ways to fail: a recording behind the lost private writer still offers to play; an
// ordinary site loses recordings that Swarm still has; a repeat moves the time.
test("no copied recording of a private Live plays again, and an ordinary site keeps its own", async (t) => {
  const dir = await folder(t);
  const live = { paidOwner: "0xnewowner", hostWallet: "0xhost", copySha256: "a".repeat(64) };
  for (const privateLive of [true, false]) {
    const file = join(dir, `recordings-${privateLive}.sqlite`), db = new DatabaseSync(file);
    db.exec("CREATE TABLE setup_schema(version INTEGER); CREATE TABLE karaoke_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (const name of ["0029_live.sql", "0031_live_paid_orders.sql"]) db.exec(await migration(name));
    db.exec("PRAGMA foreign_keys=OFF");
    const broadcast = db.prepare(`INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,
      admission_state,broadcast_json,created_at_ms,updated_at_ms) VALUES('c',?1,?1,'a',?1,?1,?2,?3,1,1)`);
    const done = { id: "done", state: "ended", endedAtMs: 5, replayUntilMs: NOW + 1000 }, lost = { ...done, id: "lost", replayLostAtMs: 6 };
    broadcast.run("done", "ended", JSON.stringify(done));
    broadcast.run("lost", "ended", JSON.stringify(lost));
    broadcast.run("unpub", "unpublished", JSON.stringify({ id: "unpub", state: "ended" }));
    db.close();
    for (const now of [NOW, NOW + 1]) assert.deepEqual(
      settleCommunity(file, now, { ...live, ...(privateLive && { private: true as const }) }).broadcasts, []);
    assert.deepEqual(rows(file, "SELECT revision,broadcast_json FROM live_broadcasts ORDER BY broadcast_id")
      .map(row => [row.revision, JSON.parse(String(row.broadcast_json))]), [
      privateLive ? [1, { ...done, updatedAtMs: NOW, replayLostAtMs: NOW }] : [0, done],
      [0, lost], [0, { id: "unpub", state: "ended" }]]);
  }
});

// Ways to fail: a paid Live that had not begun (preparing or unpublished) is
// ended before LOST_LIVE is written and omitted, or a broadcast that had
// already begun (live) or ended is falsely reported as never able to start.
test("only unstarted paid broadcasts enter the lost-Live notice when settled with another writer", async (t) => {
  const dir = await folder(t);
  const live = { paidOwner: "0xnewowner", hostWallet: "0xnewhost", copySha256: "a".repeat(64) };
  for (const state of ["preparing", "live"] as const) {
    const file = join(dir, `community-${state}.sqlite`);
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE setup_schema(version INTEGER); CREATE TABLE karaoke_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (const name of ["0029_live.sql", "0031_live_paid_orders.sql"]) db.exec(await migration(name));
    db.exec("PRAGMA foreign_keys=OFF");
    const broadcast = db.prepare(`INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,
      admission_state,broadcast_json,created_at_ms,updated_at_ms) VALUES('c',?1,?1,'a',?1,?1,?2,?3,1,1)`);
    broadcast.run(state, state, JSON.stringify({ id: state, state }));
    broadcast.run("unpub", "unpublished", JSON.stringify({ id: "unpub", state: "ended" }));
    broadcast.run("done", "ended", JSON.stringify({ id: "done", state: "ended", endedAtMs: 5 }));
    const order = db.prepare(`INSERT INTO live_paid_orders(community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,
      per_chunk,first_block,last_block,expires_ms,tx,height,block_hash,log_index) VALUES('c',?1,'a','0xoldhost','0xoldowner',?2,?1,'1','1',1,2,3,?3,1,'b',1)`);
    order.run(state, `0xpayer${state}`, "t1");
    order.run("unpub", "0xpayerunpub", "t2");
    order.run("done", "0xpayerdone", "t3");
    db.close();

    assert.deepEqual(settleCommunity(file, NOW, live).broadcasts, [state]);
    const lost = () => rows(file, "SELECT key,value FROM karaoke_state ORDER BY key")
      .map((row) => [row.key, JSON.parse(String(row.value))]);
    const expected = state === "preparing"
      ? [
          [LOST_LIVE + "preparing", { copySha256: "a".repeat(64), payer: "0xpayerpreparing", paid: true, settledAt: NOW, closed: false }],
          [LOST_LIVE + "unpub", { copySha256: "a".repeat(64), payer: "0xpayerunpub", paid: true, settledAt: NOW, closed: false }],
        ]
      : [
          [LOST_LIVE + "unpub", { copySha256: "a".repeat(64), payer: "0xpayerunpub", paid: true, settledAt: NOW, closed: false }],
        ];
    assert.deepEqual(lost(), expected);
    assert.deepEqual(rows(file, "SELECT broadcast_id,admission_state FROM live_broadcasts ORDER BY broadcast_id"), [
      { broadcast_id: "done", admission_state: "ended" },
      { broadcast_id: state, admission_state: "ended" },
      { broadcast_id: "unpub", admission_state: "unpublished" },
    ]);
    // Re-running after a cut keeps the exact same notice rows.
    assert.deepEqual(settleCommunity(file, NOW + 1, live).broadcasts, []);
    assert.deepEqual(lost(), expected);
  }
});

// Ways to fail: an old message goes out from the new server; a delivered one or a
// member's chat is lost; the queue of a chat stops at a cancelled message.
test("unsent Telegram messages and unfinished recordings are cancelled, and chats stay", async (t) => {
  const file = join(await folder(t), "telegram.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE telegram_journal (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const put = (key: string, value: unknown) => db.prepare("INSERT INTO telegram_journal VALUES(?,?)").run(key, JSON.stringify(value));
  for (const state of ["pending", "sending", "unknown", "sent", "cancelled"]) put(`outbox:a:${state}`, { state });
  put("outbox:a:given-up", { state: "unknown", unrecoverable: true });
  put("outbox-head:a", 1); put("outbox-sequence:a", 6); put("outbox-ready:a", { chat: 1 }); put("chat:a", { chat: 1 });
  for (const state of ["queued", "processing", "complete", "failed"]) put(`update:c:b:${state}`, { state });
  put("update-ready:x", "x");
  for (const state of ["queued", "uncertain", "assessed", "applied", "refused"]) put(`speech-job:${state}`, { state });
  put("job-ready:queued", "queued"); put("lost-reply:a", { chat: 1 });
  db.close();
  assert.deepEqual(settleTelegram(file, NOW), { messages: 3, updates: 2, recordings: 3 });
  const read = () => Object.fromEntries(rows(file, "SELECT key,value FROM telegram_journal ORDER BY key")
    .map((row) => [row.key, JSON.parse(String(row.value))]));
  const after = read();
  const failure = "community_return";
  for (const state of ["pending", "sending", "unknown"])
    assert.deepEqual(after[`outbox:a:${state}`], { state: "cancelled", failure, resolvedAt: NOW });
  assert.deepEqual(after["outbox:a:sent"], { state: "sent" });
  assert.deepEqual(after["outbox:a:given-up"], { state: "unknown", unrecoverable: true });
  assert.deepEqual([after["outbox-head:a"], after["outbox-sequence:a"], after["chat:a"]], [1, 6, { chat: 1 }]);
  assert.deepEqual(after["update:c:b:queued"], { state: "failed", failure, failedAt: NOW });
  assert.deepEqual(after["update:c:b:complete"], { state: "complete" });
  assert.deepEqual(after["speech-job:assessed"], { state: "cancelled", failure, finishedAt: NOW });
  assert.deepEqual(after["speech-job:applied"], { state: "applied" });
  assert.deepEqual(Object.keys(after).filter((key) => /^(update-ready|job-ready|lost-reply):/.test(key)), []);
  assert.deepEqual(settleTelegram(file, NOW + 1), { messages: 0, updates: 0, recordings: 0 });
  assert.deepEqual(read(), after);
});

test("the operator's next transaction number never goes back", async (t) => {
  const file = join(await folder(t), "operator.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO records VALUES('op:nonce','9')");
  db.close();
  const next = () => rows(file, "SELECT value FROM records")[0]!.value;
  assert.equal(settleOperator(file, 7), false); assert.equal(next(), "9");
  assert.equal(settleOperator(file, 12), true); assert.equal(next(), "12");
  assert.throws(() => settleOperator(file, -1), /community_return_nonce_invalid/);
});

/** What a power cut would take below `roots`. A file stays if its own bytes are synced,
 * and each folder above it was synced while it held the name. The real syncs run. */
async function watchSyncs(t: { after(done: () => void): void }, roots: string[], reached: (path: string) => Promise<void>) {
  const probe = await open(roots[0]!), kind = Object.getPrototypeOf(probe) as { sync(this: { fd: number }): Promise<void> }, real = kind.sync;
  await probe.close();
  const bytes = new Set<number>(), names = new Map<string, Set<string>>();
  t.after(() => { kind.sync = real; });
  kind.sync = async function () {
    const path = await readlink(`/proc/self/fd/${this.fd}`), info = await stat(path);
    if (info.isFile()) await reached(path);
    const held = info.isDirectory() ? await readdir(path) : [];
    await real.call(this);
    if (info.isDirectory()) names.set(path, new Set(held)); else bytes.add(info.ino);
  };
  return async () => {
    const lost: string[] = [];
    for (const root of roots) for (const name of await readdir(root, { recursive: true })) {
      const path = join(root, name), info = await stat(path);
      if (!info.isFile() || path.endsWith(".returning")) continue;
      let safe = bytes.has(info.ino);
      for (let at = path; at !== root; at = dirname(at)) safe &&= names.get(dirname(at))?.has(basename(at)) ?? false;
      if (!safe) lost.push(path);
    }
    return lost;
  };
}

// Ways to fail: records of the old machine are taken for current ones; a site can
// start half placed; a cut run cannot go on; another copy or a used server gets in;
// the owner cannot open the Wizard after a power cut; the old storage token stays;
// a power cut takes what is placed, although a record says that all of it is there.
test("a copy is put on a fresh server, blocked until it is finished, with a new storage token", async (t) => {
  const top = await folder(t), at = (...path: string[]) => join(top, ...path);
  const put = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { mode: 0o600 });
  };
  const journal = { schema: "pirate.web2-wizard-original/1", revision: 4, phase: "running", pending: "install", request: { name: "x" },
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] }, installDraft: {}, installPlan: {},
    installationCommitment: {}, observation: {}, installationReselection: null };
  const back = {
    "state/data/db/x/community.sqlite": "database", "state/data/objects/media/blobs/0a1b": "song", "state/inputs/publisher.hex": "publisher",
    "state/wizard/telegram-bot/state.json": "{}", "keys/issuer/issuer-ed25519.pkcs8.der": "issuer", "keys/roles/channel.bin": "channel",
  };
  const old = {
    "state/plans/web2-original.json": "{}", "state/plans/web2-start-intent.json": "{}", "state/admission/web2-host-admission.json": "{}",
    "state/service/web2-local-installation.json": "{}", "state/service/service-secrets/backend.json": "{}",
    "state/data/readiness/web2-initialize-receipt.json": "{}", "keys/signed/bootstrap.json": "{}", "setup/public/layout.json": "{}",
  };
  const saved = { schema: "pirate.web2-host-identities/1", hostname: "community.example", swarmTokenSha256: "0".repeat(64) };
  // Study, Karaoke and Dance were on. The signed activation names the lost machine's plan.
  const activation = { schema: "pirate.web2-activation-sidecar/1", learningRecords: "0x1", transactionHash: "0x2" };
  const permission = { schema: "pirate.web2-signing-sidecar/1", attachment: { digest: "0x3" } };
  Object.assign(old, { "state/admission/web2-publishing-activation.json": "{}", "state/admission/web2-private-practice-activation.json": "{}" });
  for (const [path, text] of Object.entries({ ...back, ...old,
    "state/wizard/web2-signing-sidecar.json": JSON.stringify({ ...permission, attachmentPending: false }),
    "state/wizard/web2-activation-sidecar.json": JSON.stringify({ ...activation, confirmedOnChain: true, activationPending: false, live: true }),
    "state/wizard/web2-wizard-original.json": JSON.stringify(journal),
    "setup/public/identities.json": JSON.stringify(saved) })) await put(at("opened", path), text);
  const fresh = async (name: string) => {
    for (const path of ["state/maintenance", "state/data/db", "state/plans", "state/wizard", "state/service", "state/inputs", "keys", "setup/public"])
      await mkdir(at(name, path), { recursive: true, mode: 0o700 });
    await chmod(at(name, "setup"), 0o755); // As setup makes it.
    return { opened: at("opened"), copySha256: "a".repeat(64), state: at(name, "state"), keys: at(name, "keys"), setup: at(name, "setup") };
  };
  // The copy says when it was made. The owner reads that time before comments open.
  await put(at("opened", REPORT), JSON.stringify({ createdAt: "2026-12-28T03:00:00.000Z", notComplete: [], leftOut: [] }));
  const target = await fresh("new"), text = (path: string) => readFile(at("new", path), "utf8");

  // Setup takes the identities for a complete set, and deletes the opened copy after `placed.json`.
  const finishing: string[] = [];
  const lost = await watchSyncs(t, [target.state, target.keys, target.setup], async (path) => {
    if (!/\/(identities|placed)\.json\.returning$/.test(path)) return;
    finishing.push(basename(path, ".returning"));
    assert.deepEqual(await lost(), [], path);
  });

  const used = await fresh("used");
  await put(at("used/state/plans/web2-original.json"), "another site");
  await assert.rejects(placeCommunityReturn(used), /community_return_server_in_use/);
  await assert.rejects(readFile(at("used/state/maintenance/maintenance-guard.json")), { code: "ENOENT" });

  // Cut in the middle: a folder stands where a key must go.
  await mkdir(at("new/keys/roles/channel.bin"), { recursive: true, mode: 0o700 });
  await assert.rejects(placeCommunityReturn(target), { code: "EISDIR" });
  await assert.rejects(text("setup/public/identities.json"), { code: "ENOENT" });
  const blocked = async () => {
    await assert.rejects(assertStartAllowed(at("new/state/maintenance")), /deployment_in_maintenance/);
    await assertStartAllowed(at("new/state/maintenance"), { returning: true });
  };
  await blocked();
  await assert.rejects(placeCommunityReturn({ ...target, copySha256: "b".repeat(64) }), /community_return_server_in_use/);
  await rm(at("new/keys/roles/channel.bin"), { recursive: true });
  const token = await text("state/inputs/swarm-auth.txt").catch(() => undefined);

  const result = await placeCommunityReturn(target);
  assert.deepEqual([...new Set(finishing)], ["identities.json", "placed.json"]);
  assert.equal(JSON.parse(await text("state/returned/placed.json")).copiedAt, "2026-12-28T03:00:00.000Z");
  assert.deepEqual(await lost(), []);
  for (const [path, value] of Object.entries(back)) {
    assert.equal(await text(path), value);
    assert.equal((await stat(at("new", path))).mode & 0o777, 0o600);
  }
  assert.deepEqual(result.kept, Object.keys(old).sort((a, b) =>
    ["state", "keys", "setup"].indexOf(a.split("/")[0]!) - ["state", "keys", "setup"].indexOf(b.split("/")[0]!) || (a < b ? -1 : 1)));
  for (const path of Object.keys(old)) {
    await assert.rejects(text(path), { code: "ENOENT" }, path);
    assert.equal(await text("state/returned/" + path), "{}");
  }
  assert.deepEqual(JSON.parse(await text("state/wizard/web2-wizard-original.json")), { ...journal, revision: 5, phase: "registered",
    pending: null, installDraft: null, installPlan: null, installationCommitment: null, observation: null });
  assert.deepEqual(JSON.parse(await text("state/wizard/web2-activation-sidecar.json")),
    { ...activation, confirmedOnChain: false, activationPending: true, live: false });
  assert.deepEqual(JSON.parse(await text("state/wizard/web2-signing-sidecar.json")), { ...permission, attachmentPending: true });
  const made = await text("state/inputs/swarm-auth.txt");
  assert.match(made, /^[a-f0-9]{64}$/);
  if (token !== undefined) assert.equal(made, token);
  assert.deepEqual(JSON.parse(await text("setup/public/identities.json")),
    { ...saved, swarmTokenSha256: createHash("sha256").update(made).digest("hex") });
  await blocked();

  // Again, after the site changed what was placed: nothing is put back.
  await put(at("new/state/data/db/x/community.sqlite"), "newer");
  assert.deepEqual(await placeCommunityReturn(target), result);
  assert.equal(await text("state/data/db/x/community.sqlite"), "newer");
  await assert.rejects(placeCommunityReturn({ ...target, copySha256: "b".repeat(64) }), /community_return_other_copy/);

  await put(at("opened/state/plans/web2-renewal-promotion.json"), "{}");
  await assert.rejects(placeCommunityReturn(await fresh("renewed")), /community_return_after_renewal_unsupported/);
});

// Ways to fail: the forgotten old server is not seen; the new server takes itself
// for the old one; a stranger who now has the old address blocks the return.
test("only another machine with the community's certificate counts as the old site", async (t) => {
  const top = await folder(t);
  const listen = async (name: string, address: string, port = 0) => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=x",
      "-addext", `subjectAltName=DNS:${name}`, "-keyout", join(top, name + ".key"), "-out", join(top, name + ".crt")], { stdio: "ignore" });
    const server = createServer({ key: await readFile(join(top, name + ".key")), cert: await readFile(join(top, name + ".crt")) });
    await new Promise<void>((done) => server.listen(port, address, done));
    t.after(() => new Promise<void>((done) => server.close(() => done())));
    return (server.address() as { port: number }).port;
  };
  const hostname = "community.example", port = await listen(hostname, "127.0.0.2");
  await listen("stranger.example", "127.0.0.3", port);
  const leaf = new X509Certificate(await readFile(join(top, hostname + ".crt")));
  const pin = createHash("sha256").update(leaf.publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const primary = (pins: string[]) => otherSites({ hostname, own: [], old: ["127.0.0.2", "127.0.0.3"], port,
    primaryPins: pins, addresses: async () => assert.fail("a primary has no public lookup") });
  assert.deepEqual(await primary([pin]), ["127.0.0.2"]);
  assert.deepEqual(await primary(["f".repeat(64)]), []);
  const ask = (own: string[], old: string[], named: string[] = []) =>
    otherSites({ hostname, own, old, port, timeoutMs: 2000, addresses: async () => named });
  assert.deepEqual(await ask(["127.0.0.9"], ["127.0.0.2"]), ["127.0.0.2"], "the old address");
  assert.deepEqual(await ask(["127.0.0.9"], [], ["127.0.0.9", "127.0.0.2"]), ["127.0.0.2"], "the name still points there");
  assert.deepEqual(await ask(["127.0.0.2"], ["127.0.0.2"], ["127.0.0.2"]), [], "this server itself");
  assert.deepEqual(await ask(["127.0.0.9"], ["127.0.0.3", "127.0.0.4"]), [], "a stranger, and nobody");
  await assert.rejects(otherSites({ hostname, own: [], old: [], addresses: async () => { throw Error("community_return_address_unread"); } }),
    /community_return_address_unread/);
});

// Ways to fail: a wrong address counts as a confirmation; the first reading of the
// accounts is replaced by a later one; the permit names another machine or copy; a
// copy of another release is found out only after the owner signed.
test("setup reads the accounts once, needs the old server's address, and permits one copy on one machine", async (t) => {
  const top = await folder(t), at = (...path: string[]) => join(top, ...path);
  const put = async (path: string, value: unknown) => {
    await mkdir(dirname(at(path)), { recursive: true, mode: 0o700 });
    await writeFile(at(path), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  };
  let count = 5, chain = 6343;
  const rpc = createHttp(async (request, response) => {
    let text = "";
    for await (const part of request) text += part;
    const { id, method } = JSON.parse(text) as { id: number; method: string };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x" + (method === "eth_chainId" ? chain : count).toString(16) }));
  });
  await new Promise<void>((done) => rpc.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => { rpc.close(() => done()); rpc.closeAllConnections(); }));
  const addresses = Object.fromEntries(["publisher", "operator", "live-feed"].map((name, i) => [name, "0x" + String(i + 1).repeat(40)]));
  const communityId = "0x" + "c".repeat(64), hostname = "community.example";
  await put("opened/setup/public/identities.json", { hostname, addresses });
  await put("opened/setup/public/host-0123456789abcdef/provision.json", { dns: { serverIpv4: "127.0.0.4" },
    rpcTransportUrl: `http://127.0.0.1:${(rpc.address() as { port: number }).port}` });
  await put("opened/state/wizard/web2-wizard-original.json", { schema: "pirate.web2-wizard-original/1", revision: 1,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } });
  await put("opened/state/data/db/x/metadata.sqlite", "");
  await put("opened/keys/roles/channel.bin", "channel");
  await put("opened/copy-sha256", "a".repeat(64) + "\n");
  for (const path of ["state/maintenance", "state/data", "state/plans", "state/wizard", "state/service", "keys", "setup/public"])
    await mkdir(at(path), { recursive: true, mode: 0o700 });
  await chmod(at("setup"), 0o755); // As setup makes it.
  const issuerDir = at("opened/keys/issuer"), issuer = await initWeb2HostIssuer({ issuerDir, keyId: "community-example", excludeRoots: [at("state")] });
  await withIssuerKey(issuerDir, issuer, (key) => put("opened/state/service/service-secrets/backend.json",
    { bindingPolicy: signRecord({}, issuer.trust, key) }));
  const file = at("opened/state/data/db/x/community.sqlite"), db = new DatabaseSync(file);
  db.exec("CREATE TABLE application_identity(id INTEGER); CREATE TABLE native_application_original(singleton INTEGER,original_digest TEXT,original_json TEXT)");
  db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").run("d".repeat(64),
    JSON.stringify({ record: { body: { draft: { enrollment: { communityId } } } } }));
  const plan = await loadMigrationAndSchemaPlan("f".repeat(64), { privateDance: true });
  await recordRelease(db, plan);
  db.close();
  await put("opened/state/service/web2-local-installation.json", { release: { body: { sourceHead: "4".repeat(40) } } });
  await put("plan.json", plan);
  await put("older.json", { ...plan, migrations: plan.migrations.slice(0, -1) });
  const input = { opened: at("opened"), copySha256: "a".repeat(64), state: at("state"), keys: at("keys"), setup: at("setup"),
    hostname, serverIpv4: "127.0.0.9", oldServer: "127.0.0.4", migrationPlan: at("plan.json") };
  const place = (changed: Partial<typeof input & { sourceHead?: string }> = {}) =>
    placeHostReturn({ ...input, ...changed }, { addresses: async () => [], port: 1, timeoutMs: 1000 });
  for (const oldServer of ["", "yes", "127.0.0.9"]) await assert.rejects(place({ oldServer }), /community_return_old_server_not_confirmed/);
  await assert.rejects(place({ copySha256: "b".repeat(64) }), /community_return_other_copy/, "a choices file of an earlier return");
  await assert.rejects(place({ hostname: "other.example" }), /community_return_other_hostname/);
  assert.deepEqual(await place({ migrationPlan: at("older.json") }), { otherRelease: { copy: "4".repeat(40) } });
  // Same tables, different recorded release commit: refused before anything is placed.
  assert.deepEqual(await place({ sourceHead: "5".repeat(40) }), { otherRelease: { copy: "4".repeat(40) } });
  await assert.rejects(stat(at("state/maintenance/maintenance-guard.json")), { code: "ENOENT" }, "nothing is placed on commit mismatch");
  chain = 1;
  await assert.rejects(place({ sourceHead: "4".repeat(40) }), /community_return_chain_unreadable/);
  await assert.rejects(stat(at("state/maintenance/maintenance-guard.json")), { code: "ENOENT" }, "nothing is placed yet");
  chain = 6343;
  const freshTarget = async (label: string) => {
    for (const path of ["state/maintenance", "state/data", "state/plans", "state/wizard", "state/service", "keys", "setup/public"])
      await mkdir(at(label, path), { recursive: true, mode: 0o700 });
    await chmod(at(label, "setup"), 0o755);
    return { state: at(label, "state"), keys: at(label, "keys"), setup: at(label, "setup") };
  };
  // A missing release note warns as "missing" (and names missing on table mismatch).
  await rm(at("opened/state/service/web2-local-installation.json"));
  assert.deepEqual(await place({ migrationPlan: at("older.json"), sourceHead: "5".repeat(40) }),
    { otherRelease: { copy: null, copyState: "missing" } });
  const missingWarned = await place({ ...(await freshTarget("missing-note")), sourceHead: "5".repeat(40) });
  assert("releaseWarning" in missingWarned);
  assert.deepEqual(missingWarned.releaseWarning, { copyRelease: "missing", thisRelease: "5".repeat(40) });
  // An unreadable/corrupt release note warns as "damaged" (and names damaged on table mismatch).
  await put("opened/state/service/web2-local-installation.json", "{not valid json");
  assert.deepEqual(await place({ migrationPlan: at("older.json"), sourceHead: "5".repeat(40) }),
    { otherRelease: { copy: null, copyState: "damaged" } });
  const damagedWarned = await place({ ...(await freshTarget("damaged-note")), sourceHead: "5".repeat(40) });
  assert("releaseWarning" in damagedWarned);
  assert.deepEqual(damagedWarned.releaseWarning, { copyRelease: "damaged", thisRelease: "5".repeat(40) });
  await put("opened/state/service/web2-local-installation.json", { release: { body: { sourceHead: "4".repeat(40) } } });
  const first = await place({ sourceHead: "4".repeat(40) });
  assert("accounts" in first);
  assert.deepEqual(first.accounts, Object.fromEntries(Object.entries(addresses).map(([name, address]) => [name, { address, transactions: 5 }])));
  assert.equal("releaseWarning" in first, false);
  count = 6;
  assert.deepEqual(await place({ sourceHead: "4".repeat(40) }), first, "a later run keeps the first reading");

  assert.deepEqual(first.names, { hns: null, ens: null });
  const provision = (hostFingerprint: string) => put("provision.json",
    { bindingPolicyBody: { installationId: "community-example", hostFingerprint, graph: { durableScope: "e".repeat(64) } } });
  await put("request.json", { state: at("state"), plans: at("state/plans"), issuerDir, provision: at("provision.json") });
  const permit = () => runHostCompose("return-permit", at("request.json"));
  await provision("1".repeat(64));
  await permit();
  const record = await readFile(at("state/plans/web2-return.json"), "utf8");
  assert.deepEqual(verifyRecord(JSON.parse(record), issuer.trust), { schema: "pirate.web2-community-return/1",
    installationId: "community-example", durableScope: "e".repeat(64), communityId, copySha256: "a".repeat(64),
    originalDigest: "d".repeat(64), hostFingerprint: "1".repeat(64) });
  await permit();
  assert.equal(await readFile(at("state/plans/web2-return.json"), "utf8"), record);
  await provision("2".repeat(64));
  await assert.rejects(permit(), /community_return_permit_changed/);
});

// Ways to fail: every key stays in the clear on the operator's machine; half of a copy
// gets the name that setup reads; a second copy replaces the first; a used server takes one.
test("an opened copy reaches the server whole and private, once, and nothing of it stays behind", {
  skip: process.getuid!() !== 0 && "needs root, as on the server",
}, async (t) => {
  const top = await folder(t), at = (...path: string[]) => join(top, ...path), site = "return-test-" + process.pid;
  const base = "/var/lib/pirate-web2-return", target = join(base, site), unit = `/etc/systemd/system/pirate-web2-${site}.service`;
  t.after(async () => { await rm(target, { recursive: true, force: true }); await rm(unit, { force: true }); });
  const { privateKey, publicKey } = await createKey(at("key")), copy = at("a.copy");
  const lists = { notComplete: [{ object: "song", reason: "gone" }], leftOut: [] };
  const files = { "state/data/objects/a b": "song", "keys/roles/channel.bin": "channel-key", [REPORT]: JSON.stringify(lists) };
  const writer = copyWriter(createWriteStream(copy), site, readPublicKey(await readFile(publicKey)));
  for (const [path, text] of Object.entries(files)) await writer.file(path, text.length, [Buffer.from(text)]);
  await writer.finish({});
  // As SSH, it gives the last argument to a shell on the server.
  const ssh = async (name: string, line: string) => {
    await writeFile(at(name), `#!/bin/bash\ncommand=\${@: -1}\n${line}\n`, { mode: 0o700 });
    return at(name);
  };
  const send = (program: string, work = at("work"), to = site) =>
    sendReturn({ copy, privateKeyFile: privateKey, work, server: "admin@server.example", site: to, ssh: program });
  const works = await ssh("ssh", 'exec bash -c "${command#sudo -n }"');
  const nothing = async () => {
    await assert.rejects(stat(at("work")), { code: "ENOENT" });
    assert.deepEqual((await readdir(base).catch(() => [] as string[])).filter((name) => name.includes(site)), []);
  };
  await mkdir(at("mine"));
  await assert.rejects(send(works, at("mine")), /return_work_folder_exists/);
  assert((await stat(at("mine"))).isDirectory());
  await assert.rejects(send(works, at("work"), "other"), /return_other_site/);
  await nothing();
  await assert.rejects(send(await ssh("ssh-cut", 'head -c 700 | bash -c "${command#sudo -n }"')), /return_incomplete/);
  await nothing();
  await writeFile(unit, "");
  await assert.rejects(send(works), /return_server_in_use/);
  await rm(unit);
  await nothing();

  const sent = await send(works);
  assert.deepEqual([sent.status, sent.notComplete, sent.returning.directory], ["sent", lists.notComplete, target]);
  assert.equal(sent.returning.copySha256, (await readFile(copy)).subarray(-32).toString("hex"));
  await assert.rejects(stat(at("work")), { code: "ENOENT" });
  assert.equal((await stat(target)).mode & 0o777, 0o700);
  assert.equal((await readFile(join(target, "copy-sha256"), "utf8")).trim(), sent.returning.copySha256);
  for (const [path, text] of Object.entries(files)) {
    assert.equal(await readFile(join(target, path), "utf8"), text);
    assert.equal((await stat(join(target, path))).mode & 0o777, 0o600);
  }
  await assert.rejects(send(works), /return_already_sent/);
  assert.equal(await readFile(join(target, "keys/roles/channel.bin"), "utf8"), "channel-key");
});
