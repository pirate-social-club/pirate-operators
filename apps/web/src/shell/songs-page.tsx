import { Show } from "solid-js";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { songLibrary, songOffersStudy } from "./decentralized-adapter.ts";
import { LoadAtEnd } from "./load-at-end.tsx";
import { createOpenDraws, LOTTERY } from "./open-draws.ts";
import { YourSongsPage } from "./reference/your-songs-page.tsx";
import { danceRoute } from "./routing.ts";

export function SongsPage(props: CommunityPagesProps) {
  const offersStudy = (songId: string) =>
    props.study &&
    songOffersStudy(
      props.feed?.posts.find((song) => song.manifest.postId === songId),
    );
  const offersKaraoke = (songId: string) =>
    props.karaoke !== false && !props.songsWithoutKaraoke?.includes(songId);
  const openDraws = createOpenDraws(() =>
    props.session && props.rewards ? props.offers : null,
  );
  const library = () =>
    props.feed
      ? songLibrary({
          feed: props.feed,
          communityId: props.communityId,
          communityName: props.name,
          account: props.session?.mossAddress,
          progress: props.integrations?.songProgress,
          currentUrl: new URL(location.href),
          study: offersStudy,
          karaoke: offersKaraoke,
          danceHref: (postId) => {
            const dance = props.integrations?.danceNavigation;
            return dance?.available(postId) ? dance.postHref(postId) : undefined;
          },
          karaokeRewards: (postId) => (openDraws(postId) ? [LOTTERY] : undefined),
        })
      : null;
  const navigateFromSongs = (href: string) => {
    if (
      props.integrations?.danceNavigation &&
      danceRoute(new URL(href, location.href)).kind === "dance"
    ) {
      props.integrations.danceNavigation.open(href);
      return;
    }
    props.onLearningLink(href);
  };
  const olderSongs = () => (props.feed?.older ? props.onSongsEnd : undefined);

  return (
    <>
      <Show
        when={library()}
        fallback={
          <YourSongsPage
            songs={[]}
            state={props.error ? "unavailable" : "loading"}
            navigate={navigateFromSongs}
            onRetry={props.onRefresh}
          />
        }
      >
        {(collection) => (
          <YourSongsPage
            songs={collection().active}
            state={
              props.session
                ? collection().state
                : props.sessionPending
                  ? "loading"
                  : "signed-out"
            }
            sessionEnded={props.sessionEnded}
            trending={collection().remaining}
            trendingState="ready"
            navigate={navigateFromSongs}
            onSignIn={props.canSignIn ? props.onSignIn : undefined}
            onRetry={props.onRefresh}
          />
        )}
      </Show>
      <Show when={props.session && olderSongs()}>
        <LoadAtEnd load={async () => (await olderSongs()?.()) === true} />
      </Show>
    </>
  );
}
