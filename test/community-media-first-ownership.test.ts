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

/** The bucket with some calls replaced. */
const changed = (bucket: R2Bucket, change: Partial<R2Bucket>) =>
  new Proxy(bucket, {
    get(target, prop) {
      const value = Reflect.get(change, prop) ?? Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
const refused = async () => { throw Error("storage is away"); };

for (const kind of ["source", "conversion"])
  for (const arrival of ["before", "after"])
    test(`an unanswered first ${kind} stays charged until storage answers, and its PUT arrives ${arrival} the sweep`, async (t) => {
      const f = await fixture(t);
      const { id } = await f.reserve();
      const source = kind === "source";
      if (!source) await f.service.upload(id, actor, f.source);
      const sent: Parameters<R2Bucket["put"]>[] = [];
      f.ports.bucket = changed(f.media, {
        put: async (...args: Parameters<R2Bucket["put"]>) => {
          sent.push(args);
          throw Error("reply lost");
        },
      });
      if (source) await assert.rejects(f.service.upload(id, actor, f.source), /reply lost/);
      else await f.service.process(id);
      assert.equal(sent.length, 1);
      const late = sent[0]!, key = late[0];
      const pending = await f.repository.get(id);
      assert.ok(pending.claim && pending.leaseUntil);
      f.setNow(pending.leaseUntil);
      const next = reopen(f);
      for (const fault of [{ get: refused }, { put: refused }]) {
        next.ports.bucket = changed(f.media, fault);
        await next.recover();
        assert.equal((await f.repository.get(id)).claim, pending.claim);
        await fixed(f, (source ? 1 : 2) * f.source.length);
      }
      next.ports.bucket = f.media;
      if (arrival === "before") assert.ok(await f.media.put(...late));
      await next.recover();
      if (arrival === "after") {
        assert.equal(await f.media.put(...late), null);
        assert.equal((await f.media.head(key))?.size, 0);
      } else assert.equal(await f.media.head(key), null);
      const settled = await f.repository.get(id);
      assert.equal(settled.state, source ? "uploading" : "queued");
      assert.equal(settled.claim, undefined);
      await fixed(f, source ? 0 : f.source.length);
    });

// Ways an upload that stops between its place and its file can go wrong:
// 1. No file ever comes, and the place and the bytes are held for good.
// 2. The PUT arrives after the sweep gave up on it, and leaves bytes nobody counts.
// 3. The refused PUT is taken for a stored one, and the empty fence is sealed.
// 4. Storage does not answer, and the place is given back too early.
// 5. A slow upload that is still running here loses its key to the sweep.

/** The place is taken and saved, and then the process stops before the PUT. */
async function stopBeforePut(f: Fixture, id: string) {
  const service = reopen(f), { repository } = service.ports;
  const takePlace = repository.takePlace.bind(repository);
  repository.takePlace = async (...args) => {
    await takePlace(...args);
    throw Error("process stopped");
  };
  await assert.rejects(service.upload(id, actor, f.source), /process stopped/);
  const row = await f.repository.get(id);
  assert.equal(row.state, "receiving");
  assert.ok(row.claim && row.leaseUntil);
  return { ...row, leaseUntil: row.leaseUntil, key: `${f.service.prefix(id)}source/${row.claim}` };
}

for (const end of ["lease", "upload hour"])
  test(`five uploads that stopped before their PUT give back every place after the ${end}`, async (t) => {
    const f = await fixture(t);
    f.allowPublic();
    const reserve = (requestId: string) =>
      f.reserve({ requestId, purpose: "public-feed", publicConsent: true });
    const rows: Awaited<ReturnType<typeof stopBeforePut>>[] = [];
    for (let n = 0; n < 5; n++)
      rows.push(await stopBeforePut(f, (await reserve(`stopped_upload_${n}`)).id));
    const { leaseUntil, uploadExpiresAt } = rows[0]!;
    f.setNow(leaseUntil - 1);
    await reopen(f).recover();
    for (const { id, claim, key } of rows) {
      assert.equal((await f.repository.get(id)).claim, claim);
      assert.equal(await f.media.head(key), null);
    }
    await fixed(f, 5 * f.source.length);
    await assert.rejects(reserve("sixth_upload"), /media_capacity_full_unfinished/);

    const expired = end === "upload hour";
    f.setNow(expired ? uploadExpiresAt : leaseUntil);
    await Promise.all([reopen(f).recover(), reopen(f).recover()]);
    await fixed(f, 0);
    for (const { id, key } of rows) {
      const row = await f.repository.get(id);
      assert.equal(row.state, expired ? "expired" : "uploading");
      assert.equal(row.claim, undefined);
      assert.ok(!row.erasePending);
      assert.equal((await f.media.head(key))?.size, 0);
      if (expired) continue;
      assert.equal((await reopen(f).upload(id, actor, f.source)).state, "queued");
      await reopen(f).process(id);
      assert.equal((await f.repository.get(id)).state, "ready");
    }
    assert.equal((await reserve("sixth_upload")).state, "uploading");
  });

for (const sweep of ["stopped before saving", "finished", "finished a withdrawal"])
  test(`a source PUT refused by the fence is never sealed, sweep ${sweep}`, async (t) => {
    const f = await fixture(t);
    const { id } = await f.reserve();
    const service = reopen(f), { repository } = service.ports;
    const takePlace = repository.takePlace.bind(repository);
    const withdrawn = sweep === "finished a withdrawal";
    let key = "";
    repository.takePlace = async (...args) => {
      const row = await takePlace(...args);
      key = `${f.service.prefix(id)}source/${row.claim}`;
      // The reply is slow. A sweep comes first, once the lease is over.
      if (withdrawn) await reopen(f).withdraw(id, actor);
      f.setNow(row.leaseUntil!);
      const sweeper = reopen(f);
      if (sweep === "stopped before saving") {
        sweeper.ports.repository.save = async () => { throw Error("sweep stopped"); };
        await assert.rejects(sweeper.recover(), /sweep stopped/);
        assert.deepEqual(await f.repository.get(id), row);
      } else await sweeper.recover();
      assert.equal((await f.media.head(key))?.size, 0);
      return row;
    };
    await assert.rejects(service.upload(id, actor, f.source), /media_service_unavailable/);
    const row = await f.repository.get(id);
    assert.equal(row.state, withdrawn ? "withdrawn" : "uploading");
    assert.equal(row.sourceKey, undefined);
    assert.equal(row.claim, undefined);
    await fixed(f, 0);
    if (!withdrawn) {
      assert.equal((await reopen(f).upload(id, actor, f.source)).state, "queued");
      await reopen(f).process(id);
      const ready = await f.repository.get(id);
      assert.equal(ready.state, "ready");
      assert.notEqual(ready.sourceKey, key);
      await reopen(f).withdraw(id, actor);
    }
    // Removal takes the recording but keeps the fence, also in later sweeps.
    await reopen(f).recover();
    const { objects } = await f.media.list({ prefix: f.service.prefix(id) });
    assert.deepEqual(objects.map((o) => [o.key, o.size]), [[key, 0]]);
    await fixed(f, 0);
  });

test("a withdrawn upload without a file is charged until its fence is confirmed", async (t) => {
  const f = await fixture(t);
  f.ports.quota.perAccount = 1;
  const { id } = await f.reserve();
  const { claim, key, leaseUntil } = await stopBeforePut(f, id);
  await reopen(f).withdraw(id, actor);
  assert.equal(await f.media.head(key), null);
  f.setNow(leaseUntil);
  const next = reopen(f);
  const lost = async (...args: Parameters<R2Bucket["put"]>) => {
    await f.media.put(...args);
    throw Error("fence reply lost");
  };
  for (const fault of [{ get: refused }, { put: refused }, { put: lost }]) {
    next.ports.bucket = changed(f.media, fault);
    await next.recover();
    const held = await f.repository.get(id);
    assert.equal(held.erasePending, true);
    assert.equal(held.claim, claim);
    await fixed(f, f.source.length);
    await assert.rejects(f.reserve({ requestId: "after_withdrawal" }), /media_capacity_full_unfinished/);
  }
  next.ports.bucket = f.media;
  await next.recover();
  const erased = await f.repository.get(id);
  assert.equal(erased.erasePending, false);
  assert.equal(erased.claim, undefined);
  assert.equal((await f.media.head(key))?.size, 0);
  await fixed(f, 0);
  assert.equal((await f.reserve({ requestId: "after_withdrawal" })).state, "uploading");
});

test("a source PUT that is still running here after its lease is sealed", async (t) => {
  const f = await fixture(t);
  const { id } = await f.reserve();
  const started = Promise.withResolvers<string>(), resume = Promise.withResolvers<void>();
  f.ports.bucket = changed(f.media, {
    put: async (...args: Parameters<R2Bucket["put"]>) => {
      started.resolve(args[0]);
      await resume.promise;
      return f.media.put(...args);
    },
  });
  const upload = f.service.upload(id, actor, f.source);
  try {
    const key = await Promise.race([started.promise, upload.then(() => "")]);
    assert.ok(key);
    f.setNow((await f.repository.get(id)).leaseUntil!);
    const next = reopen(f);
    next.ports.bucket = f.media;
    await next.recover();
    assert.equal(await f.media.head(key), null);
    resume.resolve();
    assert.equal((await upload).state, "queued");
    assert.equal((await f.repository.get(id)).sourceKey, key);
    assert.equal((await f.media.head(key))?.size, f.source.length);
  } finally {
    resume.resolve();
    await upload.catch(() => {});
  }
});
