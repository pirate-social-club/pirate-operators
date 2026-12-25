import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { publicReport } from "../../../../packages/community/public-report.ts";
import { reportContent, shareCommunityLink } from "../shell/reference/community-more-menu.tsx";
import type { PublicLivePostView, PublicSongView } from "../api-contract.ts";
import { mediaClient, type MediaFeedItem } from "./client.ts";
import {
  readSongIdentity,
  songIdentityFromSongs,
  type SongIdentity,
} from "./feed-song-identity.ts";

let songKeyMapperLoad: Promise<typeof import("./feed-song.ts")["postsBySongKey"]> | undefined;
function loadPostsBySongKey() {
  return (songKeyMapperLoad ??= import("./feed-song.ts")
    .then((mod) => mod.postsBySongKey)
    .catch((error) => {
      songKeyMapperLoad = undefined;
      throw error;
    }));
}
import type { AuthorJoin } from "../shell/decentralized-adapter.ts";
import type { KeptFeed } from "./kept-feed.ts";
import { MediaFeed, type FeedActivity } from "./MediaFeed.tsx";
import {
  createVideoModeration,
  VideoRevokeDialog,
  type VideoModerationSession,
} from "./video-moderation.tsx";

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
  moreBelowHeader?: boolean;
  moderation?: VideoModerationSession | null;
  onRevoked?: (id: string) => void;
  /** Where the community takes reports. */
  reportUrl?: string;
  refreshKey?: number;
  transport?: typeof fetch;
}) {
  const transport: typeof fetch = props.transport
    ? (input, init) => props.transport!(input, init)
    : fetch;
  const client = mediaClient(() => "", transport);
  const derivedIdentity = createMemo(() =>
    songIdentityFromSongs(props.communityId, props.songs),
  );
  const [fetchedIdentity, setFetchedIdentity] = createSignal<SongIdentity | null>(null);
  const identity = () => derivedIdentity() ?? fetchedIdentity();
  const [songKeyMapper, setSongKeyMapper] = createSignal<
    typeof import("./feed-song.ts")["postsBySongKey"] | null
  >(null);
  const [localRefresh, setLocalRefresh] = createSignal(0);
  const posts = createMemo<ReadonlyMap<string, string>>(() => {
    const map = songKeyMapper();
    return map ? map(identity(), props.songs) : new Map();
  });
  const moderation = createVideoModeration({
    session: () => props.moderation,
    transport,
    onRevoked: (id) => props.onRevoked?.(id),
    onRefresh: () => setLocalRefresh((v) => v + 1),
  });
  const reportUrl = () => publicReport(props.reportUrl).reportUrl;
  const broadcast = createMemo<PublicLivePostView | undefined>((before) => {
    const listed = props.livePosts ?? [];
    return listed.find((post) => post.state === "live") ??
      listed.find((post) => post.postId === before?.postId && post.replay !== "ended");
  });
  let live = true;
  let taps = 0;
  let reading: Promise<SongIdentity | null> | undefined;
  let mapperRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let mapperRetryAttempts = 0;
  const MAPPER_RETRY_DELAYS_MS = [1_500, 4_000] as const;
  const requestSongKeyMapper = () => {
    if (!live || songKeyMapper() !== null) return;
    void loadPostsBySongKey()
      .then((fn) => {
        if (!live) return;
        if (mapperRetryTimer !== undefined) {
          clearTimeout(mapperRetryTimer);
          mapperRetryTimer = undefined;
        }
        mapperRetryAttempts = 0;
        setSongKeyMapper(() => fn);
      })
      .catch(() => {
        if (!live || songKeyMapper() !== null || mapperRetryTimer !== undefined) return;
        const delay = MAPPER_RETRY_DELAYS_MS[mapperRetryAttempts];
        if (delay === undefined) return;
        mapperRetryAttempts++;
        mapperRetryTimer = setTimeout(() => {
          mapperRetryTimer = undefined;
          requestSongKeyMapper();
        }, delay);
      });
  };
  const onOnline = () => {
    if (props.songs.length > 0 && identity() && songKeyMapper() === null) {
      mapperRetryAttempts = 0;
      requestSongKeyMapper();
    }
  };
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  onCleanup(() => {
    live = false;
    if (mapperRetryTimer !== undefined) {
      clearTimeout(mapperRetryTimer);
      mapperRetryTimer = undefined;
    }
    if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
  });
  /** Asked again after a failure, so one lost answer does not unlink every song. */
  const identify = () => {
    const known = derivedIdentity();
    if (known) return Promise.resolve(known);
    return (reading ??= readSongIdentity(props.communityId, transport).then((found) => {
      reading = undefined;
      if (live) setFetchedIdentity(found);
      return found;
    }));
  };
  createEffect(
    () =>
      [
        props.songs.length > 0,
        derivedIdentity(),
        fetchedIdentity(),
        songKeyMapper() !== null,
      ] as const,
    ([hasSongs, derived, fetched, hasMapper]) => {
      // Only fall back to /.well-known/pirate-community.json when songs arrived
      // without inline practice metadata (older server responses).
      if (hasSongs && !derived && !fetched) {
        void identify();
      }
      // Load the protocol keccak/viem song-key mapper lazily once songs and
      // identity are ready so viem stays off the first-video-frame bundle.
      if (hasSongs && (derived || fetched) && !hasMapper) {
        requestSongKeyMapper();
      }
    },
  );

  async function openSong(item: MediaFeedItem) {
    const tap = ++taps;
    const known = posts().get(item.songKey);
    const [resolvedIdentity, mapSongs] =
      known !== undefined
        ? [null, null]
        : await Promise.all([
            identify(),
            loadPostsBySongKey().catch(() => null),
          ]);
    if (live && mapSongs && songKeyMapper() === null) {
      setSongKeyMapper(() => mapSongs);
    }
    const postId =
      known ??
      (mapSongs ? mapSongs(resolvedIdentity, props.songs).get(item.songKey) : undefined);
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
        onItems={props.onItems}
        authorOf={(item) => {
          const author = item.authorId && props.authorOf?.(item.authorId);
          if (!author || !author.handle) return undefined;
          const { handle, avatarSrc, href } = author;
          return { handle, avatarSrc, open: href ? () => props.navigate(href) : undefined };
        }}
        community={props.communityName}
        startAt={props.startAt}
        kept={props.kept}
        onVideo={props.onVideo}
        onShown={props.onShown}
        activities={(item) => {
          const postId = posts().get(item.songKey);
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
