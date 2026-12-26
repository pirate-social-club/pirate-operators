// Shared lightweight loading frame for Song detail and Live watch routes so
// the entry bundle does not statically pull SongDetailScreen or SongPlayer.
import {
  Avatar,
  IconArrowLeft,
  IconButton,
  MobilePageHeader,
  Spinner,
  cn,
} from "../design-system.ts";
import { WHOLE_PAGE_HEIGHT } from "../ui/error-state.tsx";

export function SongDetailLoading(props: {
  readonly communityName: string;
  readonly communityHref?: string;
  readonly mainClass?: string;
  readonly onBack: () => void;
  readonly onOpenCommunity: () => void;
}) {
  const communityHref = () => props.communityHref ?? "/#/community";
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
          <a
            class="flex min-w-0 items-center gap-2 rounded-full hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            href={communityHref()}
            onClick={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              props.onOpenCommunity();
            }}
          >
            <Avatar
              class="text-xs leading-3"
              fallback={props.communityName}
              fallbackSeed={props.communityName}
              size="xs"
            />
            <span class="truncate text-base leading-6 font-semibold text-foreground">
              {props.communityName}
            </span>
          </a>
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
