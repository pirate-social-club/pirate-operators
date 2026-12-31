import type { Address } from "viem";
import { megaethReadClient } from "../packages/community/chain.ts";
import { learningResultsV5Abi } from "../packages/protocol/generated/learning-results-v5.ts";
import { check, digest } from "../packages/protocol/index.ts";
import {
  ElevenLabsKaraokeSttAdapter,
  KaraokeTokenRefusal,
  makeElevenLabsKaraokeSocketConnect,
  type KaraokeSttSocketConnect,
} from "../packages/karaoke/elevenlabs-realtime.ts";
import type { ResultStore } from "./learning-transactions.ts";
import {
  speechDayLimit,
} from "./study-speech-admission.ts";
import {
  reserveCommunitySpeech,
  type SpeechAdmissionEnv,
} from "./study-speech-reservation.ts";

export interface KaraokeSpeechEnv extends SpeechAdmissionEnv {
  STUDY_PRIVATE_V5_PROFILE?: string;
  RPC_URL?: string;
}

export interface KaraokeSpeechDispatch {
  requestId: string;
  ordinal: number;
  learnerGeneration: number;
  outcome: "allocating" | "succeeded" | "refused" | "unknown";
  evidence?: Record<string, unknown>;
}

const APPROVAL_READ_MS = 3_000;

/** A take can pause and reconnect long after its socket opened, and each start
 * costs a unit. If the block of the owner's last approval was replaced, the
 * contract says that the community does not have it, and nothing is spent.
 * Only that answer refuses. The song goes on while a start waits, so a chain
 * that fails or is slow must not cost the singer a part of it. */
async function requireApprovedLearning(env: KaraokeSpeechEnv) {
  if (!env.STUDY_PRIVATE_V5_PROFILE || !env.RPC_URL) return;
  const { contract } = JSON.parse(env.STUDY_PRIVATE_V5_PROFILE) as { contract: Address };
  let stop = () => {};
  const approved = await Promise.race([
    megaethReadClient(undefined, env.RPC_URL).readContract({
      address: contract, abi: learningResultsV5Abi, functionName: "isAdmitted",
    }).catch(() => undefined),
    new Promise<undefined>((done) => {
      const timer = setTimeout(done, APPROVAL_READ_MS);
      stop = () => clearTimeout(timer);
    }),
  ]).finally(() => stop());
  check(approved !== false, "private_practice_approval_missing");
}

/** Production relay factory, also usable by focused tests with a simulated
 * provider transport. Each physical provider start is allocated durably before
 * admission I/O; learner socket generation is correlation, never dispatch ID. */
export function admittedKaraokeAdapter(options: {
  env: KaraokeSpeechEnv;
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
  if (options.speechService) {
    const report = (body: object) =>
      options.speechService!.fetch(new Request("https://api.elevenlabs.io/upgrade", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(2_000),
      })).catch(() => undefined);
    const rawStart = adapter.start.bind(adapter);
    adapter.start = async (input) => {
      try { await rawStart(input); } catch (error) {
        if (error instanceof KaraokeTokenRefusal && error.evidence.phase === "upgrade")
          await report({ httpStatus: error.evidence.httpStatus, ...(error.evidence.code ? { code: error.evidence.code } : {}) });
        throw error;
      }
      await report({ ok: true });
    };
  }
  if (!options.admissionRequired) return adapter;
  const start = adapter.start.bind(adapter);
  adapter.start = async (input) => {
    await requireApprovedLearning(options.env);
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
      options.store.get<boolean>(`karaokeSingerProven:${options.ticketId}`) === true,
    ).catch((error: unknown) => {
      // Trying again today cannot succeed, so the relay stops asking.
      const limit = speechDayLimit(error);
      if (limit) input.onTerminalError?.(limit);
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
