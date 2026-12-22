import { check, digest } from "../packages/protocol/index.ts";
import {
  ElevenLabsKaraokeSttAdapter,
  KaraokeTokenRefusal,
  makeElevenLabsKaraokeSocketConnect,
  type KaraokeSttSocketConnect,
} from "../packages/karaoke/elevenlabs-realtime.ts";
import type { ResultStore } from "./learning-transactions.ts";
import {
  SPEECH_MEMBER_LIMIT,
  speechMemberLimitReached,
} from "./study-speech-admission.ts";
import {
  reserveCommunitySpeech,
  type SpeechAdmissionEnv,
} from "./study-speech-reservation.ts";

export interface KaraokeSpeechDispatch {
  requestId: string;
  ordinal: number;
  learnerGeneration: number;
  outcome: "allocating" | "succeeded" | "refused" | "unknown";
  evidence?: Record<string, unknown>;
}

/** Production relay factory, also usable by focused tests with a simulated
 * provider transport. Each physical provider start is allocated durably before
 * admission I/O; learner socket generation is correlation, never dispatch ID. */
export function admittedKaraokeAdapter(options: {
  env: SpeechAdmissionEnv;
  store: Pick<ResultStore, "get" | "set" | "transaction">;
  ticketId: string;
  /** The participant's wallet from the issuer-signed ticket. */
  member?: string;
  learnerGeneration: number;
  apiKey?: string;
  speechService?: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
  websocketUrl?: string;
  admissionRequired: boolean;
  connect?: KaraokeSttSocketConnect;
}) {
  const connect =
    options.connect ??
    (options.speechService
      ? makeElevenLabsKaraokeSocketConnect(fetch, {
          tokenFetch: (input, init) => options.speechService!.fetch(input, init),
        })
      : undefined);
  const adapter = new ElevenLabsKaraokeSttAdapter({
    apiKey: options.apiKey ?? "host-managed-speech-vault",
    ...(options.websocketUrl ? { websocketUrl: options.websocketUrl } : {}),
    connect,
  });
  if (!options.admissionRequired) return adapter;
  const start = adapter.start.bind(adapter);
  adapter.start = async (input) => {
    const dispatch = options.store.transaction(() => {
      const key = `karaokeSpeechSequence:${options.ticketId}`;
      const ordinal = (options.store.get<number>(key) ?? 0) + 1;
      check(
        Number.isSafeInteger(ordinal) && ordinal > 0,
        "karaoke_speech_sequence_exhausted",
      );
      options.store.set(key, ordinal);
      const value: KaraokeSpeechDispatch = {
        requestId: `karaoke:${options.ticketId}:stream:${ordinal}`,
        ordinal,
        learnerGeneration: options.learnerGeneration,
        outcome: "allocating",
      };
      options.store.set(`karaokeSpeechDispatch:${value.requestId}`, value);
      return value;
    });
    const reservation = await reserveCommunitySpeech(
      options.env,
      "website-karaoke",
      dispatch.requestId,
      digest({
        ticketId: options.ticketId,
        ordinal: dispatch.ordinal,
        generation: options.learnerGeneration,
      }),
      1,
      options.member,
    ).catch((error: unknown) => {
      // Trying again today cannot succeed, so the relay stops asking.
      if (speechMemberLimitReached(error))
        input.onTerminalError?.(SPEECH_MEMBER_LIMIT);
      throw error;
    });
    const resolve = async (
      outcome: "succeeded" | "refused" | "unknown",
      evidence: Record<string, unknown>,
    ) => {
      // Preserve structured refusal evidence even if the budget acknowledgement
      // is lost. No token, provider body, credential or audio is stored here.
      options.store.set(`karaokeSpeechDispatch:${dispatch.requestId}`, {
        ...dispatch,
        outcome,
        evidence,
      });
      await reservation.resolve(outcome, evidence).catch(() => undefined);
    };
    try {
      await start(input);
    } catch (error) {
      if (error instanceof KaraokeTokenRefusal) {
        const { httpStatus, code, missing } = error.evidence;
        console.error(
          JSON.stringify({
            event: "karaoke_speech_refused",
            httpStatus,
            code,
            missing,
          }),
        );
        await resolve("refused", {
          ...error.evidence,
          requestId: dispatch.requestId,
        });
      } else {
        await resolve("unknown", {
          schema: "pirate.karaoke-stream-start/1",
          requestId: dispatch.requestId,
          outcome: "uncertain",
        });
      }
      throw error;
    }
    await resolve("succeeded", {
      schema: "pirate.karaoke-stream-start/1",
      requestId: dispatch.requestId,
      outcome: "started",
    });
  };
  return adapter;
}
