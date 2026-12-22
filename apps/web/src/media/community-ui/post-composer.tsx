// The song form: one page with everything on it and one Post button (Paper
// ZTS-0). Post uploads and publishes; while it runs the page shows the upload
// and offers Stop. There is no review step.

import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";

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
import { createPostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import { defaultComposerCopy } from "../reference/src/features/posts/post-composer/copy.ts";
import type { PostComposerProps } from "../reference/src/features/posts/post-composer/types.ts";
import { createPhoneLayout } from "../reference/src/features/shell/composing-surface.tsx";

export interface CommunitySongComposerProps extends PostComposerProps {
  release: CommunityReleaseUI;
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
  const complete = () => {
    const song = controller.song.state,
      saved = flow();
    return (
      saved?.prepared === true ||
      ((Boolean(song.primaryAudioUpload) || saved?.audioPrepared === true) &&
        (Boolean(song.instrumentalAudioUpload) || saved?.stems?.instrumental === true) &&
        (Boolean(song.vocalAudioUpload) || saved?.stems?.vocals === true) &&
        Boolean(song.title?.trim()))
    );
  };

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
      <div class="flex w-full flex-col gap-3 md:flex-row md:items-center md:justify-end">
        <Show when={props.release.issue()}>
          {(issue) => <FormNote tone="warning">{issue()}</FormNote>}
        </Show>
        <Show when={props.submit?.error}>
          {(message) => (
            <div class="flex items-center justify-center gap-2" role="alert">
              <IconWarningCircle aria-hidden="true" class="size-4 shrink-0 text-destructive-text" />
              <Type as="p" variant="caption">{message()}</Type>
            </div>
          )}
        </Show>
        <Button
          class={phone() ? "h-12 w-full" : "min-w-40"}
          disabled={!complete() || !props.release.authorized() || props.submit?.disabled === true}
          loading={props.submit?.loading === true}
          onClick={() => props.submit?.onSubmit?.()}
          size="lg"
        >
          {props.submit?.label ?? "Post"}
        </Button>
      </div>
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
