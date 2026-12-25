import { sha256 } from "viem";
import { logUnnamedError } from "../packages/community/unnamed-error-log.ts";
import { digest } from "../packages/protocol/index.ts";
import { readStudyAudio } from "./study-spoken.ts";
import {
  reportStudySpeechRefusal,
  STUDY_SPEECH_OVERLONG_MS,
  StudySpeechError,
  type StudyTranscript,
  type StudyTranscriber,
} from "../packages/study/speech-transcriber.ts";
import type { StudyTranscriptGraderPolicyRevision } from "../packages/study/transcript-grading.ts";
import type { StudyLine } from "../packages/study/contracts.ts";
import {
  TelegramError,
  telegramCheck,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
const cancelFailure = (error: unknown) =>
  error instanceof TelegramError && error.code === "telegram_song_withdrawn"
    ? error.code
    : "telegram_authority_changed";
import { TelegramDeliveryError } from "../packages/telegram/messages.ts";
import type { TelegramVoiceInput } from "../packages/telegram/study-contracts.ts";
import { speechDayLimit } from "./study-speech-admission.ts";
import type { TelegramJournal } from "./telegram-store.ts";
import {
  releasedTelegramGrading,
  telegramGrade,
  type TelegramGrade,
  type TelegramTrialGradingPort,
} from "../packages/telegram/grading.ts";
import {
  telegramWorkAuthorityLost,
  telegramWorkClaim,
} from "./telegram-work-claim.ts";
import { readTelegramSpeechJob } from "./telegram-job-privacy.ts";
import {
  exhaustTrialQuota,
  refundTrialDebit,
  refundUnsentTrialDebit,
} from "./telegram-trial-quota.ts";

/** Structural lane5 CommunitySpeechAdmission RPC. No legacy global budget
 * fallback is accepted by this adapter. Configure the same key generation as
 * website Study; concurrency qualification remains a shared admission gate. */
export interface TelegramSpeechAdmission {
  reserve(input: {
    communityId: string;
    keyGeneration: string;
    channel: "telegram-trial";
    requestId: string;
    payloadDigest: string;
    units: number;
  }): unknown | Promise<unknown>;
  dispatch(
    id: string,
  ):
    | { dispatch: boolean; reservation: { state: string } }
    | Promise<{ dispatch: boolean; reservation: { state: string } }>;
  get(id: string): unknown | Promise<unknown>;
  resolve(
    id: string,
    state: "succeeded" | "refused" | "unknown",
    evidenceDigest: string,
  ): unknown | Promise<unknown>;
}
export interface LegacyTelegramSpeechAdmission {
  keyGeneration: string;
  get(id: string): unknown | Promise<unknown>;
  resolve(
    id: string,
    state: "succeeded" | "refused" | "unknown",
    evidenceDigest: string,
  ): unknown | Promise<unknown>;
}
export interface TelegramVoiceFiles {
  read(actor: ChatActor, voice: TelegramVoiceInput): Promise<Request>;
}
export interface TelegramSpeechJob {
  id: string;
  actor: ChatActor;
  lessonId: string;
  promptKey: string;
  line: StudyLine;
  policy: StudyTranscriptGraderPolicyRevision;
  presentation: number;
  take: number;
  voice: TelegramVoiceInput | null;
  audioDigest: string | null;
  reservedDay: number;
  acceptedAt: number;
  durationMs: number;
  state:
    | "queued"
    | "dispatching"
    | "uncertain"
    | "releasing"
    | "settling"
    | "retry_wait"
    | "assessed"
    | "refused"
    | "applied"
    | "cancelled";
  retry: number;
  nextAt: number;
  /** Failed downloads of this recording, separate from provider retries. */
  downloads?: number;
  /** Unanswered calls to the shared speech budget for this recording. */
  budgetWaits?: number;
  finishedAt: number | null;
  grade: TelegramGrade | null;
  failure: string | null;
  dispatchToken?: string;
  submissionStarted?: boolean;
  reservation?: { keyGeneration: string; started: boolean; shared?: boolean };
  resolution?: {
    state: "succeeded" | "refused" | "unknown";
    evidenceDigest: string;
  };
  releaseTo?: "cancelled" | "refused";
  retryOnRefusal?: boolean;
  /** Tries of this recording that sent nothing to the speech provider. */
  unsentTries?: number;
}
type SpeechReceipt =
  | { state: "assessed"; transcript: StudyTranscript }
  | { state: "unavailable"; error: string }
  | { state: "unconfirmed"; error: string };

const activeSubmission = (job: TelegramSpeechJob) =>
  job.state === "dispatching" || job.state === "uncertain";
export const hasTelegramReservationIntent = (job: TelegramSpeechJob) =>
  job.reservation?.started ??
  (job.state !== "retry_wait" &&
    (job.state === "queued" || job.audioDigest !== null));
const capacityRefused = (error: unknown) =>
  error instanceof Error &&
  [
    "speech_trial_budget_exhausted",
    "speech_budget_exhausted",
    "speech_website_capacity_reserved",
  ].includes(error.message);
/** Pauses between the tries to fetch one recording from Telegram. */
const DOWNLOAD_PAUSES_MS = [5_000, 20_000, 60_000, 180_000];
/** Pauses between the tries to reach the shared speech budget. Together they
 * outlast a reservation (60 seconds), so one that commits late, after its job
 * gave up, was never sent and expires by itself. */
const BUDGET_PAUSES_MS = [0, 0, 5_000, 20_000, 60_000];
/** Kept as `failure` of a try that sent nothing. */
const UNSENT = "speech_unsent";
/** Pauses after tries that sent nothing, for example while the host's key service
 * is away. The last one repeats until the recording expires, a day after it
 * arrived, and telegramTrialRetention asks the member for it again. */
const UNSENT_PAUSES_MS = [30_000, 60_000, 120_000, 240_000, 300_000];
/** Another try cannot help: Telegram refused the file, or it is no voice note. */
const recordingUnreadable = (error: unknown) =>
  error instanceof TelegramDeliveryError
    ? error.message === "telegram_delivery_rejected"
    : error instanceof Error &&
      "status" in error &&
      Number(error.status) >= 400 &&
      Number(error.status) < 500;
export class TelegramTrialSpeech {
  readonly store: TelegramJournal;
  readonly config: { communityId: string; keyGeneration: string; sharedAdmission?: boolean };
  readonly admission: TelegramSpeechAdmission;
  readonly legacyAdmission?: LegacyTelegramSpeechAdmission;
  readonly transcriber: StudyTranscriber;
  readonly files: TelegramVoiceFiles;
  readonly permit: (job: TelegramSpeechJob) => void | Promise<void>;
  readonly beforeSubmission: (job: TelegramSpeechJob) => void;
  readonly now: () => number;
  readonly grading: TelegramTrialGradingPort;
  constructor(options: {
    store: TelegramJournal;
    config: { communityId: string; keyGeneration: string; sharedAdmission?: boolean };
    admission: TelegramSpeechAdmission;
    legacyAdmission?: LegacyTelegramSpeechAdmission;
    transcriber: StudyTranscriber;
    files: TelegramVoiceFiles;
    permit: (job: TelegramSpeechJob) => void | Promise<void>;
    beforeSubmission: (job: TelegramSpeechJob) => void;
    now?: () => number;
    grading?: TelegramTrialGradingPort;
  }) {
    this.store = options.store;
    this.config = options.config;
    this.admission = options.admission;
    this.legacyAdmission = options.legacyAdmission;
    this.transcriber = options.transcriber;
    this.files = options.files;
    this.permit = options.permit;
    this.beforeSubmission = options.beforeSubmission;
    this.now = options.now ?? Date.now;
    this.grading = options.grading ?? releasedTelegramGrading;
    telegramCheck(
      /^0x[0-9a-f]{64}$/.test(options.config.communityId) &&
        /^[A-Za-z0-9_-]{1,64}$/.test(options.config.keyGeneration),
      "telegram_speech_scope_required",
    );
  }
  get(id: string) {
    const job = readTelegramSpeechJob(this.store, `speech-job:${id}`);
    telegramCheck(job, "telegram_job_not_found", 404);
    return job;
  }
  private advance(
    job: TelegramSpeechJob,
    change: Partial<TelegramSpeechJob>,
    refund?: "if-unsent" | "always",
    exhaustDay = false,
  ) {
    return this.store.transaction(() => {
      const current = this.get(job.id);
      if (
        current.state !== job.state ||
        current.retry !== job.retry ||
        current.dispatchToken !== job.dispatchToken ||
        current.submissionStarted !== job.submissionStarted ||
        current.reservation?.started !== job.reservation?.started ||
        current.resolution?.evidenceDigest !== job.resolution?.evidenceDigest
      )
        return current;
      if (refund === "always") refundTrialDebit(this.store, current);
      else if (refund) refundUnsentTrialDebit(this.store, current);
      if (exhaustDay) exhaustTrialQuota(this.store, current);
      const next = { ...current, ...change };
      this.store.set("speech-job:" + job.id, next);
      return next;
    });
  }
  private requestId(job: TelegramSpeechJob) {
    return "telegram:" + job.id + ":" + job.retry;
  }
  private isLegacyReservation(job: TelegramSpeechJob) {
    return Boolean(
      this.legacyAdmission &&
        job.reservation?.started &&
        !job.reservation.shared &&
        job.reservation.keyGeneration === this.legacyAdmission.keyGeneration,
    );
  }
  private sameAdmissionScope(job: TelegramSpeechJob) {
    if (job.actor.communityId !== this.config.communityId) return false;
    if (!job.reservation || !job.reservation.started) return true;
    if (job.reservation.keyGeneration === this.config.keyGeneration) return true;
    return this.isLegacyReservation(job);
  }
  private admissionForExisting(job: TelegramSpeechJob): {
    kind: "legacy" | "primary";
    keyGeneration: string;
    port: Pick<TelegramSpeechAdmission, "get" | "resolve">;
  } | null {
    if (job.actor.communityId !== this.config.communityId) return null;
    if (this.isLegacyReservation(job) && this.legacyAdmission) {
      return {
        kind: "legacy",
        keyGeneration: this.legacyAdmission.keyGeneration,
        port: this.legacyAdmission,
      };
    }
    if (
      !job.reservation ||
      job.reservation.keyGeneration === this.config.keyGeneration
    ) {
      return {
        kind: "primary",
        keyGeneration: this.config.keyGeneration,
        port: this.admission,
      };
    }
    return null;
  }
  private async readReservation(job: TelegramSpeechJob): Promise<
    | {
        state: "found";
        row: {
          state?: string;
          evidenceDigest?: string | null;
          payloadDigest?: string;
          communityId?: string;
          keyGeneration?: string;
        };
      }
    | { state: "absent" }
    | { state: "unavailable" }
    | { state: "mismatch" }
  > {
    const owner = this.admissionForExisting(job);
    if (!owner) return { state: "mismatch" };
    let row: {
      state?: string;
      evidenceDigest?: string | null;
      payloadDigest?: string;
      communityId?: string;
      keyGeneration?: string;
    } | null;
    try {
      row = (await owner.port.get(this.requestId(job))) as typeof row;
    } catch {
      return { state: "unavailable" };
    }
    if (!row) return { state: "absent" };
    if (
      (job.audioDigest &&
        row.payloadDigest !== undefined &&
        row.payloadDigest !== job.audioDigest) ||
      (row.communityId !== undefined &&
        row.communityId !== this.config.communityId) ||
      (row.keyGeneration !== undefined &&
        row.keyGeneration !== owner.keyGeneration)
    )
      return { state: "mismatch" };
    return { state: "found", row };
  }
  private async reservationStatus(job: TelegramSpeechJob) {
    const lookup = await this.readReservation(job);
    return lookup.state === "found" ? lookup.row : null;
  }
  private context(job: TelegramSpeechJob) {
    return {
      lessonId: job.lessonId,
      attemptId: job.id,
      lineId: job.line.lineId,
      presentationNumber: job.presentation,
      takeNumber: job.take,
      durationMs: job.durationMs,
    };
  }
  /** The job waiting for its next try, or null once the tries are used up. */
  private budgetPause(
    job: TelegramSpeechJob,
    change: Partial<TelegramSpeechJob> = {},
  ) {
    const waits = job.budgetWaits ?? 0,
      pause = BUDGET_PAUSES_MS[waits];
    if (pause === undefined) return null;
    return this.advance(job, {
      ...change,
      budgetWaits: waits + 1,
      nextAt: this.now() + pause,
    });
  }
  private async release(job: TelegramSpeechJob) {
    const owner = this.admissionForExisting(job);
    const finish = (resolution?: TelegramSpeechJob["resolution"]) =>
      this.advance(job, {
        state: job.releaseTo ?? "cancelled",
        finishedAt: this.now(),
        voice: null,
        resolution,
      });
    // The budget it was reserved in went with its key. Nothing is left to free.
    if (!owner) return finish();
    const later = () => this.budgetPause(job) ?? finish();
    const lookup = await this.readReservation(job);
    if (lookup.state === "unavailable" || lookup.state === "mismatch") {
      return later();
    }
    if (lookup.state === "absent") {
      // For a remote SPEECH_BUDGET RPC, absence is inconclusive while a reserve
      // RPC may still commit. For the retired synchronous local SQLite ledger
      // in this same DO, a successful get returning null proves no local
      // reservation committed.
      return owner.kind === "legacy" ? finish() : later();
    }
    const row = lookup.row;
    let evidenceDigest = row.evidenceDigest ?? undefined;
    if (row.state === "reserved" || row.state === "dispatched") {
      const requestId = this.requestId(job);
      evidenceDigest = digest({
        requestId,
        reason: "telegram_submission_not_started",
      });
      try {
        await owner.port.resolve(requestId, "refused", evidenceDigest);
      } catch {
        return later();
      }
    } else if (row.state !== "refused" && row.state !== "cancelled") {
      // A charged attempted outcome conflicts with unsent evidence. Keep it
      // for reconciliation without issuing a refund or another submission.
      return later();
    }
    return finish(
      evidenceDigest ? { state: "refused", evidenceDigest } : undefined,
    );
  }
  private stopUnsent(
    job: TelegramSpeechJob,
    state: "refused" | "cancelled",
    failure: string,
  ) {
    const next = this.advance(
      job,
      hasTelegramReservationIntent(job)
        ? {
            state: "releasing",
            releaseTo: state,
            voice: null,
            failure,
          }
        : {
            state,
            voice: null,
            failure,
            finishedAt: this.now(),
          },
      "if-unsent",
    );
    return next.state === "releasing" ? this.release(next) : next;
  }
  /** Nothing was sent to the speech service, so ending here costs no unit. */
  private downloadFailed(job: TelegramSpeechJob, error: unknown) {
    if (recordingUnreadable(error))
      return this.stopUnsent(job, "refused", "telegram_recording_unreadable");
    const failed = job.downloads ?? 0,
      pause = DOWNLOAD_PAUSES_MS[failed];
    if (pause === undefined)
      return this.stopUnsent(job, "refused", "telegram_recording_unavailable");
    const asked =
      error instanceof TelegramDeliveryError ? error.retryAfterMs : 0;
    return this.advance(job, {
      downloads: failed + 1,
      nextAt: this.now() + Math.max(pause, asked),
    });
  }
  cancel(id: string, failure = "telegram_authority_changed") {
    const job = this.get(id);
    if (
      ["applied", "cancelled", "settling", "releasing"].includes(job.state) ||
      (activeSubmission(job) && job.submissionStarted !== false)
    )
      return job;
    if (job.state === "assessed" || job.state === "refused")
      return this.advance(job, {
        state: "cancelled",
        grade: null,
        voice: null,
        failure,
      });
    return this.stopUnsent(job, "cancelled", failure);
  }
  private async settle(job: TelegramSpeechJob) {
    const owner = this.admissionForExisting(job);
    const resolution = job.resolution!;
    try {
      // The budget of an earlier key is gone, and takes no receipt.
      await owner?.port.resolve(
        this.requestId(job),
        resolution.state,
        resolution.evidenceDigest,
      );
    } catch {
      // The receiver may have committed. Replay the same outcome and digest,
      // then go on: the member's answer does not depend on this receipt.
      const waiting = this.budgetPause(job);
      if (waiting) return waiting;
    }
    try {
      await this.permit(job);
      this.beforeSubmission(job);
    } catch (error) {
      if (!telegramWorkAuthorityLost(error)) throw error;
      return this.advance(
        job,
        {
          state: "cancelled",
          grade: null,
          voice: null,
          failure: cancelFailure(error),
        },
        job.retryOnRefusal ? "always" : undefined,
      );
    }
    // The recording can expire while the refusal is being settled.
    if (job.retryOnRefusal && !job.voice)
      return this.advance(job, { state: "refused" }, "always");
    if (job.retryOnRefusal)
      return this.advance(job, {
        state: "retry_wait",
        retry: job.retry + 1,
        nextAt:
          this.now() +
          (job.failure === UNSENT
            ? UNSENT_PAUSES_MS[
                Math.min(job.unsentTries ?? 1, UNSENT_PAUSES_MS.length) - 1
              ]!
            : 1000),
        // Each try may again wait for Telegram and for the shared budget.
        downloads: undefined,
        budgetWaits: undefined,
        submissionStarted: false,
        reservation: undefined,
        resolution: undefined,
        retryOnRefusal: undefined,
        finishedAt: null,
      });
    return this.advance(job, {
      state: resolution.state === "succeeded" ? "assessed" : "refused",
    });
  }
  /** The speech key changed after this job reserved its unit, so nobody can say
   * how that try ended. It ends here, and costs the member nothing. */
  private endUnderOldKey(job: TelegramSpeechJob) {
    const failure =
      activeSubmission(job) && job.submissionStarted !== false
        ? "telegram_grade_unconfirmed"
        : "speech_unavailable";
    const next = this.advance(
      job,
      {
        state: "settling",
        resolution: { state: "unknown", evidenceDigest: digest({ failure }) },
        finishedAt: this.now(),
        voice: null,
        grade: null,
        failure,
      },
      "always",
    );
    return next.state === "settling" ? this.settle(next) : next;
  }
  private async recordOutcome(
    job: TelegramSpeechJob,
    receipt: SpeechReceipt,
    retryOnRefusal = false,
    evidenceDigest?: string,
  ) {
    const current = this.get(job.id);
    if (
      current.retry !== job.retry ||
      current.dispatchToken !== job.dispatchToken
    )
      return current;
    if (current.state === "settling") return this.settle(current);
    if (!activeSubmission(current) || current.submissionStarted === false)
      return current;
    const assessed = receipt.state === "assessed";
    const { observedDurationMs, ...transcript } = assessed
      ? receipt.transcript
      : ({ text: "", language: null } as StudyTranscript);
    const overlong =
      assessed &&
      observedDurationMs !== undefined &&
      observedDurationMs > STUDY_SPEECH_OVERLONG_MS;
    const next = this.advance(current, {
      state: "settling",
      resolution: {
        state:
          receipt.state === "unconfirmed"
            ? "unknown"
            : assessed
              ? "succeeded"
              : "refused",
        evidenceDigest:
          evidenceDigest ??
          digest(assessed ? transcript : { failure: receipt.error }),
      },
      finishedAt: this.now(),
      grade: assessed
        ? telegramGrade(
            this.grading.grade({
              line: job.line,
              transcript,
              policy: job.policy,
              take: job.take,
            }),
          )
        : null,
      failure: assessed ? null : receipt.error,
      retryOnRefusal,
      ...(!assessed && receipt.error === UNSENT
        ? { unsentTries: (current.unsentTries ?? 0) + 1 }
        : {}),
    }, assessed || retryOnRefusal ? undefined : "always", overlong);
    return next.state === "settling" ? this.settle(next) : next;
  }
  private async recover(job: TelegramSpeechJob) {
    let receipt: SpeechReceipt | null = null;
    if (job.audioDigest && this.transcriber.recover) {
      try {
        receipt = await this.transcriber.recover(
          this.context(job),
          job.audioDigest,
        );
      } catch {
        // The status port can fail independently of the original submission.
      }
    }
    if (receipt) return this.recordOutcome(job, receipt);
    if (!this.transcriber.recover) {
      const existing = await this.reservationStatus(job);
      return this.recordOutcome(
        job,
        {
          state: "unconfirmed",
          error: "telegram_grade_unconfirmed",
        },
        false,
        existing?.state === "unknown" && existing.evidenceDigest
          ? existing.evidenceDigest
          : undefined,
      );
    }
    return this.advance(job, { state: "uncertain" });
  }
  private async submit(
    job: TelegramSpeechJob,
    audio: Awaited<ReturnType<typeof readStudyAudio>>,
  ) {
    let transcript: StudyTranscript;
    try {
      transcript = await this.transcriber.transcribe(
        audio.audio,
        audio.contentType,
        job.line.language,
        this.context(job),
      );
    } catch (error) {
      reportStudySpeechRefusal(error);
      if (
        error instanceof StudySpeechError &&
        error.outcome === "known_failed"
      ) {
        return this.recordOutcome(
          job,
          { state: "unavailable", error: error.unsent ? UNSENT : error.code },
          error.unsent ||
            (error.code === "speech_rate_limited" &&
              job.retry - (job.unsentTries ?? 0) < 1),
        );
      }
      if (!this.transcriber.recover) {
        return this.recordOutcome(job, {
          state: "unconfirmed",
          error: "telegram_grade_unconfirmed",
        });
      }
      if (!(error instanceof StudySpeechError)) logUnnamedError("telegram speech", error);
      const failure =
        error instanceof StudySpeechError ? error.code : "speech_unavailable";
      const pending = this.advance(job, { state: "uncertain", failure });
      if (
        pending.state === "uncertain" &&
        pending.dispatchToken === job.dispatchToken
      ) {
        try {
          await this.admission.resolve(
            this.requestId(job),
            "unknown",
            digest({ failure }),
          );
        } catch {
          // Dispatched and unknown both retain the charge. The job stays
          // available for status recovery even if this acknowledgement is lost.
        }
      }
      return this.get(job.id);
    }
    return this.recordOutcome(job, { state: "assessed", transcript });
  }
  async work(id: string): Promise<TelegramSpeechJob> {
    let job = this.get(id);
    if (
      ["assessed", "refused", "applied", "cancelled"].includes(job.state) ||
      job.nextAt > this.now() ||
      job.actor.communityId !== this.config.communityId
    )
      return job;
    if (job.state === "releasing") return this.release(job);
    if (job.state === "settling") return this.settle(job);
    if (!this.sameAdmissionScope(job)) return this.endUnderOldKey(job);
    if (activeSubmission(job) && job.submissionStarted !== false) {
      if (
        job.submissionStarted !== undefined ||
        (await this.reservationStatus(job))?.state !== "reserved"
      )
        return this.recover(job);
      job = this.advance(job, { submissionStarted: false });
      if (!activeSubmission(job) || job.submissionStarted !== false) return job;
    }
    try {
      await this.permit(job);
      this.beforeSubmission(job);
    } catch (error) {
      if (!telegramWorkAuthorityLost(error)) throw error;
      return this.stopUnsent(job, "cancelled", cancelFailure(error));
    }
    if (!job.voice)
      return this.stopUnsent(job, "cancelled", "telegram_recording_expired");
    const ownership = telegramWorkClaim<TelegramSpeechJob>(this.store, id);
    if (activeSubmission(job)) {
      const owner = this.admissionForExisting(job);
      if (owner?.kind === "legacy") {
        // Release any unsent reservation in the retired local ledger before
        // re-queuing onto the shared SPEECH_BUDGET ledger so new provider calls
        // are always governed by the signed SPEECH_ADMISSION_CONFIG policy.
        // Only a successful read returning absent or refused/cancelled may
        // requeue; errors or incompatible rows keep the legacy job retryable.
        const lookup = await this.readReservation(job);
        if (lookup.state === "unavailable" || lookup.state === "mismatch") {
          return this.get(id);
        }
        if (lookup.state === "found") {
          const existing = lookup.row;
          if (existing.state === "reserved" || existing.state === "dispatched") {
            try {
              await owner.port.resolve(
                this.requestId(job),
                "refused",
                digest({
                  requestId: this.requestId(job),
                  reason: "telegram_switched_to_shared_admission",
                }),
              );
            } catch {
              return this.get(id);
            }
          } else if (
            existing.state !== "refused" &&
            existing.state !== "cancelled"
          ) {
            return this.recover(job);
          }
        }
      }
      job = ownership.resetUnsent(job) ?? this.get(id);
      if (job.state !== "queued") return job;
      if (owner?.kind === "legacy") {
        job = this.advance(job, {
          reservation: {
            keyGeneration: this.config.keyGeneration,
            started: false,
            ...(this.config.sharedAdmission ? { shared: true } : {}),
          },
        });
        if (job.state !== "queued") return job;
      }
    }
    let audio: Awaited<ReturnType<typeof readStudyAudio>>;
    let audioDigest: string;
    try {
      audio = await readStudyAudio(
        await this.files.read(job.actor, job.voice!),
      );
      audioDigest = sha256(audio.audio);
      telegramCheck(
        !job.audioDigest || job.audioDigest === audioDigest,
        "telegram_audio_changed",
        409,
      );
    } catch (error) {
      if (telegramWorkAuthorityLost(error)) throw error;
      return this.downloadFailed(job, error);
    }
    const hadReservation = hasTelegramReservationIntent(job);
    const claimed = ownership.claim({
      ...job,
      audioDigest,
      reservation: {
        keyGeneration: this.config.keyGeneration,
        started: hadReservation,
        ...(this.config.sharedAdmission ? { shared: true } : {}),
      },
    });
    if (!claimed) return this.get(id);
    job = claimed;
    const requestId = this.requestId(job);
    try {
      await this.permit(job);
      if (!ownership.owns(job.dispatchToken)) return this.get(id);
      this.beforeSubmission(job);
      // Persist before calling reserve. A lost reply cannot erase the work
      // needed to observe and release a row that may still commit.
      job = this.advance(job, {
        reservation: { ...job.reservation!, started: true },
      });
      try {
        await this.admission.reserve({
          communityId: this.config.communityId,
          keyGeneration: this.config.keyGeneration,
          channel: "telegram-trial",
          requestId,
          payloadDigest: audioDigest,
          units: 1,
        });
      } catch (error) {
        if (!hadReservation && capacityRefused(error)) {
          const current = this.get(id);
          if (
            current.dispatchToken !== job.dispatchToken ||
            current.retry !== job.retry ||
            current.submissionStarted !== false ||
            (current.state !== "dispatching" && current.state !== "releasing")
          )
            return current;
          // A definitive rejection of the first reserve proves this attempt
          // created no row, even if cancellation started while it was pending.
          return this.advance(
            current,
            {
              state:
                current.state === "releasing"
                  ? (current.releaseTo ?? "cancelled")
                  : "refused",
              reservation: { ...job.reservation!, started: false },
              finishedAt: this.now(),
              failure: current.failure ?? "speech_capacity_unavailable",
            },
            "if-unsent",
          );
        }
        if (!ownership.owns(job.dispatchToken)) return this.get(id);
        if (!(await this.reservationStatus(job)))
          return (
            this.budgetPause(job, {
              state: "uncertain",
              failure: "speech_pending",
            }) ?? this.stopUnsent(job, "refused", "speech_unavailable")
          );
      }
      if (!ownership.owns(job.dispatchToken)) return this.get(id);
      await this.permit(job);
      if (!ownership.owns(job.dispatchToken)) return this.get(id);
      this.beforeSubmission(job);
      const permit = await this.admission.dispatch(requestId);
      if (!ownership.owns(job.dispatchToken)) return this.get(id);
      if (!permit.dispatch) {
        if (
          permit.reservation.state === "cancelled" ||
          permit.reservation.state === "refused"
        )
          return this.advance(
            job,
            {
              state: "refused",
              finishedAt: this.now(),
              failure: "speech_capacity_unavailable",
            },
            "if-unsent",
          );
        if (permit.reservation.state !== "dispatched")
          return this.advance(job, {
            state: "uncertain",
            submissionStarted: undefined,
            failure: "speech_pending",
          });
      }
      await this.permit(job);
      if (
        !ownership.beginSubmission(job.dispatchToken!, () =>
          this.beforeSubmission(job),
        )
      )
        return this.get(id);
    } catch (error) {
      if (!ownership.owns(job.dispatchToken)) return this.get(id);
      const revoked = telegramWorkAuthorityLost(error);
      if (!revoked && !speechDayLimit(error)) logUnnamedError("telegram speech", error);
      return this.stopUnsent(
        job,
        revoked ? "cancelled" : "refused",
        revoked ? cancelFailure(error) : "speech_unavailable",
      );
    }
    // The provider call and accounting have separate error paths. Once this
    // marker is true, no failure can turn the job back into unsent work.
    return this.submit(this.get(id), audio);
  }
}
