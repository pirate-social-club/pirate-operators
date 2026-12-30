// Packaged offline end-to-end walkthrough for Web2 community activation:
// 1. Pre-assigns a CSPRNG communityKey and deploys DanceCapturePolicyV2,
//    LearningResultsV5, and DanceVerdictsV2 pre-registration (Path B) via the
//    idempotent canonical CREATE2 deploy tooling on real local Anvil (6343).
// 2. Runs the real packaged Linux Web2 release (`buildCompleteLinuxArtifacts` +
//    `full-launch.mjs` + `workerd`), managed key agent, speech vault, Wizard
//    (`createWeb2Setup`), runtime binder, and local installation through:
//      rev-1 registration -> rev-1 boot -> publishing-attach without a restart ->
//      post-enrollment activation step (exact 2-call atomic batch from a
//      deployed ERC-1271 staging controller contract) -> rev 1 -> rev 2 restart.
// 3. Measures and reports the extra rev 1 -> rev 2 restart duration, verifies
//    the 10-year configureOwner expiry in the install receipt, launcher
//    readback, and live /health endpoint, and confirms /terms and /privacy
//    carry community-owned copy without Pirate or wallet jargon.
// 4. Runs one Study spoken answer, one Karaoke take over real TLS WSS, and one
//    Dance take with a Pass verdict committed directly on Anvil DanceVerdictsV2
//    through real createCanonicalChainVerdictPublisher (zero simulated publisher).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as connectTls } from "node:tls";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type LocalAccount,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deployStagingController, sendStagingBatch } from "../harness/staging-controller.ts";
import { buildStagingController } from "../harness/staging-controller-build.ts";
import {
  CANONICAL_CREATE2_FACTORY,
  CANONICAL_CREATE2_FACTORY_RUNTIME,
  deployCommunityActivation,
  generatePreassignedCommunityKey,
} from "../harness/megaeth/deploy-community-activation.ts";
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
import { ensureRfc1918Peer } from "./fixtures/rfc1918-peer.ts";
import { allocateDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";
import {
  acquireOperation,
  hash as sha256Hex,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../deploy/linux/managed-key-channel.ts";
import {
  openCommunitySpeechVault,
  openInstalledCommunitySpeech,
} from "../deploy/linux/community-speech-bootstrap.ts";
import {
  openInstalledCommunityDanceRenderer,
  type SupervisedDanceRenderer,
} from "../deploy/linux/community-dance-renderer-bootstrap.ts";
import {
  PINNED_FFMPEG_MAJOR,
  PINNED_FFMPEG_MINOR,
  REQUIRED_FFMPEG_ENCODERS,
} from "../deploy/linux/community-dance-renderer-service.ts";
import { fetchCommunityDanceRendererSocket } from "../deploy/linux/community-dance-renderer-socket.ts";
import { communityDanceRendererSocket } from "../deploy/linux/community-release-path.ts";
import {
  web2PrivatePracticeMigrations,
  type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import {
  createWeb2RuntimeBinder,
  retainWeb2Record,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import { createWeb2Installation } from "../deploy/linux/web2-local-installation.ts";
import { createWeb2BootstrapInstallation } from "../deploy/linux/web2-service.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import type { InstalledContainer } from "../deploy/linux/local-target-controller.ts";
import type { PublicIngress } from "../deploy/linux/public-ingress.ts";
import { provisionDanceStorage } from "./fixtures/linux-web2-dance-publishing.ts";
import { deriveHostAdmissions } from "../deploy/linux/web2-host-agent.ts";
import { readConfirmedPendingPrivatePracticeActivation } from "../deploy/linux/web2-pending-private-practice.ts";
import { credentialedGrants, deliverPublishing } from "./fixtures/attended-publishing.ts";
import { nobodyAnswers, returnToNewServer } from "./fixtures/returned-community.ts";
import { pairedTelegram } from "./fixtures/paired-telegram.ts";
import { openInstalledCommunityTelegram } from "../deploy/linux/community-telegram-bootstrap.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openWeb2ConfigurationPins } from "../deploy/linux/web2-configuration-pins.ts";
import { filebaseBuckets } from "./fixtures/filebase-buckets.ts";
import { listenMediaRoom } from "./fixtures/media-room.ts";
import { openInstalledCommunityStorage } from "../deploy/linux/community-release-bootstrap.ts";
import { mineAfterInclusion } from "./fixtures/anvil-confirmation.ts";
import { createWeb2WizardRuntime } from "../apps/community-wizard/server/web2-runtime.ts";
import type { Web2WizardView } from "../apps/community-wizard/server/web2-setup.ts";
import { startPairedOperator } from "../deploy/linux/bootstrap-local-target.ts";
import { pairStagingWizard, stagingApprovals } from "../harness/staging-wizard.ts";
import { stagingEnrollment } from "../harness/staging-enrollment.ts";
import { createWeb2DnsSetup } from "../apps/community-wizard/server/web2-dns-setup.ts";
import { createWeb2PublishingSetup } from "../apps/community-wizard/server/web2-publishing-setup.ts";
import type { ManagedOwnerGrantPort } from "../deploy/linux/web2-operator-inputs.ts";
import { checkedCommunityActivationBatch, mossSigningPurpose } from "../apps/community-wizard/src/web2-moss-window.ts";
import { alignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import {
  canonical,
  hashJson,
  hashText,
  publicId,
} from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId, sharedBytes32 } from "../packages/community/shared-identity.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { pairedEnrollment } from "./fixtures/paired-enrollment.ts";
import {
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  web2PrivatePracticeActivationBody,
  web2PrivatePracticeActivationBodyFor,
} from "../packages/community/web2-private-practice-activation.ts";
import {
  web2PublishingActivationBody,
  web2PublishingActivationBodyFor,
} from "../packages/community/web2-publishing-activation.ts";
import { sha256 as mediaSha256 } from "../packages/community-media/validation.ts";
import { readMp3Probe } from "../packages/moderation/mp3-windows.ts";
import { encodeKaraokeBinaryFrame } from "../packages/karaoke/binary-codec.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import { digest } from "../packages/protocol/index.ts";
import { learningResultsV5Abi } from "../packages/protocol/generated/learning-results-v5.ts";
import type {
  KaraokeManifest,
  KaraokeResultBody,
} from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "../packages/release/owner-grant.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  type DanceOperatorQueue,
  type DancePublicVerdictsPage,
  type DanceReceipt,
  type DanceReview,
} from "../packages/dance/contracts.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import { danceSubmissionId } from "../packages/dance-chain/v2/wire.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { alignmentRequestTypedData } from "../services/alignment-request-signature.ts";
import {
  KARAOKE_MAX_SEGMENT_MS,
  type AlignmentRequest,
} from "../services/karaoke-song.ts";
import type {
  PublicKaraokeResultsPage,
  PublicStudyResultsPage,
} from "../services/learning-public-readback.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";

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

const rootPath = (rel: string) =>
  fileURLToPath(new URL(`../${rel}`, import.meta.url));
const execFileAsync = promisify(execFile);

const CHAIN_ID = 6343 as const;
const ORIGIN = "https://community.activation.example";
const SIM_API_KEY = "sk_activation_e2e_fixture_key_v1";

// Disposable Anvil-only accounts (never funded on any live network).
const adminKey =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const adminAccount = privateKeyToAccount(adminKey);
const controllerKey =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const controllerAccount = privateKeyToAccount(controllerKey);
const publisherKey =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const publisherAccount = privateKeyToAccount(publisherKey);
const registrarKey =
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex;
const registrarAccount = privateKeyToAccount(registrarKey);
const learnerKey =
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as Hex;
const learnerAccount = privateKeyToAccount(learnerKey);
const operatorSignerKey =
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e" as Hex;
const operatorSignerAccount = privateKeyToAccount(operatorSignerKey);
const communityKaraokeSignerKey =
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356" as Hex;
const communityKaraokeSignerAccount = privateKeyToAccount(
  communityKaraokeSignerKey,
);

const web2ChainDef = {
  id: CHAIN_ID,
  name: "local-web2-activation-anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1"] } },
} as const;

const OVERLAYS = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];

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
  const { stdout } = await execFileAsync(
    "/usr/bin/python3",
    [
      "-B",
      rootPath("deploy/linux/split-migrations.py"),
      dir,
      JSON.stringify(chosen),
    ],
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
  return raw as {
    abi: Abi;
    bytecode: { object: Hex };
    deployedBytecode?: { object: Hex };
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
      "--block-base-fee-per-gas",
      "1000000",
      "--gas-price",
      "1000000",
      "--disable-min-priority-fee",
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
  async function rpc(method: string, params: unknown[] = [], signal?: AbortSignal) {
    const res = await fetch(rpcUrl, {
      signal,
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

async function startSafeMappingRpcProxy(anvilRpcUrl: string) {
  const server = createHttpServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as
        | { method?: string; params?: unknown[]; id?: unknown; jsonrpc?: string }
        | Array<{
            method?: string;
            params?: unknown[];
            id?: unknown;
            jsonrpc?: string;
          }>;
      const rewriteOne = (call: {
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
          return { ...call, params: ["latest", Boolean(call.params[1])] };
        }
        return call;
      };
      const rewritten = Array.isArray(parsed)
        ? parsed.map(rewriteOne)
        : rewriteOne(parsed);
      const upstream = await fetch(anvilRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rewritten),
      });
      const reply = Buffer.from(await upstream.arrayBuffer());
      res
        .writeHead(upstream.status, {
          "content-type":
            upstream.headers.get("content-type") ?? "application/json",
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
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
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
    else if (init.body instanceof ArrayBuffer)
      payload = Buffer.from(init.body);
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
        signal: init.signal ?? undefined,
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
    req.setTimeout(60_000, () =>
      req.destroy(new Error("https_listener_timeout")),
    );
    req.once("error", reject);
    if (body) req.end(body);
    else req.end();
  });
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
  const ready = await new Promise<Record<string, unknown>>(
    (resolve, reject) => {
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
    },
  );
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

async function findServeReadbackFiles(runtimeDir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(runtimeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(runtimeDir, entry.name, "serve-readback.json");
    try {
      await readFile(candidate, "utf8");
      found.push(candidate);
    } catch {
      // Boot dir without serve-readback yet.
    }
  }
  return found.sort();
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
        return (JSON.parse(reply.body) as { etags: Record<string, string> })
          .etags;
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

async function startLocalExternalFixtures(options: {
  peer: string;
  rpcUpstreamUrl: string;
  ipfsDocs: Map<string, Uint8Array>;
  issuedSpeechTokens: Set<string>;
  karaokeStreams: SimulatedStream[];
  getManagedHealth: () => Record<string, unknown>;
  rewards?: Awaited<ReturnType<typeof import("./fixtures/paired-rewards.ts").createPairedRewards>>;
  recognition?: {
    origin: string;
    handle: (pathname: string, rawBody: Buffer) => Promise<Response>;
  };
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

      const rewardReply = await options.rewards?.handle(reqUrl.pathname, req.method ?? "GET", body);
      if (rewardReply) {
        res.writeHead(rewardReply.status, { "content-type": "application/json" });
        res.end(rewardReply.body);
        return;
      }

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

      if (
        reqUrl.pathname.startsWith("/fixture/ipfs") ||
        reqUrl.pathname.startsWith("/ipfs/")
      ) {
        const subPath = reqUrl.pathname.startsWith("/fixture/ipfs")
          ? reqUrl.pathname.slice("/fixture/ipfs".length)
          : reqUrl.pathname;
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

      if (options.recognition && reqUrl.pathname.startsWith("/fixture/recognition/")) {
        const reply = await options.recognition.handle(reqUrl.pathname.slice("/fixture/recognition".length), body);
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(Buffer.from(await reply.arrayBuffer()));
        return;
      }

      if (reqUrl.pathname.startsWith("/fixture/managed")) {
        const subPath = reqUrl.pathname.slice("/fixture/managed".length) || "/";
        if (subPath === "/health") {
          const payload = JSON.stringify(options.getManagedHealth());
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          });
          res.end(payload);
          return;
        }
        res.writeHead(404).end("not_found");
        return;
      }

      res.writeHead(404).end("unknown_fixture_route");
    } catch (error) {
      res.writeHead(500).end(error instanceof Error ? error.message : "error");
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
      ...(options.rewards?.routes(`http://${options.peer}:${port}`) ?? []),
      ...(options.recognition ? [{
        origin: options.recognition.origin,
        upstream: `http://${options.peer}:${port}/fixture/recognition`,
      }] : []),
      {
        origin: "https://rpc.test",
        upstream: `http://${options.peer}:${port}/fixture/rpc`,
      },
      {
        origin: "https://ipfs.test",
        upstream: `http://${options.peer}:${port}/fixture/ipfs`,
      },
      {
        origin: "https://managed.local.test",
        upstream: `http://${options.peer}:${port}/fixture/managed`,
      },
      {
        origin: "https://speech.test",
        upstream: `http://${options.peer}:${port}/fixture/speech`,
      },
    ],
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Fake Docker CLI pinned by SHA-256 that ACTUALLY spawns and stops the real
 * `full-launch.mjs` (`workerd`) child process so `createWeb2Installation` runs
 * the genuine rev 1 -> rev 2 stop/start lifecycle and measures real timing. */
async function createRealProcessDockerHarness(
  root: string,
  spec: InstalledContainer,
  installationId: string,
  daemonId: string,
) {
  const statePath = join(root, "docker-state.json");
  const childLogPath = join(root, "full-launch.log");
  const containerId = createHash("sha256")
    .update(`container:${installationId}:${spec.key}`)
    .digest("hex");
  const configObj = {
    Labels: {
      "io.pirate.installation": installationId,
      "io.pirate.resource": spec.key,
    },
    Image: spec.imageId,
    Entrypoint: [spec.argv[0]],
    Cmd: spec.argv.slice(1),
  };
  spec.configurationDigest = canonicalDigest(configObj);
  await writeFile(
    statePath,
    JSON.stringify(
      {
        created: false,
        containerId,
        running: false,
        pid: 0,
        startedAt: "",
        exitCode: 0,
        startCount: 0,
        stopCount: 0,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  await writeFile(childLogPath, "", { mode: 0o600 });

  const scriptPath = join(root, "fake-docker-real-launch.mjs");
  const script = `#!${process.execPath}
import { openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { hostname } from "node:os";

const STATE_PATH = ${JSON.stringify(statePath)};
const LOG_PATH = ${JSON.stringify(childLogPath)};
const SPEC = ${JSON.stringify({
    name: spec.name,
    imageId: spec.imageId,
    argv: spec.argv,
    network: spec.network,
    mounts: spec.mounts,
    configObj,
    daemonId,
  })};

const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);

const load = () => JSON.parse(readFileSync(STATE_PATH, "utf8"));
// Written beside it and renamed, so nobody reads half a file.
const save = (s) => {
  const next = STATE_PATH + "." + process.pid;
  writeFileSync(next, JSON.stringify(s, null, 2) + "\\n", { mode: 0o600 });
  renameSync(next, STATE_PATH);
};

function isAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: SPEC.daemonId,
    Name: hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-e2e-fixture",
    KernelVersion: "6.8.0-e2e-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }));
} else if (cmd[0] === "network" && cmd[1] === "inspect") {
  process.stdout.write(JSON.stringify([
    { Id: SPEC.network, Driver: "bridge", Scope: "local" },
  ]));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  const s = load();
  if (s.created) process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "create") {
  const s = load();
  s.created = true;
  s.running = false;
  s.pid = 0;
  save(s);
  process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "inspect") {
  const s = load();
  const alive = s.running && isAlive(s.pid);
  if (s.running && !alive) {
    s.running = false;
    s.pid = 0;
    save(s);
  }
  const row = {
    Id: s.containerId,
    Name: "/" + SPEC.name,
    Mounts: SPEC.mounts.map((m) => ({
      Source: m.source,
      Destination: m.target,
      RW: !m.readOnly,
    })),
    Image: SPEC.imageId,
    Config: SPEC.configObj,
    HostConfig: {
      Privileged: false,
      ReadonlyRootfs: true,
      PidMode: "",
      RestartPolicy: { Name: "no" },
      CapDrop: ["ALL"],
    },
    State: {
      Status: alive ? "running" : s.startCount > 0 ? "exited" : "created",
      Running: alive,
      Paused: false,
      Restarting: false,
      Dead: false,
      Pid: alive ? s.pid : 0,
      ExitCode: s.exitCode,
      StartedAt: s.startedAt,
    },
  };
  const hasFormat = cmd.includes("--format");
  process.stdout.write(JSON.stringify(hasFormat ? row : [row]) + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "start") {
  const s = load();
  if (!s.running || !isAlive(s.pid)) {
    const fd = openSync(LOG_PATH, "a", 0o600);
    // The container starts independently of the host unit's private umask.
    const previousMask = process.umask(0o022);
    const child = spawn(SPEC.argv[0], SPEC.argv.slice(1), {
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    process.umask(previousMask);
    child.unref();
    s.startCount++;
    s.running = true;
    s.pid = child.pid;
    s.startedAt = new Date(Date.now() + s.startCount * 1000).toISOString();
    save(s);
  }
  process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "stop") {
  const s = load();
  if (s.pid > 0 && isAlive(s.pid)) {
    try { process.kill(s.pid, "SIGTERM"); } catch {}
    const deadline = Date.now() + 15_000;
    while (isAlive(s.pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isAlive(s.pid)) {
      try { process.kill(s.pid, "SIGKILL"); } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  s.stopCount++;
  s.running = false;
  s.pid = 0;
  s.exitCode = 0;
  save(s);
  process.stdout.write(s.containerId + "\\n");
} else {
  process.stderr.write("unsupported docker command: " + cmd.join(" ") + "\\n");
  process.exit(1);
}
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const resolved = await realpath(scriptPath);
  const sha256 = sha256Hex(await readFile(resolved));
  const stopIfRunning = async () => {
    try {
      const s = JSON.parse(await readFile(statePath, "utf8")) as {
        pid: number;
        running: boolean;
      };
      if (s.pid > 0) {
        try {
          process.kill(s.pid, "SIGTERM");
        } catch {
          return;
        }
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          try {
            process.kill(s.pid, 0);
          } catch {
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        try {
          process.kill(s.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  };
  return {
    docker: resolved,
    dockerSha256: sha256,
    statePath,
    childLogPath,
    stopIfRunning,
  };
}

// Chromium pins the leaf that the installed Caddy instance actually served.
// Verify it against that installation’s private CA and the assigned host first.
async function verifiedIngressLeaf(port: number, host: string, ca: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connectTls({ host: "127.0.0.1", port, servername: host, ca, rejectUnauthorized: true });
    socket.once("error", reject);
    socket.setTimeout(10_000, () => socket.destroy(new Error("ingress_certificate_timeout")));
    socket.once("secureConnect", () => {
      const leaf = socket.getPeerX509Certificate();
      if (socket.authorized && leaf?.checkHost(host) === host) resolve(Buffer.from(leaf.toString()));
      else reject(new Error("ingress_certificate_mismatch"));
      socket.destroy();
    });
  });
}

// The previously used Anvil account must no longer match a fresh request.
const previousControllerAddress = controllerAccount.address.toLowerCase() as Address;

test(
  "packaged Linux Web2 community activation walkthrough: CREATE2 pre-deploy, rev 1 install, publishing-attach, atomic 2-call batch rev 1->2 restart with 10-year expiry, and live Study, Karaoke, and on-chain Dance Pass verdict",
  { timeout: 420_000 },
  async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const canonicalSourceRoot = await realpath(rootPath("."));
      // Release root must not have .git or node_modules in any ancestor for verifyInstalledArtifacts.
      const sandbox = await mkdtemp(join("/tmp", "pw2-act-e2e-"));
      cleanups.push(async () => {
        await restoreWritableDir(sandbox);
        await rm(sandbox, { recursive: true, force: true });
      });

      const runParent = process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
        ? process.env.PIRATE_TEST_RUN_PARENT
        : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
          ? process.env.XDG_RUNTIME_DIR
          : `/run/user/${process.getuid!()}`;
      const privateRuntimeDirectory = await mkdtemp(
        join(runParent, "pw2-act-run-"),
      );
      await chmod(privateRuntimeDirectory, 0o700);
      cleanups.push(() =>
        rm(privateRuntimeDirectory, { recursive: true, force: true }),
      );

      // 1. Start local Anvil (6343) + safe-tag mapping RPC proxy + base contracts.
      const browserLab = process.env.PIRATE_TEST_PAIRED_BROWSER === "1"
        ? await import("./fixtures/paired-wizard-browser.ts") : undefined;
      const mounted = browserLab ? await import("./fixtures/linux-web2-mounted-three-activity.ts") : undefined;
      const player = browserLab ? await import("./fixtures/mounted-player.ts") : undefined;
      const anvilPort = await pickFreePort();
      const anvil = await startLocalAnvil(anvilPort);
      cleanups.push(() => anvil.stop());
      assert.equal(await anvil.client.getChainId(), CHAIN_ID);
      const rpcProxy = mounted
        ? await mounted.startSafeMappingRpcProxy(anvil.rpcUrl, (hashes) => mineAfterInclusion(hashes, anvil.rpc, {}, []))
        : await startSafeMappingRpcProxy(anvil.rpcUrl);
      cleanups.push(() => rpcProxy.close());

      const walletFor = (account: typeof adminAccount) =>
        createWalletClient({
          chain: web2ChainDef,
          transport: http(anvil.rpcUrl),
          account,
        });
      const adminWallet = walletFor(adminAccount);
      const publisherWallet = walletFor(publisherAccount);

      const [dirArt, postsArt] = await Promise.all([
        loadArtifact("CommunityDirectoryV3"),
        loadArtifact("CommunityPostsV1"),
      ]);

      // The canonical CREATE2 factory exists on MegaETH; Anvil starts without it.
      await anvil.rpc("anvil_setCode", [
        CANONICAL_CREATE2_FACTORY,
        CANONICAL_CREATE2_FACTORY_RUNTIME,
      ]);
      // The controller is a contract account created by an ordinary deployment
      // transaction. Its owner key exists only in this process and holds no
      // ether; the admin account relays the deployment and the batch. Every
      // controller signature below is checked through the contract's ERC-1271.
      const controllerOwner = privateKeyToAccount(generatePrivateKey());
      const stagingController = await deployStagingController({
        wallet: adminWallet,
        client: anvil.client,
        bytecode: buildStagingController(rootPath(".")).controller.bytecode,
        key: controllerOwner,
      });
      const controllerAccount = stagingController.account;
      const controllerAddress = stagingController.address;
      assert.equal(await anvil.client.getBalance({ address: controllerOwner.address }), 0n);

      const deployBase = async (
        art: { abi: Abi; bytecode: { object: Hex } },
        args: readonly unknown[],
      ) => {
        const txHash = await adminWallet.deployContract({
          maxPriorityFeePerGas: 0n,
          abi: art.abi,
          bytecode: art.bytecode.object,
          args,
        });
        const receipt = await anvil.client.waitForTransactionReceipt({
          hash: txHash,
        });
        assert.equal(receipt.status, "success");
        assert.ok(receipt.contractAddress);
        return {
          address: receipt.contractAddress.toLowerCase() as Address,
          block: receipt.blockNumber,
        };
      };

      const directory = await deployBase(dirArt, [adminAccount.address]);
      const dirCodeHash = keccak256(
        (await anvil.client.getCode({ address: directory.address }))!,
      );
      assert.equal(dirCodeHash, directoryV3Build.runtimeCodeHash);
      const posts = await deployBase(postsArt, [directory.address]);
      const postsCodeHash = keccak256(
        (await anvil.client.getCode({ address: posts.address }))!,
      );

      const blockNow = (await anvil.client.getBlock({ blockTag: "latest" }))
        .timestamp;
      const cfgRegTx = await adminWallet.writeContract({
        maxPriorityFeePerGas: 0n,
        address: directory.address,
        abi: dirArt.abi,
        functionName: "configureRegistrar",
        args: [registrarAccount.address, blockNow + 30n * 86_400n, 1n, 0n],
      });
      assert.equal(
        (await anvil.client.waitForTransactionReceipt({ hash: cfgRegTx }))
          .status,
        "success",
      );

      // 2. Generate CSPRNG preassigned communityKey and pre-deploy shared
      //    DanceCapturePolicyV2 + per-community LearningResultsV5 + DanceVerdictsV2
      //    via our real idempotent CREATE2 deploy tooling (Path B pre-rev-2).
      const preassignedCommunityKey = generatePreassignedCommunityKey();
      const expectedCommunityId = directoryInstanceId(
        CHAIN_ID,
        preassignedCommunityKey,
      );
      const installationId = hashText(
        `web2-activation-e2e-inst-${preassignedCommunityKey}`,
      );
      const lowFeeWallet: WalletClient = {
        ...adminWallet,
        sendTransaction: (args) => {
          const account = args.account ?? adminWallet.account;
          const chain = args.chain ?? adminWallet.chain;
          assert.ok(account && chain);
          assert.equal(chain.id, CHAIN_ID);
          if (args.gasPrice !== undefined) {
            return adminWallet.sendTransaction({
              account,
              chain,
              to: args.to,
              data: args.data,
              value: args.value,
              gas: args.gas,
              nonce: args.nonce,
              gasPrice: args.gasPrice,
            });
          }
          return adminWallet.sendTransaction({
            account,
            chain,
            to: args.to,
            data: args.data,
            value: args.value,
            gas: args.gas,
            nonce: args.nonce,
            maxFeePerGas: args.maxFeePerGas,
            maxPriorityFeePerGas: args.maxPriorityFeePerGas ?? 0n,
          });
        },
      };
      const deployed = await deployCommunityActivation({
        walletClient: mounted ? mounted.lowFeeActivationWallet(adminWallet, 0n) : lowFeeWallet,
        rpcUrl: anvil.rpcUrl,
        directory: directory.address,
        posts: posts.address,
        communityKey: preassignedCommunityKey,
        saltVersion: 1,
        dryRun: false,
        privateKey: adminKey,
        rootDir: canonicalSourceRoot,
      });
      assert.equal(deployed.communityId, expectedCommunityId);
      assert.equal(deployed.capturePolicy.status, "deployed");
      assert.equal(deployed.learningRecords.status, "deployed");
      assert.equal(deployed.danceVerdicts.status, "deployed");
      assert.ok(deployed.source, "deployed receipt must include Dance source");
      const deployedDanceSource = deployed.source;

      // Confirm Path B pre-rev-2 admission posture: constructed cleanly, not yet admitted.
      assert.equal(
        await anvil.client.readContract({
          address: deployed.learningRecords.address,
          abi: learningResultsV5Abi,
          functionName: "isAdmitted",
        }),
        false,
        "LearningResultsV5 must not be admitted before rev 2",
      );
      assert.equal(
        await anvil.client.readContract({
          address: deployed.danceVerdicts.address,
          abi: danceVerdictsAbi,
          functionName: "isAdmitted",
        }),
        false,
        "DanceVerdictsV2 must not be admitted before rev 2",
      );
      await assert.rejects(
        () =>
          anvil.client.readContract({
            address: deployed.danceVerdicts.address,
            abi: danceVerdictsAbi,
            functionName: "sourceHash",
          }),
        "DanceVerdictsV2.sourceHash() must revert before rev 2 admission",
      );

      // 3. Prepare directories, keys, TLS certs, external fixtures, and speech vault.
      // The site's own folders and files have the names that setup gives them.
      const secretsDir = join(sandbox, "secrets");
      const inputsDir = join(sandbox, "inputs");
      const issuerDir = join(sandbox, "keys", "issuer");
      const rolesDir = join(sandbox, "keys", "roles");
      const signedDir = join(sandbox, "keys", "signed");
      const admissionDir = join(sandbox, "admission");
      const planDir = join(sandbox, "plans");
      const maintenanceDir = join(sandbox, "maintenance");
      const stateBase = join(sandbox, "data");
      const rawOutputDir = join(sandbox, "raw");
      const releaseRoot = join(sandbox, "release");
      const wizardStateDir = join(sandbox, "wizard");
      const wizardDistDir = join(sandbox, "wizard-dist");
      const assetFixtureDir = join(sandbox, "assets");
      const certsDir = join(sandbox, "certs");
      const dockerConfigDir = join(sandbox, "docker-config");
      const resourcesDir = join(sandbox, "resources");
      const ingressDataDir = join(sandbox, "caddy");
      const ingressConfigDir = join(sandbox, "ingress-config");
      const keyAgentDir = join(sandbox, "key-agent");
      const web2SigningDir = join(sandbox, "web2-signing");
      const opDir = join(sandbox, "op");
      const cohortDir = join(sandbox, "cohort");
      for (const dir of [
        secretsDir,
        inputsDir,
        issuerDir,
        rolesDir,
        signedDir,
        admissionDir,
        planDir,
        maintenanceDir,
        stateBase,
        rawOutputDir,
        wizardStateDir,
        wizardDistDir,
        assetFixtureDir,
        certsDir,
        dockerConfigDir,
        resourcesDir,
        ingressDataDir,
        ingressConfigDir,
        keyAgentDir,
        web2SigningDir,
        opDir,
        cohortDir,
        join(stateBase, "db"),
        join(stateBase, "objects"),
        join(stateBase, "jobs"),
        join(stateBase, "scheduler"),
        join(stateBase, "readiness"),
        join(stateBase, "operator"),
        join(stateBase, "dance-renderer"),
      ]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
      }
      const pairingAssets = await browserLab?.buildWizard(wizardDistDir);
      if (!pairingAssets) await writeFile(
        join(wizardDistDir, "index.html"),
        "<!doctype html><html><body>Wizard</body></html>",
      );
      if (player) await player.installWebAssets(assetFixtureDir);
      else await writeFile(
        join(assetFixtureDir, "index.html"),
        "<!doctype html><html><body>Community</body></html>",
      );

      const directoryDeployment = {
        schema: "pirate.web2-directory/3" as const,
        chainId: CHAIN_ID,
        directory: directory.address,
        directoryCodeHash: dirCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "aef30d0cbcdd8f10dd884ffa988292561c7e8267",
        deploymentBlock: directory.block,
      };
      const wizardNotice = "Web2 community activation e2e notice.";
      const wizardPolicy = parsePolicyDocument(
        policyDocument({
          schema: "pirate.hosted-enrollment-policy/1",
          pilotId: "pirate-stage-activation",
          serviceOrigin: "https://registrar.activation.invalid",
          deployment: directoryDeployment,
          registrar: registrarAccount.address.toLowerCase() as Address,
          funder: registrarAccount.address.toLowerCase() as Address,
          ...stagingEnrollment,
          noticeSha256: hashText(wizardNotice),
          broadcastRetrySeconds: 60,
          registrationGas: "8000000",
          topupGas: "100000",
          maxFeePerGas: mounted ? "2000000" : "2000000000",
          extraFeeCeiling: "0",
          extraFeeField: "none",
          globalCeiling: "1000000000000000000",
          communityCeiling: "100000000000000000",
          recipientCeiling: "50000000000000000",
        }),
      );
      const nameKind = process.env.PIRATE_TEST_PAIRED_NAME;
      assert.ok(nameKind === undefined || (browserLab && (nameKind === "hns" || nameKind === "ens")));
      const named = nameKind
        ? await (await import("./fixtures/paired-named-origin.ts")).pairedNamedOrigin(
            sandbox, wizardPolicy, installationId, nameKind, undefined, controllerAddress,
          )
        : undefined;
      const communityOrigin = named?.origin ?? ORIGIN;
      const hostnameOrigin = new URL(communityOrigin).hostname;
      const tls = await generateSelfSignedTls(certsDir, hostnameOrigin);
      const ingressRoot = join(ingressDataDir, "pki", "authorities", "local", "root.crt");

      const karaokeSignerKeyFile = join(secretsDir, "karaoke-signer.key");
      const operatorKeyFile = join(inputsDir, "operator.hex");
      const dancePublisherKeyFile = join(inputsDir, "publisher.hex");
      const speechMasterKeyFile = join(rolesDir, "speech.bin");
      const mediaKeyFile = join(secretsDir, "community-media.key");
      const rawPublisherFile = join(secretsDir, "community-publisher.key");
      if (browserLab) {
        await writeFile(mediaKeyFile, randomBytes(32), { mode: 0o600 });
        await writeFile(rawPublisherFile, Buffer.from(publisherKey.slice(2), "hex"), { mode: 0o600 });
      }
      const releaseIssuerKeyFile = join(issuerDir, "issuer-ed25519.pkcs8.der");
      const readbackKeyFile = join(inputsDir, "readback.key");
      const probePlanFile = join(inputsDir, "probe-plan.json");
      const admissionFile = join(admissionDir, "web2-host-admission.json");
      const publishingActivationFile = join(
        admissionDir,
        "web2-publishing-activation.json",
      );
      const privatePracticeActivationFile = join(
        admissionDir,
        "web2-private-practice-activation.json",
      );
      const originalPlanFile = join(planDir, "web2-original.json");
      const bindingPolicyFile = join(signedDir, "binding-policy.json");
      const bootstrapFile = join(signedDir, "bootstrap.json");

      await writeFile(karaokeSignerKeyFile, communityKaraokeSignerKey, {
        mode: 0o600,
      });
      await writeFile(operatorKeyFile, operatorSignerKey, { mode: 0o600 });
      await writeFile(dancePublisherKeyFile, publisherKey, { mode: 0o600 });
      await writeFile(speechMasterKeyFile, randomBytes(32), { mode: 0o600 });
      const liveFeedKeyFile = join(inputsDir, "live-feed.hex"), swarmAuthFile = join(inputsDir, "swarm-auth.txt");
      const liveFeedKey = generatePrivateKey();
      await writeFile(liveFeedKeyFile, liveFeedKey, { mode: 0o600 });
      await writeFile(swarmAuthFile, randomBytes(32).toString("hex"), { mode: 0o600 });
      await writeFile(readbackKeyFile, randomBytes(32).toString("hex"), {
        mode: 0o600,
      });
      await writeFile(
        probePlanFile,
        JSON.stringify({ schema: "pirate.handler-readback-probe/1", paths: [] }) +
          "\n",
        { mode: 0o600 },
      );
      // Pre-create empty 0600 publishing activation file so rev-1 FullRelease can embed it cleanly.
      await writeFile(publishingActivationFile, "", { mode: 0o600 });

      const { publicKey: releasePub, privateKey: releasePriv } =
        generateKeyPairSync("ed25519");
      const releaseTrust: TrustAnchor = {
        keyId: createHash("sha256")
          .update(releasePub.export({ format: "der", type: "spki" }))
          .digest("hex"),
        spki: releasePub
          .export({ format: "der", type: "spki" })
          .toString("base64"),
      };
      const releasePkcs8 = releasePriv.export({ format: "der", type: "pkcs8" });
      await writeFile(releaseIssuerKeyFile, releasePkcs8, { mode: 0o600 });

      // Generate real 30s 48kHz stereo MP3 song audio and 7s libx264 MP4 Dance
      // capture via FFmpeg so both readMp3Probe and real host community-dance-renderer
      // FFmpeg 6.1 transcoding execute end-to-end with zero simulated renderer.
      const mediaFixtureDir = join(sandbox, "media-fixtures");
      await mkdir(mediaFixtureDir, { recursive: true, mode: 0o700 });
      const danceMp4Path = join(mediaFixtureDir, "capture-7s.mp4");
      async function renderTone(label: string, frequency: number) {
        const output = join(mediaFixtureDir, label + "-30s-48k.mp3");
        await execFileAsync(
          "ffmpeg",
          [
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=" + frequency + ":sample_rate=48000:duration=30",
            "-ac",
            "2",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "128k",
            "-write_xing",
            "0",
            "-id3v2_version",
            "0",
            output,
          ],
          { timeout: 30_000, maxBuffer: 256 * 1024 },
        );
        return new Uint8Array(await readFile(output));
      }
      const audioBytes = await renderTone("song", 440);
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
          danceMp4Path,
        ],
        { timeout: 30_000, maxBuffer: 256 * 1024 },
      );
      const danceVideoBytes = new Uint8Array(await readFile(danceMp4Path));
      const audioProbe = await readMp3Probe(
        new Response(audioBytes).body!,
        audioBytes.byteLength + 1024,
        AbortSignal.timeout(5_000),
      );
      const audioDurationMs = audioProbe.durationMs;
      let songPostId = hashText("web2-activation-e2e-song-1");
      const lyricsManifest = {
        ...firstSongFixture.lyrics,
        chainId: CHAIN_ID,
        communityId: expectedCommunityId,
        postsContract: posts.address,
        postId: songPostId,
      };
      const COMPACT_ALIGNMENT: SimulatedAlignment = {
        ...DEFAULT_ALIGNMENT,
        startMs: 200,
        charMs: 3,
        spaceMs: 2,
        lineGapMs: 40,
      };
      const expectedKaraokeManifest: KaraokeManifest = publishedKaraokeManifest(
        lyricsManifest,
        alignmentResult(
          simulatedAlignment(lyricsManifest.sourceText, COMPACT_ALIGNMENT),
          lyricsManifest,
          audioDurationMs,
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
      const firstStudyLineText = (
        lyricsManifest.lines as Array<{ text: string }>
      ).find((line) => !line.text.trim().startsWith("["))!.text;

      const ipfsDocs = new Map<string, Uint8Array>();
      let pinnedConfiguration: unknown;
      const issuedSpeechTokens = new Set<string>();
      let speechWsHits = 0;
      let speechProxyHits = 0;
      let guestRecording: Uint8Array | undefined;
      let guestSpeechCalls = 0;
      let studyTranscript: string | undefined;
      const managedProfileHash = hashText("activation-e2e-managed-profile/1");
      let activeOwnerGrant: {
        grant: OwnerBudgetGrant;
        selectionDigest: Hex;
        admissionReference: string;
      } | null = null;

      const { peer: fixturePeer, cleanup: cleanupPeer } =
        await ensureRfc1918Peer();
      cleanups.push(cleanupPeer);
      const recognitionBody = {
        schema: "pirate.recognition-profile/1" as const,
        namespace: hashText("web2-activation-e2e-recognition-ns"),
        origin: "https://recognition.activation.example",
        signer: operatorSignerAccount.address.toLowerCase(),
        providerBindingSha256: hashText("web2-activation-e2e-provider-binding"),
      };
      const databaseRoot = join(stateBase, "db");
      const rewards = mounted
        ? await (await import("./fixtures/paired-rewards.ts")).createPairedRewards({ operatorWallet: controllerAddress })
        : undefined;
      const externalFixtures = await startLocalExternalFixtures({
        rewards,
        recognition: mounted ? {
          origin: recognitionBody.origin,
          handle: mounted.mountedRecognition(
            databaseRoot,
            { namespace: recognitionBody.namespace, sha256: hashJson(recognitionBody) },
            expectedCommunityId,
            operatorSignerAccount,
            { configuration: () => pinnedConfiguration, call: (path, init) => callIngress(path, init) },
          ),
        } : undefined,
        peer: fixturePeer,
        rpcUpstreamUrl: rpcProxy.url,
        ipfsDocs,
        issuedSpeechTokens,
        karaokeStreams: [karaokeStream],
        getManagedHealth: () => ({
          profileHash: managedProfileHash,
          ownerRelease: activeOwnerGrant
            ? {
                configured: true,
                grantSha256: activeOwnerGrant.grant.sha256,
                selectionDigest: activeOwnerGrant.selectionDigest,
                admissionReference: activeOwnerGrant.admissionReference,
              }
            : { configured: false },
        }),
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
          return Response.json({ subscription: { tier: "e2e-fixture" } });
        }
        if (request.method === "POST" && url.pathname === "/v1/speech-to-text") {
          speechProxyHits++;
          if (guestRecording) {
            const audio = (await request.formData()).get("file");
            assert.ok(audio instanceof Blob);
            if (Buffer.from(await audio.arrayBuffer()).equals(guestRecording)) guestSpeechCalls++;
          }
          const text = studyTranscript ?? firstStudyLineText;
          studyTranscript = undefined;
          return Response.json({ text });
        }
        if (
          request.method === "POST" &&
          url.pathname === "/v1/forced-alignment"
        ) {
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

      // 4. Build real immutable Linux Web2 release artifacts via buildCompleteLinuxArtifacts.
      const selfFrame = await processIdentity(process.pid);
      assert.ok(selfFrame);
      const lease = await acquireOperation(
        opDir,
        "activation-e2e",
        installationId,
        { purpose: "community-activation-e2e" },
        selfFrame.pidNamespace,
      );
      cleanups.push(() => lease.release());

      const privatePracticeFlags = {
        study: true,
        karaoke: true,
        dance: true,
      };
      // Setup selects Live and Telegram too. The browser run has no storage node.
      const releaseMigrations = { ...web2PrivatePracticeMigrations(privatePracticeFlags), ...(mounted ? {} : { liveSwarm: true }) };
      const combinedMigrations = await splitNumberedMigrations(releaseMigrations);
      const web2Schema = await sourceWeb2SchemaPlan();
      const shaFile = async (filePath: string) =>
        createHash("sha256").update(await readFile(filePath)).digest("hex");
      const pins = JSON.parse(
        await readFile(
          join(canonicalSourceRoot, "deploy/linux/backend-pins.json"),
          "utf8",
        ),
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
      const esbuildCLIPath = await realpath(
        repoReq.resolve("esbuild/bin/esbuild"),
      );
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
        "deploy/linux/web2-telegram-release.ts",
        "deploy/linux/web2-live-release.ts",
        "packages/community/web2-native-business-binding.ts",
      ];
      const backendModules = [
        ...(await Promise.all(
          requiredBackendSources.map(async (rel) => {
            const source = await realpath(join(canonicalSourceRoot, rel));
            return {
              source,
              output: `source/${rel}`,
              sha256: await shaFile(source),
            };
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
        telegram: true,
        ...(mounted ? {} : { live: true }),
        migrations: releaseMigrations,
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
        wizardFiles: pairingAssets?.files ?? [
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
        schema: {
          path: workerdSchemaPath,
          sha256: await shaFile(workerdSchemaPath),
        },
        licenses: [
          {
            path: join(
              canonicalSourceRoot,
              "deploy/linux/UPSTREAM-LICENSE-MIT",
            ),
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

      // 5. Build signed bootstrap release, signed binding policy (with preassignedCommunityKey
      //    and privatePracticeTemplate — NO privatePractice at rev 1!), real-process Docker
      //    harness, pinned Caddy, managed key agent, and speech socket.
      const durableScope = "a".repeat(64);
      const [upstreamHttpsPort, ingressHttpsPort, ingressHttpPort] =
        await allocateDistinctLoopbackPorts(3) as [number, number, number];
      const networkId = "b".repeat(64);
      const daemonId = "offline-activation-e2e-daemon";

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
      const signedBootstrap = signRecord(
        bootstrapBody,
        releaseTrust,
        releasePkcs8,
      );
      await writeFile(bootstrapFile, canonical(signedBootstrap) + "\n", {
        mode: 0o600,
      });

      const dancePolicy: DancePrivatePolicyV2 = {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice and review terms."),
          publicityPolicyHash: hashText("activation-e2e-publicity/2"),
          text: "Private practice and review terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm for the 7-second interval.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      };
      const nowSecForPolicy = Math.floor(Date.now() / 1000);
      const privatePracticeTemplate: Web2PrivatePracticePolicySelection = {
        schema: "pirate.web2-private-practice-policy/1",
        ...(rewards ? { rewards: rewards.selection } : {}),
        learning: {
          study: true,
          karaoke: true,
          contract: deployed.learningRecords.address,
          releaseHash: digest({ release: "web2-community-activation-e2e" }),
          speechAdmission: {
            keyGeneration: "gen-1",
            dailyUnits: 50,
            websiteStudyReservedUnits: 10,
            telegramTrialUnits: mounted ? 1 : 0,
          },
          speechBudget: { service: "operator", className: "SpeechBudget" },
          karaokeOperator: {
            service: "operator",
            stateRoot: join(stateBase, "operator"),
            address: operatorSignerAccount.address.toLowerCase() as Address,
            issuerAddress:
              communityKaraokeSignerAccount.address.toLowerCase() as Address,
            origin: communityOrigin,
            communityAddress:
              controllerAccount.address.toLowerCase() as Address,
            paymentChainId: CHAIN_ID,
            signatureChainId: CHAIN_ID,
            paymentToken: "0x0000000000000000000000000000000000000001",
            paymentsContract: zeroAddress,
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
          policy: dancePolicy,
          source: deployedDanceSource,
          rendererService: "dance-renderer",
          rendererStateRoot: join(stateBase, "dance-renderer"),
          publisherKeyFile: dancePublisherKeyFile,
        },
      };

      const dockerSocketPath = join(
        privateRuntimeDirectory,
        "docker-fixture.sock",
      );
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

      const containerSpec: InstalledContainer = {
        key: "community",
        name: "pirate-web2-activation-e2e",
        imageId: bootstrapBody.imageId,
        configurationDigest: "e".repeat(64),
        ingress: true,
        user: "1000:1000",
        argv: [
          join(releaseRoot, builtComplete.execution.node),
          join(releaseRoot, "full-launch.mjs"),
          join(planDir, "web2-launch.json"),
        ],
        roles: [
          "application",
          "database",
          "objects",
          "jobs",
          "scheduler",
          "assets",
        ],
        network: networkId,
        mounts: [
          { source: releaseRoot, target: "/opt/pirate/release", readOnly: true },
          { source: stateBase, target: "/var/lib/pirate", readOnly: false },
          { source: privateRuntimeDirectory, target: privateRuntimeDirectory, readOnly: false },
        ],
        ports: [
          {
            ip: "127.0.0.1",
            host: upstreamHttpsPort,
            container: upstreamHttpsPort,
          },
        ],
      };
      const dockerHarness = await createRealProcessDockerHarness(
        sandbox,
        containerSpec,
        installationId,
        daemonId,
      );
      cleanups.push(() => dockerHarness.stopIfRunning());

      const caddyPath = process.env.PIRATE_CADDY_BINARY;
      const caddyHash = process.env.PIRATE_CADDY_SHA256;
      assert.ok(caddyPath && caddyHash, "pinned_caddy_required");
      const caddy = await realpath(caddyPath);
      assert.equal(await shaFile(caddy), caddyHash, "fixture_Caddy_pin_changed");
      const ingress: PublicIngress = {
        schema: "pirate.linux-public-ingress/1",
        origin: communityOrigin,
        upstream: `https://127.0.0.1:${upstreamHttpsPort}`,
        upstreamServerName: hostnameOrigin,
        upstreamCaFile: tls.certPath,
        upstreamCaSha256: await shaFile(tls.certPath),
        executable: caddy,
        executableSha256: caddyHash,
        configurationFile: join(ingressConfigDir, "Caddyfile"),
        dataDirectory: ingressDataDir,
        httpPort: ingressHttpPort,
        httpsPort: ingressHttpsPort,
        tls: { kind: "local-fixture-ca" },
      };

      const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
      const hostFingerprint = canonicalDigest({
        machineId,
        daemonId,
        installationId,
        stateRoot: stateBase,
      });

      const target = {
        installationId,
        daemonId,
        docker: dockerHarness.docker,
        dockerSha256: dockerHarness.dockerSha256,
        socket: await realpath(dockerSocketPath),
        dockerConfig: dockerConfigDir,
        stateRoot: stateBase,
        maintenanceDirectory: maintenanceDir,
        resourceDirectory: resourcesDir,
        outputDirectory: rawOutputDir,
        cwd: sandbox,
        environment: { HOME: process.env.HOME },
        hostWriters: [],
        allowedReadOnlyRoots: [releaseRoot],
        allowedWritableRoots: [stateBase, planDir, privateRuntimeDirectory],
        containers: [containerSpec],
      };
      const targetDigest = web2TargetDigest(
        target,
        ingress,
        privateRuntimeDirectory,
      );

      const bot = pairedTelegram(communityOrigin, stateBase);
      await mkdir(bot.policy.stateRoot, { mode: 0o700 });
      const bindingPolicyBody: Web2RuntimeBindingPolicy = {
        schema: "pirate.web2-runtime-binding-policy/1",
        bootstrapArtifactDigest: bootstrapBody.artifactDigest,
        bootstrapSourceDigest: bootstrapBody.sourceDigest,
        installationId,
        generation: 1,
        issuedAt: Date.now() - 60_000,
        expiresAt: Date.now() + 86_400_000,
        origin: communityOrigin,
        hostFingerprint,
        preassignedCommunityKey,
        privatePracticeTemplate,
        telegram: bot.policy,
        ...(mounted ? {} : { live: {
          schema: "pirate.web2-live-policy/1", enabled: true, hostWallet: controllerAddress,
          swarmNodeUrl: "https://swarm-node.test", swarmGatewayUrl: "https://swarm-gateway.test",
          postageBatchId: "cd".repeat(32), feedKeyFile: liveFeedKeyFile, nodeAuthTokenFile: swarmAuthFile,
        } }),
        graph: {
          installationId,
          durableScope,
          releaseRoot,
          schemaPath: join(releaseRoot, "workerd.capnp"),
          stateRoots: {
            configuration: planDir,
            database: join(stateBase, "db"),
            objects: join(stateBase, "objects"),
            jobs: join(stateBase, "jobs"),
            scheduler: join(stateBase, "scheduler"),
            readiness: join(stateBase, "readiness"),
          },
          socket: join(privateRuntimeDirectory, "control.sock"),
          applicationBindings: [
            {
              name: "APPLICATION_PROFILE_HASH",
              text: hashText("activation-e2e-app-profile/1"),
            },
            {
              name: "RECOGNITION_PROFILE_JSON",
              text: JSON.stringify({
                ...recognitionBody,
                sha256: hashJson(recognitionBody),
              }),
            },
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
          allowedOrigins: [
            ...(mounted ? [recognitionBody.origin] : []),
            ...(rewards?.allowedOrigins ?? []),
            ...(mounted ? [] : ["https://swarm-node.test"]),
            communityOrigin,
            "https://rpc.test",
            "https://ipfs.test",
            "https://managed.local.test",
            "https://speech.test",
          ],
          secretBindings: [
            {
              name: "COMMUNITY_PUBLISHER_PRIVATE_KEY",
              path: dancePublisherKeyFile,
            },
          ],
          listenAddress: `127.0.0.1:${upstreamHttpsPort}`,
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
        target,
        ingress,
        currentAdmissionFile: admissionFile,
        bindingDirectory: planDir,
        nativeRuntimeDirectory: privateRuntimeDirectory,
      };
      const signedBindingPolicy = signRecord(
        bindingPolicyBody,
        releaseTrust,
        releasePkcs8,
      );
      await writeFile(bindingPolicyFile, canonical(signedBindingPolicy) + "\n", {
        mode: 0o600,
      });

      const registrationAuthority = { registrar: registrarAccount.address.toLowerCase() as Address, registrarRevision: "1",
        maxSafeBlockAgeSeconds: String(wizardPolicy.maxSafeBlockAgeSeconds) };
      // Start real managed key agent admitting all Web2 dynamic record purposes
      // including publishing-activation and private-practice-activation.
      const keyAuth = randomBytes(32);
      // The credential of the publishing service, which the agent keeps until its inputs are approved.
      const managedInputsFile = join(sandbox, "service", "service-secrets", "managed-inputs.json"), serviceCredential = randomBytes(32).toString("base64url");
      await mkdir(dirname(managedInputsFile), { recursive: true, mode: 0o700 });
      await writeFile(join(rolesDir, "service-auth.txt"), serviceCredential, { mode: 0o600 });
      const serviceKey = { ref: "service-auth", generation: 1, path: join(rolesDir, "service-auth.txt"), bytes: 43,
        attended: { managedInputsFile, inputsTrust: releaseTrust } };
      const keyAgent = await startManagedKeyAgent({
        socket: join(keyAgentDir, "key.sock"),
        directory: keyAgentDir,
        installationId,
        authenticationKey: keyAuth,
        lease,
        keys: [
          ...(browserLab ? [
            { ref: "community-media", generation: 1, path: mediaKeyFile, bytes: 32 },
            { ref: "community-publisher", generation: 1, path: rawPublisherFile, bytes: 32 },
          ] : []),
          {
            ref: "speech-master-key",
            generation: 1,
            path: speechMasterKeyFile,
            bytes: 32,
          },
          serviceKey,
        ],
        signingKeyFile: releaseIssuerKeyFile,
        trust: releaseTrust,
        permittedProfileDigests: new Set(),
        capturedRoots: [cohortDir],
        web2Signing: {
          directory: web2SigningDir,
          // What the installed agent may sign, from its own code.
          admissions: deriveHostAdmissions({ bootstrapFile, bindingPolicyFile, bootstrap: bootstrapBody, policy: bindingPolicyBody,
            registrationAuthority }),
        },
      });
      cleanups.push(() => keyAgent.close());
      let keyClient = await createManagedKeyClient({
        socket: join(keyAgentDir, "key.sock"),
        installationId,
        authenticationKey: keyAuth,
        lease,
        web2SigningDirectory: web2SigningDir,
      });
      cleanups.push(async () => keyClient.dispose());

      const signDynamic = async <T,>(
        purpose:
          | "full-release"
          | "application-release"
          | "host-admission"
          | "install-plan"
          | "publishing-activation"
          | "private-practice-activation",
        body: T,
        generation: number,
        registrationWitness?: Hex,
      ): Promise<SignedRecord<T>> => {
        const signed = (await keyClient.signWeb2Record({
          purpose,
          body: structuredClone(body),
          generation,
          ...(registrationWitness ? { registrationWitness } : {}),
        })) as SignedRecord<T>;
        assert.equal(
          canonical(verifyRecord(signed, releaseTrust)),
          canonical(body),
        );
        return signed;
      };

      const speechVault = await openCommunitySpeechVault({
        stateRoot: wizardStateDir,
        lease,
        channel: keyClient,
        keyRef: "speech-master-key",
        keyGeneration: 1,
        installationId,
        send: fakeElevenLabsHttp,
      });
      cleanups.push(async () => speechVault.dispose());

      const speechHost = await openInstalledCommunitySpeech(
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
      cleanups.push(async () => {
        await speechHost.close();
        speechHost.vault.dispose();
      });

      const localIpfsGateway = `http://${fixturePeer}:${externalFixtures.port}`;
      let danceRenderer: SupervisedDanceRenderer | undefined =
        await openInstalledCommunityDanceRenderer(
          wizardStateDir,
          {
            policy: signedBindingPolicy,
            trust: releaseTrust,
            lease,
          },
          {
            ipfsGateways: [localIpfsGateway],
            renderTimeoutMs: 60_000,
          },
        );
      cleanups.push(async () => {
        await danceRenderer?.close();
      });
      const expectedRendererSocket = communityDanceRendererSocket(readbackKeyFile);
      assert.equal(danceRenderer.socketPath, expectedRendererSocket);
      const initialRendererSockStat = await lstat(expectedRendererSocket);
      assert.equal(initialRendererSockStat.isSocket(), true);
      assert.equal(initialRendererSockStat.mode & 0o777, 0o600);
      const initialRendererHealth = (await (
        await fetchCommunityDanceRendererSocket(
          expectedRendererSocket,
          new Request("https://community-dance-renderer.internal/health", {
            method: "GET",
          }),
          5_000,
        )
      ).json()) as {
        ok: boolean;
        ffmpeg: {
          major: number;
          minor: number;
          ffmpegVersion: string;
          ffprobeVersion: string;
          encoders: string[];
        };
        totalCompleted: number;
      };
      assert.equal(initialRendererHealth.ok, true);
      assert.equal(initialRendererHealth.ffmpeg.major, PINNED_FFMPEG_MAJOR);
      assert.equal(initialRendererHealth.ffmpeg.minor, PINNED_FFMPEG_MINOR);
      for (const enc of REQUIRED_FFMPEG_ENCODERS) {
        assert.ok(initialRendererHealth.ffmpeg.encoders.includes(enc));
      }
      console.log(
        `[activation-e2e] socket-ready pid=${danceRenderer.childPid()} socket=${expectedRendererSocket} mode=0600 ffmpeg=${initialRendererHealth.ffmpeg.ffmpegVersion} encoders=${initialRendererHealth.ffmpeg.encoders.join(",")}`,
      );

      // 6. Wire Wizard + hosted enrollment transport (real CommunityDirectoryV3
      //    rev-1 registration) + runtime binder + local installation + publishing
      //    setup + activation host port.
      const fixtureFetch: typeof fetch = (input, init) => {
        const req = new Request(input, init);
        const u = new URL(req.url);
        const route = externalFixtures.routes.find((r) => r.origin === u.origin);
        assert.ok(route, `unexpected fixture fetch origin: ${u.origin}`);
        return fetch(
          new Request(route.upstream + u.pathname + u.search, req),
          { redirect: "manual" },
        );
      };
      const chainClient = createPublicClient({
        chain: web2ChainDef,
        transport: http("https://rpc.test", {
          retryCount: 0,
          fetchFn: fixtureFetch,
        }),
        cacheTime: 0,
      });
      const contentTransport = (request: Request) => {
        const u = new URL(request.url);
        assert.ok(
          u.pathname.startsWith("/ipfs/"),
          `unexpected_ipfs_path:${u.pathname}`,
        );
        return fixtureFetch(
          new Request(new URL(u.pathname, "https://ipfs.test"), request),
        );
      };
      const chainAuthority = {
        client: chainClient,
        send: contentTransport,
        now: () => BigInt(Math.floor(Date.now() / 1000)),
        maxSafeBlockAgeSeconds: BigInt(wizardPolicy.maxSafeBlockAgeSeconds),
        deployment: {
          ...directoryDeployment,
          deploymentBlock: String(directory.block),
        },
        registrar: registrarAccount.address.toLowerCase() as Address,
        registrarRevision: 1n,
      };

      // Pin the first local CA across publishing, activation and ordinary restart.
      let ingressCa: Buffer | undefined;
      const ingressAuthority = async () => ingressCa ??= await readFile(ingressRoot);
      const callIngress = async (path: string, init: RequestInit = {}) =>
        callHttpsListener(ingressHttpsPort, communityOrigin, await ingressAuthority(), path, init);
      const startAgain = async () => {
        await execFileAsync(dockerHarness.docker, [
          "container",
          "start",
          "ignored",
        ]);
        // Wait for workerd listener to reopen.
        const reopenDeadline = Date.now() + 30_000;
        let reopened = false;
        while (Date.now() < reopenDeadline) {
          try {
            const probe = await callIngress("/api/capabilities");
            if (probe.status === 200) {
              reopened = true;
              break;
            }
          } catch {
            // Listener starting.
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!reopened) {
          const launchLog = await readFile(
            dockerHarness.childLogPath,
            "utf8",
          ).catch(() => "");
          console.error("[activation-e2e] reopen full-launch.log:\n" + launchLog);
        }
        assert.ok(reopened, "workerd did not reopen after the restart");
      };
      const enrollmentService = await pairedEnrollment({
        rpc: rpcProxy.url,
        policy: wizardPolicy,
        registrar: registrarAccount,
        communityId: expectedCommunityId,
        origin: communityOrigin,
        configuration: (uri) =>
          contentTransport(new Request("https://ipfs.test/ipfs/" + uri.slice("ipfs://".length))),
        ingress: callIngress,
      });
      cleanups.push(enrollmentService.close);
      const hostedTransport = enrollmentService.transport;

      const publisherProof = {
        selected: async () => ({
          address: publisherAccount.address.toLowerCase() as Address,
          keyReference: mounted ? "community-publisher" : "publisher-key-e2e",
          generation: 1,
          custodyBindingDigest: mounted ? hashJson({
            installationId, publisher: publisherAccount.address.toLowerCase(),
            keyReference: "community-publisher", generation: 1,
          }) : hashText("publisher-custody-e2e"),
        }),
        signEnrollment: async () => ({
          recipient: publisherAccount.address.toLowerCase() as Address,
          signature: ("0x" + "11".repeat(65)) as Hex,
        }),
      };

      // Managed owner grant port implementing real validateOwnerGrant + health exposure.
      const preparedGrants = new Map<
        string,
        {
          selectionDigest: Hex;
          admissionReference: string;
          grant: OwnerBudgetGrant;
          attached: boolean;
        }
      >();
      const grantWindowBaseSec = Math.floor(Date.now() / 1000);
      const grants: ManagedOwnerGrantPort = {
        prepare: async (scope) => {
          const nowSec = grantWindowBaseSec;
          const grantBase = {
            schema: "pirate.owner-publishing-grant/1" as const,
            sha256: "0x" + "0".repeat(64),
            communityId: scope.communityId,
            communityOrigin: scope.origin,
            ownerWallet: scope.ownerWallet,
            policy: scope.policy,
            destination: {
              chainId: scope.chainId,
              postsContract: scope.postsContract,
              publisher: scope.publisher,
            },
            validFrom: nowSec - 60,
            expiresAt: nowSec + 86_400 * 30,
            limits: {
              songs: 50,
              pinAdds: 200,
              pinBytes: String(500 * 1024 * 1024),
              recognitionRequests: 50,
              postFeeWei: "100000000000000000",
            },
          };
          const grant: OwnerBudgetGrant = validateOwnerGrant({
            ...grantBase,
            sha256: ownerGrantDigest(grantBase),
          });
          const admissionReference = `e2e-admission-${scope.communityId.slice(2, 10)}`;
          const selectionDigest = hashJson({
            schema: "pirate.web2-configured-owner-grant/1",
            scope,
            admissionReference,
            grant,
          });
          const existing = preparedGrants.get(selectionDigest);
          if (!existing) {
            preparedGrants.set(selectionDigest, {
              selectionDigest,
              admissionReference,
              grant,
              attached: false,
            });
          }
          return {
            schema: "pirate.web2-configured-owner-grant/1",
            selectionDigest,
            scope,
            admissionReference,
            grant,
          };
        },
        attach: async (selectionDigest) => {
          const row = preparedGrants.get(selectionDigest);
          assert.ok(row, "unknown_selection_digest");
          row.attached = true;
          activeOwnerGrant = {
            grant: row.grant,
            selectionDigest: row.selectionDigest,
            admissionReference: row.admissionReference,
          };
          return {
            selectionDigest,
            grantDigest: row.grant.sha256,
            admissionReference: row.admissionReference,
            state: "attached",
          };
        },
        reconcile: async (selectionDigest) => {
          const row = preparedGrants.get(selectionDigest);
          assert.ok(row, "unknown_selection_digest");
          return {
            selectionDigest,
            grantDigest: row.grant.sha256,
            admissionReference: row.admissionReference,
            state: row.attached ? "attached" : "absent",
          };
        },
      };

      const readOriginalPlan = async () => {
        try {
          return verifyRecord(
            JSON.parse(
              await readFile(originalPlanFile, "utf8"),
            ) as SignedRecord<Web2InstallPlan>,
            releaseTrust,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      };

      // A host signs and checks with its own policy. After the return that is the new one.
      let hostPractice = privatePracticeTemplate;
      const resolvePrivatePracticeRevision = async () => {
        let raw = "";
        try {
          raw = await readFile(privatePracticeActivationFile, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return undefined;
          throw error;
        }
        if (!raw.length) return undefined;
        const plan = await readOriginalPlan();
        assert.ok(plan);
        const verified = web2PrivatePracticeActivationBody(
          verifyRecord(
            JSON.parse(raw) as SignedRecord<unknown>,
            releaseTrust,
          ),
          plan,
          hostPractice,
        );
        return {
          learningContract: verified.learningRecords,
          configurationRevision: verified.configurationRevision,
        };
      };

      const bindingInputs: Parameters<typeof createWeb2RuntimeBinder>[0] = {
        bootstrap: signedBootstrap,
        trust: releaseTrust,
        policy: signedBindingPolicy,
        lease,
        now: () => Date.now(),
        chain: chainAuthority,
        publishing: {
          directory: wizardStateDir,
          grants,
          publisher: publisherProof,
        },
        signRelease: (body) => signDynamic("full-release", body, 1),
        signApplicationRelease: (body) =>
          signDynamic("application-release", body, 1),
        signAdmission: (body) =>
          signDynamic("host-admission", body, body.generation),
        signProfile: (body, generation, witness) =>
          signDynamic("install-plan", body, generation, witness),
      };
      const bootstrapInstall = await createWeb2BootstrapInstallation(
        bindingInputs,
        wizardStateDir,
      );
      cleanups.push(async () => {
        await bootstrapInstall.shutdownService();
      });

      const activatePublishing = async (
        attachment: Parameters<typeof web2PublishingActivationBodyFor>[0]["attachment"],
      ) => {
        const plan = await readOriginalPlan();
        assert.ok(plan, "original plan required for publishing activation");
        const body = web2PublishingActivationBodyFor({
          plan,
          attachment,
          managedProfileHash,
          managedProfileGeneration: 1,
        });
        const signed = await signDynamic(
          "publishing-activation",
          body,
          body.generation,
        );
        await writeFile(
          publishingActivationFile,
          canonical(signed) + "\n",
          { mode: 0o600 },
        );
        assert.equal(
          canonical(
            web2PublishingActivationBody(
              verifyRecord(signed, releaseTrust),
              plan,
            ),
          ),
          canonical(body),
        );
        return canonicalDigest(body);
      };

      const activatePrivatePracticeHost = async (
        input: {
          configurationRevision: number;
          configurationUri: string;
          configurationSha256: Hex;
          activationTransactionHash: Hex;
          danceOwnerContextExpiresAtSeconds: number;
        },
        _draft: LinuxWeb2Draft,
      ) => {
        const plan = await readOriginalPlan();
        assert.ok(plan, "original plan required for private-practice activation");
        const body = web2PrivatePracticeActivationBodyFor({
          plan,
          configurationRevision: input.configurationRevision,
          configurationUri: input.configurationUri,
          configurationSha256: input.configurationSha256,
          activationTransactionHash: input.activationTransactionHash,
          danceOwnerContextExpiresAtSeconds:
            input.danceOwnerContextExpiresAtSeconds,
          privatePractice: hostPractice,
        });
        const signed = await signDynamic(
          "private-practice-activation",
          body,
          body.generation,
        );
        await writeFile(
          privatePracticeActivationFile,
          canonical(signed) + "\n",
          { mode: 0o600 },
        );
        return canonicalDigest(body);
      };

      let dns: Awaited<ReturnType<typeof createWeb2DnsSetup>> | undefined;
      if (!named) {
        const dnsDir = join(wizardStateDir, "dns");
        await mkdir(dnsDir, { recursive: true, mode: 0o700 });
        let dnsTxt = "";
        dns = await createWeb2DnsSetup({
          directory: dnsDir,
          serverIpv4: "203.0.113.10",
          resolver: {
            resolveTxt: async () => [[dnsTxt]],
            resolve4: async () => ["203.0.113.10"],
            resolve6: async () => [],
          },
        });
        await dns.select({
          name: "Launch Activation Community",
          hostname: hostnameOrigin,
        });
        dnsTxt = dns.snapshot().challenge!.value;
        await dns.check();
      }

      const storage = browserLab ? await provisionDanceStorage(null, lease, keyClient, ipfsDocs) : undefined;
      if (!storage) cleanups.push(await listenMediaRoom(readbackKeyFile));
      const openPublishingReader = () => createWeb2PublishingSetup(wizardStateDir, {
        hostInstallationId: installationId,
        publisher: publisherProof,
        publishing: {
          chain: chainAuthority,
          grants,
          resolvePrivatePracticeRevision,
        },
        now: () => Math.floor(Date.now() / 1000),
      });
      let registeredEnrollment: Web2WizardView["enrollment"] = null;
      const openStorage = async () => storage ? openInstalledCommunityStorage(wizardStateDir, bindingInputs, {
        ...storage.storageInputs,
        canonicalTransport: async (request) => {
          const url = new URL(request.url);
          assert.equal(url.origin, communityOrigin);
          return callHttpsListener(upstreamHttpsPort, communityOrigin, tls.certPem, url.pathname + url.search, {
            method: request.method,
            headers: request.headers,
            body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
          });
        },
        registeredAttachment: async () => {
          const plan = await readOriginalPlan();
          assert.ok(plan && registeredEnrollment);
          const reader = await openPublishingReader();
          return reader.attachment(linuxWeb2DraftFrom({ ...plan.draft, enrollment: registeredEnrollment }));
        },
      }) : undefined;
      let installedStorage = await openStorage();
      if (installedStorage) cleanups.push(async () => installedStorage?.close());
      const mediaStorage = installedStorage?.vault;
      const openTelegram = () => openInstalledCommunityTelegram(wizardStateDir, bindingInputs, { transport: bot.transport });
      let telegram: Awaited<ReturnType<typeof openTelegram>> | undefined = await openTelegram();
      cleanups.push(async () => telegram?.close());
      const connectBot = (host: NonNullable<typeof telegram>, baseGeneration: number) => host.setup.act("telegram-connect",
        { botToken: bot.fixture.credential, requestId: randomBytes(16).toString("hex"), baseGeneration }, { origin: communityOrigin });

      const inputs: Omit<Parameters<typeof createWeb2WizardRuntime>[0], "authorization"> = {
        directory: wizardStateDir,
        dist: wizardDistDir,
        custody: lease,
        policy: wizardPolicy,
        notice: wizardNotice,
        hostInstallationId: installationId,
        preassignedCommunityKey,
        mediaStorage,
        telegram: telegram?.setup,
        signingOrigin: pairingAssets?.origin ?? "https://account.megaeth.com",
        signingClosureSha256: pairingAssets?.digest,
        signingPreflightTransport: pairingAssets?.transport,
        ...(named ? { hostedOrigin: named.forInstallation(installationId) } : { dns }),
        deployment: {
          rpcUrl: "https://rpc.test",
          posts: {
            address: posts.address,
            runtimeCodeHash: postsCodeHash,
            deploymentBlock: String(posts.block),
          },
          ipfsGateways: ["https://ipfs.test"],
          freshness: { maxSafeBlockAgeSeconds: String(wizardPolicy.maxSafeBlockAgeSeconds) },
          postingPeriod: "2026-12",
          managedOrigin: "https://managed.local.test",
        },
        configuration: {
          operatorPayments: zeroAddress,
          signingKeyId: "publisher-key-1",
          policies: {
            admission: {
              version: CATALOG_OWNER_POLICY_VERSION,
              sha256: CATALOG_OWNER_POLICY_HASH,
            },
            moderationSigner: adminAccount.address.toLowerCase() as Address,
            recognition: {
              ...recognitionBody,
              sha256: hashJson(recognitionBody),
            },
          },
        },
        pinConfiguration: async (pin) => {
          pinnedConfiguration = JSON.parse(new TextDecoder().decode(pin.bytes));
          const cid = pin.uri.slice("ipfs://".length);
          ipfsDocs.set(cid, new Uint8Array(pin.bytes));
        },
        transport: hostedTransport,
        publisherProof,
        speechCredential: speechVault,
        installation: bootstrapInstall.port,
        publishing: {
          chain: chainAuthority,
          grants,
          activate: activatePublishing,
          resolvePrivatePracticeRevision,
        },
        activation: {
          template: privatePracticeTemplate,
          chain: chainAuthority,
          activate: activatePrivatePracticeHost,
        },
      };
      const scope = {
        policy: wizardPolicy,
        controller: controllerAddress,
        publisher: publisherAccount.address.toLowerCase() as Address,
        origin: communityOrigin,
        communityKey: preassignedCommunityKey,
        installationId,
        host: {
          generation: 1,
          durableScope,
          hostFingerprint,
          releaseArtifactDigest: sharedBytes32(bootstrapBody.artifactDigest),
          releaseSourceDigest: sharedBytes32(bootstrapBody.sourceDigest),
          targetDigest,
        },
        name: "Launch Activation Community",
        configuration: inputs.configuration,
        deployment: inputs.deployment,
        maxGrantSeconds: 31 * 86400,
        learning: deployed.learningRecords.address,
        dance: deployed.danceVerdicts.address,
      };
      async function pair(start: (nonce: Buffer) => ReturnType<typeof startPairedOperator>) {
        const nonce = randomBytes(32);
        try {
          const paired = await start(nonce);
          cleanups.push(() => paired.close());
          const code = nonce.toString("base64url");
          const ui = browserLab && pairingAssets && storage
            ? await browserLab.connectBrowser({
                assets: pairingAssets, origin: paired.origin, code, scope, named, key: controllerOwner,
                storage: storage.fixtureCredential, speech: SIM_API_KEY, cleanups, bot: bot.fixture,
              }) : undefined;
          const operator = ui?.operator ?? await pairStagingWizard(paired.origin, code);
          assert.equal((await fetch(paired.origin + "/api/web2/state")).status, 403);
          return { operator, ui, close: () => paired.close() };
        } finally {
          nonce.fill(0);
        }
      }
      const [frontPort, innerPort] = await allocateDistinctLoopbackPorts(2) as [number, number];
      const { operator, ui, close: closeWizard } = await pair(async (pairingSecret) => startPairedOperator({
        installationId,
        setup: "linux-web2",
        frontPort,
        innerPort,
        pairingSecret,
        pairingNonceDirectory: sandbox,
        assertHeld: () => lease.assertHeld(),
        createRuntime: (authorization) => createWeb2WizardRuntime({ ...inputs, authorization }),
      }));
      // A looser reader would let the operator accept chain state that the
      // registrar cannot use. Refuse before the first wallet request.
      assert.throws(() => stagingApprovals(operator, {
        ...scope,
        deployment: { ...scope.deployment, freshness: { maxSafeBlockAgeSeconds: "3600" } },
      }, controllerOwner), /staging_wizard_freshness_mismatch/);
      const approvals = stagingApprovals(operator, scope, controllerOwner);
      const runWizard = operator.send;

      // 7. Step 1 of fresh install: Save ElevenLabs speech credential, prepare
      //    (consuming CSPRNG preassignedCommunityKey), authorize, install (rev 1
      //    boots real full-launch.mjs + workerd + inline rev-1 registration!).
      if (!ui) await runWizard("speech-save", {
        apiKey: SIM_API_KEY,
        requestId: "a".repeat(32),
        baseGeneration: null,
      });
      // The Wizard's own key check is not speech the host proxied.
      speechProxyHits = 0;
      const preparedView = ui ? await ui.click("prepare", "Connect wallet") : await approvals.prepare();
      assert.equal(
        preparedView.selection?.communityId,
        expectedCommunityId,
        "Wizard prepare must consume preassignedCommunityKey",
      );
      assert.ok(preparedView.challenge);

      // Reject the old fixture account for this fresh community. Check the
      // actual Wizard requests with the same validator as the signing window.
      assert.throws(
        () => mossSigningPurpose(preparedView.challenge, previousControllerAddress),
        /web2_wallet_request_invalid/,
      );
      await assert.rejects(
        stagingApprovals(operator, { ...scope, controller: previousControllerAddress }, controllerOwner).authorize(),
        /staging_wizard_scope_mismatch/,
      );
      if (ui) await ui.click("authorize", "Approve");
      else await approvals.authorize();
      const planView = ui ? await ui.observed("installation-prepare") : await runWizard("installation-prepare");
      assert.ok(planView.installPlan && planView.installationChallenge);
      await assert.rejects(
        stagingApprovals(operator, {
          ...scope, host: { ...scope.host, hostFingerprint: "another-host" },
        }, controllerOwner).install(),
        /staging_wizard_plan_mismatch/,
      );
      // The address has its certificate before the approval, and nothing behind it yet.
      assert.equal((await callIngress("/health")).status, 502);
      await assert.rejects(readFile(join(planDir, "web2-start-intent.json")), { code: "ENOENT" });
      const installedRev1View = ui ? await ui.click("install", "Approve") : await approvals.install();
      assert.equal(installedRev1View.observation?.state, "running");
      registeredEnrollment = installedRev1View.enrollment ?? null;
      const consumed = registeredEnrollment?.operations.find(
        (op) => op.kind === "registration" && op.state === "consumed",
      );
      assert.ok(registeredEnrollment && consumed?.transactionHash, "rev-1 registration must be consumed");
      await enrollmentService.verify(registeredEnrollment.enrollmentId, consumed.transactionHash);

      const ingressLeaf = await verifiedIngressLeaf(ingressHttpsPort, hostnameOrigin, await ingressAuthority());
      assert.equal((await callIngress("/_operator")).status, 404);
      console.log(JSON.stringify({ event: "paired-caddy-ingress", executableSha256: caddyHash, tls: "local-fixture-ca" }));

      // Verify rev-1 live capabilities, /health, /terms, /privacy, and Study 404.
      const rev1CapsRes = await callIngress("/api/capabilities");
      assert.equal(rev1CapsRes.status, 200, await rev1CapsRes.clone().text());
      if (rewards) assert.equal((await rev1CapsRes.clone().json() as { rewards?: boolean }).rewards, undefined);
      const rev1Caps = (await rev1CapsRes.json()) as Record<string, unknown>;
      assert.equal(rev1Caps.study, false);
      assert.equal(rev1Caps.learningServiceMode, undefined);
      assert.equal(rev1Caps.dance, undefined);
      assert.equal(rev1Caps.upload, false);
      assert.equal(rev1Caps.publication, false);

      const rev1HealthRes = await callIngress("/health");
      assert.equal(rev1HealthRes.status, 200);
      const rev1Health = (await rev1HealthRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal(rev1Health.schema, "pirate.community-application/1");
      assert.equal(rev1Health.infrastructure, "provisioned");
      assert.equal(
        rev1Health.danceOwnerContextExpiresAt,
        undefined,
        "rev-1 /health must not report danceOwnerContextExpiresAt",
      );

      for (const policyPath of ["/terms", "/privacy"] as const) {
        const res = await callIngress(policyPath);
        assert.equal(res.status, 200, `${policyPath} must return 200`);
        const text = await res.text();
        assert.ok(text.length > 200, `${policyPath} must return policy copy`);
        if (policyPath === "/terms") {
          assert.match(text, /Signing in does not authorize any payment/);
          assert.match(text, /Finished Study and Karaoke results are public/);
        } else {
          assert.match(text, /When a reviewer decides about your dance, the result is public and stays\./);
        }
        assert.equal(
          /pirate/i.test(text),
          false,
          `${policyPath} must not mention Pirate`,
        );
        // /privacy names the wallet address that a public Dance result shows.
        if (policyPath === "/terms")
          assert.equal(
            /\bwallet\b/i.test(text),
            false,
            `${policyPath} must use account wording instead of wallet jargon`,
          );
      }

      const rev1StudyRes = await callIngress(
        `/api/study/song?postId=${songPostId}`,
      );
      assert.equal(rev1StudyRes.status, 404);

      // Confirm activation is strictly blocked before publishing-attach completes.
      await assert.rejects(
        () => runWizard("activation-prepare"),
        /web2_publishing_attachment_required/,
      );

      // 8. Complete publishing-attach (controller as owner under D1 — no editable owner).
      const pubPrepView = ui ? await ui.click("publishing-prepare", "Approve") : await approvals.preparePublishing();
      assert.ok(pubPrepView.publishing?.typedData);
      // The same press asks for the signature.
      if (ui) await ui.observed("publishing-authorize");
      else await approvals.authorizePublishing();
      const pubAttachedView = ui ? await ui.observed("publishing-attach") : await runWizard("publishing-attach");
      assert.equal(pubAttachedView.publishing?.attached, true);
      assert.equal(pubAttachedView.publishing?.live, true);

      const postPubCapsRes = await callIngress("/api/capabilities");
      assert.equal(postPubCapsRes.status, 200);
      const postPubCaps = (await postPubCapsRes.json()) as Record<
        string,
        unknown
      >;
      // The site stays open. Nobody can post until the restart of the next approval.
      assert.equal(postPubCaps.upload, false);
      assert.equal(postPubCaps.publication, false);
      assert.equal(postPubCaps.study, false);
      await assert.rejects(readFile(join(planDir, "web2-publishing-activation-applied.json")), { code: "ENOENT" });
      // A server restart between the approvals starts the site again with the
      // signed attachment beside it. It must not open posting before approval 4.
      assert.ok((await readFile(publishingActivationFile, "utf8")).length > 0);
      await execFileAsync(dockerHarness.docker, ["container", "stop", "--time", "30", "ignored"]);
      await startAgain();
      const betweenCaps = await (await callIngress("/api/capabilities")).json() as Record<string, unknown>;
      assert.equal(betweenCaps.upload, false, "posting opened before approval 4");
      assert.equal(betweenCaps.publication, false, "posting opened before approval 4");
      assert.equal(betweenCaps.study, false);

      // 9. Run the post-enrollment Wizard activation step:
      //    activation-prepare -> atomic 2-call batch in ONE tx from the controller contract
      //    -> activation-confirm (signs web2-private-practice-activation.json +
      //    restarts real full-launch.mjs/workerd rev 1 -> rev 2 + measures duration!).
      const actPrepView = ui ? await ui.observed("activation-prepare") : await runWizard("activation-prepare");
      assert.ok(actPrepView.activation?.prepared);
      assert.ok(actPrepView.activation.batch);
      assert.ok(actPrepView.activation.requestDigest);
      assert.ok(actPrepView.activation.expiresAtSeconds);
      const batch = checkedCommunityActivationBatch(
        actPrepView.activation.batch,
        controllerAddress,
      );
      assert.equal(batch.calls.length, 2, "activation batch must have 2 calls");

      // Execute BOTH calls atomically in ONE transaction. The owner key signs
      // the controller's batch digest and the admin account relays it, so the
      // sender is not the controller while both calls see the controller
      // contract as msg.sender, which is what activation-confirm verifies.
      await assert.rejects(
        stagingApprovals(operator, { ...scope, dance: directory.address }, controllerOwner).activation(),
        /staging_wizard_batch_mismatch/,
      );
      const approved = await approvals.activation();
      assert.equal(approved.requestDigest, actPrepView.activation.requestDigest);
      assert.deepEqual(approved.calls, batch.calls.map((c) => ({ target: c.address, data: c.data })));
      const relay = async (calls: typeof approved.calls) => {
        assert.deepEqual(calls, approved.calls);
        const activationBatch = await sendStagingBatch({
          client: anvil.client,
          sponsor: adminWallet,
          key: controllerOwner,
          controller: controllerAddress,
          calls,
          deadline: (await anvil.client.getBlock({ blockTag: "latest" })).timestamp + 600n,
        });
        const batchReceipt = activationBatch.receipt;
        const batchTxHash = batchReceipt.transactionHash;
        assert.equal(batchReceipt.from.toLowerCase(), adminAccount.address.toLowerCase());
        assert.equal(batchReceipt.to?.toLowerCase(), controllerAddress);
        assert.equal(
          batchReceipt.status,
          "success",
          "atomic 2-call activation batch must succeed in one transaction",
        );
        // Mine a block synced with wall clock so safeBlock.timestamp <= now.
        const latestAfterBatch = await anvil.client.getBlock({
          blockTag: "latest",
        });
        const syncTs = Math.max(
          Number(latestAfterBatch.timestamp) + 1,
          Math.floor(Date.now() / 1000) - 2,
        );
        await anvil.rpc("evm_setNextBlockTimestamp", [syncTs]);
        await anvil.rpc("evm_mine", []);

        return batchTxHash;
      };
      let batchTxHash: Hex;
      let actConfirmView: Awaited<ReturnType<typeof runWizard>>;
      try {
        if (ui) {
          ({ view: actConfirmView, transactionHash: batchTxHash } = await ui.activate(relay));
        } else {
          batchTxHash = await relay(approved.calls);
          actConfirmView = await runWizard("activation-confirm", {
            transactionHash: batchTxHash.toLowerCase(),
            requestDigest: approved.requestDigest,
          });
        }
      } catch (err) {
        const launchLog = await readFile(
          dockerHarness.childLogPath,
          "utf8",
        ).catch(() => "");
        console.error("[activation-e2e] full-launch.log:\n" + launchLog);
        throw err;
      }
      assert.equal(actConfirmView.activation?.confirmedOnChain, true);
      assert.equal(actConfirmView.activation?.pending, false);
      assert.equal(actConfirmView.activation?.live, true);
      await assert.rejects(approvals.activation(), /staging_wizard_already_submitted/);
      console.log("[activation-e2e] paired-wizard-staging-approvals", JSON.stringify({
        communityId: expectedCommunityId,
        controller: controllerAddress,
        registration: installedRev1View.enrollment!.operations.find((op) => op.kind === "registration")!.transactionHash,
        activation: batchTxHash,
        activationDigest: approved.requestDigest,
      }));
      await ui?.close();
      const restartElapsedMs = actConfirmView.activation?.restartElapsedMs;
      assert.equal(
        typeof restartElapsedMs,
        "number",
        "activation must record measured restartElapsedMs",
      );
      assert.ok(
        restartElapsedMs! > 0 && restartElapsedMs! < 60_000,
        `expected rev 1 -> rev 2 restart under 60s, got ${restartElapsedMs}ms`,
      );
      const expectedExpiresAtSeconds = actConfirmView.activation!.expiresAtSeconds!;
      console.log(
        `[activation-e2e] measured rev 1 -> rev 2 restartElapsedMs=${restartElapsedMs}ms, danceOwnerContextExpiresAtSeconds=${expectedExpiresAtSeconds}`,
      );

      // Verify on-chain admission + 10-year ownerContext directly on Anvil.
      assert.equal(
        await anvil.client.readContract({
          address: deployed.learningRecords.address,
          abi: learningResultsV5Abi,
          functionName: "isAdmitted",
        }),
        true,
      );
      assert.equal(
        await anvil.client.readContract({
          address: deployed.danceVerdicts.address,
          abi: danceVerdictsAbi,
          functionName: "isAdmitted",
        }),
        true,
      );
      const onChainSourceHash = (await anvil.client.readContract({
        address: deployed.danceVerdicts.address,
        abi: danceVerdictsAbi,
        functionName: "sourceHash",
      })) as Hex;
      assert.equal(onChainSourceHash, deployedDanceSource.sourceHash);
      const ownerCtx = (await anvil.client.readContract({
        address: deployed.danceVerdicts.address,
        abi: danceVerdictsAbi,
        functionName: "ownerContext",
      })) as readonly [bigint, bigint, Address, Address, bigint, bigint];
      assert.equal(ownerCtx[0], 1n);
      assert.equal(ownerCtx[1], 2n);
      assert.equal(
        ownerCtx[2].toLowerCase(),
        controllerAddress,
      );
      assert.equal(
        ownerCtx[3].toLowerCase(),
        controllerAddress,
      );
      assert.equal(ownerCtx[5], BigInt(expectedExpiresAtSeconds));
      assert.equal(
        ownerCtx[5] - ownerCtx[4],
        BigInt(TEN_YEAR_OWNER_WINDOW_SECONDS),
        "configureOwner window must be exactly ten years",
      );

      // Verify 10-year expiry is recorded in ALL THREE places:
      // (a) Install receipt web2-private-practice-activation-applied.json
      const appliedReceipt = JSON.parse(
        await readFile(
          join(planDir, "web2-private-practice-activation-applied.json"),
          "utf8",
        ),
      ) as {
        schema: string;
        configurationRevision: number;
        activationTransactionHash: string;
        learningRecords: string;
        danceVerdicts: string;
        danceOwnerContextExpiresAtSeconds: number;
        restartElapsedMs: number;
      };
      assert.equal(
        appliedReceipt.schema,
        "pirate.web2-private-practice-activation-applied/1",
      );
      assert.equal(appliedReceipt.configurationRevision, 2);
      assert.equal(
        appliedReceipt.activationTransactionHash,
        batchTxHash.toLowerCase(),
      );
      assert.equal(
        appliedReceipt.learningRecords,
        deployed.learningRecords.address,
      );
      assert.equal(
        appliedReceipt.danceVerdicts,
        deployed.danceVerdicts.address,
      );
      assert.equal(
        appliedReceipt.danceOwnerContextExpiresAtSeconds,
        expectedExpiresAtSeconds,
      );
      assert.equal(appliedReceipt.restartElapsedMs, restartElapsedMs);
      // The same restart attests publishing, and posting is on.
      const publishingReceipt = JSON.parse(await readFile(join(planDir, "web2-publishing-activation-applied.json"), "utf8"));
      assert.deepEqual(publishingReceipt.containers, (appliedReceipt as unknown as { containers: unknown }).containers);
      const openedCaps = await (await callIngress("/api/capabilities")).json() as Record<string, unknown>;
      assert.deepEqual([openedCaps.upload, openedCaps.publication], [true, true]);

      // (b) Launcher readback serve-readback.json AND rev-2 serve.capnp +
      //     real full-launch.mjs FFmpeg verification under privateRuntimeDirectory
      const readbackFiles = await findServeReadbackFiles(
        privateRuntimeDirectory,
      );
      const readbackEntries = await Promise.all(
        readbackFiles.map(async (f) => ({
          file: f,
          body: JSON.parse(await readFile(f, "utf8")) as {
            privatePracticeActivation?: {
              configurationRevision: number;
              danceOwnerContextExpiresAtSeconds: number;
            };
          },
        })),
      );
      const rev2ReadbackEntry = readbackEntries.find(
        (r) => r.body.privatePracticeActivation !== undefined,
      );
      const rev2Readback = rev2ReadbackEntry?.body;
      assert.ok(
        rev2ReadbackEntry && rev2Readback?.privatePracticeActivation,
        "serve-readback.json must record privatePracticeActivation",
      );
      assert.equal(
        rev2Readback.privatePracticeActivation.configurationRevision,
        2,
      );
      assert.equal(
        rev2Readback.privatePracticeActivation
          .danceOwnerContextExpiresAtSeconds,
        expectedExpiresAtSeconds,
      );
      const rev2ServeCapnp = await readFile(
        join(dirname(rev2ReadbackEntry.file), "serve.capnp"),
        "utf8",
      );
      assert.ok(
        rev2ServeCapnp.includes("community-dance-renderer.sock"),
        "rev-2 serve.capnp must bind community-dance-renderer.sock",
      );
      assert.ok(
        rev2ServeCapnp.includes("COMMUNITY_DANCE_RENDERER_SERVICE"),
        "rev-2 serve.capnp must bind COMMUNITY_DANCE_RENDERER_SERVICE",
      );
      assert.match(
        rev2ServeCapnp,
        /name="dance-renderer"[\s\S]*?globalOutbound="deny"/,
        "rev-2 dance-renderer worker must run with globalOutbound=deny",
      );
      assert.equal(
        rev2ServeCapnp.includes("RENDERER_UPSTREAM_URL"),
        false,
        "rev-2 serve.capnp must not contain RENDERER_UPSTREAM_URL",
      );
      const rev2LaunchLog = await readFile(dockerHarness.childLogPath, "utf8");
      const rev2VerifiedMatches = rev2LaunchLog
        .split("\n")
        .filter((line) =>
          line.includes('"event":"web2-launch-dance-renderer-verified"'),
        );
      assert.ok(
        rev2VerifiedMatches.length >= 1,
        `rev-2 full-launch.mjs must log web2-launch-dance-renderer-verified:\n${rev2LaunchLog}`,
      );
      const rev2VerifiedEvent = JSON.parse(rev2VerifiedMatches.at(-1)!) as {
        socketPath: string;
        ffmpegVersion: string;
        ffprobeVersion: string;
        encoders: string[];
      };
      assert.equal(rev2VerifiedEvent.socketPath, expectedRendererSocket);
      assert.match(rev2VerifiedEvent.ffmpegVersion, /^6\.1\./);
      assert.equal(
        rev2VerifiedEvent.ffmpegVersion,
        rev2VerifiedEvent.ffprobeVersion,
      );
      for (const enc of REQUIRED_FFMPEG_ENCODERS) {
        assert.ok(rev2VerifiedEvent.encoders.includes(enc));
      }

      // (c) Live /health readback (community app + host dance-renderer FFmpeg 6.1)
      //     AND live rev-2 /api/capabilities
      const rev2HealthRes = await callIngress("/health");
      assert.equal(rev2HealthRes.status, 200);
      const rev2Health = (await rev2HealthRes.json()) as {
        schema: string;
        infrastructure: string;
        danceOwnerContextExpiresAt?: number;
      };
      assert.equal(rev2Health.schema, "pirate.community-application/1");
      assert.equal(rev2Health.infrastructure, "provisioned");
      assert.equal(
        rev2Health.danceOwnerContextExpiresAt,
        expectedExpiresAtSeconds,
      );
      const rev2RendererHealth = (await (
        await fetchCommunityDanceRendererSocket(
          expectedRendererSocket,
          new Request("https://community-dance-renderer.internal/health", {
            method: "GET",
          }),
          5_000,
        )
      ).json()) as {
        ok: boolean;
        ffmpeg: {
          major: number;
          minor: number;
          ffmpegVersion: string;
          ffprobeVersion: string;
          encoders: string[];
        };
        totalCompleted: number;
      };
      assert.equal(rev2RendererHealth.ok, true);
      assert.equal(rev2RendererHealth.ffmpeg.major, PINNED_FFMPEG_MAJOR);
      assert.equal(rev2RendererHealth.ffmpeg.minor, PINNED_FFMPEG_MINOR);
      console.log(
        `[activation-e2e] health-readback-rev2 app=${JSON.stringify(rev2Health)} rendererHealth=${JSON.stringify({ ok: rev2RendererHealth.ok, ffmpeg: rev2RendererHealth.ffmpeg, totalCompleted: rev2RendererHealth.totalCompleted })}`,
      );

      const rev2CapsRes = await callIngress("/api/capabilities");
      assert.equal(rev2CapsRes.status, 200);
      if (rewards) assert.equal((await rev2CapsRes.clone().json() as { rewards?: boolean }).rewards, true);
      const rev2Caps = (await rev2CapsRes.json()) as {
        upload: boolean;
        publication: boolean;
        study: boolean;
        studyRuntime?: string;
        learningServiceMode?: string;
      };
      assert.equal(rev2Caps.upload, true);
      assert.equal(rev2Caps.publication, true);
      assert.equal(rev2Caps.study, true);
      assert.equal(rev2Caps.studyRuntime, "private-v5");
      assert.equal(rev2Caps.learningServiceMode, "internal");

      // Confirm binder.retained() and publishingReader.attachment(draft) BOTH succeed at rev 2.
      const postRev2Binder = await createWeb2RuntimeBinder(
        bindingInputs,
        wizardStateDir,
      );
      const retainedAfterRev2 = await postRev2Binder.retained();
      assert.ok(
        retainedAfterRev2,
        "binder.retained() must succeed after rev 1 -> rev 2 activation",
      );
      const originalPlan = await readOriginalPlan();
      assert.ok(originalPlan);
      const publishingReader = await openPublishingReader();
      const rev2Attachment = await publishingReader.attachment(
        linuxWeb2DraftFrom({
          ...originalPlan.draft,
          enrollment: actConfirmView.enrollment!,
        }),
      );
      assert.ok(
        rev2Attachment.digest,
        "web2-publishing-setup attachment() must succeed at rev 2",
      );

      // The default suite retains the explicit alignment authorization checks.
      // The browser journey starts with an empty feed and uses the installed upload path.
      const seedSong = async () => {
        const pinJson = async (value: unknown) => {
          const bytes = new TextEncoder().encode(canonical(value));
          const pin = await preparePin(bytes, "application/json");
          const cid = pin.uri.slice("ipfs://".length);
          ipfsDocs.set(cid, bytes);
          return { ...pin, bytes, cid };
        };
        const pinAudio = async (bytes: Uint8Array) => {
          const pin = await preparePin(bytes, "audio/mpeg");
          const cid = pin.uri.slice("ipfs://".length);
          ipfsDocs.set(cid, bytes);
          return { ...pin, bytes, cid };
        };
        const audioPin = await pinAudio(audioBytes);
        const lyricsPin = await pinJson(lyricsManifest);
        const songAuthorId = hashJson({
          schema: "pirate.author/1",
          communityId: expectedCommunityId,
          wallet: publisherAccount.address.toLowerCase(),
        });
        const intentSha = hashText("intent_activation_e2e_1");
        const reservationId = hashText("reservation_activation_e2e_1");
        const songManifest = {
          schema: "pirate.community-post/4" as const,
          chainId: CHAIN_ID,
          postsContract: posts.address,
          communityId: expectedCommunityId,
          postId: songPostId,
          authorId: songAuthorId,
          kind: "song" as const,
          revision: 1,
          configurationRevision: 2,
          publishedAt: Math.floor(Date.now() / 1000) * 1000,
          title: "Activation Walkthrough Song",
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
            evidenceSha256: hashText("activation-song-admission-evidence"),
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
            recordingId: hashText("activation-song-recording"),
          },
        };
        const songPin = await pinJson(songManifest);
        const pubSongTx = await publisherWallet.writeContract({
          maxPriorityFeePerGas: 0n,
          address: posts.address,
          abi: postsArt.abi,
          functionName: "publishRevision",
          args: [
            expectedCommunityId,
            songPostId,
            0n,
            2n,
            songAuthorId,
            0,
            songPin.sha256,
            songPin.uri,
          ],
        });
        assert.equal(
          (await anvil.client.waitForTransactionReceipt({ hash: pubSongTx }))
            .status,
          "success",
        );
        await anvil.rpc("evm_mine", []);
        await anvil.rpc("evm_mine", []);
        const latestAfterPub = await anvil.client.getBlock({ blockTag: "latest" });
        const pubCatchupMs =
          (Number(latestAfterPub.timestamp) - Math.floor(Date.now() / 1000)) *
            1000 +
          300;
        if (pubCatchupMs > 0) {
          await new Promise((r) => setTimeout(r, pubCatchupMs));
        }

        // Briefly stop the container to seed R2 audio stems + D1 rows without lock contention,
        // then restart via our exact same real Docker harness!
        await execFileAsync(dockerHarness.docker, [
          "container",
          "stop",
          "--time",
          "30",
          "ignored",
        ]);
        const objectsRoot = join(stateBase, "objects");
        const vocalKey = `stems/${songPostId}/vocals.mp3`;
        const instKey = `stems/${songPostId}/instrumental.mp3`;
        const authorAcctId = publicId();
        const seedTmpDir = await mkdtemp(join("/tmp", "pw2-act-seed-"));
        cleanups.push(() => rm(seedTmpDir, { recursive: true, force: true }));
        const audioBase64 = Buffer.from(audioBytes).toString("base64");
        await seedPublishedSongInWorkerdRoots({
          workerdBin: workerdPath,
          releaseRoot,
          durableScope,
          databaseRoot,
          objectsRoot,
          tempDir: seedTmpDir,
          objects: [
            { key: vocalKey, bytesBase64: audioBase64, sha256: audioPin.sha256 },
            { key: instKey, bytesBase64: audioBase64, sha256: audioPin.sha256 },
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
                     object_key,object_etag,upload_state,created_at,sealed_at
                   ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              params: [
                "sub_act_1",
                authorAcctId,
                songAuthorId,
                songPostId,
                "idem_act_1",
                hashText("req_act_1"),
                "{}",
                publisherAccount.address.toLowerCase(),
                "{}",
                audioPin.sha256,
                audioBytes.byteLength,
                vocalKey,
                `__ETAG__:${vocalKey}`,
                "sealed",
                1,
                1,
              ],
            },
            {
              sql: `INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?)`,
              params: [
                "sub_act_1",
                "vocals",
                audioPin.sha256,
                audioBytes.byteLength,
                "sealed",
                vocalKey,
                `__ETAG__:${vocalKey}`,
                audioDurationMs,
                1,
                1,
              ],
            },
            {
              sql: `INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?)`,
              params: [
                "sub_act_1",
                "instrumental",
                audioPin.sha256,
                audioBytes.byteLength,
                "sealed",
                instKey,
                `__ETAG__:${instKey}`,
                audioDurationMs,
                1,
                1,
              ],
            },
            {
              sql: `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
                   VALUES(?,?,?,?,?,?,?,?)`,
              params: [
                "job_act_1",
                "sub_act_1",
                hashText("job_act_1"),
                JSON.stringify({
                  communityId: expectedCommunityId,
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
                "job_act_1",
                JSON.stringify({ communityId: expectedCommunityId }),
                intentSha,
                reservationId,
                "complete",
                "{}",
              ],
            },
          ],
        });

        await startAgain();
        return { audioPin, lyricsPin };
      };
      const seeded = ui ? null : await seedSong();

      // Sign in learner and community owner/reviewer. The owner is the
      // controller contract, so the application's SIWE check reaches its
      // ERC-1271 code; the owner key alone must not sign in as the controller.
      const ownerKeyChallenge = await callIngress("/api/auth/challenge", {
        method: "POST",
        headers: { origin: communityOrigin, "content-type": "application/json" },
        body: JSON.stringify({ address: controllerAddress }),
      });
      assert.equal(ownerKeyChallenge.status, 200, await ownerKeyChallenge.clone().text());
      const keyChallenge = (await ownerKeyChallenge.json()) as { id: string; message: string };
      const byOwnerKey = await callIngress("/api/auth/verify", {
        method: "POST",
        headers: { origin: communityOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          id: keyChallenge.id,
          signature: await controllerOwner.signMessage({ message: keyChallenge.message }),
        }),
      });
      assert.equal(byOwnerKey.status, 401, await byOwnerKey.clone().text());
      const signIn = async (acct: Pick<LocalAccount, "address" | "signMessage">) => {
        const chRes = await callIngress("/api/auth/challenge", {
          method: "POST",
          headers: { origin: communityOrigin, "content-type": "application/json" },
          body: JSON.stringify({ address: acct.address }),
        });
        assert.equal(chRes.status, 200, await chRes.clone().text());
        const ch = (await chRes.json()) as { id: string; message: string };
        const sig = await acct.signMessage({ message: ch.message });
        const verRes = await callIngress("/api/auth/verify", {
          method: "POST",
          headers: { origin: communityOrigin, "content-type": "application/json" },
          body: JSON.stringify({ id: ch.id, signature: sig }),
        });
        assert.equal(verRes.status, 200, await verRes.clone().text());
        const cookie = verRes.headers.get("set-cookie")!.split(";")[0]!;
        const { csrf } = (await verRes.json()) as { csrf: string };
        const meRes = await callIngress("/api/session", {
          headers: { cookie },
        });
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
      };

      let telegramSongLink: string | undefined;
      const learner = await signIn(learnerAccount);
      const ownerReviewer = await signIn(controllerAccount);

      let verifyUploadedSong: ((label: string) => Promise<void>) | undefined;
      if (ui) {
        assert.ok(player && mounted && installedStorage);
        const { verifyMountedPublication } = await import("./fixtures/linux-web2-mounted-three-activity-journey.ts");
        const { publishBrowserSong } = await import("./fixtures/paired-browser-post.ts");
        const empty = await callIngress("/api/feed");
        assert.equal(empty.status, 200, await empty.clone().text());
        assert.deepEqual((await empty.json() as { posts: unknown[] }).posts, []);
        const instrumentalBytes = await renderTone("instrumental", 330);
        const vocalBytes = await renderTone("vocals", 660);
        const published = await publishBrowserSong({
          origin: communityOrigin, httpsPort: ingressHttpsPort, tlsCertPem: ingressLeaf,
          title: mounted.MOUNTED_SONG_TITLE, lyrics: lyricsManifest.sourceText,
          audio: audioBytes, instrumental: instrumentalBytes, vocals: vocalBytes,
          controller: controllerAddress, signMessage: (message) => controllerAccount.signMessage({ message }),
        });
        const song = await verifyMountedPublication(
          { call: callIngress, songBytes: audioBytes }, published.postId, 0,
        );
        songPostId = song.postId;
        verifyUploadedSong = song.verifyPublicSongReadback;
        await player.playMountedSong({
          community: { origin: communityOrigin, httpsPort: ingressHttpsPort, tlsCertPem: ingressLeaf },
          postId: songPostId,
          audioUrl: `${communityOrigin}/api/public/posts/${songPostId}/audio`,
        });
        const deadline = Date.now() + 45_000;
        let automatic: KaraokeManifest | undefined;
        while (Date.now() < deadline) {
          const reply = await callIngress(`/api/public/posts/${songPostId}/karaoke`);
          if (reply.status === 200) {
            automatic = await reply.json() as KaraokeManifest;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        assert.ok(automatic && automatic.lines.length > 0, "automatic Karaoke alignment did not complete");
        assert.equal(automatic.song?.postId, songPostId);
        assert.equal(automatic.song?.communityId, expectedCommunityId);
        assert.equal(automatic.lines.length, expectedKaraokeManifest.lines.length);
        const alignment = await readSqliteRow<{ state: string }>(
          databaseRoot, "SELECT state FROM song_alignments WHERE community_id=? AND post_id=?",
          [expectedCommunityId, songPostId],
        );
        assert.equal(alignment?.state, "complete");
        assert.ok(mounted && bot && telegram);
        const recording = join(mediaFixtureDir, "guest.ogg");
        await execFileAsync("ffmpeg", [
          "-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2",
          "-ac", "1", "-c:a", "libopus", "-b:a", "24k", recording,
        ], { timeout: 30_000 });
        guestRecording = new Uint8Array(await readFile(recording));
        telegramSongLink = await bot.verify(callIngress, wizardStateDir, mounted.MOUNTED_SONG_TITLE, {
          postId: songPostId, firstLine: firstStudyLineText, voice: guestRecording,
          speechCalls: () => guestSpeechCalls,
        });
      }

      // Select the published song for Dance via authorized HTTP endpoint.
      const danceHeaders = (u: typeof learner) => ({
        origin: communityOrigin,
        cookie: u.cookie,
        "x-csrf-token": u.csrf,
        "x-dance-account": u.accountId,
      });
      const songKey = songKeyOf({
        chainId: CHAIN_ID,
        posts: posts.address,
        communityId: expectedCommunityId,
        postId: songPostId,
      });
      const selectSongRes = await callIngress(`/api/dance/songs/${songPostId}`, {
        method: "POST",
        headers: {
          ...danceHeaders(ownerReviewer),
          "content-type": "application/json",
        },
        body: JSON.stringify({ startSample: 0, durationSamples: 7 * 48_000 }),
      });
      assert.equal(
        selectSongRes.status,
        200,
        await selectSongRes.clone().text(),
      );
      const capWithDance = (await (
        await callIngress("/api/capabilities")
      ).json()) as { dance?: { version: string } };
      assert.equal(capWithDance.dance?.version, "pirate.dance-capability/2");

      if (seeded) {
        const { audioPin, lyricsPin } = seeded;
        // Align lyrics through host speech socket -> fake ElevenLabs.
        const alignReq: AlignmentRequest = {
          schema: "pirate.song-alignment-request/1",
          communityId: expectedCommunityId,
          postId: songPostId,
          lyricsRevision: lyricsManifest.revision,
          lyricsSha256: lyricsPin.sha256,
          vocalSha256: audioPin.sha256,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        };
        const askToAlign = (signature: Hex) =>
          callIngress("/api/operator/song-alignment", {
            method: "POST",
            headers: { origin: communityOrigin, "content-type": "application/json" },
            body: JSON.stringify({ request: alignReq, signature }),
          });
        // The controller is a contract account, so its own code answers for it.
        // The owner key signing the exact typed request is not the account.
        const alignmentData = alignmentRequestTypedData(alignReq, {
          chainId: CHAIN_ID,
          directory: directory.address,
          controller: controllerAddress,
        });
        const byKey = await askToAlign(await controllerOwner.signTypedData(alignmentData));
        assert.equal(byKey.status, 403, await byKey.clone().text());
        const alignRes = await askToAlign(await controllerAccount.signTypedData(alignmentData));
        assert.equal(alignRes.status, 200, await alignRes.clone().text());
        assert.equal(
          ((await alignRes.json()) as { state: string }).state,
          "complete",
        );
      }

      // 11. Run one Study spoken answer and verify durable readback.
      const studyHeaders = {
        origin: communityOrigin,
        cookie: learner.cookie,
        "x-csrf-token": learner.csrf,
        "x-study-account": learner.wallet,
      };
      const studySongRes = await callIngress(
        `/api/study/song?postId=${songPostId}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-study-account": learner.wallet,
          },
        },
      );
      assert.equal(studySongRes.status, 200, await studySongRes.clone().text());
      const studySong = (await studySongRes.json()) as { song: unknown };
      const startLessonRes = await callIngress("/api/study/lessons", {
        method: "POST",
        headers: { ...studyHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "study-req-activation-1",
          song: studySong.song ?? studySong,
        }),
      });
      assert.equal(
        startLessonRes.status,
        200,
        await startLessonRes.clone().text(),
      );
      const startedLesson = (await startLessonRes.json()) as StudyLesson;
      const openAttemptRes = await callIngress(
        `/api/study/lessons/${startedLesson.lessonId}/attempts`,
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
      const openedAttempt = (await openAttemptRes.json()) as {
        attempt: StudyAttempt;
      };
      const studyRecording = join(mediaFixtureDir, "study.webm");
      await execFileAsync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "sine=frequency=550:sample_rate=48000:duration=1",
        "-ac", "1", "-c:a", "libopus", "-b:a", "48k", studyRecording,
      ], { timeout: 30_000 });
      const studyAudio = new Uint8Array(await readFile(studyRecording));
      const studySubmitRes = await callIngress(
        `/api/study/lessons/${startedLesson.lessonId}/attempts/${openedAttempt.attempt.attemptId}/audio`,
        {
          method: "PUT",
          headers: {
            ...studyHeaders,
            "content-type": "audio/webm",
            "x-study-duration-ms": "1000",
          },
          body: studyAudio,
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

      const publicStudyRes = await callIngress(
        `/api/public/study/results?wallet=${encodeURIComponent(learner.wallet)}&postId=${encodeURIComponent(songPostId)}`,
      );
      assert.equal(publicStudyRes.status, 200);
      const publicStudy =
        (await publicStudyRes.json()) as PublicStudyResultsPage;
      assert.equal(studyGraded.lesson.status, "active");
      assert.deepEqual(publicStudy.items, [], "an unfinished lesson is not public");

      // The paired browser path continues with every remaining line and
      // reopens the completed private lesson after the host restart.
      let completedStudy: { lines: number; verifyRestart(): Promise<void> } | undefined;
      if (ui) {
        const { finishMountedStudy } = await import("./fixtures/linux-web2-mounted-three-activity-journey.ts");
        completedStudy = await finishMountedStudy({
          call: callIngress,
          setNextStudyTranscript(text) { studyTranscript = text; },
          headers: studyHeaders, initial: studyGraded.lesson, postId: songPostId, audio: studyAudio,
        });
        assert.ok(completedStudy.lines > 1);
      }

      // 12. Run one Karaoke take over real TLS WSS to workerd's upstream listener
      //     (directly via workerd TLS port so WSS Upgrade reaches workerd cleanly).
      const rewardUsers = {
        call: callIngress, origin: communityOrigin, operator: ownerReviewer, learner, offerId: "offer_paired_karaoke_01",
      };
      const offerWindow = rewards?.window(Math.ceil(expectedKaraokeManifest.lines.at(-1)!.endMs) + 1_000);
      if (rewards && offerWindow) {
        await rewards.attachOffer({ ...rewardUsers, songKey, ...offerWindow });
      }
      const ticketRes = await callIngress("/api/karaoke/tickets", {
        method: "POST",
        headers: { ...studyHeaders, "content-type": "application/json" },
        body: JSON.stringify({ postId: songPostId }),
      });
      assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
      const ticketData = (await ticketRes.json()) as {
        ticket: { body: { ticketId: Hex } };
        proof: Hex;
      };
      const ticketId = ticketData.ticket.body.ticketId;
      const attemptSocket = await openHttpsKaraokeSocket(
        ingressHttpsPort,
        communityOrigin,
        await ingressAuthority(),
        ticketId,
        ticketData.proof,
      );
      const attemptStart = attemptSocket.ready.attemptStart as {
        body: { attemptId: Hex; startedAt: number };
      };
      assert.ok(attemptStart?.body?.attemptId);
      const lastLineEndMs = expectedKaraokeManifest.lines.at(-1)!.endMs;
      let seq = 0;
      for (let ms = 0; ms <= lastLineEndMs + 500; ms += 100) {
        seq += 1;
        attemptSocket.ws.send(
          Buffer.from(
            encodeKaraokeBinaryFrame({
              protocolVersion: 1,
              sessionId: ticketId,
              attemptId: attemptStart.body.attemptId,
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

      let karaokeRead:
        | {
            state: string;
            result: { body: KaraokeResultBody };
            record: { consent: unknown };
          }
        | undefined;
      const karaokeDeadline = Date.now() + 40_000;
      while (Date.now() < karaokeDeadline) {
        const res = await callIngress(
          `/api/karaoke/attempt?postId=${songPostId}`,
          {
            headers: {
              cookie: learner.cookie,
              "x-study-account": learner.wallet,
            },
          },
        );
        assert.equal(res.status, 200, await res.clone().text());
        const view = (await res.json()) as {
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
      assert.ok(speechWsHits >= 1, "Karaoke must hit realtime speech WS");
      assert.equal(karaokeRead.record.consent, null);
      assert.equal(
        karaokeRead.result.body.lines.every(
          (l) => l.status === "assessed" && (l.scoreBps ?? 0) >= 8000,
        ),
        true,
      );
      const publicKaraokeRes = await callIngress(
        `/api/public/karaoke/results?wallet=${encodeURIComponent(learner.wallet)}&postId=${encodeURIComponent(songPostId)}`,
      );
      assert.equal(publicKaraokeRes.status, 200);
      const publicKaraoke =
        (await publicKaraokeRes.json()) as PublicKaraokeResultsPage;
      assert.ok(
        publicKaraoke.items.some((item) => item.ticketId === ticketId),
        "Karaoke result must appear on /api/public/karaoke/results",
      );

      const rewardProof = rewards && offerWindow
        ? await rewards.settleClaimPrepare({
            ...rewardUsers, cutoffAt: offerWindow.cutoffAt,
            httpsPort: ingressHttpsPort, tlsCertPem: ingressLeaf, cleanups,
          })
        : undefined;
      if (rewards && rewardProof) await rewards.readBack({ ...rewardUsers, ...rewardProof });

      // 13. Run one Dance submission and commit a Pass verdict directly on Anvil
      //     DanceVerdictsV2 via real createCanonicalChainVerdictPublisher (NO
      //     simulated publisher, authorized solely by the 2-call activation batch!).
      const catRes = await callIngress(
        `/api/dance/catalogue?songKey=${encodeURIComponent(songKey)}`,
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

      const capCreateRes = await callIngress("/api/dance/captures", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: "pirate.dance-capture-request/2",
          commandId: "cmd-act-dance-cap-1",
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

      const videoBytes = danceVideoBytes;
      const videoSha = await mediaSha256(videoBytes);
      const mediaCreateRes = await callIngress("/api/media", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
          "x-dance-capture-id": danceCapture.captureId,
          "x-dance-capture-hash": danceCapture.captureHash,
        },
        body: JSON.stringify({
          requestId: "req-act-dance-media-1",
          purpose: "private-review",
          publicConsent: false,
          songKey,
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
      const mediaUploadRes = await callIngress(
        `/api/media/${mediaCreated.id}/upload`,
        {
          method: "PUT",
          headers: danceHeaders(learner),
          body: videoBytes,
        },
      );
      assert.equal(
        mediaUploadRes.status,
        200,
        await mediaUploadRes.clone().text(),
      );

      // Wait for dance-renderer actor queue -> community-dance-renderer.sock ->
      // real host FFmpeg 6.1 to finish rendering the uploaded 7s Dance take.
      const mediaDeadline = Date.now() + 45_000;
      interface RenderedMediaBody {
        rendition?: {
          sha256: string;
          bytes: number;
          durationMs: number;
          width: number;
          height: number;
          videoCodec: string;
          audioCodec: string;
        };
      }
      let renderedRecord: RenderedMediaBody | null = null;
      while (Date.now() < mediaDeadline) {
        const row = await readSqliteRow<{ state: string; body: string }>(
          databaseRoot,
          "SELECT state, body FROM community_media WHERE community_id=? AND id=?",
          [expectedCommunityId, mediaCreated.id],
        );
        if (row?.state === "ready") {
          renderedRecord = JSON.parse(row.body) as RenderedMediaBody;
          break;
        }
        if (row?.state === "failed") {
          throw new Error(`media render failed: ${row.body}`);
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(renderedRecord?.rendition, "Dance media render timed out");
      // Real workerd has initialized D1 and delivered a job. Both stores
      // must be inspectable without chmod, even after the activation restart.
      for (const root of [databaseRoot, join(stateBase, "jobs")]) {
        const file = await findSqliteFile(root);
        assert.notEqual(dirname(file), root);
        assert.equal((await lstat(dirname(file))).mode & 0o777, 0o700);
        assert.equal((await lstat(file)).mode & 0o077, 0);
      }
      assert.ok(renderedRecord.rendition.bytes > 0);
      assert.match(renderedRecord.rendition.sha256, /^[0-9a-f]{64}$/);
      assert.equal(renderedRecord.rendition.videoCodec, "h264");
      assert.equal(renderedRecord.rendition.audioCodec, "aac");
      assert.ok(
        renderedRecord.rendition.durationMs >= 6500 &&
          renderedRecord.rendition.durationMs <= 7500,
        `unexpected rendered durationMs: ${renderedRecord.rendition.durationMs}`,
      );
      const rendererHealthAfterTake = (await (
        await fetchCommunityDanceRendererSocket(
          expectedRendererSocket,
          new Request("https://community-dance-renderer.internal/health", {
            method: "GET",
          }),
          5_000,
        )
      ).json()) as {
        ok: boolean;
        totalCompleted: number;
        ffmpeg: { ffmpegVersion: string };
      };
      assert.equal(rendererHealthAfterTake.ok, true);
      assert.ok(
        rendererHealthAfterTake.totalCompleted >= 1,
        `real community-dance-renderer socket must complete render, got ${JSON.stringify(rendererHealthAfterTake)}`,
      );
      console.log(
        `[activation-e2e] render-complete mediaId=${mediaCreated.id} bytes=${renderedRecord.rendition.bytes} sha256=${renderedRecord.rendition.sha256} durationMs=${renderedRecord.rendition.durationMs} codecs=${renderedRecord.rendition.videoCodec}+${renderedRecord.rendition.audioCodec} totalCompleted=${rendererHealthAfterTake.totalCompleted} ffmpeg=${rendererHealthAfterTake.ffmpeg.ffmpegVersion}`,
      );

      const submitDanceRes = await callIngress("/api/dance/reviews", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commandId: "cmd-act-dance-sub-1",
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

      const queueRes = await callIngress("/api/dance/queue", {
        headers: {
          cookie: ownerReviewer.cookie,
          "x-dance-account": ownerReviewer.accountId,
        },
      });
      assert.equal(queueRes.status, 200, await queueRes.clone().text());
      const queue = (await queueRes.json()) as DanceOperatorQueue;
      assert.ok(
        queue.items.some((item) => item.reviewId === danceCapture.captureId),
        "Dance submission must appear in owner queue",
      );

      // Sync Anvil block timestamp with current wall clock so intentAcceptedAtMs <= chainTime,
      // and catch up wall clock after Anvil auto-mines the 4 canonical verdict blocks.
      const verdictBody = JSON.stringify({
        commandId: "cmd-act-verdict-1",
        revision: 1,
        verdict: "pass",
      });
      let verdictRes!: Response;
      for (let attempt = 0; attempt < 3; attempt++) {
        verdictRes = await callIngress(
          `/api/dance/reviews/${danceCapture.captureId}/verdict`,
          {
            method: "POST",
            headers: {
              ...danceHeaders(ownerReviewer),
              "content-type": "application/json",
            },
            body: verdictBody,
          },
        );
        if (verdictRes.status === 200) break;
        assert.equal(
          verdictRes.status,
          503,
          `unexpected verdict status: ${await verdictRes.clone().text()}`,
        );
        const errBody = (await verdictRes.clone().json()) as { error?: string };
        if (errBody.error === "dance_chain_time_pending") {
          await new Promise((r) => setTimeout(r, 1100));
          const latest = await anvil.client.getBlock({ blockTag: "latest" });
          const commitTs = Math.max(
            Number(latest.timestamp) + 1,
            Math.floor(Date.now() / 1000),
          );
          await anvil.rpc("evm_setNextBlockTimestamp", [commitTs]);
          await anvil.rpc("evm_mine", []);
        }
        const latestNow = await anvil.client.getBlock({ blockTag: "latest" });
        const catchup =
          (Number(latestNow.timestamp) - Math.floor(Date.now() / 1000)) * 1000 +
          400;
        if (catchup > 0) await new Promise((r) => setTimeout(r, catchup));
      }
      assert.equal(verdictRes.status, 200, await verdictRes.clone().text());
      // Wait for wall clock to catch up past the auto-mined Anvil blocks from
      // canonical verdict publication so readWeb2Community accepts safeBlock.timestamp.
      const latestAfterVerdict = await anvil.client.getBlock({
        blockTag: "latest",
      });
      const verdictCatchupMs =
        (Number(latestAfterVerdict.timestamp) - Math.floor(Date.now() / 1000)) *
          1000 +
        300;
      if (verdictCatchupMs > 0) {
        await new Promise((r) => setTimeout(r, verdictCatchupMs));
      }

      // Verify Pass verdict directly on DanceVerdictsV2 on Anvil!
      const expectedSubId = danceSubmissionId(
        {
          chainId: BigInt(CHAIN_ID),
          verifier: deployed.danceVerdicts.address,
          communityId: expectedCommunityId,
        },
        learnerAccount.address.toLowerCase() as Address,
        danceCapture.captureId as Hex,
      );
      const onChainVerdict = (await anvil.client.readContract({
        address: deployed.danceVerdicts.address,
        abi: danceVerdictsAbi,
        functionName: "verdicts",
        args: [expectedSubId],
      })) as readonly [Hex, Hex, Hex, Address, bigint, number, boolean];
      assert.equal(
        onChainVerdict[5],
        1,
        "on-chain DanceVerdictsV2 verdict category must be PASS (1)",
      );
      assert.equal(
        onChainVerdict[3].toLowerCase(),
        ownerReviewer.wallet,
        "on-chain reviewer wallet must match community owner authorized by 2-call batch",
      );

      // Verify participant and public readback include the real Anvil transaction hash.
      const reviewRes = await callIngress(
        `/api/dance/reviews/${danceCapture.captureId}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-dance-account": learner.accountId,
          },
        },
      );
      assert.equal(reviewRes.status, 200, await reviewRes.clone().text());
      const review = (await reviewRes.json()) as DanceReview;
      assert.equal(review.canonical?.verdict, "pass");
      assert.ok(review.canonical?.transactionHash);
      const verdictTxReceipt = await anvil.client.getTransactionReceipt({
        hash: review.canonical.transactionHash as Hex,
      });
      assert.equal(verdictTxReceipt.status, "success");
      assert.equal(
        verdictTxReceipt.to?.toLowerCase(),
        deployed.danceVerdicts.address,
      );

      const publicVerdictsRes = await callIngress(
        `/api/public/dance/verdicts?wallet=${encodeURIComponent(learner.wallet)}`,
      );
      assert.equal(publicVerdictsRes.status, 200);
      const publicVerdicts =
        (await publicVerdictsRes.json()) as DancePublicVerdictsPage;
      assert.ok(
        publicVerdicts.items.some(
          (item) =>
            item.reviewId === danceCapture.captureId &&
            item.verdict === "pass" &&
            item.transactionHash === review.canonical?.transactionHash,
        ),
        "Pass verdict must appear on /api/public/dance/verdicts",
      );
      assert.ok(speechProxyHits >= 3);

      // 14. Full host-service restart at revision 2: stop both the rev-2
      //     container and the host community-dance-renderer supervisor, verify
      //     the socket disappears, restart both using the exact same
      //     privatePracticeTemplate.dance host policy, and confirm the socket,
      //     pinned FFmpeg 6.1 /health, app /health, and live rendering all
      //     come back cleanly at revision 2.
      const pidBeforeHostRestart = danceRenderer.childPid();
      assert.ok(pidBeforeHostRestart && pidBeforeHostRestart > 0);
      const verifiedBeforeHostRestart = (
        await readFile(dockerHarness.childLogPath, "utf8")
      )
        .split("\n")
        .filter((line) =>
          line.includes('"event":"web2-launch-dance-renderer-verified"'),
        ).length;

      await execFileAsync(dockerHarness.docker, [
        "container",
        "stop",
        "--time",
        "30",
        "ignored",
      ]);
      await danceRenderer.close();
      danceRenderer = undefined;
      if (installedStorage) {
        const saved = await installedStorage.vault.status();
        assert.ok(saved);
        await installedStorage.close();
        installedStorage = undefined;
        installedStorage = await openStorage();
        assert.ok(installedStorage);
        assert.deepEqual(await installedStorage.vault.status(), saved);
      }
      if (telegram) {
        if (!ui) assert.equal((await connectBot(telegram, 0)).state, "connected");
        const saved = await telegram.setup.read();
        assert.equal(saved.state, "connected");
        await telegram.close();
        telegram = undefined;
        telegram = await openTelegram();
        assert.ok(telegram);
        assert.deepEqual(await telegram.setup.read(), saved);
      }
      // The closed renderer leaves its socket behind, with nobody answering.
      await assert.rejects(
        fetchCommunityDanceRendererSocket(
          expectedRendererSocket,
          new Request("https://community-dance-renderer.internal/health"),
        ),
        { code: "ECONNREFUSED" },
      );

      danceRenderer = await openInstalledCommunityDanceRenderer(
        wizardStateDir,
        {
          policy: signedBindingPolicy,
          trust: releaseTrust,
          lease,
        },
        {
          ipfsGateways: [localIpfsGateway],
          renderTimeoutMs: 60_000,
        },
      );
      const pidAfterHostRestart = danceRenderer.childPid();
      assert.ok(
        pidAfterHostRestart && pidAfterHostRestart !== pidBeforeHostRestart,
        "restarted host dance-renderer must spawn a fresh supervisor child",
      );
      const restartedSockStat = await lstat(expectedRendererSocket);
      assert.equal(restartedSockStat.isSocket(), true);
      assert.equal(restartedSockStat.mode & 0o777, 0o600);

      await execFileAsync(dockerHarness.docker, [
        "container",
        "start",
        "ignored",
      ]);
      const hostRestartDeadline = Date.now() + 30_000;
      let hostRestartReady = false;
      while (Date.now() < hostRestartDeadline) {
        try {
          const probe = await callIngress("/health");
          if (probe.status === 200) {
            hostRestartReady = true;
            break;
          }
        } catch {
          // Listener starting.
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(
        hostRestartReady,
        "rev-2 container must become healthy after full host-service restart",
      );

      const verifiedAfterHostRestart = (
        await readFile(dockerHarness.childLogPath, "utf8")
      )
        .split("\n")
        .filter((line) =>
          line.includes('"event":"web2-launch-dance-renderer-verified"'),
        ).length;
      assert.ok(
        verifiedAfterHostRestart > verifiedBeforeHostRestart,
        `expected a fresh web2-launch-dance-renderer-verified entry after host-service restart (${verifiedBeforeHostRestart} -> ${verifiedAfterHostRestart})`,
      );

      assert.deepEqual(await readFile(ingressRoot), await ingressAuthority());
      assert.deepEqual(await verifiedIngressLeaf(ingressHttpsPort, hostnameOrigin, await ingressAuthority()), ingressLeaf);
      console.log(JSON.stringify({ event: "paired-caddy-recovered", karaokeWss: true, sameLeaf: true }));
      if (verifyUploadedSong) {
        await verifyUploadedSong("paired-restart");
        assert.ok(completedStudy);
        await completedStudy.verifyRestart();
        console.log(JSON.stringify({
          event: "paired-study-recovered", postId: songPostId, lines: completedStudy.lines, publication: "private",
        }));
        assert.ok(rewards && rewardProof);
        await rewards.readBack({ ...rewardUsers, ...rewardProof });
        console.log(JSON.stringify({
          event: "paired-rewards-recovered", postId: songPostId, offerId: rewardUsers.offerId,
          payment: "prepared", simulated: true, dispatched: false,
        }));
        assert.ok(mounted && bot && telegram);
        await bot.verifyRestart(callIngress, mounted.MOUNTED_SONG_TITLE);
        assert.ok(telegramSongLink && review.canonical?.transactionHash);
        await rewardProof.reloadWallet(rewardProof.paymentId, {
          telegramSongLink, title: mounted.MOUNTED_SONG_TITLE, postId: songPostId,
          firstLyric: firstStudyLineText,
          communityId: expectedCommunityId, lessonId: startedLesson.lessonId,
          reviewId: danceCapture.captureId, verdict: review.canonical.transactionHash,
        });
        if (named) {
          assert.equal(named.count(), 1);
          assert.equal(originalPlan.draft.origin, named.origin);
          console.log(JSON.stringify({
            event: "paired-name-recovered", address: named.address, origin: named.origin,
            communityId: expectedCommunityId, controller: controllerAddress, postId: songPostId,
            allocations: named.count(), registry: "fixture",
          }));
        }
        console.log(JSON.stringify({
          event: "paired-song-activities-recovered", communityId: expectedCommunityId, postId: songPostId,
          activation: batchTxHash, verdict: review.canonical?.transactionHash,
        }));
      }
      const postRestartAppHealth = (await (
        await callIngress("/health")
      ).json()) as {
        schema: string;
        infrastructure: string;
        danceOwnerContextExpiresAt?: number;
      };
      assert.equal(
        postRestartAppHealth.schema,
        "pirate.community-application/1",
      );
      assert.equal(
        postRestartAppHealth.danceOwnerContextExpiresAt,
        expectedExpiresAtSeconds,
      );
      const postRestartCaps = (await (
        await callIngress("/api/capabilities")
      ).json()) as {
        study: boolean;
        upload?: boolean;
        publication?: boolean;
        studyRuntime?: string;
        learningServiceMode?: string;
        dance?: { version: string };
      };
      assert.equal(postRestartCaps.study, true);
      assert.equal(postRestartCaps.studyRuntime, "private-v5");
      assert.equal(postRestartCaps.learningServiceMode, "internal");
      assert.equal(postRestartCaps.dance?.version, "pirate.dance-capability/2");

      // Render a second Dance take after the host-service restart to confirm
      // the restored community-dance-renderer socket renders end-to-end at rev 2.
      const cap2CreateRes = await callIngress("/api/dance/captures", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: "pirate.dance-capture-request/2",
          commandId: "cmd-act-dance-cap-2",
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
      assert.equal(cap2CreateRes.status, 200, await cap2CreateRes.clone().text());
      const danceCapture2 = (await cap2CreateRes.json()) as PrivateCaptureV2;
      const media2CreateRes = await callIngress("/api/media", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
          "x-dance-capture-id": danceCapture2.captureId,
          "x-dance-capture-hash": danceCapture2.captureHash,
        },
        body: JSON.stringify({
          requestId: "req-act-dance-media-2",
          purpose: "private-review",
          publicConsent: false,
          songKey,
          songRevision: 1,
          recordingSha256: videoSha,
          bytes: videoBytes.byteLength,
          startSample: danceCapture2.startSample,
          durationSamples: danceCapture2.durationSamples,
        }),
      });
      assert.equal(
        media2CreateRes.status,
        201,
        await media2CreateRes.clone().text(),
      );
      const media2Created = (await media2CreateRes.json()) as { id: string };
      const media2UploadRes = await callIngress(
        `/api/media/${media2Created.id}/upload`,
        {
          method: "PUT",
          headers: danceHeaders(learner),
          body: videoBytes,
        },
      );
      assert.equal(
        media2UploadRes.status,
        200,
        await media2UploadRes.clone().text(),
      );
      const media2Deadline = Date.now() + 45_000;
      let media2Ready = false;
      while (Date.now() < media2Deadline) {
        const row = await readSqliteRow<{ state: string; body: string }>(
          databaseRoot,
          "SELECT state, body FROM community_media WHERE community_id=? AND id=?",
          [expectedCommunityId, media2Created.id],
        );
        if (row?.state === "ready") {
          media2Ready = true;
          break;
        }
        if (row?.state === "failed") {
          throw new Error(`post-restart media render failed: ${row.body}`);
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(
        media2Ready,
        "Dance media render timed out after host-service restart",
      );
      const postRestartRendererHealth = (await (
        await fetchCommunityDanceRendererSocket(
          expectedRendererSocket,
          new Request("https://community-dance-renderer.internal/health", {
            method: "GET",
          }),
          5_000,
        )
      ).json()) as {
        ok: boolean;
        totalCompleted: number;
        ffmpeg: { major: number; minor: number; ffmpegVersion: string };
      };
      assert.equal(postRestartRendererHealth.ok, true);
      assert.equal(postRestartRendererHealth.ffmpeg.major, PINNED_FFMPEG_MAJOR);
      assert.equal(postRestartRendererHealth.ffmpeg.minor, PINNED_FFMPEG_MINOR);
      assert.ok(postRestartRendererHealth.totalCompleted >= 1);
      console.log(
        `[activation-e2e] host-service-restart-rev2 pid=${pidBeforeHostRestart}->${pidAfterHostRestart} verifiedEvents=${verifiedBeforeHostRestart}->${verifiedAfterHostRestart} totalCompleted=${postRestartRendererHealth.totalCompleted} ffmpeg=${postRestartRendererHealth.ffmpeg.ffmpegVersion}`,
      );

      // 15. The server is lost with everything on it. The community comes back
      //     from its copy on another machine. The owner signs one new plan, and
      //     the activation that is on the chain is taken over without a wallet.
      if (!ui) {
        await bot.firstUse(callIngress);
        await execFileAsync(dockerHarness.docker, ["container", "stop", "--time", "30", "ignored"]);
        await closeWizard();
        await bootstrapInstall.shutdownService();
        await telegram?.close();
        telegram = undefined;
        await danceRenderer.close();
        danceRenderer = undefined;
        await speechHost.close();
        speechHost.vault.dispose();
        speechVault.dispose();
        const publishingSite = { installationId, trust: releaseTrust, managedInputsFile, credential: serviceCredential };
        await deliverPublishing({ ...publishingSite, issuer: releasePkcs8, wizard: wizardStateDir, policy: wizardPolicy,
          client: anvil.client, lease, channel: keyClient });
        keyClient.dispose();
        await keyAgent.close();
        // The lost server sent more with the operator's key than its copy knows.
        const operatorAddress = operatorSignerAccount.address.toLowerCase() as Address;
        const operatorStore = async (writable = false) => {
          const names = (await readdir(join(stateBase, "operator"), { recursive: true })).filter((name) => name.endsWith(".sqlite"));
          for (const name of names) {
            const db = new DatabaseSync(join(stateBase, "operator", name), { readOnly: !writable });
            if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='records'").get()) return db;
            db.close();
          }
          throw new Error("operator_store_missing");
        };
        const used = await operatorStore(true);
        used.prepare("INSERT INTO records(key,value) VALUES('op:nonce','2') ON CONFLICT(key) DO UPDATE SET value='2'").run();
        used.close();
        await anvil.rpc("anvil_setNonce", [operatorAddress, "0x7"]);

        const machineRoot = join(sandbox, "machine-2"), newDaemonId = "activation-e2e-new-machine";
        const [newAgentDir, newSigningDir, newOpDir, nonceDir] = ["key-agent", "handoff", "op", "pairing"].map((name) => join(machineRoot, name)) as
          [string, string, string, string];
        for (const dir of [machineRoot, newAgentDir, newSigningDir, newOpDir, nonceDir]) await mkdir(dir, { mode: 0o700 });
        for (const dir of [ingressDataDir, ingressConfigDir]) {
          await rm(dir, { recursive: true });
          await mkdir(dir, { mode: 0o700 });
        }
        ingressCa = undefined;
        const docker = await createRealProcessDockerHarness(machineRoot, containerSpec, installationId, newDaemonId);
        cleanups.push(() => docker.stopIfRunning());
        const answersAgain = await nobodyAnswers();
        cleanups.push(async () => answersAgain());
        const returnedPolicy = await returnToNewServer({
          root: sandbox, hostname: hostnameOrigin, trust: releaseTrust, rpcUrl: rpcProxy.url,
          durableScope: originalPlan.durableScope, policy: verifyRecord(signedBindingPolicy, releaseTrust),
          addresses: { publisher: publisherAccount.address.toLowerCase(), operator: operatorAddress,
            "live-feed": privateKeyToAccount(liveFeedKey).address.toLowerCase() },
          about: { installationId, origin: bindingPolicyBody.origin, wizardPolicy: policyDocument(wizardPolicy),
            approval: { managedInputsFile, inputsTrust: releaseTrust } },
          machine: { daemonId: newDaemonId, docker: docker.docker, dockerSha256: docker.dockerSha256,
            resourceDirectory: join(machineRoot, "resources"), outputDirectory: join(machineRoot, "raw") },
        });
        hostPractice = returnedPolicy.privatePracticeTemplate!;
        const signedReturnedPolicy = signRecord(returnedPolicy, releaseTrust, releasePkcs8);
        await mkdir(signedDir, { recursive: true, mode: 0o700 });
        await writeFile(bootstrapFile, canonical(signedBootstrap) + "\n", { mode: 0o600 });
        await writeFile(bindingPolicyFile, canonical(signedReturnedPolicy) + "\n", { mode: 0o600 });
        const latest = await anvil.client.getBlock({ blockTag: "latest" });
        await anvil.rpc("evm_setNextBlockTimestamp", [Math.max(Number(latest.timestamp) + 1, Math.floor(Date.now() / 1000) - 2)]);
        await anvil.rpc("evm_mine", []);

        const newLease = await acquireOperation(newOpDir, "activation-e2e-return", installationId,
          { purpose: "community-activation-e2e" }, selfFrame.pidNamespace);
        cleanups.push(() => newLease.release());
        const newAuth = randomBytes(32), socket = join(newAgentDir, "key.sock");
        const newAgent = await startManagedKeyAgent({
          socket, directory: newAgentDir, installationId, authenticationKey: newAuth, lease: newLease,
          keys: [{ ref: "speech-master-key", generation: 1, path: speechMasterKeyFile, bytes: 32 }, serviceKey,
            { ref: "publisher", generation: 1, path: join(rolesDir, "publisher.bin"), bytes: 32 },
            { ref: "community-media", generation: 1, path: join(rolesDir, "media.bin"), bytes: 32 }],
          signingKeyFile: releaseIssuerKeyFile, trust: releaseTrust, permittedProfileDigests: new Set(), capturedRoots: [cohortDir],
          web2Signing: { directory: newSigningDir, admissions: deriveHostAdmissions({
            bootstrapFile, bindingPolicyFile, bootstrap: bootstrapBody, policy: returnedPolicy, registrationAuthority }) },
        });
        cleanups.push(() => newAgent.close());
        keyClient = await createManagedKeyClient({ socket, installationId, authenticationKey: newAuth, lease: newLease,
          web2SigningDirectory: newSigningDir });
        const newClient = keyClient;
        cleanups.push(async () => newClient.dispose());
        const newGrants = await credentialedGrants({ ...publishingSite, lease: newLease, channel: newClient, service: grants });
        const newInputs = { ...bindingInputs, policy: signedReturnedPolicy, lease: newLease,
          publishing: { ...bindingInputs.publishing!, grants: newGrants } };
        const newVault = await openCommunitySpeechVault({ stateRoot: wizardStateDir, lease: newLease, channel: keyClient,
          keyRef: "speech-master-key", keyGeneration: 1, installationId, send: fakeElevenLabsHttp });
        const newSpeech = await openInstalledCommunitySpeech(wizardStateDir, newInputs,
          { channel: keyClient, keyRef: "speech-master-key", keyGeneration: 1, send: fakeElevenLabsHttp });
        const newRenderer = await openInstalledCommunityDanceRenderer(wizardStateDir, newInputs,
          { ipfsGateways: [localIpfsGateway], renderTimeoutMs: 60_000 });
        const newTelegram = await openInstalledCommunityTelegram(wizardStateDir, newInputs, { transport: bot.transport });
        cleanups.push(async () => {
          await newTelegram.close();
          await newRenderer.close();
          await newSpeech.close();
          newSpeech.vault.dispose();
          newVault.dispose();
        });
        const newInstall = await createWeb2BootstrapInstallation(newInputs, wizardStateDir);
        cleanups.push(async () => { await newInstall.shutdownService(); });
        const dnsDirectory = join(wizardStateDir, "dns-journal");
        await mkdir(dnsDirectory, { recursive: true, mode: 0o700 });
        // The host reads an activation that is only on the chain, as the installed service does.
        const readRevision = async () => await resolvePrivatePracticeRevision() ?? (await readConfirmedPendingPrivatePracticeActivation({
          wizardDirectory: wizardStateDir, privatePracticeActivationFile, privatePracticeTemplate: hostPractice,
          draft: linuxWeb2DraftFrom((await readOriginalPlan())?.draft ?? originalPlan.draft), chain: chainAuthority }))?.revisionBinding;
        // The old bucket is gone, and with it both configurations of the community.
        const configurations = [originalPlan.draft.enrollment.configurationUri,
          (JSON.parse(await readFile(join(wizardStateDir, "web2-activation-sidecar.json"), "utf8")) as { configurationUri: string }).configurationUri]
          .map((uri) => uri.slice("ipfs://".length));
        assert.equal(new Set(configurations).size, 2);
        for (const cid of configurations) assert.ok(ipfsDocs.delete(cid));
        const mediaTokens = join(wizardStateDir, "community-media-vault");
        await mkdir(mediaTokens, { recursive: true, mode: 0o700 });
        await writeFile(join(mediaTokens, "returned-tokens.json"), JSON.stringify({ schema: "pirate.community-media-returned-tokens/1",
          last: 0, roots: configurations.slice(0, 1) }), { mode: 0o600 });
        const filebase = filebaseBuckets(ipfsDocs);
        const newStorage = await openCommunityMediaVault({ stateRoot: wizardStateDir, lease: newLease, channel: newClient,
          keyRef: "community-media", keyGeneration: 1, installationId, send: filebase.send });
        cleanups.push(async () => newStorage.dispose());
        const newPins = await openWeb2ConfigurationPins({ stateRoot: wizardStateDir, vault: newStorage, lease: newLease, installationId, send: filebase.send });
        cleanups.push(() => newPins.close());
        const [newFront, newInner] = await allocateDistinctLoopbackPorts(2) as [number, number];
        const { operator: owner } = await pair(async (pairingSecret) => startPairedOperator({
          installationId, setup: "linux-web2", frontPort: newFront, innerPort: newInner, pairingSecret, pairingNonceDirectory: nonceDir,
          assertHeld: () => newLease.assertHeld(),
          createRuntime: async (authorization) => createWeb2WizardRuntime({ ...inputs, authorization, custody: newLease,
            mediaStorage: newStorage, pinConfiguration: (pin) => newPins.pin(pin), telegram: newTelegram.setup, speechCredential: newVault, installation: newInstall.port,
            publishing: { ...inputs.publishing!, grants: newGrants, resolvePrivatePracticeRevision: readRevision },
            activation: { ...inputs.activation!, template: hostPractice },
            dns: await createWeb2DnsSetup({ directory: dnsDirectory, serverIpv4: "203.0.113.11", hostname: hostnameOrigin }) }),
        }));
        const replaceKey = async (letter: string, token: string, old: string, baseGeneration: number) => {
          filebase.key(token, old);
          // The new key is saved while the old one is already revoked, as the guide allows.
          filebase.revoke(old);
          const { outcome } = await owner.send("storage-save", { token, requestId: letter.repeat(32), baseGeneration });
          assert.deepEqual(outcome, { action: "storage-save", state: "saved", generation: baseGeneration + 1, recovered: false });
        };
        const retKey = (id: string) => Buffer.from(`${id}:secret-${id}:returned-bucket`).toString("base64");
        const tokenReturned = retKey("r1"), tokenBeforePlan = retKey("r2"), tokenRunning = retKey("r3");
        filebase.key(tokenReturned);
        const storageKey = { token: tokenReturned, requestId: "c".repeat(32), baseGeneration: null };
        await owner.send("storage-save", storageKey);
        assert.ok(configurations.every((cid) => !ipfsDocs.has(cid)), "nothing is saved or stored before the owner chooses");
        // One error of Filebase must not end the return.
        filebase.failNextAdd("refused");
        await assert.rejects(owner.send("storage-save", { ...storageKey, oldStorageGone: true }), /pin_provider_unavailable/);
        await owner.send("storage-save", { ...storageKey, oldStorageGone: true });
        assert.ok(configurations.every((cid) => ipfsDocs.has(cid)), "nobody can post without the community's configuration");
        await replaceKey("d", tokenBeforePlan, tokenReturned, 2);
        await owner.send("speech-save", { apiKey: SIM_API_KEY, requestId: "b".repeat(32), baseGeneration: null });
        // Without the approval of the publishing inputs there is no plan. The page and the log name the reason.
        const approvals = ["request", "proof"].map((name) => managedInputsFile + ".attended-" + name);
        for (const file of approvals) await rename(file, file + ".away");
        const written: string[] = [], write = process.stderr.write;
        process.stderr.write = ((text: string) => { written.push(String(text)); return true; }) as typeof write;
        try { await assert.rejects(owner.send("installation-prepare"), /install_handover_required/); }
        finally { process.stderr.write = write; }
        const refusals = written.filter((line) => line.includes("key_service_refused")).map((line) => JSON.parse(line));
        assert.deepEqual(refusals, [{ level: "error", event: "key_service_refused", action: "key", ref: "service-auth", code: "install_handover_required" }]);
        assert.ok(!written.join("").includes(serviceCredential));
        for (const file of approvals) await rename(file + ".away", file);
        // Only for what the copy holds, and only on this machine.
        const refused = async (file: string, change: (saved: Record<string, any>) => object) => {
          const kept = await readFile(file, "utf8");
          await writeFile(file, JSON.stringify(change(JSON.parse(kept))));
          await assert.rejects(owner.send("installation-prepare"), /install_current_authority_changed/, String(change));
          await writeFile(file, kept);
        };
        const activationFile = join(wizardStateDir, "web2-activation-sidecar.json");
        await refused(activationFile, (saved) => ({ ...saved, learningRecords: directory.address.toLowerCase() }));
        await refused(activationFile, (saved) => ({ ...saved, configurationSha256: "0x" + "ab".repeat(32) }));
        await refused(activationFile, (saved) => ({ ...saved, expiresAtSeconds: saved.expiresAtSeconds - 1 }));
        await refused(join(planDir, "web2-return.json"), ({ body }) =>
          signRecord({ ...body, hostFingerprint: "f".repeat(64) }, releaseTrust, releasePkcs8));
        const planned = await owner.send("installation-prepare");
        assert.notEqual(planned.installPlan?.binding.hostFingerprint, hostFingerprint);
        const again = stagingApprovals(owner, { ...scope, host: { ...scope.host, hostFingerprint: returnedPolicy.hostFingerprint,
          targetDigest: web2TargetDigest(returnedPolicy.target, ingress, privateRuntimeDirectory) } }, controllerOwner);
        const started = await again.install();
        assert.equal(started.observation?.state, "running");
        assert.equal(started.enrollment?.operations.find((op) => op.kind === "registration")?.transactionHash, consumed.transactionHash);
        const stored = await operatorStore();
        assert.equal(Number((stored.prepare("SELECT value FROM records WHERE key='op:nonce'").get() as { value: unknown }).value), 7,
          "the operator would use a transaction number that the lost server used");
        stored.close();

        const capabilities = async () => await (await callIngress("/api/capabilities")).json() as typeof postRestartCaps;
        const waiting = await capabilities();
        assert.deepEqual([waiting.study, waiting.publication], [false, false], "nothing new is signed yet");
        // The page does these two by itself, without a wallet.
        assert.equal(started.publishing?.activationPending, true);
        assert.equal((await owner.send("publishing-reconcile")).publishing?.attached, true);
        const finished = await owner.send("activation-reconcile");
        assert.deepEqual([finished.activation?.live, finished.activation?.transactionHash, finished.activation?.requestDigest],
          [true, batchTxHash.toLowerCase(), approved.requestDigest]);
        const { study, studyRuntime, learningServiceMode, dance, upload, publication } = await capabilities();
        assert.deepEqual([study, studyRuntime, learningServiceMode, dance?.version, upload, publication],
          [true, "private-v5", "internal", "pirate.dance-capability/2", true, true]);

        // The owner replaces the key of the running site.
        await replaceKey("e", tokenRunning, tokenBeforePlan, 3);
        assert.equal(filebase.adds, 3, "one error, and each configuration once");

        // The member and the results are the same ones. Nobody is still signed in.
        assert.equal((await callIngress("/api/session", { headers: { cookie: learner.cookie } })).status, 401);
        const returnedLearner = await signIn(learnerAccount);
        assert.equal(returnedLearner.accountId, learner.accountId);
        const page = async (path: string) => JSON.stringify(await (await callIngress(`/api/public/${path}?wallet=${learner.wallet}`)).json());
        // The unfinished lesson came back with its answer, for its learner alone.
        const lessonCall = async <T>(path: string, init: RequestInit & { type?: string } = {}) => {
          const answer = await callIngress(`/api/study/lessons/${startedLesson.lessonId}${path}`, { method: init.method, body: init.body, headers: {
            origin: communityOrigin, cookie: returnedLearner.cookie, "x-csrf-token": returnedLearner.csrf, "x-study-account": learner.wallet,
            ...(init.type ? { "content-type": init.type, "x-study-duration-ms": "1000" } : {}) } });
          assert.equal(answer.status, 200, await answer.clone().text());
          return await answer.json() as T;
        };
        const { current, progress } = await lessonCall<StudyLesson>("");
        assert.equal(progress.firstPassCorrect, 1);
        // The learner goes on with it. The operator, too, knows the lesson by the settings it was begun with.
        const { attempt } = await lessonCall<{ attempt: StudyAttempt }>("/attempts", { method: "POST", type: "application/json",
          body: JSON.stringify({ presentationNumber: current!.presentationNumber, takeNumber: current!.takeNumber }) });
        studyTranscript = current!.line.text;
        const next = await lessonCall<StudyLessonSubmission>(`/attempts/${attempt.attemptId}/audio`, { method: "PUT", type: "audio/webm", body: studyAudio });
        assert.deepEqual([next.attempt.state, next.lesson.progress.firstPassCorrect], ["assessed", 2]);
        assert.ok(!(await page("study/results")).includes(startedLesson.lessonId));
        assert.ok((await page("karaoke/results")).includes(ticketId));
        assert.ok((await page("dance/verdicts")).includes(danceCapture.captureId));

        // What the lost server may have done after the copy waits for the owner.
        const returnedOwner = await signIn(controllerAccount);
        const held = await callIngress("/api/operator/return", { headers: { cookie: returnedOwner.cookie } });
        const { createdAt } = JSON.parse(await readFile(join(sandbox, "opened/copy-result.json"), "utf8")) as { createdAt: string };
        // This community never had comments, so it is offered no start for them and no time of the copy.
        assert.deepEqual(await held.json(), { held: ["broadcasts", "payouts", "drawings"], drawings: [] });
        const record = JSON.parse(await readFile(join(planDir, "web2-return-hold.json"), "utf8")) as { copiedAt: string };
        assert.equal(record.copiedAt, new Date(createdAt).toISOString());
        const lostBot = await newTelegram.setup.read();
        assert.equal(lostBot.state, "disconnected");
        assert.equal((await connectBot(newTelegram, lostBot.generation)).state, "connected");
        console.log(JSON.stringify({ event: "activated-community-returned", communityId: expectedCommunityId,
          activation: finished.activation?.transactionHash, study, dance: dance?.version, held: 3, telegram: "connected again" }));
      }
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch(() => {});
      }
    }
  },
);
