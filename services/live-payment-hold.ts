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

const scope = "community_id=? AND account_id=? AND host_wallet=? AND owner=?";
const values = (host: HostOrders) => [host.communityId, host.accountId, host.hostWallet, host.owner] as const;
export const stepKey = ({ communityId, order }: Link, step: PaymentStep) =>
  `live/${communityId}/payment-${step}/${hashJson(order).slice(2)}.json`;

/** Written once. A repeated report never makes anyone wait longer. */
export async function recordPaymentStep(env: Env, link: Link, payer: string, step: PaymentStep, now: () => number) {
  const row = await env.DB.prepare("SELECT expires_ms FROM live_paid_orders WHERE community_id=? AND nonce=? AND payer=?")
    .bind(link.communityId, link.order, payer).first<{ expires_ms: number }>();
  insist(row, "live_payment_not_found", 404);
  const ending = () => { if (now() >= row.expires_ms - LIVE_LAST_MOMENT_MS) throw new CommunityError("live_price_ending", 409); };
  if (step === "opened") ending();
  await env.MEDIA.put(stepKey(link, step), JSON.stringify({ atMs: now() }), {
    onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
  });
  insist(await stepAt(env, link, step) !== null, "live_payment_unavailable", 503);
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

/** Until when an order may still be paid, or 0 if no wallet was opened for it. */
async function payableUntil(env: Env, link: Link, expires: number) {
  const [opened, sent] = await Promise.all([stepAt(env, link, "opened"), stepAt(env, link, "sent")]);
  return Math.max(opened === null ? 0 : expires + OPENED_MS, sent === null ? 0 : sent + SENT_MS);
}

/**
 * The expired orders of this host for which a wallet was opened, and until when
 * each may still be paid. Orders whose price holds block the next one anyway.
 */
export async function openedPayments(env: Env, host: HostOrders, now: number) {
  const { results } = await env.DB.prepare(`SELECT nonce, expires_ms FROM live_paid_orders
    WHERE ${scope} AND tx IS NULL AND expires_ms<=? AND expires_ms>?`)
    .bind(...values(host), now, now - LOOK_BACK_MS).all<{ nonce: string; expires_ms: number }>();
  const found = await Promise.all(results.map(row =>
    payableUntil(env, { communityId: host.communityId, order: row.nonce }, row.expires_ms)));
  const until = Math.max(0, ...found);
  return { any: until > 0, heldUntilMs: until > now ? until : undefined };
}

/** What the payer's page said of this order: a hash, or only that the wallet was asked. */
export async function reportedStep(env: Env, link: Link): Promise<PaymentStep | undefined> {
  const [opened, sent] = await Promise.all([stepAt(env, link, "opened"), stepAt(env, link, "sent")]);
  return sent !== null ? "sent" : opened !== null ? "opened" : undefined;
}

/** Until when the price after this order has to wait, also while this one still holds. */
export async function heldAfter(env: Env, link: HostOrders & Link, now: number) {
  const row = await env.DB.prepare(`SELECT expires_ms FROM live_paid_orders WHERE ${scope} AND nonce=?`)
    .bind(...values(link), link.order).first<{ expires_ms: number }>();
  const until = Math.max((await openedPayments(env, link, now)).heldUntilMs ?? 0,
    row ? await payableUntil(env, link, row.expires_ms) : 0);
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
  env: Env, host: HostOrders, order: string, current: ReadonlySet<string>, forHost: boolean, now: number,
  measure: (setupId: string, order: string) => Promise<number | null>,
): Promise<{ own: boolean; untilMs: number } | undefined> {
  const { results } = await env.DB.prepare(`SELECT setup_id, nonce FROM live_paid_orders o
    WHERE ${scope} AND tx IS NOT NULL AND NOT EXISTS (SELECT 1 FROM live_broadcasts b
      WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND b.admission_state<>'unpublished')
    ORDER BY expires_ms, setup_id`)
    .bind(...values(host)).all<{ setup_id: string; nonce: string }>();
  // A receipt pinned during the lookup has not had its setup checked yet.
  const paid = results.filter(row => current.has(row.nonce));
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
