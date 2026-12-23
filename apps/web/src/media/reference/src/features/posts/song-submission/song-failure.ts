import type { SongSubmissionView } from "../media-submission/projection.ts";

const AUDIO_MATCHED = "The audio matched an existing recording. Nothing was published.";
const NOT_NOW = "This community can’t publish songs right now. Try again later.";

/**
 * The reason codes that prove a song was not published and will not be, each
 * with what to tell its author. Only a song that ended with one of these can be
 * started again with what was filled in. Any other code, or none, proves
 * nothing, so that song must not be posted a second time from the form. The
 * song's views and the composer runtime both read this table, so that the
 * button and what happens to the form cannot disagree.
 */
const LISTED = new Map<string, string>([
  ["publication_configuration_outdated", "The community’s settings changed. Nothing was published."],
  ["publication_permission_renewed", "Posting was paused. Nothing was published."],
  ["owner_budget_window_not_current", NOT_NOW],
  ["owner_budget_window_overlap", NOT_NOW],
  ["owner_budget_window_superseded", NOT_NOW],
  ["owner_budget_limits_changed", NOT_NOW],
  ["owner_grant_outside_window", NOT_NOW],
  ["recognition_music_match", AUDIO_MATCHED],
  ["reference_audio_identified", AUDIO_MATCHED],
  ["recognition_original_unresolved", "We couldn’t check this song’s audio. Nothing was published."],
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
export const SONG_ON_HOLD_TEXT = "It hasn’t been published.";

/** The server holds this song, for a reason that does not let it be posted again. */
export function songOnHold(view: SongSubmissionView): boolean {
  return view.status === "processing_failed" && view.held === true && songFailureMessage(view) === null;
}

// Not a failure: the song is on the chain and the community's list does not
// carry it yet. It may still become published and is never turned into a
// failed one, so there is nothing to post again.
export const SONG_SAVED_HEADING = "Your song is saved";
export const SONG_SAVED_TEXT = "It doesn’t show here yet. You don’t need to post it again.";
// Where the server says that the publication's receipt is confirmed, the song
// is posted, whatever its job still has to do. The link is all that is added
// later, so the heading is the same before and after.
export const SONG_POSTED_HEADING = "Posted";
export const SONG_POSTED_TEXT = "It’ll show here soon.";
const SAVED_CODE = "publication_outdated_posted";
const POSTED_CODE = "publication_posted";
/** The phases this page knows of a job that has not ended. The controller's
 * list of all phases is built from it, so that a new one is added only here. */
export const RUNNING_PHASES = [
  "catalog_reserve", "admission", "pin_audio", "pin_lyrics", "registration",
  "pin_manifest", "publication", "catalog_confirm", "uncertain",
];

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

/** On the chain and not listed yet, in either words. */
export function songSaved(view: SongSubmissionView): boolean {
  return view.status === "processing" && (view.reasonCode === SAVED_CODE || view.reasonCode === POSTED_CODE);
}

/** A saved song that the server knows is posted. */
export function songPosted(view: SongSubmissionView): boolean {
  return view.status === "processing" && view.reasonCode === POSTED_CODE;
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
