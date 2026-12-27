// The song form: one page with everything on it and one Post button (Paper
// ZTS-0). Post uploads and publishes; while it runs the page shows the upload
// and offers Stop. There is no review step.

import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";

import {
  Button,
  FormNote,
  IconButton,
  IconWarningCircle,
  IconX,
  Type,
} from "../../design-system.ts";
import { wordsAttrs } from "../../live-status-locale.ts";
import { PostPage } from "../post-page.tsx";
import { SongStep, type CommunityReleaseUI } from "./song-step.tsx";
import {
  SONG_FAILED_HEADING,
  SONG_NOT_POSTED,
  SONG_NOT_UPLOADED,
  SONG_ON_HOLD_HEADING,
  SONG_POSTED_HEADING,
  SONG_POSTED_TEXT,
  SONG_REPLY_LOST_TEXT,
  SONG_UNCONFIRMED_HEADING,
  SONG_UNKNOWN_END_TEXT,
  uploadFailedCatalog,
} from "../reference/src/features/posts/song-submission/song-failure.ts";
import {
  SONG_PUBLISHING_TEXT,
  UPLOAD_CHECK_PROCESSING_TEXT,
} from "../reference/src/features/posts/song-submission/pending-songs.tsx";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { SongState, SongStateFrame } from "../reference/src/features/posts/song-submission/posted-song.tsx";
import { createPostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import { defaultComposerCopy } from "../reference/src/features/posts/post-composer/copy.ts";
import type { PostComposerProps } from "../reference/src/features/posts/post-composer/types.ts";
import { createPhoneLayout } from "../reference/src/features/shell/composing-surface.tsx";

/** A song saved in this browser, as the form's footer needs to know it. */
export type SavedSong =
  /** Never sent for publishing: it can be posted, or edited. */
  | { readonly kind: "unposted"; /** The last try to post it failed. */ readonly failed: boolean; readonly startAgain: () => void }
  /** The publish request may have arrived and no job is known: the same request is sent again. */
  | { readonly kind: "unconfirmed"; readonly another?: () => void }
  /** On the chain and not listed yet: it is not posted again. */
  | { readonly kind: "saved"; readonly startAgain: () => void }
  /** The job ended and its own screen is not showing. `reason` is the sentence
   * of a listed code; without one the same song is not posted again. */
  | {
      readonly kind: "finished";
      readonly published: boolean;
      /** What to say of a held song, or null when it is not held. */
      readonly held: string | null;
      readonly reason: string | null;
      readonly startAgain: () => void;
    };

export interface CommunitySongComposerProps extends PostComposerProps {
  release: CommunityReleaseUI;
  saved?: SavedSong;
}

export function CommunitySongComposer(props: CommunitySongComposerProps) {
  // Knows the phone layout from the first frame (see createPhoneLayout).
  const phone = createPhoneLayout();
  const controller = createPostComposerController(props, {
    isMobile: phone,
    copy: defaultComposerCopy,
  });
  const flow = () => props.songFlowRuntime;
  const uploading = () => flow()?.uploading === true;
  /** The request to post has left, so nothing can be stopped any more. */
  const publishing = () => uploading() && !flow()?.onStopUpload;
  const progress = () => {
    const raw = flow()?.uploadProgress;
    if (!raw || !Number.isFinite(raw.completedFiles) || !(raw.totalFiles > 0))
      return null;
    const total = Math.max(1, Math.round(raw.totalFiles));
    return {
      total,
      done: Math.max(0, Math.min(total, Math.round(raw.completedFiles))),
    };
  };
  // Title, the full song and both parts. A saved song already has its files.
  const missing = () => {
    const song = controller.song.state,
      saved = flow();
    if (saved?.prepared === true) return false;
    return !song.title?.trim() ||
      (!song.primaryAudioUpload && saved?.audioPrepared !== true) ||
      (!song.instrumentalAudioUpload && saved?.stems?.instrumental !== true) ||
      (!song.vocalAudioUpload && saved?.stems?.vocals !== true);
  };

  // Post waits while a chosen cover or recording is still being read, or what
  // was there before would be posted. Each read clears only its own mark.
  const [coverPreparing, setCoverPreparing] = createSignal(false, {
    ownedWrite: true,
  });
  const [songReading, setSongReading] = createSignal(false, {
    ownedWrite: true,
  });

  const header = () => (
    <header class="grid min-h-14 grid-cols-[2.75rem_1fr_2.75rem] items-center px-1">
      <IconButton
        aria-label="Close composer"
        onClick={() => props.onClose?.()}
        variant="ghost"
      >
        <IconX class="size-5" />
      </IconButton>
      <Type as="h1" class="text-center" variant="h3">
        {controller.copy.steps.song}
      </Type>
    </header>
  );

  const again = (label: "Edit song" | "Post another song", press: () => void) => (
    <Button
      class="w-full"
      disabled={props.submit?.loading === true}
      onClick={press}
      size="lg"
      variant={label === "Edit song" ? "default" : "outline"}
    >
      {label}
    </Button>
  );
  /** What a failed upload says under its heading. A saved song that nobody has
   * tried to post again is still the form. */
  const uploadFailed = createMemo(() => {
    const error = props.submit?.error;
    if (props.saved?.kind !== "unposted" || !props.saved.failed || !error || props.submit?.loading === true || props.release.issue())
      return undefined;
    return error === SONG_NOT_UPLOADED || error === SONG_NOT_POSTED ? uploadFailedCatalog().kept : error;
  });
  /** The page of a failed upload. Its buttons stay the same ones while it is up. */
  const notUploaded = (reason: () => string) => {
    const words = uploadFailedCatalog(), attrs = liveStatusLocaleAttrs(liveStatusLocale());
    return (
      <SongStateFrame
        wholePage
        closeLabel="Close composer"
        onClose={() => props.onClose?.()}
        action={
          <div class="flex flex-col gap-2 md:flex-row-reverse md:gap-3">
            <Button {...attrs} class="w-full md:w-40" disabled={!props.release.authorized() || props.submit?.disabled === true} onClick={() => props.submit?.onSubmit?.()} size="lg">
              {words.retry}
            </Button>
            <Button
              {...attrs}
              class="w-full md:w-40"
              onClick={() => {
                if (props.saved?.kind === "unposted") props.saved.startAgain();
              }}
              size="lg"
              variant="outline"
            >
              {words.edit}
            </Button>
          </div>
        }
      >
        <SongState mark="failed" title={words.title} detail={reason()} />
      </SongStateFrame>
    );
  };
  /** A song that was sent has a screen of its own in place of the form. */
  const settled = () => {
    const saved = props.saved;
    if (!saved || saved.kind === "unposted") return undefined;
    if (saved.kind === "unconfirmed") {
      if (props.submit?.loading === true)
        return { mark: "waiting" as const, title: SONG_PUBLISHING_TEXT, detail: UPLOAD_CHECK_PROCESSING_TEXT };
      return {
        mark: "unknown" as const,
        title: SONG_UNCONFIRMED_HEADING,
        detail: props.release.issue() || props.submit?.error || SONG_REPLY_LOST_TEXT,
        action: (
          <div class="flex flex-col gap-2">
            <Button
              class="w-full"
              disabled={!props.release.authorized() || props.submit?.disabled === true}
              onClick={() => props.submit?.onSubmit?.()}
              size="lg"
            >
              Try again
            </Button>
            {saved.another && again("Post another song", saved.another)}
          </div>
        ),
      };
    }
    const another = again("Post another song", saved.startAgain);
    // The saved copy alone does not say yet whether the list has it.
    if (saved.kind === "finished" && saved.published && props.submit?.loading === true)
      return { mark: "done" as const, title: SONG_POSTED_HEADING, detail: props.titleValue ?? "" };
    if (saved.kind === "saved" || saved.published)
      return { mark: "done" as const, title: SONG_POSTED_HEADING, detail: SONG_POSTED_TEXT, action: another };
    if (saved.reason)
      return {
        mark: "failed" as const, title: SONG_FAILED_HEADING, detail: saved.reason,
        action: again("Edit song", saved.startAgain),
      };
    return saved.held
      ? { mark: "held" as const, title: SONG_ON_HOLD_HEADING, detail: saved.held, action: another }
      : { mark: "unknown" as const, title: SONG_UNCONFIRMED_HEADING, detail: SONG_UNKNOWN_END_TEXT, action: another };
  };

  const content = () => (
    <SongStep
      controller={controller}
      runtime={props.songFlowRuntime}
      release={props.release}
      onCoverPreparing={setCoverPreparing}
      onSongReading={setSongReading}
    />
  );
  /** From Post until the server has the song. */
  const sending = () => (
    <SongStateFrame
      uploading
      closeLabel="Close composer"
      onClose={() => props.onClose?.()}
      action={
        <Show when={flow()?.onStopUpload}>
          <Button class="w-full" onClick={() => flow()?.onStopUpload?.()} size="lg" variant="outline">
            Stop
          </Button>
        </Show>
      }
    >
      <div data-composer-uploading>
        <SongState
          mark="waiting"
          title={publishing() ? SONG_PUBLISHING_TEXT : "Uploading your song"}
          detail={
            publishing()
              ? "You can leave this page."
              : `${progress() ? `${progress()!.done} of ${progress()!.total} files. ` : ""}Keep this page open.`
          }
        />
      </div>
    </SongStateFrame>
  );

  const action = (): JSX.Element => (
    <SongActions
      phone={phone()}
      onCancel={() => props.onClose?.()}
      onEdit={props.saved?.kind === "unposted" ? props.saved.startAgain : undefined}
      issue={props.release.issue()}
      error={props.submit?.error ?? undefined}
      label={props.submit?.label ?? "Post"}
      loading={props.submit?.loading === true}
      disabled={missing() || coverPreparing() || songReading() || !props.release.authorized() || props.submit?.disabled === true}
      onPost={() => props.submit?.onSubmit?.()}
    />
  );

  const form = () => (
    <Show
      when={phone()}
      fallback={
        <PostPage kind="song" footer={action()}>
          <Show when={props.mediaStatus}>{props.mediaStatus!()}</Show>
          {content()}
        </PostPage>
      }
    >
      {/* A phone gets a flat surface: the way out beside the name at the top,
          and the button in a footer, both kept on screen while the form
          scrolls. */}
      <div class="flex min-h-dvh w-full flex-col" data-presentation="flat">
        <div
          class="sticky top-0 z-20 -mx-4 bg-background px-3 pt-[env(safe-area-inset-top)]"
          data-composer-sticky-header
        >
          {header()}
        </div>
        <Show when={props.mediaStatus}>{props.mediaStatus!()}</Show>
        {content()}
        <div
          class="sticky bottom-0 z-20 -mx-4 mt-auto flex flex-col border-t border-border-soft bg-background px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-3"
          data-composer-footer
        >
          {action()}
        </div>
      </div>
    </Show>
  );
  return (
    <Show
      when={!uploading() && settled()}
      fallback={
        <Show when={uploading()} fallback={<Show when={uploadFailed()} fallback={form()}>{notUploaded}</Show>}>
          {sending()}
        </Show>
      }
    >
      {(state) => (
        <SongStateFrame closeLabel="Close composer" onClose={() => props.onClose?.()} action={state().action}>
          <SongState mark={state().mark} title={state().title} detail={state().detail} />
        </SongStateFrame>
      )}
    </Show>
  );
}

/** The footer: what happened to the last attempt, then what can be done. */
function SongActions(props: {
  phone: boolean;
  /** The way out on a computer; a phone has it at the top. */
  onCancel: () => void;
  /** A song saved here and never sent: its files and words are fixed until this. */
  onEdit?: () => void;
  issue: string;
  error?: string;
  label: string;
  loading: boolean;
  disabled: boolean;
  onPost: () => void;
}) {
  const failed = () => Boolean(props.error) && !props.loading;
  return (
    <div class="flex w-full flex-col gap-3 md:items-end">
      <Show when={props.issue}>
        <FormNote tone="warning">{props.issue}</FormNote>
      </Show>
      <Show when={props.error}>
        {(message) => (
          <div class="flex items-center justify-center gap-2" role="alert">
            <IconWarningCircle aria-hidden="true" class="size-4 shrink-0 text-destructive-text" />
            <Type as="p" variant="caption" {...wordsAttrs(message())}>{message()}</Type>
          </div>
        )}
      </Show>
      <div class="flex w-full flex-col gap-2 md:w-auto md:flex-row-reverse md:gap-3">
        <Button
          class={props.phone ? "h-12 w-full" : "min-w-[120px]"}
          disabled={props.disabled}
          loading={props.loading}
          onClick={() => props.onPost()}
          size="lg"
        >
          {props.onEdit && failed() ? "Try again" : props.label}
        </Button>
        <Show when={props.onEdit}>
          <Button
            class={props.phone ? "h-12 w-full" : undefined}
            disabled={props.loading}
            onClick={() => props.onEdit?.()}
            size="lg"
            variant="outline"
          >
            Edit song
          </Button>
        </Show>
        <Show when={!props.phone}>
          <Button disabled={props.loading} onClick={() => props.onCancel()} size="lg" variant="outline">
            Cancel
          </Button>
        </Show>
      </div>
    </div>
  );
}
