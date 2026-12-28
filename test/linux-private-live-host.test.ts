// The installed reader might block a separately authorized host, be used to
// pay or publish, or lose playback when authoring is absent. Exercise the
// Linux entry, including the installed paid runtime, without injecting ports.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PrivateKey } from "@ethersphere/bee-js";
import { build } from "esbuild";
import { Miniflare, Response as LocalResponse, type Request as LocalRequest } from "miniflare";
import { encodeFunctionData, encodeFunctionResult, keccak256, toHex, toFunctionSelector } from "viem";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { LIVE_ROOM, LIVE_VERSION } from "../packages/community/live.ts";
import { reservedPaymentLink } from "../services/community-live-evidence.ts";
import { batchCall, request } from "../services/community-live-receipt.ts";
import { liveSetupKey } from "../services/community-live-setup.ts";
import { snapshot } from "./fixtures/live-paid-checkout.ts";
import { gatewayUrl } from "../apps/web/live-e2e/fixtures/private-playback.ts";
import { applyCatalogObligations, communityRuntime } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const nodeUrl = "https://writer.invalid";
const feed = hashText("public test fixture only").slice(2);
const feedOwner = new PrivateKey(feed).publicKey().address().toHex();
const reference = h("b").slice(2), object = "/bzz/" + reference + "/";
const header = "x-pirate-writer-lifetime";
const probe = "/pirate-writer/identity";
const hostWallet = a("1"), owner = a("2"), payer = a("3");

// Use the same rendered application bindings as linux-private-live-writer.
// The additional author service below is a proposed input to the entry only.
async function installation(page?: string) {
  const { profile, config } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const { communityId, installationId } = config, origin = config.app.origin;
  // The simulated Directory registered at block 51. Posts has no songs at that block.
  const postsCode = "0x6000", block = { number: toHex(51), hash: h("b"), transactions: [] };
  const deployment = { schema: "pirate.community-deployment/2", origin, name: config.app.label,
    planId: "a".repeat(64), postingPeriod: "synthetic", rpcUrl: "https://rpc.synthetic.invalid",
    ipfsGateways: ["https://ipfs.synthetic.invalid"], managedOrigin: "https://publish.synthetic.invalid",
    directoryProfile: web2ProfileDocument(profile), freshness: { maxSafeBlockAgeSeconds: "300" },
    posts: { address: config.postsContract, runtimeCodeHash: keccak256(postsCode), deploymentBlock: "50" } };
  const scope = "a".repeat(64), host = "synthetic-host";
  const original = { record: { body: { generation: 1, installationId: host, durableScope: scope,
    draft: { deployment, origin, enrollment: { communityId, installationId } } } } };
  const endpoints = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;
  const { graph } = applyWeb2LiveToGraph({
    installationId: host, durableScope: scope, releaseRoot: "/fixture/release", schemaPath: "/fixture/release/workerd.capnp",
    stateRoots: { database: "/fixture/db", objects: "/fixture/objects", jobs: "/fixture/jobs",
      scheduler: "/fixture/scheduler", readiness: "/fixture/readback" },
    socket: "/run/fixture/control.sock", applicationBindings: [], secretBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope }, maintenanceConfiguration: { scope, intervalSeconds: 60 },
    directoryRuntimeBinding: JSON.stringify(deployment), allowedOrigins: [nodeUrl, ...endpoints],
    listenAddress: "localhost:8443", tls: { keyFile: "/fixture/secrets/tls", certificateFile: "/fixture/secrets/cert" },
    migrationPlanFile: "/fixture/plan.json", probePlanFile: "/fixture/probes.json", readbackKeyFile: "/fixture/secrets/readback",
  }, { schema: "pirate.web2-live-policy/1", enabled: true, paidOwner: owner, hostWallet,
    swarmNodeUrl: nodeUrl, swarmGatewayUrl: gatewayUrl, feedKeyFile: "/fixture/feed", gnosisRpcUrls: endpoints });
  const selected = { generation: 1, originalDigest: nativeDigest(original), feedOwner };
  const rendered = renderFullNativeConfig(graph, "serve", "1".repeat(64), "/fixture/original",
    "/run/fixture/boot-test/serve.sock", true, false, false, false, undefined, undefined, selected);
  const application = rendered.split('(name="application",worker=(')[1]!.split("globalOutbound=")[0]!;
  const bindings: Record<string, string> = { LIVE_SWARM_FEED_PRIVATE_KEY: feed,
    NATIVE_APPLICATION_ORIGINAL_JSON: canonical(original) };
  for (const match of application.matchAll(/\(name="([A-Z_]+)",text=("(?:[^"\\]|\\.)*")\)/g))
    bindings[match[1]!] = JSON.parse(match[2]!);
  assert(application.includes('(name="COMMUNITY_LIVE_WRITER_SERVICE",service="community-live-writer")'));
  const identity = JSON.parse(bindings.NATIVE_LIVE_WRITER_JSON!);
  const directory = page ? { ...config, configurationRevision: 2,
    app: { ...config.app, memberOrigins: [page] } } : config;
  const app = await build({
    ...(page ? { stdin: { resolveDir: process.cwd(), contents: `
      import linux from "./services/linux-community.ts";
      export default { fetch(request, source) {
        const env = { ...source };
        const author = source.COMMUNITY_LIVE_AUTHOR_SERVICE;
        switch (request.headers.get("x-fixture-mode")) {
          case "reader-only": delete env.COMMUNITY_LIVE_AUTHOR_SERVICE; break;
          case "author-only": delete env.COMMUNITY_LIVE_WRITER_SERVICE; break;
          case "shared": env.COMMUNITY_LIVE_WRITER_SERVICE = author; break;
          case "injected": env.LIVE_PRIVATE_WRITER = {}; break;
          case "url": env.LIVE_SWARM_NODE_URL = "${nodeUrl}"; break;
          case "generation":
            env.NATIVE_LIVE_WRITER_JSON = JSON.stringify({ ...JSON.parse(env.NATIVE_LIVE_WRITER_JSON), generation: 2 });
            break;
          case "owner": env.LIVE_PAID_OWNER = "${a("7")}"; break;
          case "replace":
            env.COMMUNITY_LIVE_AUTHOR_SERVICE = { async fetch(req) {
              const response = await author.fetch(req);
              env.COMMUNITY_LIVE_AUTHOR_SERVICE = author;
              return response;
            } };
        }
        return linux.fetch(request, env);
      } };
    ` } } : { entryPoints: ["services/linux-community.ts"] }),
    bundle: true, platform: "browser", format: "esm",
    target: "es2024", external: ["node:*"], write: false,
    plugins: [{ name: "synthetic-installation", setup(builder) {
      // Simulate original signature verification, Directory and unrelated publishing.
      builder.onLoad({ filter: /web2-native-business-binding\.ts$/ }, () => ({ contents: `
        export const web2NativeOriginal = async raw => JSON.parse(raw);
        export const web2NativeUpgrade = async () => { throw Error("unexpected upgrade"); };
        export const web2ApplicationReleaseBody = () => { throw Error("unexpected discussion recovery"); };
      ` }));
      builder.onLoad({ filter: /community-web2-configuration-cache\.ts$/ }, () => ({ contents: `
        export const readAndCacheWeb2Configuration = async () => ({
          eligibility: {status:"available"}, history: [${JSON.stringify(directory)}],
          blockNumber: 51n, blockHash: "${block.hash}",
          configurationEvidence: {log: {blockNumber: 51n, args: {communityId: "${communityId}", revision: 1n}}}
        });
      ` }));
      builder.onResolve({ filter: /first-song-runtime\.ts$/ }, args =>
        args.importer.endsWith("/community-application.ts") ? { path: "publisher", namespace: "fixture" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(), contents: `
        export * from "./services/first-song-runtime.ts";
        export const firstSongRuntime = () => ({});
      ` }));
    } }],
  });
  // Supply only the local chain reads. The Linux handler proves and builds the feed.
  function readPosts({ id, method, params = [] }: { id: number; method: string; params?: unknown[] }) {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return ok(toHex(config.chainId));
    if (method === "eth_blockNumber") return ok(toHex(52));
    if (method === "eth_getBlockByNumber" && params[0] === block.number) return ok(block);
    if (method === "eth_getCode" && params[0] === config.postsContract) return ok(postsCode);
    const input = params[0] as { to?: string; data?: string; address?: string } | undefined;
    if (method === "eth_getLogs" && input?.address === config.postsContract) return ok([]);
    if (method === "eth_call" && input?.to === config.postsContract &&
        input.data === encodeFunctionData({ abi: postsAbi, functionName: "directory" }))
      return ok(encodeFunctionResult({ abi: postsAbi, functionName: "directory", result: config.directory }));
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unexpected fixture read" } };
  }
  return { script: app.outputFiles[0]!.text, bindings, origin, communityId, original, identity, endpoints, directory,
    rpcUrl: new URL(deployment.rpcUrl).href, readPosts };
}

// Two synthetic chain endpoints agree on an unpaid order during review and
// its finalized receipt at start. Keep the actual quote and receipt readers.
function providers(community: string, setupId: string) {
  const order = { community, setup: keccak256(toHex(JSON.stringify([community, setupId]))),
    order: h("5"), owner, payer, pricePerBlock: "209528", perChunk: "28965150720",
    first: 10, last: 30, depth: 21, bucketDepth: 16, total: "60744323762749440" };
  const { batch, buy } = request(order);
  const v = snapshot(order, Date.now(), 21, 30, h("6"), 600_000);
  const where = { blockNumber: "0x14", blockHash: v.receipt.blockHash, transactionIndex: "0x0" };
  const event = { ...v.receipt.logs[0], ...where, transactionHash: v.tx.hash, logIndex: "0x2" };
  const prices = new Map(Object.entries({
    "bzzToken()": "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da", "decimals()": "16",
    "postageStamp()": buy.to, "paused()": "0", "isPaused()": "0", "expiredBatchesExist()": "0",
    "lastPrice()": order.pricePerBlock, "currentPrice()": order.pricePerBlock, "minimumValidityBlocks()": "17280",
    "minimumInitialBalancePerChunk()": String(17280 * Number(order.pricePerBlock)), "minimumBucketDepth()": "16",
  }).map(([signature, value]) => [toFunctionSelector(signature), value] as const));
  const timestamp = "0x" + Math.floor(Date.now() / 1000).toString(16);
  let mined = false;
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  function chain(method: string, params: unknown[]) {
    switch (method) {
      case "eth_chainId": return "0x64";
      case "eth_getCode": return "0x";
      case "eth_call": {
        const data = (params[0] as { data: `0x${string}` }).data;
        if (data === batchCall(order).data) return "0x" + (mined ?
          [BigInt(owner), 21n, 16n, 1n, BigInt(order.perChunk) + 1n, 20n].map(word).join("") : "0".repeat(384));
        return "0x" + word(BigInt(prices.get(data)!));
      }
      case "eth_getLogs": return [event];
      case "eth_getTransactionByHash": return { ...where, ...v.tx, chainId: "0x64", value: "0x0" };
      case "eth_getTransactionReceipt": return { ...where, transactionHash: v.tx.hash, from: payer, to: buy.to,
        status: "0x1", logs: [event] };
      case "eth_getBlockByNumber":
        if (params[0] === "finalized") return { number: "0x15", hash: h("8"), transactions: [] };
        if (params[0] === where.blockNumber) return { ...where, number: "0x14", hash: where.blockHash, transactions: [v.tx.hash] };
        return { number: "0x1d", timestamp, hash: h("9") };
      default: throw Error("unexpected RPC");
    }
  }
  const stamp = "/stamps/" + batch.slice(2);
  const replies: Record<string, unknown> = {
    "/health": { status: "ok" }, "/readiness": { status: "ready" }, "/addresses": { ethereum: owner },
    "/chainstate": { block: 30, chainTip: 30 }, "/peers": { peers: [{}] }, [stamp]: v.bee.stamp,
    "/pirate-writer/bindings-check": { schema: "pirate.bee-proxy-bindings-check/1", writable: true },
  };
  return { chain, order, stamp, replies, mine() { mined = true; } };
}

test("installed private Live hosting with a separate writer and with playback alone", { timeout: 90_000 }, async t => {
  const { script, bindings, origin, communityId, original, identity, endpoints, rpcUrl, readPosts } = await installation();
  for (const author of [true, false]) await t.test(author ? "reader and writer" : "reader only", async t => {
    const setupId = crypto.randomUUID(), accountId = crypto.randomUUID(), bindingId = crypto.randomUUID();
    const provider = providers(communityId, setupId);
    const writes: string[] = [], reads: string[] = [], unexpected: string[] = [], rpc = new Set<string>();
    function peer(write: boolean) {
      const headers = { [header]: hashJson(write ? { ...identity, role: "author" } : identity) };
      return async (req: LocalRequest) => {
        const url = new URL(req.url), path = url.pathname;
        if (url.origin === nodeUrl && !["authorization", "origin", "cookie", "x-csrf-token", "x-live-capture", header]
          .some(key => req.headers.has(key))) {
          if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers });
          if (!write && req.method === "GET" && path === object) {
            reads.push(path);
            return new LocalResponse("piece", { headers });
          }
          if (write && Object.hasOwn(provider.replies, path) &&
              req.method === (path === "/pirate-writer/bindings-check" ? "POST" : "GET")) {
            writes.push(path);
            return new LocalResponse(JSON.stringify(provider.replies[path]), { headers });
          }
        }
        unexpected.push((write ? "writer " : "reader ") + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      };
    }
    const worker = new Miniflare({
      cf: false, modules: true, script, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
      serviceBindings: {
        COMMUNITY_LIVE_WRITER_SERVICE: peer(false),
        ...(author ? { COMMUNITY_LIVE_AUTHOR_SERVICE: peer(true) } : {}),
        ASSETS: async () => new LocalResponse("<main>site</main>", { headers: { "content-type": "text/html" } }),
        COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM })),
      },
      outboundService: async (req: LocalRequest) => {
        const target = new URL(req.url).origin;
        if (endpoints.some(url => url === target) && req.method === "POST" && !req.headers.has("authorization")) {
          rpc.add(target);
          const { id, method, params } = JSON.parse(await req.text());
          return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: provider.chain(method, params) }));
        }
        if (req.method === "POST" && req.url === rpcUrl && !req.headers.has("authorization")) {
          const calls = JSON.parse(await req.text());
          const reply = Array.isArray(calls) ? calls.map(readPosts) : readPosts(calls);
          return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
        }
        unexpected.push("outside " + target);
        return new LocalResponse(null, { status: 403 });
      },
    });
    t.after(() => worker.dispose());
    const { db, media } = await communityRuntime({ runtime: worker, profiles: true });
    await applyCatalogObligations(db);
    const now = Date.now(), postId = h("a"), broadcast = {
      schema: "pirate.community-live-broadcast/1", id: "00000000-0000-4000-8000-000000000001",
      setupId: "00000000-0000-4000-8000-000000000002", accountId: "00000000-0000-4000-8000-000000000003",
      communityId, postId, slug: "harbor-set", postPath: "/posts/harbor-set/", title: "Harbor set", state: "ended", endedAtMs: now,
      startedAtMs: now, replayUntilMs: now + 72 * 3_600_000, playlistPath: "live.m3u8",
      mediaTransport: "swarm", createdAtMs: now, updatedAtMs: now,
    };
    await db.prepare(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8")).run();
    await db.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT, original_json TEXT)").run();
    await db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").bind(nativeDigest(original), canonical(original)).run();
    await db.prepare(`INSERT INTO live_broadcasts
      (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,'ended',?,?,?,?)`).bind(communityId, broadcast.id, broadcast.setupId, broadcast.accountId,
        postId, broadcast.slug, JSON.stringify(broadcast), now, now, now).run();
    await db.prepare(`INSERT INTO live_swarm_publication_events
      (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,reference)
      VALUES (?,?,1,'segment-1.m4s','media','confirmed',5,?,?)`).bind(communityId, broadcast.id, now, reference).run();
    const path = "/api/public/live/" + postId + "/segment-1.m4s";

    // Seed one existing reservation so an early setup refusal cannot hide
    // independent checkout and start failures. Use separate host and payer sessions.
    const session = hashText("host session").slice(2), csrf = hashText("csrf").slice(2);
    const sponsor = hashText("payer session").slice(2), q = provider.order;
    await db.batch([
      db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
        .bind(accountId, h("c"), now),
      db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)")
        .bind(bindingId, accountId, hostWallet, now),
      db.prepare("INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)")
        .bind(hashText(session), communityId, origin, accountId, bindingId, csrf, now + 30 * 86_400_000),
      db.prepare(`INSERT INTO live_paid_orders
        (community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(communityId, setupId, accountId, hostWallet, owner, payer,
          q.order, q.pricePerBlock, q.perChunk, q.first, q.last, now + 300_000),
    ]);
    const issued = await reservedPaymentLink(db, owner, { communityId, setupId, accountId, hostWallet });
    assert(issued);
    const { handle } = issued;
    await media.put(liveSetupKey(communityId, setupId), JSON.stringify({
      schema: LIVE_VERSION, id: setupId, communityId, accountId, paidOwner: owner,
      title: "Evening set", createdAtMs: now, updatedAtMs: now, replayHours: 72,
    }));
    await media.put(`live/${communityId}/payment-link/${hashJson(handle).slice(2)}.json`, JSON.stringify({ setupId }));
    await db.prepare(`INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at)
      VALUES(?,?,?,?,?,?)`).bind(hashText(sponsor), communityId, "payer-session:" + origin + "/#/live-payment/" + handle,
        payer, csrf, now + 300_000).run();

    const host = { origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf };
    const setup = await worker.dispatchFetch(origin + "/api/live/setup", { method: "POST",
      headers: { ...host, "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), title: "Morning set" }) });
    const payment = await worker.dispatchFetch(origin + "/api/public/live-payment/" + handle);
    const review = await worker.dispatchFetch(origin + "/api/live/payment-review/" + handle,
      { headers: { cookie: "__Host-live_payer=" + sponsor } });
    provider.mine();
    const start = await worker.dispatchFetch(origin + "/api/live/setup/" + setupId + "/go-live",
      { method: "POST", headers: { ...host, "x-live-capture": crypto.randomUUID() } });
    const results = await Promise.all([setup, payment, review, start].map(async response => {
      const body = await response.json() as { error?: string };
      return body.error ? response.status + " " + body.error : response.status;
    }));
    t.diagnostic(JSON.stringify({ setup: results[0], payment: results[1], review: results[2], start: results[3],
      writerRequests: writes.length, providers: rpc.size }));
    assert.deepEqual(reads, []);
    for (const route of ["/", broadcast.postPath]) {
      const page = await worker.dispatchFetch(origin + route, { headers: { accept: "text/html" } });
      assert.equal(page.status, 200);
      assert.equal(await page.text(), "<main>site</main>");
    }
    const listing = await worker.dispatchFetch(origin + "/api/feed");
    const listingText = await listing.text();
    assert.equal(listing.status, 200, listingText);
    const feedBody = JSON.parse(listingText) as { posts: unknown[]; livePosts: unknown[] };
    assert.deepEqual(feedBody.posts, []);
    assert.equal(feedBody.livePosts.length, 1);
    assert.partialDeepStrictEqual(feedBody, {
      schema: "pirate.community-feed/1", communityId, livePosts: [{ postId, slug: broadcast.slug, state: "ended" }],
    });
    const playback = await worker.dispatchFetch(origin + path);
    assert.equal(playback.status, 200);
    assert.equal(await playback.text(), "piece");
    assert.deepEqual(reads, [object]);
    assert.deepEqual(unexpected, []);
    const admitted = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE setup_id=?")
      .bind(setupId).first("admission_state");
    const pinned = await db.prepare("SELECT tx FROM live_paid_orders WHERE setup_id=?").bind(setupId).first("tx");
    if (author) {
      assert.deepEqual(results, [201, 200, 200, 201], "setup, public checkout, payer review, start");
      assert(writes.includes("/pirate-writer/bindings-check") && writes.includes(provider.stamp));
      assert.deepEqual(rpc, new Set(endpoints));
      assert.equal(pinned, h("6"));
      assert.equal(admitted, "preparing");
    } else {
      assert.deepEqual(results, Array(4).fill("503 live_paid_writer_invalid"));
      assert.deepEqual(writes, []);
      assert.equal(rpc.size, 0);
      assert.equal(pinned, null);
      assert.equal(admitted, null);
    }
  });
});

// Faults are in the installed inputs and peer, never the Live handlers.
// Refusing a writer must leave authenticated discovery and the old order intact.
test("installed author lifetime, session discovery and interrupted start", { timeout: 90_000 }, async t => {
  const page = "https://site.example";
  const { script, bindings, origin, communityId, original, identity, endpoints, directory } = await installation(page);
  const setupId = crypto.randomUUID(), accountId = crypto.randomUUID(), bindingId = crypto.randomUUID();
  const provider = providers(communityId, setupId);
  const lifetime = hashJson({ ...identity, role: "author" });
  let proof: string = lifetime, probes = 0, loss = "", operations = 0;
  const unexpected: string[] = [];
  const worker = new Miniflare({
    cf: false, modules: true, script, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async () => {
        unexpected.push("reader");
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        const headers = { [header]: proof };
        if (["authorization", "cookie", "origin", "x-live-capture", header].some(h => req.headers.has(h)))
          unexpected.push("browser inputs");
        if (req.method === "HEAD" && path === probe) {
          probes++;
          if (loss === "slow") await new Promise(resolve => setTimeout(resolve, 1500));
          if (loss === "after probe") proof = "replaced";
          return new LocalResponse(null, { status: 204, headers });
        }
        operations++;
        if (req.method === "GET" && Object.hasOwn(provider.replies, path)) {
          const data = JSON.stringify(provider.replies[path]);
          if (loss === "body" && path === provider.stamp) {
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(data));
                proof = "retired";
                controller.close();
              },
            });
            return new LocalResponse(body as unknown as ConstructorParameters<typeof LocalResponse>[0], { headers });
          }
          return new LocalResponse(data, { headers });
        }
        unexpected.push(req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      if (endpoints.some(endpoint => new URL(req.url).origin === endpoint) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: provider.chain(method, params) }));
      }
      unexpected.push("outside");
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => worker.dispose());
  const { db, media } = await communityRuntime({ runtime: worker, profiles: true });
  await applyCatalogObligations(db);
  const now = Date.now(), end = now + 30 * 86_400_000;
  const session = hashText("host session").slice(2), named = hashText("named session").slice(2);
  const csrf = hashText("csrf").slice(2);
  const namedScope = "named-member:" + hashJson(["a".repeat(64), directory, page]);
  await db.prepare(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8")).run();
  await db.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT, original_json TEXT)").run();
  await db.batch([
    db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").bind(nativeDigest(original), canonical(original)),
    db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
      .bind(accountId, h("c"), now),
    db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)")
      .bind(bindingId, accountId, hostWallet, now),
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
      .bind(hashText(session), communityId, origin, accountId, bindingId, csrf, end),
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
      .bind(hashText(named), communityId, namedScope, accountId, bindingId, "until:" + end + ":" + hostWallet, end),
  ]);
  const host = { origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf };
  const member = { origin: page, authorization: "Bearer " + named, "content-type": "application/json" };
  const input = JSON.stringify({ requestId: crypto.randomUUID(), title: "Set" });
  const setup = (fault: string) => worker.dispatchFetch(origin + "/api/live/setup", { method: "POST", body: input,
    headers: { ...host, "content-type": "application/json", "x-fixture-mode": fault } });
  async function discover(available: boolean, fault = "") {
    const mode = { "x-fixture-mode": fault };
    const replies = await Promise.all([
      worker.dispatchFetch(origin + "/api/session", { headers: { ...host, ...mode } }),
      worker.dispatchFetch(origin + "/api/named/session", { method: "POST", headers: { ...member, ...mode },
        body: JSON.stringify({ communityId, generation: 2 }) }),
    ]);
    for (const response of replies) {
      const body = await response.json() as { authenticated: boolean; liveHost?: boolean; livePaid?: boolean; error?: string };
      assert.equal(response.status, 200, body.error);
      assert.equal(body.authenticated, true);
      assert.equal(!!body.liveHost, available);
      assert.equal(!!body.livePaid, available);
    }
  }
  await t.test("both sessions require independent author approval", async () => {
    await discover(true);
    const before = probes;
    for (const fault of ["reader-only", "author-only", "shared", "injected", "url", "generation", "owner"]) {
      await discover(false, fault);
      assert.equal((await setup(fault)).status, 503, fault);
    }
    assert.equal(probes, before);
    await discover(false, "replace");
    assert.equal((await setup("replace")).status, 503);
    for (proof of [hashJson(identity), hashJson({ ...identity, role: "author", bootId: "9".repeat(64) })]) {
      await discover(false);
      assert.equal((await setup("")).status, 503);
    }
    proof = lifetime;
    loss = "slow";
    await discover(false);
    loss = "after probe";
    await discover(false);
    loss = "";
    proof = lifetime;
    assert.equal(operations, 0);
    const denied = await worker.dispatchFetch(origin + "/api/named/actions/live/setup", {
      method: "POST", headers: { ...member, origin: "https://unapproved.invalid" }, body: input });
    assert.equal(denied.status, 403);
    const created = await worker.dispatchFetch(origin + "/api/named/actions/live/setup", {
      method: "POST", headers: member, body: input });
    assert.equal(created.status, 201, await created.text());
  });

  const q = provider.order;
  await db.prepare(`INSERT INTO live_paid_orders
    (community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(communityId, setupId, accountId, hostWallet, owner, payer,
      q.order, q.pricePerBlock, q.perChunk, q.first, q.last, now + 300_000).run();
  await media.put(liveSetupKey(communityId, setupId), JSON.stringify({
    schema: LIVE_VERSION, id: setupId, communityId, accountId, paidOwner: owner,
    title: "Evening set", createdAtMs: now, updatedAtMs: now, replayHours: 72,
  }));
  provider.mine();
  const capture = { ...host, "x-live-capture": crypto.randomUUID() };
  const go = () => worker.dispatchFetch(origin + "/api/live/setup/" + setupId + "/go-live",
    { method: "POST", headers: capture });
  await t.test("loss during issuer read refuses admission and preserves the order", async () => {
    loss = "body";
    const refused = await go();
    assert.equal(proof, "retired");
    assert(!refused.ok);
    assert.equal(await db.prepare("SELECT count(*) FROM live_broadcasts").first("count(*)"), 0);
    const before = operations;
    assert.equal((await go()).status, 503);
    assert.equal(operations, before);
    assert.equal(await db.prepare("SELECT nonce FROM live_paid_orders").first("nonce"), q.order);
  });
  loss = "";
  proof = lifetime;
  await t.test("lost start reply recovers the same capture, interrupted preparation can End", async () => {
    const first = await go();
    assert.equal(first.status, 201, await first.clone().text());
    await first.body?.cancel();
    const again = await go();
    assert.equal(again.status, 200, await again.clone().text());
    const { broadcast } = await again.json() as { broadcast: { id: string } };
    assert.equal(await db.prepare("SELECT broadcast_id FROM live_broadcasts").first("broadcast_id"), broadcast.id);
    const post = (action: string, body: object) => worker.dispatchFetch(
      origin + "/api/live/broadcast/" + broadcast.id + "/" + action,
      { method: "POST", headers: { ...capture, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post("heartbeat", { failed: true })).status, 200);
    proof = "lost";
    assert.equal((await post("end", {})).status, 503);
    proof = lifetime;
    await db.prepare("UPDATE credential_bindings SET subject=? WHERE binding_id=?").bind(a("8"), bindingId).run();
    assert(!(await post("end", {})).ok);
    await db.prepare("UPDATE credential_bindings SET subject=? WHERE binding_id=?").bind(hostWallet, bindingId).run();
    const ended = await post("end", {});
    assert.equal(ended.status, 200, await ended.text());
    assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts").first("admission_state"), "unpublished");
    assert.equal(await db.prepare("SELECT count(*) FROM live_broadcasts").first("count(*)"), 1);
    assert.deepEqual((await db.prepare("SELECT nonce,tx FROM live_paid_orders").all()).results, [{ nonce: q.order, tx: h("6") }]);
  });
  assert.deepEqual(unexpected, []);
});
