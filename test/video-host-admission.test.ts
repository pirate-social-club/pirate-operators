import assert from "node:assert/strict";
import test from "node:test";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { MAX_MEDIA_BYTES } from "../packages/community-media/validation.ts";
import { CommunityMedia } from "../services/community-media.ts";
import { actor, fixture } from "./community-media-fixture.ts";
import { damagedVideo } from "./video-replacement-cleanup-fixture.ts";

const member = { accountId: "another-learner" };
const full = /^Error: media_capacity_full$/;

// Use a second request against the same database. Count even a source PUT
// that a later error might hide by deleting the object.
function arriving(f: Awaited<ReturnType<typeof fixture>>) {
  let writes = 0;
  const service = new CommunityMedia({
    ...f.ports,
    repository: new MediaRepository(f.db, f.song.communityId),
    bucket: new Proxy(f.media, {
      get(target, prop) {
        if (prop === "put") return (...args: Parameters<R2Bucket["put"]>) => {
          writes++;
          return target.put(...args);
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  return { service, writes: () => writes };
}

for (const short of [0, 1]) {
  test(`two ordinary uploads compete for room, ${short ? "one byte short" : "exact fit"}`, async (t) => {
    const f = await fixture(t);
    const next = arriving(f);
    const first = await f.reserve();
    const second = await next.service.reserve(member, f.intent);
    // Both conversions, the second source and the owner's upload and copy.
    const fit = 4 * MAX_MEDIA_BYTES + f.source.length;
    let free = fit + f.source.length - short;
    f.service.ports.room = async () => free;
    let sampledOnce = false;
    next.service.ports.room = async () => {
      if (sampledOnce) return free;
      sampledOnce = true;
      const sampled = free;
      await f.service.upload(first.id, actor, f.source);
      assert.equal((await f.repository.get(first.id)).state, "queued");
      free -= f.source.length;
      return sampled;
    };
    const upload = () => next.service.upload(second.id, member, f.source);
    if (short) {
      await assert.rejects(upload(), full);
      assert.equal(next.writes(), 0);
      assert.equal((await f.repository.get(second.id)).state, "uploading");
      free++;
    }
    await upload();
    assert.equal(next.writes(), 1);
    assert.equal((await f.repository.get(second.id)).state, "queued");
  });
}

test("a stale reservation cannot switch to fixed quota if the host stops answering", async (t) => {
  const f = await fixture(t);
  const first = await f.reserve();
  const next = arriving(f);
  let available = true;
  next.service.ports.room = async () => {
    if (!available) return undefined;
    available = false;
    await f.service.upload(first.id, actor, f.source);
    return 4 * MAX_MEDIA_BYTES + f.source.length;
  };
  await assert.rejects(next.service.reserve(member, f.intent), full);
  next.service.ports.room = async () => 4 * MAX_MEDIA_BYTES + f.source.length;
  assert.equal((await next.service.reserve(member, f.intent)).state, "uploading");
});

test("a withdrawn replacement lands during the next upload's room reading", async (t) => {
  const f = await damagedVideo(t);
  const next = arriving(f);
  const incoming = await next.service.reserve(member, f.intent);
  const upload = () => next.service.upload(incoming.id, member, f.source);
  const started = Promise.withResolvers<string>(), resume = Promise.withResolvers<void>();
  let held = "";
  f.ports.bucket = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
        started.resolve(args[0]);
        await resume.promise;
        return target.put(...args);
      };
      if (prop === "delete") return async (keys: string | string[]) => {
        if ([keys].flat().includes(held)) throw Error("removal refused");
        await target.delete(keys);
      };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const worker = f.service.process(f.id);
  try {
    const key = await Promise.race([started.promise, worker]);
    assert.ok(key);
    held = key;
    await f.service.withdraw(f.id, actor);
    assert.equal(await f.media.head(held), null);
    const fit = 3 * MAX_MEDIA_BYTES + f.source.length;
    let free = fit + f.source.length - 1;
    let sampledOnce = false;
    next.service.ports.room = async () => {
      if (sampledOnce) return free;
      sampledOnce = true;
      const sampled = free;
      resume.resolve();
      await worker;
      const row = await f.repository.get(f.id);
      assert.equal(row.renditionKey, held);
      assert.equal(row.claim, undefined);
      const copy = await f.media.head(held);
      assert.ok(copy);
      free -= copy.size;
      assert.equal(free, fit - 1);
      return sampled;
    };
    await assert.rejects(upload(), full);
    assert.equal(next.writes(), 0);
    assert.equal((await f.repository.get(incoming.id)).state, "uploading");
    await next.service.recover();
    assert.equal(await f.media.head(held), null);
    free = fit;
    await upload();
    assert.equal(next.writes(), 1);
    assert.equal((await f.repository.get(incoming.id)).state, "queued");
    assert.deepEqual(f.effects(), [0, 0]);
  } finally {
    resume.resolve();
    await worker;
  }
});
