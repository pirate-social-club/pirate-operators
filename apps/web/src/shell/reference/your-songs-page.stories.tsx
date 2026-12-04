import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { type LibrarySong, YourSongsPage } from "./your-songs-page.tsx";

// Invented songs and group names. The route builds these from the song
// library read; the presentation receives them as plain props.
const songs: readonly LibrarySong[] = [
  {
    id: "old-harbor",
    title: "Old harbor",
    artist: "The Tidewater Choir",
    studyPath: "/study/old-harbor",
    karaokePath: "/karaoke/old-harbor",
    leaderboardPath: "/leaderboard/old-harbor",
    currentStreak: 4,
    activities: ["study", "karaoke"],
  },
  {
    id: "night-ferry",
    title: "Night ferry",
    artist: "Northbound Brass",
    studyPath: "/study/night-ferry",
    karaokePath: "/karaoke/night-ferry",
    activities: ["karaoke", "dance"],
  },
  {
    id: "salt-and-cedar",
    title: "Salt and cedar",
    artist: "Lantern Street",
    studyPath: "/study/salt-and-cedar",
    activities: ["study"],
  },
];

const trending: readonly LibrarySong[] = [
  {
    id: "paper-boats",
    title: "Paper boats",
    artist: "Northbound Brass",
    studyPath: "/study/paper-boats",
    karaokePath: "/karaoke/paper-boats",
  },
];

const meta = {
  title: "Shell/Screens/Your songs",
  tags: ["screen"],
  component: YourSongsPage,
  args: {
    songs,
    trending,
    trendingState: "ready",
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
          "The Your songs route renders this presentation directly (`src/shell/community-pages.tsx`), with the song library read supplied as props. Each story is one state the route can show.",
      },
    },
  },
} satisfies Meta<typeof YourSongsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};

export const FindASong: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const search = await canvas.findByRole("textbox", { name: "Find a song" });
    await userEvent.type(search, "ferry");
    await expect(await canvas.findByText("Night ferry")).toBeInTheDocument();
    await expect(canvas.queryByText("Old harbor")).toBeNull();
    await userEvent.clear(search);
    await userEvent.type(search, "no such song");
    await expect(await canvas.findByText("No matching songs.")).toBeInTheDocument();
  },
};

export const NoSongsYet: Story = { args: { songs: [] } };

export const Loading: Story = { args: { songs: [], state: "loading" } };

export const SignedOut: Story = { args: { songs: [], state: "signed-out" } };

export const Unavailable: Story = { args: { songs: [], state: "unavailable" } };

export const HistoryNotYetAvailable: Story = {
  args: { songs: [], state: "not-yet-available" },
};

export const MoreSongsFailed: Story = {
  args: { onLoadMore: fn(), loadMoreFailed: true },
};

export const TrendingUnavailable: Story = {
  args: { trending: [], trendingState: "unavailable" },
};
