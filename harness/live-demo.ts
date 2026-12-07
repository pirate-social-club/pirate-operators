// Local live-demo composition: the real community handlers, migrations, D1,
// R2, cookies, CSRF and SIWE verification. Publication indexing is empty and
// funding remains the explicit fixture; no chain, provider or funded effect.
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer } from "node:https";
import { X509Certificate, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { keccak256, type Hex } from "viem";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { hashJson } from "../packages/community/common.ts";
import { UNREGISTERED_OWNER_POLICY_HASH, UNREGISTERED_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { ownerGrantDigest, type OwnerBudgetGrant } from "../packages/release/owner-grant.ts";
import { communityFetch, communityScheduled, type CommunityDependencies } from "../services/community-application.ts";
import { configuredSwarmLiveTransport, swarmConfiguration } from "../services/community-live-swarm.ts";
import { verifyLoginOffline } from "./login-verifier.ts";
import { communityRuntime } from "../test/community-runtime.ts";
import { configuration as baselineConfiguration, publisher } from "../test/fixtures/release-admission.ts";
import { ownerController } from "../test/fixtures/owner-song-job.ts";

const port = Number(process.env.PIRATE_LIVE_DEMO_PORT ?? 8790);
const ownerWallet = (process.env.PIRATE_LIVE_OWNER_ADDRESS ?? publisher.address).toLowerCase();
async function loopbackTls() {
  const cert = process.env.PIRATE_LIVE_DEMO_CERT, key = process.env.PIRATE_LIVE_DEMO_KEY;
  if (cert && key) return { cert: await readFile(cert), key: await readFile(key) };
  if (cert || key) throw new Error("Set both PIRATE_LIVE_DEMO_CERT and PIRATE_LIVE_DEMO_KEY");
  const directory = await mkdtemp(join(tmpdir(), "pirate-live-tls-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
      "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", "key.pem", "-out", "cert.pem"], { cwd: directory, stdio: "ignore" });
    return { cert: await readFile(join(directory, "cert.pem")), key: await readFile(join(directory, "key.pem")) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
if (!/^0x[0-9a-fA-F]{40}$/.test(ownerWallet)) throw new Error("PIRATE_LIVE_OWNER_ADDRESS must be an EVM address");

const tls = await loopbackTls();
const server = createServer(tls);
server.listen(port, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("Missing loopback listener");
const canonicalOrigin = `https://127.0.0.1:${address.port}`;

const communityKey = hashJson("local-live-community");
const configuration = parseWeb2Configuration({
  schema: "pirate.community-config/4",
  chainId: 6343,
  communityKey,
  communityId: directoryInstanceId(6343, communityKey),
  installationId: hashJson("local-live-installation"),
  directory: baselineConfiguration.directory,
  configurationRevision: 1,
  postsContract: baselineConfiguration.postsContract,
  publisher: baselineConfiguration.publisher,
  operatorPayments: baselineConfiguration.operatorPayments,
  learningRecords: baselineConfiguration.learningRecords,
  publisherRevocations: [],
  controller: ownerController.address.toLowerCase(),
  app: { label: "Local live demo", origin: canonicalOrigin },
  feed: { ...baselineConfiguration.feed, endpoint: canonicalOrigin + "/api/feed" },
  policies: {
    ...baselineConfiguration.policies,
    admission: { version: UNREGISTERED_OWNER_POLICY_VERSION, sha256: UNREGISTERED_OWNER_POLICY_HASH },
  },
});
const now = Math.floor(Date.now() / 1000);
const authorizationBody = {
  schema: "pirate.owner-publishing-authorization/1",
  communityId: configuration.communityId,
  ownerWallet,
  policy: configuration.policies.admission,
  validFrom: now - 60,
  expiresAt: now + 12 * 3600,
};
const ownerAuthorization = {
  authorization: authorizationBody,
  signature: await ownerController.signMessage({ message: { raw: hashJson(authorizationBody) as Hex } }),
};
const ownerGrantBody = {
  schema: "pirate.owner-publishing-grant/1" as const,
  sha256: `0x${"00".repeat(32)}`,
  communityId: configuration.communityId,
  communityOrigin: canonicalOrigin,
  ownerWallet,
  policy: configuration.policies.admission,
  destination: {
    chainId: configuration.chainId,
    postsContract: configuration.postsContract,
    publisher: configuration.publisher,
  },
  validFrom: authorizationBody.validFrom,
  expiresAt: authorizationBody.expiresAt,
  limits: {
    songs: 1,
    pinAdds: 1,
    pinBytes: "1",
    recognitionRequests: 1,
    postFeeWei: "1",
  },
};
const ownerGrant: OwnerBudgetGrant = { ...ownerGrantBody, sha256: ownerGrantDigest(ownerGrantBody as OwnerBudgetGrant) };
const postsCode = "0x1234" as Hex;
const runtimeCodeHash = keccak256(postsCode);
const deployment = {
  schema: "pirate.community-deployment/2" as const,
  origin: canonicalOrigin,
  name: "Local live demo",
  planId: "1".repeat(64),
  postingPeriod: "local-live-demo",
  rpcUrl: "http://127.0.0.1:8545",
  ipfsGateways: ["https://ipfs.io"],
  managedOrigin: "https://moderation.example",
  freshness: { maxSafeBlockAgeSeconds: "90" },
  directoryProfile: {
    chainId: 6343,
    communityId: configuration.communityId,
    schema: "pirate.web2-directory/3",
    communityKey,
    installationId: configuration.installationId,
    sourceCommit: "0".repeat(40),
    directory: configuration.directory,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    deploymentBlock: "0",
  },
  posts: {
    address: configuration.postsContract,
    runtimeCodeHash,
    deploymentBlock: "0",
  },
};
const blockHash = (number: bigint) => keccak256(`0x${number.toString(16)}` as Hex);
const emptyChainClient = {
  getChainId: async () => 6343,
  getBlockNumber: async () => 2n,
  getCode: async () => postsCode,
  readContract: async ({ functionName }: { functionName: string }) => {
    if (functionName === "directory") return configuration.directory;
    throw new Error("no public song posts in the local live demo");
  },
  getLogs: async () => [],
  getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ hash: blockHash(blockNumber) }),
} as never;
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".mp3": "audio/mpeg",
};
const assetsRoot = join(process.cwd(), "apps/web/dist/live");
const assets = {
  fetch: async (request: Request) => {
    const path = new URL(request.url).pathname === "/" ? "/index.html" : new URL(request.url).pathname;
    const name = normalize(path).replace(/^([/\\])+/, "");
    if (name.startsWith("..")) return new Response("not_found", { status: 404 });
    try {
      const bytes = await readFile(join(assetsRoot, name));
      return new Response(bytes, { headers: { "content-type": types[extname(name)] ?? "application/octet-stream" } });
    } catch {
      return new Response("not_found", { status: 404 });
    }
  },
};
async function swarmApiFixture() {
  const uploads = new Map<string, Buffer>(), socChunks = new Map<string, Buffer>(), feeds = new Map<string, { payload: Buffer; index: number }>();
  const feedHistory = new Map<string, Array<{ payload: Buffer; index: number; atMs: number }>>();
  const pendingFeedCorruption = new Map<string, { payload: Buffer; readsRemaining: number }>();
  const handle = (request: IncomingMessage, response: ServerResponse, independentGateway: boolean) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", async () => {
      const url = new URL(request.url ?? "/", "http://swarm.fixture"), body = Buffer.concat(chunks);
      response.setHeader("access-control-allow-origin", "*");
      if (request.method === "POST" && url.pathname === "/bzz") {
        const reference = createHash("sha256").update(body).digest("hex");
        const acknowledge = () => {
          uploads.set(reference, body);
          response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ reference }));
        };
        const delay = Number(process.env.PIRATE_LIVE_SWARM_FIXTURE_DELAY_MS ?? 0);
        if (delay > 0) setTimeout(acknowledge, delay);
        else acknowledge();
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/bzz/")) {
        const data = uploads.get(url.pathname.split("/")[2]!);
        response.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
        return;
      }
      if (request.method === "POST" && url.pathname.startsWith("/soc/")) {
        // The 2026-12-03 public trial took about 6 s per feed write; this reproduces it locally.
        const feedWriteDelay = Number(process.env.PIRATE_LIVE_SWARM_FIXTURE_FEED_WRITE_DELAY_MS ?? 0);
        if (feedWriteDelay > 0) await new Promise(resolve => setTimeout(resolve, feedWriteDelay));
        const owner = url.pathname.split("/")[2]!, identifier = url.pathname.split("/")[3]!,
          signature = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
        const prior = feeds.get(owner), index = prior ? prior.index + 1 : 0;
        const payload = body.subarray(8);
        feeds.set(owner, { payload, index });
        feedHistory.set(owner, [...(feedHistory.get(owner) ?? []), { payload, index, atMs: Date.now() }]);
        const corruptAfterReads = Number(process.env.PIRATE_LIVE_SWARM_FIXTURE_CORRUPT_FEED_AFTER_READS ?? 0);
        if (corruptAfterReads > 0) pendingFeedCorruption.set(owner, { payload, readsRemaining: corruptAfterReads });
        if (/^[0-9a-fA-F]{64}$/.test(identifier) && /^[0-9a-fA-F]{40}$/.test(owner) && /^[0-9a-fA-F]{130}$/.test(signature)) {
          const address = keccak256(`0x${identifier}${owner}` as Hex).slice(2);
          socChunks.set(address, Buffer.concat([Buffer.from(identifier, "hex"), Buffer.from(signature, "hex"), body]));
        }
        response.writeHead(201, { "content-type": "application/json" })
          .end(JSON.stringify({ reference: createHash("sha256").update(body).digest("hex") }));
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/chunks/")) {
        const data = socChunks.get(url.pathname.split("/")[2]!);
        response.writeHead(data ? 200 : 404, { "content-type": "application/octet-stream" }).end(data);
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/feeds/")) {
        // Like the public gateway, which answers 404 for a feed path with a trailing slash.
        if (url.pathname.endsWith("/")) {
          response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "not found", code: 404 }));
          return;
        }
        const owner = url.pathname.split("/")[2]!;
        const history = feedHistory.get(owner) ?? [];
        let feed = feeds.get(owner);
        const propagationMs = Number(process.env.PIRATE_LIVE_SWARM_FIXTURE_FEED_PROPAGATION_MS ?? 0);
        if (independentGateway && propagationMs > 0 && history.at(-1) && Date.now() - history.at(-1)!.atMs < propagationMs)
          feed = history.length > 1 ? history.at(-2) : undefined;
        if (!feed) {
          response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "not found", code: 404 }));
          return;
        }
        let payload = feed.payload;
        if (independentGateway && process.env.PIRATE_LIVE_SWARM_FIXTURE_CORRUPT_INDEPENDENT_FEED === "1") {
          payload = Buffer.from(feed.payload);
          payload[0] = payload[0]! ^ 0xff;
        }
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "swarm-feed-index": feed.index.toString(16).padStart(16, "0"),
          "swarm-feed-index-next": (feed.index + 1).toString(16).padStart(16, "0"),
        }).end(payload);
        const pending = pendingFeedCorruption.get(owner);
        if (pending && pending.payload === feed.payload) {
          pending.readsRemaining--;
          if (pending.readsRemaining <= 0) {
            pendingFeedCorruption.delete(owner);
            setImmediate(() => { feed.payload[0] = feed.payload[0]! ^ 0xff; });
          }
        }
        return;
      }
      response.writeHead(404).end();
    });
  };
  const fixture = createHttpServer((request, response) => handle(request, response, false));
  const gateway = createHttpServer((request, response) => handle(request, response, true));
  fixture.listen(0, "127.0.0.1");
  gateway.listen(0, "127.0.0.1");
  await Promise.all([once(fixture, "listening"), once(gateway, "listening")]);
  const address = fixture.address(), gatewayAddress = gateway.address();
  if (!address || typeof address === "string" || !gatewayAddress || typeof gatewayAddress === "string") throw new Error("Missing Swarm fixture listener");
  return { fixture, gateway, url: `http://127.0.0.1:${address.port}`, gatewayUrl: `http://127.0.0.1:${gatewayAddress.port}` };
}
const runtime = await communityRuntime({ profiles: true });
const swarmFixture = process.env.PIRATE_LIVE_SWARM_FIXTURE === "1" ? await swarmApiFixture() : null;
const liveHostWallet = process.env.PIRATE_LIVE_HOST_WALLET ?? ownerWallet;
const swarmEnvironment = swarmFixture ? {
  ...process.env,
  LIVE_HOST_WALLET: liveHostWallet,
  LIVE_SWARM_NODE_URL: swarmFixture.url,
  LIVE_SWARM_GATEWAY_URL: swarmFixture.gatewayUrl,
  LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
  LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
} : {
  ...process.env,
  LIVE_HOST_WALLET: liveHostWallet,
};
const swarm = swarmConfiguration(swarmEnvironment);
const dependencies: CommunityDependencies = {
  configuration: async () => configuration,
  freshConfiguration: async () => configuration,
  verifyLogin: verifyLoginOffline,
  creatorHealth: async () => false,
  publicReads: {
    client: emptyChainClient,
    profile: { address: configuration.postsContract, runtimeCodeHash, deploymentBlock: 0n },
  },
};
const env = {
  DB: runtime.db,
  MEDIA: runtime.media,
  JOBS: { send: async () => undefined },
  ASSETS: assets,
  COMMUNITY_NAME: "Local live demo",
  PLAN_ID: deployment.planId,
  APPLICATION_PROFILE_HASH: `0x${"33".repeat(32)}`,
  COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  MANAGED_PROFILE_HASH: "local-live-managed-fixture",
  MANAGED_RELEASE_SERVICE: {
    fetch: async (request: Request) => {
      if (new URL(request.url).pathname === "/health")
        return Response.json({
          profileHash: "local-live-managed-fixture",
          ownerRelease: { configured: true, grantSha256: ownerGrant.sha256 },
        });
      return Response.json({ error: "managed_fixture_route_unavailable" }, { status: 404 });
    },
  },
  OWNER_GRANT_JSON: JSON.stringify(ownerGrant),
  OWNER_AUTHORIZATION_JSON: JSON.stringify(ownerAuthorization),
  COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
  LIVE_SWARM_RECEIPT_DEBUG: "1",
  // The signed-in demo wallet is this community's designated live host.
  LIVE_HOST_WALLET: process.env.PIRATE_LIVE_HOST_WALLET ?? ownerWallet,
  ...(swarm ? {
    LIVE_SWARM_NODE_URL: swarm.nodeUrl,
    LIVE_SWARM_GATEWAY_URL: swarm.gatewayUrl,
    LIVE_SWARM_POSTAGE_BATCH_ID: swarm.postageBatchId,
    LIVE_SWARM_FEED_PRIVATE_KEY: swarm.feedPrivateKey,
  } : {}),
} as never;
let schedulerRunning = false, schedulerErrorReported = false;
const runScheduler = async () => {
  if (schedulerRunning) return;
  schedulerRunning = true;
  try {
    await communityScheduled(env, dependencies);
  } catch (error) {
    if (!schedulerErrorReported) {
      schedulerErrorReported = true;
      console.error(`local scheduler failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    schedulerRunning = false;
  }
};
const schedulerTimer = swarmFixture ? setInterval(() => void runScheduler(), 250) : undefined;
schedulerTimer?.unref();
server.on("request", (incoming, outgoing) => {
  void (async () => {
    const localUrl = new URL(incoming.url ?? "/", canonicalOrigin);
    if (localUrl.origin !== canonicalOrigin || incoming.headers.host !== localUrl.host) {
      outgoing.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = chunks.length && !["GET", "HEAD"].includes(incoming.method ?? "GET") ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === "string") headers.set(name, value);
    }
    if (swarmFixture && localUrl.pathname === "/api/local-live-debug/restart-live-transport" && incoming.method === "POST") {
      const input = JSON.parse(body?.toString("utf8") || "{}") as { broadcastId?: string; leaseMs?: number };
      if (typeof input.broadcastId !== "string" || typeof input.leaseMs !== "number" || !Number.isSafeInteger(input.leaseMs) || input.leaseMs < 1 || input.leaseMs > 90_000) {
        outgoing.writeHead(400, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ error: "invalid_restart_fixture_input" }));
        return;
      }
      await runtime.db.prepare(
        `UPDATE live_swarm_publications SET lease_expires_at_ms=? WHERE community_id=? AND broadcast_id=?`,
      ).bind(Date.now() + input.leaseMs, configuration.communityId, input.broadcastId).run();
      configuredSwarmLiveTransport(env)?.close();
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ restarted: true }));
      return;
    }
    const response = await communityFetch(new Request(localUrl, { method: incoming.method, headers, body }), env, dependencies);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  })().catch((error) => {
    outgoing.writeHead(503, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ error: error instanceof Error ? error.message : "demo_unavailable" }));
  });
});
const spki = new X509Certificate(tls.cert).publicKey.export({ type: "spki", format: "der" });
const pin = createHash("sha256").update(spki).digest("base64");
console.log(`local TLS public key pin: ${pin}`);
console.log(`local live demo ready: ${canonicalOrigin}/`);
console.log(`owner wallet admitted for this run: ${ownerWallet}`);
console.log(`transport: ${swarm ? "Swarm feed plus immutable gateway media" : "local service-object HLS/CMAF"}; funding: local fixture`);
if (swarm) console.log(`swarm node: ${swarm.nodeUrl}; gateway: ${swarm.gatewayUrl}${swarmFixture ? " (local API fixture, not a Bee node)" : ""}`);
if (!process.env.PIRATE_LIVE_DEMO_CERT) {
  console.log("Open this run in an isolated Chromium profile, or supply a trusted local certificate with PIRATE_LIVE_DEMO_CERT and PIRATE_LIVE_DEMO_KEY:");
  console.log(`chromium --user-data-dir="$(mktemp -d)" --ignore-certificate-errors-spki-list="${pin}" "${canonicalOrigin}/"`);
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => server.close(async () => { if (schedulerTimer) clearInterval(schedulerTimer); swarmFixture?.fixture.close(); swarmFixture?.gateway.close(); await runtime.dispose(); process.exit(0); }));
