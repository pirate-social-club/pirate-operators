import { createHash } from "node:crypto";
import {
  elevenLabsKeyProblem,
  readElevenLabsRefusal,
  type ElevenLabsKeyRefusal,
  type ElevenLabsPermission,
} from "../../packages/speech/elevenlabs-refusal.ts";

export const DEFAULT_ELEVENLABS_VERIFY_URL = "https://api.elevenlabs.io/v1/user";

export type SpeechProbeTransport = (request: Request) => Promise<Response>;

export type SpeechAccessOutcome =
  | { state: "ok"; responseSha256: string }
  | ({ state: "declined" } & ElevenLabsKeyRefusal)
  | { state: "unavailable" };

/** The whole check answers inside the paired browser's 30-second request. */
const CHECK_TIMEOUT_MS = 25_000;

/** One second of 16 kHz mono silence: the smallest real recording to send. */
function silentRecording(): Blob {
  const samples = 16_000;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) =>
    bytes.set(new TextEncoder().encode(value), offset);
  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, samples, true);
  view.setUint32(28, samples * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  return new Blob([bytes], { type: "audio/wav" });
}

function recordingForm(fields: Record<string, string>): FormData {
  const form = new FormData();
  form.append("file", silentRecording(), "answer.wav");
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  return form;
}

/** What Study and Karaoke ask ElevenLabs for, at its smallest. The unused
 * Karaoke token goes first because it costs nothing. */
const PROBES: ReadonlyArray<{
  path: string;
  permission: ElevenLabsPermission;
  body?: () => FormData;
}> = [
  { path: "/v1/single-use-token/realtime_scribe", permission: "speech_to_text" },
  {
    path: "/v1/speech-to-text?enable_logging=true",
    permission: "speech_to_text",
    body: () =>
      recordingForm({
        model_id: "scribe_v2",
        tag_audio_events: "false",
        diarize: "false",
        timestamps_granularity: "none",
      }),
  },
  {
    path: "/v1/forced-alignment",
    permission: "forced_alignment",
    body: () => recordingForm({ text: "hello" }),
  },
];

/** Refusals of the silent recording itself, which prove the key was let in. */
const CONTENT_REFUSALS = new Set([400, 413, 415, 422]);

type ProbeOutcome =
  | { state: "permitted" }
  | ({ state: "declined" } & ElevenLabsKeyRefusal)
  | { state: "unavailable" };

async function refusalOutcome(
  response: Response,
  permission: ElevenLabsPermission,
  keyKnown: boolean,
  signal: AbortSignal,
): Promise<ProbeOutcome> {
  const refusal = await readElevenLabsRefusal(response, signal);
  let reason = elevenLabsKeyProblem(refusal);
  // Once ElevenLabs has accepted the key, an unexplained 401 is about the
  // request the key made, not about the key.
  if (reason === "invalid_key" && keyKnown && !refusal.code)
    reason = "missing_permission";
  if (reason === "missing_permission")
    return { state: "declined", reason, missing: refusal.missing ?? [permission] };
  if (reason) return { state: "declined", reason };
  return CONTENT_REFUSALS.has(refusal.httpStatus)
    ? { state: "permitted" }
    : { state: "unavailable" };
}

/** Whether a key can do everything the community needs. A key that is short
 * only of permissions is asked about all of them, so its owner can fix them in
 * one visit; any other refusal ends the check. */
export async function checkElevenLabsAccess(
  apiKey: string,
  send: SpeechProbeTransport = (request) => fetch(request),
  verifyUrl = DEFAULT_ELEVENLABS_VERIFY_URL,
): Promise<SpeechAccessOutcome> {
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const request = (path: string, init: RequestInit) =>
    send(
      new Request(new URL(path, verifyUrl), {
        ...init,
        headers: { "xi-api-key": apiKey, accept: "application/json" },
        redirect: "error",
        signal,
      }),
    );
  const missing = new Set<ElevenLabsPermission>();
  let responseSha256: string | undefined;
  let keyKnown = false;
  try {
    const user = await request(verifyUrl, { method: "GET" });
    if (user.status === 200) {
      const bytes = new Uint8Array(await user.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > 256 * 1024)
        return { state: "unavailable" };
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return { state: "unavailable" };
      responseSha256 = "0x" + createHash("sha256").update(bytes).digest("hex");
      keyKnown = true;
    } else {
      const outcome = await refusalOutcome(user, "user_read", false, signal);
      if (outcome.state !== "declined") return { state: "unavailable" };
      if (outcome.reason !== "missing_permission") return outcome;
      outcome.missing?.forEach((name) => missing.add(name));
      keyKnown = true;
    }
    for (const probe of PROBES) {
      if (missing.has(probe.permission)) continue;
      const response = await request(probe.path, {
        method: "POST",
        ...(probe.body ? { body: probe.body() } : {}),
      });
      if (response.ok) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      const outcome = await refusalOutcome(response, probe.permission, keyKnown, signal);
      if (outcome.state === "permitted") continue;
      if (outcome.state === "unavailable") throw new Error("unavailable");
      if (outcome.reason !== "missing_permission") return outcome;
      outcome.missing?.forEach((name) => missing.add(name));
    }
  } catch {
    // A permission already known to be missing is worth reporting even when
    // the rest of the check could not finish.
    if (!missing.size) return { state: "unavailable" };
  }
  if (missing.size)
    return { state: "declined", reason: "missing_permission", missing: [...missing] };
  return responseSha256
    ? { state: "ok", responseSha256 }
    : { state: "unavailable" };
}
