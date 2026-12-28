import assert from "node:assert/strict";
import test from "node:test";
import { MediaRepository } from "../packages/community-media/repository.ts";
import {
  MAX_ATTEMPTS,
  MAX_INTERRUPTIONS,
  MAX_MEDIA_BYTES,
} from "../packages/community-media/validation.ts";
import { CommunityMedia } from "../services/community-media.ts";
import {
  RENDITION_FENCE_METADATA_KEY,
  renditionKeyForClaim,
} from "../services/community-media-jobs.ts";
import { actor, fixture } from "./community-media-fixture.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;

function reopen(f: Fixture, bucket: R2Bucket = f.media) {
  const repository = new MediaRepository(f.db, f.song.communityId);
  return {
    repository,
    service: new CommunityMedia({ ...f.ports, repository, bucket }),
  };
}

// Commit the pre-PUT output-facts reservation and stop the worker before
// bucket.put runs, preventing in-process reconciliation from masking a crash.
async function crashAfterOutputFacts(f: Fixture, id: string) {
  const { repository, service } = reopen(f);
  const save = repository.save.bind(repository);
  let putCalls = 0;
  service.ports.bucket = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "put") {
        return (...args: Parameters<R2Bucket["put"]>) => {
          putCalls++;
          return target.put(...args);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  repository.save = async (before, changes, fence) => {
    const saved = await save(before, changes, fence);
    if (
      before.state === "processing" &&
      changes.rendition !== undefined &&
      changes.renditionKey === undefined
    ) {
      repository.get = async () => {
        throw Error("worker crashed before rendition PUT");
      };
      throw Error("worker crashed before rendition PUT");
    }
    return saved;
  };
  await assert.rejects(service.process(id), /worker crashed before rendition PUT/);
  assert.equal(putCalls, 0);
  const stuck = await f.repository.get(id);
  assert.equal(stuck.state, "processing");
  assert.ok(stuck.claim && stuck.leaseUntil !== undefined && stuck.rendition);
  assert.equal(stuck.renditionKey, undefined);
  const reservedKey = renditionKeyForClaim(f.service, id, stuck.claim);
  assert.equal(await f.media.head(reservedKey), null);
  return { stuck, reservedKey };
}

test("five crashes between saving output facts and PUT recover after lease expiry without exhausting member places", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  const ids: string[] = [];
  const reservedKeys: Array<{ id: string; claim: string; key: string; leaseUntil: number }> = [];
  for (let i = 1; i <= 5; i++) {
    const item = await f.reserve({
      requestId: `crash_slot_${String(i).padStart(4, "0")}`,
      purpose: "public-feed",
      publicConsent: true,
    });
    await f.service.upload(item.id, actor, f.source);
    const { stuck, reservedKey } = await crashAfterOutputFacts(f, item.id);
    ids.push(item.id);
    reservedKeys.push({
      id: item.id,
      claim: stuck.claim!,
      key: reservedKey,
      leaseUntil: stuck.leaseUntil!,
    });
  }

  // Quota is not relaxed while all five leases remain active.
  await assert.rejects(
    f.reserve({ requestId: "sixth_while_active" }),
    /media_capacity_full_unfinished/,
  );

  // Active leases are never fenced before leaseUntil.
  f.setNow(Math.min(...reservedKeys.map((entry) => entry.leaseUntil)) - 1);
  await reopen(f).service.recover();
  for (const entry of reservedKeys) {
    const current = await f.repository.get(entry.id);
    assert.equal(current.state, "processing");
    assert.equal(current.claim, entry.claim);
    assert.equal(await f.media.head(entry.key), null);
  }

  // Once leases expire, recovery places 0-byte conditional tombstones and requeues all five.
  f.setNow(Math.max(...reservedKeys.map((entry) => entry.leaseUntil)));
  const woken: string[] = [];
  const recovery = reopen(f);
  recovery.service.ports.enqueue = async (id) => {
    woken.push(id);
  };
  await recovery.service.recover();
  assert.deepEqual([...woken].sort(), [...ids].sort());

  for (const entry of reservedKeys) {
    const queued = await f.repository.get(entry.id);
    assert.equal(queued.state, "queued");
    assert.equal(queued.claim, undefined);
    assert.equal(queued.interruptedClaim, undefined);
    assert.equal(queued.rendition, undefined);
    assert.equal(queued.renditionKey, undefined);
    assert.equal(queued.attempts, 0);
    assert.equal(queued.interruptions, 1);
    const tombstone = await f.media.head(entry.key);
    assert.ok(tombstone);
    assert.equal(tombstone.size, 0);
    assert.equal(tombstone.customMetadata?.[RENDITION_FENCE_METADATA_KEY], entry.claim);
  }

  // Re-processing completes every recording and immediately frees the member's places.
  for (const entry of reservedKeys) {
    await reopen(f).service.process(entry.id);
    const ready = await f.repository.get(entry.id);
    assert.equal(ready.state, "ready");
    assert.ok(ready.renditionKey && ready.renditionKey !== entry.key);
    assert.equal((await f.http(`/api/media/${entry.id}/playback`, actor))?.status, 200);
  }

  const usedBytes = 5 * 2 * f.source.byteLength;
  assert.equal(
    await f.repository.hasSpace(f.source.byteLength, {
      bytesPerCommunity: usedBytes + f.source.byteLength,
    }),
    true,
  );
  assert.equal(
    await f.repository.hasSpace(f.source.byteLength, {
      bytesPerCommunity: usedBytes + f.source.byteLength - 1,
    }),
    false,
  );

  assert.equal(
    (
      await f.reserve({
        requestId: "sixth_after_recovery",
        purpose: "public-feed",
        publicConsent: true,
      })
    ).state,
    "uploading",
  );
});

test("fenced reservation blocks a late cross-worker PUT and preserves the 0-byte tombstone across withdrawal", async (t) => {
  const f = await fixture(t);
  const item = await f.reserve({ requestId: "late_put_race_01" });
  await f.service.upload(item.id, actor, f.source);

  let captured:
    | {
        key: string;
        bytes: Uint8Array<ArrayBuffer>;
        options: R2PutOptions & { onlyIf: R2Conditional };
      }
    | undefined;
  let putAttempts = 0;
  const worker1 = reopen(
    f,
    new Proxy(f.media, {
      get(target, prop) {
        if (prop === "put") {
          return async (...args: Parameters<R2Bucket["put"]>) => {
            putAttempts++;
            captured = {
              key: args[0],
              bytes: new Uint8Array(args[1] as Uint8Array),
              options: args[2] as R2PutOptions & { onlyIf: R2Conditional },
            };
            throw Error("network stall before storage saw PUT");
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  );

  await worker1.service.process(item.id);
  // Worker never repeats a possibly committed PUT on ambiguous error.
  assert.equal(putAttempts, 1);
  const delayedPut = captured;
  if (!delayedPut) assert.fail("expected worker PUT attempt");

  const stuck = await f.repository.get(item.id);
  assert.equal(stuck.state, "processing");
  assert.ok(stuck.claim && stuck.leaseUntil !== undefined);
  assert.equal(renditionKeyForClaim(f.service, item.id, stuck.claim), delayedPut.key);

  // An independent sweeper fences the expired claim with a 0-byte tombstone and requeues.
  f.setNow(stuck.leaseUntil);
  await reopen(f).service.recover();
  assert.equal((await f.repository.get(item.id)).state, "queued");

  // Delivering Worker 1's exact delayed conditional PUT now fails atomically.
  const lateResult = await f.media.put(delayedPut.key, delayedPut.bytes, delayedPut.options);
  assert.equal(lateResult, null);
  const tombstone = await f.media.head(delayedPut.key);
  assert.ok(tombstone);
  assert.equal(tombstone.size, 0);
  assert.equal(tombstone.customMetadata?.[RENDITION_FENCE_METADATA_KEY], stuck.claim);

  // Worker 2 converts cleanly under a fresh claim; withdrawal deletes real media
  // while keeping the 0-byte fence tombstone and D1 row tombstone intact.
  await reopen(f).service.process(item.id);
  const ready = await f.repository.get(item.id);
  assert.equal(ready.state, "ready");
  assert.ok(ready.renditionKey && ready.renditionKey !== delayedPut.key);

  await reopen(f).service.withdraw(item.id, actor);
  const afterWithdraw = await f.repository.get(item.id);
  assert.equal(afterWithdraw.state, "withdrawn");
  assert.equal(afterWithdraw.erasePending, false);
  assert.equal(afterWithdraw.sourceKey, undefined);
  assert.equal(afterWithdraw.renditionKey, undefined);
  assert.equal(await f.media.head(ready.sourceKey!), null);
  assert.equal(await f.media.head(ready.renditionKey), null);

  // Even a subsequent sweep with list() omitting customMetadata retains the 0-byte fence tombstone.
  const listWithoutMetadata = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          const page = await target.list(options);
          return {
            ...page,
            objects: page.objects.map(
              (object) =>
                new Proxy(object, {
                  get(obj, key) {
                    if (key === "customMetadata") return undefined;
                    const value = Reflect.get(obj, key);
                    return typeof value === "function" ? value.bind(obj) : value;
                  },
                }),
            ),
          };
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await reopen(f, listWithoutMetadata).service.recover();
  const retained = await f.media.head(delayedPut.key);
  assert.ok(retained);
  assert.equal(retained.size, 0);
  assert.equal(retained.customMetadata?.[RENDITION_FENCE_METADATA_KEY], stuck.claim);
  assert.equal(
    await f.media.put(delayedPut.key, delayedPut.bytes, delayedPut.options),
    null,
  );
  assert.equal(
    await f.repository.hasSpace(f.source.byteLength, { bytesPerCommunity: f.source.byteLength }),
    true,
  );
});

test("unreadable storage preserves reservation and a lost-reply committed PUT is cleaned instead of fenced", async (t) => {
  const f = await fixture(t);
  const item = await f.reserve({ requestId: "lost_reply_unreadable" });
  await f.service.upload(item.id, actor, f.source);

  let putAttempts = 0;
  let unreadable = false;
  const flaky = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "put") {
        return async (...args: Parameters<R2Bucket["put"]>) => {
          putAttempts++;
          if (unreadable) throw Error("storage unavailable");
          await target.put(...args);
          unreadable = true;
          throw Error("lost PUT reply");
        };
      }
      if (prop === "get") {
        return async (...args: Parameters<R2Bucket["get"]>) => {
          if (unreadable) throw Error("storage unreadable");
          return target.get(...args);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  await reopen(f, flaky).service.process(item.id);
  assert.equal(putAttempts, 1);

  const stuck = await f.repository.get(item.id);
  assert.equal(stuck.state, "processing");
  assert.ok(stuck.claim && stuck.leaseUntil !== undefined && stuck.rendition);
  const committedKey = renditionKeyForClaim(f.service, item.id, stuck.claim);
  assert.ok(await f.media.head(committedKey));

  // While storage is unreadable after lease expiry, recovery must keep claim and quota charged.
  f.setNow(stuck.leaseUntil);
  await reopen(f, flaky).service.recover();
  const stillStuck = await f.repository.get(item.id);
  assert.equal(stillStuck.state, "processing");
  assert.equal(stillStuck.claim, stuck.claim);
  assert.equal(stillStuck.renditionKey, undefined);
  const chargedBytes = f.source.byteLength + stuck.rendition.bytes;
  assert.equal(
    await f.repository.hasSpace(f.source.byteLength, {
      bytesPerCommunity: chargedBytes + f.source.byteLength - 1,
    }),
    false,
  );

  // Once storage recovers, recovery sees the intact committed copy, deletes it cleanly, and requeues.
  unreadable = false;
  await reopen(f).service.recover();
  const queued = await f.repository.get(item.id);
  assert.equal(queued.state, "queued");
  assert.equal(queued.claim, undefined);
  assert.equal(queued.rendition, undefined);
  assert.equal(await f.media.head(committedKey), null);
});

test("withdrawal during an active post-crash lease waits for expiry, then fences and finishes erasure", async (t) => {
  const f = await fixture(t);
  f.ports.quota.perAccount = 1;
  const item = await f.reserve({ requestId: "withdraw_crashed_01" });
  await f.service.upload(item.id, actor, f.source);
  const { stuck, reservedKey } = await crashAfterOutputFacts(f, item.id);

  // Withdraw while the lease is still active: source is removed, active lease is not fenced yet.
  f.setNow(stuck.leaseUntil! - 1);
  await reopen(f).service.withdraw(item.id, actor);
  const pending = await f.repository.get(item.id);
  assert.equal(pending.state, "withdrawn");
  assert.equal(pending.erasePending, true);
  assert.equal(pending.claim, stuck.claim);
  assert.equal(pending.sourceKey, undefined);
  assert.equal(await f.media.head(reservedKey), null);

  // Member place and host room remain reserved while erasePending is true.
  await assert.rejects(
    f.reserve({ requestId: "blocked_until_erased" }),
    /media_capacity_full_unfinished/,
  );
  const roomCheck = reopen(f).service;
  const roomWithReserved = 4 * MAX_MEDIA_BYTES + stuck.rendition!.bytes;
  roomCheck.ports.room = async () => roomWithReserved - 1;
  await assert.rejects(
    roomCheck.reserve(
      { accountId: "another-learner" },
      { ...f.intent, requestId: "room_blocked_01", bytes: MAX_MEDIA_BYTES },
    ),
    /media_capacity_full/,
  );

  // After lease expiry, unreadable storage still blocks clearing erasePending.
  f.setNow(stuck.leaseUntil!);
  const failingPut = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "put") {
        return async () => {
          throw Error("fence storage unavailable");
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await reopen(f, failingPut).service.recover();
  assert.equal((await f.repository.get(item.id)).erasePending, true);

  // Once storage accepts the 0-byte fence tombstone, erasure completes and frees quota, host room, and place.
  await reopen(f).service.recover();
  const erased = await f.repository.get(item.id);
  assert.equal(erased.state, "withdrawn");
  assert.equal(erased.erasePending, false);
  assert.equal(erased.claim, undefined);
  assert.equal(erased.rendition, undefined);
  const tombstone = await f.media.head(reservedKey);
  assert.ok(tombstone);
  assert.equal(tombstone.size, 0);
  assert.equal(tombstone.customMetadata?.[RENDITION_FENCE_METADATA_KEY], stuck.claim);

  const roomAfter = reopen(f).service;
  roomAfter.ports.room = async () => 4 * MAX_MEDIA_BYTES;
  assert.equal(
    (
      await roomAfter.reserve(
        { accountId: "another-learner" },
        { ...f.intent, requestId: "room_freed_0001", bytes: MAX_MEDIA_BYTES },
      )
    ).state,
    "uploading",
  );
  assert.equal(
    (await f.reserve({ requestId: "allowed_after_erasure" })).state,
    "uploading",
  );
});

test("sweeper crash after writing the fence tombstone and concurrent sweeps recover idempotently", async (t) => {
  const f = await fixture(t);
  const item = await f.reserve({ requestId: "sweeper_race_0001" });
  await f.service.upload(item.id, actor, f.source);
  const { stuck, reservedKey } = await crashAfterOutputFacts(f, item.id);
  f.setNow(stuck.leaseUntil!);

  // First sweeper writes the 0-byte tombstone in R2, then fails before saving D1.
  const partial = reopen(f);
  partial.repository.save = async () => {
    throw Error("sweeper lost D1 connection");
  };
  await assert.rejects(partial.service.recover(), /sweeper lost D1 connection/);
  const tombstone = await f.media.head(reservedKey);
  assert.ok(tombstone && tombstone.size === 0);
  assert.equal((await f.repository.get(item.id)).state, "processing");

  // Two concurrent sweepers observe the existing tombstone; CAS lets exactly one commit.
  await Promise.all([reopen(f).service.recover(), reopen(f).service.recover()]);
  const queued = await f.repository.get(item.id);
  assert.equal(queued.state, "queued");
  assert.equal(queued.claim, undefined);
  assert.equal(queued.interruptions, 1);
  assert.equal(queued.attempts, 0);
  assert.equal((await f.media.head(reservedKey))?.size, 0);
});

test("in-process active PUT is not fenced past leaseUntil and repeated pre-PUT crashes terminate at attempt limit", async (t) => {
  const f = await fixture(t);
  const inFlight = await f.reserve({ requestId: "in_flight_put_001" });
  await f.service.upload(inFlight.id, actor, f.source);
  const started = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  f.ports.bucket = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "put") {
        return async (...args: Parameters<R2Bucket["put"]>) => {
          started.resolve(args[0]);
          await resume.promise;
          return target.put(...args);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const activeWorker = f.service.process(inFlight.id);
  let liveKey = "";
  try {
    const key = await Promise.race([started.promise, activeWorker]);
    if (typeof key !== "string") assert.fail("expected rendition key");
    liveKey = key;
    const current = await f.repository.get(inFlight.id);
    f.setNow(current.leaseUntil!);
    // Same-process sweep must respect writingRendition(claim) and not fence the live PUT.
    await reopen(f).service.recover();
    assert.equal(await f.media.head(liveKey), null);
    assert.equal((await f.repository.get(inFlight.id)).state, "processing");
  } finally {
    resume.resolve();
    await activeWorker;
  }
  // The live PUT landed intact (not fenced) and lease expiry reconciled cleanly without a tombstone.
  const afterLive = await f.repository.get(inFlight.id);
  assert.equal(afterLive.state, "failed");
  assert.equal(afterLive.error, "media_processing_lease_expired");
  assert.equal(afterLive.renditionKey, liveKey);
  assert.equal((await f.media.head(liveKey))?.size, f.source.byteLength);
  f.ports.bucket = f.media;

  // Repeated pre-PUT crashes still terminate after MAX_INTERRUPTIONS + MAX_ATTEMPTS.
  const doomed = await f.reserve({ requestId: "bounded_crashes_1" });
  await f.service.upload(doomed.id, actor, f.source);
  const fencedKeys: string[] = [];
  for (let round = 0; round < MAX_INTERRUPTIONS + MAX_ATTEMPTS; round++) {
    const { stuck, reservedKey } = await crashAfterOutputFacts(f, doomed.id);
    fencedKeys.push(reservedKey);
    f.setNow(stuck.leaseUntil!);
    await reopen(f).service.recover();
  }
  const failed = await f.repository.get(doomed.id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "media_worker_interrupted");
  assert.equal(failed.claim, undefined);
  assert.equal(failed.rendition, undefined);
  assert.ok(failed.failedAt !== undefined);
  for (const key of fencedKeys) {
    assert.equal((await f.media.head(key))?.size, 0);
  }
});
