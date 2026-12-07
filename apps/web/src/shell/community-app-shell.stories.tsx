import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { Show } from "solid-js";
import { ErrorState } from "../design-system.ts";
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
            <main class="mx-auto flex min-h-[70vh] w-full max-w-[640px] flex-col items-center justify-center px-5 py-12">
              <Show
                when={client.snapshot().rewards}
                fallback={
                  <ErrorState
                    centered
                    headingLevel="h1"
                    tone="blocked"
                    title="Wallet is not enabled on this community"
                    description="Rewards and claims are turned off on this host right now."
                    primaryAction={{ label: "Go home", href: "/#/" }}
                  />
                }
              >
                <ErrorState
                  centered
                  headingLevel="h1"
                  tone="blocked"
                  title="Sign in to view your wallet"
                  description="Sign in with your account to view balances, credits, and reward claims."
                  primaryAction={{
                    label: "Sign in",
                    onClick: () => void client.signIn(),
                  }}
                  secondaryAction={{ label: "Go home", href: "/#/" }}
                />
              </Show>
            </main>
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
