import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer, Server } from "node:http";
import fsPromises, {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  canonical,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import {
  MEDIA_VERSION,
  type MediaRecord,
  type PublishedMediaSong,
  type RenditionFacts,
} from "../packages/community-media/contracts.ts";
import { BoundMediaProcessor } from "../packages/community-media/processor-transport.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import {
  isRetryableMediaRenderError,
  MAX_MEDIA_BYTES,
  MediaError,
  mediaRetryDelaySeconds,
  sha256 as mediaSha256,
} from "../packages/community-media/validation.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { digest } from "../packages/protocol/index.ts";
import { CommunityMedia } from "../services/community-media.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { authenticateWeb2InstallEnrollment } from "../deploy/linux/web2-profile-authority.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { publicIpfsCache } from "../services/public-ipfs-cache.ts";
import {
  acquireOperation,
  hash,
  privateDirectory,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  superviseCommunityDanceRenderer,
} from "../deploy/linux/community-dance-renderer-bootstrap.ts";
import {
  communityDanceRendererService,
  PINNED_FFMPEG_MAJOR,
  PINNED_FFMPEG_MINOR,
  REQUIRED_FFMPEG_ENCODERS,
  verifyPinnedFfmpegTools,
} from "../deploy/linux/community-dance-renderer-service.ts";
import {
  fetchCommunityDanceRendererSocket,
  listenCommunityDanceRenderer,
} from "../deploy/linux/community-dance-renderer-socket.ts";
import { communityDanceRendererSocket } from "../deploy/linux/community-release-path.ts";
import {
  renderFullNativeConfig,
  type NativeGraph,
} from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  signRecord as signInstalledRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeReleaseBindings,
  web2PrivatePracticeMigrations,
} from "../deploy/linux/web2-private-practice-release.ts";
import { applyWeb2TelegramToGraph } from "../deploy/linux/web2-telegram-release.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { availablePort } from "./fixtures/linux-web2-installation.ts";
import {
  actor as fixtureActor,
  fixture as mediaFixture,
} from "./community-media-fixture.ts";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(new URL(import.meta.url).pathname), "..");

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeIssuer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = new Uint8Array(privateKey.export({ format: "der", type: "pkcs8" }));
  const keyId = sha256Text(spkiDer.toString("base64")).slice(0, 16);
  const trust: TrustAnchor = {
    keyId,
    spki: spkiDer.toString("base64"),
  };
  const signRecord = <T>(body: T): SignedRecord<T> =>
    signInstalledRecord(body, trust, pkcs8);
  return { trust, signRecord };
}

async function restoreWritableDir(dir: string): Promise<void> {
  try {
    await chmod(dir, 0o700);
  } catch {
    return;
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await restoreWritableDir(full);
    } else if (entry.isFile()) {
      await chmod(full, 0o600).catch(() => {});
    }
  }
}

async function createTempSandbox(prefix: string): Promise<string> {
  const base = await realpath(process.env.TMPDIR ?? tmpdir());
  const dir = await mkdtemp(join(base, prefix));
  await chmod(dir, 0o700);
  return dir;
}

async function generateMediaFixtures(dir: string) {
  const videoPath = join(dir, "capture-7s.mp4");
  const song1Path = join(dir, "song-1.wav");
  const song2Path = join(dir, "song-2.wav");
  await execFileAsync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x1e6091:s=320x240:r=30:d=7",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      videoPath,
    ],
    { timeout: 30_000, maxBuffer: 256 * 1024 },
  );
  await execFileAsync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=10",
      "-ac",
      "2",
      song1Path,
    ],
    { timeout: 30_000, maxBuffer: 256 * 1024 },
  );
  await execFileAsync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=523:sample_rate=48000:duration=10",
      "-ac",
      "2",
      song2Path,
    ],
    { timeout: 30_000, maxBuffer: 256 * 1024 },
  );
  const [videoBytes, song1Bytes, song2Bytes] = await Promise.all([
    readFile(videoPath).then((b) => new Uint8Array(b)),
    readFile(song1Path).then((b) => new Uint8Array(b)),
    readFile(song2Path).then((b) => new Uint8Array(b)),
  ]);
  const [videoSha, song1Pin, song2Pin] = await Promise.all([
    mediaSha256(videoBytes),
    preparePin(song1Bytes, "audio/mpeg"),
    preparePin(song2Bytes, "audio/mpeg"),
  ]);
  return {
    videoBytes,
    videoSha,
    song1Bytes,
    song1Pin,
    song2Bytes,
    song2Pin,
  };
}

function encodeHostRenderPayload(
  envelope: Record<string, unknown>,
  source: Uint8Array,
  attachedAudio?: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const meta = new TextEncoder().encode(JSON.stringify(envelope));
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, meta.byteLength);
  const total =
    4 + meta.byteLength + (attachedAudio?.byteLength ?? 0) + source.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  out.set(header, 0);
  out.set(meta, 4);
  let offset = 4 + meta.byteLength;
  if (attachedAudio) {
    out.set(attachedAudio, offset);
    offset += attachedAudio.byteLength;
  }
  out.set(source, offset);
  return out;
}

// ============================================================================
// 1. Golden digest test: Dance-free installs remain byte-for-byte unchanged
//    Pinned to unmodified origin/main dc53cbc6720c8483ce6e4cdb1a6f6595d3828aa3.
// ============================================================================
test("golden digest: Dance-free signed graphs and rendered configs stay byte-for-byte identical to origin/main", () => {
  const scope = "a".repeat(64);
  const communityId = ("0x" + "11".repeat(32)) as `0x${string}`;
  const installationId = ("0x" + "12".repeat(32)) as `0x${string}`;
  const directory = ("0x" + "22".repeat(20)) as `0x${string}`;
  const posts = ("0x" + "33".repeat(20)) as `0x${string}`;
  const learningContract = ("0x" + "44".repeat(20)) as `0x${string}`;
  const operatorAddr = ("0x" + "55".repeat(20)) as `0x${string}`;
  const issuerAddr = ("0x" + "66".repeat(20)) as `0x${string}`;
  const paymentToken = ("0x" + "77".repeat(20)) as `0x${string}`;
  const codeHash = ("0x" + "88".repeat(32)) as `0x${string}`;

  const deployment = {
    schema: "pirate.community-deployment/2",
    origin: "https://community.example.org",
    name: "Golden Dance-Free Community",
    planId: "b".repeat(64),
    postingPeriod: "2026-12",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    ipfsGateways: ["https://gateway.pinata.cloud", "https://ipfs.filebase.io"],
    managedOrigin: "https://managed.example.org",
    directoryProfile: {
      schema: "pirate.web2-directory/1",
      chainId: 6343,
      directory,
      directoryCodeHash: codeHash,
      deploymentBlock: "100",
      communityId,
      communityKey: ("0x" + "99".repeat(32)) as `0x${string}`,
      installationId,
      hostingOrigin: "https://community.example.org",
    },
    posts: {
      address: posts,
      runtimeCodeHash: codeHash,
      deploymentBlock: "100",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  } as unknown as Web2CommunityDeploymentProfile;

  const baseGraph: NativeGraph = {
    installationId,
    durableScope: scope,
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      database: "/var/lib/pirate/db",
      objects: "/var/lib/pirate/objects",
      jobs: "/var/lib/pirate/jobs",
      scheduler: "/var/lib/pirate/scheduler",
      readiness: "/var/lib/pirate/readiness",
    },
    socket: "/run/pirate/startup.sock",
    applicationBindings: [
      { name: "COMMUNITY_NAME", text: deployment.name },
      { name: "PLAN_ID", text: deployment.planId },
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope },
    maintenanceConfiguration: { scope },
    directoryRuntimeBinding: JSON.stringify(deployment),
    allowedOrigins: [
      "https://carrot.megaeth.com",
      "https://gateway.pinata.cloud",
      "https://ipfs.filebase.io",
    ],
    secretBindings: [
      {
        name: "COMMUNITY_PUBLISHER_PRIVATE_KEY",
        path: "/run/pirate/secrets/publisher.key",
      },
    ],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: "/run/pirate/tls.key", certificateFile: "/run/pirate/tls.crt" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/opt/pirate/release/probe.json",
    readbackKeyFile: "/run/pirate/secrets/readback.key",
  };

  const baseCapnp = renderFullNativeConfig(
    baseGraph,
    "serve",
    "1".repeat(64),
    undefined,
    baseGraph.socket,
    true,
    false,
    false,
  );
  assert.equal(
    canonicalDigest(baseGraph),
    "088c879b016b04fc0d04911f451742049e530cfb8f2e3dea125c5a24308ef983",
  );
  assert.equal(
    sha256Text(baseCapnp),
    "3b5d47eb7d76274ef552dbf8d838be17749ddb01ec15fd73cd9d9e1f55e42386",
  );
  assert.equal(baseCapnp.includes("community-dance-renderer"), false);

  const speechAdmission = {
    communityId,
    keyGeneration: "gen-1",
    dailyUnits: 500,
    websiteStudyReservedUnits: 200,
    telegramTrialUnits: 200,
  };
  const studyProfile = {
    schema: "pirate.study-private-runtime/5" as const,
    version: 5 as const,
    chainId: 6343 as const,
    communityId,
    sourceChainId: 6343 as const,
    contract: learningContract,
    releaseHash: ("0x" + "aa".repeat(32)) as `0x${string}`,
    speechPolicyHash: digest(speechAdmission),
  };
  const learningOnly = buildWeb2PrivatePracticeReleaseBindings({
    deployment,
    durableScope: scope,
    learning: {
      study: true,
      karaoke: true,
      profile: studyProfile,
      speechAdmission,
      speechBudget: { service: "karaoke-operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "karaoke-operator",
        stateRoot: "/var/lib/pirate/operator",
        address: operatorAddr,
        issuerAddress: issuerAddr,
        origin: deployment.origin,
        communityAddress: directory,
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken,
        rpcUrl: deployment.rpcUrl,
        signerKeyFile: "/run/pirate/secrets/karaoke-signer.key",
        operatorKeyFile: "/run/pirate/secrets/operator-signer.key",
        quoteValidFrom: 1_796_000_000,
        quoteValidUntil: 1_806_000_000,
      },
    },
  });
  assert.equal(learningOnly.communityDanceRenderer, false);
  const { graph: learningGraph, renderedConfig: learningCapnp } =
    applyWeb2PrivatePracticeToGraph(baseGraph, learningOnly);
  assert.equal(
    canonicalDigest(learningGraph),
    "43c7e4f6f406aa927455211150874a3efd5994cf05ca110e2fb5c096287d8a54",
  );
  assert.equal(
    sha256Text(learningCapnp),
    "654bd52503cf2e5cceb5b5f427a61738a3bcfb45771b010afa931ae8e0edac9e",
  );

  const { graph: telegramGraph } = applyWeb2TelegramToGraph(learningGraph, {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: "/var/lib/pirate/telegram",
    speech: { mode: "community-speech-service" },
  });
  const telegramCapnp = renderFullNativeConfig(
    telegramGraph,
    "serve",
    "1".repeat(64),
    undefined,
    telegramGraph.socket,
    true,
    true,
    true,
  );
  assert.equal(
    canonicalDigest(telegramGraph),
    "42f922c2116ad8895e01b4f7c537202cfa5b28a216d27144c5557e71e553ff2a",
  );
  assert.equal(
    sha256Text(telegramCapnp),
    "1496b5bcfd22708c6835a638113bdfeca2ad9f813587b9c63d423bc72b84f558",
  );
  assert.equal(telegramCapnp.includes("community-dance-renderer"), false);
});

// ============================================================================
// 2. FFmpeg/FFprobe version pin enforcement and socket mode/owner checks
// ============================================================================
test("ffmpeg version pin refuses missing, unpinned, mismatched, and encoder-missing binaries", async (t) => {
  const sandbox = await createTempSandbox("dance-ffmpeg-pin-");
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const writeStub = async (name: string, body: string) => {
    const file = join(sandbox, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return file;
  };

  await assert.rejects(
    verifyPinnedFfmpegTools({
      ffmpegPath: join(sandbox, "no-such-ffmpeg"),
      ffprobePath: "ffprobe",
    }),
    /dance_renderer_ffmpeg_missing/,
  );

  const oldFfmpeg = await writeStub(
    "ffmpeg-5",
    'echo "ffmpeg version 5.1.6-0+deb12u1 Copyright (c) 2000-2024"',
  );
  const oldFfprobe = await writeStub(
    "ffprobe-5",
    'echo "ffprobe version 5.1.6-0+deb12u1 Copyright (c) 2007-2024"',
  );
  await assert.rejects(
    verifyPinnedFfmpegTools({ ffmpegPath: oldFfmpeg, ffprobePath: oldFfprobe }),
    /dance_renderer_ffmpeg_version_unpinned/,
  );

  const ffmpeg611 = await writeStub(
    "ffmpeg-611",
    'if [ "$2" = "-encoders" ]; then echo " V..... libx264"; echo " A..... aac"; else echo "ffmpeg version 6.1.1-3ubuntu5"; fi',
  );
  const ffprobe612 = await writeStub(
    "ffprobe-612",
    'echo "ffprobe version 6.1.2-1ubuntu1"',
  );
  await assert.rejects(
    verifyPinnedFfmpegTools({ ffmpegPath: ffmpeg611, ffprobePath: ffprobe612 }),
    /dance_renderer_ffmpeg_ffprobe_version_mismatch/,
  );

  const noX264Ffmpeg = await writeStub(
    "ffmpeg-no-x264",
    'if [ "$2" = "-encoders" ]; then echo " A..... aac"; else echo "ffmpeg version 6.1.1-3ubuntu5"; fi',
  );
  const ffprobe611 = await writeStub(
    "ffprobe-611",
    'echo "ffprobe version 6.1.1-3ubuntu5"',
  );
  await assert.rejects(
    verifyPinnedFfmpegTools({ ffmpegPath: noX264Ffmpeg, ffprobePath: ffprobe611 }),
    /dance_renderer_ffmpeg_encoder_missing:libx264/,
  );

  const observed = await verifyPinnedFfmpegTools();
  assert.equal(observed.major, PINNED_FFMPEG_MAJOR);
  assert.equal(observed.minor, PINNED_FFMPEG_MINOR);
  assert.equal(observed.ffmpegVersion, observed.ffprobeVersion);
  for (const enc of REQUIRED_FFMPEG_ENCODERS) {
    assert.ok(observed.encoders.includes(enc));
  }
});

test("a renderer that closes leaves its replacement's socket alone, even one that takes over meanwhile", async (t) => {
  const sandbox = await createTempSandbox("dance-socket-");
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const readbackKeyFile = join(sandbox, "readback.key");
  const socketPath = communityDanceRendererSocket(readbackKeyFile);
  const answering = async (name: string) => {
    const listener = await listenCommunityDanceRenderer(
      readbackKeyFile,
      async () => new Response(name),
    );
    t.after(() => listener.close().catch(() => undefined));
    return listener;
  };
  const answer = async () =>
    (
      await fetchCommunityDanceRendererSocket(
        socketPath,
        new Request("https://community-dance-renderer.internal/health"),
      )
    ).text();

  // Replaced first, and closed afterwards.
  const first = await answering("first");
  const second = await answering("second");
  await first.close();
  assert.equal(await answer(), "second");

  // Replaced as late as possible: just before each step that could remove it.
  let third: ReturnType<typeof answering> | undefined;
  const takeOver = () => (third ??= answering("third"));
  for (const step of ["rm", "unlink"] as const) {
    const original = fsPromises[step] as (...args: unknown[]) => Promise<void>;
    t.mock.method(fsPromises, step, async (...args: unknown[]) => {
      if (args[0] === socketPath) await takeOver();
      return original(...args);
    });
  }
  const closeServer = Server.prototype.close;
  t.mock.method(
    Server.prototype,
    "close",
    function (this: Server, done?: (error?: Error) => void) {
      void takeOver().then(() => closeServer.call(this, done));
      return this;
    },
  );
  syncBuiltinESMExports();
  try {
    await second.close();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert(third, "the replacement took over while the other was closing");
  assert.equal(await answer(), "third");
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);

  // With nobody left to answer, what remains refuses every connection.
  await (await third).close();
  await assert.rejects(answer(), { code: "ECONNREFUSED" });
  assert.deepEqual(await readdir(sandbox), [basename(socketPath)]);
});

// ============================================================================
// 3. Oversized/malformed refusal, timeout cleanup, and retryable error handling
// ============================================================================
test("host renderer refuses oversized/malformed inputs with zero temp leaks and treats busy/timeout/audio failures as retryable", async (t) => {
  const sandbox = await createTempSandbox("dance-bounds-");
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const sockDir = join(sandbox, "sock");
  const tempRoot = join(sandbox, "tmp");
  const cacheDir = join(sandbox, "audio-cache");
  await mkdir(sockDir, { mode: 0o700 });
  await mkdir(tempRoot, { mode: 0o700 });
  await mkdir(cacheDir, { mode: 0o700 });
  const readbackKeyFile = join(sockDir, "readback.key");
  await writeFile(readbackKeyFile, "key\n", { mode: 0o600 });

  const media = await generateMediaFixtures(sandbox);
  const ffmpeg = await verifyPinnedFfmpegTools();

  const service = communityDanceRendererService({
    tempRoot,
    audioCacheDir: cacheDir,
    ffmpeg,
    renderTimeoutMs: 60_000,
    loadLocalSong: async () => media.song1Bytes,
  });
  const listener = await listenCommunityDanceRenderer(
    readbackKeyFile,
    service.dispatch,
  );
  t.after(() => listener.close());

  // Verify socket mode 0600, dir 0700, owner matches service user.
  const dirStat = await lstat(sockDir);
  const sockStat = await lstat(listener.socketPath);
  assert.equal(dirStat.mode & 0o777, 0o700);
  assert.equal(sockStat.isSocket(), true);
  assert.equal(sockStat.mode & 0o777, 0o600);
  assert.equal(sockStat.uid, process.getuid!());

  const now = Date.now();
  const baseMediaRecord = (recordingSha256: string, sourceBytes: number): MediaRecord => ({
    version: MEDIA_VERSION,
    id: "11111111-1111-4111-8111-111111111111",
    requestId: "req-bounds-1",
    revision: 2,
    state: "processing",
    purpose: "private-review",
    publicConsent: false,
    communityId: "0x" + "11".repeat(32),
    accountId: "account-1",
    songKey: "song-key-1",
    songRevision: 1,
    audioSha256: media.song1Pin.sha256.slice(2),
    recordingSha256,
    startSample: 0,
    durationSamples: 7 * 48_000,
    mediaPolicyVersion: DANCE_PRIVATE_MEDIA_POLICY.version,
    sourceBytes,
    createdAt: now,
    uploadExpiresAt: now + 60_000,
    expiresAt: now + 300_000,
    attempts: 1,
    claim: "claim-1",
    leaseUntil: now + 120_000,
  });
  const baseSong: PublishedMediaSong = {
    communityId: "0x" + "11".repeat(32),
    songKey: "song-key-1",
    songRevision: 1,
    audioSha256: media.song1Pin.sha256.slice(2),
    durationSamples: 10 * 48_000,
    title: "Test Song",
  };

  // Oversized input (> MAX_MEDIA_BYTES = 32 MiB) refused with 413 and zero temp files.
  const oversizedBytes = new Uint8Array(MAX_MEDIA_BYTES + 1024);
  const oversizedPayload = encodeHostRenderPayload(
    {
      media: baseMediaRecord("a".repeat(64), oversizedBytes.byteLength),
      song: baseSong,
      audioUri: media.song1Pin.uri,
    },
    oversizedBytes,
  );
  const oversizedRes = await fetchCommunityDanceRendererSocket(
    listener.socketPath,
    new Request("https://community-dance-renderer.internal/render", {
      method: "POST",
      headers: { "content-type": "application/vnd.pirate.media-render-v1" },
      body: oversizedPayload,
    }),
  );
  assert.equal(oversizedRes.status, 413);
  assert.deepEqual(await oversizedRes.json(), { error: "media_too_large" });
  assert.deepEqual(await readdir(tempRoot), []);

  // Malformed framing refused with 400 and zero temp files.
  const badFrameRes = await fetchCommunityDanceRendererSocket(
    listener.socketPath,
    new Request("https://community-dance-renderer.internal/render", {
      method: "POST",
      headers: { "content-type": "application/vnd.pirate.media-render-v1" },
      body: new Uint8Array([0, 0, 0, 10, 123, 125]),
    }),
  );
  assert.equal(badFrameRes.status, 400);
  assert.deepEqual(await badFrameRes.json(), {
    error: "media_processor_request_invalid",
  });
  assert.deepEqual(await readdir(tempRoot), []);

  // Malformed video bytes (matching SHA-256) refused with 422 media_video_invalid and zero temp files.
  const garbageVideo = new Uint8Array(4096);
  garbageVideo.fill(0x5a);
  const garbageSha = await mediaSha256(garbageVideo);
  const malformedPayload = encodeHostRenderPayload(
    {
      media: baseMediaRecord(garbageSha, garbageVideo.byteLength),
      song: baseSong,
      audioUri: media.song1Pin.uri,
    },
    garbageVideo,
  );
  const malformedRes = await fetchCommunityDanceRendererSocket(
    listener.socketPath,
    new Request("https://community-dance-renderer.internal/render", {
      method: "POST",
      headers: { "content-type": "application/vnd.pirate.media-render-v1" },
      body: malformedPayload,
    }),
  );
  assert.equal(malformedRes.status, 422);
  assert.deepEqual(await malformedRes.json(), { error: "media_video_invalid" });
  assert.deepEqual(await readdir(tempRoot), []);

  // Hard wall-clock render timeout aborts ffmpeg, cleans tempRoot, and leaves take retryable.
  const shortTempRoot = join(sandbox, "tmp-timeout");
  await mkdir(shortTempRoot, { mode: 0o700 });
  const timeoutService = communityDanceRendererService({
    tempRoot: shortTempRoot,
    audioCacheDir: cacheDir,
    ffmpeg,
    renderTimeoutMs: 5,
    loadLocalSong: async () => media.song1Bytes,
  });
  const timeoutPayload = encodeHostRenderPayload(
    {
      media: baseMediaRecord(media.videoSha, media.videoBytes.byteLength),
      song: baseSong,
      audioUri: media.song1Pin.uri,
    },
    media.videoBytes,
  );
  const timeoutRes = await timeoutService.dispatch(
    new Request("https://community-dance-renderer.internal/render", {
      method: "POST",
      headers: { "content-type": "application/vnd.pirate.media-render-v1" },
      body: timeoutPayload,
    }),
  );
  assert.equal(timeoutRes.status, 504);
  assert.deepEqual(await timeoutRes.json(), { error: "media_render_timeout" });
  assert.deepEqual(await readdir(shortTempRoot), []);

  // Verify processCommunityMedia treats media_processor_busy, media_render_timeout,
  // media_song_audio_unavailable, and media_renderer_interrupted as retryable (re-queued, never failed).
  const f = await mediaFixture(t);
  const item = await f.reserve();
  await f.service.upload(item.id, fixtureActor, f.source);
  for (const code of [
    "media_processor_busy",
    "media_render_timeout",
    "media_song_audio_unavailable",
    "media_renderer_interrupted",
  ] as const) {
    assert.equal(isRetryableMediaRenderError(code), true);
    assert.ok(mediaRetryDelaySeconds(code, 1) >= 2);
  }
  f.ports.processor = {
    render: async () => {
      throw new MediaError("media_processor_busy", 503);
    },
  };
  await assert.rejects(f.service.process(item.id), /media_processor_busy/);
  let rec = await f.repository.get(item.id);
  assert.equal(rec.state, "queued");
  assert.equal(rec.error, undefined);
  assert.equal(rec.attempts, 0, "busy refusal must not burn render attempt budget");

  f.ports.processor = {
    render: async () => {
      throw new MediaError("media_render_timeout", 504);
    },
  };
  await assert.rejects(f.service.process(item.id), /media_render_timeout/);
  rec = await f.repository.get(item.id);
  assert.equal(rec.state, "queued");
  assert.equal(rec.attempts, 1);

  f.ports.processor = {
    render: async () => {
      throw new MediaError("media_song_audio_unavailable", 503);
    },
  };
  await assert.rejects(f.service.process(item.id), /media_song_audio_unavailable/);
  rec = await f.repository.get(item.id);
  assert.equal(rec.state, "queued");
  assert.equal(rec.attempts, 2);
});

// ============================================================================
// 4. Packaged install proof through REAL web2-launch.ts (full-launch.mjs),
//    REAL supervised community-dance-renderer, and REAL compiled workerd with
//    ZERO fixtureTransport in the graph and globalOutbound="deny" on dance-renderer.
// ============================================================================
test("packaged install with zero fixtureTransport proves real launcher, globalOutbound=deny, 7s render, local-first audio cache, concurrent submission retry, and mid-render restart recovery", async (t) => {
  // Release root must have no .git or node_modules ancestor (installed-release.ts)
  // and must stay well below the 108-byte AF_UNIX socket path limit.
  const sandbox = await mkdtemp(join("/tmp", "pw2-dr-"));
  await chmod(sandbox, 0o700);
  const cleanups: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      await fn().catch(() => {});
    }
    await restoreWritableDir(sandbox);
    await rm(sandbox, { recursive: true, force: true });
  });

  const runParent = process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
    ? process.env.PIRATE_TEST_RUN_PARENT
    : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
      ? process.env.XDG_RUNTIME_DIR
      : `/run/user/${process.getuid!()}`;
  const privateRuntimeDir = await mkdtemp(join(runParent, "pw2-dr-run-"));
  await chmod(privateRuntimeDir, 0o700);
  cleanups.push(() => rm(privateRuntimeDir, { recursive: true, force: true }));
  const runDir = join(sandbox, "run");
  const stateBase = join(sandbox, "state");
  const releaseRoot = join(sandbox, "release");
  const rawOutputDir = join(sandbox, "raw-out");
  const assetDir = join(sandbox, "assets");
  const wizardDir = join(sandbox, "wizard");
  const leaseDir = join(sandbox, "lease");
  const maintDir = join(sandbox, "maint");
  const planDir = join(sandbox, "plan");
  const secretsDir = join(sandbox, "sec");
  const tlsDir = join(sandbox, "tls");
  const rendererStateRoot = join(sandbox, "host-renderer");
  const stateRoots = {
    database: join(stateBase, "db"),
    objects: join(stateBase, "obj"),
    jobs: join(stateBase, "jobs"),
    scheduler: join(stateBase, "sched"),
    readiness: join(stateBase, "ready"),
    configuration: planDir,
    "dance-renderer": join(stateBase, "dr"),
  };
  for (const dir of [
    runDir,
    stateBase,
    rawOutputDir,
    assetDir,
    wizardDir,
    leaseDir,
    maintDir,
    planDir,
    secretsDir,
    tlsDir,
    privateRuntimeDir,
    rendererStateRoot,
    ...Object.values(stateRoots),
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }

  // Generate real 7s video capture + two 10s canonical songs via ffmpeg.
  const fixtures = await generateMediaFixtures(sandbox);

  // Local HTTP IPFS server (direct Node host loopback — ZERO fixtureTransport!).
  const ipfsDocs = new Map<string, Uint8Array>();
  const ipfsHitCounts = new Map<string, number>();
  ipfsDocs.set(fixtures.song1Pin.uri.slice(7), fixtures.song1Bytes);
  ipfsDocs.set(fixtures.song2Pin.uri.slice(7), fixtures.song2Bytes);
  const ipfsPort = await availablePort();
  const ipfsServer = createHttpServer((req, res) => {
    const parsed = new URL(req.url ?? "/", `http://127.0.0.1:${ipfsPort}`);
    if (req.method === "GET" && parsed.pathname.startsWith("/ipfs/")) {
      const cid = parsed.pathname.slice("/ipfs/".length);
      ipfsHitCounts.set(cid, (ipfsHitCounts.get(cid) ?? 0) + 1);
      const doc = ipfsDocs.get(cid);
      if (doc) {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(doc.byteLength),
        });
        res.end(Buffer.from(doc));
        return;
      }
    }
    res.writeHead(404).end("not_found");
  });
  ipfsServer.listen(ipfsPort, "127.0.0.1");
  await once(ipfsServer, "listening");
  cleanups.push(
    () => new Promise<void>((resolveClose) => ipfsServer.close(() => resolveClose())),
  );
  const localIpfsGateway = `http://127.0.0.1:${ipfsPort}`;

  // Register a real Web2 community on local Anvil (chain 6343) via hostedFixture
  // and advance to configurationRevision 2 with a deployed LearningResultsV5 address.
  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  cleanups.push(() => hosted.close());
  hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

  const origin = "https://dance-host.example";
  const recognitionSigner = privateKeyToAccount(`0x${"67".repeat(32)}`);
  const recognitionPublicProfile = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("dance-host-recognition-ns") as Hex,
    origin: "https://recognition.dance-host.example",
    signer: recognitionSigner.address.toLowerCase() as Address,
    providerBindingSha256: hashText("dance-host-provider") as Hex,
  };
  const input = await hosted.permissionless();
  input.config.app.origin = origin;
  input.config.feed.endpoint = origin + "/api/feed";
  input.config.policies.admission = {
    version: CATALOG_OWNER_POLICY_VERSION,
    sha256: CATALOG_OWNER_POLICY_HASH,
  };
  input.config.policies.recognition = {
    ...recognitionPublicProfile,
    sha256: hashJson(recognitionPublicProfile) as Hex,
  };
  const rev1Bytes = new TextEncoder().encode(canonical(input.config));
  const rev1Pin = await preparePin(rev1Bytes, "application/json");
  hosted.pins.set(rev1Pin.uri, rev1Bytes);
  ipfsDocs.set(rev1Pin.uri.slice(7), rev1Bytes);
  input.body.config = input.config;
  input.body.uri = rev1Pin.uri;
  const prepared = await hosted.prepare(input);
  const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
  assert.equal(redeemed.status, 200);
  await hosted.mine();
  const registrationTxHash = (
    redeemed.body as {
      operations: Array<{ kind: string; transactionHash?: Hex }>;
    }
  ).operations.find((op) => op.kind === "registration")?.transactionHash;
  assert.ok(registrationTxHash);
  const regReceipt = await hosted.client.waitForTransactionReceipt({
    hash: registrationTxHash,
  });
  assert.equal(regReceipt.status, "success");

  const communityId = input.config.communityId;
  const installationId = input.config.installationId;
  const durableScope = sha256Text("scope:" + installationId);

  // Advance community on Anvil to configurationRevision 2 binding a learning contract.
  const learningContract = ("0x" + "44".repeat(20)) as Address;
  await hosted.rpc("anvil_setCode", [learningContract, "0x60016000526001601ff3"]);
  const currentOriginState = (await hosted.client.readContract({
    address: hosted.directory,
    abi: hosted.compiled.CommunityDirectoryV3!.abi,
    functionName: "getOrigin",
    args: [communityId],
  })) as { sha256Digest: Hex };
  const rev2Config = {
    ...input.config,
    configurationRevision: 2,
    learningRecords: learningContract,
  };
  const rev2Bytes = new TextEncoder().encode(canonical(rev2Config));
  const rev2Pin = await preparePin(rev2Bytes, "application/json");
  hosted.pins.set(rev2Pin.uri, rev2Bytes);
  ipfsDocs.set(rev2Pin.uri.slice(7), rev2Bytes);
  const controllerWallet = createWalletClient({
    account: hosted.accounts.controller,
    transport: http(hosted.proxyUrl, { retryCount: 0 }),
    chain: hosted.wallet.chain,
  });
  const rev2Tx = await controllerWallet.writeContract({
    address: hosted.directory,
    abi: hosted.compiled.CommunityDirectoryV3!.abi,
    functionName: "configureHostedCommunity",
    args: [
      communityId,
      1n,
      {
        controller: hosted.accounts.controller.address,
        publisher: input.config.publisher,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: learningContract,
        sha256Digest: rev2Pin.sha256,
        uri: rev2Pin.uri,
      },
      currentOriginState.sha256Digest,
    ],
  });
  await hosted.mine();
  const rev2Receipt = await hosted.client.waitForTransactionReceipt({
    hash: rev2Tx,
  });
  assert.equal(rev2Receipt.status, "success");

  // Build REAL sealed release artifacts via buildCompleteLinuxArtifacts({ privatePractice: { dance: true } }).
  await writeFile(
    join(assetDir, "index.html"),
    "<!doctype html><html><body>Dance Renderer Host Proof</body></html>\n",
  );
  await writeFile(
    join(wizardDir, "index.html"),
    "<!doctype html><html><body>Wizard</body></html>\n",
  );
  const migrationDir = join(repoRoot, "apps/community-wizard/infra/migrations");
  const danceMigrations = communityMigrations(
    await readdir(migrationDir),
    web2PrivatePracticeMigrations({ dance: true }),
  );
  const split = await execFileAsync("/usr/bin/python3", [
    "-B",
    join(repoRoot, "deploy/linux/split-migrations.py"),
    migrationDir,
    JSON.stringify(danceMigrations),
  ]);
  const migrationPlan = JSON.parse(split.stdout) as Array<{
    name: string;
    sha256: string;
    sql: string;
    statements: string[];
  }>;
  const overlaySplit = await execFileAsync("/usr/bin/python3", [
    "-B",
    join(repoRoot, "deploy/linux/split-migrations.py"),
    repoRoot,
    JSON.stringify([
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ]),
    "web2-first-song/1",
  ]);
  const web2Schema: Web2SchemaPlan = {
    schema: "pirate.linux-web2-schema/1",
    overlays: JSON.parse(overlaySplit.stdout) as Web2SchemaPlan["overlays"],
  };
  const selfPid = await processIdentity(process.pid);
  assert(selfPid);
  const lease = await acquireOperation(
    leaseDir,
    "dance-renderer-host-qual-1",
    installationId,
    { test: "linux-web2-dance-renderer-host-service" },
    selfPid.pidNamespace,
  );
  cleanups.push(() => lease.release());

  const shaFile = async (p: string) => hash(await readFile(p));
  const pins = JSON.parse(
    await readFile(join(repoRoot, "deploy/linux/backend-pins.json"), "utf8"),
  ) as {
    modules: Record<string, { path: string; sha256: string }>;
    backendLicenseSha256: string;
    workerdLicenseSha256: string;
  };
  const repoReq = createRequire(join(repoRoot, "package.json"));
  const mfPkgPath = repoReq.resolve("miniflare/package.json");
  const mfReq = createRequire(mfPkgPath);
  const mfWorkersDir = join(dirname(mfPkgPath), "dist/src/workers");
  const nativeModules = await Promise.all(
    Object.entries(pins.modules).map(async ([output, row]) => ({
      path: await realpath(join(mfWorkersDir, row.path)),
      output,
      sha256: row.sha256,
    })),
  );
  const workerdPath = await realpath(
    mfReq.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
  );
  const workerdSchemaPath = await realpath(mfReq.resolve("workerd/workerd.capnp"));
  const esbuildCLIPath = await realpath(repoReq.resolve("esbuild/bin/esbuild"));
  const esbuildNativePath = await realpath(
    repoReq.resolve("@esbuild/linux-x64/bin/esbuild"),
  );
  const nodeExecPath = await realpath(process.execPath);
  const tsxPkgPath = join(sandbox, "tsx-package.json");
  const tsxLoaderPath = join(sandbox, "tsx-loader.mjs");
  const stubBackendPath = join(sandbox, "backend.ts");
  await writeFile(
    tsxPkgPath,
    JSON.stringify({ name: "tsx", version: "4.20.6" }) + "\n",
  );
  await writeFile(tsxLoaderPath, "export {};\n");
  await writeFile(stubBackendPath, "export {};\n");
  const requiredBackendSources = [
    "package.json",
    "deploy/linux/local-install-main.ts",
    "deploy/linux/local-installation.ts",
    "deploy/linux/web2-local-installation.ts",
    "deploy/linux/web2-launch.ts",
    "deploy/linux/web2-service.ts",
    "deploy/linux/web2-runtime-binding.ts",
    "packages/community/web2-native-business-binding.ts",
  ];
  const backendModules = [
    ...(await Promise.all(
      requiredBackendSources.map(async (rel) => {
        const source = await realpath(join(repoRoot, rel));
        return { source, output: `source/${rel}`, sha256: await shaFile(source) };
      }),
    )),
    {
      source: stubBackendPath,
      output: "source/backend.ts",
      sha256: await shaFile(stubBackendPath),
    },
  ];
  const built = await buildCompleteLinuxArtifacts({
    profile: "web2-first-song/1",
    privatePractice: { dance: true },
    sourceRoot: repoRoot,
    assetDirectory: assetDir,
    output: releaseRoot,
    rawOutputDirectory: rawOutputDir,
    lease,
    migrations: web2PrivatePracticeMigrations({ dance: true }),
    node: nodeExecPath,
    nodeSha256: await shaFile(nodeExecPath),
    esbuildCLI: esbuildCLIPath,
    esbuildCLISha256: await shaFile(esbuildCLIPath),
    esbuildNative: esbuildNativePath,
    esbuildNativeSha256: await shaFile(esbuildNativePath),
    signal: AbortSignal.timeout(120_000),
    environment: {
      HOME: process.env.HOME,
      PATH: "/usr/bin:/bin",
      TZ: "UTC",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
    },
    backendModules,
    toolchainModules: [
      {
        source: tsxPkgPath,
        output: "toolchain/node_modules/tsx/package.json",
        sha256: await shaFile(tsxPkgPath),
      },
      {
        source: tsxLoaderPath,
        output: "toolchain/node_modules/tsx/dist/loader.mjs",
        sha256: await shaFile(tsxLoaderPath),
      },
    ],
    wizardFiles: [
      {
        source: join(wizardDir, "index.html"),
        path: "index.html",
        sha256: await shaFile(join(wizardDir, "index.html")),
      },
    ],
    actorModules: [],
    migrationPlan,
    web2Schema,
    native: { path: workerdPath, sha256: await shaFile(workerdPath) },
    schema: { path: workerdSchemaPath, sha256: await shaFile(workerdSchemaPath) },
    licenses: [
      {
        path: join(repoRoot, "deploy/linux/UPSTREAM-LICENSE-MIT"),
        output: "licenses/UPSTREAM-LICENSE-MIT",
        sha256: pins.backendLicenseSha256,
      },
      {
        path: join(repoRoot, "deploy/linux/WORKERD-LICENSE"),
        output: "licenses/WORKERD-LICENSE",
        sha256: pins.workerdLicenseSha256,
      },
    ],
    nativeModules,
  });
  assert.ok(Object.hasOwn(built.files, "dance-renderer.mjs"));
  assert.ok(Object.hasOwn(built.files, "full-launch.mjs"));

  // Generate local TLS cert + readback key + publisher key files.
  const tlsKeyFile = join(tlsDir, "tls.key");
  const tlsCertFile = join(tlsDir, "tls.crt");
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=dance-host.example",
    "-keyout",
    tlsKeyFile,
    "-out",
    tlsCertFile,
  ]);
  await chmod(tlsKeyFile, 0o600);
  const readbackKeyFile = join(runDir, "readback.key");
  await writeFile(readbackKeyFile, randomBytes(32).toString("hex") + "\n", {
    mode: 0o600,
  });
  const publisherKeyFile = join(secretsDir, "publisher.key");
  await writeFile(publisherKeyFile, `0x${"33".repeat(32)}\n`, { mode: 0o600 });
  const probePlanFile = join(planDir, "probe.json");
  await writeFile(probePlanFile, JSON.stringify({ probes: [] }) + "\n", {
    mode: 0o600,
  });

  // Construct signed deployment + Dance-enabled NativeGraph with ZERO fixtureTransport!
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin,
    name: rev2Config.app.label,
    planId: sha256Text("plan:" + installationId),
    postingPeriod: "2026-12",
    rpcUrl: hosted.proxyUrl,
    ipfsGateways: [localIpfsGateway],
    managedOrigin: "https://managed.dance-host.example",
    directoryProfile: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: hosted.directory,
      directoryCodeHash: hosted.policy.deployment.directoryCodeHash,
      directoryAbiSha256: hosted.policy.deployment.directoryAbiSha256,
      sourceCommit: hosted.policy.deployment.sourceCommit,
      deploymentBlock: String(hosted.policy.deployment.deploymentBlock),
      communityId,
      communityKey: input.config.communityKey,
      installationId,
    },
    posts: {
      address: hosted.posts.address,
      runtimeCodeHash: hosted.posts.runtimeCodeHash,
      deploymentBlock: hosted.posts.deploymentBlock,
    },
    freshness: { maxSafeBlockAgeSeconds: "3600" },
  };

  const danceDomain = {
    chainId: 6343n,
    verifier: ("0x" + "55".repeat(20)) as Address,
    communityId,
  };
  const dancePin = {
    directory: hosted.directory,
    directoryRuntimeHash: hosted.policy.deployment.directoryCodeHash,
    learningRecords: learningContract,
    learningRecordsRuntimeHash: hashText("learning-code") as Hex,
    posts: hosted.posts.address,
    postsRuntimeHash: hosted.posts.runtimeCodeHash,
    executionRule: hashText("exec-rule") as Hex,
    deploymentBlock: 1n,
    runtimeCodeHash: hashText("verdicts-code") as Hex,
  };
  const danceProduced = buildWeb2PrivatePracticeReleaseBindings({
    deployment,
    durableScope,
    dance: {
      policy: {
        schema: "pirate.dance-private-policy/2",
        communityId,
        configurationRevision: 2,
        reviewWindowMs: 86_400_000,
        rulesSha256: hashText("rules") as Hex,
        termsSha256: hashText("terms") as Hex,
        rubricSha256: hashText("rubric") as Hex,
        mediaPolicyVersion: DANCE_PRIVATE_MEDIA_POLICY.version,
        mediaPolicySha256: hashText("media-policy") as Hex,
      } as never,
      source: {
        schema: "pirate.dance-canonical-source/2",
        domain: {
          chainId: danceDomain.chainId.toString(),
          verifier: danceDomain.verifier,
          communityId: danceDomain.communityId,
        },
        pin: {
          ...dancePin,
          deploymentBlock: dancePin.deploymentBlock.toString(),
        },
        sourceHash: danceSourceHash(danceDomain, dancePin),
        capturePolicy: ("0x" + "66".repeat(20)) as Address,
        capturePolicyRuntimeHash: hashText("capture-policy") as Hex,
      },
      rendererService: "dance-renderer",
      rendererStateRoot: stateRoots["dance-renderer"],
      publisherKeyFile,
    },
  });
  assert.equal(danceProduced.communityDanceRenderer, true);

  const httpsPort = await availablePort();
  const baseGraph: NativeGraph = {
    installationId,
    durableScope,
    releaseRoot,
    schemaPath: join(releaseRoot, "workerd.capnp"),
    stateRoots,
    socket: join(privateRuntimeDir, "startup.sock"),
    applicationBindings: [
      { name: "COMMUNITY_NAME", text: deployment.name },
      { name: "PLAN_ID", text: deployment.planId },
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: {
      version: 1,
      scope: durableScope,
      name: "community-jobs",
      batchSize: 10,
      maxAttempts: 5,
      leaseMs: 30_000,
      retryDelaySeconds: 1,
      defaultDelaySeconds: 0,
      maxEntries: 1000,
      maxBytes: 16 * 1024 * 1024,
    },
    maintenanceConfiguration: {
      version: 1,
      scope: durableScope,
      name: "community-maintenance",
      intervalSeconds: 300,
      retryDelaySeconds: 5,
      leaseMs: 30_000,
    },
    directoryRuntimeBinding: JSON.stringify(deployment),
    allowedOrigins: [
      "https://carrot.megaeth.com",
      "https://gateway.pinata.cloud",
      "https://ipfs.filebase.io",
    ],
    secretBindings: [
      { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
    ],
    listenAddress: `127.0.0.1:${httpsPort}`,
    tls: { keyFile: tlsKeyFile, certificateFile: tlsCertFile },
    migrationPlanFile: join(releaseRoot, "migration-plan.json"),
    probePlanFile,
    readbackKeyFile,
    // Deliberately NO fixtureTransport!
  };
  const { graph: danceGraph } = applyWeb2PrivatePracticeToGraph(
    baseGraph,
    danceProduced,
  );
  assert.equal(danceGraph.fixtureTransport, undefined);

  const issuer = makeIssuer();
  const artifactDigest = `0x${canonicalDigest(built.files)}` as Hex;
  const sourceDigest = `0x${canonicalDigest(built.sourceHashes)}` as Hex;
  const fullReleaseBody: FullRelease = {
    schema: "pirate.complete-linux-web2-release/1",
    sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40),
    root: releaseRoot,
    sourceRoot: join(releaseRoot, "source"),
    execution: built.execution,
    files: built.files,
    sourceHashes: built.sourceHashes,
    requiredRoles: danceGraph.requiredRoles,
    graph: danceGraph,
    artifactDigest,
    sourceDigest,
    imageId: `sha256:${"c".repeat(64)}`,
  };
  const signedRelease = issuer.signRecord(fullReleaseBody);
  const signedAppRelease = issuer.signRecord(
    web2ApplicationReleaseBody(fullReleaseBody),
  );

  const nowMs = Date.now();
  const planId = "web2-" + prepared.e.id.slice(2);
  const targetDigest = sha256Text("target:" + installationId);
  const hostFingerprint = sha256Text("host:" + installationId);
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: input.config.app.label,
    origin,
    deployment,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: prepared.e.id,
      communityId,
      installationId,
      profile: deployment.directoryProfile,
      configurationUri: rev1Pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: registrationTxHash,
          receipt: {
            transactionHash: regReceipt.transactionHash,
            blockNumber: regReceipt.blockNumber.toString(),
            blockHash: regReceipt.blockHash,
            status: "success",
          },
        },
      ],
    },
    configuration: input.config,
  });
  const admissionBody = {
    schema: "pirate.linux-web2-host-admission/1" as const,
    installationId,
    directoryInstallationId: installationId,
    communityId,
    generation: 1,
    issuedAt: nowMs - 1_000,
    expiresAt: nowMs + 3_600_000,
    hostFingerprint,
    releaseArtifactDigest: artifactDigest,
    targetDigest,
    draftDigest: canonicalDigest(draft),
    revokedPlanIds: [] as string[],
  };
  const admissionFile = join(planDir, "web2-host-admission.json");
  await writeFile(
    admissionFile,
    JSON.stringify(issuer.signRecord(admissionBody)) + "\n",
    { mode: 0o600 },
  );
  const {
    communityId: _cid,
    communityKey: _ckey,
    installationId: _iid,
    ...directoryDeployment
  } = deployment.directoryProfile;
  const enrollmentEvidence = await authenticateWeb2InstallEnrollment(
    {
      client: hosted.client,
      send: communityIpfsTransport(deployment, fetch),
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: 3600n,
      deployment: directoryDeployment,
      registrar: hosted.policy.registrar.toLowerCase() as Address,
      registrarRevision: 1n,
      privatePracticeRevision: {
        learningContract: learningContract.toLowerCase() as Address,
        configurationRevision: 2,
      },
    },
    draft,
  );
  const installPlanBody = {
    schema: "pirate.linux-web2-install-plan/1" as const,
    planId,
    installationId,
    durableScope,
    generation: 1,
    releaseArtifactDigest: artifactDigest,
    releaseSourceDigest: sourceDigest,
    targetDigest,
    hostFingerprint,
    draft,
    enrollment: enrollmentEvidence,
    registrationAuthority: {
      registrar: hosted.policy.registrar.toLowerCase() as Address,
      registrarRevision: "1",
      maxSafeBlockAgeSeconds: "3600",
    },
  };
  await writeFile(
    join(planDir, "web2-original.json"),
    JSON.stringify(issuer.signRecord(installPlanBody)) + "\n",
    { mode: 0o600 },
  );
  const launchConfig: Web2LaunchConfiguration = {
    schema: "pirate.linux-web2-launch/1",
    release: signedRelease,
    applicationRelease: signedAppRelease,
    trust: issuer.trust,
    currentAdmissionFile: admissionFile,
    minimumGeneration: 1,
    privateRuntimeDirectory: privateRuntimeDir,
    maintenanceDirectory: maintDir,
  };
  const launchConfigPath = join(planDir, "web2-launch.json");
  await writeFile(launchConfigPath, JSON.stringify(launchConfig) + "\n", {
    mode: 0o600,
  });

  // 4a. Verify real full-launch.mjs REFUSES to start when community-dance-renderer.sock is absent.
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [join(releaseRoot, "full-launch.mjs"), launchConfigPath],
      { timeout: 15_000 },
    ),
    /ENOENT|community_dance_renderer/,
  );

  // 4b. Start real supervised host community-dance-renderer process.
  const supervised = await superviseCommunityDanceRenderer({
    stateRoot: rendererStateRoot,
    readbackKeyFile,
    ipfsGateways: [localIpfsGateway],
    renderTimeoutMs: 60_000,
  });
  cleanups.push(() => supervised.close());

  // Assert socket file mode 0600, directory 0700, and owner.
  assert.equal(supervised.socketPath, communityDanceRendererSocket(readbackKeyFile));
  const sockInfo = await lstat(supervised.socketPath);
  const sockDirInfo = await lstat(dirname(supervised.socketPath));
  assert.equal(sockInfo.isSocket(), true);
  assert.equal(sockInfo.mode & 0o777, 0o600);
  assert.equal(sockDirInfo.mode & 0o777, 0o700);
  assert.equal(sockInfo.uid, process.getuid!());
  if (typeof process.getgid === "function") {
    assert.equal(sockInfo.gid, process.getgid());
  }

  // 4c. Launch REAL full-launch.mjs (web2-launch.ts) with ZERO fixtureTransport.
  const launchProc = spawn(
    process.execPath,
    [join(releaseRoot, "full-launch.mjs"), launchConfigPath],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let launchStderr = "";
  launchProc.stderr.on("data", (chunk) => {
    launchStderr += String(chunk);
  });
  const launchExited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolveExit) => {
    launchProc.once("exit", (code, signal) => resolveExit({ code, signal }));
  });

  // Wait until full-launch.mjs completes both initialize and serve phases.
  let bootDirPath: string | null = null;
  const bootDeadline = Date.now() + 30_000;
  while (Date.now() < bootDeadline) {
    assert.equal(
      launchProc.exitCode,
      null,
      `full-launch.mjs exited prematurely (${launchProc.exitCode}):\n${launchStderr}`,
    );
    const entries = await readdir(privateRuntimeDir);
    for (const entry of entries) {
      const candidate = join(privateRuntimeDir, entry, "serve-readback.json");
      try {
        const rb = JSON.parse(await readFile(candidate, "utf8")) as {
          reply?: { initialized?: boolean };
        };
        if (rb.reply?.initialized === true) {
          bootDirPath = join(privateRuntimeDir, entry);
          break;
        }
      } catch {
        /* still booting */
      }
    }
    if (bootDirPath) break;
    await delay(100);
  }
  assert.ok(bootDirPath, `full-launch.mjs never completed serve boot:\n${launchStderr}`);

  // Verify the rendered serve.capnp has ZERO fixtureTransport, ZERO RENDERER_UPSTREAM_URL,
  // uses egress-policy.worker.mjs, binds community-dance-renderer.sock, and sets globalOutbound="deny" on dance-renderer.
  const serveCapnp = await readFile(join(bootDirPath, "serve.capnp"), "utf8");
  assert.ok(serveCapnp.includes("egress-policy.worker.mjs"));
  assert.ok(serveCapnp.includes("community-dance-renderer.sock"));
  assert.ok(serveCapnp.includes("COMMUNITY_DANCE_RENDERER_SERVICE"));
  assert.ok(/name="dance-renderer"[\s\S]*?globalOutbound="deny"/.test(serveCapnp));
  assert.equal(serveCapnp.includes("web2-fixture-egress"), false);
  assert.equal(serveCapnp.includes("fixture-peer"), false);
  assert.equal(serveCapnp.includes("RENDERER_UPSTREAM_URL"), false);

  // Verify startup log recorded verified ffmpeg/ffprobe versions and encoders.
  assert.ok(
    launchStderr.includes('"event":"web2-launch-dance-renderer-verified"'),
    `missing ffmpeg verification log in launcher stderr:\n${launchStderr}`,
  );
  assert.ok(launchStderr.includes(supervised.ffmpeg.ffmpegVersion));
  assert.ok(launchStderr.includes("libx264"));
  assert.ok(launchStderr.includes("aac"));

  // Shut down full-launch.mjs cleanly before running the direct dance-renderer harness
  // against the EXACT compiled dance-renderer.mjs and initialized D1/R2 state roots.
  launchProc.kill("SIGTERM");
  const launchResult = await Promise.race([
    launchExited,
    delay(15_000, null),
  ]);
  assert.ok(launchResult && launchResult.code === 0, `launcher exit: ${JSON.stringify(launchResult)}\n${launchStderr}`);

  // 4d. Boot compiled workerd directly with compiled dance-renderer.mjs (globalOutbound="deny",
  //     ZERO fixtureTransport) + the initialized real D1 & R2 state roots + a test-only
  //     driver worker exposing /seed, /render, and /r2-put so we exercise the exact compiled
  //     dance-renderer.mjs -> Unix socket -> supervised community-dance-renderer -> FFmpegMediaProcessor.
  const driverPort = await availablePort();
  const driverWorkerPath = join(sandbox, "driver.mjs");
  await writeFile(
    driverWorkerPath,
    `export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        if (request.method === "POST" && url.pathname === "/sql-batch") {
          try {
            const { statements } = await request.json();
            const res = await env.DB.batch(
              statements.map((s) => env.DB.prepare(s.sql).bind(...(s.params ?? []))),
            );
            return Response.json(res);
          } catch (err) {
            return new Response(String(err), { status: 500 });
          }
        }
        if (request.method === "POST" && url.pathname === "/sql") {
          try {
            const { sql, params } = await request.json();
            const res = await env.DB.prepare(sql).bind(...(params ?? [])).all();
            return Response.json(res);
          } catch (err) {
            return new Response(String(err), { status: 500 });
          }
        }
        if (request.method === "PUT" && url.pathname === "/r2") {
          const key = url.searchParams.get("key");
          const bytes = new Uint8Array(await request.arrayBuffer());
          const options = JSON.parse(request.headers.get("x-r2-options") ?? "{}");
          const stored = await env.MEDIA.put(key, bytes, options);
          return Response.json(stored && { key: stored.key, size: stored.size, etag: stored.etag });
        }
        if (request.method === "GET" && url.pathname === "/r2") {
          const key = url.searchParams.get("key");
          const obj = await env.MEDIA.get(key);
          if (!obj) return new Response("not_found", { status: 404 });
          return new Response(obj.body, { status: 200 });
        }
        if (request.method === "DELETE" && url.pathname === "/r2") {
          const key = url.searchParams.get("key");
          await env.MEDIA.delete(key);
          return Response.json({ ok: true });
        }
        if (request.method === "POST" && url.pathname === "/render") {
          return env.DANCE_RENDERER.fetch("https://community-media.internal/render", {
            method: "POST",
            headers: { "content-type": "application/vnd.pirate.media-render-v1" },
            body: request.body,
          });
        }
        return new Response("not_found", { status: 404 });
      },
    };\n`,
    { mode: 0o600 },
  );
  const q = JSON.stringify;
  const driverCapnpPath = join(sandbox, "driver.capnp");
  const mod = (f: string) => join(releaseRoot, f);
  await writeFile(
    driverCapnpPath,
    `using Workerd = import ${q(join(releaseRoot, "workerd.capnp"))};
const config :Workerd.Config = (
  extensions = [(modules = [
    (name = "miniflare:shared", esModule = embed ${q(mod("shared.worker.js"))}),
    (name = "miniflare:zod", esModule = embed ${q(mod("zod.worker.js"))})
  ])],
  services = [
    (name = "d1-entry", worker = (
      modules = [(name = "entry.mjs", esModule = embed ${q(mod("object-entry.worker.js"))})],
      compatibilityDate = "2026-08-06",
      compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"],
      bindings = [
        (name = "MINIFLARE_NAMESPACE", text = ${q("database-" + durableScope)}),
        (name = "MINIFLARE_OBJECT", durableObjectNamespace = (serviceName = "d1-backend", className = "D1DatabaseObject"))
      ],
      globalOutbound = "deny"
    )),
    (name = "d1-backend", worker = (
      modules = [(name = "entry.mjs", esModule = embed ${q(mod("database.worker.js"))})],
      compatibilityDate = "2026-08-06",
      compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers", "experimental"],
      bindings = [],
      durableObjectNamespaces = [(className = "D1DatabaseObject", uniqueKey = ${q("database-v1-" + durableScope)}, enableSql = true)],
      durableObjectStorage = (localDisk = "database-storage"),
      globalOutbound = "deny"
    )),
    (name = "media-entry", worker = (
      modules = [(name = "entry.mjs", esModule = embed ${q(mod("object-entry.worker.js"))})],
      compatibilityDate = "2026-08-06",
      compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"],
      bindings = [
        (name = "MINIFLARE_NAMESPACE", text = ${q("objects-" + durableScope)}),
        (name = "MINIFLARE_OBJECT", durableObjectNamespace = (serviceName = "media-backend", className = "R2BucketObject"))
      ],
      globalOutbound = "deny"
    )),
    (name = "media-backend", worker = (
      modules = [(name = "entry.mjs", esModule = embed ${q(mod("bucket.worker.js"))})],
      compatibilityDate = "2026-08-06",
      compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers", "experimental"],
      bindings = [(name = "MINIFLARE_BLOBS", service = "object-storage")],
      durableObjectNamespaces = [(className = "R2BucketObject", uniqueKey = ${q("objects-v1-" + durableScope)}, enableSql = true)],
      durableObjectStorage = (localDisk = "object-storage"),
      globalOutbound = "deny"
    )),
    (name = "database-storage", disk = (path = ${q(stateRoots.database)}, writable = true, allowDotfiles = true)),
    (name = "object-storage", disk = (path = ${q(stateRoots.objects)}, writable = true, allowDotfiles = true)),
    (name = "deny", worker = (modules = [(name = "entry.mjs", esModule = embed ${q(mod("deny.worker.mjs"))})], compatibilityDate = "2026-08-06", compatibilityFlags = ["nodejs_compat"], bindings = [], globalOutbound = "deny")),
    (name = "community-dance-renderer", external = (address = ${q("unix:" + supervised.socketPath)}, http = ())),
    (name = "dance-renderer", worker = (
      modules = [(name = "entry.mjs", esModule = embed ${q(mod("dance-renderer.mjs"))})],
      compatibilityDate = "2026-08-06",
      compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"],
      bindings = [
        (name = "DB", wrapped = (moduleName = "cloudflare-internal:d1-api", innerBindings = [(name = "fetcher", service = "d1-entry")])),
        (name = "MEDIA", r2Bucket = "media-entry"),
        (name = "COMMUNITY_ID", text = ${q(communityId)}),
        (name = "COMMUNITY_DANCE_RENDERER_SERVICE", service = "community-dance-renderer")
      ],
      globalOutbound = "deny"
    )),
    (name = "driver", worker = (
      modules = [(name = "entry.mjs", esModule = embed ${q(driverWorkerPath)})],
      compatibilityDate = "2026-08-06",
      compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"],
      bindings = [
        (name = "DB", wrapped = (moduleName = "cloudflare-internal:d1-api", innerBindings = [(name = "fetcher", service = "d1-entry")])),
        (name = "MEDIA", r2Bucket = "media-entry"),
        (name = "DANCE_RENDERER", service = "dance-renderer")
      ],
      globalOutbound = "deny"
    ))
  ],
  sockets = [(name = "http", address = ${q(`127.0.0.1:${driverPort}`)}, http = (), service = "driver")]
);
`,
    { mode: 0o600 },
  );

  const workerdProc = spawn(
    workerdPath,
    ["serve", "--experimental", "--import-path", "/", driverCapnpPath],
    {
      cwd: releaseRoot,
      env: { PATH: "/usr/bin:/bin", TZ: "UTC" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let workerdStderr = "";
  workerdProc.stderr.on("data", (d) => {
    workerdStderr += String(d);
  });
  cleanups.push(async () => {
    if (workerdProc.exitCode === null && workerdProc.signalCode === null) {
      workerdProc.kill("SIGTERM");
      await Promise.race([once(workerdProc, "exit"), delay(5_000)]);
    }
  });

  const driverOrigin = `http://127.0.0.1:${driverPort}`;
  const driverDeadline = Date.now() + 15_000;
  let driverUp = false;
  while (Date.now() < driverDeadline) {
    try {
      const r = await fetch(`${driverOrigin}/sql`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sql: "SELECT 1 AS ok", params: [] }),
      });
      if (r.ok) {
        driverUp = true;
        break;
      }
    } catch {
      /* waiting for workerd */
    }
    await delay(50);
  }
  assert.ok(driverUp, `compiled workerd driver did not start:\n${workerdStderr}`);

  // Bridge D1, R2, and BoundMediaProcessor directly to the compiled workerd instance!
  const sqlExec = async (sql: string, params: unknown[] = []) => {
    const res = await fetch(`${driverOrigin}/sql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
    });
    if (!res.ok) assert.fail(`D1 SQL failed: ${await res.text()}`);
    return (await res.json()) as {
      results: Record<string, unknown>[];
      meta: { changes: number };
    };
  };
  const remoteDb = {
    withSession() {
      return remoteDb;
    },
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt = {
        _sql: sql,
        _params: () => bound,
        bind(...values: unknown[]) {
          bound = values;
          return stmt;
        },
        async first<T>() {
          const out = await sqlExec(sql, bound);
          return (out.results[0] as T | undefined) ?? null;
        },
        async all<T>() {
          const out = await sqlExec(sql, bound);
          return { results: out.results as T[], meta: out.meta };
        },
        async run() {
          const out = await sqlExec(sql, bound);
          return { meta: out.meta };
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ _sql: string; _params(): unknown[] }>) {
      const res = await fetch(`${driverOrigin}/sql-batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          statements: stmts.map((s) => ({ sql: s._sql, params: s._params() })),
        }),
      });
      if (!res.ok) assert.fail(`D1 batch failed: ${await res.text()}`);
      return (await res.json()) as unknown[];
    },
  } as unknown as D1Database;

  const remoteR2 = {
    // The real bucket decides: the stored object, or null for a refused write.
    async put(key: string, value: Uint8Array | ArrayBuffer, options?: R2PutOptions) {
      const body =
        value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
      const checksum = options?.sha256;
      const sha256 = typeof checksum === "object"
        ? Buffer.from(checksum as Uint8Array).toString("hex")
        : checksum;
      const res = await fetch(
        `${driverOrigin}/r2?key=${encodeURIComponent(key)}`,
        {
          method: "PUT",
          headers: { "x-r2-options": JSON.stringify({ ...options, sha256 }) },
          body,
        },
      );
      assert.ok(res.ok);
      return (await res.json()) as R2Object | null;
    },
    async get(key: string) {
      const res = await fetch(
        `${driverOrigin}/r2?key=${encodeURIComponent(key)}`,
      );
      if (res.status === 404) return null;
      assert.ok(res.ok);
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        size: bytes.byteLength,
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    },
    async delete(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        await fetch(`${driverOrigin}/r2?key=${encodeURIComponent(k)}`, {
          method: "DELETE",
        });
      }
    },
    async list() {
      return { objects: [], truncated: false };
    },
  } as unknown as R2Bucket;

  // Seed Song 1 (with local R2 public-ipfs copy) and Song 2 (without local R2 copy) in real D1.
  const song1Key = "song-key-local-r2";
  const song2Key = "song-key-ipfs-fallback";
  const post1Id = hashText("post-song-1");
  const post2Id = hashText("post-song-2");
  const seedSong = async (
    songKey: string,
    postId: string,
    title: string,
    pin: { uri: string; sha256: Hex; byteLength: number },
  ) => {
    await sqlExec(
      "INSERT INTO dance_host_song_keys(community_id,song_key,post_id) VALUES(?,?,?)",
      [communityId, songKey, postId],
    );
    const manifest = JSON.stringify({
      schema: "pirate.community-post/3",
      kind: "song",
      title,
      media: [
        {
          role: "audio",
          uri: pin.uri,
          sha256: pin.sha256,
          byteLength: pin.byteLength,
          mediaType: "audio/mpeg",
        },
      ],
    });
    await sqlExec(
      `INSERT INTO public_post_revisions(
        community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,
        block_number,block_hash,transaction_hash,log_index
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        communityId,
        postId,
        1,
        input.config.publisher,
        2,
        "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        hashText(manifest),
        manifest,
        "1",
        hashText("blk:" + postId),
        hashText("tx:" + postId),
        0,
      ],
    );
    await sqlExec(
      `INSERT INTO dance_host_audio_probes(community_id,audio_sha256,evidence_sha256,samples,receipt_bytes)
       VALUES(?,?,?,?,?)`,
      [
        communityId,
        pin.sha256.toLowerCase(),
        hashText("probe:" + postId),
        10 * 48_000,
        "{}",
      ],
    );
  };
  await seedSong(song1Key, post1Id, "Local R2 Song", fixtures.song1Pin);
  await seedSong(song2Key, post2Id, "Fallback IPFS Song", fixtures.song2Pin);
  // Put Song 1 into the community's own R2 public-ipfs cache (local copy!).
  await publicIpfsCache(remoteR2).write(
    fixtures.song1Pin.uri,
    fixtures.song1Pin.sha256,
    fixtures.song1Bytes,
  );

  const songLookup: Record<string, PublishedMediaSong> = {
    [song1Key]: {
      communityId,
      songKey: song1Key,
      songRevision: 1,
      audioSha256: fixtures.song1Pin.sha256.slice(2).toLowerCase(),
      durationSamples: 10 * 48_000,
      title: "Local R2 Song",
    },
    [song2Key]: {
      communityId,
      songKey: song2Key,
      songRevision: 1,
      audioSha256: fixtures.song2Pin.sha256.slice(2).toLowerCase(),
      durationSamples: 10 * 48_000,
      title: "Fallback IPFS Song",
    },
  };

  // BoundMediaProcessor targeting the compiled dance-renderer.mjs inside compiled workerd!
  const danceRendererFetcher = {
    fetch: (inputReq: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(inputReq, {
        ...init,
        duplex: "half",
      } as RequestInit);
      return fetch(`${driverOrigin}/render`, {
        method: "POST",
        headers: { "content-type": "application/vnd.pirate.media-render-v1" },
        body: req.body,
        duplex: "half",
      } as RequestInit);
    },
  } as Pick<Fetcher, "fetch">;

  const repo = new MediaRepository(remoteDb, communityId);
  const enqueuedIds: string[] = [];
  const mediaService = new CommunityMedia({
    repository: repo,
    bucket: remoteR2,
    now: Date.now,
    active: async () => true,
    song: async (songKey) => {
      const found = songLookup[songKey];
      assert.ok(found, `unknown song ${songKey}`);
      return found;
    },
    privateReservation: async () => ({ sql: "1=1", values: [] }),
    publicPosting: async () => ({ allowed: true, reason: "member" }),
    privateReviewPolicy: DANCE_PRIVATE_MEDIA_POLICY,
    processor: new BoundMediaProcessor(danceRendererFetcher),
    enqueue: async (id) => {
      enqueuedIds.push(id);
    },
    reviewAuthority: async () => false,
    privatePlaybackAuthority: async () => true,
    quota: {
      perAccount: 20,
      perCommunity: 50,
      bytesPerCommunity: 512 * 1024 * 1024,
    },
  });

  const reserveAndUpload = async (
    accountId: string,
    requestId: string,
    songKey: string,
    sourceBytes: Uint8Array,
    sourceSha: string,
  ) => {
    const reserved = await mediaService.reserve(
      { accountId },
      {
        requestId,
        songKey,
        songRevision: 1,
        recordingSha256: sourceSha,
        bytes: sourceBytes.byteLength,
        startSample: 0,
        durationSamples: 7 * 48_000,
        purpose: "private-review",
        publicConsent: false,
      },
    );
    await mediaService.upload(reserved.id, { accountId }, sourceBytes);
    return reserved.id;
  };

  // --- Proof A: 7-second capture renders via local R2 audio first (0 IPFS calls!) ---
  const take1Id = await reserveAndUpload(
    "member-1",
    "req-take-1-local-r2",
    song1Key,
    fixtures.videoBytes,
    fixtures.videoSha,
  );
  await mediaService.process(take1Id);
  const take1 = await repo.get(take1Id);
  assert.equal(
    take1.state,
    "ready",
    `take1 failed with error=${take1.error}; workerdStderr=${workerdStderr}`,
  );
  assert.ok(take1.rendition && take1.renditionKey);
  assert.equal(take1.rendition.videoCodec, "h264");
  assert.equal(take1.rendition.audioCodec, "aac");
  assert.ok(Math.abs(take1.rendition.durationMs - 7000) <= 100);
  const take1Obj = await remoteR2.get(take1.renditionKey);
  assert.ok(take1Obj);
  const take1Bytes = new Uint8Array(await take1Obj.arrayBuffer());
  assert.equal(take1Bytes.byteLength, take1.rendition.bytes);
  assert.equal(await mediaSha256(take1Bytes), take1.rendition.sha256);
  // Zero public IPFS fallback requests because song 1 came from local R2!
  assert.equal(ipfsHitCounts.get(fixtures.song1Pin.uri.slice(7)) ?? 0, 0);
  // Host audio cache now holds verified song 1 on disk (mode 0600).
  const cachedSong1Stat = await lstat(
    join(supervised.audioCacheDir, `${fixtures.song1Pin.sha256.slice(2)}.audio`),
  );
  assert.equal(cachedSong1Stat.mode & 0o777, 0o600);
  assert.deepEqual(await readdir(supervised.tempRoot), []);

  // --- Proof B: Song 2 falls back to bounded IPFS once, then reuses host sha256 cache ---
  const take2aId = await reserveAndUpload(
    "member-1",
    "req-take-2a-ipfs",
    song2Key,
    fixtures.videoBytes,
    fixtures.videoSha,
  );
  await mediaService.process(take2aId);
  assert.equal((await repo.get(take2aId)).state, "ready");
  assert.equal(ipfsHitCounts.get(fixtures.song2Pin.uri.slice(7)), 1);

  const take2bId = await reserveAndUpload(
    "member-1",
    "req-take-2b-cached",
    song2Key,
    fixtures.videoBytes,
    fixtures.videoSha,
  );
  await mediaService.process(take2bId);
  assert.equal((await repo.get(take2bId)).state, "ready");
  // Still exactly 1 IPFS call — second render reused host sha256 cache!
  assert.equal(ipfsHitCounts.get(fixtures.song2Pin.uri.slice(7)), 1);

  // --- Proof C: Two concurrent 7s takes submitted together never run in parallel,
  //     and retryable media_processor_busy backoff ensures BOTH end up rendered ---
  const takeC1Id = await reserveAndUpload(
    "member-c1",
    "req-concurrent-1",
    song1Key,
    fixtures.videoBytes,
    fixtures.videoSha,
  );
  const takeC2Id = await reserveAndUpload(
    "member-c2",
    "req-concurrent-2",
    song1Key,
    fixtures.videoBytes,
    fixtures.videoSha,
  );
  const retryEvents: Array<{ id: string; code: string; delaySeconds: number }> = [];
  const runWithQueueRetry = async (mediaId: string) => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await mediaService.process(mediaId);
        return;
      } catch (error) {
        assert.ok(
          error instanceof MediaError && isRetryableMediaRenderError(error.code),
          `unexpected non-retryable error: ${String(error)}`,
        );
        const delaySec = mediaRetryDelaySeconds(error.code, attempt);
        retryEvents.push({ id: mediaId, code: error.code, delaySeconds: delaySec });
        // Confirm member never sees state === "failed" during contention retry!
        const currentRec = await repo.get(mediaId);
        assert.equal(currentRec.state, "queued");
        assert.equal(currentRec.error, undefined);
        // As long as the real queue waits. On a busy machine the other render
        // alone took 2.5 s.
        if (attempt < 5) await delay(delaySec * 1_000);
      }
    }
    assert.fail(`take ${mediaId} did not finish within retry bound`);
  };
  await Promise.all([runWithQueueRetry(takeC1Id), runWithQueueRetry(takeC2Id)]);
  assert.equal((await repo.get(takeC1Id)).state, "ready");
  assert.equal((await repo.get(takeC2Id)).state, "ready");
  assert.ok(
    retryEvents.some(
      (ev) => ev.code === "media_processor_busy" && ev.delaySeconds === 2,
    ),
    `expected at least one media_processor_busy retry with 2s backoff, got ${JSON.stringify(retryEvents)}`,
  );
  const healthAfterConcurrent = (await (
    await fetchCommunityDanceRendererSocket(
      supervised.socketPath,
      new Request("https://community-dance-renderer.internal/health"),
    )
  ).json()) as { totalBusyRefusals: number; maxConcurrent: number };
  assert.equal(healthAfterConcurrent.maxConcurrent, 1);
  assert.ok(healthAfterConcurrent.totalBusyRefusals >= 1);
  assert.deepEqual(await readdir(supervised.tempRoot), []);

  // --- Proof D: Malformed capture through compiled dance-renderer fails cleanly with zero temp leaks ---
  const badVideo = new Uint8Array(2048);
  badVideo.fill(0xee);
  const badTakeId = await reserveAndUpload(
    "member-bad",
    "req-malformed-video",
    song1Key,
    badVideo,
    await mediaSha256(badVideo),
  );
  await mediaService.process(badTakeId);
  const badRec = await repo.get(badTakeId);
  assert.equal(badRec.state, "failed");
  assert.equal(badRec.error, "media_video_invalid");
  assert.deepEqual(await readdir(supervised.tempRoot), []);

  // --- Proof E: Mid-render SIGKILL restart of community-dance-renderer leaves NO stranded job ---
  const takeRestartId = await reserveAndUpload(
    "member-restart",
    "req-mid-render-restart",
    song1Key,
    fixtures.videoBytes,
    fixtures.videoSha,
  );
  const pidBefore = supervised.childPid();
  assert.ok(pidBefore && pidBefore > 0);
  const inFlight = mediaService.process(takeRestartId);

  // Wait until community-dance-renderer reports busy === true, then SIGKILL its process group!
  let sawBusy = false;
  const busyDeadline = Date.now() + 10_000;
  while (Date.now() < busyDeadline) {
    try {
      const h = (await (
        await fetchCommunityDanceRendererSocket(
          supervised.socketPath,
          new Request("https://community-dance-renderer.internal/health"),
          1_000,
        )
      ).json()) as { busy: boolean };
      if (h.busy) {
        sawBusy = true;
        process.kill(-pidBefore, "SIGKILL");
        break;
      }
    } catch {
      /* retry poll */
    }
    await delay(10);
  }
  assert.ok(sawBusy, "never observed active render before SIGKILL");

  await assert.rejects(inFlight, /media_renderer_interrupted/);

  // Take must NOT be stranded in processing or failed: it is cleanly back in queued!
  const afterKillRec = await repo.get(takeRestartId);
  assert.equal(afterKillRec.state, "queued");
  assert.equal(afterKillRec.claim, undefined);
  assert.equal(afterKillRec.leaseUntil, undefined);

  // Supervisor automatically restarts community-dance-renderer, cleans tempRoot, re-binds mode-0600 socket.
  await supervised.waitForReady(15_000);
  const pidAfter = supervised.childPid();
  assert.ok(pidAfter && pidAfter !== pidBefore);
  assert.ok(supervised.restartCount() >= 1);
  assert.deepEqual(await readdir(supervised.tempRoot), []);
  const restartedSock = await lstat(supervised.socketPath);
  assert.equal(restartedSock.mode & 0o777, 0o600);

  // Re-rendering the SAME take succeeds cleanly with verified rendition digest and facts!
  await mediaService.process(takeRestartId);
  const recoveredRec = await repo.get(takeRestartId);
  assert.equal(recoveredRec.state, "ready");
  assert.ok(recoveredRec.rendition && recoveredRec.renditionKey);
  const recoveredObj = await remoteR2.get(recoveredRec.renditionKey);
  assert.ok(recoveredObj);
  const recoveredBytes = new Uint8Array(await recoveredObj.arrayBuffer());
  assert.equal(recoveredBytes.byteLength, recoveredRec.rendition.bytes);
  assert.equal(await mediaSha256(recoveredBytes), recoveredRec.rendition.sha256);
  assert.deepEqual(await readdir(supervised.tempRoot), []);

  // --- Proof F: an upgrade stops the renderer and leaves the community running. ---
  // A waiting video keeps all its tries for as long as that lasts.
  const takeHeldId = await reserveAndUpload(
    "member-held",
    "req-renderer-stopped",
    song1Key,
    fixtures.videoBytes,
    fixtures.videoSha,
  );
  await supervised.close();
  for (let delivery = 0; delivery < 5; delivery++)
    await assert.rejects(mediaService.process(takeHeldId), /media_renderer_unreachable/);
  const heldRec = await repo.get(takeHeldId);
  assert.equal(heldRec.state, "queued");
  assert.equal(heldRec.attempts, 0);
});
