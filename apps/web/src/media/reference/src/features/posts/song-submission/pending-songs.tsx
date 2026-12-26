/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";

import {
  Button,
  CommunityAvatar,
  IconMusicNote,
  Spinner,
  Type,
  cn,
} from "../../../../../../design-system.ts";
import { liveStatusLocale, wordsAttrs } from "../../../../../../live-status-locale.ts";
import { postingSummary, postingWords } from "./posting-steps.tsx";
import type { SongSubmissionView } from "../media-submission/projection.ts";
import {
  SONG_FAILED_HEADING,
  SONG_ON_HOLD_HEADING,
  songViewHoldText,
  SONG_PAUSED_HEADING,
  SONG_PAUSED_TEXT,
  SONG_POSTED_HEADING,
  SONG_POSTED_TEXT,
  SONG_UNCONFIRMED_HEADING,
  SONG_UNKNOWN_END_TEXT,
  songFailureMessage,
  songOnHold,
  songPaused,
  songSaved,
} from "./song-failure.ts";
import type { SongSubmissionItem } from "./song-submission-store.tsx";

export interface PendingSongsProps {
  readonly items: readonly SongSubmissionItem[];
  readonly onCheck: (submissionId: string) => void;
  readonly onRetryOriginal?: (submissionId: string) => void;
  readonly onBindOriginal?: (submissionId: string, link: string) => void;
  readonly onDismiss: (submissionId: string) => void;
  /**
   * Opens the song's status on this page. When given, each card gets a
   * separate Status button beside its other controls; the host decides what
   * may open. Left out where the card is itself shown inside a status.
   */
  readonly onOpenStatus?: (submissionId: string) => void;
}

/** The selector a host uses to return focus to a card's Status button. */
export function pendingSongStatusSelector(submissionId: string): string {
  return `[data-pending-song-open-status="${CSS.escape(submissionId)}"]`;
}

/**
 * What a submitted song says until it is public. One plain line: the server's
 * steps are not steps the author takes, and a pause the server clears by itself
 * is not news.
 */
export const SONG_PUBLISHING_TEXT = "Posting your song";

/** Reads of the song's state are going unanswered; they repeat by themselves. */
export const SONG_UNREACHABLE_TEXT = "Can’t reach the server. Still trying.";

export const FEE_WAIT_PROCESSING_TEXT = "Waiting for lower fees.";

export const FUNDS_WAIT_PROCESSING_TEXT = "Waiting for funds to post.";

/** The community was set up minutes ago. Nothing is published before the network
 * confirms it for good, and then the song goes on by itself. */
export const NETWORK_WAIT_PROCESSING_TEXT = "Waiting for the network to confirm this new community.";

/** The permission was renewed and an upload is still unclear; the job goes on. */
export const UPLOAD_CHECK_PROCESSING_TEXT = "Still checking your song.";

/** What a processing song is waiting for, or null when it is not waiting. */
export function songWaitText(view: SongSubmissionView): string | null {
  if (view.status !== "processing") return null;
  const words = liveStatusLocale() === "ar" ? postingWords("ar") : null;
  switch (view.reasonCode) {
    case "publication_fee_exceeds_cap":
      return words ? words.fees : FEE_WAIT_PROCESSING_TEXT;
    case "publication_publisher_balance_low":
      return words ? words.funds : FUNDS_WAIT_PROCESSING_TEXT;
    case "community_registration_confirming":
      return words ? words.notReady : NETWORK_WAIT_PROCESSING_TEXT;
    case "publication_upload_unclear":
      return words ? words.checkingUpload : UPLOAD_CHECK_PROCESSING_TEXT;
    default:
      return null;
  }
}

export function songProcessingStatusText(view: SongSubmissionView): string {
  if ((view.status === "processing" || view.status === "reconciling") && view.steps) {
    const summary = postingSummary({ steps: view.steps, reason: view.reasonCode });
    if (summary) return summary;
  }
  return songWaitText(view) ?? `${postingWords().posting}.`;
}

/** The song is with the server and will be public without the author acting. */
export function songPublishing(view: SongSubmissionView): boolean {
  return view.status === "processing" || view.status === "reconciling";
}

function songTitle(title: string): string {
  return title.trim() === "" ? "Untitled song" : title;
}

/** What to say about a song that is not simply being published. */
function attention(
  view: SongSubmissionView,
): { readonly text: string; readonly tone: "status" | "alert" } | null {
  if (songSaved(view))
    return { text: `${SONG_POSTED_HEADING}. ${SONG_POSTED_TEXT}`, tone: "status" };
  if (songPaused(view))
    return { text: `${SONG_PAUSED_HEADING}. ${SONG_PAUSED_TEXT}`, tone: "status" };
  const failed = songFailureMessage(view);
  switch (view.status) {
    case "manual_review":
      // Never reached here: a held song is reported as failed.
      return {
        text: "This song couldn’t be published.",
        tone: "alert",
      };
    case "action_required":
      return {
        text: "The original song this one is based on has to be named before it can be published.",
        tone: "alert",
      };
    case "processing_failed":
      return {
        text: songOnHold(view)
          ? `${SONG_ON_HOLD_HEADING}. ${songViewHoldText(view)}`
          : failed
            ? `${SONG_FAILED_HEADING}. ${failed}`
            : `${SONG_UNCONFIRMED_HEADING}. ${SONG_UNKNOWN_END_TEXT}`,
        tone: "alert",
      };
    case "blocked":
      return {
        text: "This song was blocked by policy and wasn’t published.",
        tone: "alert",
      };
    case "abandoned":
      return {
        text: "This song submission ended before it was published.",
        tone: "alert",
      };
    default:
      return null;
  }
}

/**
 * The author's own songs that the server has accepted and not yet published,
 * shown at the top of the feed where the song will be.
 */
export function PendingSongs(props: PendingSongsProps): JSX.Element {
  return (
    <For each={props.items.map((item) => item.submissionId)}>
      {(submissionId) => {
        const initial = props.items.find(
          (candidate) => candidate.submissionId === submissionId,
        );
        if (initial === undefined) return null;
        const item = () =>
          props.items.find(
            (candidate) => candidate.submissionId === submissionId,
          ) ?? initial;
        const [originalLink, setOriginalLink] = createSignal(
          initial.originalLink ?? "",
        );
        const postHref = () => {
          const view = item().view;
          return view.status === "published" || view.status === "processing" ? view.postHref ?? null : null;
        };
        const publishing = () =>
          songPublishing(item().view) && !songSaved(item().view) && !songPaused(item().view);
        const running = () => {
          const view = item().view;
          return publishing() && !item().slow && !songWaitText(view) &&
            "steps" in view && view.steps?.some(step => step.state === "current");
        };
        const note = () => attention(item().view);
        const author = () => item().authorHandle ?? "You";
        // The card is named by its title and described by its status, and the
        // Status button says which song it opens and refers to that status.
        const titleId = `pending-song-title-${submissionId}`;
        const statusId = `pending-song-status-${submissionId}`;
        const statusText = () => {
          if (item().view.status === "published") return SONG_POSTED_HEADING;
          if (publishing()) return songProcessingStatusText(item().view);
          return note()?.text ?? null;
        };
        return (
          <article
            aria-busy={running() ? "true" : "false"}
            aria-describedby={statusText() === null ? undefined : statusId}
            aria-labelledby={titleId}
            class="relative flex flex-col gap-3 border-b border-border-soft px-0 py-5 first:pt-0"
            data-pending-song={item().submissionId}
            data-pending-song-status={item().view.status}
          >
            <div class="flex items-center gap-2">
              <CommunityAvatar
                avatarSrc={item().authorAvatarSrc}
                communityId={item().submissionId}
                displayName={author()}
                size="xs"
              />
              <Type as="span" variant="label">
                {author()}
              </Type>
            </div>
            <div class="flex items-center gap-3 rounded-xl border border-border-soft bg-muted/30 p-3">
              <div class="grid size-14 shrink-0 place-items-center rounded-lg bg-secondary">
                <IconMusicNote class="size-7 text-muted-foreground" />
              </div>
              <div class="min-w-0 flex-1">
                <Type class="block truncate" id={titleId} variant="body-strong">
                  <Show when={postHref()} fallback={songTitle(item().title)}>
                    {/* A full page load, as publishing a song has always ended:
                        the post page is server-rendered for its canonical
                        address, which a client-side route change would skip. */}
                    {(href) => (
                      <a class="hover:underline" href={href()} rel="external">
                        {songTitle(item().title)}
                      </a>
                    )}
                  </Show>
                </Type>
                <Show when={item().view.status === "published"}>
                  <Type
                    class="block"
                    id={statusId}
                    role="status"
                    variant="caption"
                  >
                    {SONG_POSTED_HEADING}
                  </Type>
                </Show>
                <Show when={publishing()}>
                  <Type
                    {...wordsAttrs(songProcessingStatusText(item().view))}
                    class="block"
                    id={statusId}
                    role="status"
                    variant="caption"
                  >
                    {songProcessingStatusText(item().view)}
                  </Type>
                </Show>
              </div>
              <Show when={running()}>
                <Spinner class="shrink-0 text-primary" size="sm" decorative />
              </Show>
            </div>
            <Show when={item().slow}>
              <div class="flex flex-wrap items-center gap-2" role="status">
                <Type {...wordsAttrs(postingWords().unreachable)} variant="caption">{postingWords().unreachable}</Type>
                {/* Not a cancel: the server goes on with the song either way. */}
                <Button
                  onClick={() => props.onDismiss(item().submissionId)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  Stop watching here
                </Button>
              </div>
            </Show>
            <Show
              when={
                item().view.status === "action_required" &&
                item().canBindOriginal &&
                props.onBindOriginal
              }
            >
              <form
                aria-label="Name the original song"
                class="grid gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  props.onBindOriginal?.(item().submissionId, originalLink());
                }}
              >
                <label class="grid gap-1 text-sm">
                  Original song link
                  <input
                    class="rounded-lg border border-input bg-background px-3 py-2"
                    value={
                      item().bindingOriginal || item().originalUnconfirmed
                        ? (item().originalLink ?? originalLink())
                        : originalLink()
                    }
                    onInput={(event) =>
                      setOriginalLink(event.currentTarget.value)
                    }
                    disabled={
                      item().bindingOriginal || item().originalUnconfirmed
                    }
                    inputmode="url"
                    required
                    placeholder="Paste the song’s link"
                  />
                </label>
                <Type variant="caption">
                  The server will check that this song can use that original.
                </Type>
                <Button
                  disabled={
                    item().bindingOriginal ||
                    item().originalUnconfirmed ||
                    originalLink().trim() === ""
                  }
                  loading={item().bindingOriginal}
                  type="submit"
                  size="sm"
                >
                  Use this original song
                </Button>
                <Show when={item().originalUnconfirmed}>
                  <Type role="status" variant="caption">
                    This original song request is still unconfirmed. Check it or
                    repeat the same request before choosing another.
                  </Type>
                  <Button
                    disabled={item().bindingOriginal}
                    onClick={() => props.onRetryOriginal?.(item().submissionId)}
                    type="button"
                    size="sm"
                  >
                    Try this original again
                  </Button>
                  <Button
                    disabled={item().bindingOriginal}
                    onClick={() => props.onCheck(item().submissionId)}
                    type="button"
                    size="sm"
                    variant="outline"
                  >
                    Check original song request
                  </Button>
                </Show>
                <Show when={item().originalError}>
                  {(error) => (
                    <Type role="alert" variant="caption">
                      {error()}
                    </Type>
                  )}
                </Show>
              </form>
            </Show>
            <Show when={note()}>
              {(current) => (
                <div
                  class="flex flex-wrap items-center gap-2"
                  role={current().tone}
                >
                  <Type id={statusId} variant="caption">
                    {current().text}
                  </Type>
                  <Show when={item().view.status !== "manual_review"}>
                    <Button
                      onClick={() => props.onDismiss(item().submissionId)}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      Dismiss
                    </Button>
                  </Show>
                </div>
              )}
            </Show>
            {/* Status sits on its own row, after the card's controls and never
                around them, so each control stays a sibling of the others. */}
            <Show when={props.onOpenStatus}>
              {(open) => (
                <div class="flex justify-end">
                  <Button
                    aria-describedby={
                      statusText() === null ? undefined : statusId
                    }
                    aria-label={`Status for ${songTitle(item().title)}`}
                    data-pending-song-open-status={item().submissionId}
                    onClick={() => open()(item().submissionId)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    Status
                  </Button>
                </div>
              )}
            </Show>
          </article>
        );
      }}
    </For>
  );
}
