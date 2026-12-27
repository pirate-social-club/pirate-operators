// Private inputs from the order ledger and server observations.
// A finalized payment alone cannot authorize storage use.
export interface Order {
  community: string;
  setup: string;
  order: string;
  owner: string;
  payer: string;
  first: number;
  last: number;
  depth: number;
  bucketDepth: number;
  // PLUR per chunk per block, read and pinned by the server at quote time.
  pricePerBlock: string;
  perChunk: string;
  total: string;
}
interface EventRow {
  address: string;
  topics: string[];
  removed: boolean;
  logIndex: number;
  data: string;
}
interface Issuer {
  owner: string;
  healthy: boolean;
  peers: number;
  syncedBlock: number;
  stamp: {
    batchID: string;
    usable: boolean;
    exists: boolean;
    immutableFlag: boolean;
    depth: number;
    bucketDepth: number;
    batchTTL: number;
    utilization: number;
    bucketUpperBound?: number;
    utilizationRatio: number;
  };
}
export interface Observation {
  tx: {
    chainId: number;
    hash: string;
    from: string;
    to: string;
    input: string;
    value: string;
  };
  receipt: {
    chainId: number;
    blockHash: string;
    blockNumber: number;
    transactionHash: string;
    status: string;
    logs: EventRow[];
  };
  chain: {
    chainId: number;
    finalized: number;
    txHash: string;
    height: number;
    canonicalHash: string;
  };
  bee?: Issuer;
  // Both providers agree that the paid balance is spent at a finalized block.
  expired?: boolean;
}

import { decodeAbiParameters, encodeAbiParameters, keccak256, parseAbiParameters, toFunctionSelector } from "viem";

// The replay stays public for 72 hours from the start of a broadcast. The extra
// day keeps the storage alive for that long even if its price then averages one
// third higher. Prices also move before the start, so require a fresh reading.
// Before shortening the default, calculate the reserve from each order's saved replay time.
export const replayHours = 72;
export const maxSavedReplayHours = 72;
export const minRemainingSeconds = (replayHours + 24) * 3600;
export const quotedBlocks = 8n * 17280n;

// Bee reports remaining seconds in whole blocks. Reserve one five-second
// step so a boundary during the ledger write cannot extend either sample.
export function conservativeFundingEnd(observedAt: number, batchTTL: number) {
  return observedAt + (batchTTL - 5) * 1000;
}
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
export const batchCreatedTopic =
  "0x9b088e2c89b322a3c1d81515e1c88db3d386d022926f0e2d0b9b5813b7413d58";
const abi = (types: string, values: unknown[]) =>
  encodeAbiParameters(parseAbiParameters(types), values);
function check(value: unknown, reason = "invalid_evidence") {
  if (!value) throw new Error(reason);
}
function fixed(value: unknown, n: number) {
  check(
    typeof value === "string" &&
      new RegExp("^0x[0-9a-f]{" + n + "}$").test(value) &&
      value !== "0x" + "0".repeat(n),
  );
}
function height(n: number) {
  check(Number.isSafeInteger(n) && n >= 0);
}
function amount(s: string) {
  check(
    typeof s === "string" &&
      /^[1-9][0-9]{0,77}$/.test(s) &&
      BigInt(s) < 2n ** 256n,
  );
  return BigInt(s);
}

const batchOf = (q: Pick<Order, "payer" | "order">) => keccak256(abi("address,bytes32", [q.payer, q.order]));

// order is the globally unique persisted bytes32 createBatch nonce.
// Store the binding to community, setup and quote before issuing either call.
export function request(q: Order) {
  for (const k of ["community", "setup", "order"] as const) fixed(q[k], 64);
  fixed(q.owner, 40);
  fixed(q.payer, 40);
  height(q.first);
  height(q.last);
  check(
    q.first <= q.last &&
      q.last - q.first < 2048 &&
      q.owner !== q.payer &&
      q.depth === 21 &&
      q.bucketDepth === 16,
  );
  const per = amount(q.perChunk),
    total = amount(q.total);
  check(per * 2n ** 21n === total, "amount");
  check(per === amount(q.pricePerBlock) * quotedBlocks, "quote_duration");
  const batch = batchOf(q);
  const call = (to: string, selector: string, args: string) => ({
    chainId: "0x64",
    from: q.payer,
    to,
    value: "0x0",
    data: selector + args.slice(2),
  });
  const digits = q.total.padStart(17, "0");
  return {
    batch,
    xBZZ: digits.slice(0, -16) + "." + digits.slice(-16),
    approve: call(
      token,
      "0x095ea7b3",
      abi("address,uint256", [postage, total]),
    ),
    buy: call(
      postage,
      "0x5239af71",
      abi("address,uint256,uint8,uint8,bytes32,bool", [
        q.owner,
        per,
        q.depth,
        q.bucketDepth,
        q.order,
        true,
      ]),
    ),
  };
}

// Seconds left on this exact stamp, or null when the reading is incomplete.
// A negative lifetime is not a measurement. Never treat it as a short one.
function lifetime(
  q: Order,
  batch: string,
  block: number,
  bee: Issuer | undefined,
) {
  const s = bee?.stamp;
  if (
    !bee ||
    !s ||
    bee.owner !== q.owner ||
    bee.healthy !== true ||
    !Number.isSafeInteger(bee.peers) ||
    bee.peers < 1 ||
    !Number.isSafeInteger(bee.syncedBlock) ||
    bee.syncedBlock - block < 10
  )
    return null;
  return (s.batchID === batch.slice(2) || s.batchID === batch) &&
    s.exists === true &&
    s.immutableFlag === true &&
    s.depth === q.depth &&
    s.bucketDepth === q.bucketDepth &&
    Number.isSafeInteger(s.batchTTL) &&
    s.batchTTL >= 0
    ? s.batchTTL
    : null;
}

function writable(q: Order, s: Issuer["stamp"] | undefined) {
  const bound = 2 ** (q.depth - q.bucketDepth);
  return (
    s?.usable === true &&
    Number.isSafeInteger(s.utilization) &&
    s.utilization >= 0 &&
    (s.bucketUpperBound === undefined || s.bucketUpperBound === bound) &&
    s.utilizationRatio === s.utilization / bound &&
    s.utilizationRatio <= 0.9
  );
}

// tx, receipt and header linkage are normalized by a trusted observer.
// previous must come from a transaction locking every overlapping claim.
export function validate(
  q: Order,
  { tx, receipt: r, chain: c, bee, expired }: Observation,
  previous: Record<string, unknown> | null = null,
) {
  const { batch, buy } = request(q);
  check(tx.chainId === 100 && r.chainId === 100 && c.chainId === 100, "chain");
  fixed(tx.hash, 64);
  fixed(r.blockHash, 64);
  height(r.blockNumber);
  height(c.finalized);
  check(
    r.transactionHash === tx.hash &&
      c.txHash === tx.hash &&
      c.height === r.blockNumber &&
      c.canonicalHash === r.blockHash,
    "canonicality",
  );
  check(
    tx.from === q.payer &&
      tx.to === buy.to &&
      tx.input === buy.data &&
      tx.value === "0",
    "transaction",
  );
  check(
    r.status === "0x1" && q.first <= r.blockNumber,
    "status_or_window",
  );
  const { logIndex } = verifyCreated(q, r.logs);
  if (c.finalized < r.blockNumber) {
    check(previous === null, "finality_regressed");
    return { state: "pending" } as const;
  }
  const claim = {
    chainId: 100,
    community: q.community,
    setup: q.setup,
    order: q.order,
    owner: q.owner,
    payer: q.payer,
    pricePerBlock: q.pricePerBlock,
    total: q.total,
    first: q.first,
    last: q.last,
    tx: tx.hash,
    block: r.blockNumber,
    blockHash: r.blockHash,
    logIndex,
    batch,
  };
  if (previous !== null) {
    check(
      Object.entries(claim).every(([k, v]) => previous[k] === v),
      "claim_conflict",
    );
  }
  const remaining = expired === true ? 0 : lifetime(q, batch, r.blockNumber, bee);
  // Conclusively too short to carry a replay. This is not a transient hold.
  if (remaining !== null && remaining < minRemainingSeconds)
    return { state: "paid_short", claim, remaining } as const;
  if (remaining === null || !writable(q, bee?.stamp))
    return { state: "paid_hold", claim } as const;
  return { state: previous === null ? "claimable" : "resume", claim } as const;
}

/**
 * The payer's batch id was used on-chain by a purchase that cannot pay this
 * order. The reading itself worked, so this is not an outage, and the order
 * can never be paid.
 *
 * Why an OtherPurchase cannot be used safely after all:
 * - Wrong batch terms (owner, depth, bucketDepth, or mutable flag) mean the
 *   community Bee node cannot safely write or keep the replay.
 * - Another sender, contract wrapper/relayer/bundler, calldata, or value breaks
 *   the direct-EOA authorization bound to this order, can share a single
 *   transaction hash or emit multiple BatchCreated logs across unrelated calls
 *   (conflicting with `logs.length === 1` and `live_paid_orders.tx UNIQUE`),
 *   and pinning such a tx would break rollback to the launch version whose
 *   `readLiveChain` and `validate` strictly require `tx.from === q.payer`,
 *   `tx.to === buy.to`, `tx.input === buy.data`, and `tx.value === "0x0"`.
 */
export class OtherPurchase extends Error {
  readonly evidence: string;
  readonly tx?: string;
  constructor(reason: string, evidence: unknown[]) {
    super(reason);
    this.evidence = JSON.stringify(evidence);
    if (reason === "transaction" && typeof evidence[0] === "string" &&
        /^0x(?!0{64}$)[0-9a-f]{64}$/.test(evidence[0])) {
      this.tx = evidence[0];
    }
  }
}

// The contract keys a batch by payer and nonce, so one read answers whether this
// order was ever paid. It records the block that created the batch. A top-up
// keeps that block, and only the owner could change it, by raising the depth.
export function batchCall(q: Pick<Order, "payer" | "order">) {
  fixed(q.payer, 40);
  fixed(q.order, 64);
  return { to: postage, data: toFunctionSelector("batches(bytes32)") + batchOf(q).slice(2) };
}
/** Null when the contract holds no such batch: never paid, or spent and removed. */
export function storedBatch(q: Order, value: unknown) {
  check(typeof value === "string" && /^0x[0-9a-f]{384}$/.test(value), "batch");
  if (BigInt(value as string) === 0n) return null;
  const [owner, depth, bucketDepth, immutable, balance, created] = decodeAbiParameters(
    parseAbiParameters("address,uint8,uint8,bool,uint256,uint256"), value as `0x${string}`);
  height(Number(created));
  if (owner.toLowerCase() !== q.owner || depth !== q.depth || bucketDepth !== q.bucketDepth || !immutable)
    throw new OtherPurchase("batch", [owner, depth, bucketDepth, immutable, Number(created)]);
  return { balance, created: Number(created) };
}

export function verifyCreated(q: Order, rows: EventRow[]) {
  const { batch } = request(q);
  check(Array.isArray(rows));
  const logs = rows.filter((l) => {
    check(Array.isArray(l?.topics));
    return l.address === postage && l.topics[0] === batchCreatedTopic;
  });
  check(logs.length === 1, "event_count");
  const l = logs[0]!;
  height(l.logIndex);
  check(
    l.removed === false &&
      l.topics.length === 2 &&
      l.topics[1] === batch &&
      typeof l.data === "string" &&
      /^0x[0-9a-f]{384}$/.test(l.data),
    "event",
  );
  const normalized = BigInt("0x" + l.data.slice(66, 130));
  check(
    normalized >= BigInt(q.perChunk) &&
      l.data ===
        abi("uint256,uint256,address,uint8,uint8,bool", [
          BigInt(q.total),
          normalized,
          q.owner,
          q.depth,
          q.bucketDepth,
          true,
        ]),
    "terms",
  );
  return { batch, logIndex: l.logIndex, normalized };
}
