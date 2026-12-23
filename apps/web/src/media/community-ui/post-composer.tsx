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
  SONG_ON_HOLD_HEADING,
  SONG_ON_HOLD_TEXT,
  SONG_POSTED_HEADING,
  SONG_POSTED_TEXT,
  SONG_SAVED_HEADING,
  SONG_SAVED_TEXT,
} from "../reference/src/features/posts/song-submission/song-failure.ts";
import { createPostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import { defaultComposerCopy } from "../reference/src/features/posts/post-composer/copy.ts";
import type { PostComposerProps } from "../reference/src/features/posts/post-composer/types.ts";
import { createPhoneLayout } from "../reference/src/features/shell/composing-surface.tsx";

/** A song saved in this browser, as the form's footer needs to know it. */
export type SavedSong =
  /** Never sent for publishing: it can be posted, or started again. */
  | { readonly kind: "unposted"; readonly startAgain: () => void }
  /** The publish request may have arrived and no job is known: it can only be checked. */
  | { readonly kind: "unconfirmed" }
  /** On the chain and not listed yet: it is not posted again. */
  | { readonly kind: "saved"; readonly posted?: true; readonly startAgain: () => void }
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
            Uploading
          </Type>
          <Type
            as="p"
            variant="body"
            class="text-center text-muted-foreground"
            data-upload-files={progress() ? `${progress()!.done}/${progress()!.total}` : undefined}
          >
            <Show when={progress()}>
              {(files) => <>{files().done} of {files().total} files. </>}
            </Show>
            Keep this page open.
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
        saved={props.saved}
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

  return (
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
}

/** The footer: what happened to the last attempt, then what can be done. */
function SongActions(props: {
  phone: boolean;
  saved?: SavedSong;
  issue: string;
  error?: string;
  label: string;
  loading: boolean;
  /** What the form still needs before it can be posted. */
  missing: string[];
  disabled: boolean;
  onPost: () => void;
}) {
  const kind = () => props.saved?.kind;
  const failed = () => Boolean(props.error) && !props.loading;
  // A line that is news, not a fault. Nothing is said while a read is running.
  const note = () => {
    if (props.loading || props.error) return undefined;
    const saved = props.saved;
    if (props.missing.length && !props.issue && (!saved || saved.kind === "unposted"))
      return `To post, add ${new Intl.ListFormat("en-GB").format(props.missing)}.`;
    if (saved?.kind === "unposted") return "Not posted yet.";
    if (saved?.kind === "unconfirmed") return "Couldn’t confirm your song. Your song is saved.";
    if (saved?.kind === "saved")
      return saved.posted
        ? `${SONG_POSTED_HEADING}. ${SONG_POSTED_TEXT}`
        : `${SONG_SAVED_HEADING}. ${SONG_SAVED_TEXT}`;
    if (saved?.kind === "finished") {
      if (saved.published) return `${SONG_POSTED_HEADING}.`;
      if (saved.reason) return saved.reason;
      return saved.held ? `${SONG_ON_HOLD_HEADING}. ${SONG_ON_HOLD_TEXT}` : "Couldn’t publish this song.";
    }
    return undefined;
  };
  const primary = () => {
    if (kind() === "unconfirmed") return "Check again";
    if (kind() === "unposted" && failed()) return "Try again";
    return props.label;
  };
  const startAgain = () => {
    const saved = props.saved;
    return saved && saved.kind !== "unconfirmed" ? saved.startAgain : undefined;
  };
  /** A finished song that did not publish, with a reason that allows another try. */
  const again = () => {
    const saved = props.saved;
    return saved?.kind === "finished" && !saved.published && saved.reason !== null;
  };
  const published = () => props.saved?.kind === "finished" && props.saved.published;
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
        <Show
          when={kind() !== "finished" && kind() !== "saved"}
          fallback={
            <Button
              class={props.phone ? "h-12 w-full" : "min-w-40"}
              disabled={props.loading}
              onClick={() => startAgain()?.()}
              size="lg"
              variant={again() || published() ? "default" : "ghost"}
            >
              {again() ? "Start again" : "Post another song"}
            </Button>
          }
        >
          <Button
            class={props.phone ? "h-12 w-full" : "min-w-40"}
            disabled={props.disabled}
            loading={props.loading}
            onClick={() => props.onPost()}
            size="lg"
          >
            {primary()}
          </Button>
          <Show when={startAgain()}>
            <Button
              class={props.phone ? "h-12 w-full" : undefined}
              disabled={props.loading}
              onClick={() => startAgain()?.()}
              size="lg"
              variant="ghost"
            >
              Start again
            </Button>
          </Show>
        </Show>
      </div>
    </div>
  );
}
