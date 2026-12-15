// Paired-session countdown badge and positioned frame. Lives under src/setup/
// so setup.css's @source "./" scans every Tailwind utility class it renders.
import { Show, type ParentProps } from "solid-js";
import { cn } from "../design-system.ts";
import { formatSessionRemaining, isSessionWarning } from "./session-status.ts";

export interface SessionFrameProps {
  remainingSeconds?: number;
  ended?: boolean;
}

export function SessionFrame(props: ParentProps<SessionFrameProps>) {
  return (
    <div class="web2-setup relative">
      <Show when={!props.ended && props.remainingSeconds !== undefined}>
        <SessionBadge remainingSeconds={props.remainingSeconds!} />
      </Show>
      {props.children}
    </div>
  );
}

export function SessionBadge(props: { remainingSeconds: number }) {
  const label = () => formatSessionRemaining(props.remainingSeconds);
  return (
    <div
      aria-label={`Session time remaining ${label()}`}
      aria-live="off"
      class="pointer-events-none absolute end-5 top-0 z-10 flex h-16 items-center lg:end-8"
      data-session-remaining={props.remainingSeconds}
    >
      <span
        class={cn(
          "rounded-full border border-border-soft bg-background/90 px-2.5 py-1 text-xs font-medium tabular-nums leading-4 sm:text-sm sm:leading-5",
          isSessionWarning(props.remainingSeconds)
            ? "border-destructive text-destructive-text"
            : "text-muted-foreground",
        )}
      >
        Session {label()}
      </span>
    </div>
  );
}
