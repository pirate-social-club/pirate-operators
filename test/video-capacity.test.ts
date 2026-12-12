import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { MediaError, PUBLIC_RETENTION_MS } from "../packages/community-media/validation.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { publicIpfsCache, publicIpfsCacheKey } from "../services/public-ipfs-cache.ts";
import { actor, fixture, reviewer } from "./community-media-fixture.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";

const upload = {
  purpose: "public-feed" as const,
  publicConsent: true,
  publicationConsent: VIDEO_CONSENT,
};

// Exercise the publication worker and verified reader with simulated Posts
// receipts and an offline content store. The playback cache is real local R2.
async function videos(t: TestContext) {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration, posts, ports } = owner;
  const { communityId, postsContract } = configuration;
  const postId = `0x${"12".repeat(32)}` as const;
  const f = await fixture(t, {
    communityId,
    songKey: songKeyOf({
      communityId,
      chainId: 6343,
      posts: postsContract,
      postId,
    }),
    publication: { postId, manifestSha256: "0x" + "34".repeat(32) },
  });
  await f.db
    .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(actor.accountId, owner.session.author_id, Date.now())
    .run();
  f.allowPublic();
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const cache = publicIpfsCache(f.media);
  f.service.ports.video = {
    currentConfiguration: ports.posting.currentConfiguration,
    posting: () => ports.posting,
    reads: {
      client: posts.client,
      profile: posts.profile,
      contentCache: cache,
      transport: async (request) => {
        const bytes = objects.get(new URL(request.url).pathname.slice(6));
        return bytes
          ? new Response(bytes)
          : new Response(null, { status: 404 });
      },
    },
    async pin(request) {
      const frame = await request.arrayBuffer();
      const offset = 4 + new DataView(frame).getUint32(0);
      const { message } = JSON.parse(
        new TextDecoder().decode(frame.slice(4, offset)),
      );
      const cid = message.intent.uri.slice(7);
      if (message.action === "remove") {
        objects.delete(cid);
        return Response.json({ removed: true });
      }
      objects.set(cid, new Uint8Array(frame, offset));
      return Response.json({ retained: message.intent });
    },
  };
  f.service.ports.onRoutineReady = async () => {};
  async function publish(requestId: string, routine = false) {
    const item = await f.ready({
      ...upload,
      requestId,
      ...(routine ? { danceIntent: "new_choreography" as const } : {}),
    });
    posts.mine();
    await f.service.process(item.id);
    const ready = await f.repository.get(item.id);
    assert.equal(ready.state, "ready");
    assert.ok(ready.videoPost?.transactionHash);
    return ready;
  }
  const play = (id: string) =>
    f.http(`/api/media/${id}/playback`, null, {
      headers: { range: "bytes=0-4" },
    });
  return { ...f, publish, play, cache, objects, posts };
}

test("five confirmed posts leave room for private submission and review but no sixth publication", async (t) => {
  const f = await videos(t);
  for (let i = 0; i < 5; i++) await f.publish("published_" + i);
  const next = { ...upload, requestId: "another_post" };
  await assert.rejects(f.reserve(next), /media_capacity_full/);
  assert.equal(
    (await f.reserve({ ...upload, requestId: "published_0" })).state,
    "ready",
  );
  const take = await f.ready({ requestId: "private_take" });
  const submission = await f.service.readyForSubmission(take.id, take, actor);
  const review = await f.service.readyForReview(take.id, take, reviewer);
  assert.deepEqual(review.witness, submission.witness);
  assert.equal((await f.play(take.id))?.status, 401);
  for (let i = 1; i < 5; i++) await f.reserve({ requestId: "practice_" + i });
  await assert.rejects(
    f.reserve({ requestId: "extra_take" }),
    /media_capacity_full/,
  );
});

test("community and byte ceilings apply independently, including competing intents and released copies", async (t) => {
  const f = await videos(t);
  const post = await f.publish("first_post");
  const other = { accountId: "another-learner" };
  const reserve = (requestId: string) =>
    f.service.reserve(other, { ...f.intent, ...upload, requestId });
  f.ports.quota.bytesPerCommunity = f.source.length;
  await assert.rejects(reserve("too_many_bytes"), /media_capacity_full/);
  const take = await f.ready({ requestId: "private_take" });
  f.ports.quota.bytesPerCommunity *= 4;
  f.ports.quota.perCommunity = 2;
  const results = await Promise.allSettled([
    reserve("compete_1"),
    reserve("compete_2"),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(
    f.reserve({ requestId: "overlapping_activity" }),
    /media_capacity_full/,
  );
  await f.service.withdraw(take.id, actor);
  await assert.rejects(
    f.repository.reserve(
      {
        ...post,
        id: crypto.randomUUID(),
        requestId: "released_copy",
        performance: { referenceId: null },
        state: "publishing",
        videoPost: undefined,
      },
      f.ports.quota,
    ),
    /media_capacity_full/,
  );
  assert.equal(
    (await f.reserve({ requestId: "practice_again" })).state,
    "uploading",
  );
});

test("verified ranges avoid duplicate MP4s and fall back safely after local retention", async (t) => {
  const f = await videos(t);
  const post = await f.publish("ordinary_video");
  const intent = post.videoPost!.video;
  const cid = intent.uri.slice(7);
  const remote = f.objects.get(cid)!;
  f.objects.delete(cid);
  const range = await f.play(post.id);
  assert.equal(range?.status, 206);
  assert.equal(await range?.text(), "local");
  await f.media.put(post.renditionKey!, new Uint8Array(intent.byteLength));
  assert.equal((await f.play(post.id))?.status, 503);
  f.objects.set(cid, remote);
  assert.equal((await f.play(post.id))?.status, 206);
  assert.equal(
    await f.cache.read(intent.uri, intent.sha256, intent.byteLength),
    undefined,
  );
  await f.cache.write(intent.uri, intent.sha256, f.source);
  await f.service.recover();
  assert.ok(await f.media.head(post.renditionKey!));
  assert.equal(
    await f.cache.read(intent.uri, intent.sha256, intent.byteLength),
    undefined,
  );
  f.setNow(f.now() + PUBLIC_RETENTION_MS);
  const take = await f.ready({ requestId: "private_take" });
  await f.service.recover();
  assert.equal(await f.media.head(post.renditionKey!), null);
  assert.equal(
    await f.cache.read(intent.uri, intent.sha256, intent.byteLength),
    undefined,
  );
  assert.ok(await f.media.head(take.renditionKey!));
  assert.equal((await f.play(post.id))?.status, 206);
  assert.equal(
    await f.cache.read(intent.uri, intent.sha256, intent.byteLength),
    undefined,
  );
  f.objects.set(cid, new Uint8Array(intent.byteLength));
  assert.equal((await f.play(post.id))?.status, 503);
});

test("a routine keeps its verified rendition, withdrawal retries cache erasure before releasing quota", async (t) => {
  const f = await videos(t);
  f.ports.quota.perAccount = 1;
  const routine = await f.publish("routine_video", true);
  const intent = routine.videoPost!.video;
  f.setNow(f.now() + PUBLIC_RETENTION_MS + 1);
  await f.service.recover();
  assert.ok(await f.media.head(routine.renditionKey!));
  assert.equal((await f.repository.get(routine.id)).revision, routine.revision);
  const unrelated = await f.ready({ requestId: "unrelated_review" });
  await f.cache.write(intent.uri, intent.sha256, f.source);
  const key = publicIpfsCacheKey(intent.uri, intent.sha256);
  const { manifest } = routine.videoPost!;
  const manifestKey = publicIpfsCacheKey(manifest.uri, manifest.sha256);
  assert.ok(await f.media.head(key));
  assert.ok(await f.media.head(manifestKey));
  f.ports.bucket = new Proxy(f.media, {
    get(target, property) {
      if (property === "delete")
        return async (keys: string | string[]) => {
          if ([keys].flat().includes(key))
            throw Error("cache deletion interrupted");
          return target.delete(keys);
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await f.service.withdraw(routine.id, actor);
  assert.equal((await f.play(routine.id))?.status, 410);
  f.posts.mine();
  await f.service.recover();
  assert.equal((await f.repository.get(routine.id)).erasePending, true);
  assert.ok(await f.media.head(unrelated.renditionKey!));
  await f.service.withdraw(unrelated.id, actor);
  await assert.rejects(
    f.reserve({ ...upload, requestId: "still_full" }),
    /media_capacity_full/,
  );
  f.ports.bucket = f.media;
  await f.service.recover();
  f.posts.mine();
  await f.service.recover();
  assert.equal(await f.media.head(key), null);
  assert.equal(await f.media.head(manifestKey), null);
  assert.equal(await f.media.head(routine.renditionKey!), null);
  assert.equal((await f.repository.get(routine.id)).erasePending, false);
  assert.equal(
    (await f.reserve({ ...upload, requestId: "free_slot" })).state,
    "uploading",
  );
});

for (const race of ["expiry", "lease"]) {
  test(`a stale ${race} save leaves the winner intact and sweeps a later withdrawal`, async (t) => {
    const f = await fixture(t);
    for (const requestId of ["race_first", "race_second"]) {
      const item = await f.reserve({ requestId });
      await f.service.upload(item.id, actor, f.source);
    }
    const [first, later] = await f.repository.records();
    const stale = await f.repository.save(first, {
      state: "processing",
      claim: "initial",
      expiresAt: race === "expiry" ? f.now() : first.expiresAt,
      leaseUntil: race === "lease" ? f.now() : f.now() + 1000,
    });
    await f.service.withdraw(later.id, actor);
    // A delayed write after a successful withdrawal needs another sweep.
    await f.media.put(later.sourceKey!, f.source);
    assert.ok(await f.media.head(later.sourceKey!));

    const records = f.repository.records.bind(f.repository);
    f.repository.records = async (limit, after) => {
      const page = await records(limit, after);
      // Commit a competing revision after the page read, before recovery saves.
      await f.repository.save(stale, {
        claim: "renewed",
        expiresAt: first.expiresAt,
        leaseUntil: f.now() + 2000,
      });
      return page;
    };
    const sends = f.sends();
    assert.equal(await f.service.recover(), null);
    const winner = await f.repository.get(first.id);
    assert.equal(winner.revision, stale.revision + 1);
    assert.equal(winner.claim, "renewed");
    assert.ok(await f.media.head(first.sourceKey!));
    assert.equal(f.sends(), sends);
    assert.equal(await f.media.head(later.sourceKey!), null);
    assert.equal((await f.repository.get(later.id)).erasePending, false);
  });
}

test("recovery propagates unrelated save failures", async (t) => {
  const f = await fixture(t);
  await f.reserve();
  const [item] = await f.repository.records();
  f.setNow(item.uploadExpiresAt);
  for (const failure of [
    new MediaError("media_upload_busy", 409),
    new MediaError("media_state_changed", 503),
    new Error("media_state_changed"),
  ]) {
    f.repository.save = async () => {
      throw failure;
    };
    await assert.rejects(f.service.recover(), (error) => error === failure);
  }
});
