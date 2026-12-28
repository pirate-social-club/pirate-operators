// Shared lightweight loading frame for Song detail and Live watch routes so
// the entry bundle does not statically pull SongDetailScreen or SongPlayer.
import {
  IconArrowLeft,
  IconButton,
  MobilePageHeader,
  Spinner,
  cn,
} from "../design-system.ts";
import { WHOLE_PAGE_HEIGHT } from "../ui/error-state.tsx";

export function SongDetailLoading(props: {
  readonly communityName: string;
  readonly mainClass?: string;
  readonly onBack: () => void;
  readonly onOpenCommunity: () => void;
}) {
  return (
    <div class="w-full md:px-8">
      <main
        class={cn(
          "mx-auto w-full min-w-0 max-w-[640px] px-5 pt-[calc(env(safe-area-inset-top)+4.5rem)] pb-12 md:px-0 md:pt-6 md:pb-12",
          "[--state-above:calc(env(safe-area-inset-top)_+_4.5rem)] [--state-below:3rem] md:[--state-above:5rem]",
          props.mainClass,
        )}
        data-public-post-state="loading"
      >
        <MobilePageHeader
          class="md:hidden"
          density="compact"
          onBackClick={props.onBack}
          onTitleClick={props.onOpenCommunity}
          title={props.communityName}
          titleActionAriaLabel={`Open ${props.communityName}`}
          titleAvatarFallback={props.communityName}
          titleAvatarSeed={props.communityName}
        />
        <div
          class="hidden h-14 items-center gap-2 md:flex"
          data-post-page-header
        >
          <IconButton
            aria-label="Back"
            class="size-10"
            onClick={props.onBack}
            variant="ghost"
          >
            <IconArrowLeft class="size-5" />
          </IconButton>
        </div>
        <div
          role="status"
          aria-label="Loading post"
          class={cn(WHOLE_PAGE_HEIGHT, "flex items-center justify-center")}
        >
          <h1 class="sr-only">Loading post…</h1>
          <Spinner class="size-14 text-muted-foreground" decorative />
        </div>
      </main>
    </div>
  );
}
