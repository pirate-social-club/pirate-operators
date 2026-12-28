/** One installed site with a private writer, and the paid Live of its host. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PrivateKey } from "@ethersphere/bee-js";
import { build } from "esbuild";
import type { Miniflare } from "miniflare";
import { encodeFunctionData, encodeFunctionResult, keccak256, toHex, toFunctionSelector } from "viem";
import { renderFullNativeConfig } from "../../deploy/linux/full-native-config.ts";
import { applyWeb2LiveToGraph } from "../../deploy/linux/web2-live-release.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { postsAbi } from "../../packages/community/post-chain.ts";
import { web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { LIVE_VERSION } from "../../packages/community/live.ts";
import { batchCall, request } from "../../services/community-live-receipt.ts";
import { liveSetupKey } from "../../services/community-live-setup.ts";
import { snapshot } from "./live-paid-checkout.ts";
import { gatewayUrl } from "../../apps/web/live-e2e/fixtures/private-playback.ts";
import { applyCatalogObligations, communityRuntime } from "../community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./web2-directory.ts";

export const nodeUrl = "https://writer.invalid";
const feed = hashText("public test fixture only").slice(2);
const feedOwner = new PrivateKey(feed).publicKey().address().toHex();
export const reference = h("b").slice(2), object = "/bzz/" + reference + "/";
export const header = "x-pirate-writer-lifetime";
export const probe = "/pirate-writer/identity";
export const hostWallet = a("1"), owner = a("2"), payer = a("3");

// Use the same rendered application bindings as linux-private-live-writer.
// The additional author service below is a proposed input to the entry only.
export async function installation(page?: string) {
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
export function providers(community: string, setupId: string) {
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

type Site = Awaited<ReturnType<typeof installation>>;

/** The host's own and named sessions, and one order that is reserved for `setupId`. */
export async function hosting(worker: Miniflare, site: Site, provider: ReturnType<typeof providers>, setupId: string, page: string) {
  const { communityId, original, origin, directory } = site;
  const accountId = crypto.randomUUID(), bindingId = crypto.randomUUID();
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
  async function reserve() {
    const q = provider.order;
    await db.prepare(`INSERT INTO live_paid_orders
      (community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(communityId, setupId, accountId, hostWallet, owner, payer,
        q.order, q.pricePerBlock, q.perChunk, q.first, q.last, now + 300_000).run();
    await media.put(liveSetupKey(communityId, setupId), JSON.stringify({
      schema: LIVE_VERSION, id: setupId, communityId, accountId, paidOwner: owner,
      title: "Evening set", createdAtMs: now, updatedAtMs: now, replayHours: 72,
    }));
  }
  const host = { origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf };
  return { db, bindingId, named, host, reserve };
}
