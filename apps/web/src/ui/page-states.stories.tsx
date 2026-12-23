import type { JSX } from "@solidjs/web";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { GateState } from "../live/gate-state.tsx";
import { YourSongsPage } from "../shell/reference/your-songs-page.tsx";
import type { AppView } from "../shell/routing.ts";
import { StudyAuthRequiredState } from "../study/presentation/studying-route-states.tsx";
import { CouldNotLoad, CouldNotRefresh, NotOpenYet, SignedOut } from "./page-states.tsx";

const meta = {
  title: "Components/Feedback/PageStates",
  tags: ["part"],
  component: SignedOut,
  args: { page: "notifications" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Paper Patterns/States/PageStates and Patterns/States/SignedOut: the one state a page shows when it has nothing of its own to draw. The app decides which in this order: not open yet, could not load, signed out, then the page.",
      },
    },
  },
  render: (args) => <div class="min-h-screen bg-background"><SignedOut {...args} onSignIn={fn()} /></div>,
} satisfies Meta<typeof SignedOut>;

export default meta;
type Story = StoryObj<typeof meta>;

const screen = (children: JSX.Element) => <div class="min-h-screen bg-background text-foreground">{children}</div>;

/** The signed-out page as the app draws it: its heading, and no second Sign in in the shell. */
const inShell = (view: AppView, children: JSX.Element, canSignIn = false) => (
  <CommunityAppShell
    name="Harbor Collective"
    communityId="harbor"
    view={view}
    walletPage={false}
    practiceOpen={false}
    signedIn={false}
    ready
    busy={false}
    canSignIn={canSignIn}
    onSignIn={fn()}
  >
    {children}
  </CommunityAppShell>
);

export const NotOpen: Story = {
  name: "Not open yet",
  render: () => <NotOpenYet slow={false} onCheck={fn()} />,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole("button")).toBeNull();
  },
};

export const NotOpenSlow: Story = {
  name: "Not open yet, slow",
  render: () => <NotOpenYet slow onCheck={fn()} />,
};

export const FailedToLoad: Story = {
  name: "Couldn't load",
  render: () => inShell("community", <CouldNotLoad thing="songs" onRetry={fn()} />),
};

export const NoConnection: Story = {
  render: () => screen(<CouldNotLoad thing="songs" offline onRetry={fn()} />),
};

export const FailedToRefresh: Story = {
  name: "Couldn't refresh",
  render: () => screen(<CouldNotRefresh onRetry={fn()} />),
};

export const Loading: Story = {
  render: () => screen(<GateState gate={{ kind: "loading" }} onRetry={fn()} />),
};

export const SignedOutWallet: Story = {
  render: () => screen(<GateState gate={{ kind: "signed-out", page: "wallet" }} onRetry={fn()} onSignIn={fn()} />),
};

export const SignedOutProfile: Story = {
  render: () => inShell("account", <GateState gate={{ kind: "signed-out", page: "profile" }} titleInHeader onRetry={fn()} onSignIn={fn()} />),
};

export const SignedOutSettings: Story = {
  render: () => inShell("settings", <GateState gate={{ kind: "signed-out", page: "settings" }} onRetry={fn()} onSignIn={fn()} />),
};

export const SignedOutNotifications: Story = {
  render: () => inShell("notifications", <GateState gate={{ kind: "signed-out", page: "notifications" }} onRetry={fn()} onSignIn={fn()} />),
};

export const SignedOutPost: Story = {
  render: () => screen(<GateState gate={{ kind: "signed-out", page: "post" }} onRetry={fn()} onSignIn={fn()} onClose={fn()} />),
};

export const SignedOutSongs: Story = {
  name: "Signed out, your songs",
  render: () => inShell("songs", (
    <YourSongsPage
      songs={[]}
      state="signed-out"
      trending={[{ id: "harbor-lights", title: "Harbor Lights", artist: "The Tidewater" }]}
      navigate={fn()}
      onSignIn={fn()}
    />
  )),
};

export const SessionEnded: Story = {
  render: () => screen(<GateState gate={{ kind: "signed-out", page: "wallet" }} ended onRetry={fn()} onSignIn={fn()} />),
};

export const SignInUnavailable: Story = {
  render: () => screen(<GateState gate={{ kind: "signed-out", page: "notifications" }} onRetry={fn()} />),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole("button")).toBeNull();
  },
};

export const SignedOutStudy: Story = {
  name: "Signed out, practice",
  render: () => screen(
    <StudyAuthRequiredState heading="Study" art title="Harbor Lights" ctaLabel="Sign in to study" onConnect={fn()} onExit={fn()} />,
  ),
};

export const SignedOutKaraoke: Story = {
  name: "Signed out, karaoke",
  render: () => screen(
    <StudyAuthRequiredState heading="Karaoke" exitLabel="Exit karaoke" art title="Harbor Lights" ctaLabel="Sign in to sing" onConnect={fn()} onExit={fn()} />,
  ),
};

export const SignedOutDance: Story = {
  name: "Signed out, dance",
  render: () => screen(
    <StudyAuthRequiredState heading="Dance" exitLabel="Back to song" art title="Harbor Lights" ctaLabel="Sign in to dance" onConnect={fn()} onExit={fn()} />,
  ),
};
