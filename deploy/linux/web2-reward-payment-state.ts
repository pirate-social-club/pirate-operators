/** Refuse an upgrade while a prize payment made for the earlier wallet call may
 * still be in flight, or—on a running site—while a prize drawing is being
 * opened, closes within 60 minutes, is being sealed, or is waiting to be drawn
 * within 60 minutes of its expected end. The successor can neither settle nor
 * cancel an earlier payment, and stopping a running site through a drawing
 * deadline can miss its seal. Once a drawing is more than 60 minutes past its
 * expected end, or when the site is already down, drawings no longer block
 * because the successor picks up every unfinished drawing state (opening
 * without offer, open past deadline, closed unsealed, and sealed not drawn) on
 * ManagedDrawings.tick(). Reads a private snapshot and changes nothing. */
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { isPayOnceId } from "../../packages/rewards/pay-once.ts";
import { listSqliteFiles } from "./web2-host-inspect.ts";
import { paidLiveSnapshot, unreadableReason } from "./web2-live-paid-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const UNAVAILABLE = "web2_upgrade_reward_payment_state_unavailable";
const IN_FLIGHT = "web2_upgrade_old_reward_payment_in_flight";
const APPLICATION_TABLES = ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"];
const CLOSE_GUARD_MS = 60 * 60 * 1000;
const SETTLE_GRACE_MS = 2 * 60 * 1000;
const OVERDUE_LIMIT_MS = 60 * 60 * 1000;
const MAX_TIME_MS = 8_640_000_000_000_000;

export interface RewardPaymentCheckOptions {
  now?: number;
  /** False when the site is already down before the update begins; old
   * IN_FLIGHT payments still block, while prize drawings do not. */
  checkDrawings?: boolean;
  /** Optional sink populated with non-secret identifiers of drawing rows whose
   * deadline could not be computed (non-blocking warnings). */
  warnings?: string[];
}

function validMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIME_MS;
}

function safeRowLabel(table: string, offerId: unknown): string {
  return typeof offerId === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(offerId)
    ? `${table}:${offerId}` : table;
}

function revealMs(cutoffAt: unknown, drawingId: unknown, delayMs: number): number | undefined {
  if (!validMs(cutoffAt)) return undefined;
  if (typeof drawingId === "string" && /^[1-9][0-9]{0,12}$/.test(drawingId)) {
    const reveal = 1_692_803_367_000 + 3000 * (Number(drawingId) - 1);
    if (validMs(reveal) && reveal >= cutoffAt) return reveal;
  }
  const fallback = cutoffAt + delayMs;
  return validMs(fallback) ? fallback : undefined;
}

function drawEndMs(cutoffAt: unknown, drawingId: unknown, delayMs: number): number | undefined {
  const reveal = revealMs(cutoffAt, drawingId, delayMs);
  if (reveal === undefined) return undefined;
  const end = reveal + SETTLE_GRACE_MS;
  return validMs(end) ? end : undefined;
}

function sealDeadlineMs(cutoffAt: unknown, drawingId: unknown, delayMs: number, sealMarginMs: number): number | undefined {
  const reveal = revealMs(cutoffAt, drawingId, delayMs);
  if (reveal === undefined || !validMs(cutoffAt)) return undefined;
  if (sealMarginMs > 0 && reveal - sealMarginMs > cutoffAt) return reveal - sealMarginMs;
  return reveal;
}

function hardEndMs(computedEnd: number | undefined): number | undefined {
  if (computedEnd === undefined) return undefined;
  const end = computedEnd + OVERDUE_LIMIT_MS;
  return validMs(end) ? end : undefined;
}

interface BlockingWorkResult {
  blocking: string | null;
  warnings: string[];
}

/** Refusal text and non-blocking warnings for one database, or undefined for another database. */
function blockingRewardWork(
  db: DatabaseSync,
  now: number,
  delayMs: number,
  sealMarginMs: number,
  checkDrawings: boolean,
): BlockingWorkResult | undefined {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  if (!APPLICATION_TABLES.every(name => tables.has(name))) return undefined;
  if (tables.has("reward_payments")) {
    // A prepared payment that was never opened can still be cancelled later, and
    // a confirmed or cancelled one is final. Any other state counts as open.
    const oldOpen = db.prepare(`SELECT guard_nonce AS id FROM reward_payments
      WHERE state NOT IN ('confirmed','cancelled') AND (state<>'prepared' OR dispatch_at IS NOT NULL)`).all()
      .some(({ id }) => typeof id !== "string" || !isPayOnceId(id));
    if (oldOpen) return { blocking: IN_FLIGHT, warnings: [] };
  }
  if (!checkDrawings) return { blocking: null, warnings: [] };
  const found: { code: string; recheckAt: number }[] = [];
  const warnings: string[] = [];
  const warn = (label: string) => {
    if (!warnings.includes(label)) warnings.push(label);
  };
  const note = (code: string, recheckAt: number) => {
    found.push({ code, recheckAt });
  };
  if (tables.has("reward_anchor_slots")) {
    const hasOffers = tables.has("reward_offers");
    const hasIntents = tables.has("reward_drawing_intents");
    const disposed = hasOffers ? `EXISTS(SELECT 1 FROM reward_offers o WHERE o.program_id=s.program_id
      AND o.offer_id=s.offer_id AND o.state='no_prize' AND json_valid(o.settlement_evidence)
      AND json_extract(o.settlement_evidence,'$.schema')='pirate.group-missed/1'
      AND json_extract(o.settlement_evidence,'$.commitment')=s.commitment
      AND json_extract(o.settlement_evidence,'$.first.nonce')=s.opening_nonce
      AND json_extract(o.settlement_evidence,'$.second.nonce')=s.seal_nonce)` : "0";
    const rows = db.prepare(`SELECT s.offer_id, s.opening_hash,
      ${hasOffers ? "o.state" : "NULL"} AS offer_state,
      ${hasOffers ? "o.cutoff_at" : "NULL"} AS offer_cutoff_at,
      ${hasOffers ? "o.drawing_id" : "NULL"} AS offer_drawing_id,
      ${hasIntents ? "(SELECT i.terms_json FROM reward_drawing_intents i WHERE i.program_id=s.program_id AND i.offer_id=s.offer_id AND i.kind='open')" : "NULL"} AS terms_json,
      ${hasIntents ? "EXISTS(SELECT 1 FROM reward_drawing_intents i WHERE i.sender=s.sender AND i.nonce=s.seal_nonce)" : "0"} AS sealing
      FROM reward_anchor_slots s
      ${hasOffers ? "LEFT JOIN reward_offers o ON o.program_id=s.program_id AND o.offer_id=s.offer_id" : ""}
      WHERE s.seal_hash IS NULL AND NOT ${disposed}`).all();
    for (const row of rows) {
      let terms: { opensAt?: unknown; cutoffAt?: unknown; drawingId?: unknown } | null = null;
      if (typeof row.terms_json === "string") {
        try { terms = JSON.parse(row.terms_json) as { opensAt?: unknown; cutoffAt?: unknown; drawingId?: unknown }; } catch { terms = null; }
      }
      const hasOffer = row.offer_state !== null;
      if (!row.opening_hash || !hasOffer) {
        const opensAt = terms && validMs(terms.opensAt) ? terms.opensAt : undefined;
        const cutoffAt = terms && validMs(terms.cutoffAt) ? terms.cutoffAt : undefined;
        const drawEnd = terms ? drawEndMs(terms.cutoffAt, terms.drawingId, delayMs) : undefined;
        const computedEnd = opensAt !== undefined && cutoffAt !== undefined && cutoffAt - opensAt > CLOSE_GUARD_MS
          ? opensAt : drawEnd;
        const hardEnd = hardEndMs(computedEnd);
        if (computedEnd === undefined || hardEnd === undefined) {
          warn(safeRowLabel("reward_anchor_slots", row.offer_id));
          continue;
        }
        if (now >= hardEnd) continue;
        const code = opensAt !== undefined && now >= opensAt
          ? "web2_upgrade_reward_drawing_overdue" : "web2_upgrade_reward_drawing_opening";
        note(code, now < computedEnd ? computedEnd : hardEnd);
      } else if (row.sealing && row.offer_state !== "open" && row.offer_state !== "closed") {
        const cutoff = validMs(row.offer_cutoff_at) ? row.offer_cutoff_at : terms?.cutoffAt;
        const drawingId = row.offer_drawing_id ?? terms?.drawingId;
        const computedEnd = drawEndMs(cutoff, drawingId, delayMs);
        const beforeMs = sealDeadlineMs(cutoff, drawingId, delayMs, sealMarginMs);
        const hardEnd = hardEndMs(computedEnd);
        if (computedEnd === undefined || beforeMs === undefined || hardEnd === undefined) {
          warn(safeRowLabel("reward_anchor_slots", row.offer_id));
          continue;
        }
        if (now >= hardEnd) continue;
        const code = now >= beforeMs ? "web2_upgrade_reward_drawing_overdue" : "web2_upgrade_reward_drawing_sealing";
        note(code, now < computedEnd ? computedEnd : hardEnd);
      }
    }
  }
  if (tables.has("reward_offers")) {
    const offers = db.prepare(
      "SELECT offer_id, state, cutoff_at, drawing_id, settlement_evidence FROM reward_offers WHERE state IN ('open','closed')",
    ).all();
    for (const row of offers) {
      const cutoffAt = row.cutoff_at;
      const computedEnd = drawEndMs(cutoffAt, row.drawing_id, delayMs);
      const beforeMs = sealDeadlineMs(cutoffAt, row.drawing_id, delayMs, sealMarginMs);
      const hardEnd = hardEndMs(computedEnd);
      if (!validMs(cutoffAt) || computedEnd === undefined || beforeMs === undefined || hardEnd === undefined) {
        warn(safeRowLabel("reward_offers", row.offer_id));
        continue;
      }
      if (row.state === "open" && cutoffAt > now + CLOSE_GUARD_MS) continue;
      if (now >= hardEnd) continue;
      const recheckAt = now < computedEnd ? computedEnd : hardEnd;
      if (row.state === "closed") {
        note(row.settlement_evidence
          ? "web2_upgrade_reward_drawing_awaiting_draw"
          : (now >= beforeMs ? "web2_upgrade_reward_drawing_overdue" : "web2_upgrade_reward_drawing_sealing"),
        recheckAt);
      } else if (cutoffAt <= now) {
        note(now >= beforeMs ? "web2_upgrade_reward_drawing_overdue" : "web2_upgrade_reward_drawing_sealing", recheckAt);
      } else {
        note("web2_upgrade_reward_drawing_closing_soon", recheckAt);
      }
    }
  }
  if (!found.length) return { blocking: null, warnings };
  const picked = found.reduce((best, next) => (next.recheckAt > best.recheckAt ? next : best));
  return {
    blocking: `${picked.code}: look again at ${new Date(picked.recheckAt).toISOString()}`,
    warnings,
  };
}

export async function requireNoOldRewardPayment(
  policy: Pick<Web2RuntimeBindingPolicy, "graph" | "target" | "privatePractice" | "privatePracticeTemplate">,
  nowOrOptions: number | RewardPaymentCheckOptions = Date.now(),
): Promise<void> {
  const rewards = policy.privatePractice?.rewards ?? policy.privatePracticeTemplate?.rewards;
  if (!rewards) return;
  const opts = typeof nowOrOptions === "number" ? { now: nowOrOptions } : nowOrOptions;
  const now = opts.now ?? Date.now();
  const checkDrawings = opts.checkDrawings ?? true;
  const rawDelay = rewards.profile?.quicknet?.delayMs;
  const delayMs = validMs(rawDelay) ? rawDelay : 0;
  const rawMargin = rewards.profile?.quicknet?.sealMarginMs;
  const sealMarginMs = validMs(rawMargin) ? rawMargin : 0;
  const { database } = policy.graph.stateRoots;
  const found: BlockingWorkResult[] = [];
  try {
    assert(validMs(now) && database, UNAVAILABLE);
    for (const path of await listSqliteFiles(database, "reward_payments", "database")) {
      const result = await paidLiveSnapshot(path, "database", policy.target.maintenanceDirectory,
        db => blockingRewardWork(db, now, delayMs, sealMarginMs, checkDrawings));
      if (result !== undefined) found.push(result);
    }
    // The backup needs exactly one application database too.
    assert(found.length === 1, UNAVAILABLE);
  } catch (error) {
    // Database errors can quote stored values. Never repeat them.
    throw new Error(UNAVAILABLE, { cause: unreadableReason(error) });
  }
  const result = found[0]!;
  if (opts.warnings) opts.warnings.push(...result.warnings);
  if (result.blocking) throw new Error(result.blocking);
}
