import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import type { MediaStatus } from "../packages/community-media/contracts.ts";
import { videoSite } from "./fixtures/restored-video-consent.ts";

const month = 30 * 86_400_000;

test("a restored source cannot be posted by ordinary retry or stale delivery", { timeout: 240_000 }, async t => {
  const site = await videoSite(t);
  const { app, clips, record } = site;
  async function withSource(state: "publishing" | "failed") {
    const id = crypto.randomUUID();
    const sourceKey = `community-media/${encodeURIComponent(clips.config.communityId)}/${id}/source/${crypto.randomUUID()}`;
    const bytes = new TextEncoder().encode(`offline recording ${id}`);
    await app.env.MEDIA.put(sourceKey, bytes);
    await clips.save(id, bytes, {
      state, sourceKey, sealedAt: Date.now(),
      expiresAt: state === "publishing" ? Number.MAX_SAFE_INTEGER : Date.now() + month,
      ...(state === "failed" ? { error: "media_render_timeout" } : {}),
    });
    return { id, sourceKey, bytes };
  }
  const { id, sourceKey, bytes } = await withSource("publishing");
  const control = await withSource("failed");
  await site.full();
  await site.process(id);
  const waiting = await record(id);
  assert.ok(waiting.waitingSince && waiting.renditionKey && !waiting.videoPost);
  const restore = await site.copy();
  assert.equal((await site.author.write(`/api/media/${id}`, "DELETE", "")).status, 200);
  assert.equal(await app.env.MEDIA.head(sourceKey), null);
  const before = await site.effects();
  const start = Date.now();
  await restore();
  const end = Date.now();
  await site.free();

  async function statusOf(mediaId: string, cookie: string) {
    const response = await app.fetch(`/api/media/${mediaId}`, { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as MediaStatus;
  }
  async function noticesFor(mediaId: string, cookie: string) {
    const response = await app.fetch("/api/notifications", { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const list = await response.json() as CommunityNotifications;
    assert.equal(list.communityId, clips.config.communityId);
    assert.equal(list.viewerAuthorId, clips.row.author_id);
    return list.items.filter(item => item.kind === "video_failed" && item.id === mediaId);
  }
  async function checkRetry() {
    const author = await site.f.login();
    assert.deepEqual(await noticesFor(id, author.cookie), [{
      kind: "video_failed", id, at: waiting.sealedAt, reason: "media_public_consent_required",
    }]);
    const status = await statusOf(id, author.cookie);
    const retry = await author.write(`/api/media/${id}/retry`, "POST", "");
    assert.equal(retry.status, 409, await retry.clone().text());
    assert.deepEqual(await retry.json(), { error: "media_retry_unavailable" });
    assert.equal(status.canRetry, false);
    assert.equal(status.state, "failed");
    assert.equal(status.error, "media_public_consent_required");
  }
  const held = await record(id);
  const source = await app.env.MEDIA.get(sourceKey);
  assert.ok(source);
  assert.deepEqual(new Uint8Array(await source.arrayBuffer()), bytes);
  assert.ok(await app.env.MEDIA.head(waiting.renditionKey));
  await t.test("renewed login grants no consent even with both files present", checkRetry);
  await t.test("the original binding stays and only one failure period begins", async () => {
    assert.ok(held.expiresAt >= start + month && held.expiresAt <= end + month);
    assert.equal(held.revision, waiting.revision + 1);
    assert.equal(held.recordingSha256, waiting.recordingSha256);
    assert.equal(held.publicationConsent, waiting.publicationConsent);
    assert.deepEqual(held.publicSong, waiting.publicSong);
    assert.equal(held.sourceKey, sourceKey);
    assert.deepEqual(await app.db.prepare("SELECT state,revision,expires_at FROM community_media WHERE id=?")
      .bind(id).first(), { state: "failed", revision: held.revision, expires_at: held.expiresAt });
  });
  await site.process(id);
  const again = await site.copy();
  await again();
  await site.sweep();
  await t.test("another copy neither resets retention nor permits stale work", async () => {
    assert.deepEqual(await site.effects(), before);
    assert.deepEqual(await record(id), held);
    await checkRetry();
  });
  await t.test("a normal failed upload with a source still allows retry", async () => {
    const author = await site.f.login();
    const failed = await record(control.id);
    assert.deepEqual(await noticesFor(control.id, author.cookie), [{
      kind: "video_failed", id: control.id, at: failed.sealedAt, reason: "media_render_timeout",
      uploadedAt: failed.sealedAt, retryUntil: failed.expiresAt - month + 7 * 86_400_000,
    }]);
    assert.equal((await statusOf(control.id, author.cookie)).canRetry, true);
    const retry = await author.write(`/api/media/${control.id}/retry`, "POST", "");
    assert.equal(retry.status, 200, await retry.clone().text());
    assert.equal((await record(control.id)).state, "queued");
    assert.equal((await author.write(`/api/media/${control.id}`, "DELETE", "")).status, 200);
  });
  await t.test("dropping old failed files does not offer another upload", async () => {
    // Returned rows date the failure from the 30-day expiry. Age it by one week.
    const expiresAt = held.expiresAt - 7 * 86_400_000;
    await app.db.prepare(`UPDATE community_media SET expires_at=?1,
      body=json_set(body,'$.expiresAt',CAST(?1 AS INTEGER)) WHERE id=?2`)
      .bind(expiresAt, id).run();
    await site.sweep();
    assert.equal((await record(id)).filesDropped, true);
    assert.equal(await app.env.MEDIA.head(sourceKey), null);
    assert.equal(await app.env.MEDIA.head(waiting.renditionKey!), null);
    assert.equal((await record(id)).expiresAt, expiresAt);
    await checkRetry();
    // Older cleanup could replace the ordinary error on a held recording.
    await app.db.prepare(`UPDATE community_media SET body=json_set(body,'$.error','media_source_missing')
      WHERE id=?`).bind(id).run();
    await checkRetry();
  });
});

test("return leaves Dance and journaled waiting videos untouched", async t => {
  const dir = await mkdtemp(join(tmpdir(), "returned-videos-"));
  const file = join(dir, "community.sqlite");
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE community_media(id TEXT,community_id TEXT,request_id TEXT,state TEXT,
    purpose TEXT,revision INTEGER,expires_at INTEGER,body TEXT);
    CREATE TABLE dance_private_video_releases(community_id TEXT, released_media_id TEXT);
    INSERT INTO dance_private_video_releases VALUES ('community','winner')`);
  const insert = db.prepare(`INSERT INTO community_media VALUES (?, 'community', ?, 'publishing', 'public-feed', 1, ?, ?)`);
  for (const [id, fields] of Object.entries({
    routine: { danceIntent: "new_choreography" },
    performance: { performance: { referenceId: null } },
    winner: {},
    "dance-release:old": {},
    uncertain: { videoPost: { operation: { prepared_json: "original", retryAt: 123 } } },
    unconfirmed: { videoPost: { transactionHash: "pending" } },
  })) {
    insert.run(id, id, Number.MAX_SAFE_INTEGER, JSON.stringify({
      id, state: "publishing", purpose: "public-feed", publicConsent: true, mediaPolicyVersion: "song-clip/1",
      waitingSince: 100, publicationConsent: "pirate.public-video/1", ...fields,
    }));
  }
  const rows = () => db.prepare("SELECT * FROM community_media ORDER BY id").all();
  const original = rows();
  settleCommunity(file);
  assert.deepEqual(rows(), original);
});
