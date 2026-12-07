import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { ProfileCompositionInput } from "../../../test/profile-composition-inputs.tsx";

// Reused from origin/main (`f4605c0`): real CommunityAccountSettings over the
// same scripted ProfileClient as the Profile stories.
const meta = {
  title: "Shell/Screens/Account settings",
  tags: ["screen"],
  component: ProfileCompositionInput,
  args: { scenario: "settings" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The settings route (`src/shell/profiles/mounted-routes.tsx`) renders CommunityAccountSettings. Each story is one answer from the profile service or the session.",
      },
    },
  },
} satisfies Meta<typeof ProfileCompositionInput>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};
export const SettingsUnavailable: Story = {
  args: { scenario: "settings-unavailable" },
};
export const SignOutFails: Story = {
  args: { scenario: "logout-error" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Sign out" }),
    );
    await expect(
      await canvas.findByText("Sign out failed. Please try again."),
    ).toBeInTheDocument();
  },
};
