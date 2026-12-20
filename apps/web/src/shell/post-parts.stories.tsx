import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { MediaMore } from "../design-system.ts";
import { CommunityPostCard } from "./reference/community-post-card.tsx";

const meta = {
  title: "Community/Parts/Posts",
  tags: ["part"],
  parameters: { layout: "padded" },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const TextPost: Story = {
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
