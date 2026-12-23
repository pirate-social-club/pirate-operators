// Paper Patterns/States/PageStates: a loading list is rows in the shape of the
// list, with no words on screen. A spinner is only for one action in progress.
import type { ParentProps } from "solid-js";
import { Show } from "solid-js";
import { Skeleton, cn } from "../design-system.ts";

export function ListSkeleton(
  props: ParentProps<{
    /** Announced to screen readers. Leave it out where the page already announces loading. */
    label?: string;
    rows?: number;
    class?: string;
    /** Rows that lead with a 48px picture rather than a round avatar. */
    tile?: boolean;
  }>,
) {
  return (
    <div
      role={props.label ? "status" : undefined}
      // A status takes no name from its text, so it is given one.
      aria-label={props.label}
      aria-hidden={props.label ? undefined : "true"}
      data-list-skeleton
      class={cn("flex w-full flex-col", props.class)}
    >
      <Show when={props.label}>
        {(label) => <span class="sr-only">{label()}</span>}
      </Show>
      {props.children}
      {Array.from({ length: props.rows ?? 6 }, () => (
        <div
          aria-hidden="true"
          data-list-skeleton-row
          class="flex items-center gap-3 border-b border-border-soft py-3"
        >
          <Skeleton class={cn("shrink-0", props.tile ? "size-12 rounded-lg" : "size-9 rounded-full")} />
          <div class="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton class="h-3 w-[62%]" />
            <Skeleton class="h-2.5 w-[38%]" />
          </div>
        </div>
      ))}
    </div>
  );
}
