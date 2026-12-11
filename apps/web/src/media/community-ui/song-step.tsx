// Song step: the audio first (its card shows the cover), then the cover, the
// title and optional lyrics, one full-width field per row. Next uploads the
// audio and opens Review; there is no release-settings step.
// Primary audio, Instrumental and Vocals are required; the title is prefilled
// from ID3 or the filename and stays editable.

import { createSignal, onCleanup, Show } from "solid-js";

import {
  CardContent,
  IconButton,
  IconMusicNote,
  IconPlus,
  IconUploadSimple,
  IconX,
  Input,
  Textarea,
  Type,
} from "../../design-system.ts";
import { cn } from "../../design-system.ts";
import {
  COMMUNITY_LYRICS_LIMIT as PUBLIC_SONG_LYRICS_MAX_CHARACTERS,
  mp3Issue as publicSongAudioIssue,
} from "../community-song-validation.ts";
import { acceptsCover } from "../community-contracts.ts";
import { readSongFile } from "../community-song-cover.ts";
import { CoverField } from "./cover-field.tsx";
import { PostComposerAttachmentCard } from "../reference/src/features/posts/post-composer/attachment-card.tsx";
import { FieldLabel } from "../reference/src/features/posts/post-composer/fields.tsx";
import { createObjectUrl } from "../reference/src/features/posts/post-composer/media-hooks.ts";
import type { PostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import type { SongFlowRuntime } from "../reference/src/features/posts/post-composer/types.ts";

export function SongStep(props: {
  controller: PostComposerController;
  runtime?: SongFlowRuntime;
  release?: import("./release-steps.tsx").CommunityReleaseUI;
}) {
  const controller = props.controller;
  const song = () => controller.song.state;
  const coverPreview = createObjectUrl(() => song().coverUpload);
  const [dragging, setDragging] = createSignal(false);
  const [readingFile, setReadingFile] = createSignal(false);
  const [fileError, setFileError] = createSignal<string | null>(null);
  const audioLocked = () => props.runtime?.retained === true;
  const coverLocked = () =>
    props.runtime?.locked === true || props.runtime?.prepared === true;
  let dragCounter = 0;
  let audioInput: HTMLInputElement | undefined;

  const attachment = () => {
    const upload = song().primaryAudioUpload;
    const label = upload?.name ?? song().primaryAudioLabel;
    return label?.trim()
      ? ({ kind: "song", label, artworkUrl: coverPreview() } as const)
      : null;
  };

  let fileSelection = 0;
  let live = true;
  onCleanup(() => {
    live = false;
    fileSelection++;
  });
  async function selectFile(file: File | undefined) {
    if (!live || !file || audioLocked()) return;
    const selection = ++fileSelection;
    const issue = publicSongAudioIssue(file);
    if (issue !== null) {
      setFileError(issue);
      return;
    }
    setFileError(null);
    setReadingFile(true);
    try {
      const tags = await readSongFile(file);
      if (selection !== fileSelection || audioLocked()) return;
      controller.song.update((current) => ({
        ...current,
        primaryAudioUpload: file,
        primaryAudioLabel: file.name,
        title: current.title?.trim() || tags.title,
        // The author's own cover outlives a change of recording.
        ...(current.coverSource === "upload" && current.coverUpload
          ? {}
          : {
              coverUpload: tags.cover,
              coverLabel: tags.cover?.name,
              coverSource: tags.cover ? ("embedded" as const) : undefined,
            }),
        lyricsEditorState: "hidden",
      }));
    } catch {
      if (live && selection === fileSelection)
        setFileError("The audio file could not be read. Choose it again.");
    } finally {
      if (selection === fileSelection) setReadingFile(false);
    }
  }

  const drop = (event: DragEvent) => {
    event.preventDefault();
    dragCounter = 0;
    setDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void selectFile(file);
  };

  const removeAudio = () => {
    controller.song.update((state) => ({
      ...state,
      primaryAudioUpload: null,
      primaryAudioLabel: undefined,
      ...(state.coverSource === "embedded"
        ? { coverUpload: null, coverLabel: undefined, coverSource: undefined }
        : {}),
    }));
  };

  return (
    <CardContent
      class={cn(
        "relative space-y-6 p-8",
        controller.isMobile() && "px-0 pb-4 pt-1",
        dragging() && "overflow-hidden",
      )}
      onDragEnter={(event) => {
        event.preventDefault();
        dragCounter += 1;
        setDragging(true);
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        dragCounter -= 1;
        if (dragCounter <= 0) setDragging(false);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={drop}
    >
      <Show when={dragging()}>
        <div class="absolute inset-0 z-10 grid place-items-center rounded-[var(--radius-lg)] border-2 border-dashed border-primary bg-primary-subtle/80">
          <div class="flex flex-col items-center gap-3">
            <IconUploadSimple class="size-10 text-primary" />
            <Type as="p" variant="body-strong" class="text-primary">
              Drop a song to attach it
            </Type>
          </div>
        </div>
      </Show>

      <section class="space-y-3">
        <FieldLabel label="Audio" required />
        <Show
          when={attachment()}
          fallback={
            <Show
              when={audioLocked()}
              fallback={
                <button
                  class="grid w-full cursor-pointer place-items-center gap-3 rounded-[var(--radius-lg)] border-2 border-dashed border-border-soft bg-muted/20 px-4 py-10 text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => audioInput?.click()}
                  type="button"
                >
                  <IconMusicNote class="size-8" />
                  <Type as="span" variant="body-strong">
                    Add audio
                  </Type>
                </button>
              }
            >
              <Type as="p" variant="caption" class="text-muted-foreground">
                {props.runtime?.audioPrepared
                  ? "Audio is retained by the server; the browser file is unavailable."
                  : "The browser audio file is unavailable. Cancel this submission to start again."}
              </Type>
            </Show>
          }
        >
          <PostComposerAttachmentCard
            attachment={attachment()!}
            onChange={() => undefined}
            onRemove={removeAudio}
            onReplace={() => audioInput?.click()}
          />
        </Show>
        <Show when={fileError()}>
          <Type as="p" variant="caption" class="text-destructive-text">
            {fileError()}
          </Type>
        </Show>
      </section>

      <section class="grid grid-cols-2 gap-3">
        <StemSlot
          file={song().instrumentalAudioUpload ?? null}
          id="song-stem-instrumental"
          label="Instrumental"
          attached={props.runtime?.stems?.instrumental === true}
          locked={
            props.runtime?.locked === true ||
            props.runtime?.stems?.instrumental === true ||
            props.runtime?.pendingStems?.instrumental === true
          }
          onChange={(file) =>
            controller.song.update((current) => ({
              ...current,
              instrumentalAudioUpload: file,
              instrumentalAudioLabel: file?.name,
            }))
          }
          onReject={setFileError}
        />
        <StemSlot
          file={song().vocalAudioUpload ?? null}
          id="song-stem-vocals"
          label="Vocals"
          attached={props.runtime?.stems?.vocals === true}
          locked={
            props.runtime?.locked === true ||
            props.runtime?.stems?.vocals === true ||
            props.runtime?.pendingStems?.vocals === true
          }
          onChange={(file) =>
            controller.song.update((current) => ({
              ...current,
              vocalAudioUpload: file,
              vocalAudioLabel: file?.name,
            }))
          }
          onReject={setFileError}
        />
      </section>

      <Show when={acceptsCover(props.release?.policy() ?? "")}>
        <CoverField
          embedded={song().coverSource === "embedded"}
          file={song().coverUpload ?? null}
          locked={coverLocked()}
          onChange={(file) =>
            controller.song.update((current) => ({
              ...current,
              coverUpload: file,
              coverLabel: file?.name,
              coverSource: file ? "upload" : undefined,
            }))
          }
        />
      </Show>

      <section>
        <FieldLabel htmlFor="song-track-title" label="Song title" required />
        <Input
          id="song-track-title"
          disabled={audioLocked() || readingFile()}
          maxlength={200}
          onChange={(event) =>
            controller.song.update((current) => ({
              ...current,
              title: event.currentTarget.value,
            }))
          }
          placeholder="Song title"
          value={song().title ?? ""}
        />
      </section>

      <section>
        <FieldLabel htmlFor="song-lyrics" label="Lyrics" />
        <Textarea
          id="song-lyrics"
          class="min-h-32 resize-y"
          disabled={audioLocked()}
          maxlength={PUBLIC_SONG_LYRICS_MAX_CHARACTERS}
          onChange={(event) =>
            controller.fields.onLyricsValueChange?.(event.currentTarget.value)
          }
          value={controller.fields.lyricsValue}
        />
      </section>

      <input
        accept=".mp3,audio/mpeg"
        aria-label="Upload audio"
        class="sr-only"
        disabled={audioLocked() || readingFile()}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) void selectFile(file);
          event.currentTarget.value = "";
        }}
        ref={audioInput}
        type="file"
      />
    </CardContent>
  );
}

/** Keep an uncertain stem's original file until its attachment is reconciled. */
function StemSlot(props: {
  file: File | null;
  id: string;
  label: string;
  locked: boolean;
  attached: boolean;
  onChange: (file: File | null) => void;
  onReject: (message: string | null) => void;
}) {
  let input: HTMLInputElement | undefined;
  const choose = (file: File | undefined) => {
    if (!file || props.locked) return;
    const issue = publicSongAudioIssue(file);
    if (issue !== null) {
      props.onReject(issue);
      return;
    }
    props.onReject(null);
    props.onChange(file);
  };
  return (
    <div class="flex min-w-0 flex-col">
      <FieldLabel htmlFor={props.id} label={props.label} required />
      <Show
        when={props.file || props.attached}
        fallback={
          <button
            aria-label={`Add audio for ${props.label.toLowerCase()}`}
            class="flex h-14 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--radius-lg)] border border-dashed border-input bg-background px-3 text-base text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            disabled={props.locked}
            onClick={() => input?.click()}
            type="button"
          >
            <IconPlus class="size-4 shrink-0" />
            <span class="truncate">Add audio</span>
          </button>
        }
      >
        <div class="flex h-14 items-center gap-2 rounded-[var(--radius-lg)] border border-border-soft bg-background px-3">
          <div class="min-w-0 flex-1">
            <Show when={props.file}>
              {(file) => (
                <Type as="p" class="truncate" variant="caption">
                  {file().name}
                </Type>
              )}
            </Show>
            <Show when={!props.file && props.attached}>
              <Type as="p" class="truncate text-muted-foreground" variant="caption">
                Attached
              </Type>
            </Show>
          </div>
          <IconButton
            aria-label={`Remove ${props.label.toLowerCase()}`}
            disabled={props.locked}
            onClick={() => {
              if (!props.locked) props.onChange(null);
            }}
            variant="ghost"
          >
            <IconX class="size-4" />
          </IconButton>
        </div>
      </Show>
      <input
        accept=".mp3,audio/mpeg"
        aria-label={`Upload ${props.label.toLowerCase()}`}
        class="sr-only"
        disabled={props.locked}
        id={props.id}
        onChange={(event) => {
          choose(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
        ref={input}
        type="file"
      />
    </div>
  );
}
