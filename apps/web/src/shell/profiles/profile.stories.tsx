import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { ProfileCompositionInput } from "../../../test/profile-composition-inputs.tsx";

// The real CommunityProfilePage over a scripted ProfileClient: the fixture
// replaces only the profile service, the boundary the route's integration
// reads through. Shared with the owner UI browser fixture.
const meta = {
  title: "Shell/Screens/Profile",
  tags: ["screen"],
  component: ProfileCompositionInput,
  args: { scenario: "populated" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The account and public profile route (`src/shell/profiles/mounted-routes.tsx`) renders CommunityProfilePage. Each story is one answer from the profile service.",
      },
    },
  },
} satisfies Meta<typeof ProfileCompositionInput>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Populated: Story = {};
export const NoNameYet: Story = { args: { scenario: "empty" } };
export const Loading: Story = { args: { scenario: "loading" } };
export const SignedOut: Story = { args: { scenario: "signed-out" } };
export const ProfileUnavailableOnce: Story = { args: { scenario: "read-error" } };
export const ActivityUnavailableOnce: Story = {
  args: { scenario: "activity-error" },
};
