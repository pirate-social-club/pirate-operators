/** Refuse an upgrade while a prize payment made for the earlier wallet call may
 * still be in flight, or while a prize drawing is being opened, closes within
 * 60 minutes, or is being sealed or drawn. The successor can neither settle nor
 * cancel an earlier payment, and stopping through a drawing deadline can miss
 * its seal. Reads a private snapshot and changes nothing. */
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
const MAX_TIME_MS = 8_640_000_000_000_000;

function validMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIME_MS;
}

function drawEndMs(cutoffAt: unknown, drawingId: unknown, delayMs: number): number | undefined {
  if (!validMs(cutoffAt)) return undefined;
  if (typeof drawingId === "string" && /^[1-9][0-9]{0,12}$/.test(drawingId)) {
    const reveal = 1_692_803_367_000 + 3000 * (Number(drawingId) - 1);
    if (validMs(reveal) && reveal >= cutoffAt && validMs(reveal + SETTLE_GRACE_MS)) return reveal + SETTLE_GRACE_MS;
  }
  const end = cutoffAt + delayMs + SETTLE_GRACE_MS;
  return validMs(end) ? end : undefined;
}

/** Refusal text if reward work blocks the upgrade, null if clear, undefined for another database. */
function blockingRewardWork(db: DatabaseSync, now: number, delayMs: number): string | null | undefined {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  if (!APPLICATION_TABLES.every(name => tables.has(name))) return undefined;
  if (tables.has("reward_payments")) {
    // A prepared payment that was never opened can still be cancelled later, and
    // a confirmed or cancelled one is final. Any other state counts as open.
    const oldOpen = db.prepare(`SELECT guard_nonce AS id FROM reward_payments
      WHERE state NOT IN ('confirmed','cancelled') AND (state<>'prepared' OR dispatch_at IS NOT NULL)`).all()
      .some(({ id }) => typeof id !== "string" || !isPayOnceId(id));
    if (oldOpen) return IN_FLIGHT;
  }
  const found: { code: string; until?: number }[] = [];
  const note = (code: string, until?: number) => {
    found.push({ code, ...(until !== undefined ? { until } : {}) });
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
    const rows = db.prepare(`SELECT s.opening_hash,
      ${hasOffers ? "EXISTS(SELECT 1 FROM reward_offers o WHERE o.program_id=s.program_id AND o.offer_id=s.offer_id)" : "0"} AS has_offer,
      ${hasIntents ? "(SELECT i.terms_json FROM reward_drawing_intents i WHERE i.program_id=s.program_id AND i.offer_id=s.offer_id AND i.kind='open')" : "NULL"} AS terms_json,
      ${hasIntents ? "EXISTS(SELECT 1 FROM reward_drawing_intents i WHERE i.sender=s.sender AND i.nonce=s.seal_nonce)" : "0"} AS sealing
      FROM reward_anchor_slots s WHERE s.seal_hash IS NULL AND NOT ${disposed}`).all();
    for (const row of rows) {
      let terms: { opensAt?: unknown; cutoffAt?: unknown; drawingId?: unknown } | null = null;
      if (typeof row.terms_json === "string") {
        try { terms = JSON.parse(row.terms_json) as { opensAt?: unknown; cutoffAt?: unknown; drawingId?: unknown }; } catch { terms = null; }
      }
      if (!row.opening_hash || !row.has_offer) {
        const end = terms ? drawEndMs(terms.cutoffAt, terms.drawingId, delayMs) : undefined;
        const opensAt = terms && validMs(terms.opensAt) ? terms.opensAt : undefined;
        const cutoffAt = terms && validMs(terms.cutoffAt) ? terms.cutoffAt : undefined;
        const until = opensAt !== undefined && cutoffAt !== undefined && now < opensAt && cutoffAt - opensAt > CLOSE_GUARD_MS
          ? opensAt : end;
        note("web2_upgrade_reward_drawing_opening", until);
      } else if (row.sealing) {
        note("web2_upgrade_reward_drawing_sealing", terms ? drawEndMs(terms.cutoffAt, terms.drawingId, delayMs) : undefined);
      }
    }
  }
  if (tables.has("reward_offers")) {
    const offers = db.prepare(
      "SELECT state, cutoff_at, drawing_id, settlement_evidence FROM reward_offers WHERE state IN ('open','closed')",
    ).all();
    for (const row of offers) {
      const cutoffAt = row.cutoff_at;
      assert(validMs(cutoffAt), UNAVAILABLE);
      const end = drawEndMs(cutoffAt, row.drawing_id, delayMs);
      if (row.state === "closed") {
        note(row.settlement_evidence ? "web2_upgrade_reward_drawing_awaiting_draw" : "web2_upgrade_reward_drawing_sealing", end);
      } else if (cutoffAt <= now) {
        note("web2_upgrade_reward_drawing_sealing", end);
      } else if (cutoffAt <= now + CLOSE_GUARD_MS) {
        note("web2_upgrade_reward_drawing_closing_soon", end);
      }
    }
  }
  if (!found.length) return null;
  const picked = found.reduce((best, next) =>
    next.until !== undefined && (best.until === undefined || next.until > best.until) ? next : best);
  return picked.until !== undefined && picked.until > now
    ? `${picked.code}: wait until ${new Date(picked.until).toISOString()}` : picked.code;
}

export async function requireNoOldRewardPayment(
  policy: Pick<Web2RuntimeBindingPolicy, "graph" | "target" | "privatePractice" | "privatePracticeTemplate">,
  now = Date.now(),
): Promise<void> {
  const rewards = policy.privatePractice?.rewards ?? policy.privatePracticeTemplate?.rewards;
  if (!rewards) return;
  const rawDelay = rewards.profile?.quicknet?.delayMs;
  const delayMs = validMs(rawDelay) ? rawDelay : 0;
  const { database } = policy.graph.stateRoots;
  const found: (string | null)[] = [];
  try {
    assert(validMs(now) && database, UNAVAILABLE);
    for (const path of await listSqliteFiles(database, "reward_payments", "database")) {
      const blocking = await paidLiveSnapshot(path, "database", policy.target.maintenanceDirectory,
        db => blockingRewardWork(db, now, delayMs));
      if (blocking !== undefined) found.push(blocking);
    }
    // The backup needs exactly one application database too.
    assert(found.length === 1, UNAVAILABLE);
  } catch (error) {
    // Database errors can quote stored values. Never repeat them.
    throw new Error(UNAVAILABLE, { cause: unreadableReason(error) });
  }
  if (found[0]) throw new Error(found[0]);
}
