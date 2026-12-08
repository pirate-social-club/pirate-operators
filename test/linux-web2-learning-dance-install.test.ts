// Packaged offline qualification for Study, Karaoke, and Dance on a fresh
// Linux Web2 community installation:
// 1. Establishes that a default fresh Song-only Linux Web2 install refuses
//    Study, Karaoke, and Dance (and refuses simulated Dance verdict publishing
//    or unselected/unwired private activities).
// 2. Proves the community-owned ElevenLabs API key vault + Wizard setup step
//    against a fake offline ElevenLabs endpoint (verify, decline bad key,
//    encrypt at rest without leaking plaintext, reconcile lost reply, restart
//    readback, and server-side resolution).
// 3. Installs a fresh Linux Web2 database through the actual
//    deploy/linux/maintenance.bootstrap.mjs with privateDance (adding
//    0015, 0016, 0017, 0022, 0023 + pinned Web2 overlays), boots real local
//    anvil with compiled CommunityDirectoryV3, LearningResultsV5,
//    CommunityPostsV1, DanceCapturePolicyV2, and DanceVerdictsV2, signs in,
//    opens a published song, completes a Study spoken answer, a Karaoke take
//    with fake microphone PCM audio over the real operator WebSocket, and a
//    private Dance submission with an authorized second-operator verdict
//    committed via createCanonicalChainVerdictPublisher (canonical-chain/1)
//    directly on anvil, then restarts the runtime and reads all three results
//    back durably.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

interface WsSocketLike {
  readyState: number;
  OPEN: number;
  CLOSED: number;
  send(data: string | Buffer): void;
  close(): void;
  terminate(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  once(event: string, listener: (...args: unknown[]) => void): void;
}
interface WsServerLike {
  clients: Set<WsSocketLike>;
  handleUpgrade(
    req: unknown,
    socket: unknown,
    head: unknown,
    cb: (ws: WsSocketLike) => void,
  ): void;
  close(cb: () => void): void;
}
const { WebSocket: WsClient, WebSocketServer } = createRequire(
  import.meta.url,
)("ws") as {
  WebSocket: new (
    url: string,
    options?: Record<string, unknown>,
  ) => WsSocketLike;
  WebSocketServer: new (options: { noServer: boolean }) => WsServerLike;
};
import { Miniflare, Response as MiniflareResponse, type Request as MiniflareRequest } from "miniflare";
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeAbiParameters,
  http,
  keccak256,
  parseAbi,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildCommunityArtifacts } from "../harness/community-artifacts.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
  SimulatedScribeStream,
  type SimulatedAlignment,
  type SimulatedStream,
} from "../harness/karaoke-elevenlabs-simulator.ts";
import { firstSongFixture } from "../harness/karaoke-live.ts";
import { probeDanceSongAudio } from "../services/dance-song-projection.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../deploy/linux/managed-key-channel.ts";
import type { AddressInfo } from "node:net";
import {
  openCommunitySpeechVault,
  openInstalledCommunitySpeech,
} from "../deploy/linux/community-speech-bootstrap.ts";
import {
  web2PrivatePracticeMigrations,
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import {
  authenticateWeb2Enrollment,
  type Web2InstallPlan,
} from "../deploy/linux/web2-profile-authority.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import { createWeb2WizardRuntime } from "../apps/community-wizard/server/web2-runtime.ts";
import type { Web2ActionView, Web2WizardView } from "../apps/community-wizard/server/web2-setup.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { alignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import {
  canonical,
  hashJson,
  hashText,
  publicId,
} from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { nativeCanonical } from "../packages/community/native-business-binding.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { sha256 as mediaSha256 } from "../packages/community-media/validation.ts";
import { encodeKaraokeBinaryFrame } from "../packages/karaoke/binary-codec.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import { digest } from "../packages/protocol/index.ts";
import type { KaraokeManifest, KaraokeResultBody } from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  type DanceOperatorQueue,
  type DancePublicVerdictsPage,
  type DanceReceipt,
  type DanceReview,
} from "../packages/dance/contracts.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import {
  danceCommand,
  dancePolicyHash,
  danceSourceHash,
  danceSubmissionId,
  decodeDanceRegistration,
  type DanceDomain,
} from "../packages/dance-chain/v2/wire.ts";
import type {
  PublicKaraokeResultsPage,
  PublicStudyResultsPage,
} from "../services/learning-public-readback.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import type {
  RewardCredit,
  RewardPayment,
  RewardWalletView,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import { REWARD_CLAIM_EXPIRY_MS } from "../packages/rewards/validation.ts";
import { winningViews } from "../apps/web/src/wallet/established/winnings-model.ts";
import { rewardSummary } from "../apps/web/src/wallet/reward-status.ts";
import {
  createSimulatedRewardExternals,
  type SimulatedRewardExternals,
} from "./fixtures/simulated-rewards-externals.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { publicSongViews } from "../services/community-public.ts";
import { readAndCacheWeb2Configuration } from "../services/community-web2-configuration-cache.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { preparePrivateDanceState } from "../services/dance-private-practice-state.ts";
import {
  createCanonicalChainVerdictPublisher,
  createLocalDancePublicationSourceV2,
  createLocalSimulatedVerdictPublisher,
} from "../services/dance-private-verdict-publisher.ts";
import type { DancePublicationSourceV2 } from "../services/dance-publication-source.ts";
import {
  alignmentRequestMessage,
  KARAOKE_MAX_SEGMENT_MS,
  type AlignmentRequest,
} from "../services/karaoke-song.ts";

const rootPath = (rel: string) =>
  fileURLToPath(new URL(`../${rel}`, import.meta.url));

const overlays = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];

// Disposable local-anvil-only accounts (never funded on any live network).
const adminAccount = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const controllerAccount = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const publisherKey =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const publisherAccount = privateKeyToAccount(publisherKey);
const registrarAccount = privateKeyToAccount(
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
);
const learnerAccount = privateKeyToAccount(
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
);
const reviewerAccount = privateKeyToAccount(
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

const CHAIN_ID = 6343;
const ORIGIN = "https://community.web2.example";
const SIM_API_KEY = "sk_community_fixture_elevenlabs_key_v1";

const web2ChainDef = {
  id: CHAIN_ID,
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

async function splitNumberedMigrations(
  selected: Parameters<typeof communityMigrations>[1],
): Promise<SplitMigrationRow[]> {
  const dir = rootPath("apps/community-wizard/infra/migrations");
  const all = await readdir(dir);
  const chosen = communityMigrations(all, selected);
  const { stdout } = await promisify(execFile)(
    "/usr/bin/python3",
    ["-B", rootPath("deploy/linux/split-migrations.py"), dir, JSON.stringify(chosen)],
    { maxBuffer: 2 * 1024 ** 2 },
  );
  return JSON.parse(stdout) as SplitMigrationRow[];
}

async function sourceWeb2SchemaPlan(): Promise<Web2SchemaPlan> {
  const { stdout } = await promisify(execFile)(
    "/usr/bin/python3",
    [
      "-B",
      rootPath("deploy/linux/split-migrations.py"),
      rootPath("."),
      JSON.stringify(overlays),
      "web2-first-song/1",
    ],
    { maxBuffer: 1024 ** 2 },
  );
  return { schema: "pirate.linux-web2-schema/1", overlays: JSON.parse(stdout) };
}

async function bundleWorker(entryRel: string): Promise<string> {
  const out = await build({
    entryPoints: [rootPath(entryRel)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["cloudflare:workers", "node:*"],
    target: "es2022",
    logLevel: "silent",
  });
  return out.outputFiles[0]!.text;
}

async function loadArtifact(name: string) {
  const raw = JSON.parse(
    await readFile(rootPath(`out/${name}.sol/${name}.json`), "utf8"),
  );
  assert.ok(raw.bytecode?.object, `run forge build --offline for ${name}`);
  return raw as { abi: Abi; bytecode: { object: Hex } };
}

async function startLocalAnvil(port: number) {
  const initialTimestamp = Math.floor(Date.now() / 1000) - 90;
  const child = spawn(
    "anvil",
    [
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--chain-id",
      String(CHAIN_ID),
      "--timestamp",
      String(initialTimestamp),
      "--silent",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = createPublicClient({
    chain: web2ChainDef,
    transport: http(rpcUrl),
    cacheTime: 0,
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const id = await client.getChainId();
      if (id === CHAIN_ID) break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.equal(await client.getChainId(), CHAIN_ID, "anvil did not start");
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
  async function stop() {
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
  }
  return { rpcUrl, client, rpc, stop };
}

async function startLagAwareRpcProxy(anvilRpcUrl: string) {
  let safeBlockLag = 0;
  const server = createHttpServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as
        | { method?: string; params?: unknown[]; id?: unknown; jsonrpc?: string }
        | Array<{ method?: string; params?: unknown[]; id?: unknown; jsonrpc?: string }>;
      const rewriteOne = async (call: {
        method?: string;
        params?: unknown[];
        id?: unknown;
        jsonrpc?: string;
      }) => {
        if (
          call.method === "eth_getBlockByNumber" &&
          Array.isArray(call.params) &&
          call.params[0] === "safe"
        ) {
          const latestRes = await fetch(anvilRpcUrl, {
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
          const target = BigInt(latestJson.result) - BigInt(safeBlockLag);
          return {
            ...call,
            params: [
              `0x${(target > 0n ? target : 0n).toString(16)}`,
              Boolean(call.params[1]),
            ],
          };
        }
        return call;
      };
      const rewritten = Array.isArray(parsed)
        ? await Promise.all(parsed.map(rewriteOne))
        : await rewriteOne(parsed);
      const upstream = await fetch(anvilRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rewritten),
      });
      const reply = Buffer.from(await upstream.arrayBuffer());
      res
        .writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "application/json",
        })
        .end(reply);
    } catch {
      res.writeHead(502).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    setSafeBlockLag: (lag: number) => {
      safeBlockLag = lag;
    },
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

async function startLocalIpfsGateway(docs: Map<string, Uint8Array>) {
  const server = createHttpServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (!pathname.startsWith("/ipfs/")) {
      res.writeHead(404).end("not_found");
      return;
    }
    const cid = pathname.slice("/ipfs/".length);
    const bytes = docs.get(cid);
    if (!bytes) {
      res.writeHead(404).end("missing");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from(bytes));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

async function generateSelfSignedTls(dir: string, hostname: string) {
  const keyPath = join(dir, "community.key");
  const certPath = join(dir, "community.pem");
  await promisify(execFile)("openssl", [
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

const RFC1918_RE = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;

async function ensureRfc1918Peer(): Promise<{
  peer: string;
  cleanup: () => Promise<void>;
}> {
  const all = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  const external = all.find(
    (entry) => entry.family === "IPv4" && !entry.internal && RFC1918_RE.test(entry.address),
  );
  if (external) return { peer: external.address, cleanup: async () => {} };
  const internal = all.find(
    (entry) => entry.family === "IPv4" && RFC1918_RE.test(entry.address),
  );
  if (internal) return { peer: internal.address, cleanup: async () => {} };
  // Inside CI's isolated `unshare --net` namespace only `lo` exists; attach a
  // disposable RFC1918 alias on `lo` and remove it on cleanup so workerd's
  // explicit private fixture peer invariant stays intact.
  const peer = `10.254.${1 + (process.pid % 250)}.${1 + (randomBytes(1)[0]! % 250)}`;
  const runIp = promisify(execFile);
  await runIp("ip", ["addr", "add", `${peer}/32`, "dev", "lo"]);
  return {
    peer,
    cleanup: async () => {
      await runIp("ip", ["addr", "del", `${peer}/32`, "dev", "lo"]).catch(
        () => {},
      );
    },
  };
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

async function restoreWritableDir(dir: string) {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await restoreWritableDir(target);
      else await chmod(target, 0o600);
    }
  } catch {
    // Best-effort cleanup if directory was partially created or already removed.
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

async function readSqliteRow<T>(
  databaseRoot: string,
  sql: string,
  params: Array<string | number | null>,
): Promise<T | undefined> {
  const file = await findSqliteFile(databaseRoot);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
}

async function startLocalExternalFixtures(options: {
  peer: string;
  rpcUpstreamUrl: string;
  ipfsDocs: Map<string, Uint8Array>;
  issuedSpeechTokens: Set<string>;
  karaokeStreams: SimulatedStream[];
  rewardsExternal?: SimulatedRewardExternals;
  onRendererHit?: () => void;
  onSpeechWsHit?: () => void;
}) {
  const wss = new WebSocketServer({ noServer: true });
  let streamCursor = 0;

  const server = createHttpServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${options.peer}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);

      if (reqUrl.pathname.startsWith("/fixture/rpc")) {
        const subPath = reqUrl.pathname.slice("/fixture/rpc".length) || "/";
        const upstream = await fetch(
          `${options.rpcUpstreamUrl}${subPath}${reqUrl.search}`,
          {
            method: req.method,
            headers: {
              "content-type":
                (req.headers["content-type"] as string | undefined) ??
                "application/json",
            },
            body:
              req.method === "GET" || req.method === "HEAD" ? undefined : body,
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
          res.writeHead(404);
          res.end("not_found");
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
        options.onRendererHit?.();
        const ctxRaw = req.headers["x-media-render-context"];
        const ctx = JSON.parse(
          typeof ctxRaw === "string" ? ctxRaw : "{}",
        ) as { durationSamples?: number };
        const rendered = new Uint8Array(body);
        const facts = {
          sha256: await mediaSha256(rendered),
          bytes: rendered.byteLength,
          durationMs: (ctx.durationSamples ?? 48_000) / 48,
          width: 320,
          height: 240,
          videoCodec: "h264",
          audioCodec: "aac",
        };
        res.writeHead(200, {
          "content-type": "video/mp4",
          "x-media-facts": JSON.stringify(facts),
          "content-length": String(rendered.byteLength),
        });
        res.end(Buffer.from(rendered));
        return;
      }

      if (
        options.rewardsExternal &&
        reqUrl.pathname.startsWith("/fixture/reward-chain")
      ) {
        const reply = await options.rewardsExternal.handleRewardChainRpc(body);
        res.writeHead(reply.status, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(reply.body)),
        });
        res.end(reply.body);
        return;
      }

      if (
        options.rewardsExternal &&
        reqUrl.pathname.startsWith("/fixture/very-bridge")
      ) {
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

      if (
        options.rewardsExternal &&
        reqUrl.pathname.startsWith("/fixture/very-verify")
      ) {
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

      res.writeHead(404);
      res.end("unknown_fixture_route");
    } catch (error) {
      res.writeHead(500);
      res.end(error instanceof Error ? error.message : "fixture_error");
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", `http://${options.peer}`);
    if (!reqUrl.pathname.startsWith("/fixture/speech/")) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const token = reqUrl.searchParams.get("token");
    if (!token || !options.issuedSpeechTokens.delete(token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    options.onSpeechWsHit?.();
    wss.handleUpgrade(req, socket, head, (ws: WsSocketLike) => {
      const script =
        options.karaokeStreams[streamCursor++] ??
        options.karaokeStreams.at(-1) ?? { words: [] };
      const params: Record<string, string> = {};
      reqUrl.searchParams.forEach((v, k) => {
        params[k] = v;
      });
      const stream = new SimulatedScribeStream(
        script,
        params,
        (text) => {
          if (ws.readyState === ws.OPEN) ws.send(text);
        },
        () => {
          ws.terminate();
        },
      );
      ws.on("message", (data: unknown) => {
        stream.receive(
          typeof data === "string"
            ? data
            : data instanceof Uint8Array
              ? Buffer.from(data).toString("utf8")
              : String(data),
        );
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, options.peer, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    peer: options.peer,
    port,
    routes: [
      { origin: "https://rpc.test", upstream: `http://${options.peer}:${port}/fixture/rpc` },
      { origin: "https://ipfs.test", upstream: `http://${options.peer}:${port}/fixture/ipfs` },
      { origin: "https://speech.test", upstream: `http://${options.peer}:${port}/fixture/speech` },
      { origin: "https://renderer.test", upstream: `http://${options.peer}:${port}/fixture/renderer` },
      ...(options.rewardsExternal
        ? [
            {
              origin: "https://reward-chain.test",
              upstream: `http://${options.peer}:${port}/fixture/reward-chain`,
            },
            {
              origin: "https://very-bridge.test",
              upstream: `http://${options.peer}:${port}/fixture/very-bridge`,
            },
            {
              origin: "https://very-verify.test",
              upstream: `http://${options.peer}:${port}/fixture/very-verify`,
            },
          ]
        : []),
    ],
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function openHttpsKaraokeSocket(
  port: number,
  origin: string,
  ca: Buffer,
  ticketId: string,
  proof: string,
) {
  const url = new URL(origin);
  const wsUrl = `wss://127.0.0.1:${port}/attempt?ticketId=${encodeURIComponent(ticketId)}&proof=${encodeURIComponent(proof)}`;
  const ws = new WsClient(wsUrl, {
    headers: { host: url.host },
    ca,
    servername: url.hostname,
  });
  const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("karaoke_ws_ready_timeout")),
      15_000,
    );
    ws.once("error", (err: unknown) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    ws.once("message", (data: unknown) => {
      clearTimeout(timer);
      resolve(
        JSON.parse(
          typeof data === "string"
            ? data
            : data instanceof Uint8Array
              ? Buffer.from(data).toString("utf8")
              : String(data),
        ) as Record<string, unknown>,
      );
    });
  });
  return {
    ws,
    ready,
    sendJson: (payload: unknown) => ws.send(JSON.stringify(payload)),
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === ws.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => resolve());
        ws.close();
      }),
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
}): Promise<Record<string, string>> {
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
        return (JSON.parse(reply.body) as { etags: Record<string, string> }).etags;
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
  endpoints: { rpcProxyUrl: string; ipfsGatewayUrl: string },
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

  const communityKey = hashText("web2-learning-dance-install-20261207-key");
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);
  const installationId = hashText("web2-learning-dance-install-20261207-inst");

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

  // Build pinned Web2 community configuration document.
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
    namespace: hashText("web2-learning-dance-recognition-ns"),
    origin: "https://recognition.web2.example",
    signer: operatorSignerAccount.address.toLowerCase(),
    providerBindingSha256: hashText("web2-learning-dance-provider-binding"),
  };
  const configRev1Body = {
    schema: "pirate.community-config/4" as const,
    chainId: CHAIN_ID,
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
    app: { label: "Web2 Launch Community", origin: ORIGIN },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "publisher-key-1" },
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

  const directoryProfileForReg = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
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
    parseWeb2ProfileDocument(directoryProfileForReg),
    configRev1Body,
    configRev1Pin.uri,
    registrarAccount.address.toLowerCase() as Address,
    1n,
  );
  const originDigest = hashText(ORIGIN);
  const regTx = await registrarWallet.sendTransaction({
    to: regPlan.profile.directory,
    data: regPlan.data,
    type: "eip1559",
  });
  const regReceipt = await client.waitForTransactionReceipt({ hash: regTx });
  assert.equal(regReceipt.status, "success");

  // Controller advances community to configurationRevision 2 binding LearningResultsV5.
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
      originDigest,
    ],
  });
  const rev2Receipt = await client.waitForTransactionReceipt({ hash: rev2Tx });
  assert.equal(rev2Receipt.status, "success");

  // Register a second community at rev 1 and rotate publisher on rev 2 to
  // prove real on-chain principal rotation is refused by enrollment authority.
  const rotatedCommunityKey = hashText("web2-rotated-publisher-community");
  const rotatedInstallationId = hashText("web2-rotated-publisher-installation");
  const rotatedCommunityId = directoryInstanceId(
    CHAIN_ID,
    rotatedCommunityKey,
  );
  const rotatedOrigin = "https://rotated-community.example";
  const rotatedRev1Body = {
    ...configRev1Body,
    communityKey: rotatedCommunityKey,
    communityId: rotatedCommunityId,
    installationId: rotatedInstallationId,
    app: { label: "Rotated Publisher Community", origin: rotatedOrigin },
    feed: { endpoint: `${rotatedOrigin}/api/feed`, signingKeyId: "publisher-key-1" },
  };
  const rotatedRev1Pin = await pinJson(rotatedRev1Body);
  const rotatedRev1 = parseWeb2Configuration(rotatedRev1Body);
  const rotatedRev2Body = {
    ...rotatedRev1Body,
    configurationRevision: 2,
    publisher: reviewerAccount.address.toLowerCase(),
    learningRecords: learning.address,
  };
  const rotatedRev2Pin = await pinJson(rotatedRev2Body);
  const rotatedDirectoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
    directory: directory.address,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "aef30d0cbcdd8f10dd884ffa988292561c7e8267",
    deploymentBlock: directory.block,
    communityKey: rotatedCommunityKey,
    communityId: rotatedCommunityId,
    installationId: rotatedInstallationId,
  });
  const rotatedRegPlan = prepareWeb2Registration(
    parseWeb2ProfileDocument(rotatedDirectoryProfile),
    rotatedRev1Body,
    rotatedRev1Pin.uri,
    registrarAccount.address.toLowerCase() as Address,
    1n,
  );
  const rotatedRegTx = await registrarWallet.sendTransaction({
    to: rotatedRegPlan.profile.directory,
    data: rotatedRegPlan.data,
    type: "eip1559",
  });
  const rotatedRegReceipt = await client.waitForTransactionReceipt({
    hash: rotatedRegTx,
  });
  assert.equal(rotatedRegReceipt.status, "success");
  const rotatedRev2Tx = await controllerWallet.writeContract({
    address: directory.address,
    abi: dirArt.abi,
    functionName: "configureHostedCommunity",
    args: [
      rotatedCommunityId,
      1n,
      {
        controller: controllerAccount.address,
        publisher: reviewerAccount.address,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: learning.address,
        sha256Digest: rotatedRev2Pin.sha256,
        uri: rotatedRev2Pin.uri,
      },
      hashText(rotatedOrigin),
    ],
  });
  assert.equal(
    (await client.waitForTransactionReceipt({ hash: rotatedRev2Tx })).status,
    "success",
  );

  // Deploy DanceCapturePolicyV2 and DanceVerdictsV2 pinned to real contracts.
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
  const dancePins = {
    communityId,
    directory: directory.address,
    directoryRuntimeHash: dirCodeHash,
    consentRegistry: learning.address,
    consentRegistryRuntimeHash: learningCodeHash,
    posts: posts.address,
    postsRuntimeHash: postsCodeHash,
    learnerConsentPolicyHash,
    reviewerConsentPolicyHash,
  };
  const dance = await deploy(adminWallet, danceArt, [
    dancePins,
    documents,
    capturePolicy.address,
    capturePolicyCodeHash,
  ]);
  const danceCodeHash = keccak256(
    (await client.getCode({ address: dance.address }))!,
  );
  const domain: DanceDomain = {
    chainId: BigInt(CHAIN_ID),
    verifier: dance.address,
    communityId,
  };
  const publicityPolicyHash = dancePolicyHash(documents);

  // Configure owner + second-operator reviewer on DanceVerdictsV2.
  const nowSec = (await client.getBlock({ blockTag: "latest" })).timestamp;
  const cfgOwnerCmd = danceCommand(
    domain,
    "configureOwner",
    controllerAccount.address,
    hashText("cmd-configure-owner-1"),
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
  const cfgOwnerTx = await controllerWallet.sendTransaction({
    to: dance.address,
    data: cfgOwnerCmd.data,
  });
  assert.equal(
    (await client.waitForTransactionReceipt({ hash: cfgOwnerTx })).status,
    "success",
  );

  const grantReviewerCmd = danceCommand(
    domain,
    "grantReviewer",
    controllerAccount.address,
    hashText("cmd-grant-reviewer-1"),
    {
      expectedOwnerEpoch: 1n,
      expectedConfigurationRevision: 2n,
      reviewerWallet: reviewerAccount.address,
      expectedReviewerEpoch: 0n,
      expiresAtSeconds: nowSec + 10n * 86_400n,
    },
  );
  const grantReviewerTx = await controllerWallet.sendTransaction({
    to: dance.address,
    data: grantReviewerCmd.data,
  });
  assert.equal(
    (await client.waitForTransactionReceipt({ hash: grantReviewerTx })).status,
    "success",
  );

  // Configure LearningResultsV5 purposes and grant learner + reviewer.
  const learningAbi = learningArt.abi;
  for (const [purposeName, policyHash] of [
    ["dance-verdict", learnerConsentPolicyHash],
    ["dance-review-attribution", reviewerConsentPolicyHash],
  ] as const) {
    const tx = await controllerWallet.writeContract({
      address: learning.address,
      abi: learningAbi,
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
    acct: typeof learnerAccount,
    purposeName: string,
    policyHash: Hex,
    nonceLabel: string,
  ): Promise<Hex> {
    const tSec = (await client.getBlock({ blockTag: "latest" })).timestamp;
    const purposeRes = (await client.readContract({
      address: learning.address,
      abi: learningAbi,
      functionName: "purpose",
      args: [keccak256(stringToHex(purposeName))],
    })) as readonly [bigint, unknown];
    const withdrawalEpoch = (await client.readContract({
      address: learning.address,
      abi: learningAbi,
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
      abi: learningAbi,
      functionName: "grantDigest",
      args: [grantStruct],
    })) as Hex;
    const sig = await acct.sign({ hash: grantId });
    const tx = await publisherWallet.writeContract({
      address: learning.address,
      abi: learningAbi,
      functionName: "grant",
      args: [grantStruct, sig],
    });
    assert.equal(
      (await client.waitForTransactionReceipt({ hash: tx })).status,
      "success",
    );
    return grantId;
  }

  const learnerGrantId = await grantConsent(
    learnerAccount,
    "dance-verdict",
    learnerConsentPolicyHash,
    "learner-grant-1",
  );
  const reviewerGrantId = await grantConsent(
    controllerAccount,
    "dance-review-attribution",
    reviewerConsentPolicyHash,
    "reviewer-grant-1",
  );

  // Advance chain time slightly so grant validFromSeconds < subsequent captures.
  await anvil.rpc("evm_increaseTime", [5]);
  await anvil.rpc("evm_mine", []);

  // Build real DancePublicationSourceV2 matching deployed DanceVerdictsV2.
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
  const computedSourceHash = danceSourceHash(domain, sourcePinStruct);
  const onChainSourceHash = (await client.readContract({
    address: dance.address,
    abi: danceVerdictsAbi,
    functionName: "sourceHash",
  })) as Hex;
  assert.equal(computedSourceHash, onChainSourceHash);

  const publicationSource: DancePublicationSourceV2 = {
    version: 2,
    domain,
    pin: sourcePinStruct,
    sourceHash: onChainSourceHash,
    capturePolicy: capturePolicy.address,
    capturePolicyRuntimeHash: capturePolicyCodeHash,
  };
  const danceSourcePin = {
    chainId: CHAIN_ID,
    address: dance.address,
    runtimeCodeHash: danceCodeHash,
    fromBlock: deploymentBlock.toString(),
    communityId,
    publisher: publisherAccount.address.toLowerCase(),
    policyHash: publicityPolicyHash,
    sourceHash: onChainSourceHash,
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

  // Publish a real Song revision on CommunityPostsV1 with real lyrics + 48 kHz MP3 audio.
  const frames48k = 5000; // 5000 * 24ms = 120_000ms at 48 kHz (5_760_000 samples)
  const audioBytes = new Uint8Array(frames48k * 384);
  for (let frame = 0; frame < frames48k; frame++) {
    audioBytes.set([0xff, 0xfb, 0x94, 0x00], frame * 384);
  }
  const audioProbe = await probeDanceSongAudio(audioBytes);
  const audioPin = await pinAudio(audioBytes);
  const audio = {
    bytes: audioBytes,
    durationMs: frames48k * 24,
    sha256: audioPin.sha256,
  };
  const songPostId = hashText("web2-launch-song-post-1");
  const lyricsManifest = {
    ...firstSongFixture.lyrics,
    chainId: CHAIN_ID,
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
  const intentSha = hashText("intent_launch_1");
  const reservationId = hashText("reservation_launch_1");
  const songManifest = {
    schema: "pirate.community-post/4" as const,
    chainId: CHAIN_ID,
    postsContract: posts.address,
    communityId,
    postId: songPostId,
    authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision: 2,
    publishedAt: Number(nowSec) * 1000,
    title: "Launch Community Song",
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
      evidenceSha256: hashText("launch-song-admission-evidence"),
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
      intentSha256: intentSha,
      reservationId,
      recordingId: hashText("launch-song-recording"),
    },
  };
  const songPin = await pinJson(songManifest);
  const pubTx = await publisherWallet.writeContract({
    address: posts.address,
    abi: postsArt.abi,
    functionName: "publishRevision",
    args: [
      communityId,
      songPostId,
      0n,
      2n,
      authorId,
      0, // Posts.Kind.Song
      songPin.sha256,
      songPin.uri,
    ],
  });
  assert.equal(
    (await client.waitForTransactionReceipt({ hash: pubTx })).status,
    "success",
  );
  // Advance past confirmation lag so verifiedPostsHead includes pubTx's block.
  await anvil.rpc("evm_mine", []);
  await anvil.rpc("evm_mine", []);

  const ipfsDocs = new Map<string, Uint8Array>([
    [configRev1Pin.cid, configRev1Pin.bytes],
    [configPin.cid, configPin.bytes],
    [rotatedRev1Pin.cid, rotatedRev1Pin.bytes],
    [rotatedRev2Pin.cid, rotatedRev2Pin.bytes],
    [audioPin.cid, audioPin.bytes],
    [lyricsPin.cid, lyricsPin.bytes],
    [songPin.cid, songPin.bytes],
  ]);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
    directory: directory.address,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "aef30d0cbcdd8f10dd884ffa988292561c7e8267",
    deploymentBlock: directory.block,
    communityKey,
    communityId,
    installationId,
  });

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    name: "Web2 Launch Community",
    origin: ORIGIN,
    planId: hashText("web2-launch-plan-1").slice(2),
    directoryProfile,
    postingPeriod: "2026-12",
    rpcUrl: endpoints.rpcProxyUrl,
    ipfsGateways: [endpoints.ipfsGatewayUrl],
    managedOrigin: "https://managed.local.test",
    posts: {
      address: posts.address,
      runtimeCodeHash: postsCodeHash,
      deploymentBlock: String(posts.block),
    },
    freshness: { maxSafeBlockAgeSeconds: "3600" },
  };

  const songKey = songKeyOf({
    chainId: CHAIN_ID,
    posts: posts.address,
    communityId,
    postId: songPostId,
  });

  const rotatedDraft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: "Rotated Publisher Community",
    origin: rotatedOrigin,
    deployment: {
      ...deployment,
      name: "Rotated Publisher Community",
      origin: rotatedOrigin,
      planId: hashText("web2-rotated-plan-1").slice(2),
      directoryProfile: rotatedDirectoryProfile,
    },
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: hashText("web2-rotated-enrollment-1"),
      communityId: rotatedCommunityId,
      installationId: rotatedInstallationId,
      profile: rotatedDirectoryProfile,
      configurationUri: rotatedRev1Pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: rotatedRegTx,
          receipt: {
            blockNumber: rotatedRegReceipt.blockNumber.toString(),
            status: "success",
          },
        },
      ],
    },
    configuration: rotatedRev1,
  });

  return {
    directory,
    posts,
    learning,
    dance,
    capturePolicy,
    rotatedDraft,
    communityId,
    installationId,
    configRev1,
    configRev1Pin,
    config,
    configPin,
    deployment,
    ipfsDocs,
    songPostId,
    songKey,
    songPin,
    audio,
    audioPin,
    audioProbe,
    lyricsManifest,
    lyricsPin,
    publicationSource,
    danceSourcePin,
    dancePolicy,
    publisherWallet,
    regTx,
    regReceipt,
    rev2Tx,
    rev2Receipt,
    grants: new Map<string, Hex>([
      [`learner:${learnerAccount.address.toLowerCase()}`, learnerGrantId],
      [`reviewer:${controllerAccount.address.toLowerCase()}`, reviewerGrantId],
    ]),
  };
}

function makeWeb2Original(
  chain: Awaited<ReturnType<typeof deployWeb2ContractsOnAnvil>>,
) {
  const { deployment, configRev1, configRev1Pin, regTx, regReceipt } = chain;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const keyId = createHash("sha256").update(spki).digest("hex");
  const trust = { keyId, spki: spki.toString("base64") };
  const enrollmentId = hashText("web2-launch-enrollment-1");
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: deployment.name,
    origin: deployment.origin,
    deployment,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId,
      communityId: deployment.directoryProfile.communityId,
      installationId: deployment.directoryProfile.installationId,
      profile: deployment.directoryProfile,
      configurationUri: configRev1Pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: regTx,
          receipt: {
            blockNumber: regReceipt.blockNumber.toString(),
            status: "success",
          },
        },
      ],
    },
    configuration: configRev1,
  });
  const body = {
    schema: "pirate.linux-web2-install-plan/1" as const,
    planId: "web2-" + enrollmentId.slice(2),
    installationId: "web2-learning-dance-install-20261207",
    durableScope: "a".repeat(64),
    generation: 2,
    draft,
    releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex,
    releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex,
    targetDigest: "d".repeat(64),
    hostFingerprint: "fixture-only-no-host-qualification",
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const,
      transactionHash: regTx,
      registrationBlock: regReceipt.blockNumber.toString(),
      registrationBlockHash: regReceipt.blockHash,
      safeBlock: regReceipt.blockNumber.toString(),
      safeBlockHash: regReceipt.blockHash,
      observedAt: String(Math.floor(Date.now() / 1000)),
      configurationRevision: 1,
      configurationSha256: hashText(nativeCanonical(configRev1)),
    },
    registrationAuthority: {
      registrar: registrarAccount.address.toLowerCase() as Address,
      registrarRevision: "1",
      maxSafeBlockAgeSeconds: "3600",
    },
  };
  const release = {
    schema: "pirate.complete-linux-web2-release/1" as const,
    artifactDigest: body.releaseArtifactDigest,
    sourceDigest: body.releaseSourceDigest,
    graph: {
      installationId: body.installationId,
      durableScope: body.durableScope,
      directoryRuntimeBinding: JSON.stringify(draft.deployment),
    },
  };
  return {
    schema: "pirate.web2-native-application-original/1" as const,
    trust,
    durableScope: body.durableScope,
    record: signRecord(body, trust, pkcs8),
    release: signRecord(release, trust, pkcs8),
  };
}

test(
  "fresh Linux Web2 install serves Study, Karaoke, and Dance with Wizard ElevenLabs key, local-chain Dance verdict publisher, and restart readback",
  { timeout: 300_000 },
  async (t) => {
    const cleanups: Array<() => Promise<void> | void> = [];
    t.after(async () => {
      for (const fn of cleanups.reverse()) {
        try {
          await fn();
        } catch {
          // Best-effort cleanup on test exit.
        }
      }
    });
    const workDir = await mkdtemp(
      join(tmpdir(), "pirate-web2-learning-dance-"),
    );
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    // 1. Start local external-service fixtures (anvil + lag-aware RPC proxy +
    //    local HTTP IPFS gateway + local RFC1918 fixture server + ephemeral TLS cert).
    const anvilPort = 19_487;
    const anvil = await startLocalAnvil(anvilPort);
    cleanups.push(() => anvil.stop());
    const rpcProxy = await startLagAwareRpcProxy(anvil.rpcUrl);
    cleanups.push(() => rpcProxy.close());
    const ipfsDocs = new Map<string, Uint8Array>();
    const ipfsGateway = await startLocalIpfsGateway(ipfsDocs);
    cleanups.push(() => ipfsGateway.close());
    const tlsDir = join(workDir, "tls");
    await mkdir(tlsDir, { mode: 0o700 });
    const tls = await generateSelfSignedTls(tlsDir, new URL(ORIGIN).hostname);
    const assetFixtureDir = join(workDir, "web-assets");
    await mkdir(assetFixtureDir, { mode: 0o700 });
    await writeFile(join(assetFixtureDir, "index.html"), "<!doctype html><html></html>");

    const chain = await deployWeb2ContractsOnAnvil(anvil, {
      rpcProxyUrl: "https://rpc.test",
      ipfsGatewayUrl: "https://ipfs.test",
    });
    for (const [cid, bytes] of chain.ipfsDocs) ipfsDocs.set(cid, bytes);
    const nativeOriginal = makeWeb2Original(chain);
    const releaseSha256 = "de".repeat(32);
    const web2Schema = await sourceWeb2SchemaPlan();
    const bootstrapScript = await bundleWorker(
      "deploy/linux/maintenance.bootstrap.mjs",
    );

    const baseSelection = {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
    };

    const canonicalSourceRoot = await realpath(rootPath("."));

    // 2. Establish baseline: default fresh Song-only Linux Web2 install built
    //    via buildCommunityArtifacts(target: "linux") refuses Study, Karaoke,
    //    and Dance over real HTTPS (404 feature_unavailable).
    {
      const baselineDir = join(workDir, "baseline-song-only");
      const baseArtifact = await buildCommunityArtifacts({
        sourceRoot: canonicalSourceRoot,
        assetDirectory: assetFixtureDir,
        target: "linux",
        migrations: baseSelection,
      });
      assert.equal(baseArtifact.entrypoint, "services/linux-community.ts");
      const baseMigrations = await splitNumberedMigrations(baseSelection);
      const baseApplicationScript = Buffer.from(baseArtifact.bytes).toString("utf8");
      const forwardExternal = async (request: MiniflareRequest) => {
        const target = new URL(request.url);
        let mappedUrl: string;
        if (target.origin === "https://rpc.test") {
          mappedUrl = rpcProxy.url + target.pathname + target.search;
        } else if (target.origin === "https://ipfs.test") {
          mappedUrl = ipfsGateway.url + target.pathname + target.search;
        } else {
          throw new Error(`unexpected outbound origin: ${target.origin}`);
        }
        const upstream = await fetch(mappedUrl, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          body:
            request.method === "GET" || request.method === "HEAD"
              ? undefined
              : await request.arrayBuffer(),
        });
        return new MiniflareResponse(await upstream.arrayBuffer(), {
          status: upstream.status,
          headers: Object.fromEntries(upstream.headers),
        });
      };
      const baseMf = new Miniflare({
        host: "127.0.0.1",
        port: 0,
        httpsKeyPath: tls.keyPath,
        httpsCertPath: tls.certPath,
        d1Persist: join(baselineDir, "d1"),
        r2Persist: join(baselineDir, "r2"),
        workers: [
          {
            name: "application",
            modules: true,
            script: baseApplicationScript,
            compatibilityDate: "2026-07-30",
            compatibilityFlags: ["nodejs_compat"],
            d1Databases: { DB: "web2-base-db" },
            r2Buckets: { MEDIA: "web2-base-media" },
            bindings: {
              COMMUNITY_NAME: chain.deployment.name,
              PLAN_ID: chain.deployment.planId,
              APPLICATION_PROFILE_HASH: hashJson(chain.deployment),
              MANAGED_PROFILE_HASH: hashText("managed-profile-fixture"),
              COMMUNITY_PUBLISHER_PRIVATE_KEY:
                "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
              COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(chain.deployment),
              NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(nativeOriginal),
            },
            serviceBindings: {
              ASSETS: async () => new MiniflareResponse("not_found", { status: 404 }),
            },
            outboundService: forwardExternal,
          },
          {
            name: "bootstrap",
            modules: true,
            script: bootstrapScript,
            compatibilityDate: "2026-07-30",
            compatibilityFlags: ["nodejs_compat"],
            d1Databases: { DB: "web2-base-db" },
            r2Buckets: { MEDIA: "web2-base-media" },
            bindings: {
              MIGRATION_PLAN_JSON: JSON.stringify({
                schema: "pirate.linux-migration-plan/1",
                qualificationOnly: true,
                releaseSha256,
                migrations: baseMigrations,
                web2Schema,
              }),
              NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(nativeOriginal),
            },
          },
        ],
      });
      try {
        const bootstrapWorker = await baseMf.getWorker("bootstrap");
        const initRes = await bootstrapWorker.fetch(
          "http://bootstrap.local/initialize",
          { method: "POST" },
        );
        assert.equal(initRes.status, 200, await initRes.clone().text());
        const basePort = Number((await baseMf.ready).port);
        const capRes = await callHttpsListener(
          basePort,
          ORIGIN,
          tls.certPem,
          "/api/capabilities",
        );
        assert.equal(capRes.status, 200, await capRes.clone().text());
        const cap = (await capRes.json()) as Record<string, unknown>;
        assert.equal(cap.membership, false);
        assert.equal(cap.study, false);
        assert.equal(cap.learningServiceMode, undefined);
        assert.equal(cap.dance, undefined);
        assert.equal(cap.rewards, undefined);

        for (const path of [
          "/api/study/lessons",
          "/api/public/study/results",
          "/api/karaoke/attempt",
          "/api/public/karaoke/results",
          "/attempt",
          `/api/public/posts/${chain.songPostId}/karaoke`,
          "/api/dance/catalogue",
          "/api/public/dance/verdicts",
          "/api/rewards/offers",
          "/api/rewards/wallet",
          "/api/operator/rewards",
        ]) {
          const res = await callHttpsListener(basePort, ORIGIN, tls.certPem, path);
          assert.equal(res.status, 404, `default Web2 should refuse ${path}`);
          assert.deepEqual(await res.json(), { error: "feature_unavailable" });
        }
      } finally {
        await baseMf.dispose();
      }
    }

    // 3. Prepare deterministic compact simulated alignment + expected Karaoke
    //    manifest (~4.8s so real live-clock Karaoke finishes cleanly) + fake
    //    microphone word stream + Study spoken transcript + local external fixture server.
    const COMPACT_ALIGNMENT: SimulatedAlignment = {
      ...DEFAULT_ALIGNMENT,
      startMs: 200,
      charMs: 3,
      spaceMs: 2,
      lineGapMs: 40,
    };
    const expectedKaraokeManifest: KaraokeManifest = publishedKaraokeManifest(
      chain.lyricsManifest,
      alignmentResult(
        simulatedAlignment(chain.lyricsManifest.sourceText, COMPACT_ALIGNMENT),
        chain.lyricsManifest,
        chain.audio.durationMs,
      ),
      KARAOKE_MAX_SEGMENT_MS,
    );
    const karaokeStream: SimulatedStream = {
      words: expectedKaraokeManifest.lines.flatMap((line) =>
        line.words.map((w) => ({
          text: w.text,
          start: w.startMs / 1000,
          end: w.endMs / 1000,
        })),
      ),
    };
    // Genuine low-scoring take for Singer 2: sings real audio on every line but
    // misses most words so the real scorer grades it < 70% while still qualifying
    // under the owner ruling that anyone who sings earns an equal share.
    const lowScoreKaraokeStream: SimulatedStream = {
      words: expectedKaraokeManifest.lines.flatMap((line, lineIdx) =>
        line.words.map((w, wordIdx) => ({
          text: lineIdx === 0 && wordIdx === 0 ? w.text : "zzzz",
          start: w.startMs / 1000,
          end: w.endMs / 1000,
        })),
      ),
    };
    const rewardTokenAddress = ("0x" + "71".repeat(20)) as Address;
    const rewardPayoutWallet = ("0x" + "72".repeat(20)) as Address;
    const rewardTicketWallet = ("0x" + "73".repeat(20)) as Address;
    const rewardsExternal = await createSimulatedRewardExternals({
      token: rewardTokenAddress,
      decimals: 6,
      payoutWallet: rewardPayoutWallet,
      ticketWallet: rewardTicketWallet,
    });
    rewardsExternal.balances.set(rewardTicketWallet.toLowerCase(), 10_000_000n);
    const rewardProfileConfig: RewardsProfile = {
      schema: "pirate.manual-rewards/1",
      programId: hashText("web2-installed-megapot-program-1"),
      mode: "simulated",
      chainId: 6343,
      token: rewardTokenAddress.toLowerCase(),
      decimals: 6,
      operatorWallet: controllerAccount.address.toLowerCase(),
      payoutWallet: rewardPayoutWallet.toLowerCase(),
      ticketWallet: rewardTicketWallet.toLowerCase(),
      veryAppId: "offline-installed-very",
      rpcUrl: "https://reward-chain.test/rpc",
      resultSourceHash: hashText("web2-installed-megapot-source-1"),
    };
    const firstStudyLineText = (
      chain.lyricsManifest.lines as Array<{ text: string }>
    ).find((line) => !line.text.trim().startsWith("["))!.text;

    const issuedSpeechTokens = new Set<string>();
    let rendererHits = 0;
    let speechWsHits = 0;
    let speechProxyHits = 0;
    const { peer: fixturePeer, cleanup: cleanupPeer } = await ensureRfc1918Peer();
    cleanups.push(cleanupPeer);
    const externalFixtures = await startLocalExternalFixtures({
      peer: fixturePeer,
      rpcUpstreamUrl: rpcProxy.url,
      ipfsDocs,
      issuedSpeechTokens,
      karaokeStreams: [karaokeStream, lowScoreKaraokeStream],
      rewardsExternal,
      onRendererHit: () => {
        rendererHits++;
      },
      onSpeechWsHit: () => {
        speechWsHits++;
      },
    });
    cleanups.push(() => externalFixtures.close());

    const fakeElevenLabsHttp = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const key = request.headers.get("xi-api-key");
      if (key !== SIM_API_KEY) {
        return new Response(JSON.stringify({ detail: "invalid_api_key" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (request.method === "GET" && url.pathname === "/v1/user") {
        return Response.json({ subscription: { tier: "offline-fixture" } });
      }
      if (request.method === "POST" && url.pathname === "/v1/speech-to-text") {
        speechProxyHits++;
        return Response.json({ text: firstStudyLineText });
      }
      if (request.method === "POST" && url.pathname === "/v1/forced-alignment") {
        speechProxyHits++;
        const form = await request.formData();
        const text = String(form.get("text") ?? "");
        return Response.json(simulatedAlignment(text, COMPACT_ALIGNMENT));
      }
      if (
        request.method === "POST" &&
        url.pathname === "/v1/single-use-token/realtime_scribe"
      ) {
        speechProxyHits++;
        const token = "sim_tok_" + randomBytes(12).toString("hex");
        issuedSpeechTokens.add(token);
        return Response.json({ token });
      }
      return new Response("not_found", { status: 404 });
    };

    // 4. Prove community-owned ElevenLabs API key vault + installed Wizard HTTP
    //    endpoints (/api/web2/state, /api/web2/speech-save, /api/web2/speech-reconcile,
    //    /api/web2/speech-check) through openCommunitySpeechVault + createWeb2WizardRuntime
    //    against the offline ElevenLabs simulator (/v1/user).
    const wizardStateDir = join(workDir, "wizard-state");
    const wizardDistDir = join(workDir, "wizard-dist");
    const speechVaultDir = join(wizardStateDir, "community-speech-vault");
    for (const sub of ["speech-op", "speech-keys", "speech-agent", "speech-cohort", "wizard-state", "wizard-dist"]) {
      await mkdir(join(workDir, sub), { mode: 0o700 });
    }
    await writeFile(join(wizardDistDir, "index.html"), "<!doctype html><html></html>");
    const speechFrame = await processIdentity(process.pid);
    assert.ok(speechFrame);
    const lease = await acquireOperation(
      join(workDir, "speech-op"),
      "speech-wizard",
      chain.installationId,
      { purpose: "speech-credential-test" },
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

    const fakeElevenLabsProbe = fakeElevenLabsHttp;

    const wizardNotice = "Offline Linux Web2 launch wizard test.";
    const wizardPolicy = parsePolicyDocument(
      policyDocument({
        schema: "pirate.hosted-enrollment-policy/1",
        pilotId: "launch-offline-pilot",
        serviceOrigin: "https://registrar.pirate.invalid",
        deployment: {
          schema: chain.deployment.directoryProfile.schema,
          chainId: chain.deployment.directoryProfile.chainId,
          directory: chain.deployment.directoryProfile.directory,
          directoryCodeHash: chain.deployment.directoryProfile.directoryCodeHash,
          directoryAbiSha256: chain.deployment.directoryProfile.directoryAbiSha256,
          sourceCommit: chain.deployment.directoryProfile.sourceCommit,
          deploymentBlock: BigInt(chain.deployment.directoryProfile.deploymentBlock),
        },
        registrar: registrarAccount.address.toLowerCase() as Address,
        funder: registrarAccount.address.toLowerCase() as Address,
        registrarRevision: "1",
        noticeSha256: hashText(wizardNotice),
        inviteMaxSeconds: 3600,
        challengeSeconds: 600,
        maxSafeBlockAgeSeconds: 3600,
        broadcastRetrySeconds: 60,
        maxBroadcastAttempts: 3,
        registrationGas: "1000000",
        topupGas: "100000",
        maxFeePerGas: "1000000000",
        maxPriorityFeePerGas: "100000000",
        extraFeeCeiling: "0",
        extraFeeField: "none",
        globalCeiling: "1000000000000000000",
        communityCeiling: "100000000000000000",
        recipientCeiling: "50000000000000000",
        controllerInitialWei: "10000000000000000",
        publisherInitialWei: "10000000000000000",
      }),
    );

    const startWizardHttp = async () => {
      const vault = await openCommunitySpeechVault({
        stateRoot: wizardStateDir,
        lease,
        channel: keyClient,
        keyRef: "speech-master-key",
        keyGeneration: 1,
        installationId: chain.installationId,
        send: fakeElevenLabsProbe,
      });
      const runtime = await createWeb2WizardRuntime({
        directory: wizardStateDir,
        dist: wizardDistDir,
        custody: { assertHeld: () => lease.assertHeld() },
        authorization: {
          authorize: async (req) => {
            assert.equal(req.headers["x-wizard-pair"], "installed-operator-session");
          },
        },
        policy: wizardPolicy,
        notice: wizardNotice,
        deployment: {
          rpcUrl: chain.deployment.rpcUrl,
          posts: chain.deployment.posts,
          ipfsGateways: chain.deployment.ipfsGateways,
          freshness: chain.deployment.freshness,
          postingPeriod: chain.deployment.postingPeriod,
          managedOrigin: chain.deployment.managedOrigin,
        },
        configuration: {
          operatorPayments: "0x0000000000000000000000000000000000000000",
          signingKeyId: chain.config.feed.signingKeyId,
          policies: chain.config.policies,
        },
        pinConfiguration: async () => {},
        speechCredential: vault,
        hostInstallationId: chain.installationId,
        signingOrigin: "https://account.megaeth.com",
      });
      await new Promise<void>((resolve, reject) => {
        runtime.server.once("error", reject);
        runtime.server.listen(0, "127.0.0.1", () => {
          runtime.server.removeListener("error", reject);
          resolve();
        });
      });
      const port = (runtime.server.address() as AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      const getState = async () => {
        const res = await fetch(`${origin}/api/web2/state`, {
          headers: { "x-wizard-pair": "installed-operator-session" },
        });
        assert.equal(res.status, 200, await res.clone().text());
        return (await res.json()) as { csrf: string; view: Web2WizardView };
      };
      const postAction = async (
        csrf: string,
        action: "speech-save" | "speech-reconcile" | "speech-check",
        body: Record<string, unknown>,
      ) => {
        const res = await fetch(`${origin}/api/web2/${action}`, {
          method: "POST",
          headers: {
            origin,
            "x-wizard-token": csrf,
            "x-wizard-pair": "installed-operator-session",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200, await res.clone().text());
        return (await res.json()) as { csrf: string; view: Web2ActionView };
      };
      return {
        vault,
        runtime,
        getState,
        postAction,
        close: async () => {
          await runtime.close();
          vault.dispose();
        },
      };
    };

    {
      const wiz1 = await startWizardHttp();
      try {
        const initial = await wiz1.getState();
        assert.deepEqual(initial.view.speechCredential, { state: "empty" });

        // Invalid API key is declined over HTTP and commits nothing.
        const declined = await wiz1.postAction(initial.csrf, "speech-save", {
          apiKey: "wrong-elevenlabs-key",
          requestId: "11".repeat(16),
          baseGeneration: null,
        });
        assert.deepEqual(declined.view.outcome, {
          action: "speech-save",
          state: "declined",
        });
        assert.deepEqual(declined.view.speechCredential, { state: "empty" });

        // Valid API key verifies against fake ElevenLabs and saves generation 1.
        const saveReqId = "22".repeat(16);
        const saved = await wiz1.postAction(declined.csrf, "speech-save", {
          apiKey: SIM_API_KEY,
          requestId: saveReqId,
          baseGeneration: null,
        });
        assert.deepEqual(saved.view.outcome, {
          action: "speech-save",
          state: "saved",
          generation: 1,
          recovered: false,
        });
        assert.equal(saved.view.speechCredential?.state, "saved");
        assert.equal(saved.view.speechCredential?.generation, 1);

        // Confirm plaintext API key never appears in HTTP responses or vault files.
        assert.equal(JSON.stringify(saved).includes(SIM_API_KEY), false);
        for (const file of await readdir(speechVaultDir)) {
          const raw = await readFile(join(speechVaultDir, file), "utf8");
          assert.equal(raw.includes(SIM_API_KEY), false, `secret leaked in ${file}`);
        }

        // Lost-reply reconcile recovers generation 1 by requestId over HTTP.
        const reconciled = await wiz1.postAction(saved.csrf, "speech-reconcile", {
          requestId: saveReqId,
        });
        assert.deepEqual(reconciled.view.outcome, {
          action: "speech-reconcile",
          state: "saved",
          generation: 1,
        });

        // Recheck active credential over HTTP before restarting Wizard.
        const checked = await wiz1.postAction(reconciled.csrf, "speech-check", {});
        assert.deepEqual(checked.view.outcome, {
          action: "speech-check",
          state: "ok",
        });
      } finally {
        await wiz1.close();
      }

      // Restart the installed Wizard HTTP runtime and verify encrypted state recovery
      // without extracting the API key into test code.
      const wiz2 = await startWizardHttp();
      try {
        const restarted = await wiz2.getState();
        assert.equal(restarted.view.speechCredential?.state, "saved");
        assert.equal(restarted.view.speechCredential?.generation, 1);
        assert.equal(restarted.view.speechCredential?.observation?.outcome, "ok");
        assert.equal(JSON.stringify(restarted).includes(SIM_API_KEY), false);
      } finally {
        await wiz2.close();
      }
    }

    // 5. Supported Linux Web2 release build + graph policy binding + real
    //    `web2-launch.ts` (`full-launch.mjs`) launch path selecting Study +
    //    Karaoke + Dance via:
    //      - `buildCompleteLinuxArtifacts({ profile: "web2-first-song/1", privatePractice })`
    //      - `createWeb2RuntimeBinder` with `Web2RuntimeBindingPolicy.privatePractice`
    //      - `openInstalledCommunitySpeech` (host Unix socket `community-speech.sock`)
    //      - `node <releaseRoot>/full-launch.mjs <web2-launch.json>` spawning real `workerd`
    const nativeSandbox = await mkdtemp(join("/tmp", "pw2-native-"));
    cleanups.push(async () => {
      await restoreWritableDir(nativeSandbox);
      await rm(nativeSandbox, { recursive: true, force: true });
    });
    const runParent =
      process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
        ? process.env.PIRATE_TEST_RUN_PARENT
        : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
          ? process.env.XDG_RUNTIME_DIR
          : `/run/user/${process.getuid!()}`;
    const privateRuntimeDirectory = await mkdtemp(join(runParent, "pw2-run-"));
    await chmod(privateRuntimeDirectory, 0o700);
    cleanups.push(() => rm(privateRuntimeDirectory, { recursive: true, force: true }));

    const secretsDir = join(nativeSandbox, "secrets");
    const planDir = join(nativeSandbox, "plan");
    const maintenanceDir = join(nativeSandbox, "maintenance");
    const stateBase = join(nativeSandbox, "state");
    const rawOutputDir = join(nativeSandbox, "raw");
    const releaseRoot = join(nativeSandbox, "release");
    for (const dir of [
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
    assert.deepEqual(
      combinedMigrations
        .map((m) => m.name)
        .filter((n) =>
          [
            "0008_karaoke.sql",
            "0009_study.sql",
            "0010_study_retention.sql",
            "0015_community_media.sql",
            "0016_dance.sql",
            "0017_dance_canonical_controls.sql",
            "0022_dance_private_practice.sql",
            "0023_dance_private_verdict_release.sql",
          ].includes(n),
        ),
      [
        "0008_karaoke.sql",
        "0009_study.sql",
        "0010_study_retention.sql",
        "0015_community_media.sql",
        "0016_dance.sql",
        "0017_dance_canonical_controls.sql",
        "0022_dance_private_practice.sql",
        "0023_dance_private_verdict_release.sql",
      ],
    );

    // Prepare real installed artifacts through the maintained Linux release builder
    // (`buildCompleteLinuxArtifacts`), using real `workerd` + `workerd.capnp` +
    // miniflare workers from `node_modules` and `privatePractice` opt-in so
    // `operator.mjs` and `dance-renderer.mjs` are bundled by the release builder.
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
      Object.entries(pins.modules).map(async ([output, row]) => {
        const path = await realpath(join(mfWorkersDir, row.path));
        return { path, output, sha256: row.sha256 };
      }),
    );
    const workerdPath = await realpath(
      mfReq.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
    );
    const workerdSchemaPath = await realpath(
      mfReq.resolve("workerd/workerd.capnp"),
    );
    const esbuildCLIPath = await realpath(repoReq.resolve("esbuild/bin/esbuild"));
    const esbuildNativePath = await realpath(
      repoReq.resolve("@esbuild/linux-x64/bin/esbuild"),
    );
    const nodeExecPath = await realpath(process.execPath);
    const tsxPkgPath = join(nativeSandbox, "tsx-package.json");
    const tsxLoaderPath = join(nativeSandbox, "tsx-loader.mjs");
    const stubBackendPath = join(nativeSandbox, "backend.ts");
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
          const source = await realpath(join(canonicalSourceRoot, rel));
          return { source, output: `source/${rel}`, sha256: await shaFile(source) };
        }),
      )),
      {
        source: stubBackendPath,
        output: "source/backend.ts",
        sha256: await shaFile(stubBackendPath),
      },
    ];
    const builtComplete = await buildCompleteLinuxArtifacts({
      profile: "web2-first-song/1",
      privatePractice: privatePracticeFlags,
      sourceRoot: canonicalSourceRoot,
      assetDirectory: assetFixtureDir,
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
          source: join(wizardDistDir, "index.html"),
          path: "index.html",
          sha256: await shaFile(join(wizardDistDir, "index.html")),
        },
      ],
      actorModules: [],
      migrationPlan: combinedMigrations,
      web2Schema,
      native: { path: workerdPath, sha256: await shaFile(workerdPath) },
      schema: { path: workerdSchemaPath, sha256: await shaFile(workerdSchemaPath) },
      licenses: [
        {
          path: join(canonicalSourceRoot, "deploy/linux/UPSTREAM-LICENSE-MIT"),
          output: "licenses/UPSTREAM-LICENSE-MIT",
          sha256: pins.backendLicenseSha256,
        },
        {
          path: join(canonicalSourceRoot, "deploy/linux/WORKERD-LICENSE"),
          output: "licenses/WORKERD-LICENSE",
          sha256: pins.workerdLicenseSha256,
        },
      ],
      nativeModules,
    });
    assert.ok(
      Object.hasOwn(builtComplete.files, "operator.mjs") &&
        Object.hasOwn(builtComplete.files, "dance-renderer.mjs") &&
        Object.hasOwn(builtComplete.files, "application.mjs") &&
        Object.hasOwn(builtComplete.files, "full-launch.mjs"),
      "buildCompleteLinuxArtifacts must emit application, operator, dance-renderer, and full-launch bundles",
    );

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
    const privatePracticePolicy: Web2PrivatePracticePolicySelection = {
      schema: "pirate.web2-private-practice-policy/1",
      learning: {
        study: true,
        karaoke: true,
        contract: chain.learning.address,
        releaseHash: digest({ release: "web2-learning-dance-install-20261207" }),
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
          origin: ORIGIN,
          communityAddress: controllerAccount.address.toLowerCase() as Address,
          paymentChainId: CHAIN_ID,
          signatureChainId: CHAIN_ID,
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
  process.stderr.write("unsupported fake docker command: " + cmd.join(" ") + "\\n");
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
      origin: ORIGIN,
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
        allowedOrigins: [
          ORIGIN,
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
        origin: ORIGIN,
        upstream: `https://127.0.0.1:${httpsPort}`,
        upstreamServerName: new URL(ORIGIN).hostname,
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
    const signedBindingPolicy = signRecord(
      bindingPolicyBody,
      releaseTrust,
      releasePkcs8,
    );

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
      transport: http(chain.deployment.rpcUrl, {
        retryCount: 0,
        fetchFn: fixtureFetch,
      }),
      cacheTime: 0,
    });
    const bindBaseNowMs = Date.now();
    const binderChainBase = {
      client: binderChainClient,
      send: communityIpfsTransport(chain.deployment, fixtureFetch),
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: 3600n,
      deployment: directoryDeployment,
      registrar: registrarAccount.address.toLowerCase() as Address,
      registrarRevision: 1n,
    };
    const makeBinder = (clockNow: () => number) =>
      createWeb2RuntimeBinder(
        {
          bootstrap: signedBootstrap,
          trust: releaseTrust,
          policy: signedBindingPolicy,
          lease,
          chain: binderChainBase,
          now: clockNow,
          signRelease: async (body) => signRecord(body, releaseTrust, releasePkcs8),
          signApplicationRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signAdmission: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signProfile: async (body) => signRecord(body, releaseTrust, releasePkcs8),
        },
        wizardStateDir,
      );
    const binder = await makeBinder(() => bindBaseNowMs);

    const enrollmentId = hashText("web2-launch-enrollment-1");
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

    // Verify expected rev-2 private-practice enrollment succeeds AND adverse
    // revisions (baseline Song-only, wrong learningContract, unsupported
    // principal rotation in policy/binding, real on-chain publisher rotation,
    // and unexpected configurationRevision) are refused.
    const verifiedRev2 = await authenticateWeb2Enrollment(
      {
        ...binderChainBase,
        privatePracticeRevision: {
          learningContract: chain.learning.address,
          configurationRevision: 2,
        },
      },
      boundDraft,
    );
    assert.equal(verifiedRev2.configurationRevision, 2);
    assert.throws(
      () =>
        web2PrivatePracticeRevisionBinding({
          ...privatePracticePolicy,
          approvedController: learnerAccount.address.toLowerCase() as Address,
        } as unknown as Web2PrivatePracticePolicySelection),
      /web2_private_practice_principal_rotation_unsupported/,
      "signed policy must explicitly reject unsupported controller rotation before binding",
    );
    assert.throws(
      () =>
        web2PrivatePracticeRevisionBinding({
          ...privatePracticePolicy,
          approvedPublisher: learnerAccount.address.toLowerCase() as Address,
        } as unknown as Web2PrivatePracticePolicySelection),
      /web2_private_practice_principal_rotation_unsupported/,
      "signed policy must explicitly reject unsupported publisher rotation before binding",
    );
    await assert.rejects(
      () =>
        authenticateWeb2Enrollment(
          {
            ...binderChainBase,
            privatePracticeRevision: {
              learningContract: chain.learning.address,
              controller: learnerAccount.address.toLowerCase() as Address,
              configurationRevision: 2,
            } as unknown as {
              learningContract: Address;
              configurationRevision: number;
            },
          },
          boundDraft,
        ),
      /private_practice_principal_rotation_unsupported/,
      "enrollment authority must explicitly reject unsupported principal rotation overrides",
    );
    await assert.rejects(
      () => authenticateWeb2Enrollment(binderChainBase, boundDraft),
      /install_current_authority_changed/,
      "baseline Song-only enrollment must refuse a rev-2 community",
    );
    await assert.rejects(
      () =>
        authenticateWeb2Enrollment(
          {
            ...binderChainBase,
            privatePracticeRevision: {
              learningContract: "0x0000000000000000000000000000000000001234",
              configurationRevision: 2,
            },
          },
          boundDraft,
        ),
      /install_current_authority_changed/,
      "private-practice enrollment must refuse mismatched learningRecords contract",
    );
    await assert.rejects(
      () =>
        authenticateWeb2Enrollment(
          {
            ...binderChainBase,
            privatePracticeRevision: {
              learningContract: chain.learning.address,
              configurationRevision: 2,
            },
          },
          chain.rotatedDraft,
        ),
      /install_current_authority_changed/,
      "private-practice enrollment must refuse real on-chain publisher rotation between rev 1 and rev 2",
    );
    await assert.rejects(
      () =>
        authenticateWeb2Enrollment(
          {
            ...binderChainBase,
            privatePracticeRevision: {
              learningContract: chain.learning.address,
              configurationRevision: 3,
            },
          },
          boundDraft,
        ),
      /install_current_authority_changed/,
      "private-practice enrollment must refuse unexpected configurationRevision",
    );

    const boundHost = await binder.bind(boundDraft);
    const boundGraph = boundHost.release.body.graph;

    // Crash-recovery / clock-advance check: creating a second binder instance
    // with clock advanced by 2 minutes must validate the persisted binding
    // intent deterministically and return the exact same graph digest.
    const recoveredBinder = await makeBinder(() => bindBaseNowMs + 120_000);
    const recoveredHost = await recoveredBinder.bind(boundDraft);
    assert.equal(
      canonicalDigest(recoveredHost.release.body.graph),
      canonicalDigest(boundGraph),
      "binder recovery after clock advance must reproduce exact graph digest",
    );

    // Verify the emitted FullRelease produced by createWeb2RuntimeBinder carries
    // real operator + dance-renderer actor services, module & secret embeds, and
    // COMMUNITY_SPEECH_SERVICE on both application and operator, with zero
    // ELEVENLABS_API_KEY anywhere in the emitted graph or rendered workerd config.
    const operatorActor = boundGraph.actors.find((a) => a.service === "operator");
    const rendererActor = boundGraph.actors.find(
      (a) => a.service === "dance-renderer",
    );
    assert.ok(operatorActor, "emitted FullRelease graph must include operator actor");
    assert.ok(rendererActor, "emitted FullRelease graph must include dance-renderer actor");
    assert.equal(operatorActor.module, "operator.mjs");
    assert.equal(rendererActor.module, "dance-renderer.mjs");
    assert.ok(
      operatorActor.bindings.some(
        (b) => b.name === "COMMUNITY_SPEECH_SERVICE" && b.service === "community-speech",
      ),
      "operator actor must bind COMMUNITY_SPEECH_SERVICE",
    );
    assert.ok(
      operatorActor.bindings.some(
        (b) => b.name === "PRIVATE_KEY" && b.file === operatorKeyFile,
      ),
      "operator actor must embed PRIVATE_KEY from file",
    );
    const renderedLaunchConfig = renderFullNativeConfig(
      boundGraph,
      "serve",
      "1".repeat(64),
      undefined,
      boundGraph.socket,
      true,
      true,
    );
    assert.equal(renderedLaunchConfig.includes("ELEVENLABS_API_KEY"), false);
    assert.equal(
      (renderedLaunchConfig.match(/COMMUNITY_SPEECH_SERVICE/g) ?? []).length,
      2,
      "both application and operator must receive COMMUNITY_SPEECH_SERVICE",
    );

    // Persist web2-original.json and web2-launch.json exactly as web2-local-installation.ts writes them.
    const targetDigest = web2TargetDigest(
      bindingPolicyBody.target,
      bindingPolicyBody.ingress,
      bindingPolicyBody.nativeRuntimeDirectory,
    );
    const installPlanBody: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId: "web2-" + enrollmentId.slice(2),
      installationId: chain.installationId,
      durableScope,
      generation: bindingPolicyBody.generation,
      draft: boundDraft,
      releaseArtifactDigest: boundHost.release.body.artifactDigest,
      releaseSourceDigest: boundHost.release.body.sourceDigest,
      targetDigest,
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
    const signedPlan = signRecord(installPlanBody, releaseTrust, releasePkcs8);
    await writeFile(
      join(planDir, "web2-original.json"),
      JSON.stringify(signedPlan) + "\n",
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

    const databaseRoot = boundGraph.stateRoots.database!;
    const objectsRoot = boundGraph.stateRoots.objects!;

    // Launch the UNCHANGED emitted package (`full-launch.mjs` compiled from
    // `deploy/linux/web2-launch.ts`) alongside the real host speech socket
    // (`openInstalledCommunitySpeech`). Every request goes over real TLS HTTPS
    // or real TLS WSS to `workerd`'s listener.
    async function bootInstalledRuntime() {
      const speech = await openInstalledCommunitySpeech(
        wizardStateDir,
        {
          policy: signedBindingPolicy,
          trust: releaseTrust,
          lease,
        },
        {
          channel: keyClient,
          keyRef: "speech-master-key",
          keyGeneration: 1,
          send: fakeElevenLabsHttp,
        },
      );
      const launchChild = spawn(
        process.execPath,
        [join(releaseRoot, "full-launch.mjs"), launchConfigPath],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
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
            assert.equal(
              res.code,
              0,
              `full-launch.mjs unclean exit (${res.code}/${res.signal}):\n${launchLogs}`,
            );
          }
        } finally {
          await speech.close();
          speech.vault.dispose();
        }
      };

      // Wait until workerd's gateway opens on the real HTTPS listener.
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
            ORIGIN,
            tls.certPem,
            "/api/capabilities",
          );
          if (probe.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // Listener not open yet.
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!ready) {
        await closeRuntime();
        throw new Error(`workerd HTTPS listener never became ready:\n${launchLogs}`);
      }

      async function call(path: string, init: RequestInit = {}) {
        return callHttpsListener(httpsPort, ORIGIN, tls.certPem, path, init);
      }

      async function waitForMediaReady(mediaId: string) {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const row = await readSqliteRow<{
            state: string;
            body: string;
          }>(
            databaseRoot,
            "SELECT state, body FROM community_media WHERE community_id=? AND id=?",
            [chain.communityId, mediaId],
          );
          if (row?.state === "ready") {
            const parsed = JSON.parse(row.body) as { sealedAt?: number };
            return { state: row.state, sealedAt: parsed.sealedAt ?? null };
          }
          if (row?.state === "failed") {
            throw new Error(`media render failed: ${row.body}`);
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error(`media render timed out for ${mediaId}`);
      }

      return {
        call,
        waitForMediaReady,
        close: closeRuntime,
        setSafeBlockLag: (lag: number) => {
          rpcProxy.setSafeBlockLag(lag);
        },
      };
    }

    // Boot 1 (fresh empty stateRoots): prove full-launch.mjs runs
    // maintenance.bootstrap.mjs (`phase("initialize")`) + `phase("serve")`
    // cleanly from zero state and serves `/api/capabilities` + `/api/feed`.
    let rt = await bootInstalledRuntime();
    let disposed = false;
    cleanups.push(async () => {
      if (!disposed) await rt.close();
    });

    const freshCapRes = await rt.call("/api/capabilities");
    assert.equal(freshCapRes.status, 200, await freshCapRes.clone().text());
    const freshFeedRes = await rt.call("/api/feed");
    assert.equal(freshFeedRes.status, 200, await freshFeedRes.clone().text());
    await rt.close();
    disposed = true;

    // Seed the pre-published song's R2 stems and host Dance selection rows into
    // the real workerd stateRoots (representing the song already published on anvil).
    const vocalKey = `stems/${chain.songPostId}/vocals.mp3`;
    const instKey = `stems/${chain.songPostId}/instrumental.mp3`;
    const authorAcctId = publicId();
    const songAuthorId = hashJson({
      schema: "pirate.author/1",
      communityId: chain.communityId,
      wallet: publisherAccount.address.toLowerCase(),
    });
    const seedTmpDir = await mkdtemp(join("/tmp", "pw2-seed-"));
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
            "sub_launch_1",
            authorAcctId,
            songAuthorId,
            chain.songPostId,
            "idem_launch_1",
            hashText("req_launch_1"),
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
            "sub_launch_1",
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
            "sub_launch_1",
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
            "job_launch_1",
            "sub_launch_1",
            hashText("job_launch_1"),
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
            "job_launch_1",
            JSON.stringify({ communityId: chain.communityId }),
            hashText("intent_launch_1"),
            hashText("reservation_launch_1"),
            "complete",
            "{}",
          ],
        },
      ],
    });

    // Boot 2: launch unchanged full-launch.mjs for the three live journeys.
    // Note: ZERO manual dance_host_* rows were written above; Dance policy
    // context, audio probe, song key, and song selection are prepared strictly
    // through the authorized HTTP path (POST /api/dance/songs/:postId).
    rt = await bootInstalledRuntime();
    disposed = false;

    // 6. Verify /api/capabilities before authorized Dance preparation reports
    //    Study and Karaoke active while keeping Dance unready (unauthenticated
    //    GET must never mutate dance_host_context).
    const capBeforeDanceRes = await rt.call("/api/capabilities");
    assert.equal(
      capBeforeDanceRes.status,
      200,
      await capBeforeDanceRes.clone().text(),
    );
    const capBeforeDance = (await capBeforeDanceRes.json()) as {
      membership?: boolean;
      study: boolean;
      studyRuntime?: string;
      learningServiceMode?: string;
      rewards?: boolean;
      dance?: { version: string };
    };
    assert.equal(capBeforeDance.membership, false);
    assert.equal(capBeforeDance.study, true);
    assert.equal(capBeforeDance.studyRuntime, "private-v5");
    assert.equal(capBeforeDance.learningServiceMode, "internal");
    assert.equal(capBeforeDance.rewards, true);
    assert.equal(
      capBeforeDance.dance,
      undefined,
      "unauthenticated /api/capabilities must not fabricate dance_host_context",
    );

    // 7. Sign in learner and authorized second operator (reviewer/controller).
    async function signIn(acct: typeof learnerAccount) {
      const chRes = await rt.call("/api/auth/challenge", {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ address: acct.address }),
      });
      assert.equal(chRes.status, 200, await chRes.clone().text());
      const ch = (await chRes.json()) as { id: string; message: string };
      const sig = await acct.signMessage({ message: ch.message });
      const verRes = await rt.call("/api/auth/verify", {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ id: ch.id, signature: sig }),
      });
      assert.equal(verRes.status, 200, await verRes.clone().text());
      const cookie = verRes.headers.get("set-cookie")!.split(";")[0]!;
      const { csrf } = (await verRes.json()) as { csrf: string };
      const meRes = await rt.call("/api/session", { headers: { cookie } });
      assert.equal(meRes.status, 200, await meRes.clone().text());
      const me = (await meRes.json()) as {
        authenticated: boolean;
        authorId: string;
      };
      assert.equal(me.authenticated, true);
      const acctRow = await readSqliteRow<{ account_id: string }>(
        databaseRoot,
        "SELECT account_id FROM community_accounts WHERE author_id=?",
        [me.authorId],
      );
      assert.ok(acctRow?.account_id);
      return {
        account: acct,
        wallet: acct.address.toLowerCase(),
        accountId: acctRow.account_id,
        cookie,
        csrf,
      };
    }

    const learner = await signIn(learnerAccount);
    const singer2Account = privateKeyToAccount(
      `0x${randomBytes(32).toString("hex")}` as Hex,
    );
    const singer2 = await signIn(singer2Account);
    const reviewer = await signIn(controllerAccount);

    // 7b. Prepare Dance policy context and select the prepublished song strictly
    //     through the normal authorized HTTP endpoint (no manual Dance SQL):
    //     - unauthorized learner is refused 403 without mutating state
    //     - authorized controller prepares dance_host_context + probe + song key + selection
    //     - repeat is idempotent (preserves revisions)
    //     - conflicting interval is refused 409 preserving existing state
    const danceAuthHeaders = (u: typeof learner) => ({
      origin: ORIGIN,
      cookie: u.cookie,
      "x-csrf-token": u.csrf,
      "x-dance-account": u.accountId,
      "content-type": "application/json",
    });
    const unauthSelectRes = await rt.call(`/api/dance/songs/${chain.songPostId}`, {
      method: "POST",
      headers: danceAuthHeaders(learner),
      body: JSON.stringify({ startSample: 0, durationSamples: 7 * 48_000 }),
    });
    assert.equal(
      unauthSelectRes.status,
      403,
      await unauthSelectRes.clone().text(),
    );
    assert.deepEqual(await unauthSelectRes.json(), {
      error: "dance_song_selection_forbidden",
    });

    const selectSongRes = await rt.call(`/api/dance/songs/${chain.songPostId}`, {
      method: "POST",
      headers: danceAuthHeaders(reviewer),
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
    assert.equal(selectedSong.selectionRevision, 1);
    assert.ok(selectedSong.contextRevision >= 2);

    const repeatSelectRes = await rt.call(`/api/dance/songs/${chain.songPostId}`, {
      method: "POST",
      headers: danceAuthHeaders(reviewer),
      body: JSON.stringify({ startSample: 0, durationSamples: 7 * 48_000 }),
    });
    assert.equal(
      repeatSelectRes.status,
      200,
      await repeatSelectRes.clone().text(),
    );
    const repeatedSong = (await repeatSelectRes.json()) as {
      contextRevision: number;
      selectionRevision: number;
    };
    assert.equal(repeatedSong.selectionRevision, selectedSong.selectionRevision);
    assert.equal(repeatedSong.contextRevision, selectedSong.contextRevision);

    const conflictSelectRes = await rt.call(
      `/api/dance/songs/${chain.songPostId}`,
      {
        method: "POST",
        headers: danceAuthHeaders(reviewer),
        body: JSON.stringify({ startSample: 4800, durationSamples: 7 * 48_000 }),
      },
    );
    assert.equal(
      conflictSelectRes.status,
      409,
      await conflictSelectRes.clone().text(),
    );
    assert.deepEqual(await conflictSelectRes.json(), {
      error: "dance_selection_binding_changed",
    });

    // Now /api/capabilities reports Study, Karaoke, AND Dance active.
    const capRes = await rt.call("/api/capabilities");
    assert.equal(capRes.status, 200, await capRes.clone().text());
    const cap = (await capRes.json()) as {
      membership?: boolean;
      study: boolean;
      studyRuntime?: string;
      learningServiceMode?: string;
      dance?: { version: string };
    };
    assert.equal(cap.membership, false);
    assert.equal(cap.study, true);
    assert.equal(cap.studyRuntime, "private-v5");
    assert.equal(cap.learningServiceMode, "internal");
    assert.equal(cap.dance?.version, "pirate.dance-capability/2");

    // 8. Open the published song and align lyrics with fake ElevenLabs.
    const postsRes = await rt.call("/api/feed");
    assert.equal(postsRes.status, 200);
    const postsBody = (await postsRes.json()) as {
      posts: Array<{ manifest: { postId: string } }>;
    };
    assert.ok(
      postsBody.posts.some((p) => p.manifest.postId === chain.songPostId),
      "published song visible on /api/feed",
    );

    const alignReq: AlignmentRequest = {
      schema: "pirate.song-alignment-request/1",
      communityId: chain.communityId,
      postId: chain.songPostId,
      lyricsRevision: chain.lyricsManifest.revision,
      lyricsSha256: chain.lyricsPin.sha256,
      vocalSha256: chain.audio.sha256,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    };
    const alignSig = await controllerAccount.signMessage({
      message: alignmentRequestMessage(alignReq),
    });
    const alignRes = await rt.call("/api/operator/song-alignment", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ request: alignReq, signature: alignSig }),
    });
    assert.equal(alignRes.status, 200, await alignRes.clone().text());
    assert.equal(
      ((await alignRes.json()) as { state: string }).state,
      "complete",
    );

    const karaokeManifestRes = await rt.call(
      `/api/public/posts/${chain.songPostId}/karaoke`,
    );
    assert.equal(
      karaokeManifestRes.status,
      200,
      await karaokeManifestRes.clone().text(),
    );
    const karaokeManifest = (await karaokeManifestRes.json()) as KaraokeManifest;
    assert.equal(
      karaokeManifest.lines.length,
      expectedKaraokeManifest.lines.length,
    );

    // Confirm Web2 private Karaoke refuses consent/enrollment endpoints (rulings in force).
    const consentRefusal = await rt.call("/api/karaoke/consent", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: learner.cookie,
        "x-csrf-token": learner.csrf,
        "x-study-account": learner.wallet,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ticketId: hashText("unused"), signature: "0x00" }),
    });
    assert.equal(consentRefusal.status, 409);

    // 9. Complete a Study spoken answer on the published song over real HTTPS.
    const studyHeaders = {
      origin: ORIGIN,
      cookie: learner.cookie,
      "x-csrf-token": learner.csrf,
      "x-study-account": learner.wallet,
    };
    const studySongRes = await rt.call(
      `/api/study/song?postId=${chain.songPostId}`,
      {
        headers: {
          cookie: learner.cookie,
          "x-study-account": learner.wallet,
        },
      },
    );
    assert.equal(studySongRes.status, 200, await studySongRes.clone().text());
    const studySong = (await studySongRes.json()) as { song: unknown };

    const startLessonRes = await rt.call("/api/study/lessons", {
      method: "POST",
      headers: { ...studyHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "study-req-launch-1",
        song: studySong.song ?? studySong,
      }),
    });
    assert.equal(
      startLessonRes.status,
      200,
      await startLessonRes.clone().text(),
    );
    const startedLesson = (await startLessonRes.json()) as StudyLesson;
    const studyLessonId = startedLesson.lessonId;

    const openAttemptRes = await rt.call(
      `/api/study/lessons/${studyLessonId}/attempts`,
      {
        method: "POST",
        headers: { ...studyHeaders, "content-type": "application/json" },
        body: JSON.stringify({ presentationNumber: 1, takeNumber: 1 }),
      },
    );
    assert.equal(
      openAttemptRes.status,
      200,
      await openAttemptRes.clone().text(),
    );
    const openedStudyAttempt = (await openAttemptRes.json()) as {
      attempt: StudyAttempt;
      lesson: StudyLesson;
    };
    const fakeStudyAudio = new Uint8Array(40_000);
    fakeStudyAudio.set([0x1a, 0x45, 0xdf, 0xa3]);
    const studySubmitRes = await rt.call(
      `/api/study/lessons/${studyLessonId}/attempts/${openedStudyAttempt.attempt.attemptId}/audio`,
      {
        method: "PUT",
        headers: {
          ...studyHeaders,
          "content-type": "audio/webm",
          "x-study-duration-ms": "1000",
        },
        body: fakeStudyAudio,
      },
    );
    assert.equal(
      studySubmitRes.status,
      200,
      await studySubmitRes.clone().text(),
    );
    const studyGraded = (await studySubmitRes.json()) as StudyLessonSubmission;
    assert.equal(studyGraded.attempt.state, "assessed");
    assert.equal(studyGraded.lesson.progress.firstPassCorrect, 1);

    // 10. Attach a 1-ticket simulated Megapot song reward offer over the real
    //     installed HTTPS listener, then complete TWO actual fake-mic Karaoke
    //     takes (Singer 1 high score, Singer 2 genuine low score <70%) inside
    //     the live offer window over real HTTPS/WSS (`wss://community.example/attempt`).
    const rewardHeaders = (u: typeof learner) => ({
      origin: ORIGIN,
      cookie: u.cookie,
      "x-csrf-token": u.csrf,
      "content-type": "application/json",
    });
    const rewardOfferId = "offer_installed_01";
    const rewardOpensAt = Date.now() + 1000;
    const rewardCutoffAt = rewardOpensAt + 35_000;
    const attachOfferRes = await rt.call("/api/operator/rewards/offers", {
      method: "POST",
      headers: rewardHeaders(reviewer),
      body: JSON.stringify({
        offerId: rewardOfferId,
        drawingId: "1",
        songKey: chain.songKey,
        opensAt: rewardOpensAt,
        cutoffAt: rewardCutoffAt,
        purchaseHash: hashText("installed-sim-megapot-purchase-1"),
        ticketIds: ["1"],
      }),
    });
    assert.equal(
      attachOfferRes.status,
      200,
      await attachOfferRes.clone().text(),
    );
    if (Date.now() < rewardOpensAt + 100) {
      await new Promise((r) => setTimeout(r, rewardOpensAt + 100 - Date.now()));
    }

    const ticketRes = await rt.call("/api/karaoke/tickets", {
      method: "POST",
      headers: { ...studyHeaders, "content-type": "application/json" },
      body: JSON.stringify({ postId: chain.songPostId }),
    });
    assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
    const ticketData = (await ticketRes.json()) as {
      ticket: { body: { ticketId: Hex } };
      proof: Hex;
      socketUrl: string;
    };
    const ticketId = ticketData.ticket.body.ticketId;
    assert.equal(ticketData.socketUrl, `${ORIGIN.replace(/^https:/, "wss:")}/attempt`);

    const attemptSocket = await openHttpsKaraokeSocket(
      httpsPort,
      ORIGIN,
      tls.certPem,
      ticketId,
      ticketData.proof,
    );
    const attemptStart = attemptSocket.ready.attemptStart as {
      body: { attemptId: Hex; startedAt: number };
    };
    assert.ok(attemptStart?.body?.attemptId, JSON.stringify(attemptSocket.ready));
    const lastLineEndMs = karaokeManifest.lines.at(-1)!.endMs;
    const attemptId = attemptStart.body.attemptId;
    let seq = 0;
    for (let ms = 0; ms <= lastLineEndMs + 500; ms += 100) {
      seq += 1;
      attemptSocket.ws.send(
        Buffer.from(
          encodeKaraokeBinaryFrame({
            protocolVersion: 1,
            sessionId: ticketId,
            attemptId,
            sequence: seq,
            type: "audio_chunk",
            chunkId: seq,
            pcm16: new ArrayBuffer(3200),
            sampleRate: 16000,
            songStartMs: ms,
            songEndMs: ms + 100,
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 5));
    }
    const songEndAtMs =
      attemptStart.body.startedAt * 1000 + Math.ceil(lastLineEndMs) + 250;
    if (songEndAtMs > Date.now()) {
      await new Promise((r) => setTimeout(r, songEndAtMs - Date.now()));
    }
    attemptSocket.sendJson({ type: "finish" });
    await new Promise((r) => setTimeout(r, 500));
    attemptSocket.close();

    // Poll `/api/karaoke/attempt` through the real HTTPS listener until the
    // live-clock operator finalizes the attempt (song duration + payment grace + completion grace).
    let karaokeRead:
      | {
          state: string;
          result: { body: KaraokeResultBody };
          record: { consent: unknown };
        }
      | undefined;
    const karaokeDeadline = Date.now() + 40_000;
    while (Date.now() < karaokeDeadline) {
      const karaokeReadRes = await rt.call(
        `/api/karaoke/attempt?postId=${chain.songPostId}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-study-account": learner.wallet,
          },
        },
      );
      assert.equal(
        karaokeReadRes.status,
        200,
        await karaokeReadRes.clone().text(),
      );
      const view = (await karaokeReadRes.json()) as {
        state: string;
        result?: { body: KaraokeResultBody };
        record?: { consent: unknown };
      };
      if (view.state === "finished" && view.result && view.record) {
        karaokeRead = {
          state: view.state,
          result: view.result,
          record: view.record,
        };
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(karaokeRead, "Karaoke attempt did not reach finished state");
    assert.ok(
      speechWsHits >= 1,
      `expected local ElevenLabs realtime WS fixture hit via workerd egress, got ${speechWsHits}`,
    );
    assert.equal(karaokeRead.state, "finished");
    assert.equal(karaokeRead.record.consent, null);
    assert.ok(karaokeRead.result.body.lines.length > 0);
    assert.equal(
      karaokeRead.result.body.lines.every(
        (l) => l.status === "assessed" && (l.scoreBps ?? 0) >= 8000,
      ),
      true,
      "all Karaoke lines should be assessed with passing scores from fake mic stream",
    );
    assert.ok(
      speechProxyHits >= 3,
      `expected >=3 host speech-vault proxy calls (alignment, Study STT, Karaoke token mint), got ${speechProxyHits}`,
    );

    // 10b. Complete Singer 2's genuine low-scoring fake-mic Karaoke take over
    //      the same real installed HTTPS/WSS listener inside the live window.
    const singer2StudyHeaders = {
      origin: ORIGIN,
      cookie: singer2.cookie,
      "x-csrf-token": singer2.csrf,
      "x-study-account": singer2.wallet,
    };
    const ticket2Res = await rt.call("/api/karaoke/tickets", {
      method: "POST",
      headers: { ...singer2StudyHeaders, "content-type": "application/json" },
      body: JSON.stringify({ postId: chain.songPostId }),
    });
    assert.equal(ticket2Res.status, 200, await ticket2Res.clone().text());
    const ticket2Data = (await ticket2Res.json()) as {
      ticket: { body: { ticketId: Hex } };
      proof: Hex;
    };
    const ticket2Id = ticket2Data.ticket.body.ticketId;
    const attempt2Socket = await openHttpsKaraokeSocket(
      httpsPort,
      ORIGIN,
      tls.certPem,
      ticket2Id,
      ticket2Data.proof,
    );
    const attempt2Start = attempt2Socket.ready.attemptStart as {
      body: { attemptId: Hex; startedAt: number };
    };
    assert.ok(attempt2Start?.body?.attemptId);
    let seq2 = 0;
    for (let ms = 0; ms <= lastLineEndMs + 500; ms += 100) {
      seq2 += 1;
      attempt2Socket.ws.send(
        Buffer.from(
          encodeKaraokeBinaryFrame({
            protocolVersion: 1,
            sessionId: ticket2Id,
            attemptId: attempt2Start.body.attemptId,
            sequence: seq2,
            type: "audio_chunk",
            chunkId: seq2,
            pcm16: new ArrayBuffer(3200),
            sampleRate: 16000,
            songStartMs: ms,
            songEndMs: ms + 100,
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 5));
    }
    const song2EndAtMs =
      attempt2Start.body.startedAt * 1000 + Math.ceil(lastLineEndMs) + 250;
    if (song2EndAtMs > Date.now()) {
      await new Promise((r) => setTimeout(r, song2EndAtMs - Date.now()));
    }
    attempt2Socket.sendJson({ type: "finish" });
    await new Promise((r) => setTimeout(r, 500));
    attempt2Socket.close();

    let karaoke2Read: { state: string; result: { body: KaraokeResultBody } } | undefined;
    const karaoke2Deadline = Date.now() + 40_000;
    while (Date.now() < karaoke2Deadline) {
      const res = await rt.call(`/api/karaoke/attempt?postId=${chain.songPostId}`, {
        headers: { cookie: singer2.cookie, "x-study-account": singer2.wallet },
      });
      assert.equal(res.status, 200, await res.clone().text());
      const view = (await res.json()) as {
        state: string;
        result?: { body: KaraokeResultBody };
      };
      if (view.state === "finished" && view.result) {
        karaoke2Read = { state: view.state, result: view.result };
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(karaoke2Read, "Singer 2 Karaoke attempt did not reach finished state");
    assert.ok(
      karaoke2Read.result.body.lines.some((l) => l.status === "assessed"),
      "Singer 2 must have genuine assessed lines",
    );
    assert.ok(
      (karaoke2Read.result.body.rewardScoreBps ?? 10000) < 7000,
      `Singer 2 take should be genuinely low-scoring (<7000 bps), got ${karaoke2Read.result.body.rewardScoreBps}`,
    );

    // 10c. Close offer after real cutoff, settle (verifying equal shares + retry
    //      preserving settled_at), fund via simulated cross-chain conversion,
    //      verify+claim+pay Singer 1 over real HTTPS/workerd egress, and open
    //      Singer 2's pending palm intent BEFORE crossing the 30-day boundary.
    if (Date.now() < rewardCutoffAt + 300) {
      await new Promise((r) => setTimeout(r, rewardCutoffAt + 300 - Date.now()));
    }
    // Because offer_installed_01 omits explicit resultSources on this combined
    // Study+Karaoke+Dance install, it pins both Karaoke and Dance with
    // closureVersion=1 and must wait for a confirmed chain cutoff on Anvil.
    const preSealOverviewRes = await rt.call("/api/operator/rewards", {
      headers: { cookie: reviewer.cookie },
    });
    assert.equal(
      preSealOverviewRes.status,
      200,
      await preSealOverviewRes.clone().text(),
    );
    const preSealOverview = (await preSealOverviewRes.json()) as {
      closeReadiness: { offers: Record<string, { state: string }> };
    };
    assert.equal(
      preSealOverview.closeReadiness.offers[rewardOfferId]?.state,
      "awaiting_confirmation",
    );
    const preSealCloseRes = await rt.call(
      `/api/operator/rewards/offers/${rewardOfferId}/close`,
      { method: "POST", headers: rewardHeaders(reviewer), body: "{}" },
    );
    assert.equal(preSealCloseRes.status, 409);
    assert.match(await preSealCloseRes.text(), /reward_cutoff_not_confirmed/);

    // Advance Anvil with one block strictly inside [rewardOpensAt, rewardCutoffAt)
    // and one block at/after rewardCutoffAt (waiting for wall clock so Anvil stays
    // aligned with Date.now() for subsequent Dance verdict steps).
    const latestBeforeCutoff = await anvil.client.getBlock({ blockTag: "latest" });
    const latestTs = Number(latestBeforeCutoff.timestamp);
    const openSec = Math.ceil(rewardOpensAt / 1000);
    const cutoffSec = Math.ceil(rewardCutoffAt / 1000);
    const inWindowTs = Math.max(latestTs + 1, openSec);
    assert.ok(
      inWindowTs * 1000 < rewardCutoffAt,
      `expected in-window Anvil timestamp < rewardCutoffAt (${inWindowTs * 1000} vs ${rewardCutoffAt})`,
    );
    const postCutoffTs = Math.max(inWindowTs + 1, cutoffSec);
    if (Date.now() < postCutoffTs * 1000 + 100) {
      await new Promise((r) =>
        setTimeout(r, postCutoffTs * 1000 + 100 - Date.now()),
      );
    }
    await anvil.rpc("evm_setNextBlockTimestamp", [inWindowTs]);
    await anvil.rpc("evm_mine", []);
    await anvil.rpc("evm_setNextBlockTimestamp", [postCutoffTs]);
    await anvil.rpc("evm_mine", []);

    const postSealOverviewRes = await rt.call("/api/operator/rewards", {
      headers: { cookie: reviewer.cookie },
    });
    assert.equal(
      postSealOverviewRes.status,
      200,
      await postSealOverviewRes.clone().text(),
    );
    const postSealOverview = (await postSealOverviewRes.json()) as {
      closeReadiness: { offers: Record<string, { state: string }> };
    };
    assert.equal(
      postSealOverview.closeReadiness.offers[rewardOfferId]?.state,
      "ready",
    );

    const closeOfferRes = await rt.call(
      `/api/operator/rewards/offers/${rewardOfferId}/close`,
      { method: "POST", headers: rewardHeaders(reviewer), body: "{}" },
    );
    assert.equal(
      closeOfferRes.status,
      200,
      await closeOfferRes.clone().text(),
    );
    const closedOffer = (await closeOfferRes.json()) as {
      state: string;
      entries: Array<{ accountId: string; wallet: string }>;
    };
    assert.equal(closedOffer.state, "closed");
    assert.deepEqual(
      closedOffer.entries.map((e) => e.accountId).sort(),
      [learner.accountId, singer2.accountId].sort(),
      "both Singer 1 (high score) and Singer 2 (genuine low score) must earn equal shares",
    );

    const settleOfferRes = await rt.call(
      `/api/operator/rewards/offers/${rewardOfferId}/settle`,
      { method: "POST", headers: rewardHeaders(reviewer), body: "{}" },
    );
    assert.equal(
      settleOfferRes.status,
      200,
      await settleOfferRes.clone().text(),
    );
    const settledOffer = (await settleOfferRes.json()) as {
      state: string;
      payoutAtomic: string;
      remainderAtomic: string;
      settledAt: number | null;
    };
    assert.equal(settledOffer.state, "settled");
    assert.equal(settledOffer.payoutAtomic, "10000000");
    assert.equal(settledOffer.remainderAtomic, "0");
    assert.equal(typeof settledOffer.settledAt, "number");
    const installedSettledAt = settledOffer.settledAt!;
    await new Promise((r) => setTimeout(r, 25));
    const retrySettleRes = await rt.call(
      `/api/operator/rewards/offers/${rewardOfferId}/settle`,
      { method: "POST", headers: rewardHeaders(reviewer), body: "{}" },
    );
    assert.equal(retrySettleRes.status, 200);
    assert.equal(
      ((await retrySettleRes.json()) as { settledAt: number | null }).settledAt,
      installedSettledAt,
    );

    // Simulated cross-chain conversion funds Singer 1's $5.00 share while the
    // ticket-buying wallet retains the remaining $5.00.
    const convTxHash = hashText("installed-sim-conversion-tx-1") as Hex;
    rewardsExternal.balances.set(rewardTicketWallet.toLowerCase(), 5_000_000n);
    rewardsExternal.balances.set(rewardPayoutWallet.toLowerCase(), 5_000_000n);
    rewardsExternal.recordTransfer({
      txHash: convTxHash,
      blockNumber: 95n,
      logIndex: 0,
      from: ("0x" + "79".repeat(20)) as Address,
      to: rewardPayoutWallet,
      amountAtomic: 5_000_000n,
    });
    const fundOfferRes = await rt.call("/api/operator/rewards/funding", {
      method: "POST",
      headers: rewardHeaders(reviewer),
      body: JSON.stringify({
        id: "conv_installed_01",
        kind: "conversion",
        hash: convTxHash,
        logIndex: 0,
        sourceUsdcAtomic: "5050000",
        sourceTransactionHash: hashText("installed-sim-base-usdc-1"),
        feeUsdcAtomic: "50000",
      }),
    });
    assert.equal(
      fundOfferRes.status,
      200,
      await fundOfferRes.clone().text(),
    );

    // Singer 1 completes simulated Very palm verification over real workerd egress,
    // claims their equal $5.00 share, and receives confirmed simulated payout.
    const s1CreditsRes = await rt.call("/api/rewards/credits", {
      headers: { cookie: learner.cookie },
    });
    assert.equal(s1CreditsRes.status, 200);
    const s1Credits = (await s1CreditsRes.json()) as { items: RewardCredit[] };
    assert.equal(s1Credits.items.length, 1);
    assert.equal(s1Credits.items[0]!.amount_atomic, "5000000");

    const s1IntentRes = await rt.call("/api/rewards/claim-verification-intents", {
      method: "POST",
      headers: rewardHeaders(learner),
      body: "{}",
    });
    assert.equal(s1IntentRes.status, 200, await s1IntentRes.clone().text());
    const s1Intent = (await s1IntentRes.json()) as {
      intent_id: string;
      launch_url: string;
    };
    rewardsExternal.completeVerySession(s1Intent.launch_url, "9001001");
    const s1CompleteRes = await rt.call(
      `/api/rewards/verification-intents/${s1Intent.intent_id}/complete`,
      { method: "POST", headers: rewardHeaders(learner), body: "{}" },
    );
    assert.equal(s1CompleteRes.status, 200, await s1CompleteRes.clone().text());
    assert.equal(((await s1CompleteRes.json()) as { state: string }).state, "verified");

    const s1ClaimRes = await rt.call(
      `/api/rewards/credits/${s1Credits.items[0]!.credit_id}/claim`,
      { method: "POST", headers: rewardHeaders(learner), body: "{}" },
    );
    assert.equal(s1ClaimRes.status, 200, await s1ClaimRes.clone().text());
    assert.equal(((await s1ClaimRes.json()) as { outcome: string }).outcome, "accepted");

    const s1PayPrepRes = await rt.call("/api/operator/rewards/payments", {
      method: "POST",
      headers: rewardHeaders(reviewer),
      body: JSON.stringify({
        id: "pay_installed_s1",
        accountId: learner.accountId,
      }),
    });
    assert.equal(s1PayPrepRes.status, 200, await s1PayPrepRes.clone().text());
    const s1Payment = (await s1PayPrepRes.json()) as RewardPayment;
    assert.equal(s1Payment.amountAtomic, "5000000");

    assert.equal(
      (
        await rt.call(
          `/api/operator/rewards/payments/${s1Payment.paymentId}/dispatch`,
          {
            method: "POST",
            headers: rewardHeaders(reviewer),
            body: JSON.stringify({ action: "pay", attemptId: "att_installed_1" }),
          },
        )
      ).status,
      200,
    );
    const s1PayTxHash = hashText("installed-sim-payout-tx-1") as Hex;
    rewardsExternal.recordGuardedPayout({
      txHash: s1PayTxHash,
      blockNumber: 101n,
      nonce: BigInt(s1Payment.guardNonce),
      recipient: learner.wallet as Address,
      amountAtomic: 5_000_000n,
    });
    assert.equal(
      (
        await rt.call(
          `/api/operator/rewards/payments/${s1Payment.paymentId}/transaction`,
          {
            method: "POST",
            headers: rewardHeaders(reviewer),
            body: JSON.stringify({
              attemptId: "att_installed_1",
              hash: s1PayTxHash,
            }),
          },
        )
      ).status,
      200,
    );
    const s1ReconcileRes = await rt.call(
      `/api/operator/rewards/payments/${s1Payment.paymentId}/reconcile`,
      { method: "POST", headers: rewardHeaders(reviewer), body: "{}" },
    );
    assert.equal(s1ReconcileRes.status, 200, await s1ReconcileRes.clone().text());
    assert.equal(
      ((await s1ReconcileRes.json()) as RewardPayment).state,
      "confirmed",
    );

    // Singer 2 opens a pending palm-verification intent BEFORE the 30-day boundary
    // (we will advance the offer past 30 days across the restart below and verify
    // that completing this already-open intent is refused without polling Very).
    const s2CreditsBeforeRes = await rt.call("/api/rewards/credits", {
      headers: { cookie: singer2.cookie },
    });
    assert.equal(s2CreditsBeforeRes.status, 200);
    const s2CreditsBefore = (await s2CreditsBeforeRes.json()) as {
      items: RewardCredit[];
    };
    assert.equal(s2CreditsBefore.items.length, 1);
    const singer2CreditId = s2CreditsBefore.items[0]!.credit_id;
    const s2OpenIntentRes = await rt.call(
      "/api/rewards/claim-verification-intents",
      { method: "POST", headers: rewardHeaders(singer2), body: "{}" },
    );
    assert.equal(s2OpenIntentRes.status, 200, await s2OpenIntentRes.clone().text());
    const s2OpenIntent = (await s2OpenIntentRes.json()) as {
      intent_id: string;
      launch_url: string;
    };
    rewardsExternal.completeVerySession(s2OpenIntent.launch_url, "9002002");

    // 11. Complete a Dance submission and second-operator verdict published
    //     through createCanonicalChainVerdictPublisher directly onto anvil.
    const danceHeaders = (u: typeof learner) => ({
      origin: ORIGIN,
      cookie: u.cookie,
      "x-csrf-token": u.csrf,
      "x-dance-account": u.accountId,
    });
    const catRes = await rt.call(
      `/api/dance/catalogue?songKey=${encodeURIComponent(chain.songKey)}`,
      {
        headers: {
          cookie: learner.cookie,
          "x-dance-account": learner.accountId,
        },
      },
    );
    assert.equal(catRes.status, 200, await catRes.clone().text());
    const cat = (await catRes.json()) as {
      choices: Array<{
        communityId: string;
        songKey: string;
        songRevision: number;
        audioSha256: string;
        reference: { id: string; revision: number } | null;
        offerId: string | null;
      }>;
      consent: {
        version: string;
        termsHash: string;
        publicityPolicyHash: string;
      };
    };
    assert.equal(cat.choices.length, 1);
    const choice = cat.choices[0]!;

    const capCreateRes = await rt.call("/api/dance/captures", {
      method: "POST",
      headers: {
        ...danceHeaders(learner),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "pirate.dance-capture-request/2",
        commandId: "cmd-launch-cap-1",
        target: {
          communityId: choice.communityId,
          songKey: choice.songKey,
          songRevision: choice.songRevision,
          audioSha256: choice.audioSha256,
          reference: choice.reference,
          offerId: choice.offerId,
        },
        publication: { kind: "private" },
        consent: {
          accepted: true,
          version: cat.consent.version,
          termsHash: cat.consent.termsHash,
          publicityPolicyHash: cat.consent.publicityPolicyHash,
        },
      }),
    });
    assert.equal(capCreateRes.status, 200, await capCreateRes.clone().text());
    const danceCapture = (await capCreateRes.json()) as PrivateCaptureV2;

    const videoBytes = new Uint8Array(2048).fill(0x42);
    const videoSha = await mediaSha256(videoBytes);
    const mediaCreateRes = await rt.call("/api/media", {
      method: "POST",
      headers: {
        ...danceHeaders(learner),
        "content-type": "application/json",
        "x-dance-capture-id": danceCapture.captureId,
        "x-dance-capture-hash": danceCapture.captureHash,
      },
      body: JSON.stringify({
        requestId: "req-launch-dance-media-1",
        purpose: "private-review",
        publicConsent: false,
        songKey: chain.songKey,
        songRevision: 1,
        recordingSha256: videoSha,
        bytes: videoBytes.byteLength,
        startSample: danceCapture.startSample,
        durationSamples: danceCapture.durationSamples,
      }),
    });
    assert.equal(
      mediaCreateRes.status,
      201,
      await mediaCreateRes.clone().text(),
    );
    const mediaCreated = (await mediaCreateRes.json()) as { id: string };

    const mediaUploadRes = await rt.call(`/api/media/${mediaCreated.id}/upload`, {
      method: "PUT",
      headers: danceHeaders(learner),
      body: videoBytes,
    });
    assert.equal(
      mediaUploadRes.status,
      200,
      await mediaUploadRes.clone().text(),
    );
    const mediaStateAfterDrain = await rt.waitForMediaReady(mediaCreated.id);
    assert.equal(
      mediaStateAfterDrain.state,
      "ready",
      `media not ready after queue delivery: ${JSON.stringify(mediaStateAfterDrain)}`,
    );
    assert.ok(
      rendererHits >= 1,
      `expected dance-renderer actor to invoke local renderer upstream fixture via workerd egress, got ${rendererHits}`,
    );
    assert.equal(typeof mediaStateAfterDrain.sealedAt, "number");
    const uploadSealedAtMs = mediaStateAfterDrain.sealedAt!;

    // Delay Submit past upload seal to prove the 7-day review deadline stays
    // anchored to server upload seal in both the receipt and on-chain registration.
    await new Promise((r) => setTimeout(r, 1200));

    const submitDanceRes = await rt.call("/api/dance/reviews", {
      method: "POST",
      headers: {
        ...danceHeaders(learner),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        commandId: "cmd-launch-dance-sub-1",
        captureId: danceCapture.captureId,
        mediaId: mediaCreated.id,
        recordingSha256: `0x${videoSha}`,
        showPubliclyIfPassed: false,
      }),
    });
    assert.equal(
      submitDanceRes.status,
      200,
      await submitDanceRes.clone().text(),
    );
    const danceReceipt = (await submitDanceRes.json()) as DanceReceipt;
    assert.equal(danceReceipt.reviewId, danceCapture.captureId);
    const reviewRowAfterSubmit = await readSqliteRow<{ receipt_json: string }>(
      databaseRoot,
      "SELECT receipt_json FROM dance_reviews WHERE review_id=?",
      [danceCapture.captureId],
    );
    assert.ok(reviewRowAfterSubmit?.receipt_json);
    const storedDanceReceipt = JSON.parse(reviewRowAfterSubmit.receipt_json) as {
      sealedAtMs: number;
      trustedSubmittedAtMs: number;
      reviewDeadlineMs: number;
    };
    assert.equal(storedDanceReceipt.sealedAtMs, uploadSealedAtMs);
    assert.ok(
      storedDanceReceipt.trustedSubmittedAtMs >= uploadSealedAtMs + 1000,
      `expected delayed submit after seal: ${JSON.stringify(storedDanceReceipt)}`,
    );
    assert.equal(
      storedDanceReceipt.reviewDeadlineMs,
      uploadSealedAtMs + 604_800_000,
      "receipt reviewDeadlineMs must be 7 days from upload seal",
    );

    const queueRes = await rt.call("/api/dance/queue", {
      headers: {
        cookie: reviewer.cookie,
        "x-dance-account": reviewer.accountId,
      },
    });
    assert.equal(queueRes.status, 200, await queueRes.clone().text());
    const queue = (await queueRes.json()) as DanceOperatorQueue;
    assert.ok(
      queue.items.some((item) => item.reviewId === danceCapture.captureId),
      "Dance submission appears in authorized second-operator queue",
    );

    const verdictRequestBody = JSON.stringify({
      commandId: "cmd-launch-verdict-1",
      revision: 1,
      verdict: "pass",
      consentVersion: chain.dancePolicy.reviewerConsent!.version,
    });

    // 11a. Chain time lagging recorded decision time: publisher must refuse
    //      retryably with 503 dance_chain_time_pending without mutating intentAcceptedAtMs.
    const chainLagRes = await rt.call(
      `/api/dance/reviews/${danceCapture.captureId}/verdict`,
      {
        method: "POST",
        headers: {
          ...danceHeaders(reviewer),
          "content-type": "application/json",
        },
        body: verdictRequestBody,
      },
    );
    assert.equal(chainLagRes.status, 503, await chainLagRes.clone().text());
    assert.deepEqual(await chainLagRes.json(), {
      error: "dance_chain_time_pending",
    });

    // Wait into the next wall-clock second and sync anvil so chainTime >= intentAcceptedAtMs
    // while keeping safeBlock.timestamp <= wallClock for readWeb2Community.
    await new Promise((r) => setTimeout(r, 1100));
    const latestBeforeCommit = await anvil.client.getBlock({ blockTag: "latest" });
    const commitBlockTs = Math.max(
      Number(latestBeforeCommit.timestamp) + 1,
      Math.floor(Date.now() / 1000),
    );
    await anvil.rpc("evm_setNextBlockTimestamp", [commitBlockTs]);
    await anvil.rpc("evm_mine", []);

    // 11b. Pending safe finality: when safe head lags behind the mined block,
    //      the canonical publisher must NOT return canonical:true/finality:safe
    //      or publish the verdict publicly; it fails retryably with 503.
    rt.setSafeBlockLag(1);
    const pendingFinalityRes = await rt.call(
      `/api/dance/reviews/${danceCapture.captureId}/verdict`,
      {
        method: "POST",
        headers: {
          ...danceHeaders(reviewer),
          "content-type": "application/json",
        },
        body: verdictRequestBody,
      },
    );
    assert.equal(
      pendingFinalityRes.status,
      503,
      await pendingFinalityRes.clone().text(),
    );
    assert.deepEqual(await pendingFinalityRes.json(), {
      error: "dance_verdict_finality_pending",
    });

    // Wait for wall clock to catch up past the 4 auto-mined anvil blocks so
    // readWeb2Community's evaluatedAt >= safeBlock.timestamp check passes.
    const latestAfterCommit = await anvil.client.getBlock({ blockTag: "latest" });
    const catchupMs =
      (Number(latestAfterCommit.timestamp) - Math.floor(Date.now() / 1000)) *
        1000 +
      300;
    if (catchupMs > 0) await new Promise((r) => setTimeout(r, catchupMs));

    const unconfirmedPublicRes = await rt.call(
      `/api/public/dance/verdicts?wallet=${encodeURIComponent(learner.wallet)}`,
    );
    assert.equal(
      unconfirmedPublicRes.status,
      200,
      await unconfirmedPublicRes.clone().text(),
    );
    assert.equal(
      ((await unconfirmedPublicRes.json()) as DancePublicVerdictsPage).items.length,
      0,
      "unconfirmed verdict must not appear on /api/public/dance/verdicts before safe finality",
    );

    // 11c. Advance wall clock and chain time, let safe head catch up, then replay
    //      the exact same verdict command: replay must reuse the original immutable
    //      intentAcceptedAtMs/commandHash with zero duplicate transaction.
    const blockBeforeReplay = await anvil.client.getBlockNumber();
    await new Promise((r) => setTimeout(r, 1100));
    const latestBeforeReplay = await anvil.client.getBlock({ blockTag: "latest" });
    const replayBlockTs = Math.max(
      Number(latestBeforeReplay.timestamp) + 1,
      Math.floor(Date.now() / 1000),
    );
    await anvil.rpc("evm_setNextBlockTimestamp", [replayBlockTs]);
    await anvil.rpc("evm_mine", []);
    const replayCatchupMs =
      (replayBlockTs - Math.floor(Date.now() / 1000)) * 1000 + 300;
    if (replayCatchupMs > 0) {
      await new Promise((r) => setTimeout(r, replayCatchupMs));
    }
    rt.setSafeBlockLag(0);

    const verdictRes = await rt.call(
      `/api/dance/reviews/${danceCapture.captureId}/verdict`,
      {
        method: "POST",
        headers: {
          ...danceHeaders(reviewer),
          "content-type": "application/json",
        },
        body: verdictRequestBody,
      },
    );
    assert.equal(verdictRes.status, 200, await verdictRes.clone().text());
    const committedVerdict = (await verdictRes.json()) as DanceReceipt;
    assert.equal(committedVerdict.reviewId, danceCapture.captureId);
    assert.equal(committedVerdict.commandId, "cmd-launch-verdict-1");
    assert.equal(
      await anvil.client.getBlockNumber(),
      blockBeforeReplay + 1n,
      "idempotent replay after finality must not mine a second transaction",
    );

    // Verify verdict AND exact seal-anchored reviewDeadlineMs directly on DanceVerdictsV2 on anvil!
    const expectedSubId = danceSubmissionId(
      chain.publicationSource.domain,
      learnerAccount.address.toLowerCase() as Address,
      danceCapture.captureId as Hex,
    );
    const [onChainVerdict, onChainReg] = await Promise.all([
      anvil.client.readContract({
        address: chain.dance.address,
        abi: danceVerdictsAbi,
        functionName: "verdicts",
        args: [expectedSubId],
      }),
      anvil.client.readContract({
        address: chain.dance.address,
        abi: danceVerdictsAbi,
        functionName: "registrationOf",
        args: [expectedSubId],
      }),
    ]);
    assert.equal(onChainVerdict[5], 1, "on-chain DanceVerdictsV2 category must be PASS (1)");
    assert.equal(
      onChainVerdict[3].toLowerCase(),
      reviewer.wallet,
      "on-chain DanceVerdictsV2 reviewer wallet must match second operator",
    );
    const decodedReg = decodeDanceRegistration(
      chain.publicationSource.domain,
      onChainReg[0],
      onChainReg[1],
      onChainReg[2],
    );
    assert.equal(
      decodedReg.submission.reviewDeadlineMs,
      BigInt(storedDanceReceipt.reviewDeadlineMs),
      "on-chain DanceVerdictsV2 reviewDeadlineMs must equal seal-anchored receipt deadline",
    );
    assert.equal(
      decodedReg.submission.trustedSubmittedAtMs,
      BigInt(storedDanceReceipt.trustedSubmittedAtMs),
      "on-chain DanceVerdictsV2 trustedSubmittedAtMs must equal receipt submit time",
    );

    // 12. Stop the running full-launch.mjs + host speech socket cleanly so we can
    //     inspect persisted SQLite rows, verify publisher refusal guards, and then
    //     restart UNCHANGED `full-launch.mjs` against the same persistent state!
    await rt.close();
    disposed = true;

    // 11c. Verify canonical publisher refuses policy hash mismatches without overwriting them.
    const mismatchPublisher = createCanonicalChainVerdictPublisher({
      source: chain.publicationSource,
      sourcePin: chain.danceSourcePin,
      client: anvil.client,
      walletClient: chain.publisherWallet,
      publisherAccount,
      songPostIdForKey: (key) => (key === chain.songKey ? chain.songPostId : null),
    });
    const savedReviewRow = await readSqliteRow<{
      capture_json: string;
      consent_json: string;
      receipt_json: string;
      media_json: string;
      command_id: string;
      preimage_json: string;
      local_integrity_hash: string;
    }>(
      databaseRoot,
      `SELECT c.capture_json, k.consent_json, r.receipt_json, r.media_json,
              d.command_id, d.preimage_json, d.local_integrity_hash
       FROM dance_captures c
       JOIN dance_consents k ON k.capture_id=c.capture_id
       JOIN dance_reviews r ON r.review_id=c.capture_id
       JOIN dance_decision_intents d ON d.review_id=c.capture_id
       WHERE r.review_id=?`,
      [danceCapture.captureId],
    );
    assert.ok(savedReviewRow);
    const tamperedCapture = {
      ...JSON.parse(savedReviewRow.capture_json),
      consent: JSON.parse(savedReviewRow.consent_json),
      rulesHash: hashText("tampered-rules-document"),
    };
    await assert.rejects(
      () =>
        mismatchPublisher.publish({
          review: {
            reviewId: danceCapture.captureId,
            capture: tamperedCapture,
            receipt: JSON.parse(savedReviewRow.receipt_json),
            media: JSON.parse(savedReviewRow.media_json),
          } as never,
          intent: {
            intentId: savedReviewRow.command_id,
            commandId: savedReviewRow.command_id,
            preimage: JSON.parse(savedReviewRow.preimage_json),
            localIntegrityHash: savedReviewRow.local_integrity_hash,
          },
          verdict: "pass",
          committedAtMs: Date.now(),
        }),
      (err: { code?: string; status?: number }) =>
        err?.code === "dance_policy_mismatch" && err?.status === 409,
    );

    // 11d. Verify canonical publisher refuses denied/missing publication grant
    //      with 403 dance_publication_grant_missing at valid chain time (keeping
    //      permission checks intact).
    const ungrantedCapture = {
      ...JSON.parse(savedReviewRow.capture_json),
      captureId: hashText("ungranted-dance-capture-1"),
      learner: {
        accountId: "acct_ungranted",
        wallet: reviewerAccount.address.toLowerCase(),
      },
      consent: JSON.parse(savedReviewRow.consent_json),
    };
    await assert.rejects(
      () =>
        mismatchPublisher.publish({
          review: {
            reviewId: ungrantedCapture.captureId,
            capture: ungrantedCapture,
            receipt: JSON.parse(savedReviewRow.receipt_json),
            media: JSON.parse(savedReviewRow.media_json),
          } as never,
          intent: {
            intentId: savedReviewRow.command_id,
            commandId: savedReviewRow.command_id,
            preimage: JSON.parse(savedReviewRow.preimage_json),
            localIntegrityHash: savedReviewRow.local_integrity_hash,
          },
          verdict: "pass",
          committedAtMs: Date.now(),
        }),
      (err: { code?: string; status?: number }) =>
        err?.code === "dance_publication_grant_missing" && err?.status === 403,
    );

    // Shift reward_offers.settled_at back by 30 days in D1 while stopped so
    // Boot 3 crosses the exact 30-day claim-expiry boundary over the live
    // installed HTTPS listener without any clock-override backdoor in production.
    {
      const sqliteFile = await findSqliteFile(databaseRoot);
      const rwDb = new DatabaseSync(sqliteFile);
      try {
        rwDb
          .prepare(
            "UPDATE reward_offers SET settled_at = settled_at - ? WHERE offer_id = ?",
          )
          .run(REWARD_CLAIM_EXPIRY_MS + 1000, rewardOfferId);
      } finally {
        rwDb.close();
      }
    }

    // Boot 3 (Restart): launch the exact same UNCHANGED `full-launch.mjs` +
    // `web2-launch.json` + host speech socket against the persistent workerd
    // stateRoots + encrypted speech vault + anvil and read back all results!
    rt = await bootInstalledRuntime();
    disposed = false;

    // 12a. Study readback after restart (signed-in AND signed-out public readback).
    const studyAfterRestartRes = await rt.call(
      `/api/study/lessons/${studyLessonId}`,
      {
        headers: {
          cookie: learner.cookie,
          "x-study-account": learner.wallet,
        },
      },
    );
    assert.equal(
      studyAfterRestartRes.status,
      200,
      await studyAfterRestartRes.clone().text(),
    );
    const studyAfterRestart = (await studyAfterRestartRes.json()) as StudyLesson;
    assert.equal(studyAfterRestart.lessonId, studyLessonId);
    assert.equal(studyAfterRestart.progress.firstPassCorrect, 1);

    const publicStudyRes = await rt.call(
      `/api/public/study/results?wallet=${encodeURIComponent(learner.wallet)}&postId=${encodeURIComponent(chain.songPostId)}`,
    );
    assert.equal(
      publicStudyRes.status,
      200,
      await publicStudyRes.clone().text(),
    );
    const publicStudyText = await publicStudyRes.clone().text();
    assert.equal(publicStudyText.includes(learner.accountId), false);
    assert.equal(publicStudyText.includes("heardTranscript"), false);
    const publicStudy = JSON.parse(publicStudyText) as PublicStudyResultsPage;
    assert.equal(publicStudy.schema, "pirate.public-study-results/1");
    assert.ok(
      publicStudy.items.some(
        (item) =>
          item.lessonId === studyLessonId &&
          item.wallet === learner.wallet &&
          item.postId === chain.songPostId &&
          item.progress.firstPassCorrect === 1 &&
          item.assessedAttempts.some((a) => a.correct),
      ),
      `signed-out /api/public/study/results missing Study result after restart: ${publicStudyText}`,
    );

    // 12b. Karaoke readback after restart (signed-in attempt + history AND signed-out public readback).
    const karaokeAfterRestartRes = await rt.call(
      `/api/karaoke/attempt?postId=${chain.songPostId}`,
      {
        headers: {
          cookie: learner.cookie,
          "x-study-account": learner.wallet,
        },
      },
    );
    assert.equal(
      karaokeAfterRestartRes.status,
      200,
      await karaokeAfterRestartRes.clone().text(),
    );
    const karaokeAfterRestart = (await karaokeAfterRestartRes.json()) as {
      state: string;
      result: { body: KaraokeResultBody };
      record: { consent: unknown };
    };
    assert.equal(karaokeAfterRestart.state, "finished");
    assert.equal(
      karaokeAfterRestart.result.body.ticketId,
      karaokeRead.result.body.ticketId,
    );
    assert.equal(
      karaokeAfterRestart.result.body.lines.every(
        (l) => l.status === "assessed" && (l.scoreBps ?? 0) >= 8000,
      ),
      true,
    );
    assert.equal(karaokeAfterRestart.record.consent, null);

    const publicKaraokeRes = await rt.call(
      `/api/public/karaoke/results?wallet=${encodeURIComponent(learner.wallet)}&postId=${encodeURIComponent(chain.songPostId)}`,
    );
    assert.equal(
      publicKaraokeRes.status,
      200,
      await publicKaraokeRes.clone().text(),
    );
    const publicKaraokeText = await publicKaraokeRes.clone().text();
    assert.equal(publicKaraokeText.includes(learner.accountId), false);
    assert.equal(publicKaraokeText.includes("sessionKey"), false);
    const publicKaraoke = JSON.parse(publicKaraokeText) as PublicKaraokeResultsPage;
    assert.equal(publicKaraoke.schema, "pirate.public-karaoke-results/1");
    assert.ok(
      publicKaraoke.items.some(
        (item) =>
          item.ticketId === ticketId &&
          item.wallet === learner.wallet &&
          item.postId === chain.songPostId &&
          item.status === "completed" &&
          item.lines.length > 0 &&
          item.lines.every((l) => l.status === "assessed" && (l.scoreBps ?? 0) >= 8000),
      ),
      `signed-out /api/public/karaoke/results missing Karaoke result after restart: ${publicKaraokeText}`,
    );

    const historyAfterRestartRes = await rt.call("/api/karaoke/history", {
      method: "POST",
      headers: { ...studyHeaders, "content-type": "application/json" },
      body: JSON.stringify({ ticketId }),
    });
    assert.equal(
      historyAfterRestartRes.status,
      200,
      await historyAfterRestartRes.clone().text(),
    );

    // 12c. Dance verdict readback after restart (participant view + public
    //      wallet-linked verdict list + direct anvil contract state).
    const danceAfterRestartRes = await rt.call(
      `/api/dance/reviews/${danceCapture.captureId}`,
      {
        headers: {
          cookie: learner.cookie,
          "x-dance-account": learner.accountId,
        },
      },
    );
    assert.equal(
      danceAfterRestartRes.status,
      200,
      await danceAfterRestartRes.clone().text(),
    );
    const danceAfterRestart = (await danceAfterRestartRes.json()) as DanceReview;
    assert.equal(danceAfterRestart.reviewId, danceCapture.captureId);
    assert.equal(danceAfterRestart.canonical?.verdict, "pass");
    assert.ok(danceAfterRestart.canonical?.transactionHash);

    const publicVerdictsRes = await rt.call(
      `/api/public/dance/verdicts?wallet=${encodeURIComponent(learner.wallet)}`,
    );
    assert.equal(
      publicVerdictsRes.status,
      200,
      await publicVerdictsRes.clone().text(),
    );
    const publicVerdicts =
      (await publicVerdictsRes.json()) as DancePublicVerdictsPage;
    assert.ok(
      publicVerdicts.items.some(
        (item) =>
          item.reviewId === danceCapture.captureId &&
          item.verdict === "pass" &&
          item.transactionHash === danceAfterRestart.canonical?.transactionHash,
      ),
      "public Dance verdict list retains committed anvil verdict after restart",
    );

    // Verify tx receipt on anvil matches the persisted verdict transactionHash.
    const txReceipt = await anvil.client.getTransactionReceipt({
      hash: danceAfterRestart.canonical!.transactionHash as Hex,
    });
    assert.equal(txReceipt.status, "success");
    assert.equal(
      txReceipt.to?.toLowerCase(),
      chain.dance.address.toLowerCase(),
    );

    // 12d. Megapot expiry & payout preservation after restart over the real
    //      installed HTTPS listener (crossing the 30-day deadline on an already-open
    //      intent must refuse without polling Very, drop from wallet list, zero
    //      operator liabilities, retain ticket-wallet funds, and preserve Singer 1's payout).
    const veryHitsBeforeExpiry = rewardsExternal.veryHits();
    const s2CompleteExpiredRes = await rt.call(
      `/api/rewards/verification-intents/${s2OpenIntent.intent_id}/complete`,
      { method: "POST", headers: rewardHeaders(singer2), body: "{}" },
    );
    assert.equal(s2CompleteExpiredRes.status, 410);
    assert.deepEqual(await s2CompleteExpiredRes.json(), {
      error: "reward_credit_expired",
    });
    assert.deepEqual(
      rewardsExternal.veryHits(),
      veryHitsBeforeExpiry,
      "completing an already-open intent after expiry must never poll external Very",
    );

    const s2NewIntentExpiredRes = await rt.call(
      "/api/rewards/claim-verification-intents",
      { method: "POST", headers: rewardHeaders(singer2), body: "{}" },
    );
    assert.equal(s2NewIntentExpiredRes.status, 410);
    assert.deepEqual(await s2NewIntentExpiredRes.json(), {
      error: "reward_credit_expired",
    });
    assert.deepEqual(rewardsExternal.veryHits(), veryHitsBeforeExpiry);

    const s2ClaimExpiredRes = await rt.call(
      `/api/rewards/credits/${singer2CreditId}/claim`,
      { method: "POST", headers: rewardHeaders(singer2), body: "{}" },
    );
    assert.equal(s2ClaimExpiredRes.status, 410);
    assert.deepEqual(await s2ClaimExpiredRes.json(), {
      error: "reward_credit_expired",
    });

    const s2CreditsExpired = (await (
      await rt.call("/api/rewards/credits", { headers: { cookie: singer2.cookie } })
    ).json()) as { items: RewardCredit[] };
    assert.equal(s2CreditsExpired.items[0]!.claim.status, "expired");
    assert.equal(s2CreditsExpired.items[0]!.paid_atomic, "0");
    const s2WalletExpired = (await (
      await rt.call("/api/rewards/wallet", { headers: { cookie: singer2.cookie } })
    ).json()) as RewardWalletView & { accountId: string };
    assert.deepEqual(winningViews(s2CreditsExpired.items), []);
    assert.deepEqual(rewardSummary(s2WalletExpired, s2CreditsExpired.items), {
      earned: "0",
      pending: "0",
      claimable: "0",
      held: "0",
      awaiting: "0",
    });

    // Singer 1's accepted & confirmed payout stays preserved after restart and expiry.
    const s1CreditsAfterRestart = (await (
      await rt.call("/api/rewards/credits", { headers: { cookie: learner.cookie } })
    ).json()) as { items: RewardCredit[] };
    assert.equal(s1CreditsAfterRestart.items[0]!.claim.status, "accepted");
    assert.equal(s1CreditsAfterRestart.items[0]!.claim.payout_status, "confirmed");
    assert.equal(s1CreditsAfterRestart.items[0]!.paid_atomic, "5000000");

    // Operator overview shows zero liabilities and ticket wallet retains $5.00 with zero transfer.
    const opOverviewAfterRestart = (await (
      await rt.call("/api/operator/rewards", { headers: { cookie: reviewer.cookie } })
    ).json()) as {
      liabilities: {
        total: string;
        unclaimed: string;
        held: string;
        accepted: string;
      };
      payments: RewardPayment[];
    };
    assert.deepEqual(opOverviewAfterRestart.liabilities, {
      total: "0",
      unclaimed: "0",
      held: "0",
      accepted: "0",
    });
    assert.equal(opOverviewAfterRestart.payments.length, 1);
    assert.equal(opOverviewAfterRestart.payments[0]!.accountId, learner.accountId);
    assert.equal(rewardsExternal.balances.get(singer2.wallet) ?? 0n, 0n);
    assert.equal(rewardsExternal.balances.get(learner.wallet), 5_000_000n);
    assert.equal(
      rewardsExternal.balances.get(rewardTicketWallet.toLowerCase()),
      5_000_000n,
    );

    await rt.close();
    disposed = true;
  },
);
