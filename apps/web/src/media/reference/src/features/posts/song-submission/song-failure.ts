import { liveStatusLocale } from "../../../../../../live-status-locale.ts";
import type { LocaleCode, MessageCatalog } from "../../../../../../locale.ts";
import type { SongSubmissionView } from "../media-submission/projection.ts";

const AUDIO_MATCHED = "It matches an existing recording.";
const NOT_NOW = "Posting wasn’t available for this song.";

/**
 * The reason codes that prove a song was not published and will not be, each
 * with what to tell its author. Only a song that ended with one of these can be
 * edited and posted again with what was filled in. Any other code, or none, proves
 * nothing, so that song must not be posted a second time from the form. The
 * song's views and the composer runtime both read this table, so that the
 * button and what happens to the form cannot disagree.
 */
const LISTED = new Map<string, string>([
  ["publication_configuration_outdated", "The community’s settings changed."],
  ["publication_nonce_taken", "Another post went out first."],
  ["publication_permission_renewed", "Posting was paused."],
  ["publication_storage_replaced", "The community’s storage was replaced."],
  ["owner_budget_window_not_current", NOT_NOW],
  ["owner_budget_window_overlap", NOT_NOW],
  ["owner_budget_window_superseded", NOT_NOW],
  ["owner_budget_limits_changed", NOT_NOW],
  ["owner_grant_outside_window", NOT_NOW],
  ["recognition_music_match", AUDIO_MATCHED],
  ["reference_audio_identified", AUDIO_MATCHED],
  ["recognition_original_unresolved", "The audio check didn’t finish."],
]);

/** The sentence for a listed code, or null. */
export function songFailureSentence(code: string | null | undefined): string | null {
  return LISTED.get(code ?? "") ?? null;
}

/** Why a song ended unpublished, or null when no listed code says so. */
export function songFailureMessage(view: SongSubmissionView): string | null {
  if (view.status !== "processing_failed" || view.retryable) return null;
  return songFailureSentence(view.reasonCode);
}

export const SONG_ON_HOLD_HEADING = "This song is on hold";
/** Nothing at the server restarts a held song, so no word about later. */
export const SONG_ON_HOLD_TEXT = "It hasn’t been posted.";
/** What to say of a held song. The community's own limits are refused before anything is sent. */
export function songHoldText(code: string | null | undefined): string {
  return code === "funding_cap_exhausted"
    ? "This community has reached its posting limit. The song hasn’t been posted."
    : SONG_ON_HOLD_TEXT;
}
export function songViewHoldText(view: SongSubmissionView): string {
  return songHoldText(view.status === "processing_failed" ? view.reasonCode : null);
}

/** The server holds this song, for a reason that does not let it be posted again. */
export function songOnHold(view: SongSubmissionView): boolean {
  return view.status === "processing_failed" && view.held === true && songFailureMessage(view) === null;
}

// Not a failure: the song is on the chain and the community's list does not
// carry it yet. It may still become published and is never turned into a
// failed one, so there is nothing to post again.
export const SONG_POSTED_HEADING = "Posted";
export const SONG_POSTED_TEXT = "It doesn’t show here yet.";
export const SONG_FAILED_HEADING = "Couldn’t post this song";
// A song that ended without a listed reason may be on the chain all the same.
export const SONG_UNCONFIRMED_HEADING = "Couldn’t confirm your song";
export const SONG_UNKNOWN_END_TEXT = "It may already be posted.";
// The reply to Post was lost. The same request key and one job for each upload
// make this true.
export const SONG_REPLY_LOST_TEXT = "Trying again won’t post it twice.";
const SAVED_CODE = "publication_outdated_posted";
const POSTED_CODE = "publication_posted";
/** The phases this page knows of a job that has not ended. The controller's
 * list of all phases is built from it, so that a new one is added only here. */
export const RUNNING_PHASES = [
  "catalog_reserve", "admission", "pin_audio", "pin_lyrics", "registration",
  "pin_manifest", "publication", "catalog_confirm", "uncertain",
];

/** What the composer says of an upload that failed for no known reason. */
export const SONG_NOT_UPLOADED = "Couldn’t upload your song.";
export const SONG_NOT_POSTED = "Couldn’t post your song.";
const uploadFailedEn = {
  title: "Couldn’t upload your song",
  kept: "Nothing you added is lost.",
  retry: "Try again",
  edit: "Edit song",
} as const;
type UploadFailedKey = keyof typeof uploadFailedEn;
const uploadFailedAr: MessageCatalog<UploadFailedKey> = {
  title: "تعذّر رفع أغنيتك",
  kept: "لم يُفقد شيء مما أضفته.",
  retry: "أعد المحاولة",
  edit: "تعديل الأغنية",
};
export const uploadFailedCatalog = (locale: LocaleCode = liveStatusLocale()): MessageCatalog<UploadFailedKey> =>
  locale === "ar" ? uploadFailedAr : uploadFailedEn;

/** Why the job's answer says that its song is on the chain and not listed, or
 * null when it does not. The outdated code is looked at first: it has its own
 * words, also where the answer says "posted" with it. Without "posted" that code
 * comes with whatever phase the job was in, most often catalog_confirm, so a
 * phase that has ended overrides it; a phase this page does not know may be an
 * end too, so it does not count. */
export function songSavedReason(job: {
  readonly phase: string;
  readonly errorCode: string | null;
  readonly posted?: true;
}): typeof SAVED_CODE | typeof POSTED_CODE | null {
  if (job.errorCode === SAVED_CODE && (job.posted === true || RUNNING_PHASES.includes(job.phase))) return SAVED_CODE;
  return job.posted === true ? POSTED_CODE : null;
}

export function songSavedOnServer(job: Parameters<typeof songSavedReason>[0]): boolean {
  return songSavedReason(job) !== null;
}

/** On the chain and not listed yet, under either code. */
export function songSaved(view: SongSubmissionView): boolean {
  return view.status === "processing" && (view.reasonCode === SAVED_CODE || view.reasonCode === POSTED_CODE);
}

// The community's permission to post ran out while this song was on its way.
// The server lets it wait, and ends it as failed with
// publication_permission_renewed once the permission is renewed, so nothing
// here may promise that it goes on. The page keeps reading it until then.
export const SONG_PAUSED_HEADING = "Posting is paused";
export const SONG_PAUSED_TEXT = "You may have to post this song again.";

export function songPaused(view: SongSubmissionView): boolean {
  return view.status === "processing" && view.reasonCode === "publication_permission_ended";
}
