import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { Show } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { NotificationsPage } from "./notifications-page.tsx";
import {
  createCommunityShellStoryClient,
  type CommunityShellStoryState,
} from "./community-shell-story-client.ts";

function ShellRouteFixture(props: CommunityShellStoryState) {
  const client = createCommunityShellStoryClient(props);
  return (
    <CommunityAppShell
      {...client.snapshot()}
      onSignIn={() => void client.signIn()}
    >
      <Show
        when={client.snapshot().view === "notifications"}
        fallback={
          <main class="mx-auto max-w-3xl p-6">
            <h1 class="text-2xl font-semibold">Community feed fixture</h1>
            <p class="mt-3 text-muted-foreground">
              Presentation fixture inside the production community shell.
              Navigation destinations are real app links; this story does not
              exercise routing or load a community.
            </p>
          </main>
        }
      >
        <NotificationsPage />
      </Show>
    </CommunityAppShell>
  );
}

const meta = {
  title: "Shell/Screens/Community app shell",
  tags: ["screen"],
  component: ShellRouteFixture,
  args: {
    name: "Harbor Collective",
    communityId: "harbor-collective",
    view: "home",
    walletPage: false,
    practiceOpen: false,
    signedIn: false,
    ready: true,
    busy: false,
    canSignIn: true,
    accountHandle: "harbor.8s28",
  },
  render: (args) => <ShellRouteFixture {...args} />,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Renders the production CommunityAppShell from a story-only session/community client boundary matching Paper `Parts/Shell/AppSidebar`, `Parts/Shell/AppShellChrome`, and `Screens/Shell/Notifications`.",
      },
    },
  },
} satisfies Meta<typeof ShellRouteFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Anonymous: Story = {};
export const SignedIn: Story = { args: { signedIn: true } };
export const NotificationsEmpty: Story = {
  args: { signedIn: true, view: "notifications" },
};
export const ResolvingSession: Story = { args: { ready: false } };
export const Busy: Story = { args: { busy: true } };

// Proposal, not yet on the approved Paper board: the Store listed before it
// opens, and the community's chosen avatar beside its name.
const harborAvatar = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160"><rect width="160" height="160" fill="rgb(31,59,77)"/><circle cx="112" cy="48" r="14" fill="rgb(244,201,107)"/><path d="M0 108c26-10 54-10 80 0s54 10 80 0v52H0z" fill="rgb(47,111,126)"/></svg>',
)}`;
export const StoreComingSoon: Story = {
  args: { view: "notifications", storeComingSoon: true },
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    const menu = screen.queryByRole("button", { name: "Open navigation" });
    if (menu) await userEvent.click(menu);
    const page = within(canvasElement.ownerDocument.body);
    const rows = await page.findAllByText("Coming soon");
    await expect(rows.filter((row) => row.checkVisibility())).toHaveLength(1);
    await expect(page.queryByRole("link", { name: /Store/ })).toBeNull();
  },
};
export const StoreComingSoonSignedIn: Story = {
  args: { signedIn: true, storeComingSoon: true },
};
export const ChosenCommunityAvatar: Story = {
  args: { communityAvatarSrc: harborAvatar, storeComingSoon: true },
};
