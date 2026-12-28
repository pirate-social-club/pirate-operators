import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import type { MediaStatus } from "../packages/community-media/contracts.ts";
import { videoPinScope } from "../packages/community-media/video-pin.ts";
import { videoSite } from "./fixtures/restored-video-consent.ts";

test("returning an older copy cannot renew a withdrawn video's consent", { timeout: 240_000 }, async t => {
  const site = await videoSite(t);
  const { f, app, clips, record, sweep, visible, effects } = site;

  // A normal waiting clip really goes through the scheduler and becomes public.
  const published = crypto.randomUUID();
  await clips.save(published, new TextEncoder().encode("earlier public clip"), {
    state: "publishing", waitingSince: Date.now(), error: "media_waiting_for_storage",
  });
  assert.ok((await sweep()).includes(published));
  await sweep();
  const receipt = (await record(published)).videoPost?.transactionHash;
  assert.ok(receipt);
  assert.deepEqual(await visible(published), { listed: true, playback: 200 });

  // Another clip reached simulated storage but the reply never came back.
  const pending = await clips.unposted();
  let lost = false;
  f.pinner.transport = async (request, forward) => {
    const response = await forward(request);
    if (new URL(request.url).pathname === "/api/v0/add") {
      lost = true;
      throw Error("simulated lost add reply");
    }
    return response;
  };
  await site.process(pending);
  f.pinner.transport = undefined;
  assert.ok(lost);
  const intent = (await record(pending)).videoPost;
  assert.ok(intent && !intent.operation);
  const operation = hashJson(videoPinScope(clips.config, intent.postId, "video"));
  const purchase = () => f.pinJournal(db => db.prepare(`SELECT request_hash,intent_json,state,result_json,sent_at
    FROM funded_pins JOIN pin_adds_sent USING(operation_id) WHERE operation_id=?`).get(operation));
  const unknown = purchase();
  assert.ok(unknown && unknown.sent_at && !unknown.result_json);
  assert.ok(unknown.state === "running" || unknown.state === "uncertain");

  const before = await effects();
  await site.full();
  const waiting = await clips.unposted();
  await site.process(waiting);
  const old = await record(waiting);
  assert.equal(old.state, "publishing");
  assert.equal(old.error, "media_waiting_for_storage");
  assert.ok(old.waitingSince && old.renditionKey && !old.danceIntent);
  assert.equal(old.videoPost, undefined);
  assert.equal(old.publicConsent, true);
  assert.equal(old.publicationConsent, "pirate.public-video/1");

  const restore = await site.copy();
  const deleted = await site.author.write(`/api/media/${waiting}`, "DELETE", "");
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.equal((await record(waiting)).state, "withdrawn");
  assert.equal(await app.env.MEDIA.head(old.renditionKey), null);
  assert.deepEqual(await effects(), before);

  await restore();
  assert.ok(await app.env.MEDIA.head(old.renditionKey));
  await site.free();
  const woke = (await sweep()).includes(waiting);
  await site.restart();
  await sweep();

  async function exposure(id: string) {
    const { listed, playback } = await visible(id);
    return { listed, denied: playback === 409 || playback === 410 };
  }
  async function observe() {
    const item = await record(waiting);
    return {
      staged: !!item.videoPost, confirmed: !!item.videoPost?.transactionHash,
      ...await exposure(waiting), ...await effects(),
    };
  }
  const first = await observe();
  const again = await site.copy();
  await again();
  await sweep();
  const second = await observe();
  t.diagnostic(JSON.stringify({ before, woke, first, second }));

  await t.test("a lost reply keeps its original purchase and cannot authorize another", async () => {
    assert.deepEqual(purchase(), unknown);
    assert.deepEqual((await record(pending)).videoPost, intent);
    assert.deepEqual(await exposure(pending), { listed: false, denied: true });
  });
  await t.test("an existing publication stays readable under its original receipt", async () => {
    assert.equal((await record(published)).videoPost?.transactionHash, receipt);
    assert.deepEqual(await visible(published), { listed: true, playback: 200 });
  });
  const privateOnly = { staged: false, confirmed: false, listed: false, denied: true, ...before };
  await t.test("space returning and a restart cannot stage, buy or show the withdrawn clip", () => {
    assert.deepEqual(first, privateOnly);
  });
  await t.test("a second copy still needs the member's fresh choice", () => {
    assert.deepEqual(second, privateOnly);
  });
});

test("refilling the publisher wallet after return cannot revive a withdrawn video that awaited funds", { timeout: 240_000 }, async t => {
  const site = await videoSite(t);
  const { app, clips, record, sweep, visible, effects } = site;

  // Normal restart without return still publishes an awaiting-funds clip after refill.
  await site.wallet("0x0");
  const restarted = await clips.unposted();
  await site.process(restarted);
  const normalWait = await record(restarted);
  assert.equal(normalWait.state, "publishing");
  assert.equal(normalWait.error, "publication_publisher_balance_low");
  assert.equal(normalWait.waitingSince, undefined);
  assert.equal(normalWait.videoPost, undefined);
  await site.restart();
  await site.wallet("0x3635c9adc5dea00000");
  assert.ok((await sweep()).includes(restarted));
  await sweep();
  const receipt = (await record(restarted)).videoPost?.transactionHash;
  assert.ok(receipt);
  assert.deepEqual(await visible(restarted), { listed: true, playback: 200 });

  // A second clip with its source and rendition awaits publisher funds at snapshot time,
  // then its author withdraws it before return.
  await site.wallet("0x0");
  const unfunded = crypto.randomUUID();
  const sourceKey = `community-media/${encodeURIComponent(clips.config.communityId)}/${unfunded}/source/${crypto.randomUUID()}`;
  const sourceBytes = new TextEncoder().encode(`unfunded clip ${unfunded}`);
  await app.env.MEDIA.put(sourceKey, sourceBytes);
  await clips.save(unfunded, sourceBytes, {
    state: "publishing", sourceKey, sealedAt: Date.now(), expiresAt: Number.MAX_SAFE_INTEGER,
  });
  await site.process(unfunded);
  const old = await record(unfunded);
  assert.equal(old.state, "publishing");
  assert.equal(old.error, "publication_publisher_balance_low");
  assert.equal(old.waitingSince, undefined);
  assert.equal(old.videoPost, undefined);
  assert.equal(old.sourceKey, sourceKey);
  assert.ok(old.renditionKey);

  const before = await effects();
  const restore = await site.copy();
  const deleted = await site.author.write(`/api/media/${unfunded}`, "DELETE", "");
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.equal((await record(unfunded)).state, "withdrawn");
  assert.equal(await app.env.MEDIA.head(sourceKey), null);
  assert.equal(await app.env.MEDIA.head(old.renditionKey), null);
  assert.deepEqual(await effects(), before);

  // Interrupted return settlement repeats settleCommunity before reopening.
  await restore({ repeatSettle: true });
  assert.ok(await app.env.MEDIA.head(sourceKey));
  assert.ok(await app.env.MEDIA.head(old.renditionKey));
  const held = await record(unfunded) as Awaited<ReturnType<typeof record>> & { returnError?: string };
  assert.equal(held.state, "failed");
  assert.equal(held.error, "media_public_consent_required");
  assert.equal(held.returnError, "media_public_consent_required");
  assert.equal(held.revision, old.revision + 1);
  assert.equal(held.sourceKey, sourceKey);
  assert.equal(held.recordingSha256, old.recordingSha256);
  assert.equal(held.publicationConsent, old.publicationConsent);

  // Wallet refill, sweep, stale queue delivery and post-return restart cannot publish it.
  await site.wallet("0x3635c9adc5dea00000");
  const woke = (await sweep()).includes(unfunded);
  await site.process(unfunded);
  await site.restart();
  await sweep();

  const exposure = async (id: string) => {
    const { listed, playback } = await visible(id);
    return { listed, denied: playback === 409 || playback === 410 };
  };
  assert.equal(woke, false);
  assert.deepEqual(await exposure(unfunded), { listed: false, denied: true });
  assert.equal((await record(unfunded)).videoPost, undefined);
  assert.deepEqual(await effects(), before);

  // Renewed login sees the consent hold and cannot retry the restored job.
  const author = await site.f.login();
  const statusResponse = await app.fetch(`/api/media/${unfunded}`, { headers: { cookie: author.cookie } });
  assert.equal(statusResponse.status, 200, await statusResponse.clone().text());
  const status = await statusResponse.json() as MediaStatus;
  assert.equal(status.state, "failed");
  assert.equal(status.error, "media_public_consent_required");
  assert.equal(status.canRetry, false);
  const retry = await author.write(`/api/media/${unfunded}/retry`, "POST", "");
  assert.equal(retry.status, 409, await retry.clone().text());
  assert.deepEqual(await retry.json(), { error: "media_retry_unavailable" });

  // Existing eligible completed video stays readable; a second copy stays idempotent.
  assert.equal((await record(restarted)).videoPost?.transactionHash, receipt);
  assert.deepEqual(await visible(restarted), { listed: true, playback: 200 });
  const again = await site.copy();
  await again();
  await sweep();
  assert.deepEqual(await record(unfunded), held);
  assert.deepEqual(await effects(), before);
});
