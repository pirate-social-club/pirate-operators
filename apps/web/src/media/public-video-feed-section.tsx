import { memberFetch, videoReportLink } from "../live/member-service.ts";
import { createEffect, onCleanup, untrack } from "solid-js";
import {
  MEDIA_VERSION,
  type MediaFeedItem,
  type MediaFeedPage,
} from "../../../../packages/community-media/contracts.ts";
import type { ShellPublicVideo } from "../shell/interfaces.ts";
import { sameJson } from "../shell/renew-feed.ts";
import { publicReport } from "../../../../packages/community/public-report.ts";
import { reportContent } from "../shell/reference/community-share.ts";
import { PostedVideo } from "./posted-video.tsx";
import {
  createVideoModeration,
  type VideoModerationSession,
} from "./video-moderation.tsx";
import { VideoRevokeDialog } from "./video-revoke-dialog.tsx";

/** Pages read at once to reach as far back as the songs do, at most. */
const PAGES = 3;

interface VideoPage {
  readonly videos: readonly ShellPublicVideo[];
  readonly cursor: string | null;
}

/** Reads the public videos for the community feed and asks before one is
 * removed. The feed lists them among its songs.
 * Uses credentials: "omit" so public visibility never depends on an author session. */
export function PublicVideoFeedSection(props: {
  readonly refreshKey: number;
  readonly moderation?: VideoModerationSession | null;
  readonly onRevoked?: (id: string) => void;
  /** When the last song on show was published, in milliseconds, and whether
   * older ones can still be loaded. Videos older than that wait for them. */
  readonly songs?: { readonly last: number; readonly older: boolean };
  /** The videos, once read; none if they could not be, and undefined again when
   * this leaves the page. `more` reads the next page while there is one, and
   * says whether there is another. */
  readonly onVideos: (
    videos: readonly ShellPublicVideo[] | undefined,
    more?: () => Promise<boolean>,
  ) => void;
  /** Where the community takes reports. */
  readonly reportUrl?: string;
  readonly transport?: typeof fetch;
}) {
  const reportUrl = () => publicReport(props.reportUrl).reportUrl;
  const transport: typeof fetch = (input, init) =>
    (props.transport ?? fetch)(input, init);
  const onVideos = untrack(() => props.onVideos);
  let alive = true;
  let known = false;
  let reading: AbortController | undefined;
  let next: Promise<boolean> | undefined;
  /** Newest first, as far as they were read, and where the next page starts. */
  let read: readonly ShellPublicVideo[] = [];
  let cursor: string | null = null;
  onCleanup(() => {
    alive = false;
    reading?.abort();
    onVideos(undefined);
  });
  const songsEnd = () => untrack(() => props.songs?.last) ?? Infinity;
  const reached = (videos: readonly ShellPublicVideo[]) =>
    (videos.at(-1)?.readyAt ?? Infinity) <= songsEnd();
  function show() {
    const waits = untrack(() => props.songs?.older) ? songsEnd() : -Infinity;
    onVideos(
      read.filter((video) => video.readyAt >= waits),
      cursor === null ? undefined : more,
    );
  }
  async function page(
    from: string | null,
    signal: AbortSignal,
  ): Promise<VideoPage> {
    const response = await memberFetch(
      `/api/media/feed${from === null ? "" : `?cursor=${encodeURIComponent(from)}`}`,
      { credentials: "omit", cache: "no-store", signal },
      transport,
    );
    if (!response.ok) throw new Error("public_videos_unavailable");
    const value = (await response.json()) as MediaFeedPage;
    if (
      value.version !== MEDIA_VERSION ||
      !Array.isArray(value.items) ||
      (from !== null && value.cursor === from)
    )
      throw new Error("public_videos_invalid");
    return { videos: value.items.map(keptVideo), cursor: value.cursor ?? null };
  }
  /** From the newest one again, as far back as before. */
  async function load() {
    reading?.abort();
    const request = (reading = new AbortController());
    next = undefined;
    const before = read.length;
    try {
      let videos: ShellPublicVideo[] = [], from: string | null = null, pages = 0;
      do {
        // A later page that fails is asked for again at the end of the list.
        const answer: VideoPage | undefined = await page(from, request.signal).catch(
          (error: unknown) => {
            if (pages === 0) throw error;
            return undefined;
          },
        );
        if (!answer) break;
        videos = [...videos, ...answer.videos];
        from = answer.cursor;
        pages++;
      } while (from !== null && (videos.length < before || (pages < PAGES && !reached(videos))));
      if (!alive || reading !== request) return;
      known = true;
      read = videos;
      cursor = from;
      show();
    } catch {
      /* Fail closed when public media feed is unavailable. */
    } finally {
      // Videos that cannot be read are left out; what was on show stays.
      if (alive && reading === request && !known) onVideos([]);
    }
  }
  /** The next page, behind the ones on show, which stay as they are. */
  function more(): Promise<boolean> {
    const request = reading, from = cursor;
    if (!request || from === null) return Promise.resolve(false);
    return (next ??= page(from, request.signal)
      .then(
        (answer) => {
          if (!alive || reading !== request || cursor !== from) return false;
          const ids = new Set(read.map(({ id }) => id));
          read = [...read, ...answer.videos.filter(({ id }) => !ids.has(id))];
          cursor = answer.cursor;
          show();
          return cursor !== null;
        },
        () => false,
      )
      .finally(() => { next = undefined; }));
  }
  /** A video read again that has not changed stays the same object: its card is
   * rebuilt, and stops playing, when it is not. */
  const items = new WeakMap<ShellPublicVideo, MediaFeedItem>();
  const keptVideo = (item: MediaFeedItem): ShellPublicVideo => {
    const before = read.find(({ id }) => id === item.id);
    if (before && sameJson(items.get(before), item)) return before;
    const video = shownVideo(item);
    items.set(video, item);
    return video;
  };
  const shownVideo = (item: MediaFeedItem): ShellPublicVideo => ({
    id: item.id,
    title: item.title,
    authorId: item.authorId,
    readyAt: item.readyAt,
    picture: () => <PostedVideo item={item} />,
    menuActions: () => {
      const url = reportUrl();
      return [
        ...(moderation.allowed()
          ? [{
              label: "Remove video",
              disabled: moderation.pending(),
              run: () => moderation.requestRevoke(item),
            }]
          : []),
        ...(url
          ? [{
              label: "Report",
              run: () =>
                void reportContent(url, videoReportLink(item)),
            }]
          : []),
      ];
    },
  });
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
  // More songs are on show: so are the videos between them.
  createEffect(
    () => [props.songs?.last, props.songs?.older] as const,
    (_, before) => {
      if (!before || !known) return;
      show();
      void (async () => {
        for (let pages = 0; pages < PAGES && !reached(read) && (await more()); pages++);
      })();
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
