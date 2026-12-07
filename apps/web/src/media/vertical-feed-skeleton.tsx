import { Show } from "solid-js";
import { createMediaQuery } from "../design-system.ts";

/**
 * Paper Screens/Posts/Feed (8YJ-0: mobile 91B-0, desktop 8YQ-0) proportioned
 * vertical-feed skeleton painted immediately while Home bootstrap, capabilities,
 * or feed items load. Renders zero spinner, zero interstitial text/links, and
 * preserves the exact 9:16 card + rail geometry with zero layout shift.
 */
export function VerticalFeedSkeleton() {
  const desktop = createMediaQuery("(min-width: 768px)");
  const railSkeleton = () => (
    <div class="flex flex-col items-center gap-4 md:gap-5" aria-hidden="true">
      <div class="size-12 rounded-full bg-surface-skeleton/70 animate-pulse" />
      <div class="size-12 rounded-full bg-surface-skeleton/70 animate-pulse" />
      <div class="size-12 rounded-full bg-surface-skeleton/70 animate-pulse" />
      <div class="size-12 rounded-full bg-surface-skeleton animate-pulse" />
    </div>
  );
  return (
    <div
      class="relative flex h-[100dvh] w-full items-center justify-center bg-background md:h-screen"
      role="status"
      aria-label="Loading feed"
      aria-busy="true"
      data-home-feed-skeleton
    >
      <div class="relative flex h-full w-full items-center justify-center md:h-[90vh] md:max-h-[800px] md:w-auto md:items-end md:gap-5">
        <div class="relative h-full w-full overflow-hidden bg-surface-skeleton/30 md:h-[90vh] md:max-h-[800px] md:w-[50.625vh] md:max-w-[450px] md:shrink-0 md:rounded-lg">
          <div
            aria-hidden="true"
            class="size-full bg-surface-skeleton/40 animate-pulse"
          />
          <div
            aria-hidden="true"
            class="pointer-events-none absolute bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] left-0 right-0 flex flex-col gap-2.5 py-6 pl-6 pr-20 md:bottom-4 md:left-6 md:right-20 md:p-0"
          >
            <div class="h-5 w-32 rounded-md bg-surface-skeleton animate-pulse" />
            <div class="h-4 w-52 max-w-full rounded-md bg-surface-skeleton/80 animate-pulse" />
            <div class="h-4 w-40 max-w-full rounded-md bg-surface-skeleton/70 animate-pulse" />
          </div>
          <Show when={!desktop()}>
            <div class="pointer-events-none absolute bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] right-4">
              {railSkeleton()}
            </div>
          </Show>
        </div>
        <Show when={desktop()}>
          <div class="flex shrink-0 pb-4">{railSkeleton()}</div>
        </Show>
      </div>
    </div>
  );
}
