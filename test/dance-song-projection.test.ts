// Integration proof for server-owned Dance song projection and postId facts:
// canonical song facts and derivative permissions come only from the verified
// public post reader and pinned 48 kHz MP3 bytes, never from browser inputs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { encodeFunctionData, keccak256 } from "viem";
import { communityRuntime } from "./community-runtime.ts";
import { publisher, evaluator, address } from "./fixtures/release-admission.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";
import { canonical, hashJson, publicId } from "../packages/community/common.ts";
import { catalogPhaseTransitionStatements } from "../packages/community/catalog-phase-transition.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
  probeDanceSongAudio,
} from "../services/dance-song-projection.ts";
import { readMediaNotBefore } from "../services/media-cache-state.ts";
import {
  publicIpfsCache,
  publicIpfsCacheKey,
} from "../services/public-ipfs-cache.ts";

const h = (s: string) => keccak256(new TextEncoder().encode(s));

function mp3(frames = 250) {
  const bytes = new Uint8Array(frames * 384);
  for (let frame = 0; frame < frames; frame++)
    bytes.set([0xff, 0xfb, 0x94, 0x00], frame * 384);
  return bytes;
}

async function publishedCatalogSongFixture(
  title: string,
  allowsDerivatives: boolean,
) {
  const f = await communityRuntime();
  try {
    await f.db.batch(
      catalogPhaseTransitionStatements(
        f.db,
        await readFile(
          new URL(
            "../packages/community/catalog-phase-rebuild.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
    const obligationSql = await readFile(
      new URL("../packages/community/catalog-obligation.sql", import.meta.url),
      "utf8",
    );
    await f.db.batch(
      obligationSql
        .replace(/^--.*$/gm, "")
        .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
        .map((v) => v.trim())
        .filter(Boolean)
        .map((v) => f.db.prepare(v)),
    );
    const communityKey = h("song projection community"),
      recognitionBody = {
        schema: "pirate.recognition-profile/1" as const,
        namespace: h("namespace"),
        origin: "https://recognition.example",
        signer: address("7"),
        providerBindingSha256: h("provider binding"),
      },
      recognitionProfile = {
        ...recognitionBody,
        sha256: hashJson(recognitionBody),
      },
      config = parseWeb2Configuration({
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory: address("2"),
        communityKey,
        communityId: directoryInstanceId(6343, communityKey),
        installationId: h("song projection installation"),
        configurationRevision: 1,
        postsContract: address("3"),
        controller: address("4"),
        publisher: publisher.address.toLowerCase(),
        operatorPayments: address("5"),
        learningRecords: address("6"),
        app: { label: "songs", origin: "https://community.example" },
        feed: {
          endpoint: "https://community.example/api/feed",
          signingKeyId: "fixture",
        },
        policies: {
          admission: {
            version: CATALOG_OWNER_POLICY_VERSION,
            sha256: CATALOG_OWNER_POLICY_HASH,
          },
          moderationSigner: evaluator.address.toLowerCase(),
          recognition: recognitionProfile,
        },
        publisherRevocations: [],
      }),
      audioBytes = mp3(250),
      audio = await preparePin(audioBytes, "audio/mpeg"),
      post = {
        schema: "pirate.community-post/4" as const,
        chainId: 6343,
        postsContract: config.postsContract,
        communityId: config.communityId,
        postId: publicId(),
        authorId: publicId(),
        kind: "song" as const,
        revision: 1,
        configurationRevision: 1,
        publishedAt: 1_700_000_000_000,
        title,
        language: "en",
        rating: "general" as const,
        media: [
          {
            role: "audio" as const,
            uri: audio.uri,
            sha256: audio.sha256,
            byteLength: audio.byteLength,
            mediaType: "audio/mpeg" as const,
          },
        ],
        admission: {
          policyVersion: CATALOG_OWNER_POLICY_VERSION,
          policySha256: CATALOG_OWNER_POLICY_HASH,
          decision: "publish" as const,
          rating: "general" as const,
          coverDisplayed: false,
          evidenceSha256: h("admission evidence"),
          automatedContent: "deferred" as const,
          declarationSource: "operator_declared" as const,
        },
        registration: {
          status: "absent" as const,
          reason: "deferred_for_launch" as const,
        },
        terms: { revision: 1, allowsDerivatives },
        recognition: {
          namespace: recognitionProfile.namespace,
          profileSha256: recognitionProfile.sha256,
          intentSha256: h("intent"),
          reservationId: h("reservation"),
          recordingId: h("recording"),
        },
      },
      postBytes = new TextEncoder().encode(canonical(post)),
      manifest = await preparePin(postBytes, "application/json"),
      posts = releasePostsFixture(publisher, config),
      raw = await publisher.signTransaction({
        chainId: 6343,
        type: "legacy",
        nonce: 3,
        gas: 300000n,
        gasPrice: 1000000n,
        to: config.postsContract,
        data: encodeFunctionData({
          abi: postsAbi,
          functionName: "publishRevision",
          args: [
            post.communityId,
            post.postId,
            0n,
            1n,
            post.authorId,
            0,
            manifest.sha256,
            manifest.uri,
          ],
        }),
      });
    assert.equal(hashJson(post), manifest.sha256);
    await posts.client.sendRawTransaction({ serializedTransaction: raw });
    posts.mine();
    await f.db.batch([
      f.db
        .prepare(
          "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
        )
        .bind("author_account", post.authorId, 1),
      f.db
        .prepare(
          `INSERT INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,created_at,sealed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          "sub_1",
          "author_account",
          post.authorId,
          post.postId,
          "idem_1",
          h("req"),
          "{}",
          address("9"),
          "{}",
          audio.sha256,
          audio.byteLength,
          "songs/sub_1.mp3",
          "sealed",
          1,
          1,
        ),
      f.db
        .prepare(
          `INSERT INTO publication_jobs(
            job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .bind(
          "job_1",
          "sub_1",
          h("input"),
          JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
          "publication",
          1,
          1,
          1,
        ),
      f.db
        .prepare(
          `INSERT INTO publication_catalog_obligations(
            job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json
          ) VALUES(?,?,?,?,?,?)`,
        )
        .bind(
          "job_1",
          JSON.stringify({ communityId: config.communityId }),
          post.recognition.intentSha256,
          post.recognition.reservationId,
          "complete",
          "{}",
        ),
      f.db
        .prepare("UPDATE publication_jobs SET phase='published' WHERE job_id=?")
        .bind("job_1"),
    ]);
    const documents = new Map<string, Uint8Array>([
      [audio.uri.slice(7), audioBytes],
      [manifest.uri.slice(7), postBytes],
    ]);
    return {
      f,
      config,
      posts,
      audio,
      post,
      reads: {
        client: posts.client,
        profile: posts.profile,
        transport: async (request: Request) => {
          const bytes = documents.get(
            new URL(request.url).pathname.split("/").at(-1)!,
          );
          return bytes
            ? new Response(new Uint8Array(bytes))
            : new Response("missing", { status: 404 });
        },
        configurationHistory: async () => [config],
      },
      dispose: () => f.dispose(),
    };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

function sourceFor(
  config: Awaited<ReturnType<typeof publishedCatalogSongFixture>>["config"],
  postsRuntimeHash: `0x${string}`,
) {
  const pin = {
    directory: config.directory,
    directoryRuntimeHash: h("directory runtime"),
    v4: config.learningRecords,
    v4RuntimeHash: h("v4 runtime"),
    posts: config.postsContract,
    postsRuntimeHash,
    fixedPublisher: config.publisher,
    deploymentBlock: 1n,
    runtimeCodeHash: h("dance runtime"),
    rulesSha256: h("rules"),
    rubricSha256: h("rubric"),
    termsSha256: h("terms"),
    mediaPolicySha256: h("media policy"),
    publicityPolicyHash: h("publicity policy"),
  };
  return {
    schema: "pirate.dance-verdict/1" as const,
    domain: {
      chainId: 6343n,
      communityId: config.communityId,
      verifier: address("20"),
    },
    pin,
    capturePolicy: address("21"),
    capturePolicyRuntimeHash: h("capture policy runtime"),
    sourceHash: h("source"),
  };
}

test("server-owned song projection proves verified post terms and refuses revision, stale config, wrong key, and unsupported audio", async () => {
  const allowed = await publishedCatalogSongFixture(
    "Permitted reference song",
    true,
  );
  const blocked = await publishedCatalogSongFixture(
    "Locked derivative song",
    false,
  );
  try {
    const allowedSource = sourceFor(
        allowed.config,
        allowed.posts.profile.runtimeCodeHash,
      ),
      allowedKey = songKeyOf({
        chainId: 6343,
        posts: allowed.config.postsContract,
        communityId: allowed.config.communityId,
        postId: allowed.post.postId,
      });
    let currentReads = 0;
    const song = createDancePublishedSongProjection({
      db: allowed.f.db,
      config: allowed.config,
      source: allowedSource,
      reads: allowed.reads,
      currentConfiguration: async () => {
        currentReads++;
        return allowed.config;
      },
    });
    const byPostId = createDancePublishedSongFactsByPostId({
      db: allowed.f.db,
      config: allowed.config,
      source: allowedSource,
      reads: allowed.reads,
      currentConfiguration: async () => allowed.config,
    });

    const projectedAllowed = await song(allowedKey, 1);
    assert.equal(currentReads, 1);
    assert.deepEqual(projectedAllowed, {
      communityId: allowed.config.communityId,
      songKey: allowedKey,
      songRevision: 1,
      publication: {
        postId: allowed.post.postId,
        manifestSha256: hashJson(allowed.post),
      },
      audioSha256: allowed.audio.sha256.slice(2),
      durationSamples: 250 * 1152,
      title: "Permitted reference song",
      allowsDerivatives: true,
    });

    const factsAllowed = await byPostId(allowed.post.postId);
    assert.deepEqual(factsAllowed, {
      version: "pirate.community-video-song-facts/1",
      communityId: allowed.config.communityId,
      postId: allowed.post.postId,
      postRevision: 1,
      audioRevision: 1,
      songKey: allowedKey,
      songRevision: 1,
      audioSha256: allowed.audio.sha256.slice(2),
      durationSamples: 250 * 1152,
      title: "Permitted reference song",
      allowsDerivatives: true,
    });

    // The operator corrects what is shown. A video is refused unless both
    // answers name the song as the feed does.
    await allowed.f.db
      .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(
        `publicSong:${allowed.config.communityId}:${allowed.post.postId}`,
        JSON.stringify({ title: "Corrected title", titledAt: 1, artist: "The Tidewater" }),
      )
      .run();
    const corrected = { title: "Corrected title", artist: "The Tidewater" };
    assert.deepEqual(await song(allowedKey, 1), { ...projectedAllowed, ...corrected });
    assert.deepEqual(await byPostId(allowed.post.postId), { ...factsAllowed, ...corrected });

    const blockedSource = sourceFor(
        blocked.config,
        blocked.posts.profile.runtimeCodeHash,
      ),
      blockedKey = songKeyOf({
        chainId: 6343,
        posts: blocked.config.postsContract,
        communityId: blocked.config.communityId,
        postId: blocked.post.postId,
      }),
      blockedSong = createDancePublishedSongProjection({
        db: blocked.f.db,
        config: blocked.config,
        source: blockedSource,
        reads: blocked.reads,
        currentConfiguration: async () => blocked.config,
      }),
      blockedByPostId = createDancePublishedSongFactsByPostId({
        db: blocked.f.db,
        config: blocked.config,
        source: blockedSource,
        reads: blocked.reads,
        currentConfiguration: async () => blocked.config,
      });

    assert.equal(
      (await blockedByPostId(blocked.post.postId)).allowsDerivatives,
      false,
    );

    // Older than the newest 100 is still there. Only its key is known, so the
    // index has to name its post.
    const newer = (from: number) => blocked.f.db
      .prepare(`WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i+1 FROM n WHERE i<?)
        INSERT INTO public_post_revisions SELECT community_id,printf('0x%064x',i),revision,author_id,
          configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,
          transaction_hash,log_index+i,quarantined FROM public_post_revisions,n WHERE post_id=?`)
      .bind(from, from + 99, blocked.post.postId)
      .run();
    assert.equal((await newer(1)).meta.changes, 100);
    assert.equal((await blockedSong(blockedKey, 1)).title, "Locked derivative song");
    assert.equal((await blockedSong(blockedKey, 1)).allowsDerivatives, false);

    await assert.rejects(song(allowedKey, 2), /dance_song_revision_changed/);
    await assert.rejects(song(h("wrong song"), 1), /dance_song_not_found/);
    await assert.rejects(byPostId(h("wrong post")), /dance_song_not_found/);

    const stale = createDancePublishedSongProjection({
      db: allowed.f.db,
      config: allowed.config,
      source: allowedSource,
      reads: allowed.reads,
      currentConfiguration: async () => ({
        ...allowed.config,
        configurationRevision: 2,
      }),
    });
    await assert.rejects(stale(allowedKey, 1), /dance_song_configuration_changed/);

    const wrongRate = mp3(10).map((byte, index) =>
      index % 384 === 2 ? 0x90 : byte,
    );
    await assert.rejects(
      probeDanceSongAudio(wrongRate),
      /dance_song_audio_unsupported|inconsistent_media_facts/,
    );
  } finally {
    await allowed.dispose();
    await blocked.dispose();
  }
});

test("song projection reuses measured duration without downloading evicted audio, re-caching it, or counting as played", async () => {
  const f = await publishedCatalogSongFixture("Cached duration song", true);
  try {
    const cid = f.audio.uri.slice(7);
    const cacheKey = publicIpfsCacheKey(f.audio.uri, f.audio.sha256);
    const contentCache = publicIpfsCache(f.f.media);
    let audioDownloads = 0;
    const baseTransport = f.reads.transport;
    const key = songKeyOf({
      chainId: 6343,
      posts: f.config.postsContract,
      communityId: f.config.communityId,
      postId: f.post.postId,
    });
    const projection = createDancePublishedSongProjection({
      db: f.f.db,
      config: f.config,
      reads: {
        ...f.reads,
        contentCache,
        transport: async (request) => {
          if (new URL(request.url).pathname.endsWith(cid)) audioDownloads++;
          return baseTransport(request);
        },
      },
      currentConfiguration: async () => f.config,
    });

    // With an already-published clip's publicSong.durationSamples, even an
    // uncached song with no songAudioDuration row and offline audio storage
    // downloads zero song audio bytes and writes nothing to R2.
    assert.equal(await f.f.media.head(cacheKey), null);
    let offlineAudioCalls = 0;
    const offlineReads = {
      ...f.reads,
      contentCache,
      transport: async (request: Request) => {
        if (new URL(request.url).pathname.endsWith(cid)) {
          offlineAudioCalls++;
          return new Response("offline", { status: 503 });
        }
        return baseTransport(request);
      },
    };
    const offlineProjection = createDancePublishedSongProjection({
      db: f.f.db,
      config: f.config,
      reads: offlineReads,
      currentConfiguration: async () => f.config,
    });
    const manifestSha256 = hashJson(f.post);
    const fromClipRecord = await offlineProjection(key, 1, undefined, {
      postId: f.post.postId,
      manifestSha256,
      audioSha256: f.audio.sha256.slice(2),
      durationSamples: 250 * 1152,
    });
    assert.equal(offlineAudioCalls, 0);
    assert.equal(fromClipRecord.durationSamples, 250 * 1152);
    assert.equal(await f.f.media.head(cacheKey), null);
    assert.equal(
      (await readMediaNotBefore(f.f.db, f.config.communityId)).dates.size,
      0,
    );
    // Mismatched or invalid duration info on a clip is refused immediately
    // without downloading song audio from IPFS.
    for (const bad of [
      {
        postId: f.post.postId,
        manifestSha256: `0x${"ff".repeat(32)}`,
        audioSha256: f.audio.sha256.slice(2),
        durationSamples: 250 * 1152,
      },
      {
        postId: `0x${"ee".repeat(32)}`,
        manifestSha256,
        audioSha256: f.audio.sha256.slice(2),
        durationSamples: 250 * 1152,
      },
      {
        postId: f.post.postId,
        manifestSha256,
        audioSha256: "00".repeat(32),
        durationSamples: 250 * 1152,
      },
      {
        postId: f.post.postId,
        manifestSha256,
        audioSha256: f.audio.sha256.slice(2),
        durationSamples: 0,
      },
    ]) {
      await assert.rejects(
        offlineProjection(key, 1, undefined, bad),
        /dance_song_revision_changed/,
      );
    }
    assert.equal(offlineAudioCalls, 0);

    // First measurement without a clip record when audio is evicted from R2:
    // probes once, does NOT write evicted audio back to R2, and does NOT stamp notBefore.
    const first = await projection(key, 1);
    assert.equal(audioDownloads, 1);
    assert.equal(first.durationSamples, 250 * 1152);
    assert.equal(await f.f.media.head(cacheKey), null);
    assert.equal(
      (await readMediaNotBefore(f.f.db, f.config.communityId)).dates.size,
      0,
    );

    // Once songAudioDuration is saved, a clip reporting the wrong duration is
    // refused immediately without any audio download.
    await assert.rejects(
      offlineProjection(key, 1, undefined, {
        postId: f.post.postId,
        manifestSha256,
        audioSha256: f.audio.sha256.slice(2),
        durationSamples: 999,
      }),
      /dance_song_revision_changed/,
    );
    assert.equal(offlineAudioCalls, 0);

    // Subsequent projection and postId checks reuse the saved duration with 0 audio downloads.
    const offlineByPostId = createDancePublishedSongFactsByPostId({
      db: f.f.db,
      config: f.config,
      reads: offlineReads,
      currentConfiguration: async () => f.config,
    });
    const second = await offlineProjection(key, 1);
    const third = await offlineByPostId(f.post.postId);
    assert.equal(offlineAudioCalls, 0);
    assert.equal(second.durationSamples, first.durationSamples);
    assert.equal(third.durationSamples, first.durationSamples);
    assert.equal(
      (await readMediaNotBefore(f.f.db, f.config.communityId)).dates.size,
      0,
    );
  } finally {
    await f.dispose();
  }
});
