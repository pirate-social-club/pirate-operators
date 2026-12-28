import assert from "node:assert/strict";
import test from "node:test";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import { MAX_MEDIA_BYTES, PUBLIC_RETENTION_MS, sha256 } from "../packages/community-media/validation.ts";
import { CommunityMedia } from "../services/community-media.ts";
import { RENDITION_FENCE_METADATA_KEY } from "../services/community-media-jobs.ts";
import { actor } from "./community-media-fixture.ts";
import { damagedVideo, recoverInChild } from "./video-replacement-cleanup-fixture.ts";

for (const fault of [
  "stop after failure commit", "rejected removal", "lost failure reply",
  "expiry during old copy deletion", "expiry after stop before failure commit",
  "stop before longer copy save", "stop before shorter copy save", "lost PUT reply",
  "another process sweeps during PUT", "absent PUT", "withdrawal during PUT",
])
  test(`blocked replacement remains accounted for after ${fault}`, async (t) => {
    const f = await damagedVideo(t);
    const { id, sourceKey, old } = f;
    const prefix = f.service.prefix(id);
    // Make a stale quota charge distinguishable even when the file count matches.
    const bytes = fault === "stop before shorter copy save"
      ? f.source.slice(0, -3) : new Uint8Array([...f.source, 1, 2, 3]);
    const processor = f.ports.processor!;
    let renders = 0, writes = 0;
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
    const beforeSave = fault === "stop before longer copy save" || fault === "stop before shorter copy save";
    const delayed = fault === "another process sweeps during PUT";
    const lost = fault === "lost PUT reply";
    const absent = fault === "absent PUT";
    const withdrawn = fault === "withdrawal during PUT";
    const pause = delayed || absent || withdrawn;
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const repository = new MediaRepository(f.db, f.song.communityId);
    let replacement = "", rejected = false;
    let absentPut:
      | {
          key: string;
          data: Uint8Array<ArrayBuffer>;
          options: R2PutOptions & { onlyIf: R2Conditional };
        }
      | undefined;
    const stop = () => {
      f.repository.get = async () => { throw Error("worker stopped"); };
      throw Error("worker stopped");
    };
    const save = f.repository.save.bind(f.repository);
    f.repository.save = async (before, changes, fence) => {
      if (beforeSave && replacement) stop();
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
        if (prop === "put")
          return async (key: string, data: Uint8Array<ArrayBuffer>, options: R2PutOptions) => {
            if (key.startsWith(`${prefix}rendition/`)) writes++;
            if (replacement || !(beforeSave || lost || pause)) return target.put(key, data, options);
            replacement = key;
            if (pause) {
              started.resolve();
              await resume.promise;
            }
            if (absent) {
              absentPut = {
                key,
                data: new Uint8Array(data),
                options: options as R2PutOptions & { onlyIf: R2Conditional },
              };
              throw Error("PUT unavailable");
            }
            const result = await target.put(key, data, options);
            if (lost) throw Error("PUT reply lost");
            return result;
          };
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
          if ((late || stopped || beforeSave || lost || delayed || fault === "rejected removal") &&
            !rejected && [key].flat().includes(replacement) && (!(late || delayed) || await target.head(replacement))) {
            rejected = true;
            throw Error("removal refused");
          }
          await target.delete(key);
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const mismatches: string[] = [];
    const reopen = () => new CommunityMedia({ ...f.ports, repository });
    async function checkHostRoom(stage: string, pending: number) {
      // A maximum upload and its conversion leave the owner room for another pair.
      const fit = 4 * MAX_MEDIA_BYTES + pending;
      const member = reopen();
      member.ports.active = async () => true;
      const intent = { ...f.intent, requestId: `host_room_${stage}`, bytes: MAX_MEDIA_BYTES };
      member.ports.room = async () => fit - 1;
      await assert.rejects(member.reserve(actor, intent), /^Error: media_capacity_full$/, stage);
      member.ports.room = async () => fit;
      assert.equal((await member.reserve(actor, intent)).state, "uploading", stage);
    }
    async function inventory(stage: string, visible: boolean, original = true, reserved = !visible) {
      const row = await repository.get(id);
      assert.equal(row.accountId, actor.accountId);
      const { objects } = await f.media.list({ prefix });
      const expected = [...(original ? [sourceKey] : []), ...(visible ? [replacement] : [])];
      assert.deepEqual(objects.map(o => o.key).sort(), expected.sort(), stage);
      if (original) {
        assert.equal(row.sourceKey, sourceKey);
        assert.deepEqual(new Uint8Array(await (await f.media.get(sourceKey))!.arrayBuffer()), f.source);
      }
      if (visible) assert.deepEqual(new Uint8Array(await (await f.media.get(replacement))!.arrayBuffer()), bytes);
      const used = objects.reduce((sum, o) => sum + o.size, 0);
      assert.equal(used, (original ? f.source.length : 0) + (visible ? bytes.length : 0));
      const fit = used + (reserved ? bytes.length : 0) + f.source.length;
      const admits = (bytesPerCommunity: number) => repository.hasSpace(f.source.length, { bytesPerCommunity });
      const [exact, under] = await Promise.all([admits(fit), admits(fit - 1)]);
      if (!exact || under) mismatches.push(`${stage}: wrong quota at ${fit}/${fit - 1}`);
      const owner = row.claim ?? row.interruptedClaim;
      if ((visible || reserved) && row.renditionKey !== replacement &&
          (!owner || `${prefix}rendition/${owner}.mp4` !== replacement)) mismatches.push(`${stage}: no owner`);
      assert.deepEqual(f.effects(), [0, 0]);
      return row;
    }
    // The damaged copy still occupies its original 32 bytes before replacement.
    const initial = (await f.media.list({ prefix })).objects;
    assert.deepEqual(initial.map(o => o.key).sort(), [sourceKey, old].sort());
    assert.equal(initial.reduce((sum, o) => sum + o.size, 0), 64);
    assert.equal(await repository.hasSpace(32, { bytesPerCommunity: 96 }), true);
    assert.equal(await repository.hasSpace(32, { bytesPerCommunity: 95 }), false);
    if (pause) {
      const worker = f.service.process(id);
      let pausedClaim = "";
      try {
        await Promise.race([started.promise, worker]);
        assert.ok(replacement);
        const writing = await inventory("before visibility", false);
        assert.ok(writing.claim && writing.leaseUntil);
        pausedClaim = writing.claim;
        f.setNow(writing.leaseUntil);
        if (withdrawn) {
          await checkHostRoom("processing", MAX_MEDIA_BYTES);
          // Only the owner making this request is active. The worker stays blocked.
          const owner = reopen();
          owner.ports.active = async () => true;
          await owner.withdraw(id, actor);
          await inventory("withdrawn", false, false);
          await checkHostRoom("withdrawn", bytes.length);
        } else {
          await recoverInChild(reopen());
          await inventory("independent sweep", false);
        }
      } finally {
        resume.resolve();
        await worker.catch(error => assert.match(error.message, /removal refused/));
      }
      if (absent) {
        const failedStorage = (method: "get" | "put") =>
          new CommunityMedia({
            ...f.ports,
            repository,
            bucket: new Proxy(f.media, {
              get(target, prop) {
                if (prop === method) {
                  return async () => {
                    throw Error(`storage ${method} unavailable`);
                  };
                }
                const value = Reflect.get(target, prop);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }),
          });
        // Storage read or fence-write errors keep the reservation, quota, and host room held.
        for (const [time, method] of [[0, "get"], [86_400_000, "put"]] as const) {
          f.setNow(f.now() + time);
          await failedStorage(method).recover();
          await reopen().process(id);
          const held = await inventory(`storage ${method} error`, false);
          assert.equal(held.state, "processing");
          assert.equal(held.claim, pausedClaim);
        }
        await checkHostRoom("absent_storage_error", MAX_MEDIA_BYTES);
        assert.equal(renders, 1);
        assert.equal(writes, 1);

        // Once storage accepts the conditional 0-byte fence tombstone, recovery
        // unblocks the recording and atomically blocks the delayed worker PUT.
        await reopen().recover();
        assert.equal(writes, 2);
        const tombstone = await f.media.head(replacement);
        assert.ok(tombstone);
        assert.equal(tombstone.size, 0);
        assert.equal(tombstone.customMetadata?.[RENDITION_FENCE_METADATA_KEY], pausedClaim);
        const delayedPut = absentPut;
        if (!delayedPut) assert.fail("expected captured absent PUT");
        assert.equal(
          await f.media.put(delayedPut.key, delayedPut.data, delayedPut.options),
          null,
        );
        assert.equal((await f.media.head(replacement))?.size, 0);
      }
      if (withdrawn) {
        await reopen().recover();
        assert.equal((await inventory("erased", false, false, false)).erasePending, false);
        await checkHostRoom("erased", 0);
        assert.equal(renders, 1);
        assert.equal(writes, 1);
        assert.deepEqual(mismatches, []);
        return;
      }
    } else if (beforeSave || stopped || fault === "stop after failure commit")
      await assert.rejects(f.service.process(id), /worker stopped/);
    else if (late || lost || fault === "rejected removal")
      await f.service.process(id).catch((error) => assert.match(error.message, /removal refused/));
    else await f.service.process(id);
    assert.ok(replacement && replacement !== old);

    const next = new CommunityMedia({ ...f.service.ports, repository });
    if (lost || delayed) {
      await inventory("after PUT", true);
      assert.deepEqual(mismatches, []);
    }
    async function check(stage: string, state: string) {
      const row = await repository.get(id);
      assert.equal(row.state, state);
      assert.equal(row.accountId, actor.accountId);
      assert.equal(row.claim, undefined);
      assert.equal(row.interruptedClaim, undefined);
      const expected = [
        row.sourceKey,
        row.renditionTrimmed ? undefined : row.renditionKey,
        absent ? replacement : undefined,
      ]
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
    if (stopped || beforeSave) {
      await inventory("stopped", true);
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
      await inventory("refused cleanup", true);
      await reopen().recover();
    }
    if (late || stopped || beforeSave || absent) {
      await check("requeue", "queued");
      await next.process(id);
    }
    const failed = await check("restart", "failed");
    assert.equal(failed.error, "media_account_inactive");
    if (absent || fault === "rejected removal") await checkHostRoom("confirmed", 0);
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
    if (lost || delayed || fault === "rejected removal") {
      assert.ok(rejected);
      const retained = await check("refused", "ready");
      assert.ok(!retained.renditionTrimmed);
      assert.ok(await f.media.head(replacement));
      f.setNow(f.now() + 86_400_000);
      await next.recover();
    }
    assert.ok((await check("trim", "ready")).renditionTrimmed);
    assert.deepEqual(f.effects(), [2, 1]);
    assert.equal(writes, absent ? 3 : stopped || beforeSave ? 2 : 1);
    assert.deepEqual(mismatches, []);
    if (late || stopped || beforeSave || absent) {
      assert.notEqual(posted.renditionKey, replacement);
      assert.equal(renders, 2);
      if (late) assert.equal(rejected, false, "expired worker wrote after cleanup");
      if (absent) {
        const delayedPut = absentPut;
        if (!delayedPut) assert.fail("expected captured absent PUT");
        assert.equal((await f.media.head(replacement))?.size, 0);
        assert.equal(
          await f.media.put(delayedPut.key, delayedPut.data, delayedPut.options),
          null,
        );
      }
    } else assert.equal(renders, 1);
  });
