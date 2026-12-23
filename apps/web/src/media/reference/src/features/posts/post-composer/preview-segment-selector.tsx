import { cn, Type } from "../../../../../../design-system.ts";
import {
  type ExcerptBounds,
  excerptLengthMs,
  formatExcerptTime,
  slideWindow,
  windowStartMax,
} from "./song-excerpt.ts";
import { waveformSlices } from "./song-waveform.ts";

/** The bracket's share of the track. It never changes; the song is scaled so
 * the chosen length fills it. */
const BRACKET = 0.36;
const QUIET = 0.08;

/** Choose the part of the song by dragging the song under a fixed bracket. */
export function PostComposerExcerptSelector(props: {
  bounds: ExcerptBounds;
  onChange: (bounds: ExcerptBounds) => void;
  readonly disabled?: boolean;
  readonly songDurationMs: number;
  /** The song's shape; without it the track is drawn flat. */
  readonly heights?: readonly number[] | null;
}) {
  const length = () => excerptLengthMs(props.bounds);
  const maxStart = () => windowStartMax(length(), props.songDurationMs);
  const start = () => formatExcerptTime(props.bounds.startMs);
  const end = () => formatExcerptTime(props.bounds.endMs);
  const moveTo = (startMs: number) => {
    if (props.disabled) return;
    const next = slideWindow(props.bounds, startMs, props.songDurationMs);
    if (next.startMs !== props.bounds.startMs) props.onChange(next);
  };
  let drag: { pointer: number; x: number; startMs: number } | undefined;
  const keys: Record<string, () => number> = {
    ArrowRight: () => props.bounds.startMs + 1_000,
    ArrowUp: () => props.bounds.startMs + 1_000,
    ArrowLeft: () => props.bounds.startMs - 1_000,
    ArrowDown: () => props.bounds.startMs - 1_000,
    PageUp: () => props.bounds.startMs + 15_000,
    PageDown: () => props.bounds.startMs - 15_000,
    Home: () => 0,
    End: maxStart,
  };
  /** Where the song lies, in bracket widths from the bracket's left edge. */
  const place = (bracketShare: number, offset: number) => ({
    left: `${(offset - (props.bounds.startMs / length()) * bracketShare) * 100}%`,
    width: `${(props.songDurationMs / length()) * bracketShare * 100}%`,
  });

  return (
    <div class="grid min-w-0 gap-3 py-4 text-center">
      <Type as="p" class="tabular-nums" variant="h3">
        {start()} – {end()}
      </Type>
      <div
        aria-disabled={props.disabled ? "true" : undefined}
        aria-label="Where the song starts"
        aria-valuemax={Math.floor(maxStart() / 1_000)}
        aria-valuemin={0}
        aria-valuenow={Math.round(props.bounds.startMs / 1_000)}
        aria-valuetext={`${start()} to ${end()}`}
        class={cn(
          "group relative h-20 w-full touch-pan-y select-none overflow-hidden outline-none",
          props.disabled ? "opacity-50" : "cursor-grab active:cursor-grabbing",
        )}
        data-song-track={props.heights ? "drawn" : "flat"}
        onKeyDown={(event) => {
          const target = keys[event.key];
          if (!target) return;
          event.preventDefault();
          moveTo(target());
        }}
        onLostPointerCapture={() => {
          drag = undefined;
        }}
        onPointerCancel={() => {
          drag = undefined;
        }}
        onPointerDown={(event) => {
          if (props.disabled || event.button !== 0) return;
          drag = {
            pointer: event.pointerId,
            x: event.clientX,
            startMs: props.bounds.startMs,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag || drag.pointer !== event.pointerId) return;
          const bracket = event.currentTarget.clientWidth * BRACKET;
          if (bracket > 0)
            moveTo(
              drag.startMs - ((event.clientX - drag.x) / bracket) * length(),
            );
        }}
        onPointerUp={() => {
          drag = undefined;
        }}
        role="slider"
        tabindex={props.disabled ? -1 : 0}
      >
        <SongShape
          class="text-muted-foreground/60"
          heights={props.heights}
          place={place(BRACKET, (1 - BRACKET) / 2)}
          songDurationMs={props.songDurationMs}
        />
        <div
          class="absolute inset-y-0 overflow-hidden rounded-[var(--radius-lg)] bg-background"
          style={{
            left: `${((1 - BRACKET) / 2) * 100}%`,
            width: `${BRACKET * 100}%`,
          }}
        >
          <SongShape
            class="text-foreground"
            heights={props.heights}
            place={place(1, 0)}
            songDurationMs={props.songDurationMs}
          />
          <span
            aria-hidden="true"
            class="absolute inset-0 rounded-[inherit] border-2 border-primary group-focus-visible:border-4"
          />
        </div>
      </div>
      <Type as="p" class="text-muted-foreground" variant="caption">
        Drag the song
      </Type>
    </div>
  );
}

function SongShape(props: {
  readonly class: string;
  readonly heights?: readonly number[] | null;
  readonly place: { left: string; width: string };
  readonly songDurationMs: number;
}) {
  const path = () => {
    const slices = props.heights?.length ?? waveformSlices(props.songDurationMs);
    let drawn = "";
    for (let slice = 0; slice < slices; slice += 1) {
      const half = Math.max(QUIET, props.heights?.[slice] ?? 0) * 36;
      drawn += `M${slice + 0.5} ${50 - half}V${50 + half}`;
    }
    return { drawn, slices };
  };
  return (
    <svg
      aria-hidden="true"
      class={cn("pointer-events-none absolute inset-y-0 h-full max-w-none", props.class)}
      preserveAspectRatio="none"
      style={props.place}
      viewBox={`0 0 ${path().slices} 100`}
    >
      <path
        d={path().drawn}
        fill="none"
        stroke="currentColor"
        stroke-linecap="round"
        stroke-width="2"
        vector-effect="non-scaling-stroke"
      />
    </svg>
  );
}
