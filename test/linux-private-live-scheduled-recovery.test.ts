// Scheduled private Live recovery through the real installed Linux entry
// (services/linux-community.ts: fetch, scheduled, queue).
// Ways this can fail:
// 1. An abandoned live broadcast stays live after its 40 s grace time, never
//    closes its replay on Bee, and blocks the next already-paid Go live with 409.
// 2. After a server restart with a new bootId, recovery refuses the pre-restart
//    broadcast or fails to bind the new boot's author proof.
// 3. A preparing start whose first file failed stays preparing after grace
//    instead of becoming unpublished, blocking retry without a second payment.
// 4. A replayPending broadcast that End could not close stays pending forever.
// 5. A host with short silence, resuming, or ending is cut off by scheduled,
//    or concurrent End and scheduled steal a lease, publish twice, or double-pay.
// 6. queue or unrelated scheduled jobs / warm-up fetches receive private Live
//    handles or LIVE_SWARM_FEED_PRIVATE_KEY.
// 7. While the private Live author or storage is away or hanging, scheduled
//    fails as a whole, holds up sibling jobs, or fails to retry once back.
// 8. Private Live starts when switched off, reader-only, during an upgrade
//    hold, or after a return before broadcasts are released.
// 9. An ordinary domain (non-private Live) changes behavior in scheduled.
// 10. A living Live with slow storage and a backlog is touched by scheduled
//     (lease taken, upload started, or failed intent reopened), blocking
//     upload, Resume, or End.
// 11. Storage that accepts and never answers stalls scheduled past the 30 s
//     maintenance lease or delays/overlaps sibling drawing runs.
// 12. An abandoned Live with an hour of backlog drops segments or starts over
//     every minute instead of finishing over several rounds, or starves other
//     owed replays behind it.
// 13. An abort in the middle of scheduled recovery leaves a lingering lease or
//     active broadcast that blocks an immediate Go live.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { PrivateKey } from "@ethersphere/bee-js";
import { build } from "esbuild";
import { Miniflare, Response as LocalResponse, type Request as LocalRequest } from "miniflare";
import {
  encodeFunctionData, encodeFunctionResult, keccak256, toFunctionSelector, toHex, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { requireSettledPaidLive } from "../deploy/linux/web2-live-paid-state.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { LIVE_ROOM, LIVE_VERSION } from "../packages/community/live.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { quicknetOffchainSource } from "../packages/rewards/quicknet-authority.ts";
import { batchCall, request as orderRequest } from "../services/community-live-receipt.ts";
import { liveSetupKey } from "../services/community-live-setup.ts";
import { quicknetOperatorAuthority } from "../services/quicknet-offchain-authority.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import { UPGRADE_JOURNAL } from "../services/upgrade-hold.ts";
import { gatewayUrl } from "../apps/web/live-e2e/fixtures/private-playback.ts";
import { applyCatalogObligations, communityRuntime } from "./community-runtime.ts";
import { snapshot } from "./fixtures/live-paid-checkout.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";

const nodeUrl = "https://writer.invalid";
const feed = hashText("public scheduled recovery test fixture only").slice(2);
const feedOwner = new PrivateKey(feed).publicKey().address().toHex();
const hostWallet = a("1"), owner = a("2"), payer = a("3");
const header = "x-pirate-writer-lifetime";
const probe = "/pirate-writer/identity";
const fixedBatch = "b".repeat(64);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytesResponse = (bytes: Uint8Array, init: { status?: number; headers?: Record<string, string> }) =>
  new LocalResponse(Buffer.from(bytes) as unknown as ConstructorParameters<typeof LocalResponse>[0], init);

interface PaidSlot {
  setupId: string;
  order: {
    community: string; setup: Hex; order: Hex; owner: Hex; payer: Hex;
    pricePerBlock: string; perChunk: string; first: number; last: number;
    depth: number; bucketDepth: number; total: string;
  };
  batch: Hex;
  stamp: string;
  v: ReturnType<typeof snapshot>;
  event: Record<string, unknown>;
  where: { blockNumber: string; blockHash: Hex; transactionIndex: string };
}

function makePaidSlot(community: string, setupId: string, orderHex: Hex, txHex: Hex, txIndex = 0): PaidSlot {
  const order = {
    community, setup: keccak256(toHex(JSON.stringify([community, setupId]))),
    order: orderHex, owner, payer, pricePerBlock: "209528", perChunk: "28965150720",
    first: 10, last: 30, depth: 21, bucketDepth: 16, total: "60744323762749440",
  };
  const { batch } = orderRequest(order);
  const v = snapshot(order, Date.now(), 21, 30, txHex, 600_000);
  const where = { blockNumber: "0x14", blockHash: v.receipt.blockHash, transactionIndex: "0x" + txIndex.toString(16) };
  const event = { ...v.receipt.logs[0], ...where, transactionHash: v.tx.hash, logIndex: "0x" + (txIndex + 2).toString(16) };
  return { setupId, order, batch, stamp: "/stamps/" + batch.slice(2), v, event, where };
}

function createPaidChain(slots: PaidSlot[]) {
  const sample = slots[0]!;
  const { buy } = orderRequest(sample.order);
  const prices = new Map(Object.entries({
    "bzzToken()": "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da", "decimals()": "16",
    "postageStamp()": buy.to, "paused()": "0", "isPaused()": "0", "expiredBatchesExist()": "0",
    "lastPrice()": sample.order.pricePerBlock, "currentPrice()": sample.order.pricePerBlock,
    "minimumValidityBlocks()": "17280",
    "minimumInitialBalancePerChunk()": String(17280 * Number(sample.order.pricePerBlock)),
    "minimumBucketDepth()": "16",
  }).map(([sig, value]) => [toFunctionSelector(sig), value] as const));
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const timestamp = "0x" + Math.floor(Date.now() / 1000).toString(16);
  const byCall = new Map(slots.map(s => [batchCall(s.order).data, s]));
  const byTx = new Map(slots.map(s => [s.v.tx.hash.toLowerCase(), s]));
  const byTopic = new Map(slots.map(s => [s.batch.toLowerCase(), s]));
  return function chain(method: string, params: unknown[]) {
    switch (method) {
      case "eth_chainId": return "0x64";
      case "eth_getCode": return "0x";
      case "eth_call": {
        const data = (params[0] as { data: Hex }).data;
        const slot = byCall.get(data);
        if (slot) return "0x" + [BigInt(owner), 21n, 16n, 1n, BigInt(slot.order.perChunk) + 1n, 20n].map(word).join("");
        return "0x" + word(BigInt(prices.get(data)!));
      }
      case "eth_getLogs": {
        const filter = params[0] as { topics?: (string | null)[] } | undefined;
        const topicBatch = filter?.topics?.[1]?.toLowerCase();
        const found = topicBatch ? byTopic.get(topicBatch) : undefined;
        return found ? [found.event] : slots.map(s => s.event);
      }
      case "eth_getTransactionByHash": {
        const slot = byTx.get(String(params[0]).toLowerCase())!;
        return { ...slot.where, ...slot.v.tx, chainId: "0x64", value: "0x0" };
      }
      case "eth_getTransactionReceipt": {
        const slot = byTx.get(String(params[0]).toLowerCase())!;
        return { ...slot.where, transactionHash: slot.v.tx.hash, from: payer, to: buy.to, status: "0x1", logs: [slot.event] };
      }
      case "eth_getBlockByNumber":
        if (params[0] === "finalized") return { number: "0x15", hash: h("8"), transactions: [] };
        if (params[0] === sample.where.blockNumber)
          return { ...sample.where, number: "0x14", hash: sample.where.blockHash, transactions: slots.map(s => s.v.tx.hash) };
        return { number: "0x1d", timestamp, hash: h("9") };
      default: throw Error("unexpected RPC " + method);
    }
  };
}

class BeeMock {
  readonly objects = new Map<string, Uint8Array>();
  readonly chunks = new Map<string, Uint8Array>();
  readonly socPosts: { signer: string; id: string; payload: string }[] = [];
  readonly filePosts: string[] = [];
  readonly fileStarts: string[] = [];
  readonly batches = new Set<string>();
  readonly stampReplies = new Map<string, unknown>();
  down = false;
  hang = false;
  onHang?: (method: string, path: string) => void;
  beforeFile?: (name: string, signal: AbortSignal) => Promise<void>;
  beforeRead?: (path: string, signal: AbortSignal) => Promise<void>;
  beforeFeed?: (path: string, signal: AbortSignal) => Promise<void>;
  beforeChunk?: (path: string, signal: AbortSignal) => Promise<void>;
  beforeSoc?: (info: { signer: string; id: string; payload: string }) => Promise<void>;

  addSlot(slot: PaidSlot) {
    this.batches.add(slot.batch.slice(2).toLowerCase());
    this.stampReplies.set(slot.stamp, slot.v.bee.stamp);
  }

  async handle(req: LocalRequest, extraHeaders: Record<string, string> = {}): Promise<LocalResponse> {
    const url = new URL(req.url), path = url.pathname;
    if (this.down) return new LocalResponse(null, { status: 503 });
    if (this.hang && (path.startsWith("/bzz") || path.startsWith("/soc/") || path.startsWith("/feeds/") || path.startsWith("/chunks/"))) {
      this.onHang?.(req.method, path);
      return await new Promise<never>(() => {});
    }
    if (req.method === "GET") {
      if (path === "/health") return new LocalResponse(JSON.stringify({ status: "ok" }), { headers: extraHeaders });
      if (path === "/readiness") return new LocalResponse(JSON.stringify({ status: "ready" }), { headers: extraHeaders });
      if (path === "/addresses") return new LocalResponse(JSON.stringify({ ethereum: owner }), { headers: extraHeaders });
      if (path === "/chainstate") return new LocalResponse(JSON.stringify({ block: 30, chainTip: 30 }), { headers: extraHeaders });
      if (path === "/peers") return new LocalResponse(JSON.stringify({ peers: [{}] }), { headers: extraHeaders });
      if (this.stampReplies.has(path))
        return new LocalResponse(JSON.stringify(this.stampReplies.get(path)), { headers: extraHeaders });
      const bzz = /^\/bzz\/([0-9a-f]{64})\/?$/.exec(path);
      if (bzz) {
        if (this.beforeRead) await this.beforeRead(path, req.signal);
        const bytes = this.objects.get(bzz[1]!);
        return bytes ? bytesResponse(bytes, { status: 200, headers: extraHeaders })
          : new LocalResponse(null, { status: 404, headers: extraHeaders });
      }
      const chunk = /^\/chunks\/([0-9a-f]{64})$/.exec(path);
      if (chunk) {
        if (this.beforeChunk) await this.beforeChunk(path, req.signal);
        const bytes = this.chunks.get(chunk[1]!);
        return bytes ? bytesResponse(bytes, { status: 200, headers: extraHeaders })
          : new LocalResponse(null, { status: 404, headers: extraHeaders });
      }
      const feedMatch = /^\/feeds\/([0-9a-f]{40})\/([0-9a-f]{64})$/.exec(path);
      if (feedMatch) {
        if (this.beforeFeed) await this.beforeFeed(path, req.signal);
        const [, signer, topic] = feedMatch;
        let found: { index: string; next: string; payload: Uint8Array } | undefined;
        for (let i = 0; i < 32; i++) {
          const index = i.toString(16).padStart(16, "0");
          const id = keccak256(("0x" + topic + index) as Hex).slice(2);
          const addr = keccak256(("0x" + id + signer) as Hex).slice(2);
          const stored = this.chunks.get(addr);
          if (!stored) break;
          found = { index, next: (i + 1).toString(16).padStart(16, "0"), payload: stored.slice(105) };
        }
        if (!found) return new LocalResponse(null, { status: 404, headers: extraHeaders });
        return bytesResponse(found.payload, {
          status: 200,
          headers: { ...extraHeaders, "content-type": "application/octet-stream", "swarm-feed-index": found.index, "swarm-feed-index-next": found.next },
        });
      }
    }
    if (req.method === "POST" && path === "/pirate-writer/bindings-check") {
      return new LocalResponse(JSON.stringify({ schema: "pirate.bee-proxy-bindings-check/1", writable: true }),
        { headers: { ...extraHeaders, "content-type": "application/json" } });
    }
    if (req.method === "POST" && path === "/bzz") {
      const batch = (req.headers.get("swarm-postage-batch-id") ?? "").replace(/^0x/, "").toLowerCase();
      if (!this.batches.has(batch)) return new LocalResponse(null, { status: 403, headers: extraHeaders });
      const body = new Uint8Array(await req.arrayBuffer());
      const ref = sha256(body);
      const name = url.searchParams.get("name") ?? ref;
      this.fileStarts.push(name);
      if (this.beforeFile) await this.beforeFile(name, req.signal);
      this.objects.set(ref, body);
      this.filePosts.push(name);
      return new LocalResponse(JSON.stringify({ reference: ref }), {
        status: 200, headers: { ...extraHeaders, "content-type": "application/json" },
      });
    }
    if (req.method === "POST" && path.startsWith("/soc/")) {
      const batch = (req.headers.get("swarm-postage-batch-id") ?? "").replace(/^0x/, "").toLowerCase();
      if (!this.batches.has(batch)) return new LocalResponse(null, { status: 403, headers: extraHeaders });
      const [, , signer, id] = path.split("/");
      const sig = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
      if (!signer || !id || !/^[0-9a-f]{130}$/i.test(sig))
        return new LocalResponse(null, { status: 400, headers: extraHeaders });
      const body = new Uint8Array(await req.arrayBuffer());
      const payload = new TextDecoder().decode(body.subarray(8));
      const info = { signer, id, payload };
      if (this.beforeSoc) await this.beforeSoc(info);
      const addr = keccak256(("0x" + id + signer) as Hex).slice(2);
      this.chunks.set(addr, new Uint8Array(Buffer.concat([Buffer.from(id + sig, "hex"), body])));
      this.socPosts.push(info);
      return new LocalResponse(JSON.stringify({ reference: addr }), {
        status: 200, headers: { ...extraHeaders, "content-type": "application/json" },
      });
    }
    return new LocalResponse(null, { status: 403 });
  }
}

async function createSiteBundle() {
  const { profile, config: rawConfig } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const config = { ...rawConfig, learningRecords: a("6") };
  const { communityId, installationId } = config, origin = config.app.origin;
  const postsCode = "0x6000";
  const block = () => ({ number: toHex(51), hash: h("b"), timestamp: toHex(Math.floor(Date.now() / 1000)), transactions: [] });
  const deployment = {
    schema: "pirate.community-deployment/2" as const, origin, name: config.app.label,
    planId: "a".repeat(64), postingPeriod: "synthetic", rpcUrl: "https://rpc.synthetic.invalid",
    ipfsGateways: ["https://ipfs.synthetic.invalid"], managedOrigin: "https://publish.synthetic.invalid",
    directoryProfile: web2ProfileDocument(profile), freshness: { maxSafeBlockAgeSeconds: "300" },
    posts: { address: config.postsContract, runtimeCodeHash: keccak256(postsCode), deploymentBlock: "50" },
  };
  const scope = "a".repeat(64), host = "synthetic-host";
  const original = {
    record: { body: { generation: 1, installationId: host, durableScope: scope,
      draft: { deployment, origin, enrollment: { communityId, installationId } } } },
  };
  const endpoints = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;
  const baseGraph = {
    installationId: host, durableScope: scope, releaseRoot: "/fixture/release", schemaPath: "/fixture/release/workerd.capnp",
    stateRoots: { database: "/fixture/db", objects: "/fixture/objects", jobs: "/fixture/jobs",
      scheduler: "/fixture/scheduler", readiness: "/fixture/readback" },
    socket: "/run/fixture/control.sock", applicationBindings: [], secretBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope }, maintenanceConfiguration: { scope, intervalSeconds: 60 },
    directoryRuntimeBinding: JSON.stringify(deployment), allowedOrigins: [nodeUrl, ...endpoints],
    listenAddress: "localhost:8443", tls: { keyFile: "/fixture/secrets/tls", certificateFile: "/fixture/secrets/cert" },
    migrationPlanFile: "/fixture/plan.json", probePlanFile: "/fixture/probes.json", readbackKeyFile: "/fixture/secrets/readback",
  };
  const { graph: paidGraph } = applyWeb2LiveToGraph(baseGraph, {
    schema: "pirate.web2-live-policy/1", enabled: true, paidOwner: owner, hostWallet,
    swarmNodeUrl: nodeUrl, swarmGatewayUrl: gatewayUrl, feedKeyFile: "/fixture/feed", gnosisRpcUrls: endpoints,
  });
  const { graph: fixedGraph } = applyWeb2LiveToGraph(baseGraph, {
    schema: "pirate.web2-live-policy/1", enabled: true, hostWallet,
    swarmNodeUrl: nodeUrl, swarmGatewayUrl: gatewayUrl, postageBatchId: fixedBatch, feedKeyFile: "/fixture/feed",
  });
  const selected = { generation: 1, originalDigest: nativeDigest(original), feedOwner };
  function renderBindings(mode: "private" | "ordinary" | "off", bootId: string) {
    const graph = mode === "private" ? paidGraph : mode === "ordinary" ? fixedGraph : baseGraph;
    const rendered = renderFullNativeConfig(graph, "serve", bootId, "/fixture/original",
      "/run/fixture/boot-test/serve.sock", true, false, false, false, undefined, undefined,
      mode === "private" ? selected : undefined);
    const application = rendered.split('(name="application",worker=(')[1]!.split("globalOutbound=")[0]!;
    const bindings: Record<string, string> = {
      ...(mode === "off" ? {} : { LIVE_SWARM_FEED_PRIVATE_KEY: feed }),
      NATIVE_APPLICATION_ORIGINAL_JSON: canonical(original),
    };
    for (const match of application.matchAll(/\(name="([A-Z_]+)",text=("(?:[^"\\]|\\.)*")\)/g))
      bindings[match[1]!] = JSON.parse(match[2]!);
    const identity = bindings.NATIVE_LIVE_WRITER_JSON ? JSON.parse(bindings.NATIVE_LIVE_WRITER_JSON) as Record<string, unknown> : undefined;
    return { bindings, identity };
  }

  const app = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import linux from "./services/linux-community.ts";
        import { createPublicResults } from "./services/public-song-feed.ts";
        let clock = Date.now();
        const store = createPublicResults(() => clock);
        export default {
          fetch(request, env, ctx) {
            return linux.fetch(request, env, ctx);
          },
          queue(batch, env, ctx) {
            return linux.queue(batch, env, ctx);
          },
          scheduled(event, env, ctx) {
            const at = typeof event?.scheduledTime === "number" ? event.scheduledTime
              : event?.scheduledTime instanceof Date ? event.scheduledTime.getTime() : 0;
            if (at > clock) clock = at;
            let schedEnv = { ...env, PUBLIC_RESULTS: store };
            const ctl = env.TEST_HANG_CONTROL;
            if (ctl) {
              const rawDb = env.DB, rawMedia = env.MEDIA;
              const rawStmts = new WeakMap();
              const wrapStmt = (stmt, sql) => {
                const isLive = /live_broadcasts|live_swarm_publication/.test(sql);
                const w = new Proxy(stmt, {
                  get(t, p) {
                    if (p === "bind") return (...a) => wrapStmt(t.bind(...a), sql);
                    if (p === "first" || p === "all") return async (...a) => {
                      if (isLive) await ctl.fetch("https://hang.internal/db-read?sql=" + encodeURIComponent(sql.slice(0, 120)));
                      return t[p](...a);
                    };
                    if (p === "run") return async (...a) => {
                      if (isLive) await ctl.fetch("https://hang.internal/db-write?sql=" + encodeURIComponent(sql.slice(0, 120)));
                      return t.run(...a);
                    };
                    const v = Reflect.get(t, p, t);
                    return typeof v === "function" ? v.bind(t) : v;
                  },
                });
                rawStmts.set(w, stmt);
                return w;
              };
              const dbProxy = new Proxy(rawDb, {
                get(t, p) {
                  if (p === "prepare") return (sql) => wrapStmt(t.prepare(sql), sql);
                  if (p === "batch") return async (stmts) => {
                    await ctl.fetch("https://hang.internal/db-write?sql=batch");
                    return t.batch(stmts.map(s => rawStmts.get(s) ?? s));
                  };
                  const v = Reflect.get(t, p, t);
                  return typeof v === "function" ? v.bind(t) : v;
                },
              });
              const mediaProxy = new Proxy(rawMedia, {
                get(t, p) {
                  if (p === "get" || p === "head") return async (key, ...rest) => {
                    if (typeof key === "string" && key.includes("swarm-version/")) {
                      await ctl.fetch("https://hang.internal/bucket-read?op=" + p + "&key=" + encodeURIComponent(key));
                    }
                    return t[p](key, ...rest);
                  };
                  if (p === "put") return async (key, ...rest) => {
                    if (typeof key === "string" && key.includes("swarm-version/")) {
                      await ctl.fetch("https://hang.internal/bucket-write?key=" + encodeURIComponent(key));
                    }
                    return t.put(key, ...rest);
                  };
                  const v = Reflect.get(t, p, t);
                  return typeof v === "function" ? v.bind(t) : v;
                },
              });
              schedEnv = { ...schedEnv, DB: dbProxy, MEDIA: mediaProxy };
            }
            return linux.scheduled(event, schedEnv, ctx);
          },
        };
      `,
    },
    bundle: true, platform: "browser", format: "esm", target: "es2024", external: ["node:*"], write: false,
    plugins: [{
      name: "synthetic-installation",
      setup(b) {
        b.onLoad({ filter: /web2-native-business-binding\.ts$/ }, () => ({ contents: `
          export const web2NativeOriginal = async raw => JSON.parse(raw);
          export const web2NativeUpgrade = async () => { throw Error("unexpected upgrade"); };
          export const web2ApplicationReleaseBody = () => { throw Error("unexpected discussion recovery"); };
        ` }));
        b.onLoad({ filter: /community-web2-configuration-cache\.ts$/ }, () => ({ contents: `
          export const readAndCacheWeb2Configuration = async () => ({
            eligibility: { status: "available" },
            history: [${JSON.stringify(config)}, ${JSON.stringify({ ...config, configurationRevision: 2 })}],
            blockNumber: 51n, blockHash: "${h("b")}",
            configurationEvidence: { log: { blockNumber: 51n, args: { communityId: "${communityId}", revision: 2n } } }
          });
        ` }));
        b.onResolve({ filter: /community-application\.ts$/ }, args =>
          args.importer.endsWith("/linux-community.ts") ? { path: "app-entry", namespace: "fixture" } : undefined);
        b.onLoad({ filter: /^app-entry$/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(), contents: `
          export * from "./services/community-application.ts";
          import { communityQueue as realQueue, communityTick as realTick } from "./services/community-application.ts";
          const forbidden = [
            "COMMUNITY_LIVE_AUTHOR_SERVICE", "COMMUNITY_LIVE_WRITER_SERVICE", "NATIVE_LIVE_WRITER_JSON",
            "LIVE_PRIVATE_WRITER", "LIVE_SWARM_NODE_URL", "LIVE_SWARM_NODE_AUTH_TOKEN", "LIVE_SWARM_FEED_PRIVATE_KEY",
          ];
          export async function communityQueue(batch, env, ...rest) {
            if (forbidden.some(k => k in env)) throw new Error("queue_received_live_handle");
            return realQueue(batch, env, ...rest);
          }
          export async function communityTick(env, recoverLive) {
            if (recoverLive && forbidden.some(k => k in env)) throw new Error("tick_bound_received_live_handle");
            return realTick(env, recoverLive);
          }
        ` }));
        b.onResolve({ filter: /first-song-runtime\.ts$/ }, args =>
          args.importer.endsWith("/community-application.ts") ? { path: "publisher", namespace: "fixture" } : undefined);
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(), contents: `
          export * from "./services/first-song-runtime.ts";
          import { configuredSwarmLiveTransport } from "./services/community-live-swarm.ts";
          export const firstSongRuntime = (env) => ({ liveTransport: configuredSwarmLiveTransport(env) ?? undefined });
        ` }));
      },
    }],
  });

  function readPosts({ id, method, params = [] }: { id: number; method: string; params?: unknown[] }) {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const b = block();
    if (method === "eth_chainId") return ok(toHex(config.chainId));
    if (method === "eth_blockNumber") return ok(toHex(52));
    if (method === "eth_getBlockByNumber" && (params[0] === b.number || params[0] === "safe" || params[0] === "latest")) return ok(b);
    if (method === "eth_getCode") return ok(params[0] === config.postsContract ? postsCode : "0x");
    const input = params[0] as { to?: string; data?: string; address?: string } | undefined;
    if (method === "eth_getLogs" && input?.address === config.postsContract) return ok([]);
    if (method === "eth_call" && input?.to === config.postsContract &&
        input.data === encodeFunctionData({ abi: postsAbi, functionName: "directory" }))
      return ok(encodeFunctionResult({ abi: postsAbi, functionName: "directory", result: config.directory }));
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unexpected fixture read" } };
  }

  return {
    script: app.outputFiles[0]!.text,
    renderBindings,
    origin,
    communityId,
    config,
    deployment,
    scope,
    original,
    endpoints,
    rpcUrl: new URL(deployment.rpcUrl).href,
    readPosts,
  };
}

let cachedBundle: ReturnType<typeof createSiteBundle> | undefined;
const siteBundle = () => (cachedBundle ??= createSiteBundle());

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail("timed out waiting for " + label);
}

const initBytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
const segBytes = (n: number) => new TextEncoder().encode(`segment-media-${n}`);
const livePlaylist = (segments: number[], closed = false) => [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:2",
  '#EXT-X-MAP:URI="init.m4s"',
  ...segments.flatMap(n => [`#EXTINF:2.000,`, `segment-${n}.m4s`]),
  ...(closed ? ["#EXT-X-ENDLIST"] : []),
  "",
].join("\n");

async function seedHostAndOrders(
  mf: Miniflare,
  communityId: string,
  origin: string,
  original: unknown,
  slots: PaidSlot[],
) {
  const { db, media } = await communityRuntime({ runtime: mf, profiles: true });
  await applyCatalogObligations(db);
  const now = Date.now();
  const accountId = crypto.randomUUID(), bindingId = crypto.randomUUID();
  const session = hashText("host session").slice(2), csrf = hashText("csrf").slice(2);
  await db.prepare(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8")).run();
  await db.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT, original_json TEXT)").run();
  await db.batch([
    db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").bind(nativeDigest(original), canonical(original)),
    db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)").bind(accountId, h("c"), now),
    db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)")
      .bind(bindingId, accountId, hostWallet, now),
    db.prepare("INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(hashText(session), communityId, origin, accountId, bindingId, csrf, now + 30 * 86_400_000),
  ]);
  for (const slot of slots) {
    const q = slot.order;
    await db.prepare(`INSERT INTO live_paid_orders
      (community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      communityId, slot.setupId, accountId, hostWallet, owner, payer,
      q.order, q.pricePerBlock, q.perChunk, q.first, q.last, now + 300_000,
    ).run();
    await media.put(liveSetupKey(communityId, slot.setupId), JSON.stringify({
      schema: LIVE_VERSION, id: slot.setupId, communityId, accountId, paidOwner: owner,
      title: "Live set", createdAtMs: now, updatedAtMs: now, replayHours: 72,
    }));
  }
  const host = { origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf };
  return { db, media, accountId, host };
}

async function putFile(
  mf: Miniflare,
  origin: string,
  host: Record<string, string>,
  broadcastId: string,
  captureId: string,
  name: string,
  bytes: Uint8Array,
  contentType: string,
  segmentTiming?: string,
) {
  const res = await mf.dispatchFetch(origin + `/api/live/broadcast/${broadcastId}/file/${name}`, {
    method: "PUT",
    headers: {
      ...host,
      "x-live-capture": captureId,
      "content-type": contentType,
      "content-length": String(bytes.byteLength),
      ...(segmentTiming ? { "x-live-segment-timing": segmentTiming } : {}),
    },
    body: new Uint8Array(bytes) as unknown as NonNullable<Parameters<Miniflare["dispatchFetch"]>[1]>["body"],
  });
  const text = await res.text();
  assert.equal(res.status, 201, `PUT ${name}: ${res.status} ${text}`);
}

async function startAndAdmit(
  mf: Miniflare,
  db: Awaited<ReturnType<Miniflare["getD1Database"]>>,
  origin: string,
  host: Record<string, string>,
  setupId: string,
) {
  const captureId = crypto.randomUUID();
  const go = await mf.dispatchFetch(origin + `/api/live/setup/${setupId}/go-live`, {
    method: "POST",
    headers: { ...host, "x-live-capture": captureId },
  });
  const goText = await go.text();
  assert.equal(go.status, 201, `go-live: ${go.status} ${goText}`);
  const { broadcast } = JSON.parse(goText) as { broadcast: { id: string; postId: string } };
  await putFile(mf, origin, host, broadcast.id, captureId, "init.m4s", initBytes, "video/mp4");
  await putFile(mf, origin, host, broadcast.id, captureId, "segment-1.m4s", segBytes(1), "video/mp4",
    `2.000,${new Date().toISOString()}`);
  await putFile(mf, origin, host, broadcast.id, captureId, "live.m3u8",
    new TextEncoder().encode(livePlaylist([1])), "application/vnd.apple.mpegurl");
  await waitFor(async () => {
    const row = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ admission_state: string }>();
    const pub = await db.prepare("SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ lease_owner: string | null }>();
    return row?.admission_state === "live" && pub?.lease_owner === null;
  }, 10_000, "broadcast admission and lease release");
  return { broadcast, captureId };
}

test("installed private Live scheduled recovery ends abandoned live, survives restart, retires failed start, and closes pending replay", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const root = await mkdtemp(join(tmpdir(), "private-live-sched-"));
  const r2Root = join(root, "r2");
  const d1Root = join(root, "d1");
  let mf: Miniflare | undefined;
  t.after(async () => {
    await mf?.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const setup1 = crypto.randomUUID(), setup2 = crypto.randomUUID(), setup3 = crypto.randomUUID();
  const slots = [
    makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0),
    makePaidSlot(site.communityId, setup2, h("7"), h("8"), 1),
    makePaidSlot(site.communityId, setup3, h("9"), h("a"), 2),
  ];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  for (const slot of slots) bee.addSlot(slot);

  const unexpected: string[] = [];
  let authorProbes = 0, readerReads = 0;

  async function boot(bootChar: string) {
    await mf?.dispose();
    const { bindings, identity } = site.renderBindings("private", bootChar.repeat(64));
    assert(identity);
    const readerProof = hashJson(identity);
    const authorProof = hashJson({ ...identity, role: "author" });
    mf = new Miniflare({
      cf: false, modules: true, script: site.script,
      compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "site" }, d1Persist: d1Root,
      r2Buckets: { MEDIA: "media" }, r2Persist: r2Root,
      bindings,
      serviceBindings: {
        COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
          const path = new URL(req.url).pathname;
          if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
          if (req.method === "GET") {
            readerReads++;
            return bee.handle(req, { [header]: readerProof });
          }
          unexpected.push("reader " + req.method + " " + path);
          return new LocalResponse(null, { status: 403 });
        },
        COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
          const path = new URL(req.url).pathname;
          if (req.method === "HEAD" && path === probe) {
            authorProbes++;
            return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
          }
          return bee.handle(req, { [header]: authorProof });
        },
        UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
        COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
      },
      outboundService: async (req: LocalRequest) => {
        const target = new URL(req.url).origin;
        if (site.endpoints.some(url => url === target) && req.method === "POST") {
          const { id, method, params } = JSON.parse(await req.text());
          return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
        }
        if (req.method === "POST" && req.url === site.rpcUrl) {
          const calls = JSON.parse(await req.text());
          const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
          return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
        }
        unexpected.push("outbound " + req.method + " " + req.url);
        return new LocalResponse(null, { status: 403 });
      },
    });
    return mf;
  }

  await boot("1");
  let { db, host } = await seedHostAndOrders(mf!, site.communityId, site.origin, site.original, slots);
  let tickAt = Date.now() + 60_000;
  const runTick = async () => {
    tickAt += 60_000;
    const worker = await mf!.getWorker();
    const res = await worker.scheduled({ scheduledTime: new Date(tickAt) });
    assert.equal(res.outcome, "ok");
  };

  // 1a. Abandoned live broadcast ends and finishes replay, then next paid Go live works without a second payment.
  const first = await startAndAdmit(mf!, db, site.origin, host, setup1);
  await db.prepare(
    `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
  ).bind(Date.now() - 45_000, first.broadcast.id).run();
  await runTick();

  const row1 = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(first.broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(row1?.admission_state, "ended");
  const json1 = JSON.parse(row1!.broadcast_json) as Record<string, unknown>;
  assert.equal(json1.endReason, "grace_expired");
  assert.equal(json1.replayPending, undefined);
  assert.equal(json1.recovery, undefined);
  const pub1 = await db.prepare(
    "SELECT final_sequence, final_feed_index, lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?",
  ).bind(first.broadcast.id).first<{ final_sequence: number | null; final_feed_index: string | null; lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.ok(pub1?.final_sequence && pub1.final_feed_index);
  assert.equal(pub1?.lease_owner, null);
  assert.equal(pub1?.lease_expires_at_ms, 0);

  const replayRes = await mf!.dispatchFetch(site.origin + `/api/public/live/${first.broadcast.postId}/live.m3u8`);
  const replayText = await replayRes.text();
  assert.equal(replayRes.status, 200, replayText);
  assert(replayText.includes("#EXT-X-ENDLIST"), replayText);
  assert(readerReads > 0);

  // 1b. Next already-paid Go live succeeds without a second payment, and after a server restart with a new bootId recovers cleanly.
  const second = await startAndAdmit(mf!, db, site.origin, host, setup2);
  assert.equal(await db.prepare("SELECT count(*) FROM live_paid_orders").first("count(*)"), 3);
  await db.prepare(
    `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
  ).bind(Date.now() - 45_000, second.broadcast.id).run();

  await boot("2");
  db = await mf!.getD1Database("DB");
  await runTick();

  const row2 = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(second.broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(row2?.admission_state, "ended");
  const json2 = JSON.parse(row2!.broadcast_json) as Record<string, unknown>;
  assert.equal(json2.endReason, "grace_expired");
  assert.equal(json2.replayPending, undefined);
  const replay2 = await mf!.dispatchFetch(site.origin + `/api/public/live/${second.broadcast.postId}/live.m3u8`);
  assert.equal(replay2.status, 200);
  assert((await replay2.text()).includes("#EXT-X-ENDLIST"));

  // 1c. A preparing start whose first file failed ends as unpublished, and the SAME setup can Go live again without a second payment.
  const failedGo = await mf!.dispatchFetch(site.origin + `/api/live/setup/${setup3}/go-live`, {
    method: "POST",
    headers: { ...host, "x-live-capture": crypto.randomUUID() },
  });
  assert.equal(failedGo.status, 201, await failedGo.clone().text());
  const { broadcast: failedBroadcast } = await failedGo.json() as { broadcast: { id: string } };
  await db.prepare(
    `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
  ).bind(Date.now() - 45_000, failedBroadcast.id).run();
  await runTick();

  const failedRow = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(failedBroadcast.id).first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(failedRow?.admission_state, "unpublished");
  assert.equal((JSON.parse(failedRow!.broadcast_json) as { endReason?: string }).endReason, "grace_expired");

  const retryGo = await mf!.dispatchFetch(site.origin + `/api/live/setup/${setup3}/go-live`, {
    method: "POST",
    headers: { ...host, "x-live-capture": crypto.randomUUID() },
  });
  assert.equal(retryGo.status, 201, await retryGo.clone().text());
  const { broadcast: retried } = await retryGo.json() as { broadcast: { id: string } };
  assert.notEqual(retried.id, failedBroadcast.id);
  assert.equal(await db.prepare("SELECT count(*) FROM live_paid_orders").first("count(*)"), 3);

  // 1d. A replayPending broadcast that End could not finish is closed by scheduled.
  await db.prepare("DELETE FROM live_broadcasts WHERE broadcast_id=?").bind(retried.id).run();
  const pendingLive = await startAndAdmit(mf!, db, site.origin, host, setup3);
  const pendingRow = await db.prepare("SELECT broadcast_json, revision FROM live_broadcasts WHERE broadcast_id=?")
    .bind(pendingLive.broadcast.id).first<{ broadcast_json: string; revision: number }>();
  const pendingPub = await db.prepare("SELECT next_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(pendingLive.broadcast.id).first<{ next_sequence: number }>();
  const lastConfirmed = await db.prepare(
    "SELECT MAX(sequence) AS seq FROM live_swarm_publication_events WHERE broadcast_id=? AND kind='playlist' AND status='confirmed'",
  ).bind(pendingLive.broadcast.id).first<{ seq: number }>();
  const pendingJson = {
    ...JSON.parse(pendingRow!.broadcast_json),
    state: "ended", endReason: "grace_expired", endedAtMs: Date.now(), replayPending: true,
    recovery: { source: lastConfirmed!.seq, closing: pendingPub!.next_sequence },
  };
  await db.batch([
    db.prepare("UPDATE live_broadcasts SET admission_state='ended', broadcast_json=?, revision=revision+1 WHERE broadcast_id=?")
      .bind(JSON.stringify(pendingJson), pendingLive.broadcast.id),
    db.prepare("UPDATE live_swarm_publications SET next_sequence=next_sequence+1 WHERE broadcast_id=?")
      .bind(pendingLive.broadcast.id),
  ]);
  await runTick();

  const closedPending = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(pendingLive.broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(closedPending!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const pubPending = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(pendingLive.broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(pubPending?.final_sequence);
  assert(authorProbes > 0);
  assert.deepEqual(unexpected, []);
});

test("short silence, Resume, concurrent End and scheduled never cut off or double-publish, and queue stays without access", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID();
  const slots = [makePaidSlot(site.communityId, setup1, h("5"), h("6"))];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  bee.addSlot(slots[0]!);
  const { bindings, identity } = site.renderBindings("private", "3".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];
  let authorProbes = 0;

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) {
          authorProbes++;
          return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        }
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();
  let tickAt = Date.now() + 60_000;

  // 2c. Queue stays without private Live access (bundle wrapper throws if any Live handle or feed key is present).
  const probesBeforeQueue = authorProbes;
  const queued = await worker.queue("jobs", []);
  assert.equal(queued.outcome, "ok");
  assert.equal(authorProbes, probesBeforeQueue);

  // 2a. Short silence (< 40 s) is never cut off, and Resume continues the Live.
  const { broadcast, captureId } = await startAndAdmit(mf, db, site.origin, host, setup1);
  await db.prepare(
    `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
  ).bind(Date.now() - 15_000, broadcast.id).run();
  tickAt += 60_000;
  assert.equal((await worker.scheduled({ scheduledTime: new Date(tickAt) })).outcome, "ok");
  const stillLive = await db.prepare("SELECT admission_state, revision FROM live_broadcasts WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ admission_state: string; revision: number }>();
  assert.equal(stillLive?.admission_state, "live");

  const resumedCapture = crypto.randomUUID();
  const resumeRes = await mf.dispatchFetch(site.origin + `/api/live/broadcast/${broadcast.id}/resume`, {
    method: "POST",
    headers: { ...host, "x-live-capture": resumedCapture, "content-type": "application/json" },
    body: JSON.stringify({ revision: stillLive!.revision }),
  });
  assert.equal(resumeRes.status, 200, await resumeRes.text());
  assert.notEqual(resumedCapture, captureId);

  // 2b. Concurrent End and scheduled never cut off End, steal its lease, or publish the closing feed slot twice.
  const socBefore = bee.socPosts.length;
  const socEntered = Promise.withResolvers<void>();
  const releaseSoc = Promise.withResolvers<void>();
  bee.beforeSoc = async () => {
    socEntered.resolve();
    await releaseSoc.promise;
  };
  await putFile(mf, site.origin, host, broadcast.id, resumedCapture, "init.m4s", initBytes, "video/mp4");
  await putFile(mf, site.origin, host, broadcast.id, resumedCapture, "segment-1.m4s", segBytes(2), "video/mp4",
    `2.000,${new Date().toISOString()}`);
  const closingPlaylist = [
    "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2",
    '#EXT-X-MAP:URI="init.m4s"', "#EXTINF:2.000,", "segment-1.m4s", "#EXT-X-ENDLIST", "",
  ].join("\n");
  await putFile(mf, site.origin, host, broadcast.id, resumedCapture, "live.m3u8",
    new TextEncoder().encode(closingPlaylist), "application/vnd.apple.mpegurl");

  const probesBeforeEnd = authorProbes;
  const endPromise = mf.dispatchFetch(site.origin + `/api/live/broadcast/${broadcast.id}/end`, {
    method: "POST",
    headers: { ...host, "x-live-capture": resumedCapture, "content-type": "application/json" },
    body: "{}",
  });
  await socEntered.promise;
  // Wait until End has passed author verification and entered finalize() before expiring grace.
  await waitFor(async () => authorProbes > probesBeforeEnd, 5_000, "End author probe");
  await new Promise(resolve => setTimeout(resolve, 150));
  // Even if grace expires while the closing upload holds the lease and End is finalizing,
  // scheduled must not cut off End or double-publish.
  await db.prepare(
    `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
  ).bind(Date.now() - 45_000, broadcast.id).run();
  tickAt += 60_000;
  const tickPromise = worker.scheduled({ scheduledTime: new Date(tickAt) });
  await new Promise(resolve => setTimeout(resolve, 150));
  releaseSoc.resolve();
  bee.beforeSoc = undefined;

  const [endRes, tickRes] = await Promise.all([endPromise, tickPromise]);
  assert.equal(endRes.status, 200, await endRes.text());
  assert.equal(tickRes.outcome, "ok");
  assert.equal(bee.socPosts.length - socBefore, 1, "closing playlist published once");
  const finalPub = await db.prepare(
    "SELECT final_sequence, final_feed_index, lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?",
  ).bind(broadcast.id).first<{ final_sequence: number | null; final_feed_index: string | null; lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.ok(finalPub?.final_sequence);
  assert.equal(finalPub?.final_feed_index, "0000000000000001");
  assert.equal(finalPub?.lease_owner, null);
  assert.equal(finalPub?.lease_expires_at_ms, 0);
  const endedRow = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(endedRow?.admission_state, "ended");
  assert.equal((JSON.parse(endedRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  assert.deepEqual(unexpected, []);
});

test("outages neither fail nor stall scheduled and retry later; holds, reader-only, off and ordinary domains stay protected", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID(), setup2 = crypto.randomUUID();
  const slots = [
    makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0),
    makePaidSlot(site.communityId, setup2, h("7"), h("8"), 1),
  ];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  for (const slot of slots) bee.addSlot(slot);

  const { bindings, identity } = site.renderBindings("private", "4".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const upgradeFiles = new Map<string, string>();
  const unexpected: string[] = [];
  let authorProbes = 0;
  let authorMode: "ok" | "down" | "hang" = "ok";
  let hangEntered = Promise.withResolvers<void>();
  let releaseHang = Promise.withResolvers<void>();

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) {
          authorProbes++;
          if (authorMode === "down") return new LocalResponse(null, { status: 503 });
          if (authorMode === "hang") {
            hangEntered.resolve();
            await releaseHang.promise;
            return new LocalResponse(null, { status: 503 });
          }
          return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        }
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async (req: LocalRequest) => {
        const name = new URL(req.url).pathname.slice(1);
        const body = upgradeFiles.get(name);
        return body === undefined
          ? new LocalResponse("not found", { status: 404 })
          : new LocalResponse(body, { status: 200, headers: { "content-type": "application/json" } });
      },
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();
  let tickAt = Date.now() + 60_000;
  const runTick = async () => {
    tickAt += 60_000;
    const res = await worker.scheduled({ scheduledTime: new Date(tickAt) });
    assert.equal(res.outcome, "ok");
  };

  // Start and abandon broadcast 1.
  const first = await startAndAdmit(mf, db, site.origin, host, setup1);
  await db.prepare(
    `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
  ).bind(Date.now() - 45_000, first.broadcast.id).run();

  // 3d. Upgrade hold: must not probe author or end the broadcast.
  upgradeFiles.set(UPGRADE_JOURNAL, JSON.stringify({ phase: "starting" }));
  const probesBeforeUpgrade = authorProbes;
  await runTick();
  assert.equal(authorProbes, probesBeforeUpgrade);
  assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(first.broadcast.id).first("admission_state"), "live");
  upgradeFiles.delete(UPGRADE_JOURNAL);

  // 3e. Return hold: must not probe author or end the broadcast until broadcasts are released.
  const returnId = "d".repeat(64);
  upgradeFiles.set(RETURN_HOLD, JSON.stringify({
    schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId,
  }));
  const probesBeforeReturn = authorProbes;
  await runTick();
  assert.equal(authorProbes, probesBeforeReturn);
  assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(first.broadcast.id).first("admission_state"), "live");
  await db.prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)").bind(
    `communityReturn:${returnId}:broadcasts`, JSON.stringify({ releasedAt: Date.now() }),
  ).run();

  // 3a. Author hanging: sibling work (sign_in_cleanup deleting an expired login_challenges row) finishes
  // without waiting for the hanging author, scheduled succeeds as a whole, and retry succeeds once author returns.
  await db.prepare(
    `INSERT INTO login_challenges(challenge_id, community_id, community_origin, subject, message, expires_at)
     VALUES(?, ?, ?, ?, 'expired', ?)`,
  ).bind(h("f"), site.communityId, site.origin, hostWallet, Date.now() - 40 * 86_400_000).run();
  authorMode = "hang";
  hangEntered = Promise.withResolvers<void>();
  releaseHang = Promise.withResolvers<void>();
  tickAt += 60_000;
  const hangingTick = worker.scheduled({ scheduledTime: new Date(tickAt) });
  await hangEntered.promise;
  // Sibling job finishes while author probe is still held.
  await waitFor(async () => {
    const left = await db.prepare("SELECT count(*) AS n FROM login_challenges WHERE challenge_id=?")
      .bind(h("f")).first<{ n: number }>();
    return left?.n === 0;
  }, 5_000, "sign_in_cleanup while author hangs");
  releaseHang.resolve();
  assert.equal((await hangingTick).outcome, "ok");
  assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(first.broadcast.id).first("admission_state"), "live");

  // Author recovers -> next tick ends broadcast 1 and finishes its replay.
  authorMode = "ok";
  await runTick();
  assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(first.broadcast.id).first("admission_state"), "ended");
  const firstPub = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(first.broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(firstPub?.final_sequence);

  // 3b. Storage (Bee) away while author is up: scheduled succeeds, ends abandoned broadcast 2 as replayPending,
  // and finishes its replay on the next tick once storage returns.
  upgradeFiles.delete(RETURN_HOLD);
  const second = await startAndAdmit(mf, db, site.origin, host, setup2);
  await db.prepare(
    `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
  ).bind(Date.now() - 45_000, second.broadcast.id).run();
  bee.down = true;
  await runTick();
  const pendingRow = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(second.broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(pendingRow?.admission_state, "ended");
  assert.equal((JSON.parse(pendingRow!.broadcast_json) as { replayPending?: boolean }).replayPending, true);

  bee.down = false;
  await runTick();
  const finishedRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(second.broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(finishedRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const secondPub = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(second.broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(secondPub?.final_sequence);
  assert.deepEqual(unexpected, []);

  // 3c. Reader-only private site (no COMMUNITY_LIVE_AUTHOR_SERVICE) and site with Live switched off:
  // neither probes reader/author nor makes outbound Live calls.
  for (const mode of ["reader-only", "off"] as const) {
    let readerCalls = 0, outCalls = 0;
    const rendered = site.renderBindings(mode === "off" ? "off" : "private", "5".repeat(64));
    const isolated = new Miniflare({
      cf: false, modules: true, script: site.script,
      compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      bindings: rendered.bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
      serviceBindings: {
        ...(mode === "reader-only" ? {
          COMMUNITY_LIVE_WRITER_SERVICE: async () => { readerCalls++; return new LocalResponse(null, { status: 403 }); },
        } : {}),
        COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
      },
      outboundService: async (req: LocalRequest) => {
        if (req.method === "POST" && req.url === site.rpcUrl) {
          const calls = JSON.parse(await req.text());
          const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
          return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
        }
        outCalls++;
        return new LocalResponse(null, { status: 403 });
      },
    });
    try {
      const { db: isoDb } = await seedHostAndOrders(isolated, site.communityId, site.origin, site.original, []);
      await isoDb.prepare(`INSERT INTO live_broadcasts
        (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,revision,created_at_ms,updated_at_ms)
        VALUES(?,?,?,?,?,?,'live',?,0,?,?)`).bind(
        site.communityId, crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), h("1"), "set-1",
        JSON.stringify({
          schema: "pirate.community-live-broadcast/1", id: crypto.randomUUID(), setupId: crypto.randomUUID(),
          accountId: crypto.randomUUID(), communityId: site.communityId, postId: h("1"), slug: "set-1",
          postPath: "/posts/set-1/", title: "Set", state: "live", startedAtMs: Date.now() - 60_000,
          hostCapture: { id: crypto.randomUUID(), lastAtMs: Date.now() - 50_000 },
          replayUntilMs: Date.now() + 72 * 3_600_000, playlistPath: "live.m3u8", mediaTransport: "swarm",
          createdAtMs: Date.now() - 60_000, updatedAtMs: Date.now() - 60_000,
        }), Date.now() - 60_000, Date.now() - 60_000,
      ).run();
      const isoWorker = await isolated.getWorker();
      assert.equal((await isoWorker.scheduled({ scheduledTime: new Date(Date.now() + 120_000) })).outcome, "ok");
      assert.equal(readerCalls, 0);
      assert.equal(outCalls, 0);
    } finally {
      await isolated.dispose();
    }
  }

  // 3f. Ordinary domain (non-private Live with ordinary Swarm settings) still recovers unchanged over outbound fetch.
  const ordinaryBee = new BeeMock();
  ordinaryBee.batches.add(fixedBatch);
  const ordinary = site.renderBindings("ordinary", "6".repeat(64));
  const ordinaryMf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings: ordinary.bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      if (new URL(req.url).origin === nodeUrl) return ordinaryBee.handle(req);
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      return new LocalResponse(null, { status: 403 });
    },
  });
  try {
    const { db: ordDb, media: ordMedia, accountId: ordAccount, host: ordHost } =
      await seedHostAndOrders(ordinaryMf, site.communityId, site.origin, site.original, []);
    const ordSetup = crypto.randomUUID();
    await ordMedia.put(liveSetupKey(site.communityId, ordSetup), JSON.stringify({
      schema: LIVE_VERSION, id: ordSetup, communityId: site.communityId, accountId: ordAccount,
      title: "Ordinary set", createdAtMs: Date.now(), updatedAtMs: Date.now(), replayHours: 72,
    }));
    const started = await startAndAdmit(ordinaryMf, ordDb, site.origin, ordHost, ordSetup);
    await ordDb.prepare(
      `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?`,
    ).bind(Date.now() - 45_000, started.broadcast.id).run();
    const ordWorker = await ordinaryMf.getWorker();
    assert.equal((await ordWorker.scheduled({ scheduledTime: new Date(Date.now() + 120_000) })).outcome, "ok");
    const ordEnded = await ordDb.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
      .bind(started.broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
    assert.equal(ordEnded?.admission_state, "ended");
    assert.equal((JSON.parse(ordEnded!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
    assert(ordinaryBee.socPosts.some(p => p.payload.includes("#EXT-X-ENDLIST")));
  } finally {
    await ordinaryMf.dispose();
  }
});

async function seedPendingSegments(
  db: Awaited<ReturnType<Miniflare["getD1Database"]>>,
  media: { put(key: string, value: Uint8Array, options?: Record<string, unknown>): Promise<unknown> },
  communityId: string,
  broadcastId: string,
  fromSegment: number,
  toSegment: number,
  durationSeconds: number,
  receivedAtMs: number,
  addUnsentPlaylist = false,
  continuationBeforeSegment?: number,
) {
  const pub = await db.prepare("SELECT next_sequence FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?")
    .bind(communityId, broadcastId).first<{ next_sequence: number }>();
  assert(pub, "publication row must exist");
  let seq = pub.next_sequence;
  const statements: ReturnType<typeof db.prepare>[] = [];
  for (let seg = fromSegment; seg <= toSegment; seg++) {
    if (continuationBeforeSegment === seg) {
      const initDigest = sha256(initBytes);
      const initName = "init-r1.m4s";
      const initKey = `live/${communityId}/broadcast/${broadcastId}/swarm-version/${String(seq).padStart(8, "0")}/${initName}`;
      await media.put(initKey, initBytes, {
        httpMetadata: { contentType: "video/mp4" },
        customMetadata: { ingestsha256: initDigest },
      });
      statements.push(db.prepare(
        `INSERT INTO live_swarm_publication_events
         (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256)
         VALUES (?,?,?,?,'media','pending',?,?,0,?)`,
      ).bind(communityId, broadcastId, seq, initName, initBytes.byteLength, receivedAtMs, initDigest));
      seq++;
    }
    const bytes = segBytes(seg);
    const digest = sha256(bytes);
    const name = `segment-${seg}.m4s`;
    const key = `live/${communityId}/broadcast/${broadcastId}/swarm-version/${String(seq).padStart(8, "0")}/${name}`;
    const timing = `${durationSeconds}.000,${new Date(receivedAtMs + seg * 1000).toISOString()}`;
    await media.put(key, bytes, {
      httpMetadata: { contentType: "video/mp4" },
      customMetadata: { ingestsha256: digest, orderedsegment: "1", segmenttiming: timing },
    });
    statements.push(db.prepare(
      `INSERT INTO live_swarm_publication_events
       (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256)
       VALUES (?,?,?,?,'media','pending',?,?,0,?)`,
    ).bind(communityId, broadcastId, seq, name, bytes.byteLength, receivedAtMs, digest));
    seq++;
  }
  if (addUnsentPlaylist) {
    const allSegments = Array.from({ length: toSegment }, (_, i) => i + 1);
    const bytes = new TextEncoder().encode(livePlaylist(allSegments));
    const digest = sha256(bytes);
    const key = `live/${communityId}/broadcast/${broadcastId}/swarm-version/${String(seq).padStart(8, "0")}/live.m3u8`;
    await media.put(key, bytes, {
      httpMetadata: { contentType: "application/vnd.apple.mpegurl" },
      customMetadata: { ingestsha256: digest },
    });
    statements.push(db.prepare(
      `INSERT INTO live_swarm_publication_events
       (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256)
       VALUES (?,?,?,'live.m3u8','playlist','pending',?,?,0,?)`,
    ).bind(communityId, broadcastId, seq, bytes.byteLength, receivedAtMs, digest));
    seq++;
  }
  statements.push(db.prepare(
    "UPDATE live_swarm_publications SET next_sequence=? WHERE community_id=? AND broadcast_id=?",
  ).bind(seq, communityId, broadcastId));
  for (let i = 0; i < statements.length; i += 40) {
    await db.batch(statements.slice(i, i + 40));
  }
}

test("living Live with slow storage and backlog is left alone by scheduled; upload, Resume and End succeed", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID(), setup2 = crypto.randomUUID(), setup3 = crypto.randomUUID();
  const slots = [
    makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0),
    makePaidSlot(site.communityId, setup2, h("7"), h("8"), 1),
    makePaidSlot(site.communityId, setup3, h("9"), h("a"), 2),
  ];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  for (const slot of slots) bee.addSlot(slot);
  const { bindings, identity } = site.renderBindings("private", "7".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];
  let authorProbes = 0;

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) {
          authorProbes++;
          return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        }
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, media, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();
  let tickAt = Date.now() + 60_000;

  // 4a. Living Live alone with slow storage and an aged backlog: scheduled touches nothing.
  const living = await startAndAdmit(mf, db, site.origin, host, setup1);
  await seedPendingSegments(db, media, site.communityId, living.broadcast.id, 2, 3, 2, Date.now() - 10_000);
  bee.beforeFile = async () => { await new Promise(resolve => setTimeout(resolve, 1_200)); };
  const probesBefore = authorProbes;
  const filesBefore = bee.fileStarts.length;
  const startedAt = Date.now();
  tickAt += 60_000;
  assert.equal((await worker.scheduled({ scheduledTime: new Date(tickAt) })).outcome, "ok");
  assert.ok(Date.now() - startedAt < 2_500, "scheduled must not wait for slow storage on a living Live");
  assert.equal(authorProbes, probesBefore, "scheduled must not probe author when only a living Live exists");
  assert.equal(bee.fileStarts.length, filesBefore, "scheduled must not start uploads for a living Live");
  const pubAfter = await db.prepare("SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(living.broadcast.id).first<{ lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.equal(pubAfter?.lease_owner, null);
  assert.equal(pubAfter?.lease_expires_at_ms, 0);
  const stillPending = await db.prepare(
    "SELECT count(*) AS n FROM live_swarm_publication_events WHERE broadcast_id=? AND path IN ('segment-2.m4s','segment-3.m4s') AND status='pending'",
  ).bind(living.broadcast.id).first<{ n: number }>();
  assert.equal(stillPending?.n, 2);

  // 4b. With slow storage and concurrent scheduled runs, host upload, Resume and End all succeed.
  // Also place an ended replayPending broadcast in D1 so scheduled DOES run transport.recover().
  bee.beforeFile = async () => { await new Promise(resolve => setTimeout(resolve, 400)); };
  const livingRow = await db.prepare("SELECT revision FROM live_broadcasts WHERE broadcast_id=?")
    .bind(living.broadcast.id).first<{ revision: number }>();
  tickAt += 60_000;
  const [putOutcome, tick1] = await Promise.all([
    putFile(mf, site.origin, host, living.broadcast.id, living.captureId, "segment-4.m4s", segBytes(4), "video/mp4",
      `2.000,${new Date().toISOString()}`),
    worker.scheduled({ scheduledTime: new Date(tickAt) }),
  ]);
  void putOutcome;
  assert.equal(tick1.outcome, "ok");

  // Resume succeeds even while slow storage is active and scheduled runs concurrently.
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 15_000, living.broadcast.id).run();
  const resumedCapture = crypto.randomUUID();
  tickAt += 60_000;
  const [resumeRes, tick2] = await Promise.all([
    mf.dispatchFetch(site.origin + `/api/live/broadcast/${living.broadcast.id}/resume`, {
      method: "POST",
      headers: { ...host, "x-live-capture": resumedCapture, "content-type": "application/json" },
      body: JSON.stringify({ revision: livingRow!.revision }),
    }),
    worker.scheduled({ scheduledTime: new Date(tickAt) }),
  ]);
  assert.equal(tick2.outcome, "ok");
  assert.equal(resumeRes.status, 200, await resumeRes.text());

  // Upload continuation and End concurrently with scheduled.
  await putFile(mf, site.origin, host, living.broadcast.id, resumedCapture, "init.m4s", initBytes, "video/mp4");
  await putFile(mf, site.origin, host, living.broadcast.id, resumedCapture, "segment-1.m4s", segBytes(5), "video/mp4",
    `2.000,${new Date().toISOString()}`);
  const closing = [
    "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2",
    '#EXT-X-MAP:URI="init.m4s"', "#EXTINF:2.000,", "segment-1.m4s", "#EXT-X-ENDLIST", "",
  ].join("\n");
  await putFile(mf, site.origin, host, living.broadcast.id, resumedCapture, "live.m3u8",
    new TextEncoder().encode(closing), "application/vnd.apple.mpegurl");
  tickAt += 60_000;
  const [endRes, tick3] = await Promise.all([
    mf.dispatchFetch(site.origin + `/api/live/broadcast/${living.broadcast.id}/end`, {
      method: "POST",
      headers: { ...host, "x-live-capture": resumedCapture, "content-type": "application/json" },
      body: "{}",
    }),
    worker.scheduled({ scheduledTime: new Date(tickAt) }),
  ]);
  assert.equal(tick3.outcome, "ok");
  assert.equal(endRes.status, 200, await endRes.text());
  const sealed = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(living.broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(sealed?.final_sequence);

  // 4c. Living Live with a failed feed intent beside an owed replay: scheduled closes the owed replay
  // and does NOT reopen the living Live's failed intent or acquire its lease.
  bee.beforeFile = undefined;
  const owed = await startAndAdmit(mf, db, site.origin, host, setup2);
  const owedRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(owed.broadcast.id).first<{ broadcast_json: string }>();
  const owedPub = await db.prepare("SELECT next_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(owed.broadcast.id).first<{ next_sequence: number }>();
  const owedLast = await db.prepare(
    "SELECT MAX(sequence) AS seq FROM live_swarm_publication_events WHERE broadcast_id=? AND kind='playlist' AND status='confirmed'",
  ).bind(owed.broadcast.id).first<{ seq: number }>();
  await db.batch([
    db.prepare("UPDATE live_broadcasts SET admission_state='ended', broadcast_json=?, revision=revision+1 WHERE broadcast_id=?")
      .bind(JSON.stringify({
        ...JSON.parse(owedRow!.broadcast_json),
        state: "ended", endReason: "grace_expired", endedAtMs: Date.now(), replayPending: true,
        recovery: { source: owedLast!.seq, closing: owedPub!.next_sequence },
      }), owed.broadcast.id),
    db.prepare("UPDATE live_swarm_publications SET next_sequence=next_sequence+1 WHERE broadcast_id=?")
      .bind(owed.broadcast.id),
  ]);

  const living2 = await startAndAdmit(mf, db, site.origin, host, setup3);
  const pub2 = await db.prepare("SELECT next_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(living2.broadcast.id).first<{ next_sequence: number }>();
  await db.batch([
    db.prepare(
      `INSERT INTO live_swarm_publication_events
       (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,feed_index,payload_sha256,error)
       VALUES (?,?,?,'live.m3u8','playlist','failed',10,?,3,'0000000000000001',?,'fixture_failed_intent')`,
    ).bind(site.communityId, living2.broadcast.id, pub2!.next_sequence, Date.now() - 10_000, h("e").slice(2)),
    db.prepare("UPDATE live_swarm_publications SET next_sequence=next_sequence+1 WHERE broadcast_id=?")
      .bind(living2.broadcast.id),
  ]);
  tickAt += 60_000;
  assert.equal((await worker.scheduled({ scheduledTime: new Date(tickAt) })).outcome, "ok");

  const owedClosed = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(owed.broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(owedClosed!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const failedIntent = await db.prepare(
    "SELECT status FROM live_swarm_publication_events WHERE broadcast_id=? AND sequence=?",
  ).bind(living2.broadcast.id, pub2!.next_sequence).first<{ status: string }>();
  assert.equal(failedIntent?.status, "failed", "scheduled must not reopen a living Live's failed intent");
  const living2Pub = await db.prepare("SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(living2.broadcast.id).first<{ lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.equal(living2Pub?.lease_owner, null);
  assert.equal(living2Pub?.lease_expires_at_ms, 0);
  assert.deepEqual(unexpected, []);
});

test("hanging storage ends the scheduled round well below the 30 s maintenance lease while drawing goes on", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID();
  const slots = [makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0)];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  bee.addSlot(slots[0]!);

  // Wire real maintainWeb2Drawing on the same installed site.
  const drawingKey = hashText("public drawing fixture key for hanging storage test");
  const drawingAccount = privateKeyToAccount(drawingKey);
  const drawingWallet = drawingAccount.address.toLowerCase() as Hex;
  const authFixture = installedAuthorityFixture();
  const learning = {
    ...authFixture.learning,
    contract: site.config.learningRecords,
    karaokeOperator: {
      ...authFixture.learning.karaokeOperator,
      origin: site.origin,
      issuerAddress: site.config.publisher,
      communityAddress: site.config.controller,
      rpcUrl: "https://carrot.megaeth.com/rpc",
    },
  };
  const drawingOfferId = "offer-hanging-storage-1";
  const drawingCommitment = hashText("drawing-open-commitment-1");
  const drawingNow = Date.now();
  const drawingCutoffAt = drawingNow + 7_200_000;
  const drawingDelayMs = authFixture.profile.quicknet!.delayMs;
  const drawingTerms = {
    offerId: drawingOfferId,
    drawingId: String(1n + (BigInt(drawingCutoffAt + drawingDelayMs) - 1692803367000n + 2999n) / 3000n),
    songKey: h("f"),
    opensAt: drawingNow + 3_600_000,
    cutoffAt: drawingCutoffAt,
    ticketIds: [],
    resultSources: [quicknetOffchainSource({
      operator: learning.karaokeOperator.address,
      issuer: site.config.publisher,
      contract: site.config.learningRecords,
      token: learning.karaokeOperator.paymentToken,
    })],
  };
  const drawingRawTx = await drawingAccount.signTransaction({
    type: "eip1559",
    chainId: 6343,
    nonce: 0,
    to: drawingWallet,
    value: 0n,
    data: drawingCommitment,
    gas: 150_000n,
    maxFeePerGas: 30_000_000n,
    maxPriorityFeePerGas: 0n,
  });
  const drawingTxHash = keccak256(drawingRawTx);
  const rewardsProfile = {
    ...authFixture.profile,
    rpcUrl: "https://carrot.megaeth.com/rpc",
    drawingWallet,
    resultSourceHash: quicknetOffchainSource({
      operator: learning.karaokeOperator.address,
      issuer: site.config.publisher,
      contract: site.config.learningRecords,
      token: learning.karaokeOperator.paymentToken,
    }),
  };
  const practiceRelease = buildWeb2PrivatePracticeFromPolicy(site.deployment, site.scope, {
    schema: "pirate.web2-private-practice-policy/1",
    learning,
    rewards: { profile: rewardsProfile, drawingKeyFile: "/fixture/drawing.key" },
  });
  const practiceBindings = Object.fromEntries(
    practiceRelease.applicationBindings.flatMap(b => typeof b.text === "string" ? [[b.name, b.text] as const] : []),
  );
  const remoteOperator = Object.fromEntries(
    practiceRelease.actors.find(actor => actor.service === learning.karaokeOperator.service)!.bindings
      .flatMap(b => typeof b.text === "string" ? [[b.name, b.text] as const] : []),
  );

  const { bindings, identity } = site.renderBindings("private", "8".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];
  let drawingSubmissions = 0;

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings: {
      ...bindings,
      ...practiceBindings,
      SPEECH_BUDGET: {},
      DRAWING_SIGNER_PRIVATE_KEY: drawingKey,
      KARAOKE_SIGNER_PRIVATE_KEY: hashText("inert karaoke signer"),
    },
    d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        return bee.handle(req, { [header]: authorProof });
      },
      KARAOKE_OPERATOR: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (path === "/practice-cleanup") return new LocalResponse("{}", { headers: { "content-type": "application/json" } });
        if (path === "/quicknet-karaoke-authority") {
          const res = quicknetOperatorAuthority(remoteOperator as Parameters<typeof quicknetOperatorAuthority>[0]);
          return new LocalResponse(await res.text(), { status: res.status, headers: { "content-type": "application/json" } });
        }
        return new LocalResponse("{}", { headers: { "content-type": "application/json" } });
      },
      UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && (req.url === site.rpcUrl || req.url === "https://carrot.megaeth.com/rpc")) {
        const calls = JSON.parse(await req.text());
        const handleRpc = (call: { id: number; method: string; params?: unknown[] }) => {
          if (call.method === "eth_chainId") return { jsonrpc: "2.0", id: call.id, result: "0x18c7" };
          if (call.method === "eth_getTransactionCount") return { jsonrpc: "2.0", id: call.id, result: "0x0" };
          if (call.method === "eth_getTransactionByHash" || call.method === "eth_getTransactionReceipt")
            return { jsonrpc: "2.0", id: call.id, result: null };
          if (call.method === "eth_getBlockByNumber") {
            return {
              jsonrpc: "2.0",
              id: call.id,
              result: {
                number: "0x10",
                hash: h("b"),
                parentHash: h("a"),
                timestamp: toHex(Math.floor(Date.now() / 1_000)),
                baseFeePerGas: "0x100000",
                transactions: [],
              },
            };
          }
          if (call.method === "eth_sendRawTransaction") {
            if (call.params?.[0] === drawingRawTx) drawingSubmissions++;
            return { jsonrpc: "2.0", id: call.id, result: drawingTxHash };
          }
          return site.readPosts(call);
        };
        const reply = Array.isArray(calls) ? calls.map(handleRpc) : handleRpc(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, media, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  for (const file of ["0011_manual_rewards.sql", "0014_reward_closure_snapshots.sql",
    "0024_reward_claim_expiry.sql", "0030_quicknet.sql", "0032_drawing_sender.sql"]) {
    const sql = await readFile(`apps/community-wizard/infra/migrations/${file}`, "utf8");
    const stmts = sql.replace(/--[^\n]*/g, "").split(";").map(s => s.trim()).filter(Boolean);
    if (stmts.length) await db.batch(stmts.map(s => db.prepare(s)));
  }
  await db.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES(?,?)")
    .bind(rewardsProfile.programId, hashJson(rewardsProfile)).run();
  await db.prepare(
    `INSERT INTO reward_anchor_slots(sender,program_id,offer_id,commitment,opening_nonce,seal_nonce)
     VALUES(?,?,?,?,'0','1')`,
  ).bind(drawingWallet, rewardsProfile.programId, drawingOfferId, drawingCommitment).run();
  await db.prepare(
    `INSERT INTO reward_drawing_intents(sender,nonce,program_id,offer_id,kind,commitment,terms_json,hash,raw,prepared_at)
     VALUES(?,'0',?,?,'open',?,?,?,?,?)`,
  ).bind(
    drawingWallet, rewardsProfile.programId, drawingOfferId, drawingCommitment,
    JSON.stringify(drawingTerms), drawingTxHash, drawingRawTx, drawingNow,
  ).run();

  const worker = await mf.getWorker();
  const started = await startAndAdmit(mf, db, site.origin, host, setup1);
  await seedPendingSegments(db, media, site.communityId, started.broadcast.id, 2, 2, 2, Date.now() - 10_000);
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, started.broadcast.id).run();

  // Storage accepts every request and never answers, ignoring AbortSignal.
  const hangEntered = Promise.withResolvers<void>();
  bee.hang = true;
  bee.onHang = () => hangEntered.resolve();

  let tickAt = Date.now() + 60_000;
  const round1Start = Date.now();
  const round1Promise = worker.scheduled({ scheduledTime: new Date(tickAt) });
  await hangEntered.promise;
  // Drawing completes its own ManagedDrawings.tick() effect without waiting for the hanging storage.
  await waitFor(async () => drawingSubmissions > 0, 5_000, "drawing submitted its opening transaction while storage hung");
  const drawingElapsed = Date.now() - round1Start;
  assert.ok(drawingElapsed < 5_000, `drawing took ${drawingElapsed} ms while storage hung`);

  const round1 = await round1Promise;
  const round1Elapsed = Date.now() - round1Start;
  assert.equal(round1.outcome, "ok");
  assert.ok(round1Elapsed < 22_000, `hanging round took ${round1Elapsed} ms, must end well below 30 s lease`);

  const row1 = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(started.broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(row1?.admission_state, "ended");
  assert.equal((JSON.parse(row1!.broadcast_json) as { replayPending?: boolean }).replayPending, true);
  const pub1 = await db.prepare("SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(started.broadcast.id).first<{ lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.equal(pub1?.lease_owner, null);
  assert.equal(pub1?.lease_expires_at_ms, 0);

  // Next round runs drawing cleanly again while storage still hangs, and still ends well below 30 s.
  const drawingBeforeRound2 = drawingSubmissions;
  tickAt += 60_000;
  const round2Start = Date.now();
  const round2 = await worker.scheduled({ scheduledTime: new Date(tickAt) });
  assert.equal(round2.outcome, "ok");
  assert.ok(Date.now() - round2Start < 22_000, "second hanging round must end well below 30 s lease");
  assert.ok(drawingSubmissions > drawingBeforeRound2, "drawing must continue submitting on the next round");

  // Once storage returns, the next tick finishes segment-2 and closes the replay.
  bee.hang = false;
  bee.onHang = undefined;
  tickAt += 60_000;
  assert.equal((await worker.scheduled({ scheduledTime: new Date(tickAt) })).outcome, "ok");
  const finished = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(started.broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(finished!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const replay = await mf.dispatchFetch(site.origin + `/api/public/live/${started.broadcast.postId}/live.m3u8`);
  const replayText = await replay.text();
  assert.equal(replay.status, 200, replayText);
  assert(replayText.includes("#EXT-X-ENDLIST"));
  assert.deepEqual(unexpected, []);
});

test("abandoned Live with an hour of backlog ends its replay over several rounds without starving other replays", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID(), setup2 = crypto.randomUUID();
  const slots = [
    makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0),
    makePaidSlot(site.communityId, setup2, h("7"), h("8"), 1),
  ];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  for (const slot of slots) bee.addSlot(slot);
  const { bindings, identity } = site.renderBindings("private", "9".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, media, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();

  // Create a second owed replay first, then give it a newer updated_at_ms so it starts behind the backlog replay.
  const owed = await startAndAdmit(mf, db, site.origin, host, setup2);
  const owedRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(owed.broadcast.id).first<{ broadcast_json: string }>();
  const owedPub = await db.prepare("SELECT next_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(owed.broadcast.id).first<{ next_sequence: number }>();
  const owedLast = await db.prepare(
    "SELECT MAX(sequence) AS seq FROM live_swarm_publication_events WHERE broadcast_id=? AND kind='playlist' AND status='confirmed'",
  ).bind(owed.broadcast.id).first<{ seq: number }>();
  await db.batch([
    db.prepare("UPDATE live_broadcasts SET admission_state='ended', broadcast_json=?, revision=revision+1, updated_at_ms=? WHERE broadcast_id=?")
      .bind(JSON.stringify({
        ...JSON.parse(owedRow!.broadcast_json),
        state: "ended", endReason: "grace_expired", endedAtMs: Date.now(), replayPending: true,
        recovery: { source: owedLast!.seq, closing: owedPub!.next_sequence },
      }), Date.now() - 1_000, owed.broadcast.id),
    db.prepare("UPDATE live_swarm_publications SET next_sequence=next_sequence+1 WHERE broadcast_id=?")
      .bind(owed.broadcast.id),
  ]);

  // Abandoned Live with an hour of backlog: 120 pending 30-second segments (= 3,600 s = 1 hour)
  // plus a continuation init-r1.m4s placed right across the 32-head batch boundary (between segment 33 and 34).
  const backlog = await startAndAdmit(mf, db, site.origin, host, setup1);
  await seedPendingSegments(db, media, site.communityId, backlog.broadcast.id, 2, 121, 30, Date.now() - 3_600_000, true, 34);
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, backlog.broadcast.id).run();

  // 1.8 s per segment file upload with 8 parallel lanes => ~40-48 segments per 11 s intake window => 3 rounds.
  const uploadedCounts = new Map<string, number>();
  bee.beforeFile = async (name) => {
    if (name.startsWith("segment-")) {
      uploadedCounts.set(name, (uploadedCounts.get(name) ?? 0) + 1);
      await new Promise(resolve => setTimeout(resolve, 1_800));
    }
  };

  let tickAt = Date.now() + 60_000;
  const confirmedCounts: number[] = [];
  let rounds = 0;
  let owedClosedAtRound = 0;
  for (let i = 1; i <= 6; i++) {
    rounds = i;
    tickAt += 60_000;
    const t0 = Date.now();
    const res = await worker.scheduled({ scheduledTime: new Date(tickAt) });
    const elapsed = Date.now() - t0;
    assert.equal(res.outcome, "ok");
    assert.ok(elapsed < 22_000, `round ${i} took ${elapsed} ms, must end well below 30 s lease`);

    const pub = await db.prepare("SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
      .bind(backlog.broadcast.id).first<{ lease_owner: string | null; lease_expires_at_ms: number }>();
    assert.equal(pub?.lease_owner, null, `round ${i} left lease behind`);
    assert.equal(pub?.lease_expires_at_ms, 0);

    const confirmed = await db.prepare(
      "SELECT count(*) AS n FROM live_swarm_publication_events WHERE broadcast_id=? AND kind='media' AND status='confirmed'",
    ).bind(backlog.broadcast.id).first<{ n: number }>();
    confirmedCounts.push(confirmed!.n);

    if (!owedClosedAtRound) {
      const owedState = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
        .bind(owed.broadcast.id).first<{ broadcast_json: string }>();
      if ((JSON.parse(owedState!.broadcast_json) as { replayPending?: boolean }).replayPending === undefined) {
        owedClosedAtRound = i;
      }
    }

    const row = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
      .bind(backlog.broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
    assert.equal(row?.admission_state, "ended");
    if ((JSON.parse(row!.broadcast_json) as { replayPending?: boolean }).replayPending === undefined) break;
  }

  assert.ok(rounds >= 3, `expected multi-round drain over >= 3 rounds, got ${rounds}: ${JSON.stringify(confirmedCounts)}`);
  assert.ok(confirmedCounts[0]! > 1 && confirmedCounts[0]! < 121, `round 1 should make partial progress: ${JSON.stringify(confirmedCounts)}`);
  assert.ok(owedClosedAtRound > 0 && owedClosedAtRound <= 2, `owed replay must not starve behind backlog (closed at round ${owedClosedAtRound})`);
  for (let i = 1; i < confirmedCounts.length; i++) {
    assert.ok(confirmedCounts[i]! >= confirmedCounts[i - 1]!, `progress must not regress: ${JSON.stringify(confirmedCounts)}`);
  }
  const duplicates = [...uploadedCounts.entries()].filter(([, count]) => count > 1);
  assert.deepEqual(duplicates, [], "segments must not restart from the beginning every minute");

  const finalRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(backlog.broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(finalRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const finalPub = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(backlog.broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(finalPub?.final_sequence);

  const replayRes = await mf.dispatchFetch(site.origin + `/api/public/live/${backlog.broadcast.postId}/live.m3u8`);
  const replayText = await replayRes.text();
  assert.equal(replayRes.status, 200, replayText);
  assert(replayText.includes("#EXT-X-ENDLIST"));
  const replayLines = replayText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const segmentLines = replayLines.filter(line => /^segment-\d+\.m4s$/.test(line));
  assert.deepEqual(
    segmentLines,
    Array.from({ length: 121 }, (_, i) => `segment-${i + 1}.m4s`),
    "replay must preserve the whole order of all 121 segments",
  );
  const seg33Idx = replayLines.indexOf("segment-33.m4s");
  const seg34Idx = replayLines.indexOf("segment-34.m4s");
  assert.ok(seg33Idx > 0 && seg34Idx > seg33Idx);
  const boundarySlice = replayLines.slice(seg33Idx + 1, seg34Idx);
  assert.ok(boundarySlice.includes("#EXT-X-DISCONTINUITY"), "missing discontinuity across 32-group boundary");
  assert.ok(boundarySlice.includes('#EXT-X-MAP:URI="init-r1.m4s"'), "missing continuation init across 32-group boundary");
  assert.deepEqual(unexpected, []);
});

test("abort in the middle of scheduled recovery leaves no lingering lease and lets Go live succeed immediately", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const root = await mkdtemp(join(tmpdir(), "private-live-abort-"));
  const r2Root = join(root, "r2");
  const d1Root = join(root, "d1");
  let mf: Miniflare | undefined;
  t.after(async () => {
    await mf?.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const setup1 = crypto.randomUUID(), setup2 = crypto.randomUUID(), setup3 = crypto.randomUUID();
  const slots = [
    makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0),
    makePaidSlot(site.communityId, setup2, h("7"), h("8"), 1),
    makePaidSlot(site.communityId, setup3, h("9"), h("a"), 2),
  ];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  for (const slot of slots) bee.addSlot(slot);
  const upgradeFiles = new Map<string, string>();
  const unexpected: string[] = [];

  async function boot(bootChar: string) {
    await mf?.dispose();
    const { bindings, identity } = site.renderBindings("private", bootChar.repeat(64));
    assert(identity);
    const readerProof = hashJson(identity);
    const authorProof = hashJson({ ...identity, role: "author" });
    mf = new Miniflare({
      cf: false, modules: true, script: site.script,
      compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "site" }, d1Persist: d1Root,
      r2Buckets: { MEDIA: "media" }, r2Persist: r2Root,
      bindings,
      serviceBindings: {
        COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
          const path = new URL(req.url).pathname;
          if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
          if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
          unexpected.push("reader " + req.method + " " + path);
          return new LocalResponse(null, { status: 403 });
        },
        COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
          const path = new URL(req.url).pathname;
          if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
          return bee.handle(req, { [header]: authorProof });
        },
        UPGRADE_HOLD: async (req: LocalRequest) => {
          const name = new URL(req.url).pathname.slice(1);
          const body = upgradeFiles.get(name);
          return body === undefined
            ? new LocalResponse("not found", { status: 404 })
            : new LocalResponse(body, { status: 200, headers: { "content-type": "application/json" } });
        },
        COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
      },
      outboundService: async (req: LocalRequest) => {
        const target = new URL(req.url).origin;
        if (site.endpoints.some(url => url === target) && req.method === "POST") {
          const { id, method, params } = JSON.parse(await req.text());
          return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
        }
        if (req.method === "POST" && req.url === site.rpcUrl) {
          const calls = JSON.parse(await req.text());
          const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
          return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
        }
        unexpected.push("outbound " + req.method + " " + req.url);
        return new LocalResponse(null, { status: 403 });
      },
    });
    return mf;
  }

  await boot("a");
  let { db, media, host } = await seedHostAndOrders(mf!, site.communityId, site.origin, site.original, slots);
  let tickAt = Date.now() + 60_000;

  // 7a. Soft abort mid-upload (upgrade hold appears while uploading backlog): lease released immediately and Go live works.
  const first = await startAndAdmit(mf!, db, site.origin, host, setup1);
  await seedPendingSegments(db, media, site.communityId, first.broadcast.id, 2, 5, 2, Date.now() - 10_000);
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, first.broadcast.id).run();

  const uploadEntered = Promise.withResolvers<void>();
  const releaseUpload = Promise.withResolvers<void>();
  bee.beforeFile = async () => {
    uploadEntered.resolve();
    await releaseUpload.promise;
  };
  const worker1 = await mf!.getWorker();
  const abortStart = Date.now();
  tickAt += 60_000;
  const tickPromise = worker1.scheduled({ scheduledTime: new Date(tickAt) });
  await uploadEntered.promise;

  // Already ended before slow uploads; lease bounded to round (well below 30 s, never 90 s).
  const midRow1 = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(first.broadcast.id).first<{ admission_state: string }>();
  assert.equal(midRow1?.admission_state, "ended");
  const midPub1 = await db.prepare("SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(first.broadcast.id).first<{ lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.ok(midPub1?.lease_owner);
  assert.ok(midPub1!.lease_expires_at_ms <= abortStart + 18_000,
    `scheduled lease ${midPub1!.lease_expires_at_ms - abortStart} ms outlives round`);

  // Trigger mid-round abort via upgrade hold, then release the in-flight upload.
  upgradeFiles.set(UPGRADE_JOURNAL, JSON.stringify({ phase: "starting" }));
  releaseUpload.resolve();
  bee.beforeFile = undefined;
  assert.equal((await tickPromise).outcome, "ok");

  const afterAbortPub = await db.prepare("SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(first.broadcast.id).first<{ lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.equal(afterAbortPub?.lease_owner, null, "lease must be released immediately after mid-round abort");
  assert.equal(afterAbortPub?.lease_expires_at_ms, 0);

  upgradeFiles.delete(UPGRADE_JOURNAL);
  // Go live on setup2 succeeds immediately (and admits setup2 for part 7b).
  const second = await startAndAdmit(mf!, db, site.origin, host, setup2);

  // 7b. Hard abort (isolate disposed mid-upload before finally can run): lease stays bounded and Go live works immediately.
  // Reboot before seeding so no request waitUntil from startAndAdmit can race with the scheduled tick,
  // and clear first's pending row so uploadEntered2 is guaranteed to belong to second.
  await boot("b");
  db = await mf!.getD1Database("DB");
  media = await mf!.getR2Bucket("MEDIA") as unknown as typeof media;
  await db.prepare("DELETE FROM live_broadcasts WHERE broadcast_id=?").bind(first.broadcast.id).run();
  await seedPendingSegments(db, media, site.communityId, second.broadcast.id, 2, 5, 2, Date.now() - 10_000);
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, second.broadcast.id).run();

  const uploadEntered2 = Promise.withResolvers<void>();
  bee.beforeFile = async () => {
    uploadEntered2.resolve();
    await new Promise<never>(() => {});
  };
  const worker2 = await mf!.getWorker();
  const hardStart = Date.now();
  tickAt += 60_000;
  const hardTick = worker2.scheduled({ scheduledTime: new Date(tickAt) }).catch(() => undefined);
  await uploadEntered2.promise;

  const midRow2 = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(second.broadcast.id).first<{ admission_state: string }>();
  assert.equal(midRow2?.admission_state, "ended");
  const midPub2 = await db.prepare("SELECT lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(second.broadcast.id).first<{ lease_expires_at_ms: number }>();
  assert.ok(midPub2!.lease_expires_at_ms <= hardStart + 18_000,
    `scheduled lease ${midPub2!.lease_expires_at_ms - hardStart} ms must not outlive round even on hard crash`);

  // Kill the worker isolate mid-upload and boot a fresh instance on the same D1/R2.
  bee.beforeFile = undefined;
  await boot("c");
  await hardTick;
  db = await mf!.getD1Database("DB");

  const go3 = await mf!.dispatchFetch(site.origin + `/api/live/setup/${setup3}/go-live`, {
    method: "POST",
    headers: { ...host, "x-live-capture": crypto.randomUUID() },
  });
  const go3Text = await go3.text();
  assert.equal(go3.status, 201, `Go live after hard mid-round abort failed: ${go3.status} ${go3Text}`);
  assert.deepEqual(unexpected, []);
});

async function runUpgradeCheck(
  t: TestContext,
  db: Awaited<ReturnType<Miniflare["getD1Database"]>>,
  origin: string,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "private-live-upgrade-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, "database");
  const feedKeyFile = join(dir, "feed");
  await mkdir(database, { mode: 0o700 });
  await writeFile(feedKeyFile, feed, { mode: 0o600 });
  const sqlite = new DatabaseSync(join(database, "application.sqlite"));
  try {
    for (const table of ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"]) {
      sqlite.exec(`CREATE TABLE ${table}(id INTEGER)`);
    }
    for (const table of ["live_broadcasts", "live_swarm_publications", "live_swarm_publication_events"]) {
      const schema = await db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
        .bind(table).first<{ sql: string }>();
      sqlite.exec(schema!.sql);
      const rows = (await db.prepare(`SELECT * FROM ${table}`).all<Record<string, string | number | null>>()).results;
      for (const row of rows) {
        sqlite.prepare(`INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`)
          .run(...Object.values(row));
      }
    }
    sqlite.exec(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8"));
  } finally {
    sqlite.close();
  }
  const policy = {
    live: {
      schema: "pirate.web2-live-policy/1", enabled: true, hostWallet, paidOwner: owner,
      swarmNodeUrl: origin, swarmGatewayUrl: gatewayUrl, feedKeyFile,
      gnosisRpcUrls: ["https://rpc-a.invalid", "https://rpc-b.invalid"],
    },
    target: { maintenanceDirectory: dir },
    graph: { stateRoots: { database }, durableScope: "scope" },
  } as unknown as Parameters<typeof requireSettledPaidLive>[0];
  await requireSettledPaidLive(policy, Date.now());
}

test("7 s feed lookups finish unsent close, already-closed playlist, and saved indirect-playlist intent and clear the upgrade check", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID(), setup2 = crypto.randomUUID(), setup3 = crypto.randomUUID();
  const slots = [
    makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0),
    makePaidSlot(site.communityId, setup2, h("7"), h("8"), 1),
    makePaidSlot(site.communityId, setup3, h("9"), h("a"), 2),
  ];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  for (const slot of slots) bee.addSlot(slot);
  const { bindings, identity } = site.renderBindings("private", "d".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();
  let tickAt = Date.now() + 60_000;
  const runTick = async () => {
    tickAt += 60_000;
    const t0 = Date.now();
    const res = await worker.scheduled({ scheduledTime: new Date(tickAt) });
    assert.equal(res.outcome, "ok");
    assert.ok(Date.now() - t0 < 22_000, "round must stay well below 30 s lease");
  };

  // 8a. Unsent close with 7 s per feed lookup finishes within 3 rounds.
  const first = await startAndAdmit(mf, db, site.origin, host, setup1);
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, first.broadcast.id).run();

  bee.beforeFeed = async (_path, signal) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 7_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  };
  for (let i = 0; i < 3; i++) {
    await runTick();
    const row = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
      .bind(first.broadcast.id).first<{ broadcast_json: string }>();
    if ((JSON.parse(row!.broadcast_json) as { replayPending?: boolean }).replayPending === undefined) break;
  }
  const firstRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(first.broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(firstRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined,
    "unsent close must finish even with 7 s feed lookups");

  // 8b. Saved closing intent with indirect playlist reference (> 3,800 B) and 7 s per feed lookup.
  bee.beforeFeed = undefined;
  const capture2 = crypto.randomUUID();
  const go2 = await mf.dispatchFetch(site.origin + `/api/live/setup/${setup2}/go-live`, {
    method: "POST", headers: { ...host, "x-live-capture": capture2 },
  });
  assert.equal(go2.status, 201, await go2.clone().text());
  const { broadcast: second } = await go2.json() as { broadcast: { id: string; postId: string } };
  await putFile(mf, site.origin, host, second.id, capture2, "init.m4s", initBytes, "video/mp4");
  await putFile(mf, site.origin, host, second.id, capture2, "segment-1.m4s", segBytes(1), "video/mp4",
    `2.000,${new Date().toISOString()}`);
  const indirectPlaylist = [
    "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2",
    "#" + "p".repeat(4_000),
    '#EXT-X-MAP:URI="init.m4s"', "#EXTINF:2.000,", "segment-1.m4s", "",
  ].join("\n");
  await putFile(mf, site.origin, host, second.id, capture2, "live.m3u8",
    new TextEncoder().encode(indirectPlaylist), "application/vnd.apple.mpegurl");
  await waitFor(async () => {
    const row = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
      .bind(second.id).first<{ admission_state: string }>();
    const pub = await db.prepare("SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?")
      .bind(second.id).first<{ lease_owner: string | null }>();
    return row?.admission_state === "live" && pub?.lease_owner === null;
  }, 10_000, "indirect broadcast admission");

  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, second.id).run();

  bee.beforeFeed = async (_path, signal) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 7_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  };
  // Round 1 uses 1 feed lookup (7 s) to upload the indirect playlist + save recovery.intent,
  // then leaves verification for round 2 (saved intent!).
  await runTick();
  const midSecond = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(second.id).first<{ broadcast_json: string }>();
  const midJson = JSON.parse(midSecond!.broadcast_json) as { replayPending?: boolean; recovery?: { intent?: { reference?: string } } };
  assert.equal(midJson.replayPending, true, "round 1 should leave saved closing intent pending verification");
  assert.ok(midJson.recovery?.intent?.reference, "closing intent must record indirect playlist reference");
  // While the saved intent is pending, the upgrade check must refuse.
  await assert.rejects(() => runUpgradeCheck(t, db, site.origin), /web2_live_paid_replay_unsettled/);

  // Round 2 verifies the saved closing intent with one 7 s feed lookup + reference dereference and clears replayPending.
  await runTick();
  const closedSecond = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(second.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(closedSecond!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined,
    "saved indirect-playlist intent must close with 7 s feed lookups");
  bee.beforeFeed = undefined;

  const replay2 = await mf.dispatchFetch(site.origin + `/api/public/live/${second.postId}/live.m3u8`);
  const replay2Text = await replay2.text();
  assert.equal(replay2.status, 200, replay2Text);
  assert(replay2Text.includes("#EXT-X-ENDLIST"));

  // 8c. Already-closed playlist (#EXT-X-ENDLIST already confirmed on Bee before host disappeared) with 7 s per feed lookup.
  const third = await startAndAdmit(mf, db, site.origin, host, setup3);
  await putFile(mf, site.origin, host, third.broadcast.id, third.captureId, "live.m3u8",
    new TextEncoder().encode(livePlaylist([1], true)), "application/vnd.apple.mpegurl");
  await waitFor(async () => {
    const confirmedPlaylists = await db.prepare(
      "SELECT count(*) AS n FROM live_swarm_publication_events WHERE broadcast_id=? AND kind='playlist' AND status='confirmed'",
    ).bind(third.broadcast.id).first<{ n: number }>();
    const pub = await db.prepare("SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?")
      .bind(third.broadcast.id).first<{ lease_owner: string | null }>();
    return (confirmedPlaylists?.n ?? 0) >= 2 && pub?.lease_owner === null;
  }, 10_000, "already-closed playlist confirmed on Bee");
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, third.broadcast.id).run();

  bee.beforeFeed = async (_path, signal) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 7_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  };
  await runTick();
  bee.beforeFeed = undefined;

  const thirdRow = await db.prepare("SELECT admission_state, broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(third.broadcast.id).first<{ admission_state: string; broadcast_json: string }>();
  assert.equal(thirdRow?.admission_state, "ended");
  assert.equal((JSON.parse(thirdRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined,
    "already-closed playlist must settle in one round even with 7 s feed lookup");
  const thirdPub = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(third.broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(thirdPub?.final_sequence);
  const replay3 = await mf.dispatchFetch(site.origin + `/api/public/live/${third.broadcast.postId}/live.m3u8`);
  const replay3Text = await replay3.text();
  assert.equal(replay3.status, 200, replay3Text);
  assert(replay3Text.includes("#EXT-X-ENDLIST"));

  // Upgrade check now lets go after all three (unsent, saved indirect intent, and already-closed) settled.
  await runUpgradeCheck(t, db, site.origin);
  assert.deepEqual(unexpected, []);
});

test("hanging hold, database read, and bucket read each end in time while sibling jobs run and nothing writes afterwards", { timeout: 150_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID();
  const slots = [makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0)];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  bee.addSlot(slots[0]!);
  const { bindings, identity } = site.renderBindings("private", "e".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];

  let authorProbes = 0;
  let hangMode: "none" | "hold" | "db-precheck" | "db-events" | "bucket-get" | "bucket-head" = "none";
  let hangHit = Promise.withResolvers<void>();
  let releaseHang = Promise.withResolvers<void>();
  let afterRound = false;
  let lateDbWrites = 0, lateBucketWrites = 0;

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) {
          authorProbes++;
          return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        }
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async (req: LocalRequest) => {
        const name = new URL(req.url).pathname.slice(1);
        if (hangMode === "hold" && name === UPGRADE_JOURNAL) {
          hangHit.resolve();
          await releaseHang.promise;
        }
        return new LocalResponse("not found", { status: 404 });
      },
      TEST_HANG_CONTROL: async (req: LocalRequest) => {
        const url = new URL(req.url);
        const path = url.pathname;
        if (path === "/db-write") {
          if (afterRound) lateDbWrites++;
          return new LocalResponse("ok");
        }
        if (path === "/bucket-write") {
          if (afterRound) lateBucketWrites++;
          return new LocalResponse("ok");
        }
        if (path === "/db-read") {
          const sql = url.searchParams.get("sql") ?? "";
          if ((hangMode === "db-precheck" && sql.includes("SELECT 1 FROM live_broadcasts")) ||
              (hangMode === "db-events" && sql.includes("SELECT * FROM live_swarm_publication_events"))) {
            hangHit.resolve();
            await releaseHang.promise;
          }
          return new LocalResponse("ok");
        }
        if (path === "/bucket-read") {
          const op = url.searchParams.get("op") ?? "";
          if ((hangMode === "bucket-get" && op === "get") || (hangMode === "bucket-head" && op === "head")) {
            hangHit.resolve();
            await releaseHang.promise;
          }
          return new LocalResponse("ok");
        }
        return new LocalResponse("ok");
      },
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, media, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();
  const started = await startAndAdmit(mf, db, site.origin, host, setup1);
  await seedPendingSegments(db, media, site.communityId, started.broadcast.id, 2, 2, 2, Date.now() - 10_000);
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, started.broadcast.id).run();

  let tickAt = Date.now() + 60_000;
  let challengeIndex = 1;
  async function assertHangingRound(mode: typeof hangMode, label: string) {
    const challengeId = h(String(challengeIndex++));
    await db.prepare(
      `INSERT INTO login_challenges(challenge_id, community_id, community_origin, subject, message, expires_at)
       VALUES(?, ?, ?, ?, 'expired', ?)`,
    ).bind(challengeId, site.communityId, site.origin, hostWallet, Date.now() - 40 * 86_400_000).run();

    hangMode = mode;
    hangHit = Promise.withResolvers<void>();
    releaseHang = Promise.withResolvers<void>();
    afterRound = false;
    lateDbWrites = 0;
    lateBucketWrites = 0;
    tickAt += 60_000;
    const t0 = Date.now();
    const tickPromise = worker.scheduled({ scheduledTime: new Date(tickAt) });
    await hangHit.promise;

    // Sibling job finishes promptly without waiting for the hanging call.
    await waitFor(async () => {
      const left = await db.prepare("SELECT count(*) AS n FROM login_challenges WHERE challenge_id=?")
        .bind(challengeId).first<{ n: number }>();
      return left?.n === 0;
    }, 5_000, `sign_in_cleanup during ${label}`);

    const res = await tickPromise;
    const elapsed = Date.now() - t0;
    assert.equal(res.outcome, "ok", label);
    assert.ok(elapsed < 22_000, `${label} took ${elapsed} ms, must end well below 30 s lease`);

    // Release the hanging promise AFTER the round has ended; nothing may write afterwards.
    const probesAtEnd = authorProbes;
    const filesAtEnd = bee.fileStarts.length;
    const socsAtEnd = bee.socPosts.length;
    afterRound = true;
    hangMode = "none";
    releaseHang.resolve();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(lateDbWrites, 0, `${label}: late continuation wrote to DB after deadline`);
    assert.equal(lateBucketWrites, 0, `${label}: late continuation wrote to bucket after deadline`);
    assert.equal(authorProbes, probesAtEnd, `${label}: late continuation probed author after deadline`);
    assert.equal(bee.fileStarts.length, filesAtEnd, `${label}: late continuation uploaded file after deadline`);
    assert.equal(bee.socPosts.length, socsAtEnd, `${label}: late continuation wrote feed after deadline`);
    afterRound = false;
  }

  // 9a. Hanging upgrade hold.
  await assertHangingRound("hold", "hanging UPGRADE_HOLD");
  assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(started.broadcast.id).first("admission_state"), "live");

  // 9b. Hanging database read (pre-check and recovery read).
  await assertHangingRound("db-precheck", "hanging DB pre-check");
  assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
    .bind(started.broadcast.id).first("admission_state"), "live");
  await assertHangingRound("db-events", "hanging DB events read");

  // 9c. Hanging bucket read (bucket.get during media upload, then bucket.head during recordingBoundary).
  await assertHangingRound("bucket-get", "hanging bucket.get");
  const pubAfterGet = await db.prepare("SELECT lease_owner, lease_expires_at_ms FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(started.broadcast.id).first<{ lease_owner: string | null; lease_expires_at_ms: number }>();
  assert.equal(pubAfterGet?.lease_owner, null);
  assert.equal(pubAfterGet?.lease_expires_at_ms, 0);

  // Let segment-2 confirm without hanging, then hang bucket.head in recordingBoundary.
  const seg2Ref = sha256(segBytes(2));
  bee.objects.set(seg2Ref, segBytes(2));
  await db.prepare(
    "UPDATE live_swarm_publication_events SET status='confirmed', reference=?, confirmed_at_ms=? WHERE broadcast_id=? AND path='segment-2.m4s'",
  ).bind(seg2Ref, Date.now(), started.broadcast.id).run();
  await assertHangingRound("bucket-head", "hanging bucket.head");

  // Once healthy again, the next tick closes the replay cleanly.
  tickAt += 60_000;
  assert.equal((await worker.scheduled({ scheduledTime: new Date(tickAt) })).outcome, "ok");
  const doneRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(started.broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(doneRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  assert.deepEqual(unexpected, []);
});

test("saved closing intent at an empty slot with 2 s slot reads and 7 s feed lookups sends once, settles, and clears upgrade check", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID();
  const slots = [makePaidSlot(site.communityId, setup1, h("5"), h("6"), 0)];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  bee.addSlot(slots[0]!);
  const { bindings, identity } = site.renderBindings("private", "f".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();
  let tickAt = Date.now() + 60_000;
  const runTick = async () => {
    tickAt += 60_000;
    const t0 = Date.now();
    const res = await worker.scheduled({ scheduledTime: new Date(tickAt) });
    assert.equal(res.outcome, "ok");
    assert.ok(Date.now() - t0 < 22_000, "round must end well below 30 s lease");
  };

  // Start and admit an indirect-playlist Live (> 3,800 B), then expire grace while dropping the closing SOC upload
  // so recovery.intent is saved in D1 while its feed slot on Bee remains empty.
  const capture1 = crypto.randomUUID();
  const go1 = await mf.dispatchFetch(site.origin + `/api/live/setup/${setup1}/go-live`, {
    method: "POST", headers: { ...host, "x-live-capture": capture1 },
  });
  assert.equal(go1.status, 201, await go1.clone().text());
  const { broadcast } = await go1.json() as { broadcast: { id: string; postId: string } };
  await putFile(mf, site.origin, host, broadcast.id, capture1, "init.m4s", initBytes, "video/mp4");
  await putFile(mf, site.origin, host, broadcast.id, capture1, "segment-1.m4s", segBytes(1), "video/mp4",
    `2.000,${new Date().toISOString()}`);
  const indirectPlaylist = [
    "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2",
    "#" + "q".repeat(4_000),
    '#EXT-X-MAP:URI="init.m4s"', "#EXTINF:2.000,", "segment-1.m4s", "",
  ].join("\n");
  await putFile(mf, site.origin, host, broadcast.id, capture1, "live.m3u8",
    new TextEncoder().encode(indirectPlaylist), "application/vnd.apple.mpegurl");
  await waitFor(async () => {
    const row = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ admission_state: string }>();
    const pub = await db.prepare("SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ lease_owner: string | null }>();
    return row?.admission_state === "live" && pub?.lease_owner === null;
  }, 10_000, "broadcast admission");

  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, broadcast.id).run();

  bee.beforeSoc = async () => { throw new Error("dropped_before_upload"); };
  await runTick();
  bee.beforeSoc = undefined;

  const savedRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ broadcast_json: string }>();
  const savedJson = JSON.parse(savedRow!.broadcast_json) as {
    replayPending?: boolean;
    recovery?: { intent?: { index?: string; hash?: string; reference?: string } };
  };
  assert.equal(savedJson.replayPending, true);
  assert.ok(savedJson.recovery?.intent?.index && savedJson.recovery.intent.hash && savedJson.recovery.intent.reference);
  const savedIntentIndex = savedJson.recovery.intent.index;
  const savedIntentHash = savedJson.recovery.intent.hash;
  // Move sentAtMs past SOC_QUIET_MS (30 s) so resend is due on the next round.
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.recovery.intent.sentAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 35_000, broadcast.id).run();
  await assert.rejects(() => runUpgradeCheck(t, db, site.origin), /web2_live_paid_replay_unsettled/);

  // 2 s per empty-slot read, 7 s per newest-feed lookup, 2 s per SOC upload, and 2 s per indirect file read.
  const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
  bee.beforeChunk = (_path, signal) => delay(2_000, signal);
  bee.beforeFeed = (_path, signal) => delay(7_000, signal);
  bee.beforeRead = (_path, signal) => delay(2_000, signal);
  bee.beforeSoc = () => delay(2_000);

  const socBefore = bee.socPosts.length;
  for (let i = 0; i < 3; i++) {
    await runTick();
    const row = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ broadcast_json: string }>();
    if ((JSON.parse(row!.broadcast_json) as { replayPending?: boolean }).replayPending === undefined) break;
  }
  bee.beforeChunk = undefined;
  bee.beforeFeed = undefined;
  bee.beforeRead = undefined;
  bee.beforeSoc = undefined;

  assert.equal(bee.socPosts.length - socBefore, 1, "closing intent must be sent exactly once");
  const settledRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(settledRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined,
    "replay must settle within a few rounds under 2 s slot reads and 7 s feed lookups");
  const settledPub = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(settledPub?.final_sequence);
  const finalEvent = await db.prepare(
    "SELECT status, feed_index, payload_sha256 FROM live_swarm_publication_events WHERE broadcast_id=? AND sequence=?",
  ).bind(broadcast.id, settledPub.final_sequence).first<{ status: string; feed_index: string | null; payload_sha256: string | null }>();
  assert.equal(finalEvent?.status, "confirmed");
  assert.equal(finalEvent?.feed_index, savedIntentIndex, "final publication feed_index must match saved intent");
  assert.equal(finalEvent?.payload_sha256, savedIntentHash, "final publication payload_sha256 must match saved intent");

  const replay = await mf.dispatchFetch(site.origin + `/api/public/live/${broadcast.postId}/live.m3u8`);
  const replayText = await replay.text();
  assert.equal(replay.status, 200, replayText);
  assert(replayText.includes("#EXT-X-ENDLIST"));

  await runUpgradeCheck(t, db, site.origin);
  assert.deepEqual(unexpected, []);
});

test("scheduled recovery refuses to settle when overlapping feed lookup disagrees with a landed closing slot", { timeout: 120_000 }, async (t) => {
  const site = await siteBundle();
  const setup1 = crypto.randomUUID();
  const slots = [makePaidSlot(site.communityId, setup1, h("c"), h("d"), 0)];
  const chain = createPaidChain(slots);
  const bee = new BeeMock();
  bee.addSlot(slots[0]!);
  const { bindings, identity } = site.renderBindings("private", "e".repeat(64));
  assert(identity);
  const readerProof = hashJson(identity);
  const authorProof = hashJson({ ...identity, role: "author" });
  const unexpected: string[] = [];

  const mf = new Miniflare({
    cf: false, modules: true, script: site.script,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: readerProof } });
        if (req.method === "GET") return bee.handle(req, { [header]: readerProof });
        unexpected.push("reader " + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers: { [header]: authorProof } });
        return bee.handle(req, { [header]: authorProof });
      },
      UPGRADE_HOLD: async () => new LocalResponse("not found", { status: 404 }),
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM, uploads: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      const target = new URL(req.url).origin;
      if (site.endpoints.some(url => url === target) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: chain(method, params) }));
      }
      if (req.method === "POST" && req.url === site.rpcUrl) {
        const calls = JSON.parse(await req.text());
        const reply = Array.isArray(calls) ? calls.map(site.readPosts) : site.readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      unexpected.push("outbound " + req.method + " " + req.url);
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => mf.dispose());

  const { db, host } = await seedHostAndOrders(mf, site.communityId, site.origin, site.original, slots);
  const worker = await mf.getWorker();
  let tickAt = Date.now() + 60_000;
  const runTick = async () => {
    tickAt += 60_000;
    const t0 = Date.now();
    const res = await worker.scheduled({ scheduledTime: new Date(tickAt) });
    assert.equal(res.outcome, "ok");
    assert.ok(Date.now() - t0 < 22_000, "round must end well below 30 s lease");
  };

  const capture1 = crypto.randomUUID();
  const go1 = await mf.dispatchFetch(site.origin + `/api/live/setup/${setup1}/go-live`, {
    method: "POST", headers: { ...host, "x-live-capture": capture1 },
  });
  assert.equal(go1.status, 201, await go1.clone().text());
  const { broadcast } = await go1.json() as { broadcast: { id: string; postId: string } };
  await putFile(mf, site.origin, host, broadcast.id, capture1, "init.m4s", initBytes, "video/mp4");
  await putFile(mf, site.origin, host, broadcast.id, capture1, "segment-1.m4s", segBytes(1), "video/mp4",
    `2.000,${new Date().toISOString()}`);
  const livePlaylist = [
    "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2",
    '#EXT-X-MAP:URI="init.m4s"', "#EXTINF:2.000,", "segment-1.m4s", "",
  ].join("\n");
  await putFile(mf, site.origin, host, broadcast.id, capture1, "live.m3u8",
    new TextEncoder().encode(livePlaylist), "application/vnd.apple.mpegurl");
  await waitFor(async () => {
    const row = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ admission_state: string }>();
    const pub = await db.prepare("SELECT lease_owner FROM live_swarm_publications WHERE broadcast_id=?")
      .bind(broadcast.id).first<{ lease_owner: string | null }>();
    return row?.admission_state === "live" && pub?.lease_owner === null;
  }, 10_000, "broadcast admission");

  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 45_000, broadcast.id).run();

  // Save the closing intent, land its SOC on Bee, and leave replayPending=true by failing the follow-up feed read.
  let feedCalls = 0;
  bee.beforeFeed = async () => {
    feedCalls++;
    if (feedCalls >= 2) throw new Error("feed_read_unavailable_after_soc");
  };
  await runTick();
  bee.beforeFeed = undefined;

  const savedRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ broadcast_json: string }>();
  const savedJson = JSON.parse(savedRow!.broadcast_json) as {
    replayPending?: boolean;
    recovery?: { intent?: { index?: string; hash?: string } };
  };
  assert.equal(savedJson.replayPending, true);
  assert.ok(savedJson.recovery?.intent?.index && savedJson.recovery.intent.hash);
  const savedIntentIndex = savedJson.recovery.intent.index;
  const savedIntentHash = savedJson.recovery.intent.hash;

  // Move sentAtMs past SOC_QUIET_MS so attempt 0's 404 starts the overlapping newest-feed lookup.
  await db.prepare(
    "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.recovery.intent.sentAtMs',?) WHERE broadcast_id=?",
  ).bind(Date.now() - 35_000, broadcast.id).run();

  // First chunk read returns 404 (triggering the overlapping feed lookup), second chunk read sees the landed close,
  // while BOTH the overlapping feed lookup and the fresh confirmation feed lookup still return the stale prior slot.
  const priorChunk = [...bee.chunks.values()][0]!;
  assert.ok(priorChunk, "expected prior feed chunk");
  const priorPayload = priorChunk.slice(105);
  let chunkReads = 0;
  let staleFeedReads = 0;
  const origHandle = bee.handle.bind(bee);
  bee.handle = async (req: LocalRequest, extraHeaders?: Record<string, string>) => {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path.startsWith("/chunks/")) {
      chunkReads++;
      if (chunkReads === 1) return new LocalResponse("not found", { status: 404, headers: extraHeaders });
    }
    if (req.method === "GET" && path.startsWith("/feeds/") && staleFeedReads < 2) {
      staleFeedReads++;
      return bytesResponse(priorPayload, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "swarm-feed-index": "0000000000000000",
          "swarm-feed-index-next": "0000000000000001",
          ...(extraHeaders ?? {}),
        },
      });
    }
    return origHandle(req, extraHeaders);
  };

  const socBefore = bee.socPosts.length;
  await runTick();
  assert.equal(chunkReads, 2, "must see 404 on attempt 0 and match on attempt 1");
  assert.equal(staleFeedReads, 2, "disagreeing overlapping lookup must trigger a fresh feed lookup");
  assert.equal(bee.socPosts.length, socBefore, "must not resend when exact slot matched");
  const stillPending = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(stillPending!.broadcast_json) as { replayPending?: boolean }).replayPending, true,
    "must not settle from a disagreeing prior-slot feed lookup");

  // Once the fresh feed lookup agrees with the landed slot, the next round settles with no extra upload.
  await runTick();
  assert.equal(bee.socPosts.length, socBefore, "must settle without another upload");
  const settledRow = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ broadcast_json: string }>();
  assert.equal((JSON.parse(settledRow!.broadcast_json) as { replayPending?: boolean }).replayPending, undefined);
  const settledPub = await db.prepare("SELECT final_sequence FROM live_swarm_publications WHERE broadcast_id=?")
    .bind(broadcast.id).first<{ final_sequence: number | null }>();
  assert.ok(settledPub?.final_sequence);
  const finalEvent = await db.prepare(
    "SELECT status, feed_index, payload_sha256 FROM live_swarm_publication_events WHERE broadcast_id=? AND sequence=?",
  ).bind(broadcast.id, settledPub.final_sequence).first<{ status: string; feed_index: string | null; payload_sha256: string | null }>();
  assert.equal(finalEvent?.status, "confirmed");
  assert.equal(finalEvent?.feed_index, savedIntentIndex);
  assert.equal(finalEvent?.payload_sha256, savedIntentHash);
  assert.deepEqual(unexpected, []);
});
