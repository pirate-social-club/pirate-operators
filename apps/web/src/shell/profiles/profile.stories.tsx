import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { ProfileCompositionInput } from "../../../test/profile-composition-inputs.tsx";

// Reused from origin/main (`f4605c0`): real CommunityProfilePage over a
// scripted ProfileClient boundary.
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
/** One newest-first list of songs and videos. */
export const WithPosts: Story = {
  args: { scenario: "with-posts" },
  play: async ({ canvasElement }) => {
    // The songs are there at once; the videos join them.
    await waitFor(() =>
      expect(
        within(canvasElement).getAllByRole("article").map((post) => post.getAttribute("data-community-post")),
      ).toEqual(["video-1", "song-2", "video-5", "song-26"]),
    );
  },
};
export const NoNameYet: Story = { args: { scenario: "empty" } };
export const Loading: Story = { args: { scenario: "loading" } };
export const SignedOut: Story = { args: { scenario: "signed-out" } };
export const ProfileUnavailableOnce: Story = {
  args: { scenario: "read-error" },
};
export const ActivityUnavailableOnce: Story = {
  args: { scenario: "activity-error" },
};
/** No .pirate handle yet: the profile offers to get one. */
export const GetHandle: Story = {
  args: { scenario: "empty", canGetHandle: true },
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByRole("button", { name: "Claim handle" })).toBeVisible();
  },
};
