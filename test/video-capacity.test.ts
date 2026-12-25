import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { request as http } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import { communityPinSocket } from "../deploy/linux/community-release-path.ts";
import { listenCommunityRelease } from "../deploy/linux/community-release-socket.ts";
import { ensRenewalOverdue } from "../deploy/linux/community-ens-overdue.ts";
import { backupCopyOverdue, COPY_FUTURE_MS, COPY_OVERDUE_MS, LAST_COMPLETE_COPY, readBackupCopy, recordCompleteCopy } from "../deploy/linux/community-copy-status.ts";
import { postRoomAfterUpgrade, readPostRoom } from "../deploy/linux/community-post-room.ts";
import { readFilesystemSpace } from "../deploy/linux/web2-upgrade-space.ts";
import { copyNeeds, DISK_RESERVE, MEDIA_CACHE_MIN_AGE_MS, mediaDisk, mediaRoom, POST_ROOM_LOW, postRoom, readMediaDisk, uploadsLeave, WRITE_BACK_ROOM_MIN } from "../packages/community-media/room.ts";
import { canonical, CommunityError, hashJson } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { VIDEO_HELD_PATH, VIDEO_PIN_PATH, videoPinRequest, videoPinScope } from "../packages/community-media/video-pin.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { BoundMediaProcessor, communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { MAX_MEDIA_BYTES, MediaError, PUBLIC_RETENTION_MS, sha256 } from "../packages/community-media/validation.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";
import {
  clearMediaCacheMemory,
  refusalBackoffMs,
  writeMediaCacheClock,
} from "../services/media-cache-state.ts";
import { LOW_ROOM_REUSE_TTL_MS, publicIpfsCache, publicIpfsCacheKey, waitForSharedDownloadWaiters } from "../services/public-ipfs-cache.ts";
import { actor, fixture, reviewer } from "./community-media-fixture.ts";
import { socketFetch } from "./fixtures/community-pin-socket.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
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
        if (!bytes) return new Response(null, { status: 404 });
        const range = request.headers.get("range");
        const match = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
        if (match) {
          const start = Number(match[1]);
          const end = Math.min(Number(match[2]), bytes.length - 1);
          if (start >= 0 && start <= end && start < bytes.length) {
            return new Response(new Uint8Array(bytes.subarray(start, end + 1)), {
              status: 206,
              headers: {
                "content-range": `bytes ${start}-${end}/${bytes.length}`,
              },
            });
          }
        }
        return new Response(bytes);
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
      if (message.action === "held") return Response.json({ storage: "held" });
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
  const pass = async (ms: number) => {
    f.setNow(f.now() + ms);
    await writeMediaCacheClock(f.db, communityId, f.now(), true);
  };
  return { ...f, publish, play, pass, cache, objects, posts };
}

// Ways the limits can wrong a member or an owner:
// 1. A posted video counts for ever, so a member's sixth is never accepted.
// 2. The bytes counted are not the bytes on the disk: the disk fills up, or
//    videos that are long gone keep new ones out.
// 3. A community that is over a limit loses something, or stays shut after its
//    old copies are gone.
// 4. Removing each video gets round the day's limit, or a failed one uses it up.
// 5. The refusal names a limit that was not met.
test("posted videos do not count; five unfinished ones do", async (t) => {
  const f = await videos(t);
  for (let i = 0; i < 6; i++) await f.publish("published_" + i);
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
  for (const next of [{}, upload])
    await assert.rejects(
      f.reserve({ ...next, requestId: "extra_take" }),
      /^Error: media_capacity_full_unfinished$/,
    );
});

test("the disk limit counts what is on the disk at every stage, also in a community that is over it", async (t) => {
  const f = await videos(t);
  let probes = 0;
  // Exactly enough room is accepted and one byte less is refused.
  const onDisk = async (when: string) => {
    let bytes = 0;
    for (const { key, size } of (await f.media.list()).objects)
      if (/\/(source|rendition)\//.test(key)) bytes += size;
    const next = () => ({ ...upload, requestId: `disk_probe_${++probes}` });
    f.ports.quota.bytesPerCommunity = bytes + f.source.length - 1;
    await assert.rejects(f.reserve(next()), /^Error: media_capacity_full$/, when);
    f.ports.quota.bytesPerCommunity++;
    const probe = await f.reserve(next());
    await f.service.withdraw(probe.id, actor);
    f.ports.quota.bytesPerCommunity = 1024 ** 3;
    return bytes / f.source.length;
  };
  assert.equal(await onDisk("empty"), 0);
  const post = await f.publish("ordinary_video");
  assert.equal(await onDisk("posted"), 1);
  await f.publish("routine_video", true);
  const take = await f.ready({ requestId: "private_take" });
  assert.equal(await onDisk("routine and private take"), 4);

  // Far over the limit: what is there still plays, and nothing is deleted.
  f.ports.quota.bytesPerCommunity = 1;
  await f.service.recover();
  assert.equal((await f.play(post.id))?.status, 206);
  await assert.rejects(
    f.reserve({ ...upload, requestId: "over_the_limit" }),
    /^Error: media_capacity_full$/,
  );

  await f.pass(PUBLIC_RETENTION_MS - 1);
  await f.service.recover();
  assert.equal((await f.repository.get(take.id)).state, "expired");
  assert.equal(await onDisk("the day before 30 days"), 2);
  await f.pass(1);
  await f.service.recover();
  assert.equal(await onDisk("at 30 days while there is room"), 2);
  f.service.ports.cacheLimitBytes = f.source.length;
  await f.service.recover();
  assert.equal(await onDisk("only the routine is left"), 1);
  assert.equal((await f.play(post.id))?.status, 206);
});

// Ways following the disk can go wrong:
// 1. Added dances still fill a fixed number, though the disk has room.
// 2. Uploads accepted together promise the same free bytes twice.
// 3. The disk fills up to the last byte and the site itself stops.
// 4. A host that does not answer stops every upload, or lifts every limit.
// 5. The copies still to be made of accepted uploads take the site's reserve.
// 6. Uploads are refused and the operator never hears of it, or hears for ever.
test("where the host knows its disk, dances fill the disk and not a fixed number", async (t) => {
  const f = await videos(t);
  f.ports.quota.bytesPerCommunity = 1;
  const one = f.source.length + MAX_MEDIA_BYTES; // An upload and its copy.
  // Beside two uploads, the room for one more that only the owner may use.
  let free: number | undefined = 2 * one + 2 * MAX_MEDIA_BYTES;
  f.service.ports.room = async () => free;
  await f.publish("dance_video_1", true);
  await f.publish("dance_video_2", true);
  await f.publish("dance_video_3", true);
  for (const requestId of ["arriving_1", "arriving_2"]) {
    const { id } = await f.reserve({ ...upload, requestId });
    await f.service.upload(id, actor, f.source);
  }
  const next = { ...upload, requestId: "arriving_3" };
  await assert.rejects(f.reserve(next), /^Error: media_capacity_full$/);
  free = 0;
  await assert.rejects(f.reserve(next), /^Error: media_capacity_full$/);
  free = undefined;
  await assert.rejects(f.reserve(next), /^Error: media_capacity_full$/);
  f.ports.quota.bytesPerCommunity = 1024 ** 3;
  assert.equal((await f.reserve(next)).state, "uploading");
});

test("the operator hears that there is no room for videos until there is again", async (t) => {
  const f = await videos(t);
  let clock = 0, free: number | undefined = 5 * MAX_MEDIA_BYTES;
  f.service.ports.room = async () => free;
  const jobs = new ScheduledJobs(() => clock, () => {}),
    look = async () => {
      clock += 60_000;
      await jobs.run("media_space", () => f.service.requireSpace(), () => ({ quick: 0, longestMs: 60_000 }));
      return jobs.failing().map(({ job }) => job);
    };
  assert.deepEqual(await look(), []);
  free = 0;
  await assert.rejects(f.reserve({ ...upload, requestId: "no_room_left" }), /^Error: media_capacity_full$/);
  await look();
  assert.deepEqual(await look(), ["media_space"]);
  free = 5 * MAX_MEDIA_BYTES;
  assert.deepEqual(await look(), []);
  // A host that does not say leaves the fixed limit, and that is told as well.
  free = undefined;
  assert.deepEqual(await look(), []);
  f.ports.quota.bytesPerCommunity = 1;
  await look();
  assert.deepEqual(await look(), ["media_space"]);
});

test("the host answers with the free disk less a reserve for the site", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "room-"));
  t.after(() => rm(folder, { recursive: true }));
  const key = join(folder, "readback"), origin = "https://fixture.test";
  const refuse = async () => new Response(null, { status: 503 });
  const host = { fetch: (request: Request) => socketFetch(communityPinSocket(key), request) } as Fetcher;
  assert.equal(await mediaRoom(undefined, origin), undefined);
  assert.equal(await mediaRoom(host, origin), 0, "uploads wait for a host that does not answer");
  const listener = await listenCommunityRelease(key, origin, refuse, undefined, folder);
  t.after(() => listener.close());
  const room = await mediaRoom(host, origin);
  const { free } = await readFilesystemSpace(folder);
  assert.ok(room !== undefined);
  // Other programs write to this disk at the same time.
  assert.ok(Math.abs(room - mediaDisk(free, 0).uploads) < 1024 ** 3);
  assert.equal(await mediaRoom(host, "https://other.test"), 0);
  // A disk that stalls for three seconds refuses no post, and holds up no segment of a Live.
  const slow = { fetch: async (request: Request) => {
    await new Promise((resolve, reject) => {
      setTimeout(resolve, 3_000);
      request.signal.addEventListener("abort", () => reject(request.signal.reason));
    });
    return host.fetch(request);
  } } as Fetcher;
  assert.ok((await mediaRoom(slow, origin))! + 1024 ** 3 > room);
  assert.equal(await readMediaDisk(slow, origin), undefined);
  const below = (await readMediaDisk(host, origin))!.below;
  assert.ok(Math.abs(below - Math.max(0, DISK_RESERVE - free)) < 1024 ** 3);
  assert.deepEqual(mediaDisk(DISK_RESERVE - 7, 0), { bytes: 0, uploads: 0, below: 7 });
  assert.deepEqual(mediaDisk(DISK_RESERVE + 7, 0), { bytes: 7, uploads: 0, below: 0 });
});

// Ways to fail: the owner is told of a .eth page that was renewed yesterday or never published, or not of one that is
// overdue or whose record is damaged; a site without a .eth name asks for one.
test("the host says that the .eth page was not renewed for two days", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "ens-"));
  t.after(() => rm(folder, { recursive: true }));
  const origin = "https://fixture.test", file = join(folder, "web2-ens-mirror-original.json");
  const overdue = async (named: boolean) => {
    const key = join(folder, "readback");
    const listener = await listenCommunityRelease(key, origin, async () => new Response(null, { status: 503 }), undefined, folder,
      false, undefined, undefined, named ? () => ensRenewalOverdue(folder) : undefined);
    try {
      return (await readMediaDisk({ fetch: (request: Request) => socketFetch(communityPinSocket(key), request) } as Fetcher, origin))!.ensOverdue === true;
    } finally { await listener.close(); }
  };
  const record = (hoursAgo: number | null) => writeFile(file, JSON.stringify({ schema: "pirate.web2-ens-mirror-original/1", revision: 1,
    communityId: null, canonicalOrigin: null, ens: null, check: null, published: hoursAgo === null ? null : {
      ipns: "k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8",
      rootCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      carSha256: "c".repeat(64), sourceCommit: "d".repeat(40), publishedAt: Math.floor(Date.now() / 1000) - hoursAgo * 3600,
    } }), { mode: 0o600 });
  assert.equal(await overdue(true), false, "nothing published yet");
  await record(null);
  assert.equal(await overdue(true), false);
  await record(30);
  assert.equal(await overdue(true), false);
  await record(49);
  assert.equal(await overdue(true), true);
  assert.equal(await overdue(false), false);
  await writeFile(file, "{");
  assert.equal(await overdue(true), true);
});

// Ways to fail: the owner is told of a fresh site, a freshly upgraded launch site or a copy from
// 48 hours ago, or not of one older than 50 hours, none 50 hours after setup/upgrade, a time far
// in the future, or a damaged or unsafe record file.
test("the host notes complete copies and says when none has left for two days", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "copy-status-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const state = join(folder, "state"), origin = "https://fixture.test", key = join(folder, "readback");
  await mkdir(state, { mode: 0o700 });
  let now = Date.UTC(2026, 11, 25, 14, 30);
  const listener = await listenCommunityRelease(key, origin, async () => new Response(null, { status: 503 }), undefined, folder,
    false, undefined, undefined, undefined, () => backupCopyOverdue(state, now));
  t.after(() => listener.close());
  const ask = async () => (await readMediaDisk({ fetch: (request: Request) => socketFetch(communityPinSocket(key), request) } as Fetcher, origin))!.copyOverdue === true;

  // Before setup writes its original plan, nothing is overdue.
  assert.deepEqual(await readBackupCopy(state, now), { overdue: false });
  assert.equal(await ask(), false);

  // Within 50 hours of setup, none yet is not overdue. After 50 hours, it is.
  await mkdir(join(state, "plans"), { mode: 0o700 });
  const original = join(state, "plans/web2-original.json");
  await writeFile(original, "{}", { mode: 0o600 });
  const installedAt = new Date(now - 48 * 3_600_000);
  await utimes(original, installedAt, installedAt);
  assert.deepEqual(await readBackupCopy(state, now), { overdue: false });
  assert.equal(await ask(), false);
  const longAgo = new Date(now - COPY_OVERDUE_MS - 1_000);
  await utimes(original, longAgo, longAgo);
  assert.deepEqual(await readBackupCopy(state, now), { overdue: true });
  assert.equal(await ask(), true);

  // A launch-version site ten days old that updated a minute ago gets no false notice;
  // three days after the update with no copy, it does.
  const tenDaysAgo = new Date(now - 10 * 86_400_000);
  await utimes(original, tenDaysAgo, tenDaysAgo);
  const upgraded = join(state, "plans/web2-upgrade-completed.json");
  await writeFile(upgraded, "{}", { mode: 0o600 });
  const oneMinuteAgo = new Date(now - 60_000);
  await utimes(upgraded, oneMinuteAgo, oneMinuteAgo);
  assert.deepEqual(await readBackupCopy(state, now), { overdue: false });
  assert.equal(await ask(), false);
  const threeDaysAgo = new Date(now - 3 * 86_400_000);
  await utimes(upgraded, threeDaysAgo, threeDaysAgo);
  assert.deepEqual(await readBackupCopy(state, now), { overdue: true });
  assert.equal(await ask(), true);

  // A complete copy clears the overdue signal until 50 hours have passed (so 48h stays quiet).
  const copiedAt = now - 60_000;
  await recordCompleteCopy(state, new Date(copiedAt).toISOString(), now);
  assert.deepEqual(await readBackupCopy(state, now), { at: copiedAt, overdue: false });
  assert.equal(await ask(), false);
  now = copiedAt + 48 * 3_600_000;
  assert.deepEqual(await readBackupCopy(state, now), { at: copiedAt, overdue: false });
  assert.equal(await ask(), false);
  now = copiedAt + COPY_OVERDUE_MS - 1;
  assert.deepEqual(await readBackupCopy(state, now), { at: copiedAt, overdue: false });
  assert.equal(await ask(), false);
  now = copiedAt + COPY_OVERDUE_MS;
  assert.deepEqual(await readBackupCopy(state, now), { at: copiedAt, overdue: true });
  assert.equal(await ask(), true);

  // A recorded time up to one hour ahead is accepted; more than an hour ahead is not believed.
  await recordCompleteCopy(state, new Date(now + COPY_FUTURE_MS).toISOString(), now);
  assert.deepEqual(await readBackupCopy(state, now), { at: now + COPY_FUTURE_MS, overdue: false });
  assert.equal(await ask(), false);
  await recordCompleteCopy(state, new Date(now + COPY_FUTURE_MS + 1).toISOString(), now);
  assert.deepEqual(await readBackupCopy(state, now), { overdue: true, unreadable: true });
  assert.equal(await ask(), true);

  // A corrupt, world-readable or symlinked record counts as overdue and unreadable.
  const record = join(state, LAST_COMPLETE_COPY);
  await writeFile(record, "{", { mode: 0o600 });
  assert.deepEqual(await readBackupCopy(state, now), { overdue: true, unreadable: true });
  assert.equal(await ask(), true);
  await recordCompleteCopy(state, new Date(now).toISOString(), now);
  await chmod(record, 0o644);
  assert.deepEqual(await readBackupCopy(state, now), { overdue: true, unreadable: true });
  await rm(record);
  await symlink(join(folder, "missing"), record);
  assert.deepEqual(await readBackupCopy(state, now), { overdue: true, unreadable: true });
  assert.equal(await ask(), true);
});

// Ways to fail: uploads fill the disk and the next copy is refused, at once or when the
// databases have grown; a new, small server refuses uploads; a Live that is paid or on air
// loses room; a log is not counted, or media is counted as a database.
test("uploads leave the room that the daily copy needs", async (t) => {
  const MIB = 1024 ** 2, GIB = 1024 ** 3;
  for (const databases of [0, 50 * MIB, GIB, 20 * GIB]) {
    // The least free disk at which one more byte is still taken.
    let free = 0;
    for (let step = 2 ** 40; step >= 1; step /= 2) if (mediaDisk(free + step, databases).uploads === 0) free += step;
    for (const grown of [databases, databases + 200 * MIB, 2 * databases])
      assert.ok(free - (grown - databases) >= copyNeeds(grown), `${databases} grown to ${grown}`);
    assert.ok(mediaDisk(free, databases).bytes > 0, "a paid Live goes on");
  }
  // Setup leaves at least 13 GiB free.
  assert.ok(mediaDisk(13 * GIB, 50 * MIB).uploads > 3 * GIB);

  const folder = await mkdtemp(join(tmpdir(), "room-"));
  t.after(() => rm(folder, { recursive: true }));
  const state = join(folder, "state"), origin = "https://fixture.test", key = join(folder, "readback");
  // Files without content, so that they take no room themselves.
  const sparse = async (path: string, bytes: number) => {
    await mkdir(join(state, path, ".."), { recursive: true });
    await writeFile(join(state, path), "");
    await truncate(join(state, path), bytes);
  };
  await sparse("data/objects/store/blobs/ab.sqlite", 2 ** 40);
  await sparse("data/objects/store/other", 2 ** 40);
  const { free } = await readFilesystemSpace(folder);
  const each = Math.floor(free / 16);
  const listener = await listenCommunityRelease(key, origin, async () => new Response(null, { status: 503 }),
    undefined, folder, false, undefined, state);
  t.after(() => listener.close());
  const host = { fetch: (request: Request) => socketFetch(communityPinSocket(key), request) } as Fetcher;
  const before = (await readMediaDisk(host, origin))!;
  await sparse("data/db/main/one.sqlite", each);
  await sparse("data/db/main/one.sqlite-wal", each);
  const after = (await readMediaDisk(host, origin))!;
  // Other programs write to this disk at the same time.
  assert.ok(Math.abs(before.bytes - after.bytes) < GIB);
  assert.ok(Math.abs(after.uploads - mediaDisk(free, 2 * each).uploads) < GIB);
  assert.ok(before.uploads > after.uploads);
  assert.equal(await mediaRoom(host, origin).then((room) => Math.abs(room! - after.uploads) < GIB), true);
});

// Ways to fail: the owner hears of it only when posts have stopped, a disk that cannot be
// read closes Status or looks empty, or an upgrade does not count the backup that it keeps.
test("the owner is told of the room for new posts while there still is some", async (t) => {
  const GIB = 1024 ** 3, MIB = 1024 ** 2;
  const at = (above: number) => postRoom(mediaDisk(uploadsLeave(MIB) + above, MIB).uploads, true);
  assert.deepEqual(at(5 * GIB), { left: 5 * GIB, low: false, live: true });
  assert.deepEqual(at(5 * GIB - 1), { left: 5 * GIB - 1, low: true, live: true });
  assert.deepEqual(at(-1), { left: 0, low: true, live: true });

  const folder = await mkdtemp(join(tmpdir(), "room-"));
  t.after(() => rm(folder, { recursive: true }));
  const state = join(folder, "state");
  await mkdir(join(state, "data/db"), { recursive: true });
  await writeFile(join(state, "data/db/one.sqlite"), "");
  await truncate(join(state, "data/db/one.sqlite"), MIB);
  const site = (stateRoot: string) => ({ graph: { stateRoots: { objects: folder } }, target: { stateRoot } }) as unknown as Parameters<typeof readPostRoom>[0];
  const { free } = await readFilesystemSpace(folder);
  assert.ok(Math.abs((await readPostRoom(site(state))).left! - mediaDisk(free, MIB).uploads) < GIB);
  // A file where the folder should be.
  await writeFile(join(folder, "broken"), "");
  assert.deepEqual(await readPostRoom(site(join(folder, "broken"))), { low: true, live: false });

  const after = (free: number, backups: number) => postRoomAfterUpgrade({ media: "/media", state, maintenance: "/backups" },
    async (path) => ({ device: path === "/media" ? 1 : backups, free }));
  assert.deepEqual(await after(uploadsLeave(MIB) + 5 * GIB + MIB, 1), { left: 5 * GIB, low: false });
  assert.deepEqual(await after(uploadsLeave(MIB) + 5 * GIB, 1), { left: 5 * GIB - MIB, low: true });
  assert.deepEqual(await after(uploadsLeave(MIB) + 5 * GIB, 2), { left: 5 * GIB, low: false });
  assert.deepEqual(await after(uploadsLeave(MIB) - GIB, 2), { left: -GIB, low: true });
});

test("twenty videos a day for one member, removed ones included and failed ones not", async (t) => {
  const f = await videos(t);
  Object.assign(f.ports.quota, { perAccountDaily: 2 });
  const failed = await f.reserve({ ...upload, requestId: "failed_video" });
  await f.repository.save(await f.repository.get(failed.id), { state: "failed" });
  const first = await f.publish("first_video");
  await f.publish("second_video");
  await f.service.withdraw(first.id, actor);
  const next = { ...upload, requestId: "third_video" };
  await assert.rejects(f.reserve(next), /^Error: media_capacity_full_today$/);
  // A dance for review is not a posted video, and another member has their own.
  await f.reserve({ requestId: "private_take" });
  await f.service.reserve({ accountId: "another-learner" }, { ...f.intent, ...next });
  f.setNow(f.now() + 86_400_000);
  assert.equal((await f.reserve(next)).state, "uploading");
});

// Ways the limit for dances can go wrong:
// 1. A member who throws takes away before sending one uses the day up.
// 2. Taking a sent dance back gives its place back, and the owner's list still fills.
// 3. Dances use up the day's videos, or one member's dances another's.
test("forty dances to be judged a day for one member, discarded takes not included", async (t) => {
  const f = await videos(t);
  const sent = await f.ready({ requestId: "sent_dance_1" });
  await f.repository.save(sent, { submissionId: "submission_1", expiresAt: f.now() + 7 * 86_400_000 });
  await f.db
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<38)
      INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
      SELECT 'copy_'||i,community_id,account_id,'sent_dance_'||i,revision,state,purpose,expires_at,ready_at,
        json_set(body,'$.id','copy_'||i,'$.requestId','sent_dance_'||i,'$.submissionId','submission_'||i)
      FROM community_media,n WHERE id=?`,
    )
    .bind(sent.id)
    .run();
  const discarded = await f.ready({ requestId: "discarded_take" });
  await f.service.withdraw(discarded.id, actor, "unsent");
  const back = await f.ready({ requestId: "sent_dance_39" });
  await f.repository.save(back, { submissionId: "submission_39" });
  await f.service.withdraw(back.id, actor);
  const last = await f.ready({ requestId: "sent_dance_40" });
  await f.repository.save(last, { submissionId: "submission_40" });
  await assert.rejects(
    f.reserve({ requestId: "sent_dance_41" }),
    (error: MediaError) => error.message === "media_capacity_full_dances_today" && error.status === 429,
  );
  await f.reserve({ ...upload, requestId: "posted_video" });
  await f.service.reserve({ accountId: "another-learner" }, { ...f.intent, requestId: "their_dance" });
  f.setNow(f.now() + 86_400_000);
  assert.equal((await f.reserve({ requestId: "sent_dance_41" })).state, "uploading");
});

// Ways a day's number of videos can go wrong:
// 1. A video over it is refused or lost, or never goes.
// 2. A later one goes first, so the oldest waits for ever.
// 3. Two workers both take the last place.
// 4. Removing a stored video gives its place back, and the bill still grows.
// 5. Waiting videos fill the community's number of unfinished ones.
// 6. One that may no longer be posted holds up all behind it.
test("over the community's number for one day a video waits and goes later, oldest first", async (t) => {
  const f = await videos(t);
  Object.assign(f.ports.quota, { perCommunityDaily: 1, perCommunity: 1 });
  const first = await f.publish("first_day_1");
  await f.service.withdraw(first.id, actor);
  f.posts.mine();
  await f.service.recover();
  const stored = f.objects.size;
  const waiting = [];
  for (const requestId of ["waiting_1", "waiting_2", "waiting_3"]) {
    f.setNow(f.now() + 1000);
    waiting.push(await f.ready({ ...upload, requestId }));
  }
  const [oldest, second, third] = waiting;
  for (const { state, videoPost } of waiting) {
    assert.equal(state, "publishing");
    assert.equal(videoPost, undefined);
  }
  assert.equal((await f.service.status(third.id, actor)).state, "processing");
  const { items } = await f.service.ownerVideos(actor);
  assert.deepEqual(items.filter((item) => item.waiting).map((item) => item.id).sort(),
    waiting.map((item) => item.id).sort());
  assert.equal(f.objects.size, stored);
  const woken: string[] = [];
  f.ports.enqueue = async (id: string) => void woken.push(id);
  await f.service.recover();
  assert.deepEqual(woken, []);

  // The next day only the oldest goes, also when all are tried at once.
  f.setNow(f.now() + 86_400_000);
  await f.service.recover();
  assert.deepEqual(woken, [oldest.id]);
  await Promise.all([third, second, oldest].map(({ id }) => f.service.process(id)));
  f.posts.mine();
  await f.service.process(oldest.id);
  const posted = await f.repository.get(oldest.id);
  assert.equal(posted.state, "ready");
  assert.equal(posted.error, undefined);
  assert.equal((await f.repository.get(second.id)).videoPost, undefined);

  // The second may not be posted any more. It goes to the back of the row.
  f.setNow(f.now() + 86_400_000);
  f.revokePublic();
  await f.service.process(second.id);
  f.allowPublic();
  woken.length = 0;
  await f.service.recover();
  assert.deepEqual(woken, [third.id]);
});

// 7. A refusal of another class, such as a song that cannot be read, a wallet
//    without money or storage that does not answer, is not seen as one.
// 8. A refused video uses up a place though nothing was sent.
// 9. One refused again and again is tried every minute, or never again.
test("whatever refuses a waiting video, it goes behind the others and uses no place", async (t) => {
  const f = await videos(t);
  Object.assign(f.ports.quota, { perCommunityDaily: 1 });
  await f.publish("first_day_1");
  const { id } = await f.ready({ ...upload, requestId: "refused_video" });
  f.setNow(f.now() + 1000);
  const next = await f.ready({ ...upload, requestId: "next_video" });
  const woken: string[] = [];
  f.ports.enqueue = async (one: string) => void woken.push(one);
  const wakes = async () => {
    woken.length = 0;
    await f.service.recover();
    return [...woken];
  };
  f.setNow(f.now() + 86_400_000);
  f.ports.quota = { ...f.ports.quota, perCommunityDaily: 2 } as typeof f.ports.quota;
  const { song } = f.service.ports, video = f.service.ports.video!, { pin } = video;
  const refuse = (error: Error) => () => {
    f.service.ports.song = async () => { throw error; };
  };
  const rests: number[] = [];
  for (const refused of [
    refuse(new CommunityError("dance_song_not_found", 404)),
    refuse(new CommunityError("catalog_pending", 503)),
    refuse(new Error("fetch failed")),
    () => { video.pin = async () => new Response(null, { status: 503 }); },
    () => { video.pin = async () => { throw new Error("socket closed"); }; },
  ]) {
    assert.deepEqual(await wakes(), rests.length ? [next.id, id] : [id, next.id]);
    refused();
    await f.service.process(id);
    Object.assign(f.service.ports, { song });
    video.pin = pin;
    const row = await f.repository.get(id);
    assert.equal(row.state, "publishing");
    assert.equal(row.storedAt, undefined);
    rests.push(row.waitingSince! - f.now());
    assert.deepEqual(await wakes(), [next.id]);
    f.setNow(row.waitingSince!);
  }
  assert.deepEqual(rests, [1, 2, 4, 8, 16].map((minutes) => minutes * 60_000));
  // Not one place was used: the next one takes the day's only one, and a day
  // later this one goes.
  f.ports.quota = { ...f.ports.quota, perCommunityDaily: 1 } as typeof f.ports.quota;
  await f.service.process(next.id);
  f.posts.mine();
  await f.service.process(next.id);
  assert.equal((await f.repository.get(next.id)).state, "ready");
  assert.deepEqual(await wakes(), []);
  f.setNow(f.now() + 86_400_000);
  assert.ok((await wakes()).includes(id));
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
});

test("a video that the storage has but not confirmed keeps its place", async (t) => {
  const f = await videos(t);
  Object.assign(f.ports.quota, { perCommunityDaily: 1 });
  f.service.ports.video!.pin = async () => Response.json({}, { status: 202 });
  const { id } = await f.ready({ ...upload, requestId: "pending_video" });
  assert.equal((await f.repository.get(id)).storedAt, f.now());
  const other = await f.ready({ ...upload, requestId: "other_video" });
  assert.equal(other.waitingSince, f.now());
  assert.equal(other.videoPost, undefined);
});

test("two new videos cannot both take the day's last place", async (t) => {
  const f = await videos(t);
  Object.assign(f.ports.quota, { perCommunityDaily: 1 });
  const ids: string[] = [];
  for (const requestId of ["race_video_1", "race_video_2"]) {
    const { id } = await f.reserve({ ...upload, requestId });
    await f.service.upload(id, actor, f.source);
    ids.push(id);
  }
  await Promise.all(ids.map((id) => f.service.process(id)));
  const rows = await Promise.all(ids.map((id) => f.repository.get(id)));
  assert.equal(rows.filter((row) => row.videoPost).length, 1);
  assert.ok(rows.every((row) => row.state === "publishing" || row.state === "ready"));
});

test("community and byte ceilings apply independently, including competing intents and released copies", async (t) => {
  const f = await videos(t);
  const post = await f.publish("first_post");
  const other = { accountId: "another-learner" };
  const reserve = (requestId: string) =>
    f.service.reserve(other, { ...f.intent, ...upload, requestId });
  f.ports.quota.bytesPerCommunity = f.source.length;
  await assert.rejects(reserve("too_many_bytes"), /media_capacity_full/);
  f.ports.quota.bytesPerCommunity *= 8;
  // A finished take that is not handed in holds no place, and a reservation
  // without a file holds none either. Of two files only one gets the last place.
  await f.ready({ requestId: "private_take" });
  f.ports.quota.perCommunity = 1;
  const both = await Promise.all([reserve("compete_1"), reserve("compete_2")]);
  const results = await Promise.allSettled(both.map(({ id }) => f.service.upload(id, other, f.source)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(f.reserve({ requestId: "overlapping_activity" }), /^Error: media_capacity_full_community$/);
  await assert.rejects(
    f.repository.reserve(
      {
        ...post,
        id: crypto.randomUUID(),
        accountId: "third-learner",
        requestId: "released_copy",
        performance: { referenceId: null },
        state: "publishing",
        videoPost: undefined,
      },
      f.ports.quota,
    ),
    /^Error: media_capacity_full_community$/,
  );
  f.ports.quota.perCommunity = 2;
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
  await f.pass(PUBLIC_RETENTION_MS);
  const take = await f.ready({ requestId: "private_take" });
  f.service.ports.cacheLimitBytes = 0;
  await f.service.recover();
  assert.equal(await f.media.head(post.renditionKey!), null);
  assert.equal(
    await f.cache.read(intent.uri, intent.sha256, intent.byteLength),
    undefined,
  );
  assert.ok(await f.media.head(take.renditionKey!));
  assert.equal((await f.play(post.id))?.status, 206);
  assert.ok(await f.media.head(post.renditionKey!));
  assert.equal((await f.repository.get(post.id)).renditionTrimmed, undefined);
  assert.equal(
    await f.cache.read(intent.uri, intent.sha256, intent.byteLength),
    undefined,
  );
  f.objects.set(cid, new Uint8Array(intent.byteLength));
  // Served from the restored local copy even when remote bytes are corrupt.
  assert.equal((await f.play(post.id))?.status, 206);
  await f.media.delete(post.renditionKey!);
  assert.equal((await f.play(post.id))?.status, 503);
});

// Ways restoring a missing published video on playback can go wrong:
// 1. Overlapping requests (HEAD + ranges) each download the full MP4 again.
// 2. Subsequent ranges keep hitting storage instead of the restored local copy.
// 3. A withdrawn, revoked, blocked-author or on-chain-hidden clip comes back
//    onto disk during a fetch or while bucket.put is in flight.
// 4. A disk with no upload room writes the video anyway instead of streaming.
// 5. The 30-day sweep still deletes videos when disk room is available or unread.
async function waitForBarrier(
  barrier: Promise<void>,
  initiating: Promise<unknown>,
  label: string,
  timeoutMs = 5_000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      barrier,
      initiating.then(
        () => {
          throw new Error(`${label} finished before reaching barrier`);
        },
        (error) => {
          throw new Error(`${label} rejected before reaching barrier: ${String(error)}`);
        },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("a trimmed video is fetched once across concurrent requests, kept again, and served locally", async (t) => {
  const f = await videos(t);
  const post = await f.publish("coalesced_video");
  const intent = post.videoPost!.video;
  const cid = intent.uri.slice(7);
  await f.pass(PUBLIC_RETENTION_MS);
  f.service.ports.cacheLimitBytes = 0;
  await f.service.recover();
  assert.equal(await f.media.head(post.renditionKey!), null);
  assert.equal((await f.repository.get(post.id)).renditionTrimmed, true);

  let remoteReads = 0;
  const counts = { fullReads: 0, rangeReads: 0 };
  const countingBucket = new Proxy(f.media, {
    get(target, prop) {
      if (prop === "get") {
        return async (asked: string, options?: R2GetOptions) => {
          if (asked === post.renditionKey) {
            if (options && "range" in options && options.range) counts.rangeReads++;
            else counts.fullReads++;
          }
          return target.get(asked, options);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  f.service.ports.bucket = countingBucket;
  const backgroundWork: Promise<unknown>[] = [];
  f.service.ports.background = (work) => {
    backgroundWork.push(work);
  };
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { transport } = f.service.ports.video!.reads;
  f.service.ports.video!.reads.transport = async (request) => {
    remoteReads++;
    started.resolve();
    await release.promise;
    return transport!(request);
  };
  const first = f.http(`/api/media/${post.id}/playback`, null, {
    method: "HEAD",
  });
  let second: ReturnType<typeof f.http> | undefined;
  let third: ReturnType<typeof f.http> | undefined;
  try {
    await waitForBarrier(started.promise, first, "first video miss");
    second = f.http(`/api/media/${post.id}/playback`, null, {
      headers: { range: "bytes=0-4" },
    });
    third = f.http(`/api/media/${post.id}/playback`, null, {
      headers: { range: "bytes=5-9" },
    });
    await waitForSharedDownloadWaiters(countingBucket, 2, 5_000);
  } finally {
    release.resolve();
  }
  const [headRes, range1, range2] = await Promise.all([first, second!, third!]);
  await Promise.all(backgroundWork);
  assert.ok(backgroundWork.length >= 1, "shared download is registered with waitUntil");
  assert.deepEqual(
    [headRes?.status, range1?.status, range2?.status],
    [200, 206, 206],
  );
  assert.equal(await range1?.text(), "local");
  assert.equal(remoteReads, 1, "concurrent misses wait for one fetch");
  assert.deepEqual(counts, { fullReads: 1, rangeReads: 0 });
  assert.ok(await f.media.head(post.renditionKey!));
  assert.equal((await f.repository.get(post.id)).renditionTrimmed, undefined);
  assert.equal(
    await f.cache.read(intent.uri, intent.sha256, intent.byteLength),
    undefined,
  );

  // Subsequent seeks use the remembered verified copy via range streaming without re-hashing.
  f.objects.delete(cid);
  const warm = await f.play(post.id);
  assert.equal(warm?.status, 206);
  assert.equal(await warm?.text(), "local");
  assert.equal(remoteReads, 1);
  assert.deepEqual(
    counts,
    { fullReads: 1, rangeReads: 1 },
    "seek after write-back must stream from remembered local R2 without re-reading the whole file",
  );
});

test("a withdrawn shared video download answers all waiting viewers once without retrying", async (t) => {
  const f = await videos(t);
  const post = await f.publish("withdrawn_shared_video");
  const key = post.renditionKey!;
  const cid = post.videoPost!.video.uri.slice(7);
  const savedBytes = f.objects.get(cid)!;
  await f.pass(PUBLIC_RETENTION_MS);
  f.service.ports.cacheLimitBytes = 0;
  await f.service.recover();
  assert.equal(await f.media.head(key), null);

  let remoteReads = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { transport } = f.service.ports.video!.reads;
  f.service.ports.video!.reads.transport = async (request) => {
    const url = new URL(request.url);
    if (url.pathname.slice(6) === cid) {
      remoteReads++;
      started.resolve();
      await release.promise;
    }
    return transport!(request);
  };

  const first = f.http(`/api/media/${post.id}/playback`, null, {
    headers: { range: "bytes=0-4" },
  });
  let second: ReturnType<typeof f.http> | undefined;
  try {
    await waitForBarrier(started.promise, first, "first viewer on withdrawn video");
    second = f.http(`/api/media/${post.id}/playback`, null, {
      headers: { range: "bytes=5-9" },
    });
    await waitForSharedDownloadWaiters(f.media, 1, 5_000);
    await f.service.withdraw(post.id, actor);
    f.objects.set(cid, savedBytes);
  } finally {
    release.resolve();
  }
  const [res1, res2] = await Promise.all([first, second!]);
  assert.deepEqual([res1?.status, res2?.status], [410, 410]);
  assert.equal(remoteReads, 1, "waiting viewers must receive the refusal without a second download");
  assert.equal(await f.media.head(key), null);
});

test("a withdrawn, revoked, blocked or hidden video never comes back onto disk", async (t) => {
  for (const kind of ["withdrawn", "revoked", "blocked", "hidden", "put_race"] as const) {
    await t.test(kind, async (st) => {
      const f = await videos(st);
      const post = await f.publish(`gone_${kind}`);
      const key = post.renditionKey!;
      await f.pass(PUBLIC_RETENTION_MS);
      f.service.ports.cacheLimitBytes = 0;
      await f.service.recover();
      assert.equal(await f.media.head(key), null);

      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { reads } = f.service.ports.video!;
      const { transport } = reads;
      const cid = post.videoPost!.video.uri.slice(7);
      const savedBytes = f.objects.get(cid)!;
      if (kind !== "put_race") {
        reads.transport = async (request) => {
          const url = new URL(request.url);
          if (url.pathname.slice(6) === cid) {
            started.resolve();
            await release.promise;
          }
          return transport!(request);
        };
      } else {
        const realBucket = f.ports.bucket;
        let raced = false;
        f.ports.bucket = new Proxy(realBucket, {
          get(target, prop) {
            if (prop === "put") {
              return async (...args: Parameters<R2Bucket["put"]>) => {
                if (!raced && args[0] === key) {
                  raced = true;
                  // Withdrawal and local erasure complete before the late put lands.
                  await f.service.withdraw(post.id, actor);
                }
                return target.put(...args);
              };
            }
            const value = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }

      const playing = f.play(post.id);
      try {
        if (kind !== "put_race") {
          await waitForBarrier(started.promise, playing, `${kind} video fetch`);
          if (kind === "withdrawn") {
            await f.service.withdraw(post.id, actor);
            // Simulate a public gateway still serving cached bytes after unpin.
            f.objects.set(cid, savedBytes);
          } else if (kind === "revoked") {
            f.service.ports.reviewAuthority = async () => true;
            await f.service.revoke(post.id, reviewer);
            f.objects.set(cid, savedBytes);
          } else if (kind === "blocked") {
            f.service.ports.active = async () => false;
          } else if (kind === "hidden") {
            // Hide on-chain while leaving the local D1 row ready and gateway bytes readable.
            const saved = await f.db
              .prepare("SELECT revision,state,expires_at,ready_at,body FROM community_media WHERE id=?")
              .bind(post.id)
              .first<{ revision: number; state: string; expires_at: number; ready_at: number; body: string }>();
            await f.service.withdraw(post.id, actor);
            f.posts.mine();
            f.objects.set(cid, savedBytes);
            await f.db
              .prepare("UPDATE community_media SET revision=?,state=?,expires_at=?,ready_at=?,body=? WHERE id=?")
              .bind(saved!.revision, saved!.state, saved!.expires_at, saved!.ready_at, saved!.body, post.id)
              .run();
          }
        }
      } finally {
        release.resolve();
      }
      const response = await playing;
      if (kind === "hidden") {
        assert.equal(response?.status, 503);
        assert.equal(
          (JSON.parse(await response!.text()) as { error?: string }).error,
          "video_post_unavailable",
        );
      } else {
        assert.ok(
          response && (response.status === 404 || response.status === 410),
          `expected refusal for ${kind}, got ${response?.status}`,
        );
      }
      assert.equal(
        await f.media.head(key),
        null,
        `no local bytes may remain for ${kind}`,
      );
    });
  }
});

test("without write-back room a missing video still plays without keeping a local copy", async (t) => {
  const f = await videos(t);
  const post = await f.publish("no_room_video");
  const intent = post.videoPost!.video;
  await f.pass(MEDIA_CACHE_MIN_AGE_MS);
  f.service.ports.cacheLimitBytes = 0;
  await f.service.recover();
  assert.equal(await f.media.head(post.renditionKey!), null);
  f.service.ports.room = async () => WRITE_BACK_ROOM_MIN + intent.byteLength - 1;
  const response = await f.play(post.id);
  assert.equal(response?.status, 206);
  assert.equal(await response?.text(), "local");
  assert.equal(await f.media.head(post.renditionKey!), null);
  assert.equal((await f.repository.get(post.id)).renditionTrimmed, true);

  // At or above 5 GiB + 256 MiB + size, it writes back and stays local.
  f.service.ports.room = async () => WRITE_BACK_ROOM_MIN + intent.byteLength;
  const kept = await f.play(post.id);
  assert.equal(kept?.status, 206);
  assert.ok(await f.media.head(post.renditionKey!));
  assert.equal((await f.repository.get(post.id)).renditionTrimmed, undefined);
});

test("published videos stay past 30 days while under the cap and room stays available, and trim when disk room is low", async (t) => {
  const f = await videos(t);
  const post = await f.publish("room_gated_video");
  let pinCalls = 0;
  let readCalls = 0;
  const video = f.service.ports.video!;
  const { pin } = video;
  const { transport } = video.reads;
  video.pin = async (request) => {
    pinCalls++;
    return pin(request);
  };
  video.reads.transport = async (request) => {
    readCalls++;
    return transport!(request);
  };
  await f.pass(PUBLIC_RETENTION_MS + 86_400_000);

  // Under cap and room above POST_ROOM_LOW: nothing leaves and storage is never asked.
  f.service.ports.diskRoom = async () => POST_ROOM_LOW;
  await f.service.recover();
  assert.ok(await f.media.head(post.renditionKey!));
  assert.deepEqual([pinCalls, readCalls], [0, 0]);

  // Host did not answer or threw: in doubt it stays.
  f.service.ports.diskRoom = async () => undefined;
  await f.service.recover();
  assert.ok(await f.media.head(post.renditionKey!));
  f.service.ports.diskRoom = async () => {
    throw new Error("socket unavailable");
  };
  await f.service.recover();
  assert.ok(await f.media.head(post.renditionKey!));
  assert.deepEqual([pinCalls, readCalls], [0, 0]);

  // Below POST_ROOM_LOW: trims old videos under the three checks, but never drops
  // anything posted, fetched back or played within the last seven days.
  const fresh = await f.publish("fresh_low_disk_video");
  pinCalls = 0;
  readCalls = 0;
  f.service.ports.diskRoom = async () => POST_ROOM_LOW - 1;
  await f.service.recover();
  assert.equal(await f.media.head(post.renditionKey!), null);
  assert.equal((await f.repository.get(post.id)).renditionTrimmed, true);
  assert.equal(pinCalls, 2);
  assert.equal(readCalls, 1);

  // Even at 0 upload room and one millisecond short of 7 days, the fresh video stays.
  pinCalls = 0;
  readCalls = 0;
  f.service.ports.diskRoom = async () => 0;
  await f.service.recover();
  assert.ok(await f.media.head(fresh.renditionKey!));
  await f.pass(MEDIA_CACHE_MIN_AGE_MS - 1);
  await f.service.recover();
  assert.ok(await f.media.head(fresh.renditionKey!));
  assert.deepEqual([pinCalls, readCalls], [0, 0]);

  // Once 7 full days have passed with no play, low disk room trims it.
  await f.pass(1);
  await f.service.recover();
  assert.equal(await f.media.head(fresh.renditionKey!), null);
  assert.equal((await f.repository.get(fresh.id)).renditionTrimmed, true);
});

test("dropping a published video from disk immediately ends its 1-hour warm verification entry", async (t) => {
  const f = await videos(t);
  const post = await f.publish("warm_then_dropped");
  const key = post.renditionKey!;
  const savedHead = await f.media.head(key);
  assert.ok(savedHead);

  const counts = { fullReads: 0, rangeReads: 0, headReads: 0 };
  let corruptWithSameMeta = false;
  const realBucket = f.media;
  f.service.ports.bucket = new Proxy(realBucket, {
    get(target, prop) {
      if (prop === "head") {
        return async (asked: string) => {
          if (asked === key) {
            counts.headReads++;
            if (corruptWithSameMeta) return savedHead;
          }
          return target.head(asked);
        };
      }
      if (prop === "get") {
        return async (asked: string, options?: R2GetOptions) => {
          if (asked === key) {
            const isRange = Boolean(options && "range" in options && options.range);
            if (isRange) counts.rangeReads++;
            else counts.fullReads++;
            if (corruptWithSameMeta) {
              const flipped = new Uint8Array(savedHead.size).fill(0xff);
              return {
                etag: savedHead.etag,
                version: savedHead.version,
                size: savedHead.size,
                body: new Response(flipped).body!,
              } as unknown as R2ObjectBody;
            }
          }
          return target.get(asked, options);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  // 1. Advance past retention first, then warm #702's 1-hour entry with HEAD
  // (which warms verification without counting as a user play) so the drop and
  // post-drop check stay strictly inside that 1-hour window.
  await f.pass(PUBLIC_RETENTION_MS);
  assert.equal((await f.http(`/api/media/${post.id}/playback`, null, { method: "HEAD" }))?.status, 200);
  assert.deepEqual([counts.fullReads, counts.headReads], [1, 0]);
  assert.equal((await f.http(`/api/media/${post.id}/playback`, null, { method: "HEAD" }))?.status, 200);
  assert.deepEqual([counts.fullReads, counts.headReads], [1, 1]);

  // 2. Dropping the local copy 1 second later ends the 1-hour warm entry immediately.
  f.setNow(f.now() + 1_000);
  f.service.ports.diskRoom = async () => POST_ROOM_LOW - 1;
  await f.service.recover();
  assert.equal(await realBucket.head(key), null);

  // 3. One second after dropping (still strictly inside the 1-hour TTL) with corrupt bytes
  // reusing the old ETag/version/size, HEAD and GET must not use the dropped warm entry.
  f.setNow(f.now() + 1_000);
  counts.fullReads = 0;
  counts.rangeReads = 0;
  counts.headReads = 0;
  corruptWithSameMeta = true;
  const headRes = await f.http(`/api/media/${post.id}/playback`, null, { method: "HEAD" });
  assert.equal(headRes?.status, 200);
  assert.deepEqual([counts.headReads, counts.rangeReads, counts.fullReads], [0, 0, 1]);

  corruptWithSameMeta = false;
  const restored = await f.play(post.id);
  assert.equal(restored?.status, 206);
  assert.equal(await restored?.text(), "local");
});

// How deleting the local copy after 30 days can still lose a video:
// 1. Nobody looked whether the pinned copy is there, or it is another file.
// 2. One that is missing holds up the others, or its notice comes every minute.
// 3. It is never looked for again, so the disk keeps it after it is back.
// 4. A video whose local copy is gone is downloaded again on every sweep.
test("the local copy of a video stays until its pinned copy was read back", async (t) => {
  const f = await videos(t);
  const posts = [await f.publish("video_one"), await f.publish("video_two"), await f.publish("video_three")];
  const cid = (post: (typeof posts)[number]) => post.videoPost!.video.uri.slice(7);
  // The fixture renders one file for every video, so they share one pin.
  assert.equal(new Set(posts.map(cid)).size, 1);
  const pinned = f.objects.get(cid(posts[0]!))!;
  const notices: { event: string; mediaId: string }[] = [];
  t.mock.method(console, "warn", (line: string) => notices.push(JSON.parse(line)));
  let reads = 0;
  const { reads: content } = f.service.ports.video!;
  const { transport } = content;
  content.transport = (request) => (reads++, transport!(request));
  const local = async () => {
    let count = 0;
    for (const post of posts) if (await f.media.head(post.renditionKey!)) count++;
    return count;
  };
  const sweeps = async (count: number) => {
    for (let i = 0; i < count; i++) await f.service.recover();
  };

  f.service.ports.cacheLimitBytes = 0;
  await f.pass(PUBLIC_RETENTION_MS);
  f.objects.delete(cid(posts[0]!));
  await sweeps(1);
  f.objects.set(cid(posts[0]!), new Uint8Array(pinned.length));
  await sweeps(5);
  assert.equal(await local(), 3);
  for (const post of posts) assert.equal((await f.play(post.id))?.status, 206);
  assert.deepEqual(
    notices.map(({ event, mediaId }) => [event, mediaId]).sort(),
    posts.map(({ id }) => ["video_pinned_copy_unreadable", id]).sort(),
    "one notice for each video",
  );

  // Back again: because all three were just played, they stay protected for 7 days.
  f.objects.set(cid(posts[0]!), pinned);
  await f.pass(86_400_000);
  await sweeps(3);
  assert.equal(await local(), 3);
  // Once 7 days pass since those plays, every local copy goes, one with each sweep.
  await f.pass(MEDIA_CACHE_MIN_AGE_MS);
  await sweeps(3);
  assert.equal(await local(), 0);
  assert.equal(notices.length, 3);
  // Once trimmed, further sweeps never download missing copies again.
  reads = 0;
  await sweeps(3);
  assert.equal(reads, 0);
  // Playing restores them again; while under the cap, sweeps leave them alone.
  f.service.ports.cacheLimitBytes = undefined;
  for (const post of posts) assert.equal((await f.play(post.id))?.status, 206);
  reads = 0;
  await sweeps(3);
  assert.equal(reads, 0);
});

// How a gateway's answer can still cost the last copy of a video:
// 1. The bucket in use does not have the file: it was changed, or the file went there.
// 2. The storage does not answer, or there is no pin service, and that counts as a yes.
// 3. The bucket has it, but nobody can read it from outside, and it goes all the same.
// 4. The question is repeated every minute, or never again.
// 5. The file stays, but its bytes no longer count, so uploads are promised its room.
// 6. A pin that is not finished, or not of the whole file, counts as the file, or
//    an answer that is cut off, says more or names the file twice.
// 7. The bucket is changed while the file is read back, and the old answer deletes it.
// 8. Noting the deletion makes the record another one, so a play under way fails.
test("the local copy of a video stays until the bucket in use has the file", async (t) => {
  const f = await videos(t);
  const post = await f.publish("ordinary_video");
  const { uri } = post.videoPost!.video, cid = uri.slice(7);
  const file = f.objects.get(cid)!;

  // The real pin service and vault. Only Filebase is simulated, a bucket for each token.
  const installationId = "fixture-video-own-copy";
  const host = await communityStorageHost(installationId);
  t.after(() => host.close());
  const buckets: Record<string, string[]> = { "earlier-bucket": [cid], "bucket-in-use": [] };
  let offline = false, answer: (() => Response) | undefined;
  const asked: string[] = [];
  const send = async (request: Request) => {
    const url = new URL(request.url), token = request.headers.get("authorization")!.slice("Bearer ".length);
    assert.equal(url.pathname, "/api/v0/pin/ls", "the question changes nothing in the bucket");
    if (url.searchParams.has("arg")) {
      asked.push(token);
      if (answer) return answer();
    }
    return offline ? new Response(null, { status: 503 }) : filebasePinLs(url, buckets[token]!);
  };
  const { lease, channel } = host, stateRoot = join(host.root, "pins");
  const vault = await openCommunityMediaVault({ stateRoot, lease, channel, keyRef: "community-media", keyGeneration: 1, installationId, send });
  for (const [index, token] of Object.keys(buckets).entries())
    assert.equal((await vault.checkAndSave({ requestId: `${index}`.repeat(32), token, baseGeneration: index || null })).state, "saved");
  const pins = await openCommunityPinExecutor({ stateRoot, lease, vault, installationId, send });
  t.after(() => pins.close());
  const video = f.service.ports.video!, { config } = video.posting();
  const service = (request: Request) => pins.held(request, config);

  const notices: string[] = [];
  t.mock.method(console, "warn", (line: string) => {
    const { event, mediaId } = JSON.parse(line);
    assert.equal(mediaId, post.id);
    notices.push(event);
  });
  f.ports.quota.bytesPerCommunity = post.rendition!.bytes + f.source.length - 1;
  let uploads = 0;
  const reserveNext = () => f.reserve({ ...upload, requestId: `room_probe_${++uploads}` });
  /** Next due retry under exponential backoff: three sweeps, one of which asks. */
  const nextDay = async () => {
    await f.pass(notices.length ? refusalBackoffMs(notices.length) : PUBLIC_RETENTION_MS);
    for (let i = 0; i < 3; i++) await f.service.recover();
    return notices.at(-1);
  };
  const kept = async (when: string) => {
    assert.ok(await f.media.head(post.renditionKey!), when);
    await assert.rejects(reserveNext(), /^Error: media_capacity_full$/, when);
  };

  video.pin = service;
  f.service.ports.cacheLimitBytes = 0;
  assert.equal(await nextDay(), "video_missing_in_storage");
  await kept("only the earlier bucket and the gateway have it");
  buckets["bucket-in-use"] = [cid];
  offline = true;
  assert.equal(await nextDay(), "video_storage_unconfirmed");
  await kept("the storage does not answer");
  offline = false;
  video.pin = async () => { throw Error("no pin service"); };
  assert.equal(await nextDay(), "video_storage_unconfirmed");
  await kept("the pin service does not answer");
  video.pin = service;
  f.objects.delete(cid);
  assert.equal(await nextDay(), "video_pinned_copy_unreadable");
  await kept("nobody can read it from outside");
  f.objects.set(cid, file);
  const pin = (Type: string, status = 200) => () => Response.json({ Keys: { [cid]: { Type } } }, { status });
  const entry = `"${cid}":{"Type":"recursive"}`, text = (body: string) => () => new Response(body);
  for (const [when, found] of [["accepted", pin("recursive", 202)], ["first block only", pin("direct")], ["part of another", pin("indirect")],
    ["cut off after the entry", text(`{"Keys":{${entry},`)], ["more than the list", text(`{"Keys":{${entry}},"Status":"pinning"}`)],
    ["named twice", text(`{"Keys":{${entry},${entry}}}`)]] as const) {
    answer = found;
    assert.equal(await nextDay(), "video_storage_unconfirmed");
    await kept(when);
  }
  answer = undefined;
  const { transport } = video.reads;
  video.reads.transport = (request) => {
    buckets["bucket-in-use"] = [];
    return transport!(request);
  };
  assert.equal(await nextDay(), "video_missing_in_storage");
  await kept("the bucket changed during the reading");
  video.reads.transport = transport;
  buckets["bucket-in-use"] = [cid];
  assert.equal(notices.length, 11, "one try a day");

  const { revision } = await f.repository.get(post.id);
  await nextDay();
  assert.equal(notices.length, 11);
  assert.equal((await f.repository.get(post.id)).revision, revision);
  assert.equal(await f.media.head(post.renditionKey!), null);
  assert.equal((await reserveNext()).state, "uploading");
  assert.equal((await f.play(post.id))?.status, 206);
  assert.deepEqual(new Set(asked), new Set(["bucket-in-use"]));
});

test("a video that the index has lost is asked for, and named every day until the storage has it and it reads back", async (t) => {
  const f = await videos(t);
  const post = await f.publish("ordinary_video"), video = f.service.ports.video!;
  const cid = post.videoPost!.video.uri.slice(7), file = f.objects.get(cid)!;
  await f.media.delete(post.renditionKey!);
  let storage = "missing";
  video.pin = async () => Response.json({ storage });
  const notices: string[] = [];
  t.mock.method(console, "warn", (line: string) => { notices.push(JSON.parse(line).event); });
  const trimmed = async () => (await f.repository.get(post.id)).renditionTrimmed === true;
  f.service.ports.cacheLimitBytes = 0;
  await f.pass(PUBLIC_RETENTION_MS);
  for (let day = 1; day <= 2; day++) {
    for (let i = 0; i < 3; i++) await f.service.recover();
    assert.deepEqual([notices.length, await trimmed()], [day, false]);
    await f.pass(refusalBackoffMs(day));
  }
  assert.deepEqual(new Set(notices), new Set(["video_missing_in_storage"]));
  // Listed in storage, but missing or corrupt on readback: keep the warning until it reads back.
  storage = "held";
  f.objects.delete(cid);
  await f.service.recover();
  assert.deepEqual([notices.at(-1), await trimmed()], ["video_pinned_copy_unreadable", false]);
  await f.pass(refusalBackoffMs(3));
  f.objects.set(cid, new Uint8Array(file.length));
  await f.service.recover();
  assert.deepEqual([notices.at(-1), await trimmed()], ["video_pinned_copy_unreadable", false]);
  await f.pass(refusalBackoffMs(4));
  // Storage drops the pin during readback: keep the warning.
  f.objects.set(cid, file);
  const { transport } = video.reads;
  video.reads.transport = (request) => {
    storage = "missing";
    return transport!(request);
  };
  await f.service.recover();
  assert.deepEqual([notices.at(-1), await trimmed()], ["video_missing_in_storage", false]);
  video.reads.transport = transport;
  storage = "held";
  await f.pass(refusalBackoffMs(5));
  await f.service.recover();
  assert.deepEqual([notices.length, await trimmed()], [5, true]);
});

test("the local copy stays when storage loses the file during the local look", async (t) => {
  const f = await videos(t);
  const post = await f.publish("ordinary_video"), video = f.service.ports.video!;
  let storage = "held", reads = 0;
  video.pin = async () => Response.json({ storage });
  const { transport } = video.reads;
  video.reads.transport = (request) => (reads++, transport!(request));
  const { bucket } = f.ports;
  f.ports.bucket = new Proxy(bucket, {
    get(real, name) {
      const value: unknown = Reflect.get(real, name);
      if (typeof value !== "function") return value;
      if (name !== "head" && name !== "get") return value.bind(real);
      return async (key: string) => {
        if (key === post.renditionKey) storage = "missing";
        return name === "head" ? real.head(key) : real.get(key);
      };
    },
  });
  const notices: string[] = [];
  t.mock.method(console, "warn", (line: string) => { notices.push(JSON.parse(line).event); });
  f.service.ports.cacheLimitBytes = 0;
  await f.pass(PUBLIC_RETENTION_MS);
  await f.service.recover();
  assert.deepEqual(notices, ["video_missing_in_storage"]);
  assert.equal(reads, 0);
  assert.ok(await f.media.head(post.renditionKey!), "local copy stays when pin vanishes during head");
  assert.equal((await f.repository.get(post.id)).renditionTrimmed, undefined);
});

test("a video withdrawn before readback is left alone without fetching it back", async (t) => {
  for (const missingLocal of [true, false]) {
    const f = await videos(t);
    const post = await f.publish("withdrawn_" + missingLocal), video = f.service.ports.video!;
    if (missingLocal) await f.media.delete(post.renditionKey!);
    const pending: Promise<unknown>[] = [];
    f.service.ports.background = (work) => { pending.push(work); };
    let releaseErase!: () => void;
    const eraseGate = new Promise<void>((resolve) => { releaseErase = resolve; });
    let reads = 0, withdrew = false;
    const { transport } = video.reads;
    video.reads.transport = (request) => (reads++, transport!(request));
    const { pin } = video;
    video.pin = async (request) => {
      if (!withdrew) {
        withdrew = true;
        await f.service.withdraw(post.id, actor);
        return Response.json({ storage: "held" });
      }
      await eraseGate;
      return pin(request);
    };
    try {
      f.service.ports.cacheLimitBytes = 0;
      await f.pass(PUBLIC_RETENTION_MS);
      await f.service.recover();
      assert.equal(withdrew, true);
      assert.equal(reads, 0, `missingLocal=${missingLocal}: withdrawn video must not be read back`);
      const current = await f.repository.get(post.id);
      assert.equal(current.state, "withdrawn");
      assert.equal(current.renditionTrimmed, undefined);
    } finally {
      releaseErase();
      await Promise.allSettled(pending);
    }
  }
});

test("videos that stay for good keep no other from its turn, however long a round of all pages takes", async (t) => {
  const f = await videos(t);
  const posts = [await f.publish("video_one"), await f.publish("video_two"), await f.publish("video_three")]
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const last = posts[2]!, video = f.service.ports.video!;
  t.mock.method(console, "warn", () => {});
  // The two that come first are only in a former bucket.
  video.pin = async (request) => {
    const frame = await request.arrayBuffer();
    const { message } = JSON.parse(new TextDecoder().decode(frame.slice(4)));
    return Response.json({ storage: message.scope.postId === last.videoPost!.postId ? "held" : "missing" });
  };
  f.service.ports.cacheLimitBytes = 0;
  await f.pass(PUBLIC_RETENTION_MS);
  for (let round = 0; round < 3; round++) {
    await f.service.recover();
    await f.pass(86_400_000);
  }
  const there = await Promise.all(posts.map(async (post) => !!(await f.media.head(post.renditionKey!))));
  assert.deepEqual(there, [true, true, false]);
});

test("a video whose deletion fails waits a day behind the others, with one notice", async (t) => {
  const f = await videos(t);
  const posts = [await f.publish("video_one"), await f.publish("video_two"), await f.publish("video_three")]
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const first = posts[0]!, { bucket } = f.ports;
  const notices: unknown[] = [];
  t.mock.method(console, "warn", (line: string) => {
    const { event, mediaId } = JSON.parse(line);
    notices.push([event, mediaId]);
  });
  let broken = true, tries = 0;
  f.ports.bucket = new Proxy(bucket, {
    get(real, name) {
      const value: unknown = Reflect.get(real, name);
      if (typeof value !== "function") return value;
      if (name !== "delete") return value.bind(real);
      return async (keys: string | string[]) => {
        if (keys === first.renditionKey) {
          tries++;
          if (broken) throw Error("storage failed");
        }
        return real.delete(keys);
      };
    },
  });
  const there = () => Promise.all(posts.map(async (post) => !!(await f.media.head(post.renditionKey!))));
  f.service.ports.cacheLimitBytes = 0;
  await f.pass(PUBLIC_RETENTION_MS);
  for (let sweep = 0; sweep < 3; sweep++) await f.service.recover();
  assert.deepEqual(await there(), [true, false, false]);
  assert.equal(tries, 1);
  assert.deepEqual(notices, [["video_local_copy_not_deleted", first.id]]);
  broken = false;
  await f.pass(86_400_000);
  await f.service.recover();
  assert.deepEqual(await there(), [false, false, false]);
  assert.equal(notices.length, 1);
});

// How one slow deletion can hold up the scheduler: each step has a limit of its own,
// and together they outlast its 30 seconds, or a step is not ended at all.
test("both questions and the reading of one deletion share one time limit", { timeout: 30_000 }, async (t) => {
  const f = await videos(t);
  const post = await f.publish("ordinary_video"), video = f.service.ports.video!;
  const notices: string[] = [];
  t.mock.method(console, "warn", (line: string) => notices.push(JSON.parse(line).event));
  let clockMs = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  let wakeDriver: (() => void) | undefined;
  const pokeDriver = () => {
    const fn = wakeDriver;
    wakeDriver = undefined;
    fn?.();
  };
  const waitForPoke = () =>
    new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => {
        wakeDriver = undefined;
        reject(new Error("trim_clock_driver_timeout"));
      }, 5_000);
      wakeDriver = () => {
        clearTimeout(guard);
        resolve();
      };
    });
  const trimClock = {
    now: () => clockMs,
    after(ms: number, onEnd: () => void) {
      const entry = { at: clockMs + ms, run: onEnd };
      timers.add(entry);
      pokeDriver();
      return () => {
        timers.delete(entry);
      };
    },
  };
  f.service.ports.trimClock = trimClock;
  let pinCalled = false;
  video.pin = () => {
    pinCalled = true;
    return new Promise((resolve) => {
      trimClock.after(4_500, () => resolve(Response.json({ storage: "held" })));
    });
  };
  video.reads.transport = (request) =>
    new Promise((_, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
    });
  f.service.ports.cacheLimitBytes = 0;
  await f.pass(PUBLIC_RETENTION_MS);

  let settled = false;
  const recovering = f.service.recover().finally(() => {
    settled = true;
    pokeDriver();
  });
  for (let step = 0; step < 32 && !settled; step++) {
    while (!settled && (timers.size === 0 || !pinCalled)) {
      await waitForPoke();
    }
    if (settled) break;
    let next: { at: number; run: () => void } | undefined;
    for (const entry of timers) {
      if (!next || entry.at < next.at) next = entry;
    }
    if (!next) continue;
    timers.delete(next);
    clockMs = next.at;
    next.run();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await recovering;
  assert.equal(settled, true);
  assert.equal(clockMs, 15_000, "pin and gateway retries must share one 15 s budget");
  assert.ok(await f.media.head(post.renditionKey!));
  assert.deepEqual(notices, ["video_pinned_copy_unreadable"]);
});

test("a question that nobody waits for any more ends, and a pin that has begun does not", { timeout: 30_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "held-"));
  t.after(() => rm(folder, { recursive: true }));
  const key = join(folder, "readback");
  const bounded = async <T>(work: Promise<T>, label: string, ms = 5_000): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  for (const [path, ends] of [[VIDEO_HELD_PATH, true], [VIDEO_PIN_PATH, false]] as const) {
    const begun = Promise.withResolvers<AbortSignal>(), finish = Promise.withResolvers<Response>();
    let begunSettled = false;
    const listener = await listenCommunityRelease(key, "https://fixture.test", (request) => {
      begunSettled = true;
      begun.resolve(request.signal);
      return finish.promise;
    });
    try {
      const client = http({ socketPath: communityPinSocket(key), path, method: "POST", headers: { host: "fixture.test" } });
      client.on("error", (error) => {
        if (!begunSettled) begun.reject(error);
      });
      client.end("x");
      const signal = await bounded(begun.promise, "request_begin");
      const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
      client.destroy();
      await bounded(closed, "client_close");
      if (ends && !signal.aborted) await once(signal, "abort", { signal: AbortSignal.timeout(5_000) });
      if (!ends) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(signal.aborted, ends);
    } finally {
      finish.resolve(new Response());
      await bounded(listener.close(), "listener_close");
    }
  }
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

// How a video that waits to be posted can be lost or left over:
// 1. Its limit from the upload passes while the wallet is empty or the row is
//    long, and it is erased without a word. An earlier release stored that limit.
// 2. The process stops while it is made ready, and the sweep or the renderer,
//    which reads the row itself, takes it for old.
// 3. It fails after that limit, and the notice goes in the same minute.
// 4. Nothing ends any more: uploads that never came, private takes, failed ones.
// 5. Its song is withdrawn for good, and it waits for ever.
const LONG = PUBLIC_RETENTION_MS + 86_400_000;

test("a video waits for an empty wallet or a long row as long as it takes, and is posted", async (t) => {
  const f = await videos(t);
  const { client } = f.service.ports.video!.posting(), { getBalance } = client;
  // The installed renderer's own request and checks. Only FFmpeg is a stand-in.
  const encoder = f.ports.processor!;
  f.ports.processor = new BoundMediaProcessor({
    fetch: async (input, init) =>
      communityMediaRender(
        new Request(input, { ...init, body: await new Response(init?.body).arrayBuffer() }),
        encoder,
        {
          authorize: async () => true,
          current: (_community, id) => f.repository.get(id),
          song: async () => f.song,
          now: f.now,
        },
      ),
  });
  client.getBalance = async () => 0n;
  const unpaid = await f.ready({ ...upload, requestId: "empty_wallet" });
  assert.deepEqual([unpaid.state, unpaid.videoPost], ["publishing", undefined]);
  // The owner's page counts what waits for the wallet by this code.
  assert.equal(unpaid.error, "publication_publisher_balance_low");
  Object.assign(f.ports.quota, { perCommunityDaily: 1 });
  await f.repository.save(unpaid, { storedAt: f.now() });
  const inRow = await f.ready({ ...upload, requestId: "long_row" });
  assert.equal(inRow.waitingSince, f.now());
  await f.repository.save(await f.repository.get(unpaid.id), { storedAt: undefined });
  // An earlier release stored this limit for both.
  const old = f.now() + PUBLIC_RETENTION_MS;
  for (const { id } of [unpaid, inRow])
    await f.repository.save(await f.repository.get(id), { expiresAt: old });
  // The process stopped in the middle of this one, and this one never arrived.
  const stopped = await f.reserve({ ...upload, requestId: "stopped_midway" });
  await f.service.upload(stopped.id, actor, f.source);
  await f.repository.save(await f.repository.get(stopped.id), {
    state: "processing", claim: "gone", leaseUntil: f.now() + 1, attempts: 1,
  });
  const unsent = await f.reserve({ ...upload, requestId: "never_arrived" });
  const take = await f.ready({ requestId: "private_take" });

  f.setNow(f.now() + LONG);
  const woken: string[] = [];
  f.ports.enqueue = async (id: string) => void woken.push(id);
  await f.service.recover();
  for (const { id } of [unsent, take])
    assert.equal((await f.repository.get(id)).state, "expired");
  for (const { id } of [unpaid, inRow])
    assert.equal((await f.repository.get(id)).expiresAt, Number.MAX_SAFE_INTEGER);
  const kept = [unpaid.id, inRow.id, stopped.id].sort();
  assert.deepEqual([...woken].sort(), kept);
  const { items } = await f.service.ownerVideos(actor);
  assert.deepEqual(items.map(({ id }) => id).sort(), kept);
  for (const id of kept)
    assert.ok(["processing", "queued"].includes((await f.service.status(id, actor)).state));

  client.getBalance = getBalance;
  f.ports.quota = { ...f.ports.quota, perCommunityDaily: 10 } as typeof f.ports.quota;
  for (const id of kept) {
    await f.service.process(id);
    f.posts.mine();
    await f.service.process(id);
    const posted = await f.repository.get(id);
    assert.equal(posted.state, "ready");
    assert.ok(posted.videoPost?.transactionHash);
  }
});

test("a video that fails late is told to its author for thirty days, and then goes", async (t) => {
  const f = await videos(t);
  // It has the parts of a video, so its file stays for another try.
  const source = new TextEncoder().encode("....ftypisom....moov....");
  const { id } = await f.reserve({
    ...upload, requestId: "fails_late", bytes: source.length, recordingSha256: await sha256(source),
  });
  await f.service.upload(id, actor, source);
  f.setNow(f.now() + LONG);
  f.ports.processor = { render: async () => { throw new MediaError("media_video_invalid", 422); } };
  await f.service.process(id);
  const told = async () => (await f.repository.failedVideos(actor.accountId, 5)).map((video) => video.id);
  const files = async () => (await f.media.list({ prefix: f.service.prefix(id) })).objects.length;
  for (const later of [0, PUBLIC_RETENTION_MS - 1]) {
    f.setNow(f.now() + later);
    await f.service.recover();
    assert.deepEqual(await told(), [id]);
    const status = await f.service.status(id, actor);
    assert.deepEqual([status.state, status.canRetry], ["failed", true]);
    assert.equal(await files(), 1);
  }
  f.setNow(f.now() + 1);
  await f.service.recover();
  assert.deepEqual(await told(), []);
  assert.equal(await files(), 0);
});

test("a waiting video whose song was withdrawn fails with that reason", async (t) => {
  const f = await videos(t);
  const { client } = f.service.ports.video!.posting();
  client.getBalance = async () => 0n;
  const { id } = await f.ready({ ...upload, requestId: "song_goes" });
  f.setNow(f.now() + LONG);
  const { song } = f.service.ports;
  f.service.ports.song = async (...asked) => ({ ...(await song(...asked)), withdrawn: true });
  await f.service.process(id);
  const [failed] = await f.repository.failedVideos(actor.accountId, 5);
  assert.deepEqual([failed?.id, failed?.error], [id, "song_withdrawn"]);
  await f.service.recover();
  assert.equal((await f.service.status(id, actor)).state, "failed");
});

test("evicts least-recently-played published videos and finished routines first, skips routinePending, and restores evicted routines", async (t) => {
  const f = await videos(t);
  const olderVideo = await f.publish("lru_older_video");
  f.setNow(f.now() + 1_000);
  const newerVideo = await f.publish("lru_newer_video");
  f.setNow(f.now() + 1_000);
  const finishedRoutine = await f.publish("lru_finished_routine", true);
  f.setNow(f.now() + 1_000);
  const pendingBase = await f.publish("lru_pending_routine", true);
  const pendingRoutine = await f.repository.save(pendingBase, {
    videoPost: { ...pendingBase.videoPost!, routinePending: true },
  });

  // Play olderVideo (GET, then 304) so it becomes the most recently used.
  f.setNow(f.now() + 10_000);
  assert.equal((await f.play(olderVideo.id))?.status, 206);
  f.setNow(f.now() + 10_000);
  const notModified = await f.http(`/api/media/${olderVideo.id}/playback`, null, {
    headers: { "if-none-match": `"${olderVideo.rendition!.sha256}"` },
  });
  assert.equal(notModified?.status, 304);

  // Within 7 days of posting or playing, nothing drops even at cacheLimitBytes = 0 or diskRoom = 0.
  f.service.ports.cacheLimitBytes = 0;
  f.service.ports.diskRoom = async () => 0;
  await f.service.recover();
  assert.ok(await f.media.head(newerVideo.renditionKey!));
  assert.ok(await f.media.head(finishedRoutine.renditionKey!));
  assert.ok(await f.media.head(olderVideo.renditionKey!));
  f.service.ports.diskRoom = undefined;

  // After 7 days, cap at 2 items: newerVideo (least recently used) leaves first; next sweep stops.
  await f.pass(MEDIA_CACHE_MIN_AGE_MS);
  f.service.ports.cacheLimitBytes = 2 * f.source.length;
  await f.service.recover();
  assert.equal(await f.media.head(newerVideo.renditionKey!), null);
  assert.equal((await f.repository.get(newerVideo.id)).renditionTrimmed, true);
  assert.ok(await f.media.head(finishedRoutine.renditionKey!));
  assert.ok(await f.media.head(olderVideo.renditionKey!));
  assert.ok(await f.media.head(pendingRoutine.renditionKey!));
  await f.service.recover();
  assert.ok(await f.media.head(finishedRoutine.renditionKey!));

  // Cap at 1 item: finishedRoutine (older than played olderVideo) leaves next.
  f.service.ports.cacheLimitBytes = f.source.length;
  await f.service.recover();
  assert.equal(await f.media.head(finishedRoutine.renditionKey!), null);
  assert.equal((await f.repository.get(finishedRoutine.id)).renditionTrimmed, true);
  assert.ok(await f.media.head(olderVideo.renditionKey!));
  assert.ok(await f.media.head(pendingRoutine.renditionKey!));

  // Playing the evicted routine restores it and protects it for another 7 days.
  f.setNow(f.now() + 1_000);
  const restored = await f.play(finishedRoutine.id);
  assert.equal(restored?.status, 206);
  assert.equal(await restored?.text(), "local");
  assert.ok(await f.media.head(finishedRoutine.renditionKey!));
  assert.equal((await f.repository.get(finishedRoutine.id)).renditionTrimmed, undefined);

  // Now olderVideo is > 7 days old while restored finishedRoutine is fresh, so olderVideo leaves.
  await f.service.recover();
  assert.equal(await f.media.head(olderVideo.renditionKey!), null);
  assert.ok(await f.media.head(finishedRoutine.renditionKey!));

  // Cap at 0: freshly restored finishedRoutine stays for 7 days, then leaves while routinePending never leaves.
  f.service.ports.cacheLimitBytes = 0;
  await f.service.recover();
  assert.ok(await f.media.head(finishedRoutine.renditionKey!));
  await f.pass(MEDIA_CACHE_MIN_AGE_MS);
  await f.service.recover();
  assert.equal(await f.media.head(finishedRoutine.renditionKey!), null);
  await f.service.recover();
  assert.ok(await f.media.head(pendingRoutine.renditionKey!));
});

test("refused video drops stay excluded across 24 hours and restarts with escalating backoff until a later probe succeeds", async (t) => {
  const f = await videos(t);
  const oldMissing = await f.publish("refused_old_video");
  f.setNow(f.now() + 1_000);
  const healthyNew = await f.publish("healthy_new_video");
  await f.pass(MEDIA_CACHE_MIN_AGE_MS);

  const video = f.service.ports.video!;
  const { pin } = video;
  const askedPosts: string[] = [];
  let missingInStorage = true;
  video.pin = async (request) => {
    const frame = await request.clone().arrayBuffer();
    const offset = 4 + new DataView(frame).getUint32(0);
    const { message } = JSON.parse(new TextDecoder().decode(frame.slice(4, offset)));
    const postId = String(message.scope.postId);
    askedPosts.push(postId);
    if (missingInStorage && postId === oldMissing.videoPost!.postId) {
      return Response.json({ storage: "missing" });
    }
    return pin(request);
  };

  // Limit fits one video. Sweep 1 tries oldMissing, gets "missing", and persists refusal (1-day backoff).
  f.service.ports.cacheLimitBytes = f.source.length;
  await f.service.recover();
  assert.ok(await f.media.head(oldMissing.renditionKey!));
  assert.ok(await f.media.head(healthyNew.renditionKey!));
  assert.deepEqual(askedPosts, [oldMissing.videoPost!.postId]);

  // Sweep 2 excludes refused oldMissing from the cap count, so healthyNew is untouched.
  await f.service.recover();
  assert.ok(await f.media.head(oldMissing.renditionKey!));
  assert.ok(await f.media.head(healthyNew.renditionKey!));
  assert.deepEqual(askedPosts, [oldMissing.videoPost!.postId]);

  // After a simulated restart AND 24 hours later (when oldMissing is due again),
  // oldMissing STILL does not count towards healthy eviction: only oldMissing is re-probed,
  // backs off to 2 days, and healthyNew stays untouched.
  clearMediaCacheMemory(f.db);
  await f.pass(86_400_000);
  await f.service.recover();
  assert.ok(await f.media.head(oldMissing.renditionKey!));
  assert.ok(await f.media.head(healthyNew.renditionKey!));
  assert.deepEqual(askedPosts, [
    oldMissing.videoPost!.postId,
    oldMissing.videoPost!.postId,
  ]);
  await f.service.recover();
  assert.ok(await f.media.head(healthyNew.renditionKey!));
  assert.equal(askedPosts.length, 2);

  // One day later is still inside the 2-day exponential backoff: zero storage asks and healthyNew stays.
  await f.pass(86_400_000);
  await f.service.recover();
  assert.equal(askedPosts.length, 2);
  assert.ok(await f.media.head(healthyNew.renditionKey!));

  // One more day later (2 days after attempt 2) with storage restored: oldMissing is re-probed and drops cleanly.
  missingInStorage = false;
  await f.pass(86_400_000);
  await f.service.recover();
  assert.equal(await f.media.head(oldMissing.renditionKey!), null);
  assert.ok(await f.media.head(healthyNew.renditionKey!));
});

test("VIDEO_HELD_PATH accepts role audio on the real pin executor while VIDEO_PIN_PATH refuses it", async (t) => {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration, ports, grant } = owner;
  const audioBytes = new Uint8Array(256).fill(0x55);
  const intent = await preparePin(audioBytes, "audio/mpeg");
  const cid = intent.uri.slice(7);
  const postId = `0x${"ab".repeat(32)}` as const;

  const installationId = "fixture-audio-held-role";
  const host = await communityStorageHost(installationId);
  t.after(() => host.close());
  const buckets: Record<string, string[]> = { "earlier-bucket": [cid], "bucket-in-use": [] };
  const send = async (request: Request) => {
    const url = new URL(request.url);
    const token = request.headers.get("authorization")!.slice("Bearer ".length);
    return filebasePinLs(url, buckets[token]!);
  };
  const { lease, channel } = host;
  const stateRoot = join(host.root, "pins");
  const vault = await openCommunityMediaVault({
    stateRoot,
    lease,
    channel,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send,
  });
  for (const [index, token] of Object.keys(buckets).entries()) {
    assert.equal(
      (await vault.checkAndSave({ requestId: `${index + 1}`.repeat(32), token, baseGeneration: index || null })).state,
      "saved",
    );
  }
  const pins = await openCommunityPinExecutor({ stateRoot, lease, vault, installationId, send });
  t.after(() => pins.close());

  const heldReq = () =>
    videoPinRequest(configuration, ports.posting.publisher, postId, "audio", intent, undefined, "held");
  const missingRes = await pins.held(await heldReq(), configuration);
  assert.equal(missingRes.status, 200);
  assert.deepEqual(await missingRes.json(), { storage: "missing" });

  buckets["bucket-in-use"] = [cid];
  const heldRes = await pins.held(await heldReq(), configuration);
  assert.equal(heldRes.status, 200);
  assert.deepEqual(await heldRes.json(), { storage: "held" });

  // Client helper refuses role "audio" for pin/remove actions.
  await assert.rejects(
    videoPinRequest(configuration, ports.posting.publisher, postId, "audio", intent, audioBytes, "pin"),
    /video_pin_invalid/,
  );
  // Even a manually signed role "audio" request to VIDEO_PIN_PATH is refused by the host executor.
  const message = {
    scope: videoPinScope(configuration, postId, "audio"),
    intent,
    action: "pin",
    expiresAt: Date.now() + 120_000,
  };
  const signature = await ports.posting.publisher.signMessage({ message: hashJson(message) });
  const header = new TextEncoder().encode(canonical({ message, signature }));
  const body = new Uint8Array(4 + header.length + audioBytes.length);
  new DataView(body.buffer).setUint32(0, header.length);
  body.set(header, 4);
  body.set(audioBytes, header.length + 4);
  const forgedPin = new Request(configuration.app.origin + VIDEO_PIN_PATH, {
    method: "POST",
    body,
    redirect: "manual",
  });
  await assert.rejects(
    pins.video(forgedPin, configuration, grant, async () => {}),
    (error: unknown) => error instanceof CommunityError && error.code === "video_pin_invalid",
  );
});

test("legacy public-ipfs video copy is only deleted directly with an identical local rendition, otherwise follows the protected cache path", async (t) => {
  const f = await videos(t);
  const post = await f.publish("legacy_video_copy");
  const intent = post.videoPost!.video;
  const legacyKey = publicIpfsCacheKey(intent.uri, intent.sha256);

  // 1. When local rendition is missing and Filebase pin is missing, recover() must
  // NOT blindly delete the legacy copy (preserving the last copy).
  await f.media.put(legacyKey, f.source);
  await f.media.delete(post.renditionKey!);
  const video = f.service.ports.video!;
  const origPin = video.pin;
  let storageMissing = true;
  let heldAsks = 0;
  video.pin = async (request) => {
    heldAsks++;
    if (storageMissing) return Response.json({ storage: "missing" });
    return origPin(request);
  };
  t.mock.method(console, "warn", () => {});
  f.service.ports.cacheLimitBytes = 0;
  await f.service.recover();
  assert.ok(await f.media.head(legacyKey), "missing rendition + missing pin must keep legacy copy");

  // Even after 7 days, missing pin refuses deletion of both the missing rendition row and the legacy copy.
  await f.pass(MEDIA_CACHE_MIN_AGE_MS);
  await f.service.recover();
  await f.service.recover();
  assert.ok(await f.media.head(legacyKey), "legacy copy stays when pin is missing");
  assert.ok(heldAsks >= 2);

  // Once pin is held again and refusal backoff passes, the protected sweep
  // finalizes the missing rendition row and deletes the legacy copy through the normal checks.
  storageMissing = false;
  await f.pass(refusalBackoffMs(1));
  await f.service.recover();
  await f.service.recover();
  assert.equal(await f.media.head(legacyKey), null, "protected sweep drops legacy copy once pin + range pass");

  // 2. When an intact local rendition holds identical verified bytes, recover() removes the duplicate immediately.
  const post2 = await f.publish("legacy_dup_video");
  const legacyKey2 = publicIpfsCacheKey(post2.videoPost!.video.uri, post2.videoPost!.video.sha256);
  await f.media.put(legacyKey2, f.source);
  await f.service.recover();
  assert.equal(await f.media.head(legacyKey2), null, "verified identical local rendition allows direct legacy dedup");
  assert.ok(await f.media.head(post2.renditionKey!));
});

test("a transient DB error during video lookup never clears a persisted drop refusal, and low-room reuse plus daily fetch-back budget bound video downloads", async (t) => {
  const f = await videos(t);
  const oldMissing = await f.publish("refused_db_err_video");
  f.setNow(f.now() + 1_000);
  const healthyNew = await f.publish("healthy_db_err_video");
  await f.pass(MEDIA_CACHE_MIN_AGE_MS);

  const video = f.service.ports.video!;
  const origPin = video.pin;
  const origTransport = video.reads.transport!;
  const intent = oldMissing.videoPost!.video;
  const videoCid = intent.uri.slice(7);
  let missingInStorage = true;
  let gatewayReads = 0;
  video.pin = async (request) => {
    const frame = await request.clone().arrayBuffer();
    const offset = 4 + new DataView(frame).getUint32(0);
    const { message } = JSON.parse(new TextDecoder().decode(frame.slice(4, offset)));
    if (missingInStorage && String(message.scope.postId) === oldMissing.videoPost!.postId) {
      return Response.json({ storage: "missing" });
    }
    return origPin(request);
  };
  video.reads.transport = async (request) => {
    if (new URL(request.url).pathname.endsWith(videoCid)) gatewayReads++;
    return origTransport(request);
  };
  t.mock.method(console, "warn", () => {});

  // 1. Persist refusal on oldMissing.
  f.service.ports.cacheLimitBytes = f.source.length;
  await f.service.recover();
  assert.ok(await f.media.head(oldMissing.renditionKey!));
  assert.ok(await f.media.head(healthyNew.renditionKey!));

  // Advance 1 day so oldMissing is due; inject a transient DB error on repository.get
  // during candidateStillActive after storage confirms held: refusal MUST remain persisted.
  missingInStorage = false;
  await f.pass(refusalBackoffMs(1));
  const origGet = f.repository.get.bind(f.repository);
  let failGetOnce = true;
  f.repository.get = async (id: string) => {
    if (failGetOnce && id === oldMissing.id) {
      failGetOnce = false;
      throw new Error("transient_d1_error");
    }
    return origGet(id);
  };
  await f.service.recover();
  f.repository.get = origGet;
  const refusalRow = await f.db
    .prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(`mediaCache:refused:${f.repository.communityId}:${oldMissing.id}`)
    .first<{ value: string }>();
  assert.ok(refusalRow, "transient DB error must NOT clear persisted refusal");
  assert.ok(await f.media.head(oldMissing.renditionKey!));
  assert.ok(await f.media.head(healthyNew.renditionKey!));

  // 2. Evict oldMissing cleanly now, then verify low-room 5-minute reuse and daily fetch-back allowance.
  await f.service.recover();
  assert.equal(await f.media.head(oldMissing.renditionKey!), null);
  f.service.ports.room = async () => WRITE_BACK_ROOM_MIN + intent.byteLength - 1;
  f.service.ports.dailyFetchBackBytes = intent.byteLength;
  gatewayReads = 0;

  // Seek 1 under low room: 1 gateway fetch, no R2 write.
  const seek1 = await f.play(oldMissing.id);
  assert.equal(seek1?.status, 206);
  assert.equal(await seek1?.text(), "local");
  assert.equal(gatewayReads, 1);
  assert.equal(await f.media.head(oldMissing.renditionKey!), null);

  // Seek 2 within 5 minutes under low room: 0 gateway fetches (served from short-lived RAM copy).
  f.setNow(f.now() + 60_000);
  const seek2 = await f.http(`/api/media/${oldMissing.id}/playback`, null, {
    headers: { range: "bytes=5-9" },
  });
  assert.equal(seek2?.status, 206);
  assert.equal(gatewayReads, 1);
  assert.equal(await f.media.head(oldMissing.renditionKey!), null);

  // After 5-minute TTL expires on the same UTC day, daily fetch-back allowance is exhausted -> 503, 0 gateway reads.
  f.setNow(f.now() + LOW_ROOM_REUSE_TTL_MS);
  const blocked = await f.play(oldMissing.id);
  assert.equal(blocked?.status, 503);
  assert.deepEqual(await blocked?.json(), { error: "media_fetch_back_budget_exhausted" });
  assert.equal(gatewayReads, 1);

  // Next UTC day resets the daily fetch-back allowance.
  f.setNow(f.now() + 86_400_000);
  const nextDay = await f.play(oldMissing.id);
  assert.equal(nextDay?.status, 206);
  assert.equal(gatewayReads, 2);
});
