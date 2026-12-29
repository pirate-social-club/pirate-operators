import assert from "node:assert/strict";
import { encodeAbiParameters, keccak256, parseAbiParameters, toFunctionSelector, toHex } from "viem";
import { LIVE_ROOM, LIVE_START_ROOM } from "../../packages/community/live.ts";
import type { FirstSongDriverPorts } from "../../services/first-song-driver.ts";
import { withInstalledPaidLive } from "../../services/live-paid-runtime.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../../services/community-application.ts";
import { liveOrders, type LiveOrderQuote } from "../../services/community-live-evidence.ts";
import { SECOND_STORAGE_MARGIN_MS } from "../../services/live-payment-hold.ts";
import { batchCall, batchCreatedTopic, request, type Order } from "../../services/community-live-receipt.ts";
import { publicationConfiguration, createSwarmLiveTransport } from "../../services/community-live-swarm.ts";
import { plansFolder, returnFiles } from "./return-files.ts";

type Login = { cookie: string; origin: string; "x-csrf-token": string; accountId: string;
  account: { address: string; signMessage(input: { message: string }): Promise<string> } };
/** Reserving and the review take only a payer's session. So whoever goes there signs
 * in on that link first, with the same wallet. What a caller blanked stays blank. */
export async function onPayerLink(path: string, who: Login, send: (path: string, body: string) => Promise<Response>): Promise<Login> {
  const [, reserve, review] = /^\/api\/live\/(?:setup\/reserve\/([a-f0-9]{64})|payment-review\/([a-f0-9]{64}))/.exec(path) ?? [];
  if (!reserve && !review) return who;
  const link = "/api/live/payer/" + (reserve ? "live-invite/" + reserve : "live-payment/" + review);
  const asked = await send(link + "/challenge", JSON.stringify({ address: who.account.address }));
  assert.equal(asked.status, 200);
  const { id, message } = await asked.json() as { id: string; message: string };
  const signed = await send(link + "/verify", JSON.stringify({ id, signature: await who.account.signMessage({ message }) }));
  assert.equal(signed.status, 200);
  const { csrf } = await signed.json() as { csrf: string };
  return { ...who, cookie: who.cookie && signed.headers.get("set-cookie")!.split(";")[0]!,
    "x-csrf-token": who["x-csrf-token"] && csrf };
}
const hash = (c: string) => ("0x" + c.repeat(64)) as `0x${string}`;
const pricePerBlock = "209528";
const perChunk = String(BigInt(pricePerBlock) * 138240n);
const tx = hash("6");
const block = hash("7");

// 72 hours of replay plus one day: the shortest order that can still start.
const minimum = 345_600;

export function snapshot(q: Order, now: number, finalized: number, syncedBlock: number, tx = hash("6"), batchTTL = minimum) {
  const { buy, batch } = request(q);
  return {
    verifiedAt: now,
    observedAt: now,
    tx: { chainId: 100, hash: tx, from: q.payer, to: buy.to, value: "0", input: buy.data },
    chain: { chainId: 100, canonicalHash: block, height: 20, finalized, txHash: tx },
    receipt: {
      chainId: 100,
      status: "0x1",
      blockNumber: 20,
      blockHash: block,
      transactionHash: tx,
      logs: [
        {
          address: buy.to,
          topics: [batchCreatedTopic, batch],
          removed: false,
          logIndex: 2,
          data: encodeAbiParameters(parseAbiParameters("uint256,uint256,address,uint8,uint8,bool"), [
            BigInt(q.total),
            BigInt(q.perChunk) + 1n,
            q.owner as `0x${string}`,
            21,
            16,
            true,
          ]),
        },
      ],
    },
    bee: {
      owner: q.owner,
      healthy: true,
      peers: 1,
      syncedBlock,
      stamp: {
        batchID: batch.slice(2),
        exists: true,
        usable: true,
        immutableFlag: true,
        depth: 21,
        bucketDepth: 16,
        batchTTL,
        utilization: 16,
        utilizationRatio: 0.5,
      },
    },
  };
}

// Model external HTTP responses only. The application, session store, SQL
// reservation, two chain clients, issuer reader and transport are the real ones.
function remoteCheckout(
  env: CommunityEnv, ports: CommunityDependencies, at: () => number,
  id: string, payer: string, community: string, review: string, confirm: string,
) {
  const site = "https://writer.invalid", a = "https://rpc-a.invalid", b = "https://rpc-b.invalid";
  const owner = env.LIVE_PAID_OWNER!;
  const token = "fixture-writer-token";
  const remote = { ...env, LIVE_PAID_RPC_A: a, LIVE_PAID_RPC_B: b, LIVE_SWARM_NODE_URL: site,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.invalid", LIVE_SWARM_NODE_AUTH_TOKEN: token };
  const order: Order = {
    community, setup: keccak256(toHex(JSON.stringify([community, id]))),
    order: hash("5"), owner, payer, pricePerBlock, perChunk, first: 10, last: 30,
    depth: 21, bucketDepth: 16, total: String(BigInt(perChunk) * 2n ** 21n),
  };
  const { batch, buy } = request(order);
  const v = snapshot(order, at(), 21, 30);
  const where = { blockNumber: "0x14", blockHash: block, transactionIndex: "0x0" };
  const event = { ...v.receipt.logs[0], ...where, transactionHash: tx, logIndex: "0x2" };
  const inputs = new Map([
    ["bzzToken()", "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da"], ["decimals()", "16"],
    ["postageStamp()", buy.to], ["paused()", "0"], ["isPaused()", "0"], ["expiredBatchesExist()", "0"],
    ["lastPrice()", pricePerBlock], ["currentPrice()", pricePerBlock], ["minimumValidityBlocks()", "17280"],
    ["minimumInitialBalancePerChunk()", String(17280 * Number(pricePerBlock))], ["minimumBucketDepth()", "16"],
  ].map(([sig, val]) => [toFunctionSelector(sig!), val!] as const));
  const faults = new Map<string, unknown>();
  let mined = false, priceMoved = false;
  // Contract values that differ from the settled defaults. A test can limit
  // them to one provider to model a disagreement at the same block.
  const terms = new Map<string, string>();
  let only: string | undefined;
  const settle = (values: Record<string, string> = {}, origin?: string) => {
    terms.clear();
    for (const [sig, value] of Object.entries(values)) terms.set(toFunctionSelector(sig), value);
    only = origin;
  };
  const backlog = { "expiredBatchesExist()": "1" };
  const step = { "currentPrice()": "210000" };
  const moved = { "lastPrice()": "210000", "currentPrice()": "210000",
    "minimumInitialBalancePerChunk()": String(17280 * 210000) };
  const requests: string[] = [], unsafe: string[] = [];
  let stamps = 0, skew = 0;
  let payerCode: { value: string; origin?: string } = { value: "0x" };
  const clock = () => at() + skew;
  // What the chain holds under an order's batch id, for every provider or one.
  let foreign: { data: string; batch: string; event: { blockNumber: string }; tx: { hash: string }; origin?: string } | undefined;
  function chain(origin: string, method: string, params: unknown[]) {
    if (foreign) {
      const seen = !foreign.origin || foreign.origin === origin;
      if (method === "eth_call" && (params[0] as { data: string }).data === foreign.data)
        return seen ? foreign.batch : "0x" + "0".repeat(384);
      if (method === "eth_getLogs" && (params[0] as { fromBlock: string }).fromBlock === foreign.event.blockNumber)
        return seen ? [foreign.event] : [];
      if (method === "eth_getTransactionByHash" && params[0] === foreign.tx.hash) return seen ? foreign.tx : null;
      if (method === "eth_getTransactionReceipt" && params[0] === foreign.tx.hash)
        return seen ? { ...foreign.tx, transactionHash: foreign.tx.hash, status: "0x1", logs: [foreign.event] } : null;
      if (method === "eth_getBlockByNumber" && params[0] === foreign.event.blockNumber)
        return { number: params[0], hash: hash("7"), transactions: [foreign.tx.hash] };
    }
    switch (method) {
      case "eth_chainId": return "0x64";
      case "eth_getCode":
        return !payerCode.origin || payerCode.origin === origin ? payerCode.value : "0x";
      case "eth_call": {
        const data = (params[0] as { data: `0x${string}` }).data;
        if (data === batchCall(order).data) return "0x" + (mined ? [BigInt(owner), 21n, 16n, 1n, BigInt(perChunk) + 1n, 20n]
          : Array<bigint>(6).fill(0n)).map(n => n.toString(16).padStart(64, "0")).join("");
        const quote = priceMoved && data === toFunctionSelector("lastPrice()") ? "999"
          : (!only || only === origin) && terms.has(data) ? terms.get(data) : inputs.get(data);
        return "0x" + BigInt(quote!).toString(16).padStart(64, "0");
      }
      case "eth_getLogs": return mined ? [event] : [];
      // One provider keeps its answer from before the block was closed, for ever.
      case "eth_getTransactionByHash": return { ...where, ...(origin === a && { blockHash: "0x" + "f".repeat(64) }),
        ...v.tx, chainId: "0x64", value: "0x0" };
      case "eth_getTransactionReceipt":
        return { ...where, transactionHash: tx, from: payer, to: buy.to, status: "0x1", logs: [event] };
      case "eth_getBlockByNumber":
        if (params[0] === "finalized") return { number: "0x15", hash: hash("8"), transactions: [] };
        if (params[0] === where.blockNumber) return { number: "0x14", hash: block, transactions: [tx] };
        return { number: "0x1d", timestamp: "0x" + Math.floor(clock()/1000).toString(16), hash: hash("9") };
      default: throw new Error("unknown_method");
    }
  }
  const stampPath = "/stamps/" + batch.slice(2);
  const checkPath = "/pirate-writer/bindings-check";
  const good: Record<string, unknown> = {
    "/health": { status: "ok", version: "2.8.5" }, "/readiness": { status: "ready" },
    "/addresses": { ethereum: owner }, "/peers": { peers: [{}] },
    "/chainstate": { block: 30, chainTip: 30 },
    [checkPath]: { schema: "pirate.bee-proxy-bindings-check/1", writable: true },
    [stampPath]: { ...v.bee.stamp, blockNumber: 20 },
  };
  async function wire(url: string, init: RequestInit) {
    requests.push(url);
    const { origin, pathname } = new URL(url);
    const auth = new Headers(init.headers).get("authorization");
    // Writer reads omit cache because workerd's private-author socket refuses cache headers; chain RPC reads keep no-store.
    const validCache = origin === site ? !("cache" in init) : init.cache === "no-store";
    if (init.redirect !== "manual" || init.credentials !== "omit" || !validCache || !init.signal)
      unsafe.push("request_policy");
    if (origin === site) {
      const expectedMethod = pathname === checkPath ? "POST" : "GET";
      if (init.method !== expectedMethod || init.body || auth !== "Bearer " + token || !Object.hasOwn(good, pathname))
        unsafe.push("writer_scope");
      if (pathname === stampPath) stamps++;
      const body = faults.has(pathname) ? faults.get(pathname) : good[pathname];
      if (typeof body === "function") return body() as Response;
      return Response.json(body);
    }
    if ((origin !== a && origin !== b) || auth || init.method !== "POST") unsafe.push("rpc_scope");
    const rpc = JSON.parse(String(init.body));
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: chain(origin, rpc.method, rpc.params) });
  }
  async function call(path: string, who: Login, method = "GET", input: CommunityEnv = remote) {
    const service = withInstalledPaidLive(path, input, { ...ports, now: clock }, () => ({} as FirstSongDriverPorts), wire);
    const auth = await onPayerLink(path, who, (link, body) => communityFetch(new Request(who.origin + link, {
      method: "POST", headers: { origin: who.origin, "content-type": "application/json" }, body,
    }), input, service));
    const request = new Request(who.origin + path, { method,
      headers: { origin: who.origin, cookie: auth.cookie, "x-csrf-token": auth["x-csrf-token"] } });
    return communityFetch(request, input, service);
  }
  return {
    // The reservation has not been made yet. A wait must leave no trace, and
    // the terms saved afterwards must be the ones the contracts settled on.
    async reserve(invite: string, sponsor: Login, rows: () => Promise<Record<string, unknown>[]>) {
      const refusal = async () => {
        const response = await call(invite, sponsor, "POST");
        assert.deepEqual(await rows(), [], "a refused quote never saves an order");
        return [response.status, await response.json()];
      };
      const waiting = (waitingFor: string) => [503, { error: "live_quote_settling", waitingFor }];
      settle(step);
      assert.deepEqual(await refusal(), waiting("price_update"));
      // None of these clears by waiting, even while a backlog is also present.
      const unavailable = [503, { error: "live_order_unavailable" }];
      for (const [values, origin] of [
        [backlog, b], [step, b], [moved, b],
        [{ ...backlog, "paused()": "1" }], [{ ...step, "isPaused()": "1" }],
        [{ ...backlog, "minimumInitialBalancePerChunk()": "1" }], [{ "expiredBatchesExist()": "2" }],
      ] as [Record<string, string>, string?][]) {
        settle(values, origin);
        assert.deepEqual(await refusal(), unavailable, JSON.stringify([values, origin]));
      }
      settle(backlog);
      faults.set("/health", { status: "error" });
      assert.deepEqual(await refusal(), unavailable, "a wait never hides an unhealthy writer");
      faults.clear();
      for (const badCheck of [
        () => new Response(null, { status: 503 }),
        () => new Response(null, { status: 403 }),
        { schema: "pirate.bee-proxy-bindings-check/1", writable: false },
      ]) {
        faults.set(checkPath, badCheck);
        assert.deepEqual(await refusal(), [503, { error: "live_disk_unknown" }], "a wait never hides an unwritable binding store");
      }
      faults.clear();
      // EIP-7702 smart-account code is refused before any reservation is saved.
      payerCode = { value: "0xef0100" + "11".repeat(20) };
      assert.deepEqual(await refusal(), [409, { error: "live_payer_smart_account" }], "EIP-7702 rejected before reserve");
      payerCode = { value: "0xef0100" + "11".repeat(20), origin: b };
      assert.deepEqual(await refusal(), unavailable, "smart-account disagreement fails closed");
      payerCode = { value: "0x" };
      settle({ ...moved, ...backlog });
      const reserved = await call(invite, sponsor, "POST");
      assert.deepEqual([reserved.status, await reserved.json()], [200, { reserved: true }]);
      const saved = await rows();
      assert.equal(saved.length, 1);
      assert.equal(saved[0]!.price_per_block, "210000");
      assert.equal(saved[0]!.per_chunk, String(210000n * 138240n));
      // A repeated request finds the same order without asking for a new quote.
      settle(backlog);
      const count = requests.length;
      assert.equal((await call(invite, sponsor, "POST")).status, 200);
      assert.equal(requests.length, count);
      assert.deepEqual(await rows(), saved);
      assert.deepEqual(unsafe, []);
    },
    // The payer creates a batch under the order's own id, but not the one that
    // was quoted. Once the order expires, it must not stop the host for good.
    async otherPurchase(spare: string, host: Login, sponsor: Login, rows: () => Promise<Record<string, unknown>[]>) {
      const [saved, ...none] = await rows();
      assert.ok(saved);
      assert.deepEqual(none, []);
      const per = String(saved.per_chunk);
      const q: Order = { ...order, order: String(saved.nonce), first: Number(saved.first_block), last: Number(saved.last_block),
        pricePerBlock: String(saved.price_per_block), perChunk: per, total: String(BigInt(per) * 2n ** 21n) };
      const wanted = request(q);
      const word = (n: bigint) => n.toString(16).padStart(64, "0");
      const place = { blockNumber: "0x" + (q.first + 1).toString(16), blockHash: hash("7"), transactionIndex: "0x0" };
      const other = (terms: { owner?: string; depth?: bigint; amount?: bigint; to?: string }, from?: string) => {
        const { owner: holder = owner, depth = 21n, amount = BigInt(per), to = buy.to } = terms;
        const normalized = amount + 1n, sent = hash("4");
        foreign = {
          data: batchCall(q).data, origin: from,
          batch: "0x" + [BigInt(holder), depth, 16n, 1n, normalized, BigInt(place.blockNumber)].map(word).join(""),
          event: { ...place, transactionHash: sent, address: buy.to, topics: [batchCreatedTopic, wanted.batch],
            removed: false, logIndex: "0x2",
            data: "0x" + [amount << depth, normalized, BigInt(holder), depth, 16n, 1n].map(word).join("") } as { blockNumber: string },
          tx: { ...place, hash: sent, chainId: "0x64", from: payer, to, value: "0x0",
            input: toFunctionSelector("createBatch(address,uint256,uint8,uint8,bytes32,bool)") +
              [BigInt(holder), amount, depth, 16n, BigInt(q.order), 1n].map(word).join("") } as { hash: string },
        };
      };
      const reserved = async () => {
        const response = await call("/api/live/reserved-setup", host);
        // The spare invitation is still open here. Only the order matters.
        const { invitation: _, ...order } = await response.json() as Record<string, unknown>;
        return [response.status, order];
      };
      settle();
      // Issue the payment link for the open order so both review and confirm can be checked.
      const issued = await call("/api/live/setup/" + String(saved.setup_id) + "/payment-link", host, "POST");
      assert.equal(issued.status, 200);
      const { sponsorUrl } = (await issued.json()) as { sponsorUrl: string };
      const savedHandle = sponsorUrl.split("/").at(-1)!;
      const savedReview = "/api/live/payment-review/" + savedHandle;
      const savedConfirm = "/api/live/payment-confirmation/" + savedHandle;
      // While the quote is still open, OtherPurchase is named explicitly on both confirm and review (never 503).
      other({ to: "0x" + "12".repeat(20) }, b);
      assert.equal((await call(savedConfirm, host, "POST")).status, 503, "one provider fails closed on confirm");
      assert.equal((await call(savedReview, sponsor)).status, 503, "one provider fails closed on review");
      other({ to: "0x" + "12".repeat(20) });
      const openConfirm = await call(savedConfirm, host, "POST");
      assert.deepEqual([openConfirm.status, await openConfirm.json()],
        [200, { handle: savedHandle, chainId: 100, phase: "other_purchase", tx: hash("4") }]);
      const openReview = await call(savedReview, sponsor);
      assert.deepEqual([openReview.status, await openReview.json()], [409, { error: "live_other_purchase" }]);
      other({ owner: payer });
      const batchConfirm = await call(savedConfirm, host, "POST");
      assert.deepEqual([batchConfirm.status, await batchConfirm.json()],
        [200, { handle: savedHandle, chainId: 100, phase: "other_purchase" }]);
      const batchReview = await call(savedReview, sponsor);
      assert.deepEqual([batchReview.status, await batchReview.json()], [409, { error: "live_other_purchase" }]);
      skew = Number(saved.expires_ms) - at() + 1;
      const cases = { owner: { owner: payer }, depth: { depth: 17n }, amount: { amount: BigInt(per) - 1n },
        "calling contract": { to: "0x" + "12".repeat(20) } };
      for (const [name, terms] of Object.entries(cases)) {
        // One provider's word is not enough, and an outage is never "unpaid".
        other(terms, b);
        assert.deepEqual(await reserved(), [503, { error: "live_payment_unavailable" }], name);
        assert.equal((await call(spare, sponsor, "POST")).status, 503, name);
        assert.deepEqual(await rows(), [saved], name);
        other(terms);
        assert.deepEqual(await reserved(), [200, { setupId: null, otherPurchase: true }], name);
        const expiredConfirm = await call(savedConfirm, host, "POST");
        assert.equal(expiredConfirm.status, 200, name);
        assert.equal(((await expiredConfirm.json()) as { phase: string }).phase, "other_purchase", name);
        const next = await call(spare, sponsor, "POST");
        assert.deepEqual([next.status, await next.json()], [200, { reserved: true }], name);
        assert.equal((await rows()).length, 2, name);
        await env.DB.prepare("DELETE FROM live_paid_orders WHERE nonce<>?").bind(q.order).run();
      }
      // The quoted purchase itself is still recognised by the same readings.
      other({});
      assert.deepEqual(await reserved(), [200, { setupId: saved.setup_id }]);
      assert.equal((await call(spare, sponsor, "POST")).status, 409);
      assert.deepEqual(await rows(), [saved]);
      foreign = undefined;
      skew = 0;
      settle();
      assert.deepEqual(unsafe, []);
    },
    async superseded(path: string, sponsor: Login) {
      const count = requests.length;
      faults.set("/health", { status: "error" });
      const ignored = await call(path, sponsor);
      assert.equal(ignored.status, 404, "superseded links stay hidden even during an outage");
      assert.equal(requests.length, count, "superseded links never contact payment providers");
    },
    async playback(origin: string, postId: string, replay: boolean) {
      const viewer = "/api/public/live/" + postId + "/";
      const input = { ...remote, LIVE_SWARM_GATEWAY_URL: env.LIVE_SWARM_GATEWAY_URL! };
      const get = (file: string, method = "GET") => {
        const request = new Request(origin + viewer + file, { method });
        const service = withInstalledPaidLive(new URL(request.url).pathname, input, { ...ports, now: at },
          () => ({} as FirstSongDriverPorts), wire);
        return communityFetch(request, input, service);
      };
      // Route only the selected HTTPS node to the test Bee that received the media.
      const original = globalThis.fetch;
      const before = requests.length;
      try {
        globalThis.fetch = async (resource, init) => {
          const outgoing = new Request(resource, init);
          const url = new URL(outgoing.url);
          if (url.origin !== site) return original(outgoing);
          assert.equal(outgoing.method, "GET");
          // The journal names the playlist's slot, so viewers here never search the feed.
          assert.match(url.pathname, /^\/(?:chunks\/[0-9a-f]{64}$|bzz\/)/);
          assert.equal(outgoing.headers.get("authorization"), "Bearer " + token);
          return original(env.LIVE_SWARM_NODE_URL! + url.pathname + url.search, { signal: outgoing.signal });
        };
        const index = await get("live.m3u8");
        const manifest = await index.text();
        assert.equal(index.status, 200, manifest);
        assert.equal(manifest.includes("#EXT-X-ENDLIST"), replay);
        assert.match(manifest, /#EXTINF:/);
        const head = await get("segment-1.m4s", "HEAD");
        assert.equal(head.status, 200);
        assert.equal(await head.text(), "");
        for (const [file, content] of [["init.m4s", "paid-init"], ["segment-1.m4s", "paid-segment"]] as const) {
          const media = await get(file);
          assert.equal(media.status, 200);
          assert.equal(await media.text(), content);
        }
        assert.equal(requests.length, before, "anonymous viewers do not initiate checkout");
      } finally {
        globalThis.fetch = original;
      }
    },
    async review(host: Login, sponsor: Login, room: (bytes?: number) => void, silent: () => void, returned: (held: boolean) => void,
      writerSilent: (quiet: boolean) => void) {
      const session = async (input: CommunityEnv) => (await (await call("/api/session", host, "GET", input))
        .json() as { livePaid?: boolean; liveHost?: boolean });
      for (const changed of [{ LIVE_PAID_RPC_B: a }, { LIVE_PAID_RPC_A: site },
        { LIVE_PAID_RPC_A: a + "/api-key" }, { LIVE_PAID_RPC_B: undefined },
        { LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32) }, { LIVE_SWARM_NODE_URL: "http://127.0.0.1" }]) {
        const view = await session({ ...remote, ...changed });
        assert.equal(view.liveHost, false);
        assert.equal(view.livePaid, undefined);
      }
      assert.equal((await session(remote)).livePaid, true);
      assert.equal((await call(review, host)).status, 404);
      assert.equal(requests.length, 0);
      const valid = await call(review, sponsor);
      assert.equal(valid.status, 200);
      const original = await valid.json() as { funding: { review: { purchase: string } } };
      assert.equal(original.funding.review.purchase, buy.data);
      for (const url of [a + "/", b + "/", site + "/addresses", site + "/chainstate"]) assert.ok(requests.includes(url));
      for (const [path, body] of [
        ["/health", { status: "error" }], ["/readiness", { status: "starting" }],
        ["/readiness", () => new Response("private reply", { status: 503 })],
        ["/addresses", { ethereum: payer }], ["/peers", { peers: [] }],
        ["/chainstate", { block: 2, chainTip: 30 }], ["/chainstate", { block: 1, chainTip: 1 }],
        ["/addresses", () => Response.redirect("https://unexpected.invalid/")],
        ["/addresses", () => new Response(" ".repeat(1048577) + JSON.stringify({ ethereum: owner }))],
      ] as const) {
        faults.set(path, body);
        const held = await call(review, sponsor);
        assert.equal(held.status, 503);
        assert.deepEqual(await held.json(), { error: "live_payment_unavailable" });
        faults.clear();
      }
      for (const badCheck of [
        () => new Response(null, { status: 503 }),
        () => new Response(null, { status: 403 }),
        () => new Response(null, { status: 404 }),
        () => Response.redirect("https://unexpected.invalid/"),
        { schema: "pirate.bee-proxy-bindings-check/1", writable: false },
        { schema: "other", writable: true },
        { schema: "pirate.bee-proxy-bindings-check/1", writable: true, extra: 1 },
      ]) {
        faults.set(checkPath, badCheck);
        const held = await call(review, sponsor);
        assert.deepEqual([held.status, await held.json()], [503, { error: "live_disk_unknown" }]);
        faults.clear();
      }
      priceMoved = true;
      assert.equal((await call(review, sponsor)).status, 503);
      priceMoved = false;
      const reply = async () => {
        const response = await call(review, sponsor);
        return [response.status, await response.json()];
      };
      const unavailable = [503, { error: "live_payment_unavailable" }];
      settle(backlog);
      assert.equal((await call(review, sponsor)).status, 200, "createBatch clears expired batches");
      settle(step);
      assert.deepEqual(await reply(), [503, { error: "live_quote_settling", waitingFor: "price_update" }]);
      settle(step, b);
      assert.deepEqual(await reply(), unavailable);
      // Each wallet click fetches the review again. After approval even the
      // smallest change to the purchase bytes would strand the payer.
      const atPrice = (price: number) => ({
        "lastPrice()": String(price), "currentPrice()": String(price),
        "minimumInitialBalancePerChunk()": String(17280 * price),
      });
      const highest = Number(BigInt(perChunk) / 129600n);
      for (const price of [209570, 210000, 209486, highest]) {
        settle(atPrice(price));
        assert.deepEqual(await reply(), [200, original], `fixed order at ${price}`);
      }
      const tooHigh = atPrice(230481);
      for (const values of [atPrice(highest + 1), tooHigh]) {
        settle(values);
        assert.deepEqual(await reply(), [409, { error: "live_quote_changed" }]);
      }
      settle();
      assert.equal((await call(review, sponsor)).status, 200, "the unchanged order is offered again");
      room(LIVE_ROOM - 1);
      assert.deepEqual(await reply(), [503, { error: "live_disk_full" }]);
      // Nobody is asked for money while the host does not say.
      silent();
      assert.deepEqual(await reply(), [503, { error: "live_disk_unknown" }]);
      room();
      writerSilent(true);
      assert.deepEqual(await reply(), [503, { error: "live_disk_unknown" }]);
      writerSilent(false);
      assert.equal((await call(review, sponsor)).status, 200, "offered again with the answer");
      returned(true);
      assert.deepEqual(await reply(), [409, { error: "community_return_broadcasts_held" }]);
      returned(false);
      // The payment is found all the same, and never offered again.
      mined = true;
      for (const disk of [silent, () => room(0), () => { room(); returned(true); }]) {
        disk();
        assert.equal((await call(review, sponsor)).status, 404);
      }
      returned(false);
      room();
      assert.equal((await call(review, sponsor)).status, 404);
      // A mined payment outranks a wait or a new price. Never suggest that the
      // payer should come back and pay for the same order.
      for (const values of [backlog, step, moved, tooHigh]) {
        settle(values);
        assert.equal((await call(review, sponsor)).status, 404);
      }
      settle();
      assert.deepEqual(unsafe, []);
    },
    async paid(host: Login) {
      const state = async () => {
        const response = await call(confirm, host, "POST");
        assert.equal(response.status, 200);
        return (await response.json() as { phase: string }).phase;
      };
      const before = stamps;
      // Confirming an already-paid order never requires a fresh binding-file write.
      faults.set(checkPath, () => new Response(null, { status: 503 }));
      assert.equal(await state(), "ready");
      assert.equal(stamps, before + 2);
      faults.clear();
      for (const bad of [{ batchID: hash("a") }, { usable: false }, { exists: false }, { utilization: 31 },
        { batchTTL: -1 }, { immutableFlag: false }, { utilizationRatio: 0.1 }]) {
        faults.set(stampPath, { ...v.bee.stamp, ...bad });
        assert.equal(await state(), "preparing");
      }
      faults.clear();
      assert.equal(await state(), "ready");
      assert.deepEqual(unsafe, []);
    },
  };
}

// Use the actual community sessions, D1, R2 and writer. Only provider responses and time are local.
//
// How a full disk could still cost somebody money, written before the change:
// 1. An order is reserved, offered or started although the disk takes no more.
// 2. A host that does not say how much room there is stops Live.
// 3. The refusal hides a payment already made, or a broadcast already started.
// 4. A refused start uses up the payment, or a refused reservation leaves one.
export async function checkPaidOrders(
  installed: CommunityEnv,
  ports: CommunityDependencies,
  host: Login,
  sponsor: Login,
  unrelated: Login,
  payer: string,
  community: string,
  waitFor: (condition: () => Promise<boolean>, message: string) => Promise<void>,
) {
  // What the host says about its disk: enough for an hour, unless a step says otherwise.
  let bytes: number | undefined = LIVE_ROOM, below = 0, returned = false, writerFull = false, writerUnknown = false;
  const room = (value = LIVE_ROOM, missing = 0) => { bytes = value; below = missing; };
  const silent = () => { bytes = undefined; };
  const env = { ...installed, COMMUNITY_PIN_SERVICE: { fetch: async (request: Request) => {
    assert.equal(new URL(request.url).pathname, "/v1/media-room");
    return bytes === undefined ? new Response(null, { status: 503 }) : Response.json({ bytes, below, ...(writerFull ? { writerFull } : {}),
      ...(writerUnknown ? { writerUnknown } : {}) });
  } }, UPGRADE_HOLD: plansFolder(name => returned ? returnFiles({ schema: "pirate.community-return-hold/1",
    copySha256: "a".repeat(64), returnId: "b".repeat(64) })(name) : undefined) } as unknown as CommunityEnv;
  const full = async (response: Response) =>
    assert.deepEqual([response.status, await response.json()], [503, { error: "live_disk_full" }]);
  const unknown = [503, { error: "live_disk_unknown" }];
  const db = env.DB;
  const owner = env.LIVE_PAID_OWNER!;
  const config = publicationConfiguration(env);
  assert.ok(config && "paidOwner" in config);
  // The caller gives the complete database of an installed site. Its triggers count here.
  assert.ok(await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='learning_authority_challenge_capture'").first());
  let writer = createSwarmLiveTransport(db, env.MEDIA, config, { recoverOnStart: false });
  const start = Date.now();
  let now = start;
  const capture = crypto.randomUUID();
  const expires = start + 30_000;
  const observed: (string | null)[] = [];
  let finalized = 0,
    syncedBlock = 0,
    local = true,
    ttl = minimum,
    issuer: "up" | "missing" | "unhealthy" | "down" = "up",
    quotes = 0;
  // Order e is reserved and never paid.
  const unmined = new Set<string>([hash("e")]);
  const paidBy = new Map<string, `0x${string}`>([[hash("d"), hash("a")], [hash("f"), hash("b")],
    [hash("c"), hash("e")], [hash("b"), hash("9")]]);
  const ttlBy = new Map<string, number>();
  const delayBy = new Map<string, () => Promise<void>>();
  const observedOrders: string[] = [];
  const mount = () =>
    liveOrders(
      db,
      owner,
      {
        async observe(q, pinned) {
          observed.push(pinned);
          observedOrders.push(q.order);
          const wait = delayBy.get(q.order);
          if (wait) await wait();
          const paidTx = paidBy.get(q.order) ?? tx;
          if (issuer === "down") throw new Error("live_order_unavailable");
          if (finalized === 0 || unmined.has(q.order)) return null;
          const { bee, ...chain } = snapshot(q, now, finalized, syncedBlock, paidTx, ttlBy.get(q.order) ?? ttl);
          if (issuer === "missing") return { ...chain, observedAt: 0 };
          return { ...chain, bee: { ...bee, healthy: issuer === "up" } };
        },
        async checkLocal() {
          return local;
        },
      },
      () => now,
    );
  let reader = mount().admission;
  const quote: LiveOrderQuote = async () => {
    quotes++;
    return {
      chainId: 100,
      order: hash("5"),
      pricePerBlock,
      perChunk,
      first: 10,
      last: 30,
      observedAtMs: now,
      expiresAtMs: expires,
    };
  };
  async function call(
    path: string, member?: Login, method = "GET", body?: BodyInit, terms = quote, asPayer = false,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const session = member && await onPayerLink(path, member, (link, sent) => call(link, undefined, "POST", sent));
    const headers = new Headers(extraHeaders);
    if (path.endsWith("/go-live") || path.startsWith("/api/live/broadcast/")) headers.set("x-live-capture", capture);
    if (path.startsWith("/api/live/payer/")) headers.set("origin", host.origin);
    if (asPayer) headers.set("x-live-payer", "1");
    if (session) {
      headers.set("cookie", session.cookie);
      headers.set("origin", session.origin);
      headers.set("x-csrf-token", session["x-csrf-token"]);
    }
    if (method === "PUT" && typeof body === "string") {
      headers.set("content-type", "application/octet-stream");
      headers.set("content-length", String(new TextEncoder().encode(body).length));
    } else if (body) headers.set("content-type", "application/json");
    const dependencies: CommunityDependencies = {
      ...ports,
      now: () => now,
      liveStartAdmission: reader,
      liveOrderQuote: terms,
      releaseRuntime: () =>
        ({ liveTransport: writer }) as ReturnType<NonNullable<CommunityDependencies["releaseRuntime"]>>,
    };
    return communityFetch(new Request(host.origin + path, { headers, method, body }), env, dependencies);
  }
  const post = (path: string, who: Login, body?: BodyInit, terms?: LiveOrderQuote) =>
    call(path, who, "POST", body, terms);
  const privateReply = async (res: Response, status = 200) => {
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    return res.json();
  };
  const rows = async () => (await db.prepare("SELECT * FROM live_paid_orders").all()).results;
  const releases = async () => (await env.MEDIA.list({ prefix: `live/${community}/paid-release/` })).objects;
  const setup = "/api/live/setup";
  const input = JSON.stringify({ requestId: "order-retry-setup-01", title: "Evening broadcast" });
  try {
    assert.equal((await post(setup, sponsor, input)).status, 403);
    const created = (await privateReply(await post(setup, host, input), 201)) as {
      setup: { id: string };
      reservationPath: string;
    };
    const id = created.setup.id;
    const invite = created.reservationPath;
    assert.match(invite, /^\/api\/live\/setup\/reserve\/[a-f0-9]{64}$/);
    const retry = (await privateReply(await post(setup, host, input))) as typeof created;
    assert.equal(retry.setup.id, id);
    assert.equal(retry.reservationPath, invite);
    // Origin is checked before the session. Exercise both independently.
    assert.equal((await call(invite, undefined, "POST")).status, 403);
    assert.equal((await post(invite, { ...sponsor, cookie: "" })).status, 401);
    assert.equal((await post(invite, { ...sponsor, "x-csrf-token": "" })).status, 403);
    assert.equal((await post(invite, sponsor, JSON.stringify({ payer, owner }))).status, 400);
    assert.equal((await post(invite + "?price=0", sponsor)).status, 400);
    assert.equal(quotes, 0);
    for (const change of [{ expiresAtMs: now }, { observedAtMs: now - 60_001 }, { perChunk: "1" }]) {
      const result = await post(invite, sponsor, undefined, async (b) => ({ ...(await quote(b)), ...change }));
      assert.equal(result.status, 503);
    }
    const asked = quotes;
    room(LIVE_ROOM - 1);
    await full(await post(invite, sponsor));
    // A writer on this server has a disk of its own.
    room();
    writerFull = true;
    await full(await post(invite, sponsor));
    writerFull = false;
    // Nor does anybody pay while that writer does not say that it can take a Live.
    for (const quiet of [silent, () => { room(); writerUnknown = true; }]) {
      quiet();
      const unsaid = await post(invite, sponsor);
      assert.deepEqual([unsaid.status, await unsaid.json()], unknown);
    }
    writerUnknown = false;
    assert.equal(quotes, asked);
    room();
    // After a return from a copy, nobody reserves until the owner releases Live.
    returned = true;
    const heldLive = await post(invite, sponsor);
    assert.deepEqual([heldLive.status, await heldLive.json()], [409, { error: "community_return_broadcasts_held" }]);
    assert.equal(quotes, asked);
    returned = false;
    assert.deepEqual(await rows(), []);
    const opening = remoteCheckout(env, ports, () => now, id, payer, community, "", "");
    await opening.reserve(invite, sponsor, rows);
    const spare = (await privateReply(
      await post(setup, host, JSON.stringify({ requestId: "order-retry-setup-07", title: "Spare broadcast" })), 201,
    )) as typeof created;
    await opening.otherPurchase(spare.reservationPath, host, sponsor, rows);
    // Continue with the fixed order below. The reservation above has done its job.
    await db.prepare("DELETE FROM live_paid_orders").run();
    // The host goes back to the first title, so that its link is the latest again.
    assert.equal((await privateReply(await post(setup, host, input)) as typeof created).reservationPath, invite);

    // Interleave two same-payer retries and a different sponsor before any quote returns.
    const loser = await post(invite, host, undefined, async (a) => {
      const duplicate = await post(invite, sponsor, undefined, async (b) => {
        assert.deepEqual(await privateReply(await post(invite, sponsor)), { reserved: true });
        return { ...(await quote(b)), order: hash("a") };
      });
      assert.deepEqual(await privateReply(duplicate), { reserved: true });
      return { ...(await quote(a)), order: hash("b") };
    });
    assert.equal(loser.status, 409);
    const first = await rows();
    assert.equal(first.length, 1);
    assert.equal(first[0]!.payer, payer);
    assert.equal(first[0]!.nonce, hash("5"));
    assert.equal(first[0]!.account_id, host.accountId);
    const before = quotes;
    room(0);
    assert.equal((await post(invite, sponsor, new Uint8Array())).status, 200);
    room();
    assert.equal((await post(invite, host)).status, 409);
    assert.equal(quotes, before);
    assert.deepEqual(await rows(), first);

    // Another tab can prepare a different invitation after a sponsor has reserved.
    // The host must always recover exactly that reservation.
    const alternate = (await privateReply(
      await post(
        setup,
        host,
        JSON.stringify({
          requestId: "order-retry-setup-02",
          title: "Second broadcast",
        }),
      ),
      201,
    )) as typeof created;
    const reservedPath = "/api/live/reserved-setup";
    async function checkExclusive() {
      assert.notEqual(alternate.reservationPath, invite);
      const other = await post(alternate.reservationPath, host, undefined, async (scope) => ({
        ...(await quote(scope)),
        order: hash("d"),
        expiresAtMs: now + 300_000,
      }));
      assert.equal(other.status, 409);
      assert.deepEqual(await other.json(), { error: "live_reservation_unavailable" });
      assert.equal((await rows()).length, 1);
      assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: id });
    }
    await checkExclusive();
    const issue = setup + "/" + id + "/payment-link";
    assert.equal((await post(issue, sponsor)).status, 404);
    // A host can recover an issued link, but a GET must never create it.
    assert.equal((await call(issue, host)).status, 404);
    assert.equal((await call(issue, sponsor)).status, 404);
    const issued = await post(issue, host);
    assert.equal(issued.status, 200);
    const { sponsorUrl } = (await issued.json()) as { sponsorUrl: string };
    assert.match(sponsorUrl, /^\/api\/public\/live-payment\/[a-f0-9]{64}$/);
    const beforeRecovery = await rows();
    assert.deepEqual(await privateReply(await call(issue, host)), { sponsorUrl });
    assert.equal((await call(issue, sponsor)).status, 404);
    assert.equal((await call(issue, unrelated)).status, 404);
    assert.deepEqual(await rows(), beforeRecovery);
    const handle = sponsorUrl.split("/").at(-1)!;
    // The wallet that reserved goes on from its invitation, without a new signature.
    const invited = await onPayerLink(invite, sponsor, (link, sent) => call(link, undefined, "POST", sent));
    const onward = "/api/live/payer/live-invite/" + invite.split("/").at(-1) + "/continue";
    const carried = await call(onward, invited, "POST");
    assert.deepEqual(await privateReply(carried), { sponsorUrl });
    const opened = await call("/api/live/payer/live-payment/" + handle,
      { ...invited, cookie: carried.headers.get("set-cookie")!.split(";")[0]! });
    assert.equal(((await privateReply(opened)) as { payer: string }).payer, payer);
    const review = "/api/live/payment-review/" + handle;
    const confirm = "/api/live/payment-confirmation/" + handle;
    const payment = await call(sponsorUrl);
    assert.equal(payment.headers.get("cache-control"), "no-store");
    const terms = {
      method: "contract",
      network: "Gnosis",
      amountDisplay: "6.0744323762749440 xBZZ",
      contractAddress: "0x45a1502382541cd610cc9068e88727426b696293",
      community,
      expiresAtMs: expires,
      expiresInMs: expires - now,
    };
    assert.deepEqual(await payment.json(), { funding: { ...terms, phase: "review", transactions: [] } });
    assert.ok(payment.headers.get("date"), "public payment response carries server Date header");
    const hostView = await (await call("/api/session", host)).json() as Record<string, unknown>;
    assert.equal(hostView.liveHost, true);
    assert.equal(hostView.livePaid, true);
    assert.equal("livePaid" in (await (await call("/api/session", sponsor)).json() as object), false);
    assert.equal((await call(review, host)).status, 404);
    const privateView = (await privateReply(await call(review, sponsor))) as {
      funding: { review: { payer: string; order: string; approval: string; purchase: string } };
    };
    assert.equal(privateView.funding.review.payer, payer);
    assert.equal(privateView.funding.review.order, hash("5"));
    assert.match(privateView.funding.review.approval, /^0x095ea7b3/);
    assert.match(privateView.funding.review.purchase, /^0x5239af71/);
    assert.equal((await post(confirm, unrelated)).status, 404);
    assert.equal((await post(confirm, sponsor, JSON.stringify({ tx }))).status, 400);
    assert.deepEqual(observed, []);
    const checkout = remoteCheckout(env, ports, () => now, id, payer, community, review, confirm);
    await checkout.review(host, sponsor, room, silent, (held) => { returned = held; }, (quiet) => { writerUnknown = quiet; });
    assert.equal((await rows())[0]!.tx, null);
    const go = setup + "/" + id + "/go-live";
    const check = async (who: Login, phase: string) => {
      const reply = await privateReply(await post(confirm, who));
      assert.deepEqual(reply, {
        handle,
        chainId: 100,
        phase,
        ...(phase === "waiting" ? {} : { tx, validUntilMs: now + 60_000 }),
      });
    };
    const checkWithDurations = async (who: Login, phase: string) => {
      const response = await call(confirm, who, "POST", undefined, quote, false, { "x-live-durations": "1" });
      assert.ok(response.headers.get("date"), "confirmation carries server Date header");
      const reply = await privateReply(response);
      assert.deepEqual(reply, {
        handle,
        chainId: 100,
        phase,
        ...(phase === "waiting" ? {} : { tx, validUntilMs: now + 60_000, validForMs: 60_000 }),
      });
    };
    await check(host, "waiting");
    assert.equal((await post(go, host)).status, 409);
    finalized = 19;
    await check(sponsor, "confirming");
    await checkWithDurations(sponsor, "confirming");
    assert.equal((await rows())[0]!.tx, null);
    finalized = 20;
    await check(host, "preparing");
    assert.equal((await post(go, host)).status, 409);
    assert.equal((await rows())[0]!.tx, tx);
    assert.equal((await call(review, sponsor)).status, 404);
    assert.equal((await post(invite, sponsor)).status, 409);
    reader = mount().admission;
    syncedBlock = 30;
    now = expires + 1;
    await checkout.paid(host);
    await check(sponsor, "ready");
    room(0);
    await check(host, "ready");
    assert.equal(observed.at(-1), tx);
    // Reaching the original quote deadline cannot release a paid order.
    await checkExclusive();
    room();
    local = false;
    assert.equal((await post(confirm, sponsor)).status, 503);
    local = true;
    finalized = 19;
    assert.equal((await post(confirm, host)).status, 503);
    assert.deepEqual(await (await call(sponsorUrl)).json(), {
      funding: {
        ...terms,
        expiresInMs: 0,
        phase: "preparing",
        transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + tx }],
      },
    });
    assert.equal((await post(go, host)).status, 409);
    const count = async () =>
      (await db.prepare("SELECT COUNT(*) AS n FROM live_broadcasts WHERE setup_id=?").bind(id).first())?.n;
    assert.equal(await count(), 0);
    finalized = 20;
    // A song may have taken room since the payment, so a start needs a quarter of
    // the hour. One byte less waits, and the host learns how much is missing.
    room(LIVE_START_ROOM - 1);
    // Three days more than a start needs. The host learns when they are over.
    ttl = minimum + 3 * 86_400;
    const waits = await post(go, host);
    assert.deepEqual([waits.status, await waits.json()],
      [503, { error: "live_disk_full", startByMs: now + 3 * 86_400_000 - 5_000, missingBytes: 1 }]);
    // Below the reserve, what is missing there has to be freed as well.
    room(0, 5_000);
    assert.equal(((await (await post(go, host)).json()) as { missingBytes: number }).missingBytes, LIVE_START_ROOM + 5_000);
    ttl = minimum;
    assert.equal(await count(), 0);
    await check(host, "ready");
    room(LIVE_START_ROOM);
    // A start that fails before viewers see it does not use up the storage.
    // It is paid, so silence of the writer beside the site does not refuse it.
    writerUnknown = true;
    const failed = await post(go, host);
    writerUnknown = false;
    assert.equal(failed.status, 201);
    const failedId = ((await failed.json()) as { broadcast: { id: string } }).broadcast.id;
    assert.equal((await privateReply(await call(reservedPath, host)) as { setupId: unknown }).setupId, null);
    const reserveBeside = () => post(alternate.reservationPath, sponsor, undefined, async (scope) => ({
      ...(await quote(scope)), order: hash("d"), expiresAtMs: now + 300_000,
    }));
    // The room that is enough for this start is not enough to pay for another.
    await full(await reserveBeside());
    room(LIVE_ROOM);
    const beside = await reserveBeside();
    assert.equal(beside.status, 409);
    assert.equal((await post("/api/live/broadcast/" + failedId + "/end", host, "{}")).status, 200);
    await checkExclusive();
    const previous = observed.length;
    assert.equal((await post(go, sponsor)).status, 404);
    assert.equal(observed.length, previous);
    // This one is paid, so it starts although the host does not say.
    silent();
    const started = await post(go, host);
    room();
    assert.equal(started.status, 201);
    assert.equal((await call(issue, host)).status, 404);
    assert.equal((await privateReply(await call(reservedPath, host)) as { setupId: unknown }).setupId, null);
    const result = (await started.json()) as { broadcast: { id: string; postId: string } };
    assert.deepEqual(observed.slice(previous), [tx, tx]);
    assert.ok(result.broadcast.id);
    assert.notEqual(result.broadcast.id, failedId);
    for (const value of [tx, hash("5"), payer, owner, "paidAdmission"]) {
      assert.ok(!JSON.stringify(result).includes(value));
    }
    // Lose the start reply and reconstruct the reader from persisted state.
    reader = mount().admission;
    room(0);
    const retryStart = await post(go, host);
    room();
    assert.equal(retryStart.status, 200);
    assert.equal(((await retryStart.json()) as typeof result).broadcast.id, result.broadcast.id);
    assert.equal(await count(), 1);
    assert.equal((await privateReply(await call(reservedPath, host)) as { setupId: unknown }).setupId, null);
    for (const who of [host, sponsor, unrelated]) {
      const session = await call("/api/session", who);
      assert.equal(session.status, 200);
      assert.equal(
        ((await session.json()) as { liveHost: boolean }).liveHost,
        who === host,
        "paid session host",
      );
    }

    // The lifetime of a running stream is not a reason to release its order.
    ttl = 1;
    await check(host, "preparing");
    assert.deepEqual(await releases(), []);
    ttl = minimum;

    const { broadcast } = result;
    const path = "/api/live/broadcast/" + broadcast.id;
    const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:2,\nsegment-1.m4s\n';
    for (const [file, content] of [
      ["init.m4s", "paid-init"], ["segment-1.m4s", "paid-segment"], ["live.m3u8", playlist],
    ] as const) {
      const response = await call(path + "/file/" + file, host, "PUT", content);
      assert.equal(response.status, 201, await response.text());
    }
    await waitFor(async () => (await call("/api/public/live/" + broadcast.postId)).status === 200,
      "paid stream was not admitted");
    await checkout.playback(host.origin, broadcast.postId, false);
    const closing = await call(path + "/file/live.m3u8", host, "PUT", playlist + "#EXT-X-ENDLIST\n");
    assert.equal(closing.status, 201, await closing.text());
    const end = await post(path + "/end", host, "{}");
    assert.equal(end.status, 200, await end.text());
    await checkout.playback(host.origin, broadcast.postId, true);

    // A transfer included in the first window may finalize only after another
    // sponsor has reserved a newer setup. Recover the paid one without rotation.
    const late = alternate;
    const quoteFor =
      (digit: string): LiveOrderQuote =>
      async (scope) => ({
        ...(await quote(scope)),
        order: hash(digit),
        // Block 20 is past the last quoted block of order d. It counts all the same.
        ...(digit === "d" ? { last: 15 } : {}),
        expiresAtMs: now + 30_000,
      });
    assert.equal((await post(late.reservationPath, sponsor, undefined, quoteFor("d"))).status, 200);
    const fresh = (await privateReply(
      await post(
        setup,
        host,
        JSON.stringify({
          requestId: "order-retry-setup-03",
          title: "Later broadcast",
        }),
      ),
      201,
    )) as typeof created;
    const lateLink = setup + "/" + late.setup.id + "/payment-link";
    const lateUrl = ((await (await post(lateLink, host)).json()) as { sponsorUrl: string }).sponsorUrl;
    const confirmLate = "/api/live/payment-confirmation/" + lateUrl.split("/").at(-1);
    now += 30_001;
    // Mined after its last quoted block, and nobody has pressed Verify. The host
    // still finds this order, and nobody can reserve and pay for another.
    finalized = 19;
    const second = await post(fresh.reservationPath, host, undefined, quoteFor("e"));
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: "live_reservation_unavailable" });
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: late.setup.id });
    assert.deepEqual(await privateReply(await call(lateLink, host)), { sponsorUrl: lateUrl });
    assert.equal((await rows()).length, 2);
    // An outage never looks like an empty account.
    issuer = "down";
    assert.equal((await call(reservedPath, host)).status, 503);
    assert.equal((await post(fresh.reservationPath, host, undefined, quoteFor("e"))).status, 503);
    issuer = "up";
    // Before it is mined there is nothing to find, and the next order may proceed.
    finalized = 0;
    assert.equal((await post(fresh.reservationPath, host, undefined, quoteFor("e"))).status, 200);
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: fresh.setup.id });
    const freshLink = setup + "/" + fresh.setup.id + "/payment-link";
    const freshUrl = ((await (await post(freshLink, host)).json()) as { sponsorUrl: string }).sponsorUrl;
    const freshReview = "/api/live/payment-review/" + freshUrl.split("/").at(-1);
    assert.equal((await call(freshReview, host)).status, 200);
    writer.close();
    const closed = await call(freshReview, host);
    writer = createSwarmLiveTransport(db, env.MEDIA, config, { recoverOnStart: false });
    assert.equal((await call(freshReview, host)).status, 200);
    // The older payment is mined while the newer one is still unpaid.
    finalized = 19;
    assert.equal((await call(freshReview, host)).status, 404);
    finalized = 20;
    assert.equal((await post(confirmLate, sponsor)).status, 200);
    await checkout.superseded(freshReview, host);
    const superseded = await call(freshReview, host);
    assert.deepEqual([closed.status, superseded.status], [503, 404]);
    assert.deepEqual(await closed.json(), { error: "live_payment_unavailable" });
    assert.deepEqual(await superseded.json(), { error: "live_payment_not_found" });
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: late.setup.id });
    assert.deepEqual(await privateReply(await call(lateLink, host)), { sponsorUrl: lateUrl });
    assert.equal((await rows()).length, 3);

    // An unused paid order blocks the next one only while it can still start.
    now += 30_001;
    const next = (await privateReply(
      await post(setup, host, JSON.stringify({ requestId: "order-retry-setup-04", title: "Next broadcast" })),
      201,
    )) as typeof created;
    const reserveNext = () => post(next.reservationPath, sponsor, undefined, quoteFor("f"));
    const lateGo = setup + "/" + late.setup.id + "/go-live";
    const ledger = await rows();
    const held = async () => {
      const refused = await reserveNext();
      assert.equal(refused.status, 409);
      assert.deepEqual(await refused.json(), { error: "live_reservation_unavailable" });
      assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: late.setup.id });
      assert.deepEqual(await releases(), []);
      assert.deepEqual(await rows(), ledger);
    };
    const lateState = async () => {
      const body = (await privateReply(await post(confirmLate, host))) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), ["chainId", "handle", "phase", "tx", "validUntilMs"]);
      assert.equal(body.tx, hash("a"));
      return body.phase;
    };
    assert.equal(await lateState(), "ready");
    await held();
    // None of these readings establishes the remaining lifetime.
    ttl = minimum - 1;
    for (issuer of ["missing", "unhealthy"] as const) {
      assert.equal(await lateState(), "preparing");
      await held();
    }
    issuer = "down";
    assert.equal((await post(confirmLate, host)).status, 503);
    await held();
    issuer = "up";
    syncedBlock = 29;
    assert.equal(await lateState(), "preparing");
    await held();
    syncedBlock = 30;
    ttl = minimum;
    assert.equal(await lateState(), "ready");
    await held();

    // A sponsor with an invitation can reserve although nobody pressed Verify.
    ttl = minimum - 1;
    assert.deepEqual(await privateReply(await reserveNext()), { reserved: true });
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: next.setup.id });
    const [record, ...others] = await releases();
    assert.ok(record);
    assert.deepEqual(others, []);
    const evidence = await (await env.MEDIA.get(record.key))!.text();
    assert.deepEqual(JSON.parse(evidence), {
      schema: "pirate.live-paid-release/1",
      communityId: community,
      setupId: late.setup.id,
      order: hash("d"),
      tx: hash("a"),
      batch: keccak256(("0x" + payer.slice(2).padStart(64, "0") + hash("d").slice(2)) as `0x${string}`),
      minimumSeconds: minimum,
      remainingSeconds: minimum - 1,
      observedAtMs: now,
    });
    // The payment stays on the ledger, and the old order cannot start or be paid again.
    const keptLedger = async () =>
      assert.deepEqual((await rows()).filter(row => row.nonce !== hash("f") && row.nonce !== hash("c")), ledger);
    await keptLedger();
    assert.equal((await post(lateGo, host)).status, 409);
    assert.equal((await post(late.reservationPath, sponsor)).status, 409);
    const oldLink = (await (await call(lateUrl)).json()) as { funding: { phase: string; transactions: unknown[] } };
    assert.equal(oldLink.funding.phase, "released");
    assert.deepEqual(oldLink.funding.transactions, [
      { kind: "purchase", href: "https://gnosisscan.io/tx/" + hash("a") },
    ]);
    // Later readings and a restart during an outage keep the first evidence.
    now += 1;
    ttl = 0;
    assert.equal(await lateState(), "released");
    issuer = "missing";
    assert.equal(await lateState(), "released");
    // A lower price can lengthen the same storage again. The release is final.
    issuer = "up";
    ttl = minimum;
    assert.equal(await lateState(), "released");
    const restarted = await post(lateGo, host);
    assert.equal(restarted.status, 409);
    assert.deepEqual(await restarted.json(), { error: "live_purchase_required" });
    issuer = "down";
    reader = mount().admission;
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: next.setup.id });
    assert.equal((await releases()).length, 1);
    assert.equal(await (await env.MEDIA.get(record.key))!.text(), evidence);
    // Releasing one order never opens a second reservation beside the new one.
    const extra = (await privateReply(
      await post(setup, host, JSON.stringify({ requestId: "order-retry-setup-05", title: "Extra broadcast" })),
      201,
    )) as typeof created;
    const reserveExtra = () => post(extra.reservationPath, sponsor, undefined, quoteFor("c"));
    assert.equal((await reserveExtra()).status, 409);

    // Verify releases an order as well, so the host page can offer a new setup.
    issuer = "up";
    ttl = minimum;
    const nextUrl = ((await (await post(setup + "/" + next.setup.id + "/payment-link", host)).json()) as
      { sponsorUrl: string }).sponsorUrl;
    const verifyNext = async () => {
      const path = "/api/live/payment-confirmation/" + nextUrl.split("/").at(-1);
      const body = (await privateReply(await post(path, sponsor))) as { phase: string; tx: string };
      assert.equal(body.tx, hash("b"));
      return body.phase;
    };
    assert.equal(await verifyNext(), "ready");
    assert.equal((await reserveExtra()).status, 409);
    ttl = minimum - 1;
    assert.equal(await verifyNext(), "released");
    assert.equal((await privateReply(await call(reservedPath, host)) as { setupId: unknown }).setupId, null);
    assert.equal((await releases()).length, 2);
    assert.deepEqual(await privateReply(await reserveExtra()), { reserved: true });
    await keptLedger();
    assert.equal((await rows()).length, 5);

    // The sponsor of the extra order has signed, but its payment is not mined
    // before the price expires. The host pays for another order meanwhile.
    ttl = minimum;
    unmined.add(hash("c"));
    now += 30_001;
    const other = (await privateReply(
      await post(setup, host, JSON.stringify({ requestId: "order-retry-setup-06", title: "Other broadcast" })),
      201,
    )) as typeof created;
    assert.equal((await post(other.reservationPath, sponsor, undefined, quoteFor("b"))).status, 200);
    const otherUrl = ((await (await post(setup + "/" + other.setup.id + "/payment-link", host)).json()) as
      { sponsorUrl: string }).sponsorUrl;
    const paidOther = (await privateReply(
      await post("/api/live/payment-confirmation/" + otherUrl.split("/").at(-1), sponsor),
    )) as { phase: string };
    assert.equal(paidOther.phase, "ready");
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: other.setup.id });
    // Then the first payment is mined. Both are recorded, and the older leads.
    unmined.delete(hash("c"));
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: extra.setup.id });
    const paid = async () => (await rows()).filter(row => row.nonce === hash("c") || row.nonce === hash("b"))
      .map(row => [row.nonce, row.tx]).sort();
    const both = [[hash("b"), hash("9")], [hash("c"), hash("e")]];
    assert.deepEqual(await paid(), both);
    // Host and payer learn that two storages are paid, which one waits and until
    // when, from what the target storage really has left on Bee less a safety margin.
    const extraUrl = ((await (await post(setup + "/" + extra.setup.id + "/payment-link", host)).json()) as
      { sponsorUrl: string }).sponsorUrl;
    const ttlC = minimum + 3 * 86_400; // 7 days total -> 3 days above start minimum
    const ttlB = minimum + 2 * 86_400; // 6 days total (e.g. after a price rise) -> 2 days above minimum
    ttlBy.set(hash("c"), ttlC);
    ttlBy.set(hash("b"), ttlB);
    const expectedUntil = (measuredTtl: number) => {
      const startLimitMs = now + (measuredTtl - 5 - minimum) * 1000;
      const safeMs = startLimitMs - SECOND_STORAGE_MARGIN_MS;
      return safeMs > now ? Math.floor(safeMs / 60_000) * 60_000 : Math.min(startLimitMs, now);
    };
    for (const [url, forHost, forPayer] of [
      [extraUrl, { own: false, untilMs: expectedUntil(ttlB) }, { own: false, untilMs: expectedUntil(ttlB) }],
      [otherUrl, { own: false, untilMs: expectedUntil(ttlC) }, { own: true, untilMs: expectedUntil(ttlB) }],
    ] as const) {
      const path = "/api/live/payment-confirmation/" + url.split("/").at(-1);
      const paying = await onPayerLink("/api/live/payment-review/" + url.split("/").at(-1), sponsor,
        (link, sent) => call(link, undefined, "POST", sent));
      const seen = async (response: Response) => (await privateReply(response) as { second?: { own: boolean; untilMs: number } }).second;
      const hostSecond = await seen(await post(path, host));
      const payerSecond = await seen(await call(path, paying, "POST", undefined, quote, true));
      assert.deepEqual(hostSecond, forHost);
      assert.deepEqual(payerSecond, forPayer);
      // Never promises more than `go-live` will accept (strictly below raw startLimitMs by the margin).
      assert.ok(hostSecond!.untilMs < now + ((url === extraUrl ? ttlB : ttlC) - 5 - minimum) * 1000);
      assert.ok(payerSecond!.untilMs < now + (ttlB - 5 - minimum) * 1000);
    }
    // When the second storage has less than the safety margin left (e.g. 1 hour above minimum),
    // never promise a future cutoff beyond what start will accept.
    ttlBy.set(hash("b"), minimum + 3_600);
    const tightHost = ((await privateReply(
      await post("/api/live/payment-confirmation/" + extraUrl.split("/").at(-1), host),
    )) as { second?: { own: boolean; untilMs: number } }).second;
    assert.deepEqual(tightHost, { own: false, untilMs: now });
    // Even at exact minimum (0 seconds above start cutoff), untilMs never exceeds startLimitMs.
    ttlBy.set(hash("b"), minimum);
    const zeroMargin = ((await privateReply(
      await post("/api/live/payment-confirmation/" + extraUrl.split("/").at(-1), host),
    )) as { second?: { own: boolean; untilMs: number } }).second;
    assert.deepEqual(zeroMargin, { own: false, untilMs: now - 5_000 });
    // Confirming the first order reuses the second confirmation instead of reading it twice.
    const beforeReuse = observedOrders.length;
    await privateReply(await post("/api/live/payment-confirmation/" + extraUrl.split("/").at(-1), host));
    assert.equal(observedOrders.slice(beforeReuse).filter(id => id === hash("b")).length, 1);
    // A stalled second-storage lookup is bounded so confirming the first order still replies ready without `second`.
    let releaseSecond!: () => void;
    delayBy.set(hash("b"), () => new Promise<void>(resolve => { releaseSecond = resolve; }));
    const startedBounded = performance.now();
    const boundedReply = await privateReply(
      await post("/api/live/payment-confirmation/" + extraUrl.split("/").at(-1), host),
    ) as { phase: string; tx: string; second?: unknown };
    const boundedElapsed = performance.now() - startedBounded;
    delayBy.clear();
    releaseSecond();
    assert.equal(boundedReply.phase, "ready");
    assert.equal(boundedReply.tx, hash("e"));
    assert.equal(boundedReply.second, undefined);
    assert.ok(boundedElapsed < 15_000, `second-storage lookup took ${boundedElapsed} ms`);
    ttlBy.clear();
    for (const { setup: turn } of [extra, other]) {
      assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: turn.id });
      const response = await post(setup + "/" + turn.id + "/go-live", host);
      assert.equal(response.status, 201);
      const { broadcast: { id } } = (await response.json()) as { broadcast: { id: string } };
      // Stands in for a finished broadcast. The full journey is covered above.
      await db.prepare("UPDATE live_broadcasts SET admission_state='ended',"+
        "broadcast_json=json_set(broadcast_json,'$.state','ended') WHERE broadcast_id=?").bind(id).run();
    }
    assert.equal((await privateReply(await call(reservedPath, host)) as { setupId: unknown }).setupId, null);
    assert.deepEqual(await paid(), both);
  } finally {
    writer.close();
  }
}
