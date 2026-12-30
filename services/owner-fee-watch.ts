import { freshSignedGasPrice, MAXIMUM_POST_GAS_PRICE } from "../packages/community/post-limits.ts";

/** Ask fee account balances about once an hour in the server's scheduled round. */
export const FEE_CHECK_INTERVAL_MS = 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
/** Floor for a new site without 7-day use: warn below ~10 posts or ~7 drawings. */
export const POST_FLOOR_COUNT = 10;
export const DRAWING_FLOOR_COUNT = 7;
/** Gas per publishing, hide, or Dance transaction on MegaETH (covers ~464k post gas limits). */
export const TYPICAL_POST_GAS = 500_000n;

export type FeeAccountRole = "posting" | "drawing";

export interface FeeToldEntry {
  readonly since: number;
  readonly balanceWei: string;
  readonly remaining: number;
  readonly account?: string;
}

export interface FeeWatchState {
  readonly posting?: FeeToldEntry;
  readonly drawing?: FeeToldEntry;
}

export const feeWatchKey = (communityId: string) =>
  `fee-balance-watch:${communityId.toLowerCase()}`;

async function hasTable(db: D1Database, name: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS yes FROM sqlite_master WHERE type='table' AND name=?")
    .bind(name)
    .first<{ yes: number }>();
  return row?.yes === 1;
}

async function countIfTable(
  db: D1Database,
  table: string,
  sql: string,
  ...params: unknown[]
): Promise<number> {
  if (!(await hasTable(db, table))) return 0;
  const row = await db.prepare(sql).bind(...params).first<{ c: number }>();
  return typeof row?.c === "number" && Number.isSafeInteger(row.c) && row.c > 0 ? row.c : 0;
}

/** Count transactions paid by the publishing account over the last 7 days:
 * songs, public videos, video hides, Dance verdicts, Dance submissions (registerSubmission),
 * and first-time Dance accounts (bindIdentity). */
export async function countRecentPublishingTransactions(
  db: D1Database,
  communityId: string,
  sinceMs: number,
): Promise<number> {
  const [songs, videos, hides, danceVerdicts, danceSubmissions, danceNewAccounts] =
    await Promise.all([
      countIfTable(
        db,
        "external_operations",
        `SELECT COUNT(*) AS c FROM external_operations e
         JOIN publication_jobs j ON j.job_id=e.job_id
         WHERE e.step='publication' AND e.status='confirmed'
           AND e.completed_at>=?
           AND lower(json_extract(j.authority_json,'$.communityId'))=?`,
        sinceMs,
        communityId.toLowerCase(),
      ),
      countIfTable(
        db,
        "community_media",
        `SELECT COUNT(*) AS c FROM community_media
         WHERE community_id=? AND purpose='public-feed' AND state='ready' AND ready_at>=?`,
        communityId,
        sinceMs,
      ),
      countIfTable(
        db,
        "community_media",
        `SELECT COUNT(*) AS c FROM community_media
         WHERE community_id=? AND purpose='public-feed'
           AND state IN ('withdrawn','revoked')
           AND CAST(json_extract(body,'$.removedAt') AS INTEGER)>=?`,
        communityId,
        sinceMs,
      ),
      countIfTable(
        db,
        "dance_chain_observations",
        `SELECT COUNT(*) AS c FROM dance_chain_observations o
         JOIN dance_outbox b ON b.command_id=o.command_id
         WHERE b.community_id=? AND o.observed_at_ms>=?`,
        communityId,
        sinceMs,
      ),
      countIfTable(
        db,
        "community_media_submissions",
        `SELECT COUNT(*) AS c FROM community_media_submissions
         WHERE community_id=? AND submitted_at_ms>=?`,
        communityId,
        sinceMs,
      ),
      countIfTable(
        db,
        "community_media_submissions",
        `SELECT COUNT(*) AS c FROM (
           SELECT account_id FROM community_media_submissions
           WHERE community_id=?
           GROUP BY account_id
           HAVING MIN(submitted_at_ms)>=?
         )`,
        communityId,
        sinceMs,
      ),
    ]);
  return songs + videos + hides + danceVerdicts + danceSubmissions + danceNewAccounts;
}

/** Count prize drawings opened in the last 7 days for this reward program. */
export async function countRecentDrawings(
  db: D1Database,
  programId: string,
  sinceMs: number,
): Promise<number> {
  return countIfTable(
    db,
    "reward_offers",
    `SELECT COUNT(*) AS c FROM reward_offers WHERE program_id=? AND opens_at>=?`,
    programId,
    sinceMs,
  );
}

function parseEntry(raw: unknown): FeeToldEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { since, balanceWei, remaining, account } = raw as Record<string, unknown>;
  if (
    typeof since !== "number" ||
    !Number.isSafeInteger(since) ||
    since <= 0 ||
    typeof balanceWei !== "string" ||
    !/^\d+$/.test(balanceWei) ||
    typeof remaining !== "number" ||
    !Number.isSafeInteger(remaining) ||
    remaining < 0
  ) {
    return undefined;
  }
  return {
    since,
    balanceWei,
    remaining,
    ...(typeof account === "string" ? { account } : {}),
  };
}

/** Read the persisted "told" state from karaoke_state. Older servers ignore this key. */
export async function readFeeWatchState(
  db: D1Database,
  communityId: string,
): Promise<FeeWatchState> {
  if (!(await hasTable(db, "karaoke_state"))) return {};
  const row = await db
    .prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(feeWatchKey(communityId))
    .first<{ value: string }>();
  if (!row?.value) return {};
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    const posting = parseEntry(parsed.posting);
    const drawing = parseEntry(parsed.drawing);
    return {
      ...(posting ? { posting } : {}),
      ...(drawing ? { drawing } : {}),
    };
  } catch {
    return {};
  }
}

async function writeFeeWatchState(
  db: D1Database,
  communityId: string,
  state: FeeWatchState,
): Promise<void> {
  if (!(await hasTable(db, "karaoke_state"))) return;
  const key = feeWatchKey(communityId);
  if (!state.posting && !state.drawing) {
    await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(key).run();
    return;
  }
  await db
    .prepare("INSERT OR REPLACE INTO karaoke_state(key, value) VALUES(?, ?)")
    .bind(key, JSON.stringify(state))
    .run();
}

/** Pure hysteresis update: warns when balance < need; clears when balance >= 2 * need
 * or the account was filled (balance > previous told balance). */
export function evaluateFeeAccount(input: {
  previous?: FeeToldEntry;
  balance: bigint;
  unitCost: bigint;
  usedLast7Days: number;
  floorCount: number;
  account?: string;
  now: number;
}): FeeToldEntry | undefined {
  const { previous, balance, unitCost, usedLast7Days, floorCount, account, now } = input;
  if (unitCost <= 0n) return previous;
  const needCount = Math.max(usedLast7Days, floorCount);
  const needWei = BigInt(needCount) * unitCost;
  const rawRemaining = balance / unitCost;
  const remaining = Number(
    rawRemaining > BigInt(Number.MAX_SAFE_INTEGER)
      ? BigInt(Number.MAX_SAFE_INTEGER)
      : rawRemaining,
  );
  if (!previous) {
    if (balance >= needWei) return undefined;
    return {
      since: now,
      balanceWei: balance.toString(),
      remaining,
      ...(account ? { account } : {}),
    };
  }
  const previousBalance = BigInt(previous.balanceWei);
  if (balance >= 2n * needWei || balance > previousBalance) {
    return undefined;
  }
  return {
    since: previous.since,
    balanceWei: balance.toString(),
    remaining,
    ...(account ? { account } : {}),
  };
}

/** Hourly fee-account check. Chain failures are silently ignored so no false notice is emitted. */
export async function checkOwnerFeeBalances(ports: {
  db: D1Database;
  communityId: string;
  now?: () => number;
  posting?: {
    account: string;
    readBalanceAndGasPrice(): Promise<{ balance: bigint; gasPrice: bigint }>;
    gasCap?: bigint;
  };
  drawing?: {
    programId: string;
    account: string;
    readBudget(): Promise<{ balance: bigint; unitCost: bigint }>;
  };
}): Promise<FeeWatchState> {
  const now = (ports.now ?? Date.now)();
  const sinceMs = now - SEVEN_DAYS_MS;
  const previous = await readFeeWatchState(ports.db, ports.communityId);
  let posting = previous.posting;
  let drawing = previous.drawing;
  let changed = false;

  if (ports.posting) {
    try {
      const [{ balance, gasPrice }, usedLast7Days] = await Promise.all([
        ports.posting.readBalanceAndGasPrice(),
        countRecentPublishingTransactions(ports.db, ports.communityId, sinceMs),
      ]);
      const unitCost =
        TYPICAL_POST_GAS *
        freshSignedGasPrice(gasPrice, ports.posting.gasCap ?? MAXIMUM_POST_GAS_PRICE);
      const next = evaluateFeeAccount({
        previous: previous.posting,
        balance,
        unitCost,
        usedLast7Days,
        floorCount: POST_FLOOR_COUNT,
        account: ports.posting.account,
        now,
      });
      if (JSON.stringify(next) !== JSON.stringify(previous.posting)) {
        posting = next;
        changed = true;
      }
    } catch {
      // Never warn or clear on a chain failure.
    }
  } else if (previous.posting !== undefined) {
    posting = undefined;
    changed = true;
  }

  if (ports.drawing) {
    try {
      const [{ balance, unitCost }, usedLast7Days] = await Promise.all([
        ports.drawing.readBudget(),
        countRecentDrawings(ports.db, ports.drawing.programId, sinceMs),
      ]);
      const next = evaluateFeeAccount({
        previous: previous.drawing,
        balance,
        unitCost,
        usedLast7Days,
        floorCount: DRAWING_FLOOR_COUNT,
        account: ports.drawing.account,
        now,
      });
      if (JSON.stringify(next) !== JSON.stringify(previous.drawing)) {
        drawing = next;
        changed = true;
      }
    } catch {
      // Never warn or clear on a chain failure.
    }
  } else if (previous.drawing !== undefined) {
    drawing = undefined;
    changed = true;
  }

  const nextState: FeeWatchState = {
    ...(posting ? { posting } : {}),
    ...(drawing ? { drawing } : {}),
  };
  if (changed) {
    await writeFeeWatchState(ports.db, ports.communityId, nextState);
  }
  return nextState;
}
