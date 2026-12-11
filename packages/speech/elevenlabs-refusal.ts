/** Why ElevenLabs refused a request, reduced to a closed set of facts.
 *
 * An ElevenLabs error body can echo the account, the key's name or the request,
 * so nothing from it leaves this module except values spelled out below. Any
 * other code, message or shape is dropped and only the HTTP status is kept. */

/** The key permissions Study and Karaoke use, as ElevenLabs names them. */
export const ELEVENLABS_PERMISSIONS = [
  "user_read",
  "speech_to_text",
  "forced_alignment",
] as const;
export type ElevenLabsPermission = (typeof ELEVENLABS_PERMISSIONS)[number];

const CODES = [
  "invalid_api_key",
  "missing_api_key",
  "missing_permissions",
  "insufficient_permissions",
  "quota_exceeded",
  "insufficient_credits",
  "payment_required",
  "detected_unusual_activity",
  "rate_limit_exceeded",
  "too_many_concurrent_requests",
  "concurrent_limit_exceeded",
  "system_busy",
  "invalid_content",
  "invalid_audio",
  "audio_too_short",
  "audio_too_long",
  "file_too_large",
  "unsupported_language",
] as const;
/** ElevenLabs has no code for `no_speech`; it is recognised by its shape. */
export type ElevenLabsCode = (typeof CODES)[number] | "no_speech";

export interface ElevenLabsRefusal {
  httpStatus: number;
  /** Present only when ElevenLabs gave a reason this module knows. */
  code?: ElevenLabsCode;
  /** Permissions ElevenLabs named as missing. */
  missing?: ElevenLabsPermission[];
}

/** What the person who owns the key has to fix. */
export type ElevenLabsKeyProblem =
  | "invalid_key"
  | "missing_permission"
  | "no_credits"
  | "refused";

/** Why a key was declined. `missing` is present only for `missing_permission`. */
export interface ElevenLabsKeyRefusal {
  reason: ElevenLabsKeyProblem;
  missing?: ElevenLabsPermission[];
}

const MAX_ERROR_BYTES = 16 * 1024;
const known = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

async function boundedText(response: Response, signal?: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  // Cancelling ends a read that is still waiting.
  const stop = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_ERROR_BYTES) return "";
      chunks.push(next.value);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** `[{loc: ["body", "file"], msg: "… no speech …"}]`: how ElevenLabs refuses a
 * recording in which nobody speaks. */
function saysNoSpeech([problem]: readonly unknown[]): boolean {
  const { loc, msg } = (problem ?? {}) as { loc?: unknown; msg?: unknown };
  return (
    Array.isArray(loc) &&
    loc.length === 2 &&
    loc[0] === "body" &&
    loc[1] === "file" &&
    typeof msg === "string" &&
    /\bno speech\b/i.test(msg)
  );
}

/** Reads a refused response. It never throws: an unreadable body, or one still
 * arriving at `signal`, leaves only the status. The response body is consumed. */
export async function readElevenLabsRefusal(
  response: Response,
  signal?: AbortSignal,
): Promise<ElevenLabsRefusal> {
  const refusal: ElevenLabsRefusal = { httpStatus: response.status };
  let detail: unknown;
  try {
    detail = (JSON.parse(await boundedText(response, signal)) as { detail?: unknown } | null)?.detail;
  } catch {
    return refusal;
  }
  if (Array.isArray(detail)) {
    if (saysNoSpeech(detail)) refusal.code = "no_speech";
    return refusal;
  }
  const { status, code, message } =
    detail && typeof detail === "object"
      ? (detail as { status?: unknown; code?: unknown; message?: unknown })
      : { status: detail, code: undefined, message: undefined };
  const found = [code, status].find((value) => known(CODES, value));
  if (known(CODES, found)) refusal.code = found;
  if (typeof message === "string") {
    const words = new Set(message.split(/[^a-z_]+/));
    const missing = ELEVENLABS_PERMISSIONS.filter((name) => words.has(name));
    if (missing.length) refusal.missing = missing;
  }
  return refusal;
}

/** Whether a refusal is about the key or its account, as opposed to the request
 * or the service. Undefined means the key was not what was refused. */
export function elevenLabsKeyProblem(
  refusal: ElevenLabsRefusal,
): ElevenLabsKeyProblem | undefined {
  switch (refusal.code) {
    case "invalid_api_key":
    case "missing_api_key":
      return "invalid_key";
    case "missing_permissions":
    case "insufficient_permissions":
      return "missing_permission";
    case "quota_exceeded":
    case "insufficient_credits":
    case "payment_required":
      return "no_credits";
    case "detected_unusual_activity":
      return "refused";
    case undefined:
      break;
    default:
      return undefined;
  }
  if (refusal.httpStatus === 402) return "no_credits";
  if (refusal.httpStatus === 401) return "invalid_key";
  if (refusal.httpStatus === 403) return "missing_permission";
  return undefined;
}

/** Whether ElevenLabs read the recording and refused what is in it. It says
 * so only by name: a bare 400 or 422 can also mean the request was refused
 * before the key was looked at. */
export function elevenLabsRecordingRefused(refusal: ElevenLabsRefusal): boolean {
  switch (refusal.code) {
    case "invalid_content":
    case "invalid_audio":
    case "audio_too_short":
      return refusal.httpStatus === 400 || refusal.httpStatus === 422;
    case "no_speech":
      return refusal.httpStatus === 422;
    default:
      return false;
  }
}
