import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import clip1 from "../../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4?url";
import clip2 from "../../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-2.mp4?url";
import { MEDIA_VERSION } from "../../../../packages/community-media/contracts.ts";
import { FeedWithLivestream } from "../shell/your-livestream.tsx";
import { CommunityAppShell } from "../live/app-shell.tsx";
import type { PublicLivePostView } from "../api-contract.ts";
import type { MediaClient, MediaFeedItem } from "./client.ts";
import { HomeWaiting } from "./home-waiting.tsx";
import { MediaFeed, type FeedActivity, type FeedAuthor } from "./MediaFeed.tsx";

const videos: MediaFeedItem[] = [
  { title: "Midnight Waves", playbackUrl: clip1 },
  { title: "Harbor Lights at the End of a Very Long Pier", playbackUrl: clip2 },
].map((video, index) => ({
  ...video,
  id: `00000000-0000-4000-8000-00000000010${index}`,
  songKey: `0x${String(index).repeat(64)}`,
  songRevision: 1,
  readyAt: 1796582400000,
  durationMs: 4000,
}));
/** One with a name, and one who has not chosen any yet. */
const authors: FeedAuthor[] = [{ handle: "wavemaker", open: fn() }, { handle: "harbor.8s28" }];
const activities: FeedActivity[] = [
  { id: "study", label: "Study", open: fn() },
  { id: "karaoke", label: "Karaoke", open: fn(), rewards: [{ label: "Lottery" }] },
  { id: "dance", label: "Dance", open: fn() },
];
const answering = (items: MediaFeedItem[]): Pick<MediaClient, "feed"> => ({
  feed: async () => ({ version: MEDIA_VERSION, items, cursor: null }),
});

function Home(props: {
  client: Pick<MediaClient, "feed">;
  signedIn?: boolean;
  onBrowse?: () => void;
  onResume?: () => void;
  onShare?: () => void;
  live?: PublicLivePostView;
}) {
  return (
    <CommunityAppShell
      name="Harbor Sound"
      communityId={`0x${"a".repeat(64)}`}
      view="home"
      fullScreen
      walletPage={false}
      practiceOpen={false}
      signedIn={props.signedIn ?? false}
      ready
      busy={false}
      canSignIn
      accountHandle={props.signedIn ? "harbor.8s28" : undefined}
      onSignIn={fn()}
    >
      <FeedWithLivestream onResume={props.onResume}>
      <MediaFeed
        client={props.client}
        live={props.live}
        liveHost="harbor"
        community="Harbor Sound"
        activities={() => activities}
        onSong={fn()}
        onShare={props.onShare ?? fn()}
        authorOf={(item) => authors[videos.indexOf(item)] ?? authors[0]}
        onBrowse={props.onBrowse ?? fn()}
        moreBelowHeader={!props.signedIn}
      />
      </FeedWithLivestream>
    </CommunityAppShell>
  );
}

const meta = {
  id: "community-screens-home",
  title: "Community/Screens/Video feed",
  tags: ["screen"],
  component: Home,
  args: { client: answering(videos) },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Home for a community that posts videos: one full-screen video at a time (Paper Screens/Posts/Feed).",
      },
    },
  },
} satisfies Meta<typeof Home>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Videos: Story = {
  play: async ({ canvasElement }) => {
    const first = within(
      await within(canvasElement).findByRole("article", {
        name: "Midnight Waves",
      }),
    );
    for (const name of ["Share video", "Open wavemaker", "Study", "Karaoke", "Dance"])
      await expect(await first.findByRole("button", { name })).toBeVisible();
    await expect(
      first.getByRole("button", { name: "Midnight Waves" }),
    ).toBeVisible();
  },
};

export const SignedIn: Story = { args: { signedIn: true } };

/** Only the host sees the way back to a broadcast that is still on. */
export const YourLivestreamIsOn: Story = {
  name: "Your livestream",
  args: { signedIn: true, onResume: fn() },
  play: async ({ args, canvasElement }) => {
    const bar = within(await within(canvasElement).findByRole("region", { name: "Your livestream" }));
    await userEvent.click(bar.getByRole("button", { name: "Resume" }));
    await expect(args.onResume).toHaveBeenCalledOnce();
  },
};

const onAir: PublicLivePostView = {
  schema: "pirate.community-live-post/1",
  postId: `0x${"b".repeat(64)}`,
  slug: "friday-night-set",
  title: "Friday night set",
  state: "live",
  postUrl: "/posts/friday-night-set/",
  startedAtMs: 1_796_582_400_000,
  replayUntilMs: 1_796_841_600_000,
};
const over: PublicLivePostView = { ...onAir, state: "ended", endedAtMs: onAir.startedAtMs + 42 * 60_000 };

export const LiveNow: Story = { args: { live: onAir } };
export const LiveReplayPreparing: Story = { args: { live: { ...over, replay: "preparing" } } };
export const LiveReplayReady: Story = {
  args: { live: over },
  play: async ({ canvasElement }) => {
    const card = within(await within(canvasElement).findByRole("article", { name: onAir.title }));
    await expect(card.getByText("42 minutes")).toBeVisible();
    await expect(card.getByRole("link", { name: "Watch replay" })).toHaveAttribute("href", onAir.postUrl);
  },
};

export const NoVideos: Story = {
  args: { client: answering([]), onBrowse: fn() },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Nothing here yet")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Browse songs" }));
    await expect(args.onBrowse).toHaveBeenCalledOnce();
  },
};

export const Failed: Story = {
  args: {
    client: {
      feed: async () => {
        throw new Error("unavailable");
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // The page tries once more by itself first.
    await expect(
      await canvas.findByText("Couldn’t load the feed", {}, { timeout: 5_000 }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Try again" }),
    ).toBeVisible();
  },
};

/** The only video here, with more behind it that could not be read. */
export const MoreFailed: Story = {
  args: {
    client: {
      feed: async (cursor) => {
        if (cursor) throw new Error("unavailable");
        return {
          version: MEDIA_VERSION,
          items: videos.slice(0, 1),
          cursor: "more",
        };
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Try again" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("article", { name: "Midnight Waves" }),
    ).toBeVisible();
  },
};

/** The only video so far, with nothing on the next few pages after it. */
export const MoreToLoad: Story = {
  args: {
    client: {
      feed: async (cursor) => ({
        version: MEDIA_VERSION,
        items: cursor ? [] : videos.slice(0, 1),
        cursor: "more",
      }),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Load more" }),
    ).toBeVisible();
  },
};

export const Loading: Story = {
  args: { client: { feed: () => new Promise<never>(() => {}) } },
};

export const Waiting: Story = {
  render: () => <HomeWaiting />,
};
