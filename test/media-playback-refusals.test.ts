// What a public clip's playback answers when it may not be shown. A failing
// chain proof must not replace the reason the community's own records give.
import assert from "node:assert/strict";
import test from "node:test";
import { publishedClips } from "./fixtures/published-clips.ts";

type Clips = Awaited<ReturnType<typeof publishedClips>>;

async function play({ f, ids }: Clips, method = "GET") {
  const response = await f.application.fetch(`/api/media/${ids[0]}/playback`, { method }),
    text = await response.text();
  return [response.status, response.ok || method === "HEAD" ? undefined : JSON.parse(text).error];
}

test("public playback keeps the reason a clip is refused", { timeout: 120_000 }, async (t) => {
  const clips = await publishedClips(1);
  const { f, ids } = clips;
  t.after(f.close);
  await f.application.fetch("/api/media/feed"); // Bring the song index up first.
  assert.deepEqual(await play(clips), [200, undefined]);
  assert.deepEqual(await play(clips, "HEAD"), [200, undefined]);

  const read = () =>
    f.application.db.prepare("SELECT body FROM community_media WHERE id=?").bind(ids[0]).first<{ body: string }>();
  const original = (await read())!.body;
  const write = (body: object | string) =>
    f.application.db
      .prepare("UPDATE community_media SET body=? WHERE id=?")
      .bind(typeof body === "string" ? body : JSON.stringify(body), ids[0])
      .run();
  const { videoPost, rendition, renditionKey, ...rest } = JSON.parse(original);
  const cases: [string, object, [number, string]][] = [
    ["an account that is no longer active, even without a video post",
      { ...rest, rendition, renditionKey, accountId: crypto.randomUUID() }, [403, "media_account_inactive"]],
    ["a clip without its playable copy", { ...rest, videoPost }, [409, "media_not_ready"]],
    ["a clip still being processed",
      { ...rest, videoPost, rendition, renditionKey, state: "processing" }, [409, "media_not_ready"]],
    ["a withdrawn clip, even without a video post",
      { ...rest, rendition, renditionKey, state: "withdrawn" }, [410, "media_unavailable"]],
  ];
  for (const [name, body, expected] of cases)
    await t.test(name, async () => {
      await write(body);
      try {
        assert.deepEqual(await play(clips), expected);
      } finally {
        await write(original);
      }
    });
  assert.deepEqual(await play(clips), [200, undefined]);
});

test("public playback of a song that allows no videos says it is unavailable", { timeout: 120_000 }, async (t) => {
  const clips = await publishedClips(1, false);
  t.after(clips.f.close);
  await clips.f.application.fetch("/api/media/feed");
  assert.deepEqual(await play(clips), [410, "media_unavailable"]);
});
