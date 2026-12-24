// The public clip feed and playback over the real installed route and a local
// chain, on a fake clock for the reuse only. Guarded here: chain reads on a warm
// answer, a removed clip that is still served or confirmed as unchanged, an
// answer kept past 90 s, a removal by the author or the community owner that the
// kept list does not show at once, and private media reaching the shared store.
import assert from "node:assert/strict";
import test from "node:test";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { publishedClips } from "./fixtures/published-clips.ts";

/** Says which keys a request looked at or filled. */
class RecordingStore extends PublicResultStore {
  readonly keys: string[] = [];
  override peek<T>(key: string) {
    this.keys.push(key);
    return super.peek<T>(key);
  }
  override read<T>(...args: Parameters<PublicResultStore["read"]>) {
    this.keys.push(args[0]);
    return super.read(...args) as Promise<T>;
  }
  override put(key: string, value: unknown, verifiedAt: number) {
    this.keys.push(key);
    super.put(key, value, verifiedAt);
  }
}

test("public clips are reused, refreshed and withdrawn as agreed", { timeout: 240_000 }, async (t) => {
  const { f, ids } = await publishedClips(2);
  t.after(f.close);
  const { env, db } = f.application,
    owner = await f.login(),
    member = await f.login("other"),
    [first, second] = ids as [string, string];
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  const ask = async (path: string, headers: Record<string, string> = {}) => {
    const start = f.chain.rpcMethods.length,
      response = await f.application.fetch(path, { headers }),
      text = await response.text();
    return { status: response.status, text, headers: response.headers, chainReads: f.chain.rpcMethods.length - start };
  };
  const feed = (headers?: Record<string, string>) => ask("/api/media/feed", headers),
    play = (id: string, headers?: Record<string, string>) => ask(`/api/media/${id}/playback`, headers),
    listed = (text: string) => (JSON.parse(text) as { items: { id: string }[] }).items.map((item) => item.id),
    refreshed = async () => {
      await Promise.all(refreshes);
      refreshes = [];
    },
    set = (id: string, column: "state" | "purpose", value: string) =>
      db
        .prepare(`UPDATE community_media SET ${column}=?1,body=json_set(body,'$.${column}',?1) WHERE id=?2`)
        .bind(value, id)
        .run();

  await feed(); // Bring the song index up to the chain first.
  const plainFeed = await feed(),
    plainClip = await play(first);
  assert.deepEqual([plainFeed.status, listed(plainFeed.text)], [200, ids]);
  assert.equal(plainClip.status, 200);
  const store = new RecordingStore({
    now: () => now,
    unreachable: chainUnreachable,
    places: { playback: 8, clips: 2 },
  });
  env.PUBLIC_RESULTS = store;
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };

  await t.test("what the database refuses is answered without a chain read", async () => {
    const unknown = await play(crypto.randomUUID());
    assert.deepEqual([unknown.status, JSON.parse(unknown.text), unknown.chainReads], [404, { error: "media_not_found" }, 0]);
  });

  await t.test("the feed's check also prepares playback, with the same bytes for every reader", async () => {
    const cold = await feed();
    await refreshed();
    assert.ok(cold.chainReads > 0);
    for (const headers of [{}, { cookie: member.cookie }, { cookie: owner.cookie }] as Record<string, string>[]) {
      const page = await feed(headers),
        clip = await play(first, headers);
      assert.deepEqual([page.status, page.text, page.chainReads], [200, plainFeed.text, 0]);
      assert.deepEqual([clip.status, clip.text, clip.chainReads], [200, plainClip.text, 0]);
      assert.equal(page.headers.get("set-cookie") ?? clip.headers.get("set-cookie"), null);
    }
    assert.equal(refreshes.length, 0);
  });

  const etag = plainClip.headers.get("etag")!;
  await t.test("a browser may keep a published clip but must ask, and never mixes two versions", async () => {
    assert.match(etag, /^"[0-9a-f]{64}"$/);
    const whole = await play(first);
    assert.deepEqual([whole.headers.get("cache-control"), whole.headers.get("etag")], ["private, no-cache", etag]);
    const unchanged = await play(first, { "if-none-match": etag });
    assert.deepEqual([unchanged.status, unchanged.text, unchanged.headers.get("etag")], [304, "", etag]);
    const part = await play(first, { range: "bytes=2-5", "if-range": etag });
    assert.deepEqual([part.status, part.text], [206, plainClip.text.slice(2, 6)]);
    const other = await play(first, { range: "bytes=2-5", "if-range": '"another version"' });
    assert.deepEqual([other.status, other.text], [200, plainClip.text]);
    assert.equal((await play(second, { "if-none-match": etag })).status, 200);
    assert.match((await feed()).headers.get("cache-control")!, /no-store/);
  });

  await t.test("an outage is bridged up to 90 s after the last proof, not longer", async () => {
    await feed();
    await refreshed();
    f.chain.unavailable(true);
    now += 89_000;
    assert.equal((await feed()).text, plainFeed.text);
    assert.equal((await play(first)).status, 200);
    await refreshed();
    now += 2_000;
    const page = await feed(),
      clip = await play(first);
    f.chain.unavailable(false);
    assert.notEqual(page.status, 200);
    assert.notEqual(clip.status, 200);
    await refreshed();
    assert.equal((await feed()).text, plainFeed.text);
    await refreshed();
  });

  await t.test("a configuration changed on the chain, seen by any refresh, ends the reuse of clips too", async () => {
    await ask("/api/feed");
    await refreshed();
    await f.chain.nextRevision();
    now += 20_000;
    await ask("/api/feed");
    await refreshed();
    const clip = await play(first);
    assert.deepEqual([clip.status, clip.text], [200, plainClip.text]);
    assert.ok(clip.chainReads > 0, "it was proved again under the new configuration");
    await refreshed();
    assert.deepEqual(listed((await feed()).text), ids);
    await refreshed();
  });

  await t.test("a private clip neither reads nor fills the store", async () => {
    await set(second, "purpose", "private-review");
    store.keys.length = 0;
    for (const headers of [{}, { cookie: member.cookie }] as Record<string, string>[])
      assert.notEqual((await play(second, headers)).status, 200);
    assert.equal(store.keys.length, 0);
    assert.deepEqual(listed((await feed()).text), [first]);
    await refreshed();
    assert.ok(!store.keys.some((key) => key.includes(second)));
    await set(second, "purpose", "public-feed");
  });

  await t.test("a removed clip is gone at once, for its owner, with a matching ETag and in an outage", async () => {
    assert.deepEqual(listed((await feed()).text), ids);
    assert.equal((await play(first)).status, 200);
    await refreshed();
    await set(first, "state", "withdrawn");
    f.chain.unavailable(true);
    for (const headers of [
      { cookie: owner.cookie },
      {},
      { "if-none-match": etag },
      { range: "bytes=2-5", "if-range": etag },
    ] as Record<string, string>[]) {
      const clip = await play(first, headers);
      assert.deepEqual(
        [clip.status, JSON.parse(clip.text), clip.chainReads],
        [410, { error: "media_unavailable" }, 0],
      );
    }
    const page = await feed({ cookie: owner.cookie });
    f.chain.unavailable(false);
    assert.deepEqual([page.status, listed(page.text)], [200, [second]]);
    await refreshed();
  });

  await t.test("a clip whose song is removed here is gone at once", async () => {
    assert.equal((await play(second)).status, 200);
    await refreshed();
    await db.prepare("DELETE FROM public_post_revisions").run();
    assert.notEqual((await play(second)).status, 200);
    assert.deepEqual(listed((await feed()).text), []);
  });
});

test("a clip removed by its author or the community owner leaves the kept answers at once", { timeout: 240_000 }, async (t) => {
  const { f, ids, owner: author } = await publishedClips(3);
  t.after(f.close);
  const { env } = f.application,
    controller = await f.login("controller"),
    [first, second, third] = ids as [string, string, string];
  // Removal must also work, and show, after a revision without its Dance policy.
  await f.chain.nextRevision();
  assert.equal((await f.application.fetch("/api/media/feed")).status, 200); // Bring the song index up to the chain first.
  let refreshes: Promise<unknown>[] = [];
  env.PUBLIC_RESULTS = new RecordingStore({ now: Date.now, unreachable: chainUnreachable, places: { playback: 8, clips: 2 } });
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const ask = async (path: string, headers: Record<string, string> = {}) => {
    const start = f.chain.rpcMethods.length,
      response = await f.application.fetch(path, { headers }),
      text = await response.text();
    return { status: response.status, text, headers: response.headers, chainReads: f.chain.rpcMethods.length - start };
  };
  const listed = (text: string) => (JSON.parse(text) as { items: { id: string }[] }).items.map((item) => item.id);

  for (const [id, left, remove] of [
    [first, [second, third], () => author.write(`/api/media/${first}`, "DELETE", "")],
    [second, [third], () => controller.write(`/api/media/${second}/revoke`, "POST", "")],
  ] as const)
    await t.test(id === first ? "removed by its author" : "removed by the community owner", async () => {
      await ask("/api/media/feed");
      await Promise.all(refreshes);
      refreshes = [];
      const held = await ask("/api/media/feed"),
        clip = await ask(`/api/media/${id}/playback`),
        etag = clip.headers.get("etag")!;
      assert.deepEqual([held.status, listed(held.text), held.chainReads], [200, [id, ...left], 0], "the list is kept");
      assert.deepEqual([clip.status, clip.chainReads], [200, 0], "the clip is kept");

      const response = await remove();
      assert.ok(response.ok, await response.text());

      // No waiting and no clearing call: these are the very next requests.
      // Storage and the chain are still being worked on behind the answer, so the
      // chain reads of these requests are counted once that has ended.
      for (const settled of [false, true]) {
        if (settled) await Promise.all(refreshes);
        for (const headers of [{}, { cookie: author.cookie }, { cookie: controller.cookie }] as Record<string, string>[]) {
          const page = await ask("/api/media/feed", headers);
          assert.deepEqual([page.status, listed(page.text)], [200, [...left]]);
          for (const more of [{}, { "if-none-match": etag }, { range: "bytes=2-5", "if-range": etag }] as Record<string, string>[]) {
            const gone = await ask(`/api/media/${id}/playback`, { ...headers, ...more });
            assert.deepEqual(
              [gone.status, JSON.parse(gone.text), settled ? gone.chainReads : 0],
              [410, { error: "media_unavailable" }, 0],
            );
          }
        }
      }
      assert.equal((await ask(`/api/media/${third}/playback`)).status, 200, "another clip stays");
    });
});
