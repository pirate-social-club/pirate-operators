import type { liveOrders, LiveOrderQuote } from "./community-live-evidence.ts";
import { toFunctionSelector } from "viem";
import {
  batchCall, conservativeFundingEnd, OtherPurchase, quotedBlocks, storedBatch, validate, verifyCreated, type Observation, type Order,
} from "./community-live-receipt.ts";
import type { ReadRpc } from "./live-chain-read.ts";
import { findEmptyBatches } from "./live-empty-batches.ts";
import { liveOrderQuote, LivePayerSmartAccount, LiveQuoteSettling, type QuoteRpc } from "./live-order-quote.ts";
import { readLiveReceiptPair } from "./live-receipt-pair.ts";

type EvidenceSource = Parameters<typeof liveOrders>[2];
type Rpc = (
  method: Parameters<ReadRpc | QuoteRpc>[0] | "eth_getTransactionCount",
  params: readonly unknown[],
) => Promise<unknown>;
export type LiveIssuer = NonNullable<Observation["bee"]>;

export interface LivePaidReaderOptions {
  // Trusted server configuration only. Use two independent providers.
  endpoints: readonly [string, string];
  // Uncached local observation for the 64 lowercase hex digits, without 0x.
  getIssuer(batchId: string): Promise<LiveIssuer | null>;
  now: () => number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

const methods = new Set([
  "eth_chainId", "eth_getBlockByNumber", "eth_call", "eth_getCode",
  "eth_getLogs", "eth_getTransactionByHash", "eth_getTransactionReceipt",
  "eth_getTransactionCount",
]);
const unavailable = "live_order_unavailable";
const writerBindingsCheckPath = "/pirate-writer/bindings-check";
const writerBindingsCheckSchema = "pirate.bee-proxy-bindings-check/1";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error(unavailable);
}

function targets(input: LivePaidReaderOptions["endpoints"]) {
  try {
    check(Array.isArray(input) && input.length === 2);
    const parse = (s: string) => {
      check(typeof s === "string" && s.length <= 2048 && /^https:\/\/[^/]/i.test(s));
      check(!/[\s\\@?#\x00-\x1f\x7f]/.test(s));
      const url = new URL(s);
      check(url.protocol === "https:" && url.hostname && !url.hostname.endsWith("."));
      check(!url.username && !url.password && !url.search && !url.hash);
      return url;
    };
    const a = parse(input[0]), b = parse(input[1]);
    check(a.hostname !== b.hostname);
    return [a.href, b.href] as const;
  } catch {
    throw new Error("invalid_live_rpc_config");
  }
}

// One budget for a whole pair or quote, including streaming and both providers.
// Also bound the wait for a local callback that cannot take an AbortSignal.
async function bounded<T>(read: (signal: AbortSignal) => Promise<T>, code = unavailable, ms = 12_000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(code)), ms);
  });
  try {
    return await Promise.race([read(controller.signal), timeout]);
  } catch (error) {
    if (error instanceof LiveQuoteSettling || error instanceof LivePayerSmartAccount || error instanceof OtherPurchase) throw error;
    throw new Error(code);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function jsonRecord(response: Response, signal: AbortSignal) {
  const limit = 1_048_576;
  check(response.status === 200 && !response.redirected && response.body);
  check(Number(response.headers.get("content-length")) <= limit);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    for (;;) {
      check(!signal.aborted);
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      check(size <= limit);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const reply: unknown = JSON.parse(text + decoder.decode());
  check(reply && typeof reply === "object" && !Array.isArray(reply));
  return reply as Record<string, unknown>;
}

async function result(response: Response, id: number, signal: AbortSignal) {
  const reply = await jsonRecord(response, signal);
  check("jsonrpc" in reply && reply.jsonrpc === "2.0" && "id" in reply && reply.id === id);
  check("result" in reply && !("error" in reply));
  return reply.result;
}

type WriterTarget = {
  paidOwner: string;
  nodeUrl: string;
  nodeAuthToken?: string;
};

// Only the selected node receives the bearer. A gateway or a payer cannot
// choose the origin, paths, issuer, batch, or observation time.
export function paidLiveIssuer(target: WriterTarget, fetchImpl: NonNullable<LivePaidReaderOptions["fetchImpl"]>) {
  const { paidOwner, nodeAuthToken } = target;
  const endpoint = new URL(target.nodeUrl);
  check(endpoint.protocol === "https:" && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash && !endpoint.hostname.endsWith("."));
  const root = endpoint.href.replace(/\/+$/, "");
  function read(signal: AbortSignal, path: string, method: "GET" | "POST" = "GET") {
    return fetchImpl(root + path, {
      method, redirect: "manual", credentials: "omit", cache: "no-store",
      referrerPolicy: "no-referrer", signal,
      headers: nodeAuthToken ? { authorization: "Bearer " + nodeAuthToken } : {},
    }).then(r => jsonRecord(r, signal));
  }
  async function status(signal: AbortSignal) {
    const [health, ready, addresses, state, peers] = await Promise.all(
      ["/health", "/readiness", "/addresses", "/chainstate", "/peers"].map(path => read(signal, path)),
    );
    const ok = (v: unknown) => typeof v === "string" && v.toLowerCase() === "ok";
    // Bee 2.8.5 returns "ready" on /readiness and "ok" on /health.
    check(ok(health.status) && (ok(ready.status) || ready.status === "ready"));
    check(typeof addresses.ethereum === "string" && addresses.ethereum.toLowerCase() === paidOwner);
    const { block, chainTip } = state;
    check(typeof block === "number" && Number.isSafeInteger(block) && block > 0 &&
      typeof chainTip === "number" && Number.isSafeInteger(chainTip) &&
      block <= chainTip && chainTip - block <= 12);
    check(Array.isArray(peers.peers) && peers.peers.length > 0);
    return { owner: paidOwner, healthy: true, peers: peers.peers.length, syncedBlock: block };
  }
  return {
    status: () => bounded(status),
    // Proves the proxy's binding file is valid, can fit one more batch for this
    // site, and survives a real durable rewrite before any payment is offered.
    bindingsReady: () => bounded(async (signal) => {
      const reply = await read(signal, writerBindingsCheckPath, "POST");
      check(Object.keys(reply).length === 2 &&
        reply.schema === writerBindingsCheckSchema && reply.writable === true);
    }, "live_disk_unknown"),
    getIssuer(batch: string) {
      return bounded(async (signal): Promise<LiveIssuer> => {
        check(/^[0-9a-f]{64}$/.test(batch));
        const [node, raw] = await Promise.all([status(signal), read(signal, "/stamps/" + batch)]);
        // validate() checks all issuer invariants and the exact batch against
        // the chain event. Never copy the remaining node response into storage.
        const { batchID, usable, exists, immutableFlag, depth, bucketDepth, batchTTL,
          utilization, bucketUpperBound, utilizationRatio } = raw;
        check(batchID === batch && typeof usable === "boolean" && typeof exists === "boolean" &&
          typeof immutableFlag === "boolean" && typeof depth === "number" && typeof bucketDepth === "number" &&
          typeof batchTTL === "number" && typeof utilization === "number" &&
          (bucketUpperBound === undefined || typeof bucketUpperBound === "number") &&
          typeof utilizationRatio === "number");
        return { ...node, stamp: { batchID, usable, exists, immutableFlag, depth, bucketDepth,
          batchTTL, utilization, bucketUpperBound, utilizationRatio } };
      });
    },
  };
}

function fresh(start: number, end: number) {
  return Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(end) &&
    start <= end && end - start <= 60_000;
}

// Bee forgets a stamp once it expires, which looks the same as an outage. The
// contract still answers: a removed or spent batch has no balance above the
// total paid out so far. Read both providers at the agreed finalized block.
async function balanceSpent(rpcs: readonly [Rpc, Rpc], q: Order, chain: Observation) {
  const { normalized } = verifyCreated(q, chain.receipt.logs);
  const batches = batchCall(q);
  const tag = "0x" + chain.chain.finalized.toString(16);
  const [a, b] = await Promise.all(rpcs.map(async (rpc) => {
    const call = (data: string) => rpc("eth_call", [{ to: batches.to, data }, tag]);
    const [stored, out] = await Promise.all([
      call(batches.data),
      call(toFunctionSelector("currentTotalOutPayment()")),
    ]);
    check(typeof out === "string" && /^0x[0-9a-f]{64}$/.test(out));
    return { stored, out: BigInt(out) };
  }));
  check(a && b && a.stored === b.stored && a.out === b.out);
  // Once spent, a batch can be removed. Its original balance still decides.
  return (storedBatch(q, a.stored)?.balance ?? normalized) <= a.out;
}

/**
 * True only when both providers agree at a finalized block that `payer`'s
 * transaction `nonce` has already been consumed and the postage contract holds
 * no batch for `order` (neither at that finalized block nor at `latest`). Any
 * disagreement or incomplete answer throws so callers fail closed.
 */
async function noncePassedOnChain(
  rpcs: readonly [Rpc, Rpc],
  payment: Readonly<Pick<Order, "order" | "payer"> & { nonce: bigint }>,
) {
  check(rpcs[0] !== rpcs[1] && payment.nonce >= 0n);
  const call = batchCall(payment);
  const both = <T>(read: (rpc: Rpc) => Promise<T>) => Promise.all([read(rpcs[0]), read(rpcs[1])] as const);
  const chain = async (rpc: Rpc) => check((await rpc("eth_chainId", [])) === "0x64");
  const header = async (rpc: Rpc, tag: string) => {
    const value = await rpc("eth_getBlockByNumber", [tag, false]);
    check(value && typeof value === "object" && !Array.isArray(value));
    const { number, hash } = value as Record<string, unknown>;
    check(typeof number === "string" && /^0x[1-9a-f][0-9a-f]{0,13}$/.test(number));
    check(typeof hash === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(hash));
    const height = Number(number);
    check(Number.isSafeInteger(height) && (tag === "finalized" || number === tag));
    return { height, hash };
  };
  await both(chain);
  const [leftFinal, rightFinal] = await both((rpc) => header(rpc, "finalized"));
  const height = Math.min(leftFinal.height, rightFinal.height);
  const tag = "0x" + height.toString(16);
  const [aBlock, bBlock] = await Promise.all([
    leftFinal.height === height ? leftFinal : header(rpcs[0], tag),
    rightFinal.height === height ? rightFinal : header(rpcs[1], tag),
  ]);
  check(aBlock.hash === bBlock.hash);
  const inspect = async (rpc: Rpc) => {
    const [rawCount, atFinal, atLatest] = await Promise.all([
      rpc("eth_getTransactionCount", [payment.payer, tag]),
      rpc("eth_call", [call, tag]),
      rpc("eth_call", [call, "latest"]),
    ]);
    check(typeof rawCount === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i.test(rawCount));
    check(typeof atFinal === "string" && /^0x[0-9a-f]{384}$/.test(atFinal));
    check(typeof atLatest === "string" && /^0x[0-9a-f]{384}$/.test(atLatest));
    return { count: BigInt(rawCount), empty: BigInt(atFinal) === 0n && BigInt(atLatest) === 0n };
  };
  const [a, b] = await both(inspect);
  await both(chain);
  check(a.count === b.count);
  return a.empty && b.empty && a.count > payment.nonce;
}

export function livePaidReaders({
  endpoints, getIssuer, now, fetchImpl = fetch,
}: LivePaidReaderOptions): { quote: LiveOrderQuote; source: EvidenceSource } {
  const [left, right] = targets(endpoints);
  let nextId = 0;
  function pair(signal: AbortSignal) {
    const rpc = (url: string): Rpc => async (method, params) => {
      check(methods.has(method) && !signal.aborted);
      const id = ++nextId;
      const response = await fetchImpl(url, {
        method: "POST", redirect: "manual", credentials: "omit", cache: "no-store",
        referrerPolicy: "no-referrer", signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      return result(response, id, signal);
    };
    return [rpc(left), rpc(right)] as const;
  }

  const quote: LiveOrderQuote = (scope) =>
    bounded((signal) => liveOrderQuote(pair(signal), now)(scope), "invalid_live_quote");

  function issuer(batch: string) {
    return bounded(async () => structuredClone(await getIssuer(batch.slice(2)))).catch(() => null);
  }

  const source: EvidenceSource = {
    async unpaid(orders) {
      // Short, because every order it leaves out is still read on its own and
      // the page waits for both.
      const found = new Set<string>();
      await bounded((signal) => findEmptyBatches(pair(signal), orders, found), unavailable, 4_000).catch(() => {});
      return new Set(found);
    },

    async noncePassed(payment) {
      return bounded((signal) => noncePassedOnChain(pair(signal), payment), unavailable, 4_000).catch(() => false);
    },

    async observe(order, pinnedTx) {
      try {
        const q = { ...order };
        // Start each clock before I/O. A slow reply cannot renew its own freshness.
        const verifiedAt = now();
        const chain = await bounded((signal) => readLiveReceiptPair(pair(signal), q, pinnedTx));
        const at = now();
        check(fresh(verifiedAt, at));
        if (!chain) return null;
        const payment = validate(q, chain);
        const held = { ...chain, verifiedAt, observedAt: 0 };
        if (payment.state === "pending") return held;
        const bee = await issuer(payment.claim.batch);
        // A failed or conflicting read proves nothing and leaves the order held.
        const expired = !bee &&
          await bounded((signal) => balanceSpent(pair(signal), q, chain)).catch(() => false);
        const end = now();
        check(fresh(verifiedAt, end) && end >= at);
        return bee ? { ...held, bee, observedAt: at } : expired ? { ...held, expired } : held;
      } catch (error) {
        if (error instanceof OtherPurchase) throw error;
        throw new Error(unavailable);
      }
    },

    async checkLocal(claim, snapshot) {
      try {
        const c = { ...claim };
        const s = structuredClone(snapshot);
        const at = now();
        if (!s.bee || !fresh(s.verifiedAt, s.observedAt) || !fresh(s.verifiedAt, at) || s.observedAt > at)
          return false;
        // liveOrders passes the claim after pinning. Rebuild the v1 terms so
        // validate checks the full binding and issuer policy on both samples.
        const q: Order = {
          ...c, depth: 21, bucketDepth: 16, perChunk: String(BigInt(c.pricePerBlock) * quotedBlocks),
        };
        if (validate(q, s, c).state !== "resume") return false;
        const bee = await issuer(c.batch);
        const end = now();
        if (!bee || end < at || !fresh(s.verifiedAt, end)) return false;
        // The ledger will calculate funding from the first observation.
        const until = conservativeFundingEnd(s.observedAt, s.bee.stamp.batchTTL);
        const confirmed = at + bee.stamp.batchTTL * 1000;
        return bee.syncedBlock >= s.bee.syncedBlock && validate(q, { ...s, bee }, c).state === "resume" &&
          Number.isSafeInteger(until) && Number.isSafeInteger(confirmed) && confirmed >= until;
      } catch {
        return false;
      }
    },
  };
  return { quote, source };
}
