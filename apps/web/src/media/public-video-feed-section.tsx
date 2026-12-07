import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { MEDIA_VERSION, type MediaFeedItem, type MediaFeedPage } from "../../../../packages/community-media/contracts.ts";
import { Card, CardContent, Type } from "../design-system.ts";

/** Signed-out public reference-video feed section inside CommunityPageShell.
 * Uses credentials: "omit" so public visibility never depends on an author session. */
export function PublicVideoFeedSection(props: { readonly refreshKey: number }) {
  const [items, setItems] = createSignal<MediaFeedItem[]>([]);
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  async function load() {
    try {
      const response = await fetch("/api/media/feed", {
        credentials: "omit",
        cache: "no-store",
      });
      if (!response.ok) return;
      const page = (await response.json()) as MediaFeedPage;
      if (!alive || page.version !== MEDIA_VERSION || !Array.isArray(page.items))
        return;
      setItems(page.items);
    } catch {
      /* Fail closed when public media feed is unavailable. */
    }
  }
  createEffect(
    () => props.refreshKey,
    () => {
      void load();
    },
  );
  return (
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
                <Type as="h3" variant="body-strong">
                  {item.title}
                </Type>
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
  );
}
