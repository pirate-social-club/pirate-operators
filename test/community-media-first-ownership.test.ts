import assert from "node:assert/strict";
import test from "node:test";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { MAX_MEDIA_BYTES, sha256 } from "../packages/community-media/validation.ts";
import { CommunityMedia } from "../services/community-media.ts";
import { actor, fixture } from "./community-media-fixture.ts";

const member = { accountId: "other-member" };
const full = /^Error: media_capacity_full$/;
type Fixture = Awaited<ReturnType<typeof fixture>>;

function reopen(f: Fixture) {
  return new CommunityMedia({
    ...f.ports,
    repository: new MediaRepository(f.db, f.song.communityId),
  });
}

async function fixed(f: Fixture, held: number) {
  const fit = held + f.source.length;
  const admits = (bytesPerCommunity: number) =>
    f.repository.hasSpace(f.source.length, { bytesPerCommunity });
  assert.equal(await admits(fit - 1), false);
  assert.equal(await admits(fit), true);
}

test("withdrawal while rendering fences the first output before dispatch", async (t) => {
  const f = await fixture(t);
  const { id } = await f.reserve();
  await f.service.upload(id, actor, f.source);
  const render = f.ports.processor!.render;
  let renders = 0, writes = 0;
  f.ports.processor!.render = async (...args) => {
    renders++;
    await reopen(f).withdraw(id, actor);
    return render(...args);
  };
  f.ports.bucket = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "put") return (...args: Parameters<R2Bucket["put"]>) => {
        writes++;
        return target.put(...args);
      };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await f.service.process(id);
  assert.deepEqual([renders, writes], [1, 0]);
  assert.equal((await f.repository.get(id)).state, "withdrawn");
  assert.equal((await f.media.list({ prefix: f.service.prefix(id) })).objects.length, 0);
  await fixed(f, 0);
});

for (const kind of ["source", "conversion"] as const)
  for (const order of ["admission before delivery", "delivery during reading"] as const)
    test(`withdrawn first ${kind} stays charged through ${order} and refused deletion`, async (t) => {
      const f = await fixture(t);
      const { id } = await f.reserve();
      const next = reopen(f);
      const incoming = await next.reserve(member, f.intent);
      const source = kind === "source";
      const bytes = source ? f.source : f.source.slice(0, -5);
      if (!source) {
        await f.service.upload(id, actor, f.source);
        const render = f.ports.processor!.render;
        f.ports.processor!.render = async (...args) => {
          const { facts } = await render(...args);
          return { bytes, facts: { ...facts, bytes: bytes.length, sha256: await sha256(bytes) } };
        };
      }
      const started = Promise.withResolvers<string>(), resume = Promise.withResolvers<void>();
      let blocked = "", refused = 0, writes = 0;
      f.ports.bucket = new Proxy(f.media, {
        get(target, prop) {
          if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
            started.resolve(args[0]);
            await resume.promise;
            return target.put(...args);
          };
          if (prop === "delete") return async (keys: string | string[]) => {
            if ([keys].flat().includes(blocked)) {
              refused++;
              throw Error("removal refused");
            }
            await target.delete(keys);
          };
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      next.ports.bucket = new Proxy(f.media, {
        get(target, prop) {
          if (prop === "put") return (...args: Parameters<R2Bucket["put"]>) => {
            writes++;
            return target.put(...args);
          };
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const worker = source
        ? assert.rejects(f.service.upload(id, actor, f.source), /media_state_changed/)
        : f.service.process(id);
      try {
        const key = await Promise.race([started.promise, worker]);
        assert.ok(key);
        blocked = key;
        const working = await f.repository.get(id);
        assert.ok(working.claim && working.leaseUntil);
        await fixed(f, bytes.length + (source ? 0 : f.source.length));
        f.setNow(working.leaseUntil);
        await reopen(f).recover();
        assert.equal((await f.repository.get(id)).claim, working.claim);
        await reopen(f).withdraw(id, actor);
        await reopen(f).recover();
        assert.equal((await f.media.list({ prefix: f.service.prefix(id) })).objects.length, 0);
        assert.equal((await f.repository.get(id)).erasePending, true);
        await fixed(f, bytes.length);

        const fit = 3 * MAX_MEDIA_BYTES + f.source.length;
        let free = fit + bytes.length - 1;
        const deliver = async () => {
          resume.resolve();
          await worker;
          const row = await f.repository.get(id);
          assert.equal(row.state, "withdrawn");
          assert.equal(row.claim, undefined);
          assert.equal(source ? row.sourceKey : row.renditionKey, key);
          assert.ok(refused > 0);
          assert.equal((await f.media.head(key))?.size, bytes.length);
          await fixed(f, bytes.length);
          free -= bytes.length;
        };
        let sampled = false;
        next.ports.room = async () => {
          const reading = free;
          if (!sampled && order === "delivery during reading") {
            sampled = true;
            await deliver();
          }
          return reading;
        };
        const upload = () => next.upload(incoming.id, member, f.source);
        await assert.rejects(upload(), full);
        assert.equal(writes, 0);
        if (order === "admission before delivery") await deliver();
        assert.equal(free, fit - 1);
        assert.equal((await f.repository.get(incoming.id)).state, "uploading");
        blocked = "";
        await reopen(f).recover();
        assert.equal(await f.media.head(key), null);
        await fixed(f, 0);
        free = fit;
        await upload();
        assert.equal(writes, 1);
      } finally {
        resume.resolve();
        await worker;
      }
    });

test("a refused source cleanup after identity loss blocks a second PUT until recovery", async (t) => {
  const f = await fixture(t);
  const { id } = await f.reserve();
  const other = reopen(f);
  const incoming = await other.reserve(member, f.intent);
  let key = "", refused = 0;
  f.ports.bucket = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
        key = args[0];
        const result = await target.put(...args);
        f.ports.active = async () => false;
        return result;
      };
      if (prop === "delete") return async () => {
        refused++;
        throw Error("removal refused");
      };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await assert.rejects(f.service.upload(id, actor, f.source), /media_account_inactive/);
  assert.equal(refused, 1);
  assert.ok(await f.media.head(key));
  await fixed(f, f.source.length);
  other.ports.quota = { ...f.ports.quota, bytesPerCommunity: 2 * f.source.length - 1 };
  await assert.rejects(other.upload(incoming.id, member, f.source), full);
  await assert.rejects(other.upload(id, actor, f.source), /media_upload_busy/);
  await other.recover();
  assert.equal(await f.media.head(key), null);
  await fixed(f, 0);
  assert.equal((await other.upload(id, actor, f.source)).state, "queued");
});

for (const kind of ["source", "conversion"])
  test(`an unanswered first ${kind} survives expiry until the exact key arrives`, async (t) => {
    const f = await fixture(t);
    const { id } = await f.reserve();
    const source = kind === "source";
    if (!source) await f.service.upload(id, actor, f.source);
    let key = "";
    f.ports.bucket = new Proxy(f.media, {
      get(target, prop) {
        if (prop === "put") return async (name: string) => {
          key = name;
          throw Error("reply lost");
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    if (source) await assert.rejects(f.service.upload(id, actor, f.source), /reply lost/);
    else await f.service.process(id);
    assert.ok(key);
    const pending = await f.repository.get(id);
    assert.ok(pending.claim && pending.leaseUntil);
    f.setNow(pending.leaseUntil);
    const next = reopen(f);
    next.ports.bucket = f.media;
    await next.recover();
    assert.equal((await f.repository.get(id)).claim, pending.claim);
    await fixed(f, (source ? 1 : 2) * f.source.length);
    await f.media.put(key, f.source);
    await next.recover();
    assert.equal(await f.media.head(key), null);
    assert.equal((await f.repository.get(id)).state, source ? "uploading" : "queued");
    await fixed(f, source ? 0 : f.source.length);
  });
