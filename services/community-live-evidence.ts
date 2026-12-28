import { keccak256, toHex } from "viem";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import type { LiveOrderShortfall, LiveStartAdmission } from "./community-live-start.ts";
import {
  conservativeFundingEnd, minRemainingSeconds, request, validate, type Order, type Observation,
} from "./community-live-receipt.ts";

type Binding = Parameters<LiveStartAdmission["read"]>[0];
type Row = {
  payer: string;
  nonce: string;
  price_per_block: string;
  per_chunk: string;
  first_block: number;
  last_block: number;
  expires_ms: number;
  tx: string | null;
  height: number | null;
  block_hash: string | null;
  log_index: number | null;
};
type Snapshot = Observation & { verifiedAt: number; observedAt: number };
type Claim = Exclude<ReturnType<typeof validate>, { state: "pending" }>["claim"];
interface EvidenceSource {
  // Read again even when a transaction was already finalized. Never accept
  // observations supplied by the browser or a persisted readiness flag.
  observe(order: Readonly<Order>, pinnedTx: string | null): Promise<Snapshot | null>;
  checkLocal(claim: Readonly<Claim>, observation: Readonly<Snapshot>): Promise<boolean>;
  unpaid?: LiveStartAdmission["unpaid"];
}
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("live_order_unavailable");
}
function digest(b: Binding) {
  return keccak256(toHex(JSON.stringify([b.communityId, b.setupId])));
}
function fresh(now: number, at: number) {
  return Number.isSafeInteger(now) && Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= 60_000;
}

function orderStore(db: D1Database, owner: string, now = Date.now) {
  const keys = (b: Binding) => [b.communityId, b.setupId, b.accountId, b.hostWallet, owner];
  const match = "community_id=? AND setup_id=? AND account_id=? AND host_wallet=? AND owner=?";
  async function load(b: Binding, review = false) {
    const available = review
      ? ` AND tx IS NULL AND NOT EXISTS (
      SELECT 1 FROM live_broadcasts b WHERE b.community_id=live_paid_orders.community_id
        AND b.setup_id=live_paid_orders.setup_id)`
      : "";
    const row = await db
      .prepare(
        `SELECT payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms,
      tx,height,block_hash,log_index FROM live_paid_orders WHERE ${match}${available}`,
      )
      .bind(...keys(b))
      .first<Row>();
    if (!row) return null;
    const quote: Order = {
      community: b.communityId,
      setup: digest(b),
      order: row.nonce,
      owner,
      payer: row.payer,
      first: row.first_block,
      last: row.last_block,
      depth: 21,
      bucketDepth: 16,
      pricePerBlock: row.price_per_block,
      perChunk: row.per_chunk,
      total: String(BigInt(row.per_chunk) * 2n ** 21n),
    };
    request(quote);
    requireEvidence(owner !== b.hostWallet && Number.isSafeInteger(row.expires_ms));
    return { quote, expires: row.expires_ms, row };
  }

  // Authenticated reservation only. The caller generates all quote fields
  // server-side and derives the payer from the authenticated sponsor session.
  // released names paid orders already recorded as too short to start.
  // checkedAt is when expired orders were last checked for a late payment. One
  // that has expired since then has not been, so it still blocks this one.
  async function reserve(
    b: Binding, payer: string, q: Order, expires: number, released: readonly string[] = [], checkedAt = now(),
  ) {
    request(q);
    requireEvidence(
      q.community === b.communityId &&
        q.setup === digest(b) &&
        q.owner === owner &&
        owner !== b.hostWallet &&
        q.payer === payer &&
        b.accountId &&
        Number.isSafeInteger(expires) &&
        now() < expires,
    );
    // Check all invitations for this host inside the same statement. An
    // outstanding purchase remains recoverable after its quote expires.
    await db
      .prepare(
        `INSERT OR IGNORE INTO live_paid_orders
      (community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?
      WHERE NOT EXISTS (
        SELECT 1 FROM live_paid_orders o
        WHERE o.community_id=? AND o.account_id=? AND o.host_wallet=? AND o.owner=?
          AND (o.tx IS NOT NULL OR o.expires_ms>?)
          AND NOT (o.tx IS NOT NULL AND o.nonce IN (SELECT value FROM json_each(?)))
          AND NOT EXISTS (SELECT 1 FROM live_broadcasts started
            WHERE started.community_id=o.community_id AND started.setup_id=o.setup_id
              AND started.admission_state IN ('live','ended'))
      )`,
      )
      .bind(
        ...keys(b),
        payer,
        q.order,
        q.pricePerBlock,
        q.perChunk,
        q.first,
        q.last,
        expires,
        b.communityId,
        b.accountId,
        b.hostWallet,
        owner,
        checkedAt,
        JSON.stringify(released),
      )
      .run();
    // Only the actual winner may disclose a transaction, including on an
    // idempotent retry. This setup never rotates, even when its order expires.
    const stored = await load(b);
    if (
      !(
        stored &&
        stored.row.tx === null &&
        stored.expires === expires &&
        now() < expires &&
        stored.quote.order === q.order &&
        stored.quote.payer === payer &&
        stored.quote.first === q.first &&
        stored.quote.last === q.last &&
        stored.quote.pricePerBlock === q.pricePerBlock &&
        stored.quote.perChunk === q.perChunk
      )
    )
      throw new CommunityError("live_reservation_unavailable", 409);
    return stored.quote;
  }

  return { keys, match, load, reserve };
}

// Only an explicitly issued public link resolves to a private order. Neither
// setup IDs nor purchase nonces are accepted as lookup fields from HTTP.
type PaymentLink = Binding & { readonly owner: string; readonly order: string };

// This key belongs to the unique order nonce. Only the hashed pointer name
// is saved here. Its presence never grants a lookup or authorizes payment.
export const LIVE_LINK_RECORD = "livePaymentLink:";
export function paymentPointer(communityId: string, handle: string) {
  return `live/${communityId}/payment-link/${hashJson(handle).slice(2)}.json`;
}
export function paymentHandle(link: PaymentLink) {
  return hashJson(["pirate.live-payment-link/1", link]).slice(2);
}

// Stable across retries and settlement. The private setup UUID supplies
// server-generated randomness. No payment or signing authority is encoded.
export async function reservedPaymentLink(db: D1Database, owner: string, binding: Binding) {
  const stored = await orderStore(db, owner).load(binding);
  if (!stored) return null;
  const { communityId, setupId, accountId, hostWallet } = binding;
  const link = { communityId, setupId, accountId, hostWallet, owner, order: stored.quote.order };
  const handle = paymentHandle(link);
  return { handle, link, payer: stored.quote.payer };
}

function paymentTerms(quote: Order, expires: number, plan: ReturnType<typeof request>, nowMs: number) {
  return {
    method: "contract",
    network: "Gnosis",
    community: quote.community,
    amountDisplay: plan.xBZZ + " xBZZ",
    contractAddress: plan.buy.to,
    expiresAtMs: expires,
    expiresInMs: Math.max(0, expires - nowMs),
  };
}

// GET must not call refresh. Only private reconciliation can pin a purchase.
// There is no durable issuer observation, so a pin never proves readiness.
export async function publicLivePayment(
  db: D1Database, link: PaymentLink, now: number, released?: (tx: string) => Promise<boolean>,
) {
  const stored = await orderStore(db, link.owner).load(link);
  if (!stored || stored.quote.order !== link.order) return null;
  const { quote, row, expires } = stored;
  const plan = request(quote);
  const tx = row.tx;
  if (tx !== null) {
    const hash = /^0x(?!0{64}$)[0-9a-f]{64}$/;
    requireEvidence(
      typeof tx === "string" &&
        hash.test(tx) &&
        typeof row.block_hash === "string" &&
        hash.test(row.block_hash) &&
        row.height !== null &&
        Number.isSafeInteger(row.height) &&
        row.height >= quote.first &&
        row.log_index !== null &&
        Number.isSafeInteger(row.log_index) &&
        row.log_index >= 0,
    );
  }
  return {
    ...paymentTerms(quote, expires, plan, now),
    phase: tx !== null ? (await released?.(tx) ? "released" : "preparing") : now >= expires ? "expired" : "review",
    transactions: tx === null ? [] : [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + tx }],
  };
}

// Only the authenticated payer can inspect calldata. The account in the
// setup binding belongs to the broadcaster and need not be the payer.
export async function payerLiveReview(
  db: D1Database, link: PaymentLink, payer: string, now: () => number,
  canOffer?: LiveStartAdmission["canOffer"],
) {
  const stored = await orderStore(db, link.owner).load(link, true);
  if (
    !stored ||
    stored.quote.order !== link.order ||
    stored.quote.payer !== payer ||
    stored.row.tx !== null ||
    !(now() < stored.expires)
  )
    return null;
  const { quote, expires } = stored;
  if (canOffer && !(await canOffer(link, quote))) return null;
  const at = now();
  if (!(at < expires)) return null;
  const plan = request(quote),
    { approve, buy } = plan;
  const { community, owner, order, perChunk, total, depth, bucketDepth } = quote;
  return {
    ...paymentTerms(quote, expires, plan, at),
    phase: "review",
    transactions: [],
    review: {
      community,
      payer,
      owner,
      order,
      token: approve.to,
      perChunk,
      total,
      depth,
      bucketDepth,
      immutable: true,
      approval: approve.data,
      purchase: buy.data,
    },
  };
}

// Trusted server input only. Terms never select the payer, host or Bee owner.
export type LiveOrderQuote = (
  scope: Binding & { readonly owner: string; readonly payer: string },
) => Promise<{
  chainId: 100;
  order: string;
  pricePerBlock: string;
  perChunk: string;
  first: number;
  last: number;
  observedAtMs: number;
  expiresAtMs: number;
}>;

export async function reserveLiveOrder(
  db: D1Database,
  owner: string,
  binding: Binding,
  payer: string,
  quote: LiveOrderQuote,
  eligible: () => boolean,
  now: () => number,
  released: () => Promise<readonly string[]>,
) {
  const store = orderStore(db, owner, now);
  async function alreadyReserved() {
    const prior = await store.load(binding);
    if (!prior) return false;
    // No terms are returned by this endpoint. The private review reads the winner.
    if (!eligible() || prior.quote.payer !== payer || prior.row.tx !== null || !(now() < prior.expires))
      throw new CommunityError("live_reservation_unavailable", 409);
    return true;
  }
  if (await alreadyReserved()) return;
  // Check older orders first. A slow reading must not age the new quote.
  const checkedAt = now();
  const names = await released();
  const terms = await quote({ ...binding, owner, payer });
  const at = now();
  requireEvidence(
    eligible() &&
      terms.chainId === 100 &&
      fresh(at, terms.observedAtMs) &&
      Number.isSafeInteger(terms.expiresAtMs) &&
      terms.expiresAtMs > at &&
      typeof terms.perChunk === "string" &&
      /^[1-9][0-9]{0,77}$/.test(terms.perChunk),
  );
  await store
    .reserve(
      binding,
      payer,
      {
        community: binding.communityId,
        setup: digest(binding),
        owner,
        payer,
        order: terms.order,
        first: terms.first,
        last: terms.last,
        depth: 21,
        bucketDepth: 16,
        pricePerBlock: terms.pricePerBlock,
        perChunk: terms.perChunk,
        total: String(BigInt(terms.perChunk) * 2n ** 21n),
      },
      terms.expiresAtMs,
      names,
      checkedAt,
    )
    .catch(async (error) => {
      // A simultaneous request may have won while this quote was in flight.
      // Keep the ledger's exact-quote checks for callers that consume its terms.
      if (
        !(error instanceof CommunityError && error.code === "live_reservation_unavailable") ||
        !(await alreadyReserved())
      )
        throw error;
    });
}

export function liveOrders(db: D1Database, owner: string, source: EvidenceSource, now = Date.now) {
  const { keys, match, load, reserve } = orderStore(db, owner, now);

  async function refresh(b: Binding) {
    const stored = await load(b);
    return stored && reconcile(b, stored);
  }

  async function reconcile(b: Binding, stored: NonNullable<Awaited<ReturnType<typeof load>>>) {
    const { quote, row } = stored;
    const snapshot = structuredClone(await source.observe({ ...quote }, row.tx));
    if (snapshot === null) {
      requireEvidence(row.tx === null);
      return null;
    }
    requireEvidence(fresh(now(), snapshot.verifiedAt));
    const validUntilMs = snapshot.verifiedAt + 60_000;
    const result = validate(quote, snapshot);
    if (result.state === "pending") {
      requireEvidence(row.tx === null);
      return { phase: "confirming", tx: snapshot.tx.hash, validUntilMs } as const;
    }
    const c = result.claim;
    // Pin the first finalized event even when Bee is still syncing. Compare
    // after a lost update as well as after a restart. Never replace a claim.
    if (row.tx === null) {
      await db
        .prepare(
          `UPDATE OR IGNORE live_paid_orders SET tx=?,height=?,block_hash=?,log_index=?
        WHERE ${match} AND nonce=? AND payer=? AND price_per_block=? AND per_chunk=? AND first_block=? AND last_block=? AND expires_ms=? AND tx IS NULL`,
        )
        .bind(
          c.tx,
          c.block,
          c.blockHash,
          c.logIndex,
          ...keys(b),
          c.order,
          c.payer,
          c.pricePerBlock,
          quote.perChunk,
          c.first,
          c.last,
          stored.expires,
        )
        .run();
    }
    const pinned = (await load(b))?.row;
    requireEvidence(
      pinned &&
        pinned.nonce === c.order &&
        pinned.payer === c.payer &&
        pinned.price_per_block === c.pricePerBlock &&
        pinned.per_chunk === quote.perChunk &&
        pinned.first_block === c.first &&
        pinned.last_block === c.last &&
        pinned.expires_ms === stored.expires &&
        pinned.tx === c.tx &&
        pinned.height === c.block &&
        pinned.block_hash === c.blockHash &&
        pinned.log_index === c.logIndex,
    );
    if (result.state === "paid_hold") return { phase: "preparing", tx: c.tx, claim: c, validUntilMs } as const;
    if (result.state === "paid_short") {
      const observedAtMs = snapshot.expired === true ? snapshot.verifiedAt : snapshot.observedAt;
      requireEvidence(fresh(now(), observedAtMs));
      const short: LiveOrderShortfall = {
        batch: c.batch, minimumSeconds: minRemainingSeconds, remainingSeconds: result.remaining, observedAtMs,
      };
      return { phase: "preparing", tx: c.tx, claim: c, validUntilMs, short } as const;
    }
    requireEvidence(snapshot.bee && fresh(now(), snapshot.observedAt));
    const fundedUntilMs = conservativeFundingEnd(snapshot.observedAt, snapshot.bee.stamp.batchTTL);
    requireEvidence((await source.checkLocal({ ...c }, structuredClone(snapshot))) === true);
    const at = now();
    requireEvidence(
      fresh(at, snapshot.verifiedAt) &&
        fresh(at, snapshot.observedAt) &&
        Number.isSafeInteger(fundedUntilMs) &&
        fundedUntilMs > at,
    );
    const purchase = {
      ...c,
      accountId: b.accountId,
      hostWallet: b.hostWallet,
      finalized: true,
      observedAt: snapshot.observedAt,
      verifiedAt: snapshot.verifiedAt,
      fundedUntilMs,
    };
    return {
      phase: "ready",
      tx: c.tx,
      claim: c,
      purchase,
      validUntilMs: Math.min(validUntilMs, snapshot.observedAt + 60_000, fundedUntilMs),
    } as const;
  }

  const admission: LiveStartAdmission = {
    owner,
    ...(source.unpaid ? { unpaid: source.unpaid } : {}),
    async confirm(b, order, actor, accountId) {
      const stored = await load(b);
      if (
        !stored ||
        stored.quote.order !== order ||
        !(actor === stored.quote.payer || (b.hostWallet === actor && b.accountId === accountId))
      )
        return null;
      const observed = await reconcile(b, stored);
      // A concurrent refresh can pin while this poll sees no event or an
      // unfinalized event. Never suggest paying again against that newer pin.
      const latest = await load(b);
      requireEvidence(
        latest &&
          latest.expires === stored.expires &&
          JSON.stringify(latest.quote) === JSON.stringify(stored.quote),
      );
      if (!observed) {
        requireEvidence(latest.row.tx === null);
        return { phase: now() >= stored.expires ? "expired" : "waiting" };
      }
      const { phase, tx, validUntilMs } = observed;
      requireEvidence(
        Number.isSafeInteger(validUntilMs) &&
          now() < validUntilMs &&
          latest.row.tx === (phase === "confirming" ? null : tx),
      );
      return {
        phase, tx, validUntilMs,
        ...(observed.phase === "ready" ? { fundedUntilMs: observed.purchase.fundedUntilMs } : {}),
        ...("short" in observed ? { short: observed.short } : {}),
      };
    },
    async read(binding) {
      const result = await refresh(binding);
      return result?.phase === "ready" ? result.purchase : null;
    },
  };
  return { load, reserve, refresh, admission };
}
