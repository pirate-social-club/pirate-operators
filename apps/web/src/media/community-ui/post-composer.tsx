// The song form: one page with everything on it and one Post button (Paper
// ZTS-0). Post uploads and publishes; while it runs the page shows the upload
// and offers Stop. There is no review step.

import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";

import {
  Button,
  Card,
  CardFooter,
  FormNote,
  IconButton,
  IconWarningCircle,
  IconX,
  Spinner,
  Type,
} from "../../design-system.ts";
import { SongStep, type CommunityReleaseUI } from "./song-step.tsx";
import {
  SONG_FAILED_HEADING,
  SONG_ON_HOLD_HEADING,
  SONG_ON_HOLD_TEXT,
  SONG_POSTED_HEADING,
  SONG_POSTED_TEXT,
  SONG_REPLY_LOST_TEXT,
  SONG_UNCONFIRMED_HEADING,
  SONG_UNKNOWN_END_TEXT,
} from "../reference/src/features/posts/song-submission/song-failure.ts";
import {
  SONG_PUBLISHING_TEXT,
  UPLOAD_CHECK_PROCESSING_TEXT,
} from "../reference/src/features/posts/song-submission/pending-songs.tsx";
import { SongState, SongStateFrame } from "../reference/src/features/posts/song-submission/posted-song.tsx";
import { createPostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import { defaultComposerCopy } from "../reference/src/features/posts/post-composer/copy.ts";
import type { PostComposerProps } from "../reference/src/features/posts/post-composer/types.ts";
import { createPhoneLayout } from "../reference/src/features/shell/composing-surface.tsx";

/** A song saved in this browser, as the form's footer needs to know it. */
export type SavedSong =
  /** Never sent for publishing: it can be posted, or edited. */
  | { readonly kind: "unposted"; readonly startAgain: () => void }
  /** The publish request may have arrived and no job is known: the same request is sent again. */
  | { readonly kind: "unconfirmed" }
  /** On the chain and not listed yet: it is not posted again. */
  | { readonly kind: "saved"; readonly startAgain: () => void }
  /** The job ended and its own screen is not showing. `reason` is the sentence
   * of a listed code; without one the same song is not posted again. */
  | {
      readonly kind: "finished";
      readonly published: boolean;
      readonly held: boolean;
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
    if (saved?.prepared === true) return [];
    return [
      !song.title?.trim() && "a title",
      !song.primaryAudioUpload && saved?.audioPrepared !== true && "the full song",
      !song.instrumentalAudioUpload && saved?.stems?.instrumental !== true && "the instrumental",
      !song.vocalAudioUpload && saved?.stems?.vocals !== true && "the vocals",
    ].filter((part) => part !== false);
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
    <header
      class={
        phone()
          ? "grid min-h-14 grid-cols-[2.75rem_1fr_2.75rem] items-center px-1"
          : "-ms-2 flex items-center gap-2 px-8 pt-6"
      }
    >
      <IconButton
        aria-label="Close composer"
        onClick={() => props.onClose?.()}
        variant="ghost"
      >
        <IconX class="size-5" />
      </IconButton>
      <Type
        as="h1"
        class={phone() ? "text-center" : undefined}
        variant={phone() ? "h3" : "h2"}
      >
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
          <Button
            class="w-full"
            disabled={!props.release.authorized() || props.submit?.disabled === true}
            onClick={() => props.submit?.onSubmit?.()}
            size="lg"
          >
            Try again
          </Button>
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
      ? { mark: "held" as const, title: SONG_ON_HOLD_HEADING, detail: SONG_ON_HOLD_TEXT, action: another }
      : { mark: "unknown" as const, title: SONG_UNCONFIRMED_HEADING, detail: SONG_UNKNOWN_END_TEXT, action: another };
  };

  const content = () => (
    <Show
      when={uploading()}
      fallback={
        <SongStep
          controller={controller}
          runtime={props.songFlowRuntime}
          release={props.release}
          onCoverPreparing={setCoverPreparing}
          onSongReading={setSongReading}
        />
      }
    >
      <div
        aria-busy="true"
        aria-live="polite"
        class="flex min-h-80 flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
        data-composer-uploading
        role="status"
      >
        <Spinner class="size-14 text-primary" decorative size="lg" />
        <div class="flex flex-col items-center gap-1">
          <Type as="h2" variant="h3" class="text-center">
            {publishing() ? SONG_PUBLISHING_TEXT : "Uploading your song"}
          </Type>
          <Type
            as="p"
            variant="body"
            class="text-center text-muted-foreground"
            data-upload-files={progress() ? `${progress()!.done}/${progress()!.total}` : undefined}
          >
            <Show when={!publishing()} fallback="You can leave this page.">
              <Show when={progress()}>
                {(files) => <>{files().done} of {files().total} files. </>}
              </Show>
              Keep this page open.
            </Show>
          </Type>
        </div>
      </div>
    </Show>
  );

  const action = (): JSX.Element => (
    <Show
      when={!uploading()}
      fallback={
        <Show when={flow()?.onStopUpload}>
          <Button
            class={phone() ? "h-12 w-full" : "min-w-40"}
            onClick={() => flow()?.onStopUpload?.()}
            size="lg"
            variant="outline"
          >
            Stop
          </Button>
        </Show>
      }
    >
      <SongActions
        phone={phone()}
        onEdit={props.saved?.kind === "unposted" ? props.saved.startAgain : undefined}
        issue={props.release.issue()}
        error={props.submit?.error ?? undefined}
        label={props.submit?.label ?? "Post"}
        loading={props.submit?.loading === true}
        missing={missing()}
        disabled={missing().length > 0 || coverPreparing() || songReading() || !props.release.authorized() || props.submit?.disabled === true}
        onPost={() => props.submit?.onSubmit?.()}
      />
    </Show>
  );

  const form = () => (
    <Show
      when={phone()}
      fallback={
        <Card class="w-full overflow-hidden">
          {header()}
          <Show when={props.mediaStatus}>{props.mediaStatus!()}</Show>
          {content()}
          <CardFooter class="justify-end gap-3 border-t border-border-soft px-8 py-5">
            {action()}
          </CardFooter>
        </Card>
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
    <Show when={!uploading() && settled()} fallback={form()}>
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
  /** A song saved here and never sent: its files and words are fixed until this. */
  onEdit?: () => void;
  issue: string;
  error?: string;
  label: string;
  loading: boolean;
  /** What the form still needs before it can be posted. */
  missing: string[];
  disabled: boolean;
  onPost: () => void;
}) {
  const failed = () => Boolean(props.error) && !props.loading;
  const note = () =>
    props.loading || props.error || props.issue || !props.missing.length
      ? undefined
      : `To post, add ${new Intl.ListFormat("en-GB").format(props.missing)}.`;
  return (
    <div class="flex w-full flex-col gap-3 md:items-end">
      <Show when={props.issue}>
        <FormNote tone="warning">{props.issue}</FormNote>
      </Show>
      <Show when={props.error}>
        {(message) => (
          <div class="flex items-center justify-center gap-2" role="alert">
            <IconWarningCircle aria-hidden="true" class="size-4 shrink-0 text-destructive-text" />
            <Type as="p" variant="caption">{message()}</Type>
          </div>
        )}
      </Show>
      <Show when={note()}>
        {(line) => (
          <Type as="p" role="status" variant="caption" class="text-center text-muted-foreground">
            {line()}
          </Type>
        )}
      </Show>
      <div class="flex w-full flex-col gap-2 md:w-auto md:flex-row-reverse md:gap-3">
        <Button
          class={props.phone ? "h-12 w-full" : "min-w-40"}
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
      </div>
    </div>
  );
}
