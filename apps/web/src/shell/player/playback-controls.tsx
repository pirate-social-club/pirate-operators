// Independent Solid adaptation of centralized SongPostContent controls:
// post-card-song-content.tsx @ dca054847b3d48237780dcf834b7924c5fede0af.
// Original MediaControlButton/Scrubber primitives: exact c7cb8783 package.
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import {
  IconArrowCounterClockwise,
  IconPause,
  IconPlay,
  MediaControlButton,
  Scrubber,
} from "../../design-system.ts";
import { timeLabel } from "./media-state.ts";
const controlClass =
  "relative border-transparent bg-transparent shadow-none before:absolute before:inset-0 before:rounded-full before:bg-primary before:shadow-sm hover:bg-transparent hover:before:bg-primary/90";

interface PlayPauseButtonProps {
  title: string;
  playing: boolean;
  buffering: boolean;
  retry?: boolean;
  onPlay: () => void;
  onPause: () => void;
}

export function PlayPauseButton(props: PlayPauseButtonProps) {
  const canPause = () => props.playing || props.buffering;
  const label = () =>
    canPause() ? "Pause" : props.retry ? "Retry playback for" : "Play";
  const toggle = () => {
    if (canPause()) props.onPause();
    else props.onPlay();
  };
  return (
    <MediaControlButton
      aria-label={`${label()} ${props.title}`}
      aria-busy={props.buffering ? "true" : "false"}
      class={controlClass}
      onClick={toggle}
      size="lg"
    >
      <Show
        when={canPause()}
        fallback={
          <Show
            when={props.retry}
            fallback={<IconPlay class="relative z-10 size-5" />}
          >
            <IconArrowCounterClockwise class="relative z-10 size-5" />
          </Show>
        }
      >
        <IconPause class="relative z-10 size-5" />
      </Show>
    </MediaControlButton>
  );
}

interface TimelineProps {
  title: string;
  position?: number;
  duration?: number;
  canSeek: boolean;
  onSeek: (ms: number) => void;
}

export function TrackTimeline(
  props: TimelineProps & { variant: "bar" | "tile" | "default" },
) {
  const [preview, setPreview] = createSignal<number>();
  const bar = props.variant === "bar";
  const max = () => (props.duration ?? 0) * 1000;
  const time = () =>
    preview() === undefined ? props.position : preview()! / 1000;
  let drag: AbortController | undefined;
  let cancelled = false;
  const reset = () => {
    drag?.abort();
    drag = undefined;
    setPreview(undefined);
  };
  onCleanup(() => drag?.abort());
  createEffect(
    () => props.canSeek,
    (enabled) => {
      if (!enabled) reset();
    },
  );

  // The kit stops propagation at its thumb. Capture the gesture around it
  // and only seek on release, avoiding a range request for each movement.
  const begin = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0 || !props.canSeek) return;
    reset();
    cancelled = false;
    drag = new AbortController();
    const options = { capture: true, signal: drag.signal };
    const finish = (end: PointerEvent) => {
      if (end.pointerId !== event.pointerId) return;
      const target = preview();
      reset();
      if (
        !cancelled &&
        end.type === "pointerup" &&
        props.canSeek &&
        target !== undefined
      )
        props.onSeek(target);
    };
    window.addEventListener("pointerup", finish, options);
    window.addEventListener("pointercancel", finish, options);
    window.addEventListener("lostpointercapture", finish, options);
    window.addEventListener("blur", reset, { signal: drag.signal });
    window.addEventListener(
      "keydown",
      (key) => {
        if (key.key === "Escape") {
          cancelled = true;
          setPreview(undefined);
        }
      },
      options,
    );
  };
  return (
    <div
      dir="ltr"
      class={`flex min-w-0 flex-1 items-center tabular-nums text-muted-foreground ${
        bar
          ? "gap-3 text-sm"
          : props.variant === "tile"
            ? "gap-2 text-xs"
            : "gap-3 text-base leading-tight"
      }`}
    >
      <span class="shrink-0">{timeLabel(time())}</span>
      <div
        class="min-w-0 flex-1"
        ref={(el) => {
          el.addEventListener("pointerdown", begin, true);
        }}
      >
        <Scrubber
          ariaLabel={`Track position for ${props.title}`}
          ariaValueText={`${timeLabel(time())} / ${timeLabel(props.duration)}`}
          class="h-11 min-w-0 opacity-100 [&>div:first-child]:h-11 [&>div:first-child]:border-y-[1.1875rem] [&>div:first-child]:border-transparent [&>div:first-child]:bg-clip-padding [&>div:first-child]:rounded-[0.1875rem/1.375rem]"
          disabled={!props.canSeek}
          max={Math.max(1000, max())}
          onChange={(value) => {
            if (!props.canSeek) return;
            const next = Math.min(value, max());
            if (!drag) props.onSeek(next);
            else if (!cancelled) setPreview(next);
          }}
          showThumb
          showValueBubble={!bar}
          step={1000}
          value={preview() ?? Math.min((props.position ?? 0) * 1000, max())}
          valueLabel={timeLabel(time())}
        />
      </div>
      <span class="shrink-0">{timeLabel(props.duration)}</span>
    </div>
  );
}

export function SongPlaybackControls(
  props: Omit<PlayPauseButtonProps, "retry"> & TimelineProps,
) {
  return (
    <div
      dir="ltr"
      data-song-time
      class="col-span-full row-start-2 flex w-full min-w-0 items-center gap-3 sm:col-span-1 sm:col-start-2 sm:self-start"
    >
      <div class="shrink-0">
        <PlayPauseButton
          title={props.title}
          playing={props.playing}
          buffering={props.buffering}
          onPlay={props.onPlay}
          onPause={props.onPause}
        />
      </div>
      <TrackTimeline variant="default" {...props} />
    </div>
  );
}
