// The song feed over the real installed route and a local chain, on a fake
// clock for the reuse only. Guarded here: a chain read on a warm answer, an
// answer older than 60 s, one that outlives a local removal, and one that
// differs between readers.
import assert from "node:assert/strict";
import test from "node:test";
import { createPublicResults } from "../services/public-song-feed.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("the public song feed is reused, refreshed and withdrawn as agreed", { timeout: 180_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application,
    owner = await f.login(),
    member = await f.login("other");
  await f.publish(owner);
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  const feed = async (cookie?: string) => {
    const start = f.chain.rpcMethods.length,
      response = await f.application.fetch("/api/feed", cookie ? { headers: { cookie } } : undefined),
      text = await response.text();
    return {
      status: response.status,
      text,
      posts: (JSON.parse(text) as { posts?: unknown[] }).posts?.length,
      cookie: response.headers.get("set-cookie"),
      // Before the refresh behind it is awaited, so only what the reader waited for.
      chainReads: f.chain.rpcMethods.length - start,
    };
  };
  const refreshed = async () => {
    await Promise.all(refreshes);
    refreshes = [];
  };

  const plain = await feed();
  assert.deepEqual([plain.status, plain.posts], [200, 1]);
  env.PUBLIC_RESULTS = createPublicResults(() => now);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const first = await feed();
  await refreshed();
  assert.ok(first.chainReads > 0);
  assert.equal(first.text, plain.text);

  await t.test("visitor, member and owner get the same bytes without a chain read or a cookie", async () => {
    for (const cookie of [undefined, member.cookie, owner.cookie]) {
      const answer = await feed(cookie);
      assert.deepEqual(
        [answer.status, answer.text, answer.chainReads, answer.cookie],
        [200, plain.text, 0, null],
      );
    }
    assert.equal(refreshes.length, 0);
  });

  await t.test("an outage is bridged up to 60 s after the last proof, not longer", async () => {
    f.chain.unavailable(true);
    now += 59_000;
    assert.equal((await feed()).text, plain.text);
    await refreshed();
    now += 2_000;
    assert.notEqual((await feed()).status, 200);
    await refreshed();
    f.chain.unavailable(false);
    assert.equal((await feed()).text, plain.text);
    await refreshed();
  });

  await t.test("a changed configuration is taken over by the refresh", async () => {
    await f.chain.nextRevision();
    now += 20_000;
    assert.equal((await feed()).status, 200);
    await refreshed();
    const after = await feed();
    env.PUBLIC_RESULTS = undefined;
    const verified = await feed();
    assert.deepEqual([after.status, after.text], [verified.status, verified.text]);
    env.PUBLIC_RESULTS = createPublicResults(() => now);
    await feed();
    await refreshed();
  });

  await t.test("a song removed from the community's database is gone on the owner's next request", async () => {
    assert.equal((await feed(owner.cookie)).posts, 1);
    await db.prepare("DELETE FROM public_post_revisions").run();
    for (const cookie of [owner.cookie, member.cookie, undefined])
      assert.equal((await feed(cookie)).posts, 0);
  });

  await t.test("not even an outage brings a removed song back", async () => {
    f.chain.unavailable(true);
    const answer = await feed();
    f.chain.unavailable(false);
    assert.ok(answer.status !== 200 || answer.posts === 0);
  });
});
