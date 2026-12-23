// The shape of a video while the first ones load (Paper Screens/Shell/Feed).
import { Skeleton, cn } from "../design-system.ts";

/** Full screen on a phone, a 9:16 card on a desktop. */
export const frameClass =
  "relative h-full w-full overflow-hidden bg-background md:h-[calc(var(--feed-height,100vh)*0.9)] md:max-h-[800px] md:w-[calc(var(--feed-height,100vh)*0.50625)] md:max-w-[450px] md:shrink-0 md:rounded-lg";

export function FeedSkeleton() {
  return (
    <div role="status" aria-label="Loading" data-feed-skeleton class="flex h-full w-full items-center justify-center">
      <span class="sr-only">Loading</span>
      <div
        aria-hidden="true"
        class={cn(frameClass, "flex items-end justify-between p-4 pb-[calc(5rem+env(safe-area-inset-bottom,0px))]")}
      >
        <div class="flex w-60 max-w-[65%] flex-col gap-3">
          <Skeleton class="h-3 w-[45%]" />
          <Skeleton class="h-3 w-[90%]" />
          <Skeleton class="h-3 w-[70%]" />
        </div>
        <div class="flex flex-col gap-4">
          {Array.from({ length: 4 }, () => (
            <Skeleton class="size-11 rounded-full" />
          ))}
        </div>
      </div>
    </div>
  );
}
