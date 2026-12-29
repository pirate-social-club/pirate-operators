// The saved public page, opened by the next process after a restart. Over the
// real installed routes and a local chain, on a fake clock for the reuse only.
// Guarded here, written before the code: a clip refused while the state was
// being written or just before a crash, a clip carried along with an older
// block, a chain that does not answer, a configuration or block that changed
// meanwhile, a first save that writes fewer clips, and a saved page that is
// served without the full check behind it.
import assert from "node:assert/strict";
import test from "node:test";
import { encodeFunctionData, getAbiItem, keccak256, toFunctionSelector, type Hex } from "viem";
import { canonical, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { openPublicPage } from "../services/community-application.ts";
import { loadCheckedState, lookedSongs, saveCheckedState, type CheckedState } from "../services/public-checked-state.ts";
import { allSongsRefused, localSongs, recordSongRefusal } from "../services/public-result-local.ts";
import type { PublicResultStore } from "../services/public-result-store.ts";
import { createPublicResults, openSongs } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Admin, web2Other, web2Publisher } from "./fixtures/web2-first-song-chain.ts";

const MINUTE = 60_000;
/** The two reads that decide what is shown. */
const STATE_READS: string[] = [
  toFunctionSelector(getAbiItem({ abi: postsAbi, name: "getPost" })),
  toFunctionSelector(getAbiItem({ abi: directoryV3Abi, name: "getCommunity" })),
];

test("a restart opens on the saved page only as far as the chain confirms it", { timeout: 420_000 }, async (t) => {
  const { f, ids, owner, renewPolicy } = await publishedClips(4);
  t.after(f.close);
  const { env, db } = f.application,
    { communityId, postsContract, configurationRevision } = f.application.configuration(),
    bucket = env.MEDIA,
    key = `public-checked-state/v1/${communityId}.json`;
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [],
    store!: PublicResultStore;
  /** A new process: nothing in memory, the saved file still there. */
  const restart = () => {
      store = createPublicResults(() => now);
      env.PUBLIC_RESULTS = store;
    },
    settle = async () => {
      await Promise.allSettled(refreshes);
      refreshes = [];
    },
    check = async () => {
      for (const path of ["/api/feed", "/api/media/feed"])
        assert.equal((await f.application.fetch(path)).status, 200);
      await settle();
    },
    /** Only a save into a store that hangs is given up early. */
    save = (hanging?: R2Bucket) =>
      saveCheckedState({
        store, db, bucket: hanging ?? bucket, communityId, now: () => now,
        ...(hanging ? { patience: 20 } : {}),
      }),
    file = async () => {
      const state = await loadCheckedState(bucket, communityId, () => {});
      assert.ok(state);
      return state;
    },
    write = (state: CheckedState) => bucket.put(key, JSON.stringify(state)),
    listed = (state: CheckedState) => state.clips.map((clip) => clip.id),
    /** What a visitor gets from memory alone. */
    fromMemory = async () => {
      f.chain.unavailable(true);
      try {
        const songs = await f.application.fetch("/api/feed"),
          clips = await f.application.fetch("/api/media/feed"),
          profile = await f.application.fetch("/.well-known/pirate-client.json"),
          status = [songs.status, clips.status, profile.status];
        return {
          status,
          songs: songs.ok ? ((await songs.json()) as { posts: unknown[] }).posts.length : undefined,
          clips: clips.ok ? ((await clips.json()) as { items: { id: string }[] }).items.map(({ id }) => id) : undefined,
        };
      } finally {
        await settle();
        f.chain.unavailable(false);
      }
    },
    refused = async () => {
      const { status } = await fromMemory();
      assert.ok(status.every((code) => code >= 500), `nothing may be served: ${status}`);
    };
  /** Runs `work` while the chain service answers from a node that knows no block
   * after `height`: for state only, or, if `whole`, for the newest block too. */
  const lagging = async <T>(height: bigint, whole: boolean, work: () => Promise<T>) => {
    interface Call { id: number; method: string; params: unknown[] }
    interface Answer { id: number }
    const real = globalThis.fetch;
    let changed = 0;
    globalThis.fetch = async (target, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Call | Call[]) : [],
        calls = Array.isArray(body) ? body : [body],
        lost = new Set<number>();
      for (const call of calls) {
        if (whole && call.method === "eth_getBlockByNumber" && call.params[0] === "latest")
          call.params[0] = `0x${height.toString(16)}`;
        // State is asked for by the hash of a block. This node may not have it.
        else if (!whole && call.method === "eth_call") lost.add(call.id);
        else continue;
        changed++;
      }
      if (!calls.length) return real(target, init);
      const answer = await real(target, { ...init, body: JSON.stringify(body) }),
        given = (await answer.json()) as Answer | Answer[],
        fail = (item: Answer) =>
          lost.has(item.id) ? { jsonrpc: "2.0", id: item.id, error: { code: -32000, message: "header not found" } } : item;
      return Response.json(Array.isArray(given) ? given.map(fail) : fail(given), { status: answer.status });
    };
    try {
      const result = await work();
      assert.ok(changed > 0, "the node was asked");
      return result;
    } finally {
      globalThis.fetch = real;
    }
  };
  const send = async (from: typeof web2Publisher, to: Hex, data: Hex) => {
    const hash = await f.chain.client.sendRawTransaction({
      serializedTransaction: await from.signTransaction({
        chainId: 6343,
        type: "eip1559",
        nonce: await f.chain.client.getTransactionCount({ address: from.address, blockTag: "pending" }),
        gas: 1_000_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 0n,
        to,
        data,
      }),
    });
    assert.equal((await f.chain.client.waitForTransactionReceipt({ hash })).status, "success");
    await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
  };
  /** Hides a published clip on the chain alone, as its community's publisher. */
  const hide = async (id: string) => {
    const row = await db.prepare("SELECT body FROM community_media WHERE id=?").bind(id).first<{ body: string }>(),
      { videoPost } = JSON.parse(row!.body) as {
        videoPost: { postId: Hex; authorId: Hex; manifest: { sha256: Hex; uri: string } };
      };
    await send(web2Publisher, postsContract, encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [communityId, videoPost.postId, 1n, BigInt(configurationRevision),
        videoPost.authorId, 1, videoPost.manifest.sha256, videoPost.manifest.uri],
    }));
  };
  await check(); // Bring the song index up to the chain first.
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  restart();
  await check();
  assert.equal(await save(), "saved");
  const first = await file();
  assert.deepEqual(listed(first), ids);

  await t.test("without an opening a restart has nothing to serve", async () => {
    restart();
    await refused();
  });

  await t.test("the page is served from the saved state, and the full check runs behind the first answer", async () => {
    restart();
    assert.equal(await openPublicPage(env), "opened");
    assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
    assert.equal(await save(), "unchanged", "what was only opened is not saved as proved");
    assert.deepEqual(await file(), first);
    await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
    now += MINUTE; // Past the outage retry cooldown triggered by fromMemory()
    assert.equal((await f.application.fetch("/api/feed")).status, 200);
    assert.equal((await f.application.fetch("/api/media/feed")).status, 200);
    assert.ok(refreshes.length >= 2, "both checks have started");
    await settle();
    assert.equal(await save(), "saved", "now it is this process's own proof");
    const clips = (await file()).clips;
    assert.deepEqual(clips.map((clip) => clip.id), ids);
    assert.ok(clips.every((clip, index) => BigInt(clip.block.number) > BigInt(first.clips[index]!.block.number)));
  });

  await t.test("all state is asked for by the hash of one block, never by its height", async () => {
    restart();
    const real = globalThis.fetch,
      blocks: unknown[] = [];
    globalThis.fetch = async (target, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : [];
      for (const call of [body].flat() as { method?: string; params: [{ data: Hex }, unknown] }[])
        if (call.method === "eth_call" && STATE_READS.includes(call.params[0].data.slice(0, 10)))
          blocks.push(call.params[1]);
      return real(target, init);
    };
    try {
      assert.equal(await openPublicPage(env), "opened");
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(blocks.length, ids.length + 2, "the configuration, the song and each clip");
    const [first] = blocks as [{ blockHash: Hex }];
    assert.match(first.blockHash, /^0x[0-9a-f]{64}$/);
    for (const block of blocks) assert.deepEqual(block, { blockHash: first.blockHash, requireCanonical: true });
  });

  await t.test("a visitor who comes during the opening gets the opened page", async () => {
    restart();
    const opening = openPublicPage(env),
      answers = await Promise.all(["/api/feed", "/api/media/feed"].map((path) => f.application.fetch(path)));
    assert.equal(await opening, "opened");
    assert.deepEqual(answers.map(({ status }) => status), [200, 200]);
    assert.deepEqual(((await answers[1]!.json()) as { items: { id: string }[] }).items.map(({ id }) => id), ids);
    await settle();
    assert.equal(await save(), "saved", "the full checks behind these answers have run, with no further visitor");
  });

  await t.test("an opening given up while the store hung fills nothing afterwards", async () => {
    restart();
    let release!: () => void;
    const released = new Promise<void>((done) => { release = done; });
    env.MEDIA = new Proxy(bucket, {
      get(real, name) {
        const value: unknown = Reflect.get(real, name);
        if (typeof value !== "function") return value;
        return name === "get"
          ? async (...args: unknown[]) => {
            if (args[0] === key) await released;
            return Reflect.apply(value, real, args) as unknown;
          }
          : value.bind(real);
      },
    });
    try {
      assert.equal(await openPublicPage(env), "nothing");
    } finally {
      env.MEDIA = bucket;
    }
    await check();
    const proved = store.peek<{ opened?: boolean }>(`songs:${communityId}`);
    assert.ok(proved && !proved.opened);
    now += 60_000; // Later than the check by more than an opened answer counts as old.
    release();
    await new Promise((done) => setTimeout(done, 1_500));
    assert.equal(store.peek(`songs:${communityId}`), proved, "this process's own proof stays");
  });

  await t.test("a saved state without songs opens no empty feed", async () => {
    const good = await file();
    await write({ ...good, songs: { ...good.songs, posts: [] } });
    restart();
    assert.equal(await openPublicPage(env), "nothing");
    await refused();
    await write(good);
  });

  await t.test("a clip whose block this node does not have yet checks afresh instead of hiding it, and is not forgotten", async () => {
    const good = await file(),
      ahead = { number: "9000000000", hash: `0x${"ab".repeat(32)}` as Hex };
    await write({ ...good, clips: [{ ...good.clips[0]!, block: ahead }, ...good.clips.slice(1)] });
    restart();
    assert.equal(await openPublicPage(env), "opened");
    assert.equal(store.peek(`clips:${communityId}:20`), undefined, "unknown clip block checks clips afresh");
    assert.equal(store.peek(`refused:${communityId}:${ids[0]}`), undefined, "unknown clip block is never hidden");
    const mem = await fromMemory();
    assert.equal(mem.songs, 1);
    assert.equal(mem.clips, undefined);
    now += MINUTE; // Past the outage retry cooldown triggered by fromMemory()
    await check();
    store.drop(`playback:${communityId}:${ids[0]}`);
    assert.equal(await save(), "saved");
    assert.deepEqual(listed(await file()), ids);
    await write(good);
  });

  await t.test("a saved state without looked lists or with shorter looked song entries is readable but checked afresh once", async () => {
    const good = await file();
    assert.ok(good.looked);
    const { looked: _, ...legacy } = good;
    await write(legacy);
    assert.ok(await loadCheckedState(bucket, communityId, () => {}), "legacy state loads without fault");
    restart();
    assert.equal(await openPublicPage(env), "nothing");
    await refused();
    await check();
    now += 10 * MINUTE;
    await check();
    assert.equal(await save(), "saved");
    const withLooked = await file();
    assert.ok(withLooked.looked);
    restart();
    assert.equal(await openPublicPage(env), "opened");
    assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
    // Shorter `<postId>:<revision>` entries (without the local row hash) load without fault and check songs afresh once.
    const shorter = {
      ...withLooked,
      looked: {
        ...withLooked.looked,
        songs: withLooked.looked.songs.map((entry) => entry.split(":").slice(0, 2).join(":")),
      },
    };
    await write(shorter);
    assert.ok(await loadCheckedState(bucket, communityId, () => {}), "shorter looked.songs entries load without fault");
    restart();
    await openPublicPage(env);
    assert.equal(store.peek(`songs:${communityId}`), undefined, "shorter looked.songs entries check songs afresh once");
    assert.equal((await fromMemory()).songs, undefined);
    await check();
    assert.equal(await save(), "saved");
    restart();
    assert.equal(await openPublicPage(env), "opened");
    assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
  });

  await t.test("without its full check an opened page is gone after 45 s on an ordinary day and after 24 h in an outage", async () => {
    restart();
    assert.equal(await openPublicPage(env), "opened");
    const savedNow = now;
    try {
      now += 45_001;
      assert.equal(store.peek(`songs:${communityId}`), undefined, "gone from normal 90 s reuse after 45 s");
      assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
      now += 24 * 60 * MINUTE;
      await refused();
    } finally {
      now = savedNow + 45_001;
    }
  });

  await t.test("the first save does not write fewer clips than are known", async () => {
    restart();
    assert.equal(await openPublicPage(env), "opened");
    await check();
    // As if the chain could not be asked about these two.
    for (const id of ids.slice(0, 2)) store.drop(`playback:${communityId}:${id}`);
    assert.equal(await save(), "saved");
    assert.deepEqual(listed(await file()), ids);
    // Also when the opening itself had no answer.
    restart();
    f.chain.unavailable(true);
    assert.equal(await openPublicPage(env), "opened");
    f.chain.unavailable(false);
    await check();
    store.drop(`playback:${communityId}:${ids[0]}`);
    assert.equal(await save(), "saved");
    assert.deepEqual(listed(await file()), ids);
  });

  await t.test("no restart makes a clip younger that is only carried along", async () => {
    const before = await file(),
      old = { ...before.clips[0]!, provedAt: now - 61 * MINUTE };
    await write({ ...before, clips: [old, ...before.clips.slice(1)] });
    restart();
    assert.equal(await openPublicPage(env), "opened");
    await check();
    store.drop(`playback:${communityId}:${ids[0]}`);
    assert.equal(await save(), "saved");
    assert.deepEqual(listed(await file()), ids.slice(1));
    await write(before);
  });

  await t.test("a chain that does not answer opens the saved page for outage reading and leaves the saved state", async () => {
    const before = await file();
    restart();
    f.chain.unavailable(true);
    assert.equal(await openPublicPage(env), "opened");
    assert.equal(await save(), "unchanged");
    assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
    f.chain.unavailable(false);
    assert.deepEqual(await file(), before);
  });

  await t.test("a wrong chain ID alongside a timed-out safe-block read opens nothing", async () => {
    restart();
    const real = globalThis.fetch;
    globalThis.fetch = async (target, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : [];
      const calls = (Array.isArray(body) ? body : [body]) as { id: number; method?: string; params?: unknown[] }[];
      const hasChainId = calls.some((call) => call.method === "eth_chainId");
      const hasSafe = calls.some((call) => call.method === "eth_getBlockByNumber" && call.params?.[0] === "safe");
      if (hasChainId) {
        const answers = calls.map((call) =>
          call.method === "eth_chainId"
            ? { jsonrpc: "2.0", id: call.id, result: "0x1" }
            : { jsonrpc: "2.0", id: call.id, error: { code: -32000, message: "timeout" } },
        );
        return Response.json(Array.isArray(body) ? answers : answers[0]);
      }
      if (hasSafe) {
        throw new TypeError("fetch failed");
      }
      return real(target, init);
    };
    try {
      assert.equal(await openPublicPage(env), "nothing");
    } finally {
      globalThis.fetch = real;
    }
    await refused();
  });

  await t.test("a completely silent connection still opens saved state before the 5 s opening deadline", async () => {
    restart();
    const real = globalThis.fetch;
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    globalThis.fetch = async () => {
      await held;
      throw new TypeError("fetch failed");
    };
    const started = Date.now();
    try {
      assert.equal(await openPublicPage(env), "opened");
      assert.ok(Date.now() - started < 4_800, "round-1 reads must be bounded inside the 5 s opening deadline");
    } finally {
      release();
      globalThis.fetch = real;
    }
    assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
  });

  await t.test("a saved state without a valid savedAt is rejected and outage opening never fabricates a current timestamp", async () => {
    const good = await file();
    const { savedAt: _, ...missingSavedAt } = good;
    await bucket.put(key, JSON.stringify(missingSavedAt));
    try {
      assert.equal(await loadCheckedState(bucket, communityId, () => {}), undefined);
      restart();
      f.chain.unavailable(true);
      assert.equal(await openPublicPage(env), "nothing");
      f.chain.unavailable(false);
      await refused();
      // Direct openSongs with outageOpened=true and no provedAt must not stamp `at`.
      openSongs(
        store,
        { config: good.configuration.value },
        undefined,
        now,
        undefined,
        true,
      );
      assert.equal(store.peekOutage(`configuration:${communityId}`), undefined);
    } finally {
      await write(good);
    }
  });

  await t.test("a saved file with an unreadable refusal record counts as all refused", async () => {
    const good = await file();
    await bucket.put(key, JSON.stringify({ ...good, refusedSongs: "unreadable" }));
    try {
      restart();
      assert.equal(await openPublicPage(env), "nothing");
      assert.equal(allSongsRefused(store, communityId), true);
      await refused();
    } finally {
      await write(good);
    }
  });

  await t.test("a visitor-triggered song refusal invalidates the saved state in R2 immediately before any save tick", async () => {
    const good = await file();
    const songPostId = good.songs.posts[0]!.view.manifest.postId;
    restart();
    await check();
    assert.ok(await bucket.get(key), "saved state exists before refusal");
    store.drop(`songview:${communityId}:${songPostId}`);
    const real = globalThis.fetch;
    globalThis.fetch = async (target, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : [];
      const calls = (Array.isArray(body) ? body : [body]) as { id: number; method?: string }[];
      const receiptIds = new Set(
        calls.filter((call) => call.method === "eth_getTransactionReceipt").map((call) => call.id),
      );
      if (!receiptIds.size) return real(target, init);
      const response = await real(target, init);
      const payload = (await response.json()) as { id: number } | { id: number }[];
      const refuse = (item: { id: number }) =>
        receiptIds.has(item.id) ? { jsonrpc: "2.0", id: item.id, result: null } : item;
      return Response.json(Array.isArray(payload) ? payload.map(refuse) : refuse(payload), { status: response.status });
    };
    try {
      const res = await f.application.fetch(`/api/public/posts/${songPostId}`);
      assert.notEqual(res.status, 200);
    } finally {
      globalThis.fetch = real;
    }
    // Without running save(), restart during chain silence: saved state must not restore the refused song.
    restart();
    f.chain.unavailable(true);
    try {
      assert.equal(await openPublicPage(env), "nothing");
    } finally {
      f.chain.unavailable(false);
    }
    await refused();
    await write(good);
  });

  await t.test("an in-flight clip check without a cached entry cannot save or serve a refused song's clip", async () => {
    const good = await file();
    const songPostId = good.songs.posts[0]!.view.manifest.postId;
    const clipId = ids[0]!;
    restart();
    const real = globalThis.fetch;
    let entered!: () => void;
    let release!: () => void;
    const atChain = new Promise<void>((done) => { entered = done; });
    const released = new Promise<void>((done) => { release = done; });
    let paused = false;
    globalThis.fetch = async (target, init) => {
      if (!paused) {
        paused = true;
        entered();
        await released;
      }
      return real(target, init);
    };
    const playbackPromise = f.application.fetch(`/api/media/${clipId}/playback`);
    await atChain;
    assert.equal(store.peekOutage(`playback:${communityId}:${clipId}`), undefined, "no cached clip entry");
    await recordSongRefusal(store, communityId, songPostId, now, "chain_refused", { force: true });
    release();
    try {
      const playback = await playbackPromise;
      assert.notEqual(playback.status, 200, "in-flight clip check must not serve a refused song's clip");
      assert.equal(
        store.peekOutage(`playback:${communityId}:${clipId}`),
        undefined,
        "in-flight clip check must not cache a refused song's clip",
      );
    } finally {
      globalThis.fetch = real;
      await write(good);
    }
  });

  await t.test("a chain whose newest block is too old opens nothing", async () => {
    restart();
    const limit = Number(f.application.deployment.freshness.maxSafeBlockAgeSeconds) * 1_000;
    assert.equal(await openPublicPage(env, () => Date.now() + limit + MINUTE), "nothing");
    await refused();
  });

  await t.test("a block the chain no longer has ends what was proved at it, and only that", async () => {
    const good = await file(),
      hash = `0x${"ab".repeat(32)}` as Hex,
      open = async (state: CheckedState) => {
        await write(state);
        restart();
        return openPublicPage(env);
      };
    assert.equal(await open({ ...good, songs: { ...good.songs, block: { ...good.songs.block, hash } } }), "nothing");
    await refused();
    assert.equal(
      await open({ ...good, configuration: { ...good.configuration, block: { ...good.configuration.block, hash } } }),
      "nothing",
    );
    await refused();
    // A height of its own, so that no other entry names the same block.
    const number = (BigInt(good.clips[0]!.block.number) - 1n).toString();
    assert.equal(
      await open({ ...good, clips: [{ ...good.clips[0]!, block: { number, hash } }, ...good.clips.slice(1)] }),
      "opened",
    );
    assert.deepEqual((await fromMemory()).clips, ids.slice(1));
    await write(good);
  });

  await t.test("a clip that is withdrawn here after the opening is gone from the next request on", async () => {
    restart();
    assert.equal(await openPublicPage(env), "opened");
    const id = ids[3]!,
      row = (await db.prepare("SELECT state,body FROM community_media WHERE id=?").bind(id).first<{ state: string; body: string }>())!;
    await db.prepare("UPDATE community_media SET state='withdrawn',body=json_set(body,'$.state','withdrawn') WHERE id=?").bind(id).run();
    assert.deepEqual((await fromMemory()).clips, ids.slice(0, 3));
    await db.prepare("UPDATE community_media SET state=?,body=? WHERE id=?").bind(row.state, row.body, id).run();
  });

  await t.test("a saved page that lacks a new song or video is not opened as complete after a restart or quiet night", async () => {
    await check();
    now += 10 * MINUTE;
    await check();
    assert.equal(await save(), "saved");
    const baseline = await file();
    assert.equal(baseline.songs.posts.length, 1);
    assert.deepEqual(listed(baseline), ids);

    // 1. A new song published before restart or quiet night (both indexed and unindexed).
    const published = await f.publish(owner),
      secondSong = (await db
        .prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
        .bind(published.submissionId)
        .first<{ post_id: Hex }>())!.post_id;
    const indexedCount = async () =>
      (await db.prepare("SELECT COUNT(*) AS n FROM public_post_revisions WHERE post_id=?").bind(secondSong).first<{ n: number }>())!.n;
    const feedPosts = async () => {
      const res = await f.application.fetch("/api/feed");
      assert.equal(res.status, 200);
      const posts = ((await res.json()) as { posts: { manifest: { postId: string; title: string } }[] }).posts;
      await settle();
      return posts;
    };
    const feedIds = async () => (await feedPosts()).map((p) => p.manifest.postId);
    // Indexed in D1 while R2 CheckedState still has only the first song.
    assert.equal(await indexedCount(), 1);
    restart();
    await openPublicPage(env);
    assert.equal(store.peek(`songs:${communityId}`), undefined, "indexed new song blocks opening songs");
    assert.ok((await feedIds()).includes(secondSong), "first visit after restart shows indexed new song");
    // Published in publication_jobs before the song index caught up.
    await db.prepare("DELETE FROM public_post_revisions WHERE post_id=?").bind(secondSong).run();
    await db.prepare("DELETE FROM chain_scan_state").run();
    assert.equal(await indexedCount(), 0);
    restart();
    await openPublicPage(env);
    assert.equal(store.peek(`songs:${communityId}`), undefined, "unindexed new song blocks opening songs");
    assert.ok((await feedIds()).includes(secondSong), "first visit after restart shows unindexed new song");
    assert.equal(await indexedCount(), 1);
    // Quiet night (>10 min idle, same store) triggers wakePublicPage on first visit.
    now += 15 * MINUTE;
    assert.equal(store.peek(`songs:${communityId}`), undefined);
    assert.ok((await feedIds()).includes(secondSong), "first visit after quiet night shows new song");

    // 1a(i). Sequence (a): a v4 song indexed in public_post_revisions while held
    // back by its catalogue check opens fast while held, then checks afresh once cleared.
    await db.prepare("UPDATE publication_jobs SET phase='held' WHERE job_id=?").bind(published.jobId).run();
    try {
      now += 10 * MINUTE;
      await check();
      assert.equal(await save(), "saved");
      const heldState = await file();
      assert.equal(heldState.songs.posts.length, 1, "held v4 song is omitted from saved songs");
      assert.ok(
        heldState.looked?.songs.some((entry) => entry.startsWith(`${secondSong}:1:`)),
        "held v4 song is recorded in looked.songs with its local row hash",
      );
      restart();
      assert.equal(await openPublicPage(env), "opened");
      assert.equal((await fromMemory()).songs, 1, "opens fast while held");
      await db.prepare("UPDATE publication_jobs SET phase='catalog_confirm' WHERE job_id=?").bind(published.jobId).run();
      restart();
      await openPublicPage(env);
      assert.equal(store.peek(`songs:${communityId}`), undefined, "newly cleared v4 song blocks opening songs");
      assert.equal((await fromMemory()).songs, undefined);
      const clearedIds = await feedIds();
      assert.equal(clearedIds.length, 2);
      assert.ok(clearedIds.includes(secondSong), "first visit after restart shows newly cleared song");

      // 1a(ii). Sequence (b) part 1: a visible v4 song moving from catalog_confirm (open: 1)
      // to published changes its local row hash; opening checks afresh instead of dropping it.
      now += 10 * MINUTE;
      await check();
      assert.equal(await save(), "saved");
      assert.equal((await file()).songs.posts.length, 2);
      await db.prepare("UPDATE publication_jobs SET phase='published' WHERE job_id=?").bind(published.jobId).run();
      restart();
      await openPublicPage(env);
      assert.equal(store.peek(`songs:${communityId}`), undefined, "catalog_confirm -> published blocks opening songs");
      assert.equal((await fromMemory()).songs, undefined);
      const publishedIds = await feedIds();
      assert.equal(publishedIds.length, 2);
      assert.ok(publishedIds.includes(secondSong), "first visit after restart keeps newly completed song");
    } finally {
      await db.prepare("UPDATE publication_jobs SET phase='published' WHERE job_id=?").bind(published.jobId).run();
    }

    // 1a(iii). Sequence (b) part 2: renaming a song on a two-song site changes its
    // local row hash; opening checks afresh instead of dropping the renamed song.
    now += 10 * MINUTE;
    await check();
    assert.equal(await save(), "saved");
    assert.equal((await file()).songs.posts.length, 2);
    await db
      .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(`publicSong:${communityId}:${secondSong}`, JSON.stringify({ title: "Renamed Song", titledAt: now }))
      .run();
    try {
      restart();
      await openPublicPage(env);
      assert.equal(store.peek(`songs:${communityId}`), undefined, "renamed song blocks opening songs");
      assert.equal((await fromMemory()).songs, undefined);
      const renamedPosts = await feedPosts();
      assert.equal(renamedPosts.length, 2);
      assert.equal(
        renamedPosts.find((p) => p.manifest.postId === secondSong)?.manifest.title,
        "Renamed Song",
        "first visit after restart shows the renamed song",
      );
    } finally {
      await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(`publicSong:${communityId}:${secondSong}`).run();
    }

    // 1a(iv). Sequence (c): a saved song whose on-chain revision advances before D1
    // indexes it is judged changed; opening checks afresh instead of dropping it.
    now += 10 * MINUTE;
    await check();
    assert.equal(await save(), "saved");
    assert.equal((await file()).songs.posts.length, 2);
    const rev1Row = (await db
        .prepare("SELECT author_id,manifest_json FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1")
        .bind(communityId, secondSong)
        .first<{ author_id: Hex; manifest_json: string }>())!,
      rev2Manifest = new TextEncoder().encode(
        canonical({ ...(JSON.parse(rev1Row.manifest_json) as Record<string, unknown>), revision: 2, title: "Updated On Chain" }),
      ),
      rev2Pin = await preparePin(rev2Manifest, "application/json");
    f.chain.contents.set(rev2Pin.uri.slice(7), rev2Manifest);
    await send(web2Publisher, postsContract, encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [
        communityId,
        secondSong,
        1n,
        BigInt(configurationRevision),
        rev1Row.author_id,
        0,
        rev2Pin.sha256,
        rev2Pin.uri,
      ],
    }));
    restart();
    await openPublicPage(env);
    assert.equal(store.peek(`songs:${communityId}`), undefined, "on-chain revision advance blocks opening songs");
    assert.equal((await fromMemory()).songs, undefined);
    const updatedPosts = await feedPosts();
    assert.equal(updatedPosts.length, 2);
    assert.equal(
      updatedPosts.find((p) => p.manifest.postId === secondSong)?.manifest.title,
      "Updated On Chain",
      "first visit after restart shows the updated on-chain revision",
    );

    // Once withdrawn in D1, re-saving records it in looked; a ready on-chain video
    // of the withdrawn song also opens fast after a restart without showing that clip.
    await db
      .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(`publicSong:${communityId}:${secondSong}`, JSON.stringify({ withdrawnAt: now }))
      .run();
    const sampleRow = (await db
        .prepare("SELECT account_id,body FROM community_media WHERE id=?")
        .bind(ids[0]!)
        .first<{ account_id: string; body: string }>())!,
      sample = JSON.parse(sampleRow.body) as {
        readyAt: number;
        expiresAt: number;
        songKey: string;
        publicSong: { postId: Hex; manifestSha256: Hex; durationSamples: number };
        videoPost: { postId: Hex; authorId: Hex; manifest: { uri: string; sha256: Hex } };
      },
      sampleManifest = JSON.parse(
        new TextDecoder().decode(f.chain.contents.get(sample.videoPost.manifest.uri.slice(7))!),
      ) as Record<string, unknown>,
      secondSongRow = (await db
        .prepare("SELECT revision,manifest_sha256 FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1")
        .bind(communityId, secondSong)
        .first<{ revision: number; manifest_sha256: Hex }>())!,
      withdrawnClipId = crypto.randomUUID(),
      withdrawnClipBytes = new TextEncoder().encode(`withdrawn song clip ${withdrawnClipId}`),
      withdrawnClipPin = await preparePin(withdrawnClipBytes, "video/mp4"),
      withdrawnClipVideo = {
        uri: withdrawnClipPin.uri,
        sha256: withdrawnClipPin.sha256,
        byteLength: withdrawnClipPin.byteLength,
        mediaType: "video/mp4" as const,
      },
      withdrawnClipPostId = hashText(`withdrawn song clip ${withdrawnClipId}`),
      withdrawnClipManifest = new TextEncoder().encode(
        canonical({
          ...sampleManifest,
          postId: withdrawnClipPostId,
          video: withdrawnClipVideo,
          song: {
            ...(sampleManifest.song as Record<string, unknown>),
            postId: secondSong,
            revision: secondSongRow.revision,
            manifestSha256: secondSongRow.manifest_sha256,
          },
        }),
      ),
      withdrawnClipManifestPin = await preparePin(withdrawnClipManifest, "application/json");
    f.chain.contents.set(withdrawnClipManifestPin.uri.slice(7), withdrawnClipManifest);
    const withdrawnTxHash = await f.chain.client.sendRawTransaction({
      serializedTransaction: await web2Publisher.signTransaction({
        chainId: 6343,
        type: "eip1559",
        nonce: await f.chain.client.getTransactionCount({ address: web2Publisher.address, blockTag: "pending" }),
        gas: 1_000_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 0n,
        to: postsContract,
        data: encodeFunctionData({
          abi: postsAbi,
          functionName: "publishRevision",
          args: [
            communityId,
            withdrawnClipPostId,
            0n,
            BigInt(configurationRevision),
            sample.videoPost.authorId,
            1,
            withdrawnClipManifestPin.sha256,
            withdrawnClipManifestPin.uri,
          ],
        }),
      }),
    });
    assert.equal((await f.chain.client.waitForTransactionReceipt({ hash: withdrawnTxHash })).status, "success");
    await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
    const withdrawnClipRecord = {
      ...sample,
      id: withdrawnClipId,
      requestId: `feed_clip_withdrawn_${withdrawnClipId}`,
      songKey: sample.songKey.replace(sample.publicSong.postId, secondSong),
      recordingSha256: withdrawnClipPin.sha256.slice(2),
      sourceBytes: withdrawnClipPin.byteLength,
      readyAt: sample.readyAt + 50,
      rendition: {
        sha256: withdrawnClipPin.sha256.slice(2),
        bytes: withdrawnClipPin.byteLength,
        durationMs: 6000,
        width: 320,
        height: 240,
        videoCodec: "h264",
        audioCodec: "aac",
      },
      songRevision: secondSongRow.revision,
      publicSong: { ...sample.publicSong, postId: secondSong, manifestSha256: secondSongRow.manifest_sha256 },
      videoPost: {
        ...sample.videoPost,
        postId: withdrawnClipPostId,
        video: withdrawnClipVideo,
        manifest: withdrawnClipManifestPin,
        transactionHash: withdrawnTxHash,
      },
    };
    await db
      .prepare(
        `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
         VALUES(?,?,?,?,1,'ready','public-feed',?,?,?)`,
      )
      .bind(
        withdrawnClipId,
        communityId,
        sampleRow.account_id,
        withdrawnClipRecord.requestId,
        sample.expiresAt,
        withdrawnClipRecord.readyAt,
        JSON.stringify(withdrawnClipRecord),
      )
      .run();
    try {
      now += 10 * MINUTE;
      await check();
      assert.equal(await save(), "saved");
      assert.ok((await file()).looked?.clips.includes(withdrawnClipId));
      restart();
      assert.equal(await openPublicPage(env), "opened");
      assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
    } finally {
      await db.prepare("DELETE FROM community_media WHERE id=?").bind(withdrawnClipId).run();
    }

    // 1b. A lost-file song (unresolved:<communityId> with a published job) still opens fast.
    const firstSongRow = (await db
        .prepare("SELECT post_id,block_number FROM public_post_revisions WHERE community_id=? AND post_id<>? LIMIT 1")
        .bind(communityId, secondSong)
        .first<{ post_id: Hex; block_number: string }>())!,
      lostPostId = hashText("lost-file-song-opening"),
      lostSubId = "sub-lost-opening-1";
    await db
      .prepare(
        `INSERT INTO media_submissions(
          submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
          metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
          object_key,upload_state,created_at,sealed_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        lostSubId,
        sampleRow.account_id,
        sample.videoPost.authorId,
        lostPostId,
        "idem-lost-opening-1",
        hashText("req-lost-opening-1"),
        "{}",
        owner.session.mossAddress,
        "{}",
        hashText("lost-audio"),
        1024,
        "uploads/lost.mp3",
        "sealed",
        1,
        1,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
         VALUES('job-lost-opening-1',?,?,?,'published',1,1,1)`,
      )
      .bind(lostSubId, hashText("in-lost-opening-1"), JSON.stringify({ communityId }))
      .run();
    await db
      .prepare(
        `INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index,quarantined)
         SELECT ?,?,1,author_id,configuration_revision,manifest_uri,manifest_sha256,'{"unresolved":true}',block_number,block_hash,?,log_index,1
         FROM public_post_revisions WHERE community_id=? AND post_id=? LIMIT 1`,
      )
      .bind(`unresolved:${communityId}`, lostPostId, lostPostId, communityId, firstSongRow.post_id)
      .run();
    try {
      now += 10 * MINUTE;
      await check();
      assert.equal(await save(), "saved");
      assert.ok((await file()).looked?.songs.some((entry) => entry.startsWith(`${lostPostId}:0:`)));
      restart();
      assert.equal(await openPublicPage(env), "opened");
      assert.deepEqual(await fromMemory(), { status: [200, 200, 200], songs: 1, clips: ids });
    } finally {
      await db.prepare("DELETE FROM publication_jobs WHERE job_id='job-lost-opening-1'").run();
      await db.prepare("DELETE FROM media_submissions WHERE submission_id=?").bind(lostSubId).run();
      await db.prepare("DELETE FROM public_post_revisions WHERE post_id=?").bind(lostPostId).run();
    }

    // 1c. A site with 101 songs opens fast when the newest 100 were looked at,
    // and checks afresh as soon as song 102 arrives at the top of the page.
    const savedBefore101 = await file(),
      olderIds = Array.from({ length: 100 }, (_, index) => hashText(`older-song-${index}`)),
      song102Id = hashText("song-102-top");
    await db.batch(
      olderIds.map((postId, index) =>
        db
          .prepare(
            `INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index,quarantined)
             SELECT community_id,?,1,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,'1',block_hash,?,?,0
             FROM public_post_revisions WHERE community_id=? AND post_id=? LIMIT 1`,
          )
          .bind(postId, postId, index + 1, communityId, firstSongRow.post_id),
      ),
    );
    try {
      const top100 = lookedSongs(await localSongs(db, communityId));
      assert.equal(top100.length, 100);
      assert.ok(top100.some((entry) => entry.startsWith(`${firstSongRow.post_id}:1:`)));
      assert.ok(!top100.some((entry) => entry.startsWith(`${olderIds[0]}:1:`)), "oldest song #101 sits outside the top 100");
      await write({
        ...savedBefore101,
        looked: { ...savedBefore101.looked!, songs: top100 },
      });
      restart();
      assert.equal(await openPublicPage(env), "opened");
      assert.equal((await fromMemory()).songs, 1, "101-song site opens fast");
      // Adding song #102 above the top 100 blocks opening songs so it checks afresh.
      await db
        .prepare(
          `INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index,quarantined)
           SELECT community_id,?,1,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,?,block_hash,?,0,0
           FROM public_post_revisions WHERE community_id=? AND post_id=? LIMIT 1`,
        )
        .bind(song102Id, (BigInt(firstSongRow.block_number) + 1n).toString(), song102Id, communityId, firstSongRow.post_id)
        .run();
      restart();
      await openPublicPage(env);
      assert.equal(store.peek(`songs:${communityId}`), undefined, "new song #102 forces a fresh check");
    } finally {
      await db.batch(
        [song102Id, ...olderIds].map((postId) =>
          db.prepare("DELETE FROM public_post_revisions WHERE post_id=?").bind(postId),
        ),
      );
      await write(savedBefore101);
    }

    // 2. A new video published before restart or quiet night.
    const extraId = crypto.randomUUID(),
      extraBytes = new TextEncoder().encode(`new clip after save ${extraId}`),
      extraPin = await preparePin(extraBytes, "video/mp4"),
      extraVideo = { uri: extraPin.uri, sha256: extraPin.sha256, byteLength: extraPin.byteLength, mediaType: "video/mp4" as const },
      extraPostId = hashText(`new clip post ${extraId}`),
      extraManifest = new TextEncoder().encode(canonical({ ...sampleManifest, postId: extraPostId, video: extraVideo })),
      extraManifestPin = await preparePin(extraManifest, "application/json");
    f.chain.contents.set(extraManifestPin.uri.slice(7), extraManifest);
    const txHash = await f.chain.client.sendRawTransaction({
      serializedTransaction: await web2Publisher.signTransaction({
        chainId: 6343,
        type: "eip1559",
        nonce: await f.chain.client.getTransactionCount({ address: web2Publisher.address, blockTag: "pending" }),
        gas: 1_000_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 0n,
        to: postsContract,
        data: encodeFunctionData({
          abi: postsAbi,
          functionName: "publishRevision",
          args: [communityId, extraPostId, 0n, BigInt(configurationRevision),
            sample.videoPost.authorId, 1, extraManifestPin.sha256, extraManifestPin.uri],
        }),
      }),
    });
    assert.equal((await f.chain.client.waitForTransactionReceipt({ hash: txHash })).status, "success");
    await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
    const extraKey = `community-media/${encodeURIComponent(communityId)}/${extraId}/rendition`,
      extraReadyAt = sample.readyAt + 100,
      extraRecord = {
        ...sample,
        id: extraId,
        requestId: `feed_clip_extra_${extraId}`,
        recordingSha256: extraPin.sha256.slice(2),
        sourceBytes: extraPin.byteLength,
        renditionKey: extraKey,
        readyAt: extraReadyAt,
        rendition: { sha256: extraPin.sha256.slice(2), bytes: extraPin.byteLength, durationMs: 6000,
          width: 320, height: 240, videoCodec: "h264", audioCodec: "aac" },
        videoPost: {
          ...sample.videoPost,
          postId: extraPostId,
          video: extraVideo,
          manifest: extraManifestPin,
          transactionHash: txHash,
        },
      };
    await bucket.put(extraKey, extraBytes);
    await db
      .prepare(
        `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
         VALUES(?,?,?,?,1,'ready','public-feed',?,?,?)`,
      )
      .bind(extraId, communityId, sampleRow.account_id, extraRecord.requestId, sample.expiresAt, extraReadyAt, JSON.stringify(extraRecord))
      .run();
    const clipIds = async () => {
      const res = await f.application.fetch("/api/media/feed");
      assert.equal(res.status, 200);
      const out = ((await res.json()) as { items: { id: string }[] }).items.map((item) => item.id);
      await settle();
      return out;
    };
    try {
      restart();
      await openPublicPage(env);
      assert.equal(store.peek(`clips:${communityId}:20`), undefined, "new video blocks opening clips page as complete");
      assert.equal(store.peek(`refused:${communityId}:${extraId}`), undefined, "new video is not marked refused");
      assert.deepEqual(await clipIds(), [extraId, ...ids], "first visit after restart shows new video");
      // Quiet night (>10 min idle, same store) triggers wakePublicPage on first visit.
      now += 15 * MINUTE;
      assert.equal(store.peek(`clips:${communityId}:20`), undefined);
      assert.deepEqual(await clipIds(), [extraId, ...ids], "first visit after quiet night shows new video");
    } finally {
      await db.prepare("DELETE FROM community_media WHERE id=?").bind(extraId).run();
      await bucket.delete(extraKey);
    }
  });

  // The full check reads the listing and the verification but refuses no public
  // page for them. So they do not end a saved one either. Only a configuration
  // does, and every change of owner, publisher or address publishes one.
  await t.test("a withdrawn listing or verification refuses neither the full check nor the saved page", async () => {
    const { directory } = f.application.deployment.directoryProfile as { directory: Hex },
      reason = `0x${"01".repeat(32)}` as Hex,
      admin = (data: Hex) => send(web2Admin, directory, data);
    await f.chain.expireDiscovery(); // Gives every role to the same account, and one verification.
    const { listingRevision } = await f.chain.client.readContract({
        address: directory, abi: directoryV3Abi, functionName: "getCommunity", args: [communityId],
      }),
      changes: Record<string, Hex> = {
        listed: encodeFunctionData({ abi: directoryV3Abi, functionName: "setListed", args: [communityId, listingRevision, true, reason] }),
        "no longer listed": encodeFunctionData({ abi: directoryV3Abi, functionName: "setListed", args: [communityId, listingRevision + 1n, false, reason] }),
        "verification revoked": encodeFunctionData({ abi: directoryV3Abi, functionName: "revokeWeb2", args: [communityId, 1n, reason] }),
        "name revoked": encodeFunctionData({ abi: directoryV3Abi, functionName: "revokeHns", args: [communityId, 0n, reason] }),
        "registry admitted": encodeFunctionData({ abi: directoryV3Abi, functionName: "admitRegistry", args: [directory, {
          runtimeCodeHash: keccak256((await f.chain.client.getCode({ address: directory }))!),
          sourceCommit: `0x${"01".repeat(20)}`,
          abiSha256: reason,
        }] }),
        "all verifications invalidated": encodeFunctionData({ abi: directoryV3Abi, functionName: "invalidateWeb2Proofs", args: [web2Other.address] }),
      };
    // Changes other fields of the same row as the configuration.
    const attach = async () => {
      const { timestamp } = await f.chain.client.getBlock(),
        { controllerRevision } = await f.chain.client.readContract({
          address: directory, abi: directoryV3Abi, functionName: "getOrigin", args: [communityId],
        });
      return encodeFunctionData({ abi: directoryV3Abi, functionName: "attachHns", args: [communityId, "example", 1n, {
        registry: directory,
        namespaceId: await f.chain.client.readContract({
          address: directory, abi: directoryV3Abi, functionName: "namespaceIdFor", args: ["example"],
        }),
        namespaceAuthorizationHash: reason,
        namespaceAuthorizationRevision: 1n,
        controllerRevision,
        hnsHeight: 1n,
        hnsBlockHash: reason,
        observedAt: timestamp,
        validUntil: timestamp + 3_600n,
        evidenceSha256: reason,
      }] });
    };
    for (const [name, change] of Object.entries({ ...changes, "name attached": attach })) {
      await admin(typeof change === "string" ? change : await change());
      restart();
      assert.equal(await openPublicPage(env), "opened", name);
      restart();
      await check(); // The full check answers 200 as well.
    }
  });

  // From here on clips are hidden for good.
  await t.test("a clip refused while the state is written is not shown after a crash before the next tick", async () => {
    await check();
    now += 10 * MINUTE;
    await check();
    let open!: () => void, arrived!: () => void;
    const opened = new Promise<void>((done) => { open = done; }),
      writing = new Promise<void>((done) => { arrived = done; }),
      hanging = new Proxy(bucket, {
        get(real, name) {
          const value: unknown = Reflect.get(real, name);
          if (typeof value !== "function") return value;
          return name === "put"
            ? async (...args: unknown[]) => { arrived(); await opened; return Reflect.apply(value, real, args) as unknown; }
            : value.bind(real);
        },
      });
    assert.equal(await save(hanging), "late");
    await writing; // What it writes was settled before the clip is hidden.
    const behind = await f.chain.client.getBlockNumber({ cacheTime: 0 });
    await hide(ids[0]!);
    store.refuse(`playback:${communityId}:${ids[0]}`, now);
    open();
    for (let turn = 0; (await file()).savedAt !== now; turn++) {
      assert.ok(turn < 250, "written within 5 s");
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.ok(listed(await file()).includes(ids[0]!), "the file still names it");
    restart();
    assert.equal(await lagging(behind, false, () => openPublicPage(env)), "nothing", "a node without the block");
    await refused();
    restart();
    assert.equal(await openPublicPage(env), "opened");
    assert.deepEqual((await fromMemory()).clips, ids.slice(1));
    f.chain.unavailable(true);
    const playback = await f.application.fetch(`/api/media/${ids[0]}/playback`);
    f.chain.unavailable(false);
    await settle();
    assert.notEqual(playback.status, 200);
    now += MINUTE; // Past the outage retry cooldown triggered by fromMemory()
    await check();
    assert.equal(await save(), "saved");
    assert.deepEqual(listed(await file()), ids.slice(1));
  });

  await t.test("a clip carried along is judged from its own older block, not from the newest", async () => {
    const older = (await file()).clips.find((clip) => clip.id === ids[1])!;
    await hide(ids[1]!);
    now += 91_000;
    await check();
    assert.equal(await save(), "saved");
    const newer = await file();
    assert.deepEqual(listed(newer), ids.slice(2));
    assert.ok(BigInt(newer.songs.block.number) > BigInt(older.block.number) + 1n);
    // It was hidden between the two blocks: after the clip's, before the songs'.
    await write({ ...newer, clips: [older, ...newer.clips] });
    restart();
    const before = BigInt(newer.songs.block.number) - 1n;
    assert.equal(await lagging(before, true, () => openPublicPage(env)), "nothing", "a service behind the saved state");
    await refused();
    restart();
    assert.equal(await openPublicPage(env), "opened");
    assert.deepEqual((await fromMemory()).clips, ids.slice(2));
  });

  await t.test("a configuration changed meanwhile opens nothing", async () => {
    await check();
    assert.notEqual(await save(), "failed");
    await f.chain.nextRevision();
    restart();
    assert.equal(await openPublicPage(env), "nothing");
    await refused();
  });

  await t.test("a change of owner opens nothing", async () => {
    renewPolicy();
    restart();
    await check();
    assert.equal(await save(), "saved");
    restart();
    assert.equal(await openPublicPage(env), "opened", "the new configuration is saved and confirmed");
    await f.chain.transferController(web2Other);
    restart();
    assert.equal(await openPublicPage(env), "nothing");
    await refused();
  });
});
