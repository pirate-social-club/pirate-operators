import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { ShellCompositionPreview } from "../../test/shell-composition-inputs.tsx";

// Reuses the original community song feed story structure and
// extends it with loading, error, and long-title first-listen states over the
// real CommunityAppShell and CommunityPages components.
const meta = {
  id: "community-screens-home-feed",
  title: "Community/Screens/Community song feed",
  tags: ["screen"],
  component: ShellCompositionPreview,
  args: { scenario: "community-song" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The community home route: the production shell around CommunityPages and the feed it renders from the community's posts.",
      },
    },
  },
} satisfies Meta<typeof ShellCompositionPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithSongs: Story = {
  play: async ({ canvasElement }) => {
    const feed = within(canvasElement);
    const first = within((await feed.findAllByRole("article"))[0]!);
    await expect(first.getByRole("link", { name: "Fixture song a" })).toHaveAttribute("href", "/#song-a");
    await expect(first.getByText(/^User [A-Z0-9]{6}$/)).toBeVisible();
    await expect(first.queryByRole("group", { name: "Post actions" })).toBeNull();
  },
};
export const LongTitle: Story = { args: { scenario: "community-long-title" } };
export const Loading: Story = { args: { scenario: "community-loading" } };
export const InitialLoadUnavailable: Story = {
  args: { scenario: "community-initial-error" },
};
export const FeedUnavailable: Story = {
  args: { scenario: "community-error" },
};
export const NoSongsYet: Story = { args: { scenario: "community-empty" } };
export const SignedInPublisher: Story = {
  args: { scenario: "community-publisher" },
};
/** The host's broadcast is still on: one way back to its controls. */
export const YourLivestream: Story = {
  args: { scenario: "community-live" },
};
