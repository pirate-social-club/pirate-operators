import { Effect } from "effect";
import { parseTransaction } from "viem";
import {
  firstSongDriver,
  resumeFirstSongAdmission,
  type FirstSongDriverPorts,
} from "./first-song-driver.ts";
import {
  preparedOperation,
  publicationStep,
  type PublicationDriver,
} from "../packages/community/publication.ts";
import {
  loadJob,
  jobSteps,
  isPublicationStep,
  type PublicationJob,
  type ExternalOperation,
} from "../packages/community/publication-store.ts";
import {
  CommunityError,
  canonical,
  hashJson,
  insist,
  object,
} from "../packages/community/common.ts";

// Each catalog poll also rechecks Directory authority. Limit the faster
// cadence to two wakes across the job, including after a restart.
const EARLY_CATALOG_SECONDS = [5, 10];
const CATALOG_POLL_SECONDS = 15;
const RECEIPT_CHECK_SECONDS = 2;
const PIN_STATUS_CHECK_SECONDS = 2;
// During propagation, a different node may still report a free nonce.
// Keep every entry point observation-only for one maintenance interval.
const POSTING_PROPAGATION_MS = 60_000;
// Leave room for queue delivery before maintenance recovers a dropped wake.
const CATALOG_PENDING_RECOVERY_GRACE_MS = 45_000;
const RECEIPT_RECOVERY_GRACE_MS = 5_000;
const PIN_STATUS_RECOVERY_GRACE_MS = 5_000;

type PinStep = "pin_audio" | "pin_lyrics" | "pin_manifest";
interface PinStatusCheck {
  step: PinStep;
  binding: string;
  revision: number;
}
const isPinStep = (step: string): step is PinStep =>
  step === "pin_audio" || step === "pin_lyrics" || step === "pin_manifest";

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

/** A committed advance hands off immediately. Generic uncertainty stays on cron. */
export function nextJobWakeDelay(
  previousPhase: string,
  nextPhase: string,
  errorCode: string | null,
  leased = true,
  priorParks = 0,
): number | null {
  if (!leased) return null;
  if (isPublicationStep(nextPhase)) {
    return nextPhase !== previousPhase ? 0 : CATALOG_POLL_SECONDS;
  }
  if (
    nextPhase === "uncertain" &&
    errorCode === "catalog_pending" &&
    (previousPhase === "catalog_reserve" || previousPhase === "catalog_confirm")
  ) {
    return EARLY_CATALOG_SECONDS[priorParks] ?? CATALOG_POLL_SECONDS;
  }
  return null;
}

function operationBinding(operation: ExternalOperation) {
  return hashJson({
    id: operation.operation_id,
    request: operation.request_hash,
    prepared: operation.prepared_json,
  });
}

// A fee reservation or a catalog binding exists before broadcast. Neither
// proves submission. Require the node to return the original signed posting.
async function submittedPosting(
  ports: FirstSongDriverPorts,
  operation: ExternalOperation,
) {
  const { replay } = preparedOperation(operation);
  if (replay.kind !== "same_signed_transaction") return null;
  const tx = await ports.posting.client.getTransaction({
    hash: replay.transactionHash,
  });
  if (
    tx.hash !== replay.transactionHash ||
    tx.chainId !== 6343 ||
    tx.from.toLowerCase() !== ports.posting.config.publisher ||
    tx.to?.toLowerCase() !== ports.posting.profile.address ||
    tx.value !== 0n ||
    tx.input !== parseTransaction(replay.signedTransaction).data
  )
    return null;
  return operationBinding(operation);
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
  let submitted: string | null = null;
  let receiptBinding: string | undefined;
  let receiptOnly = false;
  let pinBinding: string | undefined;
  let pinStatusOnly = false;
  let pinCheckRecorded: PinStatusCheck | null = null;
  function requireOriginal(operation: ExternalOperation) {
    insist(
      receiptBinding === undefined ||
        operationBinding(operation) === receiptBinding,
      "receipt_operation_changed",
      409,
    );
  }
  function requireOriginalPin(
    operation: ExternalOperation,
    job?: PublicationJob,
  ) {
    if (!pinStatusOnly) return;
    insist(
      pinBinding !== undefined &&
        job !== undefined &&
        operation.step === job.phase &&
        operationBinding(operation) === pinBinding,
      "pin_operation_changed",
      409,
    );
  }
  function recordPinStatusCheck(
    operation: ExternalOperation,
    job: PublicationJob | undefined,
  ) {
    if (
      pinStatusOnly ||
      pinCheckRecorded !== null ||
      !job ||
      operation.step !== job.phase ||
      !isPinStep(operation.step) ||
      operation.prepared_json === null
    ) {
      return;
    }
    const binding = operationBinding(operation);
    const progress = object(JSON.parse(job.progress_json));
    if (
      progress.pinCheck !== undefined &&
      object(progress.pinCheck).binding === binding
    ) {
      return;
    }
    pinCheckRecorded = {
      step: operation.step,
      binding,
      revision: job.revision + 1,
    };
    job.progress_json = canonical({
      ...progress,
      pinCheck: pinCheckRecorded,
    });
  }
  const trackedDriver: PublicationDriver = {
    ...baseDriver,
    companions(step) {
      if (pinStatusOnly) return [];
      return baseDriver.companions?.(step) ?? [];
    },
    request(job, step) {
      leasedJob = job;
      // Use the leased row, including when another delivery already resumed
      // the phase. A queue message cannot supply the operation binding.
      if (step === "publication") {
        const { receiptCheck } = object(JSON.parse(job.progress_json));
        if (receiptCheck !== undefined) {
          const check = object(receiptCheck);
          insist(
            typeof check.binding === "string" &&
              Number.isSafeInteger(check.revision) &&
              typeof check.until === "number" &&
              Number.isSafeInteger(check.until),
            "invalid_receipt_check",
            409,
          );
          receiptBinding = check.binding;
          // Even a very late first delivery cannot send. Earlier manual or
          // cron deliveries may park more than once before propagation ends.
          receiptOnly = job.revision === check.revision || now < check.until;
        }
      } else if (step === job.phase && isPinStep(step)) {
        const { pinCheck } = object(JSON.parse(job.progress_json));
        if (pinCheck !== undefined) {
          const check = object(pinCheck);
          insist(
            typeof check.step === "string" &&
              isPinStep(check.step) &&
              typeof check.binding === "string" &&
              Number.isSafeInteger(check.revision),
            "invalid_pin_check",
            409,
          );
          if (check.step === step && job.revision === check.revision) {
            pinBinding = check.binding;
            pinStatusOnly = true;
          }
        }
      }
      return baseDriver.request(job, step);
    },
    prepare(operation, job) {
      insist(receiptBinding === undefined, "receipt_operation_changed", 409);
      insist(!pinStatusOnly, "pin_status_check_cannot_prepare", 409);
      return baseDriver.prepare(operation, job);
    },
    async execute(operation, job) {
      requireOriginal(operation);
      requireOriginalPin(operation, job);
      insist(!receiptOnly, "receipt_check_cannot_send", 409);
      insist(!pinStatusOnly, "pin_status_check_cannot_execute", 409);
      try {
        return await baseDriver.execute(operation, job);
      } catch (error) {
        if (
          operation.step === "publication" &&
          job?.phase === "publication" &&
          receiptBinding === undefined &&
          error instanceof CommunityError &&
          error.code === "publication_pending"
        ) {
          submitted = await submittedPosting(ports, operation).catch(
            () => null,
          );
          if (submitted !== null) {
            // parkJob serializes this leased job's progress in the same UPDATE
            // that advances its revision and releases the lease. A crash before
            // queue scheduling must leave the fence visible to every resumer.
            job.progress_json = canonical({
              ...object(JSON.parse(job.progress_json)),
              receiptCheck: {
                binding: submitted,
                revision: job.revision + 1,
                until:
                  (ports.clock?.now() ?? Date.now()) + POSTING_PROPAGATION_MS,
              },
            });
          }
        } else {
          recordPinStatusCheck(operation, job);
        }
        throw error;
      }
    },
    async reconcile(operation, job) {
      requireOriginal(operation);
      requireOriginalPin(operation, job);
      let result: Awaited<ReturnType<PublicationDriver["reconcile"]>>;
      try {
        result = await baseDriver.reconcile(operation, job);
      } catch (error) {
        recordPinStatusCheck(operation, job);
        throw error;
      }
      if (pinStatusOnly && result.kind === "absent") {
        return { kind: "unknown" };
      }
      if (result.kind === "unknown") {
        recordPinStatusCheck(operation, job);
      }
      // Only normal recovery may act on a proof of absence. The fast check
      // can accept an independently validated receipt or leave it unknown.
      return receiptOnly && result.kind === "absent"
        ? { kind: "unknown" }
        : result;
    },
    async validate(operation, result, job) {
      requireOriginal(operation);
      requireOriginalPin(operation, job);
      await baseDriver.validate(operation, result, job);
      if (
        pinStatusOnly &&
        job &&
        operation.step === "pin_audio" &&
        job.phase === "pin_audio" &&
        result.kind === "confirmed"
      ) {
        const companion = await ports.db
          .withSession("first-primary")
          .prepare(
            "SELECT * FROM external_operations WHERE job_id=? AND step='pin_lyrics' AND status IN ('running','uncertain') AND prepared_json IS NOT NULL",
          )
          .bind(job.job_id)
          .first<ExternalOperation>();
        if (companion) {
          job.progress_json = canonical({
            ...object(JSON.parse(job.progress_json)),
            pinCheck: {
              step: "pin_lyrics",
              binding: operationBinding(companion),
              revision: job.revision + 1,
            },
          });
        }
      }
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
  const receiptCheck =
    phase === "uncertain" &&
    errorCode === "external_result_uncertain" &&
    activeJob.phase === "publication" &&
    submitted !== null;
  const recordedPinCheck = pinCheckRecorded as PinStatusCheck | null;
  const pinStatusCheck =
    phase === "uncertain" &&
    errorCode === "external_result_uncertain" &&
    isPinStep(activeJob.phase) &&
    recordedPinCheck !== null &&
    recordedPinCheck.step === activeJob.phase &&
    recordedPinCheck.revision === writtenRevision;
  // Each advance and each park adds one revision. Subtract completed steps
  // to bound quick checks across both catalog phases, including after restart.
  const priorParks =
    activeJob.revision -
    jobSteps(activeJob).findIndex((step) => step === activeJob.phase);
  const delaySeconds = receiptCheck
    ? RECEIPT_CHECK_SECONDS
    : pinStatusCheck
      ? PIN_STATUS_CHECK_SECONDS
      : nextJobWakeDelay(activeJob.phase, phase, errorCode, true, priorParks);
  if (delaySeconds === null) return phase;
  const wake = { jobId: id, revision: writtenRevision };
  if (phase !== "uncertain") {
    await jobs.send(wake, delaySeconds > 0 ? { delaySeconds } : undefined);
    return phase;
  }

  const stepNow = ports.clock?.now() ?? Date.now();
  const grace = receiptCheck
    ? RECEIPT_RECOVERY_GRACE_MS
    : pinStatusCheck
      ? PIN_STATUS_RECOVERY_GRACE_MS
      : CATALOG_PENDING_RECOVERY_GRACE_MS;
  // Never queue the extra observation unless the primary retained its
  // original-operation binding with the parked revision.
  const claimed = await ports.db
    .prepare(
      `UPDATE publication_jobs SET due_at=?
       WHERE job_id=? AND phase='uncertain' AND error_code=? AND revision=? AND due_at<=?
         AND (? IS NULL OR (json_extract(progress_json,'$.receiptCheck.revision')=revision
           AND json_extract(progress_json,'$.receiptCheck.binding')=?))
         AND (? IS NULL OR (json_extract(progress_json,'$.pinCheck.revision')=revision
           AND json_extract(progress_json,'$.pinCheck.step')=?
           AND json_extract(progress_json,'$.pinCheck.binding')=?))`,
    )
    .bind(
      stepNow + grace,
      id,
      errorCode,
      writtenRevision,
      stepNow,
      submitted,
      submitted,
      pinStatusCheck ? recordedPinCheck.binding : null,
      pinStatusCheck ? recordedPinCheck.step : null,
      pinStatusCheck ? recordedPinCheck.binding : null,
    )
    .run();
  if (claimed.meta.changes !== 1) return phase;
  try {
    await jobs.send(wake, { delaySeconds });
  } catch (error) {
    // Keep the read-only fence even if a send succeeded but its reply was lost.
    await ports.db
      .prepare(
        `UPDATE publication_jobs SET due_at=?
         WHERE job_id=? AND phase='uncertain' AND error_code=? AND revision=?`,
      )
      .bind(stepNow, id, errorCode, writtenRevision)
      .run()
      .catch(() => {});
    throw error;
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
