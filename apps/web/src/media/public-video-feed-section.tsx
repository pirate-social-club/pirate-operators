import { createEffect, onCleanup, untrack } from "solid-js";
import { MEDIA_VERSION, type MediaFeedPage } from "../../../../packages/community-media/contracts.ts";
import type { ShellPublicVideo } from "../shell/interfaces.ts";
import { PostedVideo } from "./posted-video.tsx";
import {
  createVideoModeration,
  VideoRevokeDialog,
  type VideoModerationSession,
} from "./video-moderation.tsx";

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
