// Site-side community coin receipt queue, service proxy, and earning readback.
// Talks to the host-side coin service over the narrow COMMUNITY_COIN_SERVICE
// Unix-socket binding; never touches keys, signing, Send, Swap, or palm scan.
import type {
  CoinActivityKind,
  CoinCompletionResult,
  CoinCompletionStatusResponse,
  CoinTransfersResponse,
  CoinWalletResponse,
  CommunityCoinCapability,
} from "../packages/community/application-api.ts";
import { insist } from "../packages/community/common.ts";
import type { LessonState } from "../packages/study/lesson.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";

/** Part 4 (palm scan, delivery, Send, Swap) turns this on for installed sites.
 * As long as part 4 is missing, the whole coin stays switched off on an
 * installed site so Wallet never shows coins a member cannot yet move. */
export const COMMUNITY_COIN_SITE_ACTIVE = false;

export const COIN_SERVICE_ORIGIN = "https://coin.internal";
export const COIN_COMPLETION_TIMEOUT_MS = 5_000;
export const COIN_STATUS_TIMEOUT_MS = 1_500;
export const COIN_VIEW_TIMEOUT_MS = 10_000;
const COIN_MAX_BACKOFF_SECONDS = 3_600;
const COIN_BASE_BACKOFF_SECONDS = 60;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const VALID_ACTIVITIES = new Set<CoinActivityKind>([
  "study",
  "karaoke",
  "dance",
]);

const IN_FLIGHT_POLL_MS = 25;

interface InFlightReceiptSlot {
  readonly deadlineMs: number;
  done: boolean;
  outcome?: CoinDeliveryOutcome;
}

/** Coalesces concurrent /v1/completions calls per DB + (community, source)
 * without sharing I/O promises across workerd requests: only plain outcome
 * values sit in the slot, and a waiting request polls with its own timer. */
const inFlightByDb = new WeakMap<
  D1Database,
  Map<string, InFlightReceiptSlot>
>();

function inFlightMapFor(db: D1Database): Map<string, InFlightReceiptSlot> {
  let map = inFlightByDb.get(db);
  if (!map) {
    map = new Map();
    inFlightByDb.set(db, map);
  }
  return map;
}

export interface CoinServiceFetcher {
  fetch(input: Request): Promise<Response>;
}

export interface CoinServiceEnv {
  DB: D1Database;
  COMMUNITY_COIN_SERVICE?: CoinServiceFetcher;
  LIVE_WAIT_UNTIL?: (promise: Promise<unknown>) => void;
}

export interface CoinReceiptHooks {
  readonly enabled: boolean;
  readonly onSaved?: (source: string) => void;
}

export interface CoinCompletionReceiptInput {
  readonly source: string;
  readonly communityId: string;
  readonly member: string;
  readonly activity: CoinActivityKind;
  /** Whole integer Unix seconds when the activity completed. */
  readonly completedAt: number;
  /** Whole integer Unix seconds when the receipt was written. */
  readonly createdAt: number;
}

interface ReceiptRow {
  source: string;
  community_id: string;
  member: string;
  activity: CoinActivityKind;
  completed_at: number;
  status: "pending" | "confirmed" | "fault";
  attempts: number;
  next_attempt_at: number;
  created_at: number;
  updated_at: number;
  last_error: string | null;
  result_json: string | null;
  reported_at: number | null;
}

export function isCommunityCoinActive(
  env: Pick<CoinServiceEnv, "COMMUNITY_COIN_SERVICE">,
  options?: { coinActive?: boolean },
): boolean {
  return Boolean(
    (options?.coinActive ?? COMMUNITY_COIN_SITE_ACTIVE) &&
      env.COMMUNITY_COIN_SERVICE,
  );
}

const isMemberAddress = (value: string) =>
  /^0x[0-9a-f]{40}$/.test(value) && value !== ZERO_ADDRESS;

const isCommunityId = (value: string) => /^0x[0-9a-f]{64}$/.test(value);

export function coinCompletionSource(
  activity: CoinActivityKind,
  id: string,
): string {
  return `${activity}:${id}`;
}

function buildReceipt(input: {
  activity: CoinActivityKind;
  id: string;
  communityId: string;
  member: string;
  completedAtSeconds: number;
  nowMs: number;
}): CoinCompletionReceiptInput | null {
  const communityId = input.communityId.toLowerCase();
  const member = input.member.toLowerCase();
  const source = coinCompletionSource(input.activity, input.id);
  const createdAt = Math.floor(input.nowMs / 1000);
  if (
    !VALID_ACTIVITIES.has(input.activity) ||
    !input.id ||
    source.length > 128 ||
    !isCommunityId(communityId) ||
    !isMemberAddress(member) ||
    !Number.isSafeInteger(input.completedAtSeconds) ||
    input.completedAtSeconds <= 0 ||
    !Number.isSafeInteger(createdAt) ||
    createdAt <= 0
  ) {
    return null;
  }
  return {
    source,
    communityId,
    member,
    activity: input.activity,
    completedAt: input.completedAtSeconds,
    createdAt,
  };
}

/** Study counts once when a signed-in app lesson completes (never Telegram). */
export function studyCoinReceipt(
  communityId: string,
  member: string,
  lessonId: string,
  state: Pick<LessonState, "status" | "completedAt" | "telegram">,
  nowMs: number,
): CoinCompletionReceiptInput | null {
  if (state.status !== "completed" || state.telegram !== undefined) return null;
  const completedMs = state.completedAt ?? nowMs;
  return buildReceipt({
    activity: "study",
    id: lessonId,
    communityId,
    member,
    completedAtSeconds: Math.floor(completedMs / 1000),
    nowMs,
  });
}

/** Karaoke counts for a final, completed performance with audio and at least
 * one assessed line (including score 0). Abandoned or unheard takes earn none. */
export function karaokeCoinReceipt(
  communityId: string,
  member: string,
  result: KaraokeResultBody,
  nowMs: number,
): CoinCompletionReceiptInput | null {
  if (
    result.finality !== "final" ||
    result.mode !== "performance" ||
    result.status !== "completed" ||
    result.lastAudioAt === null ||
    !result.lines.some((line) => line.status === "assessed") ||
    result.communityId.toLowerCase() !== communityId.toLowerCase() ||
    result.participant.toLowerCase() !== member.toLowerCase()
  ) {
    return null;
  }
  return buildReceipt({
    activity: "karaoke",
    id: result.ticketId.toLowerCase(),
    communityId,
    member,
    completedAtSeconds: result.performanceEndedAt,
    nowMs,
  });
}

/** Dance counts on the first committed submission receipt. Later judgment
 * neither adds nor takes away. */
export function danceCoinReceipt(
  communityId: string,
  member: string,
  submissionId: string,
  trustedSubmittedAtMs: number,
  nowMs: number,
): CoinCompletionReceiptInput | null {
  return buildReceipt({
    activity: "dance",
    id: submissionId,
    communityId,
    member,
    completedAtSeconds: Math.floor(trustedSubmittedAtMs / 1000),
    nowMs,
  });
}

/** Atomic D1 statement for Karaoke and Dance batches. */
export function coinReceiptInsertStatement(
  db: Pick<D1Database, "prepare">,
  receipt: CoinCompletionReceiptInput,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO coin_completion_receipts (
        source, community_id, member, activity, completed_at,
        status, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
    )
    .bind(
      receipt.source,
      receipt.communityId,
      receipt.member,
      receipt.activity,
      receipt.completedAt,
      receipt.createdAt,
      receipt.createdAt,
    );
}

/** Atomic D1 statement paired directly after Study's CAS UPDATE so a lost
 * revision race never inserts a receipt. */
export function coinReceiptInsertIfChangedStatement(
  db: Pick<D1Database, "prepare">,
  receipt: CoinCompletionReceiptInput,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO coin_completion_receipts (
        source, community_id, member, activity, completed_at,
        status, attempts, next_attempt_at, created_at, updated_at
      )
      SELECT ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?
      WHERE changes() = 1`,
    )
    .bind(
      receipt.source,
      receipt.communityId,
      receipt.member,
      receipt.activity,
      receipt.completedAt,
      receipt.createdAt,
      receipt.createdAt,
    );
}

/** Exponential retry backoff starting at 60 s and capped at 1 hour. */
export function coinRetryBackoffSeconds(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(
    COIN_MAX_BACKOFF_SECONDS,
    COIN_BASE_BACKOFF_SECONDS * 2 ** Math.min(n - 1, 10),
  );
}

async function fetchCoinSocket(
  service: CoinServiceFetcher,
  path: string,
  init: { method: "GET" | "POST"; body?: unknown; timeoutMs: number },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs);
  try {
    return await service.fetch(
      new Request(`${COIN_SERVICE_ORIGIN}${path}`, {
        method: init.method,
        headers:
          init.method === "POST"
            ? { "content-type": "application/json", accept: "application/json" }
            : { accept: "*/*" },
        ...(init.method === "POST"
          ? { body: JSON.stringify(init.body ?? {}) }
          : {}),
        signal: controller.signal,
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}

function isCoinCompletionResult(value: unknown): value is CoinCompletionResult {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  const coin = r.coin as Record<string, unknown> | undefined;
  return (
    typeof r.day === "number" &&
    typeof r.first === "boolean" &&
    typeof r.coins === "number" &&
    typeof r.bonus === "number" &&
    typeof r.total === "number" &&
    typeof r.streak === "number" &&
    typeof r.tomorrow === "number" &&
    typeof r.empty === "boolean" &&
    (r.closed === undefined || typeof r.closed === "boolean") &&
    Array.isArray(r.week) &&
    r.week.length === 7 &&
    Boolean(coin) &&
    typeof coin?.name === "string" &&
    typeof coin?.symbol === "string" &&
    typeof coin?.pictureHash === "string"
  );
}

function parseCompletionResult(raw: string | null): CoinCompletionResult | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isCoinCompletionResult(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readErrorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.length > 0) {
      return body.error.slice(0, 64);
    }
  } catch {
    // Non-JSON error body.
  }
  return `http_${response.status}`;
}

export interface CoinDeliveryOutcome {
  readonly response: CoinCompletionStatusResponse;
  readonly transportFailed: boolean;
}

async function deliverReceiptRow(
  env: CoinServiceEnv,
  row: ReceiptRow,
  nowMs: number,
  timeoutMs: number,
): Promise<CoinDeliveryOutcome> {
  const slots = inFlightMapFor(env.DB);
  const key = `${row.community_id.toLowerCase()}\u0000${row.source}`;
  const budgetMs = Math.max(1, timeoutMs);
  let now = Date.now();
  const waitDeadlineMs = now + budgetMs;

  // Poll a peer request's plain slot from this request's own timer so workerd
  // never awaits I/O created in another request context.
  for (;;) {
    const existing = slots.get(key);
    if (!existing) break;
    if (existing.done) {
      if (existing.outcome) return existing.outcome;
      if (slots.get(key) === existing) slots.delete(key);
      continue;
    }
    if (now >= existing.deadlineMs) {
      if (slots.get(key) === existing) slots.delete(key);
      continue;
    }
    if (now >= waitDeadlineMs) {
      return { response: { status: "pending" }, transportFailed: true };
    }
    const stepMs = Math.min(
      IN_FLIGHT_POLL_MS,
      Math.max(1, Math.min(existing.deadlineMs, waitDeadlineMs) - now),
    );
    await new Promise((resolve) => setTimeout(resolve, stepMs));
    now = Date.now();
    if (existing.done && existing.outcome) return existing.outcome;
  }

  for (const [entryKey, slot] of slots) {
    if (slot.done || now >= slot.deadlineMs) slots.delete(entryKey);
  }

  const remainingMs = waitDeadlineMs - now;
  if (remainingMs <= 0) {
    return { response: { status: "pending" }, transportFailed: true };
  }

  // Nothing is awaited between the last look and this claim, so one request in
  // the isolate sends /v1/completions while concurrent callers poll its slot.
  const own: InFlightReceiptSlot = {
    deadlineMs: now + remainingMs + 500,
    done: false,
  };
  slots.set(key, own);
  try {
    const outcome = await deliverReceiptRowInner(
      env,
      row,
      nowMs,
      remainingMs,
    );
    own.outcome = outcome;
    return outcome;
  } finally {
    own.done = true;
    if (slots.get(key) === own) slots.delete(key);
  }
}

async function deliverReceiptRowInner(
  env: CoinServiceEnv,
  row: ReceiptRow,
  nowMs: number,
  timeoutMs: number,
): Promise<CoinDeliveryOutcome> {
  if (!env.COMMUNITY_COIN_SERVICE) {
    return { response: { status: "pending" }, transportFailed: true };
  }
  const nowSec = Math.max(1, Math.floor(nowMs / 1000));
  let response: Response;
  try {
    response = await fetchCoinSocket(env.COMMUNITY_COIN_SERVICE, "/v1/completions", {
      method: "POST",
      timeoutMs,
      body: {
        communityId: row.community_id,
        member: row.member,
        activity: row.activity,
        source: row.source,
        at: row.completed_at,
      },
    });
  } catch (error) {
    const nextAttempts = row.attempts + 1;
    const code =
      error instanceof Error && error.name === "AbortError"
        ? "timeout"
        : "coin_unavailable";
    await env.DB.prepare(
      `UPDATE coin_completion_receipts
       SET attempts = attempts + 1,
           next_attempt_at = ?,
           updated_at = ?,
           last_error = ?
       WHERE source = ? AND status = 'pending'`,
    )
      .bind(nowSec + coinRetryBackoffSeconds(nextAttempts), nowSec, code, row.source)
      .run();
    return { response: { status: "pending" }, transportFailed: true };
  }

  if (response.status === 200) {
    const body: unknown = await response.json().catch(() => null);
    if (isCoinCompletionResult(body)) {
      await env.DB.prepare(
        `UPDATE coin_completion_receipts
         SET status = 'confirmed',
             attempts = attempts + 1,
             updated_at = ?,
             last_error = NULL,
             result_json = ?
         WHERE source = ? AND status = 'pending'`,
      )
        .bind(nowSec, JSON.stringify(body), row.source)
        .run();
      return {
        response: { status: "confirmed", result: body },
        transportFailed: false,
      };
    }
    const nextAttempts = row.attempts + 1;
    await env.DB.prepare(
      `UPDATE coin_completion_receipts
       SET attempts = attempts + 1,
           next_attempt_at = ?,
           updated_at = ?,
           last_error = 'invalid_response'
       WHERE source = ? AND status = 'pending'`,
    )
      .bind(nowSec + coinRetryBackoffSeconds(nextAttempts), nowSec, row.source)
      .run();
    return { response: { status: "pending" }, transportFailed: true };
  }

  const code = await readErrorCode(response);

  // Only 200, coin_not_live, and coin_not_started end a receipt. On final
  // coin_not_live or coin_not_started, delete the receipt so a site without a
  // coin keeps zero rows after the first answer.
  if (
    response.status === 409 &&
    (code === "coin_not_live" || code === "coin_not_started")
  ) {
    await env.DB.prepare(
      `DELETE FROM coin_completion_receipts
       WHERE source = ? AND status = 'pending'`,
    )
      .bind(row.source)
      .run();
    return { response: { status: "none" }, transportFailed: false };
  }

  // A 400 or source_reused is a fault of ours: keep the receipt, report once.
  if (
    response.status === 400 ||
    (response.status === 409 && code === "source_reused")
  ) {
    const updated = await env.DB.prepare(
      `UPDATE coin_completion_receipts
       SET status = 'fault',
           attempts = attempts + 1,
           updated_at = ?,
           last_error = ?,
           reported_at = COALESCE(reported_at, ?)
       WHERE source = ? AND status = 'pending'`,
    )
      .bind(nowSec, code, nowSec, row.source)
      .run();
    if (updated.meta.changes === 1 && row.reported_at === null) {
      console.error(
        JSON.stringify({
          event: "community-coin-receipt-fault",
          activity: row.activity,
          error: code,
        }),
      );
    }
    return { response: { status: "none" }, transportFailed: false };
  }

  // Everything else (503 try_again, no_connection, etc.) keeps the receipt and
  // retries with growing pauses up to an hour.
  const nextAttempts = row.attempts + 1;
  await env.DB.prepare(
    `UPDATE coin_completion_receipts
     SET attempts = attempts + 1,
         next_attempt_at = ?,
         updated_at = ?,
         last_error = ?
     WHERE source = ? AND status = 'pending'`,
  )
    .bind(nowSec + coinRetryBackoffSeconds(nextAttempts), nowSec, code, row.source)
    .run();
  const transportFailed =
    code === "coin_unavailable" ||
    code === "no_connection" ||
    code === "coin_stopping" ||
    code === "coin_mainnet_refused";
  return { response: { status: "pending" }, transportFailed };
}

export async function deliverCoinReceiptBySource(
  env: CoinServiceEnv,
  communityId: string,
  source: string,
  nowMs: number,
  timeoutMs = COIN_COMPLETION_TIMEOUT_MS,
): Promise<CoinCompletionStatusResponse> {
  const row = await env.DB.prepare(
    `SELECT source, community_id, member, activity, completed_at, status,
            attempts, next_attempt_at, created_at, updated_at, last_error,
            result_json, reported_at
     FROM coin_completion_receipts
     WHERE source = ? AND community_id = ?`,
  )
    .bind(source, communityId.toLowerCase())
    .first<ReceiptRow>();
  if (!row) return { status: "none" };
  if (row.status === "confirmed") {
    const parsed = parseCompletionResult(row.result_json);
    return parsed ? { status: "confirmed", result: parsed } : { status: "none" };
  }
  if (row.status === "fault") return { status: "none" };
  const outcome = await deliverReceiptRow(env, row, nowMs, timeoutMs);
  return outcome.response;
}

/** Best-effort non-blocking kick right after an activity commits its receipt. */
export function scheduleCoinReceiptDelivery(
  env: CoinServiceEnv,
  communityId: string,
  source: string,
  nowMs: number,
): void {
  if (!env.COMMUNITY_COIN_SERVICE) return;
  const work = deliverCoinReceiptBySource(
    env,
    communityId,
    source,
    nowMs,
    COIN_COMPLETION_TIMEOUT_MS,
  ).catch(() => {});
  env.LIVE_WAIT_UNTIL?.(work);
}

/** Drains due pending completion receipts during scheduled maintenance. Stops
 * early on socket/connection failure and never throws out of maintenance. */
export async function drainPendingCoinReceipts(
  env: CoinServiceEnv,
  communityId: string,
  nowMs: number,
  limit = 25,
): Promise<{ processed: number; confirmed: number; closed: number; pending: number }> {
  if (!env.COMMUNITY_COIN_SERVICE) {
    return { processed: 0, confirmed: 0, closed: 0, pending: 0 };
  }
  const nowSec = Math.max(1, Math.floor(nowMs / 1000));
  let rows: ReceiptRow[];
  try {
    rows = (
      await env.DB.prepare(
        `SELECT source, community_id, member, activity, completed_at, status,
                attempts, next_attempt_at, created_at, updated_at, last_error,
                result_json, reported_at
         FROM coin_completion_receipts
         WHERE community_id = ? AND status = 'pending' AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, created_at ASC
         LIMIT ?`,
      )
        .bind(communityId.toLowerCase(), nowSec, limit)
        .all<ReceiptRow>()
    ).results;
  } catch {
    return { processed: 0, confirmed: 0, closed: 0, pending: 0 };
  }
  let processed = 0,
    confirmed = 0,
    closed = 0,
    pending = 0;
  for (const row of rows) {
    const outcome = await deliverReceiptRow(
      env,
      row,
      nowMs,
      COIN_COMPLETION_TIMEOUT_MS,
    ).catch((): CoinDeliveryOutcome => ({
      response: { status: "pending" },
      transportFailed: true,
    }));
    processed++;
    if (outcome.response.status === "confirmed") confirmed++;
    else if (outcome.response.status === "none") closed++;
    else pending++;
    if (outcome.transportFailed) break;
  }
  return { processed, confirmed, closed, pending };
}

/** Fast local capability check for /api/capabilities. Swallows all failures. */
export async function readCoinCapability(
  env: Pick<CoinServiceEnv, "COMMUNITY_COIN_SERVICE">,
  communityId: string,
  options?: { coinActive?: boolean },
): Promise<CommunityCoinCapability | undefined> {
  if (!isCommunityCoinActive(env, options) || !env.COMMUNITY_COIN_SERVICE) {
    return undefined;
  }
  try {
    const response = await fetchCoinSocket(env.COMMUNITY_COIN_SERVICE, "/v1/status", {
      method: "GET",
      timeoutMs: COIN_STATUS_TIMEOUT_MS,
    });
    if (response.status !== 200) return undefined;
    const data = (await response.json()) as {
      live?: unknown;
      communityId?: unknown;
      coin?: {
        name?: unknown;
        symbol?: unknown;
        pictureHash?: unknown;
        dailyMin?: unknown;
        dailyMax?: unknown;
        streakEnabled?: unknown;
      };
    };
    if (data.live !== true || !data.coin) return undefined;
    if (
      typeof data.communityId === "string" &&
      data.communityId.toLowerCase() !== communityId.toLowerCase()
    ) {
      return undefined;
    }
    if (
      typeof data.coin.name !== "string" ||
      typeof data.coin.symbol !== "string" ||
      typeof data.coin.pictureHash !== "string" ||
      typeof data.coin.dailyMin !== "number" ||
      typeof data.coin.dailyMax !== "number" ||
      typeof data.coin.streakEnabled !== "boolean"
    ) {
      return undefined;
    }
    return {
      name: data.coin.name,
      symbol: data.coin.symbol,
      pictureHash: data.coin.pictureHash,
      dailyMin: data.coin.dailyMin,
      dailyMax: data.coin.dailyMax,
      streakEnabled: data.coin.streakEnabled,
    };
  } catch {
    return undefined;
  }
}

export async function proxyCoinPicture(
  env: Pick<CoinServiceEnv, "COMMUNITY_COIN_SERVICE">,
  hash: string,
  securityHeaders: Headers,
): Promise<Response> {
  const notFound = () => {
    const headers = new Headers(securityHeaders);
    headers.set("cache-control", "no-store");
    return Response.json({ error: "not_found" }, { status: 404, headers });
  };
  if (!env.COMMUNITY_COIN_SERVICE || !/^[0-9a-f]{64}$/.test(hash)) {
    return notFound();
  }
  try {
    const upstream = await fetchCoinSocket(
      env.COMMUNITY_COIN_SERVICE,
      `/v1/picture/${hash}`,
      { method: "GET", timeoutMs: COIN_COMPLETION_TIMEOUT_MS },
    );
    const type = upstream.headers.get("content-type") ?? "";
    if (upstream.status !== 200 || !type.toLowerCase().startsWith("image/jpeg")) {
      return notFound();
    }
    const bytes = await upstream.arrayBuffer();
    const headers = new Headers(securityHeaders);
    headers.set("content-type", "image/jpeg");
    headers.set("cache-control", "public, max-age=31536000, immutable");
    headers.set("x-content-type-options", "nosniff");
    return new Response(bytes, { status: 200, headers });
  } catch {
    return notFound();
  }
}

export async function readMemberCoinCompletion(
  env: CoinServiceEnv,
  communityId: string,
  member: string,
  activityRaw: string | null,
  idRaw: string | null,
  nowMs: number,
): Promise<CoinCompletionStatusResponse> {
  insist(
    activityRaw !== null &&
      VALID_ACTIVITIES.has(activityRaw as CoinActivityKind),
    "activity_invalid",
    400,
  );
  const activity = activityRaw as CoinActivityKind;
  insist(
    typeof idRaw === "string" &&
      idRaw.length > 0 &&
      idRaw.length <= 120 &&
      !/[\s\x00-\x1f]/.test(idRaw),
    "source_invalid",
    400,
  );
  const id = activity === "karaoke" ? idRaw.toLowerCase() : idRaw;
  const source = coinCompletionSource(activity, id);
  const memberLower = member.toLowerCase();
  const communityLower = communityId.toLowerCase();
  const row = await env.DB.prepare(
    `SELECT source, community_id, member, activity, completed_at, status,
            attempts, next_attempt_at, created_at, updated_at, last_error,
            result_json, reported_at
     FROM coin_completion_receipts
     WHERE source = ? AND community_id = ? AND member = ?`,
  )
    .bind(source, communityLower, memberLower)
    .first<ReceiptRow>();
  if (!row) return { status: "none" };
  if (row.status === "confirmed") {
    const parsed = parseCompletionResult(row.result_json);
    return parsed ? { status: "confirmed", result: parsed } : { status: "none" };
  }
  if (row.status === "fault") return { status: "none" };
  const outcome = await deliverReceiptRow(
    env,
    row,
    nowMs,
    COIN_COMPLETION_TIMEOUT_MS,
  );
  return outcome.response;
}

export async function readMemberCoinWallet(
  env: Pick<CoinServiceEnv, "COMMUNITY_COIN_SERVICE">,
  communityId: string,
  member: string,
): Promise<{ status: number; body: CoinWalletResponse | { error: string } }> {
  if (!env.COMMUNITY_COIN_SERVICE) {
    return { status: 503, body: { error: "coin_unavailable" } };
  }
  const memberLower = member.toLowerCase();
  try {
    const response = await fetchCoinSocket(
      env.COMMUNITY_COIN_SERVICE,
      "/v1/member/view",
      {
        method: "POST",
        timeoutMs: COIN_VIEW_TIMEOUT_MS,
        body: {
          communityId: communityId.toLowerCase(),
          member: memberLower,
          wallet: memberLower,
        },
      },
    );
    if (response.status === 200) {
      const body = (await response.json()) as CoinWalletResponse;
      return { status: 200, body };
    }
    const code = await readErrorCode(response);
    return { status: response.status >= 500 ? 503 : response.status, body: { error: code } };
  } catch {
    return { status: 503, body: { error: "coin_unavailable" } };
  }
}

export async function readMemberCoinTransfers(
  env: Pick<CoinServiceEnv, "COMMUNITY_COIN_SERVICE">,
  communityId: string,
  wallet: string,
): Promise<{ status: number; body: CoinTransfersResponse | { error: string } }> {
  if (!env.COMMUNITY_COIN_SERVICE) {
    return { status: 503, body: { error: "coin_unavailable" } };
  }
  try {
    const response = await fetchCoinSocket(
      env.COMMUNITY_COIN_SERVICE,
      "/v1/member/transfers",
      {
        method: "POST",
        timeoutMs: COIN_VIEW_TIMEOUT_MS,
        body: {
          communityId: communityId.toLowerCase(),
          wallet: wallet.toLowerCase(),
        },
      },
    );
    if (response.status === 200) {
      const body = (await response.json()) as CoinTransfersResponse;
      return { status: 200, body };
    }
    const code = await readErrorCode(response);
    return { status: response.status >= 500 ? 503 : response.status, body: { error: code } };
  } catch {
    return { status: 503, body: { error: "coin_unavailable" } };
  }
}
