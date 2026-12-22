// Reusable packaged Linux Web2 rev-2 fixture for mounted first-song publication,
// automatic Karaoke alignment, Study private-v5, internal Karaoke, Dance
// private-v2 on the production host FFmpeg Unix socket, and cold restart.
// Rewards and Telegram remain disabled. No manual D1 or R2 song seeding occurs.
import assert from "node:assert/strict";
import { acceptedSends, mineAfterInclusion } from "./anvil-confirmation.ts";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import {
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
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type LocalAccount,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  deployStagingController,
  sendStagingBatch,
} from "../../harness/staging-controller.ts";
import { accounts, keys } from "../../harness/runtime.ts";
import {
  CANONICAL_CREATE2_FACTORY,
  CANONICAL_CREATE2_FACTORY_RUNTIME,
  deployCommunityActivation,
  generatePreassignedCommunityKey,
} from "../../harness/megaeth/deploy-community-activation.ts";
import { buildCompleteLinuxArtifacts } from "../../harness/linux-full-target/build-complete-artifacts.ts";
import { communityMigrations } from "../../harness/package-migrations.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
  SimulatedScribeStream,
  type SimulatedAlignment,
  type SimulatedStream,
} from "../../harness/karaoke-elevenlabs-simulator.ts";
import {
  acquireOperation,
  hash as sha256Hex,
  processIdentity,
} from "../../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  signRecord,
  type TrustAnchor,
} from "../../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../../deploy/linux/managed-key-channel.ts";
import { openInstalledCommunityStorage } from "../../deploy/linux/community-release-bootstrap.ts";
import {
  openCommunitySpeechVault,
  openInstalledCommunitySpeech,
} from "../../deploy/linux/community-speech-bootstrap.ts";
import {
  openInstalledCommunityDanceRenderer,
  type SupervisedDanceRenderer,
} from "../../deploy/linux/community-dance-renderer-bootstrap.ts";
import {
  PINNED_FFMPEG_MAJOR,
  PINNED_FFMPEG_MINOR,
  REQUIRED_FFMPEG_ENCODERS,
} from "../../deploy/linux/community-dance-renderer-service.ts";
import { fetchCommunityDanceRendererSocket } from "../../deploy/linux/community-dance-renderer-socket.ts";
import { communityDanceRendererSocket } from "../../deploy/linux/community-release-path.ts";
import {
  web2PrivatePracticeMigrations,
  type Web2PrivatePracticePolicySelection,
} from "../../deploy/linux/web2-private-practice-release.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingInputs,
  type Web2RuntimeBindingPolicy,
} from "../../deploy/linux/web2-runtime-binding.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import type { Web2SchemaPlan } from "../../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import type { Web2PublishingAttachment } from "../../deploy/linux/web2-operator-inputs.ts";
import {
  canonical,
  hashJson,
  hashText,
} from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import { web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "../../packages/community/web2-private-practice-activation.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import { digest } from "../../packages/protocol/index.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import { danceCommand, type DanceDomain } from "../../packages/dance-chain/v2/wire.ts";
import { parseWeb2Configuration } from "../../packages/community/web2-config-manifest.ts";
import { canonicalPath, signCanonicalRequest, verifyCanonicalResponse } from "../../packages/recognition/canonical-protocol.ts";
import { originalOperationId } from "../../packages/recognition/intent.ts";
import { signReservation } from "../../packages/recognition/reservation-receipt.ts";
import type { DancePrivatePolicyV2 } from "../../services/dance-private-catalogue.ts";
import { ensureRfc1918Peer } from "./rfc1918-peer.ts";
import {
  attachDancePublishing,
  provisionDanceStorage,
} from "./linux-web2-dance-publishing.ts";
import {
  generateSelfSignedTls,
  releaseSafeTempRoot,
  reserveDistinctLoopbackPorts,
  restoreWritable,
} from "./web2-upgrade-installation.ts";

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

const execFileAsync = promisify(execFile);
const rootPath = (rel: string) =>
  fileURLToPath(new URL(`../../${rel}`, import.meta.url));

export const MOUNTED_CHAIN_ID = 6343 as const;
export const MOUNTED_ORIGIN = "https://community.mounted-three.example";
export const MOUNTED_SONG_TITLE = "Mounted Three Activity Song";
export const MOUNTED_SONG_LYRICS = [
  "Hello world from our mounted song",
  "Sing every word across the dawn",
  "Dance on the beat until the end",
  "Carry the rhythm home again",
].join("\n");

// Disposable local-Anvil-only accounts reused from harness/runtime.ts.
export const adminAccount = accounts[0]!;
const eoaController = accounts[1]!;
export { eoaController as controllerAccount };
export const publisherAccount = accounts[2]!;
export const registrarAccount = accounts[3]!;
export const learnerAccount = accounts[4]!;
export const outsiderAccount = accounts[5]!;
const operatorSignerAccount = accounts[6]!;
const communityKaraokeSignerAccount = accounts[7]!;

const publisherSigningMaterial = keys[2]!;
const operatorSigningMaterial = keys[6]!;
const karaokeSigningMaterial = keys[7]!;

const web2ChainDef = {
  id: MOUNTED_CHAIN_ID,
  name: "local-web2-mounted-three-activity",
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

export interface SignedInUser {
  account: Pick<LocalAccount, "address" | "signMessage">;
  wallet: Address;
  accountId: string;
  authorId: string;
  cookie: string;
  csrf: string;
}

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
      String(MOUNTED_CHAIN_ID),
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
      if (id === MOUNTED_CHAIN_ID) break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.equal(await client.getChainId(), MOUNTED_CHAIN_ID, "anvil did not start");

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

  for (const acct of [
    adminAccount,
    eoaController,
    publisherAccount,
    registrarAccount,
    learnerAccount,
    outsiderAccount,
  ]) {
    await rpc("anvil_setBalance", [acct.address, "0x56bc75e2d63100000"]);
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

export async function startSafeMappingRpcProxy(
  anvilRpcUrl: string,
  mineConfirmation: (hashes: string[]) => Promise<void>,
) {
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
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      const sentTx = calls.some((c) => c.method === "eth_sendRawTransaction");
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
      if (sentTx && upstream.ok) {
        const accepted = acceptedSends(calls, reply.toString("utf8"));
        if (accepted.length) {
          try {
            await mineConfirmation(accepted);
          } catch (error) {
            const message = error instanceof Error ? error.message : "";
            console.error(/^fixture_(receipt_invalid|successor_missing|transaction_hash_invalid)$/.test(message)
              ? message : "fixture_confirmation_failed");
            throw error;
          }
        }
      }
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
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

export async function callHttpsListener(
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
    req.setTimeout(60_000, () =>
      req.destroy(new Error("https_listener_timeout")),
    );
    req.once("error", reject);
    if (body) req.end(body);
    else req.end();
  });
}

export async function openHttpsKaraokeSocket(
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

async function generateMediaFixtures(dir: string) {
  const songPath = join(dir, "mounted-song-48k.mp3");
  const videoPath = join(dir, "dance-capture-7s.mp4");
  await Promise.all([
    execFileAsync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=660:sample_rate=48000:duration=30",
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
        songPath,
      ],
      { timeout: 30_000, maxBuffer: 256 * 1024 },
    ),
    execFileAsync(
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
    ),
  ]);
  const [songBytes, videoBytes] = await Promise.all([
    readFile(songPath).then((b) => new Uint8Array(b)),
    readFile(videoPath).then((b) => new Uint8Array(b)),
  ]);
  return { songBytes, videoBytes };
}

// Keep Anvil's default wallet tip below the local chain's small fee cap.
export function lowFeeActivationWallet(
  adminWallet: WalletClient,
  priorityFee: bigint,
): WalletClient {
  return {
    ...adminWallet,
    sendTransaction: (args) => {
      const account = args.account ?? adminWallet.account;
      const chain = args.chain ?? adminWallet.chain;
      assert.ok(account && chain);
      assert.equal(chain.id, MOUNTED_CHAIN_ID);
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
        maxPriorityFeePerGas: args.maxPriorityFeePerGas ?? priorityFee,
      });
    },
  };
}

export function mountedRecognition(
  databaseRoot: string, recognitionPin: { namespace: Hex; sha256: Hex },
  expectedCommunityId: Hex, operatorSignerAccount: Parameters<typeof signReservation>[0],
  host: {
    configuration: () => unknown;
    call: (path: string, init: RequestInit) => Promise<Response>;
  },
) {
  const recognitionStates = new Map<
    string,
    {
      state: "ready" | "committing" | "committed";
      recordingId: string;
      postingSha256: string | null;
      publicationSha256: string | null;
    }
  >();

  const handleRecognition = async (
    pathname: string,
    rawBody: Buffer,
  ): Promise<Response> => {
    const wire = JSON.parse(rawBody.toString("utf8")) as {
      authorization: {
        namespace: string;
        profileSha256: string;
        action: string;
        communityId: string;
        configurationRevision: number;
      };
      body: { jobId: string; posting?: unknown };
    };
    const jobId = wire.body.jobId;
    const obligation = await readSqliteRow<{
      intent_sha256: string;
      intent_json: string;
      reservation_id: string;
    }>(
      databaseRoot,
      "SELECT intent_sha256, intent_json, reservation_id FROM publication_catalog_obligations WHERE job_id=?",
      [jobId],
    );
    assert.ok(obligation, `missing catalog obligation for job ${jobId}`);
    const current = recognitionStates.get(jobId) ?? {
      state: "ready" as const,
      recordingId: hashText(`mounted-recording:${jobId}`),
      postingSha256: null,
      publicationSha256: null,
    };
    let purpose:
      | "accepted_intent"
      | "posting_bound"
      | "publication_promoted" = "accepted_intent";
    if (pathname === "/v1/reservations") {
      // Exercise the installed host's actual charge authorization before the
      // simulated service signs readiness. Replays share one lookup identity.
      const config = parseWeb2Configuration(host.configuration());
      const source = JSON.parse(obligation.intent_json);
      assert.equal(hashJson(source), obligation.intent_sha256);
      const authorization = await signCanonicalRequest(operatorSignerAccount, config, "authorize", {
        source, operationId: originalOperationId(obligation.reservation_id),
      });
      const response = await host.call(canonicalPath, {
        method: "POST", headers: { "content-type": "application/json" }, body: canonical(authorization),
      });
      assert.equal(response.status, 200, "the host must authorize the simulated lookup");
      const bytes = new Uint8Array(await response.arrayBuffer());
      await verifyCanonicalResponse(JSON.parse(response.headers.get("x-pirate-canonical-receipt") ?? "null"),
        authorization, config, bytes);
      assert.equal(JSON.parse(new TextDecoder().decode(bytes)).authorized, true);
      recognitionStates.set(jobId, current);
    } else if (pathname === "/v1/reservations/bind") {
      current.state = "committing";
      current.postingSha256 = hashJson(wire.body.posting);
      recognitionStates.set(jobId, current);
      purpose = "posting_bound";
    } else if (pathname === "/v1/reservations/commit") {
      current.state = "committed";
      current.postingSha256 = hashJson(wire.body.posting);
      current.publicationSha256 = hashText(`mounted-publication:${jobId}`);
      recognitionStates.set(jobId, current);
      purpose = "publication_promoted";
    } else if (pathname === "/v1/reservations/status") {
      purpose = "accepted_intent";
    } else {
      return new Response("not_found", { status: 404 });
    }
    const issuedAt = Math.floor(Date.now() / 1000);
    const receipt = await signReservation(operatorSignerAccount, {
      schema: "pirate.recognition-reservation-receipt/1",
      purpose,
      namespace: recognitionPin.namespace,
      profileSha256: recognitionPin.sha256,
      communityId: expectedCommunityId,
      configurationRevision: wire.authorization.configurationRevision,
      requestSha256: hashJson(wire),
      intentSha256: obligation.intent_sha256,
      reservationId: obligation.reservation_id,
      recordingId: current.recordingId,
      state: current.state,
      recordingState: "ready",
      postingSha256: current.postingSha256,
      publicationSha256: current.publicationSha256,
      issuedAt,
      expiresAt: issuedAt + 60,
    });
    return Response.json({ receipt });
  };
  return handleRecognition;
}

async function startLocalExternalFixtures(options: {
  peer: string;
  rpcUpstreamUrl: string;
  ipfsDocs: Map<string, Uint8Array>;
  issuedSpeechCodes: Set<string>;
  getKaraokeStream: () => SimulatedStream;
  getManagedHealth: () => Record<string, unknown>;
  handleRecognition: (pathname: string, body: Buffer) => Promise<Response>;
  onSpeechWsHit?: () => void;
}) {
  const wss = new WebSocketServer({ noServer: true });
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

      if (reqUrl.pathname.startsWith("/fixture/recognition")) {
        const subPath =
          reqUrl.pathname.slice("/fixture/recognition".length) || "/";
        const reply = await options.handleRecognition(subPath, body);
        const replyBytes = Buffer.from(await reply.arrayBuffer());
        res.writeHead(reply.status, {
          "content-type":
            reply.headers.get("content-type") ?? "application/json",
          "content-length": String(replyBytes.byteLength),
        });
        res.end(replyBytes);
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
    const queryCode = reqUrl.searchParams.get("token");
    if (!queryCode || !options.issuedSpeechCodes.delete(queryCode)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    options.onSpeechWsHit?.();
    wss.handleUpgrade(req, socket, head, (ws: WsSocketLike) => {
      const script = options.getKaraokeStream();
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
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    peer: options.peer,
    port: addr.port,
    routes: [
      {
        origin: "https://rpc.test",
        upstream: `http://${options.peer}:${addr.port}/fixture/rpc`,
      },
      {
        origin: "https://ipfs.test",
        upstream: `http://${options.peer}:${addr.port}/fixture/ipfs`,
      },
      {
        origin: "https://managed.local.test",
        upstream: `http://${options.peer}:${addr.port}/fixture/managed`,
      },
      {
        origin: "https://recognition.test",
        upstream: `http://${options.peer}:${addr.port}/fixture/recognition`,
      },
      {
        origin: "https://speech.test",
        upstream: `http://${options.peer}:${addr.port}/fixture/speech`,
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

export interface MountedCommunityOptions {
  controller?: "eoa" | "staging";
  installWebAssets?: (directory: string) => Promise<void>;
}

export async function startMountedThreeActivityCommunity(
  options: MountedCommunityOptions = {},
) {
  const cleanups: Array<() => Promise<void> | void> = [];
  const disposeAll = async () => {
    for (const fn of cleanups.reverse()) {
      await Promise.resolve(fn()).catch(() => {});
    }
  };

  try {
    const tempRoot = await releaseSafeTempRoot();
    const sandbox = await mkdtemp(join(tempRoot, "pw2-mounted3-"));
    await chmod(sandbox, 0o700);
    cleanups.push(async () => {
      await restoreWritable(sandbox);
      await rm(sandbox, { recursive: true, force: true });
    });

    const [anvilPort, httpsPort, ingressHttpPort, ingressHttpsPort] =
      await reserveDistinctLoopbackPorts(4);

    const mediaDir = join(sandbox, "media");
    await mkdir(mediaDir, { mode: 0o700 });
    const { songBytes, videoBytes } = await generateMediaFixtures(mediaDir);

    const anvil = await startLocalAnvil(anvilPort);
    cleanups.push(() => anvil.stop());
    const rpcProxy = await startSafeMappingRpcProxy(anvil.rpcUrl, (hashes) =>
      mineAfterInclusion(hashes, anvil.rpc, {}, []),
    );
    cleanups.push(() => rpcProxy.close());

    const adminWallet = createWalletClient({
      account: adminAccount,
      chain: web2ChainDef,
      transport: http(anvil.rpcUrl),
    });
    const registrarWallet = createWalletClient({
      account: registrarAccount,
      chain: web2ChainDef,
      transport: http(anvil.rpcUrl),
    });

    const [dirArt, postsArt] = await Promise.all([
      loadArtifact("CommunityDirectoryV3"),
      loadArtifact("CommunityPostsV1"),
    ]);
    const deployContract = async (
      art: { abi: Abi; bytecode: { object: Hex } },
      args: unknown[],
    ) => {
      const txHash = await adminWallet.deployContract({
        maxPriorityFeePerGas: 1n,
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

    const directory = await deployContract(dirArt, [adminAccount.address]);
    const posts = await deployContract(postsArt, [directory.address]);
    const [dirCode, postsCode] = await Promise.all([
      anvil.client.getCode({ address: directory.address }),
      anvil.client.getCode({ address: posts.address }),
    ]);
    assert.ok(dirCode && postsCode);
    const dirCodeHashHex = keccak256(dirCode);
    assert.equal(dirCodeHashHex, directoryV3Build.runtimeCodeHash);
    const postsCodeHashHex = keccak256(postsCode);

    const blockNow = (await anvil.client.getBlock({ blockTag: "latest" }))
      .timestamp;
    const cfgRegTx = await adminWallet.writeContract({
      maxPriorityFeePerGas: 1n,
      address: directory.address,
      abi: dirArt.abi,
      functionName: "configureRegistrar",
      args: [registrarAccount.address, blockNow + 86_400n, 10n, 0n],
    });
    assert.equal(
      (await anvil.client.waitForTransactionReceipt({ hash: cfgRegTx })).status,
      "success",
    );

    await anvil.rpc("anvil_setCode", [
      CANONICAL_CREATE2_FACTORY,
      CANONICAL_CREATE2_FACTORY_RUNTIME,
    ]);

    const preassignedCommunityKey = generatePreassignedCommunityKey();
    const expectedCommunityId = directoryInstanceId(
      MOUNTED_CHAIN_ID,
      preassignedCommunityKey,
    );
    const canonicalSourceRoot = await realpath(rootPath("."));
    const activationWallet = lowFeeActivationWallet(adminWallet, 1n);
    const deployed = await deployCommunityActivation({
      rpcUrl: anvil.rpcUrl,
      directory: directory.address,
      posts: posts.address,
      communityKey: preassignedCommunityKey,
      saltVersion: 1,
      dryRun: false,
      privateKey: keys[0]!,
      rootDir: canonicalSourceRoot,
      client: anvil.client,
      walletClient: activationWallet,
    });
    assert.equal(deployed.communityId, expectedCommunityId);
    assert.ok(deployed.source, "deployed receipt must include Dance source");

    const ipfsDocs = new Map<string, Uint8Array>();
    const pinJson = async (value: unknown) => {
      const bytes = new TextEncoder().encode(canonical(value));
      const pin = await preparePin(bytes, "application/json");
      const cid = pin.uri.slice("ipfs://".length);
      ipfsDocs.set(cid, bytes);
      return { ...pin, bytes, cid };
    };

    const recognitionBody = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: hashText("web2-mounted-three-activity-recognition-ns"),
      origin: "https://recognition.test",
      signer: operatorSignerAccount.address.toLowerCase(),
      providerBindingSha256: hashText("web2-mounted-three-activity-provider"),
    };
    const recognitionPin = {
      ...recognitionBody,
      sha256: hashJson(recognitionBody),
    };

    const installationId = hashText("mounted-three-activity-installation-1");
    const directoryProfileDoc = web2ProfileDocument({
      schema: "pirate.web2-directory/3",
      chainId: MOUNTED_CHAIN_ID,
      directory: directory.address,
      directoryCodeHash: dirCodeHashHex,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "aef30d0cbcdd8f10dd884ffa988292561c7e8267",
      deploymentBlock: directory.block,
      communityKey: preassignedCommunityKey,
      communityId: expectedCommunityId,
      installationId,
    });
    const directoryProfile = parseWeb2ProfileDocument(directoryProfileDoc);
    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin: MOUNTED_ORIGIN,
      name: "Mounted Three Activity Community",
      planId: hashText("mounted-three-activity-plan-1").slice(2),
      postingPeriod: "2026-12",
      rpcUrl: "https://rpc.test",
      ipfsGateways: ["https://ipfs.test"],
      managedOrigin: "https://managed.local.test",
      directoryProfile: directoryProfileDoc,
      posts: {
        address: posts.address,
        runtimeCodeHash: postsCodeHashHex,
        deploymentBlock: posts.block.toString(),
      },
      freshness: { maxSafeBlockAgeSeconds: "600" },
    };

    // Only the loopback sponsor pays for deployment and activation. The fresh
    // owner key signs for the contract and never receives a chain balance.
    const stagingOwner =
      options.controller === "staging"
        ? privateKeyToAccount(generatePrivateKey())
        : undefined;
    let controllerAccount: LocalAccount = eoaController;
    if (stagingOwner) {
      const { buildStagingController } = await import(
        "../../harness/staging-controller-build.ts"
      );
      const deployedController = await deployStagingController({
        wallet: adminWallet,
        client: anvil.client,
        bytecode: buildStagingController(canonicalSourceRoot).controller.bytecode,
        key: stagingOwner,
      });
      controllerAccount = deployedController.account;
      assert.equal(
        await anvil.client.getBalance({ address: stagingOwner.address }),
        0n,
      );
    }
    const controllerAddress = controllerAccount.address.toLowerCase() as Address;
    const configBase = {
      schema: "pirate.community-config/4" as const,
      chainId: MOUNTED_CHAIN_ID,
      directory: directory.address,
      communityId: expectedCommunityId,
      communityKey: preassignedCommunityKey,
      installationId,
      controller: controllerAddress,
      publisher: publisherAccount.address.toLowerCase() as Address,
      postsContract: posts.address,
      operatorPayments: zeroAddress,
      publisherRevocations: [],
      app: { label: deployment.name, origin: MOUNTED_ORIGIN },
      feed: {
        endpoint: `${MOUNTED_ORIGIN}/api/feed`,
        signingKeyId: "publisher-key-mounted-1",
      },
      policies: {
        admission: {
          version: CATALOG_OWNER_POLICY_VERSION,
          sha256: CATALOG_OWNER_POLICY_HASH,
        },
        moderationSigner: adminAccount.address.toLowerCase() as Address,
        recognition: recognitionPin,
      },
    };
    const configRev1 = {
      ...configBase,
      configurationRevision: 1,
      learningRecords: zeroAddress,
    };
    const configRev1Pin = await pinJson(configRev1);
    const regPlan = prepareWeb2Registration(
      directoryProfile,
      configRev1,
      configRev1Pin.uri,
      registrarAccount.address.toLowerCase() as Address,
      1n,
    );
    const regTx = await registrarWallet.sendTransaction({
      maxPriorityFeePerGas: 1n,
      to: directory.address,
      data: regPlan.data,
      type: "eip1559",
    });
    const regReceipt = await anvil.client.waitForTransactionReceipt({
      hash: regTx,
    });
    assert.equal(regReceipt.status, "success");

    // Advance CommunityDirectoryV3 to rev 2 with learningRecords and configure
    // DanceVerdictsV2 owner epoch 1 (10-year window).
    const configRev2 = {
      ...configBase,
      configurationRevision: 2,
      learningRecords: deployed.learningRecords.address,
    };
    const configRev2Pin = await pinJson(configRev2);
    const rev2Data = encodeFunctionData({
      abi: dirArt.abi,
      functionName: "configureHostedCommunity",
      args: [
        expectedCommunityId,
        1n,
        {
          controller: controllerAddress,
          publisher: publisherAccount.address,
          operatorPayments: zeroAddress,
          learningRecords: deployed.learningRecords.address,
          sha256Digest: configRev2Pin.sha256,
          uri: configRev2Pin.uri,
        },
        hashText(MOUNTED_ORIGIN),
      ],
    });
    const latestBlock = await anvil.client.getBlock({ blockTag: "latest" });
    const ownerWindowStart = latestBlock.timestamp;
    const ownerWindowExpires =
      ownerWindowStart + BigInt(TEN_YEAR_OWNER_WINDOW_SECONDS);
    const danceDomain: DanceDomain = {
      chainId: BigInt(MOUNTED_CHAIN_ID),
      verifier: deployed.danceVerdicts.address,
      communityId: expectedCommunityId,
    };
    const cfgOwnerCmd = danceCommand(
      danceDomain,
      "configureOwner",
      controllerAddress,
      hashText("cmd-mounted-configure-owner-1"),
      {
        expectedOwnerEpoch: 0n,
        expectedConfigurationRevision: 2n,
        expectedController: controllerAddress,
        expectedPublisher: publisherAccount.address,
        expectedLearningRecords: deployed.learningRecords.address,
        ownerWallet: controllerAddress,
        validFromSeconds: ownerWindowStart,
        expiresAtSeconds: ownerWindowExpires,
      },
    );
    let rev2Receipt: TransactionReceipt;
    if (stagingOwner) {
      const batch = await sendStagingBatch({
        client: anvil.client,
        sponsor: adminWallet,
        key: stagingOwner,
        controller: controllerAddress,
        calls: [
          { target: directory.address, data: rev2Data },
          { target: deployed.danceVerdicts.address, data: cfgOwnerCmd.data },
        ],
        deadline: latestBlock.timestamp + 600n,
      });
      rev2Receipt = batch.receipt;
      assert.equal(batch.nonce, 0n);
      assert.equal(rev2Receipt.status, "success");
      assert.equal(
        rev2Receipt.from.toLowerCase(),
        adminAccount.address.toLowerCase(),
      );
      assert.equal(rev2Receipt.to?.toLowerCase(), controllerAddress);
      console.log(
        JSON.stringify({
          event: "mounted-staging-controller-activated",
          controller: controllerAddress,
          transactionHash: rev2Receipt.transactionHash,
        }),
      );
    } else {
      const controllerWallet = createWalletClient({
        account: eoaController,
        chain: web2ChainDef,
        transport: http(anvil.rpcUrl),
      });
      const rev2Tx = await controllerWallet.sendTransaction({
        maxPriorityFeePerGas: 1n,
        to: directory.address,
        data: rev2Data,
      });
      rev2Receipt = await anvil.client.waitForTransactionReceipt({ hash: rev2Tx });
      assert.equal(rev2Receipt.status, "success");
      const cfgOwnerTx = await controllerWallet.sendTransaction({
        maxPriorityFeePerGas: 1n,
        to: deployed.danceVerdicts.address,
        data: cfgOwnerCmd.data,
      });
      assert.equal(
        (await anvil.client.waitForTransactionReceipt({ hash: cfgOwnerTx })).status,
        "success",
      );
    }
    await anvil.rpc("evm_mine", []);

    // Prepare directories, keys, TLS certs, and operation lease before building
    // real packaged Linux Web2 artifacts via buildCompleteLinuxArtifacts.
    const releaseRoot = join(sandbox, "release");
    const rawOutputDir = join(sandbox, "raw");
    const stateBase = join(sandbox, "state");
    const planDir = join(sandbox, "plan");
    const runParent = process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
      ? process.env.PIRATE_TEST_RUN_PARENT
      : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
        ? process.env.XDG_RUNTIME_DIR
        : `/run/user/${process.getuid!()}`;
    const privateRuntimeDirectory = await mkdtemp(
      join(runParent, "pw2-mounted3-run-"),
    );
    await chmod(privateRuntimeDirectory, 0o700);
    cleanups.push(() =>
      rm(privateRuntimeDirectory, { recursive: true, force: true }),
    );
    const maintenanceDir = join(sandbox, "maintenance");
    const wizardStateDir = join(sandbox, "wizard-state");
    const wizardDistDir = join(sandbox, "wizard-dist");
    const keyAgentDir = join(sandbox, "key-agent");
    const keysDir = join(sandbox, "keys");
    const opDir = join(sandbox, "op");
    const tlsDir = join(sandbox, "tls");
    const webAssetsDir = join(sandbox, "web-assets");
    for (const dir of [
      rawOutputDir,
      stateBase,
      join(stateBase, "database"),
      join(stateBase, "objects"),
      join(stateBase, "jobs"),
      join(stateBase, "scheduler"),
      join(stateBase, "readiness"),
      join(stateBase, "operator"),
      join(stateBase, "dance-renderer"),
      planDir,
      maintenanceDir,
      wizardStateDir,
      wizardDistDir,
      keyAgentDir,
      keysDir,
      opDir,
      tlsDir,
      webAssetsDir,
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    if (options.installWebAssets) {
      await options.installWebAssets(webAssetsDir);
    } else {
      await writeFile(
        join(webAssetsDir, "index.html"),
        "<!doctype html><html><body>Mounted Three Activity</body></html>\n",
      );
    }
    await writeFile(
      join(wizardDistDir, "index.html"),
      "<!doctype html><html><body>Wizard</body></html>\n",
    );

    const frame = await processIdentity(process.pid);
    assert.ok(frame);
    const lease = await acquireOperation(
      opDir,
      "mounted-three-activity",
      installationId,
      { purpose: "d1-mounted-proof" },
      frame.pidNamespace,
    );
    cleanups.push(() => lease.release());

    const privatePracticeFlags = {
      study: true,
      karaoke: true,
      dance: true,
      rewards: false,
    };
    const combinedMigrations = await splitNumberedMigrations(
      web2PrivatePracticeMigrations(privatePracticeFlags),
    );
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
        TMPDIR: tempRoot,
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

    const probePlanFile = join(planDir, "probe-plan.json");
    await writeFile(
      probePlanFile,
      JSON.stringify({ schema: "pirate.handler-readback-probe/1", paths: [] }) +
        "\n",
      { mode: 0o600 },
    );

    const readbackKeyFile = join(planDir, "readback.key");
    const publisherKeyFile = join(keysDir, "publisher.key");
    const operatorKeyFile = join(keysDir, "operator.key");
    const karaokeSignerKeyFile = join(keysDir, "karaoke-signer.key");
    const speechMasterFile = join(keysDir, "speech-master.bin");
    const mediaMasterFile = join(keysDir, "media-master.bin");
    const publisherRawKeyFile = join(keysDir, "publisher-raw.bin");
    const issuerKeyFile = join(keysDir, "issuer.der");

    const issuerPair = generateKeyPairSync("ed25519");
    const releaseSpki = issuerPair.publicKey.export({
      format: "der",
      type: "spki",
    });
    const releasePkcs8 = new Uint8Array(
      issuerPair.privateKey.export({ format: "der", type: "pkcs8" }),
    );
    const releaseTrust: TrustAnchor = {
      keyId: sha256Hex(releaseSpki.toString("base64")).slice(0, 16),
      spki: releaseSpki.toString("base64"),
    };

    await Promise.all([
      writeFile(readbackKeyFile, randomBytes(32).toString("hex"), {
        mode: 0o600,
      }),
      writeFile(publisherKeyFile, publisherSigningMaterial, {
        mode: 0o600,
      }),
      writeFile(operatorKeyFile, operatorSigningMaterial, {
        mode: 0o600,
      }),
      writeFile(karaokeSignerKeyFile, karaokeSigningMaterial, {
        mode: 0o600,
      }),
      writeFile(speechMasterFile, randomBytes(32), { mode: 0o600 }),
      writeFile(mediaMasterFile, randomBytes(32), { mode: 0o600 }),
      writeFile(
        publisherRawKeyFile,
        Buffer.from(publisherSigningMaterial.slice(2), "hex"),
        { mode: 0o600 },
      ),
      writeFile(issuerKeyFile, releasePkcs8, { mode: 0o600 }),
    ]);

    const hostnameOrigin = new URL(MOUNTED_ORIGIN).hostname;
    const tls = await generateSelfSignedTls(tlsDir, hostnameOrigin);
    const tlsCertPem = await readFile(tls.certificateFile);
    const keyAuth = randomBytes(32);
    const keyAgent = await startManagedKeyAgent({
      socket: join(keyAgentDir, "key.sock"),
      directory: keyAgentDir,
      installationId,
      authenticationKey: keyAuth,
      lease,
      keys: [
        {
          ref: "speech-master-key",
          generation: 1,
          path: speechMasterFile,
          bytes: 32,
        },
        {
          ref: "community-media",
          generation: 1,
          path: mediaMasterFile,
          bytes: 32,
        },
        {
          ref: "community-publisher",
          generation: 1,
          path: publisherRawKeyFile,
          bytes: 32,
        },
      ],
      signingKeyFile: issuerKeyFile,
      trust: releaseTrust,
      permittedProfileDigests: new Set<string>(),
      capturedRoots: [],
    });
    cleanups.push(() => keyAgent.close());
    const keyClient = await createManagedKeyClient({
      socket: join(keyAgentDir, "key.sock"),
      installationId,
      authenticationKey: keyAuth,
      lease,
    });
    cleanups.push(() => keyClient.dispose());

    // Offline ElevenLabs HTTP handler (supports /v1/user, /v1/forced-alignment,
    // /v1/speech-to-text, and /v1/single-use-token/realtime_scribe).
    const speechCredentialValue = "sk_mounted_three_activity_fixture_v1";
    const issuedSpeechCodes = new Set<string>();
    let nextStudyTranscript = MOUNTED_SONG_LYRICS.split("\n")[0]!;
    let nextKaraokeStream: SimulatedStream = { words: [] };
    let alignmentCalls = 0;
    let studySttCalls = 0;
    let speechWsHits = 0;

    const fakeElevenLabsHttp = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (request.headers.get("xi-api-key") !== speechCredentialValue) {
        return Response.json(
          { detail: { status: "invalid_api_key", message: "Invalid key" } },
          { status: 401 },
        );
      }
      if (url.pathname === "/v1/user") {
        return Response.json({ subscription: { tier: "starter" } });
      }
      if (url.pathname === "/v1/forced-alignment") {
        alignmentCalls += 1;
        const form = await request.formData();
        const text = String(form.get("text") ?? MOUNTED_SONG_LYRICS);
        const realisticAlignment: SimulatedAlignment = {
          ...DEFAULT_ALIGNMENT,
          startMs: 1000,
          charMs: 95,
          spaceMs: 80,
          lineGapMs: 1200,
        };
        return Response.json(simulatedAlignment(text, realisticAlignment));
      }
      if (url.pathname === "/v1/speech-to-text") {
        studySttCalls += 1;
        return Response.json({
          text: nextStudyTranscript,
          language_code: "en",
        });
      }
      if (url.pathname === "/v1/single-use-token/realtime_scribe") {
        const singleUse = `scribe-${randomBytes(8).toString("hex")}`;
        issuedSpeechCodes.add(singleUse);
        return Response.json({ token: singleUse });
      }
      return new Response("not_found", { status: 404 });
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
    try {
      const saved = await speechVault.checkAndSave({
        apiKey: speechCredentialValue,
        requestId: "a".repeat(32),
        baseGeneration: null,
      });
      assert.equal(saved.state, "saved");
      alignmentCalls = 0;
    } finally {
      speechVault.dispose();
    }

    const managedProfileHash = hashText("mounted-three-activity-managed-v1");
    let attachedGrantInfo:
      | {
          grantSha256: string;
          selectionDigest: string;
          admissionReference: string;
        }
      | undefined;
    const databaseRoot = join(stateBase, "database");
    const handleRecognition = mountedRecognition(databaseRoot, recognitionPin, expectedCommunityId, operatorSignerAccount, {
      configuration: () => configRev2,
      call: (path, init) => callHttpsListener(httpsPort, MOUNTED_ORIGIN, tlsCertPem, path, init),
    });

    const { peer: fixturePeer, cleanup: cleanupPeer } = await ensureRfc1918Peer();
    cleanups.push(cleanupPeer);
    const externalFixtures = await startLocalExternalFixtures({
      peer: fixturePeer,
      rpcUpstreamUrl: rpcProxy.url,
      ipfsDocs,
      issuedSpeechCodes,
      getKaraokeStream: () => nextKaraokeStream,
      getManagedHealth: () => ({
        profileHash: managedProfileHash,
        ownerRelease: attachedGrantInfo
          ? {
              configured: true,
              grantSha256: attachedGrantInfo.grantSha256,
              selectionDigest: attachedGrantInfo.selectionDigest,
              admissionReference: attachedGrantInfo.admissionReference,
            }
          : { configured: false },
      }),
      handleRecognition,
      onSpeechWsHit: () => {
        speechWsHits += 1;
      },
    });
    cleanups.push(() => externalFixtures.close());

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
      return fixtureFetch(
        new Request(new URL(u.pathname, "https://ipfs.test"), request),
      );
    };

    const dancePolicy: DancePrivatePolicyV2 = {
      version: "pirate.dance-private-policy/2",
      configurationRevision: 2,
      rulesEpoch: 0,
      mediaEpoch: 0,
      captureTtlMs: 600_000,
      consent: {
        version: "private-review-v2",
        termsHash: hashText("Private practice and review terms."),
        publicityPolicyHash: hashText("mounted-three-activity-publicity/2"),
        text: "Private practice and review terms.",
        admission: "admitted",
      },
      rulesDocument: "private-rules-v2",
      rubricText: "Stay on rhythm for the 7-second interval.",
      mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
    };
    const nowSec = Math.floor(Date.now() / 1000);
    // Rewards and Telegram are intentionally omitted (off).
    const privatePracticePolicy: Web2PrivatePracticePolicySelection = {
      schema: "pirate.web2-private-practice-policy/1",
      learning: {
        study: true,
        karaoke: true,
        contract: deployed.learningRecords.address,
        releaseHash: digest({ release: "web2-mounted-three-activity-e2e" }),
        speechAdmission: {
          keyGeneration: "gen-1",
          dailyUnits: 50,
          websiteStudyReservedUnits: 15,
          telegramTrialUnits: 0,
        },
        speechBudget: { service: "operator", className: "SpeechBudget" },
        karaokeOperator: {
          service: "operator",
          stateRoot: join(stateBase, "operator"),
          address: operatorSignerAccount.address.toLowerCase() as Address,
          issuerAddress:
            communityKaraokeSignerAccount.address.toLowerCase() as Address,
          origin: MOUNTED_ORIGIN,
          communityAddress:
            controllerAccount.address.toLowerCase() as Address,
          paymentChainId: MOUNTED_CHAIN_ID,
          signatureChainId: MOUNTED_CHAIN_ID,
          paymentToken: "0x0000000000000000000000000000000000000001",
          paymentsContract: zeroAddress,
          rpcUrl: "https://rpc.test",
          signerKeyFile: karaokeSignerKeyFile,
          operatorKeyFile,
          quoteValidFrom: nowSec - 3600,
          quoteValidUntil: nowSec + 10_000_000,
          cutoff: nowSec + 10_000_000,
          realtimeSpeechUrl: "wss://speech.test/v1/speech-to-text/realtime",
        },
      },
      dance: {
        policy: dancePolicy,
        source: deployed.source,
        rendererService: "dance-renderer",
        rendererStateRoot: join(stateBase, "dance-renderer"),
        publisherKeyFile,
      },
    };

    const durableScope = hashText("mounted-three-activity-scope-1").slice(2);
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
    const admissionFile = join(planDir, "web2-host-admission.json");
    const daemonId = "DAEMON-MOUNTED-THREE-ACTIVITY";
    const dockerConfigDir = join(sandbox, "docker-cfg");
    const resourcesDir = join(sandbox, "resources");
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
    const fakeDockerPath = join(sandbox, "fake-docker.mjs");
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
    const dummyBin = join(sandbox, "dummy-bin");
    await writeFile(dummyBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const dummyBinSha = await shaFile(dummyBin);
    const certSha = createHash("sha256").update(tlsCertPem).digest("hex");
    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId,
      stateRoot: stateBase,
    });

    const bindingPolicyBody: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrapBody.artifactDigest,
      bootstrapSourceDigest: bootstrapBody.sourceDigest,
      installationId,
      generation: 1,
      issuedAt: Date.now() - 60_000,
      expiresAt: Date.now() + 86_400_000,
      origin: MOUNTED_ORIGIN,
      hostFingerprint,
      preassignedCommunityKey,
      privatePractice: privatePracticePolicy,
      graph: {
        installationId,
        durableScope,
        releaseRoot,
        schemaPath: join(releaseRoot, "workerd.capnp"),
        stateRoots: {
          configuration: planDir,
          database: databaseRoot,
          objects: join(stateBase, "objects"),
          jobs: join(stateBase, "jobs"),
          scheduler: join(stateBase, "scheduler"),
          readiness: join(stateBase, "readiness"),
        },
        socket: join(privateRuntimeDirectory, "control.sock"),
        applicationBindings: [
          {
            name: "APPLICATION_PROFILE_HASH",
            text: hashText("mounted-three-activity-app-profile/1"),
          },
          {
            name: "MANAGED_PROFILE_HASH",
            text: managedProfileHash,
          },
          {
            name: "RECOGNITION_PROFILE_JSON",
            text: JSON.stringify(recognitionPin),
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
          MOUNTED_ORIGIN,
          "https://rpc.test",
          "https://ipfs.test",
          "https://managed.local.test",
          "https://recognition.test",
          "https://speech.test",
        ],
        secretBindings: [
          {
            name: "COMMUNITY_PUBLISHER_PRIVATE_KEY",
            path: publisherKeyFile,
          },
        ],
        listenAddress: `127.0.0.1:${httpsPort}`,
        tls: {
          keyFile: tls.keyFile,
          certificateFile: tls.certificateFile,
        },
        migrationPlanFile: join(releaseRoot, "migration-plan.json"),
        probePlanFile,
        readbackKeyFile,
        fixtureTransport: {
          schema: "pirate.linux-local-fixture-transport/1",
          peer: fixturePeer,
          routes: externalFixtures.routes,
        },
      },
      target: {
        installationId,
        daemonId,
        docker: fakeDockerResolved,
        dockerSha256: fakeDockerSha256,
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
        containers: [
          {
            key: "community",
            name: "pirate-web2-mounted-three",
            imageId: bootstrapBody.imageId,
            configurationDigest: "e".repeat(64),
            ingress: true,
            user: "1000:1000",
            argv: [
              nodeExecPath,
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
              { source: stateBase, target: "/var/lib/pirate", readOnly: false },
            ],
            ports: [{ ip: "127.0.0.1", host: httpsPort, container: httpsPort }],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin: MOUNTED_ORIGIN,
        upstream: `https://127.0.0.1:${httpsPort}`,
        upstreamServerName: hostnameOrigin,
        upstreamCaFile: tls.certificateFile,
        upstreamCaSha256: certSha,
        executable: dummyBin,
        executableSha256: dummyBinSha,
        configurationFile: join(sandbox, "Caddyfile"),
        dataDirectory: join(sandbox, "caddy-data"),
        httpPort: ingressHttpPort,
        httpsPort: ingressHttpsPort,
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

    const { storageInputs } = await provisionDanceStorage(
      wizardStateDir,
      lease,
      keyClient,
      ipfsDocs,
    );
    const storageWithCanonical = {
      ...storageInputs,
      canonicalTransport: async (request: Request) => {
        const u = new URL(request.url);
        const body =
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer();
        return callHttpsListener(
          httpsPort,
          MOUNTED_ORIGIN,
          tlsCertPem,
          u.pathname + u.search,
          {
            method: request.method,
            headers: request.headers,
            body,
          },
        );
      },
    };

    const enrollmentId = hashText("mounted-three-activity-enrollment-1");
    const boundDraft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId,
        communityId: expectedCommunityId,
        installationId,
        profile: directoryProfileDoc,
        configurationUri: configRev1Pin.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: regTx,
            receipt: {
              transactionHash: regReceipt.transactionHash,
              blockNumber: regReceipt.blockNumber.toString(),
              blockHash: regReceipt.blockHash,
              status: "success",
            },
          },
        ],
      },
      configuration: configRev1,
    });

    const binderChain: Web2RuntimeBindingInputs["chain"] = {
      client: chainClient,
      send: contentTransport,
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: 600n,
      deployment: {
        schema: "pirate.web2-directory/3",
        chainId: MOUNTED_CHAIN_ID,
        directory: directory.address,
        directoryCodeHash: dirCodeHashHex,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "aef30d0cbcdd8f10dd884ffa988292561c7e8267",
        deploymentBlock: directory.block.toString(),
      },
      registrar: registrarAccount.address.toLowerCase() as Address,
      registrarRevision: 1n,
    };

    const { publishing, attachmentDigest } = await attachDancePublishing({
      directory: wizardStateDir,
      installationId,
      chain: binderChain,
      policy: privatePracticePolicy,
      draft: boundDraft,
      controller: controllerAccount,
      storage: storageWithCanonical,
    });

    const binderInputs: Web2RuntimeBindingInputs = {
      bootstrap: signedBootstrap,
      trust: releaseTrust,
      policy: signedBindingPolicy,
      lease,
      now: () => Date.now(),
      chain: binderChain,
      publishing,
      signRelease: async (body) => signRecord(body, releaseTrust, releasePkcs8),
      signApplicationRelease: async (body) =>
        signRecord(body, releaseTrust, releasePkcs8),
      signAdmission: async (body) =>
        signRecord(body, releaseTrust, releasePkcs8),
      signProfile: async (body) => signRecord(body, releaseTrust, releasePkcs8),
    };
    const binder = await createWeb2RuntimeBinder(binderInputs, wizardStateDir);
    const boundHost = await binder.bind(boundDraft);

    const bindingIntent = await readPrivateJSON<{
      publishingAttachment?: Web2PublishingAttachment;
    }>(join(planDir, "web2-binding-intent.json"), 16 * 1024 ** 2);
    assert.ok(bindingIntent.publishingAttachment, "publishing attachment missing");
    assert.equal(
      bindingIntent.publishingAttachment.selection.grant.ownerWallet,
      controllerAddress,
    );
    attachedGrantInfo = {
      grantSha256: bindingIntent.publishingAttachment.selection.grant.sha256,
      selectionDigest:
        bindingIntent.publishingAttachment.selection.selectionDigest,
      admissionReference:
        bindingIntent.publishingAttachment.selection.admissionReference,
    };

    const installPlanBody: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId: "web2-" + enrollmentId.slice(2),
      installationId,
      durableScope,
      generation: bindingPolicyBody.generation,
      draft: boundDraft,
      releaseArtifactDigest: boundHost.release.body.artifactDigest,
      releaseSourceDigest: boundHost.release.body.sourceDigest,
      publishingAttachmentDigest: attachmentDigest,
      targetDigest: web2TargetDigest(
        bindingPolicyBody.target,
        bindingPolicyBody.ingress,
        bindingPolicyBody.nativeRuntimeDirectory,
      ),
      hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash: regTx,
        registrationBlock: regReceipt.blockNumber.toString(),
        registrationBlockHash: regReceipt.blockHash,
        safeBlock: rev2Receipt.blockNumber.toString(),
        safeBlockHash: rev2Receipt.blockHash,
        observedAt: String(Math.floor(Date.now() / 1000)),
        configurationRevision: 2,
        configurationSha256: canonicalDigest(configRev2),
      },
      registrationAuthority: {
        registrar: registrarAccount.address.toLowerCase() as Address,
        registrarRevision: "1",
        maxSafeBlockAgeSeconds: "600",
      },
    };
    await writeFile(
      join(planDir, "web2-original.json"),
      JSON.stringify(signRecord(installPlanBody, releaseTrust, releasePkcs8)) +
        "\n",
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

    const expectedRendererSocket = communityDanceRendererSocket(readbackKeyFile);
    const localIpfsGateway = `http://${fixturePeer}:${externalFixtures.port}`;

    let activeRuntime:
      | {
          danceRenderer: SupervisedDanceRenderer;
          close: () => Promise<void>;
          launchLogs: () => string;
          rendererPid: () => number | null;
        }
      | undefined;

    async function bootRuntime() {
      const danceRenderer = await openInstalledCommunityDanceRenderer(
        wizardStateDir,
        { policy: signedBindingPolicy, trust: releaseTrust, lease },
        { ipfsGateways: [localIpfsGateway], renderTimeoutMs: 60_000 },
      );
      assert.equal(danceRenderer.socketPath, expectedRendererSocket);
      const sockStat = await lstat(expectedRendererSocket);
      assert.equal(sockStat.isSocket(), true);
      assert.equal(sockStat.mode & 0o777, 0o600);

      let speech: Awaited<ReturnType<typeof openInstalledCommunitySpeech>> | undefined;
      let storage: Awaited<ReturnType<typeof openInstalledCommunityStorage>> | undefined;
      try {
        speech = await openInstalledCommunitySpeech(
          wizardStateDir,
          { policy: signedBindingPolicy, trust: releaseTrust, lease },
          {
            channel: keyClient,
            keyRef: "speech-master-key",
            keyGeneration: 1,
            send: fakeElevenLabsHttp,
          },
        );
        storage = await openInstalledCommunityStorage(
          wizardStateDir,
          binderInputs,
          storageWithCanonical,
        );
      } catch (error) {
        await storage?.close().catch(() => {});
        await speech?.close().catch(() => {});
        speech?.vault.dispose();
        await danceRenderer.close().catch(() => {});
        throw error;
      }

      const launchChild = spawn(
        process.execPath,
        [join(releaseRoot, "full-launch.mjs"), launchConfigPath],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let logs = "";
      launchChild.stdout.on("data", (d) => {
        logs += String(d);
      });
      launchChild.stderr.on("data", (d) => {
        logs += String(d);
      });
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        launchChild.once("exit", (code, signal) => resolve({ code, signal }));
      });

      let closed = false;
      const close = async () => {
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
              throw new Error(`full-launch.mjs did not exit on SIGTERM:\n${logs}`);
            }
          }
        } finally {
          await storage!.close().catch(() => {});
          await speech!.close().catch(() => {});
          speech!.vault.dispose();
          await danceRenderer.close().catch(() => {});
        }
      };

      const deadline = Date.now() + 30_000;
      let ready = false;
      while (Date.now() < deadline) {
        if (launchChild.exitCode !== null) {
          await close();
          throw new Error(
            `full-launch.mjs exited prematurely (${launchChild.exitCode}):\n${logs}`,
          );
        }
        try {
          const probe = await callHttpsListener(
            httpsPort,
            MOUNTED_ORIGIN,
            tlsCertPem,
            "/api/capabilities",
          );
          if (probe.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // Listener starting.
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!ready) {
        await close();
        throw new Error(`workerd HTTPS listener never became ready:\n${logs}`);
      }

      activeRuntime = {
        danceRenderer,
        close,
        launchLogs: () => logs,
        rendererPid: () => danceRenderer.childPid(),
      };
      return activeRuntime;
    }

    await bootRuntime();
    cleanups.push(async () => {
      await activeRuntime?.close();
    });

    const call = (path: string, init: RequestInit = {}) =>
      callHttpsListener(httpsPort, MOUNTED_ORIGIN, tlsCertPem, path, init);

    const signIn = async (acct: SignedInUser["account"]): Promise<SignedInUser> => {
      const chRes = await call("/api/auth/challenge", {
        method: "POST",
        headers: {
          origin: MOUNTED_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ address: acct.address }),
      });
      assert.equal(chRes.status, 200, await chRes.clone().text());
      const ch = (await chRes.json()) as { id: string; message: string };
      const sig = await acct.signMessage({ message: ch.message });
      const verRes = await call("/api/auth/verify", {
        method: "POST",
        headers: {
          origin: MOUNTED_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: ch.id, signature: sig }),
      });
      assert.equal(verRes.status, 200, await verRes.clone().text());
      const cookie = verRes.headers.get("set-cookie")!.split(";")[0]!;
      const { csrf } = (await verRes.json()) as { csrf: string };
      const meRes = await call("/api/session", { headers: { cookie } });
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
      assert.ok(acctRow?.account_id, "community_accounts row missing");
      return {
        account: acct,
        wallet: acct.address.toLowerCase() as Address,
        accountId: acctRow.account_id,
        authorId: me.authorId,
        cookie,
        csrf,
      };
    };

    const rendererHealth = async () =>
      (await (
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
        ffmpeg: {
          major: number;
          minor: number;
          ffmpegVersion: string;
          ffprobeVersion: string;
          encoders: string[];
        };
      };

    const readServeCapnp = async () => {
      const entries = await readdir(privateRuntimeDirectory, {
        withFileTypes: true,
      });
      const dirs = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      const latest = dirs.at(-1);
      assert.ok(latest, "no boot directory under privateRuntimeDirectory");
      return readFile(
        join(privateRuntimeDirectory, latest, "serve.capnp"),
        "utf8",
      );
    };

    return {
      origin: MOUNTED_ORIGIN,
      chainId: MOUNTED_CHAIN_ID,
      communityId: expectedCommunityId,
      postsContract: posts.address,
      danceVerdictsContract: deployed.danceVerdicts.address,
      httpsPort,
      tlsCertPem,
      songBytes,
      videoBytes,
      anvilClient: anvil.client,
      anvilRpc: anvil.rpc,
      call,
      signIn,
      signInController: () => signIn(controllerAccount),
      openKaraokeSocket: (ticketId: string, proof: string) =>
        openHttpsKaraokeSocket(httpsPort, MOUNTED_ORIGIN, tlsCertPem, ticketId, proof),
      readSqliteRow: <T>(sql: string, params: Array<string | number | null>) =>
        readSqliteRow<T>(databaseRoot, sql, params),
      setNextStudyTranscript: (text: string) => {
        nextStudyTranscript = text;
      },
      setNextKaraokeStream: (stream: SimulatedStream) => {
        nextKaraokeStream = stream;
      },
      metrics: () => ({
        alignmentCalls,
        studySttCalls,
        speechWsHits,
      }),
      rendererHealth,
      rendererSocketPath: expectedRendererSocket,
      rendererPid: () => activeRuntime?.rendererPid() ?? null,
      launchLogs: () => activeRuntime?.launchLogs() ?? "",
      readServeCapnp,
      async coldRestart() {
        const pidBefore = activeRuntime?.rendererPid() ?? null;
        await activeRuntime?.close();
        activeRuntime = undefined;
        await assert.rejects(
          fetchCommunityDanceRendererSocket(
            expectedRendererSocket,
            new Request("https://community-dance-renderer.internal/health"),
          ),
          { code: "ECONNREFUSED" },
        );
        const restarted = await bootRuntime();
        const pidAfter = restarted.rendererPid();
        assert.ok(
          pidBefore && pidAfter && pidAfter !== pidBefore,
          `expected fresh dance-renderer supervisor PID after restart (${pidBefore} -> ${pidAfter})`,
        );
        const health = await rendererHealth();
        assert.equal(health.ok, true);
        assert.equal(health.ffmpeg.major, PINNED_FFMPEG_MAJOR);
        assert.equal(health.ffmpeg.minor, PINNED_FFMPEG_MINOR);
        for (const enc of REQUIRED_FFMPEG_ENCODERS) {
          assert.ok(health.ffmpeg.encoders.includes(enc));
        }
        return { pidBefore, pidAfter, health };
      },
      close: disposeAll,
    };
  } catch (error) {
    await disposeAll();
    throw error;
  }
}
