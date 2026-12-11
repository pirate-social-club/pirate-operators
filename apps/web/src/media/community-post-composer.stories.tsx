import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import {
  CommunityPostComposer,
  type SongComposerPort,
  type TextComposerPort,
} from "./community-post-composer.tsx";
import type { MediaClient } from "./client.ts";
import type { VideoComposerPorts } from "./video-flow.ts";

const meta = {
  title: "Community/Parts/New post",
  tags: ["part"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The entry to a new post, by what the community takes. Each kind of post comes from its own capability; " +
          "the warning appears only when the community takes none of them.",
      },
    },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const noPosting = "Posting isn’t available right now.";
const song = (allowed: boolean) =>
  ({
    owner: { items: () => [] },
    capability: { allowed, reason: "story" },
    composer: {},
    publish: fn(),
    chooseFile: fn(),
    unresolved: () => false,
    render: () => <p class="p-5 text-sm">The song form opens here.</p>,
  }) as unknown as SongComposerPort;
const text = {
  owner: { items: () => [], submit: fn() },
  capability: { allowed: true, reason: "story" },
} as unknown as TextComposerPort;
const video = {} as VideoComposerPorts;

function Preview(props: {
  song?: SongComposerPort;
  text?: TextComposerPort;
  video?: VideoComposerPorts;
}) {
  return (
    <main class="mx-auto min-h-screen max-w-2xl bg-background p-5 text-foreground">
      <h1 class="sr-only">Harbor Collective</h1>
      <CommunityPostComposer
        open
        onOpenChange={fn()}
        community={{ id: "0x" + "1".repeat(64), name: "Harbor Collective" }}
        accountId="22222222-2222-4222-8222-222222222222"
        client={{} as MediaClient}
        song={props.song}
        text={props.text}
        video={props.video}
      />
    </main>
  );
}

/** A Web2 community: songs and videos, no text posts. */
export const SongAndVideo: Story = {
  render: () => <Preview song={song(true)} video={video} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "Post a song" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Post a video" })).toBeVisible();
    await expect(canvas.queryByText(noPosting)).toBeNull();
  },
};

export const EverythingAvailable: Story = {
  render: () => <Preview song={song(true)} text={text} video={video} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByLabelText("Title")).toBeVisible();
    await expect(canvas.queryByText(noPosting)).toBeNull();
  },
};

export const NothingAvailable: Story = {
  render: () => <Preview song={song(false)} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(noPosting)).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Post a song" })).toBeNull();
  },
};
