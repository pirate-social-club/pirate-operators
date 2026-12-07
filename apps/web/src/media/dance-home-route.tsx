import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import {
  MediaFeed,
  type MediaFeedActivityAction,
  type MediaFeedCardMeta,
} from "./MediaFeed.tsx";
import { mediaClient, type MediaFeedItem } from "./client.ts";
import { shareCommunityLink } from "../shell/reference/community-more-menu.tsx";
import {
  fetchCommunitySongIdentity,
  resolveDanceHomeSongPostId,
  type DanceHomePublicSong,
  type DanceHomeSongIdentity,
} from "./dance-home-song-resolution.ts";

interface IdentityLoadState {
  readonly communityId: string;
  readonly pending: boolean;
  readonly value: DanceHomeSongIdentity | null;
}

export function DanceHomeRoute(props: {
  communityId: string;
  posts: readonly DanceHomePublicSong[];
  catalogPending?: boolean;
  csrf: () => string;
  onOpenSong: (href: string) => void;
  onBrowseSongs: () => void;
  activitiesForPost?: (
    postId: string,
  ) => readonly MediaFeedActivityAction[];
  moreBelowHeader?: boolean;
  refreshKey?: number;
  transport?: typeof fetch;
}) {
  const transport = () => props.transport ?? fetch;
  const client = createMemo(() => mediaClient(props.csrf, transport()));
  const [identityState, setIdentityState] = createSignal<IdentityLoadState>(
    { communityId: "", pending: false, value: null },
    { ownedWrite: true },
  );
  const [pendingSongKey, setPendingSongKey] = createSignal<string | null>(
    null,
    { ownedWrite: true },
  );
  let generation = 0;
  let disposed = false;
  let lastNonEmptyCommunityId = "";

  onCleanup(() => {
    disposed = true;
    generation++;
  });

  createEffect(
    () => ({ communityId: props.communityId, fetchImpl: transport() }),
    ({ communityId, fetchImpl }) => {
      const current = ++generation;
      if (
        lastNonEmptyCommunityId &&
        communityId &&
        communityId !== lastNonEmptyCommunityId
      ) {
        // Community switched: never replay a tap captured under the previous community.
        setPendingSongKey(null);
      }
      if (communityId) lastNonEmptyCommunityId = communityId;
      if (!communityId) {
        setIdentityState({ communityId: "", pending: false, value: null });
        return;
      }
      setIdentityState({ communityId, pending: true, value: null });
      void fetchCommunitySongIdentity(communityId, fetchImpl).then(
        (resolved) => {
          if (!disposed && current === generation) {
            setIdentityState({
              communityId,
              pending: false,
              value: resolved,
            });
          }
        },
      );
    },
  );

  const resolutionPending = () => {
    if (props.catalogPending) return true;
    if (!props.communityId) return false;
    const state = identityState();
    return state.communityId !== props.communityId || state.pending;
  };

  const resolveAndOpen = (
    songKey: string,
    communityId: string,
    posts: readonly DanceHomePublicSong[],
    state: IdentityLoadState,
  ) => {
    const activeIdentity =
      communityId && state.communityId === communityId ? state.value : null;
    const postId = resolveDanceHomeSongPostId(songKey, posts, activeIdentity);
    props.onOpenSong(postId ? `#song-${postId}` : "/#/songs");
  };

  createEffect(
    () => ({
      songKey: pendingSongKey(),
      pending: resolutionPending(),
      state: identityState(),
      posts: props.posts,
      communityId: props.communityId,
    }),
    ({ songKey, pending, state, posts, communityId }) => {
      if (!songKey || pending || disposed) return;
      setPendingSongKey(null);
      resolveAndOpen(songKey, communityId, posts, state);
    },
  );

  const handleSong = (songKey: string) => {
    if (disposed) return;
    if (resolutionPending()) {
      setPendingSongKey(songKey);
      return;
    }
    setPendingSongKey(null);
    resolveAndOpen(songKey, props.communityId, props.posts, identityState());
  };

  const handleBrowseSongs = () => {
    setPendingSongKey(null);
    props.onBrowseSongs();
  };

  const metaForItem = (item: MediaFeedItem): MediaFeedCardMeta => {
    const state = identityState();
    const activeIdentity =
      props.communityId && state.communityId === props.communityId
        ? state.value
        : null;
    const postId = resolveDanceHomeSongPostId(
      item.songKey,
      props.posts,
      activeIdentity,
    );
    const shareHref = postId
      ? new URL(`/#song-${postId}`, location.origin).href
      : location.href;
    const activities = postId ? props.activitiesForPost?.(postId) : undefined;
    return {
      onShareClick: () => {
        void shareCommunityLink(shareHref, item.title);
      },
      ...(activities?.length ? { activities } : {}),
    };
  };

  return (
    <MediaFeed
      client={client()}
      onSong={handleSong}
      onBrowseSongs={handleBrowseSongs}
      metaForItem={metaForItem}
      moreBelowHeader={props.moreBelowHeader ?? false}
      refreshKey={props.refreshKey}
    />
  );
}
