// Independently owned source copy from src/features/posts/post-composer/video-original-audio-surface.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db; local design-system import extension only.
import type { JSX } from "@solidjs/web";
import { Match, Show, Switch } from "solid-js";

import {
  ActionFooterShell,
  Button,
  FormNote,
  IconArrowLeft,
  IconArrowsClockwise,
  IconButton,
  IconImage,
  IconMusicNote,
  IconUploadSimple,
  IconWarningCircle,
  MobilePageHeader,
  IconX,
  Type,
  cn,
} from "../../../../../../design-system.ts";
import { wordsAttrs } from "../../../../../../live-status-locale.ts";

import { VideoPostPage } from "../../../../../post-page.tsx";
import { FieldLabel } from "./fields.tsx";
import { SongNames } from "./song-names.tsx";

export type OriginalVideoCaptureStatus =
  | "idle"
  | "recording"
  | "camera_denied"
  | "capability_unavailable"
  /** A recording that started and then ended without a usable file. */
  | "recording_failed"
  | "orientation_lost"
  | "guide_interrupted";

export interface OriginalVideoCaptureSurfaceProps {
  /** On a computer the file is chosen on the New post page. */
  readonly page?: boolean;
  readonly preview?: JSX.Element;
  readonly channel?: "camera" | "upload";
  readonly status?: OriginalVideoCaptureStatus;
  readonly elapsedLabel?: string;
  readonly durationLabel?: string;
  /** Time left to record; the full length before recording starts. */
  readonly remainingLabel?: string;
  readonly title?: string;
  readonly recordDisabled?: boolean;
  readonly recordActionLabel?: string;
  readonly allowUpload?: boolean;
  /** Where recording is unavailable, why the last chosen file was refused. */
  readonly unavailableReason?: string;
  readonly timerClass?: string;
  readonly onClose?: () => void;
  readonly onBack?: () => void;
  readonly onRecordToggle?: () => void;
  readonly onUpload?: () => void;
  /** The song is being checked again; a file chosen now would be ignored. */
  readonly uploadDisabled?: boolean;
  readonly onRetake?: () => void;
  readonly onFlipCamera?: () => void;
  /** The song this take is recorded to, shown in place of the title. */
  readonly songLabel?: string;
  readonly songArtist?: string;
  /** Opens the song's excerpt controls. */
  readonly onSongTap?: () => void;
  /** A state the author must know before recording: a pending check, a
   * refusal, a retryable failure. Rendered over the viewfinder. */
  readonly notice?: JSX.Element;
}

/**
 * Presentational phase-one capture surface. A host owns capability probing,
 * camera and microphone streams, orientation locking, recording and files.
 */
export function OriginalVideoCaptureSurface(
  props: OriginalVideoCaptureSurfaceProps,
) {
  const channel = () => props.channel ?? "camera";
  const status = () => props.status ?? "idle";
  const recording = () => status() === "recording";
  const cameraControls = () =>
    channel() === "camera" && (status() === "idle" || status() === "recording");

  return (
    <Show
      when={channel() === "upload"}
      fallback={
        <section class="relative h-dvh overflow-hidden bg-black text-white">
          <div class="absolute inset-0 flex items-center justify-center">
            <div
              class="relative aspect-[9/16] w-full max-w-[56.25dvh] overflow-hidden bg-gradient-to-b from-[#262a30] to-[#0d0f12]"
              data-video-viewfinder
            >
              {props.preview}
              <Switch>
                <Match when={status() === "camera_denied"}>
                  <CaptureMessage
                    action="Try again"
                    body="Camera or microphone access is off. Allow it in your browser settings, then try again, or upload a video instead."
                    icon={<IconWarningCircle class="size-7" />}
                    title="Camera unavailable"
                    onAction={props.onRetake}
                    onSecondaryAction={props.onUpload}
                    secondaryAction="Choose a video instead"
                  />
                </Match>
                <Match when={status() === "capability_unavailable"}>
                  <CaptureMessage
                    action="Upload a video"
                    body={props.unavailableReason || "This browser can’t record video. You can upload a video from your device instead."}
                    icon={<IconWarningCircle class="size-7" />}
                    title="Recording isn’t available here"
                    onAction={props.onUpload}
                  />
                </Match>
                <Match when={status() === "recording_failed"}>
                  <CaptureMessage
                    action="Try again"
                    body="The recording ended before it finished, so nothing was saved. Try again, or upload a video instead."
                    icon={<IconWarningCircle class="size-7" />}
                    title="Recording stopped"
                    onAction={props.onRetake}
                    onSecondaryAction={props.onUpload}
                    secondaryAction="Upload a video"
                  />
                </Match>
                <Match when={status() === "orientation_lost"}>
                  <CaptureMessage
                    action="Retake video"
                    body="The phone rotated. Keep it upright and record again."
                    icon={<IconArrowsClockwise class="size-7" />}
                    title="Retake in one orientation"
                    onAction={props.onRetake}
                  />
                </Match>
                <Match when={status() === "guide_interrupted"}>
                  <CaptureMessage
                    action="Record again"
                    body="The recording stopped. Record a new video."
                    icon={<IconArrowsClockwise class="size-7" />}
                    title="Recording interrupted"
                    onAction={props.onRetake}
                  />
                </Match>
              </Switch>
            </div>
          </div>

          <header class="absolute inset-x-0 top-0 z-10 flex items-center gap-3 px-4 pt-[max(0.75rem,env(safe-area-inset-top))]">
            <Show
              when={!recording()}
              fallback={<span aria-hidden="true" class="size-10" />}
            >
              <IconButton
                aria-label="Close video capture"
                class="size-10 bg-black/45 backdrop-blur-sm"
                onClick={() => props.onClose?.()}
                variant="secondary"
              >
                <IconX class="size-5" />
              </IconButton>
            </Show>
            <div class="flex min-w-0 flex-1 justify-center">
              <Show
                when={props.songLabel || props.onSongTap}
                fallback={
                  <Type
                    as="h1"
                    variant="body-strong"
                    class="text-center text-white"
                  >
                    {props.title ?? "New video"}
                  </Type>
                }
              >
                <SongPill
                  action="Adjust the part of the song"
                  disabled={recording()}
                  label={props.songLabel}
                  onTap={props.onSongTap}
                />
              </Show>
            </div>
            <span aria-hidden="true" class="size-10" />
          </header>

          <Show when={props.notice}>
            <div class="absolute inset-x-0 top-[calc(3.75rem+env(safe-area-inset-top))] z-10 px-4">
              {props.notice}
            </div>
          </Show>

          <Show when={cameraControls()}>
            <div class="absolute inset-x-0 bottom-0 z-10 px-6 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
              <Show when={props.elapsedLabel && props.durationLabel}>
                <div class="mb-5 flex justify-center">
                  <span
                    class={cn(
                      "inline-flex items-center gap-2 rounded-full bg-black/70 px-3 py-1.5 text-sm font-medium tabular-nums backdrop-blur-sm",
                      props.timerClass,
                    )}
                    role="timer"
                  >
                    <span
                      aria-hidden="true"
                      class={cn(
                        "size-2 rounded-full",
                        recording() ? "bg-destructive" : "bg-white/45",
                      )}
                    />
                    {`${props.elapsedLabel} / ${props.durationLabel}`}
                  </span>
                </div>
              </Show>
              <Show when={props.remainingLabel}>
                {(remaining) => (
                  <p
                    class={cn(
                      "mb-4 text-center text-sm font-semibold tabular-nums",
                      recording() ? "text-destructive-text" : "text-white",
                    )}
                    data-video-remaining
                    role="timer"
                  >
                    {remaining()}
                  </p>
                )}
              </Show>
              <div class="grid grid-cols-3 items-center justify-items-center">
                <Show
                  when={props.allowUpload !== false && !recording()}
                  fallback={<span aria-hidden="true" />}
                >
                  <CaptureSideAction
                    icon={<IconImage class="size-5" />}
                    label="Upload"
                    onClick={() => props.onUpload?.()}
                  />
                </Show>
                <button
                  aria-label={
                    props.recordActionLabel ??
                    (recording() ? "Stop recording" : "Start recording")
                  }
                  aria-pressed={recording() ? "true" : "false"}
                  disabled={props.recordDisabled}
                  class="grid size-[74px] cursor-pointer place-items-center rounded-full border-4 border-white outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-black"
                  onClick={() => props.onRecordToggle?.()}
                  type="button"
                >
                  <span
                    class={cn(
                      "bg-[#f0453a] transition-[border-radius,width,height] duration-200 motion-reduce:transition-none",
                      recording()
                        ? "size-6 rounded-[6px]"
                        : "size-[58px] rounded-full",
                    )}
                  />
                </button>
                <Show when={props.onFlipCamera && !recording()}>
                  <CaptureSideAction
                    icon={<IconArrowsClockwise class="size-5" />}
                    label="Flip"
                    onClick={() => props.onFlipCamera?.()}
                  />
                </Show>
              </div>
            </div>
          </Show>
        </section>
      }
    >
      <Show when={props.page} fallback={<OriginalVideoUploadSurface {...props} />}>
        <VideoPostPage
          frame={
            <div class="grid justify-items-center gap-4 px-4 text-center">
              <IconUploadSimple aria-hidden="true" class="size-8 text-muted-foreground" />
              <Button disabled={props.uploadDisabled} onClick={() => props.onUpload?.()} type="button">
                Choose a video
              </Button>
              <Type as="p" variant="caption" class="text-muted-foreground">
                MP4 or MOV, 3 to 15 seconds long.
              </Type>
            </div>
          }
          footer={
            <>
              <Button onClick={() => props.onClose?.()} size="lg" type="button" variant="outline">
                Cancel
              </Button>
              <Button class="min-w-[120px]" disabled size="lg" type="button">
                Post
              </Button>
            </>
          }
        >
          <VideoSong label={props.songLabel} artist={props.songArtist} onChange={props.onSongTap} changeButton />
          {props.notice}
        </VideoPostPage>
      </Show>
    </Show>
  );
}

/** The chosen song beside the frame, and the way back to it: a Change button
 * before there is a video, and the song itself in review, as drawn. */
function VideoSong(props: {
  label?: string;
  artist?: string;
  onChange?: () => void;
  changeButton?: boolean;
  disabled?: boolean;
}) {
  const row = "flex min-h-16 w-full items-center gap-3 rounded-[var(--radius-2xl)] border border-border-soft p-2 text-start";
  const song = () => (
    <>
      <span class="grid size-12 shrink-0 place-items-center rounded-[var(--radius-md)] bg-secondary text-muted-foreground">
        <IconMusicNote aria-hidden="true" class="size-5" />
      </span>
      <SongNames title={props.label!} artist={props.artist} />
    </>
  );
  return (
    <Show when={props.label}>
      <section>
        <FieldLabel label="Song" />
        <Show
          when={props.onChange && !props.changeButton}
          fallback={
            <div class={row}>
              {song()}
              <Show when={props.onChange}>
                <Button aria-label="Change song" disabled={props.disabled} onClick={() => props.onChange?.()} type="button" variant="secondary">
                  Change
                </Button>
              </Show>
            </div>
          }
        >
          <button
            class={cn(row, "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default")}
            data-video-song
            disabled={props.disabled}
            onClick={() => props.onChange?.()}
            type="button"
          >
            {song()}
            <span class="sr-only">Change song</span>
          </button>
        </Show>
      </section>
    </Show>
  );
}

/** The song over a full-screen picture, or the way to one. */
function SongPill(props: { label?: string; action: string; disabled?: boolean; onTap?: () => void }) {
  return (
    <button
      aria-label={props.label ? `Song: ${props.label}. ${props.action}` : "Add song"}
      class="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-full bg-black/45 px-3 py-2 text-sm font-medium text-white backdrop-blur-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
      disabled={!props.onTap || props.disabled}
      onClick={() => props.onTap?.()}
      type="button"
    >
      <IconMusicNote aria-hidden="true" class="size-4 shrink-0" />
      <span class="truncate">{props.label ?? "Add song"}</span>
    </button>
  );
}

function OriginalVideoUploadSurface(props: OriginalVideoCaptureSurfaceProps) {
  return (
    <ActionFooterShell
      fullViewport
      class="bg-background text-foreground"
      header={
        <MobilePageHeader
          class="relative z-10"
          title="Video"
          backAriaLabel="Back to song"
          onBackClick={() => (props.onBack ?? props.onClose)?.()}
        />
      }
      bodyClass="grid place-items-center px-4 py-8"
      footer={
        <Button
          class="mx-auto flex w-full max-w-md"
          size="lg"
          onClick={() => props.onUpload?.()}
        >
          Choose a video
        </Button>
      }
    >
      <div class="mx-auto grid w-full max-w-md gap-6 text-center">
        <IconUploadSimple
          aria-hidden="true"
          class="mx-auto size-12 text-muted-foreground"
        />
        <Type as="p" variant="body" class="text-muted-foreground">
          MP4 or MOV, 3 to 15 seconds long.
        </Type>
        <Show when={props.songLabel}>
          <Button
            onClick={() => props.onSongTap?.()}
            type="button"
            variant="secondary"
          >
            <IconMusicNote aria-hidden="true" class="size-4" />
            {props.songLabel}
          </Button>
        </Show>
        {props.notice}
      </div>
    </ActionFooterShell>
  );
}

function CaptureMessage(props: {
  readonly action: string;
  readonly body: string;
  readonly icon: JSX.Element;
  readonly title: string;
  readonly onAction?: () => void;
  /** A second way forward, offered beside the first. */
  readonly secondaryAction?: string;
  readonly onSecondaryAction?: () => void;
}) {
  return (
    <div class="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-black px-8 text-center">
      <span class="grid size-16 place-items-center rounded-full bg-white/10">
        {props.icon}
      </span>
      <div class="space-y-2">
        <Type as="h2" variant="h3" class="text-white">
          {props.title}
        </Type>
        <Type as="p" variant="body" class="max-w-sm text-white/70">
          {props.body}
        </Type>
      </div>
      <div class="flex flex-col items-center gap-2">
        <Button onClick={() => props.onAction?.()} size="lg">
          {props.action}
        </Button>
        <Show when={props.secondaryAction}>
          {(label) => (
            <Button
              class="text-white hover:bg-white/10 hover:text-white"
              onClick={() => props.onSecondaryAction?.()}
              size="lg"
              variant="ghost"
            >
              {label()}
            </Button>
          )}
        </Show>
      </div>
    </div>
  );
}

function CaptureSideAction(props: {
  readonly disabled?: boolean;
  readonly icon: JSX.Element;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      class="flex cursor-pointer flex-col items-center gap-1.5 rounded-[var(--radius-lg)] p-1 outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
      disabled={props.disabled}
      onClick={props.onClick}
      type="button"
    >
      <span class="grid size-11 place-items-center rounded-[var(--radius-lg)] bg-white/10 backdrop-blur-sm">
        {props.icon}
      </span>
      <span class="text-xs text-white">{props.label}</span>
    </button>
  );
}

export interface OriginalVideoReviewSurfaceProps {
  /** On a computer the review is the New post page. */
  readonly page?: boolean;
  readonly onClose?: () => void;
  /** Takes this file away and asks for another. */
  readonly onAnother?: () => void;
  readonly preview?: JSX.Element;
  readonly submitting?: boolean;
  readonly submitLabel?: string;
  readonly publishDisabled?: boolean;
  readonly notice?: string;
  /** The song this video is posted to, when it has one. */
  readonly songLabel?: string;
  readonly songArtist?: string;
  /** Opens the song's controls, where the author can change the sound. */
  readonly onSongTap?: () => void;
  /** Anything the author must see before publishing, such as the audience
   *  setting or a problem with the take. */
  readonly details?: JSX.Element;
  readonly onBack?: () => void;
  readonly onPublish?: () => void;
}

/** Review step: the video, its song and one publication action. */
export function OriginalVideoReviewSurface(
  props: OriginalVideoReviewSurfaceProps,
) {
  return (
    <Show when={props.page} fallback={<ReviewScreen {...props} />}>
      <VideoPostPage
        only
        frame={props.preview}
        footer={
          <>
            <Button disabled={props.submitting} onClick={() => props.onClose?.()} size="lg" type="button" variant="outline">
              Cancel
            </Button>
            <Button
              class="min-w-[120px]"
              disabled={props.submitting || props.publishDisabled}
              loading={props.submitting}
              onClick={() => props.onPublish?.()}
              size="lg"
              type="button"
            >
              {props.submitLabel ?? "Post"}
            </Button>
          </>
        }
      >
        <VideoSong artist={props.songArtist} disabled={props.submitting} label={props.songLabel} onChange={props.onSongTap} />
        {props.details}
        <Show when={props.notice}>
          {(message) => (
            <FormNote tone="warning">
              <span class="block" {...wordsAttrs(message())}>{message()}</span>
            </FormNote>
          )}
        </Show>
        <Show when={props.onAnother}>
          <Button class="justify-self-start" disabled={props.submitting} onClick={() => props.onAnother?.()} type="button" variant="secondary">
            Choose another video
          </Button>
        </Show>
      </VideoPostPage>
    </Show>
  );
}

/** On a phone the video fills the screen, with the controls over it. The song
 * step, one layer up, covers it. */
function ReviewScreen(props: OriginalVideoReviewSurfaceProps) {
  return (
    <section class="fixed inset-0 z-40 overflow-hidden bg-black text-white [--review-footer:calc(4.75rem+max(1rem,env(safe-area-inset-bottom)))]">
      <header class="absolute inset-x-0 top-0 z-10 flex items-center gap-3 px-4 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <IconButton
          aria-label="Back to capture"
          class="size-10 bg-black/45 backdrop-blur-sm"
          onClick={() => props.onBack?.()}
          variant="secondary"
        >
          <IconArrowLeft class="size-5 rtl:rotate-180" />
        </IconButton>
        <div class="flex min-w-0 flex-1 justify-center">
          <Show when={props.songLabel || props.onSongTap}>
            <SongPill
              action="Change the sound"
              disabled={props.submitting}
              label={props.songLabel}
              onTap={props.onSongTap}
            />
          </Show>
        </div>
        <span aria-hidden="true" class="size-10" />
      </header>
      <div class="absolute inset-x-0 top-[calc(3.75rem+env(safe-area-inset-top))] z-10 grid gap-3 px-4">
        {props.details}
        <Show when={props.notice}>
          {(message) => (
            <FormNote class="rounded-[var(--radius-lg)] bg-black/70 px-3 py-2" tone="warning">
              <span class="block" {...wordsAttrs(message())}>{message()}</span>
            </FormNote>
          )}
        </Show>
      </div>
      <div class="absolute inset-0" data-video-review-frame>
        {props.preview}
      </div>
      <div class="absolute inset-x-0 bottom-0 z-10 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <Button
          class="mx-auto flex w-full max-w-md"
          disabled={props.submitting || props.publishDisabled}
          loading={props.submitting}
          onClick={() => props.onPublish?.()}
          size="lg"
        >
          {props.submitLabel ?? "Post"}
        </Button>
      </div>
    </section>
  );
}
