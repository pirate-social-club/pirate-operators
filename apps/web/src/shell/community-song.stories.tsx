import { createSignal, onCleanup, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within, waitFor } from "storybook/test";
import { ShellCompositionPreview, songEarnActivities, songPostComment } from "../../test/shell-composition-inputs.tsx";
import { createDiscussion, PlannedSong, type PostComment } from "../../test/song-engagement.tsx";
import { VerifySheet, type VerifyDevice, type VerifyState } from "../verification/verify-sheet.tsx";
import { SignInSheet } from "../live/sign-in-sheet.tsx";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { publicPlaybackAccess } from "./playback-access.ts";
import { SongPlaybackProvider } from "./player/playback-context.tsx";
import type { CommunityPost } from "./reference/community-model.ts";
import {
  SongDetailScreen,
  type SongDetailScreenProps,
} from "./song-detail-screen.tsx";

const readStoryPlayback = async () => publicPlaybackAccess("/storybook/silence.wav");

const EARN_ACTIVITIES = songEarnActivities("harbor-lights").map(activity => ({ ...activity, onClick: fn() }));

// Paper Screens/Posts/Post (node BWD-0) song post fixture.
const SONG_POST: CommunityPost = {
  id: "harbor-lights-post",
  kind: "song",
  authorHandle: "wavemaker",
  authorPersonaId: "wavemaker",
  title: "Harbor Lights",
  mediaTitle: "Harbor Lights",
  mediaArtist: "The Tidewater",
  body: "Late-night loop, take two.",
  readPlayback: readStoryPlayback,
};

const LONG_TITLE_ANONYMOUS_SONG_POST: CommunityPost = {
  id: "anonymous-song-only-post",
  kind: "song",
  title:
    "Harbor Lights Over the North Breakwater at Midnight (Extended Acoustic First-Listen Take)",
  mediaTitle:
    "Harbor Lights Over the North Breakwater at Midnight (Extended Acoustic First-Listen Take)",
  body: "",
  readPlayback: readStoryPlayback,
};

const MEMBER_COMMENTS = [songPostComment("Harbor Lights")];

const THREAD_COMMENTS: readonly PostComment[] = [
  {
    id: "comment-nightowl",
    authorHandle: "nightowl.8s28",
    authorPersonaId: "nightowl.8s28",
    ageLabel: "12m",
    body: "Low Tide on the night bus.",
    voteCount: 1,
  },
  {
    id: "comment-wavemaker",
    authorHandle: "wavemaker",
    authorPersonaId: "wavemaker",
    ageLabel: "1h",
    body: "Harbor Lights, every morning this week.",
    voteCount: 6,
    replies: [
      {
        id: "reply-harbor",
        authorHandle: "harbor.8s28",
        authorPersonaId: "harbor.8s28",
        ageLabel: "40m",
        body: "Same. The second verse.",
        voteCount: 2,
      },
    ],
  },
];

interface SongPostStoryProps extends SongDetailScreenProps {
  readonly signedIn?: boolean;
  readonly member?: boolean;
  readonly comments?: readonly PostComment[];
}

// Stands in for the check a phone or scanner completes elsewhere. Nothing is sent.
function StoryVerification(props: { onCancel: () => void; onVerified: () => void }) {
  const device: VerifyDevice = window.matchMedia("(max-width: 767px)").matches ? "iphone" : "desktop";
  const [state, setState] = createSignal<VerifyState>({ step: "start" });
  let timer: number | undefined;
  const stop = () => window.clearTimeout(timer);
  const complete = () => {
    stop();
    timer = window.setTimeout(props.onVerified, 2500);
  };
  const back = () => {
    stop();
    setState({ step: "start" });
  };
  const cancel = () => {
    stop();
    props.onCancel();
  };
  onCleanup(stop);
  return (
    <VerifySheet
      state={state()}
      device={device}
      qrSrc="/storybook/sample-scan.svg"
      onCloseAutoFocus={event => event.preventDefault()}
      onChoose={method => {
        setState({ step: "scan", method });
        // A computer has nothing to press: the phone that scans the code finishes.
        if (device === "desktop") complete();
      }}
      onOpenApp={method => {
        setState({ step: "waiting", method });
        complete();
      }}
      onBack={back}
      onRetry={back}
      onCancel={cancel}
      onClose={cancel}
    />
  );
}

// Stands in for the sign-in window, which opens by itself.
function StorySignIn(props: { onSignedIn: () => void }) {
  const timer = window.setTimeout(() => props.onSignedIn(), 1500);
  onCleanup(() => window.clearTimeout(timer));
  return <SignInSheet state="working" />;
}

function SongPostStoryFrame(props: SongPostStoryProps) {
  const [signedIn, setSignedIn] = createSignal(props.signedIn ?? true);
  const [joined, setJoined] = createSignal(props.signedIn !== false && props.member === true);
  const [dialog, setDialog] = createSignal<"sign-in" | "verify">();
  let pending: { resume: () => void; opener: Element | null; focus?: "composer" } | undefined;
  const finish = (confirmed: boolean) => {
    const action = pending;
    pending = undefined;
    setDialog(undefined);
    if (!action) return;
    if (confirmed) {
      setJoined(true);
      action.resume();
    }
    if (confirmed && action.focus === "composer") return;
    if (action.opener instanceof HTMLElement) {
      const opener = action.opener;
      requestAnimationFrame(() => { if (opener.isConnected) opener.focus({ preventScroll: true }); });
    }
  };
  const afterSignIn = () => {
    setSignedIn(true);
    setDialog(undefined);
    const action = pending;
    if (action) requestAnimationFrame(() => { if (pending === action) setDialog("verify"); });
  };
  const request = (resume: () => void, focus?: "composer") => {
    if (joined()) return resume();
    pending = { resume, focus, opener: document.activeElement };
    setDialog(signedIn() ? "verify" : "sign-in");
  };
  const thread = createDiscussion(props.comments ?? [], { ready: joined, request });
  return (
    <SongPlaybackProvider scopeKey="story:harbor-collective">
      <CommunityAppShell
        name={props.communityName}
        communityId="harbor-collective"
        view="song"
        walletPage={false}
        practiceOpen={false}
        signedIn={signedIn()}
        ready
        busy={false}
        canSignIn
        accountHandle={signedIn() ? "harbor.8s28" : undefined}
        onSignIn={() => setDialog("sign-in")}
      >
        <Show when={props.comments} fallback={<SongDetailScreen {...props} />}>
          <PlannedSong {...props} thread={thread} earnActivities={EARN_ACTIVITIES} />
        </Show>
        <Show when={dialog() === "sign-in"}>
          <StorySignIn onSignedIn={afterSignIn} />
        </Show>
        <Show when={dialog() === "verify"}>
          <StoryVerification onCancel={() => finish(false)} onVerified={() => finish(true)} />
        </Show>
      </CommunityAppShell>
    </SongPlaybackProvider>
  );
}

const meta = {
  title: "Community/Screens/Song detail",
  tags: ["screen"],
  component: SongPostStoryFrame,
  args: {
    communityName: "Harbor Collective",
    post: SONG_POST,
    ageLabel: "2h",
    comments: MEMBER_COMMENTS,
    member: true,
    menuActions: [
      { label: "Make a video", run: fn() },
      { label: "Share", run: fn() },
      { label: "Copy IPFS CID", run: fn() },
    ],
    signedIn: true,
    onBack: fn(),
    onOpenCommunity: fn(),
    onRetry: fn(),
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The app route uses CommunityPages. Planned engagement examples supply optional inputs to SongDetailScreen for Paper’s Screens/Posts/Post and Parts/Rewards/SongEarnSheet. The planned examples use the kit pills. A short wait simulates sign-in with a handle. Reading and listening stay open. Joining gates votes, comments and replies and opens the shared VerifySheet, where a story-only timer stands in for the check. No identity or comment leaves this story.",
      },
    },
  },
} satisfies Meta<typeof SongPostStoryFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

// The mounted route without a discussion service.
export const AppRoute: Story = {
  parameters: { controls: { disable: true } },
  render: () => <ShellCompositionPreview scenario="song-detail-rewards" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const links = within(
      await page.findByRole("navigation", { name: "Song activities" }),
    );
    await expect(links.getByRole("link", { name: "Study" })).toHaveAttribute("href", "/?study=a");
    await expect(page.queryByRole("region", { name: "Karaoke draw" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Rewards, 1 activity" }));
    const sheet = within(await within(document.body).findByRole("dialog", { name: "Rewards" }));
    await expect(sheet.getByRole("link", { name: "Study" })).toHaveAttribute("href", "/?study=a");
    await expect(sheet.getAllByRole("button", { name: "Lottery terms" })).toHaveLength(1);
    await expect(sheet.getByRole("link", { name: "Karaoke" })).toHaveAttribute("href", "/?sing=a");
    await expect(sheet.queryByRole("region", { name: "Karaoke draw" })).toBeNull();
    await expect(sheet.queryByRole("link", { name: "Wallet" })).toBeNull();
    await userEvent.click(sheet.getByRole("button", { name: "Lottery terms" }));
    const terms = within(await within(document.body).findByRole("dialog", { name: "Karaoke draw" }));
    await expect(terms.getByRole("region", { name: "Karaoke draw" })).toBeVisible();
    await userEvent.click(terms.getByRole("button", { name: "Back to rewards" }));
    await expect(await within(document.body).findByRole("dialog", { name: "Rewards" })).toBeVisible();
  },
};

export const AppRouteVisitor: Story = {
  parameters: { controls: { disable: true } },
  render: () => <ShellCompositionPreview scenario="song-detail-rewards-visitor" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const activities = within(
      await page.findByRole("navigation", { name: "Song activities" }),
    );
    await expect(activities.getByRole("link", { name: "Study" })).toHaveAttribute("href", "/?study=a");
    await expect(activities.getByRole("link", { name: "Karaoke" })).toHaveAttribute("href", "/?sing=a");
    await expect(page.getByRole("button", { name: "Rewards, 0 activities" })).toHaveTextContent("0");
  },
};

export const AppRouteCheckingSession: Story = {
  parameters: { controls: { disable: true } },
  render: () => <ShellCompositionPreview scenario="song-detail-rewards-pending" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(
      await page.findByRole("navigation", { name: "Song activities" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Rewards, 0 activities" })).toHaveTextContent("0");
  },
};

export const AppRouteWithoutRewards: Story = {
  parameters: { controls: { disable: true } },
  render: () => <ShellCompositionPreview scenario="song-detail" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const activities = within(await page.findByRole("navigation", { name: "Song activities" }));
    await expect(activities.getByRole("link", { name: "Study" })).toHaveAttribute("href", "/?study=a");
    await expect(activities.getByRole("link", { name: "Karaoke" })).toHaveAttribute("href", "/?sing=a");
    await expect(within(page.getByRole("group", { name: "Post actions" })).getByRole("button", { name: "Rewards, 0 activities" })).toBeVisible();
    await expect(page.queryByRole("form", { name: "Comment on this song" })).toBeNull();
    const options = page.getByRole("button", { name: "Post options" });
    await userEvent.click(options);
    const menu = within(canvasElement.ownerDocument.body);
    await expect(await menu.findByRole("menuitem", { name: "Copy IPFS CID" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Share" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
  },
};

export const SongLeader: Story = {
  args: {
    comments: THREAD_COMMENTS,
    leader: { handle: "deckhand.pirate", current: 41, onOpen: fn() },
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const button = page.getByRole("button", { name: "Leaderboard, number 1 is deckhand.pirate, 41 day streak" });
    await expect(button.getBoundingClientRect().height).toBe(60);
    const next = window.matchMedia("(min-width: 768px)").matches
      ? page.getByRole("textbox", { name: "Add a comment" })
      : page.getByRole("region", { name: "Comments" });
    await expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(next.getBoundingClientRect().top);
  },
};

const longHandle = "tidewater-and-the-night-shift-singers.pirate";
export const SongLeaderNarrow: Story = {
  args: {
    comments: THREAD_COMMENTS,
    leader: { handle: longHandle, current: 41, onOpen: fn() },
  },
  render: (args) => (
    <div class="[&_main]:max-w-[320px]">
      <SongPostStoryFrame {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const button = page.getByRole("button", { name: `Leaderboard, number 1 is ${longHandle}, 41 day streak` });
    const handle = within(button).getByText(longHandle);
    await expect(handle.scrollWidth).toBeGreaterThan(handle.clientWidth);
    await expect(getComputedStyle(handle).textOverflow).toBe("ellipsis");
    await expect(button.scrollWidth).toBe(button.clientWidth);
    await expect(button.getBoundingClientRect().height).toBe(60);
  },
};

export const SignedIn: Story = {
  name: "Member engagement (planned)",
  play: async ({ canvasElement }) => {
    const main = within(canvasElement).getByRole("main");
    const form = within(main).getByRole("form", { name: "Comment on this song" });
    const field = within(form).getByRole("textbox", { name: "Add a comment" });
    const send = within(form).getByRole("button", { name: "Send comment" });
    await expect(field).toBeVisible();
    await expect(send).toBeDisabled();
    await userEvent.type(field, "  Play it again  ");
    await userEvent.click(send);
    await expect(await within(main).findByText("Play it again")).toBeVisible();
    await userEvent.click(within(main).getAllByRole("button", { name: "Reply" })[0]);
    await expect(await within(form).findByRole("textbox", { name: "Add a reply" })).toBeVisible();
    await userEvent.click(within(main).getByRole("button", { name: "Cancel" }));
    await expect(field).toHaveValue("");
    await expect(send).toBeDisabled();
  },
};

export const Visitor: Story = {
  name: "Visitor thread (planned)",
  args: {
    signedIn: false,
    comments: THREAD_COMMENTS,
    member: false,
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByText("Same. The second verse.")).toBeVisible();
    await expect(page.queryByRole("textbox", { name: "Add a comment" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Join to comment" }));
    const dialog = await within(document.body).findByRole("dialog", { name: "Signing in…" });
    await expect(dialog).toBeVisible();
    // Joining goes on to the check, which can be left.
    await within(document.body).findByText("Prove you’re human", {}, { timeout: 5000 });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
  },
};

export const JoinCheck: Story = {
  name: "Join after proving you're human (planned)",
  args: { signedIn: true, member: false, comments: THREAD_COMMENTS },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Join to comment" }));
    const dialog = await within(document.body).findByRole("dialog");
    await expect(within(dialog).getByText("Prove you’re human")).toBeVisible();
  },
};

export const EarnSheet: Story = {
  name: "Activity rewards (planned)",
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Rewards, 3 activities" }));
    const dialog = await within(document.body).findByRole("dialog");
    await expect(within(dialog).getByText("Rewards")).toBeVisible();
    await expect(within(dialog).getByText("Study")).toBeVisible();
    await expect(within(dialog).getByText("Karaoke")).toBeVisible();
    await expect(within(dialog).getByText("Dance")).toBeVisible();
  },
};

export const AnonymousSongOnlyLongTitle: Story = {
  args: {
    signedIn: false,
    post: LONG_TITLE_ANONYMOUS_SONG_POST,
    ageLabel: undefined,
    comments: undefined,
    activities: undefined,
  },
};

export const Loading: Story = {
  play: async ({ canvasElement }) => {
    const status = within(canvasElement).getByRole("status");
    await expect(within(status).getByRole("heading", { level: 1, name: "Loading post…" })).toBeVisible();
  },
  args: {
    loading: true,
    post: undefined,
    comments: undefined,
  },
};

export const Unavailable: Story = {
  args: {
    post: undefined,
    comments: undefined,
  },
};
