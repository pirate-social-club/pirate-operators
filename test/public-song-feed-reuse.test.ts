// The song feed over the real installed route and a local chain, on a fake
// clock for the reuse only. Guarded here: a chain read on a warm answer, an
// answer older than 90 s, one that outlives a local removal, and one that
// differs between readers, and a new song that a kept answer leaves out.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { LIVE_BROADCAST_VERSION } from "../packages/community/live.ts";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import { isSongRefused, localSongs } from "../services/public-result-local.ts";
import { PUBLIC_RESULT_OUTAGE_MAX_MS, PublicResultStore } from "../services/public-result-store.ts";
import { createPublicResults, heldSongs } from "../services/public-song-feed.ts";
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

  await t.test("a broadcast that starts or is taken down shows in the very next answer", async () => {
    const live = async () =>
      ((JSON.parse((await feed()).text) as { livePosts: { postId: string }[] }).livePosts).map((post) => post.postId);
    await db.batch(
      (await readFile(new URL("../apps/community-wizard/infra/migrations/0026_live_broadcast_admission.sql", import.meta.url), "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((sql) => sql.trim())
        .filter(Boolean)
        .map((sql) => db.prepare(sql)),
    );
    assert.deepEqual(await live(), []);
    const { communityId } = f.application.configuration(),
      startedAtMs = Date.now(),
      postId = `0x${"ab".repeat(32)}`,
      broadcast = {
        schema: LIVE_BROADCAST_VERSION,
        id: "fixture-broadcast",
        setupId: "fixture-setup",
        communityId,
        accountId: "fixture-host",
        postId,
        slug: "fixture-live",
        title: "Live while the songs are kept",
        state: "live",
        startedAtMs,
        replayUntilMs: startedAtMs + 3_600_000,
      };
    await db
      .prepare(
        `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,
          broadcast_json,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,'live',?,?,?)`,
      )
      .bind(communityId, broadcast.id, broadcast.setupId, broadcast.accountId, postId, broadcast.slug,
        JSON.stringify(broadcast), startedAtMs, startedAtMs)
      .run();
    const answer = await feed();
    assert.equal(answer.chainReads, 0, "the songs still come from the store");
    assert.equal(answer.posts, 1);
    assert.deepEqual(await live(), [postId]);
    await db.prepare("UPDATE live_broadcasts SET admission_state='unpublished'").run();
    assert.deepEqual(await live(), []);
    assert.equal(refreshes.length, 0);
  });

  await t.test("an outage is bridged up to 24 h after the last proof, not longer", async () => {
    f.chain.unavailable(true);
    now += 89_000;
    const at89 = await f.application.fetch("/api/feed");
    assert.equal(at89.status, 200);
    assert.equal(at89.headers.get("x-pirate-public-stale"), null);
    assert.equal(await at89.text(), plain.text);
    await refreshed();
    // Past 90 s while unreachable: still served, now marked stale.
    now += 2_000;
    const at91 = await f.application.fetch("/api/feed");
    assert.equal(at91.status, 200);
    assert.equal(at91.headers.get("x-pirate-public-stale"), "1");
    assert.equal(await at91.text(), plain.text);
    await refreshed();
    // Past 24 h: hard-stops.
    now += PUBLIC_RESULT_OUTAGE_MAX_MS;
    assert.notEqual((await feed()).status, 200);
    await refreshed();
    f.chain.unavailable(false);
    const recovered = await f.application.fetch("/api/feed");
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers.get("x-pirate-public-stale"), null);
    assert.equal(await recovered.text(), plain.text);
    await refreshed();
  });

  await t.test("songs refreshed shortly before a tick are proved again by it and last until the next", async () => {
    now += 20_000;
    await feed();
    await refreshed(); // A visitor's refresh, 14 s before the tick.
    now += 14_000;
    env.PUBLIC_RESULTS_RENEW = true;
    const tick = await feed();
    await refreshed();
    env.PUBLIC_RESULTS_RENEW = undefined;
    assert.deepEqual([tick.status, tick.text], [200, plain.text]);
    assert.ok(tick.chainReads > 0, "a fresh answer is not passed over");
    // The next tick is a minute away and its check may take almost half of one.
    f.chain.unavailable(true);
    now += 89_000;
    assert.equal((await feed()).text, plain.text);
    await refreshed();
    f.chain.unavailable(false);
    await feed();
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

  await t.test("a chain refusal on a song page invalidates the feed, blocks saving, and never returns during silence", async () => {
    const { communityId } = f.application.configuration(),
      store = env.PUBLIC_RESULTS!;
    const before = await feed();
    await refreshed();
    assert.equal(before.status, 200);
    assert.equal(before.posts, 1);
    const postId = ((JSON.parse(before.text) as { posts: { manifest: { postId: string } }[] }).posts[0]!).manifest.postId;
    assert.notEqual(heldSongs(store, communityId), "refused");
    assert.ok(heldSongs(store, communityId));

    // Expire the per-song view past 90 s (while the feed itself is still kept)
    // and have the chain refuse this song's receipt on its song page.
    store.drop(`songview:${communityId}:${postId}`);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (target, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : [];
      const calls = (Array.isArray(body) ? body : [body]) as { id: number; method?: string }[];
      const receiptIds = new Set(
        calls.filter((call) => call.method === "eth_getTransactionReceipt").map((call) => call.id),
      );
      if (!receiptIds.size) return realFetch(target, init);
      const response = await realFetch(target, init);
      const payload = (await response.json()) as { id: number } | { id: number }[];
      const refuse = (item: { id: number }) =>
        receiptIds.has(item.id) ? { jsonrpc: "2.0", id: item.id, result: null } : item;
      return Response.json(Array.isArray(payload) ? payload.map(refuse) : refuse(payload), { status: response.status });
    };
    try {
      const songPage = await f.application.fetch(`/api/public/posts/${postId}`);
      assert.notEqual(songPage.status, 200);
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(heldSongs(store, communityId), "refused", "feed must be marked refused so saved state is removed");
    // An hour later during chain silence, the refused song must NOT come back into the feed.
    f.chain.unavailable(true);
    now += 60 * 60_000;
    const duringSilence = await feed();
    await refreshed();
    f.chain.unavailable(false);
    assert.notEqual(duringSilence.status, 200, "refused song must not be served from the feed during silence");

    // Recover fresh feed for the remaining subtests.
    const recovered = await feed();
    await refreshed();
    assert.equal(recovered.status, 200);
    assert.equal(recovered.posts, 1);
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

/** Can hand out one answer as if another request's check had just ended. */
class LateStore extends PublicResultStore {
  late: unknown;
  override read<T>(...args: Parameters<PublicResultStore["read"]>) {
    const late = this.late;
    this.late = undefined;
    return (late === undefined ? super.read(...args) : Promise.resolve(late)) as Promise<T>;
  }
}

test("a site's first song is in the very next feed once its job is published", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application,
    { communityId } = f.application.configuration(),
    owner = await f.login();
  let now = Date.now();
  const store = new LateStore({ now: () => now, unreachable: chainUnreachable }),
    refreshes: Promise<unknown>[] = [],
    feed = async () => {
      const start = f.chain.rpcMethods.length,
        response = await f.application.fetch("/api/feed"),
        { posts } = (await response.json()) as { posts: { manifest: { postId: string } }[] };
      return { posts: posts.map((post) => post.manifest.postId), chainReads: f.chain.rpcMethods.length - start };
    };
  env.PUBLIC_RESULTS = store;
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  assert.deepEqual((await feed()).posts, []);
  await Promise.all(refreshes);
  assert.deepEqual(await feed(), { posts: [], chainReads: 0 }, "the empty feed is kept");
  const empty = store.peek(`songs:${communityId}`);
  assert.ok(empty);

  const { submissionId } = await f.publish(owner),
    song = (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?").bind(submissionId).first<{ post_id: string }>())!.post_id;
  // What makes this hard: nothing has read the chain since, so no song row yet.
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM public_post_revisions").first<{ n: number }>())!.n, 0);
  assert.equal(store.peek(`songs:${communityId}`), empty, "the kept answer is still fresh");
  assert.deepEqual((await feed()).posts, [song]);

  await t.test("also for a request that is given a check begun before", async () => {
    await Promise.all(refreshes);
    store.drop(`songs:${communityId}`); // Only then does it wait for that check.
    store.late = empty;
    assert.deepEqual((await feed()).posts, [song]);
    assert.equal(store.late, undefined, "it was given the older answer first");
  });

  await t.test("and so is a second song", async () => {
    await Promise.all(refreshes);
    assert.deepEqual(await feed(), { posts: [song], chainReads: 0 });
    const next = await f.publish(owner),
      second = (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?").bind(next.submissionId).first<{ post_id: string }>())!.post_id;
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM public_post_revisions").first<{ n: number }>())!.n, 1);
    assert.deepEqual((await feed()).posts, [second, song]);
  });

  await t.test("an unchanged feed still costs no chain read, and three reads of the database by index", async () => {
    await Promise.all(refreshes);
    const kept = await feed();
    assert.deepEqual(await feed(), { posts: kept.posts, chainReads: 0 });
    const asked: string[] = [];
    await localSongs(new Proxy(db, {
      get: (target, name) => name !== "withSession" ? Reflect.get(target, name)
        : () => ({ prepare: (sql: string) => { asked.push(sql); return target.prepare(sql); },
          batch: (statements: D1PreparedStatement[]) => target.batch(statements) }),
    }), communityId);
    assert.equal(asked.length, 3);
    for (const sql of asked.slice(1)) {
      const { results: plan } = await db.prepare("EXPLAIN QUERY PLAN " + sql).bind(communityId).all<{ detail: string }>();
      assert.ok(plan.every(({ detail }) => !detail.startsWith("SCAN")), JSON.stringify(plan));
    }
  });

  await t.test("a feed chain refusal on one song withdraws its page and audio while keeping an unrefused song during an outage", async () => {
    await Promise.allSettled(refreshes);
    refreshes.length = 0;
    const kept = await feed();
    assert.equal(kept.posts.length, 2);
    const second = kept.posts[0]!;
    assert.equal(kept.posts[1], song);
    assert.ok(store.peek(`songview:${communityId}:${song}`));
    assert.ok(store.peek(`songaudio:${communityId}:${song}`));
    assert.ok(store.peek(`songview:${communityId}:${second}`));
    assert.ok(store.peek(`songaudio:${communityId}:${second}`));
    // Warm both songs' local R2 audio caches while live so the outage checks
    // test chain-proof retention/refusal rather than a cold R2 audio miss.
    assert.equal((await f.application.fetch(`/api/public/posts/${song}/audio`)).status, 200);
    assert.equal((await f.application.fetch(`/api/public/posts/${second}/audio`)).status, 200);

    const refusedRow = (await db
      .prepare("SELECT transaction_hash FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1")
      .bind(communityId, song)
      .first<{ transaction_hash: string }>())!;
    const refusedTx = refusedRow.transaction_hash.toLowerCase();

    now += 20_000;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (target, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : [];
      const calls = (Array.isArray(body) ? body : [body]) as { id: number; method?: string; params?: unknown[] }[];
      const refusedIds = new Set(
        calls
          .filter(
            (call) =>
              call.method === "eth_getTransactionReceipt" &&
              typeof call.params?.[0] === "string" &&
              call.params[0].toLowerCase() === refusedTx,
          )
          .map((call) => call.id),
      );
      if (!refusedIds.size) return realFetch(target, init);
      const response = await realFetch(target, init);
      const payload = (await response.json()) as { id: number } | { id: number }[];
      const refuse = (item: { id: number }) =>
        refusedIds.has(item.id) ? { jsonrpc: "2.0", id: item.id, result: null } : item;
      return Response.json(Array.isArray(payload) ? payload.map(refuse) : refuse(payload), { status: response.status });
    };
    env.PUBLIC_RESULTS_RENEW = true;
    try {
      // With a second unrefused song still in the previously proved feed, /api/feed
      // and /api/public/community stay up without the refused song and without
      // renewing the feed's original verifiedAt age.
      const partialFeed = await f.application.fetch("/api/feed");
      assert.equal(partialFeed.status, 200);
      const partialPosts = ((await partialFeed.json()) as { posts: { manifest: { postId: string } }[] }).posts;
      assert.deepEqual(partialPosts.map((p) => p.manifest.postId), [second]);

      const opening = await f.application.fetch("/api/public/community");
      assert.equal(opening.status, 200);
      const openingPosts = ((await opening.json()) as { posts: { manifest: { postId: string } }[] }).posts;
      assert.deepEqual(openingPosts.map((p) => p.manifest.postId), [second]);
    } finally {
      env.PUBLIC_RESULTS_RENEW = undefined;
      globalThis.fetch = realFetch;
    }
    assert.equal(isSongRefused(store, communityId, song), true);
    assert.equal(isSongRefused(store, communityId, second), false);

    // Original age was NOT renewed at +20 s: advancing 71 s (91 s total) expires 90 s peek.
    now += 71_000;
    assert.equal(store.peek(`songs:${communityId}`), undefined, "partial refusal must not renew feed age");

    f.chain.unavailable(true);
    try {
      // Enter outage mode while the feed is past 90 s.
      const outageFeed = await f.application.fetch("/api/feed");
      assert.equal(outageFeed.status, 200);
      assert.equal(outageFeed.headers.get("x-pirate-public-stale"), "1");
      const outagePosts = ((await outageFeed.json()) as { posts: { manifest: { postId: string } }[] }).posts;
      assert.deepEqual(outagePosts.map((p) => p.manifest.postId), [second]);
      assert.equal(store.isOutage(), true);

      now += 60 * 60_000; // 1 hour later during silence
      const refusedPage = await f.application.fetch(`/api/public/posts/${song}`);
      const refusedAudio = await f.application.fetch(`/api/public/posts/${song}/audio`);
      assert.equal(refusedPage.status, 503, "refused song page must not be served during outage");
      assert.equal(refusedAudio.status, 503, "refused song audio must not be served during outage");

      const keptPage = await f.application.fetch(`/api/public/posts/${second}`);
      const keptAudio = await f.application.fetch(`/api/public/posts/${second}/audio`);
      assert.equal(keptPage.status, 200, "unrefused second song page stays servable during outage");
      assert.equal(keptPage.headers.get("x-pirate-public-stale"), "1");
      assert.equal(keptAudio.status, 200, "unrefused second song audio stays servable during outage");
      assert.equal(keptAudio.headers.get("x-pirate-public-stale"), "1");
    } finally {
      await Promise.allSettled(refreshes);
      refreshes.length = 0;
      f.chain.unavailable(false);
    }

    // Recover fresh feed once the outage retry cooldown elapses (clears song's refusal).
    now += 60_000;
    env.PUBLIC_RESULTS_RENEW = true;
    try {
      const recovered = await feed();
      assert.deepEqual(recovered.posts, [second, song]);
    } finally {
      env.PUBLIC_RESULTS_RENEW = undefined;
    }
    assert.equal(isSongRefused(store, communityId, song), false);
    await Promise.allSettled(refreshes);
    refreshes.length = 0;
  });

  await t.test("a transport failure on one song in a feed batch does not conceal a contract refusal on another song", async () => {
    await Promise.allSettled(refreshes);
    refreshes.length = 0;
    const kept = await feed();
    assert.equal(kept.posts.length, 2);
    const second = kept.posts[0]!;
    const songRow = (await db
      .prepare("SELECT transaction_hash FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1")
      .bind(communityId, song)
      .first<{ transaction_hash: string }>())!;
    const songTx = songRow.transaction_hash.toLowerCase();
    const secondBare = second.slice(2).toLowerCase();

    now += 20_000;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (target, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : [];
      const calls = (Array.isArray(body) ? body : [body]) as { id: number; method?: string; params?: unknown[] }[];
      const hasSongTransport = calls.some(
        (call) =>
          call.method === "eth_getTransactionReceipt" &&
          typeof call.params?.[0] === "string" &&
          call.params[0].toLowerCase() === songTx,
      );
      const secondCallIds = new Set(
        calls
          .filter(
            (call) =>
              call.method === "eth_call" &&
              typeof (call.params?.[0] as { data?: unknown } | undefined)?.data === "string" &&
              ((call.params?.[0] as { data: string }).data).toLowerCase().includes(secondBare),
          )
          .map((call) => call.id),
      );
      if (hasSongTransport && !secondCallIds.size) {
        throw new TypeError("fetch failed");
      }
      if (!hasSongTransport && !secondCallIds.size) return realFetch(target, init);
      const response = await realFetch(target, init);
      const payload = (await response.json()) as { id: number } | { id: number }[];
      const mutate = (item: { id: number }) => {
        const call = calls.find((c) => c.id === item.id);
        if (
          call?.method === "eth_getTransactionReceipt" &&
          typeof call.params?.[0] === "string" &&
          call.params[0].toLowerCase() === songTx
        ) {
          return { jsonrpc: "2.0", id: item.id, error: { code: -32000, message: "timeout" } };
        }
        if (secondCallIds.has(item.id)) {
          return { jsonrpc: "2.0", id: item.id, error: { code: 3, message: "execution reverted", data: "0x5c3e1b74" } };
        }
        return item;
      };
      return Response.json(Array.isArray(payload) ? payload.map(mutate) : mutate(payload), { status: response.status });
    };
    env.PUBLIC_RESULTS_RENEW = true;
    try {
      const res = await f.application.fetch("/api/feed");
      assert.equal(res.status, 200);
      const posts = ((await res.json()) as { posts: { manifest: { postId: string } }[] }).posts;
      assert.deepEqual(posts.map((p) => p.manifest.postId), [song]);
    } finally {
      env.PUBLIC_RESULTS_RENEW = undefined;
      globalThis.fetch = realFetch;
    }
    assert.equal(isSongRefused(store, communityId, second), true, "refusal on second must not be concealed by transport error on first");
    assert.equal(isSongRefused(store, communityId, song), false, "transport error alone must not mark first refused");
  });
});
