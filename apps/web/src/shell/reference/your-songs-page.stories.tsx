import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunityAppShell } from "../../live/app-shell.tsx";
import { SongPlaybackProvider } from "../player/playback-context.tsx";
import {
  type LibrarySong,
  type SongActivityReward,
  YourSongsPage,
} from "./your-songs-page.tsx";

const STORY_SILENT_WAV_URL =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=";
const readStoryPlayback = async () => ({
  playback_url: STORY_SILENT_WAV_URL,
  expires_at: Date.now() + 60_000,
  renew_after: Date.now() + 30_000,
});

const WEEK_FIVE_DAYS = [true, true, true, true, true, false, false] as const;

const STUDY_REWARDS: readonly SongActivityReward[] = [
  { label: "$1M lottery", kind: "lottery" },
  { label: "10 $COOL", kind: "token" },
];

const KARAOKE_AND_DANCE_REWARDS: readonly SongActivityReward[] = [
  { label: "$1M lottery", kind: "lottery" },
  { label: "5 USDC", kind: "usdc" },
  { label: "10 $COOL", kind: "token" },
];

// Paper Screens/Songs/YourSongs (node A27-0) fixtures.
const songs: readonly LibrarySong[] = [
  {
    id: "midnight-waves",
    title: "Midnight Waves",
    community: "tide.pirate",
    songPath: "/#song-midnight-waves",
    studyPath: "/study/midnight-waves",
    karaokePath: "/karaoke/midnight-waves",
    dancePath: "/dance/tide/songs/midnight-waves",
    leaderboardPath: "/leaderboard/midnight-waves",
    currentStreak: 12,
    weekDays: WEEK_FIVE_DAYS,
    activities: ["study", "karaoke", "dance"],
    activityRewards: {
      study: STUDY_REWARDS,
      karaoke: KARAOKE_AND_DANCE_REWARDS,
      dance: KARAOKE_AND_DANCE_REWARDS,
    },
  },
  {
    id: "harbor-lights",
    title: "Harbor Lights",
    community: "tidewater.pirate",
    songPath: "/#song-harbor-lights",
    studyPath: "/study/harbor-lights",
    karaokePath: "/karaoke/harbor-lights",
    dancePath: "/dance/tidewater/songs/harbor-lights",
    leaderboardPath: "/leaderboard/harbor-lights",
    currentStreak: 3,
    weekDays: [true, true, true, false, false, false, false],
    activities: ["study", "karaoke", "dance"],
    activityRewards: {
      study: STUDY_REWARDS,
      karaoke: KARAOKE_AND_DANCE_REWARDS,
      dance: KARAOKE_AND_DANCE_REWARDS,
    },
  },
  {
    id: "low-tide",
    title: "Low Tide",
    community: "saltline.pirate",
    songPath: "/#song-low-tide",
    studyPath: "/study/low-tide",
    karaokePath: "/karaoke/low-tide",
    activities: ["study", "karaoke"],
    activityRewards: {
      study: STUDY_REWARDS,
      karaoke: KARAOKE_AND_DANCE_REWARDS,
    },
  },
  {
    id: "paper-boats",
    title: "Paper Boats",
    community: "tide.pirate",
    songPath: "/#song-paper-boats",
    karaokePath: "/karaoke/paper-boats",
    leaderboardPath: "/leaderboard/paper-boats",
    currentStreak: 7,
    weekDays: WEEK_FIVE_DAYS,
    activities: ["karaoke"],
    activityRewards: {
      karaoke: KARAOKE_AND_DANCE_REWARDS,
    },
  },
  {
    id: "north-pier",
    title: "North Pier",
    community: "gull.pirate",
    songPath: "/#song-north-pier",
    studyPath: "/study/north-pier",
    karaokePath: "/karaoke/north-pier",
    dancePath: "/dance/gull/songs/north-pier",
    leaderboardPath: "/leaderboard/north-pier",
    currentStreak: 45,
    weekDays: WEEK_FIVE_DAYS,
    activities: ["study", "karaoke", "dance"],
    activityRewards: {
      study: STUDY_REWARDS,
      karaoke: KARAOKE_AND_DANCE_REWARDS,
      dance: KARAOKE_AND_DANCE_REWARDS,
    },
  },
];

const songsToLearn: readonly LibrarySong[] = [
  {
    id: "red-horizon",
    title: "Red Horizon",
    community: "tidewater.pirate",
    songPath: "/#song-red-horizon",
    studyPath: "/study/red-horizon",
    karaokePath: "/karaoke/red-horizon",
    activities: ["study", "karaoke"],
    activityRewards: {
      study: STUDY_REWARDS,
      karaoke: KARAOKE_AND_DANCE_REWARDS,
    },
  },
];

const songOnlyTrending: readonly LibrarySong[] = [
  {
    id: "down-home-blues",
    title: "Down Home Blues - 1921 Black Swan (Cover)",
    community: "harbor.pirate",
    songPath: "/#song-down-home-blues",
    readPlayback: readStoryPlayback,
    activities: [],
  },
];

const meta = {
  title: "Shell/Screens/Your songs",
  tags: ["screen"],
  component: YourSongsPage,
  decorators: [
    (Story, context) => (
      <SongPlaybackProvider scopeKey="story:your-songs">
        <CommunityAppShell
          name="Harbor Collective"
          communityId="story-community"
          view="songs"
          walletPage={false}
          rewards
          practiceOpen={false}
          signedIn={context.args.state !== "signed-out"}
          ready
          busy={false}
          canSignIn
          accountHandle={
            context.args.state !== "signed-out" ? "harbor.8s28" : undefined
          }
          onSignIn={fn()}
        >
          <Story />
        </CommunityAppShell>
      </SongPlaybackProvider>
    ),
  ],
  args: {
    songs,
    state: "ready",
    navigate: fn(),
    onSignIn: fn(),
    onRetry: fn(),
    onTrendingRetry: fn(),
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The Your songs route renders this presentation directly (`src/shell/community-pages.tsx`), matching Paper `Screens/Songs/YourSongs` (`A27-0`). Each card opens a responsive bottom sheet on phone and dialog on desktop.",
      },
    },
  },
} satisfies Meta<typeof YourSongsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};

export const SongSheet: Story = {
  args: {
    initialSelectedId: "midnight-waves",
  },
};

export const SongSheetKaraokeOnly: Story = {
  args: {
    initialSelectedId: "paper-boats",
  },
};

export const SongSheetNoStreak: Story = {
  args: {
    initialSelectedId: "low-tide",
  },
};

export const FindASong: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const search = await canvas.findByRole("textbox", { name: "Find a song" });
    await userEvent.type(search, "Harbor");
    await expect(
      await canvas.findByText("Harbor Lights"),
    ).toBeInTheDocument();
    await expect(canvas.queryByText("Midnight Waves")).toBeNull();
    await userEvent.clear(search);
    await userEvent.type(search, "no such song");
    await expect(
      await canvas.findByText("No matching songs."),
    ).toBeInTheDocument();
  },
};

export const SongsToLearn: Story = {
  args: {
    trending: songsToLearn,
    trendingState: "ready",
  },
};

export const SongOnlySignedOut: Story = {
  args: { songs: [], state: "signed-out", trending: songOnlyTrending },
};

export const SongOnlySheet: Story = {
  args: {
    songs: [],
    state: "signed-out",
    trending: songOnlyTrending,
    initialSelectedId: "down-home-blues",
  },
};

export const NoSongsYet: Story = { args: { songs: [] } };

export const Loading: Story = { args: { songs: [], state: "loading" } };

export const SignedOut: Story = { args: { songs: [], state: "signed-out" } };

export const Unavailable: Story = { args: { songs: [], state: "unavailable" } };

export const HistoryNotYetAvailable: Story = {
  args: { songs: [], state: "not-yet-available", trending: songsToLearn },
};

export const MoreSongsFailed: Story = {
  args: { onLoadMore: fn(), loadMoreFailed: true },
};

export const TrendingUnavailable: Story = {
  args: { trending: [], trendingState: "unavailable" },
};
