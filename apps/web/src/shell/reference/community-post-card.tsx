import { memberGeneration, publicService } from "../../live/member-service.ts";
import { liveUnavailable } from "../../live/unavailable.tsx";
import { LivePostBody } from "../live-post-card.tsx";
// Independently owned presentation from src/features/community/page-shell/page-shell.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Exact extraction/adapter boundaries: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { CommunityAvatar, IconMusicNote, Type } from "../../design-system.ts";
import type { LocaleCode } from "../../locale.ts";
import { SongPlayer } from "./song-player.tsx";
import {
  ContentOverflowMenu,
  type ContentAction,
} from "./content-overflow-menu.tsx";
import { compactRelativeTime } from "./relative-time.ts";
import type { CommunityPost } from "./community-model.ts";
export const communityFeedListClass =
  "flex flex-col [&>*:first-child_[data-community-post]]:pt-0 [&>[data-community-post]:first-child]:pt-0 [&>*:last-child_[data-community-post]]:border-b-0 [&>[data-community-post]:last-child]:border-b-0";
function SongPost(props: {
  post: CommunityPost;
  titleHref?: string;
  nativeNavigation?: boolean;
  detail?: boolean;
  crossOrigin?: "anonymous" | "use-credentials";
  isolatePlayback?: boolean;
  locale?: LocaleCode;
}) {
  // Paper draws a song on a post as the song tile.
  return (
    <SongPlayer
      compact
      variant="tile"
      listed={!props.detail}
      postId={props.post.id}
      title={props.post.mediaTitle ?? props.post.title}
      artist={props.post.mediaArtist}
      artworkSrc={props.post.mediaSrc}
      titleHref={props.titleHref}
      nativeNavigation={props.nativeNavigation}
      cacheAccess={false}
      crossOrigin={props.crossOrigin}
      locale={props.locale}
      readAccess={props.post.readPlayback}
    />
  );
}

export function CommunityPostCard(props: {
  post: CommunityPost;
  communityId?: string;
  titleHref?: string;
  nativeNavigation?: boolean;
  actions?: JSX.Element;
  menuActions?: readonly ContentAction[];
  flush?: boolean;
  detail?: boolean;
  crossOrigin?: "anonymous" | "use-credentials";
  isolatePlayback?: boolean;
  locale?: LocaleCode;
}) {
  const author = () => props.post.authorHandle ?? "Unknown author";
  return (
    <article
      class={
        props.flush
          ? "relative flex flex-col gap-3"
          : "relative flex flex-col gap-3 border-b border-border-soft py-5"
      }
      data-community-post={props.post.id}
    >
      <div class="flex items-center gap-2">
        <CommunityAvatar
          avatarSrc={props.post.authorAvatarSrc}
          communityId={props.post.authorPersonaId ?? props.post.id}
          displayName={author()}
          size="xs"
        />
        <Type
          as="span"
          class="min-w-0 truncate text-sm leading-5"
          variant="label"
        >
          <Show when={props.post.authorHref} fallback={author()}>
            {(href) => (
              <a href={href()} class="relative z-10 hover:underline">
                {author()}
              </a>
            )}
          </Show>
        </Type>
        <Show when={compactRelativeTime(props.post.publishedAt ?? "")}>
          {(age) => (
            <Type as="span" class="shrink-0 text-sm" variant="caption">
              <time
                datetime={props.post.publishedAt}
                title={new Date(props.post.publishedAt!).toUTCString()}
              >
                {age()}
              </time>
            </Type>
          )}
        </Show>
        <div class="relative z-10 ms-auto flex shrink-0 items-center">
          <ContentOverflowMenu
            inline
            label="Post options"
            actions={props.menuActions}
          />
        </div>
      </div>
      <Show when={props.post.live}>
        {(live) => (
          <>
            <Type class="break-words text-xl leading-7" variant="h3">
              <Show when={(!publicService || !!memberGeneration) && props.titleHref} fallback={live().title}>
                {(href) => (
                  <a
                    href={href()}
                    rel={props.nativeNavigation ? "external" : undefined}
                    class="hover:underline after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                  >
                    {live().title}
                  </a>
                )}
              </Show>
            </Type>
            {publicService && !memberGeneration
              ? <p class="text-[15px] text-muted-foreground">{liveUnavailable}</p>
              : <LivePostBody live={live()} />}
          </>
        )}
      </Show>
      <Show when={props.post.kind === "video" && !props.post.live}>
        <Show when={props.post.body.trim()}>
          {(body) => (
            <Type variant="body">
              <Show when={props.titleHref} fallback={body()}>
                {(href) => (
                  <a
                    href={href()}
                    rel={props.nativeNavigation ? "external" : undefined}
                    class="hover:underline after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                  >
                    {body()}
                  </a>
                )}
              </Show>
            </Type>
          )}
        </Show>
        <Show when={!props.post.body.trim() && props.titleHref}>
          {(href) => (
            <a
              class="sr-only"
              href={href()}
              rel={props.nativeNavigation ? "external" : undefined}
            >
              Open video post
            </a>
          )}
        </Show>
        <Show when={props.post.kind === "video" ? props.post : undefined}>
          {(video) => (
            <div
              class="relative z-10 flex h-[448px] w-full justify-center overflow-hidden rounded-xl bg-muted"
              data-community-video={video().id}
            >
              {video().video}
            </div>
          )}
        </Show>
      </Show>
      <Show when={props.post.kind !== "video"}>
        <Show
          when={props.post.kind === "song"}
          fallback={
            <>
              <Type
                as={props.detail ? "h1" : undefined}
                class={props.detail ? "break-words leading-7" : undefined}
                variant="h3"
              >
                <Show when={props.titleHref} fallback={props.post.title}>
                  {(href) => (
                    <a
                      href={href()}
                      aria-label={
                        props.post.title.trim()
                          ? undefined
                          : props.post.body
                              .trim()
                              .replace(/\s+/gu, " ")
                              .slice(0, 120) || "Open post"
                      }
                      rel={props.nativeNavigation ? "external" : undefined}
                      class="hover:underline after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                    >
                      {props.post.title}
                    </a>
                  )}
                </Show>
              </Type>
              <Show when={!props.detail || props.post.body.trim()}>
                <Type
                  as={props.detail ? "p" : undefined}
                  class={
                    props.detail ? "whitespace-pre-wrap break-words" : undefined
                  }
                  variant="body"
                >
                  {props.post.body}
                </Type>
              </Show>
            </>
          }
        >
          {/* The card names the song and the player plays it; a body that only
            repeats the song title is not commentary and is not shown. */}
          <Show
            when={
              props.post.body &&
              props.post.body !== (props.post.mediaTitle ?? props.post.title)
            }
          >
            <Type variant="body">{props.post.body}</Type>
          </Show>
          <SongPost
            post={props.post}
            titleHref={props.titleHref}
            nativeNavigation={props.nativeNavigation}
            detail={props.detail}
            crossOrigin={props.crossOrigin}
            isolatePlayback={props.isolatePlayback}
            locale={props.locale}
          />
        </Show>
      </Show>
      <div
        class={props.titleHref ? "relative z-10 w-fit max-w-full" : undefined}
      >
        <Show when={props.actions}>
          <div
            class="flex flex-wrap items-center gap-2 pt-1"
            role="group"
            aria-label="Post actions"
          >
            {props.actions}
          </div>
        </Show>
      </div>
    </article>
  );
}
