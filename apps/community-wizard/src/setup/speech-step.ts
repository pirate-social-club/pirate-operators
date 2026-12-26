// Pure decisions for the community's ElevenLabs key, shared by the Wizard and
// its unit tests: what a failed save shows and does next. A replacement never
// reads as saved because an earlier key is.
import type { ElevenLabsKeyRefusal, ElevenLabsPermission } from "../../../../packages/speech/elevenlabs-refusal.ts";
import type { SaveRefusal } from "./save-refusal.ts";

export type SpeechPageError =
  | "empty"
  | "not-saved"
  | "unreachable"
  /** The saved key could not be checked. */
  | "saved-unchecked"
  /** The reply was lost: the save may or may not have landed. */
  | "unconfirmed"
  /** Live speech calls were refused by ElevenLabs. */
  | "live-refused"
  /** ElevenLabs declined the entered key, or the saved one. */
  | { declined: ElevenLabsKeyRefusal; saved?: boolean }
  | SaveRefusal;

/** The permissions as ElevenLabs' own key page names them. */
const PERMISSIONS: Record<ElevenLabsPermission, string> = {
  speech_to_text: "Speech to Text",
  forced_alignment: "Forced Alignment",
  user_read: "User read",
};
const permissionOrder = Object.keys(PERMISSIONS) as ElevenLabsPermission[];

const MESSAGES = {
  empty: "Enter a key.",
  "not-saved": "Not saved. Enter the key again.",
  unreachable: "Couldn’t reach ElevenLabs. Try again.",
  "saved-unchecked": "Key saved. Couldn’t reach ElevenLabs.",
  unconfirmed: "Couldn’t confirm the key was saved.",
} as const;

const sentenceList = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function declinedMessage({ reason, missing }: ElevenLabsKeyRefusal, saved: boolean): string {
  switch (reason) {
    case "missing_permission": {
      const names = permissionOrder.filter((name) => missing?.includes(name)).map((name) => PERMISSIONS[name]);
      const needs = names.length ? sentenceList(names) : "more permissions";
      return `${saved ? "The saved key" : "That key"} needs ${needs}. Turn ${names.length === 1 ? "it" : "them"} on in ElevenLabs.`;
    }
    case "no_credits":
      return "Your ElevenLabs account is out of credits.";
    case "refused":
      return `ElevenLabs declined ${saved ? "the saved key. Enter a new one." : "that key. Try another."}`;
    default:
      return saved
        ? "ElevenLabs declined the saved key. Enter a new one."
        : "That key didn’t work. Copy it again.";
  }
}

export interface SpeechErrorText {
  message: string;
  /** The entered key is what is wrong, so the field shows it. */
  inField: boolean;
  code?: string;
}

export function speechErrorText(error: SpeechPageError, arabic = false): SpeechErrorText {
  if (typeof error === "string") {
    if (error === "live-refused") {
      return {
        message: arabic
          ? "رُفضت خدمة الكلام. تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، أو استبدل المفتاح."
          : "Speech was refused. Check your credits or limit at ElevenLabs first, or replace the key.",
        inField: false,
      };
    }
    return { message: MESSAGES[error], inField: error === "empty" || error === "not-saved" };
  }
  if ("declined" in error)
    return { message: declinedMessage(error.declined, error.saved === true), inField: true };
  return { message: error.message, inField: false, ...(error.code ? { code: error.code } : {}) };
}

interface SpeechSaveState {
  busy: boolean;
  /** A key is in the field. */
  entered: boolean;
  /** A save this browser sent is not answered. */
  requested: boolean;
  /** What the last save or check reported. */
  error?: SpeechPageError;
}

/** The next press checks the unanswered save. Otherwise it saves the key in
 * the field: a refused new key is never retried as the earlier one. */
export function confirmsSpeechSave({ busy, entered, requested, error }: SpeechSaveState): boolean {
  if (busy || entered || !requested) return false;
  return error === undefined || (typeof error === "object" && "settled" in error && !error.settled);
}

interface SavedSpeechKey {
  state: string;
  observation?: { outcome: string };
  definitiveObservation?: { outcome: string; refusal?: ElevenLabsKeyRefusal };
  refusedAt?: number;
}

/** What the page shows: the last error, the unanswered save, or else what is
 * wrong with the saved key. */
export function speechShownError(
  state: SpeechSaveState & { saved?: SavedSpeechKey | null },
): SpeechPageError | undefined {
  if (state.error) return state.error;
  if (confirmsSpeechSave(state)) return "unconfirmed";
  const { saved } = state;
  if (saved?.state !== "saved") return undefined;
  if ((saved.definitiveObservation ?? saved.observation)?.outcome === "declined")
    return { declined: saved.definitiveObservation?.refusal ?? { reason: "refused" }, saved: true };
  if (saved.refusedAt !== undefined) return "live-refused";
  return saved.observation?.outcome === "unavailable" ? "saved-unchecked" : undefined;
}

/** The saved key was not refused and only its check failed, so the main press
 * checks it again until a new key is entered. */
export function checksSavedSpeechFirst(
  state: SpeechSaveState & { saved?: SavedSpeechKey | null },
): boolean {
  const error = speechShownError(state);
  return (
    !state.entered &&
    !state.requested &&
    state.saved?.state === "saved" &&
    (state.saved.definitiveObservation ?? state.saved.observation)?.outcome !== "declined" &&
    (error === "saved-unchecked" || error === "unreachable")
  );
}

/** A live page opens the key page first for a save this browser sent and the
 * operator has not left. The saved key never answers for it. */
export function opensSpeechFirst(input: {
  live: boolean;
  pending: string | null;
  left: string | null;
}): boolean {
  return input.live && input.pending !== null && input.pending !== input.left;
}
