import { Effect } from "effect";
import {
  firstSongDriver,
  resumeFirstSongAdmission,
  type FirstSongDriverPorts,
} from "./first-song-driver.ts";
import { publicationStep } from "../packages/community/publication.ts";
import {
  loadJob,
  jobSteps,
  isPublicationStep,
  type PublicationJob,
  type PublicationStep,
} from "../packages/community/publication-store.ts";
import { insist, object } from "../packages/community/common.ts";

const CATALOG_PENDING_WAKE_DELAY_SECONDS = 15;
// Cron recovery grace window for catalog_pending uncertain jobs. Longer than the
// 15s self-wake interval so maintenance cron does not spawn duplicate chains while
// the single 15s chain is alive, yet short enough to recover a dropped wake on
// the next 60s cron tick.
const CATALOG_PENDING_RECOVERY_GRACE_MS = 45_000;

export interface PublicationWakeMessage {
  jobId: string;
  revision?: number;
}

export interface PublicationWakeQueue {
  send(
    message: PublicationWakeMessage,
    options?: QueueSendOptions,
  ): Promise<unknown>;
}

/**
 * Determine the follow-up queue wake delay (in seconds) after one job step:
 * - A wake that did not acquire a lease terminates immediately (`null`) so
 *   competing chains cannot multiply.
 * - Advancing to a new publication step hands off immediately (0s) instead of
 *   idling 15s between consecutive completed phases.
 * - Waiting on expected async catalog progress (`uncertain` + `catalog_pending`)
 *   re-polls on a bounded 15s interval so jobs do not stall for the 60s
 *   maintenance cron.
 * - Non-catalog uncertain failures and terminal phases return null.
 */
export function nextJobWakeDelay(
  previousPhase: string,
  nextPhase: string,
  errorCode: string | null,
  leased = true,
): number | null {
  if (!leased) return null;
  if (isPublicationStep(nextPhase)) {
    return nextPhase !== previousPhase ? 0 : CATALOG_PENDING_WAKE_DELAY_SECONDS;
  }
  if (nextPhase === "uncertain" && errorCode === "catalog_pending") {
    return CATALOG_PENDING_WAKE_DELAY_SECONDS;
  }
  return null;
}

/**
 * Wrap the D1 handle passed to publicationStep without modifying
 * packages/community/publication-store.ts (pinned into managed Workers):
 * - When expectedRevision is provided, atomically enforces `AND revision=?`
 *   inside leaseJob's `UPDATE ... RETURNING *` statement.
 * - Observes `UPDATE publication_jobs ... revision=revision+1` `.run()` so
 *   only the worker whose own lease actually committed the revision bump
 *   schedules the successor wake.
 */
function wrapPublicationStepDb(
  db: D1Database,
  expectedRevision: number | undefined,
  onTransitionCommitted: () => void,
): D1Database {
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(obj, prop) {
        if (prop === "withSession") {
          return (...args: unknown[]) =>
            wrap(
              (obj as unknown as D1Database).withSession(
                ...(args as [string?]),
              ),
            );
        }
        if (prop === "prepare") {
          return (sql: string) => {
            const isLeaseUpdate =
              expectedRevision !== undefined &&
              sql.includes("UPDATE publication_jobs SET lease_token=?") &&
              sql.includes("RETURNING *");
            const isRevisionCommit =
              sql.includes("UPDATE publication_jobs SET") &&
              sql.includes("revision=revision+1");
            if (!isLeaseUpdate && !isRevisionCommit) {
              return (obj as unknown as D1Database).prepare(sql);
            }
            const preparedSql = isLeaseUpdate
              ? (() => {
                  const returningIndex = sql.lastIndexOf("RETURNING *");
                  return (
                    sql.slice(0, returningIndex) +
                    "AND revision=? " +
                    sql.slice(returningIndex)
                  );
                })()
              : sql;
            const stmt = (obj as unknown as D1Database).prepare(preparedSql);
            const wrapStmt = (targetStmt: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(targetStmt, {
                get(sObj, sProp) {
                  if (sProp === "bind") {
                    return (...params: unknown[]) =>
                      wrapStmt(
                        isLeaseUpdate
                          ? sObj.bind(...params, expectedRevision)
                          : sObj.bind(...params),
                      );
                  }
                  if (sProp === "run" && isRevisionCommit) {
                    return async () => {
                      const result = await sObj.run();
                      if (result.meta?.changes === 1) {
                        onTransitionCommitted();
                      }
                      return result;
                    };
                  }
                  const val = Reflect.get(sObj, sProp, sObj);
                  return typeof val === "function" ? val.bind(sObj) : val;
                },
              });
            return wrapStmt(stmt);
          };
        }
        const val = Reflect.get(obj, prop, obj);
        return typeof val === "function" ? val.bind(obj) : val;
      },
    });
  return wrap(db);
}

export async function runCommunityJob(
  ports: FirstSongDriverPorts,
  jobs: PublicationWakeQueue,
  id: string,
  expectedRevision?: number,
) {
  insist(/^[A-Za-z0-9:_-]{1,128}$/.test(id), "invalid_job_identity", 400);
  const fencedRevision =
    expectedRevision !== undefined && Number.isSafeInteger(expectedRevision)
      ? expectedRevision
      : undefined;
  const now = ports.clock?.now() ?? Date.now();
  const saved = await loadJob(ports.db, id);
  if (fencedRevision !== undefined && saved.revision !== fencedRevision) {
    // Stale or duplicate wake for an already-superseded job revision.
    return saved.phase;
  }
  if (saved.phase === "uncertain") {
    const owner = await ports.db
      .prepare("SELECT account_id FROM media_submissions WHERE submission_id=?")
      .bind(saved.submission_id)
      .first<{ account_id: string }>();
    insist(owner, "publication_owner_unavailable", 503);
    const progress = object(JSON.parse(saved.progress_json));
    insist(
      typeof progress.resumePhase === "string" &&
        isPublicationStep(progress.resumePhase) &&
        jobSteps(saved).includes(progress.resumePhase),
      "job_not_reconcilable",
      409,
    );
    const resumeRevision = fencedRevision ?? saved.revision;
    if (progress.resumePhase === "admission") {
      const live = await loadJob(ports.db, id);
      if (live.phase !== "uncertain" || live.revision !== resumeRevision) {
        return live.phase;
      }
      await resumeFirstSongAdmission(ports, id);
    }
    // Atomically compare the expected revision when resuming from uncertain so a
    // delayed duplicate delivery paused before owner lookup cannot resume a newer revision.
    const changed = await ports.db
      .prepare(
        `UPDATE publication_jobs SET phase=?,due_at=?,error_code=NULL,updated_at=?
         WHERE job_id=? AND phase='uncertain' AND revision=? AND EXISTS(
           SELECT 1 FROM media_submissions WHERE submission_id=publication_jobs.submission_id AND account_id=?)`,
      )
      .bind(
        progress.resumePhase,
        now,
        now,
        id,
        resumeRevision,
        owner.account_id,
      )
      .run();
    if (changed.meta.changes !== 1) {
      const current = await loadJob(ports.db, id);
      if (
        current.phase !== "uncertain" ||
        current.revision !== resumeRevision
      ) {
        // Another wake already claimed or superseded this revision.
        return current.phase;
      }
      insist(false, "job_not_reconcilable", 409);
    }
  }
  const baseDriver = firstSongDriver(ports);
  let leasedJob: PublicationJob | null = null;
  let committedTransition = false;
  const trackedDriver = {
    ...baseDriver,
    request(job: PublicationJob, step: PublicationStep) {
      leasedJob = job;
      return baseDriver.request(job, step);
    },
  };
  const stepDb = wrapPublicationStepDb(ports.db, fencedRevision, () => {
    committedTransition = true;
  });
  const phase = await Effect.runPromise(
    publicationStep(stepDb, id, trackedDriver, ports.clock),
  );
  if (!leasedJob || !committedTransition) {
    return phase;
  }
  const activeJob: PublicationJob = leasedJob;
  // Both parkJob and advanceJob increment revision by exactly 1 under lease_token.
  // Bind follow-up wake scheduling strictly to the exact revision this winner wrote.
  const writtenRevision = activeJob.revision + 1;
  const after = await ports.db
    .withSession("first-primary")
    .prepare(
      "SELECT phase, error_code, revision FROM publication_jobs WHERE job_id=? AND revision=?",
    )
    .bind(id, writtenRevision)
    .first<{ phase: string; error_code: string | null; revision: number }>();
  if (!after || after.phase !== phase) {
    return phase;
  }
  const errorCode = phase === "uncertain" ? (after.error_code ?? null) : null;
  const delaySeconds = nextJobWakeDelay(
    activeJob.phase,
    phase,
    errorCode,
    true,
  );
  if (delaySeconds !== null) {
    if (phase === "uncertain" && errorCode === "catalog_pending") {
      const stepNow = ports.clock?.now() ?? Date.now();
      const claimed = await ports.db
        .prepare(
          `UPDATE publication_jobs SET due_at=?
           WHERE job_id=? AND phase='uncertain' AND error_code='catalog_pending' AND revision=? AND due_at<=?`,
        )
        .bind(
          stepNow + CATALOG_PENDING_RECOVERY_GRACE_MS,
          id,
          writtenRevision,
          stepNow,
        )
        .run();
      if (claimed.meta.changes !== 1) {
        return phase;
      }
      try {
        await jobs.send(
          { jobId: id, revision: writtenRevision },
          { delaySeconds },
        );
      } catch (error) {
        // Release the grace window if enqueueing failed so maintenance cron recovers promptly.
        await ports.db
          .prepare(
            `UPDATE publication_jobs SET due_at=?
             WHERE job_id=? AND phase='uncertain' AND error_code='catalog_pending' AND revision=?`,
          )
          .bind(stepNow, id, writtenRevision)
          .run()
          .catch(() => {});
        throw error;
      }
      return phase;
    }
    await jobs.send(
      { jobId: id, revision: writtenRevision },
      delaySeconds > 0 ? { delaySeconds } : undefined,
    );
  }
  return phase;
}
export async function recoverCommunityJobs(
  db: D1Database,
  jobs: PublicationWakeQueue,
  now = Date.now(),
) {
  const rows = await db
    .prepare(
      "SELECT job_id, revision FROM publication_jobs WHERE (phase IN ('admission','pin_audio','pin_lyrics','registration','pin_manifest','publication','catalog_reserve','catalog_confirm') AND lease_until<=? AND due_at<=?) OR (phase='uncertain' AND due_at<=?) ORDER BY updated_at LIMIT 10",
    )
    .bind(now, now, now)
    .all<{ job_id: string; revision: number }>();
  for (const row of rows.results)
    await jobs.send({ jobId: row.job_id, revision: row.revision });
}
