import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { ProfileCompositionInput } from "../../../test/profile-composition-inputs.tsx";
import { PageFrame, SignedOut as SignedOutState } from "../../ui/page-states.tsx";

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
export const SignedOut: Story = {
  render: () => (
    <div class="min-h-screen bg-background text-foreground">
      <PageFrame title="Profile" routePath="/#/account">
        <SignedOutState page="profile" onSignIn={fn()} />
      </PageFrame>
    </div>
  ),
};
export const ProfileUnavailableOnce: Story = {
  args: { scenario: "read-error" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Couldn’t load this profile");
    await expect(canvasElement.querySelector('[data-status-glyph="failed"]')).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Try again" })).toBeEnabled();
    await expect(canvas.queryByRole("link", { name: "Settings" })).toBeNull();
  },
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
/** With a picture, a cover, a bio and the community's name. */
export const FilledIn: Story = {
  args: { scenario: "full" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Songs from the north pier, mostly at night.")).toBeVisible();
    await expect(canvas.getByText("Harbor Collective")).toBeVisible();
    await expect(canvas.getByRole("link", { name: "Edit" })).toBeVisible();
  },
};
export const AnotherPerson: Story = {
  args: { scenario: "person" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { level: 1, name: "harbor.pirate" })).toBeVisible();
    await expect(canvas.queryByRole("link", { name: "Edit" })).toBeNull();
  },
};
export const PersonUnavailable: Story = {
  args: { scenario: "person-gone" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "This profile is unavailable" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Try again" })).toBeNull();
  },
};
/** Edit is a page of its own with one Save. */
export const Edit: Story = {
  args: { scenario: "edit" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Edit profile" }));
    await expect(await canvas.findByRole("button", { name: "Save" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Remove avatar" })).toBeNull();
    await expect(await canvas.findByDisplayValue("Songs from the north pier, mostly at night.")).toBeVisible();
  },
};
