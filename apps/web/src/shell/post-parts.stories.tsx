import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { MediaMore } from "../design-system.ts";
import type { LocaleCode } from "../locale.ts";
import { projectSongPosts } from "./decentralized-adapter.ts";
import { SongPlaybackProvider } from "./player/playback-context.tsx";
import { CommunityPostCard } from "./reference/community-post-card.tsx";

const meta = {
  title: "Community/Parts/Posts",
  tags: ["part"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component: "The community feed projects songs and live posts from public data. The planned text card shows how a future text post could use the same frame.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const communityId = "harbor-collective";

function SongCard(props: { unavailable?: boolean; locale?: LocaleCode }) {
  const [song] = projectSongPosts({
    schema: "pirate.community-feed/1",
    communityId,
    posts: [{
      manifest: {
        schema: "pirate.community-post/4",
        postId: "low-tide",
        authorId: "publisher",
        title: "Low Tide",
        language: "en",
        rating: "general",
      },
      audioUrl: "/storybook/silence.wav",
      postUrl: "/#song-low-tide",
      transactionHash: "offline-fixture-receipt",
    }],
  }, {
    communityId,
    rows: [{ authorId: "publisher", publicHandle: "studio.8s28", profileHref: "/profile/studio.8s28" }],
  });
  if (!song) throw new Error("Missing song fixture");
  const post = props.unavailable
    ? { ...song, readPlayback: async () => { throw new Error("Audio unavailable"); } }
    : song;
  return (
    <div class="mx-auto max-w-xl">
      <SongPlaybackProvider scopeKey="story:community-card">
        <CommunityPostCard
          post={post}
          titleHref={`/#song-${post.id}`}
          nativeNavigation
          locale={props.locale}
        />
      </SongPlaybackProvider>
    </div>
  );
}

export const SongPost: Story = {
  render: () => <SongCard />,
  play: async ({ canvasElement }) => {
    const post = within(within(canvasElement).getByRole("article"));
    await expect(post.getByRole("link", { name: "studio.8s28" })).toHaveAttribute("href", "/profile/studio.8s28");
    await expect(post.getByRole("link", { name: "Low Tide" })).toHaveAttribute("href", "/#song-low-tide");
    await expect(post.getByRole("button", { name: "Play Low Tide" })).toBeVisible();
    await expect(post.queryByRole("group", { name: "Post actions" })).toBeNull();
    await expect(post.queryByRole("button", { name: "Post options" })).toBeNull();
  },
};

export const PlaybackFailure: Story = {
  render: () => <SongCard unavailable />,
  play: async ({ canvasElement }) => {
    const post = within(within(canvasElement).getByRole("article"));
    await userEvent.click(post.getByRole("button", { name: "Play Low Tide" }));
    await expect(await post.findByText("This song could not be played. Try again.")).toBeVisible();
    await expect(post.getByRole("button", { name: "Retry playback" })).toBeEnabled();
  },
};

export const PlaybackFailureArabic: Story = {
  render: () => <SongCard unavailable locale="ar" />,
  play: async ({ canvasElement }) => {
    const post = within(within(canvasElement).getByRole("article"));
    await expect(canvasElement.ownerDocument.documentElement).toHaveAttribute("dir", "ltr");
    await expect(post.getByRole("link", { name: "studio.8s28" })).toBeVisible();
    await expect(post.getByRole("link", { name: "Low Tide" })).toBeVisible();
    await userEvent.click(post.getByRole("button", { name: "Play Low Tide" }));
    const status = await post.findByText("تعذّر تشغيل هذه الأغنية. حاول مرة أخرى.");
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute("lang", "ar");
    await expect(status).toHaveAttribute("dir", "rtl");
    await expect(post.getByRole("button", { name: "Retry playback" })).toBeEnabled();
  },
};

const broadcastTitle = "Friday studio session";
const postUrl = "/posts/friday-studio-session/";
const hostId = `0x${"d".repeat(64)}`;

function BroadcastCard(props: { state: "live" | "ended"; replay?: "preparing" | "ended" }) {
  const now = Date.now();
  const [post] = projectSongPosts({
    schema: "pirate.community-feed/1",
    communityId,
    posts: [],
    livePosts: [{
      schema: "pirate.community-live-post/1",
      postId: "studio-session",
      slug: "friday-studio-session",
      title: broadcastTitle,
      authorId: hostId,
      state: props.state,
      postUrl,
      startedAtMs: now - 3_600_000,
      endedAtMs: props.state === "ended" ? now - 60_000 : undefined,
      replayUntilMs: now + 72 * 3_600_000,
      replay: props.replay,
    }],
  }, { communityId, rows: [{ authorId: hostId, displayName: "harbor" }] });
  if (!post) throw new Error("Missing broadcast fixture");
  return (
    <div class="mx-auto max-w-xl">
      <CommunityPostCard post={post} titleHref={postUrl} nativeNavigation />
    </div>
  );
}

/** Its title always opens it. A replay that cannot be watched offers no link. */
async function checkBroadcast(canvasElement: HTMLElement, link?: string, line?: string) {
  const post = within(within(canvasElement).getByRole("article"));
  await expect(post.getByText("harbor")).toBeVisible();
  await expect(post.getAllByRole("link").map((item) => item.getAttribute("aria-label") ?? item.textContent))
    .toEqual([broadcastTitle, ...(link ? [link] : [])]);
  for (const item of post.getAllByRole("link")) await expect(item).toHaveAttribute("href", postUrl);
  if (line) await expect(post.getByText(line)).toBeVisible();
  await expect(post.queryByRole("group", { name: "Post actions" })).toBeNull();
}

export const LivePost: Story = {
  render: () => <BroadcastCard state="live" />,
  play: ({ canvasElement }) => checkBroadcast(canvasElement, `Live ${broadcastTitle}`),
};

export const ReplayPost: Story = {
  render: () => <BroadcastCard state="ended" />,
  play: ({ canvasElement }) => checkBroadcast(canvasElement, "Watch replay · 59 min"),
};

export const ReplayPreparing: Story = {
  render: () => <BroadcastCard state="ended" replay="preparing" />,
  play: ({ canvasElement }) => checkBroadcast(canvasElement, undefined, "Preparing the replay"),
};

export const ReplayEnded: Story = {
  render: () => <BroadcastCard state="ended" replay="ended" />,
  play: ({ canvasElement }) => checkBroadcast(canvasElement, undefined, "This replay has ended."),
};

export const TextPost: Story = {
  name: "Text post (planned)",
  render: () => (
    <div class="mx-auto max-w-xl">
      <CommunityPostCard
        post={{
          id: "open-session",
          kind: "text",
          authorHandle: "harbor-collective",
          title: "What should we play on Friday?",
          body: "Bring a song to the listening session. We’ll start with two tracks from the community.",
          readPlayback: async () => { throw new Error("Text posts have no audio."); },
        }}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const post = within(within(canvasElement).getByRole("article"));
    await expect(post.getByText("harbor-collective")).toBeVisible();
    await expect(post.getByText(/What should we play/)).toBeVisible();
    await expect(post.getByText(/Bring a song/)).toBeVisible();
  },
};

export const AudioOptions: Story = {
  render: () => {
    const [muted, setMuted] = createSignal(false);
    return (
      <div class="relative mx-auto flex min-h-80 max-w-md items-center justify-center rounded-xl bg-muted">
        <MediaMore isMuted={muted()} onToggleMute={() => setMuted((value) => !value)} />
        <span role="status">{muted() ? "Sound off" : "Sound on"}</span>
      </div>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole("button", { name: "More options" }));
    // The phone sheet and the desktop menu both render outside the canvas.
    await userEvent.click(await page.findByText("Mute"));
    await expect(await canvas.findByText("Sound off")).toBeVisible();
  },
};
