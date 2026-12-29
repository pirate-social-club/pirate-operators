import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import { MAX_MEDIA_BYTES, MediaError, sha256 } from "../packages/community-media/validation.ts";
import { MEMBER_VIDEOS_STOPPED, stopMemberVideos } from "../packages/community-media/member-videos.ts";
import { anyProven } from "../packages/community/proven.ts";
import { fixture } from "./community-media-fixture.ts";
import { provenMembers } from "./fixtures/proven-members.ts";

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

// Ways the quarter for proven members can go wrong:
// 1. Two at once take the last place, or both groups together go over the day.
// 2. A proof that comes while the video waits is not seen, or one that ended still counts.
// 3. Proven members wait behind a long row of strangers.
// 4. A site without the tables fails, or keeps a quarter that nobody can use.
// 5. The owner, who has no proof, is put with the strangers.
// 6. The tables are there and nobody is proven, and still the quarter is closed.
// 7. A proof in another community, or one that ended, closes it.
async function day(t: TestContext, perCommunityDaily: number) {
  const f = await site(t), now = f.now();
  Object.assign(f.ports, { proofs: () => anyProven(f.db, f.repository.communityId) });
  Object.assign(f.ports.quota, { perCommunityDaily });
  let next = 0;
  const video = async (accountId: string, changes: object = {}) => {
    const { id } = await f.service.reserve({ accountId },
      { ...f.intent, ...publicVideo, requestId: `daily_video_${++next}` });
    return f.repository.save(await f.repository.get(id), { state: "publishing", ...changes });
  };
  type Video = Awaited<ReturnType<typeof video>>;
  const turn = async (row: Video) => f.repository.storageTurn(row, now, await f.service.places());
  /** What the publisher does: it looks, and takes the place in the same statement. */
  const take = async (row: Video) => f.repository.save(row, { storedAt: now, waitingSince: undefined }, await turn(row))
    .then(() => true, (error: Error) => {
      assert.equal(error.message, "media_state_changed");
      return false;
    });
  const may = async (row: Video) => f.repository.allowed(await turn(row));
  const woken = async () => f.repository.storageTurns(now, 200, await f.service.places());
  return { ...f, now, video, take, may, woken, turn };
}

test("strangers reach three quarters of a day's places, proven members all of them", { timeout: 60_000 }, async (t) => {
  const f = await day(t, 8), proofs = await provenMembers(f.db, f.repository.communityId);
  await proofs.join("proven");
  for (let n = 0; n < 5; n++) await f.video(`stored-${n}`, { storedAt: f.now });
  // One place is left for strangers. Of two that ask at once one gets it.
  const strangers = await Promise.all([f.video("stranger-0"), f.video("stranger-1")]);
  assert.deepEqual((await Promise.all(strangers.map(f.take))).sort(), [false, true]);
  const late = await f.video("late", { waitingSince: f.now - 5 });
  for (let n = 0; n < 4; n++) await f.video(`crowd-${n}`, { waitingSince: f.now - 4 });
  assert.equal(await f.may(await f.video("newcomer")), false);
  assert.deepEqual(await f.woken(), []);
  // Behind the whole crowd, and still there is a place, waiting or not.
  const waits = await f.video("proven", { waitingSince: f.now });
  assert.deepEqual(await f.woken(), [waits.id]);
  assert.equal(await f.may(await f.video("proven")), true);

  // Read before Join and used after it: the proof counts when the place is taken.
  const before = await f.turn(late), fresh = await f.video("joins-now"), direct = await f.turn(fresh);
  assert.deepEqual([await f.repository.allowed(before), await f.repository.allowed(direct)], [false, false]);
  await proofs.join("late");
  await proofs.join("joins-now");
  assert.deepEqual([await f.repository.allowed(before), await f.repository.allowed(direct)], [true, false]);
  assert.deepEqual(await f.woken(), [late.id, waits.id]);
  await proofs.end("late");
  assert.deepEqual([await f.repository.allowed(before), await f.repository.allowed(direct)], [false, true]);
  await proofs.join("last");
  const last = await f.video("last", { waitingSince: f.now });
  assert.deepEqual((await Promise.all([waits, last, fresh].map(f.take))).filter(Boolean).length, 2);
  assert.deepEqual(await f.woken(), []);
});

test("the owner needs no proof, and a small day still has a place for a stranger", async (t) => {
  const f = await day(t, 20);
  await (await provenMembers(f.db, f.repository.communityId)).join("proven");
  for (let n = 0; n < 19; n++) await f.video(`stored-${n}`, { storedAt: f.now });
  assert.equal(await f.may(await f.video("stranger")), false);
  assert.equal(await f.may(await f.video(owner.accountId)), true);
  const small = await day(t, 1);
  await (await provenMembers(small.db, small.repository.communityId)).join("proven");
  assert.equal(await small.may(await small.video("stranger")), true);
});

test("a site without the tables of the proof has the same places as before", async (t) => {
  const f = await day(t, 8);
  for (let n = 0; n < 7; n++) await f.video(`stored-${n}`, { storedAt: f.now });
  const last = await f.video("stranger"), waits = await f.video("another", { waitingSince: f.now });
  assert.deepEqual(await f.woken(), [waits.id]);
  assert.equal(await f.may(last), false);
  assert.equal(await f.take(waits), true);
  assert.deepEqual(await f.woken(), []);
});

test("until a member is proven all 190 places are for everybody", { timeout: 60_000 }, async (t) => {
  const f = await day(t, 200), { communityId } = f.repository;
  const proofs = await provenMembers(f.db, communityId);
  const { id } = await f.video("stored", { state: "ready", storedAt: f.now });
  // The same stored video under other names, up to one place before the last.
  await f.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<188)
    INSERT INTO community_media
    SELECT id||i, community_id, account_id||i, request_id, revision, state, purpose, expires_at, ready_at, body
    FROM community_media, n WHERE id=?`).bind(id).run();
  const stranger = await f.video("stranger");
  assert.equal(await f.may(stranger), true);
  await proofs.join("proven");
  assert.equal(await f.may(stranger), false);
  assert.equal(await f.may(await f.video("proven")), true);
  // The only proof has ended, or is another community's.
  await proofs.end("proven");
  assert.equal(await f.may(stranger), true);
  assert.equal(await anyProven(f.db, communityId), false);
  await proofs.join("elsewhere", `0x${"e".repeat(64)}`);
  assert.equal(await f.may(stranger), true);
  assert.equal(await f.take(stranger), true);
  assert.equal(await f.may(await f.video("too-late")), false);
});

// Ways the switch can go wrong where a video is reserved:
// 1. A file or a second try goes round it. 2. It stops the owner or private practice.
// 3. A repeat of a reservation that was made is refused, so its answer stays lost.
test("the owner stops the videos of members, not the own ones and not practice", async (t) => {
  const f = await site(t), stopped = refusal(MEMBER_VIDEOS_STOPPED);
  const member = { accountId: "member" };
  const intent = { ...f.intent, ...publicVideo, bytes: recording.length, recordingSha256: await sha256(recording), requestId: "before_switch" };
  const reserved = await f.service.reserve(member, intent);
  f.failing("media_processing_failed");
  const failed = await f.send("another");
  for (let n = 0; n < 5; n++) await f.service.process(failed).catch(() => {});
  assert.equal((await f.repository.get(failed)).state, "failed");

  await stopMemberVideos(f.db, true, f.now());
  await stopMemberVideos(f.db, true, f.now() + 1);
  await assert.rejects(f.reserve("member"), (error: MediaError) => stopped.test(String(error)) && error.status === 429);
  await assert.rejects(f.service.upload(reserved.id, member, recording), stopped);
  await assert.rejects(f.service.retry(failed, { accountId: "another" }), stopped);
  assert.equal((await f.service.reserve(member, intent)).id, reserved.id);
  await f.send(owner.accountId);
  await f.service.reserve(member, { ...f.intent, requestId: "private_take" });

  await stopMemberVideos(f.db, false, f.now());
  assert.equal((await f.service.upload(reserved.id, member, recording)).state, "queued");
  assert.equal((await f.service.retry(failed, { accountId: "another" })).state, "queued");
});
