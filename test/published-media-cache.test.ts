import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sha256 } from "viem";
import type { OperationLease } from "../deploy/linux/backend-state.ts";
import { openInstalledCommunityDanceRenderer } from "../deploy/linux/community-dance-renderer-bootstrap.ts";
import {
  createHostVerifiedAudioCache,
  serverHasVerifiedSongAudio,
} from "../deploy/linux/community-dance-renderer-ffmpeg.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { CommunityError, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { UNREGISTERED_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import {
  reserveStem,
  stemSlots,
  uploadStem,
} from "../packages/community/stems.ts";
import {
  reserveOwnerSubmission,
  sealSubmission,
} from "../packages/community/submissions.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import {
  DAILY_FETCH_BACK_BYTES,
  DAILY_TRIM_PROBE_BYTES,
  MEDIA_CACHE_MIN_AGE_MS,
  POST_ROOM_LOW,
  TRIM_PROBE_MAX_BYTES,
  WRITE_BACK_ROOM_MIN,
} from "../packages/community-media/room.ts";
import { sha256 as sha256Hex } from "../packages/community-media/validation.ts";
import { publicSongResource, publicSongs } from "../services/community-public.ts";
import { communityReleaseApi } from "../services/community-release-api.ts";
import {
  clearMediaCacheMemory,
  CLOCK_BACKWARD_TOLERANCE_MS,
  CLOCK_FORWARD_JUMP_MS,
  forgetMediaNotBefore,
  ipfsNotBeforeKey,
  NOT_BEFORE_WRITE_INTERVAL_MS,
  noteMediaNotBefore,
  readMediaNotBefore,
  refusalBackoffMs,
  resetMediaNotBefore,
  stagingNotBeforeKey,
  stagingTrimmedKey,
  writeMediaCacheClock,
} from "../services/media-cache-state.ts";
import {
  LOW_ROOM_REUSE_TTL_MS,
  publicIpfsCache,
  publicIpfsCacheKey,
} from "../services/public-ipfs-cache.ts";
import { trimPublishedMediaCache } from "../services/published-media-cache.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";

function distinctAudio(base: Uint8Array, tag: number) {
  const copy = new Uint8Array(base);
  copy[12] = tag;
  return copy;
}

async function sealedObjectKey(db: D1Database, submissionId: string) {
  const row = await db
    .prepare("SELECT object_key FROM media_submissions WHERE submission_id=?")
    .bind(submissionId)
    .first<{ object_key: string }>();
  assert.ok(row?.object_key, `missing media_submissions row for ${submissionId}`);
  return row.object_key;
}

async function addSongWithAudio(
  f: Awaited<ReturnType<typeof ownerSongFixture>>,
  title: string,
  key: string,
  audio: Uint8Array<ArrayBuffer>,
) {
  const row = await reserveOwnerSubmission(
    f.community.db,
    f.session,
    f.profile,
    f.authorization,
    {
      title,
      language: "en",
      lyrics: f.managed.lyrics,
      original: true,
      acceptedPolicy: UNREGISTERED_OWNER_POLICY_VERSION,
      rating: "general",
      audioSha256: sha256(audio),
      audioBytes: audio.length,
    },
    key,
  );
  await uploadAudio(
    f.community.db,
    f.community.media,
    f.session.account_id,
    row.submission_id,
    new Request(f.configuration.app.origin + "/api/uploads/audio", {
      method: "PUT",
      headers: { "content-type": "audio/mpeg" },
      body: audio,
    }),
  );
  for (const slot of stemSlots) {
    await reserveStem(
      f.community.db,
      f.session.account_id,
      row.submission_id,
      slot,
      { sha256: sha256(audio), byteLength: audio.length },
    );
    await uploadStem(
      f.community.db,
      f.community.media,
      f.session.account_id,
      row.submission_id,
      slot,
      new Request(f.configuration.app.origin + "/fixture", {
        method: "PUT",
        headers: { "content-type": "audio/mpeg" },
        body: audio,
      }),
    );
  }
  const sealed = await sealSubmission(
    f.community.db,
    f.community.media,
    f.session,
    f.profile,
    row.submission_id,
    Date.now(),
    f.authorization,
  );
  const objectKey = await sealedObjectKey(f.community.db, row.submission_id);
  return { row: { ...row, object_key: objectKey }, sealed };
}

function pinHandler(
  heldCids: Set<string>,
  onAsk?: (role: string, cid: string) => void,
) {
  return async (request: Request) => {
    const frame = await request.arrayBuffer();
    const offset = 4 + new DataView(frame).getUint32(0);
    const { message } = JSON.parse(
      new TextDecoder().decode(frame.slice(4, offset)),
    );
    assert.equal(message.action, "held");
    const cid = String(message.intent.uri).slice(7);
    onAsk?.(String(message.scope.role), cid);
    return Response.json({
      storage: heldCids.has(cid) ? "held" : "missing",
    });
  };
}

test("song staging trims before song audio cache in LRU order, keeps GET /api/uploads/:id working, restores on play, and never touches server-only files", async (t) => {
  const f = await ownerSongFixture({ songs: 5, pinAdds: 25 });
  t.after(f.dispose);
  const audio1 = distinctAudio(f.managed.audio, 1);
  const audio2 = distinctAudio(f.managed.audio, 2);
  const audio3 = distinctAudio(f.managed.audio, 3);

  const song1 = await addSongWithAudio(
    f,
    "Song One",
    "song-one-idemp-key",
    audio1,
  );
  assert.equal((await f.drive(song1.sealed.jobId)).phase, "published");
  const song2 = await addSongWithAudio(
    f,
    "Song Two",
    "song-two-idemp-key",
    audio2,
  );
  assert.equal((await f.drive(song2.sealed.jobId)).phase, "published");
  // Song 3 stays sealed and unpublished; its staging file is server-only.
  const song3 = await addSongWithAudio(
    f,
    "Song Three",
    "song-three-idemp-key",
    audio3,
  );

  // Authenticate owner session for GET /api/uploads/:id checks.
  const sessionToken = "a".repeat(64);
  await f.community.db
    .prepare(
      `INSERT INTO credential_bindings(
         binding_id, account_id, namespace, network, subject, created_at
       ) VALUES(?,?,?,?,?,?)`,
    )
    .bind(
      f.session.binding_id,
      f.session.account_id,
      "moss",
      6343,
      f.session.wallet.toLowerCase(),
      Date.now(),
    )
    .run();
  await f.community.db
    .prepare(
      `INSERT INTO community_sessions(
         session_hash, community_id, community_origin, account_id, binding_id, csrf_token, expires_at
       ) VALUES(?,?,?,?,?,?,?)`,
    )
    .bind(
      hashText(sessionToken),
      f.configuration.communityId,
      f.configuration.app.origin,
      f.session.account_id,
      f.session.binding_id,
      f.session.csrf_token,
      Date.now() + 900_000,
    )
    .run();

  // Place server-only artwork, profile media, and a cached lyric manifest in R2.
  const artworkKey = `song-artwork/${f.configuration.communityId}/${song1.row.post_id}/1`;
  const profileKey = `profile-media/${f.configuration.communityId}/api/public/authors/author-1/avatar/v1`;
  const lyricPin = await preparePin(
    new TextEncoder().encode('{"schema":"pirate.lyrics/1"}'),
    "application/json",
  );
  const lyricCacheKey = publicIpfsCacheKey(lyricPin.uri, lyricPin.sha256);
  await f.community.media.put(artworkKey, new Uint8Array([1, 2, 3]));
  await f.community.media.put(profileKey, new Uint8Array([4, 5, 6]));
  await f.community.media.put(lyricCacheKey, new Uint8Array(lyricPin.byteLength));

  let clock = Date.now() + 1_000;
  await noteMediaNotBefore(
    f.community.db,
    stagingNotBeforeKey(f.configuration.communityId, song1.row.submission_id),
    clock,
    true,
  );
  await noteMediaNotBefore(
    f.community.db,
    stagingNotBeforeKey(f.configuration.communityId, song2.row.submission_id),
    clock + 1_000,
    true,
  );
  const contentCache = publicIpfsCache(f.community.media);
  const publicPorts = {
    client: f.posts.client,
    profile: f.posts.profile,
    transport: f.managed.service.pinTransport,
    contentCache,
    now: () => clock,
  };

  // Populate public_post_revisions and warm both songs in public-ipfs/v1/.
  const listed = await publicSongs(f.community.db, f.configuration, publicPorts);
  assert.equal(listed.length, 2);
  const playSong = async (postId: string) => {
    const res = await publicSongResource(
      new Request(`${f.configuration.app.origin}/api/public/posts/${postId}/audio`),
      f.community.db,
      f.configuration,
      publicPorts,
    );
    assert.equal(res?.status, 200);
    return new Uint8Array(await res!.arrayBuffer());
  };

  // Play Song 1 at t0, then Song 2 later so Song 1 is older in LRU.
  assert.equal(sha256(await playSong(song1.row.post_id)), sha256(audio1));
  clock += 5_000;
  assert.equal(sha256(await playSong(song2.row.post_id)), sha256(audio2));

  const pin1 = await preparePin(audio1, "audio/mpeg");
  const pin2 = await preparePin(audio2, "audio/mpeg");
  const cacheKey1 = publicIpfsCacheKey(pin1.uri, pin1.sha256);
  const cacheKey2 = publicIpfsCacheKey(pin2.uri, pin2.sha256);
  assert.ok(await f.community.media.head(song1.row.object_key));
  assert.ok(await f.community.media.head(song2.row.object_key));
  assert.ok(await f.community.media.head(cacheKey1));
  assert.ok(await f.community.media.head(cacheKey2));

  const heldCids = new Set(f.managed.retained.keys());
  const askedRoles: string[] = [];
  const trim = (cacheLimitBytes?: number, diskRoom?: () => Promise<number | undefined>) =>
    trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({
        config: f.configuration,
        publisher: f.ports.posting.publisher,
      }),
      pin: pinHandler(heldCids, (role) => askedRoles.push(role)),
      transport: f.managed.service.pinTransport,
      cacheLimitBytes,
      diskRoom,
    });

  // Under the default 20 GiB cap and with disk room >= POST_ROOM_LOW, nothing leaves.
  assert.equal(await trim(undefined, async () => POST_ROOM_LOW), false);
  assert.equal(askedRoles.length, 0);
  assert.ok(await f.community.media.head(song1.row.object_key));

  // Within 7 days of posting/playing, nothing drops even at cacheLimitBytes = 0 or diskRoom = 0.
  assert.equal(await trim(0, async () => 0), false);
  assert.ok(await f.community.media.head(cacheKey1));
  assert.ok(await f.community.media.head(cacheKey2));

  // Advance 7 days past both songs' posting and play times.
  clock += MEDIA_CACHE_MIN_AGE_MS;
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);

  // Priority 0: published song staging copies evict BEFORE playable song cache.
  assert.equal(await trim(0), true);
  assert.equal(await trim(0), true);
  assert.equal(await f.community.media.head(song1.row.object_key), null);
  assert.equal(await f.community.media.head(song2.row.object_key), null);
  assert.ok(await f.community.media.head(cacheKey1));
  assert.ok(await f.community.media.head(cacheKey2));
  assert.ok(askedRoles.every((role) => role === "audio"));
  assert.ok(
    await f.community.db
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(stagingTrimmedKey(song1.row.submission_id))
      .first(),
  );

  // GET /api/uploads/:id still succeeds for trimmed published Song 1, while
  // unpublished Song 3 fails closed with 409 if its staging object disappears.
  const getUpload = (submissionId: string) =>
    communityReleaseApi(
      new Request(`${f.configuration.app.origin}/api/uploads/${submissionId}`, {
        headers: { cookie: `__Host-community_session=${sessionToken}` },
      }),
      {
        DB: f.community.db,
        MEDIA: f.community.media,
        JOBS: { send: async () => {} },
      },
      {
        communityId: f.configuration.communityId,
        origin: f.configuration.app.origin,
      },
      async () => {
        throw new Error("unexpected_ready_call");
      },
      (value, status = 200) => Response.json(value, { status }),
    );
  const upload1Res = await getUpload(song1.row.submission_id);
  assert.equal(upload1Res?.status, 200);
  const upload3Before = await getUpload(song3.row.submission_id);
  assert.equal(upload3Before?.status, 200);

  // Priority 1: Song 1's cached audio (played earlier) evicts before Song 2's.
  assert.equal(await trim(audio2.length), true);
  assert.equal(await f.community.media.head(cacheKey1), null);
  assert.ok(await f.community.media.head(cacheKey2));
  // Now total cached bytes == audio2.length <= limit, so next sweep stops.
  assert.equal(await trim(audio2.length), false);

  // Playing evicted Song 1 restores its public-ipfs/v1/ copy and protects it for 7 days.
  clock += 5_000;
  assert.equal(sha256(await playSong(song1.row.post_id)), sha256(audio1));
  assert.ok(await f.community.media.head(cacheKey1));

  // Now Song 2 is > 7 days old while Song 1 was just fetched back, so Song 2 leaves under low disk room.
  assert.equal(await trim(undefined, async () => POST_ROOM_LOW - 1), true);
  assert.equal(await f.community.media.head(cacheKey2), null);
  assert.ok(await f.community.media.head(cacheKey1));

  // Song 1 stays protected for 7 days after fetch-back even at limit 0 and 0 disk room.
  assert.equal(await trim(0, async () => 0), false);
  assert.ok(await f.community.media.head(cacheKey1));

  // After 7 days pass, Song 1 trims too, and extra sweeps leave server-only files untouched.
  clock += MEDIA_CACHE_MIN_AGE_MS;
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  assert.equal(await trim(0), true);
  assert.equal(await f.community.media.head(cacheKey1), null);
  assert.equal(await trim(0), false);

  // Unpublished staging, all stems, artwork, profile media, and lyric manifests remain intact.
  assert.ok(await f.community.media.head(song3.row.object_key));
  for (const row of [song1.row, song2.row, song3.row]) {
    const stems = await f.community.db
      .prepare("SELECT object_key FROM media_stems WHERE submission_id=?")
      .bind(row.submission_id)
      .all<{ object_key: string }>();
    assert.equal(stems.results.length, 2);
    for (const stem of stems.results) {
      assert.ok(await f.community.media.head(stem.object_key), stem.object_key);
    }
  }
  assert.ok(await f.community.media.head(artworkKey));
  assert.ok(await f.community.media.head(profileKey));
  assert.ok(await f.community.media.head(lyricCacheKey));

  // Deleting unpublished Song 3's staging manually triggers 409 on GET /api/uploads/:id.
  await f.community.media.delete(song3.row.object_key);
  await assert.rejects(
    getUpload(song3.row.submission_id),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.status === 409 &&
      error.code === "sealed_media_missing_or_changed",
  );
});

test("song staging and cache stay on disk when storage lacks the pin or gateway fails, retrying with escalating backoff", async (t) => {
  const f = await ownerSongFixture();
  t.after(f.dispose);
  const song = await f.addSong("Protected Song", "protected-song-key");
  assert.equal((await f.drive(song.sealed.jobId)).phase, "published");
  const stagingKey = await sealedObjectKey(
    f.community.db,
    song.row.submission_id,
  );
  const pin = await preparePin(f.managed.audio, "audio/mpeg");
  const cid = pin.uri.slice(7);

  const postedAt = Date.now();
  await noteMediaNotBefore(
    f.community.db,
    stagingNotBeforeKey(f.configuration.communityId, song.row.submission_id),
    postedAt,
    true,
  );
  let clock = postedAt + MEDIA_CACHE_MIN_AGE_MS + 1_000;
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  const heldCids = new Set<string>();
  let pinThrows = false;
  let gatewayDown = false;
  const notices: string[] = [];
  t.mock.method(console, "warn", (line: string) => {
    notices.push(JSON.parse(line).event);
  });

  const trim = () =>
    trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({
        config: f.configuration,
        publisher: f.ports.posting.publisher,
      }),
      pin: async (request) => {
        if (pinThrows) throw new Error("pin_service_unavailable");
        return pinHandler(heldCids)(request);
      },
      transport: async (request) =>
        gatewayDown
          ? new Response(null, { status: 503 })
          : f.managed.service.pinTransport(request),
      cacheLimitBytes: 0,
    });

  // 1. Missing in active storage bucket -> keep + 1-day backoff.
  assert.equal(await trim(), false);
  assert.equal(await trim(), false);
  assert.deepEqual(notices, ["song_missing_in_storage"]);
  assert.ok(await f.community.media.head(stagingKey));

  // 2. Pin service unreachable after 1 day -> keep + 2-day backoff.
  clock += refusalBackoffMs(1);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  heldCids.add(cid);
  pinThrows = true;
  assert.equal(await trim(), false);
  assert.deepEqual(notices, [
    "song_missing_in_storage",
    "song_storage_unconfirmed",
  ]);
  assert.ok(await f.community.media.head(stagingKey));

  // Still backed off after 1 day (attempt 2 requires 2 days).
  clock += 86_400_000;
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  assert.equal(await trim(), false);
  assert.equal(notices.length, 2);

  // 3. Held in storage, gateway unreadable after full 2-day backoff -> keep + 4-day backoff.
  clock += refusalBackoffMs(2) - 86_400_000;
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  pinThrows = false;
  gatewayDown = true;
  assert.equal(await trim(), false);
  assert.deepEqual(notices, [
    "song_missing_in_storage",
    "song_storage_unconfirmed",
    "song_pinned_copy_unreadable",
  ]);
  assert.ok(await f.community.media.head(stagingKey));

  // 4. Storage held and gateway reads back after 4-day backoff -> evicted cleanly.
  clock += refusalBackoffMs(3);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  gatewayDown = false;
  assert.equal(await trim(), true);
  assert.equal(await f.community.media.head(stagingKey), null);
});

test("not-before tracking persists immediately when moving by a day while keeping immediate in-memory deadlines", async (t) => {
  const f = await ownerSongFixture();
  t.after(f.dispose);
  const communityId = f.configuration.communityId;
  const key = ipfsNotBeforeKey(
    communityId,
    "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    `0x${"12".repeat(32)}`,
  );
  const readDb = async () =>
    (
      await f.community.db
        .prepare("SELECT value FROM karaoke_state WHERE key=?")
        .bind(key)
        .first<{ value: string }>()
    )?.value ?? null;

  const t0 = 1_800_000_000_000;
  await noteMediaNotBefore(f.community.db, key, t0);
  assert.equal(await readDb(), String(t0 + MEDIA_CACHE_MIN_AGE_MS));
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(key),
    t0 + MEDIA_CACHE_MIN_AGE_MS,
  );

  // Within a day: RAM updates immediately, D1 is not rewritten.
  const t1 = t0 + 12 * 60 * 60_000;
  await noteMediaNotBefore(f.community.db, key, t1);
  assert.equal(await readDb(), String(t0 + MEDIA_CACHE_MIN_AGE_MS));
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(key),
    t1 + MEDIA_CACHE_MIN_AGE_MS,
  );

  // Moving by at least NOT_BEFORE_WRITE_INTERVAL_MS (1 day): D1 persists immediately and survives restart.
  const t2 = t0 + NOT_BEFORE_WRITE_INTERVAL_MS;
  await noteMediaNotBefore(f.community.db, key, t2);
  assert.equal(await readDb(), String(t2 + MEDIA_CACHE_MIN_AGE_MS));
  clearMediaCacheMemory(f.community.db);
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(key),
    t2 + MEDIA_CACHE_MIN_AGE_MS,
  );

  await forgetMediaNotBefore(f.community.db, key);
  assert.equal(await readDb(), null);
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(key),
    undefined,
  );
});

test("host renderer verified audio cache prunes only when the server still holds a verified copy of that song", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "renderer-audio-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "audio-cache");
  const mediaObjectsDir = join(root, "data/objects");
  const indexDir = join(mediaObjectsDir, "miniflare-R2BucketObject");
  const blobsDir = join(mediaObjectsDir, "media/blobs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(indexDir, { recursive: true });
  await mkdir(blobsDir, { recursive: true });

  const indexDb = new DatabaseSync(join(indexDir, "index.sqlite"));
  t.after(() => indexDb.close());
  indexDb.exec("CREATE TABLE _mf_objects(blob_id TEXT, key TEXT, size INTEGER, etag TEXT)");

  const a = new Uint8Array(100).fill(0x11);
  const b = new Uint8Array(100).fill(0x22);
  const c = new Uint8Array(100).fill(0x33);
  const huge = new Uint8Array(250).fill(0x44);
  const [shaA, shaB, shaC, shaHuge] = await Promise.all([
    sha256Hex(a),
    sha256Hex(b),
    sha256Hex(c),
    sha256Hex(huge),
  ]);

  const putServerCopy = async (blobId: string, key: string, bytes: Uint8Array) => {
    await writeFile(join(blobsDir, blobId), bytes);
    indexDb
      .prepare("INSERT OR REPLACE INTO _mf_objects(blob_id,key,size,etag) VALUES(?,?,?,?)")
      .run(blobId, key, bytes.byteLength, "etag");
  };
  const dropServerCopy = async (blobId: string, key: string) => {
    indexDb.prepare("DELETE FROM _mf_objects WHERE key=?").run(key);
    await rm(join(blobsDir, blobId), { force: true });
  };

  // Without mediaObjectsDir/canPruneFile, pruning fails closed and drops nothing.
  const noVerifyDir = join(root, "no-verify-cache");
  await mkdir(noVerifyDir, { recursive: true, mode: 0o700 });
  const failClosed = createHostVerifiedAudioCache({
    directory: noVerifyDir,
    maxMemoryEntries: 1,
    maxDiskBytes: 200,
  });
  await failClosed.write(shaA, a);
  await failClosed.write(shaB, b);
  await failClosed.write(shaC, c);
  assert.equal((await readdir(noVerifyDir)).length, 3);

  // Put A (in public-ipfs/v1/) and B (in staging/) into the server's R2 store, and C in public-ipfs/v1/.
  const keyA = `public-ipfs/v1/bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/0x${shaA}`;
  const keyB = `staging/sub_b/lease_1`;
  const keyC = `public-ipfs/v1/bafkreicccccccccccccccccccccccccccccccc/0x${shaC}`;
  await putServerCopy("0a", keyA, a);
  await putServerCopy("0b", keyB, b);
  await putServerCopy("0c", keyC, c);
  assert.equal(await serverHasVerifiedSongAudio(mediaObjectsDir, shaA, a.byteLength), true);
  assert.equal(await serverHasVerifiedSongAudio(mediaObjectsDir, shaB, b.byteLength), true);

  let clock = 1_800_000_000_000;
  const cache = createHostVerifiedAudioCache({
    directory,
    mediaObjectsDir,
    maxMemoryEntries: 1,
    maxDiskBytes: 200,
    now: () => clock,
  });

  await cache.write(shaA, a);
  clock += 5_000;
  await cache.write(shaB, b);
  assert.equal((await readdir(directory)).length, 2);

  // Reading A refreshes A's mtime past B; writing C evicts B (still held on server).
  clock += 5_000;
  assert.deepEqual(await cache.read(shaA), a);
  clock += 5_000;
  await cache.write(shaC, c);
  assert.deepEqual((await readdir(directory)).sort(), [`${shaA}.audio`, `${shaC}.audio`].sort());

  // Now drop A from the server's R2 store (simulating trimmed server audio) while C remains on the server.
  await dropServerCopy("0a", keyA);
  assert.equal(await serverHasVerifiedSongAudio(mediaObjectsDir, shaA, a.byteLength), false);

  // Writing B exceeds 200 bytes: A is oldest, but server no longer holds A so A STAYS and C is pruned instead!
  clock += 5_000;
  await cache.write(shaB, b);
  assert.deepEqual((await readdir(directory)).sort(), [`${shaA}.audio`, `${shaB}.audio`].sort());

  // If the server also drops B, writing C keeps BOTH A and B (never drops the last remaining copies).
  await dropServerCopy("0b", keyB);
  clock += 5_000;
  await cache.write(shaC, c);
  assert.deepEqual(
    (await readdir(directory)).sort(),
    [`${shaA}.audio`, `${shaB}.audio`, `${shaC}.audio`].sort(),
  );

  // A single file larger than maxDiskBytes is not written to disk.
  clock += 5_000;
  await cache.write(shaHuge, huge);
  assert.deepEqual(
    (await readdir(directory)).sort(),
    [`${shaA}.audio`, `${shaB}.audio`, `${shaC}.audio`].sort(),
  );

  // A read error (non-ENOENT) must never delete a cached renderer audio file.
  const readErrDir = join(root, "read-err-cache");
  await mkdir(readErrDir, { recursive: true, mode: 0o700 });
  const readErrCache = createHostVerifiedAudioCache({
    directory: readErrDir,
    maxMemoryEntries: 0,
    maxDiskBytes: 200,
  });
  await readErrCache.write(shaA, a);
  const filePath = join(readErrDir, `${shaA}.audio`);
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    await chmod(filePath, 0o000);
    try {
      assert.equal(await readErrCache.read(shaA), null);
      assert.deepEqual(await readdir(readErrDir), [`${shaA}.audio`]);
    } finally {
      await chmod(filePath, 0o600);
    }
    assert.deepEqual(await readErrCache.read(shaA), a);
  }
});

test("evicting cached published song audio immediately ends its 1-hour warm verification entry, and warm or 304 song plays update LRU", async (t) => {
  const f = await ownerSongFixture();
  t.after(f.dispose);
  const song = await f.addSong("Warm Cache Song", "warm-cache-song-key");
  assert.equal((await f.drive(song.sealed.jobId)).phase, "published");
  const pin = await preparePin(f.managed.audio, "audio/mpeg");
  const cacheKey = publicIpfsCacheKey(pin.uri, pin.sha256);

  const counts = { fullReads: 0, rangeReads: 0, headReads: 0 };
  let corruptWithSameMeta = false;
  let savedHead: R2Object | null = null;
  const realBucket = f.community.media;
  const wrappedBucket = new Proxy(realBucket, {
    get(target, prop) {
      if (prop === "head") {
        return async (asked: string) => {
          if (asked === cacheKey) {
            counts.headReads++;
            if (corruptWithSameMeta && savedHead) return savedHead;
          }
          return target.head(asked);
        };
      }
      if (prop === "get") {
        return async (asked: string, options?: R2GetOptions) => {
          if (asked === cacheKey) {
            const isRange = Boolean(options && "range" in options && options.range);
            if (isRange) counts.rangeReads++;
            else counts.fullReads++;
            if (corruptWithSameMeta && savedHead) {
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

  let clock = Date.now() + 1_000;
  const publicPorts = {
    client: f.posts.client,
    profile: f.posts.profile,
    transport: f.managed.service.pinTransport,
    contentCache: publicIpfsCache(wrappedBucket),
    now: () => clock,
  };
  await publicSongs(f.community.db, f.configuration, publicPorts);
  const audioUrl = `${f.configuration.app.origin}/api/public/posts/${song.row.post_id}/audio`;
  const notBeforeKey = ipfsNotBeforeKey(
    f.configuration.communityId,
    pin.uri,
    pin.sha256,
  );

  // 1. Cold fetch caches audio; next read verifies locally and warms #702's 1-hour entry.
  const first = await publicSongResource(
    new Request(audioUrl, { headers: { range: "bytes=0-15" } }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(first?.status, 206);
  await first!.arrayBuffer();
  clock += 5_000;
  const second = await publicSongResource(
    new Request(audioUrl, { headers: { range: "bytes=0-15" } }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(second?.status, 206);
  await second!.arrayBuffer();

  // 2. Warm range read hits #702's 1-hour entry AND updates notBefore; 304 updates it too.
  counts.fullReads = 0;
  counts.rangeReads = 0;
  clock += 5_000;
  const warm = await publicSongResource(
    new Request(audioUrl, { headers: { range: "bytes=16-31" } }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(warm?.status, 206);
  assert.deepEqual(
    new Uint8Array(await warm!.arrayBuffer()),
    f.managed.audio.slice(16, 32),
  );
  assert.deepEqual([counts.fullReads, counts.rangeReads], [0, 1]);
  assert.equal(
    (await readMediaNotBefore(f.community.db, f.configuration.communityId)).dates.get(notBeforeKey),
    clock + MEDIA_CACHE_MIN_AGE_MS,
  );

  clock += 5_000;
  const notModified = await publicSongResource(
    new Request(audioUrl, { headers: { "if-none-match": `"${pin.sha256}"` } }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(notModified?.status, 304);
  assert.equal(
    (await readMediaNotBefore(f.community.db, f.configuration.communityId)).dates.get(notBeforeKey),
    clock + MEDIA_CACHE_MIN_AGE_MS,
  );

  // 3. Within 7 days of the play/304, trimming must leave the song untouched.
  savedHead = await realBucket.head(cacheKey);
  assert.ok(savedHead);
  const heldCids = new Set(f.managed.retained.keys());
  const trim = () =>
    trimPublishedMediaCache({
      db: f.community.db,
      bucket: wrappedBucket,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({
        config: f.configuration,
        publisher: f.ports.posting.publisher,
      }),
      pin: pinHandler(heldCids),
      transport: f.managed.service.pinTransport,
      cacheLimitBytes: 0,
    });
  assert.equal(await trim(), false);
  assert.ok(await realBucket.head(cacheKey));

  // Advance past 7 days, then warm #702's 1-hour entry with two HEAD requests
  // (which warm local verification without recording a new play timestamp).
  clock += MEDIA_CACHE_MIN_AGE_MS;
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  counts.fullReads = 0;
  counts.headReads = 0;
  const warmHead1 = await publicSongResource(
    new Request(audioUrl, { method: "HEAD" }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(warmHead1?.status, 200);
  const warmHead2 = await publicSongResource(
    new Request(audioUrl, { method: "HEAD" }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(warmHead2?.status, 200);
  assert.deepEqual([counts.fullReads, counts.headReads], [1, 1]);

  // Evict staging (priority 0) then cached song audio (priority 1) 1 second later
  // (strictly inside #702's 1-hour window).
  clock += 1_000;
  assert.equal(await trim(), true);
  assert.equal(await trim(), true);
  assert.equal(await realBucket.head(cacheKey), null);

  // 4. One second after dropping (2 seconds after warming — strictly inside the 1-hour TTL)
  // with corrupt bytes reusing the old ETag/version/size, HEAD and GET must not use the dropped warm entry.
  clock += 1_000;
  counts.fullReads = 0;
  counts.rangeReads = 0;
  counts.headReads = 0;
  corruptWithSameMeta = true;
  const afterDropHead = await publicSongResource(
    new Request(audioUrl, { method: "HEAD" }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(afterDropHead?.status, 200);
  assert.deepEqual([counts.headReads, counts.rangeReads, counts.fullReads], [0, 0, 1]);

  counts.fullReads = 0;
  counts.rangeReads = 0;
  const afterDropGet = await publicSongResource(
    new Request(audioUrl, { headers: { range: "bytes=0-15" } }),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(afterDropGet?.status, 206);
  assert.deepEqual(
    new Uint8Array(await afterDropGet!.arrayBuffer()),
    f.managed.audio.slice(0, 16),
  );
  assert.deepEqual([counts.rangeReads, counts.fullReads], [0, 1]);
});

test("cache listing reads past 20 pages, refuses to drop a song played mid-readback, rolls back D1 on delete error, and excludes refused songs from the cap", async (t) => {
  const f = await ownerSongFixture({ songs: 4, pinAdds: 20 });
  t.after(f.dispose);
  const audio1 = distinctAudio(f.managed.audio, 11);
  const audio2 = distinctAudio(f.managed.audio, 12);
  const song1 = await addSongWithAudio(f, "Paged Song One", "paged-song-one-key", audio1);
  assert.equal((await f.drive(song1.sealed.jobId)).phase, "published");
  const song2 = await addSongWithAudio(f, "Paged Song Two", "paged-song-two-key", audio2);
  assert.equal((await f.drive(song2.sealed.jobId)).phase, "published");

  const pin1 = await preparePin(audio1, "audio/mpeg");
  const pin2 = await preparePin(audio2, "audio/mpeg");
  const cacheKey1 = publicIpfsCacheKey(pin1.uri, pin1.sha256);
  const cacheKey2 = publicIpfsCacheKey(pin2.uri, pin2.sha256);

  let clock = Date.now() + 1_000;
  await noteMediaNotBefore(
    f.community.db,
    stagingNotBeforeKey(f.configuration.communityId, song1.row.submission_id),
    clock,
    true,
  );
  await noteMediaNotBefore(
    f.community.db,
    stagingNotBeforeKey(f.configuration.communityId, song2.row.submission_id),
    clock + 1_000,
    true,
  );
  const contentCache = publicIpfsCache(f.community.media);
  const publicPorts = {
    client: f.posts.client,
    profile: f.posts.profile,
    transport: f.managed.service.pinTransport,
    contentCache,
    now: () => clock,
  };
  await publicSongs(f.community.db, f.configuration, publicPorts);
  await publicSongResource(
    new Request(`${f.configuration.app.origin}/api/public/posts/${song1.row.post_id}/audio`),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  clock += 5_000;
  await publicSongResource(
    new Request(`${f.configuration.app.origin}/api/public/posts/${song2.row.post_id}/audio`),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  clock += MEDIA_CACHE_MIN_AGE_MS;
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);

  const heldCids = new Set(f.managed.retained.keys());
  // 1. Delete failure rolls back stagingTrimmed marker in D1.
  let failDelete = true;
  let deleteAttempted = false;
  const flakyBucket = new Proxy(f.community.media, {
    get(target, prop) {
      if (prop === "delete") {
        return async (...args: Parameters<R2Bucket["delete"]>) => {
          if (failDelete) {
            deleteAttempted = true;
            throw new Error("disk_busy");
          }
          return target.delete(...args);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  t.mock.method(console, "warn", () => {});
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: flakyBucket,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      transport: f.managed.service.pinTransport,
      cacheLimitBytes: 0,
    }),
    false,
  );
  assert.equal(deleteAttempted, true, "flakyBucket.delete must be attempted");
  assert.equal(
    await f.community.db
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(stagingTrimmedKey(song1.row.submission_id))
      .first(),
    null,
    "failed delete must roll back stagingTrimmed marker",
  );
  assert.ok(await f.community.media.head(song1.row.object_key));

  // Clear both staging copies now (advance 1 day past the failed retry backoff)
  // while leaving both playable song cache copies under the cap.
  failDelete = false;
  clock += refusalBackoffMs(1);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  for (let i = 0; i < 2; i++) {
    assert.equal(
      await trimPublishedMediaCache({
        db: f.community.db,
        bucket: f.community.media,
        communityId: f.configuration.communityId,
        now: () => clock,
        posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
        pin: pinHandler(heldCids),
        transport: f.managed.service.pinTransport,
        cacheLimitBytes: audio1.length + audio2.length,
      }),
      true,
    );
  }
  assert.equal(await f.community.media.head(song1.row.object_key), null);
  assert.equal(await f.community.media.head(song2.row.object_key), null);

  // 2. Refused song1 drop stays excluded across 24 hours and restarts so healthy song2 is never evicted.
  heldCids.delete(pin1.uri.slice(7));
  const runCapLimit = () =>
    trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      transport: f.managed.service.pinTransport,
      cacheLimitBytes: audio2.length,
    });
  assert.equal(await runCapLimit(), false);
  assert.equal(await runCapLimit(), false);
  assert.ok(await f.community.media.head(cacheKey1));
  assert.ok(await f.community.media.head(cacheKey2));

  // Simulate process restart + 24 hours: refused song1 is re-probed (backs off to 2 days),
  // and healthy song2 still stays untouched.
  clearMediaCacheMemory(f.community.db);
  clock += refusalBackoffMs(1);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  assert.equal(await runCapLimit(), false);
  assert.equal(await runCapLimit(), false);
  assert.ok(await f.community.media.head(cacheKey1));
  assert.ok(await f.community.media.head(cacheKey2));

  // 3. A play arriving during the gateway readback aborts deletion of song2 (never-failed candidate tried first).
  heldCids.add(pin1.uri.slice(7));
  clock += refusalBackoffMs(2);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  let playedMidRead = false;
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      transport: async (request) => {
        if (!playedMidRead) {
          playedMidRead = true;
          await noteMediaNotBefore(
            f.community.db,
            ipfsNotBeforeKey(f.configuration.communityId, pin2.uri, pin2.sha256),
            clock,
            true,
          );
        }
        return f.managed.service.pinTransport(request);
      },
      cacheLimitBytes: 0,
    }),
    false,
  );
  assert.ok(await f.community.media.head(cacheKey2), "song played mid-readback must stay");

  // 4. Paginated R2 listing spanning 25 pages (> 20) still finds and evicts song1 on page 25.
  let pagesRead = 0;
  const paginatedBucket = new Proxy(f.community.media, {
    get(target, prop) {
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          const pageIndex = options?.cursor ? Number(options.cursor) : 0;
          pagesRead++;
          if (pageIndex < 24) {
            return {
              objects: [
                {
                  key: `public-ipfs/v1/dummy-manifest-page-${pageIndex}/0x${"00".repeat(32)}`,
                  size: 128,
                },
              ],
              truncated: true,
              cursor: String(pageIndex + 1),
              delimitedPrefixes: [],
            } as unknown as R2Objects;
          }
          return target.list({ prefix: options?.prefix });
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: paginatedBucket,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      transport: f.managed.service.pinTransport,
      cacheLimitBytes: 0,
    }),
    true,
  );
  assert.equal(pagesRead, 25);
  assert.equal(await f.community.media.head(cacheKey1), null);
  assert.ok(await f.community.media.head(cacheKey2));
});

test("inherited files after update or return, unreadable or corrupt dates, clock jumps, and song_cache item.uploaded never drop early", async (t) => {
  const f = await ownerSongFixture();
  t.after(f.dispose);
  const song = await f.addSong("Inherited Song", "inherited-song-key");
  assert.equal((await f.drive(song.sealed.jobId)).phase, "published");
  const stagingKey = await sealedObjectKey(f.community.db, song.row.submission_id);
  const pin = await preparePin(f.managed.audio, "audio/mpeg");
  const cacheKey = publicIpfsCacheKey(pin.uri, pin.sha256);

  let clock = Date.now() + 1_000;
  const publicPorts = {
    client: f.posts.client,
    profile: f.posts.profile,
    transport: f.managed.service.pinTransport,
    contentCache: publicIpfsCache(f.community.media),
    now: () => clock,
  };
  await publicSongs(f.community.db, f.configuration, publicPorts);
  const warmRes = await publicSongResource(
    new Request(`${f.configuration.app.origin}/api/public/posts/${song.row.post_id}/audio`),
    f.community.db,
    f.configuration,
    publicPorts,
  );
  assert.equal(warmRes?.status, 200);
  await warmRes!.arrayBuffer();

  const heldCids = new Set(f.managed.retained.keys());
  const communityId = f.configuration.communityId;
  const stageKey = stagingNotBeforeKey(communityId, song.row.submission_id);
  const audioKey = ipfsNotBeforeKey(communityId, pin.uri, pin.sha256);
  const trim = (db: D1Database = f.community.db, bucket: R2Bucket = f.community.media) =>
    trimPublishedMediaCache({
      db,
      bucket,
      communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      transport: f.managed.service.pinTransport,
      cacheLimitBytes: 0,
      diskRoom: async () => 0,
    });

  // 1. Simulated launch upgrade: no mediaNotBefore or clock rows exist on a site
  // whose files are already > 7 days old -> first sweep drops NOTHING and sets
  // every file's "not before" date to now + 7 days.
  await f.community.db
    .prepare("DELETE FROM karaoke_state WHERE key LIKE 'mediaNotBefore:%' OR key LIKE 'mediaCache:clock:%'")
    .run();
  clearMediaCacheMemory(f.community.db);
  clock += 30 * 86_400_000;
  assert.equal(await trim(), false);
  assert.ok(await f.community.media.head(stagingKey));
  assert.ok(await f.community.media.head(cacheKey));
  const afterUpgrade = await readMediaNotBefore(f.community.db, communityId);
  assert.equal(afterUpgrade.dates.get(stageKey), clock + MEDIA_CACHE_MIN_AGE_MS);
  assert.equal(afterUpgrade.dates.get(audioKey), clock + MEDIA_CACHE_MIN_AGE_MS);

  // One millisecond short of 7 days after upgrade: still protected.
  clock += MEDIA_CACHE_MIN_AGE_MS - 1;
  await writeMediaCacheClock(f.community.db, communityId, clock, true);
  assert.equal(await trim(), false);
  assert.ok(await f.community.media.head(stagingKey));

  // 2. Corrupt notBefore value in karaoke_state -> drops nothing and resets to now + 7 days.
  clock += 10_000;
  await writeMediaCacheClock(f.community.db, communityId, clock, true);
  await f.community.db
    .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(stageKey, "not-a-timestamp")
    .run();
  clearMediaCacheMemory(f.community.db);
  assert.equal(await trim(), false);
  assert.ok(await f.community.media.head(stagingKey));
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(stageKey),
    clock + MEDIA_CACHE_MIN_AGE_MS,
  );

  // 3. Unreadable karaoke_state (DB read failure) -> fails closed, drops nothing,
  // and on recovery WITHOUT any clock jump resets every file's durable notBefore
  // to now + 7 days before anything can be deleted. Also verify a missing durable
  // row cannot be concealed by an in-memory entry.
  await resetMediaNotBefore(f.community.db, stageKey, clock - 1_000);
  await resetMediaNotBefore(f.community.db, audioKey, clock - 1_000);
  let failKaraokeState = true;
  const makeFlakyDb = (inner: D1Database): D1Database =>
    new Proxy(inner, {
      get(target, prop) {
        if (prop === "withSession") {
          return () => makeFlakyDb(target);
        }
        if (prop === "prepare") {
          return (sql: string) => {
            if (failKaraokeState && sql.includes("karaoke_state")) {
              throw new Error("karaoke_state_unreadable");
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const flakyDb = makeFlakyDb(f.community.db);
  assert.equal(await trim(flakyDb), false);
  assert.ok(await f.community.media.head(stagingKey));
  assert.ok(await f.community.media.head(cacheKey));

  // Immediate recovery sweep at the exact same clock (no clock jump): must drop
  // nothing and reset every candidate's durable deadline to clock + 7 days.
  failKaraokeState = false;
  assert.equal(await trim(flakyDb), false);
  assert.ok(await f.community.media.head(stagingKey));
  assert.ok(await f.community.media.head(cacheKey));
  const afterRecovery = await readMediaNotBefore(f.community.db, communityId);
  assert.equal(afterRecovery.dates.get(stageKey), clock + MEDIA_CACHE_MIN_AGE_MS);
  assert.equal(afterRecovery.dates.get(audioKey), clock + MEDIA_CACHE_MIN_AGE_MS);
  assert.equal(afterRecovery.durableKeys.has(stageKey), true);
  assert.equal(afterRecovery.durableKeys.has(audioKey), true);

  // Removing the durable D1 row while RAM still holds an expired deadline must
  // never conceal the missing row: the sweep drops nothing and writes a fresh
  // durable 7-day date instead of treating it as expired.
  await resetMediaNotBefore(f.community.db, stageKey, clock - 1_000);
  await f.community.db
    .prepare("DELETE FROM karaoke_state WHERE key=?")
    .bind(stageKey)
    .run();
  assert.equal(await trim(), false);
  assert.ok(await f.community.media.head(stagingKey));
  const afterMissingRow = await readMediaNotBefore(f.community.db, communityId);
  assert.equal(afterMissingRow.durableKeys.has(stageKey), true);
  assert.equal(afterMissingRow.dates.get(stageKey), clock + MEDIA_CACHE_MIN_AGE_MS);

  // 4. Forward clock jump (> CLOCK_FORWARD_JUMP_MS without ticks) -> drops nothing
  // and sets every file's notBefore anew to now + 7 days.
  await resetMediaNotBefore(f.community.db, stageKey, clock - 1_000);
  await resetMediaNotBefore(f.community.db, audioKey, clock - 1_000);
  clock += CLOCK_FORWARD_JUMP_MS + 10_000;
  assert.equal(await trim(), false);
  assert.ok(await f.community.media.head(stagingKey));
  assert.ok(await f.community.media.head(cacheKey));
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(stageKey),
    clock + MEDIA_CACHE_MIN_AGE_MS,
  );

  // 5. Backward clock jump (> CLOCK_BACKWARD_TOLERANCE_MS) -> drops nothing and resets dates.
  await resetMediaNotBefore(f.community.db, stageKey, clock - 1_000);
  await resetMediaNotBefore(f.community.db, audioKey, clock - 1_000);
  clock -= CLOCK_BACKWARD_TOLERANCE_MS + 60_000;
  assert.equal(await trim(), false);
  assert.ok(await f.community.media.head(stagingKey));
  assert.ok(await f.community.media.head(cacheKey));
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(stageKey),
    clock + MEDIA_CACHE_MIN_AGE_MS,
  );

  // 6. song_cache counts by item.uploaded as well: even when stored notBefore has
  // passed, a recent item.uploaded protects the cached song for 7 days from upload.
  clock += MEDIA_CACHE_MIN_AGE_MS;
  await writeMediaCacheClock(f.community.db, communityId, clock, true);
  // First clear staging so only song_cache remains.
  assert.equal(await trim(), true);
  assert.equal(await f.community.media.head(stagingKey), null);
  const recentUploadMs = clock - 2 * 86_400_000;
  const bucketWithRecentUpload = new Proxy(f.community.media, {
    get(target, prop) {
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          const page = await target.list(options);
          return {
            ...page,
            objects: page.objects.map((item) =>
              item.key === cacheKey
                ? { ...item, uploaded: new Date(recentUploadMs) }
                : item,
            ),
          };
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await resetMediaNotBefore(f.community.db, audioKey, clock - 1_000);
  assert.equal(await trim(f.community.db, bucketWithRecentUpload), false);
  assert.ok(await f.community.media.head(cacheKey));
  assert.equal(
    (await readMediaNotBefore(f.community.db, communityId)).dates.get(audioKey),
    recentUploadMs + MEDIA_CACHE_MIN_AGE_MS,
  );
  // Once 7 days pass from item.uploaded, it evicts cleanly.
  clock = recentUploadMs + MEDIA_CACHE_MIN_AGE_MS;
  await writeMediaCacheClock(f.community.db, communityId, clock, true);
  assert.equal(await trim(f.community.db, bucketWithRecentUpload), true);
  assert.equal(await f.community.media.head(cacheKey), null);

  // 7. community-return (placeCommunityReturn) clears old mediaNotBefore and clock
  // rows from the restored application database so every restored file starts with 7 fresh days.
  const returnRoot = await realpath(await mkdtemp(join(tmpdir(), "return-cache-dates-")));
  t.after(() => rm(returnRoot, { recursive: true, force: true }));
  const putFile = async (rel: string, text: string) => {
    const target = join(returnRoot, rel);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, text, { mode: 0o600 });
  };
  await putFile(
    "opened/setup/public/identities.json",
    JSON.stringify({
      schema: "pirate.web2-host-identities/1",
      hostname: "community.example",
      swarmTokenSha256: "0".repeat(64),
    }),
  );
  await putFile(
    "opened/state/wizard/web2-wizard-original.json",
    JSON.stringify({
      schema: "pirate.web2-wizard-original/1",
      revision: 1,
      phase: "running",
      enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
    }),
  );
  const openedDbPath = join(returnRoot, "opened/state/data/db/app.sqlite");
  await mkdir(dirname(openedDbPath), { recursive: true, mode: 0o700 });
  const srcDb = new DatabaseSync(openedDbPath);
  try {
    srcDb.exec("CREATE TABLE karaoke_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    srcDb.prepare("INSERT INTO karaoke_state VALUES(?,?)").run(`mediaNotBefore:${communityId}:video:v1`, "1000");
    srcDb.prepare("INSERT INTO karaoke_state VALUES(?,?)").run(`mediaCache:clock:${communityId}`, "1000");
    srcDb.prepare("INSERT INTO karaoke_state VALUES(?,?)").run("mediaCache:stagingTrimmed:sub1", "1000");
    srcDb.prepare("INSERT INTO karaoke_state VALUES(?,?)").run(`mediaCache:refused:${communityId}:v2`, '{"nextTryAt":9999,"attempts":1}');
  } finally {
    srcDb.close();
  }
  for (const rel of [
    "opened/keys",
    "new/state/maintenance",
    "new/state/data/db",
    "new/state/plans",
    "new/state/wizard",
    "new/state/service",
    "new/state/inputs",
    "new/keys",
    "new/setup/public",
  ]) {
    await mkdir(join(returnRoot, rel), { recursive: true, mode: 0o700 });
  }
  await chmod(join(returnRoot, "new/setup"), 0o755);
  await placeCommunityReturn({
    opened: join(returnRoot, "opened"),
    copySha256: "a".repeat(64),
    state: join(returnRoot, "new/state"),
    keys: join(returnRoot, "new/keys"),
    setup: join(returnRoot, "new/setup"),
  });
  const returnedDb = new DatabaseSync(join(returnRoot, "new/state/data/db/app.sqlite"), {
    readOnly: true,
  });
  try {
    const keys = returnedDb
      .prepare("SELECT key FROM karaoke_state ORDER BY key")
      .all()
      .map((row) => String((row as { key: string }).key));
    assert.deepEqual(keys, [
      `mediaCache:refused:${communityId}:v2`,
      "mediaCache:stagingTrimmed:sub1",
    ]);
  } finally {
    returnedDb.close();
  }
});

test("openInstalledCommunityDanceRenderer wires signed policy.graph.stateRoots.objects rather than wizard/data/objects", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "installed-renderer-objects-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const wizardDir = join(root, "wizard");
  const objectsDir = join(root, "data/objects");
  const socketsDir = join(root, "sockets");
  for (const dir of [bin, wizardDir, objectsDir, socketsDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const readbackKeyFile = join(socketsDir, "readback.key");
  await writeFile(readbackKeyFile, "key\n", { mode: 0o600 });
  for (const tool of ["ffmpeg", "ffprobe"]) {
    await writeFile(
      join(bin, tool),
      `#!/bin/sh\ncase "$*" in *-encoders*) echo " V..... libx264"; echo " A..... aac";; *) echo "${tool} version 6.1.1";; esac\n`,
    );
    await chmod(join(bin, tool), 0o700);
  }
  const keys = generateKeyPairSync("ed25519");
  const trust = {
    keyId: "installed-renderer-test",
    spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const policy = signRecord(
    {
      installationId: "installed-renderer-objects",
      privatePractice: { dance: {} },
      graph: {
        readbackKeyFile,
        stateRoots: { objects: objectsDir },
      },
    } as unknown as Web2RuntimeBindingPolicy,
    trust,
    new Uint8Array(keys.privateKey.export({ format: "der", type: "pkcs8" })),
  );
  const lease = { installationId: "installed-renderer-objects" } as OperationLease;

  // Populate verified song audio at <state>/data/objects (the real installed objects dir),
  // leaving <state>/wizard/data/objects absent.
  const audio = new Uint8Array(128).fill(0x33);
  const audioSha = await sha256Hex(audio);
  const indexDir = join(objectsDir, "miniflare-R2BucketObject");
  const blobsDir = join(objectsDir, "media/blobs");
  await mkdir(indexDir, { recursive: true });
  await mkdir(blobsDir, { recursive: true });
  await writeFile(join(blobsDir, "0a"), audio);
  const idx = new DatabaseSync(join(indexDir, "index.sqlite"));
  try {
    idx.exec("CREATE TABLE _mf_objects(blob_id TEXT, key TEXT, size INTEGER, etag TEXT)");
    idx
      .prepare("INSERT INTO _mf_objects(blob_id,key,size,etag) VALUES(?,?,?,?)")
      .run("0a", `public-ipfs/v1/bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/0x${audioSha}`, audio.byteLength, "e");
  } finally {
    idx.close();
  }

  const renderer = await openInstalledCommunityDanceRenderer(
    wizardDir,
    { policy, trust, lease },
    { ffmpegPath: join(bin, "ffmpeg"), ffprobePath: join(bin, "ffprobe") },
  );
  try {
    const config = JSON.parse(
      await readFile(join(wizardDir, "dance-renderer/config.json"), "utf8"),
    ) as { mediaObjectsDir: string };
    assert.equal(config.mediaObjectsDir, objectsDir);
    assert.notEqual(config.mediaObjectsDir, join(wizardDir, "data/objects"));
    assert.equal(
      await serverHasVerifiedSongAudio(config.mediaObjectsDir, audioSha, audio.byteLength),
      true,
    );
    assert.equal(
      await serverHasVerifiedSongAudio(join(wizardDir, "data/objects"), audioSha, audio.byteLength),
      false,
    );
  } finally {
    await renderer.close();
  }
});

test("deletion hashes locally to CID, probes at most 64 KiB at a random offset, rejects full-body 200 and byte mismatches, and honors daily probe budget", async (t) => {
  const f = await ownerSongFixture({ songs: 2, pinAdds: 10 });
  t.after(f.dispose);
  // Build a valid MP3 payload strictly larger than TRIM_PROBE_MAX_BYTES (192 KiB > 64 KiB).
  const frameCount = Math.ceil((TRIM_PROBE_MAX_BYTES * 3) / 384);
  const bigAudio = new Uint8Array(frameCount * 384);
  for (let i = 0; i < frameCount; i++) {
    bigAudio.set([0xff, 0xfb, 0x94, 0, i & 0xff], i * 384);
  }
  const song = await addSongWithAudio(f, "Large Range Song", "large-range-song-key", bigAudio);
  assert.equal((await f.drive(song.sealed.jobId)).phase, "published");
  const stagingKey = await sealedObjectKey(f.community.db, song.row.submission_id);
  const pin = await preparePin(bigAudio, "audio/mpeg");
  const heldCids = new Set(f.managed.retained.keys());

  let clock = 1_900_000_000_000;
  await resetMediaNotBefore(
    f.community.db,
    stagingNotBeforeKey(f.configuration.communityId, song.row.submission_id),
    clock - 1_000,
  );
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  const notices: string[] = [];
  t.mock.method(console, "warn", (line: string) => {
    notices.push(JSON.parse(line).event);
  });

  // 1. Corrupt local file bytes fail local CID hashing before any gateway call.
  const origStaging = new Uint8Array(await (await f.community.media.get(stagingKey))!.arrayBuffer());
  const corruptCopy = origStaging.slice();
  corruptCopy[100] ^= 0xff;
  await f.community.media.put(stagingKey, corruptCopy);
  let gatewayCalls = 0;
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      transport: async () => {
        gatewayCalls++;
        return new Response(bigAudio);
      },
      cacheLimitBytes: 0,
    }),
    false,
  );
  assert.equal(gatewayCalls, 0);
  assert.deepEqual(notices, ["song_local_copy_mismatch"]);
  await f.community.media.put(stagingKey, origStaging);

  // 2. Gateway ignoring Range (returning 200 OK on > 64 KiB file) is rejected without full download.
  clock += refusalBackoffMs(1);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  let full200ReadBytes = 0;
  let full200Cancelled = false;
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      randomOffset: () => 50_000,
      transport: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              full200ReadBytes += 16_384;
              controller.enqueue(new Uint8Array(16_384));
            },
            cancel() {
              full200Cancelled = true;
            },
          }),
          { status: 200 },
        ),
      cacheLimitBytes: 0,
    }),
    false,
  );
  assert.equal(full200Cancelled, true);
  assert.ok(full200ReadBytes < bigAudio.length);
  assert.ok(await f.community.media.head(stagingKey));

  // 3. Gateway returning 206 with 1 flipped byte fails comparison and keeps the file.
  clock += refusalBackoffMs(2);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      randomOffset: () => 50_000,
      transport: async (request) => {
        const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
        assert.ok(match);
        const start = Number(match[1]);
        const end = Number(match[2]);
        const slice = bigAudio.slice(start, end + 1);
        slice[10] ^= 0x01;
        return new Response(slice, {
          status: 206,
          headers: { "content-range": `bytes ${start}-${end}/${bigAudio.length}` },
        });
      },
      cacheLimitBytes: 0,
    }),
    false,
  );
  assert.ok(await f.community.media.head(stagingKey));

  // 4. Exhausted dailyTrimProbeBytes budget pauses trimming without calling gateway or adding refusal backoff.
  clock += refusalBackoffMs(3);
  await writeMediaCacheClock(f.community.db, f.configuration.communityId, clock, true);
  let probeHits = 0;
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      randomOffset: () => 50_000,
      dailyTrimProbeBytes: TRIM_PROBE_MAX_BYTES - 1,
      transport: async () => {
        probeHits++;
        return new Response(null, { status: 503 });
      },
      cacheLimitBytes: 0,
    }),
    false,
  );
  assert.equal(probeHits, 0);
  assert.ok(await f.community.media.head(stagingKey));

  // 5. Exact 64 KiB random Range 206 match succeeds immediately (no extra backoff from budget pause).
  const seenRanges: string[] = [];
  assert.equal(
    await trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId: f.configuration.communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      randomOffset: () => 50_000,
      dailyTrimProbeBytes: DAILY_TRIM_PROBE_BYTES,
      transport: async (request) => {
        const range = request.headers.get("range") ?? "";
        seenRanges.push(range);
        return f.managed.service.pinTransport(request);
      },
      cacheLimitBytes: 0,
    }),
    true,
  );
  assert.deepEqual(seenRanges, [`bytes=50000-${50_000 + TRIM_PROBE_MAX_BYTES - 1}`]);
  assert.equal(await f.community.media.head(stagingKey), null);
  assert.equal(pin.byteLength, bigAudio.length);
});

test("withdrawn songs and mid-probe withdrawals are never deleted from public-ipfs cache, and low-room song reuse and daily fetch-back allowance bound gateway traffic", async (t) => {
  const f = await ownerSongFixture({ songs: 3, pinAdds: 15 });
  t.after(f.dispose);
  const audio1 = distinctAudio(f.managed.audio, 21);
  const audio2 = distinctAudio(f.managed.audio, 22);
  const song1 = await addSongWithAudio(f, "Withdrawn Song One", "withdrawn-song-1", audio1);
  assert.equal((await f.drive(song1.sealed.jobId)).phase, "published");
  const song2 = await addSongWithAudio(f, "Mid-Withdraw Song Two", "mid-withdraw-song-2", audio2);
  assert.equal((await f.drive(song2.sealed.jobId)).phase, "published");

  const pin1 = await preparePin(audio1, "audio/mpeg");
  const pin2 = await preparePin(audio2, "audio/mpeg");
  const cacheKey1 = publicIpfsCacheKey(pin1.uri, pin1.sha256);
  const cacheKey2 = publicIpfsCacheKey(pin2.uri, pin2.sha256);
  let clock = 1_900_100_000_000;
  let gatewayFetches = 0;
  let roomFree = WRITE_BACK_ROOM_MIN + audio1.length + audio2.length;
  const contentCache = publicIpfsCache(f.community.media, async () => roomFree);
  let dailyFetchLimit = DAILY_FETCH_BACK_BYTES;
  const publicPorts = () => ({
    client: f.posts.client,
    profile: f.posts.profile,
    transport: async (request: Request) => {
      if (new URL(request.url).pathname.startsWith("/ipfs/")) gatewayFetches++;
      return f.managed.service.pinTransport(request);
    },
    contentCache,
    now: () => clock,
    dailyFetchBackBytes: dailyFetchLimit,
  });

  await publicSongs(f.community.db, f.configuration, publicPorts());
  for (const postId of [song1.row.post_id, song2.row.post_id]) {
    const res = await publicSongResource(
      new Request(`${f.configuration.app.origin}/api/public/posts/${postId}/audio`),
      f.community.db,
      f.configuration,
      publicPorts(),
    );
    assert.equal(res?.status, 200);
    await res!.arrayBuffer();
  }
  const heldCids = new Set(f.managed.retained.keys());
  const communityId = f.configuration.communityId;

  // Clear staging copies first, then withdraw song1 locally: song1's cached audio
  // must NEVER be selected even under cacheLimitBytes = 0 and diskRoom = 0.
  for (const key of [
    stagingNotBeforeKey(communityId, song1.row.submission_id),
    stagingNotBeforeKey(communityId, song2.row.submission_id),
    ipfsNotBeforeKey(communityId, pin1.uri, pin1.sha256),
    ipfsNotBeforeKey(communityId, pin2.uri, pin2.sha256),
  ]) {
    await resetMediaNotBefore(f.community.db, key, clock - 1_000);
  }
  await writeMediaCacheClock(f.community.db, communityId, clock, true);
  const trimWith = (transport = f.managed.service.pinTransport) =>
    trimPublishedMediaCache({
      db: f.community.db,
      bucket: f.community.media,
      communityId,
      now: () => clock,
      posting: () => ({ config: f.configuration, publisher: f.ports.posting.publisher }),
      pin: pinHandler(heldCids),
      transport,
      cacheLimitBytes: 0,
      diskRoom: async () => 0,
    });
  assert.equal(await trimWith(), true);
  assert.equal(await trimWith(), true);
  assert.equal(await f.community.media.head(song1.row.object_key), null);
  assert.equal(await f.community.media.head(song2.row.object_key), null);

  await f.community.db
    .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(`publicSong:${communityId}:${song1.row.post_id}`, JSON.stringify({ withdrawnAt: clock }))
    .run();

  // Withdraw song2 mid-probe (during the range check): final pre-delete check must keep song2 too.
  let withdrewSong2MidProbe = false;
  assert.equal(
    await trimWith(async (request) => {
      if (!withdrewSong2MidProbe) {
        withdrewSong2MidProbe = true;
        await f.community.db
          .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
          .bind(`publicSong:${communityId}:${song2.row.post_id}`, JSON.stringify({ withdrawnAt: clock }))
          .run();
      }
      return f.managed.service.pinTransport(request);
    }),
    false,
  );
  assert.equal(withdrewSong2MidProbe, true);
  assert.ok(await f.community.media.head(cacheKey1), "withdrawn song1 audio must never be evicted");
  assert.ok(await f.community.media.head(cacheKey2), "mid-probe withdrawn song2 audio must never be evicted");
  // Next sweep has zero candidates left (both songs withdrawn).
  assert.equal(await trimWith(), false);
  assert.ok(await f.community.media.head(cacheKey1));
  assert.ok(await f.community.media.head(cacheKey2));

  // Restore song2 (unwithdraw), drop its local cache copy, and test low-room
  // 5-minute reuse + daily fetch-back allowance.
  await f.community.db
    .prepare("DELETE FROM karaoke_state WHERE key=?")
    .bind(`publicSong:${communityId}:${song2.row.post_id}`)
    .run();
  await f.community.media.delete(cacheKey2);
  roomFree = WRITE_BACK_ROOM_MIN - 1;
  dailyFetchLimit = audio2.length;
  gatewayFetches = 0;

  // Fetch 1 under low room: downloads once from gateway, writes nothing to R2.
  const firstLow = await publicSongResource(
    new Request(`${f.configuration.app.origin}/api/public/posts/${song2.row.post_id}/audio`, {
      headers: { range: "bytes=0-31" },
    }),
    f.community.db,
    f.configuration,
    publicPorts(),
  );
  assert.equal(firstLow?.status, 206);
  assert.deepEqual(new Uint8Array(await firstLow!.arrayBuffer()), audio2.slice(0, 32));
  assert.equal(gatewayFetches, 1);
  assert.equal(await f.community.media.head(cacheKey2), null);

  // Seek 2 within 5 minutes under low room: reuses short-lived RAM copy (0 gateway hits, 0 budget).
  clock += 60_000;
  const secondLow = await publicSongResource(
    new Request(`${f.configuration.app.origin}/api/public/posts/${song2.row.post_id}/audio`, {
      headers: { range: "bytes=32-63" },
    }),
    f.community.db,
    f.configuration,
    publicPorts(),
  );
  assert.equal(secondLow?.status, 206);
  assert.deepEqual(new Uint8Array(await secondLow!.arrayBuffer()), audio2.slice(32, 64));
  assert.equal(gatewayFetches, 1);
  assert.equal(await f.community.media.head(cacheKey2), null);

  // After 5-minute TTL expires on the same UTC day, daily fetch-back budget is exhausted -> 503, 0 gateway hits.
  clock += LOW_ROOM_REUSE_TTL_MS;
  await assert.rejects(
    publicSongResource(
      new Request(`${f.configuration.app.origin}/api/public/posts/${song2.row.post_id}/audio`, {
        headers: { range: "bytes=0-31" },
      }),
      f.community.db,
      f.configuration,
      publicPorts(),
    ),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 503 &&
      err.code === "media_fetch_back_budget_exhausted",
  );
  assert.equal(gatewayFetches, 1);

  // Next UTC day resets the daily fetch-back allowance.
  clock += 86_400_000;
  const nextDay = await publicSongResource(
    new Request(`${f.configuration.app.origin}/api/public/posts/${song2.row.post_id}/audio`, {
      headers: { range: "bytes=0-31" },
    }),
    f.community.db,
    f.configuration,
    publicPorts(),
  );
  assert.equal(nextDay?.status, 206);
  assert.deepEqual(new Uint8Array(await nextDay!.arrayBuffer()), audio2.slice(0, 32));
  assert.equal(gatewayFetches, 2);
});
