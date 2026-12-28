import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { setSessionRecheck } from "../src/live/session-recheck.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";

const communityId = "0x" + "1".repeat(64);
const authorId = "0x" + "3".repeat(64);
const otherAuthor = "0x" + "4".repeat(64);
const holdBody = { error: "song_discussion_temporarily_unavailable" };
const heldResponse = () => Response.json(holdBody, { status: 503 });

const makePostId = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const makeRowId = (n: number) => n.toString(16).padStart(64, "0");

interface FixtureRow {
  id: string;
  parentId: null;
  authorId: string;
  handle: string;
  createdAt: number;
  body: string;
  score: number;
  viewerVote: "up" | "down" | null;
  voteVersion: number;
  moderation: "delete" | "remove" | null;
}

function makeRows(total: number, overrides: Record<number, Partial<FixtureRow>> = {}): FixtureRow[] {
  return Array.from({ length: total }, (_, index) => ({
    id: makeRowId(index + 1),
    parentId: null,
    authorId: otherAuthor,
    handle: "member " + (index + 1),
    createdAt: 1800000000000 + index,
    body: "Comment body " + (index + 1),
    score: 2,
    viewerVote: null,
    voteVersion: 0,
    moderation: null,
    ...overrides[index + 1],
  }));
}

function paginate(postId: string, rows: FixtureRow[], cursor: string | null) {
  const start = cursor ? rows.findIndex(row => row.id === cursor) + 1 : 0;
  const comments = rows.slice(start, start + 25);
  return {
    communityId, postId, viewer: { authorId, access: "verified" as const },
    score: 8, viewerVote: null, voteVersion: 3, commentCount: rows.length,
    comments, nextCursor: start + 25 < rows.length ? comments.at(-1)!.id : null,
  };
}

const actionButton = (label: string) =>
  [...document.querySelectorAll("button")].find(button => button.textContent.trim() === label);
const commentVoteButton = (handle: string, label: "Upvote" | "Downvote") =>
  document.querySelector<HTMLButtonElement>(`[aria-label="Votes on comment by ${handle}"] button[aria-label="${label}"]`);

let dispose = () => {};
afterEach(() => {
  dispose();
  setSessionRecheck(null);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(postId: string) {
  const session = { authorId, csrf: "fixture", communityId } as CommunitySessionView;
  const song = {
    manifest: { schema: "pirate.community-post/3", postId, authorId, title: "Fixture song",
      language: "en", rating: "general", media: [] },
    audioUrl: "/fixture.wav", postUrl: "/#song-" + postId,
  } as unknown as PublicSongView;
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null} session={session}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
}

test.each([
  { label: "up", button: "Upvote" as const, expectedVote: "up" as const, initialVote: null, version: 0, postNum: 10 },
  { label: "down", button: "Downvote" as const, expectedVote: "down" as const, initialVote: null, version: 0, postNum: 11 },
  { label: "clear", button: "Upvote" as const, expectedVote: null, initialVote: "up" as const, version: 1, postNum: 12 },
])("resolves lost comment vote ($label) after deletion via bounded read-only receipt without full scan or resubmission", async scenario => {
  const postId = makePostId(scenario.postNum);
  const rows = makeRows(75, {
    27: { body: "Deleted target body", viewerVote: scenario.initialVote, voteVersion: scenario.version },
  });
  const target = rows[26]!;
  let deleted = false;
  const reads: string[] = [];
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      const command = JSON.parse(String(options.body));
      writes.push(command);
      deleted = true;
      throw new Error("network lost after server commit");
    }
    reads.push(url.search);
    if (url.searchParams.has("receipt")) {
      const saved = writes[0]!;
      expect(url.search).toBe(
        `?receipt=${saved.requestId}&kind=vote&commentId=${target.id}&vote=${scenario.expectedVote ?? "null"}` +
        `&version=${scenario.version}&communityId=${communityId}&authorId=${authorId}`,
      );
      return Response.json({
        communityId, postId, authorId, kind: "vote", requestId: saved.requestId, targetId: target.id,
        vote: scenario.expectedVote, version: scenario.version,
      });
    }
    const visible = deleted ? rows.filter(row => row.id !== target.id) : rows;
    return Response.json(paginate(postId, visible, url.searchParams.get("cursor")));
  });

  mount(postId);
  await vi.waitFor(() => expect(actionButton("More comments")?.disabled).toBe(false));
  actionButton("More comments")!.click();
  await vi.waitFor(() => expect(commentVoteButton("member 27", scenario.button)?.disabled).toBe(false));
  reads.length = 0;

  commentVoteButton("member 27", scenario.button)!.click();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Change saved.");
    expect(actionButton("Refresh comments")?.disabled).toBe(false);
  });

  expect(writes).toHaveLength(1);
  expect(writes[0]).toEqual({
    communityId, authorId, requestId: expect.any(String),
    kind: "vote", commentId: target.id, vote: scenario.expectedVote, version: scenario.version,
  });
  expect(reads).toEqual([
    "?cursor=" + rows[24]!.id,
    `?receipt=${writes[0]!.requestId}&kind=vote&commentId=${target.id}&vote=${scenario.expectedVote ?? "null"}` +
      `&version=${scenario.version}&communityId=${communityId}&authorId=${authorId}`,
  ]);
  expect(actionButton("Retry comments")).toBeUndefined();
  expect(document.body.textContent).not.toContain("Deleted target body");

  // Later Refresh stays bounded to page one and makes no receipt or full-thread scan.
  reads.length = 0;
  actionButton("Refresh comments")!.click();
  await vi.waitFor(() => {
    expect(reads).toEqual([""]);
    expect(actionButton("Refresh comments")?.disabled).toBe(false);
  });
  expect(writes).toHaveLength(1);
});

test("stops repeated scans and preserves request identity when a vanished comment vote has no receipt", async () => {
  const postId = makePostId(20);
  const rows = makeRows(75);
  const target = rows[26]!;
  let vanished = false;
  const reads: string[] = [];
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      const command = JSON.parse(String(options.body));
      writes.push(command);
      if (command.kind === "vote") {
        if (writes.length === 1) {
          vanished = true;
          throw new Error("lost before receipt");
        }
        return Response.json({ requestId: command.requestId, targetId: target.id });
      }
      return Response.json({ requestId: command.requestId, targetId: makeRowId(90) });
    }
    reads.push(url.search);
    if (url.searchParams.has("receipt")) return Response.json({});
    const visible = vanished ? rows.filter(row => row.id !== target.id) : rows;
    return Response.json(paginate(postId, visible, url.searchParams.get("cursor")));
  });

  mount(postId);
  await vi.waitFor(() => expect(actionButton("More comments")?.disabled).toBe(false));
  actionButton("More comments")!.click();
  await vi.waitFor(() => expect(commentVoteButton("member 27", "Upvote")?.disabled).toBe(false));
  reads.length = 0;

  commentVoteButton("member 27", "Upvote")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));
  const originalRequestId = writes[0]!.requestId;
  const receiptQuery = `?receipt=${originalRequestId}&kind=vote&commentId=${target.id}&vote=up&version=0` +
    `&communityId=${communityId}&authorId=${authorId}`;
  // Bounded to page two plus one receipt check; page three is never scanned.
  expect(reads).toEqual(["?cursor=" + rows[24]!.id, receiptQuery]);
  expect(writes).toHaveLength(1);

  // Retry stays bounded to one page plus one receipt check without scanning page three.
  reads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(reads).toEqual(["", receiptQuery]);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(writes).toHaveLength(1);

  // An unrelated comment refresh does not walk remaining pages looking for the vanished vote target.
  reads.length = 0;
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]')!;
  input.value = "Fresh root comment";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  document.querySelector<HTMLButtonElement>('button[aria-label="Send comment"]')!.click();
  await vi.waitFor(() => {
    expect(reads).toEqual([""]);
    expect(actionButton("More comments")?.disabled).toBe(false);
  });
  expect(writes).toHaveLength(2);

  // If the target comment reappears with the same voteVersion, tapping Upvote preserves requestId.
  vanished = false;
  actionButton("More comments")!.click();
  await vi.waitFor(() => expect(commentVoteButton("member 27", "Upvote")?.disabled).toBe(false));
  commentVoteButton("member 27", "Upvote")!.click();
  await vi.waitFor(() => {
    expect(writes).toHaveLength(3);
    expect(actionButton("Refresh comments")?.disabled).toBe(false);
  });
  expect(writes[2]).toEqual(writes[0]);
});

test("skips redundant receipt lookup for visible targets, limits lookups by rotation and retires superseded sibling votes", async () => {
  const postId = makePostId(30);
  const rows = makeRows(50);
  const row1 = rows[0]!;
  const row2 = rows[1]!;
  let vanished = false;
  const reads: string[] = [];
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      const command = JSON.parse(String(options.body));
      writes.push(command);
      throw new Error("lost reply");
    }
    reads.push(url.search);
    if (url.searchParams.has("receipt")) {
      const savedUp2 = writes[1]!;
      if (url.searchParams.get("receipt") === savedUp2.requestId) {
        return Response.json({
          communityId, postId, authorId, kind: "vote", requestId: savedUp2.requestId, targetId: row2.id,
          vote: "up", version: 0,
        });
      }
      return Response.json({});
    }
    const visible = vanished ? rows.slice(2) : rows;
    return Response.json(paginate(postId, visible, url.searchParams.get("cursor")));
  });

  mount(postId);
  await vi.waitFor(() => expect(commentVoteButton("member 1", "Upvote")?.disabled).toBe(false));
  reads.length = 0;

  // All three targets remain visible during initial refreshes -> zero receipt lookups.
  commentVoteButton("member 1", "Upvote")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));
  commentVoteButton("member 2", "Upvote")!.click();
  await vi.waitFor(() => {
    expect(writes).toHaveLength(2);
    expect(commentVoteButton("member 2", "Downvote")?.disabled).toBe(false);
  });
  commentVoteButton("member 2", "Downvote")!.click();
  await vi.waitFor(() => {
    expect(writes).toHaveLength(3);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(reads.filter(search => search.includes("receipt="))).toEqual([]);

  // Now both row 1 and row 2 vanish; pending order is [down2, up2, up1].
  vanished = true;
  const receiptRequests = () => reads.filter(search => search.includes("receipt="));

  // Retry 1 checks at most one receipt (down2 -> miss) and does not scan page two.
  reads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(receiptRequests()).toHaveLength(1);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(reads).toEqual([
    "",
    `?receipt=${writes[2]!.requestId}&kind=vote&commentId=${row2.id}&vote=down&version=0&communityId=${communityId}&authorId=${authorId}`,
  ]);

  // Retry 2 rotates to up2 -> match resolves up2 AND retires competing down2 (version <= 0).
  reads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(receiptRequests()).toHaveLength(1);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(reads).toEqual([
    "",
    `?receipt=${writes[1]!.requestId}&kind=vote&commentId=${row2.id}&vote=up&version=0&communityId=${communityId}&authorId=${authorId}`,
  ]);

  // Retry 3 rotates to the only remaining uncertain vote (up1), never re-checking down2 or up2.
  reads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(receiptRequests()).toHaveLength(1);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(reads).toEqual([
    "",
    `?receipt=${writes[0]!.requestId}&kind=vote&commentId=${row1.id}&vote=up&version=0&communityId=${communityId}&authorId=${authorId}`,
  ]);
  expect(writes).toHaveLength(3);
});

test("preserves return holds and session expiry during comment vote receipt recovery", async () => {
  const postIdHold = makePostId(40);
  const rows = makeRows(5);
  const target = rows[0]!;
  let deleted = false;
  const reads: string[] = [];
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      writes.push(JSON.parse(String(options.body)));
      deleted = true;
      throw new Error("lost reply");
    }
    reads.push(url.search);
    if (url.searchParams.has("receipt") || url.search === "?view=vote") return heldResponse();
    const visible = deleted ? rows.slice(1) : rows;
    return Response.json(paginate(postIdHold, visible, url.searchParams.get("cursor")));
  });

  mount(postIdHold);
  await vi.waitFor(() => expect(commentVoteButton("member 1", "Upvote")?.disabled).toBe(false));
  reads.length = 0;
  commentVoteButton("member 1", "Upvote")!.click();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Votes and comments are temporarily unavailable.");
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(document.body.textContent).toContain("Couldn’t confirm your change.");
  expect(writes).toHaveLength(1);
  expect(reads).toEqual([
    "",
    `?receipt=${writes[0]!.requestId}&kind=vote&commentId=${target.id}&vote=up&version=0&communityId=${communityId}&authorId=${authorId}`,
    "?view=vote",
  ]);
  dispose();
  document.body.replaceChildren();

  // 401 on receipt lookup suspends the session and triggers recheck without retiring the vote.
  const postIdExpired = makePostId(41);
  const recheck = vi.fn(async () => {});
  setSessionRecheck(recheck);
  let deletedExpired = false;
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      deletedExpired = true;
      throw new Error("lost reply");
    }
    if (url.searchParams.has("receipt")) return Response.json({ error: "session_required" }, { status: 401 });
    const visible = deletedExpired ? rows.slice(1) : rows;
    return Response.json(paginate(postIdExpired, visible, url.searchParams.get("cursor")));
  });

  mount(postIdExpired);
  await vi.waitFor(() => expect(commentVoteButton("member 1", "Upvote")?.disabled).toBe(false));
  commentVoteButton("member 1", "Upvote")!.click();
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledOnce());
  expect(document.body.textContent).toContain("Couldn’t confirm your change.");
});
