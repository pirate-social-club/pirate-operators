import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { settleCommunity, settleOperator, settleTelegram } from "../deploy/linux/community-return-settle.ts";

const NOW = 1_800_000_000_000;
const migration = (name: string) => readFile(`apps/community-wizard/infra/migrations/${name}`, "utf8");
async function folder(t: { after(done: () => Promise<void>): void }) {
  const path = await mkdtemp(join(tmpdir(), "community-return-"));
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
  db.exec("PRAGMA foreign_keys=OFF");
  for (const name of ["0011_manual_rewards.sql", "0029_live.sql", "0031_live_paid_orders.sql"]) db.exec(await migration(name));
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
