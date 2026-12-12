// Web2 schema/4 public reference video selection, old allowsDerivatives:false song admission,
// real local FFmpeg rendering, signed-out playback, preserved private-review
// participant recordings/operator review, and Dance catalogue separation.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { hashTypedData, recoverTypedDataAddress, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  buildWeb2PrivatePracticeReleaseBindings,
  type CanonicalDanceSourceV2Json,
} from "../deploy/linux/web2-private-practice-release.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { UNREGISTERED_OWNER_POLICY_HASH, UNREGISTERED_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import type { PublishedMediaSong } from "../packages/community-media/contracts.ts";
import { FFmpegMediaProcessor } from "../packages/community-media/ffmpeg.ts";
import {
  COMMUNITY_PUBLIC_VIDEO_PURPOSE,
  communityMediaPostingDecisionTypedData,
} from "../packages/community-media/posting-decision.ts";
import {
  BoundMediaProcessor,
  communityMediaRender,
} from "../packages/community-media/processor-transport.ts";
import { MediaError, sha256 } from "../packages/community-media/validation.ts";
import {
  communityFetch,
  communityQueue,
  communityScheduled,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import {
  selectedCommunityMediaPosting,
  verifyCommunityMediaPostingDecision,
} from "../services/community-media-posting.ts";
import {
  CommunityPrivateDance,
  createPrivatePracticeDance,
} from "../services/community-private-dance.ts";
import { DANCE_HOST_INPUTS_SCHEMA_PROPOSAL } from "../services/dance-account-facts-store.ts";
import {
  DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL,
  DanceSource3Bindings,
} from "../services/dance-source3-bindings.ts";
import {
  closedDanceReferenceAccess,
  createDanceProtectedHostProducers,
} from "../services/dance-protected-host.ts";
import { communityRuntime } from "./community-runtime.ts";
import { danceFixture, dh } from "./dance-fixture.ts";
import { walletAuthorityFixture } from "./fixtures/wallet-account-authority.ts";

const exec = promisify(execFile);
const learner = privateKeyToAccount(`0x${"11".repeat(32)}`),
  reviewerAccount = privateKeyToAccount(`0x${"33".repeat(32)}`),
  stranger = privateKeyToAccount(`0x${"22".repeat(32)}`),
  controller = privateKeyToAccount(`0x${"21".repeat(32)}`);
const origin = "https://web2-dance.fixture";
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

function config(): Web2CommunityConfig {
  return {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: address(31),
    communityId: dh(1) as Hex,
    communityKey: hex(32),
    installationId: hex(33),
    configurationRevision: 1,
    postsContract: address(34),
    controller: controller.address.toLowerCase() as `0x${string}`,
    publisher: address(35),
    operatorPayments: address(0),
    learningRecords: address(36),
    app: { label: "Web2 Dance fixture", origin },
    feed: { endpoint: origin + "/api/feed", signingKeyId: "fixture" },
    policies: {
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: controller.address.toLowerCase() as `0x${string}`,
    },
    publisherRevocations: [],
  };
}

function deployment(c: Web2CommunityConfig): Web2CommunityDeploymentProfile {
  return {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Web2 Dance fixture",
    planId: "0x" + "a".repeat(64),
    postingPeriod: "fixture",
    rpcUrl: "https://rpc.fixture",
    ipfsGateways: [],
    managedOrigin: "https://managed.fixture",
    directoryProfile: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: c.directory,
      directoryCodeHash: hex(41),
      directoryAbiSha256: hex(42),
      sourceCommit: "1".repeat(40),
      deploymentBlock: "1",
      communityId: c.communityId,
      communityKey: c.communityKey,
      installationId: c.installationId,
    },
    posts: {
      address: c.postsContract,
      runtimeCodeHash: hex(43),
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  } as Web2CommunityDeploymentProfile;
}

async function signIn(
  post: (
    path: string,
    body: unknown,
    more?: Record<string, string>,
  ) => Promise<Response>,
  account: typeof learner,
) {
  const challengeResponse = await post("/api/auth/challenge", {
    address: account.address,
  });
  assert.equal(challengeResponse.status, 200);
  const challenge = (await challengeResponse.json()) as {
    id: string;
    message: string;
  };
  const verified = await post("/api/auth/verify", {
    id: challenge.id,
    signature: await account.signMessage({ message: challenge.message }),
  });
  assert.equal(verified.status, 200);
  const body = (await verified.json()) as { csrf: string };
  return {
    cookie: verified.headers.get("set-cookie")!.split(";")[0]!,
    "x-csrf-token": body.csrf,
  };
}

function scriptedVerification(
  c: Web2CommunityConfig,
  typed: ReturnType<typeof communityMediaPostingDecisionTypedData>,
  signature: Hex,
) {
  const safe = {
    number: 90n,
    hash: hex(90),
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
  };
  const digest = hashTypedData(typed).slice(2).toLowerCase(),
    proof = signature.slice(2).toLowerCase();
  const client = {
    getChainId: async () => c.chainId,
    getBlock: async () => safe,
    call: async ({ data }: { data?: string }) => ({
      data:
        data?.toLowerCase().includes(digest) &&
        data.toLowerCase().includes(proof)
          ? "0x01"
          : "0x00",
    }),
  } as unknown as PublicClient;
  return {
    client,
    currentConfiguration: async () => c,
    now: () => Number(safe.timestamp),
    maxSafeBlockAgeSeconds: 300n,
  };
}

test(
  "Web2 public video FFmpeg render, signed-out playback, old allowsDerivatives:false song admission, private-review preservation, and catalogue check",
  { timeout: 60000 },
  async (t) => {
    const runtime = await communityRuntime();
    const dir = await mkdtemp(join(tmpdir(), "pirate-web2-dance-media-"));
    t.after(async () => {
      await rm(dir, { recursive: true, force: true });
      await runtime.dispose();
    });

    const sourcePath = join(dir, "clip.mp4"),
      songPath = join(dir, "song.mp3");
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=30:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=48000:duration=6",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-ar",
      "48000",
      sourcePath,
    ]);
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=7.2",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "-ar",
      "48000",
      "-ac",
      "1",
      songPath,
    ]);
    const clipBytes = new Uint8Array(await readFile(sourcePath)),
      songAudioBytes = new Uint8Array(await readFile(songPath)),
      clipSha256 = await sha256(clipBytes),
      songAudioSha256 = await sha256(songAudioBytes);

    const c = config(),
      d = deployment(c);
    const mediaSchema = await readFile(
      new URL("../packages/community-media/schema.sql", import.meta.url),
      "utf8",
    );
    const danceSchema = await readFile(
      new URL("../packages/dance/schema.sql", import.meta.url),
      "utf8",
    );
    await runtime.db.batch(
      [
        mediaSchema,
        danceSchema,
        DANCE_HOST_INPUTS_SCHEMA_PROPOSAL,
        DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL,
      ]
        .flatMap((sql) =>
          sql
            .replace(/--[^\n]*/g, "")
            .trim()
            .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
            .map((s) => s.trim())
            .filter(Boolean),
        )
        .map((s) => runtime.db.prepare(s)),
    );

    const allowedPostId = hex(101),
      blockedPostId = hex(102);
    const allowedSong: PublishedMediaSong = {
      communityId: c.communityId,
      songKey: dh(10),
      songRevision: 1,
      audioSha256: songAudioSha256,
      durationSamples: 7 * 48_000,
      title: "Permitted reference song",
      allowsDerivatives: true,
    };
    const blockedSong: PublishedMediaSong = {
      communityId: c.communityId,
      songKey: dh(11),
      songRevision: 1,
      audioSha256: songAudioSha256,
      durationSamples: 7 * 48_000,
      title: "Locked derivative song",
      allowsDerivatives: false,
    };
    const songsByKey = new Map<string, PublishedMediaSong>([
      [allowedSong.songKey, allowedSong],
      [blockedSong.songKey, blockedSong],
    ]);
    const songsByPost = new Map<string, PublishedMediaSong>([
      [allowedPostId, allowedSong],
      [blockedPostId, blockedSong],
    ]);

    let ffmpegRenders = 0;
    const ffmpegProcessor = new FFmpegMediaProcessor({
      tempRoot: dir,
      loadSong: async () => songAudioBytes,
    });

    const fixture = danceFixture(),
      inner = fixture.ports;
    let reviewerAccountId = "";
    const dance = {
      ...inner,
      authority: async (community: string, actorId: string, learnerId: string) => {
        const isReviewer = actorId === reviewerAccountId;
        const facts = await inner.authority(
          community,
          isReviewer ? "owner" : "learner",
          "learner",
        );
        return {
          ...facts,
          actor: {
            ...facts.actor,
            accountId: actorId,
            knownAliases: [actorId],
          },
          learner: {
            ...facts.learner,
            accountId: learnerId,
            knownAliases: [learnerId],
          },
          owner: {
            ...facts.owner,
            accountId: reviewerAccountId || facts.owner.accountId,
            expiresAtMs: Date.now() + 3_600_000,
          },
          fence: { sql: "1", values: [] },
        };
      },
      authorization: async () => ({ sql: "1", values: [] }),
      reviewerAuthorization: async () => ({ sql: "1", values: [] }),
      rules: async () => ({ sql: "1", values: [] }),
      admitCapture: async (
        community: string,
        actorId: string,
        selection: {
          songKey: string;
          offerId: string | null;
          referenceId: string | null;
        },
      ) => {
        const admitted = await inner.admitCapture(community, "learner", selection);
        const currentAuthority = await inner.authority(
          community,
          "learner",
          "learner",
        );
        return {
          ...admitted,
          capture: {
            ...admitted.capture,
            learner: {
              ...admitted.capture.learner,
              accountId: actorId,
              knownAliases: [actorId],
            },
            audioSha256: `0x${songAudioSha256}`,
            songDurationSamples: allowedSong.durationSamples,
            startSample: 0,
            durationSamples: 6 * 48_000,
            expected: {
              ownerEpoch: currentAuthority.owner.epoch,
              configurationRevision:
                currentAuthority.epochs.configurationRevision,
              rulesEpoch: currentAuthority.epochs.rulesEpoch,
              mediaEpoch: currentAuthority.epochs.mediaEpoch,
            },
            expiresAtMs: Date.now() + 3_600_000,
          },
          fence: { sql: "1", values: [] },
        };
      },
    };

    const queuedJobs: unknown[] = [];
    let activeDance!: CommunityPrivateDance;
    const renderer = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        ffmpegRenders++;
        const request = new Request(input, {
          ...init,
          body: await new Response(init?.body).arrayBuffer(),
        });
        return communityMediaRender(request, ffmpegProcessor, {
          authorize: async () => true,
          current: async (_community, id) =>
            activeDance.media.ports.repository.get(id),
          song: async (_community, songKey, songRevision) => {
            const found = songsByKey.get(songKey);
            assert.ok(found && found.songRevision === songRevision);
            return found;
          },
          now: () => Date.now(),
        });
      },
    };

    const source3 = new DanceSource3Bindings({
      db: runtime.db,
      communityId: c.communityId,
      sourceHash: dh(24),
      dance,
    });
    const base = {
      db: runtime.db,
      bucket: runtime.media,
      communityId: c.communityId,
      renderer,
      dance,
      source3,
      active: async () => true,
      reservation: (
        actor: { accountId: string },
        intent: Parameters<typeof source3.reservation>[1],
        song: PublishedMediaSong,
      ) => source3.reservation(actor, intent, song),
      preview: (
        who: { accountId: string },
        media: Parameters<typeof source3.preview>[1],
      ) => source3.preview(who, media),
      song: async (songKey: string, songRevision: number) => {
        const found = songsByKey.get(songKey);
        assert.ok(found && found.songRevision === songRevision, "song_not_found");
        return found;
      },
      songByPostId: async (postId: string) => {
        const found = songsByPost.get(postId);
        assert.ok(found, "song_not_found");
        return {
          version: "pirate.community-video-song-facts/1" as const,
          communityId: c.communityId,
          postId,
          postRevision: 1,
          audioRevision: 1,
          songKey: found.songKey,
          songRevision: found.songRevision,
          audioSha256: found.audioSha256,
          durationSamples: found.durationSamples,
          title: found.title,
          ...(found.allowsDerivatives !== undefined
            ? { allowsDerivatives: found.allowsDerivatives }
            : {}),
        };
      },
      enqueue: async (job: {
        kind: "community-media/1";
        communityId: string;
        mediaId: string;
      }) => {
        queuedJobs.push(job);
      },
    };
    activeDance = new CommunityPrivateDance(base);

    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: {
        send: async (job: unknown) => {
          queuedJobs.push(job);
        },
      },
      ASSETS: { fetch: async () => new Response("fixture") },
      COMMUNITY_NAME: "fixture",
      PLAN_ID: d.planId,
      APPLICATION_PROFILE_HASH: hex(44),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
      DANCE_PRODUCTION_INPUTS: {},
    } as unknown as CommunityEnv;
    const ports: CommunityDependencies = {
      deployment: d,
      configuration: async () => c,
      freshConfiguration: async () => c,
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
      privateDance: async () => activeDance,
    };
    const call = (path: string, options: RequestInit = {}, selected = true) => {
      const requestEnv = selected
        ? env
        : ({ ...env, DANCE_PRODUCTION_INPUTS: undefined } as unknown as CommunityEnv);
      return communityFetch(
        new Request(origin + path, options),
        requestEnv,
        selected ? ports : { ...ports, privateDance: undefined },
      );
    };
    const post = (
      path: string,
      body: unknown,
      more: Record<string, string> = {},
      selected = true,
    ) =>
      call(
        path,
        {
          method: "POST",
          headers: { origin, "content-type": "application/json", ...more },
          body: JSON.stringify(body),
        },
        selected,
      );
    const drainQueue = async () => {
      while (queuedJobs.length > 0) {
        const body = queuedJobs.shift()!;
        await communityQueue(
          {
            messages: [
              {
                body,
                ack() {},
                retry() {
                  throw new Error("unexpected media queue retry");
                },
              } as unknown as Message<never>,
            ],
          },
          env,
          ports,
        );
      }
    };

    // Without Dance production inputs, /api/media stays 404 on Web2.
    assert.equal(
      (
        await call(
          `/api/media/capability?songKey=${encodeURIComponent(allowedSong.songKey)}&songRevision=1`,
          {},
          false,
        )
      ).status,
      404,
    );

    const auth = await signIn(post, learner);
    const reviewerAuth = await signIn(post, reviewerAccount);
    const account = await runtime.db
      .prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
      .bind(learner.address.toLowerCase())
      .first<{ account_id: string }>();
    const reviewerRow = await runtime.db
      .prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
      .bind(reviewerAccount.address.toLowerCase())
      .first<{ account_id: string }>();
    assert.ok(account && reviewerRow);
    reviewerAccountId = reviewerRow.account_id;

    // Sign controller posting decision for learner.
    const now = Math.floor(Date.now() / 1000);
    const decisionBody = {
      schema: "pirate.community-media-posting-decision/1" as const,
      purpose: COMMUNITY_PUBLIC_VIDEO_PURPOSE,
      communityId: c.communityId,
      origin,
      accountId: account.account_id,
      wallet: learner.address.toLowerCase() as `0x${string}`,
      validFrom: now - 60,
      expiresAt: now + 3600,
    };
    const typed = communityMediaPostingDecisionTypedData(decisionBody, c);
    const signature = await controller.signTypedData(typed);
    assert.equal(
      (await recoverTypedDataAddress({ ...typed, signature })).toLowerCase(),
      controller.address.toLowerCase(),
    );
    const verification = scriptedVerification(c, typed, signature);
    activeDance = new CommunityPrivateDance({
      ...base,
      publicPosting: selectedCommunityMediaPosting({
        db: runtime.db,
        config: c,
        decision: { decision: decisionBody, signature },
        verification,
      }),
    });

    const caps = (await (await call("/api/capabilities")).json()) as {
      publicVideo?: boolean;
      dance?: unknown;
    };
    assert.equal(caps.publicVideo, true);

    // 1. Every song is available for member videos: an already-published song
    // whose signed terms say allowsDerivatives:false is treated like any other.
    const oldSongCap = (await (
      await call(
        `/api/media/capability?songKey=${encodeURIComponent(blockedSong.songKey)}&songRevision=1`,
        { headers: auth },
      )
    ).json()) as { publicPosting: { allowed: boolean; reason: string } };
    assert.equal(oldSongCap.publicPosting.allowed, true);

    const oldSongPreflight = await post(
      `/api/media/songs/${blockedPostId}/preflight`,
      {
        song_post_id: blockedPostId,
        interval: { clip_start_samples: 0, clip_duration_samples: 6 * 48_000 },
      },
      auth,
    );
    assert.equal(oldSongPreflight.status, 200, await oldSongPreflight.clone().text());
    assert.deepEqual(
      ((await oldSongPreflight.json()) as { interval: unknown }).interval,
      { accepted: true },
    );

    const oldSongReserve = await post(
      "/api/media",
      {
        requestId: "old_song_member_video_001",
        songKey: blockedSong.songKey,
        songRevision: 1,
        recordingSha256: clipSha256,
        bytes: clipBytes.byteLength,
        startSample: 0,
        durationSamples: 6 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
      },
      auth,
    );
    assert.equal(oldSongReserve.status, 201, await oldSongReserve.clone().text());
    const oldSongItem = (await oldSongReserve.json()) as { id: string };
    const oldSongWithdrawn = await call(`/api/media/${oldSongItem.id}`, {
      method: "DELETE",
      headers: { ...auth, origin },
    });
    assert.equal(oldSongWithdrawn.status, 200, await oldSongWithdrawn.clone().text());
    assert.equal(ffmpegRenders, 0);

    // 2. Permitted song preflight + public-feed reservation + upload + real FFmpeg queue render.
    const allowedPreflight = await post(
      `/api/media/songs/${allowedPostId}/preflight`,
      {
        song_post_id: allowedPostId,
        interval: { clip_start_samples: 0, clip_duration_samples: 6 * 48_000 },
      },
      auth,
    );
    assert.equal(allowedPreflight.status, 200);
    const preflightBody = (await allowedPreflight.json()) as {
      state: string;
      interval: { accepted: boolean };
    };
    assert.equal(preflightBody.state, "ready");
    assert.deepEqual(preflightBody.interval, { accepted: true });

    const publicReserved = await post(
      "/api/media",
      {
        requestId: "allowed_public_video_001",
        songKey: allowedSong.songKey,
        songRevision: 1,
        recordingSha256: clipSha256,
        bytes: clipBytes.byteLength,
        startSample: 0,
        durationSamples: 6 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
      },
      auth,
    );
    assert.equal(publicReserved.status, 201, await publicReserved.clone().text());
    const publicItem = (await publicReserved.json()) as { id: string };
    const uploaded = await call(`/api/media/${publicItem.id}/upload`, {
      method: "PUT",
      headers: { ...auth, origin },
      body: clipBytes,
    });
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    await drainQueue();
    assert.equal(ffmpegRenders, 1);

    const record = await activeDance.media.ports.repository.get(publicItem.id);
    assert.equal(record.state, "ready", record.error);
    assert.equal(record.rendition?.videoCodec, "h264");
    assert.equal(record.rendition?.audioCodec, "aac");

    // 3. Signed-out feed & byte-range playback.
    const feedRes = await call("/api/media/feed");
    assert.equal(feedRes.status, 200);
    const feedBody = (await feedRes.json()) as {
      items: Array<{ id: string; playbackUrl: string; title: string }>;
    };
    assert.equal(feedBody.items.length, 1);
    assert.equal(feedBody.items[0]!.id, publicItem.id);
    assert.equal(feedBody.items[0]!.title, "Permitted reference song");

    const rangeRes = await call(`/api/media/${publicItem.id}/playback`, {
      headers: { range: "bytes=0-15" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 16);

    const fullRes = await call(`/api/media/${publicItem.id}/playback`);
    assert.equal(fullRes.status, 200);
    const fullBytes = new Uint8Array(await fullRes.arrayBuffer());
    assert.equal(await sha256(fullBytes), record.rendition?.sha256);

    // 4. Private participant recording & operator review stay strictly isolated.
    const consent = {
      accepted: true,
      version: "dance-consent-proposed-v4",
      termsHash: dh(5),
      publicityPolicyHash: dh(25),
    };
    const captureRes = await post(
      "/api/dance/captures",
      {
        commandId: "private_capture_001",
        songKey: allowedSong.songKey,
        offerId: null,
        referenceId: null,
        consent,
      },
      { ...auth, "x-dance-account": account.account_id },
    );
    assert.equal(captureRes.status, 200, await captureRes.clone().text());
    const captureBody = (await captureRes.json()) as {
      captureId: string;
      captureHash: string;
    };

    // Private reservation without x-dance-account fails closed with 409.
    assert.equal(
      (
        await post(
          "/api/media",
          {
            requestId: "private_missing_header_001",
            songKey: allowedSong.songKey,
            songRevision: 1,
            recordingSha256: clipSha256,
            bytes: clipBytes.byteLength,
            startSample: 0,
            durationSamples: 6 * 48_000,
            purpose: "private-review",
            publicConsent: false,
          },
          {
            ...auth,
            "x-dance-capture-id": captureBody.captureId,
            "x-dance-capture-hash": captureBody.captureHash,
          },
        )
      ).status,
      409,
    );

    const privateRes = await post(
      "/api/media",
      {
        requestId: "private_review_001",
        songKey: allowedSong.songKey,
        songRevision: 1,
        recordingSha256: clipSha256,
        bytes: clipBytes.byteLength,
        startSample: 0,
        durationSamples: 6 * 48_000,
        purpose: "private-review",
        publicConsent: false,
      },
      {
        ...auth,
        "x-dance-account": account.account_id,
        "x-dance-capture-id": captureBody.captureId,
        "x-dance-capture-hash": captureBody.captureHash,
      },
    );
    assert.equal(privateRes.status, 201, await privateRes.clone().text());
    const privateItem = (await privateRes.json()) as { id: string };
    assert.equal(
      (
        await call(`/api/media/${privateItem.id}/upload`, {
          method: "PUT",
          headers: {
            ...auth,
            origin,
            "x-dance-account": account.account_id,
          },
          body: clipBytes,
        })
      ).status,
      200,
    );
    await drainQueue();
    assert.equal(ffmpegRenders, 2);

    // Private recording never leaks into /api/media/feed or signed-out playback.
    const feedAfterPrivate = (await (await call("/api/media/feed")).json()) as {
      items: Array<{ id: string }>;
    };
    assert.deepEqual(
      feedAfterPrivate.items.map((i) => i.id),
      [publicItem.id],
    );
    assert.equal(
      (await call(`/api/media/${privateItem.id}/playback`)).status,
      401,
    );
    const strangerAuth = await signIn(post, stranger);
    assert.equal(
      (
        await call(`/api/media/${privateItem.id}/playback`, {
          headers: { ...strangerAuth, "x-dance-account": "wrong_account" },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await call(`/api/media/${privateItem.id}/playback`, {
          headers: { ...auth, "x-dance-account": account.account_id },
        })
      ).status,
      200,
    );

    // Submit private recording for operator review and verify operator queue & playback.
    const submitRes = await post(
      "/api/dance/reviews",
      {
        commandId: "private_submit_001",
        captureId: captureBody.captureId,
        mediaId: privateItem.id,
        recordingSha256: `0x${clipSha256}`,
      },
      { ...auth, "x-dance-account": account.account_id },
    );
    assert.equal(submitRes.status, 200, await submitRes.clone().text());
    const queueRes = await call("/api/dance/queue", {
      headers: { ...reviewerAuth, "x-dance-account": reviewerRow.account_id },
    });
    assert.equal(queueRes.status, 200, await queueRes.clone().text());
    const queueBody = (await queueRes.json()) as {
      items: Array<{ reviewId: string }>;
    };
    assert.equal(queueBody.items.length, 1);
    assert.equal(queueBody.items[0]!.reviewId, captureBody.captureId);
    assert.equal(
      (
        await call(`/api/media/${privateItem.id}/playback`, {
          headers: {
            ...reviewerAuth,
            "x-dance-account": reviewerRow.account_id,
          },
        })
      ).status,
      200,
    );

    const passVerdictRes = await post(
      `/api/dance/reviews/${captureBody.captureId}/verdict`,
      {
        commandId: "operator_pass_verdict_001",
        revision: 1,
        verdict: "pass",
        consentVersion: "dance-reviewer-proposed-v5",
      },
      { ...reviewerAuth, "x-dance-account": reviewerRow.account_id },
    );
    assert.equal(passVerdictRes.status, 200, await passVerdictRes.clone().text());

    // 5. Ordinary public videos and passed participant takes do NOT populate dance_host_selections.
    const selectionCount = await runtime.db
      .prepare("SELECT count(*) AS count FROM dance_host_selections")
      .first<{ count: number }>();
    assert.equal(selectionCount?.count, 0);
    await assert.rejects(
      closedDanceReferenceAccess(
        {} as Parameters<typeof closedDanceReferenceAccess>[0],
      ),
      /dance_reference_access_unavailable/,
    );
    const sharedClient = {} as PublicClient;
    const protectedHost = createDanceProtectedHostProducers({
      db: runtime.db,
      source: {
        schema: "pirate.dance-verdict/1",
        domain: {
          chainId: 6343n,
          communityId: c.communityId,
          verifier: address(20),
        },
        pin: {
          directory: c.directory,
          directoryRuntimeHash: hex(51),
          v4: c.learningRecords,
          v4RuntimeHash: hex(52),
          posts: c.postsContract,
          postsRuntimeHash: hex(43),
          fixedPublisher: c.publisher,
          deploymentBlock: 1n,
          runtimeCodeHash: hex(53),
          rulesSha256: hex(55),
          rubricSha256: hex(56),
          termsSha256: hex(57),
          mediaPolicySha256: hex(58),
          publicityPolicyHash: hex(59),
        },
        capturePolicy: address(21),
        capturePolicyRuntimeHash: hex(60),
        sourceHash: hex(61),
      },
      config: c,
      client: sharedClient,
      reads: {
        client: sharedClient,
        profile: {
          address: c.postsContract,
          runtimeCodeHash: hex(43),
          deploymentBlock: 1n,
        },
      },
    });
    activeDance = new CommunityPrivateDance({
      ...base,
      catalogue: protectedHost.catalogue,
      publicPosting: selectedCommunityMediaPosting({
        db: runtime.db,
        config: c,
        decision: { decision: decisionBody, signature },
        verification,
      }),
    });
    const catalogueRes = await call(
      `/api/dance/catalogue?songKey=${encodeURIComponent(allowedSong.songKey)}`,
      { headers: { ...auth, "x-dance-account": account.account_id } },
    );
    assert.equal(catalogueRes.status, 503);
    assert.deepEqual(await catalogueRes.json(), {
      error: "dance_host_context_missing",
    });
    await assert.rejects(
      protectedHost.catalogue.select(c.communityId, account.account_id, {
        songKey: allowedSong.songKey,
        offerId: null,
        referenceId: publicItem.id,
      }),
      /dance_host_context_missing/,
    );
  },
);

test(
  "real bounded controller verifier accepts only the exact fixture-signed media decision and refuses wrong signer or stale safe view",
  { timeout: 60000 },
  async (t) => {
    const f = await walletAuthorityFixture();
    t.after(f.close);
    const controllerAccount = privateKeyToAccount(`0x${"4".padStart(64, "0")}`),
      foreignSigner = privateKeyToAccount(`0x${"6".padStart(64, "0")}`);
    const now = f.now();
    const decision = {
      schema: "pirate.community-media-posting-decision/1" as const,
      purpose: COMMUNITY_PUBLIC_VIDEO_PURPOSE,
      communityId: f.config.communityId,
      origin: f.config.app.origin,
      accountId: "owner_account",
      wallet: foreignSigner.address.toLowerCase() as `0x${string}`,
      validFrom: now - 60,
      expiresAt: now + 3600,
    };
    const typed = communityMediaPostingDecisionTypedData(decision, f.config);
    const signature = await controllerAccount.signTypedData(typed);
    const verification = {
      client: f.client,
      currentConfiguration: async () => f.config,
      now: f.now,
      maxSafeBlockAgeSeconds: 300n,
    };
    await verifyCommunityMediaPostingDecision(
      { decision, signature },
      f.config,
      verification,
    );
    const wrongSignature = await foreignSigner.signTypedData(typed);
    await assert.rejects(
      verifyCommunityMediaPostingDecision(
        { decision, signature: wrongSignature },
        f.config,
        verification,
      ),
      (error) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "untrusted_media_posting_decision_signer",
    );
    await assert.rejects(
      verifyCommunityMediaPostingDecision({ decision, signature }, f.config, {
        ...verification,
        now: () => f.now() + 301,
      }),
      (error) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "media_posting_decision_safe_view_unavailable",
    );
  },
);

test(
  "installed Web2 private-v2 release carries no per-member posting grant and /api/capabilities advertises public video for ordinary members",
  { timeout: 60000 },
  async (t) => {
    const f = await walletAuthorityFixture();
    const runtime = await communityRuntime();
    t.after(async () => {
      await runtime.dispose();
      await f.close();
    });
    for (const migration of [
      "0015_community_media.sql",
      "0016_dance.sql",
      "0017_dance_canonical_controls.sql",
      "0022_dance_private_practice.sql",
      "0023_dance_private_verdict_release.sql",
    ]) {
      const sql = await readFile(
        new URL(`../apps/community-wizard/infra/migrations/${migration}`, import.meta.url),
        "utf8",
      );
      await runtime.db.batch(
        sql
          .replace(/--[^\n]*/g, "")
          .trim()
          .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => runtime.db.prepare(s)),
      );
    }

    const c = f.config;
    // Both senders use the fifth local account in hostedFixture.
    const publisherKey = `0x${"5".padStart(64, "0")}` as const;
    assert.equal(privateKeyToAccount(publisherKey).address.toLowerCase(), c.publisher);
    const d: Web2CommunityDeploymentProfile = {
      schema: "pirate.community-deployment/2",
      origin: c.app.origin,
      name: c.app.label,
      planId: "0x" + "a".repeat(64),
      postingPeriod: "fixture",
      rpcUrl: "https://rpc.fixture",
      ipfsGateways: [],
      managedOrigin: "https://managed.fixture",
      directoryProfile: {
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        directory: c.directory,
        directoryCodeHash: hex(41),
        directoryAbiSha256: hex(42),
        sourceCommit: "1".repeat(40),
        deploymentBlock: "1",
        communityId: c.communityId,
        communityKey: c.communityKey,
        installationId: c.installationId,
      },
      posts: {
        address: c.postsContract,
        runtimeCodeHash: hex(43),
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "300" },
    } as Web2CommunityDeploymentProfile;

    const learnerConsentText = "Dance learner consent fixture";
    const reviewerConsentText = "Dance reviewer consent fixture";
    const mediaPolicyDocument = canonical(DANCE_PRIVATE_MEDIA_POLICY);
    const dancePolicy: DancePrivatePolicyV2 = {
      version: "pirate.dance-private-policy/2",
      configurationRevision: c.configurationRevision,
      rulesEpoch: 1,
      mediaEpoch: 1,
      captureTtlMs: 300_000,
      consent: {
        version: "dance-consent-v2",
        termsHash: hashText(learnerConsentText),
        publicityPolicyHash: hashText("publicity"),
        text: learnerConsentText,
        admission: "admitted",
      },
      reviewerConsent: {
        version: "reviewer-consent-v2",
        termsHash: hashText(reviewerConsentText),
        publicityPolicyHash: hashText("publicity"),
        text: reviewerConsentText,
        admission: "admitted",
      },
      rulesDocument: "Dance rules",
      rubricText: "Dance rubric",
      mediaPolicyDocument,
    };
    const dancePin = {
      directory: c.directory as `0x${string}`,
      directoryRuntimeHash: hashText("dir") as Hex,
      learningRecords: c.learningRecords as `0x${string}`,
      learningRecordsRuntimeHash: hashText("learning") as Hex,
      posts: c.postsContract as `0x${string}`,
      postsRuntimeHash: hashText("posts") as Hex,
      executionRule: hashText("rule") as Hex,
      deploymentBlock: 1n,
      runtimeCodeHash: hashText("dance-code") as Hex,
    };
    const danceDomain = {
      chainId: 6343n,
      verifier: address(77),
      communityId: c.communityId,
    };
    const danceSource: CanonicalDanceSourceV2Json = {
      schema: "pirate.dance-canonical-source/2",
      domain: {
        chainId: "6343",
        verifier: address(77),
        communityId: c.communityId,
      },
      pin: {
        ...dancePin,
        deploymentBlock: "1",
      },
      sourceHash: danceSourceHash(danceDomain, dancePin),
      capturePolicy: address(78),
      capturePolicyRuntimeHash: hashText("capture-policy-code") as Hex,
    };

    const nowSec = f.now();

    // The release binding producer has no per-member grant: it never emits
    // DANCE_PRIVATE_V2_PUBLIC_VIDEO_POSTING_JSON for any selection.
    const release = buildWeb2PrivatePracticeReleaseBindings({
      deployment: d,
      dance: {
        policy: dancePolicy,
        source: danceSource,
        rendererService: "dance-renderer",
        publisherKeyFile: "/run/pirate/secrets/dance-publisher.key",
      },
    });
    assert.equal(
      release.applicationBindings.some((b) =>
        b.name.includes("PUBLIC_VIDEO_POSTING"),
      ),
      false,
    );

    const bindingMap = new Map(
      release.applicationBindings
        .filter((b) => b.text !== undefined)
        .map((b) => [b.name, b.text!]),
    );
    const makeEnv = (staleGrantJson?: string) =>
      ({
        DB: runtime.db,
        MEDIA: runtime.media,
        JOBS: { send: async () => {} },
        ASSETS: { fetch: async () => new Response("fixture") },
        COMMUNITY_NAME: c.app.label,
        PLAN_ID: d.planId,
        APPLICATION_PROFILE_HASH: hex(44),
        COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKey,
        DANCE_PUBLISHER_PRIVATE_KEY: publisherKey,
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(d),
        COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: bindingMap.get(
          "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
        ),
        DANCE_PRIVATE_V2_POLICY_JSON: bindingMap.get("DANCE_PRIVATE_V2_POLICY_JSON"),
        DANCE_PRIVATE_V2_SOURCE_JSON: bindingMap.get("DANCE_PRIVATE_V2_SOURCE_JSON"),
        DANCE_PRIVATE_V2_RENDERER: {
          fetch: async () => new Response("unused", { status: 500 }),
        },
        ...(staleGrantJson !== undefined
          ? { DANCE_PRIVATE_V2_PUBLIC_VIDEO_POSTING_JSON: staleGrantJson }
          : {}),
      }) as unknown as CommunityEnv;

    // Deliberately omit ports.privateDance and env.DANCE_PRIVATE_V2_INPUTS so
    // communityFetch exercises both normal installed entries:
    // resolveWeb2PrivateDanceV2Inputs and the /api/capabilities branch.
    const installedPorts: CommunityDependencies = {
      deployment: d,
      configuration: async () => c,
      freshConfiguration: async () => c,
      publicReads: {
        client: f.client,
        profile: {
          address: c.postsContract,
          runtimeCodeHash: hex(43),
          deploymentBlock: 1n,
        },
      },
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
      now: () => nowSec * 1000,
    };
    const fetchCaps = async (staleGrantJson?: string) => {
      const res = await communityFetch(
        new Request(`${c.app.origin}/api/capabilities`),
        makeEnv(staleGrantJson),
        installedPorts,
      );
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as {
        publicVideo?: boolean;
        publicVideoPublishing?: boolean;
        dance?: { captureProfile?: string };
      };
    };

    // The installed runtime advertises public video with no grant.
    const caps = await fetchCaps(undefined);
    // The feed is readable before the operator attaches the publishing services.
    assert.equal(caps.publicVideoPublishing, false);
    assert.equal(caps.publicVideo, true);

    // A leftover grant binding from an older release neither enables nor
    // restricts anything: the capability is identical for any value.
    assert.equal((await fetchCaps("{not-json")).publicVideo, true);
    assert.equal(
      (await fetchCaps(JSON.stringify({ decision: {}, signature: "0x" })))
        .publicVideo,
      true,
    );

    // The signed-in account is the only gate. The ordinary port admits any
    // account with a MOSS 6343 binding, whatever the song's terms, and the
    // service refuses an account without one before consulting any port.
    const post = (path: string, body: unknown, more: Record<string, string> = {}) =>
      communityFetch(
        new Request(`${c.app.origin}${path}`, {
          method: "POST",
          headers: {
            origin: c.app.origin,
            "content-type": "application/json",
            ...more,
          },
          body: JSON.stringify(body),
        }),
        makeEnv(),
        installedPorts,
      );
    await signIn(post, learner);
    const bound = await runtime.db
      .prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
      .bind(learner.address.toLowerCase())
      .first<{ account_id: string }>();
    assert.ok(bound);
    const privateRuntime = createPrivatePracticeDance({
      db: runtime.db,
      bucket: runtime.media,
      config: c,
      reads: installedPorts.publicReads!,
      policy: dancePolicy,
      renderer: { fetch: async () => new Response("unused", { status: 500 }) },
      enqueue: async () => {},
    });
    const oldTermsSong: PublishedMediaSong = {
      communityId: c.communityId,
      songKey: hex(201),
      songRevision: 1,
      audioSha256: "a".repeat(64),
      durationSamples: 30 * 48_000,
      title: "Old terms song",
      allowsDerivatives: false,
    };
    assert.deepEqual(
      await privateRuntime.media.capability({ accountId: bound.account_id }, oldTermsSong),
      { allowed: true, reason: "active_member" },
    );
    await assert.rejects(
      privateRuntime.media.capability(
        { accountId: "account_without_moss_binding" },
        oldTermsSong,
      ),
      (error: unknown) =>
        error instanceof MediaError &&
        error.code === "media_account_inactive" &&
        error.status === 403,
    );
    // Even on a failed tick the installed media cursor must make progress.
    // A failed authority check must prevent the whole tick from starting.
    const cursor = () => runtime.db.prepare(
      "SELECT revision FROM community_media_recovery WHERE community_id=?",
    ).bind(c.communityId).first<number>("revision");
    assert.equal(await cursor(), null);
    await assert.rejects(communityScheduled(makeEnv(), {
      ...installedPorts,
      freshConfiguration: async () => { throw Error("no authority"); },
    }), /no authority/);
    assert.equal(await cursor(), null);
    const brokenStudy = makeEnv();
    const profile = JSON.parse(brokenStudy.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON!);
    profile.activities.study = { kind: "private-v5", profileHash: hex(99) };
    brokenStudy.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify(profile);
    await assert.rejects(
      communityScheduled(brokenStudy, installedPorts),
      /study_private_v5_runtime_required/,
    );
    assert.equal(await cursor(), 0);
    await communityScheduled(makeEnv(), installedPorts);
    assert.equal(await cursor(), 1);
    // Simulate an unavailable publication queue in the disposable database.
    await runtime.db.prepare("ALTER TABLE publication_jobs RENAME TO offline_jobs").run();
    await assert.rejects(communityScheduled(makeEnv(), installedPorts), /publication_jobs/);
    assert.equal(await cursor(), 2);
  },
);
