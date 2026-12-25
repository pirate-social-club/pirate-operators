import { Effect } from "effect";
import { parseTransaction } from "viem";
import {
  firstSongDriver,
  resumeFirstSongAdmission,
  type DeliveryOpening,
  type FirstSongDriverPorts,
} from "./first-song-driver.ts";
import { enterDelivery } from "./running-deliveries.ts";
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
  bytes32,
  CommunityError,
  canonical,
  hashJson,
  insist,
  object,
} from "../packages/community/common.ts";
import { ipfsUri } from "../packages/community/manifest-core.ts";
import {
  ipfsNotBeforeKey,
  noteMediaNotBefore,
  stagingNotBeforeKey,
} from "./media-cache-state.ts";
import { POSTED_JOB, isOutdatedPosted } from "../packages/community/outdated-posted.ts";
import { NOT_WAITING, PERMISSION_ENDED, PERMISSION_UPLOAD_OPEN, permissionWaits } from "../packages/community/publication-permission.ts";
import { permissionGate, waitForPermission, watchPermission } from "./publication-permission-gate.ts";
import { reportPostTiming, StageTimes, timingCode } from "./post-timing.ts";

// Each catalog poll also rechecks Directory authority, but is never a paid
// lookup. The faster cadence covers about the first minute, counted in parks
// across the whole job so that it stays bounded after a restart.
const EARLY_CATALOG_SECONDS = 5;
const EARLY_CATALOG_PARKS = 12;
const CATALOG_POLL_SECONDS = 15;
// One entry per status-only check of the same original operation. Once these
// are used up, the minute cron decides.
const RECEIPT_CHECK_SECONDS = [2, 3, 5, 10] as const;
const PIN_STATUS_CHECK_SECONDS = [2, 3, 5, 10] as const;
// During propagation, a different node may still report a free nonce.
// Keep every entry point observation-only for one maintenance interval.
const POSTING_PROPAGATION_MS = 60_000;
// Leave room for queue delivery before maintenance recovers a dropped wake.
const CATALOG_PENDING_RECOVERY_GRACE_MS = 45_000;
// Added to the requested delay of a receipt or pin status check.
const STATUS_RECOVERY_GRACE_MS = 3_000;

type PinStep = "pin_audio" | "pin_lyrics" | "pin_manifest";
interface PinStatusCheck {
  step: PinStep;
  binding: string;
  revision: number;
  /** Status-only checks requested so far for this binding. */
  checks: number;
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
    return priorParks < EARLY_CATALOG_PARKS
      ? EARLY_CATALOG_SECONDS
      : CATALOG_POLL_SECONDS;
  }
  return null;
}

/** Checks already requested by a saved marker. Older markers carry no count. */
function checksRequested(value: unknown, code: string) {
  if (value === undefined) return 1;
  insist(Number.isSafeInteger(value) && (value as number) >= 1, code, 409);
  return value as number;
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

/** The pins that may run beside the audio, in the order their steps follow. */
const besideAudio = ["pin_lyrics", "pin_manifest"] as const;
type BesideAudio = (typeof besideAudio)[number];
const isBesideAudio = (step: string): step is BesideAudio =>
  (besideAudio as readonly string[]).includes(step);
/** The files after `step` whose answers are asked for together with its own. */
const looksBeside = (step: string): readonly BesideAudio[] =>
  step === "pin_audio" ? besideAudio : step === "pin_lyrics" ? ["pin_manifest"] : [];
async function stillConfirmed(db: D1Database, jobId: string, step: BesideAudio, pin: ValidatedPin) {
  return !!(await db
    .withSession("first-primary")
    .prepare(
      `SELECT operation_id FROM external_operations WHERE job_id=? AND step='${step}'
       AND status='confirmed' AND operation_id=? AND result_json=? AND provider_id=?`,
    )
    .bind(jobId, pin.operation_id, pin.result_json, pin.provider_id)
    .first());
}

interface JobRun {
  readonly times: StageTimes;
  job: PublicationJob | null;
  /** Last durable write before this run took its lease. */
  savedAt: number | null;
  code: string | null;
  nextWakeSeconds: number | null;
  /** Ends the claim that callbacks about this job may open on. */
  leave: (() => void) | null;
}
/** A pin this delivery validated, exactly as its operation records it. */
interface ValidatedPin {
  operation_id: string;
  result_json: string;
  provider_id: string;
}

/** `opening` is the Directory read a Web2 delivery made for this message. */
export async function runCommunityJob(
  ports: FirstSongDriverPorts,
  jobs: PublicationWakeQueue,
  id: string,
  expectedRevision?: number,
  opening?: DeliveryOpening,
) {
  // Real elapsed time, whatever clock the job itself is given.
  const run: JobRun = {
    times: new StageTimes(),
    job: null,
    savedAt: null,
    code: null,
    nextWakeSeconds: null,
    leave: null,
  };
  let outcome = "threw";
  try {
    outcome = await runLeasedJob(ports, jobs, id, expectedRevision, run, opening);
    if (outcome === "published" && run.job) {
      await recordPublishedSongNotBefore(
        ports.db,
        id,
        run.job.submission_id,
        ports.clock?.now() ?? Date.now(),
      );
    }
    return outcome;
  } catch (error) {
    run.code = timingCode(error);
    throw error;
  } finally {
    run.leave?.();
    const { job, times } = run;
    // A wake that lost the race did no work and is not a step.
    if (job) {
      const elapsedMs = times.elapsed();
      let sealedAt: number | null = null;
      try {
        sealedAt = await ports.db
          .prepare("SELECT sealed_at FROM media_submissions WHERE submission_id=?")
          .bind(job.submission_id)
          .first<number>("sealed_at");
      } catch {
        /* The line is still worth having without it. */
      }
      reportPostTiming(ports.postTiming, () => ({
        event: "community_post_timing",
        kind: "song",
        id,
        step: job.phase,
        outcome,
        code: run.code,
        revision: job.revision,
        sincePostMs:
          typeof sealedAt === "number" ? times.started + elapsedMs - sealedAt : null,
        waitedMs:
          run.savedAt === null ? null : Math.max(0, times.started - run.savedAt),
        elapsedMs,
        stages: times.stages,
        nextWakeSeconds: run.nextWakeSeconds,
      }));
    }
  }
}

async function recordPublishedSongNotBefore(
  db: D1Database,
  jobId: string,
  submissionId: string,
  now: number,
) {
  try {
    const row = await db
      .prepare("SELECT authority_json, progress_json FROM publication_jobs WHERE job_id=?")
      .bind(jobId)
      .first<{ authority_json: string; progress_json: string }>();
    if (!row) return;
    const communityId = object(JSON.parse(row.authority_json)).communityId;
    if (typeof communityId !== "string" || !communityId) return;
    await noteMediaNotBefore(
      db,
      stagingNotBeforeKey(communityId, submissionId),
      now,
      true,
    );
    const progress = object(JSON.parse(row.progress_json));
    const pinAudio = progress.pin_audio ? object(progress.pin_audio) : undefined;
    if (pinAudio?.pin) {
      const pin = object(pinAudio.pin);
      const uri = ipfsUri(pin.uri);
      const digest = bytes32(pin.sha256);
      await noteMediaNotBefore(
        db,
        ipfsNotBeforeKey(communityId, uri, digest),
        now,
        true,
      );
    }
  } catch {
    /* Non-fatal: first cache sweep initializes any missing date safely. */
  }
}

async function runLeasedJob(
  ports: FirstSongDriverPorts,
  jobs: PublicationWakeQueue,
  id: string,
  expectedRevision: number | undefined,
  run: JobRun,
  opening: DeliveryOpening | undefined,
): Promise<string> {
  insist(/^[A-Za-z0-9:_-]{1,128}$/.test(id), "invalid_job_identity", 400);
  const fencedRevision =
    expectedRevision !== undefined && Number.isSafeInteger(expectedRevision)
      ? expectedRevision
      : undefined;
  const now = ports.clock?.now() ?? Date.now();
  const saved = await loadJob(ports.db, id);
  const savedAt = (saved as PublicationJob & { updated_at?: unknown }).updated_at;
  run.savedAt = typeof savedAt === "number" ? savedAt : null;
  if (fencedRevision !== undefined && saved.revision !== fencedRevision) {
    // Stale or duplicate wake for an already-superseded job revision.
    return saved.phase;
  }
  // Only a song that got as far as its publication can have been posted.
  if (["publication", "catalog_confirm", "uncertain"].includes(saved.phase) && await isOutdatedPosted(ports.db, id))
    return saved.phase;
  // Before a resume or a lease: neither may hide that the song has to wait.
  const gated = await permissionGate(ports, saved, now);
  if (gated) {
    run.code = gated.code;
    return gated.phase;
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
         WHERE job_id=? AND phase='uncertain' AND revision=? AND ${NOT_WAITING} AND EXISTS(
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
      // Another worker saw the permission end after this one had asked.
      const { error_code: code } = current as PublicationJob & { error_code: string | null };
      if (permissionWaits.has(code ?? "")) {
        run.code = code;
        return current.phase;
      }
      insist(false, "job_not_reconcilable", 409);
    }
  }
  const permission = watchPermission(ports, firstSongDriver(ports, opening));
  const original = permission.driver;
  const timed = <T>(call: string, step: string, work: () => Promise<T>) =>
    run.times.measure(`${step}.${call}`, work);
  const baseDriver: PublicationDriver = {
    ...original,
    request: (job, step) => timed("request", step, () => original.request(job, step)),
    prepare: (operation, job) =>
      timed("prepare", operation.step, () => original.prepare(operation, job)),
    execute: (operation, job) =>
      timed("execute", operation.step, () => original.execute(operation, job)),
    reconcile: (operation, job) =>
      timed("reconcile", operation.step, () => original.reconcile(operation, job)),
    validate: (operation, result, job) =>
      timed("validate", operation.step, () => original.validate(operation, result, job)),
  };
  let leasedJob: PublicationJob | null = null;
  let committedTransition = false;
  let submitted: string | null = null;
  let receiptBinding: string | undefined;
  let receiptOnly = false;
  let receiptUntil = 0;
  let receiptChecks = 0;
  let pinBinding: string | undefined;
  let pinStatusOnly = false;
  let pinChecks = 0;
  let pinCheckRecorded: PinStatusCheck | null = null;
  const validatedBeside = new Map<BesideAudio, ValidatedPin>();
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
    // A later file that is only looked at beside this one has its own record.
    if (job && operation.step !== job.phase && looksBeside(job.phase).includes(operation.step as BesideAudio)) return;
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
    // Only an unanswered status check asks for the next one. Any other run of
    // the same operation has already used its allowance.
    if (
      progress.pinCheck !== undefined &&
      object(progress.pinCheck).binding === binding &&
      !pinStatusOnly
    ) {
      return;
    }
    const checks = pinStatusOnly ? pinChecks + 1 : 1;
    if (checks > PIN_STATUS_CHECK_SECONDS.length) return;
    pinCheckRecorded = {
      step: operation.step,
      binding,
      revision: job.revision + 1,
      checks,
    };
    job.progress_json = canonical({
      ...progress,
      pinCheck: pinCheckRecorded,
    });
  }
  // An unanswered observation of a posting the node once returned asks for the
  // next observation of the same signed bytes. The propagation fence keeps its
  // original deadline, so more checks never delay ordinary recovery.
  function recordReceiptCheck(
    operation: ExternalOperation,
    job: PublicationJob | undefined,
  ) {
    if (
      !receiptOnly ||
      receiptBinding === undefined ||
      job?.phase !== "publication" ||
      operation.step !== "publication" ||
      receiptChecks >= RECEIPT_CHECK_SECONDS.length
    )
      return;
    receiptChecks++;
    submitted = receiptBinding;
    job.progress_json = canonical({
      ...object(JSON.parse(job.progress_json)),
      receiptCheck: {
        binding: receiptBinding,
        revision: job.revision + 1,
        until: receiptUntil,
        checks: receiptChecks,
      },
    });
  }
  const trackedDriver: PublicationDriver = {
    ...baseDriver,
    companions(step) {
      if (pinStatusOnly) return [];
      return baseDriver.companions?.(step) ?? [];
    },
    // Only a delivery that can move past several files at once gains by it.
    looks: (step) => (opening ? looksBeside(step) : []),
    request(job, step) {
      leasedJob = job;
      run.job ??= job;
      if (opening && job.lease_token) {
        run.leave?.();
        run.leave = enterDelivery({
          jobId: job.job_id,
          lease: job.lease_token,
          configuration: opening.configuration,
        });
      }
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
          receiptChecks = checksRequested(check.checks, "invalid_receipt_check");
          receiptUntil = check.until;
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
          pinChecks = checksRequested(check.checks, "invalid_pin_check");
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
            receiptChecks = 1;
            job.progress_json = canonical({
              ...object(JSON.parse(job.progress_json)),
              receiptCheck: {
                binding: submitted,
                checks: receiptChecks,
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
        recordReceiptCheck(operation, job);
        throw error;
      }
      // Absence is never acted on or chased here: ordinary recovery decides.
      if (pinStatusOnly && result.kind === "absent") {
        return { kind: "unknown" };
      }
      if (result.kind === "unknown") {
        recordPinStatusCheck(operation, job);
        recordReceiptCheck(operation, job);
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
        opening &&
        isBesideAudio(operation.step) &&
        operation.step !== job?.phase &&
        result.kind === "confirmed"
      ) {
        validatedBeside.set(operation.step, {
          operation_id: operation.operation_id,
          result_json: canonical(result.value),
          provider_id: result.providerId,
        });
      }
      if (
        pinStatusOnly &&
        job &&
        isPinStep(operation.step) &&
        operation.step === job.phase &&
        result.kind === "confirmed"
      ) {
        // The next file still in flight beside this one is only asked about
        // too. Each confirmed step in between adds one revision.
        const rest = besideAudio.slice((besideAudio as readonly string[]).indexOf(operation.step) + 1);
        for (const [passed, step] of rest.entries()) {
          const companion = await ports.db
            .withSession("first-primary")
            .prepare("SELECT * FROM external_operations WHERE job_id=? AND step=?")
            .bind(job.job_id, step)
            .first<ExternalOperation>();
          if (companion?.status === "confirmed") continue;
          if (
            companion?.prepared_json &&
            (companion.status === "running" || companion.status === "uncertain")
          ) {
            job.progress_json = canonical({
              ...object(JSON.parse(job.progress_json)),
              pinCheck: {
                step,
                binding: operationBinding(companion),
                checks: 1,
                revision: job.revision + 1 + passed,
              },
            });
          }
          break;
        }
      }
    },
  };
  const takeStep = (revision: number | undefined, driver: PublicationDriver) => {
    committedTransition = false;
    const stepDb = wrapPublicationStepDb(ports.db, revision, () => {
      committedTransition = true;
    });
    return Effect.runPromise(publicationStep(stepDb, id, driver, ports.clock));
  };
  const paused = async () => {
    const job = leasedJob as PublicationJob | null;
    if (!job || !permission.endedIn(job.phase)) return null;
    if (!(await waitForPermission(ports, job, ports.clock?.now() ?? Date.now()))) return null;
    run.code = PERMISSION_ENDED;
    return job.phase;
  };
  let phase: string;
  try {
    phase = await takeStep(fencedRevision, trackedDriver);
  } catch (error) {
    const waits = await paused();
    if (waits === null) throw error;
    return waits;
  }
  if (phase === "uncertain") {
    const waits = await paused();
    if (waits !== null) return waits;
  }
  for (const step of besideAudio) {
    if (phase !== step) continue;
    const priorJob = leasedJob as PublicationJob | null;
    const pin = validatedBeside.get(step);
    if (
      !priorJob ||
      !pin ||
      !committedTransition ||
      (ports.clock?.now() ?? Date.now()) >= priorJob.lease_until ||
      !(await stillConfirmed(ports.db, id, step, pin).catch(() => false))
    )
      break;
    // This delivery validated this pin a moment ago, so moving past it needs
    // no second proof or download. The step may only accept that exact
    // result. It takes its own lease, and reads the sealed job again.
    const refuse = async (): Promise<never> => {
      throw new CommunityError("pin_operation_changed", 409);
    };
    const next = await takeStep(priorJob.revision + 1, {
      ...trackedDriver,
      companions: () => [],
      prepare: refuse,
      execute: refuse,
      reconcile: refuse,
      async validate(operation) {
        insist(
          operation.status === "confirmed" &&
            operation.operation_id === pin.operation_id &&
            operation.result_json === pin.result_json &&
            operation.provider_id === pin.provider_id,
          "pin_operation_changed",
          409,
        );
      },
    }).catch(async () =>
      // The step may have committed and then failed only to read its phase
      // back. Its next step still needs a wake, so read the phase once more.
      committedTransition ? (await loadJob(ports.db, id)).phase : null,
    );
    if (next !== null && committedTransition) phase = next;
    else {
      // Leave this pin to its own delivery, as if this was never tried. A
      // lease this attempt still holds would make that delivery find it busy.
      const held = leasedJob as PublicationJob | null;
      if (held && held.lease_token !== priorJob.lease_token) {
        await ports.db
          .prepare(
            "UPDATE publication_jobs SET lease_token=NULL,lease_until=0 WHERE job_id=? AND revision=? AND lease_token=?",
          )
          .bind(id, held.revision, held.lease_token)
          .run();
      }
      leasedJob = priorJob;
      committedTransition = true;
      break;
    }
  }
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
      "SELECT phase, error_code, revision, progress_json FROM publication_jobs WHERE job_id=? AND revision=?",
    )
    .bind(id, writtenRevision)
    .first<{
      phase: string;
      error_code: string | null;
      revision: number;
      progress_json: string;
    }>();
  if (!after || after.phase !== phase) {
    return phase;
  }
  const errorCode = phase === "uncertain" ? (after.error_code ?? null) : null;
  run.code = after.error_code ?? null;
  if (phase === "uncertain") {
    // The fixed diagnostic says why this step is waiting.
    const { executeErrorCode, reconcileErrorCode } = object(
      JSON.parse(after.progress_json),
    );
    const cause = reconcileErrorCode ?? executeErrorCode;
    if (typeof cause === "string") run.code = cause;
  }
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
    ? RECEIPT_CHECK_SECONDS[receiptChecks - 1]!
    : pinStatusCheck
      ? PIN_STATUS_CHECK_SECONDS[recordedPinCheck.checks - 1]!
      : nextJobWakeDelay(activeJob.phase, phase, errorCode, true, priorParks);
  if (delaySeconds === null) return phase;
  const wake = { jobId: id, revision: writtenRevision };
  if (phase !== "uncertain") {
    await jobs.send(wake, delaySeconds > 0 ? { delaySeconds } : undefined);
    run.nextWakeSeconds = delaySeconds;
    return phase;
  }

  const stepNow = ports.clock?.now() ?? Date.now();
  const grace =
    receiptCheck || pinStatusCheck
      ? delaySeconds * 1000 + STATUS_RECOVERY_GRACE_MS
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
    run.nextWakeSeconds = delaySeconds;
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
  /** True while the owner's present permission is valid. */
  permitted = false,
) {
  const rows = await db
    .prepare(
      `SELECT job_id, revision FROM publication_jobs WHERE ((phase IN ('admission','pin_audio','pin_lyrics','registration','pin_manifest','publication','catalog_reserve','catalog_confirm') AND lease_until<=? AND due_at<=?) OR (phase='uncertain' AND due_at<=?)) AND ${NOT_WAITING} AND NOT ${POSTED_JOB} ORDER BY updated_at LIMIT 10`,
    )
    .bind(now, now, now)
    .all<{ job_id: string; revision: number }>();
  // Songs that wait for the owner's permission take no place from the others,
  // and are all looked at soon after a renewal.
  const waiting = await db
    .prepare(
      `SELECT job_id, revision FROM publication_jobs WHERE error_code IN ('${PERMISSION_ENDED}','${PERMISSION_UPLOAD_OPEN}') AND phase NOT IN ('published','failed','held')
        AND lease_until<=? AND ((? AND error_code='${PERMISSION_ENDED}') OR due_at<=?) ORDER BY updated_at LIMIT 50`,
    )
    .bind(now, permitted ? 1 : 0, now)
    .all<{ job_id: string; revision: number }>();
  for (const row of [...rows.results, ...waiting.results])
    await jobs.send({ jobId: row.job_id, revision: row.revision });
}
