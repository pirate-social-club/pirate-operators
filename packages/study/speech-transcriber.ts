// Adapted from pinned api-next study-spoken-audio.ts; see source handoff.
import { SPEECH_UNSENT_HEADER } from "../alignment/speech-proxy.ts";
import {
  readElevenLabsRefusal,
  type ElevenLabsRefusal,
} from "../speech/elevenlabs-refusal.ts";
import { logUnnamedError } from "../community/unnamed-error-log.ts";

export const STUDY_SPEECH_ENDPOINT =
  "https://api.elevenlabs.io/v1/speech-to-text?enable_logging=true";
export const STUDY_SPEECH_OVERLONG_MS = 90_000;
export const MAX_STUDY_SPEECH_RESPONSE_BYTES = 524_288;
export interface StudyTranscript {
  text: string;
  language: string | null;
  languageConfidence?: number | null;
  observedDurationMs?: number;
}
export interface StudySpeechContext {
  lessonId: string;
  attemptId: string;
  lineId: string;
  presentationNumber: number;
  takeNumber: number;
  durationMs: number;
}
export interface StudyTranscriber {
  readonly providerRetention: "stored";
  // Read an already dispatched request. This must never start speech service.
  recover?(
    context: StudySpeechContext,
    audioDigest: string,
  ): Promise<
    | { state: "assessed"; transcript: StudyTranscript }
    | { state: "unavailable"; error: string }
    | null
  >;
  transcribe(
    audio: Uint8Array,
    contentType: string,
    language: string,
    context?: StudySpeechContext,
  ): Promise<StudyTranscript>;
}
export class StudySpeechError extends Error {
  readonly code: string;
  readonly outcome: "known_failed" | "unknown";
  /** What ElevenLabs answered, for operators. Members see only `code`. */
  readonly provider?: ElevenLabsRefusal;
  /** The host's speech service said that nothing reached ElevenLabs. */
  readonly unsent: boolean;
  constructor(
    code: string,
    outcome: "known_failed" | "unknown" = "unknown",
    provider?: ElevenLabsRefusal,
    unsent = false,
  ) {
    super(code);
    this.unsent = unsent;
    this.code = code;
    this.outcome = outcome;
    if (provider) this.provider = provider;
  }
}

/** Says in the host's log why ElevenLabs refused a recording. */
export function reportStudySpeechRefusal(error: unknown): void {
  if (!(error instanceof StudySpeechError) || !error.provider) return;
  console.error(
    JSON.stringify({
      event: "study_speech_refused",
      error: error.code,
      outcome: error.outcome,
      ...error.provider,
    }),
  );
}

/** A refusal is known from its status; its reason is worth a short wait. */
const REFUSAL_DETAIL_MS = 2000;
const KNOWN_REFUSALS = [400, 401, 402, 403, 413, 415, 422, 429];
export interface StudySpeechServiceBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** Transcriber routed through the host's private COMMUNITY_SPEECH_SERVICE
 * socket so ElevenLabs credentials stay inside the encrypted host vault. */
export function makeStudySpeechServiceTranscriber(
  service: StudySpeechServiceBinding,
  timeoutMs = 20000,
): StudyTranscriber {
  return makeStudyTranscriber(
    "host-managed-speech-vault",
    async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete("xi-api-key");
      const response = await service.fetch(input, { ...init, headers });
      // Only this private service may say so. It costs no speech unit.
      if (!response.ok && response.headers.get(SPEECH_UNSENT_HEADER) === "true") {
        await response.body?.cancel().catch(() => {});
        throw new StudySpeechError("speech_unavailable", "known_failed", undefined, true);
      }
      return response;
    },
    timeoutMs,
  );
}

export function makeStudyTranscriber(
  apiKey: string,
  transport: typeof fetch = fetch,
  timeoutMs = 20000,
  endpoint: string = STUDY_SPEECH_ENDPOINT,
): StudyTranscriber {
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(endpoint || STUDY_SPEECH_ENDPOINT);
  } catch {
    throw new StudySpeechError("speech_not_configured", "known_failed");
  }
  if (
    parsedEndpoint.protocol !== "https:" ||
    parsedEndpoint.username ||
    parsedEndpoint.password
  ) {
    throw new StudySpeechError("speech_not_configured", "known_failed");
  }
  const targetEndpoint = parsedEndpoint.href;
  return {
    providerRetention: "stored",
    async transcribe(audio, contentType, language) {
      if (!apiKey || apiKey.trim() !== apiKey)
        throw new StudySpeechError("speech_not_configured", "known_failed");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const cancel = () => {
        void reader?.cancel().catch(() => {});
      };
      controller.signal.addEventListener("abort", cancel, { once: true });
      try {
        const form = new FormData();
        form.append(
          "file",
          new Blob([new Uint8Array(audio)], { type: contentType }),
          "answer",
        );
        form.append("model_id", "scribe_v2");
        form.append("tag_audio_events", "false");
        form.append("diarize", "false");
        form.append("timestamps_granularity", "word");
        if (language !== "und")
          form.append("language_code", language.split("-")[0]);
        const response = await transport(targetEndpoint, {
          method: "POST",
          headers: { "xi-api-key": apiKey },
          body: form,
          signal: controller.signal,
          redirect: "manual",
        });
        if (!response.ok) {
          clearTimeout(timer);
          const provider = await readElevenLabsRefusal(
            response,
            AbortSignal.timeout(Math.min(REFUSAL_DETAIL_MS, timeoutMs)),
          );
          throw new StudySpeechError(
            response.status === 429
              ? "speech_rate_limited"
              : "speech_unavailable",
            KNOWN_REFUSALS.includes(response.status)
              ? "known_failed"
              : "unknown",
            provider,
          );
        }
        if (Number(response.headers.get("content-length")) > MAX_STUDY_SPEECH_RESPONSE_BYTES) {
          await response.body?.cancel().catch(() => {});
          throw new StudySpeechError("speech_invalid_response");
        }
        reader = response.body?.getReader();
        if (!reader) throw new StudySpeechError("speech_invalid_response");
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const next = await reader.read();
          if (controller.signal.aborted)
            throw new StudySpeechError("speech_timeout");
          if (next.done) break;
          size += next.value.byteLength;
          if (size > MAX_STUDY_SPEECH_RESPONSE_BYTES)
            throw new StudySpeechError("speech_invalid_response");
          chunks.push(next.value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const body = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
        if (
          typeof body.text !== "string" ||
          body.text.length > 4096 ||
          (body.language_code != null &&
            (typeof body.language_code !== "string" ||
              body.language_code.length > 35)) ||
          (body.language_probability != null &&
            (typeof body.language_probability !== "number" ||
              !Number.isFinite(body.language_probability) ||
              body.language_probability < 0 ||
              body.language_probability > 1))
        )
          throw new StudySpeechError("speech_invalid_response");
        let durationSec =
          typeof body.audio_duration_secs === "number" &&
          Number.isFinite(body.audio_duration_secs) &&
          body.audio_duration_secs >= 0 &&
          Number.isFinite(body.audio_duration_secs * 1000)
            ? body.audio_duration_secs
            : -1;
        if (durationSec < 0 && Array.isArray(body.words))
          for (const item of body.words) {
            const end = item && typeof item === "object" ? item.end : undefined;
            if (
              typeof end === "number" &&
              Number.isFinite(end) &&
              end >= 0 &&
              Number.isFinite(end * 1000)
            )
              durationSec = Math.max(durationSec, end);
          }
        const observedDurationMs =
          durationSec >= 0 ? Math.round(durationSec * 1000) : undefined;
        return {
          text: body.text,
          language: body.language_code ?? null,
          ...(body.language_probability != null
            ? { languageConfidence: body.language_probability }
            : {}),
          ...(observedDurationMs !== undefined ? { observedDurationMs } : {}),
        };
      } catch (error) {
        if (controller.signal.aborted)
          throw new StudySpeechError("speech_timeout");
        if (error instanceof StudySpeechError) throw error;
        logUnnamedError("speech provider", error);
        throw new StudySpeechError("speech_unavailable");
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", cancel);
        await reader?.cancel().catch(() => {});
        reader?.releaseLock();
      }
    },
  };
}
