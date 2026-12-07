import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { MediaFeed } from "./MediaFeed.tsx";
import { createFixtureMediaClient } from "./media-feed-story-fixtures.ts";

const meta = {
  title: "Community/Screens/Dance home feed",
  tags: ["screen"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Phone-width vertical Dance Home preview built directly from the production MediaFeed component and pirate.community-media/1 feed contract. Preserves direct Song access via the top switcher, per-video song pill, and right-rail Song control, and labels unsupported social actions honestly.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

function DanceHomeScreen(props: {
  mode: "ready" | "empty" | "error";
  onSong?: (key: string, revision: number) => void;
  onBrowseSongs?: () => void;
}) {
  const client = createFixtureMediaClient(props.mode);
  return (
    <CommunityAppShell
      name="Harbor Sound"
      communityId={"0x" + "a".repeat(64)}
      view="dance-home"
      walletPage={false}
      rewards={true}
      practiceOpen={false}
      signedIn={false}
      ready={true}
      busy={false}
      canSignIn={true}
      onSignIn={fn()}
    >
      <MediaFeed
        client={client}
        onSong={props.onSong ?? fn()}
        onBrowseSongs={props.onBrowseSongs ?? fn()}
        showUnsupportedLabels
        moreBelowHeader={false}
      />
    </CommunityAppShell>
  );
}

export const Ready: Story = {
  render: () => <DanceHomeScreen mode="ready" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: /Midnight Waves/i }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Songs" }),
    ).toBeVisible();
    await expect(
      canvas.getAllByRole("button", { name: "Like (not wired yet)" })[0],
    ).toBeVisible();
  },
};

export const UnsupportedActionNotice: Story = {
  render: () => <DanceHomeScreen mode="ready" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const likeButton = (
      await canvas.findAllByRole("button", { name: "Like (not wired yet)" })
    )[0]!;
    await userEvent.click(likeButton);
    await expect(
      await canvas.findByText(
        "Likes are not wired in the public media feed yet.",
      ),
    ).toBeVisible();
  },
};

export const Empty: Story = {
  render: () => <DanceHomeScreen mode="empty" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("No dance videos yet")).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Browse songs" }),
    ).toBeVisible();
  },
};

export const Error: Story = {
  render: () => <DanceHomeScreen mode="error" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByText("Couldn't load the video feed."),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Browse songs" }),
    ).toBeVisible();
  },
};
