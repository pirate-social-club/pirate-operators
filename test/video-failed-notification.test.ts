// A video that fails after its author has left is told to that author. Ways
// this can fail: another member or a visitor reads it; one video is told twice,
// also after a second try failed; one that is on show, was withdrawn or has
// expired is told as failed; the private song or account facts come with it.
import assert from "node:assert/strict";
import test from "node:test";
import { publishedClips } from "./fixtures/published-clips.ts";

test("a failed video is told once, to its author alone", { timeout: 240_000 }, async (t) => {
  const { f, ids, owner } = await publishedClips(3);
  t.after(f.close);
  const { db } = f.application,
    [failed, shown, withdrawn] = ids as [string, string, string],
    other = await f.login("other"),
    set = (id: string, state: string, more: Record<string, unknown> = {}) =>
      db
        .prepare("UPDATE community_media SET state=?1,ready_at=0,body=json_patch(json_set(body,'$.state',?1),?2) WHERE id=?3")
        .bind(state, JSON.stringify(more), id)
        .run(),
    list = async (cookie?: string) => {
      const response = await f.application.fetch("/api/notifications", { headers: cookie ? { cookie } : {} });
      return { status: response.status, items: ((await response.json()) as { items?: unknown[] }).items };
    };
  assert.deepEqual(await list(owner.cookie), { status: 200, items: [] });

  const sealedAt = Date.now() - 60_000;
  await set(failed, "failed", { error: "media_video_too_short", sealedAt, attempts: 1 });
  await set(withdrawn, "withdrawn", { error: "media_processing_failed", sealedAt });
  const told = { status: 200, items: [{ kind: "video_failed", id: failed, at: sealedAt, reason: "media_video_too_short" }] };
  assert.deepEqual(await list(owner.cookie), told);
  assert.deepEqual((await list(other.cookie)).items, []);
  assert.equal((await list()).status, 401);

  // A second try that fails too is the same video, not a second notice.
  await set(failed, "queued", { attempts: 2 });
  assert.deepEqual((await list(owner.cookie)).items, []);
  await set(failed, "failed", { attempts: 2 });
  assert.deepEqual(await list(owner.cookie), told);

  // A late failure is dated when it happened. No source path or account
  // facts leave the service. Once dropped, the same notice loses its offer.
  const failedAt = Date.now(), retryUntil = failedAt + 7 * 86_400_000;
  await set(failed, "failed", { failedAt, sourceKey: "source/recording", videoPost: null, songTitle: "Second song" });
  const notice = { ...told.items[0], at: failedAt };
  assert.deepEqual((await list(owner.cookie)).items, [{ ...notice, retryUntil, uploadedAt: sealedAt, songTitle: "Second song" }]);
  assert.deepEqual((await list(other.cookie)).items, []);
  await set(failed, "failed", { filesDropped: true });
  assert.deepEqual((await list(owner.cookie)).items, [notice]);

  // It is in no public list, and the one still shown is.
  const feed = (await (await f.application.fetch("/api/media/feed")).json()) as { items: { id: string }[] };
  assert.deepEqual(feed.items.map((item) => item.id), [shown]);

  await set(failed, "expired");
  assert.deepEqual((await list(owner.cookie)).items, []);
});
