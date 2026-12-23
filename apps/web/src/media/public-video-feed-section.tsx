import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { MEDIA_VERSION, type MediaFeedItem, type MediaFeedPage } from "../../../../packages/community-media/contracts.ts";
import { publicReport } from "../../../../packages/community/public-report.ts";
import { ContentOverflowMenu } from "../shell/reference/content-overflow-menu.tsx";
import { reportContent } from "../shell/reference/community-more-menu.tsx";
import { Button, Card, CardContent, Type } from "../design-system.ts";
import {
  createVideoModeration,
  VideoRevokeDialog,
  type VideoModerationSession,
} from "./video-moderation.tsx";

function ReferenceVideo(props: { readonly item: MediaFeedItem }) {
  let video: HTMLVideoElement | undefined;
  // Out of the page alone, it would go on downloading.
  onCleanup(() => {
    video?.removeAttribute("src");
    video?.load();
  });
  return (
    <video
      ref={(element) => { video = element; }}
      aria-label={`Reference dance for ${props.item.title}`}
      class="w-full rounded-md bg-muted"
      controls
      playsinline
      preload="metadata"
      src={props.item.playbackUrl}
    />
  );
}

/** Signed-out public reference-video feed section inside CommunityPageShell.
 * Uses credentials: "omit" so public visibility never depends on an author session. */
export function PublicVideoFeedSection(props: {
  readonly refreshKey: number;
  readonly moderation?: VideoModerationSession | null;
  readonly onRevoked?: (id: string) => void;
  /** How many videos are on show, after every read. */
  readonly onCount?: (count: number) => void;
  /** Where the community takes reports. */
  readonly reportUrl?: string;
  readonly transport?: typeof fetch;
}) {
  const reportUrl = () => publicReport(props.reportUrl).reportUrl;
  const [items, setItems] = createSignal<MediaFeedItem[]>([]);
  const transport: typeof fetch = (input, init) =>
    (props.transport ?? fetch)(input, init);
  let alive = true;
  let loadGeneration = 0;
  let count = 0;
  let reading: AbortController | undefined;
  onCleanup(() => {
    alive = false;
    reading?.abort();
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
      setItems(page.items);
      count = page.items.length;
    } catch {
      /* Fail closed when public media feed is unavailable. */
    } finally {
      // Videos that cannot be read are left out; what was on show stays.
      if (alive && gen === loadGeneration) props.onCount?.(count);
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
                    <Show when={reportUrl()}>
                      {(url) => (
                        <ContentOverflowMenu
                          inline
                          label={`More options for ${item.title}`}
                          actions={[
                            {
                              label: "Report",
                              run: () =>
                                void reportContent(
                                  url(),
                                  new URL(item.playbackUrl, location.origin).href,
                                ),
                            },
                          ]}
                        />
                      )}
                    </Show>
                  </div>
                  <ReferenceVideo item={item} />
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
