import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { Show } from "solid-js";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { WalletPortfolioShell } from "../wallet/wallet-portfolio-shell.tsx";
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
          <Show
            when={client.snapshot().walletPage}
            fallback={
              <main class="mx-auto max-w-3xl p-6">
                <h1 class="text-2xl font-semibold">Community feed fixture</h1>
                <p class="mt-3 text-muted-foreground">
                  Presentation fixture inside the production community shell.
                  Navigation destinations are real app links; this story does
                  not exercise routing or load a community.
                </p>
              </main>
            }
          >
            <Show
              when={client.snapshot().rewards}
              fallback={<WalletPortfolioShell state="rewards-off" />}
            >
              <WalletPortfolioShell
                state="signed-out"
                rewardsEnabled
                canSignIn={client.snapshot().canSignIn}
                onSignIn={() => void client.signIn()}
              />
            </Show>
          </Show>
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
    rewards: true,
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
export const WalletSignedOut: Story = {
  args: { signedIn: false, walletPage: true, rewards: true },
};
export const WalletDisabled: Story = {
  args: { signedIn: false, walletPage: true, rewards: false },
};
export const ResolvingSession: Story = { args: { ready: false } };
export const Busy: Story = { args: { busy: true } };
