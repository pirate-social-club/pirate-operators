import type { KaraokeTimedLine } from "../../../../packages/karaoke/manifest-lines.ts";
import type { KaraokeOperatorResult } from "../api-contract.ts";
import {
  learningRequest,
  LearningServiceError,
  ticketRefusedBeforeReservation,
  isLearningAuthorityLoss,
} from "./operator-learning-http.ts";

export interface KaraokeSong {
  lines: KaraokeTimedLine[];
  segments: { segmentId: string; startMs: number; endMs: number }[];
}
export interface OpenKaraokeTake {
  ticketId: string;
  socketUrl: string;
  proof: string;
}
export interface KaraokeRecord {
  consented: boolean;
  consent: unknown;
  /** `confirmed` and `checkedAt` come with a learning-results (V2) record only. */
  publication: { state: string; confirmed?: boolean; checkedAt?: number } | null;
}
export type KaraokeAttemptView =
  | { state: "none" }
  | {
      state: "open";
      ticket: { body: { ticketId: string } };
      socketUrl: string;
      proof: string;
      elapsedMs: number | null;
    }
  | {
      state: "finished";
      result: {
        body: KaraokeOperatorResult & { ticketId: string };
        presentation?: KaraokeOperatorResult["presentation"];
      };
      record: KaraokeRecord;
    };
export interface OperatorKaraokePort {
  playbackUrl(): string | undefined;
  song(): Promise<KaraokeSong>;
  /** `opening` for the read a page opens with, beside its song. */
  attempt(opening?: boolean): Promise<KaraokeAttemptView>;
  ticket(): Promise<OpenKaraokeTake>;
  request<T>(path: string, body: unknown): Promise<T>;
  dispose(): void;
}

export const KARAOKE_START_UNKNOWN_MESSAGE = "karaoke_start_outcome_unknown";

/** Adapted from the c7 session bridge's identity-preserving create/reconnect
 * boundary. Operator tickets, proofs and admission replace central sessions.
 * Socket reconnect is owned by KaraokeOperatorAudioClient and reuses this ticket.
 */
export function createOperatorKaraokePort(options: {
  postId: string;
  account: string;
  csrf: () => string;
  request?: <T>(path: string, body?: unknown) => Promise<T>;
  onAuthorityLoss?: (error: unknown) => void;
}): OperatorKaraokePort {
  const controller = new AbortController();
  let inFlight: Promise<OpenKaraokeTake> | undefined;
  let startUnknown = false;
  let startUnknownUntil = 0;
  let originalStartFailure: unknown;
  let disposed = false;
  const request = async <T>(path: string, body?: unknown, opening?: boolean): Promise<T> => {
    if (disposed) throw new Error("Karaoke was closed.");
    try {
      const result = options.request
        ? await options.request<T>(path, body)
        : await learningRequest<T>(path, {
            account: options.account,
            csrf: options.csrf(),
            body,
            signal: controller.signal,
            opening,
          });
      if (disposed) throw new Error("Karaoke was closed.");
      return result;
    } catch (error) {
      // Notify before any ticket readback/catch can await or translate denial.
      try {
        if (!disposed && isLearningAuthorityLoss(error))
          options.onAuthorityLoss?.(error);
      } finally {
        throw error;
      }
    }
  };
  const attempt = (opening?: boolean) =>
    request<KaraokeAttemptView>(
      `/api/karaoke/attempt?postId=${encodeURIComponent(options.postId)}`,
      undefined,
      opening,
    );
  const opened = (
    view: Extract<KaraokeAttemptView, { state: "open" }>,
  ): OpenKaraokeTake => ({
    ticketId: view.ticket.body.ticketId,
    socketUrl: view.socketUrl,
    proof: view.proof,
  });
  const unknownStart = () =>
    new Error(
      KARAOKE_START_UNKNOWN_MESSAGE,
      { cause: originalStartFailure },
    );
  return {
    playbackUrl: () =>
      `/api/karaoke/posts/${encodeURIComponent(options.postId)}/instrumental`,
    request: (path, body) => request(path, body),
    attempt,
    song: () =>
      request<KaraokeSong>(
        `/api/public/posts/${encodeURIComponent(options.postId)}/karaoke`,
        undefined,
        true,
      ),
    ticket() {
      if (inFlight) return inFlight;
      const run = async () => {
        const previous = await attempt();
        if (previous.state === "open") {
          startUnknown = false;
          startUnknownUntil = 0;
          originalStartFailure = undefined;
          return opened(previous);
        }
        if (startUnknown && Date.now() < startUnknownUntil) throw unknownStart();
        if (startUnknown) {
          startUnknown = false;
          startUnknownUntil = 0;
          originalStartFailure = undefined;
        }
        try {
          const issued = await request<{
            ticket: { body: { ticketId: string } };
            socketUrl: string;
            proof: string;
          }>("/api/karaoke/tickets", { postId: options.postId });
          return {
            ticketId: issued.ticket.body.ticketId,
            socketUrl: issued.socketUrl,
            proof: issued.proof,
          };
        } catch (error) {
          // Require the actual producer's pre-handler refusal, or a transport
          // preflight that never dispatched. Structured409 can follow a wallet
          // reservation commit with lost acknowledgement; status is no proof.
          if (
            error instanceof LearningServiceError &&
            error.evidence?.path === "/api/karaoke/tickets" &&
            error.evidence.method === "POST" &&
            (error.evidence.stage === "before_dispatch" ||
              (error.evidence.stage === "endpoint_refusal" &&
                error.evidence.endpointStatus === error.status &&
                ticketRefusedBeforeReservation(error.status, error.code)))
          )
            throw error;
          startUnknown = true;
          startUnknownUntil = Date.now() + 10_000;
          originalStartFailure ??= error;
          if (disposed || isLearningAuthorityLoss(error)) throw error;
          let recovered: KaraokeAttemptView | null = null;
          try {
            recovered = await attempt();
          } catch (recoveryError) {
            if (isLearningAuthorityLoss(recoveryError)) {
              // Keep the original POST evidence behind the denied readback.
              if (recoveryError instanceof Error && !("cause" in recoveryError))
                Object.assign(recoveryError, { cause: originalStartFailure });
              throw recoveryError;
            }
          }
          if (recovered?.state === "open") {
            startUnknown = false;
            startUnknownUntil = 0;
            originalStartFailure = undefined;
            return opened(recovered);
          }
          throw unknownStart();
        }
      };
      inFlight = run().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    dispose() {
      disposed = true;
      controller.abort();
    },
  };
}
