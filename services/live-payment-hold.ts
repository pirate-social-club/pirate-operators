// A payment that may still be on its way, and one that arrived beside another.
//
// An open wallet request cannot be taken back, and the contract takes a payment
// at any time. So the payer's page says when it opens the wallet and when it got
// a hash. Until such a payment has had time to arrive, nobody is asked to pay for
// another order of the same host. Only the payer of an order can say so, each
// thing counts once, and both end by themselves: a host is never held for good.
import { CommunityError, hashJson, insist } from "../packages/community/common.ts";
import { LIVE_LAST_MOMENT_MS } from "../packages/community/live.ts";
import { minRemainingSeconds } from "./community-live-receipt.ts";

/** After the price ends, for a request that is still open in the wallet. */
const OPENED_MS = 10 * 60_000;
/** After the page first reported a hash. Gnosis has a block every five seconds. */
const SENT_MS = 30 * 60_000;
/** A hash reported later than this after the price ended holds nobody. */
const LOOK_BACK_MS = 24 * 3_600_000;
/** Safety margin subtracted from what a second storage really has left on Bee,
 * so the page never promises a start date that a price rise could cut short. */
export const SECOND_STORAGE_MARGIN_MS = 12 * 3_600_000;

type Env = { DB: D1Database; MEDIA: R2Bucket };
export type HostOrders = { communityId: string; accountId: string; hostWallet: string; owner: string };
type Link = { communityId: string; order: string };
export type PaymentStep = "opened" | "sent";
export type NoncePassed = (payment: Readonly<{ order: string; payer: string; nonce: bigint }>) => Promise<boolean>;

const scope = "community_id=? AND account_id=? AND host_wallet=? AND owner=?";
const values = (host: HostOrders) => [host.communityId, host.accountId, host.hostWallet, host.owner] as const;
const stepKey = ({ communityId, order }: Link, step: PaymentStep) =>
  `live/${communityId}/payment-${step}/${hashJson(order).slice(2)}.json`;
// Optional companion records written beside the unchanged launch-format step
// records so rollback to the launch version stays open.
const openerKey = ({ communityId, order }: Link) =>
  `live/${communityId}/payment-opener/${hashJson(order).slice(2)}.json`;
const nonceKey = ({ communityId, order }: Link) =>
  `live/${communityId}/payment-nonce/${hashJson(order).slice(2)}.json`;

/** Written once. A repeated report never makes anyone wait longer. */
export async function recordPaymentStep(
  env: Env, link: Link, payer: string, step: PaymentStep, now: () => number,
  meta?: { sessionId?: string; nonce?: bigint },
) {
  const row = await env.DB.prepare("SELECT expires_ms FROM live_paid_orders WHERE community_id=? AND nonce=? AND payer=?")
    .bind(link.communityId, link.order, payer).first<{ expires_ms: number }>();
  insist(row, "live_payment_not_found", 404);
  const ending = () => { if (now() >= row.expires_ms - LIVE_LAST_MOMENT_MS) throw new CommunityError("live_price_ending", 409); };
  if (step === "opened") ending();
  await env.MEDIA.put(stepKey(link, step), JSON.stringify({ atMs: now() }), {
    onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
  });
  insist(await stepAt(env, link, step) !== null, "live_payment_unavailable", 503);
  if (step === "opened" && meta?.sessionId) {
    const key = openerKey(link);
    await env.MEDIA.put(key, JSON.stringify({ session: meta.sessionId }), {
      onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
    });
    const saved = await openerSession(env, link).catch(() => null);
    if (saved && saved !== meta.sessionId && saved !== "multiple") {
      await env.MEDIA.put(key, JSON.stringify({ session: "multiple" }), {
        httpMetadata: { contentType: "application/json" },
      });
    }
  }
  if (step === "sent" && meta?.nonce !== undefined && meta.nonce >= 0n) {
    await env.MEDIA.put(
      nonceKey(link),
      JSON.stringify({ nonce: String(meta.nonce), ...(meta.sessionId ? { session: meta.sessionId } : {}) }),
      { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" } },
    );
  }
  // Once the price has ended, others may already have looked and found nothing.
  if (step === "opened") ending();
}

async function stepAt(env: Env, link: Link, step: PaymentStep) {
  const stored = await env.MEDIA.get(stepKey(link, step));
  if (!stored) return null;
  const { atMs } = JSON.parse(await stored.text()) as { atMs?: unknown };
  insist(typeof atMs === "number" && Number.isSafeInteger(atMs), "live_payment_unavailable", 503);
  return atMs;
}

async function openerSession(env: Env, link: Link): Promise<string | null> {
  const stored = await env.MEDIA.get(openerKey(link));
  if (!stored) return null;
  const { session } = JSON.parse(await stored.text()) as { session?: unknown };
  return typeof session === "string" && session ? session : null;
}

async function sentNonce(env: Env, link: Link): Promise<{ nonce: bigint; session?: string } | null> {
  const stored = await env.MEDIA.get(nonceKey(link));
  if (!stored) return null;
  const { nonce, session } = JSON.parse(await stored.text()) as { nonce?: unknown; session?: unknown };
  if (typeof nonce !== "string" || !/^(?:0|[1-9][0-9]{0,15})$/.test(nonce)) return null;
  return { nonce: BigInt(nonce), ...(typeof session === "string" && session ? { session } : {}) };
}

/** Until when an order may still be paid, or 0 if no wallet was opened for it. */
async function payableUntil(
  env: Env, link: Link, payer: string, expires: number, now: number, noncePassed?: NoncePassed,
) {
  const [opened, sent] = await Promise.all([stepAt(env, link, "opened"), stepAt(env, link, "sent")]);
  const openedUntil = opened === null ? 0 : expires + OPENED_MS;
  const sentUntil = sent === null ? 0 : sent + SENT_MS;
  const rawUntil = Math.max(openedUntil, sentUntil);
  const any = opened !== null || sent !== null;
  if (sent === null || rawUntil <= now || !noncePassed) return { any, until: rawUntil };
  const recorded = await sentNonce(env, link).catch(() => null);
  if (!recorded) return { any, until: rawUntil };
  const passed = await noncePassed({ order: link.order, payer, nonce: recorded.nonce }).catch(() => false);
  if (!passed) return { any, until: rawUntil };
  // Once both providers agree at a finalized block that this payment's nonce
  // has been spent without creating this order's batch, the 30-minute hold
  // ends. Keep the open-wallet hold only if another session may still have a
  // prompt open in its wallet.
  const opener = opened === null ? null : await openerSession(env, link).catch(() => null);
  const singleSession = recorded.session !== undefined && opener === recorded.session;
  return { any, until: singleSession ? 0 : openedUntil };
}

/**
 * The expired orders of this host for which a wallet was opened, and until when
 * each may still be paid. Orders whose price holds block the next one anyway.
 */
export async function openedPayments(env: Env, host: HostOrders, now: number, noncePassed?: NoncePassed) {
  const { results } = await env.DB.prepare(`SELECT nonce, payer, expires_ms FROM live_paid_orders
    WHERE ${scope} AND tx IS NULL AND expires_ms<=? AND expires_ms>?`)
    .bind(...values(host), now, now - LOOK_BACK_MS).all<{ nonce: string; payer: string; expires_ms: number }>();
  const found = await Promise.all(results.map(row =>
    payableUntil(env, { communityId: host.communityId, order: row.nonce }, row.payer, row.expires_ms, now, noncePassed)));
  const until = Math.max(0, ...found.map(item => item.until));
  return { any: found.some(item => item.any), heldUntilMs: until > now ? until : undefined };
}

/** What the payer's page said of this order: a hash, or only that the wallet was asked. */
export async function reportedStep(env: Env, link: Link): Promise<PaymentStep | undefined> {
  const [opened, sent] = await Promise.all([stepAt(env, link, "opened"), stepAt(env, link, "sent")]);
  return sent !== null ? "sent" : opened !== null ? "opened" : undefined;
}

/** Until when the price after this order has to wait, also while this one still holds. */
export async function heldAfter(env: Env, link: HostOrders & Link, now: number, noncePassed?: NoncePassed) {
  const row = await env.DB.prepare(`SELECT payer, expires_ms FROM live_paid_orders WHERE ${scope} AND nonce=?`)
    .bind(...values(link), link.order).first<{ payer: string; expires_ms: number }>();
  const own = row ? (await payableUntil(env, link, row.payer, row.expires_ms, now, noncePassed)).until : 0;
  const until = Math.max((await openedPayments(env, link, now, noncePassed)).heldUntilMs ?? 0, own);
  return until > now ? until : undefined;
}

/** Nobody is asked to pay while an earlier payment may still arrive. */
export function requireNoneOnItsWay({ heldUntilMs }: { heldUntilMs?: number }) {
  if (heldUntilMs) throw new CommunityError("live_payment_on_its_way", 409, { untilMs: heldUntilMs });
}

/**
 * When two payments arrived, each pays for a live of its own, the oldest first.
 * `own` is true when the asked order is the one that has to wait. The cutoff
 * comes from what the target storage really has left on Bee (`fundedUntilMs`),
 * minus the required replay reserve and a safety margin, so the page never
 * promises more than a start will accept.
 */
export async function secondStorage(
  env: Env, host: HostOrders, order: string, released: readonly string[], forHost: boolean, now: number,
  measure: (setupId: string, order: string) => Promise<number | null>,
): Promise<{ own: boolean; untilMs: number } | undefined> {
  const { results } = await env.DB.prepare(`SELECT setup_id, nonce FROM live_paid_orders o
    WHERE ${scope} AND tx IS NOT NULL AND NOT EXISTS (SELECT 1 FROM live_broadcasts b
      WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND b.admission_state<>'unpublished')
    ORDER BY expires_ms, setup_id`)
    .bind(...values(host)).all<{ setup_id: string; nonce: string }>();
  const paid = results.filter(row => !released.includes(row.nonce));
  const at = paid.findIndex(row => row.nonce === order);
  if (at < 0 || paid.length < 2) return;
  const own = !forHost && at > 0;
  const target = paid[own ? at : at === 0 ? 1 : 0]!;
  const fundedUntilMs = await measure(target.setup_id, target.nonce).catch(() => null);
  if (fundedUntilMs === null || !Number.isSafeInteger(fundedUntilMs)) return;
  const startLimitMs = fundedUntilMs - minRemainingSeconds * 1000;
  const safeMs = startLimitMs - SECOND_STORAGE_MARGIN_MS;
  const untilMs = safeMs > now ? Math.floor(safeMs / 60_000) * 60_000 : Math.min(startLimitMs, now);
  return { own, untilMs };
}
