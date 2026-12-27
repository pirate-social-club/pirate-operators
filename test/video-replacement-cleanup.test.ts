import assert from "node:assert/strict";
import test from "node:test";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import { PUBLIC_RETENTION_MS, sha256 } from "../packages/community-media/validation.ts";
import { CommunityMedia } from "../services/community-media.ts";
import { actor } from "./community-media-fixture.ts";
import { damagedVideo } from "./video-replacement-cleanup-fixture.ts";

for (const fault of [
  "stop after failure commit", "rejected removal", "lost failure reply",
  "expiry during old copy deletion", "expiry after stop before failure commit",
])
  test(`blocked replacement remains accounted for after ${fault}`, async (t) => {
    const f = await damagedVideo(t);
    const { id, sourceKey, old } = f;
    const prefix = f.service.prefix(id);
    // Make a stale quota charge distinguishable even when the file count matches.
    const bytes = new Uint8Array([...f.source, 1, 2, 3]);
    const processor = f.ports.processor!;
    let renders = 0;
    f.ports.processor = {
      async render(...args) {
        const output = await processor.render(...args);
        if (++renders === 1) f.ports.active = async () => false;
        return {
          bytes,
          facts: { ...output.facts, bytes: bytes.length, sha256: await sha256(bytes) },
        };
      },
    };

    const late = fault === "expiry during old copy deletion";
    const stopped = fault === "expiry after stop before failure commit";
    const repository = new MediaRepository(f.db, f.song.communityId);
    let replacement = "", rejected = false;
    const stop = () => {
      f.repository.get = async () => { throw Error("worker stopped"); };
      throw Error("worker stopped");
    };
    const save = f.repository.save.bind(f.repository);
    f.repository.save = async (before, changes, fence) => {
      if (stopped && changes.state === "failed") {
        assert.ok(before.claim);
        replacement = `${prefix}rendition/${before.claim}.mp4`;
        stop();
      }
      const saved = await save(before, changes, fence);
      if (changes.state === "failed") {
        assert.ok(before.claim);
        replacement = `${prefix}rendition/${before.claim}.mp4`;
        if (fault === "stop after failure commit") stop();
        if (fault === "lost failure reply") throw Error("reply lost");
      }
      return saved;
    };
    // Refuse the first deletion of this output, even if it becomes the posted
    // copy and the first removal is deferred until trimming.
    f.ports.bucket = new Proxy(f.media, {
      get(target, prop) {
        if (prop === "delete") return async (key: string | string[]) => {
          if (late && [key].flat().includes(old) && !replacement) {
            // Let a separate sweep finish before the worker's delete returns.
            const row = await repository.get(id);
            assert.ok(row.claim && row.leaseUntil);
            replacement = `${prefix}rendition/${row.claim}.mp4`;
            f.setNow(row.leaseUntil);
            await new CommunityMedia({ ...f.ports, repository, bucket: f.media }).recover();
            assert.equal((await repository.get(id)).state, "queued");
          }
          if ((late || stopped || fault === "rejected removal") &&
            !rejected && [key].flat().includes(replacement) && (!late || await target.head(replacement))) {
            rejected = true;
            throw Error("removal refused");
          }
          await target.delete(key);
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    if (stopped || fault === "stop after failure commit")
      await assert.rejects(f.service.process(id), /worker stopped/);
    else if (late || fault === "rejected removal")
      await f.service.process(id).catch((error) => assert.match(error.message, /removal refused/));
    else await f.service.process(id);
    assert.ok(replacement && replacement !== old);

    const next = new CommunityMedia({ ...f.service.ports, repository });
    const mismatches: string[] = [];
    async function check(stage: string, state: string) {
      const row = await repository.get(id);
      assert.equal(row.state, state);
      assert.equal(row.claim, undefined);
      assert.equal(row.interruptedClaim, undefined);
      const expected = [row.sourceKey, row.renditionTrimmed ? undefined : row.renditionKey]
        .filter((key) => key !== undefined).sort();
      const { objects } = await f.media.list({ prefix });
      const actual = objects.map(o => o.key).sort();
      if (actual.join() !== expected.join()) mismatches.push(`${stage}: prefix differs from row`);
      const used = objects.reduce((total, item) => total + item.size, 0);
      const fits = (extra: number) =>
        repository.hasSpace(f.source.length, { bytesPerCommunity: used + f.source.length + extra });
      if (!(await fits(0)) || await fits(-1)) mismatches.push(`${stage}: wrong quota for ${used} bytes`);
      if (state !== "ready") {
        assert.equal(row.sourceKey, sourceKey);
        const source = await f.media.get(sourceKey);
        assert.ok(source);
        assert.deepEqual(new Uint8Array(await source.arrayBuffer()), f.source);
      } else assert.equal(row.sourceKey, undefined);
      return row;
    }
    if (stopped) {
      const processing = await repository.get(id);
      assert.equal(processing.state, "processing");
      assert.equal(await f.media.head(old), null);
      assert.ok(await f.media.head(replacement));
      f.setNow(processing.leaseUntil!);
      await next.recover();
      assert.ok(rejected);
      const pending = await repository.get(id);
      assert.equal(pending.state, "processing");
      assert.equal(pending.interruptedClaim, processing.claim);
      assert.ok(await f.media.head(replacement));
      await next.recover();
    }
    if (late || stopped) {
      await check("requeue", "queued");
      await next.process(id);
    }
    const failed = await check("restart", "failed");
    assert.equal(failed.error, "media_account_inactive");
    await next.recover();
    await check("sweep", "failed");
    assert.deepEqual(f.effects(), [0, 0]);
    next.ports.active = async () => true;
    await next.retry(id, actor);
    await check("retry", "queued");
    await next.process(id);
    const posting = await check("posting", "publishing");
    assert.ok(posting.renditionKey && posting.renditionKey !== old);
    const output = await f.media.get(posting.renditionKey);
    assert.ok(output);
    assert.deepEqual(new Uint8Array(await output.arrayBuffer()), bytes);
    f.posts.mine();
    await next.process(id);
    await next.process(id);
    const posted = await check("posted", "ready");
    assert.ok(posted.videoPost?.transactionHash);
    assert.equal(posted.renditionKey, posting.renditionKey);
    next.ports.diskRoom = async () => POST_ROOM_LOW - 1;
    f.setNow(f.now() + PUBLIC_RETENTION_MS);
    await next.recover();
    if (fault === "rejected removal") {
      assert.ok(rejected);
      const retained = await check("refused", "ready");
      assert.ok(!retained.renditionTrimmed);
      assert.ok(await f.media.head(replacement));
      f.setNow(f.now() + 86_400_000);
      await next.recover();
    }
    assert.ok((await check("trim", "ready")).renditionTrimmed);
    assert.deepEqual(f.effects(), [2, 1]);
    assert.deepEqual(mismatches, []);
    if (late || stopped) {
      assert.notEqual(posted.renditionKey, replacement);
      assert.equal(renders, 2);
      if (late) assert.equal(rejected, false, "expired worker wrote after cleanup");
    } else assert.equal(renders, 1);
  });
