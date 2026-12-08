// Disposable packaged Linux Web2 community harness for offline Dance browser
// qualification. Reuses the exact packaged build, binder, and full-launch.mjs
// path from test/linux-web2-learning-dance-install.test.ts with real built
// apps/web/dist/live assets and an offline-enforcing local CONNECT proxy.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { request as httpsRequest } from "node:https";
import {
  connect as netConnect,
  createServer as createNetServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildCompleteLinuxArtifacts } from "../../harness/linux-full-target/build-complete-artifacts.ts";
import { communityMigrations } from "../../harness/package-migrations.ts";
import { firstSongFixture } from "../../harness/karaoke-live.ts";
import { probeDanceSongAudio } from "../../services/dance-song-projection.ts";
import {
  canonicalDigest,
  signRecord,
} from "../../deploy/linux/installed-records.ts";
import {
  acquireOperation,
  processIdentity,
} from "../../deploy/linux/backend-state.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../../deploy/linux/managed-key-channel.ts";
import {
  openCommunitySpeechVault,
  openInstalledCommunitySpeech,
} from "../../deploy/linux/community-speech-bootstrap.ts";
import {
  web2PrivatePracticeMigrations,
  type Web2PrivatePracticePolicySelection,
} from "../../deploy/linux/web2-private-practice-release.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../../deploy/linux/web2-runtime-binding.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import type { Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import type { Web2SchemaPlan } from "../../deploy/linux/web2-initialization.ts";
import { web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import {
  canonical,
  hashJson,
  hashText,
  publicId,
} from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { parseWeb2Configuration } from "../../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  MEDIA_VERSION,
  type MediaRecord,
  type PublishedMediaSong,
  type RenditionFacts,
} from "../../packages/community-media/contracts.ts";
import {
  COMMUNITY_PUBLIC_VIDEO_PURPOSE,
  communityMediaPostingDecisionTypedData,
  type SignedCommunityMediaPostingDecision,
} from "../../packages/community-media/posting-decision.ts";
import { FFmpegMediaProcessor } from "../../packages/community-media/ffmpeg.ts";
import { sha256 as mediaSha256 } from "../../packages/community-media/validation.ts";
import { verifyVideoTiming } from "../../packages/community-media/video-timing.ts";
import { digest } from "../../packages/protocol/index.ts";
import { songKeyOf } from "../../packages/protocol/records.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import { danceVerdictsAbi } from "../../packages/dance-chain/v2/abi.ts";
import {
  danceCommand,
  dancePolicyHash,
  danceSourceHash,
  type DanceDomain,
} from "../../packages/dance-chain/v2/wire.ts";
import type { DancePrivatePolicyV2 } from "../../services/dance-private-catalogue.ts";
import type { DancePublicationSourceV2 } from "../../services/dance-publication-source.ts";
import type { RewardsProfile } from "../../packages/rewards/contracts.ts";
import {
  createSimulatedRewardExternals,
  type SimulatedRewardExternals,
} from "./simulated-rewards-externals.ts";

const execFileAsync = promisify(execFile);
const rootPath = (rel: string) =>
  fileURLToPath(new URL(`../../${rel}`, import.meta.url));

const OVERLAYS = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];

// Disposable local-anvil-only accounts (never funded on any live network).
const adminAccount = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
export const controllerAccount = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const publisherKey =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const publisherAccount = privateKeyToAccount(publisherKey);
const registrarAccount = privateKeyToAccount(
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
);
export const memberAccount = privateKeyToAccount(
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
);
export const secondMemberAccount = privateKeyToAccount(
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
);
const reviewerDelegatedAccount = privateKeyToAccount(
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
);
const operatorSignerKey =
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e" as Hex;
const operatorSignerAccount = privateKeyToAccount(operatorSignerKey);
const communityKaraokeSignerKey =
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356" as Hex;
const communityKaraokeSignerAccount = privateKeyToAccount(
  communityKaraokeSignerKey,
);

export const WALKTHROUGH_CHAIN_ID = 6343;
export const WALKTHROUGH_ORIGIN = "https://community.web2.example";
export const WALKTHROUGH_SONG_TITLE = "Launch Community Song";
const SIM_API_KEY = "sk_community_fixture_elevenlabs_key_v1";

const web2ChainDef = {
  id: WALKTHROUGH_CHAIN_ID,
  name: "local-web2-anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1"] } },
} as const;

type SplitMigrationRow = {
  name: string;
  sha256: string;
  sql: string;
  statements: string[];
};

export interface SignedInSession {
  role: "member" | "operator";
  wallet: Address;
  accountId: string;
  authorId: string;
  cookieName: string;
  cookieValue: string;
  cookieHeader: string;
  csrf: string;
}

export const CANONICAL_SONG_TONE_HZ = 660;
export const FAKE_MIC_BEEP_HZ = 440;

export interface AudioProvenanceMetrics {
  sampleCount: number;
  rms: number;
  minWindowRms: number;
  canonicalTone660HzRatio: number;
  fakeMic440HzRatio: number;
}

export interface RenderedUploadReceipt {
  mediaId: string;
  processor: "FFmpegMediaProcessor";
  sourceBytes: number;
  sourceSha256: string;
  sourceVideoCodec: string;
  sourceAudioCodec: string | null;
  sourceStreamCount: number;
  sourceWidth: number;
  sourceHeight: number;
  sourceDurationSec: number;
  sourceAudioProvenance: AudioProvenanceMetrics | null;
  renderedBytes: number;
  renderedSha256: string;
  renderedVideoCodec: string;
  renderedAudioCodec: string;
  renderedStreamCount: number;
  renderedDurationMs: number;
  renderedFormatDurationSec: number;
  renderedWidth: number;
  renderedHeight: number;
  renderedAudioProvenance: AudioProvenanceMetrics;
  canonicalAudioSha256: string;
}

export interface PlaybackProvenanceReceipt {
  bytes: number;
  sha256: string;
  videoCodec: string;
  audioCodec: string;
  streamCount: number;
  width: number;
  height: number;
  formatDurationSec: number;
  verifiedVideoDurationMs: number;
  audioProvenance: AudioProvenanceMetrics;
}

export interface PackagedDanceCommunity {
  origin: string;
  communityId: Hex;
  communityName: string;
  songPostId: Hex;
  songKey: Hex;
  songTitle: string;
  danceContract: Address;
  dancePolicy: DancePrivatePolicyV2;
  publicationSource: DancePublicationSourceV2;
  reviewerConsentVersion: string;
  proxyUrl: string;
  member: SignedInSession;
  operator: SignedInSession;
  publisherWallet: Address;
  fakeMediaDevice: {
    videoY4mPath: string;
    audioWavPath: string;
    videoWidth: number;
    videoHeight: number;
    micToneHz: number;
    canonicalSongToneHz: number;
  };
  rewardOfferId: string;
  rewardCutoffAt: number;
  memberSeededBalanceAtomic: string;
  anvilClient: ReturnType<typeof createPublicClient>;
  call(path: string, init?: RequestInit): Promise<Response>;
  readSqliteRow<T>(
    sql: string,
    params: Array<string | number | null>,
  ): Promise<T | undefined>;
  signInDisposableMember(
    account?: typeof memberAccount,
  ): Promise<SignedInSession>;
  rebindPublicVideoPosting(input: {
    accountId: string;
    wallet: Address;
    validFrom?: number;
    expiresAt?: number;
    signer?: typeof controllerAccount;
  }): Promise<{
    decision: SignedCommunityMediaPostingDecision;
    applicationBindingNames: string[];
  }>;
  syncAnvilClockAheadOf(
    targetMs?: number,
    headroomSeconds?: number,
  ): Promise<{ blockNumber: bigint; timestamp: bigint }>;
  renderedUploads(): readonly RenderedUploadReceipt[];
  close(): Promise<void>;
}

async function pickFreePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function splitNumberedMigrations(
  selected: Parameters<typeof communityMigrations>[1],
): Promise<SplitMigrationRow[]> {
  const dir = rootPath("apps/community-wizard/infra/migrations");
  const all = await readdir(dir);
  const chosen = communityMigrations(all, selected);
  const { stdout } = await execFileAsync(
    "/usr/bin/python3",
    ["-B", rootPath("deploy/linux/split-migrations.py"), dir, JSON.stringify(chosen)],
    { maxBuffer: 2 * 1024 ** 2 },
  );
  return JSON.parse(stdout) as SplitMigrationRow[];
}

async function sourceWeb2SchemaPlan(): Promise<Web2SchemaPlan> {
  const { stdout } = await execFileAsync(
    "/usr/bin/python3",
    [
      "-B",
      rootPath("deploy/linux/split-migrations.py"),
      rootPath("."),
      JSON.stringify(OVERLAYS),
      "web2-first-song/1",
    ],
    { maxBuffer: 1024 ** 2 },
  );
  return { schema: "pirate.linux-web2-schema/1", overlays: JSON.parse(stdout) };
}

async function loadArtifact(name: string) {
  const raw = JSON.parse(
    await readFile(rootPath(`out/${name}.sol/${name}.json`), "utf8"),
  );
  assert.ok(raw.bytecode?.object, `run forge build --offline for ${name}`);
  return raw as { abi: Abi; bytecode: { object: Hex } };
}

async function startLocalAnvil() {
  const initialTimestamp = Math.floor(Date.now() / 1000) - 90;
  const child = spawn(
    "anvil",
    [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--chain-id",
      String(WALKTHROUGH_CHAIN_ID),
      "--timestamp",
      String(initialTimestamp),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let settledExit = false;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("exit", (code, signal) => {
        settledExit = true;
        exitInfo = { code, signal };
        resolve(exitInfo);
      });
    },
  );
  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (settledExit || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      child.kill("SIGTERM");
      const graceful = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
      ]);
      if (!graceful && !settledExit && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await Promise.race([
          exited,
          new Promise<void>((r) => setTimeout(r, 2_000)),
        ]);
      }
    })();
    return stopPromise;
  };

  // Keep only a small rolling stderr tail during startup and scan stdout
  // line-by-line (never buffering unbounded output or emitting Anvil's
  // development-key startup banner in error messages).
  const MAX_LINE_BYTES = 4096;
  const MAX_STDERR_BYTES = 2048;
  let pendingStdoutLine = "";
  let stderrTail = "";
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let done = false;
      const onStdout = (chunk: Buffer) => {
        if (done) return;
        pendingStdoutLine += chunk.toString("utf8");
        const lines = pendingStdoutLine.split(/\r?\n/);
        pendingStdoutLine = lines.pop() ?? "";
        if (pendingStdoutLine.length > MAX_LINE_BYTES) {
          pendingStdoutLine = pendingStdoutLine.slice(-MAX_LINE_BYTES);
        }
        for (const line of lines) {
          const match = /^\s*Listening on 127\.0\.0\.1:(\d+)\s*$/.exec(line);
          if (match) {
            const parsedPort = Number(match[1]);
            if (
              Number.isInteger(parsedPort) &&
              parsedPort > 0 &&
              parsedPort <= 65535
            ) {
              finish(() => resolve(parsedPort));
              return;
            }
          }
        }
      };
      const onStderr = (chunk: Buffer) => {
        if (done) return;
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(
          -MAX_STDERR_BYTES,
        );
      };
      const onError = (err: Error) => finish(() => reject(err));
      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              `anvil_startup_timeout${stderrTail ? `\nstderr:\n${stderrTail}` : ""}`,
            ),
          ),
        );
      }, 15_000);
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout.off("data", onStdout);
        child.stderr.off("data", onStderr);
        child.off("error", onError);
        // Drain streams after startup so Anvil cannot block on full pipes.
        child.stdout.resume();
        child.stderr.resume();
        fn();
      };
      child.stdout.on("data", onStdout);
      child.stderr.on("data", onStderr);
      child.once("error", onError);
      void exited.then((info) =>
        finish(() =>
          reject(
            new Error(
              `anvil_exited_before_listening(code=${info.code},signal=${info.signal})${stderrTail ? `\nstderr:\n${stderrTail}` : ""}`,
            ),
          ),
        ),
      );
    });

    const rpcUrl = `http://127.0.0.1:${port}`;
    const client = createPublicClient({
      chain: web2ChainDef,
      transport: http(rpcUrl),
      cacheTime: 0,
    });
    const [chainId, genesisBlock] = await Promise.all([
      client.getChainId(),
      client.getBlock({ blockTag: "latest" }),
    ]);
    assert.equal(chainId, WALKTHROUGH_CHAIN_ID, "anvil chainId mismatch");
    assert.equal(genesisBlock.number, 0n, "expected fresh anvil genesis block 0");
    assert.equal(
      genesisBlock.timestamp,
      BigInt(initialTimestamp),
      "expected anvil genesis timestamp to match this spawned child",
    );

    async function rpc(method: string, params: unknown[] = []) {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const parsed = (await res.json()) as { result?: unknown; error?: unknown };
      assert.equal(parsed.error, undefined, JSON.stringify(parsed.error));
      return parsed.result;
    }
    return { rpcUrl, client, rpc, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

async function generateSelfSignedTls(dir: string, hostname: string) {
  const keyPath = join(dir, "community.key");
  const certPath = join(dir, "community.pem");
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
    `/CN=${hostname}`,
    "-addext",
    `subjectAltName=DNS:${hostname}`,
    "-keyout",
    keyPath,
    "-out",
    certPath,
  ]);
  const certPem = await readFile(certPath);
  return { keyPath, certPath, certPem };
}

async function callHttpsListener(
  port: number,
  origin: string,
  ca: Buffer,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const url = new URL(origin);
  const headers: Record<string, string> = { host: url.host };
  if (init.headers) {
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
  }
  let body: Buffer | undefined;
  if (init.body !== undefined && init.body !== null) {
    let payload: Buffer;
    if (typeof init.body === "string") payload = Buffer.from(init.body);
    else if (init.body instanceof Uint8Array) payload = Buffer.from(init.body);
    else if (init.body instanceof ArrayBuffer) payload = Buffer.from(init.body);
    else payload = Buffer.from(await new Response(init.body).arrayBuffer());
    body = payload;
    headers["content-length"] = String(payload.byteLength);
  }
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        servername: url.hostname,
        ca,
        agent: false,
        method: init.method ?? "GET",
        path,
        headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          const replyHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) replyHeaders.append(k, item);
            } else {
              replyHeaders.set(k, v);
            }
          }
          resolve(
            new Response(new Uint8Array(Buffer.concat(parts)), {
              status: res.statusCode ?? 503,
              headers: replyHeaders,
            }),
          );
        });
      },
    );
    req.setTimeout(60_000, () => req.destroy(new Error("https_listener_timeout")));
    req.once("error", reject);
    if (body) req.end(body);
    else req.end();
  });
}

// Offline-enforcing HTTP CONNECT proxy: tunnels ONLY the disposable community
// origin (`community.web2.example:443`) to workerd's local TLS listener and
// refuses every other host so Chromium cannot contact any live network.
async function startOfflineOriginConnectProxy(
  allowedHostPort: string,
  targetPort: number,
) {
  const activeSockets = new Set<Socket>();
  const trackSocket = (socket: Socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  };
  const server = createHttpServer((_req, res) => {
    res.writeHead(403).end("offline_proxy_connect_only");
  });
  server.on("connection", trackSocket);
  server.on("connect", (req, clientSocket, head) => {
    trackSocket(clientSocket as Socket);
    if (req.url !== allowedHostPort) {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = netConnect(targetPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    trackSocket(upstream);
    const destroyBoth = () => {
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on("error", destroyBoth);
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("error", destroyBoth);
    clientSocket.on("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    proxyUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      activeSockets.clear();
      server.closeAllConnections();
      await Promise.race([
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    },
  };
}

const RFC1918_RE = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;

async function ensureRfc1918Peer(): Promise<{
  peer: string;
  cleanup: () => Promise<void>;
}> {
  const all = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  const external = all.find(
    (entry) =>
      entry.family === "IPv4" && !entry.internal && RFC1918_RE.test(entry.address),
  );
  if (external) return { peer: external.address, cleanup: async () => {} };
  const internal = all.find(
    (entry) => entry.family === "IPv4" && RFC1918_RE.test(entry.address),
  );
  if (internal) return { peer: internal.address, cleanup: async () => {} };
  const peer = `10.254.${1 + (process.pid % 250)}.${1 + (randomBytes(1)[0]! % 250)}`;
  await execFileAsync("ip", ["addr", "add", `${peer}/32`, "dev", "lo"]);
  return {
    peer,
    cleanup: async () => {
      await execFileAsync("ip", ["addr", "del", `${peer}/32`, "dev", "lo"]).catch(
        () => {},
      );
    },
  };
}

async function hasAmbientCheckoutOrDepsAncestor(dir: string): Promise<boolean> {
  let current = dir;
  for (;;) {
    for (const name of [".git", "node_modules"]) {
      try {
        await lstat(join(current, name));
        return true;
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
          throw err;
        }
      }
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function restoreWritableDir(dir: string) {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await restoreWritableDir(target);
      else await chmod(target, 0o600);
    }
  } catch {
    // Best-effort cleanup.
  }
}

async function findSqliteFile(rootDir: string): Promise<string> {
  const queue = [rootDir];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (entry.name.endsWith(".sqlite")) return full;
    }
  }
  throw new Error(`sqlite_file_not_found_under:${rootDir}`);
}

async function generateDeterministicCanonicalSongMp3(
  workDir: string,
): Promise<{ bytes: Uint8Array; samples: number; durationMs: number }> {
  const dir = await mkdtemp(join(workDir, "canonical-song-"));
  try {
    const outPath = join(dir, "canonical-song.mp3");
    await execFileAsync("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${CANONICAL_SONG_TONE_HZ}:sample_rate=48000:duration=20`,
      "-ac",
      "2",
      "-ar",
      "48000",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "-write_xing",
      "0",
      "-id3v2_version",
      "0",
      outPath,
    ]);
    const bytes = new Uint8Array(await readFile(outPath));
    const probed = await probeDanceSongAudio(bytes);
    return {
      bytes,
      samples: probed.samples,
      durationMs: Math.round(probed.samples / 48),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function analyzeMediaAudioProvenance(
  mediaPath: string,
): Promise<AudioProvenanceMetrics> {
  const { stdout } = await execFileAsync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-i",
      mediaPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
  );
  const alignedLength = stdout.byteLength - (stdout.byteLength % 4);
  const allSamples = new Float32Array(
    stdout.buffer,
    stdout.byteOffset,
    alignedLength / 4,
  );
  // Analyze a 5.0-second interior window [1.0s, 6.0s) so 660 Hz and 440 Hz
  // span exact integer cycles (3300 and 2200) and avoid MP3/AAC edge padding.
  const sr = 48_000;
  const start = allSamples.length >= sr * 6 ? sr : 0;
  const length = Math.min(allSamples.length - start, sr * 5);
  assert.ok(length >= sr, `decoded audio too short for provenance analysis: ${allSamples.length}`);
  let totalPower = 0;
  let re660 = 0;
  let im660 = 0;
  let re440 = 0;
  let im440 = 0;
  const w660 = (2 * Math.PI * CANONICAL_SONG_TONE_HZ) / sr;
  const w440 = (2 * Math.PI * FAKE_MIC_BEEP_HZ) / sr;
  for (let i = 0; i < length; i++) {
    const x = allSamples[start + i]!;
    totalPower += x * x;
    re660 += x * Math.cos(w660 * i);
    im660 += x * Math.sin(w660 * i);
    re440 += x * Math.cos(w440 * i);
    im440 += x * Math.sin(w440 * i);
  }
  const meanPower = totalPower / length;
  const rms = Math.sqrt(meanPower);
  const powerAt = (re: number, im: number) => {
    const a = (2 * re) / length;
    const b = (2 * im) / length;
    return 0.5 * (a * a + b * b);
  };
  const ratio660 = meanPower > 1e-12 ? powerAt(re660, im660) / meanPower : 0;
  const ratio440 = meanPower > 1e-12 ? powerAt(re440, im440) / meanPower : 0;
  let minWindowRms = Infinity;
  const windowCount = Math.floor(length / sr);
  for (let w = 0; w < windowCount; w++) {
    let wSum = 0;
    const base = start + w * sr;
    for (let j = 0; j < sr; j++) {
      const s = allSamples[base + j]!;
      wSum += s * s;
    }
    const wRms = Math.sqrt(wSum / sr);
    if (wRms < minWindowRms) minWindowRms = wRms;
  }
  return {
    sampleCount: allSamples.length,
    rms: Number(rms.toFixed(6)),
    minWindowRms: Number((Number.isFinite(minWindowRms) ? minWindowRms : rms).toFixed(6)),
    canonicalTone660HzRatio: Number(ratio660.toFixed(4)),
    fakeMic440HzRatio: Number(ratio440.toFixed(4)),
  };
}

async function probeMediaStreams(mediaPath: string) {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,width,height,duration:format=duration",
      "-of",
      "json",
      mediaPath,
    ],
    { maxBuffer: 256 * 1024 },
  );
  return JSON.parse(stdout) as {
    streams: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      duration?: string;
    }>;
    format?: { duration?: string };
  };
}

export async function verifyMediaPlaybackProvenance(
  bytes: Uint8Array,
  expectedDurationSec: number,
): Promise<PlaybackProvenanceReceipt> {
  const work = await mkdtemp(join(tmpdir(), "pirate-playback-probe-"));
  try {
    const mediaPath = join(work, "playback.mp4");
    await writeFile(mediaPath, bytes, { mode: 0o600 });
    const [probed, timing, audioProvenance, digestHex] = await Promise.all([
      probeMediaStreams(mediaPath),
      verifyVideoTiming(mediaPath, expectedDurationSec, "rendition"),
      analyzeMediaAudioProvenance(mediaPath),
      mediaSha256(bytes),
    ]);
    const vStream = probed.streams.find((s) => s.codec_type === "video");
    const aStream = probed.streams.find((s) => s.codec_type === "audio");
    assert.ok(vStream?.codec_name && aStream?.codec_name, "missing video or audio stream in playback");
    return {
      bytes: bytes.byteLength,
      sha256: digestHex,
      videoCodec: vStream.codec_name,
      audioCodec: aStream.codec_name,
      streamCount: probed.streams.length,
      width: vStream.width ?? 0,
      height: vStream.height ?? 0,
      formatDurationSec: Number(probed.format?.duration ?? "0"),
      verifiedVideoDurationMs: timing.durationMs,
      audioProvenance,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function renderUploadedMp4WithProductionProcessor(
  sourceBytes: Uint8Array,
  ctx: {
    mediaId?: string;
    communityId?: string;
    songKey?: string;
    songRevision?: number;
    durationSamples?: number;
    audioSha256?: string;
  },
  canonicalSong: {
    communityId: string;
    songKey: string;
    songRevision: number;
    title: string;
    audioSha256: string;
    durationSamples: number;
    bytes: Uint8Array;
  },
  scratchDir: string,
): Promise<{ rendered: Uint8Array; facts: RenditionFacts; receipt: RenderedUploadReceipt }> {
  const work = await mkdtemp(join(scratchDir, "render-"));
  try {
    assert.ok(ctx.mediaId && ctx.communityId && ctx.songKey, "missing x-media-render-context fields");
    assert.equal(ctx.communityId, canonicalSong.communityId, "renderer communityId mismatch");
    assert.equal(ctx.songKey, canonicalSong.songKey, "renderer songKey mismatch");
    assert.equal(ctx.audioSha256, canonicalSong.audioSha256, "renderer audioSha256 mismatch");
    const durationSamples = ctx.durationSamples ?? 0;
    assert.ok(durationSamples > 0, "renderer durationSamples must be positive");

    const sourcePath = join(work, "source.mp4");
    await writeFile(sourcePath, sourceBytes, { mode: 0o600 });
    const [sourceProbe, sourceSha] = await Promise.all([
      probeMediaStreams(sourcePath),
      mediaSha256(sourceBytes),
    ]);
    const sourceVideo = sourceProbe.streams.find((s) => s.codec_type === "video");
    const sourceAudio = sourceProbe.streams.find((s) => s.codec_type === "audio");
    assert.ok(
      sourceVideo && (sourceVideo.width ?? 0) > 0 && (sourceVideo.height ?? 0) > 0,
      `invalid source video: ${JSON.stringify(sourceProbe)}`,
    );
    const sourceAudioProvenance = sourceAudio
      ? await analyzeMediaAudioProvenance(sourcePath)
      : null;

    const now = Date.now();
    const mediaRecord: MediaRecord = {
      version: MEDIA_VERSION,
      id: ctx.mediaId,
      requestId: `render-${ctx.mediaId}`,
      revision: 1,
      state: "processing",
      purpose: "private-review",
      publicConsent: false,
      communityId: ctx.communityId,
      accountId: "renderer-account",
      songKey: ctx.songKey,
      songRevision: ctx.songRevision ?? canonicalSong.songRevision,
      audioSha256: canonicalSong.audioSha256,
      recordingSha256: sourceSha,
      startSample: 0,
      durationSamples,
      mediaPolicyVersion: "pirate.dance-private-media/1",
      sourceBytes: sourceBytes.byteLength,
      createdAt: now,
      uploadExpiresAt: now + 60_000,
      expiresAt: now + 300_000,
      attempts: 1,
    };
    const publishedSong: PublishedMediaSong = {
      communityId: canonicalSong.communityId,
      songKey: canonicalSong.songKey,
      songRevision: canonicalSong.songRevision,
      audioSha256: canonicalSong.audioSha256,
      durationSamples: canonicalSong.durationSamples,
      title: canonicalSong.title,
    };

    const processor = new FFmpegMediaProcessor({
      tempRoot: work,
      loadSong: async (song) => {
        assert.equal(song.songKey, canonicalSong.songKey);
        assert.equal(song.audioSha256, canonicalSong.audioSha256);
        return canonicalSong.bytes;
      },
    });
    const { bytes: rendered, facts } = await processor.render(
      sourceBytes,
      mediaRecord,
      publishedSong,
    );

    const renderedPath = join(work, "rendered-check.mp4");
    await writeFile(renderedPath, rendered, { mode: 0o600 });
    const [renderedProbe, renderedAudioProvenance] = await Promise.all([
      probeMediaStreams(renderedPath),
      analyzeMediaAudioProvenance(renderedPath),
    ]);
    const renderedVideo = renderedProbe.streams.find((s) => s.codec_type === "video");
    const renderedAudio = renderedProbe.streams.find((s) => s.codec_type === "audio");
    assert.equal(renderedProbe.streams.length, 2, "rendered MP4 must have exactly 1 video and 1 audio stream");
    assert.equal(renderedVideo?.codec_name, "h264");
    assert.equal(renderedAudio?.codec_name, "aac");

    return {
      rendered,
      facts,
      receipt: {
        mediaId: ctx.mediaId,
        processor: "FFmpegMediaProcessor",
        sourceBytes: sourceBytes.byteLength,
        sourceSha256: sourceSha,
        sourceVideoCodec: sourceVideo.codec_name ?? "unknown",
        sourceAudioCodec: sourceAudio?.codec_name ?? null,
        sourceStreamCount: sourceProbe.streams.length,
        sourceWidth: sourceVideo.width!,
        sourceHeight: sourceVideo.height!,
        sourceDurationSec: Number(sourceProbe.format?.duration ?? "0"),
        sourceAudioProvenance,
        renderedBytes: rendered.byteLength,
        renderedSha256: facts.sha256,
        renderedVideoCodec: renderedVideo.codec_name,
        renderedAudioCodec: renderedAudio.codec_name,
        renderedStreamCount: renderedProbe.streams.length,
        renderedDurationMs: facts.durationMs,
        renderedFormatDurationSec: Number(renderedProbe.format?.duration ?? "0"),
        renderedWidth: facts.width,
        renderedHeight: facts.height,
        renderedAudioProvenance,
        canonicalAudioSha256: canonicalSong.audioSha256,
      },
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function startLocalExternalFixtures(options: {
  peer: string;
  rpcUpstreamUrl: string;
  ipfsDocs: Map<string, Uint8Array>;
  rewardsExternal: SimulatedRewardExternals;
  canonicalSong: {
    communityId: string;
    songKey: string;
    songRevision: number;
    title: string;
    audioSha256: string;
    durationSamples: number;
    bytes: Uint8Array;
  };
  renderScratchDir: string;
  onRenderedUpload: (receipt: RenderedUploadReceipt) => void;
}) {
  const server = createHttpServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${options.peer}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);

      if (reqUrl.pathname.startsWith("/fixture/rpc")) {
        const subPath = reqUrl.pathname.slice("/fixture/rpc".length) || "/";
        let forwardBody: Buffer | undefined =
          req.method === "GET" || req.method === "HEAD" ? undefined : body;
        if (forwardBody && forwardBody.byteLength > 0) {
          try {
            const parsed = JSON.parse(forwardBody.toString("utf8")) as
              | { method?: string; params?: unknown[] }
              | Array<{ method?: string; params?: unknown[] }>;
            const rewriteOne = async (call: {
              method?: string;
              params?: unknown[];
            }) => {
              if (
                call.method === "eth_getBlockByNumber" &&
                Array.isArray(call.params) &&
                call.params[0] === "safe"
              ) {
                const latestRes = await fetch(options.rpcUpstreamUrl, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "eth_blockNumber",
                    params: [],
                  }),
                });
                const latestJson = (await latestRes.json()) as { result: Hex };
                return {
                  ...call,
                  params: [latestJson.result, Boolean(call.params[1])],
                };
              }
              return call;
            };
            const rewritten = Array.isArray(parsed)
              ? await Promise.all(parsed.map(rewriteOne))
              : await rewriteOne(parsed);
            forwardBody = Buffer.from(JSON.stringify(rewritten), "utf8");
          } catch {
            // Leave non-JSON RPC payloads untouched.
          }
        }
        const upstream = await fetch(
          `${options.rpcUpstreamUrl}${subPath}${reqUrl.search}`,
          {
            method: req.method,
            headers: {
              "content-type":
                (req.headers["content-type"] as string | undefined) ??
                "application/json",
            },
            body: forwardBody ? new Uint8Array(forwardBody) : undefined,
          },
        );
        const replyBytes = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          "content-type":
            upstream.headers.get("content-type") ?? "application/json",
          "content-length": String(replyBytes.byteLength),
        });
        res.end(replyBytes);
        return;
      }

      if (reqUrl.pathname.startsWith("/fixture/ipfs")) {
        const subPath = reqUrl.pathname.slice("/fixture/ipfs".length);
        const cid = subPath.replace(/^\/ipfs\//, "");
        const doc = options.ipfsDocs.get(cid);
        if (!doc) {
          res.writeHead(404).end("not_found");
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(doc.byteLength),
        });
        res.end(Buffer.from(doc));
        return;
      }

      if (reqUrl.pathname.startsWith("/fixture/renderer")) {
        const ctxRaw = req.headers["x-media-render-context"];
        const ctx = JSON.parse(
          typeof ctxRaw === "string" ? ctxRaw : "{}",
        ) as {
          mediaId?: string;
          communityId?: string;
          songKey?: string;
          songRevision?: number;
          durationSamples?: number;
          audioSha256?: string;
        };
        console.error(
          `[walkthrough-fixture] /fixture/renderer start mediaId=${ctx.mediaId ?? "?"} bytes=${body.byteLength}`,
        );
        const { rendered, facts, receipt } =
          await renderUploadedMp4WithProductionProcessor(
            new Uint8Array(body),
            ctx,
            options.canonicalSong,
            options.renderScratchDir,
          );
        console.error(
          `[walkthrough-fixture] /fixture/renderer ok mediaId=${ctx.mediaId ?? "?"} renderedBytes=${rendered.byteLength} durationMs=${facts.durationMs}`,
        );
        options.onRenderedUpload(receipt);
        res.writeHead(200, {
          "content-type": "video/mp4",
          "x-media-facts": JSON.stringify(facts),
          "content-length": String(rendered.byteLength),
        });
        res.end(Buffer.from(rendered));
        return;
      }

      if (reqUrl.pathname.startsWith("/fixture/reward-chain")) {
        const reply = await options.rewardsExternal.handleRewardChainRpc(body);
        res.writeHead(reply.status, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(reply.body)),
        });
        res.end(reply.body);
        return;
      }

      if (reqUrl.pathname.startsWith("/fixture/very-bridge")) {
        const subPath = reqUrl.pathname.slice("/fixture/very-bridge".length) || "/";
        const reply = await options.rewardsExternal.handleVeryBridge(
          req.method ?? "GET",
          subPath,
          body,
        );
        res.writeHead(reply.status, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(reply.body)),
        });
        res.end(reply.body);
        return;
      }

      if (reqUrl.pathname.startsWith("/fixture/very-verify")) {
        const subPath = reqUrl.pathname.slice("/fixture/very-verify".length) || "/";
        const reply = await options.rewardsExternal.handleVeryVerify(
          req.method ?? "GET",
          subPath,
          body,
        );
        res.writeHead(reply.status, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(reply.body)),
        });
        res.end(reply.body);
        return;
      }

      res.writeHead(404).end("fixture_route_not_found");
    } catch (err) {
      console.error(`[walkthrough-fixture] error on ${req.url}:`, err);
      res.writeHead(500).end(String(err));
    }
  });
  const activeFixtureSockets = new Set<Socket>();
  server.on("connection", (socket) => {
    activeFixtureSockets.add(socket);
    socket.once("close", () => activeFixtureSockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, options.peer, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://${options.peer}:${port}`;
  return {
    routes: [
      { origin: "https://rpc.test", upstream: `${base}/fixture/rpc` },
      { origin: "https://ipfs.test", upstream: `${base}/fixture/ipfs` },
      { origin: "https://speech.test", upstream: `${base}/fixture/speech` },
      { origin: "https://renderer.test", upstream: `${base}/fixture/renderer` },
      { origin: "https://reward-chain.test", upstream: `${base}/fixture/reward-chain` },
      { origin: "https://very-bridge.test", upstream: `${base}/fixture/very-bridge` },
      { origin: "https://very-verify.test", upstream: `${base}/fixture/very-verify` },
    ],
    close: async () => {
      for (const socket of activeFixtureSockets) {
        socket.destroy();
      }
      activeFixtureSockets.clear();
      server.closeAllConnections();
      await Promise.race([
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    },
  };
}

async function seedPublishedSongInWorkerdRoots(options: {
  workerdBin: string;
  releaseRoot: string;
  durableScope: string;
  databaseRoot: string;
  objectsRoot: string;
  tempDir: string;
  sqlStatements: Array<{ sql: string; params: Array<string | number | null> }>;
  objects: Array<{ key: string; bytesBase64: string; sha256: string }>;
}) {
  const seedScriptPath = join(options.tempDir, "seed.mjs");
  const seedCapnpPath = join(options.tempDir, "seed.capnp");
  const seedSockPath = join(options.tempDir, "seed.sock");
  await writeFile(
    seedScriptPath,
    `export default {
  async fetch(request, env) {
    const body = await request.json();
    const etags = {};
    for (const obj of body.objects) {
      const raw = Uint8Array.from(atob(obj.bytesBase64), (c) => c.charCodeAt(0));
      const put = await env.MEDIA.put(obj.key, raw, { customMetadata: { sha256: obj.sha256 } });
      etags[obj.key] = put.etag;
    }
    const stmts = body.sqlStatements.map((item) => {
      const params = item.params.map((p) =>
        typeof p === "string" && p.startsWith("__ETAG__:") ? etags[p.slice(9)] : p
      );
      return env.DB.prepare(item.sql).bind(...params);
    });
    await env.DB.batch(stmts);
    return Response.json({ ok: true, etags });
  }
};
`,
  );
  const q = JSON.stringify;
  const mod = (f: string) => join(options.releaseRoot, f);
  const capnp = `using Workerd = import ${q(mod("workerd.capnp"))};
const config :Workerd.Config = (
  extensions = [(modules = [
    (name = "miniflare:shared", esModule = embed ${q(mod("shared.worker.js"))}),
    (name = "miniflare:zod", esModule = embed ${q(mod("zod.worker.js"))})
  ])],
  services = [
    (name = "database-storage", disk = (path = ${q(options.databaseRoot)}, writable = true, allowDotfiles = true)),
    (name = "object-storage", disk = (path = ${q(options.objectsRoot)}, writable = true, allowDotfiles = true)),
    (name = "deny", worker = (modules = [(name = "entry.mjs", esModule = embed ${q(mod("deny.worker.mjs"))})], compatibilityDate = "2026-08-06", compatibilityFlags = ["nodejs_compat"])),
    (name = "d1-backend", worker = (modules = [(name = "entry.mjs", esModule = embed ${q(mod("database.worker.js"))})], compatibilityDate = "2026-08-06", compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers", "experimental"], bindings = [], durableObjectNamespaces = [(className = "D1DatabaseObject", uniqueKey = ${q("database-v1-" + options.durableScope)}, enableSql = true)], durableObjectStorage = (localDisk = "database-storage"), globalOutbound = "deny")),
    (name = "d1-entry", worker = (modules = [(name = "entry.mjs", esModule = embed ${q(mod("object-entry.worker.js"))})], compatibilityDate = "2026-08-06", compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"], bindings = [(name = "MINIFLARE_NAMESPACE", text = ${q("database-" + options.durableScope)}), (name = "MINIFLARE_OBJECT", durableObjectNamespace = (serviceName = "d1-backend", className = "D1DatabaseObject"))], globalOutbound = "deny")),
    (name = "media-backend", worker = (modules = [(name = "entry.mjs", esModule = embed ${q(mod("bucket.worker.js"))})], compatibilityDate = "2026-08-06", compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers", "experimental"], bindings = [(name = "MINIFLARE_BLOBS", service = "object-storage")], durableObjectNamespaces = [(className = "R2BucketObject", uniqueKey = ${q("objects-v1-" + options.durableScope)}, enableSql = true)], durableObjectStorage = (localDisk = "object-storage"), globalOutbound = "deny")),
    (name = "media-entry", worker = (modules = [(name = "entry.mjs", esModule = embed ${q(mod("object-entry.worker.js"))})], compatibilityDate = "2026-08-06", compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"], bindings = [(name = "MINIFLARE_NAMESPACE", text = ${q("objects-" + options.durableScope)}), (name = "MINIFLARE_OBJECT", durableObjectNamespace = (serviceName = "media-backend", className = "R2BucketObject"))], globalOutbound = "deny")),
    (name = "seed", worker = (modules = [(name = "entry.mjs", esModule = embed ${q(seedScriptPath)})], compatibilityDate = "2026-08-06", compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"], bindings = [(name = "DB", wrapped = (moduleName = "cloudflare-internal:d1-api", innerBindings = [(name = "fetcher", service = "d1-entry")])), (name = "MEDIA", r2Bucket = "media-entry")], globalOutbound = "deny"))
  ],
  sockets = [(name = "seed", address = ${q("unix:" + seedSockPath)}, http = (), service = "seed")]
);
`;
  await writeFile(seedCapnpPath, capnp);
  const child = spawn(
    options.workerdBin,
    ["serve", "--experimental", "--import-path", "/", seedCapnpPath],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });
  try {
    const payload = Buffer.from(
      JSON.stringify({
        sqlStatements: options.sqlStatements,
        objects: options.objects,
      }),
    );
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        const reply = await new Promise<{ status: number; body: string }>(
          (resolve, reject) => {
            const req = httpRequest(
              {
                socketPath: seedSockPath,
                path: "/seed",
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "content-length": String(payload.byteLength),
                },
              },
              (res) => {
                let text = "";
                res.on("data", (c) => (text += String(c)));
                res.on("end", () =>
                  resolve({ status: res.statusCode ?? 500, body: text }),
                );
              },
            );
            req.once("error", reject);
            req.end(payload);
          },
        );
        assert.equal(reply.status, 200, `seed failed: ${reply.body} ${stderr}`);
        return;
      } catch (err) {
        if (
          (err as NodeJS.ErrnoException).code === "ENOENT" &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        throw err;
      }
    }
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
  }
}

async function deployWeb2ContractsOnAnvil(
  anvil: Awaited<ReturnType<typeof startLocalAnvil>>,
  workDir: string,
) {
  const { client, rpcUrl } = anvil;
  const walletFor = (account: typeof adminAccount) =>
    createWalletClient({
      chain: web2ChainDef,
      transport: http(rpcUrl),
      account,
    });
  const adminWallet = walletFor(adminAccount);
  const controllerWallet = walletFor(controllerAccount);
  const publisherWallet = walletFor(publisherAccount);
  const registrarWallet = walletFor(registrarAccount);

  const [dirArt, postsArt, learningArt, policyArt, danceArt] =
    await Promise.all([
      loadArtifact("CommunityDirectoryV3"),
      loadArtifact("CommunityPostsV1"),
      loadArtifact("LearningResultsV5"),
      loadArtifact("DanceCapturePolicyV2"),
      loadArtifact("DanceVerdictsV2"),
    ]);

  async function deploy(
    wallet: ReturnType<typeof walletFor>,
    art: { abi: Abi; bytecode: { object: Hex } },
    args: readonly unknown[],
  ) {
    const hash = await wallet.deployContract({
      abi: art.abi,
      bytecode: art.bytecode.object,
      args,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    assert.ok(receipt.contractAddress);
    return {
      address: receipt.contractAddress.toLowerCase() as Address,
      block: receipt.blockNumber,
    };
  }

  const directory = await deploy(adminWallet, dirArt, [adminAccount.address]);
  const dirCodeHash = keccak256((await client.getCode({ address: directory.address }))!);
  assert.equal(dirCodeHash, directoryV3Build.runtimeCodeHash);

  const communityKey = hashText("web2-dance-browser-walkthrough-20261208-key");
  const communityId = directoryInstanceId(WALKTHROUGH_CHAIN_ID, communityKey);
  const installationId = hashText("web2-dance-browser-walkthrough-20261208-inst");

  const learning = await deploy(adminWallet, learningArt, [
    directory.address,
    dirCodeHash,
    communityId,
  ]);
  const posts = await deploy(adminWallet, postsArt, [directory.address]);

  const blockNow = (await client.getBlock({ blockTag: "latest" })).timestamp;
  const configRegHash = await adminWallet.writeContract({
    address: directory.address,
    abi: dirArt.abi,
    functionName: "configureRegistrar",
    args: [registrarAccount.address, blockNow + 86_400n, 10n, 0n],
  });
  assert.equal(
    (await client.waitForTransactionReceipt({ hash: configRegHash })).status,
    "success",
  );

  const pinJson = async (value: unknown) => {
    const bytes = new TextEncoder().encode(canonical(value));
    const pin = await preparePin(bytes, "application/json");
    return { ...pin, bytes, cid: pin.uri.slice("ipfs://".length) };
  };
  const pinAudio = async (bytes: Uint8Array) => {
    const pin = await preparePin(bytes, "audio/mpeg");
    return { ...pin, bytes, cid: pin.uri.slice("ipfs://".length) };
  };

  const recognitionBody = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("web2-dance-walkthrough-recognition-ns"),
    origin: "https://recognition.web2.example",
    signer: operatorSignerAccount.address.toLowerCase(),
    providerBindingSha256: hashText("web2-dance-walkthrough-provider-binding"),
  };
  const configRev1Body = {
    schema: "pirate.community-config/4" as const,
    chainId: WALKTHROUGH_CHAIN_ID,
    directory: directory.address,
    communityKey,
    communityId,
    installationId,
    configurationRevision: 1,
    controller: controllerAccount.address.toLowerCase(),
    publisher: publisherAccount.address.toLowerCase(),
    operatorPayments: "0x0000000000000000000000000000000000000000",
    learningRecords: "0x0000000000000000000000000000000000000000",
    postsContract: posts.address,
    app: { label: "Web2 Launch Community", origin: WALKTHROUGH_ORIGIN },
    feed: { endpoint: `${WALKTHROUGH_ORIGIN}/api/feed`, signingKeyId: "publisher-key-1" },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner: adminAccount.address.toLowerCase(),
      recognition: {
        ...recognitionBody,
        sha256: hashJson(recognitionBody),
      },
    },
    publisherRevocations: [],
  };
  const configRev1Pin = await pinJson(configRev1Body);
  const configRev1 = parseWeb2Configuration(configRev1Body);
  const configBody = {
    ...configRev1Body,
    configurationRevision: 2,
    learningRecords: learning.address,
  };
  const configPin = await pinJson(configBody);
  const config = parseWeb2Configuration(configBody);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: WALKTHROUGH_CHAIN_ID,
    directory: directory.address,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "aef30d0cbcdd8f10dd884ffa988292561c7e8267",
    deploymentBlock: directory.block,
    communityKey,
    communityId,
    installationId,
  });
  const regPlan = prepareWeb2Registration(
    parseWeb2ProfileDocument(directoryProfile),
    configRev1Body,
    configRev1Pin.uri,
    registrarAccount.address.toLowerCase() as Address,
    1n,
  );
  const regTx = await registrarWallet.sendTransaction({
    to: regPlan.profile.directory,
    data: regPlan.data,
    type: "eip1559",
  });
  const regReceipt = await client.waitForTransactionReceipt({ hash: regTx });
  assert.equal(regReceipt.status, "success");

  const rev2Tx = await controllerWallet.writeContract({
    address: directory.address,
    abi: dirArt.abi,
    functionName: "configureHostedCommunity",
    args: [
      communityId,
      1n,
      {
        controller: controllerAccount.address,
        publisher: publisherAccount.address,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: learning.address,
        sha256Digest: configPin.sha256,
        uri: configPin.uri,
      },
      hashText(WALKTHROUGH_ORIGIN),
    ],
  });
  const rev2Receipt = await client.waitForTransactionReceipt({ hash: rev2Tx });
  assert.equal(rev2Receipt.status, "success");

  const capturePolicy = await deploy(adminWallet, policyArt, []);
  const capturePolicyCodeHash = keccak256(
    (await client.getCode({ address: capturePolicy.address }))!,
  );
  const learningCodeHash = keccak256(
    (await client.getCode({ address: learning.address }))!,
  );
  const postsCodeHash = keccak256(
    (await client.getCode({ address: posts.address }))!,
  );

  const consentText = "Private practice and operator review terms.";
  const reviewerDisclosureText =
    "Your verdict is permanent and recorded publicly against the dancer wallet.";
  const rulesDocument = "private-rules-v2";
  const rubricText = "Stay on rhythm for the 7-second interval.";
  const mediaPolicyDocument = canonical(DANCE_PRIVATE_MEDIA_POLICY);
  const documents = {
    rulesSha256: hashText(rulesDocument),
    termsSha256: hashText(consentText),
    rubricSha256: hashText(rubricText),
    mediaPolicySha256: hashText(mediaPolicyDocument),
    consentDisclosureSha256: hashText(reviewerDisclosureText),
    privacySha256: hashText("privacy-policy-v2"),
  };
  const learnerConsentPolicyHash = keccak256(
    stringToHex("pirate.dance-learner-consent-policy/2"),
  );
  const reviewerConsentPolicyHash = keccak256(
    stringToHex("pirate.dance-reviewer-consent-policy/2"),
  );
  const dance = await deploy(adminWallet, danceArt, [
    {
      communityId,
      directory: directory.address,
      directoryRuntimeHash: dirCodeHash,
      consentRegistry: learning.address,
      consentRegistryRuntimeHash: learningCodeHash,
      posts: posts.address,
      postsRuntimeHash: postsCodeHash,
      learnerConsentPolicyHash,
      reviewerConsentPolicyHash,
    },
    documents,
    capturePolicy.address,
    capturePolicyCodeHash,
  ]);
  const danceCodeHash = keccak256((await client.getCode({ address: dance.address }))!);
  const domain: DanceDomain = {
    chainId: BigInt(WALKTHROUGH_CHAIN_ID),
    verifier: dance.address,
    communityId,
  };
  const publicityPolicyHash = dancePolicyHash(documents);

  const nowSec = (await client.getBlock({ blockTag: "latest" })).timestamp;
  const cfgOwnerCmd = danceCommand(
    domain,
    "configureOwner",
    controllerAccount.address,
    hashText("cmd-walkthrough-configure-owner-1"),
    {
      expectedOwnerEpoch: 0n,
      expectedConfigurationRevision: 2n,
      expectedController: controllerAccount.address,
      expectedPublisher: publisherAccount.address,
      expectedConsentRegistry: learning.address,
      ownerWallet: controllerAccount.address,
      validFromSeconds: nowSec,
      expiresAtSeconds: nowSec + 14n * 86_400n,
      policyHash: publicityPolicyHash,
    },
  );
  assert.equal(
    (
      await client.waitForTransactionReceipt({
        hash: await controllerWallet.sendTransaction({
          to: dance.address,
          data: cfgOwnerCmd.data,
        }),
      })
    ).status,
    "success",
  );

  const grantReviewerCmd = danceCommand(
    domain,
    "grantReviewer",
    controllerAccount.address,
    hashText("cmd-walkthrough-grant-reviewer-1"),
    {
      expectedOwnerEpoch: 1n,
      expectedConfigurationRevision: 2n,
      reviewerWallet: reviewerDelegatedAccount.address,
      expectedReviewerEpoch: 0n,
      expiresAtSeconds: nowSec + 10n * 86_400n,
    },
  );
  assert.equal(
    (
      await client.waitForTransactionReceipt({
        hash: await controllerWallet.sendTransaction({
          to: dance.address,
          data: grantReviewerCmd.data,
        }),
      })
    ).status,
    "success",
  );

  for (const [purposeName, policyHash] of [
    ["dance-verdict", learnerConsentPolicyHash],
    ["dance-review-attribution", reviewerConsentPolicyHash],
  ] as const) {
    const tx = await controllerWallet.writeContract({
      address: learning.address,
      abi: learningArt.abi,
      functionName: "configurePurpose",
      args: [
        purposeName,
        0n,
        2n,
        {
          target: dance.address,
          runtimeHash: danceCodeHash,
          policyHash,
          maxGrantDurationSeconds: 30n * 86_400n,
          maxSubmissionDelaySeconds: 900n,
          enabled: true,
        },
      ],
    });
    assert.equal(
      (await client.waitForTransactionReceipt({ hash: tx })).status,
      "success",
    );
  }

  async function grantConsent(
    acct: typeof memberAccount,
    purposeName: string,
    policyHash: Hex,
    nonceLabel: string,
  ) {
    const tSec = (await client.getBlock({ blockTag: "latest" })).timestamp;
    const purposeRes = (await client.readContract({
      address: learning.address,
      abi: learningArt.abi,
      functionName: "purpose",
      args: [keccak256(stringToHex(purposeName))],
    })) as readonly [bigint, unknown];
    const withdrawalEpoch = (await client.readContract({
      address: learning.address,
      abi: learningArt.abi,
      functionName: "withdrawalEpoch",
      args: [acct.address, keccak256(stringToHex(purposeName))],
    })) as bigint;
    const grantStruct = {
      learner: acct.address,
      communityId,
      purpose: purposeName,
      publicationTarget: dance.address,
      publicationTargetRuntimeHash: danceCodeHash,
      permissionRevision: purposeRes[0],
      policyHash,
      withdrawalEpoch,
      nonce: hashText(nonceLabel),
      issuedAt: tSec - 60n,
      validAfter: tSec - 60n,
      expiresAt: tSec + 14n * 86_400n,
      submitBefore: tSec + 600n,
    };
    const grantId = (await client.readContract({
      address: learning.address,
      abi: learningArt.abi,
      functionName: "grantDigest",
      args: [grantStruct],
    })) as Hex;
    const sig = await acct.sign({ hash: grantId });
    const tx = await publisherWallet.writeContract({
      address: learning.address,
      abi: learningArt.abi,
      functionName: "grant",
      args: [grantStruct, sig],
    });
    assert.equal(
      (await client.waitForTransactionReceipt({ hash: tx })).status,
      "success",
    );
  }

  await grantConsent(
    memberAccount,
    "dance-verdict",
    learnerConsentPolicyHash,
    "walkthrough-member-grant-1",
  );
  await grantConsent(
    controllerAccount,
    "dance-review-attribution",
    reviewerConsentPolicyHash,
    "walkthrough-operator-grant-1",
  );
  await anvil.rpc("evm_increaseTime", [5]);
  await anvil.rpc("evm_mine", []);

  const deploymentBlock = (await client.readContract({
    address: dance.address,
    abi: danceVerdictsAbi,
    functionName: "deploymentBlock",
  })) as bigint;
  const sourcePinStruct = {
    directory: directory.address,
    directoryRuntimeHash: dirCodeHash,
    consentRegistry: learning.address,
    consentRegistryRuntimeHash: learningCodeHash,
    posts: posts.address,
    postsRuntimeHash: postsCodeHash,
    executionRule: keccak256(stringToHex("directory-current-publisher/1")),
    learnerConsentPolicyHash,
    reviewerConsentPolicyHash,
    publicityPolicyHash,
    rulesSha256: documents.rulesSha256,
    termsSha256: documents.termsSha256,
    rubricSha256: documents.rubricSha256,
    mediaPolicySha256: documents.mediaPolicySha256,
    deploymentBlock,
    runtimeCodeHash: danceCodeHash,
  };
  const onChainSourceHash = (await client.readContract({
    address: dance.address,
    abi: danceVerdictsAbi,
    functionName: "sourceHash",
  })) as Hex;
  assert.equal(danceSourceHash(domain, sourcePinStruct), onChainSourceHash);

  const publicationSource: DancePublicationSourceV2 = {
    version: 2,
    domain,
    pin: sourcePinStruct,
    sourceHash: onChainSourceHash,
    capturePolicy: capturePolicy.address,
    capturePolicyRuntimeHash: capturePolicyCodeHash,
  };
  const dancePolicy: DancePrivatePolicyV2 = {
    version: "pirate.dance-private-policy/2",
    configurationRevision: 2,
    rulesEpoch: 0,
    mediaEpoch: 0,
    captureTtlMs: 600_000,
    consent: {
      version: "private-review-v2",
      termsHash: documents.termsSha256,
      publicityPolicyHash,
      text: consentText,
      admission: "admitted",
    },
    reviewerConsent: {
      version: "operator-disclosure-v2",
      publicityPolicyHash,
      termsHash: documents.consentDisclosureSha256,
      text: reviewerDisclosureText,
      admission: "admitted",
    },
    rulesDocument,
    rubricText,
    mediaPolicyDocument,
  };

  // Deterministic 48 kHz stereo MP3 (660 Hz continuous sine wave) that passes
  // probeDanceSongAudio, Chromium AudioContext.decodeAudioData, and
  // FFmpegMediaProcessor while remaining spectrally distinct from Chromium's
  // 440 Hz fake-device microphone beep for operator preview audio provenance.
  const canonicalSongAudio = await generateDeterministicCanonicalSongMp3(workDir);
  const audioBytes = canonicalSongAudio.bytes;
  const audioPin = await pinAudio(audioBytes);
  const songPostId = hashText("web2-dance-walkthrough-song-post-1");
  const lyricsManifest = {
    ...firstSongFixture.lyrics,
    chainId: WALKTHROUGH_CHAIN_ID,
    communityId,
    postsContract: posts.address,
    postId: songPostId,
  };
  const lyricsPin = await pinJson(lyricsManifest);
  const authorId = hashJson({
    schema: "pirate.author/1",
    communityId,
    wallet: publisherAccount.address.toLowerCase(),
  });
  const songManifest = {
    schema: "pirate.community-post/4" as const,
    chainId: WALKTHROUGH_CHAIN_ID,
    postsContract: posts.address,
    communityId,
    postId: songPostId,
    authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision: 2,
    publishedAt: Number(nowSec) * 1000,
    title: WALKTHROUGH_SONG_TITLE,
    language: "en",
    rating: "general" as const,
    media: [
      {
        role: "audio" as const,
        uri: audioPin.uri,
        sha256: audioPin.sha256,
        byteLength: audioPin.byteLength,
        mediaType: "audio/mpeg" as const,
      },
      {
        role: "lyrics" as const,
        uri: lyricsPin.uri,
        sha256: lyricsPin.sha256,
        byteLength: lyricsPin.byteLength,
        mediaType: "application/json" as const,
      },
    ],
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish" as const,
      rating: "general" as const,
      coverDisplayed: false,
      evidenceSha256: hashText("walkthrough-song-admission-evidence"),
      automatedContent: "deferred" as const,
      declarationSource: "operator_declared" as const,
    },
    registration: {
      status: "absent" as const,
      reason: "deferred_for_launch" as const,
    },
    terms: { revision: 1, allowsDerivatives: true },
    recognition: {
      namespace: recognitionBody.namespace,
      profileSha256: hashJson(recognitionBody),
      intentSha256: hashText("intent_walkthrough_1"),
      reservationId: hashText("reservation_walkthrough_1"),
      recordingId: hashText("walkthrough-song-recording"),
    },
  };
  const songPin = await pinJson(songManifest);
  assert.equal(
    (
      await client.waitForTransactionReceipt({
        hash: await publisherWallet.writeContract({
          address: posts.address,
          abi: postsArt.abi,
          functionName: "publishRevision",
          args: [
            communityId,
            songPostId,
            0n,
            2n,
            authorId,
            0,
            songPin.sha256,
            songPin.uri,
          ],
        }),
      })
    ).status,
    "success",
  );
  await anvil.rpc("evm_mine", []);
  await anvil.rpc("evm_mine", []);

  const ipfsDocs = new Map<string, Uint8Array>([
    [configRev1Pin.cid, configRev1Pin.bytes],
    [configPin.cid, configPin.bytes],
    [audioPin.cid, audioPin.bytes],
    [lyricsPin.cid, lyricsPin.bytes],
    [songPin.cid, songPin.bytes],
  ]);

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    name: "Web2 Launch Community",
    origin: WALKTHROUGH_ORIGIN,
    planId: hashText("web2-dance-walkthrough-plan-1").slice(2),
    directoryProfile,
    postingPeriod: "2026-12",
    rpcUrl: "https://rpc.test",
    ipfsGateways: ["https://ipfs.test"],
    managedOrigin: "https://managed.local.test",
    posts: {
      address: posts.address,
      runtimeCodeHash: postsCodeHash,
      deploymentBlock: String(posts.block),
    },
    freshness: { maxSafeBlockAgeSeconds: "3600" },
  };
  const songKey = songKeyOf({
    chainId: WALKTHROUGH_CHAIN_ID,
    posts: posts.address,
    communityId,
    postId: songPostId,
  });

  return {
    communityId,
    installationId,
    learning,
    dance,
    configRev1,
    configRev1Pin,
    config,
    deployment,
    ipfsDocs,
    songPostId,
    songKey,
    audio: {
      bytes: audioBytes,
      durationMs: canonicalSongAudio.durationMs,
      samples: canonicalSongAudio.samples,
      sha256: audioPin.sha256,
    },
    publicationSource,
    dancePolicy,
    regTx,
    regReceipt,
    rev2Receipt,
    async grantDanceVerdictConsent(
      acct: typeof memberAccount,
      nonceLabel: string,
    ) {
      await grantConsent(
        acct,
        "dance-verdict",
        learnerConsentPolicyHash,
        nonceLabel,
      );
      await anvil.rpc("evm_mine", []);
    },
  };
}

export async function startPackagedDanceCommunity(options: {
  recordHttpSetupStep?: (step: {
    step: string;
    detail: string;
    facts: Record<string, unknown>;
  }) => void;
} = {}): Promise<PackagedDanceCommunity> {
  const cleanups: Array<() => Promise<void> | void> = [];
  const disposeAll = async () => {
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  try {
    const webAssetsDir = await realpath(rootPath("apps/web/dist/live"));
    await stat(join(webAssetsDir, "index.html"));

    const workDir = await mkdtemp(join(tmpdir(), "pw2d-"));
    cleanups.push(async () => {
      await restoreWritableDir(workDir);
      await rm(workDir, { recursive: true, force: true });
    });

    const anvil = await startLocalAnvil();
    cleanups.push(() => anvil.stop());

    const fakeDeviceDir = join(workDir, "fake-device");
    await mkdir(fakeDeviceDir, { mode: 0o700 });
    const fakeCameraY4mPath = join(fakeDeviceDir, "portrait-camera.y4m");
    const fakeMicWavPath = join(fakeDeviceDir, "mic-440hz.wav");
    await Promise.all([
      execFileAsync("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=360x640:rate=30:duration=12",
        "-pix_fmt",
        "yuv420p",
        fakeCameraY4mPath,
      ]),
      execFileAsync("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${FAKE_MIC_BEEP_HZ}:sample_rate=48000:duration=12`,
        "-ac",
        "1",
        "-ar",
        "48000",
        fakeMicWavPath,
      ]),
    ]);

    const tlsDir = join(workDir, "tls");
    await mkdir(tlsDir, { mode: 0o700 });
    const tls = await generateSelfSignedTls(tlsDir, new URL(WALKTHROUGH_ORIGIN).hostname);
    const chain = await deployWeb2ContractsOnAnvil(anvil, workDir);
    const web2Schema = await sourceWeb2SchemaPlan();
    const canonicalSourceRoot = await realpath(rootPath("."));

    const rewardTokenAddress = ("0x" + "71".repeat(20)) as Address;
    const rewardPayoutWallet = ("0x" + "72".repeat(20)) as Address;
    const rewardTicketWallet = ("0x" + "73".repeat(20)) as Address;
    const memberSeededBalanceAtomic = "2500000"; // $2.50 test USDm
    const rewardsExternal = await createSimulatedRewardExternals({
      token: rewardTokenAddress,
      decimals: 6,
      payoutWallet: rewardPayoutWallet,
      ticketWallet: rewardTicketWallet,
    });
    rewardsExternal.balances.set(rewardTicketWallet.toLowerCase(), 10_000_000n);
    rewardsExternal.balances.set(
      memberAccount.address.toLowerCase(),
      BigInt(memberSeededBalanceAtomic),
    );
    const rewardProfileConfig: RewardsProfile = {
      schema: "pirate.manual-rewards/1",
      programId: hashText("web2-dance-walkthrough-rewards-program-1"),
      mode: "simulated",
      chainId: WALKTHROUGH_CHAIN_ID,
      token: rewardTokenAddress.toLowerCase(),
      decimals: 6,
      operatorWallet: controllerAccount.address.toLowerCase(),
      payoutWallet: rewardPayoutWallet.toLowerCase(),
      ticketWallet: rewardTicketWallet.toLowerCase(),
      veryAppId: "offline-dance-walkthrough-very",
      rpcUrl: "https://reward-chain.test/rpc",
      resultSourceHash: hashText("web2-dance-walkthrough-rewards-source-1"),
    };

    const renderedReceipts: RenderedUploadReceipt[] = [];
    const renderScratchDir = join(workDir, "render-scratch");
    await mkdir(renderScratchDir, { mode: 0o700 });
    const { peer: fixturePeer, cleanup: cleanupPeer } = await ensureRfc1918Peer();
    cleanups.push(cleanupPeer);
    const externalFixtures = await startLocalExternalFixtures({
      peer: fixturePeer,
      rpcUpstreamUrl: anvil.rpcUrl,
      ipfsDocs: chain.ipfsDocs,
      rewardsExternal,
      canonicalSong: {
        communityId: chain.communityId,
        songKey: chain.songKey,
        songRevision: 1,
        title: WALKTHROUGH_SONG_TITLE,
        audioSha256: chain.audio.sha256.slice(2).toLowerCase(),
        durationSamples: chain.audio.samples,
        bytes: chain.audio.bytes,
      },
      renderScratchDir,
      onRenderedUpload: (receipt) => renderedReceipts.push(receipt),
    });
    cleanups.push(() => externalFixtures.close());

    const wizardStateDir = join(workDir, "wizard-state");
    const wizardDistDir = join(workDir, "wizard-dist");
    for (const sub of [
      "speech-op",
      "speech-keys",
      "speech-agent",
      "speech-cohort",
      "wizard-state",
      "wizard-dist",
    ]) {
      await mkdir(join(workDir, sub), { mode: 0o700 });
    }
    await writeFile(join(wizardDistDir, "index.html"), "<!doctype html><html></html>");
    const speechFrame = await processIdentity(process.pid);
    assert.ok(speechFrame);
    const lease = await acquireOperation(
      join(workDir, "speech-op"),
      "dance-browser-walkthrough",
      chain.installationId,
      { purpose: "dance-browser-walkthrough" },
      speechFrame.pidNamespace,
    );
    cleanups.push(() => lease.release());

    const speechIssuerPair = generateKeyPairSync("ed25519");
    await writeFile(
      join(workDir, "speech-keys", "issuer.der"),
      speechIssuerPair.privateKey.export({ format: "der", type: "pkcs8" }),
      { mode: 0o600 },
    );
    await writeFile(join(workDir, "speech-keys", "master"), randomBytes(32), {
      mode: 0o600,
    });
    const speechAuthKey = randomBytes(32);
    const keyAgent = await startManagedKeyAgent({
      socket: join(workDir, "speech-agent", "key.sock"),
      directory: join(workDir, "speech-agent"),
      installationId: chain.installationId,
      authenticationKey: speechAuthKey,
      lease,
      keys: [
        {
          ref: "speech-master-key",
          generation: 1,
          path: join(workDir, "speech-keys", "master"),
          bytes: 32,
        },
      ],
      signingKeyFile: join(workDir, "speech-keys", "issuer.der"),
      trust: {
        keyId: "speech-vault-issuer",
        spki: speechIssuerPair.publicKey
          .export({ format: "der", type: "spki" })
          .toString("base64"),
      },
      permittedProfileDigests: new Set(),
      capturedRoots: [join(workDir, "speech-cohort")],
    });
    cleanups.push(() => keyAgent.close());
    const keyClient = await createManagedKeyClient({
      socket: join(workDir, "speech-agent", "key.sock"),
      installationId: chain.installationId,
      authenticationKey: speechAuthKey,
      lease,
    });
    cleanups.push(() => keyClient.dispose());

    const fakeElevenLabsHttp = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (request.headers.get("xi-api-key") !== SIM_API_KEY) {
        return new Response(JSON.stringify({ detail: "invalid_api_key" }), { status: 401 });
      }
      if (request.method === "GET" && url.pathname === "/v1/user") {
        return Response.json({ subscription: { tier: "offline-fixture" } });
      }
      return new Response("not_found", { status: 404 });
    };
    const speechVault = await openCommunitySpeechVault({
      stateRoot: wizardStateDir,
      lease,
      channel: keyClient,
      keyRef: "speech-master-key",
      keyGeneration: 1,
      installationId: chain.installationId,
      send: fakeElevenLabsHttp,
    });
    try {
      const saved = await speechVault.checkAndSave({
        requestId: hashText("walkthrough-speech-save-1").slice(2),
        apiKey: SIM_API_KEY,
        baseGeneration: null,
      });
      assert.equal(saved.state, "saved");
    } finally {
      speechVault.dispose();
    }

    const nativeSandbox = join(workDir, "n");
    const runParent =
      process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
        ? process.env.PIRATE_TEST_RUN_PARENT
        : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
          ? process.env.XDG_RUNTIME_DIR
          : `/run/user/${process.getuid!()}`;
    const privateRuntimeDirectory = await mkdtemp(join(runParent, "pw2-dance-ui-"));
    await chmod(privateRuntimeDirectory, 0o700);
    cleanups.push(() => rm(privateRuntimeDirectory, { recursive: true, force: true }));

    const secretsDir = join(nativeSandbox, "secrets");
    const planDir = join(nativeSandbox, "p");
    const maintenanceDir = join(nativeSandbox, "maintenance");
    const stateBase = join(nativeSandbox, "state");
    const rawOutputDir = join(nativeSandbox, "raw");
    // verifyInstalledArtifacts refuses any releaseRoot that has an ancestor
    // containing `.git` or `node_modules` (e.g. when TMPDIR sits under a shared
    // workspace parent that also holds a node_modules directory). Place the
    // read-only immutable release tree under tmpfs (`runParent`) in that case
    // so heavy writable state stays on TMPDIR without writing to internal disk.
    let releaseRoot = join(nativeSandbox, "release");
    if (await hasAmbientCheckoutOrDepsAncestor(workDir)) {
      const releaseParent = await mkdtemp(join(runParent, "pw2-dance-rel-"));
      await chmod(releaseParent, 0o700);
      cleanups.push(async () => {
        await restoreWritableDir(releaseParent);
        await rm(releaseParent, { recursive: true, force: true });
      });
      releaseRoot = join(releaseParent, "release");
    }
    for (const dir of [
      nativeSandbox,
      secretsDir,
      planDir,
      maintenanceDir,
      stateBase,
      rawOutputDir,
      join(stateBase, "database"),
      join(stateBase, "objects"),
      join(stateBase, "jobs"),
      join(stateBase, "scheduler"),
      join(stateBase, "readiness"),
      join(stateBase, "operator"),
      join(stateBase, "dance-renderer"),
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }

    const karaokeSignerKeyFile = join(secretsDir, "karaoke-signer.key");
    const operatorKeyFile = join(secretsDir, "operator-signer.key");
    const dancePublisherKeyFile = join(secretsDir, "dance-publisher.key");
    const readbackKeyFile = join(planDir, "readback.key");
    const probePlanFile = join(planDir, "probe-plan.json");
    const admissionFile = join(planDir, "web2-host-admission.json");
    await writeFile(karaokeSignerKeyFile, communityKaraokeSignerKey, { mode: 0o600 });
    await writeFile(operatorKeyFile, operatorSignerKey, { mode: 0o600 });
    await writeFile(dancePublisherKeyFile, publisherKey, { mode: 0o600 });
    await writeFile(readbackKeyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    await writeFile(
      probePlanFile,
      JSON.stringify({ schema: "pirate.handler-readback-probe/1", paths: [] }) + "\n",
      { mode: 0o600 },
    );

    const privatePracticeFlags = {
      study: true,
      karaoke: true,
      dance: true,
      rewards: true,
    };
    const combinedMigrations = await splitNumberedMigrations(
      web2PrivatePracticeMigrations(privatePracticeFlags),
    );
    const shaFile = async (filePath: string) =>
      createHash("sha256").update(await readFile(filePath)).digest("hex");
    const pins = JSON.parse(
      await readFile(join(canonicalSourceRoot, "deploy/linux/backend-pins.json"), "utf8"),
    ) as {
      modules: Record<string, { path: string; sha256: string }>;
      backendLicenseSha256: string;
      workerdLicenseSha256: string;
    };
    const repoReq = createRequire(join(canonicalSourceRoot, "package.json"));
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
    const tsxPkgPath = join(nativeSandbox, "tsx-package.json");
    const tsxLoaderPath = join(nativeSandbox, "tsx-loader.mjs");
    const stubBackendPath = join(nativeSandbox, "backend.ts");
    await writeFile(tsxPkgPath, JSON.stringify({ name: "tsx", version: "4.20.6" }) + "\n");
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
          const source = await realpath(join(canonicalSourceRoot, rel));
          return { source, output: `source/${rel}`, sha256: await shaFile(source) };
        }),
      )),
      { source: stubBackendPath, output: "source/backend.ts", sha256: await shaFile(stubBackendPath) },
    ];

    const builtComplete = await buildCompleteLinuxArtifacts({
      profile: "web2-first-song/1",
      privatePractice: privatePracticeFlags,
      sourceRoot: canonicalSourceRoot,
      assetDirectory: webAssetsDir,
      output: releaseRoot,
      rawOutputDirectory: rawOutputDir,
      lease,
      migrations: web2PrivatePracticeMigrations(privatePracticeFlags),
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
        TMPDIR: tmpdir(),
      },
      backendModules,
      toolchainModules: [
        { source: tsxPkgPath, output: "toolchain/node_modules/tsx/package.json", sha256: await shaFile(tsxPkgPath) },
        { source: tsxLoaderPath, output: "toolchain/node_modules/tsx/dist/loader.mjs", sha256: await shaFile(tsxLoaderPath) },
      ],
      wizardFiles: [
        { source: join(wizardDistDir, "index.html"), path: "index.html", sha256: await shaFile(join(wizardDistDir, "index.html")) },
      ],
      actorModules: [],
      migrationPlan: combinedMigrations,
      web2Schema,
      native: { path: workerdPath, sha256: await shaFile(workerdPath) },
      schema: { path: workerdSchemaPath, sha256: await shaFile(workerdSchemaPath) },
      licenses: [
        { path: join(canonicalSourceRoot, "deploy/linux/UPSTREAM-LICENSE-MIT"), output: "licenses/UPSTREAM-LICENSE-MIT", sha256: pins.backendLicenseSha256 },
        { path: join(canonicalSourceRoot, "deploy/linux/WORKERD-LICENSE"), output: "licenses/WORKERD-LICENSE", sha256: pins.workerdLicenseSha256 },
      ],
      nativeModules,
    });

    const durableScope = "a".repeat(64);
    const httpsPort = await pickFreePort();
    const { publicKey: releasePub, privateKey: releasePriv } =
      generateKeyPairSync("ed25519");
    const releaseTrust = {
      keyId: createHash("sha256")
        .update(releasePub.export({ format: "der", type: "spki" }))
        .digest("hex"),
      spki: releasePub.export({ format: "der", type: "spki" }).toString("base64"),
    };
    const releasePkcs8 = releasePriv.export({ format: "der", type: "pkcs8" });

    const bootstrapBody: Web2BootstrapRelease = {
      schema: "pirate.linux-web2-bootstrap-release/1",
      sourceHead: "a".repeat(40),
      sourceTree: "b".repeat(40),
      root: releaseRoot,
      sourceRoot: join(releaseRoot, "source"),
      execution: builtComplete.execution,
      files: builtComplete.files,
      sourceHashes: builtComplete.sourceHashes,
      artifactDigest: "0x" + canonicalDigest(builtComplete.files),
      sourceDigest: "0x" + canonicalDigest(builtComplete.sourceHashes),
      imageId: "sha256:" + "c".repeat(64),
    };
    const signedBootstrap = signRecord(bootstrapBody, releaseTrust, releasePkcs8);

    const nowSecForPolicy = Math.floor(Date.now() / 1000);
    const danceSource = {
      schema: "pirate.dance-canonical-source/2" as const,
      domain: {
        chainId: chain.publicationSource.domain.chainId.toString(),
        verifier: chain.publicationSource.domain.verifier,
        communityId: chain.publicationSource.domain.communityId,
      },
      pin: {
        ...chain.publicationSource.pin,
        deploymentBlock: chain.publicationSource.pin.deploymentBlock.toString(),
      },
      sourceHash: chain.publicationSource.sourceHash,
      capturePolicy: chain.publicationSource.capturePolicy,
      capturePolicyRuntimeHash: chain.publicationSource.capturePolicyRuntimeHash,
    };
    const privatePracticePolicy: Web2PrivatePracticePolicySelection = {
      schema: "pirate.web2-private-practice-policy/1",
      learning: {
        study: true,
        karaoke: true,
        contract: chain.learning.address,
        releaseHash: digest({ release: "web2-dance-browser-walkthrough-20261208" }),
        speechAdmission: {
          keyGeneration: "gen-1",
          dailyUnits: 50,
          websiteStudyReservedUnits: 10,
          telegramTrialUnits: 0,
        },
        speechBudget: { service: "operator", className: "SpeechBudget" },
        karaokeOperator: {
          service: "operator",
          stateRoot: join(stateBase, "operator"),
          address: operatorSignerAccount.address.toLowerCase() as Address,
          issuerAddress: communityKaraokeSignerAccount.address.toLowerCase() as Address,
          origin: WALKTHROUGH_ORIGIN,
          communityAddress: controllerAccount.address.toLowerCase() as Address,
          paymentChainId: WALKTHROUGH_CHAIN_ID,
          signatureChainId: WALKTHROUGH_CHAIN_ID,
          paymentToken: "0x0000000000000000000000000000000000000001" as Address,
          paymentsContract: "0x0000000000000000000000000000000000000000" as Address,
          rpcUrl: "https://rpc.test",
          signerKeyFile: karaokeSignerKeyFile,
          operatorKeyFile,
          quoteValidFrom: nowSecForPolicy - 3600,
          quoteValidUntil: nowSecForPolicy + 10_000_000,
          cutoff: nowSecForPolicy + 10_000_000,
          realtimeSpeechUrl: "wss://speech.test/v1/speech-to-text/realtime",
        },
      },
      dance: {
        policy: chain.dancePolicy,
        source: danceSource,
        rendererService: "dance-renderer",
        rendererStateRoot: join(stateBase, "dance-renderer"),
        rendererUpstreamUrl: "https://renderer.test/render",
        publisherKeyFile: dancePublisherKeyFile,
      },
      rewards: {
        profile: rewardProfileConfig,
        simulatedPrizeUsdcAtomic: "10000000",
        simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
        simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
      },
    };

    const daemonId = "offline-native-daemon";
    const dockerConfigDir = join(nativeSandbox, "docker-config");
    const resourcesDir = join(nativeSandbox, "resources");
    await mkdir(dockerConfigDir, { recursive: true, mode: 0o700 });
    await mkdir(resourcesDir, { recursive: true, mode: 0o700 });
    const dockerSocketPath = join(privateRuntimeDirectory, "docker-fixture.sock");
    const dockerSocketServer = createNetServer();
    await new Promise<void>((resolve, reject) => {
      dockerSocketServer.once("error", reject);
      dockerSocketServer.listen(dockerSocketPath, () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          dockerSocketServer.close(() => resolve());
        }),
    );
    const fakeDockerPath = join(nativeSandbox, "fake-docker.mjs");
    await writeFile(
      fakeDockerPath,
      `#!${process.execPath}
import { hostname } from "node:os";
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: ${JSON.stringify(daemonId)},
    Name: hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-fixture",
    KernelVersion: "6.8.0-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  process.stdout.write("");
} else {
  process.stderr.write("unsupported fake docker command\\n");
  process.exit(1);
}
`,
      { mode: 0o700 },
    );
    const fakeDockerResolved = await realpath(fakeDockerPath);
    const fakeDockerSha256 = await shaFile(fakeDockerResolved);
    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId: chain.installationId,
      stateRoot: stateBase,
    });
    const dummyDigest = "e".repeat(64);
    const bindingPolicyBody: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrapBody.artifactDigest,
      bootstrapSourceDigest: bootstrapBody.sourceDigest,
      installationId: chain.installationId,
      generation: 1,
      issuedAt: Date.now() - 60_000,
      expiresAt: Date.now() + 86_400_000,
      origin: WALKTHROUGH_ORIGIN,
      hostFingerprint,
      graph: {
        installationId: chain.installationId,
        durableScope,
        releaseRoot,
        schemaPath: join(releaseRoot, "workerd.capnp"),
        stateRoots: {
          configuration: planDir,
          database: join(stateBase, "database"),
          objects: join(stateBase, "objects"),
          jobs: join(stateBase, "jobs"),
          scheduler: join(stateBase, "scheduler"),
          readiness: join(stateBase, "readiness"),
        },
        socket: join(privateRuntimeDirectory, "control.sock"),
        applicationBindings: [],
        actors: [],
        requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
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
        allowedOrigins: [
          WALKTHROUGH_ORIGIN,
          "https://rpc.test",
          "https://ipfs.test",
          "https://speech.test",
          "https://renderer.test",
          "https://reward-chain.test",
          "https://very-bridge.test",
          "https://very-verify.test",
        ],
        secretBindings: [
          { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: dancePublisherKeyFile },
        ],
        listenAddress: `127.0.0.1:${httpsPort}`,
        tls: { keyFile: tls.keyPath, certificateFile: tls.certPath },
        migrationPlanFile: join(releaseRoot, "migration-plan.json"),
        probePlanFile,
        readbackKeyFile,
        fixtureTransport: {
          schema: "pirate.linux-local-fixture-transport/1",
          peer: fixturePeer,
          routes: externalFixtures.routes,
        },
      },
      privatePractice: privatePracticePolicy,
      target: {
        installationId: chain.installationId,
        daemonId,
        docker: fakeDockerResolved,
        dockerSha256: fakeDockerSha256,
        socket: await realpath(dockerSocketPath),
        dockerConfig: dockerConfigDir,
        stateRoot: stateBase,
        maintenanceDirectory: maintenanceDir,
        resourceDirectory: resourcesDir,
        outputDirectory: rawOutputDir,
        cwd: nativeSandbox,
        environment: { HOME: process.env.HOME },
        hostWriters: [],
        allowedReadOnlyRoots: [releaseRoot],
        allowedWritableRoots: [stateBase, planDir],
        containers: [
          {
            key: "community",
            name: "pirate-web2-community",
            imageId: bootstrapBody.imageId,
            configurationDigest: dummyDigest,
            ingress: true,
            user: "1000:1000",
            argv: [process.execPath, join(releaseRoot, "full-launch.mjs"), join(planDir, "web2-launch.json")],
            roles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
            network: "pirate-offline",
            mounts: [
              { source: releaseRoot, target: "/opt/pirate/release", readOnly: true },
              { source: stateBase, target: "/var/lib/pirate", readOnly: false },
            ],
            ports: [{ ip: "127.0.0.1", host: httpsPort, container: httpsPort }],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin: WALKTHROUGH_ORIGIN,
        upstream: `https://127.0.0.1:${httpsPort}`,
        upstreamServerName: new URL(WALKTHROUGH_ORIGIN).hostname,
        upstreamCaFile: tls.certPath,
        upstreamCaSha256: await shaFile(tls.certPath),
        executable: "/usr/bin/caddy",
        executableSha256: dummyDigest,
        configurationFile: join(nativeSandbox, "Caddyfile"),
        dataDirectory: join(nativeSandbox, "caddy"),
        httpPort: 80,
        httpsPort: 443,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: admissionFile,
      bindingDirectory: planDir,
      nativeRuntimeDirectory: privateRuntimeDirectory,
    };
    const signedBindingPolicy = signRecord(bindingPolicyBody, releaseTrust, releasePkcs8);

    const {
      communityId: _cid,
      communityKey: _ckey,
      installationId: _iid,
      ...directoryDeployment
    } = chain.deployment.directoryProfile;
    const fixtureFetch: typeof fetch = (input, init) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      const route = externalFixtures.routes.find((r) => r.origin === u.origin);
      assert.ok(route, `unexpected fixture fetch origin: ${u.origin}`);
      return fetch(new Request(route.upstream + u.pathname + u.search, req), {
        redirect: "manual",
      });
    };
    const binderChainClient = createPublicClient({
      chain: web2ChainDef,
      transport: http(chain.deployment.rpcUrl, { retryCount: 0, fetchFn: fixtureFetch }),
      cacheTime: 0,
    });
    const binder = await createWeb2RuntimeBinder(
      {
        bootstrap: signedBootstrap,
        trust: releaseTrust,
        policy: signedBindingPolicy,
        lease,
        chain: {
          client: binderChainClient,
          send: communityIpfsTransport(chain.deployment, fixtureFetch),
          now: () => BigInt(Math.floor(Date.now() / 1000)),
          maxSafeBlockAgeSeconds: 3600n,
          deployment: directoryDeployment,
          registrar: registrarAccount.address.toLowerCase() as Address,
          registrarRevision: 1n,
        },
        now: () => Date.now(),
        signRelease: async (body) => signRecord(body, releaseTrust, releasePkcs8),
        signApplicationRelease: async (body) => signRecord(body, releaseTrust, releasePkcs8),
        signAdmission: async (body) => signRecord(body, releaseTrust, releasePkcs8),
        signProfile: async (body) => signRecord(body, releaseTrust, releasePkcs8),
      },
      wizardStateDir,
    );

    const enrollmentId = hashText("web2-dance-walkthrough-enrollment-1");
    const boundDraft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: chain.deployment.name,
      origin: chain.deployment.origin,
      deployment: chain.deployment,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId,
        communityId: chain.deployment.directoryProfile.communityId,
        installationId: chain.deployment.directoryProfile.installationId,
        profile: chain.deployment.directoryProfile,
        configurationUri: chain.configRev1Pin.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: chain.regTx,
            receipt: {
              blockNumber: chain.regReceipt.blockNumber.toString(),
              status: "success",
            },
          },
        ],
      },
      configuration: chain.configRev1,
    });
    const boundHost = await binder.bind(boundDraft);
    const boundGraph = boundHost.release.body.graph;
    const databaseRoot = boundGraph.stateRoots.database!;
    const objectsRoot = boundGraph.stateRoots.objects!;

    const installPlanBody: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId: "web2-" + enrollmentId.slice(2),
      installationId: chain.installationId,
      durableScope,
      generation: bindingPolicyBody.generation,
      draft: boundDraft,
      releaseArtifactDigest: boundHost.release.body.artifactDigest,
      releaseSourceDigest: boundHost.release.body.sourceDigest,
      targetDigest: web2TargetDigest(
        bindingPolicyBody.target,
        bindingPolicyBody.ingress,
        bindingPolicyBody.nativeRuntimeDirectory,
      ),
      hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash: chain.regTx,
        registrationBlock: chain.regReceipt.blockNumber.toString(),
        registrationBlockHash: chain.regReceipt.blockHash,
        safeBlock: chain.rev2Receipt.blockNumber.toString(),
        safeBlockHash: chain.rev2Receipt.blockHash,
        observedAt: String(Math.floor(Date.now() / 1000)),
        configurationRevision: chain.config.configurationRevision,
        configurationSha256: canonicalDigest(chain.config),
      },
      registrationAuthority: {
        registrar: registrarAccount.address.toLowerCase() as Address,
        registrarRevision: "1",
        maxSafeBlockAgeSeconds: "3600",
      },
    };
    await writeFile(
      join(planDir, "web2-original.json"),
      JSON.stringify(signRecord(installPlanBody, releaseTrust, releasePkcs8)) + "\n",
      { mode: 0o600 },
    );
    const launchConfig: Web2LaunchConfiguration = {
      schema: "pirate.linux-web2-launch/1",
      release: boundHost.release,
      applicationRelease: signRecord(
        web2ApplicationReleaseBody(boundHost.release.body),
        releaseTrust,
        releasePkcs8,
      ),
      trust: releaseTrust,
      currentAdmissionFile: admissionFile,
      minimumGeneration: bindingPolicyBody.generation,
      privateRuntimeDirectory,
      maintenanceDirectory: maintenanceDir,
    };
    const launchConfigPath = join(planDir, "web2-launch.json");
    await writeFile(launchConfigPath, JSON.stringify(launchConfig) + "\n", {
      mode: 0o600,
    });

    const bootInstalledRuntime = async (
      policyRecord = signedBindingPolicy,
      configPath = launchConfigPath,
    ) => {
      const speech = await openInstalledCommunitySpeech(
        wizardStateDir,
        { policy: policyRecord, trust: releaseTrust, lease },
        { channel: keyClient, keyRef: "speech-master-key", keyGeneration: 1, send: fakeElevenLabsHttp },
      );
      const launchChild = spawn(
        process.execPath,
        [join(releaseRoot, "full-launch.mjs"), configPath],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let launchLogs = "";
      launchChild.stdout.on("data", (d) => {
        launchLogs += String(d);
      });
      launchChild.stderr.on("data", (d) => {
        launchLogs += String(d);
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          launchChild.once("exit", (code, signal) => resolve({ code, signal }));
        },
      );
      let closed = false;
      const closeRuntime = async () => {
        if (closed) return;
        closed = true;
        try {
          if (launchChild.exitCode === null && launchChild.signalCode === null) {
            launchChild.kill("SIGTERM");
            const res = await Promise.race([
              exited,
              new Promise<null>((r) => setTimeout(() => r(null), 15_000)),
            ]);
            if (!res) {
              launchChild.kill("SIGKILL");
              await exited;
              throw new Error(`full-launch.mjs did not exit on SIGTERM:\n${launchLogs}`);
            }
          }
        } finally {
          await speech.close();
          speech.vault.dispose();
        }
      };

      const readyDeadline = Date.now() + 30_000;
      let ready = false;
      while (Date.now() < readyDeadline) {
        if (launchChild.exitCode !== null) {
          await speech.close();
          speech.vault.dispose();
          throw new Error(
            `full-launch.mjs exited prematurely (${launchChild.exitCode}):\n${launchLogs}`,
          );
        }
        try {
          const probe = await callHttpsListener(
            httpsPort,
            WALKTHROUGH_ORIGIN,
            tls.certPem,
            "/api/capabilities",
          );
          if (probe.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // Wait for listener.
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!ready) {
        await closeRuntime();
        throw new Error(`workerd HTTPS listener never became ready:\n${launchLogs}`);
      }
      return {
        call: (path: string, init?: RequestInit) =>
          callHttpsListener(httpsPort, WALKTHROUGH_ORIGIN, tls.certPem, path, init),
        close: closeRuntime,
      };
    };

    // Boot 1: initialize schema from zero state, then stop to seed published song stems.
    let rt = await bootInstalledRuntime();
    await rt.close();

    const vocalKey = `stems/${chain.songPostId}/vocals.mp3`;
    const instKey = `stems/${chain.songPostId}/instrumental.mp3`;
    const authorAcctId = publicId();
    const songAuthorId = hashJson({
      schema: "pirate.author/1",
      communityId: chain.communityId,
      wallet: publisherAccount.address.toLowerCase(),
    });
    const seedTmpDir = await mkdtemp(join(tmpdir(), "pw2-dance-seed-"));
    cleanups.push(() => rm(seedTmpDir, { recursive: true, force: true }));
    const audioBase64 = Buffer.from(chain.audio.bytes).toString("base64");
    await seedPublishedSongInWorkerdRoots({
      workerdBin: workerdPath,
      releaseRoot,
      durableScope,
      databaseRoot,
      objectsRoot,
      tempDir: seedTmpDir,
      objects: [
        { key: vocalKey, bytesBase64: audioBase64, sha256: chain.audio.sha256 },
        { key: instKey, bytesBase64: audioBase64, sha256: chain.audio.sha256 },
      ],
      sqlStatements: [
        {
          sql: "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
          params: [authorAcctId, songAuthorId, 1],
        },
        {
          sql: `INSERT INTO media_submissions(
                 submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
                 metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
                 object_key,upload_state,created_at,sealed_at
               ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          params: [
            "sub_walkthrough_1",
            authorAcctId,
            songAuthorId,
            chain.songPostId,
            "idem_walkthrough_1",
            hashText("req_walkthrough_1"),
            "{}",
            publisherAccount.address.toLowerCase(),
            "{}",
            chain.audio.sha256,
            chain.audio.bytes.byteLength,
            vocalKey,
            "sealed",
            1,
            1,
          ],
        },
        {
          sql: `INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at)
               VALUES(?,?,?,?,?,?,?,?,?,?)`,
          params: [
            "sub_walkthrough_1",
            "vocals",
            chain.audio.sha256,
            chain.audio.bytes.byteLength,
            "sealed",
            vocalKey,
            `__ETAG__:${vocalKey}`,
            chain.audio.durationMs,
            1,
            1,
          ],
        },
        {
          sql: `INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at)
               VALUES(?,?,?,?,?,?,?,?,?,?)`,
          params: [
            "sub_walkthrough_1",
            "instrumental",
            chain.audio.sha256,
            chain.audio.bytes.byteLength,
            "sealed",
            instKey,
            `__ETAG__:${instKey}`,
            chain.audio.durationMs,
            1,
            1,
          ],
        },
        {
          sql: `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?)`,
          params: [
            "job_walkthrough_1",
            "sub_walkthrough_1",
            hashText("job_walkthrough_1"),
            JSON.stringify({
              communityId: chain.communityId,
              policy: { version: CATALOG_OWNER_POLICY_VERSION },
            }),
            "published",
            1,
            1,
            1,
          ],
        },
        {
          sql: `INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json)
               VALUES(?,?,?,?,?,?)`,
          params: [
            "job_walkthrough_1",
            JSON.stringify({ communityId: chain.communityId }),
            hashText("intent_walkthrough_1"),
            hashText("reservation_walkthrough_1"),
            "complete",
            "{}",
          ],
        },
      ],
    });

    // Boot 2: serve real packaged app + APIs over TLS.
    rt = await bootInstalledRuntime();
    cleanups.push(() => rt.close());

    const readSqliteRow = async <T,>(
      sql: string,
      params: Array<string | number | null>,
    ): Promise<T | undefined> => {
      const file = await findSqliteFile(databaseRoot);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(sql).get(...params) as T | undefined;
      } finally {
        db.close();
      }
    };

    const signInViaHttp = async (
      role: "member" | "operator",
      acct: typeof memberAccount,
    ): Promise<SignedInSession> => {
      const chRes = await rt.call("/api/auth/challenge", {
        method: "POST",
        headers: { origin: WALKTHROUGH_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ address: acct.address }),
      });
      assert.equal(chRes.status, 200, await chRes.clone().text());
      const ch = (await chRes.json()) as { id: string; message: string };
      const sig = await acct.signMessage({ message: ch.message });
      const verRes = await rt.call("/api/auth/verify", {
        method: "POST",
        headers: { origin: WALKTHROUGH_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ id: ch.id, signature: sig }),
      });
      assert.equal(verRes.status, 200, await verRes.clone().text());
      const cookieHeader = verRes.headers.get("set-cookie")!.split(";")[0]!;
      const eq = cookieHeader.indexOf("=");
      const cookieName = cookieHeader.slice(0, eq);
      const cookieValue = cookieHeader.slice(eq + 1);
      const { csrf } = (await verRes.json()) as { csrf: string };
      const meRes = await rt.call("/api/session", {
        headers: { cookie: cookieHeader },
      });
      assert.equal(meRes.status, 200, await meRes.clone().text());
      const me = (await meRes.json()) as {
        authenticated: boolean;
        authorId: string;
      };
      assert.equal(me.authenticated, true);
      const acctRow = await readSqliteRow<{ account_id: string }>(
        "SELECT account_id FROM community_accounts WHERE author_id=?",
        [me.authorId],
      );
      assert.ok(acctRow?.account_id);
      return {
        role,
        wallet: acct.address.toLowerCase() as Address,
        accountId: acctRow.account_id,
        authorId: me.authorId,
        cookieName,
        cookieValue,
        cookieHeader,
        csrf,
      };
    };

    const member = await signInViaHttp("member", memberAccount);
    const operator = await signInViaHttp("operator", controllerAccount);
    options.recordHttpSetupStep?.({
      step: "http_setup_sign_in_sessions",
      detail:
        "Authenticated member and second-operator sessions via /api/auth/challenge + /api/auth/verify (offline replacement for external MOSS popup).",
      facts: {
        memberWallet: member.wallet,
        memberAccountId: member.accountId,
        operatorWallet: operator.wallet,
        operatorAccountId: operator.accountId,
      },
    });

    // Authorized HTTP setup: prepare Dance policy context & select the 7-second interval.
    const selectSongRes = await rt.call(`/api/dance/songs/${chain.songPostId}`, {
      method: "POST",
      headers: {
        origin: WALKTHROUGH_ORIGIN,
        cookie: operator.cookieHeader,
        "x-csrf-token": operator.csrf,
        "x-dance-account": operator.accountId,
        "content-type": "application/json",
      },
      body: JSON.stringify({ startSample: 0, durationSamples: 7 * 48_000 }),
    });
    assert.equal(selectSongRes.status, 200, await selectSongRes.clone().text());
    const selectedSong = (await selectSongRes.json()) as {
      version: string;
      songKey: string;
      contextRevision: number;
      selectionRevision: number;
    };
    assert.equal(selectedSong.version, "pirate.dance-song-selection/1");
    assert.equal(selectedSong.songKey, chain.songKey);
    options.recordHttpSetupStep?.({
      step: "http_setup_select_dance_song",
      detail:
        "Authorized operator prepared Dance host context and selected the 7-second interval via POST /api/dance/songs/:postId.",
      facts: selectedSong,
    });

    // Authorized HTTP setup: attach an open song reward offer so Wallet renders
    // concrete drawing status alongside the member's MegaETH testnet USDm balance.
    const rewardOfferId = "offer_dance_walkthrough_01";
    const rewardOpensAt = Date.now() + 2_000;
    const rewardCutoffAt = rewardOpensAt + 3_600_000;
    const attachOfferRes = await rt.call("/api/operator/rewards/offers", {
      method: "POST",
      headers: {
        origin: WALKTHROUGH_ORIGIN,
        cookie: operator.cookieHeader,
        "x-csrf-token": operator.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        offerId: rewardOfferId,
        drawingId: "1",
        songKey: chain.songKey,
        opensAt: rewardOpensAt,
        cutoffAt: rewardCutoffAt,
        purchaseHash: hashText("dance-walkthrough-sim-megapot-purchase-1"),
        ticketIds: ["1"],
      }),
    });
    assert.equal(attachOfferRes.status, 200, await attachOfferRes.clone().text());
    options.recordHttpSetupStep?.({
      step: "http_setup_attach_reward_offer",
      detail:
        "Authorized operator attached an open simulated 1-ticket reward offer for the published song via POST /api/operator/rewards/offers.",
      facts: {
        offerId: rewardOfferId,
        drawingId: "1",
        songKey: chain.songKey,
        memberSeededBalanceAtomic,
      },
    });

    const proxy = await startOfflineOriginConnectProxy(
      `${new URL(WALKTHROUGH_ORIGIN).hostname}:443`,
      httpsPort,
    );
    cleanups.push(() => proxy.close());

    let rebindCount = 0;
    const rebindPublicVideoPosting: PackagedDanceCommunity["rebindPublicVideoPosting"] =
      async (input) => {
        rebindCount += 1;
        const nowSec = Math.floor(Date.now() / 1000);
        const decisionBody = {
          schema: "pirate.community-media-posting-decision/1" as const,
          purpose: COMMUNITY_PUBLIC_VIDEO_PURPOSE,
          communityId: chain.communityId,
          origin: WALKTHROUGH_ORIGIN,
          accountId: input.accountId,
          wallet: input.wallet.toLowerCase() as Address,
          validFrom: input.validFrom ?? nowSec - 60,
          expiresAt: input.expiresAt ?? nowSec + 7200,
        };
        const typed = communityMediaPostingDecisionTypedData(
          decisionBody,
          chain.config,
        );
        const signature = await (input.signer ?? controllerAccount).signTypedData(
          typed,
        );
        const signedDecision: SignedCommunityMediaPostingDecision = {
          decision: decisionBody,
          signature,
        };

        await rt.close();

        const rebindDir = join(planDir, `rebind-${rebindCount}`);
        const rebindWizardDir = join(workDir, `wizard-rebind-${rebindCount}`);
        await mkdir(rebindDir, { recursive: true, mode: 0o700 });
        await mkdir(rebindWizardDir, { recursive: true, mode: 0o700 });
        await writeFile(
          join(rebindDir, "web2-original.json"),
          await readFile(join(planDir, "web2-original.json")),
          { mode: 0o600 },
        );
        const rebindAdmissionFile = join(rebindDir, "web2-host-admission.json");
        const rebindPolicyBody: Web2RuntimeBindingPolicy = {
          ...structuredClone(bindingPolicyBody),
          graph: {
            ...structuredClone(bindingPolicyBody.graph),
            stateRoots: {
              ...structuredClone(bindingPolicyBody.graph.stateRoots),
              configuration: rebindDir,
            },
          },
          currentAdmissionFile: rebindAdmissionFile,
          bindingDirectory: rebindDir,
          privatePractice: {
            ...structuredClone(privatePracticePolicy),
            dance: {
              ...structuredClone(privatePracticePolicy.dance!),
              publicVideoPosting: signedDecision,
            },
          },
        };
        const signedRebindPolicy = signRecord(
          rebindPolicyBody,
          releaseTrust,
          releasePkcs8,
        );
        const rebindBinder = await createWeb2RuntimeBinder(
          {
            bootstrap: signedBootstrap,
            trust: releaseTrust,
            policy: signedRebindPolicy,
            lease,
            chain: {
              client: binderChainClient,
              send: communityIpfsTransport(chain.deployment, fixtureFetch),
              now: () => BigInt(Math.floor(Date.now() / 1000)),
              maxSafeBlockAgeSeconds: 3600n,
              deployment: directoryDeployment,
              registrar: registrarAccount.address.toLowerCase() as Address,
              registrarRevision: 1n,
            },
            now: () => Date.now(),
            signRelease: async (body) => signRecord(body, releaseTrust, releasePkcs8),
            signApplicationRelease: async (body) =>
              signRecord(body, releaseTrust, releasePkcs8),
            signAdmission: async (body) =>
              signRecord(body, releaseTrust, releasePkcs8),
            signProfile: async (body) => signRecord(body, releaseTrust, releasePkcs8),
          },
          rebindWizardDir,
        );
        const reboundHost = await rebindBinder.bind(boundDraft);
        assert.equal(
          canonicalDigest(web2ApplicationReleaseBody(reboundHost.release.body)),
          canonicalDigest(launchConfig.applicationRelease.body),
          "rebinding publicVideoPosting must keep applicationRelease identity unchanged",
        );
        const reboundLaunchConfig: Web2LaunchConfiguration = {
          ...launchConfig,
          release: reboundHost.release,
          currentAdmissionFile: rebindAdmissionFile,
        };
        const reboundLaunchConfigPath = join(rebindDir, "web2-launch.json");
        await writeFile(
          reboundLaunchConfigPath,
          JSON.stringify(reboundLaunchConfig) + "\n",
          { mode: 0o600 },
        );
        rt = await bootInstalledRuntime(
          signedRebindPolicy,
          reboundLaunchConfigPath,
        );
        return {
          decision: signedDecision,
          applicationBindingNames:
            reboundHost.release.body.graph.applicationBindings.map((b) => b.name),
        };
      };

    return {
      origin: WALKTHROUGH_ORIGIN,
      communityId: chain.communityId,
      communityName: chain.deployment.name,
      songPostId: chain.songPostId,
      songKey: chain.songKey,
      songTitle: WALKTHROUGH_SONG_TITLE,
      danceContract: chain.dance.address,
      dancePolicy: chain.dancePolicy,
      publicationSource: chain.publicationSource,
      reviewerConsentVersion: chain.dancePolicy.reviewerConsent!.version,
      proxyUrl: proxy.proxyUrl,
      member,
      operator,
      publisherWallet: publisherAccount.address.toLowerCase() as Address,
      fakeMediaDevice: {
        videoY4mPath: fakeCameraY4mPath,
        audioWavPath: fakeMicWavPath,
        videoWidth: 360,
        videoHeight: 640,
        micToneHz: FAKE_MIC_BEEP_HZ,
        canonicalSongToneHz: CANONICAL_SONG_TONE_HZ,
      },
      rewardOfferId,
      rewardCutoffAt,
      memberSeededBalanceAtomic,
      anvilClient: anvil.client,
      call: (path, init) => rt.call(path, init),
      readSqliteRow,
      signInDisposableMember: async (acct = secondMemberAccount) => {
        await chain.grantDanceVerdictConsent(
          acct,
          `walkthrough-member-grant-${acct.address.toLowerCase()}`,
        );
        return signInViaHttp("member", acct);
      },
      rebindPublicVideoPosting,
      async syncAnvilClockAheadOf(targetMs = Date.now(), headroomSeconds = 5) {
        const latest = await anvil.client.getBlock({ blockTag: "latest" });
        const targetSec = Math.max(
          Number(latest.timestamp) + 1,
          Math.ceil(targetMs / 1000),
        );
        // Leave headroomSeconds below wall clock so the 4 consecutive auto-mined
        // Anvil blocks (learner bindIdentity, reviewer bindIdentity,
        // registerSubmission, commitVerdict) never push safe.timestamp ahead of
        // wall clock for readWeb2Community's evaluatedAt >= safeBlock.timestamp check.
        const waitMs = (targetSec + headroomSeconds) * 1000 - Date.now() + 300;
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        await anvil.rpc("evm_setNextBlockTimestamp", [targetSec]);
        await anvil.rpc("evm_mine", []);
        const mined = await anvil.client.getBlock({ blockTag: "latest" });
        return { blockNumber: mined.number, timestamp: mined.timestamp };
      },
      renderedUploads: () => [...renderedReceipts],
      close: disposeAll,
    };
  } catch (error) {
    await disposeAll();
    throw error;
  }
}
