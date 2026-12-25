// The public clip feed and playback over the real installed route and a local
// chain, on a fake clock for the reuse only. Guarded here: chain reads on a warm
// answer, a removed clip that is still served or confirmed as unchanged, an
// answer kept past 90 s, a removal by the author or the community owner that the
// kept list does not show at once, and private media reaching the shared store.
import assert from "node:assert/strict";
import test from "node:test";
import { encodeFunctionData } from "viem";
import { canonical } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import {
  MEDIA_CACHE_MIN_AGE_MS,
  MEDIA_ROOM_PATH,
  POST_ROOM_LOW,
  WRITE_BACK_ROOM_MIN,
} from "../packages/community-media/room.ts";
import { PUBLIC_RETENTION_MS } from "../packages/community-media/validation.ts";
import { VIDEO_HELD_PATH } from "../packages/community-media/video-pin.ts";
import { videoManifest } from "../packages/community-media/video-post.ts";
import { communityTick } from "../services/community-application.ts";
import { CommunityMedia, type CommunityMediaPorts } from "../services/community-media.ts";
import {
  ipfsNotBeforeKey,
  readMediaNotBefore,
  resetMediaNotBefore,
  stagingNotBeforeKey,
  videoNotBeforeKey,
  writeMediaCacheClock,
} from "../services/media-cache-state.ts";
import { publicIpfsCacheKey } from "../services/public-ipfs-cache.ts";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { PUBLIC_WARM_IDLE_MS } from "../services/public-result-warmup.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Publisher } from "./fixtures/web2-first-song-chain.ts";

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

// Ways to fail: the note that the local copy is deleted makes the clip another one,
// so a play under way is refused, or the next feed leaves the clip out or asks the
// chain again.
test("a play under way and the next feed outlast the deletion of the local copy", { timeout: 240_000 }, async (t) => {
  const { f, ids } = await publishedClips(1);
  t.after(f.close);
  const { env, db } = f.application,
    config = f.application.configuration(),
    id = ids[0]!,
    repository = new MediaRepository(db, config.communityId),
    media = env.MEDIA;
  const expired = Date.now() - 1_000;
  await db
    .prepare("UPDATE community_media SET body=json_set(body,'$.readyAt',?) WHERE id=?")
    .bind(Date.now() - PUBLIC_RETENTION_MS, id)
    .run();
  await resetMediaNotBefore(db, videoNotBeforeKey(config.communityId, id), expired);
  const subs = await db
    .prepare("SELECT submission_id FROM media_submissions")
    .all<{ submission_id: string }>();
  for (const sub of subs.results) {
    await resetMediaNotBefore(
      db,
      stagingNotBeforeKey(config.communityId, sub.submission_id),
      expired,
    );
  }
  await writeMediaCacheClock(db, config.communityId, Date.now(), true);
  const { renditionKey, videoPost } = await repository.get(id),
    file = new Uint8Array(await (await media.get(renditionKey!))!.arrayBuffer());
  f.chain.contents.set(videoPost!.video.uri.slice(7), file);
  const ask = async (path: string, headers: Record<string, string> = {}) => {
    const start = f.chain.rpcMethods.length,
      response = await f.application.fetch(path, { headers }),
      text = await response.text();
    return { status: response.status, text, chainReads: f.chain.rpcMethods.length - start };
  };
  assert.equal((await ask("/api/media/feed")).status, 200); // Bring the song index up to the chain first.
  const refreshes: Promise<unknown>[] = [];
  env.PUBLIC_RESULTS = new PublicResultStore({ now: Date.now, unreachable: chainUnreachable, places: { playback: 8, clips: 2 } });
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  await ask("/api/media/feed");
  await Promise.all(refreshes);
  const listed = await ask("/api/media/feed");
  assert.deepEqual([listed.status, listed.chainReads], [200, 0]);

  // The play has read its bytes and is held before it checks the clip again.
  const reached = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>();
  env.MEDIA = new Proxy(media, {
    get(real, name) {
      const value: unknown = Reflect.get(real, name);
      if (typeof value !== "function") return value;
      if (name !== "get") return value.bind(real);
      return async (key: string) => {
        const object = await real.get(key);
        if (key !== renditionKey || !object) return object;
        const body = new Response(await object.arrayBuffer()).body;
        reached.resolve();
        await go.promise;
        return { body };
      };
    },
  });
  const playing = ask(`/api/media/${id}/playback`, { range: "bytes=2-5" });
  try {
    await Promise.race([reached.promise, playing.then(() => assert.fail("the play did not read the local copy"))]);
    // The scheduler's own sweep. Only the storage and the gateway are simulated.
    // Published song staging (priority 0) trims before the video clip (priority 1).
    const maintenance = new CommunityMedia({
      repository,
      bucket: media,
      now: Date.now,
      enqueue: async () => {},
      cacheLimitBytes: 0,
      video: {
        posting: () => ({ config, publisher: web2Publisher }),
        pin: async () => Response.json({ storage: "held" }),
        reads: {
          transport: async (request: Request) => {
            const bytes = new Uint8Array(
              f.chain.contents.get(new URL(request.url).pathname.slice(6)) ??
                file,
            );
            const range = request.headers.get("range");
            const match = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
            if (match) {
              const start = Number(match[1]);
              const end = Math.min(Number(match[2]), bytes.length - 1);
              if (start >= 0 && start <= end && start < bytes.length) {
                return new Response(
                  new Uint8Array(bytes.subarray(start, end + 1)),
                  {
                    status: 206,
                    headers: {
                      "content-range": `bytes ${start}-${end}/${bytes.length}`,
                    },
                  },
                );
              }
            }
            return new Response(bytes);
          },
        },
      },
    } as unknown as CommunityMediaPorts);
    for (let sweep = 0; sweep < 3 && !(await repository.get(id)).renditionTrimmed; sweep++)
      await maintenance.recover();
    assert.equal(await media.head(renditionKey!), null);
    assert.equal((await repository.get(id)).renditionTrimmed, true);
  } finally {
    go.resolve();
  }
  const played = await playing;
  assert.deepEqual([played.status, played.text], [206, new TextDecoder().decode(file.slice(2, 6))]);
  env.MEDIA = media;
  assert.deepEqual(await ask("/api/media/feed"), listed);
  // Cold restore takes one fresh look at the chain before writing back to disk.
  const again = await ask(`/api/media/${id}/playback`);
  assert.equal(again.status, 200, "from the storage");
  assert.ok(again.chainReads > 0, "fresh chain check before write-back");
  assert.ok(await media.head(renditionKey!), "restored locally after fresh check");
  const warm = await ask(`/api/media/${id}/playback`);
  assert.deepEqual([warm.status, warm.chainReads], [200, 0], "restored copy stays warm");

  // Cold feed refresh without any cached song audio or songAudioDuration row uses
  // the clip's own publicSong.durationSamples and never downloads song audio.
  const revRow = await db
    .prepare(
      "SELECT manifest_json FROM public_post_revisions WHERE community_id=? AND json_extract(manifest_json,'$.kind')='song' ORDER BY revision DESC LIMIT 1",
    )
    .bind(config.communityId)
    .first<{ manifest_json: string }>();
  const songManifest = JSON.parse(revRow!.manifest_json) as {
    media: Array<{ role: string; uri: string; sha256: `0x${string}` }>;
  };
  const songAudio = songManifest.media.find((m) => m.role === "audio")!;
  const songAudioKey = publicIpfsCacheKey(songAudio.uri, songAudio.sha256);
  const songAudioCid = songAudio.uri.slice(7);
  await media.delete(songAudioKey);
  await db
    .prepare("DELETE FROM karaoke_state WHERE key LIKE 'songAudioDuration:%'")
    .run();
  env.PUBLIC_RESULTS = undefined;
  const savedSongBytes = f.chain.contents.get(songAudioCid);
  f.chain.contents.delete(songAudioCid);
  try {
    const coldFeed = await ask("/api/media/feed");
    assert.equal(coldFeed.status, 200, "cold feed refresh must not download song audio");
    assert.equal(
      (JSON.parse(coldFeed.text) as { items: Array<{ id: string }> }).items[0]?.id,
      id,
    );
    assert.equal(
      await media.head(songAudioKey),
      null,
      "feed refresh must never write evicted song audio back",
    );

    // A clip with a wrong duration length is refused at feed refresh with zero audio downloads.
    const origBodyRow = await db
      .prepare("SELECT body FROM community_media WHERE id=?")
      .bind(id)
      .first<{ body: string }>();
    const readsBefore = f.chain.documentReads.filter((u) => u.includes(songAudioCid)).length;
    await db
      .prepare("UPDATE community_media SET body=json_set(body,'$.publicSong.durationSamples',100) WHERE id=?")
      .bind(id)
      .run();
    try {
      const badFeed = await ask("/api/media/feed");
      assert.equal(badFeed.status, 200);
      assert.deepEqual((JSON.parse(badFeed.text) as { items: unknown[] }).items, []);
      assert.equal(
        f.chain.documentReads.filter((u) => u.includes(songAudioCid)).length,
        readsBefore,
        "wrong-length clip refusal must not download song audio",
      );
    } finally {
      await db
        .prepare("UPDATE community_media SET body=? WHERE id=?")
        .bind(origBodyRow!.body, id)
        .run();
    }
  } finally {
    if (savedSongBytes) f.chain.contents.set(songAudioCid, savedSongBytes);
  }
});

test("an externally hidden clip is refused and never written back even while proof reuse is warm", { timeout: 240_000 }, async (t) => {
  const { f, ids } = await publishedClips(1);
  t.after(f.close);
  const { env, db } = f.application,
    config = f.application.configuration(),
    id = ids[0]!,
    repository = new MediaRepository(db, config.communityId),
    media = env.MEDIA;
  const record = await repository.get(id),
    renditionKey = record.renditionKey!,
    file = new Uint8Array(await (await media.get(renditionKey))!.arrayBuffer());
  f.chain.contents.set(record.videoPost!.video.uri.slice(7), file);
  const ask = async (path: string) => {
    const start = f.chain.rpcMethods.length,
      response = await f.application.fetch(path),
      text = await response.text();
    return { status: response.status, text, chainReads: f.chain.rpcMethods.length - start };
  };
  assert.equal((await ask("/api/media/feed")).status, 200);
  const refreshes: Promise<unknown>[] = [];
  env.PUBLIC_RESULTS = new PublicResultStore({ now: Date.now, unreachable: chainUnreachable, places: { playback: 8, clips: 2 } });
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  await ask("/api/media/feed");
  await Promise.all(refreshes);
  const warmBefore = await ask(`/api/media/${id}/playback`);
  assert.deepEqual([warmBefore.status, warmBefore.chainReads], [200, 0]);

  // Drop the local file, then hide the clip on-chain while leaving D1 and PUBLIC_RESULTS untouched.
  await media.delete(renditionKey);
  await repository.noteTrimmed(record);
  const hiddenBytes = new TextEncoder().encode(
    canonical(videoManifest(record, config, record.videoPost!, true)),
  );
  const hiddenPin = await preparePin(hiddenBytes, "application/json");
  f.chain.contents.set(hiddenPin.uri.slice(7), hiddenBytes);
  const txHash = await f.chain.client.sendRawTransaction({
    serializedTransaction: await web2Publisher.signTransaction({
      chainId: 6343,
      type: "eip1559",
      nonce: await f.chain.client.getTransactionCount({
        address: web2Publisher.address,
        blockTag: "pending",
      }),
      gas: 1_000_000n,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 0n,
      to: config.postsContract,
      data: encodeFunctionData({
        abi: postsAbi,
        functionName: "publishRevision",
        args: [
          config.communityId,
          record.videoPost!.postId,
          1n,
          BigInt(config.configurationRevision),
          record.videoPost!.authorId,
          1,
          hiddenPin.sha256,
          hiddenPin.uri,
        ],
      }),
    }),
  });
  const receipt = await f.chain.client.waitForTransactionReceipt({ hash: txHash });
  assert.equal(receipt.status, "success");
  await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);

  const refused = await ask(`/api/media/${id}/playback`);
  assert.equal(refused.status, 503);
  assert.equal((JSON.parse(refused.text) as { error?: string }).error, "video_post_unavailable");
  assert.ok(refused.chainReads > 0);
  assert.equal(await media.head(renditionKey), null, "hidden clip must never be written back");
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

test("quiet-site ticks still run cache cleanup and non-visitor fetch-backs without waking feed renewals", { timeout: 240_000 }, async (t) => {
  const { f, ids } = await publishedClips(1);
  t.after(f.close);
  const { env, db } = f.application;
  const config = f.application.configuration();
  const id = ids[0]!;
  const repository = new MediaRepository(db, config.communityId);
  const media = env.MEDIA;
  const record = await repository.get(id);
  const renditionKey = record.renditionKey!;
  const videoBytes = new Uint8Array(await (await media.get(renditionKey))!.arrayBuffer());
  f.chain.contents.set(record.videoPost!.video.uri.slice(7), videoBytes);

  const sub = await db
    .prepare(
      `SELECT s.submission_id, s.post_id, s.object_key
       FROM media_submissions s
       JOIN publication_jobs j ON j.submission_id=s.submission_id
       WHERE j.phase='published' LIMIT 1`,
    )
    .first<{ submission_id: string; post_id: string; object_key: string }>();
  assert.ok(sub);
  const songPostId = sub.post_id;
  const stagingKey = sub.object_key;
  const proofRes = await f.application.fetch(`/api/public/posts/${songPostId}/proof`);
  assert.equal(proofRes.status, 200);
  const proofAudio = (
    (await proofRes.json()) as {
      post: {
        media: Array<{
          role: string;
          uri: string;
          sha256: `0x${string}`;
          byteLength: number;
        }>;
      };
    }
  ).post.media.find((m) => m.role === "audio")!;
  const audioCacheKey = publicIpfsCacheKey(proofAudio.uri, proofAudio.sha256);
  const audioPath = `/api/public/posts/${songPostId}/audio`;
  const audioStoreKey = `songaudio:${config.communityId}:${songPostId}`;

  let diskFree = WRITE_BACK_ROOM_MIN + 10_000_000;
  let heldChecks = 0;
  env.COMMUNITY_PIN_SERVICE = {
    fetch: async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === MEDIA_ROOM_PATH) {
        return Response.json({ bytes: diskFree, uploads: diskFree, below: 0 });
      }
      if (pathname === VIDEO_HELD_PATH) {
        heldChecks++;
        return Response.json({ storage: "held" });
      }
      return new Response("unexpected", { status: 404 });
    },
  } as unknown as NonNullable<typeof env.COMMUNITY_PIN_SERVICE>;

  let audioOldUpload = false;
  let oldUploadMs = Date.now() - MEDIA_CACHE_MIN_AGE_MS - 60_000;
  env.MEDIA = new Proxy(media, {
    get(target, prop) {
      if (prop === "list") {
        return async (options?: Parameters<typeof media.list>[0]) => {
          const page = await target.list(options);
          if (!audioOldUpload) return page;
          return {
            ...page,
            objects: page.objects.map((item) =>
              item.key === audioCacheKey
                ? { ...item, uploaded: new Date(oldUploadMs) }
                : item,
            ),
          };
        };
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  t.after(() => {
    env.MEDIA = media;
  });

  let now = Date.now();
  const MINUTE = 60_000;
  let refreshes: Promise<unknown>[] = [];
  const store = createPublicResults(() => now);
  env.PUBLIC_RESULTS = store;
  env.LIVE_WAIT_UNTIL = (work) => {
    refreshes.push(work);
  };
  const settleRefreshes = async () => {
    await Promise.allSettled(refreshes);
    refreshes = [];
  };

  // Warm the site: cache song audio, warm public feeds, and let one active tick
  // save CheckedState and enable Dance for the song.
  const fullSongRes = await f.application.fetch(audioPath);
  assert.equal(fullSongRes.status, 200);
  const songBytes = new Uint8Array(await fullSongRes.arrayBuffer());
  assert.equal(songBytes.byteLength, proofAudio.byteLength);
  assert.ok(await media.head(audioCacheKey), "song audio cached on warm play");
  assert.equal((await f.application.fetch("/api/feed")).status, 200);
  assert.equal((await f.application.fetch("/api/media/feed")).status, 200);
  await settleRefreshes();
  now += MINUTE;
  await communityTick(env);
  await settleRefreshes();
  assert.ok(store.peek(`songs:${config.communityId}`), "active tick warmed songs");
  assert.ok(store.peek(`clips:${config.communityId}:20`), "active tick warmed clips");

  // Go quiet past the 10-minute idle cutoff and expire all three protection dates.
  now += PUBLIC_WARM_IDLE_MS;
  assert.equal(store.peek(`songs:${config.communityId}`), undefined);
  assert.equal(store.peek(`clips:${config.communityId}:20`), undefined);
  const expiredBase = Date.now() - 10_000;
  oldUploadMs = expiredBase - MEDIA_CACHE_MIN_AGE_MS;
  audioOldUpload = true;
  const stagingNotBefore = stagingNotBeforeKey(config.communityId, sub.submission_id);
  const videoNotBefore = videoNotBeforeKey(config.communityId, id);
  const audioNotBefore = ipfsNotBeforeKey(config.communityId, proofAudio.uri, proofAudio.sha256);
  await resetMediaNotBefore(db, stagingNotBefore, expiredBase);
  await resetMediaNotBefore(db, videoNotBefore, expiredBase + 1_000);
  await resetMediaNotBefore(db, audioNotBefore, expiredBase + 2_000);
  await writeMediaCacheClock(db, config.communityId, Date.now(), true);

  // Low disk room triggers cache trimming on quiet ticks without waking feeds.
  diskFree = POST_ROOM_LOW - 1;
  for (const [step, expectedGone, label] of [
    [1, stagingKey, "priority-0 song staging"],
    [2, renditionKey, "priority-1 published video"],
    [3, audioCacheKey, "priority-1 cached song audio"],
  ] as const) {
    now += MINUTE;
    await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
    const tagStart = f.chain.blockTags.length;
    await communityTick(env);
    assert.equal(
      f.chain.blockTags.slice(tagStart).filter((tag) => tag === "safe").length,
      1,
      `quiet cleanup tick ${step} must make only the single authority safe read`,
    );
    assert.equal(await media.head(expectedGone), null, `quiet tick ${step} trimmed ${label}`);
    assert.equal(store.peek(`songs:${config.communityId}`), undefined, `quiet tick ${step} must not wake songs`);
    assert.equal(store.peek(`clips:${config.communityId}:20`), undefined, `quiet tick ${step} must not wake clips`);
  }
  assert.equal(heldChecks, 6, "all three quiet trims completed both storage pin checks");
  assert.equal((await repository.get(id)).renditionTrimmed, true);

  // Non-visitor fetch-backs run on the quiet site without waking it: first while
  // disk room is low (serves bytes without writing back), then with room (restores).
  audioOldUpload = false;
  const lowVideo = await f.application.fetch(`/api/media/${id}/playback`, {
    headers: { "X-Pirate-Setup-Nonce": "quiet-probe-1" },
  });
  assert.equal(lowVideo.status, 200);
  assert.deepEqual(new Uint8Array(await lowVideo.arrayBuffer()), videoBytes);
  assert.equal(await media.head(renditionKey), null, "low room serves video without write-back");

  const lowVideoSeek = await f.application.fetch(`/api/media/${id}/playback`, {
    headers: { "X-Pirate-Setup-Nonce": "quiet-probe-1b", range: "bytes=0-3" },
  });
  assert.equal(lowVideoSeek.status, 206);
  assert.deepEqual(new Uint8Array(await lowVideoSeek.arrayBuffer()), videoBytes.slice(0, 4));
  assert.equal(await media.head(renditionKey), null, "low-room reuse serves seeks without write-back");

  const lowSong = await f.application.fetch(audioPath, {
    headers: { "X-Pirate-Setup-Nonce": "quiet-probe-2" },
  });
  assert.equal(lowSong.status, 200);
  assert.deepEqual(new Uint8Array(await lowSong.arrayBuffer()), songBytes);
  assert.equal(await media.head(audioCacheKey), null, "low room serves song without write-back");

  diskFree = WRITE_BACK_ROOM_MIN + 10_000_000;
  const restoredVideo = await f.application.fetch(`/api/media/${id}/playback`, {
    headers: { "X-Pirate-Setup-Nonce": "quiet-probe-3" },
  });
  assert.equal(restoredVideo.status, 200);
  assert.deepEqual(new Uint8Array(await restoredVideo.arrayBuffer()), videoBytes);
  assert.ok(await media.head(renditionKey), "video restored locally on quiet site");
  assert.equal((await repository.get(id)).renditionTrimmed, undefined);

  const restoredSong = await f.application.fetch(audioPath, {
    headers: { "X-Pirate-Setup-Nonce": "quiet-probe-4" },
  });
  assert.equal(restoredSong.status, 200);
  assert.deepEqual(new Uint8Array(await restoredSong.arrayBuffer()), songBytes);
  assert.ok(await media.head(audioCacheKey), "song restored locally on quiet site");

  now += MINUTE;
  await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
  const afterProbeTags = f.chain.blockTags.length;
  await communityTick(env);
  assert.equal(f.chain.blockTags.slice(afterProbeTags).filter((tag) => tag === "safe").length, 1);
  assert.equal(store.peek(`songs:${config.communityId}`), undefined, "non-visitor fetch-back must not wake quiet site");
  assert.equal(store.peek(`clips:${config.communityId}:20`), undefined, "non-visitor fetch-back must not wake clips");

  // Songs-only quiet tick (no Dance runtime) also trims cached song audio without waking feeds.
  const danceProfile = env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON!;
  const songsOnlyProfile = JSON.parse(danceProfile) as { activities: Record<string, unknown> };
  songsOnlyProfile.activities.dance = null;
  env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify(songsOnlyProfile);
  audioOldUpload = true;
  oldUploadMs = Date.now() - MEDIA_CACHE_MIN_AGE_MS - 60_000;
  await resetMediaNotBefore(db, audioNotBefore, Date.now() - 1_000);
  diskFree = POST_ROOM_LOW - 1;
  try {
    now += MINUTE;
    await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
    const songsOnlyTags = f.chain.blockTags.length;
    await communityTick(env);
    assert.equal(f.chain.blockTags.slice(songsOnlyTags).filter((tag) => tag === "safe").length, 1);
    assert.equal(await media.head(audioCacheKey), null, "songs-only quiet tick trims song audio cache");
    assert.equal(store.peek(`songs:${config.communityId}`), undefined, "songs-only quiet tick must not wake site");
  } finally {
    env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = danceProfile;
    audioOldUpload = false;
  }

  // A real visitor fetching back the trimmed song restores R2, keeps the #719 proof
  // so the next seek takes zero chain reads, and resumes feed renewals on the next tick.
  diskFree = WRITE_BACK_ROOM_MIN + 10_000_000;
  const visitorPlay = await f.application.fetch(audioPath, {
    headers: { range: "bytes=0-63" },
  });
  assert.equal(visitorPlay.status, 206);
  assert.deepEqual(new Uint8Array(await visitorPlay.arrayBuffer()), songBytes.slice(0, 64));
  await settleRefreshes();
  assert.ok(await media.head(audioCacheKey), "visitor playback restored song audio");
  assert.ok(store.peek(audioStoreKey), "visitor playback kept #719 song audio proof");
  const seekStart = f.chain.rpcMethods.length;
  const visitorSeek = await f.application.fetch(audioPath, {
    headers: { range: "bytes=64-127" },
  });
  assert.equal(visitorSeek.status, 206);
  assert.equal(f.chain.rpcMethods.length - seekStart, 0, "next seek uses kept #719 proof with zero chain reads");
  assert.deepEqual(new Uint8Array(await visitorSeek.arrayBuffer()), songBytes.slice(64, 128));
  await settleRefreshes();
  assert.ok(
    ((await readMediaNotBefore(db, config.communityId)).dates.get(audioNotBefore) ?? 0) >=
      Date.now() + MEDIA_CACHE_MIN_AGE_MS - 60_000,
    "restored song received fresh 7-day notBefore",
  );
  now += MINUTE;
  await communityTick(env);
  await settleRefreshes();
  assert.ok(store.peek(`songs:${config.communityId}`), "real visitor resumes feed renewal on next tick");
});
