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
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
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
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
  type SimulatedStream,
} from "../harness/karaoke-elevenlabs-simulator.ts";
import { openAttempt, type Attempt } from "../harness/karaoke-client.ts";
import { firstSongFixture } from "../harness/karaoke-live.ts";
import { probeDanceSongAudio } from "../services/dance-song-projection.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../deploy/linux/managed-key-channel.ts";
import type { AddressInfo } from "node:net";
import { openCommunitySpeechVault } from "../deploy/linux/community-speech-bootstrap.ts";
import { communitySpeechService } from "../deploy/linux/community-speech-service.ts";
import {
  fetchCommunitySpeechSocket,
  listenCommunitySpeech,
} from "../deploy/linux/community-speech-socket.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeReleaseBindings,
} from "../deploy/linux/web2-private-practice-release.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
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
import { communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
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

  const originDigest = hashText(ORIGIN);
  const regTx = await registrarWallet.writeContract({
    address: directory.address,
    abi: dirArt.abi,
    functionName: "registerHostedCommunity",
    args: [
      { communityKey, installationId },
      {
        controller: controllerAccount.address,
        publisher: publisherAccount.address,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: "0x0000000000000000000000000000000000000000",
        sha256Digest: configRev1Pin.sha256,
        uri: configRev1Pin.uri,
      },
      originDigest,
      1n,
    ],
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

  return {
    directory,
    posts,
    learning,
    dance,
    capturePolicy,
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
  { timeout: 180_000 },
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
    //    local HTTP IPFS gateway + ephemeral TLS cert for community.example).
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
      rpcProxyUrl: rpcProxy.url,
      ipfsGatewayUrl: ipfsGateway.url,
    });
    for (const [cid, bytes] of chain.ipfsDocs) ipfsDocs.set(cid, bytes);
    const nativeOriginal = makeWeb2Original(chain);
    const releaseSha256 = "de".repeat(32);
    const web2Schema = await sourceWeb2SchemaPlan();
    const bootstrapScript = await bundleWorker(
      "deploy/linux/maintenance.bootstrap.mjs",
    );
    const operatorScript = await bundleWorker(
      "services/karaoke-audio-runtime.ts",
    );
    const simulatorScript = await bundleWorker(
      "harness/karaoke-elevenlabs-simulator.ts",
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
      const allowedExternalOrigins = new Set([
        new URL(rpcProxy.url).origin,
        new URL(ipfsGateway.url).origin,
      ]);
      const forwardExternal = async (request: MiniflareRequest) => {
        const target = new URL(request.url);
        assert.ok(
          allowedExternalOrigins.has(target.origin),
          `unexpected outbound origin: ${target.origin}`,
        );
        const upstream = await fetch(request.url, {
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

        for (const path of [
          "/api/study/lessons",
          "/api/public/study/results",
          "/api/karaoke/attempt",
          "/api/public/karaoke/results",
          `/api/public/posts/${chain.songPostId}/karaoke`,
          "/api/dance/catalogue",
          "/api/public/dance/verdicts",
        ]) {
          const res = await callHttpsListener(basePort, ORIGIN, tls.certPem, path);
          assert.equal(res.status, 404, `default Web2 should refuse ${path}`);
          assert.deepEqual(await res.json(), { error: "feature_unavailable" });
        }
      } finally {
        await baseMf.dispose();
      }
    }

    // 3. Prepare deterministic simulated alignment + expected Karaoke manifest +
    //    fake microphone word stream + Study spoken transcript.
    const expectedKaraokeManifest: KaraokeManifest = publishedKaraokeManifest(
      chain.lyricsManifest,
      alignmentResult(
        simulatedAlignment(chain.lyricsManifest.sourceText, DEFAULT_ALIGNMENT),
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
    const firstStudyLineText = (
      chain.lyricsManifest.lines as Array<{ text: string }>
    ).find((line) => !line.text.trim().startsWith("["))!.text;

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

    // Start standalone local external ElevenLabs HTTP+WS simulator on 127.0.0.1:0.
    const elevenLabsMf = new Miniflare({
      host: "127.0.0.1",
      port: 0,
      workers: [
        {
          name: "elevenlabs",
          modules: true,
          script: simulatorScript,
          compatibilityDate: "2026-07-30",
          bindings: {
            SIM_API_KEY,
            SIM_STREAMS: JSON.stringify([karaokeStream]),
            SIM_ALIGNMENT: JSON.stringify(DEFAULT_ALIGNMENT),
            SIM_STUDY_TRANSCRIPTS: JSON.stringify([firstStudyLineText]),
            RPC_ORIGIN: new URL(rpcProxy.url).origin,
          },
        },
      ],
    });
    cleanups.push(() => elevenLabsMf.dispose());
    const elevenLabsWorker = await elevenLabsMf.getWorker("elevenlabs");
    const fakeElevenLabsProbe = async (request: Request) => {
      const res = await elevenLabsWorker.fetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body:
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer(),
      });
      return new Response(await res.arrayBuffer(), {
        status: res.status,
        headers: Object.fromEntries(res.headers),
      });
    };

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

    // 5. Supported Linux Web2 package/build/launch path selecting Study +
    //    Karaoke + Dance via buildWeb2PrivatePracticeReleaseBindings +
    //    applyWeb2PrivatePracticeToGraph + buildCommunityArtifacts(target:"linux")
    //    + maintenance.bootstrap.mjs + real HTTPS listener + private host
    //    speech-vault Unix socket (COMMUNITY_SPEECH_SERVICE).
    const persistDir = join(workDir, "installed-community");
    const secretsDir = join(workDir, "runtime-secrets");
    // Unix domain socket paths must stay under 108 bytes even when TMPDIR is on codedrive.
    const runtimeSockDir = await mkdtemp(join("/tmp", "pw2-sock-"));
    cleanups.push(() => rm(runtimeSockDir, { recursive: true, force: true }));
    await mkdir(secretsDir, { mode: 0o700 });
    const karaokeSignerKeyFile = join(secretsDir, "karaoke-signer.key");
    const dancePublisherKeyFile = join(secretsDir, "dance-publisher.key");
    const readbackKeyFile = join(runtimeSockDir, "readback.key");
    await writeFile(karaokeSignerKeyFile, communityKaraokeSignerKey, { mode: 0o600 });
    await writeFile(dancePublisherKeyFile, publisherKey, { mode: 0o600 });
    await writeFile(readbackKeyFile, randomBytes(32).toString("hex"), { mode: 0o600 });

    const speechAdmissionPolicy = {
      communityId: chain.communityId,
      keyGeneration: "gen-1",
      dailyUnits: 50,
      websiteStudyReservedUnits: 10,
      telegramTrialUnits: 0,
    };
    const studyPrivateProfile = {
      schema: "pirate.study-private-runtime/5" as const,
      version: 5 as const,
      chainId: 6343 as const,
      communityId: chain.communityId,
      sourceChainId: 6343 as const,
      contract: chain.learning.address,
      releaseHash: digest({ release: "web2-learning-dance-install-20261207" }),
      speechPolicyHash: digest(speechAdmissionPolicy),
    };
    const dancePolicyHash = hashJson(chain.dancePolicy);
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

    const produced = buildWeb2PrivatePracticeReleaseBindings({
      deployment: chain.deployment,
      learning: {
        study: true,
        karaoke: true,
        profile: studyPrivateProfile,
        speechAdmission: speechAdmissionPolicy,
        speechBudget: { service: "operator", className: "SpeechBudget" },
        karaokeOperator: {
          service: "operator",
          address: operatorSignerAccount.address.toLowerCase() as Address,
          origin: "http://127.0.0.1:8788",
          communityAddress: controllerAccount.address.toLowerCase() as Address,
          paymentChainId: CHAIN_ID,
          signatureChainId: CHAIN_ID,
          paymentToken: "0x0000000000000000000000000000000000000001" as Address,
          rpcUrl: rpcProxy.url,
          signerKeyFile: karaokeSignerKeyFile,
        },
      },
      dance: {
        policy: chain.dancePolicy,
        source: danceSource,
        rendererService: "dance-renderer",
        publisherKeyFile: dancePublisherKeyFile,
      },
    });
    assert.equal(produced.migrations.privateDance, true);
    assert.equal(produced.communitySpeech, true);

    const durableScope = "a".repeat(64);
    const baseNativeGraph: NativeGraph = {
      installationId: chain.installationId,
      durableScope,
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
      applicationBindings: [],
      actors: [],
      requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
      queueConfiguration: { scope: durableScope },
      maintenanceConfiguration: { scope: durableScope },
      directoryRuntimeBinding: JSON.stringify(chain.deployment),
      allowedOrigins: [ORIGIN],
      secretBindings: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: tls.keyPath, certificateFile: tls.certPath },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/opt/pirate/release/probe.json",
      readbackKeyFile,
    };
    const { renderedConfig } = applyWeb2PrivatePracticeToGraph(
      baseNativeGraph,
      produced,
    );
    for (const tokenName of [
      "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
      "STUDY_PRIVATE_V5_PROFILE",
      "DANCE_PRIVATE_V2_POLICY_JSON",
      "DANCE_PRIVATE_V2_SOURCE_JSON",
      "DANCE_PRIVATE_V2_RENDERER",
      "DANCE_PUBLISHER_PRIVATE_KEY",
      "KARAOKE_SIGNER_PRIVATE_KEY",
      "COMMUNITY_SPEECH_SERVICE",
      "community-speech.sock",
    ]) {
      assert.ok(
        renderedConfig.includes(tokenName),
        `rendered Linux workerd config missing ${tokenName}`,
      );
    }
    assert.equal(renderedConfig.includes("ELEVENLABS_API_KEY"), false);

    // Build the actual Linux community Worker bundle (services/linux-community.ts).
    const builtArtifact = await buildCommunityArtifacts({
      sourceRoot: canonicalSourceRoot,
      assetDirectory: assetFixtureDir,
      target: "linux",
      migrations: produced.migrations,
    });
    assert.equal(builtArtifact.entrypoint, "services/linux-community.ts");
    const packagedApplicationScript = Buffer.from(builtArtifact.bytes).toString("utf8");

    const combinedMigrations = await splitNumberedMigrations(produced.migrations);
    assert.deepEqual(
      combinedMigrations.map((m) => m.name),
      builtArtifact.migrations,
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

    const migrationPlan = {
      schema: "pirate.linux-migration-plan/1",
      qualificationOnly: true,
      releaseSha256,
      migrations: combinedMigrations,
      web2Schema,
    };

    const producedTextBindings: Record<string, string> = {};
    for (const entry of produced.applicationBindings) {
      if (entry.text !== undefined) producedTextBindings[entry.name] = entry.text;
    }
    const producedSecretBindings: Record<string, string> = {};
    for (const secret of produced.secretBindings) {
      producedSecretBindings[secret.name] = (
        await readFile(secret.path, "utf8")
      ).trim();
    }

    let clockSec = Math.floor(Date.now() / 1000);
    let speechProxyHits = 0;

    async function bootInstalledRuntime(phase: "initial" | "restarted") {
      // Open the host encrypted speech vault + private Unix socket listener.
      // Only communitySpeechService calls vault.useApiKey on the host side.
      const hostSpeechVault = await openCommunitySpeechVault({
        stateRoot: wizardStateDir,
        lease,
        channel: keyClient,
        keyRef: "speech-master-key",
        keyGeneration: 1,
        installationId: chain.installationId,
        send: fakeElevenLabsProbe,
      });
      let mfRef: Miniflare | undefined;
      const speechDispatch = communitySpeechService({
        vault: hostSpeechVault,
        send: async (request: Request) => {
          const elWorker = await mfRef!.getWorker("elevenlabs");
          const res = await elWorker.fetch(request.url, {
            method: request.method,
            headers: Object.fromEntries(request.headers),
            body:
              request.method === "GET" || request.method === "HEAD"
                ? undefined
                : await request.arrayBuffer(),
          });
          return new Response(await res.arrayBuffer(), {
            status: res.status,
            headers: Object.fromEntries(res.headers),
          });
        },
      });
      const speechSocket = await listenCommunitySpeech(
        readbackKeyFile,
        async (req) => {
          speechProxyHits++;
          return speechDispatch(req);
        },
      );
      const speechServiceBinding = async (request: MiniflareRequest) => {
        const res = await fetchCommunitySpeechSocket(
          speechSocket.socketPath,
          new Request(request.url, {
            method: request.method,
            headers: Object.fromEntries(request.headers),
            body:
              request.method === "GET" || request.method === "HEAD"
                ? undefined
                : await request.arrayBuffer(),
          }),
        );
        return new MiniflareResponse(await res.arrayBuffer(), {
          status: res.status,
          headers: Object.fromEntries(res.headers),
        });
      };

      const allowedAppExternal = new Set([
        new URL(rpcProxy.url).origin,
        new URL(ipfsGateway.url).origin,
      ]);
      const appOutbound = async (request: MiniflareRequest) => {
        const target = new URL(request.url);
        assert.ok(
          allowedAppExternal.has(target.origin),
          `application unexpected outbound origin: ${target.origin}`,
        );
        const upstream = await fetch(request.url, {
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

      const mf = new Miniflare({
        host: "127.0.0.1",
        port: 0,
        httpsKeyPath: tls.keyPath,
        httpsCertPath: tls.certPath,
        d1Persist: join(persistDir, "d1"),
        r2Persist: join(persistDir, "r2"),
        durableObjectsPersist: join(persistDir, "do"),
        workers: [
          {
            name: "application",
            modules: true,
            script: packagedApplicationScript,
            compatibilityDate: "2026-07-30",
            compatibilityFlags: ["nodejs_compat"],
            d1Databases: { DB: "web2-installed-db" },
            r2Buckets: { MEDIA: "web2-installed-media" },
            queueProducers: { JOBS: "community-jobs" },
            queueConsumers: {
              "community-jobs": { maxBatchSize: 1, maxBatchTimeout: 0 },
            },
            durableObjects: {
              SPEECH_BUDGET: { className: "SpeechBudget", scriptName: "operator" },
            },
            bindings: {
              ...producedTextBindings,
              ...producedSecretBindings,
              COMMUNITY_NAME: chain.deployment.name,
              PLAN_ID: chain.deployment.planId,
              APPLICATION_PROFILE_HASH: hashJson(chain.deployment),
              MANAGED_PROFILE_HASH: hashText("managed-profile-fixture"),
              COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKey,
              COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(chain.deployment),
              NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(nativeOriginal),
            },
            serviceBindings: {
              ASSETS: async () => new MiniflareResponse("not_found", { status: 404 }),
              COMMUNITY_SPEECH_SERVICE: speechServiceBinding,
              KARAOKE_OPERATOR: "operator",
              DANCE_PRIVATE_V2_RENDERER: async (request: MiniflareRequest) => {
                const renderDb = await mfRef!.getD1Database("DB");
                const mediaRepo = new MediaRepository(renderDb, chain.communityId);
                const res = await communityMediaRender(
                  new Request(request.url, {
                    method: request.method,
                    headers: Object.fromEntries(request.headers),
                    body:
                      request.method === "GET" || request.method === "HEAD"
                        ? undefined
                        : await request.arrayBuffer(),
                  }),
                  {
                    render: async (source, mediaRow) => ({
                      bytes: source,
                      facts: {
                        sha256: await mediaSha256(source),
                        bytes: source.byteLength,
                        durationMs: mediaRow.durationSamples / 48,
                        width: 320,
                        height: 240,
                        videoCodec: "h264",
                        audioCodec: "aac",
                      },
                    }),
                  },
                  {
                    authorize: async () => true,
                    current: async (_community, id) => mediaRepo.get(id),
                    song: async () => ({
                      communityId: chain.communityId,
                      songKey: chain.songKey,
                      songRevision: 1,
                      audioSha256: chain.audioPin.sha256.slice(2),
                      durationSamples: chain.audioProbe.samples,
                      title: "Launch Community Song",
                    }),
                    now: () => Date.now(),
                  },
                );
                return new MiniflareResponse(await res.arrayBuffer(), {
                  status: res.status,
                  headers: Object.fromEntries(res.headers),
                });
              },
            },
            outboundService: appOutbound,
          },
          {
            name: "bootstrap",
            modules: true,
            script: bootstrapScript,
            compatibilityDate: "2026-07-30",
            compatibilityFlags: ["nodejs_compat"],
            d1Databases: { DB: "web2-installed-db" },
            r2Buckets: { MEDIA: "web2-installed-media" },
            bindings: {
              MIGRATION_PLAN_JSON: JSON.stringify(migrationPlan),
              NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(nativeOriginal),
            },
          },
          {
            name: "operator",
            modules: true,
            script: operatorScript,
            compatibilityDate: "2026-07-30",
            compatibilityFlags: ["nodejs_compat"],
            bindings: {
              ROLE: "operator",
              LOCAL_ONLY: "pirate-local-skeleton",
              SERVICE_MODE: "internal",
              HISTORY_RETENTION_DAYS: "30",
              PRIVATE_KEY: operatorSignerKey,
              ISSUER: communityKaraokeSignerAccount.address,
              OPERATOR_ADDRESS: operatorSignerAccount.address,
              COMMUNITY_ID: chain.communityId,
              COMMUNITY_DOMAIN: new URL(ORIGIN).host,
              CUTOFF: String(clockSec + 10_000_000),
              INITIAL_NOW: String(clockSec),
              QUOTE_VALID_FROM: String(clockSec - 3600),
              QUOTE_VALID_UNTIL: String(clockSec + 10_000_000),
              SIGNATURE_CHAIN_ID: String(CHAIN_ID),
              RPC_URL: rpcProxy.url,
              PAYMENT_CHAIN_ID: String(CHAIN_ID),
              PAYMENT_TOKEN: "0x0000000000000000000000000000000000000001",
              PAYMENTS_CONTRACT: "0x0000000000000000000000000000000000000000",
              COMMUNITY_ADDRESS: controllerAccount.address,
              STUDY_PRIVATE_V5_PROFILE: JSON.stringify(studyPrivateProfile),
              SPEECH_ADMISSION_CONFIG: JSON.stringify(speechAdmissionPolicy),
            },
            serviceBindings: {
              COMMUNITY_SPEECH_SERVICE: speechServiceBinding,
            },
            durableObjects: {
              STATE: { className: "ServiceState", useSQLite: true },
              SPEECH_BUDGET: { className: "SpeechBudget", useSQLite: true },
            },
            outboundService: "elevenlabs",
          },
          {
            name: "elevenlabs",
            modules: true,
            script: simulatorScript,
            compatibilityDate: "2026-07-30",
            bindings: {
              SIM_API_KEY,
              SIM_STREAMS: JSON.stringify([karaokeStream]),
              SIM_ALIGNMENT: JSON.stringify(DEFAULT_ALIGNMENT),
              SIM_STUDY_TRANSCRIPTS: JSON.stringify([firstStudyLineText]),
              RPC_ORIGIN: new URL(rpcProxy.url).origin,
            },
          },
        ],
      });
      mfRef = mf;

      const closeRuntime = async () => {
        try {
          await mf.dispose();
        } finally {
          await speechSocket.close();
          hostSpeechVault.dispose();
        }
      };

      // Run maintenance.bootstrap.mjs on both fresh start and restart to prove
      // idempotent schema ledger + native original parity.
      const bootstrapWorker = await mf.getWorker("bootstrap");
      const initRes = await bootstrapWorker.fetch(
        "http://bootstrap.local/initialize",
        { method: "POST" },
      );
      assert.equal(initRes.status, 200, await initRes.clone().text());
      const initBody = (await initRes.json()) as {
        initialized: boolean;
        migrations: number;
      };
      assert.equal(initBody.initialized, true);
      assert.equal(initBody.migrations, combinedMigrations.length);

      const db = await mf.getD1Database("DB");
      const media = await mf.getR2Bucket("MEDIA");
      const httpsPort = Number((await mf.ready).port);

      if (phase === "initial") {
        // Seed the published song's sealed audio stems + private Dance host state
        // matching the published Web2 song on anvil.
        try {
        const publicReadsForSeed = {
          client: createPublicClient({
            chain: web2ChainDef,
            transport: http(rpcProxy.url),
            cacheTime: 0,
          }),
          profile: {
            address: chain.posts.address,
            runtimeCodeHash: chain.deployment.posts.runtimeCodeHash,
            deploymentBlock: chain.posts.block,
          },
          transport: async (req: Request) => {
            const cid = new URL(req.url).pathname.split("/").at(-1)!;
            const bytes = ipfsDocs.get(cid);
            return bytes
              ? new Response(new Uint8Array(bytes))
              : new Response("missing", { status: 404 });
          },
        };
        await readAndCacheWeb2Configuration({
          db,
          client: publicReadsForSeed.client,
          profile: parseWeb2ProfileDocument(chain.deployment.directoryProfile),
          policy: {
            now: () => BigInt(Math.floor(Date.now() / 1000)),
            maxSafeBlockAgeSeconds: BigInt(
              chain.deployment.freshness.maxSafeBlockAgeSeconds,
            ),
          },
          transport: publicReadsForSeed.transport,
          origin: ORIGIN,
        });
        await publicSongViews(db, chain.config, publicReadsForSeed);
        const vocalKey = `stems/${chain.songPostId}/vocals.mp3`;
        const instKey = `stems/${chain.songPostId}/instrumental.mp3`;
        const vocalPut = await media.put(vocalKey, chain.audio.bytes, {
          customMetadata: { sha256: chain.audio.sha256 },
        });
        const instPut = await media.put(instKey, chain.audio.bytes, {
          customMetadata: { sha256: chain.audio.sha256 },
        });
        const authorAcctId = publicId();
        const songAuthorId = hashJson({
          schema: "pirate.author/1",
          communityId: chain.communityId,
          wallet: publisherAccount.address.toLowerCase(),
        });
        await db.batch([
          db
            .prepare(
              "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
            )
            .bind(authorAcctId, songAuthorId, 1),
          db
            .prepare(
              `INSERT INTO media_submissions(
                 submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
                 metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
                 object_key,upload_state,created_at,sealed_at
               ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .bind(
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
            ),
          db
            .prepare(
              `INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at)
               VALUES(?,?,?,?,?,?,?,?,?,?)`,
            )
            .bind(
              "sub_launch_1",
              "vocals",
              chain.audio.sha256,
              chain.audio.bytes.byteLength,
              "sealed",
              vocalKey,
              vocalPut.etag,
              chain.audio.durationMs,
              1,
              1,
            ),
          db
            .prepare(
              `INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at)
               VALUES(?,?,?,?,?,?,?,?,?,?)`,
            )
            .bind(
              "sub_launch_1",
              "instrumental",
              chain.audio.sha256,
              chain.audio.bytes.byteLength,
              "sealed",
              instKey,
              instPut.etag,
              chain.audio.durationMs,
              1,
              1,
            ),
          db
            .prepare(
              `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?)`,
            )
            .bind(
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
            ),
          db
            .prepare(
              `INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json)
               VALUES(?,?,?,?,?,?)`,
            )
            .bind(
              "job_launch_1",
              JSON.stringify({ communityId: chain.communityId }),
              hashText("intent_launch_1"),
              hashText("reservation_launch_1"),
              "complete",
              "{}",
            ),
          db
            .prepare(
              `INSERT INTO dance_host_song_keys(community_id,song_key,post_id)
               VALUES(?,?,?)`,
            )
            .bind(chain.communityId, chain.songKey, chain.songPostId),
          db
            .prepare(
              `INSERT INTO dance_host_audio_probes(community_id,audio_sha256,evidence_sha256,samples,receipt_bytes)
               VALUES(?,?,?,?,?)`,
            )
            .bind(
              chain.communityId,
              chain.audioPin.sha256,
              hashText(chain.audioProbe.receiptBytes),
              chain.audioProbe.samples,
              chain.audioProbe.receiptBytes,
            ),
          db
            .prepare(
              `INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json)
               VALUES(?,?,'','',1,?)`,
            )
            .bind(
              chain.communityId,
              chain.songKey,
              canonical({
                version: "pirate.dance-selected-song/1",
                postId: chain.songPostId,
                songRevision: 1,
                manifestSha256: chain.songPin.sha256,
                audioSha256: chain.audioPin.sha256,
                songDurationSamples: chain.audioProbe.samples,
                probeEvidenceSha256: hashText(chain.audioProbe.receiptBytes),
                startSample: 0,
                durationSamples: 7 * 48_000,
                reference: null,
                offerProgramId: null,
                offer: null,
              }),
            ),
        ]);

        await preparePrivateDanceState({
          db,
          config: chain.config,
          policy: chain.dancePolicy,
          policyHash: dancePolicyHash,
          current: () => {},
        });
        } catch (err) {
          await closeRuntime();
          throw err;
        }
      }

      async function call(path: string, init: RequestInit = {}) {
        return callHttpsListener(httpsPort, ORIGIN, tls.certPem, path, init);
      }

      async function waitForMediaReady(mediaId: string) {
        const repo = new MediaRepository(db, chain.communityId);
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const row = await repo.get(mediaId);
          if (row.state === "ready") return row;
          if (row.state === "failed") {
            throw new Error(`media render failed: ${JSON.stringify(row)}`);
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`media render timed out for ${mediaId}`);
      }

      return {
        mf,
        db,
        call,
        waitForMediaReady,
        close: closeRuntime,
        setSafeBlockLag: (lag: number) => {
          rpcProxy.setSafeBlockLag(lag);
        },
      };
    }

    // Boot fresh installed runtime (Phase 1).
    let rt = await bootInstalledRuntime("initial");
    let disposed = false;
    cleanups.push(async () => {
      if (!disposed) await rt.close();
    });

    // 6. Verify /api/capabilities reports Study, Karaoke, and Dance active.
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
    assert.ok(cap.dance, "dance capability should be active");

    // 7. Sign in learner and authorized second operator (reviewer).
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
      const acctRow = await rt.db
        .prepare("SELECT account_id FROM community_accounts WHERE author_id=?")
        .bind(me.authorId)
        .first<{ account_id: string }>();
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
    const reviewer = await signIn(controllerAccount);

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

    // 9. Complete a Study spoken answer on the published song.
    // Sync the operator DO's deterministic clock to current wall time so
    // verifyStudyAuthorization's strict 5s skew check never flakes on slow runners.
    const operatorWorkerForClock = await rt.mf.getWorker("operator");
    const advanceOperatorClock = async (nextSec: number) => {
      clockSec = nextSec;
      await operatorWorkerForClock.fetch("http://operator.local/__clock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ now: nextSec }),
      });
    };
    const syncOperatorClock = () =>
      advanceOperatorClock(Math.max(clockSec, Math.floor(Date.now() / 1000)));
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

    await syncOperatorClock();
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

    await syncOperatorClock();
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
    await syncOperatorClock();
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

    // 10. Complete a Karaoke take with fake microphone PCM audio frames over the
    //     real operator WebSocket (no consent prompts, no per-line purchases).
    await syncOperatorClock();
    const ticketRes = await rt.call("/api/karaoke/tickets", {
      method: "POST",
      headers: { ...studyHeaders, "content-type": "application/json" },
      body: JSON.stringify({ postId: chain.songPostId }),
    });
    assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
    const ticketData = (await ticketRes.json()) as {
      ticket: { body: { ticketId: Hex } };
      proof: Hex;
    };
    const ticketId = ticketData.ticket.body.ticketId;

    const socket = await openAttempt(rt.mf, ticketId, {
      proof: ticketData.proof,
    });
    assert.ok(!("refused" in socket), JSON.stringify(socket));
    const attemptSocket = socket as Attempt;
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
      );
      await new Promise((r) => setTimeout(r, 2));
    }
    await advanceOperatorClock(
      attemptStart.body.startedAt + Math.ceil(lastLineEndMs / 1000),
    );
    attemptSocket.send({ type: "finish" });
    await advanceOperatorClock(clockSec + 6);
    attemptSocket.close();

    // Advance operator clock through internal completion grace so final result is signed.
    let karaokeRead:
      | {
          state: string;
          result: { body: KaraokeResultBody };
          record: { consent: unknown };
        }
      | undefined;
    for (let i = 0; i < 40; i++) {
      await advanceOperatorClock(clockSec + 1);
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
    }
    assert.ok(karaokeRead, "Karaoke attempt did not reach finished state");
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
    const reviewRowAfterSubmit = await rt.db
      .prepare("SELECT receipt_json FROM dance_reviews WHERE review_id=?")
      .bind(danceCapture.captureId)
      .first<{ receipt_json: string }>();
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

    // 11c. Verify canonical publisher refuses policy hash mismatches without overwriting them.
    const mismatchPublisher = createCanonicalChainVerdictPublisher({
      source: chain.publicationSource,
      sourcePin: chain.danceSourcePin,
      client: anvil.client,
      walletClient: chain.publisherWallet,
      publisherAccount,
      songPostIdForKey: (key) => (key === chain.songKey ? chain.songPostId : null),
    });
    const savedReviewRow = await rt.db
      .prepare(
        `SELECT c.capture_json, k.consent_json, r.receipt_json, r.media_json,
                d.command_id, d.preimage_json, d.local_integrity_hash
         FROM dance_captures c
         JOIN dance_consents k ON k.capture_id=c.capture_id
         JOIN dance_reviews r ON r.review_id=c.capture_id
         JOIN dance_decision_intents d ON d.review_id=c.capture_id
         WHERE r.review_id=?`,
      )
      .bind(danceCapture.captureId)
      .first<{
        capture_json: string;
        consent_json: string;
        receipt_json: string;
        media_json: string;
        command_id: string;
        preimage_json: string;
        local_integrity_hash: string;
      }>();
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

    // 12. Restart runtime + host speech socket cleanly against the same persistent
    //     D1 + R2 + DO + encrypted speech vault + anvil and read back all three results!
    await rt.close();
    disposed = true;

    rt = await bootInstalledRuntime("restarted");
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

    await rt.close();
    disposed = true;
  },
);
