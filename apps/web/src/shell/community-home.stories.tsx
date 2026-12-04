import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { ShellCompositionPreview } from "../../test/shell-composition-inputs.tsx";

// The real CommunityAppShell and CommunityPages with an offline feed and
// session: the fixture supplies the route's inputs, never product data.
// Shared with the coordinator's shell composition harness.
const meta = {
  title: "Community/Screens/Home feed",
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

export const WithSongs: Story = {};
export const NoSongsYet: Story = { args: { scenario: "community-empty" } };
export const SignedInPublisher: Story = {
  args: { scenario: "community-publisher" },
};
