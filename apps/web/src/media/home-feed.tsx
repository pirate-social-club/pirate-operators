import { createMemo, createSignal, onCleanup } from "solid-js";
import { publicReport } from "../../../../packages/community/public-report.ts";
import { reportContent, shareCommunityLink } from "../shell/reference/community-more-menu.tsx";
import type { PublicLivePostView, PublicSongView } from "../api-contract.ts";
import { mediaClient, type MediaFeedItem } from "./client.ts";
import { postsBySongKey, readSongIdentity, type SongIdentity } from "./feed-song.ts";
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
  /** The name shown for an author. */
  nameOf?: (authorId: string) => string | undefined;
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
  const transport: typeof fetch = (input, init) =>
    (props.transport ?? fetch)(input, init);
  const client = mediaClient(() => "", transport);
  const [identity, setIdentity] = createSignal<SongIdentity | null>(null);
  const [localRefresh, setLocalRefresh] = createSignal(0);
  const posts = createMemo(() => postsBySongKey(identity(), props.songs));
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
  onCleanup(() => {
    live = false;
  });
  /** Asked again after a failure, so one lost answer does not unlink every song. */
  const identify = () =>
    (reading ??= readSongIdentity(props.communityId, transport).then((found) => {
      reading = undefined;
      if (live) setIdentity(found);
      return found;
    }));
  void identify();

  async function openSong(item: MediaFeedItem) {
    const tap = ++taps;
    const known = posts().get(item.songKey);
    const postId =
      known ?? postsBySongKey(await identify(), props.songs).get(item.songKey);
    // Whoever has left, or tapped something else since, is not sent anywhere.
    if (!live || tap !== taps) return;
    props.navigate(postId ? `/#song-${postId}` : "/#/community");
  }

  return (
    <>
      <MediaFeed
        client={client}
        live={broadcast()}
        liveHost={broadcast()?.authorId && props.nameOf?.(broadcast()!.authorId!)}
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
        onReport={
          reportUrl()
            ? (item) =>
                void reportContent(
                  reportUrl()!,
                  new URL(item.playbackUrl, location.origin).href,
                )
            : undefined
        }
        share={(item) => {
          const postId = posts().get(item.songKey);
          return postId
            ? {
                label: "Share song",
                open: () =>
                  void shareCommunityLink(
                    `${location.origin}/#song-${postId}`,
                    item.title,
                  ),
              }
            : {
                label: "Share community",
                open: () =>
                  void shareCommunityLink(`${location.origin}/`, document.title),
              };
        }}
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
