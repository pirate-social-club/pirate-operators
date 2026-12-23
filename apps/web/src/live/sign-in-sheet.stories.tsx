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
  errorMessage?: string;
  onReload?: () => void;
}) {
  const [state, setState] = createSignal<SignInSheetState>(props.initialState);
  const [open, setOpen] = createSignal(true);

  return (
    <CommunityAppShell
      name="Harbor Lights"
      communityId={previewFeed.communityId}
      view="home"
      walletPage={false}
      practiceOpen={false}
      signedIn={false}
      ready
      busy={state() === "waiting" || state() === "working"}
      canSignIn={state() !== "unavailable"}
      onSignIn={() => {
        setState("choose");
        setOpen(true);
      }}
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
        busy={state() === "waiting" || state() === "working"}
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
        onSignIn={() => {
          setState("choose");
          setOpen(true);
        }}
        onSignOut={fn()}
        onRefresh={fn()}
        onNavigate={fn()}
        onLearningLink={fn()}
      />
      <SignInSheet
        open={open()}
        state={state()}
        errorMessage={props.errorMessage}
        onContinue={() => setState("waiting")}
        onReload={props.onReload}
        onCancel={() => {
          setState("choose");
          setOpen(false);
        }}
        onOpenChange={setOpen}
      />
    </CommunityAppShell>
  );
}

export const Choose: Story = {
  render: () => <SignInPreview initialState="choose" />,
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "Sign in" },
    );
    const body = within(dialog);
    await expect(body.getByText("Share music. Find your people.")).toBeVisible();
    for (const [name, path] of [["Terms", "/terms"], ["Privacy", "/privacy"]] as const)
      await expect(body.getByRole("link", { name })).toHaveAttribute("href", path);
    await userEvent.click(body.getByRole("button", { name: "Continue" }));
    await expect(
      body.getByText("Finish in the new window, then come back here."),
    ).toBeVisible();
  },
};

export const Waiting: Story = {
  render: () => <SignInPreview initialState="waiting" />,
};

export const SigningIn: Story = {
  render: () => <SignInPreview initialState="working" />,
};

export const FailedReturn: Story = {
  render: () => (
    <SignInPreview
      initialState="failed"
      errorMessage="Couldn’t sign in. Try again."
    />
  ),
};

const reload = fn();
export const Unavailable: Story = {
  render: () => <SignInPreview initialState="unavailable" onReload={reload} />,
  play: async ({ canvasElement }) => {
    reload.mockClear();
    const dialog = within(
      await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Sign in" }),
    );
    await expect(dialog.getByRole("alert")).toHaveTextContent("Sign-in can’t start right now.");
    await expect(dialog.queryByRole("button", { name: "Continue" })).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Reload" }));
    await expect(reload).toHaveBeenCalledOnce();
  },
};
