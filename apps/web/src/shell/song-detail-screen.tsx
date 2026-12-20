import { createMemo, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  Avatar,
  Card,
  CardContent,
  CommunityAvatar,
  IconArrowLeft,
  IconButton,
  MobilePageHeader,
  Type,
  buttonVariants,
  cn,
} from "../design-system.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { SongPlayer } from "./reference/song-player.tsx";
import {
  ContentOverflowMenu,
  type ContentAction,
} from "./reference/content-overflow-menu.tsx";
import { compactRelativeTime } from "./reference/relative-time.ts";
import type { CommunityPost } from "./reference/community-model.ts";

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
  /** Optional relative age label override (used by stories; live derives from publishedAt). */
  readonly ageLabel?: string;
  readonly loading?: boolean;
  readonly error?: boolean;
  readonly activities?: readonly SongDetailActivity[];
  readonly discussion?: JSX.Element;
  readonly menuActions?: readonly ContentAction[];
  readonly cardActions?: JSX.Element;
  readonly crossOrigin?: "anonymous" | "use-credentials";
  readonly extraContent?: JSX.Element;
  /** Optional class override on `<main>` (e.g., mirror top offset adjustment). */
  readonly mainClass?: string;
  readonly onBack: () => void;
  readonly onOpenCommunity: () => void;
  readonly onRetry?: () => void;
}

export function SongDetailScreen(props: SongDetailScreenProps) {
  // Reading a JSX getter twice can create two forms with different focus targets.
  const discussion = createMemo(() => props.discussion);
  const cardActions = createMemo(() => props.cardActions);
  const communityHref = () => props.communityHref ?? "/#/community";
  const state = () =>
    props.loading
      ? "loading"
      : props.post
        ? "content"
        : props.error
          ? "error"
          : "unavailable";
  const activities = () => props.activities ?? [];
  const headerMenuActions = () =>
    props.post &&
    !props.loading &&
    !props.post.authorHandle?.trim() &&
    props.menuActions?.length
      ? props.menuActions
      : undefined;

  return (
    <div class="w-full md:px-8">
      <main
        class={cn(
          "mx-auto w-full min-w-0 max-w-[640px] px-5 pt-[calc(env(safe-area-inset-top)+4.5rem)] md:px-0 md:pt-6 md:pb-12",
          discussion() ? "pb-24" : "pb-12",
          props.mainClass,
        )}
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
          titleAvatarSeed={props.communityName}
          trailingAction={
            <Show when={headerMenuActions()}>
              {(actions) => (
                <ContentOverflowMenu
                  inline
                  label="Post options"
                  actions={actions()}
                />
              )}
            </Show>
          }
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
          <Show when={headerMenuActions()}>
            {(actions) => (
              <div class="ml-auto flex shrink-0 items-center">
                <ContentOverflowMenu
                  inline
                  label="Post options"
                  actions={actions()}
                />
              </div>
            )}
          </Show>
        </div>

        <Show
          when={!props.loading}
          fallback={
            <Card>
              <CardContent class="p-6">
                <div role="status">
                  <Type as="h1" variant="body">Loading song…</Type>
                </div>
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
            {(song) => {
              const title = () => song().mediaTitle ?? song().title;
              const authorHandle = () => song().authorHandle?.trim() || undefined;
              const age = () =>
                props.ageLabel ?? compactRelativeTime(song().publishedAt ?? "");
              const caption = () => {
                const body = song().body.trim();
                return body && body !== title() ? body : undefined;
              };

              return (
                <div class="flex min-w-0 flex-col">
                  <article
                    class={cn(
                      "flex min-w-0 flex-col gap-3",
                      discussion() ? "border-b border-border-soft pb-5" : "pb-5",
                    )}
                    data-community-post={song().id}
                    lang={props.language}
                  >
                    <Show when={authorHandle()}>
                      {(handle) => (
                        <div class="flex items-center gap-2">
                          <CommunityAvatar
                            avatarSrc={song().authorAvatarSrc}
                            communityId={song().authorPersonaId ?? song().id}
                            displayName={handle()}
                            size="xs"
                          />
                          <span class="min-w-0 truncate text-sm leading-5 font-medium text-foreground">
                            <Show when={song().authorHref} fallback={handle()}>
                              {(href) => (
                                <a href={href()} class="hover:underline">
                                  {handle()}
                                </a>
                              )}
                            </Show>
                          </span>
                          <Show when={age()}>
                            {(ageText) => (
                              <span class="shrink-0 text-sm leading-5 text-muted-foreground">
                                <Show
                                  when={song().publishedAt}
                                  fallback={ageText()}
                                >
                                  <time
                                    datetime={song().publishedAt}
                                    title={new Date(
                                      song().publishedAt!,
                                    ).toUTCString()}
                                  >
                                    {ageText()}
                                  </time>
                                </Show>
                              </span>
                            )}
                          </Show>
                          <div class="ml-auto flex shrink-0 items-center">
                            <ContentOverflowMenu
                              inline
                              label="Post options"
                              actions={props.menuActions}
                            />
                          </div>
                        </div>
                      )}
                    </Show>

                    <Show when={caption()}>
                      {(text) => (
                        <p class="whitespace-pre-wrap break-words text-base leading-6 text-foreground">
                          {text()}
                        </p>
                      )}
                    </Show>

                    <SongPlayer
                      compact
                      variant="tile"
                      postId={song().id}
                      title={title()}
                      artist={song().mediaArtist}
                      artworkSrc={song().mediaSrc}
                      cacheAccess={false}
                      crossOrigin={props.crossOrigin}
                      readAccess={song().readPlayback}
                    />

                    <Show when={cardActions()}>
                      <div
                        class="flex flex-wrap items-center gap-2 pt-1"
                        role="group"
                        aria-label="Post actions"
                      >
                        {cardActions()}
                      </div>
                    </Show>

                    <Show when={activities().length > 0}>
                      <nav
                        aria-label="Song activities"
                        class={
                          activities().length === 1
                            ? "grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2"
                            : "grid grid-cols-2 gap-3 pt-1"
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

                    {props.extraContent}
                  </article>

                  {discussion()}
                </div>
              );
            }}
          </Show>
        </Show>
      </main>
    </div>
  );
}
