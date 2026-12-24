import type { JSX } from "@solidjs/web";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { GateState } from "../live/gate-state.tsx";
import { YourSongsPage } from "../shell/reference/your-songs-page.tsx";
import type { AppView } from "../shell/routing.ts";
import { StudyAuthRequiredState } from "../study/presentation/studying-route-states.tsx";
import { ErrorState } from "./error-state.tsx";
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
const inShell = (view: AppView | "wallet", children: JSX.Element, canSignIn = false, couldNotLoad = false) => (
  <CommunityAppShell
    name="Harbor Collective"
    communityId="harbor"
    view={view === "wallet" ? "home" : view}
    walletPage={view === "wallet"}
    practiceOpen={false}
    signedIn={false}
    ready
    busy={false}
    canSignIn={canSignIn}
    couldNotLoad={couldNotLoad}
    onSignIn={fn()}
  >
    {children}
  </CommunityAppShell>
);

/** From its mark to its last button: the middle of a computer's window, and on a
 * phone the middle between the page's header and the bottom bar, give or take a gap. */
const inTheMiddle = async (canvasElement: HTMLElement, last: string) => {
  const box = (element: Element) => element.getBoundingClientRect();
  const mark = canvasElement.querySelector("[data-status-glyph]")!;
  const button = within(canvasElement).getAllByRole("button", { name: last })
    .filter((shown) => shown.checkVisibility()).at(-1)!;
  const middle = (box(mark).top + box(button).bottom) / 2 + scrollY;
  if (matchMedia("(min-width: 48rem)").matches) {
    await expect(Math.abs(middle - innerHeight / 2)).toBeLessThan(8);
    return;
  }
  const heading = canvasElement.querySelector("main h1");
  const top = heading && heading.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING
    ? box(heading).bottom + scrollY : 64;
  await expect(Math.abs(middle - (top + innerHeight - 80) / 2)).toBeLessThan(24);
};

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
  render: () => inShell("community", <CouldNotLoad thing="songs" onRetry={fn()} />, true, true),
  play: async ({ canvasElement }) => {
    // In the sidebar on a computer, at the top on a phone.
    const shown = within(canvasElement).getAllByRole("button", { name: "Sign in" }).filter((button) => button.checkVisibility());
    await expect(shown).toHaveLength(1);
    await inTheMiddle(canvasElement, "Try again");
  },
};

export const NoConnection: Story = {
  render: () => screen(<CouldNotLoad thing="songs" offline onRetry={fn()} />),
};

export const FailedToRefresh: Story = {
  name: "Couldn't refresh",
  render: () => screen(<CouldNotRefresh onRetry={fn()} />),
};

const publicSongs = () => (
  <main class="mx-auto w-full max-w-[640px] px-4 py-6">
    <ul class="flex flex-col divide-y divide-border-soft">
      {["Harbor Lights", "Midnight Waves", "Low Tide", "Paper Boats"].map((title) => (
        <li class="py-3">{title}</li>
      ))}
    </ul>
  </main>
);

export const NoConnectionInPlace: Story = {
  name: "No connection, in the app",
  render: () => inShell("community", <CouldNotLoad thing="songs" offline onRetry={fn()} />, true),
};

export const FailedToRefreshInPlace: Story = {
  name: "Couldn't refresh, in the app",
  render: () => inShell("community", <>{publicSongs()}<CouldNotRefresh onRetry={fn()} /></>, true),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText("Harbor Lights")).toBeVisible();
    await expect(within(canvasElement).getByRole("button", { name: "Try again" })).toBeEnabled();
  },
};

export const SessionEndedInPlace: Story = {
  name: "Session ended, in the app",
  render: () => inShell("wallet", <GateState gate={{ kind: "signed-out", page: "wallet" }} ended titleInHeader onRetry={fn()} onSignIn={fn()} />),
  play: ({ canvasElement }) => inTheMiddle(canvasElement, "Sign in"),
};

// The app has no German or Arabic yet. These two show that the layout holds a
// long title and mirrors; the words are Paper's.
export const LongTranslation: Story = {
  render: () => inShell("settings", (
    <ErrorState page="whole" tone="calm" lang="de"
      title="Melde dich an, um deine Benachrichtigungseinstellungen zu ändern"
      primaryAction={{ label: "Anmelden", onClick: fn() }} />
  )),
};

export const RightToLeft: Story = {
  render: () => (
    <div dir="rtl" lang="ar">
      {inShell("wallet", (
        <ErrorState page="whole" tone="calm" lang="ar" dir="rtl"
          title="سجّل الدخول لعرض محفظتك"
          primaryAction={{ label: "تسجيل الدخول", onClick: fn() }} />
      ))}
    </div>
  ),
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

const settingsHeader = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await expect(canvas.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(canvas.getByRole("link", { name: "Back", hidden: true })).toHaveAttribute("href", "#/account");
};

export const SettingsLoading: Story = {
  name: "Settings loading",
  render: () => inShell("settings", <GateState gate={{ kind: "loading" }} settings onRetry={fn()} />),
  play: ({ canvasElement }) => settingsHeader(canvasElement),
};

export const SettingsFailed: Story = {
  name: "Settings could not load",
  render: () => inShell("settings", <GateState gate={{ kind: "failed", thing: "your settings" }} settings onRetry={fn()} onSignOut={fn()} />),
  play: ({ canvasElement }) => settingsHeader(canvasElement),
};

export const SignedOutSettings: Story = {
  render: () => inShell("settings", <GateState gate={{ kind: "signed-out", page: "settings" }} onRetry={fn()} onSignIn={fn()} />),
};

export const SignedOutNotifications: Story = {
  render: () => inShell("notifications", <GateState gate={{ kind: "signed-out", page: "notifications" }} onRetry={fn()} onSignIn={fn()} />),
  play: ({ canvasElement }) => inTheMiddle(canvasElement, "Sign in"),
};

export const SignedOutPost: Story = {
  render: () => screen(<GateState gate={{ kind: "signed-out", page: "post" }} onRetry={fn()} onSignIn={fn()} onClose={fn()} />),
  play: async ({ canvasElement }) => {
    // Without a bottom bar on a phone, which only the app has.
    if (matchMedia("(min-width: 48rem)").matches) await inTheMiddle(canvasElement, "Sign in");
  },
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

export const SessionEndedSongs: Story = {
  name: "Session ended, your songs",
  render: () => inShell("songs", (
    <YourSongsPage
      songs={[]}
      state="signed-out"
      sessionEnded
      trending={[{ id: "harbor-lights", title: "Harbor Lights", community: "Harbor Collective", studyPath: "/?study=harbor-lights" }]}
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
