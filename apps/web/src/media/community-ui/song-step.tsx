// The song form's fields (Paper ZTS-0): cover and title together, then the
// audio with its instrumental and vocals as three related rows, then lyrics.
// The title is prefilled from the recording's tags or its file name and stays
// editable. Language is not asked.

import { triviaText } from "../../shell/trivia-locale.ts";
import { wordsAttrs } from "../../live-status-locale.ts";
import { geniusURL } from "../../../../../packages/community/trivia-jobs.ts";
import { createSignal, onCleanup, Show } from "solid-js";

import {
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
import { FieldLabel } from "../reference/src/features/posts/post-composer/fields.tsx";
import type { PostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import type { SongFlowRuntime } from "../reference/src/features/posts/post-composer/types.ts";

/** What the community lets this person post. */
export interface CommunityReleaseUI {
  trivia?: { value(): string; change(value: string): void };
  authorized(): boolean;
  policy(): string;
  issue(): string;
}

export function SongStep(props: {
  controller: PostComposerController;
  runtime?: SongFlowRuntime;
  release?: CommunityReleaseUI;
  onCoverPreparing?: (preparing: boolean) => void;
  onSongReading?: (reading: boolean) => void;
}) {
  const controller = props.controller;
  const song = () => controller.song.state;
  const [dragging, setDragging] = createSignal(false);
  const [readingFile, setReadingFile] = createSignal(false);
  const [fileError, setFileError] = createSignal<string | null>(null);
  // Once a song is saved, its files and words are fixed.
  const audioLocked = () => props.runtime?.retained === true;
  const coverLocked = () => props.runtime?.locked === true;
  const stemLocked = (slot: "instrumental" | "vocals") =>
    audioLocked() ||
    props.runtime?.locked === true ||
    props.runtime?.stems?.[slot] === true ||
    props.runtime?.pendingStems?.[slot] === true;
  const anyEmpty = () =>
    !audioLocked() &&
    (!song().primaryAudioUpload ||
      !song().instrumentalAudioUpload ||
      !song().vocalAudioUpload);
  let dragCounter = 0;

  let fileSelection = 0;
  let live = true;
  const markReading = (reading: boolean) => {
    setReadingFile(reading);
    props.onSongReading?.(reading);
  };
  onCleanup(() => {
    live = false;
    fileSelection++;
    props.onSongReading?.(false);
  });
  async function selectFile(file: File | undefined) {
    if (!live || !file || audioLocked()) return;
    const selection = ++fileSelection;
    const issue = publicSongAudioIssue(file);
    if (issue !== null) {
      // This choice also ends the one still being read.
      markReading(false);
      setFileError(issue);
      return;
    }
    setFileError(null);
    markReading(true);
    try {
      const tags = await readSongFile(file);
      if (selection !== fileSelection || audioLocked()) return;
      controller.song.update((current) => ({
        ...current,
        primaryAudioUpload: file,
        primaryAudioLabel: file.name,
        title: current.title?.trim() || tags.title,
        artist: current.artist?.trim() || tags.artist,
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
        setFileError("Choose the audio file again.");
    } finally {
      if (selection === fileSelection) markReading(false);
    }
  }

  const chooseStem = (slot: "instrumental" | "vocals", file: File) => {
    if (stemLocked(slot)) return;
    const issue = publicSongAudioIssue(file);
    if (issue !== null) {
      setFileError(issue);
      return;
    }
    setFileError(null);
    controller.song.update((current) =>
      slot === "instrumental"
        ? { ...current, instrumentalAudioUpload: file, instrumentalAudioLabel: file.name }
        : { ...current, vocalAudioUpload: file, vocalAudioLabel: file.name },
    );
  };
  const removeStem = (slot: "instrumental" | "vocals") => {
    if (stemLocked(slot)) return;
    controller.song.update((current) =>
      slot === "instrumental"
        ? { ...current, instrumentalAudioUpload: null, instrumentalAudioLabel: undefined }
        : { ...current, vocalAudioUpload: null, vocalAudioLabel: undefined },
    );
  };

  const drop = (event: DragEvent) => {
    event.preventDefault();
    dragCounter = 0;
    setDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void selectFile(file);
  };

  const removeAudio = () => {
    // Also ends a read still running, or its file would come back.
    fileSelection++;
    markReading(false);
    controller.song.update((state) => ({
      ...state,
      primaryAudioUpload: null,
      primaryAudioLabel: undefined,
      ...(state.coverSource === "embedded"
        ? { coverUpload: null, coverLabel: undefined, coverSource: undefined }
        : {}),
    }));
  };

  const coverField = () => (
    <Show when={acceptsCover(props.release?.policy() ?? "")}>
      <CoverField
        large={!controller.isMobile()}
        file={song().coverUpload ?? null}
        locked={coverLocked()}
        onPreparing={(preparing) => props.onCoverPreparing?.(preparing)}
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
  );
  const setTitle = (value: string) => {
    const title = value.replace(/[\r\n]+/g, " ");
    controller.song.update((current) => ({ ...current, title }));
  };
  const titleField = () => (
    <section class="min-w-0 flex-1">
      <FieldLabel htmlFor="song-track-title" label="Title" required />
      <Show
        when={controller.isMobile()}
        fallback={
          <Input
            id="song-track-title"
            aria-required="true"
            disabled={audioLocked()}
            maxlength={200}
            onInput={(event) => setTitle(event.currentTarget.value)}
            value={song().title ?? ""}
          />
        }
      >
        <Textarea
          id="song-track-title"
          aria-required="true"
          class="min-h-[104px] resize-none text-lg font-semibold [field-sizing:content]"
          disabled={audioLocked()}
          maxlength={200}
          onInput={(event) => setTitle(event.currentTarget.value)}
          value={song().title ?? ""}
        />
      </Show>
    </section>
  );
  const otherFields = () => (
    <>
      <section>
        <FieldLabel htmlFor="song-artist" label="Artist" />
        <Input
          id="song-artist"
          disabled={audioLocked()}
          maxlength={200}
          onInput={(event) => {
            const artist = event.currentTarget.value;
            controller.song.update((current) => ({ ...current, artist }));
          }}
          value={song().artist ?? ""}
        />
      </section>

      <section>
        <div class="flex items-baseline justify-between gap-3">
          <FieldLabel label="Audio" required />
          {/* The mark on the label is only drawn. A row without its file refers to this. */}
          <span hidden id={AUDIO_REQUIRED_ID}>Required</span>
          <Show when={anyEmpty()}>
            <Type as="span" variant="caption" class="mb-2 text-muted-foreground">
              MP3, up to 25 MB
            </Type>
          </Show>
        </div>
        <div class="divide-y divide-border-soft rounded-[var(--radius-2xl)] border border-input">
          <AudioRow
            name="Full song"
            inputLabel="Upload audio"
            removeLabel="Remove audio"
            file={song().primaryAudioUpload ?? null}
            attached={props.runtime?.audioPrepared === true}
            locked={audioLocked()}
            busy={readingFile()}
            onFile={(file) => void selectFile(file)}
            onRemove={removeAudio}
          />
          <AudioRow
            id="song-stem-instrumental"
            name="Instrumental"
            inputLabel="Upload instrumental"
            removeLabel="Remove instrumental"
            file={song().instrumentalAudioUpload ?? null}
            attached={props.runtime?.stems?.instrumental === true}
            locked={stemLocked("instrumental")}
            onFile={(file) => chooseStem("instrumental", file)}
            onRemove={() => removeStem("instrumental")}
          />
          <AudioRow
            id="song-stem-vocals"
            name="Vocals"
            inputLabel="Upload vocals"
            removeLabel="Remove vocals"
            file={song().vocalAudioUpload ?? null}
            attached={props.runtime?.stems?.vocals === true}
            locked={stemLocked("vocals")}
            onFile={(file) => chooseStem("vocals", file)}
            onRemove={() => removeStem("vocals")}
          />
        </div>
        <Show when={fileError()}>
          <div role="alert">
            <Type as="p" variant="caption" class="mt-2 text-destructive-text">
              {fileError()}
            </Type>
          </div>
        </Show>
      </section>

      <Show when={props.release?.trivia}>
        {binding => <GeniusLinkField binding={binding()} locked={audioLocked() || props.runtime?.locked === true} />}
      </Show>
      <section>
        <FieldLabel htmlFor="song-lyrics" label="Lyrics" />
        <Textarea
          id="song-lyrics"
          class="min-h-48 resize-y [field-sizing:content]"
          disabled={audioLocked()}
          maxlength={PUBLIC_SONG_LYRICS_MAX_CHARACTERS}
          onInput={(event) =>
            controller.fields.onLyricsValueChange?.(event.currentTarget.value)
          }
          value={controller.fields.lyricsValue}
        />
      </section>
    </>
  );

  return (
    <div
      class={cn(
        "relative",
        controller.isMobile() && "pb-4 pt-1",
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

      <Show
        when={controller.isMobile()}
        fallback={
          <div class="flex items-start gap-6 lg:gap-8">
            {coverField()}
            <div class="min-w-0 flex-1 space-y-6">
              {titleField()}
              {otherFields()}
            </div>
          </div>
        }
      >
        <div class="space-y-6">
          <div class="flex items-start gap-3">
            {coverField()}
            {titleField()}
          </div>
          {otherFields()}
        </div>
      </Show>
    </div>
  );
}

function GeniusLinkField(props: { binding: NonNullable<CommunityReleaseUI["trivia"]>; locked: boolean }) {
  const [left, setLeft] = createSignal(false);
  const wrong = () => left() && props.binding.value().trim() !== "" && !geniusURL(props.binding.value());
  return <section {...wordsAttrs(triviaText("url"))}>
    <FieldLabel htmlFor="song-genius" label={triviaText("url")} />
    <Input id="song-genius" dir="ltr" inputmode="url" autocomplete="off" maxlength={1024}
      disabled={props.locked} value={props.binding.value()} onBlur={() => setLeft(true)}
      aria-invalid={wrong() ? "true" : undefined} aria-describedby={wrong() ? "song-genius-error" : undefined}
      class={wrong() ? "border-destructive" : undefined}
      onInput={event => { setLeft(false); props.binding.change(event.currentTarget.value); }} />
    <Show when={wrong()}>
      <Type as="p" id="song-genius-error" variant="caption" class="mt-2 text-destructive-text" role="alert">
        {triviaText("urlWrong")}
      </Type>
    </Show>
  </section>;
}

const AUDIO_REQUIRED_ID = "song-audio-required";

/** One of the song's three recordings: its name, its file once there is one,
 * and Add or remove. A saved song's rows offer neither. */
function AudioRow(props: {
  id?: string;
  name: string;
  inputLabel: string;
  removeLabel: string;
  file: File | null;
  attached: boolean;
  locked: boolean;
  busy?: boolean;
  onFile: (file: File) => void;
  onRemove: () => void;
}) {
  let input: HTMLInputElement | undefined;
  const describedBy = () => props.file || props.attached ? undefined : AUDIO_REQUIRED_ID;
  return (
    <div class="relative flex min-h-16 items-center gap-3 py-2 pe-3 ps-4" data-audio-row={props.name} aria-busy={props.busy ? "true" : undefined}>
      <IconMusicNote aria-hidden="true" class="size-5 shrink-0 text-muted-foreground" />
      <div class="min-w-0 flex-1">
        <Type as="p" variant="body-strong">{props.name}</Type>
        <Show when={props.file || props.attached}>
          <Type as="p" variant="caption" class="truncate text-muted-foreground">
            {props.file?.name ?? "Attached"}
          </Type>
        </Show>
      </div>
      <Show when={!props.locked}>
        <Show
          when={props.file}
          fallback={
            // Its area covers the row, so a press anywhere on it chooses the file.
            <IconButton
              aria-describedby={describedBy()}
              aria-label={`Add ${props.name.toLowerCase()}`}
              class="static after:absolute after:inset-0"
              onClick={() => input?.click()}
              variant="ghost"
            >
              <IconPlus class="size-5" />
            </IconButton>
          }
        >
          <IconButton aria-label={props.removeLabel} onClick={() => props.onRemove()} variant="ghost">
            <IconX class="size-4" />
          </IconButton>
        </Show>
      </Show>
      <input
        accept=".mp3,audio/mpeg"
        aria-describedby={describedBy()}
        aria-label={props.inputLabel}
        class="sr-only"
        disabled={props.locked}
        id={props.id}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) props.onFile(file);
          event.currentTarget.value = "";
        }}
        ref={input}
        type="file"
      />
    </div>
  );
}
