import { Effect } from "effect";
import {
  firstSongDriver,
  resumeFirstSongAdmission,
  type FirstSongDriverPorts,
} from "./first-song-driver.ts";
import { publicationStep } from "../packages/community/publication.ts";
import {
  loadJob,
  resumeUncertainJob,
  isPublicationStep,
  type PublicationJob,
  type PublicationStep,
} from "../packages/community/publication-store.ts";
import { CommunityError, insist } from "../packages/community/common.ts";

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

export async function runCommunityJob(
  ports: FirstSongDriverPorts,
  jobs: PublicationWakeQueue,
  id: string,
  expectedRevision?: number,
) {
  insist(/^[A-Za-z0-9:_-]{1,128}$/.test(id), "invalid_job_identity", 400);
  const now = ports.clock?.now() ?? Date.now();
  const saved = await loadJob(ports.db, id);
  if (
    expectedRevision !== undefined &&
    Number.isSafeInteger(expectedRevision) &&
    saved.revision !== expectedRevision
  ) {
    // Stale or duplicate wake for an already-superseded job revision.
    return saved.phase;
  }
  if (saved.phase === "uncertain") {
    const owner = await ports.db
      .prepare("SELECT account_id FROM media_submissions WHERE submission_id=?")
      .bind(saved.submission_id)
      .first<{ account_id: string }>();
    insist(owner, "publication_owner_unavailable", 503);
    let resumePhase: string | undefined;
    try {
      const parsed = JSON.parse(saved.progress_json) as { resumePhase?: unknown };
      if (typeof parsed.resumePhase === "string") resumePhase = parsed.resumePhase;
    } catch {
      // resumeUncertainJob validates progress_json below.
    }
    if (resumePhase === "admission") {
      await resumeFirstSongAdmission(ports, id);
    }
    try {
      await resumeUncertainJob(ports.db, id, owner.account_id, now);
    } catch (error) {
      if (
        error instanceof CommunityError &&
        error.code === "job_not_reconcilable" &&
        error.status === 409
      ) {
        const current = await loadJob(ports.db, id);
        if (current.phase !== "uncertain" || current.revision !== saved.revision) {
          // Another concurrent wake already claimed or advanced this job.
          return current.phase;
        }
      }
      throw error;
    }
  }
  const baseDriver = firstSongDriver(ports);
  let leasedJob: PublicationJob | null = null;
  const trackedDriver = {
    ...baseDriver,
    request(job: PublicationJob, step: PublicationStep) {
      leasedJob = job;
      return baseDriver.request(job, step);
    },
  };
  const phase = await Effect.runPromise(
    publicationStep(ports.db, id, trackedDriver, ports.clock),
  );
  if (!leasedJob) {
    return phase;
  }
  const activeJob: PublicationJob = leasedJob;
  const after = await ports.db
    .withSession("first-primary")
    .prepare("SELECT error_code, revision FROM publication_jobs WHERE job_id=?")
    .bind(id)
    .first<{ error_code: string | null; revision: number }>();
  const errorCode = phase === "uncertain" ? (after?.error_code ?? null) : null;
  const nextRevision = after?.revision ?? null;
  const delaySeconds = nextJobWakeDelay(
    activeJob.phase,
    phase,
    errorCode,
    true,
  );
  if (delaySeconds !== null) {
    if (nextRevision === null || nextRevision <= activeJob.revision) {
      return phase;
    }
    if (phase === "uncertain" && errorCode === "catalog_pending") {
      const stepNow = ports.clock?.now() ?? Date.now();
      const claimed = await ports.db
        .prepare(
          `UPDATE publication_jobs SET due_at=?
           WHERE job_id=? AND phase='uncertain' AND error_code='catalog_pending' AND revision=?`,
        )
        .bind(stepNow + CATALOG_PENDING_RECOVERY_GRACE_MS, id, nextRevision)
        .run();
      if (claimed.meta.changes !== 1) {
        return phase;
      }
      try {
        await jobs.send({ jobId: id, revision: nextRevision }, { delaySeconds });
      } catch (error) {
        // Release the grace window if enqueueing failed so maintenance cron recovers promptly.
        await ports.db
          .prepare(
            `UPDATE publication_jobs SET due_at=?
             WHERE job_id=? AND phase='uncertain' AND error_code='catalog_pending' AND revision=?`,
          )
          .bind(stepNow, id, nextRevision)
          .run()
          .catch(() => {});
        throw error;
      }
      return phase;
    }
    await jobs.send(
      { jobId: id, revision: nextRevision },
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
