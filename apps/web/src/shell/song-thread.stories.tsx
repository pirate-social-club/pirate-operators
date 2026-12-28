import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { inArabic } from "../../test/story-language.ts";
import type { CommunityFeed, CommunitySessionView } from "../api-contract.ts";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { CommunityPages } from "./community-pages.tsx";
import type { ShellIntegrations } from "./interfaces.ts";
import type { Comment, Thread } from "./song-discussion-client.ts";

const communityId = "0x" + "1".repeat(64);
const postId = "0x" + "2".repeat(64);
const viewerId = "0x" + "3".repeat(64);
const publisherId = "0x" + "4".repeat(64);
const listenerId = "0x" + "5".repeat(64);
const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

const feed: CommunityFeed = {
  schema: "pirate.community-feed/1",
  communityId,
  posts: [{
    manifest: {
      schema: "pirate.community-post/3", postId, authorId: publisherId, title: "Harbor Lights",
      language: "en", rating: "general", publishedAt: Math.floor(minutesAgo(120) / 1000),
    },
    artist: "The Tidewater",
    audioUrl: "/storybook/silence.wav",
    postUrl: "/#song-" + postId,
    transactionHash: "offline-fixture-receipt",
    lyricsText: "Fixture lyric line",
  }],
};
const session: CommunitySessionView = {
  authenticated: true, authorId: viewerId, mossAddress: "0x" + "6".repeat(40), csrf: "offline-fixture-csrf",
  creator: null, pendingConnection: null, publicResults: "on", publisher: false,
};

// The order the service returns: oldest comment first, each reply under its comment.
const comments = (): Comment[] => [
  { id: "a".repeat(64), parentId: null, authorId: publisherId, handle: "wavemaker", createdAt: minutesAgo(60),
    body: "Harbor Lights, every morning this week.", score: 6, viewerVote: null, voteVersion: 0, moderation: null },
  { id: "b".repeat(64), parentId: "a".repeat(64), authorId: viewerId, handle: "harbor.8s28", createdAt: minutesAgo(40),
    body: "Same. The second verse.", score: 2, viewerVote: null, voteVersion: 0, moderation: null },
  { id: "c".repeat(64), parentId: null, authorId: listenerId, handle: "nightowl.8s28", createdAt: minutesAgo(12),
    body: "Low Tide on the night bus.", score: 1, viewerVote: null, voteVersion: 0, moderation: null },
];

const [root, reply, last] = comments() as [Comment, Comment, Comment];
const rowSets = {
  usual: comments,
  // A hidden root leaves both of its replies as comments. The answer to the first still comes after the second.
  hiddenRoot: (): Comment[] => [
    { ...reply, parentId: null },
    { ...last, body: "The bridge is better." },
    { ...root, id: "d".repeat(64), parentId: reply.id, createdAt: minutesAgo(5), body: "Second verse, yes." },
  ],
  // The same, but one person wrote both of the comments that remain, and an earlier one that has its own reply.
  hiddenRootSamePerson: (): Comment[] => [
    { ...reply, id: "e".repeat(64), parentId: null, createdAt: minutesAgo(90), body: "Found this one today." },
    { ...root, id: "f".repeat(64), parentId: "e".repeat(64), createdAt: minutesAgo(80), body: "Welcome aboard." },
    ...rowSets.hiddenRoot().map(row =>
      row.id === last.id ? { ...row, authorId: reply.authorId, handle: reply.handle } : row),
  ],
  parentNotLoaded: (): Comment[] => [last, { ...reply, createdAt: minutesAgo(5) }],
};

type Access = NonNullable<Thread["viewer"]>["access"];
interface SongThreadStoryProps {
  /** What the service says about the viewer, or a visitor who has not signed in. */
  readonly viewer: Access | "visitor";
  readonly rows?: keyof typeof rowSets;
  readonly empty?: boolean;
  readonly failed?: boolean;
}

function answer(props: SongThreadStoryProps): Thread {
  const visitor = props.viewer === "visitor";
  const rows = props.empty ? [] : rowSets[props.rows ?? "usual"]().map(row => ({
    ...row, moderation: props.viewer === "verified" && row.authorId === viewerId ? "delete" as const : null,
  }));
  return {
    communityId, postId, score: 18, viewerVote: null, voteVersion: 0,
    viewer: props.viewer === "visitor" ? null : { authorId: viewerId, access: props.viewer },
    ...(visitor ? { participation: true } : {}),
    comments: rows, commentCount: rows.length + (props.rows === "parentNotLoaded" ? 1 : 0), nextCursor: null,
  };
}

// The app's own song page, discussion client and SongThread. Only the service's answers are fixtures.
function SongThreadStory(props: SongThreadStoryProps) {
  const signedIn = () => props.viewer !== "visitor";
  const viewer = (): CommunitySessionView | null =>
    !signedIn() ? null : props.viewer === "blocked" ? { ...session, blocked: true } : session;
  const integrations: ShellIntegrations = {
    version: 1,
    // Never completes a check, so nothing in a story can become a write.
    verifySongEngagement: async () => false,
    postAuthors: () => ({ communityId, rows: [{ authorId: publisherId, publicHandle: "wavemaker" }] }),
  };
  return (
    <CommunityAppShell name="Harbor Collective" communityId={communityId} view="song" walletPage={false}
      practiceOpen={false} signedIn={signedIn()} ready busy={false} canSignIn
      accountHandle={signedIn() ? "harbor.8s28" : undefined} onSignIn={fn()}>
      <CommunityPages view="song" hash={"#song-" + postId} name="Harbor Collective" communityId={communityId}
        feed={feed} session={viewer()} accountHandle={signedIn() ? "harbor.8s28" : undefined}
        settling={false} busy={false} error={false} study karaoke publisher={false} canSignIn rewards={false}
        offers={null} integrations={integrations} signInForSong={async () => undefined}
        context={() => ({ version: 1, communityId, session: viewer(), songs: feed.posts })}
        onBack={fn()} onNavigate={fn()} onLearningLink={fn()} onSignIn={fn()} onSignOut={fn()} onRefresh={fn()} />
    </CommunityAppShell>
  );
}

const meta = {
  title: "Community/Screens/Song comments",
  tags: ["screen"],
  component: SongThreadStory,
  args: { viewer: "verified" },
  // No fixed viewport: the catalog audit then renders every story on a phone and a desktop.
  parameters: {
    layout: "fullscreen",
    controls: { disable: true },
    viewport: {
      options: {
        songPhone: { name: "Song phone", styles: { width: "390px", height: "844px" } },
        songDesktop: { name: "Song desktop", styles: { width: "1440px", height: "1000px" } },
      },
    },
    docs: {
      description: {
        component:
          "The comments as the app mounts them on a song. The account and the answers from the service are examples. Votes and comments are not sent.",
      },
    },
  },
  beforeEach: ({ args }) => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = String(input);
      if (path !== `/api/posts/${postId}/engagement` && path !== `/api/public/posts/${postId}/engagement`)
        return original(input, init);
      if ((init?.method ?? "GET") !== "GET") return Response.json({}, { status: 409 });
      return args.failed ? Response.json({}, { status: 500 }) : Response.json(answer(args));
    };
    return () => { window.fetch = original; };
  },
} satisfies Meta<typeof SongThreadStory>;

export default meta;
type Story = StoryObj<typeof meta>;

const thread = async (canvasElement: HTMLElement) =>
  within(await within(canvasElement).findByRole("region", { name: "Comments" }));

export const CommentAndReply: Story = {
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    await expect(await region.findByText("Same. The second verse.")).toBeVisible();
    // Still named for a screen reader, with no visible line of its own.
    for (const name of ["Comment 1", "Comment 2 in reply to comment 1", "Comment 3"])
      await expect(region.getByRole("heading", { name }).getBoundingClientRect().height).toBeLessThanOrEqual(1);
    await expect(region.queryByText(/^Replying to/)).toBeNull();
    await expect(region.getByRole("textbox", { name: "Add a comment" })).toBeVisible();
    await expect(region.getByRole("button", { name: "Refresh comments" })).toBeVisible();
  },
};

/** The last row answers `target` but stands under another comment, so it says whom it answers. */
async function showsDisplacedReply(canvasElement: HTMLElement, expected: {
  readonly line: RegExp;
  readonly rows: readonly (readonly [heading: string, body: string])[];
  readonly target: number;
  /** The line gives the target's number, so the target must show it. */
  readonly numbered: boolean;
  readonly replyButtons: number;
}) {
  const region = await thread(canvasElement);
  await region.findByText("Second verse, yes.");
  const rows = region.getAllByRole("article");
  await expect(rows).toHaveLength(expected.rows.length);
  for (const [index, [name, body]] of expected.rows.entries()) {
    const row = within(rows[index]!);
    await expect(row.getByText(body)).toBeVisible();
    const heading = row.getByRole("heading", { level: 2, name });
    // An sr-only heading also counts as visible, so measure it. Only the cited one takes up a real line.
    if (expected.numbered && index === expected.target) {
      await expect(heading).toBeVisible();
      await expect(heading.getBoundingClientRect().height).toBeGreaterThan(10);
      await expect(heading.getBoundingClientRect().width).toBeGreaterThan(50);
    } else await expect(heading.getBoundingClientRect().height).toBeLessThanOrEqual(1);
  }
  const label = within(rows.at(-1)!).getByText(/^Replying to/);
  await expect(label).toHaveTextContent(expected.line);
  await expect(label).toBeVisible();
  await expect(label.getBoundingClientRect().height).toBeGreaterThan(10);
  await expect(label.getBoundingClientRect().width).toBeGreaterThan(50);
  await expect(region.getAllByText(/^Replying to/)).toHaveLength(1);
  await expect(region.getAllByRole("button", { name: "Reply" })).toHaveLength(expected.replyButtons);
  await expect(region.getByRole("button", { name: "Refresh comments" })).toBeVisible();
}

export const ReplyAfterHiddenRoot: Story = {
  args: { rows: "hiddenRoot" },
  play: ({ canvasElement }) => showsDisplacedReply(canvasElement, {
    line: /^Replying to harbor\.8s28$/,
    rows: [
      ["Comment 1", "Same. The second verse."],
      ["Comment 2", "The bridge is better."],
      ["Comment 3 in reply to comment 1", "Second verse, yes."],
    ],
    target: 0, numbered: false, replyButtons: 2,
  }),
};

/**
 * One person wrote every comment that is not a reply. The line gives the number of the one it answers, and that one
 * shows it: counting only the comments that are not replies would end at the wrong one.
 */
export const ReplyAfterHiddenRootSamePerson: Story = {
  args: { rows: "hiddenRootSamePerson" },
  play: ({ canvasElement }) => showsDisplacedReply(canvasElement, {
    line: /^Replying to harbor\.8s28 · comment 3$/,
    rows: [
      ["Comment 1", "Found this one today."],
      ["Comment 2 in reply to comment 1", "Welcome aboard."],
      ["Comment 3", "Same. The second verse."],
      ["Comment 4", "The bridge is better."],
      ["Comment 5 in reply to comment 3", "Second verse, yes."],
    ],
    target: 2, numbered: true, replyButtons: 3,
  }),
};

/** The number on the comment and the number in the line that names it are in the same language. */
export const ReplyAfterHiddenRootArabic: Story = {
  args: { rows: "hiddenRootSamePerson" },
  beforeEach: inArabic,
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    const cited = await region.findByRole("heading", { name: "التعليق 3" });
    await expect(cited).toHaveAttribute("lang", "ar");
    await expect(cited).toHaveAttribute("dir", "rtl");
    await expect(cited.getBoundingClientRect().height).toBeGreaterThan(10);
    await expect(region.getByText(/^ردًا على/)).toHaveTextContent("ردًا على harbor.8s28 · التعليق 3");
    await expect(region.getByRole("heading", { name: "التعليق 5 ردًا على التعليق 3" })).toBeInTheDocument();
    await expect(region.queryByRole("heading", { name: /^Comment/ })).toBeNull();
  },
};

/** The comment it answers is not among the loaded ones, so nobody can be named. */
export const ReplyParentNotLoaded: Story = {
  args: { rows: "parentNotLoaded" },
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    const heading = await region.findByRole("heading", { name: "Comment 2 in reply to a comment outside this view" });
    await expect(heading).toBeVisible();
    await expect(heading.getBoundingClientRect().height).toBeGreaterThan(10);
    await expect(region.queryByText(/^Replying to/)).toBeNull();
    await expect(region.getByText("Comments have changed. Refresh to see the latest discussion.")).toBeVisible();
    await expect(region.getByRole("button", { name: "Refresh comments" })).toBeVisible();
  },
};

export const Empty: Story = {
  args: { empty: true },
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    await expect(await region.findByRole("textbox", { name: "Add a comment" })).toBeVisible();
    await expect(region.queryByRole("article")).toBeNull();
    await expect(region.getByRole("button", { name: "Refresh comments" })).toBeVisible();
  },
};

/** A visitor. Joining starts with sign-in, which this story leaves unanswered. */
export const NotJoined: Story = {
  args: { viewer: "visitor" },
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    await expect(await region.findByRole("button", { name: "Join to comment" })).toBeEnabled();
    await expect(region.queryByRole("textbox")).toBeNull();
  },
};

/** Signed in, before the human check. The app already offers the text field here. */
export const SignedInNotVerified: Story = {
  args: { viewer: "verify" },
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    await expect(await region.findByRole("textbox", { name: "Add a comment" })).toBeVisible();
    await expect(region.queryByRole("button", { name: "Join to comment" })).toBeNull();
  },
};

export const Blocked: Story = {
  args: { viewer: "blocked" },
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    await expect(await region.findByText("You can’t vote or comment here.")).toBeVisible();
    await expect(region.queryByRole("textbox")).toBeNull();
  },
};

/** The comments load, but the human check is not available. */
export const VerificationUnavailable: Story = {
  args: { viewer: "unavailable" },
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    await expect(await region.findByText("Human verification is unavailable. You can still read and listen.")).toBeVisible();
    await expect(region.queryByRole("textbox")).toBeNull();
  },
};

/** The comments themselves could not be read. */
export const CommentsUnavailable: Story = {
  args: { failed: true },
  play: async ({ canvasElement }) => {
    const region = await thread(canvasElement);
    await expect(await region.findByText("Couldn’t load comments. Please try again.")).toBeVisible();
    await expect(region.getByRole("button", { name: "Retry comments" })).toBeEnabled();
    await expect(region.queryByRole("button", { name: "Refresh comments" })).toBeNull();
  },
};
