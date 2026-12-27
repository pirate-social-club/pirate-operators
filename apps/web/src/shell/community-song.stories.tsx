import type { OwnerTrivia, TriviaStatus } from "../../../../packages/community/trivia-jobs.ts";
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

import type { VersionedTrivia } from "../../../../packages/community/song-trivia.ts";
import { ManagedSongTrivia, SongTriviaQuiz, SongTriviaControls, type AnnotationCheck } from "./song-trivia.tsx";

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
    menuActions: [{ label: "Publication receipt", run: fn() }],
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

// The mounted route, with only what the app reads today: no votes or comments.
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
    await expect(sheet.queryByRole("link", { name: "Study" })).toBeNull();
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
    await expect(page.queryByRole("button", { name: /^Rewards, / })).toBeNull();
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
    await expect(page.queryByRole("button", { name: /^Rewards, / })).toBeNull();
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
    await expect(page.queryByRole("group", { name: "Post actions" })).toBeNull();
    await expect(page.queryByRole("form", { name: "Comment on this song" })).toBeNull();
    const options = page.getByRole("button", { name: "Post options" });
    await userEvent.click(options);
    const menu = within(canvasElement.ownerDocument.body);
    await expect(await menu.findByText("Publication receipt")).toBeVisible();
    await expect(menu.queryByText("Manage trivia")).toBeNull();
    await userEvent.keyboard("{Escape}");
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
// Fictional annotations, never attributed to a real external page.
const questions = [
  {
    prompt: "Why does the narrator keep the ticket?",
    choices: ["To remember the date of departure", "To leave a way back open", "To prove the fare was paid", "To save a seat for a friend"],
    answer: 1,
    explanation: "Keeping the ticket lets the narrator imagine coming back. Leaving still feels reversible.",
  },
  {
    prompt: "What does the station clock represent?",
    choices: ["The end of a long wait", "A delay on the journey", "A decision put off", "The start of a new day"],
    answer: 2,
    explanation: "The stopped clock echoes a choice the narrator keeps putting off.",
  },
];

const exampleQuote = {
  quoteId: "preview", songId: 41, title: "Last train", artist: "Harbor Lights", maxCents: 32, passages: 2, maxQuestions: 2,
};

function TriviaSong(props: { quiz?: VersionedTrivia; empty?: boolean; publisher?: boolean; unlinked?: boolean; single?: boolean; owner?: boolean; initial?: AnnotationCheck; hidden?: boolean; failure?: "check" | "add" | "hide" }) {
  const [manage, setManage] = createSignal(!!props.unlinked || !!props.initial || !!props.hidden || !!props.failure);
  const [hidden, setHidden] = createSignal(!!props.hidden);
  const [added, setAdded] = createSignal(false);
  const [source, setSource] = createSignal<number>();
  const none = () => !added() && (!!props.unlinked || props.initial === "no-source");
  return (
    <SongPostStoryFrame
      communityName="Harbor Collective"
      post={{ ...SONG_POST, title: "Last train", mediaTitle: "Last train", mediaArtist: "Harbor Lights", body: "" }}
      ageLabel="2h"
      onBack={fn()}
      onOpenCommunity={fn()}
      menuActions={props.publisher ? [{ label: "Manage trivia", run: () => setManage(true) }] : props.owner ? [
        { label: "Publication receipt", run: fn() },
        { label: "Edit song", run: fn() },
        { label: "Manage trivia", run: () => setManage(true) },
        { label: "Withdraw song", run: fn() },
      ] : [{ label: "Publication receipt", run: fn() }]}
      activities={[
        { id: "karaoke", label: "Karaoke", href: "#karaoke", onClick: fn() },
        { id: "dance", label: "Dance", href: "#dance", onClick: fn() },
      ]}
      extraContent={
        <Show when={manage()} fallback={
          <Show when={!hidden() && !none()}>
            <SongTriviaQuiz
              data={props.quiz ?? { songId: 41, questions: props.single && !added() ? questions.slice(0, 1) : questions }}
              onSource={index => setSource(index)}
            />
            <Show when={source() !== undefined}>
              <aside class="rounded-xl bg-card p-4 text-sm">
                <h3 class="font-semibold">Example annotation</h3>
                <p>{source() === 0 ? "The ticket gives the narrator a way back, even after leaving." : "The station clock stops whenever the narrator avoids choosing."}</p>
                <button class="mt-2 text-primary-text" type="button" onClick={() => setSource(undefined)}>Close source</button>
              </aside>
            </Show>
          </Show>
        }>
          <SongTriviaControls
            initial={props.initial}
            initialSource={props.initial === "no-source" ? "42" : undefined}
            hasQuiz={!none()}
            hidden={hidden()}
            onCheck={async reference => {
              if (props.failure === "check") throw new Error("Fixture offline");
              if (reference === "42") return "no-source";
              if (reference === "43") return "unsuitable";
              if (reference && reference !== "41" && reference !== "https://genius.com/Harbor-lights-last-train-lyrics")
                return "unresolved";
              if (props.publisher) return "eligible";
              return added() ? "unchanged" : exampleQuote;
            }}
            onHide={async value => {
              if (props.failure === "hide") throw new Error("Fixture offline");
              setHidden(value);
            }}
            onAdd={props.publisher ? undefined : async quote => {
              if (quote.quoteId !== exampleQuote.quoteId || quote.songId !== 41) throw new Error("Invalid preview quote");
              if (props.failure === "add") throw new Error("Fixture offline");
              if (props.empty) return { noQuestions: true, spentCents: 3 } as const;
              setAdded(true);
            }}
            onDone={() => { setSource(undefined); setManage(false); }}
          />
        </Show>
      }
    />
  );
}

// Preserve the old one-use quote regression in isolation from the song route.
export const TriviaChangedBeforeConfirmation: Story = {
  render: () => {
    const [open, setOpen] = createSignal(true);
    return <main><h1>Manual source preview</h1><ManagedSongTrivia managing={open()} onDone={() => setOpen(false)} actions={{
      view: () => ({ allowed: true, owner: true, linked: false, hidden: false }),
      check: async reference => reference === "41" ? exampleQuote : "needs-id",
      confirm: async () => "stale", hide: async () => {}, cancel: () => {},
    }} /></main>;
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const field = await page.findByRole("textbox", { name: "Genius song URL or ID" });
    await userEvent.type(field, "https://genius.com/Harbor-lights-last-train-lyrics{Enter}");
    await expect(await page.findByText(/Enter the numeric Genius song ID/)).toBeVisible();
    await userEvent.clear(field);
    await userEvent.type(field, "41{Enter}");
    await userEvent.click(await page.findByRole("button", { name: "Create quiz" }));
    await expect(await page.findByText(/offer is no longer current/)).toBeVisible();
    await expect(page.queryByText(/may have cost credits/)).toBeNull();
    await expect(page.queryByRole("button", { name: "Create quiz" })).toBeNull();
    await expect(page.getByRole("button", { name: "Check source" })).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(page.queryByRole("region", { name: "Song trivia" })).toBeNull();
  },
};

let finishTrivia: (value: TriviaStatus) => void;
const startTrivia = fn((_url?: string) => {});
function OwnerPreview(props: { linked?: boolean; running?: boolean }) {
  let status: TriviaStatus = { state: props.running ? "running" : "idle", linked: !!props.linked };
  const listeners = new Set<() => void>();
  finishTrivia = value => { status = value; listeners.forEach(listener => listener()); };
  const actions: OwnerTrivia = {
    read: () => status,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    generate(url) { startTrivia(url); finishTrivia({ ...status, state: "running" }); },
  };
  return <ShellCompositionPreview scenario="song-detail" songTrivia={song => song.postId === "a" ? actions : undefined} />;
}

export const AddTrivia: Story = {
  render: () => <OwnerPreview />,
  play: async ({ canvasElement }) => {
    startTrivia.mockClear();
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: "Post options" }));
    await userEvent.click(await page.findByRole("menuitem", { name: "Add trivia" }));
    const field = await page.findByRole("textbox", { name: "Genius.com URL" });
    await expect(page.getByRole("button", { name: "Generate" })).toBeDisabled();
    const url = "https://genius.com/The-tidewater-harbor-lights-lyrics";
    await userEvent.type(field, url);
    await userEvent.click(page.getByRole("button", { name: "Generate" }));
    await expect(startTrivia).toHaveBeenCalledWith(url);
    await expect(await page.findByText("Generating trivia")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Dismiss trivia message" }));
    await userEvent.click(page.getByRole("button", { name: "Post options" }));
    const item = await page.findByRole("menuitem", { name: "Generating trivia…" });
    await expect(item.matches(":disabled,[aria-disabled=true],[data-disabled]")).toBe(true);
    await userEvent.keyboard("{Escape}");
    finishTrivia({ state: "added", linked: true, count: 2 });
    await expect(await page.findByText("2 questions added")).toBeVisible();
    await expect(page.queryByRole("region", { name: "Song trivia" })).toBeNull();
    await expect(startTrivia).toHaveBeenCalledTimes(1);
  },
};
export const RefreshTrivia: Story = {
  render: () => <OwnerPreview linked />,
  play: async ({ canvasElement }) => {
    startTrivia.mockClear();
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: "Post options" }));
    await userEvent.click(await page.findByRole("menuitem", { name: "Refresh trivia" }));
    await expect(await page.findByText("Generating trivia")).toBeVisible();
    finishTrivia({ state: "unchanged", linked: true });
    await expect(await page.findByText("No new annotations")).toBeVisible();
    await expect(startTrivia).toHaveBeenCalledTimes(1);
  },
};
export const TriviaOnReturn: Story = {
  render: () => <OwnerPreview running />,
  play: async ({ canvasElement }) => {
    startTrivia.mockClear();
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByText("Generating trivia")).toBeVisible();
    await userEvent.click(await page.findByRole("button", { name: "Post options" }));
    await expect(await page.findByRole("menuitem", { name: "Generating trivia…" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    finishTrivia({ state: "failed", linked: false });
    await expect(await page.findByText("Couldn’t generate trivia. Try again.")).toBeVisible();
    await expect(startTrivia).not.toHaveBeenCalled();
  },
};

export const Trivia: Story = { render: () => <TriviaSong /> };
export const TriviaSource: Story = { render: () => <TriviaSong owner unlinked /> };
export const TriviaManualSource: Story = {
  render: () => <TriviaSong owner unlinked />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const field = await page.findByRole("textbox", { name: "Genius song URL or ID" });
    const check = () => page.getByRole("button", { name: "Check source" });
    const create = () => page.queryByRole("button", { name: "Create quiz" });
    await expect(check()).toBeDisabled();
    for (const invalid of ["0", "https://genius.com.example/Last-train-lyrics", "https://genius.com/artists/41"]) {
      await userEvent.clear(field);
      await userEvent.type(field, invalid);
      await userEvent.click(check());
      await expect(await page.findByRole("alert")).toHaveTextContent("Enter a Genius song URL or numeric song ID.");
      await expect(create()).toBeNull();
    }
    await userEvent.clear(field);
    await userEvent.type(field, "https://genius.com/songs/42?ref=share");
    await expect(page.queryByText("No annotations on Genius yet.")).toBeNull();
    await userEvent.click(check());
    await expect(await page.findByText("No annotations on Genius yet.")).toBeVisible();
    await expect(create()).toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, "43{Enter}");
    await expect(await page.findByText("No suitable annotations for a quiz.")).toBeVisible();
    await expect(create()).toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, "410{Enter}");
    await expect(await page.findByText(/Couldn’t verify this recording/)).toBeVisible();
    await expect(create()).toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, "https://genius.com/Harbor-lights-last-train-lyrics#note");
    await expect(create()).toBeNull();
    await userEvent.click(check());
    await expect(await page.findByText(/Last train · Harbor Lights · ID 41/)).toBeVisible();
    await expect(await page.findByText(/costs up to \$0.32/)).toBeVisible();
    await expect(create()).toBeEnabled();
    await userEvent.clear(field);
    await expect(create()).toBeNull();
    await userEvent.type(field, "41{Enter}");
    await userEvent.click(await page.findByRole("button", { name: "Cancel" }));
    await expect(create()).toBeNull();
    await userEvent.click(check());
    await userEvent.click(await page.findByRole("button", { name: "Create quiz" }));
    await expect(await page.findByText("Quiz created.")).toBeVisible();
    await userEvent.click(page.getByText("Done"));
    await expect(await page.findByText("Why does the narrator keep the ticket?")).toBeVisible();
  },
};

export const TriviaEmptyResult: Story = {
  render: () => <TriviaSong owner unlinked empty initial={exampleQuote} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByText(/Credits may be used even if no question passes/)).toBeVisible();
    await userEvent.click(await page.findByRole("button", { name: "Create quiz" }));
    await expect(await page.findByText("Not enough questions passed the check. This used $0.03.")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Create quiz" })).toBeNull();
    await userEvent.click(page.getByText("Done"));
    await expect(page.queryByText("Why does the narrator keep the ticket?")).toBeNull();
  },
};
export const TriviaPublisher: Story = {
  render: () => <TriviaSong unlinked publisher />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.type(await page.findByRole("textbox", { name: "Genius song URL or ID" }), "41{Enter}");
    await expect(await page.findByText("Only the community owner can create this quiz.")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Create quiz" })).toBeNull();
    await expect(page.queryByText(/costs up to/)).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(page.queryByText("Why does the narrator keep the ticket?")).toBeNull();
  },
};

export const TriviaCreateFailure: Story = {
  render: () => <TriviaSong owner unlinked failure="add" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.type(await page.findByRole("textbox", { name: "Genius song URL or ID" }), "41{Enter}");
    await userEvent.click(await page.findByRole("button", { name: "Create quiz" }));
    await expect(await page.findByRole("alert")).toHaveTextContent("Couldn’t confirm the quiz.");
    await expect(page.queryByRole("button", { name: "Create quiz" })).toBeNull();
    await expect(page.getByRole("button", { name: "Check source" })).toBeEnabled();
  },
};

export const TriviaGeniusUnavailable: Story = { render: () => <TriviaSong owner unlinked initial="genius-unavailable" /> };
export const TriviaNoAnnotations: Story = { render: () => <TriviaSong owner initial="no-source" /> };
export const TriviaUnchanged: Story = { render: () => <TriviaSong owner initial="unchanged" /> };
export const TriviaNewAnnotations: Story = { render: () => <TriviaSong owner single initial={exampleQuote} /> };

export const TriviaAnswers: Story = {
  render: () => <TriviaSong />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.queryByText("From a Genius annotation")).toBeNull();
    await userEvent.click(await page.findByRole("button", { name: "To remember the date of departure" }));
    await expect(await page.findByText(/Correct answer: To leave/)).toBeVisible();
    await expect(page.getByRole("button", { name: "To leave a way back open" })).toBeDisabled();
    await userEvent.click(page.getByText("From a Genius annotation"));
    await userEvent.click(await page.findByText("Close source"));
    await userEvent.click(page.getByText("Next question"));
    await expect(await page.findByText("What does the station clock represent?")).toHaveFocus();
    await userEvent.click(await page.findByText("A decision put off"));
    await expect(await page.findByText("1 of 2 correct")).toBeVisible();
    await userEvent.click(page.getByText("Play again"));
    await expect(await page.findByRole("button", { name: "To leave a way back open" })).toBeEnabled();
  },
};

export const TriviaArabic: Story = {
  render: () => <TriviaSong quiz={{
    songId: 41, language: "ar", revision: "example",
    questions: [{
      id: "train", choiceIds: ["one", "two", "three", "four"], answerId: "two", referentId: 31,
      prompt: "ماذا تعني التذكرة القديمة للراوي؟", choices: ["تذكير بالعمل", "إمكانية العودة", "ثمن الرحلة", "موعد اللقاء"],
      answer: 1, explanation: "الاحتفاظ بالتذكرة يجعل الرحيل يبدو مؤقتًا.",
    }],
  }} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByText("ماذا تعني التذكرة القديمة للراوي؟")).toHaveAttribute("lang", "ar");
    await expect(page.getByRole("region", { name: "Song trivia" })).toHaveAttribute("dir", "rtl");
    await userEvent.click(page.getByText("إمكانية العودة"));
    await expect(page.getByText("1 of 1 correct")).toBeVisible();
  },
};
export const TriviaChinese: Story = {
  render: () => <TriviaSong quiz={{
    songId: 41, language: "zh-Hans", revision: "example",
    questions: [{
      id: "train", choiceIds: ["one", "two", "three", "four"], answerId: "two", referentId: 31,
      prompt: "旧车票对叙述者意味着什么？", choices: ["一份工作", "回家的可能", "一笔旅费", "约定的时间"],
      answer: 1, explanation: "留下车票让这次离别显得不那么永久。",
    }],
  }} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByText("旧车票对叙述者意味着什么？")).toHaveAttribute("lang", "zh-Hans");
    await userEvent.click(page.getByText("回家的可能"));
    await expect(page.getByText("1 of 1 correct")).toBeVisible();
  },
};
export const TriviaSingle: Story = {
  render: () => <TriviaSong single />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(await page.findByText("To leave a way back open"));
    await expect(await page.findByText("1 of 1 correct")).toBeVisible();
    await expect(page.getByText("Play again")).toBeVisible();
  },
};

export const TriviaOwner: Story = {
  render: () => <TriviaSong owner single />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click((await page.findAllByRole("button", { name: "Post options" }))[0]);
    await userEvent.click(await page.findByRole("menuitem", { name: "Manage trivia" }));
    await userEvent.click(await page.findByText("Check for updates"));
    await expect(await page.findByText(/costs up to \$0.32/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await userEvent.click(await page.findByText("Check for updates"));
    await userEvent.click(await page.findByText("Add questions"));
    await expect(await page.findByText("Questions added.")).toBeVisible();
    await userEvent.click(page.getByText("Hide trivia"));
    await expect(await page.findByText("Trivia is hidden from listeners.")).toBeVisible();
    await expect(page.queryByText("Check for updates")).toBeNull();
    await userEvent.click(page.getByText("Show trivia"));
    await expect(await page.findByText("Check for updates")).toBeVisible();
    await userEvent.click(await page.findByText("Done"));
    await expect(await page.findByText("1 of 2")).toBeVisible();
  },
};
export const TriviaHidden: Story = { render: () => <TriviaSong owner hidden /> };
export const TriviaAtCapacity: Story = { render: () => <TriviaSong owner initial="full" /> };
export const TriviaDailyLimit: Story = { render: () => <TriviaSong owner initial="daily-limit" /> };
export const TriviaDeclined: Story = { render: () => <TriviaSong owner initial="declined" /> };
export const TriviaNoCredit: Story = { render: () => <TriviaSong owner initial="depleted" /> };

export const TriviaUpdateFailure: Story = {
  render: () => <TriviaSong owner failure="add" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(await page.findByText("Check for updates"));
    await userEvent.click(await page.findByText("Add questions"));
    await expect(await page.findByText(/Couldn’t confirm the update/)).toBeVisible();
    await expect(page.queryByText("Add questions")).toBeNull();
    await expect(page.getByText("Check for updates")).toBeEnabled();
  },
};
export const TriviaCheckFailure: Story = {
  render: () => <TriviaSong owner failure="check" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(await page.findByText("Check for updates"));
    await expect(await page.findByText(/Couldn’t finish/)).toBeVisible();
    await expect(page.queryByText("Add questions")).toBeNull();
  },
};
export const TriviaHideFailure: Story = {
  render: () => <TriviaSong owner failure="hide" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(await page.findByText("Hide trivia"));
    await expect(await page.findByText(/Couldn’t finish/)).toBeVisible();
    await expect(page.getByText("Hide trivia")).toBeEnabled();
  },
};
