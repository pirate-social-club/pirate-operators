import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { MEDIA_VERSION, type MediaFeedItem, type MediaFeedPage } from "../../../../packages/community-media/contracts.ts";
import { Button, Card, CardContent, Type } from "../design-system.ts";
import {
  createVideoModeration,
  VideoRevokeDialog,
  type VideoModerationSession,
} from "./video-moderation.tsx";

/** Signed-out public reference-video feed section inside CommunityPageShell.
 * Uses credentials: "omit" so public visibility never depends on an author session. */
export function PublicVideoFeedSection(props: {
  readonly refreshKey: number;
  readonly moderation?: VideoModerationSession | null;
  readonly onRevoked?: (id: string) => void;
  readonly transport?: typeof fetch;
}) {
  const [items, setItems] = createSignal<MediaFeedItem[]>([]);
  const transport: typeof fetch = (input, init) =>
    (props.transport ?? fetch)(input, init);
  let alive = true;
  let loadGeneration = 0;
  onCleanup(() => {
    alive = false;
  });
  async function load() {
    const gen = ++loadGeneration;
    try {
      const response = await transport("/api/media/feed", {
        credentials: "omit",
        cache: "no-store",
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
      setItems(page.items);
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
    <>
      <Show when={items().length > 0}>
        <section
          aria-label="Reference dance videos"
          class="flex flex-col gap-3 px-4 py-2"
          data-public-video-feed="ready"
        >
          <Type as="h2" variant="h4">
            Reference dances
          </Type>
          <For each={items()}>
            {(item) => (
              <Card data-media-post={item.id}>
                <CardContent class="flex flex-col gap-2 p-3">
                  <div class="flex items-center justify-between gap-2">
                    <Type as="h3" variant="body-strong">
                      {item.title}
                    </Type>
                    <Show when={moderation.allowed()}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={moderation.pending()}
                        onClick={() => moderation.requestRevoke(item)}
                      >
                        Remove video
                      </Button>
                    </Show>
                  </div>
                  <video
                    aria-label={`Reference dance for ${item.title}`}
                    class="w-full rounded-md bg-muted"
                    controls
                    playsinline
                    preload="metadata"
                    src={item.playbackUrl}
                  />
                </CardContent>
              </Card>
            )}
          </For>
        </section>
      </Show>
      <VideoRevokeDialog
        target={moderation.target()}
        pending={moderation.pending()}
        error={moderation.error()}
        onCancel={moderation.cancel}
        onConfirm={() => void moderation.confirm()}
      />
    </>
  );
}
