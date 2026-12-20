import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import type { PublicLiveBroadcastView } from "../../../../packages/community/live.ts";
import { LiveWatchPage } from "./live-watch.tsx";

const postId = "0x" + "ab".repeat(32);
const slug = "saturday-studio-session-abababab";

// The viewer polls the same metadata endpoint until unmount. Intercept only
// this fixture's request and restore fetch on story teardown.
function replay(state: "preparing" | "expired" | "unavailable") {
  return () => {
    const pending = state === "preparing";
    const endedAtMs = Date.now() - (pending ? 60_000 : 4 * 86_400_000);
    const broadcast: PublicLiveBroadcastView = {
      schema: "pirate.community-live-broadcast/1",
      communityId: "catalog-community",
      postId,
      slug,
      postPath: "/posts/" + slug + "/",
      title: "Saturday studio session",
      state: "ended",
      replayPending: pending,
      startedAtMs: endedAtMs - 3_600_000,
      endedAtMs,
      replayUntilMs: endedAtMs + 72 * 3_600_000,
      playlistPath: "live.m3u8",
    };
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (input !== "/api/public/live/" + postId) return original(input, init);
      if (state === "unavailable") return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({ broadcast });
    };
    return () => { window.fetch = original; };
  };
}

const meta = {
  title: "Live/Screens/Watch",
  tags: ["screen"],
  component: LiveWatchPage,
  args: { postId, onBack: fn() },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof LiveWatchPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PreparingReplay: Story = {
  beforeEach: replay("preparing"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("The replay is not ready yet.")).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "Saturday studio session" })).toBeVisible();
  },
};

export const ExpiredReplay: Story = {
  beforeEach: replay("expired"),
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Replay unavailable" })).toBeVisible();
    await expect(canvas.getByText("This replay has ended.")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Back" }));
    await expect(args.onBack).toHaveBeenCalledOnce();
  },
};

export const Unavailable: Story = {
  beforeEach: replay("unavailable"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Live post unavailable" })).toBeVisible();
    await expect(canvas.getByText("This post could not be loaded here.")).toBeVisible();
  },
};
