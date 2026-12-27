/** Explicit offline component inputs for coordinator-isolated rendering.
 * No production mount, API/auth/storage client, camera or signing service.
 * Import the live stylesheet in the isolated harness and render this export.
 */
import { createMemo, createSignal } from "solid-js";
import type {
  CommunityFeed,
  CommunitySessionView,
} from "../src/api-contract.ts";
import { CommunityAppShell } from "../src/live/app-shell.tsx";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import { projectSongPosts } from "../src/shell/decentralized-adapter.ts";
import type { ShellIntegrations, ShellPublicVideo } from "../src/shell/interfaces.ts";
import { PostedVideo } from "../src/media/posted-video.tsx";
import type { ProfileActivityDependencies } from "../src/shell/reference/profile-activity.tsx";
import type { PostComment, SongEarnActivity } from "./song-engagement.tsx";
import type { AppView } from "../src/shell/routing.ts";

export const shellCompositionCases = [
  "community-empty",
  "community-loading",
  "community-initial-error",
  "community-error",
  "community-song",
  "community-videos",
  "community-videos-waiting",
  "community-long-title",
  "community-publisher",
  "community-telegram",
  "community-live",
  "community-visitor",
  "song-detail",
  "song-detail-rewards",
  "song-detail-rewards-visitor",
  "song-detail-rewards-pending",
  "song-detail-web2-long-title",
  "song-detail-unavailable",
  "library-unknown-history",
  "library-streaks",
  "profile-missing-data",
  "profile-loaded",
  "settings",
] as const;
export type ShellCompositionCase = (typeof shellCompositionCases)[number];

const account: CommunitySessionView = {
  authenticated: true,
  authorId: "0x" + "1".repeat(64),
  mossAddress: "0x" + "2".repeat(40),
  csrf: "offline-fixture-csrf",
  creator: null,
  pendingConnection: null,
  publicResults: "on",
  publisher: false,
};
const feed: CommunityFeed = {
  schema: "pirate.community-feed/1",
  communityId: "offline-fixture",
  posts: ["a", "b", "c"].map((id) => ({
    manifest: {
      schema: "pirate.community-post/3",
      postId: id,
      authorId: "published-fixture-author-id",
      title: `Fixture song ${id}`,
      language: "en",
      rating: "general",
    },
    audioUrl: "/storybook/silence.wav",
    postUrl: `/posts/${id}`,
    transactionHash: "offline-fixture-receipt",
    lyricsText: "Fixture lyric line",
  })),
};

const hoursAgo = (hours: number) => Date.now() - hours * 3_600_000;
const timedFeed: CommunityFeed = {
  ...feed,
  posts: feed.posts.map((song, index) => ({
    ...song,
    manifest: { ...song.manifest, publishedAt: Math.floor(hoursAgo(2 + index * 24) / 1000) },
  })),
};
const fixtureVideoUrl = new URL(
  "./dance-fixtures/paper-neutral-avc-aac.mp4",
  import.meta.url,
).href;
const videos: readonly ShellPublicVideo[] = [1, 5].map((hours) => ({
  id: `video-${hours}`,
  title: `Fixture song ${hours === 1 ? "a" : "b"}`,
  authorId: "published-fixture-author-id",
  readyAt: hoursAgo(hours),
  picture: () => (
    <PostedVideo item={{ id: `video-${hours}`, title: `Fixture song ${hours === 1 ? "a" : "b"}`, playbackUrl: fixtureVideoUrl }} />
  ),
  menuActions: () => [],
}));

const longTitleFeed: CommunityFeed = {
  schema: "pirate.community-feed/1",
  communityId: "offline-fixture",
  posts: [
    {
      manifest: {
        schema: "pirate.community-post/4",
        postId: "long-song-1",
        authorId: "published-fixture-author-id",
        title:
          "Down Home Blues - 1921 Black Swan Complete Acoustic Cover Recording",
        language: "en",
        rating: "general",
        declarationSource: "operator_declared",
        automatedContent: "deferred",
      },
      audioUrl: "/storybook/silence.wav",
      postUrl: "/#song-long-song-1",
      transactionHash: "offline-fixture-receipt",
      lyricsText:
        "[Verse]\nWoke up this morning with the harbor bells ringing\nCarried the tune all the way down the pier.",
    },
  ],
};
/** Pass a controllable loader to exercise abort/retry/stale-page assertions.
 * Omitting it supplies an explicitly offline empty page, never product data.
 */
export function ShellCompositionPreview(props: {
  scenario: ShellCompositionCase;
  songTrivia?: ShellIntegrations["songTrivia"];
  activity?: ProfileActivityDependencies;
  onAction?: (name: string) => void;
}) {
  const [action, setAction] = createSignal("");
  const record = (name: string) => {
    setAction(name);
    props.onAction?.(name);
  };
  const view = (): AppView => {
    if (props.scenario.startsWith("song-detail")) return "song";
    if (props.scenario.startsWith("profile-")) return "account";
    if (props.scenario.startsWith("library-")) return "songs";
    if (props.scenario === "community-visitor") return "community";
    return props.scenario === "settings" ? "settings" : "home";
  };
  const session = (): CommunitySessionView | null => props.songTrivia ? { ...account, operator: true } :
    [
      "community-empty",
      "community-loading",
      "community-initial-error",
      "community-error",
      "community-song",
      "community-videos",
      "community-videos-waiting",
      "community-long-title",
      "community-visitor",
      "song-detail-web2-long-title",
      "song-detail-unavailable",
      "song-detail-rewards-visitor",
      "song-detail-rewards-pending",
    ].includes(props.scenario)
      ? null
      : account;
  const projection = createMemo<ShellIntegrations>(() => ({
    version: 1,
    songTrivia: props.songTrivia,
    ...(props.scenario === "profile-loaded"
      ? {
          profile: {
            communityId: feed.communityId,
            account: account.mossAddress,
            name: "Fixture profile",
            handle: "fixture-profile",
            bio: "Explicit offline profile projection.",
            activitySource: props.activity ?? {
              loadPage: async () => ({ items: [], next_cursor: null }),
            },
          },
        }
      : {}),
    ...(props.scenario === "community-videos" ? { publicVideos: () => videos } : {}),
    ...(props.scenario === "community-videos-waiting"
      ? { publicFeed: () => null, publicVideos: () => undefined }
      : {}),
    ...(props.scenario === "library-streaks"
      ? {
          songProgress: {
            communityId: feed.communityId,
            account: account.mossAddress,
            rows: [
              { postId: "a", currentStreak: 2 },
              { postId: "b", currentStreak: 0 },
              { postId: "c", currentStreak: 4 },
            ],
          },
        }
      : {}),
  }));
  const currentFeed = (): CommunityFeed | null => {
    if (props.songTrivia) return {
      ...feed, posts: [{ ...feed.posts[0]!, artist: "Harbor Lights",
        manifest: { ...feed.posts[0]!.manifest, title: "Last train" } }],
    };
    if (
      props.scenario === "community-loading" ||
      props.scenario === "community-initial-error" ||
      props.scenario === "community-error"
    )
      return null;
    if (props.scenario === "community-empty" || props.scenario === "community-videos-waiting") return { ...feed, posts: [] };
    if (props.scenario === "community-videos") return timedFeed;
    if (props.scenario === "community-visitor")
      return { ...timedFeed, posts: timedFeed.posts.map((song) => ({ ...song, artist: "The Fixtures" })) };
    if (
      props.scenario === "community-long-title" ||
      props.scenario === "song-detail-web2-long-title"
    )
      return longTitleFeed;
    return feed;
  };
  const communityName = () =>
    props.scenario === "community-loading" ||
    props.scenario === "community-initial-error"
      ? ""
      : "Fixture Community";
  const songOnlyWeb2 = () =>
    props.scenario === "community-long-title" ||
    props.scenario === "song-detail-web2-long-title";
  const detailHash = () =>
    props.scenario === "song-detail-web2-long-title"
      ? "#song-long-song-1"
      : props.scenario === "song-detail-unavailable"
        ? "#song-missing-id"
        : "#song-a";
  const context = () => ({
    version: 1 as const,
    communityId: feed.communityId,
    session: session(),
    songs: currentFeed()?.posts ?? [],
  });
  return (
    <div data-shell-preview={props.scenario} data-last-action={action()}>
      <CommunityAppShell
        name={communityName()}
        communityId={feed.communityId}
        view={view()}
        walletPage={false}
        practiceOpen={false}
        signedIn={session() !== null}
        ready={props.scenario !== "community-loading"}
        busy={false}
        canSignIn
        accountHandle={session() ? "Fixture member" : undefined}
        onSignIn={() => record("sign-in")}
      >
        <CommunityPages
          view={view()}
          hash={view() === "song" ? detailHash() : `#/${view()}`}
          name={communityName()}
          description={
            props.scenario === "community-loading" ||
            props.scenario === "community-initial-error"
              ? undefined
              : "Songs released by this community."
          }
          telegramBot={props.scenario === "community-telegram" ? "@harborlightsbot" : undefined}
          communityId={feed.communityId}
          feed={currentFeed()}
          session={session()}
          sessionPending={props.scenario === "song-detail-rewards-pending"}
          settling={false}
          busy={false}
          error={
            props.scenario === "community-error" ||
            props.scenario === "community-initial-error"
          }
          feedErrorMessage={
            props.scenario === "community-initial-error"
              ? "Couldn’t load the community."
              : null
          }
          study={!songOnlyWeb2()}
          karaoke={!songOnlyWeb2()}
          publisher={props.scenario === "community-publisher" || props.scenario === "community-live"}
          hostLive={props.scenario === "community-live" ? () => record("resume") : undefined}
          canSignIn
          rewards={props.scenario.startsWith("song-detail-rewards")}
          offers={
            props.scenario.startsWith("song-detail-rewards")
              ? {
                  practiceOnly: true,
                  offers: [
                    {
                      offerId: "fixture-draw",
                      postId: "a",
                      drawingId: "1",
                      ticketCount: 0,
                      mode: "quicknet-6343",
                      chance: { numerator: "1", denominator: "2" },
                      opensAt: Date.now() - 60_000,
                      cutoffAt: Date.now() + 86_400_000,
                    },
                  ],
                }
              : null
          }
          integrations={projection()}
          context={context}
          {...(props.scenario === "community-visitor" ? {
            address: "harbor.example",
            reportUrl: "https://reports.example/form",
            onHome: () => record("home"),
          } : {})}
          onBack={() => record("back")}
          onNavigate={(href) => record(href)}
          onLearningLink={(href) => record(href)}
          onSignIn={() => record("sign-in")}
          onSignOut={() => record("sign-out")}
          onRefresh={() => record("refresh")}
        />
      </CommunityAppShell>
    </div>
  );
}

/** Authoritative fixture page for retry/pagination harnesses, with source cards. */
export function fixtureProfileActivityPage(cursor: string | null) {
  const post = projectSongPosts(feed)[cursor === null ? 0 : 1]!;
  return {
    items: [
      {
        kind: "post" as const,
        activity_id: post.id,
        community_id: feed.communityId,
        post,
        href: `/#song-${post.id}`,
      },
    ],
    next_cursor: cursor === null ? "fixture-page-2" : null,
  };
}

// Paper Parts/Rewards/SongEarnSheet (node DG9-0) fixtures.
export function songEarnActivities(songId: string): readonly SongEarnActivity[] {
  return [
    {
      kind: "study",
      label: "Study",
      href: `/study/${songId}`,
      rewards: [
        { label: "$1M lottery", kind: "lottery" },
        { label: "10 $COOL", kind: "token" },
      ],
    },
    {
      kind: "karaoke",
      label: "Karaoke",
      href: `/karaoke/${songId}`,
      rewards: [
        { label: "$1M lottery", kind: "lottery" },
        { label: "5 USDC", kind: "usdc" },
        { label: "10 $COOL", kind: "token" },
      ],
    },
    {
      kind: "dance",
      label: "Dance",
      href: `/dance/harbor/songs/${songId}`,
      rewards: [{ label: "10 $COOL", kind: "token" }],
    },
  ];
}

export function songPostComment(title: string): PostComment {
  return {
    id: "comment-wavemaker",
    authorHandle: "wavemaker",
    authorPersonaId: "wavemaker",
    ageLabel: "1h",
    body: title === "Signal at Dawn" ? "That opening sounds like sunrise." : `${title}, every morning this week.`,
    voteCount: 6,
  };
}
