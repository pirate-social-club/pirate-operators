import { insist } from "../packages/community/common.ts";
import { publicExpiryReply } from "./community-live.ts";

export interface LiveReplayCleanupOptions {
  readonly broadcastLimit?: number;
  readonly objectLimit?: number;
  readonly pageLimit?: number;
  readonly scanPageLimit?: number;
}

export interface LiveReplayCleanupResult {
  readonly broadcastsChecked: number;
  readonly broadcastsCleaned: number;
  readonly objectsDeleted: number;
  readonly truncated: boolean;
}

const SAFE_BROADCAST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

async function liveBroadcastTableExists(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='live_broadcasts'`,
    )
    .first<Record<string, unknown>>();
  return !!row;
}

function ownedReplayPrefixes(communityId: string, broadcastId: string) {
  return [
    `live/${communityId}/broadcast/${broadcastId}/media/`,
    `live/${communityId}/broadcast/${broadcastId}/swarm-version/`,
  ] as const;
}

async function deleteOwnedKeys(
  bucket: R2Bucket,
  keys: string[],
  attemptBudget: number,
) {
  if (keys.length === 0 || attemptBudget <= 0) {
    return {
      deleted: 0,
      attempts: 0,
      errors: [] as unknown[],
      exhausted: keys.length > 0,
    };
  }
  try {
    await bucket.delete(keys);
    return {
      deleted: keys.length,
      attempts: keys.length,
      errors: [] as unknown[],
      exhausted: false,
    };
  } catch (batchError) {
    if (keys.length === 1) {
      return {
        deleted: 0,
        attempts: 1,
        errors: [batchError],
        exhausted: false,
      };
    }
    let deleted = 0;
    let attempts = 1;
    const errors: unknown[] = [];
    let exhausted = false;
    for (const objectKey of keys) {
      if (attempts >= attemptBudget) {
        exhausted = true;
        break;
      }
      attempts += 1;
      try {
        await bucket.delete(objectKey);
        deleted += 1;
      } catch (error) {
        errors.push(error);
      }
    }
    if (exhausted && errors.length === 0) {
      errors.push(batchError);
    }
    return { deleted, attempts, errors, exhausted };
  }
}

/** Bounded scheduled reclamation for owned replay media after the 72-hour cutoff.
 * Removes only `media/` and `swarm-version/` objects under expired ended/unpublished
 * broadcasts for the target community; preserves broadcast metadata, active broadcasts,
 * replay-pending broadcasts, shared media and unrelated objects. */
export async function cleanupExpiredLiveReplayMedia(
  db: D1Database,
  bucket: R2Bucket | undefined,
  communityId: string,
  now: () => number = Date.now,
  options?: LiveReplayCleanupOptions,
): Promise<LiveReplayCleanupResult> {
  const broadcastLimit = options?.broadcastLimit ?? 20;
  const objectLimit = options?.objectLimit ?? 250;
  const pageLimit = options?.pageLimit ?? 100;
  const scanPageLimit = options?.scanPageLimit ?? 50;
  const nowMs = now();
  insist(
    /^0x[0-9a-f]{64}$/.test(communityId) &&
      Number.isSafeInteger(nowMs) &&
      nowMs >= 0,
    "invalid_live_cleanup_scope",
    500,
  );
  insist(
    Number.isInteger(broadcastLimit) &&
      broadcastLimit > 0 &&
      broadcastLimit <= 100 &&
      Number.isInteger(objectLimit) &&
      objectLimit > 0 &&
      objectLimit <= 1000 &&
      Number.isInteger(pageLimit) &&
      pageLimit > 0 &&
      pageLimit <= 1000 &&
      Number.isInteger(scanPageLimit) &&
      scanPageLimit > 0 &&
      scanPageLimit <= 1000,
    "invalid_live_cleanup_bounds",
    500,
  );
  if (!bucket || !(await liveBroadcastTableExists(db))) {
    return {
      broadcastsChecked: 0,
      broadcastsCleaned: 0,
      objectsDeleted: 0,
      truncated: false,
    };
  }
  const rows = await db
    .prepare(
      `SELECT broadcast_id, admission_state, broadcast_json
       FROM live_broadcasts
       WHERE community_id=?
         AND admission_state IN ('ended','unpublished')
         AND json_valid(broadcast_json)
         AND json_extract(broadcast_json,'$.replayMediaCleanedAtMs') IS NULL
         AND COALESCE(json_extract(broadcast_json,'$.replayPending'), 0) = 0
         AND json_extract(broadcast_json,'$.replayUntilMs') <= ?
       ORDER BY COALESCE(json_extract(broadcast_json,'$.replayCleanupAttempts'), 0) ASC,
                json_extract(broadcast_json,'$.replayUntilMs') ASC,
                broadcast_id ASC
       LIMIT ?`,
    )
    .bind(communityId, nowMs, broadcastLimit + 1)
    .all<{
      broadcast_id: string;
      admission_state: string;
      broadcast_json: string;
    }>();

  const hasMoreBroadcasts = rows.results.length > broadcastLimit;
  const selectedRows = hasMoreBroadcasts
    ? rows.results.slice(0, broadcastLimit)
    : rows.results;

  let broadcastsChecked = 0;
  let broadcastsCleaned = 0;
  let objectsDeleted = 0;
  let deleteAttempts = 0;
  let pagesScanned = 0;
  let budgetExhausted = false;
  const failures: unknown[] = [];

  for (const row of selectedRows) {
    if (deleteAttempts >= objectLimit || pagesScanned >= scanPageLimit) {
      budgetExhausted = true;
      break;
    }
    let parsed: {
      id?: unknown;
      communityId?: unknown;
      state?: unknown;
      replayUntilMs?: unknown;
      replayPending?: unknown;
    } | null = null;
    try {
      parsed = JSON.parse(String(row.broadcast_json));
    } catch {
      continue;
    }
    const broadcastId = String(row.broadcast_id);
    if (
      !parsed ||
      parsed.id !== broadcastId ||
      parsed.communityId !== communityId ||
      !SAFE_BROADCAST_ID.test(broadcastId) ||
      broadcastId === "." ||
      broadcastId === ".." ||
      (parsed.state !== "live" && parsed.state !== "ended") ||
      typeof parsed.replayUntilMs !== "number" ||
      parsed.replayPending === true ||
      !publicExpiryReply(
        { state: parsed.state, replayUntilMs: parsed.replayUntilMs },
        nowMs,
      )
    ) {
      continue;
    }

    broadcastsChecked += 1;
    let broadcastComplete = true;
    let broadcastFailed = false;

    for (const prefix of ownedReplayPrefixes(communityId, broadcastId)) {
      let cursor: string | undefined;
      try {
        do {
          if (deleteAttempts >= objectLimit || pagesScanned >= scanPageLimit) {
            broadcastComplete = false;
            budgetExhausted = true;
            break;
          }
          const remaining = objectLimit - deleteAttempts;
          const page = await bucket.list({
            prefix,
            cursor,
            limit: Math.min(pageLimit, remaining),
          });
          pagesScanned += 1;
          const allOwnedKeys = page.objects
            .map((object) => object.key)
            .filter((objectKey) => objectKey.startsWith(prefix));
          const keys = allOwnedKeys.slice(0, remaining);
          const pageClipped = allOwnedKeys.length > keys.length;
          if (keys.length) {
            const outcome = await deleteOwnedKeys(bucket, keys, remaining);
            deleteAttempts += outcome.attempts;
            objectsDeleted += outcome.deleted;
            if (outcome.errors.length) {
              broadcastFailed = true;
              broadcastComplete = false;
              failures.push(...outcome.errors);
            }
            if (outcome.exhausted) {
              broadcastComplete = false;
              budgetExhausted = true;
              break;
            }
          }
          if (pageClipped) {
            broadcastComplete = false;
            budgetExhausted = true;
            break;
          }
          if (page.truncated && !page.cursor) {
            broadcastComplete = false;
            budgetExhausted = true;
            break;
          }
          cursor = page.truncated ? page.cursor : undefined;
          if (
            cursor &&
            (deleteAttempts >= objectLimit || pagesScanned >= scanPageLimit)
          ) {
            broadcastComplete = false;
            budgetExhausted = true;
            break;
          }
        } while (cursor);
      } catch (error) {
        broadcastFailed = true;
        broadcastComplete = false;
        failures.push(error);
      }
      if (budgetExhausted) break;
    }

    if (broadcastFailed) {
      await db
        .prepare(
          `UPDATE live_broadcasts
           SET broadcast_json=json_set(broadcast_json,'$.replayCleanupAttempts',
               COALESCE(json_extract(broadcast_json,'$.replayCleanupAttempts'),0)+1),
               updated_at_ms=MAX(updated_at_ms, ?)
           WHERE community_id=? AND broadcast_id=?
             AND admission_state IN ('ended','unpublished')
             AND json_extract(broadcast_json,'$.replayMediaCleanedAtMs') IS NULL`,
        )
        .bind(nowMs, communityId, broadcastId)
        .run()
        .catch(() => undefined);
      continue;
    }
    if (broadcastComplete) {
      const marked = await db
        .prepare(
          `UPDATE live_broadcasts
           SET broadcast_json=json_set(broadcast_json,'$.replayMediaCleanedAtMs',?),
               updated_at_ms=MAX(updated_at_ms, ?)
           WHERE community_id=? AND broadcast_id=?
             AND admission_state IN ('ended','unpublished')
             AND json_extract(broadcast_json,'$.replayMediaCleanedAtMs') IS NULL`,
        )
        .bind(nowMs, nowMs, communityId, broadcastId)
        .run();
      if (marked.meta.changes === 1) broadcastsCleaned += 1;
    }
  }

  if (failures.length > 1) {
    throw new AggregateError(failures, "live_replay_cleanup_failed");
  }
  if (failures.length === 1) throw failures[0];
  return {
    broadcastsChecked,
    broadcastsCleaned,
    objectsDeleted,
    truncated: budgetExhausted || hasMoreBroadcasts,
  };
}
