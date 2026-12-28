import {
  parseDanceCaptureV2,
  type CaptureRequestV2,
} from "../../../../packages/dance/capture-v2.ts";
import { validDanceTarget } from "../../../../packages/dance/production.ts";
import type { AnyDanceQueue, AnyDanceReview, DanceCapture } from "./capture.ts";
import type {
  DanceConsentAcceptance,
  DanceReceipt,
  DanceVerdict,
} from "../../../../packages/dance/contracts.ts";
import {
  createIndexedDanceJournal,
  identicalCommand,
  sameOriginalCommand,
  hasDanceExpiredOutcome,
  type DanceJournal,
  type DanceJournalEntry,
} from "./journal.ts";
import { assertDanceReview } from "./source/dance-review-api.ts";
import { captureTarget } from "./source/ports.ts";
export interface DanceClient {
  prepareCapture?(
    targetKey: string,
    songKey: string,
    offerId: string | null,
    referenceId: string | null,
    consent: DanceConsentAcceptance,
  ): Promise<DanceJournalEntry>;
  prepareSubmission?(
    targetKey: string,
    captureId: string,
    mediaId: string,
    recordingSha256: string,
    options?: { showPubliclyIfPassed?: boolean },
  ): Promise<DanceJournalEntry>;
  dispatchPrepared?(
    entry: DanceJournalEntry,
    signal?: AbortSignal,
  ): Promise<unknown>;
  command?(commandId: string): Promise<DanceJournalEntry | null>;
  acceptedCapture?(): Promise<DanceJournalEntry | null>;
  releaseCompletedCapture?(
    commandId: string,
    captureId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  onAccessLost?(listener: (error: DanceClientError) => void): () => void;
  capture(
    songKey: string,
    offerId: string | null,
    referenceId: string | null,
    consent: DanceConsentAcceptance,
    signal?: AbortSignal,
  ): Promise<DanceCapture>;
  submit(
    captureId: string,
    mediaId: string,
    recordingSha256: string,
    signal?: AbortSignal,
    options?: { showPubliclyIfPassed?: boolean },
  ): Promise<DanceReceipt>;
  get(reviewId: string): Promise<AnyDanceReview>;
  queue(cursor?: string | null): Promise<AnyDanceQueue>;
  decide(
    reviewId: string,
    revision: number,
    verdict: DanceVerdict,
    consentVersion: string,
  ): Promise<DanceReceipt>;
  withdraw(
    reviewId: string,
    revision: number,
    signal?: AbortSignal,
  ): Promise<DanceReceipt>;
  updateVisibility?(
    reviewId: string,
    revision: number,
    showPubliclyIfPassed: boolean,
    signal?: AbortSignal,
    renewalToken?: string,
  ): Promise<DanceReceipt>;
  recover(signal?: AbortSignal): Promise<DanceJournalEntry | null>;
  /** Read-only capabilities used by the original recorder journey. Optional
   * for historical callers; a source mount requires both explicitly. */
  retained?(): Promise<DanceJournalEntry | null>;
  observe?(reviewId: string, signal?: AbortSignal): Promise<AnyDanceReview>;
  acknowledgeRecovery(commandId?: string): Promise<void>;
  /** Lets another dance go first. A command without an answer is sent again
   * in the background, now and when Dance is next opened. */
  putAside?(commandId: string): Promise<void>;
  resetDefiniteCapture(captureId?: string, settled?: true): Promise<void>;
  dispose(): void;
}
export class DanceClientError extends Error {
  readonly code: string;
  readonly unknown: boolean;
  readonly status?: number;
  readonly keptPrivately?: boolean;
  constructor(
    code: string,
    unknown = false,
    status?: number,
    keptPrivately?: boolean,
  ) {
    super(code);
    this.code = code;
    this.unknown = unknown;
    this.status = status;
    if (typeof keptPrivately === "boolean") this.keptPrivately = keptPrivately;
  }
}
export function isDefiniteCaptureRefusal(
  error: unknown,
): error is DanceClientError &
  (
    | { status: 410; code: "dance_capture_expired" }
    | { status: 409; code: "dance_offer_closed" }
  ) {
  return (
    error instanceof DanceClientError &&
    !error.unknown &&
    ((error.status === 410 && error.code === "dance_capture_expired") ||
      (error.status === 409 && error.code === "dance_offer_closed"))
  );
}
/** The server answered no, for a reason that is not about who asks. Nothing of
 * this command happened there. */
export function isDefiniteRefusal(error: unknown): error is DanceClientError {
  return (
    error instanceof DanceClientError &&
    !error.unknown &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    ![401, 403, 408, 425, 429].includes(error.status) &&
    error.code !== "dance_request_failed" &&
    !/account|session/.test(error.code)
  );
}
export function privateAccessLost(e: unknown) {
  return (
    e instanceof DanceClientError &&
    (e.status === 401 || e.status === 403 || e.code === "dance_account_changed")
  );
}
export function createDanceClient(options: {
  communityId: string;
  accountId: string;
  csrf: string;
  fetcher?: typeof fetch;
  isCurrent: () => boolean;
  journal?: DanceJournal;
  captureProfile?: Pick<CaptureRequestV2, "version" | "target"> & {
    publication: { kind: "private" };
  };
}): DanceClient {
  const controller = new AbortController(),
    fetcher = options.fetcher ?? fetch,
    journal = options.journal ?? createIndexedDanceJournal();
  const scope = {
    communityId: options.communityId,
    accountId: options.accountId,
  };
  const captureProfile = options.captureProfile
    ? structuredClone(options.captureProfile)
    : null;
  if (
    captureProfile &&
    (captureProfile.version !== "pirate.dance-capture-request/2" ||
      captureProfile.publication.kind !== "private" ||
      !validDanceTarget(captureProfile.target) ||
      captureProfile.target.communityId !== scope.communityId)
  )
    throw new DanceClientError("dance_capture_profile_invalid");
  function captureBody(
    songKey: string,
    offerId: string | null,
    referenceId: string | null,
    consent: DanceConsentAcceptance,
  ) {
    if (!captureProfile) return { songKey, offerId, referenceId, consent };
    const t = captureProfile.target;
    if (
      songKey !== t.songKey ||
      offerId !== t.offerId ||
      referenceId !== (t.reference?.id ?? null)
    )
      throw new DanceClientError("dance_preparation_target_changed");
    return {
      version: captureProfile.version,
      target: structuredClone(t),
      publication: { kind: "private" },
      consent,
    };
  }
  function submissionBody(
    captureId: string,
    mediaId: string,
    recordingSha256: string,
    submissionOptions?: { showPubliclyIfPassed?: boolean },
  ) {
    current();
    if (captureProfile) {
      if (typeof submissionOptions?.showPubliclyIfPassed !== "boolean")
        throw new DanceClientError(
          "dance_private_recording_not_public",
          false,
          403,
        );
      return {
        captureId,
        mediaId,
        recordingSha256,
        showPubliclyIfPassed: submissionOptions.showPubliclyIfPassed,
        publicationConsent: "pirate.public-video/1",
      };
    }
    return { captureId, mediaId, recordingSha256 };
  }
  let recovery: Promise<DanceJournalEntry | null> | null = null;
  let denial: DanceClientError | null = null;
  const deniedListeners = new Set<(error: DanceClientError) => void>();
  function current() {
    if (denial) throw denial;
    if (controller.signal.aborted || !options.isCurrent())
      throw new DanceClientError("dance_account_changed");
  }
  async function readResponse(response: Response, write = false) {
    current();
    if (response.status === 401 || response.status === 403) {
      const refusal = new DanceClientError(
        "dance_request_denied",
        false,
        response.status,
      );
      denial = refusal;
      for (const listener of [...deniedListeners]) {
        try {
          listener(refusal);
        } catch {
          /* A consumer cannot suppress the denial for other private surfaces. */
        }
      }
      // Permission is already revoked. Decoding may retain a declared policy
      // error code, but neither a stalled body nor a late 200 can restore data.
      try {
        const body = (await response.json()) as { error?: unknown };
        throw new DanceClientError(
          typeof body?.error === "string" ? body.error : refusal.code,
          false,
          response.status,
        );
      } catch (error) {
        throw error instanceof DanceClientError ? error : refusal;
      }
    }
    let v: unknown;
    try {
      v = await response.json();
    } catch {
      current();
      if (!response.ok)
        throw new DanceClientError(
          response.status === 401 || response.status === 403
            ? "dance_request_denied"
            : "dance_request_failed",
          write && response.status >= 500,
          response.status,
        );
      throw new DanceClientError("dance_response_unknown", write);
    }
    current();
    if (!response.ok) {
      const code =
        v &&
        typeof v === "object" &&
        "error" in v &&
        typeof v.error === "string"
          ? v.error
          : "dance_request_failed";
      const keptPrivately =
        v &&
        typeof v === "object" &&
        "keptPrivately" in v &&
        typeof v.keptPrivately === "boolean"
          ? v.keptPrivately
          : undefined;
      throw new DanceClientError(
        code,
        write && response.status >= 500,
        response.status,
        keptPrivately,
      );
    }
    return v;
  }
  async function send(e: DanceJournalEntry, signal?: AbortSignal) {
    current();
    if (
      e.scope.communityId !== scope.communityId ||
      e.scope.accountId !== scope.accountId
    )
      throw new DanceClientError("dance_account_changed");
    if (hasDanceExpiredOutcome(e))
      throw new DanceClientError(e.outcome.code, false, e.outcome.status);
    let response: Response;
    try {
      response = await fetcher("/api/dance/" + e.path, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        signal: signal
          ? AbortSignal.any([controller.signal, signal])
          : controller.signal,
        headers: {
          "x-dance-account": scope.accountId,
          "content-type": "application/json",
          "x-csrf-token": options.csrf,
        },
        body:
          e.requestJson ??
          JSON.stringify({
            ...JSON.parse(e.bodyJson),
            commandId: e.commandId,
          }),
      });
    } catch {
      current();
      throw new DanceClientError("dance_response_unknown", true);
    }
    let value: unknown;
    try {
      value = await readResponse(response, true);
    } catch (error) {
      if (
        isDefiniteCaptureRefusal(error) &&
        ["captures", "reviews"].includes(e.path)
      )
        await journal.rejectExpired(
          e,
          error.status === 409
            ? { status: 409, code: "dance_offer_closed" }
            : { status: 410, code: "dance_capture_expired" },
        );
      // The review page reads the review again, and no other song waits for it.
      else if (
        /^reviews\/[^/]+\/(visibility|withdraw)$/.test(e.path) &&
        isDefiniteRefusal(error)
      )
        await journal.putAside?.(scope, e.commandId);
      throw error;
    }
    if (e.path === "captures" && captureProfile) {
      const capture = parseDanceCaptureV2(value);
      if (capture.publication.kind !== "private")
        throw new DanceClientError("dance_response_unknown", true);
    }
    const receipt = value as {
      commandId?: string;
      consent?: { receiptId?: string };
    };
    if (
      receipt.commandId !== e.commandId &&
      receipt.consent?.receiptId !== e.commandId
    )
      throw new DanceClientError("dance_response_unknown", true);
    await journal.accept(e, JSON.stringify(value));
    current();
    return value;
  }
  async function recover(signal?: AbortSignal) {
    current();
    return (recovery ??= (async () => {
      const active = await journal.active(scope);
      if (active) {
        if (active.targetKey) await dispatchPrepared(active, signal);
        else await send(active, signal);
        return journal.latest(scope);
      }
      return journal.latest(scope);
    })().finally(() => {
      recovery = null;
    }));
  }
  let asideSent: Promise<void> = Promise.resolve(), asideAt = -Infinity;
  /** The same requests as before: the server takes each one once, and refuses
   * one that a later choice has overtaken. */
  function sendAside() {
    asideAt = performance.now();
    asideSent = asideSent.then(async () => {
      for (const entry of (await journal.aside?.(scope)) ?? [])
        await send(entry).catch(() => { /* Unanswered, it waits for the next time. */ });
    }).catch(() => { /* Then the journal could not be read. */ });
  }
  async function mutate<T>(
    subject: string,
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    current();
    const candidate: DanceJournalEntry = {
      version: 1,
      scope,
      commandId: crypto.randomUUID(),
      subject,
      path,
      bodyJson: JSON.stringify(body),
    };
    const retained = await journal.reserve(candidate);
    current();
    if (!identicalCommand(retained, candidate)) {
      throw new DanceClientError(
        "dance_original_command_recovered",
        false,
        409,
      );
    }
    if (retained.receiptJson) return JSON.parse(retained.receiptJson) as T;
    return (await send(retained, signal)) as T;
  }
  async function prepare(
    targetKey: string,
    subject: string,
    path: string,
    body: Record<string, unknown>,
  ) {
    current();
    const commandId = crypto.randomUUID(),
      bodyJson = JSON.stringify(body);
    const candidate: DanceJournalEntry = {
      version: 1,
      scope,
      commandId,
      subject,
      path,
      bodyJson,
      targetKey,
      requestJson: JSON.stringify({ ...body, commandId }),
    };
    const original = await journal.reserve(candidate);
    current();
    if (!identicalCommand(original, candidate))
      throw new DanceClientError("dance_other_original_pending", false, 409);
    return original;
  }
  async function dispatchPrepared(e: DanceJournalEntry, signal?: AbortSignal) {
    current();
    if (!journal.command || !journal.markDispatch)
      throw new DanceClientError("dance_preparation_port_unavailable");
    const original = await journal.command(scope, e.commandId);
    current();
    if (!original || !sameOriginalCommand(original, e))
      throw new DanceClientError("dance_original_command_changed");
    if (hasDanceExpiredOutcome(original))
      throw new DanceClientError(
        original.outcome.code,
        false,
        original.outcome.status,
      );
    if (original.receiptJson) return JSON.parse(original.receiptJson);
    const admitted = await journal.markDispatch(original);
    current();
    if (hasDanceExpiredOutcome(admitted))
      throw new DanceClientError(
        admitted.outcome.code,
        false,
        admitted.outcome.status,
      );
    if (admitted.receiptJson) return JSON.parse(admitted.receiptJson);
    return send(admitted, signal);
  }
  async function get<T>(
    path: string,
    recoverCommands = true,
    signal?: AbortSignal,
  ): Promise<T> {
    if (recoverCommands) {
      const active = await journal.active(scope);
      current();
      if (active?.targetKey)
        throw new DanceClientError("dance_original_command_pending", true, 409);
      await recover(signal);
    }
    current();
    let response: Response;
    try {
      response = await fetcher("/api/dance/" + path, {
        credentials: "same-origin",
        cache: "no-store",
        signal: signal
          ? AbortSignal.any([controller.signal, signal])
          : controller.signal,
        headers: { "x-dance-account": scope.accountId },
      });
    } catch {
      current();
      throw new DanceClientError("dance_read_unavailable");
    }
    return (await readResponse(response)) as T;
  }
  return {
    prepareCapture: (target, songKey, offerId, referenceId, consent) =>
      prepare(
        target,
        "capture",
        "captures",
        captureBody(songKey, offerId, referenceId, consent),
      ),
    prepareSubmission: async (
      target,
      captureId,
      mediaId,
      recordingSha256,
      submissionOptions,
    ) =>
      prepare(
        target,
        "submission:" + captureId,
        "reviews",
        submissionBody(captureId, mediaId, recordingSha256, submissionOptions),
      ),
    dispatchPrepared,
    command: async (id) => {
      current();
      if (!journal.command) throw Error("dance_preparation_port_unavailable");
      const e = await journal.command(scope, id);
      current();
      return e;
    },
    acceptedCapture: async () => {
      current();
      if (!journal.acceptedCapture)
        throw Error("dance_preparation_port_unavailable");
      const e = await journal.acceptedCapture(scope);
      current();
      return e;
    },
    releaseCompletedCapture: async (commandId, captureId, signal) => {
      current();
      if (!journal.acceptedCapture)
        throw Error("dance_preparation_port_unavailable");
      const e = await journal.acceptedCapture(scope);
      current();
      if (!e?.receiptJson || e.commandId !== commandId)
        throw Error("dance_capture_reset_changed");
      const capture = JSON.parse(e.receiptJson) as DanceCapture;
      if (
        capture.captureId !== captureId ||
        capture.learner.accountId !== scope.accountId ||
        capture.communityId !== scope.communityId
      )
        throw Error("dance_capture_reset_changed");
      const review = await get<AnyDanceReview>(
        "reviews/" + encodeURIComponent(captureId),
        false,
        signal,
      );
      current();
      // The server has the dance. Its review goes on without this browser, so
      // it need not hold another dance until a verdict.
      assertDanceReview(review, captureTarget(capture), capture);
      await journal.definiteCaptureReset(scope, { commandId, captureId });
      current();
    },
    onAccessLost: (listener) => {
      deniedListeners.add(listener);
      if (denial) listener(denial);
      return () => deniedListeners.delete(listener);
    },
    capture: (songKey, offerId, referenceId, consent, signal) =>
      mutate(
        "capture",
        "captures",
        captureBody(songKey, offerId, referenceId, consent),
        signal,
      ),
    submit: async (
      captureId,
      mediaId,
      recordingSha256,
      signal,
      submissionOptions,
    ) =>
      mutate(
        "submission:" + captureId,
        "reviews",
        submissionBody(captureId, mediaId, recordingSha256, submissionOptions),
        signal,
      ),
    get: (id) => get("reviews/" + encodeURIComponent(id)),
    queue: (cursor) =>
      get("queue" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")),
    decide: (id, revision, verdict, consentVersion) => {
      current();
      if (captureProfile)
        return Promise.reject(
          new DanceClientError("dance_v2_verdict_unavailable", false, 503),
        );
      return mutate(
        "decision:" + id,
        "reviews/" + encodeURIComponent(id) + "/verdict",
        { revision, verdict, consentVersion },
      );
    },
    withdraw: (id, revision, signal) =>
      mutate(
        "withdraw:" + id,
        "reviews/" + encodeURIComponent(id) + "/withdraw",
        { revision },
        signal,
      ),
    updateVisibility: (id, revision, showPubliclyIfPassed, signal, renewalToken) =>
      mutate(
        `visibility:${id}:${revision}:${showPubliclyIfPassed ? "on" : "off"}${renewalToken ? ":" + renewalToken : ""}`,
        "reviews/" + encodeURIComponent(id) + "/visibility",
        { revision, showPubliclyIfPassed, publicationConsent: "pirate.public-video/1",
          ...(showPubliclyIfPassed && renewalToken && { renewalToken }) },
        signal,
      ),
    recover,
    retained: async () => {
      current();
      // A page that waits for a review reads this every two seconds.
      if (performance.now() - asideAt > 30_000) sendAside();
      const result =
        (await journal.active(scope)) ?? (await journal.latest(scope));
      current();
      return result;
    },
    observe: (id, signal) =>
      get("reviews/" + encodeURIComponent(id), false, signal),
    acknowledgeRecovery: async (commandId) => {
      current();
      await journal.acknowledge(scope, commandId);
    },
    putAside: async (commandId) => {
      current();
      await journal.putAside?.(scope, commandId, true);
      current();
      sendAside();
    },
    resetDefiniteCapture: async (captureId, settled) => {
      current();
      if (captureId)
        await journal.definiteCaptureReset(scope, {
          captureId,
          keepUnrelated: true,
          ...(settled ? { settled } : {}),
        });
      else await journal.definiteCaptureReset(scope);
      current();
    },
    dispose: () => controller.abort(),
  };
}
