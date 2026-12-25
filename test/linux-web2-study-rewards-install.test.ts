// Packaged offline qualification for Study song rewards on a fresh Linux Web2
// community installation through the real launcher (`full-launch.mjs`) with
// simulated providers (ElevenLabs speech vault proxy, local Anvil, simulated
// MegaETH reward chain, and simulated Very palm verification):
// - One completed Study session (with a first-pass miss + retry) earns the
//   right account exactly one share for the right song and offer.
// - A second completed Study session by the same account earns no extra share.
// - A Study session with unattempted exercises earns none.
// - A fake-mic Karaoke take over WSS plus a completed Study session from the
//   same account earns one share in total.
// - Completed Study sessions for the wrong song or outside [opensAt, cutoffAt)
//   earn none.
// - Forged-signature and unsigned studyV5RewardResult: rows earn none.
// - Stored studyV5RewardResult: rows contain no transcripts/audio and are never
//   served by /api/public/karaoke/results or /api/public/study/results.
// - Settlement, simulated conversion funding, Very palm verification, claim,
//   guarded payout for a Study-only qualifier, and post-restart readback all
//   succeed cleanly.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { fixtureWebmOpus } from "./fixtures/study-audio.ts";
import { execFile, spawn } from "node:child_process";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ensureRfc1918Peer } from "./fixtures/rfc1918-peer.ts";
import {
  createSimulatedRewardExternals,
  type SimulatedRewardExternals,
} from "./fixtures/simulated-rewards-externals.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
  SimulatedScribeStream,
  type SimulatedAlignment,
  type SimulatedStream,
} from "../harness/karaoke-elevenlabs-simulator.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../deploy/linux/managed-key-channel.ts";
import {
  openCommunitySpeechVault,
  openInstalledCommunitySpeech,
} from "../deploy/linux/community-speech-bootstrap.ts";
import {
  web2PrivatePracticeMigrations,
  type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import { alignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import {
  canonical,
  hashJson,
  hashText,
  publicId,
} from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { encodeKaraokeBinaryFrame } from "../packages/karaoke/binary-codec.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import { digest, sign, verify, type Signed } from "../packages/protocol/index.ts";
import {
  packStudyOutcomes,
  studyExercisesHash,
} from "../packages/protocol/learning-results-v3.ts";
import type {
  KaraokeManifest,
  KaraokeResultBody,
} from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import {
  STUDY_V5_REWARD_RESULT_PREFIX,
  STUDY_V5_RESULT_SCHEMA,
  STUDY_V5_RESULT_SIGNING_KIND,
  studyV5RewardResultKey,
  type StudyPrivateV5ResultBody,
} from "../packages/study/private-v5.ts";
import type {
  RewardCredit,
  RewardPayment,
  RewardWalletView,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import {
  alignmentRequestMessage,
  KARAOKE_MAX_SEGMENT_MS,
  type AlignmentRequest,
} from "../services/karaoke-song.ts";
import type {
  PublicKaraokeResultsPage,
  PublicStudyResultsPage,
} from "../services/learning-public-readback.ts";
import { web2StudyRewardSourceHash } from "../services/web2-song-rewards.ts";

interface WsSocketLike {
  readyState: number;
  OPEN: number;
  CLOSED: number;
  send(data: string | Buffer): void;
  close(code?: number): void;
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
const operatorSignerKey =
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e" as Hex;
const operatorSignerAccount = privateKeyToAccount(operatorSignerKey);
const communityKaraokeSignerKey =
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356" as Hex;
const communityKaraokeSignerAccount = privateKeyToAccount(
  communityKaraokeSignerKey,
);

const CHAIN_ID = 6343;
const ORIGIN = "https://study-rewards.web2.example";
const SIM_API_KEY = "sk_study_rewards_fixture_elevenlabs_v1";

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

async function loadArtifact(name: string) {
  const raw = JSON.parse(
    await readFile(rootPath(`out/${name}.sol/${name}.json`), "utf8"),
  );
  assert.ok(raw.bytecode?.object, `run forge build --offline for ${name}`);
  return raw as { abi: Abi; bytecode: { object: Hex } };
}

async function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function restoreWritableDir(root: string): Promise<void> {
  try {
    await chmod(root, 0o700);
  } catch {
    return;
  }
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = join(root, entry.name);
    if (entry.isDirectory()) {
      await restoreWritableDir(target);
    } else {
      await chmod(target, 0o600).catch(() => {});
    }
  }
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
  urlPath: string,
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
        path: urlPath,
        method: init.method ?? "GET",
        headers,
        ca,
        agent: false,
        servername: url.hostname,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item);
            } else {
              responseHeaders.set(k, v);
            }
          }
          const raw = Buffer.concat(chunks);
          const status = res.statusCode ?? 500;
          resolve(
            new Response(
              status === 204 || status === 304 ? null : raw,
              { status, headers: responseHeaders },
            ),
          );
        });
      },
    );
    req.once("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function findSqliteFile(root: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = await findSqliteFile(full).catch(() => null);
      if (nested) return nested;
    } else if (entry.name.endsWith(".sqlite")) {
      return full;
    }
  }
  throw new Error(`no_sqlite_file_under_${root}`);
}

async function readSqliteAll<T>(
  databaseRoot: string,
  sql: string,
  params: Array<string | number | null> = [],
): Promise<T[]> {
  const file = await findSqliteFile(databaseRoot);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

async function readSqliteRow<T>(
  databaseRoot: string,
  sql: string,
  params: Array<string | number | null> = [],
): Promise<T | undefined> {
  const file = await findSqliteFile(databaseRoot);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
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
      new Promise<unknown>((resolve) => {
        assert.equal(ws.readyState, ws.OPEN, "karaoke_ws_closed_early");
        ws.once("close", resolve);
        ws.close(1000);
      }),
  };
}

async function startLocalExternalFixtures(options: {
  peer: string;
  rpcUpstreamUrl: string;
  ipfsDocs: Map<string, Uint8Array>;
  issuedSpeechTokens: Set<string>;
  karaokeStreams: SimulatedStream[];
  rewardsExternal: SimulatedRewardExternals;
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
        let forwardBody: BodyInit | undefined =
          req.method === "GET" || req.method === "HEAD"
            ? undefined
            : new Uint8Array(body);
        if (forwardBody && body.length > 0) {
          try {
            const parsed = JSON.parse(body.toString("utf8"));
            const rewrite = (c: { method?: string; params?: unknown[] }) =>
              c.method === "eth_getBlockByNumber" &&
              Array.isArray(c.params) &&
              c.params[0] === "safe"
                ? { ...c, params: ["latest", Boolean(c.params[1])] }
                : c;
            forwardBody = JSON.stringify(
              Array.isArray(parsed) ? parsed.map(rewrite) : rewrite(parsed),
            );
          } catch {
            // Pass non-JSON bodies through unchanged.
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
            body: forwardBody,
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
        const subPath =
          reqUrl.pathname.slice("/fixture/very-bridge".length) || "/";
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
        const subPath =
          reqUrl.pathname.slice("/fixture/very-verify".length) || "/";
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
    speechConnections: () => wss.clients.size,
    drainSpeech: () => Promise.all(
      [...wss.clients].map(client => new Promise<void>((resolve) => {
        client.once("close", () => resolve());
      })),
    ),
    port,
    routes: [
      {
        origin: "https://rpc.test",
        upstream: `http://${options.peer}:${port}/fixture/rpc`,
      },
      {
        origin: "https://ipfs.test",
        upstream: `http://${options.peer}:${port}/fixture/ipfs`,
      },
      {
        origin: "https://speech.test",
        upstream: `http://${options.peer}:${port}/fixture/speech`,
      },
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
    ],
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function execWorkerdD1AndMediaSeed(options: {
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
  const seedSockPath = join(options.tempDir, `seed-${randomBytes(4).toString("hex")}.sock`);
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
    if (stmts.length > 0) await env.DB.batch(stmts);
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

async function deployWeb2StudyRewardsChain(
  anvil: Awaited<ReturnType<typeof startLocalAnvil>>,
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

  const [dirArt, postsArt, learningArt] = await Promise.all([
    loadArtifact("CommunityDirectoryV3"),
    loadArtifact("CommunityPostsV1"),
    loadArtifact("LearningResultsV5"),
  ]);

  const deploy = async (
    wallet: ReturnType<typeof walletFor>,
    art: { abi: Abi; bytecode: { object: Hex } },
    args: unknown[],
  ) => {
    const hash = await wallet.deployContract({
      abi: art.abi,
      bytecode: art.bytecode.object,
      args,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return {
      address: receipt.contractAddress!.toLowerCase() as Address,
      block: receipt.blockNumber,
    };
  };

  const communityKey = hashText("web2-study-rewards-community-key-1");
  const installationId = hashText("web2-study-rewards-installation-id-1");
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);

  const directory = await deploy(adminWallet, dirArt, [adminAccount.address]);
  const dirCodeHash = keccak256(
    (await client.getCode({ address: directory.address }))!,
  );
  const posts = await deploy(adminWallet, postsArt, [directory.address]);
  const postsCodeHash = keccak256(
    (await client.getCode({ address: posts.address }))!,
  );
  const learning = await deploy(adminWallet, learningArt, [
    directory.address,
    dirCodeHash,
    communityId,
  ]);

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
    namespace: hashText("web2-study-rewards-recognition-ns"),
    origin: "https://recognition.web2.example",
    signer: operatorSignerAccount.address.toLowerCase(),
    providerBindingSha256: hashText("web2-study-rewards-provider-binding"),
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
    app: { label: "Web2 Study Rewards Community", origin: ORIGIN },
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
      hashText(ORIGIN),
    ],
  });
  const rev2Receipt = await client.waitForTransactionReceipt({ hash: rev2Tx });
  assert.equal(rev2Receipt.status, "success");

  // Publish TWO 4-line songs on CommunityPostsV1: Song 1 (offer target) and Song 2 (wrong song).
  const frames48k = 1000; // 1000 * 24ms = 24_000ms at 48 kHz
  const audioBytes = new Uint8Array(frames48k * 384);
  for (let frame = 0; frame < frames48k; frame++) {
    audioBytes.set([0xff, 0xfb, 0x94, 0x00], frame * 384);
  }
  const audioPin = await pinAudio(audioBytes);
  const audio = {
    bytes: audioBytes,
    durationMs: frames48k * 24,
    sha256: audioPin.sha256,
  };
  const authorId = hashJson({
    schema: "pirate.author/1",
    communityId,
    wallet: publisherAccount.address.toLowerCase(),
  });
  const nowSec = (await client.getBlock({ blockTag: "latest" })).timestamp;

  const publishSong = async (
    label: string,
    title: string,
    lyricText: string,
  ) => {
    const postId = hashText(`web2-study-rewards-song-${label}`);
    const lyricsManifest = createLyrics(
      {
        chainId: CHAIN_ID,
        postsContract: posts.address,
        communityId,
        postId,
      },
      lyricText,
      "en",
    );
    const lyricsPin = await pinJson(lyricsManifest);
    const songManifest = {
      schema: "pirate.community-post/4" as const,
      chainId: CHAIN_ID,
      postsContract: posts.address,
      communityId,
      postId,
      authorId,
      kind: "song" as const,
      revision: 1,
      configurationRevision: 2,
      publishedAt: Number(nowSec) * 1000,
      title,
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
        evidenceSha256: hashText(`study-rewards-admission-${label}`),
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
        intentSha256: hashText(`intent_${label}`),
        reservationId: hashText(`reservation_${label}`),
        recordingId: hashText(`recording_${label}`),
      },
    };
    const songPin = await pinJson(songManifest);
    const tx = await publisherWallet.writeContract({
      address: posts.address,
      abi: postsArt.abi,
      functionName: "publishRevision",
      args: [
        communityId,
        postId,
        0n,
        2n,
        authorId,
        0,
        songPin.sha256,
        songPin.uri,
      ],
    });
    assert.equal(
      (await client.waitForTransactionReceipt({ hash: tx })).status,
      "success",
    );
    const songKey = songKeyOf({
      chainId: CHAIN_ID,
      posts: posts.address,
      communityId,
      postId,
    });
    return { postId, songKey, lyricsManifest, lyricsPin, songPin };
  };

  const song1 = await publishSong(
    "one",
    "Harbor Morning Song",
    [
      "bright lantern over calm water",
      "wooden deck under quiet stars",
      "steady compass points to harbor",
      "morning breeze fills every sail",
    ].join("\n"),
  );
  const song2 = await publishSong(
    "two",
    "Distant Ridge Song",
    [
      "silver clouds cross mountain pine",
      "cold river bends around red stone",
      "evening mist settles on valley",
      "footsteps echo down gravel road",
    ].join("\n"),
  );

  // Advance past confirmation lag so safe block covers registration + both songs.
  for (let i = 0; i < 8; i++) {
    await anvil.rpc("evm_mine", []);
  }

  const ipfsDocs = new Map<string, Uint8Array>([
    [configRev1Pin.cid, configRev1Pin.bytes],
    [configPin.cid, configPin.bytes],
    [audioPin.cid, audioPin.bytes],
    [song1.lyricsPin.cid, song1.lyricsPin.bytes],
    [song1.songPin.cid, song1.songPin.bytes],
    [song2.lyricsPin.cid, song2.lyricsPin.bytes],
    [song2.songPin.cid, song2.songPin.bytes],
  ]);

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    origin: ORIGIN,
    name: "Web2 Study Rewards Community",
    planId: hashText("web2-study-rewards-install").slice(2),
    postingPeriod: "2026-12",
    rpcUrl: "https://rpc.test",
    ipfsGateways: ["https://ipfs.test"],
    managedOrigin: "https://managed.web2.example",
    directoryProfile,
    posts: {
      address: posts.address,
      deploymentBlock: posts.block.toString(),
      runtimeCodeHash: postsCodeHash,
    },
    freshness: { maxSafeBlockAgeSeconds: "3600" },
  };

  return {
    communityId,
    installationId,
    learning,
    config,
    configRev1,
    configRev1Pin,
    regTx,
    regReceipt,
    rev2Receipt,
    deployment,
    audio,
    song1,
    song2,
    ipfsDocs,
  };
}

test(
  "installed Linux Web2 community qualifies completed operator-signed Study sessions for song rewards, excludes incomplete/wrong-song/out-of-window/forged/unsigned rows, deduplicates repeats and Study+Karaoke per account, and completes settlement, claim, payout, and restart readback",
  { timeout: 300_000 },
  async () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    const canonicalSourceRoot = await realpath(rootPath("."));
    const workDir = await mkdtemp(join(tmpdir(), "pw2-study-rew-work-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    try {
      const anvilPort = await pickFreePort();
      const anvil = await startLocalAnvil(anvilPort);
      cleanups.push(() => anvil.stop());
      const chain = await deployWeb2StudyRewardsChain(anvil);

      const web2Schema = await sourceWeb2SchemaPlan();

      // Compact simulated Karaoke alignment (~4.2s for 4 short lines, matching
      // the live-clock Karaoke timing window).
      const COMPACT_ALIGNMENT: SimulatedAlignment = {
        ...DEFAULT_ALIGNMENT,
        startMs: 300,
        charMs: 25,
        spaceMs: 15,
        lineGapMs: 200,
      };
      const expectedKaraokeManifest: KaraokeManifest = publishedKaraokeManifest(
        chain.song1.lyricsManifest,
        alignmentResult(
          simulatedAlignment(
            chain.song1.lyricsManifest.sourceText,
            COMPACT_ALIGNMENT,
          ),
          chain.song1.lyricsManifest,
          chain.audio.durationMs,
        ),
        KARAOKE_MAX_SEGMENT_MS,
      );
      const karaokeStream: SimulatedStream = {
        // Exercise a provider acknowledgement later than the old 400 ms disconnect.
        commitDelayMs: 800,
        words: expectedKaraokeManifest.lines.flatMap((line) =>
          line.words.map((w) => ({
            text: w.text,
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
      rewardsExternal.balances.set(
        rewardTicketWallet.toLowerCase(),
        10_000_000n,
      );
      const rewardProfileConfig: RewardsProfile = {
        schema: "pirate.manual-rewards/1",
        programId: hashText("web2-installed-study-rewards-program-1"),
        mode: "simulated",
        chainId: 6343,
        token: rewardTokenAddress.toLowerCase(),
        decimals: 6,
        operatorWallet: controllerAccount.address.toLowerCase(),
        payoutWallet: rewardPayoutWallet.toLowerCase(),
        ticketWallet: rewardTicketWallet.toLowerCase(),
        veryAppId: "offline-installed-study-very",
        rpcUrl: "https://reward-chain.test/rpc",
        resultSourceHash: hashText("web2-installed-study-karaoke-source-1"),
      };

      const issuedSpeechTokens = new Set<string>();
      let speechWsHits = 0;
      let nextStudyTranscript = "";
      const alignedLyrics: string[] = [];
      const { peer: fixturePeer, cleanup: cleanupPeer } =
        await ensureRfc1918Peer();
      cleanups.push(cleanupPeer);
      const externalFixtures = await startLocalExternalFixtures({
        peer: fixturePeer,
        rpcUpstreamUrl: anvil.rpcUrl,
        ipfsDocs: chain.ipfsDocs,
        issuedSpeechTokens,
        karaokeStreams: [karaokeStream],
        rewardsExternal,
        onSpeechWsHit: () => {
          speechWsHits += 1;
        },
      });
      cleanups.push(() => externalFixtures.close());

      const fakeElevenLabsHttp = async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        if (request.headers.get("xi-api-key") !== SIM_API_KEY) {
          return Response.json({ detail: "invalid_api_key" }, { status: 401 });
        }
        if (request.method === "GET" && url.pathname === "/v1/user") {
          return Response.json({ subscription: { tier: "offline-fixture" } });
        }
        if (request.method === "POST" && url.pathname === "/v1/speech-to-text") {
          return Response.json({ text: nextStudyTranscript });
        }
        if (
          request.method === "POST" &&
          url.pathname === "/v1/forced-alignment"
        ) {
          const form = await request.formData();
          const text = String(form.get("text") ?? "");
          alignedLyrics.push(text);
          return Response.json(simulatedAlignment(text, COMPACT_ALIGNMENT));
        }
        if (
          request.method === "POST" &&
          url.pathname === "/v1/single-use-token/realtime_scribe"
        ) {
          const token = "sim_tok_" + randomBytes(12).toString("hex");
          issuedSpeechTokens.add(token);
          return Response.json({ token });
        }
        return new Response("not_found", { status: 404 });
      };

      // Provision host speech credential vault (same path as Wizard setup).
      const nativeSandbox = await mkdtemp(join("/tmp", "pw2-study-rew-"));
      cleanups.push(async () => {
        await restoreWritableDir(nativeSandbox);
        await rm(nativeSandbox, { recursive: true, force: true });
      });
      const runParent = process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
        ? process.env.PIRATE_TEST_RUN_PARENT
        : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
          ? process.env.XDG_RUNTIME_DIR
          : `/run/user/${process.getuid!()}`;
      const privateRuntimeDirectory = await mkdtemp(
        join(runParent, "pw2-srew-run-"),
      );
      await chmod(privateRuntimeDirectory, 0o700);
      cleanups.push(() =>
        rm(privateRuntimeDirectory, { recursive: true, force: true }),
      );

      const wizardStateDir = join(nativeSandbox, "wizard-state");
      const wizardDistDir = join(nativeSandbox, "wizard-dist");
      const assetFixtureDir = join(nativeSandbox, "assets");
      for (const sub of [
        "speech-op",
        "speech-keys",
        "speech-agent",
        "speech-cohort",
        "wizard-state",
        "wizard-dist",
        "assets",
      ]) {
        await mkdir(join(nativeSandbox, sub), { mode: 0o700 });
      }
      await writeFile(
        join(wizardDistDir, "index.html"),
        "<!doctype html><html></html>",
      );
      await writeFile(
        join(assetFixtureDir, "index.html"),
        "<!doctype html><html></html>",
      );

      const speechFrame = await processIdentity(process.pid);
      assert.ok(speechFrame);
      const lease = await acquireOperation(
        join(nativeSandbox, "speech-op"),
        "study-rewards-install",
        chain.installationId,
        { purpose: "study-rewards-test" },
        speechFrame.pidNamespace,
      );
      cleanups.push(() => lease.release());

      const speechIssuerPair = generateKeyPairSync("ed25519");
      await writeFile(
        join(nativeSandbox, "speech-keys", "issuer.der"),
        speechIssuerPair.privateKey.export({ format: "der", type: "pkcs8" }),
        { mode: 0o600 },
      );
      await writeFile(
        join(nativeSandbox, "speech-keys", "master"),
        randomBytes(32),
        { mode: 0o600 },
      );
      const speechAuthKey = randomBytes(32);
      const keyAgent = await startManagedKeyAgent({
        socket: join(nativeSandbox, "speech-agent", "key.sock"),
        directory: join(nativeSandbox, "speech-agent"),
        installationId: chain.installationId,
        authenticationKey: speechAuthKey,
        lease,
        keys: [
          {
            ref: "speech-master-key",
            generation: 1,
            path: join(nativeSandbox, "speech-keys", "master"),
            bytes: 32,
          },
        ],
        signingKeyFile: join(nativeSandbox, "speech-keys", "issuer.der"),
        trust: {
          keyId: "speech-vault-issuer",
          spki: speechIssuerPair.publicKey
            .export({ format: "der", type: "spki" })
            .toString("base64"),
        },
        permittedProfileDigests: new Set(),
        capturedRoots: [join(nativeSandbox, "speech-cohort")],
      });
      cleanups.push(() => keyAgent.close());
      const keyClient = await createManagedKeyClient({
        socket: join(nativeSandbox, "speech-agent", "key.sock"),
        installationId: chain.installationId,
        authenticationKey: speechAuthKey,
        lease,
      });
      cleanups.push(() => keyClient.dispose());

      const initVault = await openCommunitySpeechVault({
        stateRoot: wizardStateDir,
        lease,
        channel: keyClient,
        keyRef: "speech-master-key",
        keyGeneration: 1,
        installationId: chain.installationId,
        send: fakeElevenLabsHttp,
      });
      const savedKey = await initVault.checkAndSave({
        requestId: "a".repeat(32),
        apiKey: SIM_API_KEY,
        baseGeneration: null,
      });
      assert.equal(savedKey.state, "saved");
      initVault.dispose();
      // Saving the key tries it on a sample, which times no song.
      assert.deepEqual(alignedLyrics.splice(0), ["hello"]);

      // Build complete Linux release artifacts with Study + Karaoke + Rewards.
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
      ]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
      }

      const karaokeSignerKeyFile = join(secretsDir, "karaoke-signer.key");
      const operatorKeyFile = join(secretsDir, "operator-signer.key");
      const publisherKeyFile = join(secretsDir, "publisher.key");
      const readbackKeyFile = join(planDir, "readback.key");
      const probePlanFile = join(planDir, "probe-plan.json");
      const admissionFile = join(planDir, "web2-host-admission.json");
      await writeFile(karaokeSignerKeyFile, communityKaraokeSignerKey, {
        mode: 0o600,
      });
      await writeFile(operatorKeyFile, operatorSignerKey, { mode: 0o600 });
      await writeFile(publisherKeyFile, publisherKey, { mode: 0o600 });
      await writeFile(readbackKeyFile, randomBytes(32).toString("hex"), {
        mode: 0o600,
      });
      await writeFile(
        probePlanFile,
        JSON.stringify({ schema: "pirate.handler-readback-probe/1", paths: [] }) +
          "\n",
        { mode: 0o600 },
      );

      const privatePracticeFlags = {
        study: true,
        karaoke: true,
        rewards: true,
      };
      const combinedMigrations = await splitNumberedMigrations(
        web2PrivatePracticeMigrations(privatePracticeFlags),
      );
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
        schema: {
          path: workerdSchemaPath,
          sha256: await shaFile(workerdSchemaPath),
        },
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
          Object.hasOwn(builtComplete.files, "application.mjs") &&
          Object.hasOwn(builtComplete.files, "full-launch.mjs"),
      );

      // Bind runtime graph through createWeb2RuntimeBinder.
      const tls = await generateSelfSignedTls(
        nativeSandbox,
        new URL(ORIGIN).hostname,
      );
      const durableScope = "b".repeat(64);
      const httpsPort = await pickFreePort();
      const { publicKey: releasePub, privateKey: releasePriv } =
        generateKeyPairSync("ed25519");
      const releaseTrust = {
        keyId: createHash("sha256")
          .update(releasePub.export({ format: "der", type: "spki" }))
          .digest("hex"),
        spki: releasePub
          .export({ format: "der", type: "spki" })
          .toString("base64"),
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
      const signedBootstrap = signRecord(
        bootstrapBody,
        releaseTrust,
        releasePkcs8,
      );

      const nowSecForPolicy = Math.floor(Date.now() / 1000);
      const studyReleaseHash = digest({
        release: "web2-study-rewards-install-20261208",
      }) as Hex;
      const speechAdmissionPolicy = {
        keyGeneration: "gen-1",
        dailyUnits: 120,
        websiteStudyReservedUnits: 90,
        telegramTrialUnits: 0,
      };
      const expectedStudyProfile = {
        schema: "pirate.study-private-runtime/5" as const,
        version: 5 as const,
        chainId: CHAIN_ID as 6343,
        communityId: chain.communityId,
        sourceChainId: CHAIN_ID as 6343,
        contract: chain.learning.address,
        releaseHash: studyReleaseHash,
        speechPolicyHash: digest({
          communityId: chain.communityId,
          ...speechAdmissionPolicy,
        }) as Hex,
      };
      const expectedStudyProfileHash = digest(expectedStudyProfile) as Hex;
      const expectedStudySourceHash = web2StudyRewardSourceHash({
        communityId: chain.communityId,
        profileHash: expectedStudyProfileHash,
        operatorAddress: operatorSignerAccount.address,
        signatureChainId: CHAIN_ID,
      });
      assert.notEqual(
        expectedStudySourceHash,
        rewardProfileConfig.resultSourceHash,
      );

      const privatePracticePolicy: Web2PrivatePracticePolicySelection = {
        schema: "pirate.web2-private-practice-policy/1",
        learning: {
          study: true,
          karaoke: true,
          contract: chain.learning.address,
          releaseHash: studyReleaseHash,
          speechAdmission: speechAdmissionPolicy,
          speechBudget: { service: "operator", className: "SpeechBudget" },
          karaokeOperator: {
            service: "operator",
            stateRoot: join(stateBase, "operator"),
            address: operatorSignerAccount.address.toLowerCase() as Address,
            issuerAddress:
              communityKaraokeSignerAccount.address.toLowerCase() as Address,
            origin: ORIGIN,
            communityAddress: controllerAccount.address.toLowerCase() as Address,
            paymentChainId: CHAIN_ID,
            signatureChainId: CHAIN_ID,
            paymentToken:
              "0x0000000000000000000000000000000000000001" as Address,
            paymentsContract:
              "0x0000000000000000000000000000000000000000" as Address,
            rpcUrl: "https://rpc.test",
            signerKeyFile: karaokeSignerKeyFile,
            operatorKeyFile,
            quoteValidFrom: nowSecForPolicy - 3600,
            quoteValidUntil: nowSecForPolicy + 10_000_000,
            cutoff: nowSecForPolicy + 10_000_000,
            realtimeSpeechUrl: "wss://speech.test/v1/speech-to-text/realtime",
          },
        },
        rewards: {
          profile: rewardProfileConfig,
          simulatedPrizeUsdcAtomic: "10000000",
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
          simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
        },
      };

      const daemonId = "offline-study-rewards-daemon";
      const dockerConfigDir = join(nativeSandbox, "docker-config");
      const resourcesDir = join(nativeSandbox, "resources");
      await mkdir(dockerConfigDir, { recursive: true, mode: 0o700 });
      await mkdir(resourcesDir, { recursive: true, mode: 0o700 });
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
            intervalSeconds: 10,
            retryDelaySeconds: 5,
            leaseMs: 30_000,
          },
          allowedOrigins: [
            ORIGIN,
            "https://rpc.test",
            "https://ipfs.test",
            "https://speech.test",
            "https://reward-chain.test",
            "https://very-bridge.test",
            "https://very-verify.test",
          ],
          secretBindings: [
            { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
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
              argv: [
                process.execPath,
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
              network: "pirate-offline",
              mounts: [
                {
                  source: releaseRoot,
                  target: "/opt/pirate/release",
                  readOnly: true,
                },
                {
                  source: stateBase,
                  target: "/var/lib/pirate",
                  readOnly: false,
                },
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
          signRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signApplicationRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signAdmission: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signProfile: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
        },
        wizardStateDir,
      );

      const enrollmentId = hashText("web2-study-rewards-enrollment-1");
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
                transactionHash: chain.regReceipt.transactionHash,
                blockNumber: chain.regReceipt.blockNumber.toString(),
                blockHash: chain.regReceipt.blockHash,
                status: "success",
              },
            },
          ],
        },
        configuration: chain.configRev1,
      });

      const boundHost = await binder.bind(boundDraft);
      const boundGraph = boundHost.release.body.graph;
      assert.ok(
        boundGraph.applicationBindings.some(
          (b) =>
            b.name === "WEB2_REWARDS_STUDY_SOURCE_HASH" &&
            "text" in b &&
            b.text === expectedStudySourceHash,
        ),
        "runtime graph must pin WEB2_REWARDS_STUDY_SOURCE_HASH",
      );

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
      await writeFile(
        join(planDir, "web2-original.json"),
        JSON.stringify(
          signRecord(installPlanBody, releaseTrust, releasePkcs8),
        ) + "\n",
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

      async function bootInstalledRuntime() {
        const speech = await openInstalledCommunitySpeech(
          wizardStateDir,
          { policy: signedBindingPolicy, trust: releaseTrust, lease },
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
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let launchLogs = "";
        launchChild.stdout.on("data", (d) => {
          launchLogs += String(d);
        });
        launchChild.stderr.on("data", (d) => {
          launchLogs += String(d);
        });
        const exited = new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve) => {
          launchChild.once("exit", (code, signal) => resolve({ code, signal }));
        });
        let closed = false;
        const closeRuntime = async () => {
          if (closed) return;
          closed = true;
          try {
            if (launchChild.exitCode === null && launchChild.signalCode === null) {
              const stopAt = Date.now();
              launchChild.kill("SIGTERM");
              const res = await Promise.race([
                exited,
                new Promise<null>((r) => setTimeout(() => r(null), 15_000)),
              ]);
              if (!res) {
                launchChild.kill("SIGKILL");
                await exited;
                throw new Error(
                  `full-launch.mjs did not exit on SIGTERM:\n${launchLogs}`,
                );
              }
              assert.equal(
                res.code,
                0,
                `full-launch.mjs unclean exit (${res.code}/${res.signal}) after ${Date.now() - stopAt}ms:\n${launchLogs}`,
              );
            } else {
              throw new Error(
                `full-launch.mjs exited before SIGTERM (${launchChild.exitCode}/${launchChild.signalCode}):\n${launchLogs}`,
              );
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
          throw new Error(
            `workerd HTTPS listener never became ready:\n${launchLogs}`,
          );
        }
        return {
          call: (urlPath: string, init: RequestInit = {}) =>
            callHttpsListener(httpsPort, ORIGIN, tls.certPem, urlPath, init),
          close: closeRuntime,
        };
      }

      // Boot 1: fresh initialization through full-launch.mjs.
      let rt = await bootInstalledRuntime();
      let disposed = false;
      cleanups.push(async () => {
        if (!disposed) await rt.close();
      });
      assert.equal((await rt.call("/api/capabilities")).status, 200);
      await rt.close();
      disposed = true;

      // Seed Song 1's R2 stems + publication records so Karaoke alignment & takes work.
      const vocalKey = `stems/${chain.song1.postId}/vocals.mp3`;
      const instKey = `stems/${chain.song1.postId}/instrumental.mp3`;
      const authorAcctId = publicId();
      const songAuthorId = hashJson({
        schema: "pirate.author/1",
        communityId: chain.communityId,
        wallet: publisherAccount.address.toLowerCase(),
      });
      const seedTmpDir = await mkdtemp(join("/tmp", "pw2-srew-seed-"));
      cleanups.push(() => rm(seedTmpDir, { recursive: true, force: true }));
      const audioBase64 = Buffer.from(chain.audio.bytes).toString("base64");
      await execWorkerdD1AndMediaSeed({
        workerdBin: workerdPath,
        releaseRoot,
        durableScope,
        databaseRoot,
        objectsRoot,
        tempDir: seedTmpDir,
        objects: [
          {
            key: vocalKey,
            bytesBase64: audioBase64,
            sha256: chain.audio.sha256,
          },
          {
            key: instKey,
            bytesBase64: audioBase64,
            sha256: chain.audio.sha256,
          },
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
              "sub_study_rew_1",
              authorAcctId,
              songAuthorId,
              chain.song1.postId,
              "idem_study_rew_1",
              hashText("req_study_rew_1"),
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
              "sub_study_rew_1",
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
              "sub_study_rew_1",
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
              "job_study_rew_1",
              "sub_study_rew_1",
              hashText("job_study_rew_1"),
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
              "job_study_rew_1",
              JSON.stringify({ communityId: chain.communityId }),
              hashText("intent_one"),
              hashText("reservation_one"),
              "complete",
              "{}",
            ],
          },
          {
            sql: `INSERT INTO media_submissions(
                   submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
                   metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
                   object_key,upload_state,created_at,sealed_at
                 ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            params: [
              "sub_study_rew_2",
              authorAcctId,
              songAuthorId,
              chain.song2.postId,
              "idem_study_rew_2",
              hashText("req_study_rew_2"),
              "{}",
              publisherAccount.address.toLowerCase(),
              "{}",
              chain.audio.sha256,
              chain.audio.bytes.byteLength,
              `stems/${chain.song2.postId}/vocals.mp3`,
              "sealed",
              2,
              2,
            ],
          },
          {
            sql: `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
                 VALUES(?,?,?,?,?,?,?,?)`,
            params: [
              "job_study_rew_2",
              "sub_study_rew_2",
              hashText("job_study_rew_2"),
              JSON.stringify({
                communityId: chain.communityId,
                policy: { version: CATALOG_OWNER_POLICY_VERSION },
              }),
              "published",
              2,
              2,
              2,
            ],
          },
          {
            sql: `INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json)
                 VALUES(?,?,?,?,?,?)`,
            params: [
              "job_study_rew_2",
              JSON.stringify({ communityId: chain.communityId }),
              hashText("intent_two"),
              hashText("reservation_two"),
              "complete",
              "{}",
            ],
          },
        ],
      });

      // Boot 2: run live Study + Karaoke activities over real HTTPS/WSS.
      rt = await bootInstalledRuntime();
      disposed = false;

      type SignedInUser = {
        account: ReturnType<typeof privateKeyToAccount>;
        wallet: Address;
        accountId: string;
        cookie: string;
        csrf: string;
      };
      async function signIn(
        acct: ReturnType<typeof privateKeyToAccount>,
      ): Promise<SignedInUser> {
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
        assert.equal(meRes.status, 200);
        const me = (await meRes.json()) as { authorId: string };
        const acctRow = await readSqliteRow<{ account_id: string }>(
          databaseRoot,
          "SELECT account_id FROM community_accounts WHERE author_id=?",
          [me.authorId],
        );
        assert.ok(acctRow?.account_id);
        return {
          account: acct,
          wallet: acct.address.toLowerCase() as Address,
          accountId: acctRow.account_id,
          cookie,
          csrf,
        };
      }

      const operator = await signIn(controllerAccount);
      const accountA = await signIn(privateKeyToAccount(generatePrivateKey()));
      const accountB = await signIn(privateKeyToAccount(generatePrivateKey()));
      const accountC = await signIn(privateKeyToAccount(generatePrivateKey()));
      const accountD = await signIn(privateKeyToAccount(generatePrivateKey()));
      const accountE = await signIn(privateKeyToAccount(generatePrivateKey()));
      const accountF = await signIn(privateKeyToAccount(generatePrivateKey()));
      const accountG = await signIn(privateKeyToAccount(generatePrivateKey()));

      const studyHeaders = (u: SignedInUser) => ({
        origin: ORIGIN,
        cookie: u.cookie,
        "x-csrf-token": u.csrf,
        "x-study-account": u.wallet,
      });
      const rewardHeaders = (u: SignedInUser) => ({
        origin: ORIGIN,
        cookie: u.cookie,
        "x-csrf-token": u.csrf,
        "content-type": "application/json",
      });
      const fakeStudyAudio = fixtureWebmOpus(1000, 1, { minBytes: 40_000 });

      type StudySteps = { maxSteps?: number; missFirstPassLine1?: boolean };
      async function runStudySession(
        user: SignedInUser,
        postId: Hex,
        requestId: string,
        opts: StudySteps = {},
      ): Promise<StudyLesson> {
        const songRes = await rt.call(`/api/study/song?postId=${postId}`, {
          headers: { cookie: user.cookie, "x-study-account": user.wallet },
        });
        assert.equal(songRes.status, 200, await songRes.clone().text());
        const songPayload = (await songRes.json()) as { song?: unknown };
        const startRes = await rt.call("/api/study/lessons", {
          method: "POST",
          headers: {
            ...studyHeaders(user),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            requestId,
            song: songPayload.song ?? songPayload,
          }),
        });
        assert.equal(startRes.status, 200, await startRes.clone().text());
        return advanceStudySession(user, (await startRes.json()) as StudyLesson, opts);
      }

      async function advanceStudySession(
        user: SignedInUser,
        lesson: StudyLesson,
        opts: StudySteps = {},
      ): Promise<StudyLesson> {
        let step = 0;
        while (lesson.current) {
          if (opts.maxSteps !== undefined && step >= opts.maxSteps) break;
          step += 1;
          const openRes = await rt.call(
            `/api/study/lessons/${lesson.lessonId}/attempts`,
            {
              method: "POST",
              headers: {
                ...studyHeaders(user),
                "content-type": "application/json",
              },
              body: JSON.stringify({
                presentationNumber: lesson.current.presentationNumber,
                takeNumber: lesson.current.takeNumber,
              }),
            },
          );
          assert.equal(openRes.status, 200, await openRes.clone().text());
          const opened = (await openRes.json()) as {
            attempt: StudyAttempt;
            lesson: StudyLesson;
          };
          // Grader v5 lets a wrong first take be recorded again, so a miss is
          // two wrong takes of the first line.
          nextStudyTranscript =
            opts.missFirstPassLine1 && lesson.current.presentationNumber === 1
              ? "unrelated wrong phrase"
              : opened.attempt.line.text;
          const submitRes = await rt.call(
            `/api/study/lessons/${lesson.lessonId}/attempts/${opened.attempt.attemptId}/audio`,
            {
              method: "PUT",
              headers: {
                ...studyHeaders(user),
                "content-type": "audio/webm",
                "x-study-duration-ms": "1000",
              },
              body: fakeStudyAudio,
            },
          );
          assert.equal(submitRes.status, 200, await submitRes.clone().text());
          const submitted = (await submitRes.json()) as StudyLessonSubmission;
          assert.equal(submitted.attempt.state, "assessed");
          lesson = submitted.lesson;
        }
        return lesson;
      }

      // Sync catalog via /api/feed so both published songs are indexed.
      const feedRes = await rt.call("/api/feed");
      assert.equal(feedRes.status, 200, await feedRes.clone().text());
      const feedBody = (await feedRes.json()) as {
        posts: Array<{ manifest: { postId: string } }>;
      };
      assert.ok(
        feedBody.posts.some((p) => p.manifest.postId === chain.song1.postId) &&
          feedBody.posts.some((p) => p.manifest.postId === chain.song2.postId),
        "both Song 1 and Song 2 must be visible on /api/feed",
      );

      // Song 1 was published before this boot with no alignment. Maintenance
      // times it without anybody signing for it.
      const timedBy = Date.now() + 90_000;
      let timed: Response;
      for (;;) {
        timed = await rt.call(`/api/public/posts/${chain.song1.postId}/karaoke`);
        if (timed.status === 200 || Date.now() > timedBy) break;
        await new Promise((r) => setTimeout(r, 1_000));
      }
      assert.equal(timed.status, 200, await timed.clone().text());
      assert.deepEqual(alignedLyrics, [chain.song1.lyricsManifest.sourceText]);

      // A host who signs for it as well is shown the same alignment.
      const alignReq: AlignmentRequest = {
        schema: "pirate.song-alignment-request/1",
        communityId: chain.communityId,
        postId: chain.song1.postId,
        lyricsRevision: chain.song1.lyricsManifest.revision,
        lyricsSha256: chain.song1.lyricsPin.sha256,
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

      // Case: Account E completes a full Study session on Song 1 BEFORE opensAt
      // (must earn 0 shares because it falls outside [opensAt, cutoffAt)).
      const lessonE = await runStudySession(
        accountE,
        chain.song1.postId,
        "study-req-before-window-e",
      );
      assert.equal(lessonE.status, "completed");

      // Eligibility uses the signed completion time. Stage three attempts per
      // lesson serially because the speech fixture shares one transcript.
      const stagedA1 = await runStudySession(
        accountA, chain.song1.postId, "study-req-a-session-1",
        { maxSteps: 3, missFirstPassLine1: true },
      );
      const stagedD = await runStudySession(
        accountD, chain.song2.postId, "study-req-d-wrong-song", { maxSteps: 3 },
      );
      const stagedC = await runStudySession(
        accountC, chain.song1.postId, "study-req-c-session-1", { maxSteps: 3 },
      );
      for (const staged of [stagedA1, stagedD, stagedC]) {
        assert.equal(staged.status, "active");
        assert.ok(staged.current);
      }

      // Attach reward offer opening strictly after Account E finished.
      const offerId = "offer_study_installed_01";
      const opensAt = Date.now() + 2_000;
      const cutoffAt = opensAt + 60_000;
      const attachRes = await rt.call("/api/operator/rewards/offers", {
        method: "POST",
        headers: rewardHeaders(operator),
        body: JSON.stringify({
          offerId,
          drawingId: "1",
          songKey: chain.song1.songKey,
          opensAt,
          cutoffAt,
          purchaseHash: hashText("installed-study-rewards-purchase-1"),
          ticketIds: ["1"],
        }),
      });
      assert.equal(attachRes.status, 200, await attachRes.clone().text());
      const attachedOffer = (await attachRes.json()) as {
        resultSources: string[];
      };
      assert.deepEqual(attachedOffer.resultSources, [
        rewardProfileConfig.resultSourceHash,
        expectedStudySourceHash,
      ]);

      // Wait strictly into [opensAt, cutoffAt) so Unix-second completedAt >= opensAt.
      if (Date.now() < opensAt + 1_100) {
        await new Promise((r) => setTimeout(r, opensAt + 1_100 - Date.now()));
      }

      // Case: Account A completes Study #1 on Song 1 (with line-1 first-pass miss +
      // retry mastery) AND completes Study #2 on Song 1 -> must earn 1 share total.
      const lessonA1 = await advanceStudySession(accountA, stagedA1, { missFirstPassLine1: true });
      assert.equal(lessonA1.status, "completed");
      assert.equal(lessonA1.progress.firstPassGraded, 4);
      assert.equal(lessonA1.progress.firstPassCorrect, 3);
      const lessonA2 = await runStudySession(
        accountA,
        chain.song1.postId,
        "study-req-a-session-2",
      );
      assert.equal(lessonA2.status, "completed");

      // Case: Account B leaves 2 of 4 exercises unattempted -> must earn 0 shares.
      const lessonB = await runStudySession(
        accountB,
        chain.song1.postId,
        "study-req-b-incomplete",
        { maxSteps: 2 },
      );
      assert.equal(lessonB.status, "active");

      // Case: Account D completes a full Study session on Song 2 (wrong song) -> 0 shares.
      const lessonD = await advanceStudySession(accountD, stagedD);
      assert.equal(lessonD.status, "completed");

      // Case: Account C completes BOTH a Study session AND a real fake-mic Karaoke
      // take on Song 1 inside [opensAt, cutoffAt) -> must earn 1 share total.
      const lessonC = await advanceStudySession(accountC, stagedC);
      assert.equal(lessonC.status, "completed");

      const ticketRes = await rt.call("/api/karaoke/tickets", {
        method: "POST",
        headers: {
          ...studyHeaders(accountC),
          "content-type": "application/json",
        },
        body: JSON.stringify({ postId: chain.song1.postId }),
      });
      assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
      const ticketData = (await ticketRes.json()) as {
        ticket: { body: { ticketId: Hex } };
        proof: Hex;
      };
      const attemptSocket = await openHttpsKaraokeSocket(
        httpsPort,
        ORIGIN,
        tls.certPem,
        ticketData.ticket.body.ticketId,
        ticketData.proof,
      );
      cleanups.push(() => {
        if (attemptSocket.ws.readyState !== attemptSocket.ws.CLOSED)
          attemptSocket.ws.terminate();
      });
      const attemptStart = attemptSocket.ready.attemptStart as {
        body: { attemptId: Hex; startedAt: number };
      };
      assert.ok(attemptStart?.body?.attemptId);
      const lastLineEndMs = expectedKaraokeManifest.lines.at(-1)!.endMs;
      let seq = 0;
      for (let ms = 0; ms <= lastLineEndMs + 400; ms += 100) {
        seq += 1;
        attemptSocket.ws.send(
          Buffer.from(
            encodeKaraokeBinaryFrame({
              protocolVersion: 1,
              sessionId: ticketData.ticket.body.ticketId,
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

      let karaokeResult: Signed<KaraokeResultBody> | undefined;
      let karaokeFinished = false;
      const karaokeDeadline = Date.now() + 30_000;
      while (Date.now() < karaokeDeadline) {
        const readRes = await rt.call(
          `/api/karaoke/attempt?postId=${chain.song1.postId}`,
          {
            headers: {
              cookie: accountC.cookie,
              "x-study-account": accountC.wallet,
            },
          },
        );
        assert.equal(readRes.status, 200, await readRes.clone().text());
        const view = (await readRes.json()) as {
          state: string;
          result?: Signed<KaraokeResultBody>;
        };
        if (view.state === "finished" && view.result) {
          assert.ok(
            view.result.body.lines.some((l) => l.status === "assessed"),
            `expected assessed Karaoke line: ${JSON.stringify(view.result.body.lines)}`,
          );
          karaokeResult = view.result;
          karaokeFinished = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      assert.equal(karaokeFinished, true, "Account C Karaoke take did not finish");
      assert.ok(speechWsHits >= 1);
      // Both handshakes share the existing take deadline. Never force a successful close.
      const remaining = karaokeDeadline - Date.now();
      assert(remaining > 0, "karaoke_socket_drain_deadline");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("karaoke_socket_drain_deadline")), remaining);
        });
        const code = await Promise.race([attemptSocket.close(), deadline]);
        assert.equal(code, 1000, "karaoke_ws_unclean_close");
        await Promise.race([externalFixtures.drainSpeech(), deadline]);
      } finally {
        clearTimeout(timer);
      }
      assert.equal(externalFixtures.speechConnections(), 0, "speech_ws_still_open");

      // Verify public readback routes never serve studyV5RewardResult: rows or
      // operator signatures from karaoke_state.
      const pubKaraokeRes = await rt.call("/api/public/karaoke/results");
      assert.equal(pubKaraokeRes.status, 200);
      const pubKaraoke = (await pubKaraokeRes.json()) as PublicKaraokeResultsPage;
      assert.equal(pubKaraoke.items.length, 1);
      assert.equal(pubKaraoke.items[0]!.wallet, accountC.wallet);

      const pubStudyRes = await rt.call("/api/public/study/results");
      assert.equal(pubStudyRes.status, 200);
      const pubStudyText = await pubStudyRes.text();
      assert.equal(pubStudyText.includes(STUDY_V5_RESULT_SIGNING_KIND), false);
      assert.equal(pubStudyText.includes(STUDY_V5_REWARD_RESULT_PREFIX), false);
      const pubStudy = JSON.parse(pubStudyText) as PublicStudyResultsPage;
      assert.equal(
        pubStudy.items.some((i) => i.wallet === accountF.wallet || i.wallet === accountG.wallet),
        false,
      );

      // Stop Boot 2 cleanly, inspect persisted studyV5RewardResult: rows for
      // privacy (no transcripts or audio), and inject forged + unsigned rows
      // for Accounts F and G into the real D1 database.
      await rt.close();
      disposed = true;

      const persistedStudyRows = await readSqliteAll<{
        key: string;
        value: string;
      }>(
        databaseRoot,
        "SELECT key, value FROM karaoke_state WHERE key >= ? AND key < ? ORDER BY key ASC",
        [
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        ],
      );
      // 5 completed Study sessions: E (1), A (2), D (1), C (1); zero for B (incomplete).
      assert.equal(persistedStudyRows.length, 5);
      for (const row of persistedStudyRows) {
        assert.equal(
          JSON.parse(row.value).result.body.graderRevision,
          "script_aware_token_phonetic_v5",
        );
        assert.ok(row.key.startsWith(STUDY_V5_REWARD_RESULT_PREFIX));
        assert.ok(!row.key.includes(accountB.wallet));
        const lower = row.value.toLowerCase();
        assert.equal(lower.includes("transcript"), false);
        assert.equal(lower.includes("bright lantern"), false);
        assert.equal(lower.includes("silver clouds"), false);
        assert.equal(lower.includes("unrelated wrong"), false);
      }

      // The deduplicated roster alone cannot prove that both C results and
      // both A sessions counted, or that D was excluded for the wrong song.
      function checkCompletion(label: string, seconds: number, beforeOpen = false) {
        const ms = seconds * 1000;
        assert.ok(Number.isSafeInteger(seconds) && Number.isSafeInteger(ms), `${label} invalid time`);
        assert.ok(
          beforeOpen ? ms < opensAt : ms >= opensAt && ms < cutoffAt,
          `${label} expected ${beforeOpen ? "before opening" : "in window"}, ` +
            `${ms - opensAt} ms from open, ${ms - cutoffAt} ms from cutoff`,
        );
      }
      assert.ok(lessonA1.lessonId !== lessonA2.lessonId, "expected distinct A sessions");
      for (const [label, lesson, user, song] of [
        ["A1", lessonA1, accountA, chain.song1],
        ["A2", lessonA2, accountA, chain.song1],
        ["C", lessonC, accountC, chain.song1],
        ["D", lessonD, accountD, chain.song2],
        ["E", lessonE, accountE, chain.song1],
      ] as const) {
        const key = studyV5RewardResultKey(user.wallet, song.postId, lesson.lessonId);
        const row = persistedStudyRows.find(item => item.key === key);
        assert.ok(row, `${label} missing signed Study result`);
        const { result } = JSON.parse(row.value) as { result: Signed<StudyPrivateV5ResultBody> };
        const body = await verify(
          result, STUDY_V5_RESULT_SIGNING_KIND, operatorSignerAccount.address, CHAIN_ID,
        );
        assert.ok(
          body.lessonId === lesson.lessonId && body.accountId === user.accountId &&
            body.learner.toLowerCase() === user.wallet && body.songKey === song.songKey.toLowerCase(),
          `${label} Study binding mismatch`,
        );
        checkCompletion(`${label} Study`, body.completedAt, label === "E");
      }
      assert.ok(karaokeResult, "C missing signed Karaoke result");
      const karaokeBody = await verify(karaokeResult, "result", operatorSignerAccount.address, CHAIN_ID);
      assert.ok(
        karaokeBody.ticketId === ticketData.ticket.body.ticketId &&
          karaokeBody.participant.toLowerCase() === accountC.wallet &&
          karaokeBody.songHash.toLowerCase() === chain.song1.songKey.toLowerCase(),
        "C Karaoke binding mismatch",
      );
      checkCompletion("C Karaoke", karaokeBody.endedAt);

      const inWindowSec = Math.floor((opensAt + 5_000) / 1000);
      const fourCorrect = [
        { sourceOrdinal: 1, status: "correct" as const },
        { sourceOrdinal: 2, status: "correct" as const },
        { sourceOrdinal: 3, status: "correct" as const },
        { sourceOrdinal: 4, status: "correct" as const },
      ];
      const packedOutcomes = packStudyOutcomes(fourCorrect).toLowerCase() as Hex;
      const exercisesHash = studyExercisesHash([1, 2, 3, 4]).toLowerCase() as Hex;
      const makeResultBody = (
        user: SignedInUser,
        lessonId: string,
      ): StudyPrivateV5ResultBody => ({
        schema: STUDY_V5_RESULT_SCHEMA,
        version: 5,
        communityId: chain.communityId.toLowerCase() as Hex,
        postId: chain.song1.postId.toLowerCase() as Hex,
        songKey: chain.song1.songKey.toLowerCase() as Hex,
        lessonId,
        accountId: user.accountId,
        learner: user.wallet,
        profileHash: expectedStudyProfileHash.toLowerCase() as Hex,
        graderRevision: "script_aware_token_phonetic_v4",
        exercisesHash,
        outcomes: packedOutcomes,
        status: "completed",
        completedAt: inWindowSec,
      });

      const forgedLessonId = "lesson_forged_installed_01";
      const forgedSigned = await sign(
        STUDY_V5_RESULT_SIGNING_KIND,
        makeResultBody(accountF, forgedLessonId),
        generatePrivateKey(), // rogue signer key, NOT operatorSignerKey
        CHAIN_ID,
      );
      const unsignedLessonId = "lesson_unsigned_installed_02";
      const unsignedBody = makeResultBody(accountG, unsignedLessonId);
      await execWorkerdD1AndMediaSeed({
        workerdBin: workerdPath,
        releaseRoot,
        durableScope,
        databaseRoot,
        objectsRoot,
        tempDir: seedTmpDir,
        objects: [],
        sqlStatements: [
          {
            sql: "INSERT INTO karaoke_state(key, value) VALUES(?, ?)",
            params: [
              studyV5RewardResultKey(
                accountF.wallet,
                chain.song1.postId,
                forgedLessonId,
              ),
              JSON.stringify({
                postId: chain.song1.postId,
                lessonId: forgedLessonId,
                result: forgedSigned,
              }),
            ],
          },
          {
            sql: "INSERT INTO karaoke_state(key, value) VALUES(?, ?)",
            params: [
              studyV5RewardResultKey(
                accountG.wallet,
                chain.song1.postId,
                unsignedLessonId,
              ),
              JSON.stringify({
                postId: chain.song1.postId,
                lessonId: unsignedLessonId,
                result: {
                  kind: STUDY_V5_RESULT_SIGNING_KIND,
                  body: unsignedBody,
                },
              }),
            ],
          },
        ],
      });

      // Wait until wall clock passes real cutoff, then Boot 3 to close, settle,
      // fund, verify via Very, claim, and pay Study-only Account A.
      if (Date.now() < cutoffAt + 300) {
        await new Promise((r) => setTimeout(r, cutoffAt + 300 - Date.now()));
      }
      rt = await bootInstalledRuntime();
      disposed = false;

      const closeRes = await rt.call(
        `/api/operator/rewards/offers/${offerId}/close`,
        { method: "POST", headers: rewardHeaders(operator), body: "{}" },
      );
      assert.equal(closeRes.status, 200, await closeRes.clone().text());
      const closedOffer = (await closeRes.json()) as {
        state: string;
        entries: Array<{ accountId: string; wallet: string }>;
      };
      assert.equal(closedOffer.state, "closed");
      assert.deepEqual(
        closedOffer.entries.map((e) => e.accountId).sort(),
        [accountA.accountId, accountC.accountId].sort(),
        "only Study-only Account A (1 share) and Study+Karaoke Account C (1 share) must qualify",
      );

      const settleRes = await rt.call(
        `/api/operator/rewards/offers/${offerId}/settle`,
        { method: "POST", headers: rewardHeaders(operator), body: "{}" },
      );
      assert.equal(settleRes.status, 200, await settleRes.clone().text());
      const settledOffer = (await settleRes.json()) as {
        state: string;
        payoutAtomic: string;
        remainderAtomic: string;
      };
      assert.equal(settledOffer.state, "settled");
      assert.equal(settledOffer.payoutAtomic, "10000000");
      assert.equal(settledOffer.remainderAtomic, "0");

      // Record simulated cross-chain conversion funding for Account A's $5.00 share.
      const convTxHash = hashText("installed-study-conversion-tx-1") as Hex;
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
      const fundRes = await rt.call("/api/operator/rewards/funding", {
        method: "POST",
        headers: rewardHeaders(operator),
        body: JSON.stringify({
          id: "conv_study_installed_01",
          kind: "conversion",
          hash: convTxHash,
          logIndex: 0,
          sourceUsdcAtomic: "5050000",
          sourceTransactionHash: hashText("installed-study-base-usdc-1"),
          feeUsdcAtomic: "50000",
        }),
      });
      assert.equal(fundRes.status, 200, await fundRes.clone().text());

      // Study-only Account A (zero Karaoke takes!) completes Very palm verification,
      // claims their $5.00 share, and receives confirmed simulated payout.
      const creditsRes = await rt.call("/api/rewards/credits", {
        headers: { cookie: accountA.cookie },
      });
      assert.equal(creditsRes.status, 200);
      const credits = (await creditsRes.json()) as { items: RewardCredit[] };
      assert.equal(credits.items.length, 1);
      assert.equal(credits.items[0]!.amount_atomic, "5000000");

      const intentRes = await rt.call("/api/rewards/claim-verification-intents", {
        method: "POST",
        headers: rewardHeaders(accountA),
        body: "{}",
      });
      assert.equal(intentRes.status, 200, await intentRes.clone().text());
      const intent = (await intentRes.json()) as {
        intent_id: string;
        launch_url: string;
      };
      rewardsExternal.completeVerySession(intent.launch_url, "9010001");
      const completeRes = await rt.call(
        `/api/rewards/verification-intents/${intent.intent_id}/complete`,
        { method: "POST", headers: rewardHeaders(accountA), body: "{}" },
      );
      assert.equal(completeRes.status, 200, await completeRes.clone().text());
      assert.equal(
        ((await completeRes.json()) as { state: string }).state,
        "verified",
      );

      const claimRes = await rt.call(
        `/api/rewards/credits/${credits.items[0]!.credit_id}/claim`,
        { method: "POST", headers: rewardHeaders(accountA), body: "{}" },
      );
      assert.equal(claimRes.status, 200, await claimRes.clone().text());
      assert.equal(
        ((await claimRes.json()) as { outcome: string }).outcome,
        "accepted",
      );

      const payPrepRes = await rt.call("/api/operator/rewards/payments", {
        method: "POST",
        headers: rewardHeaders(operator),
        body: JSON.stringify({
          id: "pay_study_installed_a",
          accountId: accountA.accountId,
        }),
      });
      assert.equal(payPrepRes.status, 200, await payPrepRes.clone().text());
      const payment = (await payPrepRes.json()) as RewardPayment;
      assert.equal(payment.amountAtomic, "5000000");

      assert.equal(
        (
          await rt.call(`/api/operator/rewards/payments/${payment.paymentId}/dispatch`, {
            method: "POST",
            headers: rewardHeaders(operator),
            body: JSON.stringify({ action: "pay", attemptId: "att_study_1" }),
          })
        ).status,
        200,
      );
      const payTxHash = hashText("installed-study-payout-tx-1") as Hex;
      rewardsExternal.recordGuardedPayout({
        txHash: payTxHash,
        blockNumber: 101n,
        nonce: BigInt(payment.guardNonce),
        recipient: accountA.wallet,
        amountAtomic: 5_000_000n,
      });
      assert.equal(
        (
          await rt.call(
            `/api/operator/rewards/payments/${payment.paymentId}/transaction`,
            {
              method: "POST",
              headers: rewardHeaders(operator),
              body: JSON.stringify({ attemptId: "att_study_1", hash: payTxHash }),
            },
          )
        ).status,
        200,
      );
      const reconcileRes = await rt.call(
        `/api/operator/rewards/payments/${payment.paymentId}/reconcile`,
        { method: "POST", headers: rewardHeaders(operator), body: "{}" },
      );
      assert.equal(reconcileRes.status, 200, await reconcileRes.clone().text());
      assert.equal(
        ((await reconcileRes.json()) as RewardPayment).state,
        "confirmed",
      );

      // Restart full-launch.mjs (Boot 4) and verify durable Wallet + Study readback.
      await rt.close();
      disposed = true;
      rt = await bootInstalledRuntime();
      disposed = false;

      const walletRes = await rt.call("/api/rewards/wallet", {
        headers: { cookie: accountA.cookie },
      });
      assert.equal(walletRes.status, 200, await walletRes.clone().text());
      const walletView = (await walletRes.json()) as RewardWalletView;
      assert.equal(walletView.address, accountA.wallet);
      assert.ok(
        walletView.drawings.some(
          (d) =>
            d.offerId === offerId &&
            d.state === "settled" &&
            d.qualified === true,
        ),
        `expected settled qualified drawing for Study-only Account A: ${JSON.stringify(walletView)}`,
      );
      const creditsAfterRestartRes = await rt.call("/api/rewards/credits", {
        headers: { cookie: accountA.cookie },
      });
      assert.equal(creditsAfterRestartRes.status, 200);
      const creditsAfterRestart = (await creditsAfterRestartRes.json()) as {
        items: RewardCredit[];
      };
      assert.equal(creditsAfterRestart.items.length, 1);
      assert.equal(creditsAfterRestart.items[0]!.claim.status, "accepted");
      assert.equal(creditsAfterRestart.items[0]!.claim.payout_status, "confirmed");
      assert.equal(creditsAfterRestart.items[0]!.paid_atomic, "5000000");
      assert.equal(creditsAfterRestart.items[0]!.amount_atomic, "5000000");

      const studyReadbackRes = await rt.call(
        `/api/study/lessons/${lessonA1.lessonId}`,
        {
          headers: {
            cookie: accountA.cookie,
            "x-study-account": accountA.wallet,
          },
        },
      );
      assert.equal(
        studyReadbackRes.status,
        200,
        await studyReadbackRes.clone().text(),
      );
      const readbackLesson = (await studyReadbackRes.json()) as StudyLesson;
      assert.equal(readbackLesson.status, "completed");

      // No later boot, and no tick in any of them, aligned it again.
      assert.deepEqual(alignedLyrics, [chain.song1.lyricsManifest.sourceText]);

      await rt.close();
      disposed = true;
    } finally {
      for (const fn of cleanups.reverse()) {
        await Promise.resolve(fn()).catch(() => {});
      }
    }
  },
);
