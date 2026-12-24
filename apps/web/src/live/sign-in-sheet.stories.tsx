import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal } from "solid-js";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunityAppShell } from "./app-shell.tsx";
import { CommunityPages } from "../shell/community-pages.tsx";
import { SignInSheet, type SignInSheetState } from "./sign-in-sheet.tsx";
import type { CommunityFeed } from "../api-contract.ts";

const meta = {
  title: "Community/Flows/Sign in",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Responsive sign-in sheet/dialog (Paper Flows/Auth/SignIn, node 115-0) rendered over the signed-out community screen with zero layout shift.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const previewFeed: CommunityFeed = {
  schema: "pirate.community-feed/1",
  communityId: "0x" + "1".repeat(64),
  posts: [
    {
      manifest: {
        schema: "pirate.community-post/3",
        postId: "0x" + "a".repeat(64),
        authorId: "0x" + "b".repeat(64),
        title: "Midnight Waves",
        language: "en",
        rating: "general",
      },
      audioUrl: "/fixture-audio/midnight-waves.mp3",
      postUrl: "/#song-" + "0x" + "a".repeat(64),
      transactionHash: "0x" + "c".repeat(64),
      lyricsText: "Hold the melody across the water",
    },
  ],
};

function SignInPreview(props: {
  initialState: SignInSheetState;
  onReload?: () => void;
  onAccount?: (known: boolean) => void;
}) {
  const [state, setState] = createSignal<SignInSheetState | null>(props.initialState);

  return (
    <CommunityAppShell
      name="Harbor Lights"
      communityId={previewFeed.communityId}
      view="home"
      walletPage={false}
      practiceOpen={false}
      signedIn={false}
      ready
      busy={state() === "working"}
      canSignIn={state() !== "unavailable"}
      onSignIn={() => setState("working")}
    >
      <CommunityPages
        view="home"
        hash="#/"
        name="Harbor Lights"
        description="Late-night recordings from the harbor."
        communityId={previewFeed.communityId}
        feed={previewFeed}
        session={null}
        settling={state() === "working"}
        busy={state() === "working"}
        error={false}
        study={false}
        karaoke={false}
        publisher={false}
        canSignIn={state() !== "unavailable"}
        rewards={false}
        offers={null}
        context={() => ({
          version: 1,
          communityId: previewFeed.communityId,
          session: null,
          songs: previewFeed.posts,
        })}
        onSignIn={() => setState("working")}
        onSignOut={fn()}
        onRefresh={fn()}
        onNavigate={fn()}
        onLearningLink={fn()}
      />
      <SignInSheet
        state={state()}
        account={"0x" + "4".repeat(40)}
        onAccount={props.onAccount}
        onRetry={() => setState("working")}
        onClose={() => setState(null)}
        onReload={props.onReload}
      />
    </CommunityAppShell>
  );
}

async function sheet(canvasElement: HTMLElement, heading: string) {
  const dialog = await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: heading });
  await expect(within(dialog).getByRole("heading", { name: heading })).toBeVisible();
  await expect(within(dialog).queryAllByRole("link")).toHaveLength(0);
  // One height, so nothing jumps when the state changes.
  await expect(dialog.offsetHeight).toBe(220);
  return dialog;
}

export const SigningIn: Story = {
  render: () => <SignInPreview initialState="working" />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement, "Signing in…");
    await expect(within(dialog).queryAllByRole("button")).toHaveLength(0);
    // The message sits exactly in the middle.
    const box = dialog.getBoundingClientRect();
    const message = within(dialog).getByRole("status").getBoundingClientRect();
    await expect(Math.abs(message.top + message.height / 2 - box.top - box.height / 2)).toBeLessThanOrEqual(1);
    await expect(Math.abs(message.left + message.width / 2 - box.left - box.width / 2)).toBeLessThanOrEqual(1);
    await userEvent.keyboard("{Escape}");
    await expect(dialog).toBeVisible();
  },
};

export const FailedReturn: Story = {
  render: () => <SignInPreview initialState="failed" />,
  play: async ({ canvasElement }) => {
    const dialog = await sheet(canvasElement, "Couldn’t sign in");
    await expect(within(dialog).getAllByRole("button")).toHaveLength(1);
    await expect(within(dialog).getByRole("button", { name: "Try again" })).toBeEnabled();
  },
};

const reload = fn();
export const Unavailable: Story = {
  render: () => <SignInPreview initialState="unavailable" onReload={reload} />,
  play: async ({ canvasElement }) => {
    reload.mockClear();
    const dialog = await sheet(canvasElement, "Can’t sign in right now");
    await expect(within(dialog).getAllByRole("button")).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole("button", { name: "Reload" }));
    await expect(reload).toHaveBeenCalledOnce();
  },
};

const account = fn();
/** The wallet remembers another account than the last one here, as after a payout. */
export const RememberedAccount: Story = {
  render: () => <SignInPreview initialState="account" onAccount={account} />,
  play: async ({ canvasElement }) => {
    account.mockClear();
    const dialog = await within(canvasElement.ownerDocument.body).findByRole("dialog");
    await expect(within(dialog).getByText("0x4444…4444")).toBeVisible();
    await expect(dialog.offsetHeight).toBe(220);
    const [keep, another] = within(dialog).getAllByRole("button");
    await userEvent.click(another!);
    await expect(account).toHaveBeenLastCalledWith(false);
    await userEvent.click(keep!);
    await expect(account).toHaveBeenLastCalledWith(true);
  },
};
