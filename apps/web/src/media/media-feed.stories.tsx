import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { MediaFeed } from "./MediaFeed.tsx";
import {
  createFixtureMediaClient,
  createFixtureMetaForItem,
} from "./media-feed-story-fixtures.ts";

const meta = {
  title: "Community/Screens/Dance home feed",
  tags: ["screen"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Vertical Home feed built from the production MediaFeed component and pirate.community-media/1 contract, matching Paper Screens/Posts/Feed (8YJ-0: mobile 91B-0/95R-0, desktop 8YQ-0/931-0). Covers both the full Paper metadata state and the honest production-minimal contract where absent social/author fields stay omitted.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

function DanceHomeScreen(props: {
  mode: "ready" | "empty" | "error";
  signedIn?: boolean;
  populatedMeta?: boolean;
  onSong?: (key: string, revision: number) => void;
  onBrowseSongs?: () => void;
}) {
  const client = createFixtureMediaClient(props.mode);
  const signedIn = () => props.signedIn ?? false;
  const onAction = fn();
  return (
    <CommunityAppShell
      name="Harbor Sound"
      communityId={"0x" + "a".repeat(64)}
      view="home"
      immersiveFeed
      walletPage={false}
      rewards={true}
      practiceOpen={false}
      signedIn={signedIn()}
      ready={true}
      busy={false}
      canSignIn={true}
      accountHandle={signedIn() ? "harbor.8s28" : undefined}
      onSignIn={fn()}
    >
      <MediaFeed
        client={client}
        onSong={props.onSong ?? fn()}
        onBrowseSongs={props.onBrowseSongs ?? fn()}
        moreBelowHeader={!signedIn()}
        metaForItem={
          props.populatedMeta === false
            ? undefined
            : createFixtureMetaForItem(onAction)
        }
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
      canvas.getAllByRole("button", { name: "Study" })[0],
    ).toBeVisible();
    await expect(
      canvas.getAllByRole("button", { name: "Karaoke" })[0],
    ).toBeVisible();
    await expect(
      canvas.getAllByRole("button", { name: "Dance" })[0],
    ).toBeVisible();
    await expect(canvas.queryByText(/Not wired/i)).toBeNull();
    await expect(canvas.queryByText(/Public video preview/i)).toBeNull();
  },
};

export const SignedIn: Story = {
  render: () => <DanceHomeScreen mode="ready" signedIn />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: /Midnight Waves/i }),
    ).toBeVisible();
  },
};

export const ProductionContractOnly: Story = {
  render: () => <DanceHomeScreen mode="ready" populatedMeta={false} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Midnight Waves" }),
    ).toBeVisible();
    await expect(canvas.queryByText(/Unknown author/i)).toBeNull();
    await expect(canvas.queryByText(/Not wired/i)).toBeNull();
  },
};

export const Empty: Story = {
  render: () => <DanceHomeScreen mode="empty" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Nothing here yet")).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Your songs" }),
    ).toBeVisible();
  },
};

export const Error: Story = {
  render: () => <DanceHomeScreen mode="error" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByText("Couldn't load the feed."),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Your songs" }),
    ).toBeVisible();
  },
};
