import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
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
