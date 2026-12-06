import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  Avatar,
  Card,
  CardContent,
  ErrorState,
  IconArrowLeft,
  IconButton,
  MobilePageHeader,
  Type,
  buttonVariants,
} from "../design-system.ts";
import { CommunityPostCard } from "./reference/community-post-card.tsx";
import type { CommunityPost } from "./reference/community-model.ts";
import type { ContentAction } from "./reference/content-overflow-menu.tsx";

export interface SongDetailActivity {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly onClick: (href: string) => void;
}

export interface SongDetailScreenProps {
  readonly communityName: string;
  readonly communityHref?: string;
  readonly post?: CommunityPost;
  readonly language?: string;
  readonly lyricsText?: string;
  readonly loading?: boolean;
  readonly error?: boolean;
  readonly activities?: readonly SongDetailActivity[];
  readonly menuActions?: readonly ContentAction[];
  readonly cardActions?: JSX.Element;
  readonly titleHref?: string;
  readonly nativeNavigation?: boolean;
  readonly crossOrigin?: "anonymous" | "use-credentials";
  readonly extraContent?: JSX.Element;
  readonly onBack: () => void;
  readonly onOpenCommunity: () => void;
  readonly onRetry?: () => void;
}

/**
 * Reusable song detail screen driven by plain data and callbacks.
 * Shared across the canonical app and Storybook; keeps no live-app or
 * session dependency so standalone mirrors can adopt it directly.
 */
export function SongDetailScreen(props: SongDetailScreenProps) {
  const communityHref = () => props.communityHref ?? "/#/";
  const state = () =>
    props.loading
      ? "loading"
      : props.post
        ? "content"
        : props.error
          ? "error"
          : "unavailable";
  const activities = () => props.activities ?? [];

  return (
    <main
      class="mx-auto w-full min-w-0 max-w-[704px] px-5 pt-[calc(env(safe-area-inset-top)+4.5rem)] pb-12 md:px-8 md:pb-12 md:pt-6"
      data-public-post-state={state()}
    >
      <MobilePageHeader
        class="md:hidden"
        density="compact"
        onBackClick={props.onBack}
        onTitleClick={props.onOpenCommunity}
        title={props.communityName}
        titleActionAriaLabel={`Open ${props.communityName}`}
        titleAvatarFallback={props.communityName}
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
            size="xs"
          />
          <span class="truncate text-base font-semibold leading-6 text-foreground">
            {props.communityName}
          </span>
        </a>
      </div>

      <Show
        when={!props.loading}
        fallback={
          <Card>
            <CardContent class="p-6">
              <Type aria-live="polite" role="status" variant="body">
                Loading song…
              </Type>
            </CardContent>
          </Card>
        }
      >
        <Show
          when={props.post}
          fallback={
            <Card>
              <CardContent class="p-6">
                <Show
                  when={props.error}
                  fallback={
                    <ErrorState
                      headingLevel="h1"
                      title="Post unavailable"
                      description="This song is not in this community right now."
                      tone="blocked"
                      primaryAction={{
                        label: "Go home",
                        href: communityHref(),
                      }}
                    />
                  }
                >
                  <ErrorState
                    error
                    headingLevel="h1"
                    title="Song temporarily unavailable"
                    description="The community could not be reached. Try again in a moment."
                    tone="retryable"
                    primaryAction={
                      props.onRetry
                        ? { label: "Try again", onClick: props.onRetry }
                        : undefined
                    }
                    secondaryAction={{
                      label: "Go home",
                      href: communityHref(),
                    }}
                  />
                </Show>
              </CardContent>
            </Card>
          }
        >
          {(song) => (
            <article class="min-w-0" lang={props.language}>
              <div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5 border-b border-border-soft pb-6">
                <CommunityPostCard
                  flush
                  detail
                  post={song()}
                  titleHref={props.titleHref}
                  nativeNavigation={props.nativeNavigation}
                  actions={props.cardActions}
                  crossOrigin={props.crossOrigin}
                  menuActions={props.menuActions}
                />
                <Show when={activities().length > 0}>
                  <nav
                    aria-label="Song activities"
                    class={
                      activities().length === 1
                        ? "grid grid-cols-1 gap-3 sm:grid-cols-2"
                        : "grid grid-cols-2 gap-3"
                    }
                  >
                    <For each={activities()}>
                      {(activity) => (
                        <a
                          class={buttonVariants({
                            variant: "secondary",
                            class: "min-w-0 justify-center",
                          })}
                          href={activity.href}
                          onClick={(event) => {
                            event.preventDefault();
                            activity.onClick(event.currentTarget.href);
                          }}
                        >
                          {activity.label}
                        </a>
                      )}
                    </For>
                  </nav>
                </Show>
                <Show when={props.lyricsText}>
                  {(lyrics) => (
                    <section aria-label="Lyrics" class="space-y-2 pt-1">
                      <Type
                        as="p"
                        variant="body"
                        class="whitespace-pre-wrap break-words leading-relaxed text-foreground/95"
                      >
                        {lyrics()}
                      </Type>
                    </section>
                  )}
                </Show>
                {props.extraContent}
              </div>
            </article>
          )}
        </Show>
      </Show>
    </main>
  );
}
