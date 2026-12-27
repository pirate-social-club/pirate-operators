import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import { MAX_MEDIA_BYTES, MediaError, sha256 } from "../packages/community-media/validation.ts";
import { fixture } from "./community-media-fixture.ts";

// Ways one person with many free wallets, or a repair against them, stops others:
// 1. Reservations without a file take the community's places or the disk's room.
// 2. Files that are no video, or that failed otherwise, hold places or fill the disk.
// 3. Between the reservation and the file the last place is given away twice.
// 4. A retry goes round the limits.
// 5. Members in work leave the owner no place, no room, or no turn that day.
// 6. A good recording is deleted because the converter was at fault, or the
//    file of a video that was just tried again.
const publicVideo = { purpose: "public-feed" as const, publicConsent: true, publicationConsent: VIDEO_CONSENT };
const owner = { accountId: "owner" };
/** Has what every MP4 has, so nobody but its author can say that it is no video. */
const recording = new TextEncoder().encode("....ftypisom....moov....");
const refusal = (code: string) => new RegExp(`^Error: ${code}$`);

async function site(t: TestContext) {
  const f = await fixture(t);
  f.allowPublic();
  Object.assign(f.ports, { owner: async () => owner.accountId });
  let next = 0;
  const reserve = (accountId: string, bytes = recording.length, recordingSha256?: string) =>
    f.service.reserve({ accountId }, {
      ...f.intent, ...publicVideo, bytes, requestId: `request_${++next}`,
      recordingSha256: recordingSha256 ?? "c".repeat(64),
    });
  const send = async (accountId: string, bytes: Uint8Array = recording) => {
    const { id } = await reserve(accountId, bytes.length, await sha256(bytes));
    await f.service.upload(id, { accountId }, bytes);
    return id;
  };
  const failing = (code: string) => {
    f.ports.processor = { render: async () => { throw new MediaError(code, 503); } };
  };
  const files = async () => (await f.media.list()).objects.filter(({ key }) => key.includes("/source/")).length;
  return { ...f, reserve, send, failing, files };
}

test("a hundred reservations without a file stop nobody", { timeout: 60_000 }, async (t) => {
  const f = await site(t);
  // Room for one member's upload beside the owner's. Each asks for the most.
  Object.assign(f.ports, { room: async () => 4 * MAX_MEDIA_BYTES });
  for (let n = 0; n < 100; n++) await f.reserve(`wallet-${n % 20}`, MAX_MEDIA_BYTES);
  await assert.rejects(f.reserve("wallet-0"), refusal("media_capacity_full_unfinished"));
  assert.equal((await f.service.status(await f.send("member"), { accountId: "member" })).state, "queued");
});

test("a hundred files that are no video hold no place and leave no file", { timeout: 60_000 }, async (t) => {
  const f = await site(t);
  f.failing("media_video_invalid");
  const noise = new TextEncoder().encode("this is not a video");
  const ids: string[] = [];
  for (let n = 0; n < 100; n++) {
    const id = await f.send(`wallet-${n % 20}`, noise);
    await f.service.process(id);
    ids.push(id);
  }
  assert.equal(await f.files(), 0);
  const { state, error, canRetry } = await f.service.status(ids[0]!, { accountId: "wallet-0" });
  assert.deepEqual([state, error, canRetry], ["failed", "media_video_invalid", false]);
  await assert.rejects(f.reserve("wallet-0"), refusal("media_capacity_full_unfinished"));
  await f.send("member");
});

test("the converter's fault deletes no recording, and another member's failure never costs it a place", { timeout: 60_000 }, async (t) => {
  const f = await site(t);
  // The converter blames the recording, or itself. Neither proves a bad file.
  const ids: string[] = [];
  for (let n = 0; n < 25; n++) {
    f.failing(n % 2 ? "media_video_invalid" : "media_processing_failed");
    f.setNow(f.now() + 1000);
    const id = await f.send(`wallet-${n % 5}`);
    await f.service.process(id);
    ids.push(id);
    assert.equal(await f.files(), n + 1);
  }
  const read = (n: number) => f.service.status(ids[n]!, { accountId: `wallet-${n % 5}` });
  assert.deepEqual([(await read(0)).error, (await read(0)).canRetry], ["media_processing_failed", true]);
  assert.deepEqual([(await read(1)).error, (await read(1)).canRetry], ["media_video_invalid", true]);
  for (let n = 0; n < 25; n++) assert.equal((await read(n)).canRetry, true);
  await f.service.recover();
  assert.equal(await f.files(), 25);
  await assert.rejects(f.reserve("wallet-0"), refusal("media_capacity_full_unfinished"));
  await f.send("another");
  const account = { accountId: "wallet-0" };
  assert.equal((await f.service.retry(ids[0]!, account)).id, ids[0]);
  await f.service.withdraw(ids[5]!, account);
  assert.equal(await f.files(), 25);
  await f.reserve(account.accountId);
});

const week = 7 * 86_400_000;

test("retry uses the original file up to seven days from failure, even before the sweep", async (t) => {
  const f = await site(t), actor = { accountId: "member" };
  f.failing("media_video_invalid");
  const first = await f.send(actor.accountId), second = await f.send(actor.accountId);
  f.setNow(f.now() + 3 * 86_400_000);
  await f.service.process(first);
  await f.service.process(second);
  const original = await f.repository.get(first);
  f.setNow(f.now() + week - 1);
  await f.service.recover();
  assert.equal(await f.files(), 2);
  assert.equal((await f.service.retry(first, actor)).state, "queued");
  f.setNow(f.now() + 1);
  assert.equal((await f.service.status(second, actor)).canRetry, false);
  await assert.rejects(f.service.retry(second, actor), /media_retry_unavailable/);
  await f.service.recover();
  assert.equal(await f.files(), 1);
  const kept = await f.repository.get(first);
  assert.equal(kept.sourceKey, original.sourceKey);
  assert.equal(kept.requestId, original.requestId);
  await f.service.process(first);
  assert.equal((await f.service.status(first, actor)).canRetry, true);
  await f.service.withdraw(first, actor);
  assert.equal(await f.files(), 0);
});

test("only known low upload room drops files, oldest failure first, stopping when room returns", async (t) => {
  const f = await site(t);
  f.failing("media_processing_failed");
  const later = await f.send("first"), earlier = await f.send("second");
  await f.service.process(earlier);
  f.setNow(f.now() + 1000);
  await f.service.process(later);
  Object.assign(f.ports, { room: async () => 0, diskRoom: async () => undefined });
  await f.service.recover();
  assert.equal(await f.files(), 2);
  Object.assign(f.ports, { diskRoom: async () => { throw Error("unreadable"); } });
  await f.service.recover();
  assert.equal(await f.files(), 2);
  Object.assign(f.ports, { diskRoom: async () => POST_ROOM_LOW + 2 - await f.files() });
  await f.service.recover();
  assert.equal(await f.files(), 2);
  Object.assign(f.ports, { diskRoom: async () => POST_ROOM_LOW + 1 - await f.files() });
  await f.service.recover();
  assert.equal(await f.files(), 1);
  const lost = await f.service.status(earlier, { accountId: "second" });
  assert.deepEqual([lost.canRetry, lost.error, lost.posted], [false, "media_processing_failed", undefined]);
  assert.equal((await f.service.status(later, { accountId: "first" })).canRetry, true);
});

test("a file that could not be deleted goes later, and is not tried again meanwhile", async (t) => {
  const f = await site(t), bucket = f.ports.bucket;
  f.failing("media_video_invalid");
  const id = await f.send("member", new TextEncoder().encode("this is not a video"));
  f.ports.bucket = new Proxy(bucket, {
    get(target, property) {
      if (property === "delete") return async (keys: string | string[]) => {
        if ([keys].flat().some((key) => key.includes("/source/"))) throw Error("storage is away");
        return target.delete(keys);
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await f.service.process(id);
  assert.equal(await f.files(), 1);
  await assert.rejects(f.service.retry(id, { accountId: "member" }), /media_retry_unavailable/);
  f.ports.bucket = bucket;
  await f.service.recover();
  assert.equal(await f.files(), 0);
});

test("a retry needs a place and room, and two cannot share one", async (t) => {
  const f = await site(t);
  f.failing("media_processing_failed");
  const ids = [await f.send("first"), await f.send("second")];
  for (const id of ids) await f.service.process(id);
  const retry = (n: number) => f.service.retry(ids[n]!, { accountId: ["first", "second"][n]! });
  let room = 0;
  Object.assign(f.ports, { room: async () => room });
  await assert.rejects(retry(0), refusal("media_capacity_full"));
  assert.equal((await f.repository.get(ids[0]!)).state, "failed");
  room = 100 * MAX_MEDIA_BYTES;
  f.ports.quota.perCommunity = 1;
  const results = await Promise.allSettled([retry(0), retry(1)]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
  assert.equal(refused.reason.message, "media_capacity_full_community");
});

test("a file that finds no place keeps its reservation and is sent later", async (t) => {
  const f = await site(t);
  f.ports.quota.perCommunity = 1;
  const hash = await sha256(recording), late = await f.reserve("late", recording.length, hash);
  const first = await f.send("first");
  await assert.rejects(f.service.upload(late.id, { accountId: "late" }, recording), refusal("media_capacity_full_community"));
  assert.equal((await f.service.status(late.id, { accountId: "late" })).state, "uploading");
  assert.equal(await f.files(), 1);
  await f.service.withdraw(first, { accountId: "first" });
  assert.equal((await f.service.upload(late.id, { accountId: "late" }, recording)).state, "queued");
});

test("the last ten places and the room for one upload are the owner's", { timeout: 60_000 }, async (t) => {
  const f = await site(t);
  const sent: string[] = [];
  for (let n = 0; n < 90; n++) sent.push(await f.send(`wallet-${n % 18}`));
  await assert.rejects(f.send("member"), refusal("media_capacity_full_community"));
  const post = await f.send(owner.accountId);
  await f.service.withdraw(post, owner);
  for (const [n, id] of sent.entries()) await f.service.withdraw(id, { accountId: `wallet-${n % 18}` });

  let room = 4 * MAX_MEDIA_BYTES - 1;
  Object.assign(f.ports, { room: async () => room });
  await assert.rejects(f.reserve("member", MAX_MEDIA_BYTES), refusal("media_capacity_full"));
  room = 2 * MAX_MEDIA_BYTES;
  await f.reserve(owner.accountId, MAX_MEDIA_BYTES);
});

test("the last tenth of a day's posts is the owner's, also behind members that wait", async (t) => {
  const f = await site(t), now = f.now();
  const waiting = async (accountId: string, requestId: string, changes: object) => {
    const { id } = await f.service.reserve({ accountId }, { ...f.intent, ...publicVideo, requestId });
    return f.repository.save(await f.repository.get(id), { state: "publishing", ...changes });
  };
  Object.assign(f.ports.quota, { perCommunityDaily: 10 });
  for (let n = 0; n < 9; n++) await waiting(`wallet-${n}`, `stored_${n}`, { storedAt: now });
  const member = await waiting("member", "waits_first", { waitingSince: now - 1 });
  const post = await waiting(owner.accountId, "waits_later", { waitingSince: now });
  const woken: string[] = [];
  f.ports.enqueue = async (id: string) => void woken.push(id);
  await f.service.recover();
  assert.ok(woken.includes(post.id));
  assert.ok(!woken.includes(member.id));
  const quota = { ...f.ports.quota, owner: owner.accountId };
  assert.equal(await f.repository.allowed(f.repository.storageTurn(post, now, quota)), true);
  assert.equal(await f.repository.allowed(f.repository.storageTurn(member, now, quota)), false);
  // The next day the member goes as well.
  assert.deepEqual((await f.repository.storageTurns(now + 86_400_001, 20, quota)).sort(), [member.id, post.id].sort());
});
