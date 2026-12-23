import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import { MEDIA_VERSION, type MediaFeedItem, type MediaFeedPage } from "../../../../packages/community-media/contracts.ts";
import { IconPlay } from "../design-system.ts";
import type { ShellPublicVideo } from "../shell/interfaces.ts";
import {
  createVideoModeration,
  VideoRevokeDialog,
  type VideoModerationSession,
} from "./video-moderation.tsx";

/** Paper draws the first picture with a play mark and the song's name on it.
 * The browser's own controls take over once it has been played. */
export function PostedVideo(props: { readonly item: Pick<MediaFeedItem, "id" | "title" | "playbackUrl"> }) {
  let video: HTMLVideoElement | undefined;
  const [played, setPlayed] = createSignal(false);
  // Out of the page alone, it would go on downloading.
  onCleanup(() => {
    video?.removeAttribute("src");
    video?.load();
  });
  return (
    <div class="relative size-full" data-media-post={props.item.id}>
      <video
        ref={(element) => { video = element; }}
        aria-label={props.item.title}
        class="size-full object-cover"
        controls={played()}
        onPlay={() => setPlayed(true)}
        playsinline
        preload="metadata"
        src={props.item.playbackUrl}
      />
      <Show when={!played()}>
        <button
          type="button"
          aria-label={`Play ${props.item.title}`}
          class="absolute inset-0 grid place-items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => {
            // A refusal leaves the browser's own controls to press.
            setPlayed(true);
            video?.focus();
            void video?.play().catch(() => {});
          }}
        >
          <span aria-hidden="true" class="grid size-14 place-items-center rounded-full bg-black/60 text-white">
            <IconPlay class="size-6" />
          </span>
          <span aria-hidden="true" class="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/70 to-transparent px-3 pb-3 pt-8 text-start text-sm text-white">
            {props.item.title}
          </span>
        </button>
      </Show>
    </div>
  );
}

/** Reads the public videos for the community feed and asks before one is
 * removed. The feed lists them among its songs.
 * Uses credentials: "omit" so public visibility never depends on an author session. */
export function PublicVideoFeedSection(props: {
  readonly refreshKey: number;
  readonly moderation?: VideoModerationSession | null;
  readonly onRevoked?: (id: string) => void;
  /** The videos, once known; undefined again when this leaves the page. */
  readonly onVideos: (videos: readonly ShellPublicVideo[] | undefined) => void;
  readonly transport?: typeof fetch;
}) {
  const transport: typeof fetch = (input, init) =>
    (props.transport ?? fetch)(input, init);
  const onVideos = untrack(() => props.onVideos);
  let alive = true;
  let loadGeneration = 0;
  let reading: AbortController | undefined;
  onCleanup(() => {
    alive = false;
    reading?.abort();
    onVideos(undefined);
  });
  async function load() {
    const gen = ++loadGeneration;
    reading?.abort();
    reading = new AbortController();
    try {
      const response = await transport("/api/media/feed", {
        credentials: "omit",
        cache: "no-store",
        signal: reading.signal,
      });
      if (!response.ok) return;
      const page = (await response.json()) as MediaFeedPage;
      if (
        !alive ||
        gen !== loadGeneration ||
        page.version !== MEDIA_VERSION ||
        !Array.isArray(page.items)
      )
        return;
      onVideos(page.items.map((item) => ({
        id: item.id,
        title: item.title,
        authorId: item.authorId,
        readyAt: item.readyAt,
        picture: () => <PostedVideo item={item} />,
        menuActions: () =>
          moderation.allowed()
            ? [{
                label: "Remove video",
                disabled: moderation.pending(),
                run: () => moderation.requestRevoke(item),
              }]
            : [],
      })));
    } catch {
      /* Fail closed when public media feed is unavailable. */
    }
  }
  const moderation = createVideoModeration({
    session: () => props.moderation,
    transport,
    onRevoked: (id) => props.onRevoked?.(id),
    onRefresh: () => void load(),
  });
  createEffect(
    () => props.refreshKey,
    () => {
      void load();
    },
  );
  return (
    <VideoRevokeDialog
      target={moderation.target()}
      pending={moderation.pending()}
      error={moderation.error()}
      onCancel={moderation.cancel}
      onConfirm={() => void moderation.confirm()}
    />
  );
}
