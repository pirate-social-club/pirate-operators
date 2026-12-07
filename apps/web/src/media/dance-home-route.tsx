import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { MediaFeed } from "./MediaFeed.tsx";
import { mediaClient } from "./client.ts";
import {
  fetchCommunitySongIdentity,
  resolveDanceHomeSongPostId,
  type DanceHomePublicSong,
  type DanceHomeSongIdentity,
} from "./dance-home-song-resolution.ts";

export function DanceHomeRoute(props: {
  communityId: string;
  posts: readonly DanceHomePublicSong[];
  csrf: () => string;
  onOpenSong: (href: string) => void;
  onBrowseSongs: () => void;
  showUnsupportedLabels?: boolean;
  transport?: typeof fetch;
}) {
  const transport = () => props.transport ?? fetch;
  const client = createMemo(() => mediaClient(props.csrf, transport()));
  const [identity, setIdentity] = createSignal<DanceHomeSongIdentity | null>(
    null,
  );
  let generation = 0;
  let disposed = false;
  let identityPromise: Promise<DanceHomeSongIdentity | null> =
    Promise.resolve(null);

  onCleanup(() => {
    disposed = true;
    generation++;
  });

  createEffect(
    () => ({ communityId: props.communityId, fetchImpl: transport() }),
    ({ communityId, fetchImpl }) => {
      const current = ++generation;
      setIdentity(null);
      if (!communityId) {
        identityPromise = Promise.resolve(null);
        return;
      }
      const pending = fetchCommunitySongIdentity(communityId, fetchImpl);
      identityPromise = pending;
      void pending.then((resolved) => {
        if (!disposed && current === generation) setIdentity(resolved);
      });
    },
  );

  const handleSong = (songKey: string) => {
    const current = generation;
    const navigateFor = (resolvedIdentity: DanceHomeSongIdentity | null) => {
      if (disposed || current !== generation) return;
      const postId = resolveDanceHomeSongPostId(
        songKey,
        props.posts,
        resolvedIdentity,
      );
      props.onOpenSong(postId ? `#song-${postId}` : "/#/songs");
    };
    const known = identity();
    if (known) {
      navigateFor(known);
      return;
    }
    void identityPromise.then(navigateFor);
  };

  return (
    <MediaFeed
      client={client()}
      onSong={handleSong}
      onBrowseSongs={props.onBrowseSongs}
      showUnsupportedLabels={props.showUnsupportedLabels ?? true}
      moreBelowHeader={false}
    />
  );
}
