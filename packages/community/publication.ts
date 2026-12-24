import * as Effect from "effect/Effect";
import { keccak256, type Hex } from "viem";
import { canonical, CommunityError, hashJson, insist, object } from "./common.ts";
import {
  advanceJob,
  confirmOperation,
  isPublicationStep,
  leaseJob,
  loadJob,
  parkJob,
  planOperation,
  prepareOperation,
  startOperation,
  type ExternalOperation,
  type PublicationJob,
  type PublicationStep,
} from "./publication-store.ts";

/** Files of the song were in a bucket that its owner has given up. It has not
 * been posted, and can be posted again from the start. It is here because an
 * import from publication-release.ts would add that file to both hosted Workers. */
export const STORAGE_REPLACED = "publication_storage_replaced";

export type OperationResult =
  | { kind: "confirmed"; providerId: string; value: Record<string, unknown> }
  | {
      kind: "held" | "rejected";
      providerId: string;
      code: string;
      value: Record<string, unknown>;
    };
export type Reconciliation =
  | OperationResult
  // `meanwhile` names later steps that this open answer already allows.
  | { kind: "unknown"; meanwhile?: readonly PublicationStep[] }
  // Only a provider-specific proof of absence permits another execution. The
  // persisted intent, nonce and signed bytes are reused without modification.
  | { kind: "absent"; proof: string };
export type ReplayPolicy =
  | { kind: "never" }
  | {
      kind: "same_signed_transaction";
      signedTransaction: Hex;
      transactionHash: Hex;
    }
  | { kind: "provider_idempotency"; provider: string; key: string };
export interface PreparedOperation {
  replay: ReplayPolicy;
  payload: Record<string, unknown>;
}

export function preparedOperation(
  operation: ExternalOperation,
): PreparedOperation {
  insist(operation.prepared_json, "missing_prepared_operation", 503);
  const value = object(JSON.parse(operation.prepared_json));
  const replay = object(value.replay);
  object(value.payload);
  if (replay.kind === "same_signed_transaction") {
    insist(
      typeof replay.signedTransaction === "string" &&
        /^0x[0-9a-f]+$/.test(replay.signedTransaction) &&
        keccak256(replay.signedTransaction as Hex) === replay.transactionHash,
      "invalid_transaction_replay_binding",
      503,
    );
  } else if (replay.kind === "provider_idempotency") {
    insist(
      replay.key === operation.operation_id &&
        typeof replay.provider === "string" &&
        /^[a-z0-9][a-z0-9._/-]{1,127}$/.test(replay.provider),
      "invalid_provider_replay_binding",
      503,
    );
  } else insist(replay.kind === "never", "invalid_replay_policy", 503);
  return value as unknown as PreparedOperation;
}
export interface PublicationDriver {
  request(
    job: PublicationJob,
    step: PublicationStep,
  ): Promise<Record<string, unknown>>;
  // Preparation performs reads and local signing only. No billable calls,
  // broadcasts, coin allocation or provider-side operation belongs here.
  // Replay is disabled unless the reviewed adapter enforces exact signed bytes
  // or its provider guarantees idempotency for this immutable operation key.
  // HTTP headers alone do not establish that upstream guarantee.
  prepare(operation: ExternalOperation,job?:PublicationJob): Promise<PreparedOperation>;
  execute(operation: ExternalOperation,job?:PublicationJob): Promise<OperationResult>;
  reconcile(operation: ExternalOperation,job?:PublicationJob): Promise<Reconciliation>;
  validate(
    operation: ExternalOperation,
    result: OperationResult,
    job?:PublicationJob,
  ): Promise<void>;
  /** Later steps of the same job whose inputs are already sealed, so they may
   * run beside `step` under its lease. Each keeps its own durable operation. */
  companions?(step: PublicationStep): readonly PublicationStep[];
  /** Later steps already sent once, whose answer may be asked for beside
   * `step`. They are only looked at: never prepared, and never sent again. */
  looks?(step: PublicationStep): readonly PublicationStep[];
}
export interface PublicationClock {
  now(): number;
}
const systemClock: PublicationClock = { now: () => Date.now() };
type Boundary = "prepared" | "started" | "confirmed";
export interface PublicationHooks {
  // Fault injection for recovery qualification. Production does not install hooks.
  boundary?(boundary: Boundary, operation: ExternalOperation): Promise<void>;
}

const ALLOWED_RECONCILE_ERROR_CODES: ReadonlySet<string> = new Set([
  "canonical_transaction_hash_invalid",
  "canonical_transaction_receipt_mismatch",
  "canonical_transaction_future_block",
  "canonical_transaction_block_mismatch",
  "canonical_transaction_missing",
  "canonical_transaction_duplicate",
  "canonical_transaction_slot_mismatch",
  "canonical_transaction_metadata_mismatch",
  "wrong_posts_profile",
  "posts_not_confirmed",
  "posts_code_changed",
  "posts_directory_changed",
  "publication_authority_mismatch",
  "publication_reverted",
  "publication_transaction_mismatch",
  "publication_event_missing_or_ambiguous",
  "publication_event_mismatch",
  "publication_block_changed",
  "unsupported_post_event",
  "video_revert_unconfirmed",
  "video_revert_transaction_mismatch",
  "video_revert_block_changed",
  "admission_result_not_reconciled",
  "catalog_pending",
  "external_result_uncertain",
  "missing_absence_proof",
  "conflicting_operation_result",
]);

const MAPPED_RECONCILE_ERROR_NAMES: Readonly<Record<string, string>> = {
  TimeoutError: "reconcile_timeout",
  HttpRequestError: "reconcile_http_error",
  RpcRequestError: "reconcile_rpc_error",
  TransactionReceiptNotFoundError: "reconcile_receipt_not_found",
  BlockNotFoundError: "reconcile_block_not_found",
};

/** Sanitized bounded diagnostic code for a reconcile failure. Never echoes arbitrary codes or raw messages. */
function reconcileErrorCode(error: unknown): string {
  if (
    error instanceof CommunityError &&
    ALLOWED_RECONCILE_ERROR_CODES.has(error.code)
  ) {
    return error.code;
  }
  if (error instanceof Error && Object.hasOwn(MAPPED_RECONCILE_ERROR_NAMES, error.name)) {
    return MAPPED_RECONCILE_ERROR_NAMES[error.name]!;
  }
  return "reconcile_error";
}

// Further fixed codes this repository throws while a step executes. A code that
// a remote service names is recorded only if it is one of these literals.
const ALLOWED_EXECUTE_ERROR_CODES: ReadonlySet<string> = new Set([
  // Posting. A failed send also ends as publication_pending.
  "publication_pending",
  "publication_nonce_conflict",
  "publication_nonce_unavailable",
  "publication_operator_not_quiescent",
  "publication_signed_intent_changed",
  "publication_fee_receipt_changed",
  "publication_actual_fee_exceeds_cap",
  // Authority, window and lease.
  "publication_authority_changed",
  "publication_window_expired",
  "publication_lease_lost",
  "publication_operation_input_changed",
  "owner_authorization_outside_window",
  // Catalog and managed release service.
  "catalog_promotion_pending",
  "recognition_authority_changed",
  "recognition_intent_changed",
  "release_result_pending",
  "release_response_scope_mismatch",
  "managed_service_unavailable",
  // Read-only checks in the job service.
  "receipt_check_cannot_send",
  "receipt_operation_changed",
  "pin_status_check_cannot_execute",
  "pin_operation_changed",
]);

/** Fixed diagnostic code for an execute failure, under the same rules as reconcileErrorCode. */
function executeErrorCode(error: unknown): string {
  if (
    error instanceof CommunityError &&
    ALLOWED_EXECUTE_ERROR_CODES.has(error.code)
  ) {
    return error.code;
  }
  return reconcileErrorCode(error).replace(/^reconcile_/, "execute_");
}

/** How one operation ended. The job itself has not moved yet. */
type StepEnd =
  | { kind: "confirmed"; value: Record<string, unknown> }
  | {
      kind: "parked";
      phase: "uncertain" | "held" | "failed";
      code: string;
      reconcileErrorCode?: string;
      executeErrorCode?: string;
      meanwhile?: readonly PublicationStep[];
    };
const settled = (result: Extract<OperationResult, { kind: "held" | "rejected" }>): StepEnd => ({
  kind: "parked",
  phase: result.kind === "held" ? "held" : "failed",
  code: result.code,
});
const uncertain = (
  step: PublicationStep,
  reconcileCode?: string,
  executeCode?: string,
): StepEnd => ({
  kind: "parked",
  phase: "uncertain",
  code: step === "catalog_reserve" || step === "catalog_confirm" ? "catalog_pending" : "external_result_uncertain",
  ...(reconcileCode ? { reconcileErrorCode: reconcileCode } : {}),
  ...(executeCode ? { executeErrorCode: executeCode } : {}),
});

async function accept(
  db: D1Database,
  job: PublicationJob,
  operation: ExternalOperation,
  driver: PublicationDriver,
  result: OperationResult,
  clock: PublicationClock,
): Promise<StepEnd> {
  await driver.validate(operation, result, job);
  if (result.kind === "confirmed") {
    object(result.value);
    await confirmOperation(
      db,
      operation,
      result.value,
      result.providerId,
      clock.now(),
    );
    return { kind: "confirmed", value: result.value };
  }
  insist(/^[a-z0-9_]{1,100}$/.test(result.code), "invalid_public_error_code");
  const saved = await db
    .prepare(
      `UPDATE external_operations SET status='failed',error_code=?,result_json=?,provider_id=?,completed_at=?
    WHERE operation_id=? AND status IN ('running','uncertain')`,
    )
    .bind(
      result.code,
      canonical(result),
      result.providerId,
      clock.now(),
      operation.operation_id,
    )
    .run();
  if (saved.meta.changes !== 1) {
    const prior = await db
      .prepare(
        "SELECT result_json FROM external_operations WHERE operation_id=? AND status='failed'",
      )
      .bind(operation.operation_id)
      .first<{ result_json: string }>();
    insist(
      prior?.result_json === canonical(result),
      "conflicting_operation_result",
      409,
    );
  }
  return settled(result);
}

function confirmedResult(operation: ExternalOperation) {
  insist(
    operation.result_json && operation.provider_id,
    "missing_operation_receipt",
    503,
  );
  return {
    kind: "confirmed" as const,
    providerId: operation.provider_id,
    value: object(JSON.parse(operation.result_json)),
  };
}

interface StepRun {
  db: D1Database;
  /** The leased job. Every durable write below is bound to its lease. */
  job: PublicationJob;
  step: PublicationStep;
  driver: PublicationDriver;
  clock: PublicationClock;
  hooks: PublicationHooks;
}
/** Plans or resumes one step's operation and takes it as far as it will go.
 * `planned` runs once the operation is durable; returning false leaves it there. */
async function performStep(
  { db, job, step, driver, clock, hooks }: StepRun,
  planned: (operation: ExternalOperation) => boolean,
): Promise<StepEnd | null> {
  let operation = await planOperation(
    db,
    job,
    step,
    await driver.request(job, step),
    clock.now(),
  );
  if (!planned(operation)) return null;
  if (operation.status === "failed") {
    insist(operation.result_json, "missing_operation_receipt", 503);
    const result = JSON.parse(operation.result_json) as OperationResult;
    insist(
      result.kind === "held" || result.kind === "rejected",
      "invalid_failed_receipt",
      503,
    );
    await driver.validate(operation, result, job);
    return settled(result);
  }
  if (operation.status === "confirmed") {
    const result = confirmedResult(operation);
    await driver.validate(operation, result, job);
    return { kind: "confirmed", value: result.value };
  }
  if (operation.status === "planned") {
    let prepared: PreparedOperation;
    try {
      prepared = await driver.prepare(operation, job);
    } catch (error) {
      // Nothing was signed or sent for this step.
      if (step === job.phase && error instanceof CommunityError && error.code === STORAGE_REPLACED)
        return { kind: "parked", phase: "failed", code: error.code };
      if (
        step === job.phase &&
        error instanceof CommunityError &&
        (error.code === "publication_fee_exceeds_cap" ||
          error.code === "publication_publisher_balance_low")
      ) {
        const now = clock.now();
        await db
          .prepare(
            "UPDATE publication_jobs SET error_code=?,updated_at=? WHERE job_id=? AND phase=? AND lease_token IS NOT NULL AND lease_token IS ? AND lease_until>?",
          )
          .bind(
            error.code,
            now,
            job.job_id,
            step,
            job.lease_token,
            now,
          )
          .run();
      }
      throw error;
    }
    operation = await prepareOperation(
      db,
      job,
      operation,
      prepared,
      clock.now(),
    );
    await hooks.boundary?.("prepared", operation);
  }
  const preparation = preparedOperation(operation);
  let reconciledAbsent = false;
  if (operation.status === "running" || operation.status === "uncertain") {
    let reconciliation: Reconciliation;
    let diagnostic: string | undefined;
    try {
      reconciliation = await driver.reconcile(operation, job);
    } catch (error) {
      diagnostic = reconcileErrorCode(error);
      reconciliation = { kind: "unknown" };
    }
    if (reconciliation.kind === "unknown")
      return {
        ...uncertain(step, diagnostic),
        ...(reconciliation.meanwhile ? { meanwhile: reconciliation.meanwhile } : {}),
      };
    if (reconciliation.kind !== "absent")
      return accept(db, job, operation, driver, reconciliation, clock);
    insist(
      reconciliation.proof.length > 0 && reconciliation.proof.length <= 4096,
      "missing_absence_proof",
      503,
    );
    if (preparation.replay.kind === "never")
      return { kind: "parked", phase: "uncertain", code: "external_result_uncertain" };
    // Retain reconciliation evidence before another send. It cannot replace
    // prepared bytes or alter the operation's captured request.
    const proof = { absenceProof: reconciliation.proof };
    await db
      .prepare(
        `INSERT INTO external_operation_reconciliations(operation_id,proof_sha256,proof_json,observed_at)
        SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM publication_jobs WHERE job_id=? AND lease_token=? AND lease_until>?) ON CONFLICT DO NOTHING`,
      )
      .bind(
        operation.operation_id,
        hashJson(proof),
        canonical(proof),
        clock.now(),
        job.job_id,
        job.lease_token,
        clock.now(),
      )
      .run();
    reconciledAbsent = true;
  }
  await startOperation(db, job, operation, clock.now(), reconciledAbsent);
  await hooks.boundary?.("started", operation);
  let result: OperationResult;
  try {
    result = await driver.execute(operation, job);
  } catch (error) {
    await db
      .prepare(
        "UPDATE external_operations SET status='uncertain',error_code='external_result_uncertain' WHERE operation_id=? AND status='running'",
      )
      .bind(operation.operation_id)
      .run();
    return uncertain(step, undefined, executeErrorCode(error));
  }
  const end = await accept(db, job, operation, driver, result, clock);
  await hooks.boundary?.("confirmed", operation);
  return end;
}

/** Takes the answer of a later step that was sent before. Any other outcome is
 * left as it is for that step's own run. */
async function lookAgain({ db, job, step, driver, clock }: StepRun) {
  const operation = await db
    .withSession("first-primary")
    .prepare("SELECT * FROM external_operations WHERE job_id=? AND step=?")
    .bind(job.job_id, step)
    .first<ExternalOperation>();
  if (operation?.status === "confirmed") {
    await driver.validate(operation, confirmedResult(operation), job);
  } else if (operation?.status === "running" || operation?.status === "uncertain") {
    const answer = await driver.reconcile(operation, job);
    if (answer.kind === "confirmed")
      await accept(db, job, operation, driver, answer, clock);
  }
}

/** One bounded step. Queue deliveries are wakeups, never new operation identities. */
export function publicationStep(
  db: D1Database,
  id: string,
  driver: PublicationDriver,
  clock = systemClock,
  hooks: PublicationHooks = {},
) {
  return Effect.tryPromise({
    try: async () => {
      const job = await leaseJob(db, id, clock.now());
      if (!job) return (await loadJob(db, id)).phase;
      const { phase } = job;
      insist(isPublicationStep(phase), "invalid_job_phase", 503);
      // A companion only ever fills its own operation. It is started at most
      // once, is never sent again here, and cannot move the job: whatever becomes
      // of it, its own phase reads that operation and decides.
      const companions: Promise<unknown>[] = [];
      const startBeside = (starts: readonly PublicationStep[], looks: readonly PublicationStep[]) => {
        for (const step of new Set([...starts, ...looks])) {
          const run: StepRun = { db, job, step, driver, clock, hooks: {} };
          companions.push(
            (async () => {
              const started = starts.includes(step) && await performStep(
                run,
                (operation) => operation.status === "planned" || operation.status === "prepared",
              );
              if (!started && looks.includes(step)) await lookAgain(run);
            })().catch(() => undefined),
          );
        }
      };
      const startCompanions = () => {
        startBeside(driver.companions?.(phase) ?? [], driver.looks?.(phase) ?? []);
        return true;
      };
      let end: StepEnd | null;
      try {
        end = await performStep({ db, job, step: phase, driver, clock, hooks }, startCompanions);
        // This step stays open, and the time is used. Each of these is sent once
        // and only looked at after that, as beside any other step.
        if (end?.kind === "parked" && end.meanwhile) startBeside(end.meanwhile, end.meanwhile);
      } finally {
        // The lease is given up only once nothing is still running under it.
        await Promise.all(companions);
      }
      insist(end, "invalid_job_phase", 503);
      if (end.kind === "parked") {
        const progress = object(JSON.parse(job.progress_json));
        if (end.reconcileErrorCode) {
          progress.reconcileErrorCode = end.reconcileErrorCode;
        } else {
          delete progress.reconcileErrorCode;
        }
        // The cause of a lost execution stays until its outcome is known.
        if (end.executeErrorCode) {
          progress.executeErrorCode = end.executeErrorCode;
        } else if (end.phase !== "uncertain") {
          delete progress.executeErrorCode;
        }
        await parkJob(
          db,
          { ...job, progress_json: canonical(progress) },
          end.phase,
          end.code,
          clock.now(),
        );
        return end.phase;
      }
      const progress = object(JSON.parse(job.progress_json));
      delete progress.reconcileErrorCode;
      delete progress.executeErrorCode;
      await advanceJob(
        db,
        { ...job, progress_json: canonical(progress) },
        phase,
        end.value,
        clock.now(),
      );
      return (await loadJob(db, id)).phase;
    },
    catch: (error) => error,
  });
}
