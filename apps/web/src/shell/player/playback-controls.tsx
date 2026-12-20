// Independent Solid adaptation of centralized SongPostContent controls:
// post-card-song-content.tsx @ dca054847b3d48237780dcf834b7924c5fede0af.
// Original MediaControlButton/Scrubber primitives: exact c7cb8783 package.
import { Show } from "solid-js";
import {
  IconPause,
  IconPlay,
  MediaControlButton,
  Scrubber,
  Spinner,
} from "../../design-system.ts";
import { timeLabel } from "./media-state.ts";
const controlClass =
  "relative border-transparent bg-transparent shadow-none before:absolute before:inset-0 before:rounded-full before:bg-primary before:shadow-sm hover:bg-transparent hover:before:bg-primary/90 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:before:bg-primary";

interface PlayPauseButtonProps {
  title: string;
  playing: boolean;
  buffering: boolean;
  disabled?: boolean;
  onPlay: () => void;
  onPause: () => void;
}

export function PlayPauseButton(props: PlayPauseButtonProps) {
  // Native disabled would blur the tile as soon as the track starts loading.
  const toggle = () => {
    if (props.disabled) return;
    if (props.playing) props.onPause();
    else props.onPlay();
  };
  return (
    <MediaControlButton
      aria-label={`${props.playing ? "Pause" : "Play"} ${props.title}`}
      aria-busy={props.buffering ? "true" : "false"}
      class={controlClass}
      aria-disabled={props.disabled ? "true" : undefined}
      onClick={toggle}
      size="lg"
    >
      <Show when={!props.buffering} fallback={<Spinner class="relative z-10 size-5" />}>
        <Show when={props.playing} fallback={<IconPlay class="relative z-10 size-5" />}>
          <IconPause class="relative z-10 size-5" />
        </Show>
      </Show>
    </MediaControlButton>
  );
}

export function SongPlaybackControls(props: Omit<PlayPauseButtonProps, "disabled"> & {
  position?: number;
  duration?: number;
  canSeek: boolean;
  onSeek: (ms: number) => void;
}) {
  const durationMs = () =>
    props.duration !== undefined ? props.duration * 1000 : 100;
  const progressMs = () =>
    props.position !== undefined
      ? Math.min(
          props.position * 1000,
          props.duration !== undefined
            ? props.duration * 1000
            : props.position * 1000,
        )
      : 0;
  return (
    <div dir="ltr" data-song-time class="col-span-full row-start-2 flex w-full min-w-0 items-center gap-3 sm:col-span-1 sm:col-start-2 sm:self-start">
      <div class="shrink-0">
        <PlayPauseButton
          title={props.title}
          playing={props.playing}
          buffering={props.buffering}
          onPlay={props.onPlay}
          onPause={props.onPause}
        />
      </div>
      <span class="shrink-0 tabular-nums text-muted-foreground text-base leading-tight">
        {timeLabel(props.position)}
      </span>
      <Scrubber
        ariaLabel={`Track position for ${props.title}`}
        ariaValueText={`${timeLabel(props.position)} / ${timeLabel(props.duration)}`}
        class="h-full min-w-0 flex-1 opacity-100"
        disabled={!props.canSeek}
        max={durationMs()}
        onChange={(next) => props.onSeek(Math.min(next, durationMs()))}
        showThumb
        showValueBubble
        step={1000}
        value={progressMs()}
        valueLabel={timeLabel(props.position)}
      />
      <span class="shrink-0 tabular-nums text-muted-foreground text-base leading-tight">
        {timeLabel(props.duration)}
      </span>
    </div>
  );
}
