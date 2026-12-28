// A return can hide an unused purchase, reuse an uncertain publication, forget
// a late receipt, or mistake a surviving stamp for proof of a missing order.
// Exercise settlement, host selection and receipt pinning with offline observations.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { keccak256, toHex } from "viem";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashText } from "../packages/community/common.ts";
import { LIVE_VERSION } from "../packages/community/live.ts";
import { communityLiveApi } from "../services/community-live.ts";
import { liveOrders, payerLiveReview, reservedPaymentLink } from "../services/community-live-evidence.ts";
import { request, validate } from "../services/community-live-receipt.ts";
import { liveSetupKey } from "../services/community-live-setup.ts";
import { checkedPurchase } from "../services/community-live-start.ts";
import { heldAfter, recordPaymentStep } from "../services/live-payment-hold.ts";
import { LOST_LIVE } from "../services/return-hold-file.ts";
import { snapshot } from "./fixtures/live-paid-checkout.ts";

const hex = (digit: string, size = 32) => `0x${digit.repeat(2 * size)}` as const;
const communityId = hex("1"), hostWallet = hex("2", 20), owner = hex("3", 20), payer = hex("4", 20);
const accountId = "host", setupId = "10000000-0000-4000-8000-000000000001";
const binding = { communityId, setupId, accountId, hostWallet };
const quote = {
  community: communityId, setup: keccak256(toHex(JSON.stringify([communityId, setupId]))),
  order: hex("5"), owner, payer, first: 10, last: 30, depth: 21, bucketDepth: 16,
  pricePerBlock: "209528", perChunk: "28965150720", total: "60744323762749440",
};
const same = { paidOwner: owner, hostWallet, copySha256: "a".repeat(64) };
const changed = { ...same, paidOwner: hex("8", 20) };

async function site(t: TestContext, beforeOrder = false) {
  const dir = await mkdtemp(join(tmpdir(), "live-return-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "copy.sqlite"), source = new DatabaseSync(":memory:");
  t.after(() => source.close());
  for (const name of ["0001_setup", "0002_first_song", "0008_karaoke", "0029_live", "0031_live_paid_orders"])
    source.exec(await readFile("apps/community-wizard/infra/migrations/" + name + ".sql", "utf8"));
  source.prepare("INSERT INTO community_accounts VALUES(?,?,1)").run(accountId, hex("9"));
  source.prepare("INSERT INTO credential_bindings VALUES('binding',?,'moss',6343,?,1)").run(accountId, hostWallet);
  const copy = () => source.prepare("VACUUM INTO ?").run(file);
  if (beforeOrder) copy();

  let time = Date.now(), finalized = false, ttl = 600_000, reads = 0;
  const now = () => time;
  const objects = new Map<string, string>();
  const MEDIA = {
    async put(key: string, value: string) { objects.set(key, value); },
    async get(key: string) { return objects.has(key) ? new Response(objects.get(key)) : null; },
  } as unknown as R2Bucket;
  objects.set(liveSetupKey(communityId, setupId), JSON.stringify({
    schema: LIVE_VERSION, id: setupId, communityId, accountId, paidOwner: owner,
    title: "Live", createdAtMs: time, updatedAtMs: time, replayHours: 72,
  }));
  const receipt = () => snapshot(quote, now(), finalized ? 21 : 19, 30, hex("6"), ttl);
  const open = (sql: DatabaseSync, selection = same) => {
    const DB = sqliteD1(sql) as unknown as D1Database;
    const orders = liveOrders(DB, selection.paidOwner, {
      async observe() { reads++; return receipt(); },
      async checkLocal() { return true; },
    }, now);
    const scope = { ...binding, hostWallet: selection.hostWallet };
    const confirm = () => orders.admission.confirm!(scope, quote.order, payer, "sponsor");
    return { DB, MEDIA, orders, confirm, scope };
  };
  const old = open(source);
  await old.orders.reserve(binding, payer, quote, time + 60_000);
  const issued = await reservedPaymentLink(old.DB, owner, binding);
  assert.ok(issued);
  const { link } = issued;
  const review = await payerLiveReview(old.DB, link, payer, now);
  assert.ok(review);
  await recordPaymentStep(old, link, payer, "opened", now);
  assert.ok(await heldAfter(old, link, now()));
  const restore = (selection = same) => {
    if (!beforeOrder) copy();
    time += 61_000;
    const first = settleCommunity(file, now(), selection);
    const again = settleCommunity(file, time + 1, selection);
    assert.deepEqual(again.broadcasts, []);
    const sql = new DatabaseSync(file);
    t.after(() => sql.close());
    const back = open(sql, selection);
    const notices = sql.prepare("SELECT value FROM karaoke_state WHERE key GLOB ?").all(LOST_LIVE + "*")
      .map(row => JSON.parse(String(row.value)));
    return { ...back, sql, first, notices };
  };
  return { ...old, source, link, review, now, restore, receipt, reads: () => reads,
    finalize() { finalized = true; }, expire() { ttl = 0; } };
}

type Restored = ReturnType<Awaited<ReturnType<typeof site>>["restore"]>;
async function reserved(back: Restored, now: () => number) {
  const origin = "https://community.invalid", session = "a".repeat(64);
  back.sql.prepare("INSERT OR REPLACE INTO community_sessions VALUES(?,?,?,?,'binding','csrf',?)")
    .run(hashText(session), communityId, origin, accountId, now() + 3_600_000);
  const result = await communityLiveApi(new Request(origin + "/api/live/reserved-setup", {
    headers: { cookie: "__Host-community_session=" + session },
  }), { DB: back.DB, MEDIA: back.MEDIA, LIVE_HOST_WALLET: hostWallet, LIVE_PAID_OWNER: back.orders.admission.owner },
  { origin, communityId }, body => Response.json(body), async () => assert.fail("unexpected transport"),
  now, back.orders.admission, async () => assert.fail("unexpected quote"));
  assert.equal(result?.status, 200);
  return result!.json();
}

for (const publication of ["no playlist", "confirmed playlist", "uncertain playlist", "changed writer", "expired storage"] as const)
test("return with a paid preparing broadcast and " + publication, async t => {
  const s = await site(t);
  s.finalize();
  const paidAdmission = await checkedPurchase(s.orders.admission, binding, s.now);
  s.source.prepare(`INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,
    admission_state,broadcast_json,created_at_ms,updated_at_ms) VALUES(?,'broadcast',?,?,'post','live','preparing',?,?,?)`)
    .run(communityId, setupId, accountId, JSON.stringify({ id: "broadcast", communityId, setupId, accountId,
      state: "live", mediaTransport: "swarm", paidAdmission }), s.now(), s.now());
  if (publication === "confirmed playlist" || publication === "uncertain playlist")
    s.source.prepare(`INSERT INTO live_swarm_publication_events(community_id,broadcast_id,sequence,path,kind,
      status,byte_length,received_at_ms,attempts,feed_index,payload_sha256,confirmed_at_ms,error)
      VALUES(?,'broadcast',3,'live.m3u8','playlist',?,100,?,1,'0000000000000000',?,?,?)`)
      .run(communityId, publication === "confirmed playlist" ? "confirmed" : "uploading", s.now(), "b".repeat(64),
        publication === "confirmed playlist" ? s.now() : null,
        publication === "uncertain playlist" ? "swarm_paid_soc_outstanding@" + s.now() : null);

  if (publication === "expired storage") s.expire();
  const changedWriter = publication === "changed writer";
  const back = s.restore(changedWriter ? changed : same);
  assert.deepEqual(back.first.broadcasts, ["broadcast"]);
  assert.deepEqual(back.first.paidWithoutBroadcast, []);
  assert.deepEqual(back.notices, changedWriter
    ? [{ copySha256: same.copySha256, payer, paid: true, settledAt: s.now(), closed: false }] : []);
  const row = back.sql.prepare("SELECT admission_state,broadcast_json,revision FROM live_broadcasts").get()!;
  assert.equal(row.admission_state, "ended");
  assert.equal(row.revision, 1);
  assert.deepEqual(JSON.parse(String(row.broadcast_json)).paidAdmission, paidAdmission);
  if (publication === "confirmed playlist" || publication === "uncertain playlist") {
    const event = back.sql.prepare("SELECT status,feed_index,payload_sha256 FROM live_swarm_publication_events").get()!;
    assert.equal(event.status, publication === "confirmed playlist" ? "confirmed" : "skipped");
    assert.equal(event.feed_index, "0000000000000000");
    assert.equal(event.payload_sha256, "b".repeat(64));
  }
  assert.deepEqual(await reserved(back, s.now), { setupId: null });
  const confirmation = await back.confirm();
  if (changedWriter) assert.equal(confirmation, null);
  else if (publication === "expired storage") {
    assert.ok(confirmation && "short" in confirmation);
    assert.equal(confirmation.short?.remainingSeconds, 0);
    assert.equal(await back.orders.admission.read(binding), null);
  } else {
    assert.equal(confirmation?.phase, "ready");
    assert.deepEqual(await checkedPurchase(back.orders.admission, binding, s.now), paidAdmission);
  }
});

test("an order in the copy can pin a later confirmation once after quote expiry", async t => {
  const s = await site(t);
  assert.equal((await s.confirm())?.phase, "confirming");
  const back = s.restore();
  s.finalize();
  assert.deepEqual(await reserved(back, s.now), { setupId });
  assert.equal((await back.confirm())?.phase, "ready");
  assert.deepEqual(await reserved(back, s.now), { setupId });
  assert.deepEqual(back.sql.prepare("SELECT nonce,tx,height,block_hash,log_index FROM live_paid_orders").all()
    .map(row => ({ ...row })), [{ nonce: quote.order, tx: hex("6"), height: 20, block_hash: hex("7"), log_index: 2 }]);
  assert.equal(await payerLiveReview(back.DB, s.link, payer, s.now), null);
});

for (const timing of ["before", "after"] as const)
for (const [kind, selection] of [
  ["same writer", same], ["different writer", changed], ["different host", { ...same, hostWallet: hex("9", 20) }],
] as const)
test(`order missing from the copy, final ${timing} return, ${kind}`, async t => {
  const s = await site(t, true);
  if (timing === "before") {
    s.finalize();
    assert.equal((await s.confirm())?.phase, "ready");
  }
  const back = s.restore(selection);
  if (timing === "after") {
    assert.equal(await back.confirm(), null);
    s.finalize();
  }
  assert.equal(validate(quote, s.receipt()).state, "claimable");
  // The same external evidence fits a different local setup.
  const other = { ...quote, setup: hex("a") };
  assert.equal(request(other).buy.data, s.review.review.purchase);
  assert.equal(validate(other, s.receipt()).state, "claimable");
  const before = s.reads();
  assert.equal(await back.confirm(), null);
  assert.equal(await back.orders.admission.read(back.scope), null);
  assert.equal(await reservedPaymentLink(back.DB, selection.paidOwner, back.scope), null);
  assert.equal(await payerLiveReview(back.DB, s.link, payer, s.now), null);
  // Even retaining the original opened marker cannot hold the missing row.
  assert.equal(await heldAfter(back, s.link, s.now()), undefined);
  if (kind === "same writer") assert.deepEqual(await reserved(back, s.now), { setupId: null });
  assert.equal(s.reads(), before);
  assert.deepEqual(back.notices, []);
  assert.equal(back.sql.prepare("SELECT count(*) AS n FROM live_paid_orders").get()!.n, 0);
});
