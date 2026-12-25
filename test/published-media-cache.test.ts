import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "viem";
import { createHostVerifiedAudioCache } from "../deploy/linux/community-dance-renderer-ffmpeg.ts";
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
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import { sha256 as sha256Hex } from "../packages/community-media/validation.ts";
import { publicSongResource, publicSongs } from "../services/community-public.ts";
import { communityReleaseApi } from "../services/community-release-api.ts";
import {
  forgetMediaPlayed,
  ipfsPlayedKey,
  noteMediaPlayed,
  PLAY_WRITE_INTERVAL_MS,
  readMediaPlayed,
  stagingTrimmedKey,
} from "../services/media-cache-state.ts";
import {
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

  let clock = 1_800_000_000_000;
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

  // Playing evicted Song 1 restores its public-ipfs/v1/ copy automatically.
  clock += 5_000;
  assert.equal(sha256(await playSong(song1.row.post_id)), sha256(audio1));
  assert.ok(await f.community.media.head(cacheKey1));

  // Now Song 2 is older than Song 1, so under low disk room Song 2 leaves first.
  assert.equal(await trim(undefined, async () => POST_ROOM_LOW - 1), true);
  assert.equal(await f.community.media.head(cacheKey2), null);
  assert.ok(await f.community.media.head(cacheKey1));

  // Trim the last playable song too, then verify extra sweeps leave server-only files untouched.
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

test("song staging and cache stay on disk when storage lacks the pin or gateway fails, retrying after 24 hours", async (t) => {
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

  let clock = 1_800_000_000_000;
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

  // 1. Missing in active storage bucket -> keep + 24h backoff.
  assert.equal(await trim(), false);
  assert.equal(await trim(), false);
  assert.deepEqual(notices, ["song_missing_in_storage"]);
  assert.ok(await f.community.media.head(stagingKey));

  // 2. Pin service unreachable -> keep + 24h backoff.
  clock += 86_400_000;
  heldCids.add(cid);
  pinThrows = true;
  assert.equal(await trim(), false);
  assert.deepEqual(notices, [
    "song_missing_in_storage",
    "song_storage_unconfirmed",
  ]);
  assert.ok(await f.community.media.head(stagingKey));

  // 3. Held in storage, gateway unreadable -> keep + 24h backoff.
  clock += 86_400_000;
  pinThrows = false;
  gatewayDown = true;
  assert.equal(await trim(), false);
  assert.deepEqual(notices, [
    "song_missing_in_storage",
    "song_storage_unconfirmed",
    "song_pinned_copy_unreadable",
  ]);
  assert.ok(await f.community.media.head(stagingKey));

  // 4. Storage held and gateway reads back -> evicted cleanly.
  clock += 86_400_000;
  gatewayDown = false;
  assert.equal(await trim(), true);
  assert.equal(await f.community.media.head(stagingKey), null);
});

test("play tracking throttles D1 writes to once per hour while keeping immediate in-memory LRU timestamps", async (t) => {
  const f = await ownerSongFixture();
  t.after(f.dispose);
  const communityId = f.configuration.communityId;
  const key = ipfsPlayedKey(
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
  await noteMediaPlayed(f.community.db, key, t0);
  assert.equal(await readDb(), String(t0));
  assert.equal((await readMediaPlayed(f.community.db, communityId)).get(key), t0);

  // Within the hour: RAM updates immediately, D1 is not rewritten.
  const t1 = t0 + 120_000;
  await noteMediaPlayed(f.community.db, key, t1);
  assert.equal(await readDb(), String(t0));
  assert.equal((await readMediaPlayed(f.community.db, communityId)).get(key), t1);

  // After PLAY_WRITE_INTERVAL_MS: D1 persists the newer timestamp.
  const t2 = t0 + PLAY_WRITE_INTERVAL_MS;
  await noteMediaPlayed(f.community.db, key, t2);
  assert.equal(await readDb(), String(t2));
  assert.equal((await readMediaPlayed(f.community.db, communityId)).get(key), t2);

  await forgetMediaPlayed(f.community.db, key);
  assert.equal(await readDb(), null);
  assert.equal((await readMediaPlayed(f.community.db, communityId)).get(key), undefined);
});

test("host renderer verified audio cache caps disk bytes by LRU and refreshes mtime on reads", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "renderer-audio-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = 1_800_000_000_000;
  const cache = createHostVerifiedAudioCache({
    directory,
    maxMemoryEntries: 1,
    maxDiskBytes: 200,
    now: () => clock,
  });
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

  await cache.write(shaA, a);
  clock += 5_000;
  await cache.write(shaB, b);
  assert.equal((await readdir(directory)).length, 2);

  // Reading A (from disk since maxMemoryEntries is 1) refreshes A's mtime past B.
  clock += 5_000;
  assert.deepEqual(await cache.read(shaA), a);

  // Writing C exceeds 200 bytes -> evicts B (oldest mtime), keeps A and C.
  clock += 5_000;
  await cache.write(shaC, c);
  const filesAfterC = (await readdir(directory)).sort();
  assert.deepEqual(filesAfterC, [`${shaA}.audio`, `${shaC}.audio`].sort());

  // Reading C (from memory) refreshes C's mtime past A, then writing B evicts A.
  clock += 5_000;
  assert.deepEqual(await cache.read(shaC), c);
  clock += 5_000;
  await cache.write(shaB, b);
  const filesAfterB = (await readdir(directory)).sort();
  assert.deepEqual(filesAfterB, [`${shaB}.audio`, `${shaC}.audio`].sort());

  // A single file larger than maxDiskBytes is not written to disk and leaves B and C intact.
  clock += 5_000;
  await cache.write(shaHuge, huge);
  const filesAfterHuge = (await readdir(directory)).sort();
  assert.deepEqual(filesAfterHuge, [`${shaB}.audio`, `${shaC}.audio`].sort());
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

  let clock = 1_800_000_000_000;
  const publicPorts = {
    client: f.posts.client,
    profile: f.posts.profile,
    transport: f.managed.service.pinTransport,
    contentCache: publicIpfsCache(wrappedBucket),
    now: () => clock,
  };
  await publicSongs(f.community.db, f.configuration, publicPorts);
  const audioUrl = `${f.configuration.app.origin}/api/public/posts/${song.row.post_id}/audio`;
  const playedKey = ipfsPlayedKey(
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

  // 2. Warm range read hits #702's 1-hour entry AND updates play timestamp; 304 updates it too.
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
    (await readMediaPlayed(f.community.db, f.configuration.communityId)).get(playedKey),
    clock,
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
    (await readMediaPlayed(f.community.db, f.configuration.communityId)).get(playedKey),
    clock,
  );

  // 3. Evict staging (priority 0) then cached song audio (priority 1) through wrappedBucket.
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
  assert.equal(await trim(), true);
  assert.equal(await trim(), true);
  assert.equal(await realBucket.head(cacheKey), null);

  // 4. Immediately (0 ms later) with corrupt bytes reusing the old ETag/version/size,
  // HEAD and GET must not use the dropped warm entry; full verification rejects them and restores from IPFS.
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
