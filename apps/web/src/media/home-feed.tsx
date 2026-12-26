import { createEffect, createMemo, createSignal, lazy, onCleanup, Show } from "solid-js";
import { publicReport } from "../../../../packages/community/public-report.ts";
import { reportContent, shareCommunityLink } from "../shell/reference/community-share.ts";
import type { PublicLivePostView, PublicSongView } from "../api-contract.ts";
import { loadOnce } from "../live/load-once.ts";
import {
  DeferredFeatureBoundary,
  restoreFocus,
} from "../ui/deferred-feature-boundary.tsx";
import { mediaClient, type MediaFeedItem } from "./client.ts";
import type { SongIdentity } from "./feed-song.ts";
import type { AuthorJoin } from "../shell/decentralized-adapter.ts";
import type { KeptFeed } from "./kept-feed.ts";
import { MediaFeed, type FeedActivity } from "./MediaFeed.tsx";
import {
  createVideoModeration,
  type VideoModerationSession,
} from "./video-moderation.tsx";

const loadVideoRevokeDialog = loadOnce(() => import("./video-revoke-dialog.tsx"));
const LazyVideoRevokeDialog = lazy(loadVideoRevokeDialog, {
  export: "VideoRevokeDialog",
});

/** Home for a community that posts videos. */
export function HomeFeed(props: {
  communityId: string;
  songs: readonly PublicSongView[];
  /** As the community feed lists them. Home shows only one that is on, and its
   * replay in the same place if it ends meanwhile. */
  livePosts?: readonly PublicLivePostView[];
  /** How an author is shown: their name, picture and profile. */
  authorOf?: (authorId: string) => AuthorJoin | undefined;
  /** The video a shared link names. */
  linked?: string;
  onItems?: (items: readonly MediaFeedItem[]) => void;
  communityName?: string;
  activities: (postId: string) => readonly FeedActivity[];
  navigate: (href: string) => void;
  startAt?: string;
  kept?: KeptFeed;
  onVideo?: (id: string) => void;
  /** The first video has a frame to show, or there is none to wait for. */
  onShown?: () => void;
  /** The first active video has started advancing frames. */
  onMoving?: () => void;
  moreBelowHeader?: boolean;
  moderation?: VideoModerationSession | null;
  onRevoked?: (id: string) => void;
  /** Where the community takes reports. */
  reportUrl?: string;
  refreshKey?: number;
  transport?: typeof fetch;
}) {
  const transport: typeof fetch = (input, init) =>
    (props.transport ?? fetch)(input, init);
  const client = mediaClient(() => "", transport);
  type FeedSongModule = typeof import("./feed-song.ts");
  const BYTES32 = /^0x[0-9a-f]{64}$/;
  const [fallbackSong, setFallbackSong] = createSignal<{
    readonly mod: FeedSongModule;
    readonly identity: SongIdentity;
  } | null>(null);
  const [localRefresh, setLocalRefresh] = createSignal(0);
  const songIds = createMemo(
    () => new Set(props.songs.map((song) => song.manifest.postId)),
  );
  const legacyPosts = createMemo(() => {
    const loaded = fallbackSong();
    return loaded
      ? loaded.mod.postsBySongKey(loaded.identity, props.songs)
      : new Map<string, string>();
  });
  const directSongPostId = (item: MediaFeedItem) => {
    const normalized = item.songPostId?.toLowerCase();
    return normalized && BYTES32.test(normalized) ? normalized : undefined;
  };
  const moderation = createVideoModeration({
    session: () => props.moderation,
    transport,
    onRevoked: (id) => props.onRevoked?.(id),
    onRefresh: () => setLocalRefresh((v) => v + 1),
  });
  const [revokeLoaded, setRevokeLoaded] = createSignal(false, {
    ownedWrite: true,
  });
  let revokeReturnFocus: HTMLElement | undefined;
  createEffect(
    () => moderation.target() !== null,
    (open) => {
      if (!open) return;
      if (document.activeElement instanceof HTMLElement)
        revokeReturnFocus = document.activeElement;
      if (revokeLoaded()) return;
      let alive = true;
      void loadVideoRevokeDialog().then(
        () => {
          if (alive) setRevokeLoaded(true);
        },
        () => undefined,
      );
      return () => {
        alive = false;
      };
    },
  );
  const reportUrl = () => publicReport(props.reportUrl).reportUrl;
  const broadcast = createMemo<PublicLivePostView | undefined>((before) => {
    const listed = props.livePosts ?? [];
    return listed.find((post) => post.state === "live") ??
      listed.find((post) => post.postId === before?.postId && post.replay !== "ended");
  });
  let live = true;
  let taps = 0;
  let reading: Promise<ReadonlyMap<string, string>> | undefined;
  onCleanup(() => {
    live = false;
  });
  /** Fallback for older servers that omit `songPostId` on `/api/media/feed`.
   * Loaded on demand so `viem` stays out of Home's initial bundle. */
  const identify = () =>
    (reading ??= import("./feed-song.ts").then(
      async (mod) => {
        const found = await mod.readSongIdentity(props.communityId, transport);
        reading = undefined;
        if (live && found) setFallbackSong({ mod, identity: found });
        return found ? mod.postsBySongKey(found, props.songs) : new Map<string, string>();
      },
      () => {
        reading = undefined;
        return new Map<string, string>();
      },
    ));

  async function openSong(item: MediaFeedItem) {
    const tap = ++taps;
    const direct = directSongPostId(item);
    const postId = direct
      ? (songIds().has(direct) ? direct : undefined)
      : (legacyPosts().get(item.songKey) ??
          (await identify()).get(item.songKey));
    // Whoever has left, or tapped something else since, is not sent anywhere.
    if (!live || tap !== taps) return;
    props.navigate(postId ? `/#song-${postId}` : "/#/community");
  }

  return (
    <>
      <MediaFeed
        client={client}
        live={broadcast()}
        liveHost={broadcast()?.authorId && props.authorOf?.(broadcast()!.authorId!)?.handle}
        linked={props.linked}
        onItems={(items) => {
          props.onItems?.(items);
          if (items.some((item) => !directSongPostId(item))) void identify();
        }}
        authorOf={(item) => {
          const author = item.authorId && props.authorOf?.(item.authorId);
          if (!author || !author.handle) return undefined;
          const { handle, avatarSrc, href } = author;
          return { handle, avatarSrc, open: href ? () => props.navigate(href) : undefined };
        }}
        community={props.communityName}
        startAt={props.startAt}
        kept={props.kept}
        onVideo={(id) => {
          props.onVideo?.(id);
          const target = moderation.target();
          if (target && !revokeLoaded() && id !== target.id) {
            moderation.cancel();
          }
        }}
        onShown={props.onShown}
        onMoving={props.onMoving}
        activities={(item) => {
          const direct = directSongPostId(item);
          const postId = direct
            ? (songIds().has(direct) ? direct : undefined)
            : legacyPosts().get(item.songKey);
          return postId ? props.activities(postId) : [];
        }}
        onSong={(item) => void openSong(item)}
        onRevoke={
          moderation.allowed()
            ? (item) => moderation.requestRevoke(item)
            : undefined
        }
        onShare={(item) =>
          void shareCommunityLink(`${location.origin}/#video-${item.id}`, item.title)
        }
        onReport={
          reportUrl()
            ? (item) =>
                void reportContent(
                  reportUrl()!,
                  new URL(item.playbackUrl, location.origin).href,
                )
            : undefined
        }
        onBrowse={() => props.navigate("/#/community")}
        moreBelowHeader={props.moreBelowHeader}
        refreshKey={(props.refreshKey ?? 0) + localRefresh()}
      />
      <Show when={moderation.target() !== null || revokeLoaded()}>
        <DeferredFeatureBoundary
          feature="Remove video"
          loadingFallback={null}
          exitLabel="Close"
          onError={() => queueMicrotask(() => setRevokeLoaded(false))}
          onExit={() => {
            setRevokeLoaded(false);
            moderation.cancel();
            restoreFocus(revokeReturnFocus);
          }}
          class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
        >
          <LazyVideoRevokeDialog
            target={moderation.target()}
            authorHandle={(() => {
              const target = moderation.target();
              return target?.authorId
                ? props.authorOf?.(target.authorId)?.handle
                : undefined;
            })()}
            pending={moderation.pending()}
            error={moderation.error()}
            returnFocus={() =>
              revokeReturnFocus?.isConnected ? revokeReturnFocus : undefined
            }
            onCancel={moderation.cancel}
            onConfirm={() => void moderation.confirm()}
          />
        </DeferredFeatureBoundary>
      </Show>
    </>
  );
}
