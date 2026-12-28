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

async function sha256Hex(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return "0x" + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

interface FixtureRow {
  id: string;
  parentId: string | null;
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
const inputField = (label: "Add a comment" | "Add a reply") =>
  document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
const submitButton = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const commentVoteButton = (handle: string, label: "Upvote" | "Downvote") =>
  document.querySelector<HTMLButtonElement>(`[aria-label="Votes on comment by ${handle}"] button[aria-label="${label}"]`);

function fill(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}

let dispose = () => {};
afterEach(() => {
  dispose();
  setSessionRecheck(null);
  vi.restoreAllMocks();
  sessionStorage.clear();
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

test("checks reply receipt only on Retry after parent deletion and resolves across restart and remount without a second write", async () => {
  const postId = makePostId(101);
  const rows = makeRows(3);
  const parentRow = rows[0]!;
  const savedReplyId = makeRowId(901);
  const replyText = "Saved reply with café 🎵";
  const replyDigest = await sha256Hex(replyText);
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
        `?receipt=${saved.requestId}&kind=comment&parentId=${parentRow.id}&bodyHash=${replyDigest}` +
        `&communityId=${communityId}&authorId=${authorId}`,
      );
      return Response.json({
        communityId, postId, authorId, kind: "comment", requestId: saved.requestId, targetId: savedReplyId,
        parentId: parentRow.id, bodyHash: replyDigest,
      });
    }
    const surviving: FixtureRow = {
      id: savedReplyId, parentId: null, authorId, handle: "me", createdAt: 1800000000900,
      body: replyText, score: 0, viewerVote: null, voteVersion: 0, moderation: "delete",
    };
    const visible = deleted ? [surviving, ...rows.slice(1)] : rows;
    return Response.json(paginate(postId, visible, url.searchParams.get("cursor")));
  });

  mount(postId);
  await vi.waitFor(() => expect(inputField("Add a comment")?.readOnly).toBe(false));
  fill(inputField("Add a comment")!, "Keep root draft");
  actionButton("Reply")!.click();
  await vi.waitFor(() => expect(inputField("Add a reply")?.readOnly).toBe(false));
  fill(inputField("Add a reply")!, "  " + replyText + "  ");
  reads.length = 0;

  submitButton("Send reply")!.click();
  await vi.waitFor(() => {
    expect(actionButton("Retry comments")?.disabled).toBe(false);
    expect(document.body.textContent).toContain("The original comment is no longer available.");
  });
  // Post-failure refresh must not query reply receipt or resubmit.
  expect(reads).toEqual([""]);
  expect(writes).toHaveLength(1);
  expect(inputField("Add a reply")?.value).toBe("  " + replyText + "  ");
  expect(inputField("Add a reply")?.readOnly).toBe(true);
  expect(submitButton("Send reply again")?.disabled).toBe(true);
  expect(Object.keys(sessionStorage).filter(k => k.startsWith("pirate.comment.v1."))).toHaveLength(1);

  // Refresh comments (restart) must not query reply receipt or lose the draft.
  reads.length = 0;
  actionButton("Refresh comments")!.click();
  await vi.waitFor(() => {
    expect(reads).toEqual([""]);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(writes).toHaveLength(1);
  expect(inputField("Add a reply")?.value).toBe("  " + replyText + "  ");

  // Navigating away and back (initial read) must not query reply receipt or lose the draft.
  dispose();
  document.body.replaceChildren();
  reads.length = 0;
  mount(postId);
  await vi.waitFor(() => {
    expect(reads).toEqual([""]);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(writes).toHaveLength(1);
  expect(inputField("Add a reply")?.value).toBe("  " + replyText + "  ");

  // Explicit Retry resolves the saved reply via authenticated GET receipt without a second POST.
  reads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Change saved.");
    expect(actionButton("Retry comments")).toBeUndefined();
    expect(inputField("Add a comment")?.value).toBe("Keep root draft");
  });
  expect(writes).toHaveLength(1);
  expect(reads).toEqual([
    "",
    `?receipt=${writes[0]!.requestId}&kind=comment&parentId=${parentRow.id}&bodyHash=${replyDigest}` +
      `&communityId=${communityId}&authorId=${authorId}`,
  ]);
  expect(inputField("Add a comment")?.readOnly).toBe(false);
  expect(Object.keys(sessionStorage).filter(k => k.startsWith("pirate.comment.v1."))).toHaveLength(0);
});

test("resolves off-page saved reply with neutral receipt and preserves uncertainty on miss without silent loss or resubmit", async () => {
  // Part 1: off-page saved reply resolves with "Original request received."
  const postIdOffPage = makePostId(102);
  const rows = makeRows(5);
  const parentRow = rows[0]!;
  const offPageId = makeRowId(902);
  const offPageBody = "Off-page surviving reply";
  const offPageHash = await sha256Hex(offPageBody);
  let deleted = false;
  const writesOffPage: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      writesOffPage.push(JSON.parse(String(options.body)));
      deleted = true;
      throw new Error("lost ack");
    }
    if (url.searchParams.has("receipt")) {
      const saved = writesOffPage[0]!;
      return Response.json({
        communityId, postId: postIdOffPage, authorId, kind: "comment", requestId: saved.requestId,
        targetId: offPageId, parentId: parentRow.id, bodyHash: offPageHash,
      });
    }
    const visible = deleted ? rows.slice(1) : rows;
    return Response.json(paginate(postIdOffPage, visible, url.searchParams.get("cursor")));
  });

  mount(postIdOffPage);
  await vi.waitFor(() => expect(actionButton("Reply")?.disabled).toBe(false));
  actionButton("Reply")!.click();
  await vi.waitFor(() => expect(inputField("Add a reply")?.readOnly).toBe(false));
  fill(inputField("Add a reply")!, offPageBody);
  submitButton("Send reply")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Original request received.");
    expect(actionButton("Retry comments")).toBeUndefined();
  });
  expect(writesOffPage).toHaveLength(1);
  expect(Object.keys(sessionStorage).filter(k => k.startsWith("pirate.comment.v1."))).toHaveLength(0);
  dispose();
  document.body.replaceChildren();
  sessionStorage.clear();

  // Part 2: receipt miss keeps uncertainty, draft text and sessionStorage slot without resubmitting.
  const postIdMiss = makePostId(103);
  const missRows = makeRows(3);
  const missParent = missRows[0]!;
  const missBody = "Unconfirmed lost reply";
  const missHash = await sha256Hex(missBody);
  let vanished = false;
  const missReads: string[] = [];
  const missWrites: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      missWrites.push(JSON.parse(String(options.body)));
      vanished = true;
      throw new Error("lost before commit");
    }
    missReads.push(url.search);
    if (url.searchParams.has("receipt")) return Response.json({});
    const visible = vanished ? missRows.slice(1) : missRows;
    return Response.json(paginate(postIdMiss, visible, url.searchParams.get("cursor")));
  });

  mount(postIdMiss);
  await vi.waitFor(() => expect(inputField("Add a comment")?.readOnly).toBe(false));
  fill(inputField("Add a comment")!, "Separate root draft");
  actionButton("Reply")!.click();
  await vi.waitFor(() => expect(inputField("Add a reply")?.readOnly).toBe(false));
  fill(inputField("Add a reply")!, "  " + missBody + "  ");
  submitButton("Send reply")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));

  missReads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(missReads).toEqual([
      "",
      `?receipt=${missWrites[0]!.requestId}&kind=comment&parentId=${missParent.id}&bodyHash=${missHash}` +
        `&communityId=${communityId}&authorId=${authorId}`,
    ]);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(missWrites).toHaveLength(1);
  expect(inputField("Add a reply")?.value).toBe("  " + missBody + "  ");
  expect(inputField("Add a reply")?.readOnly).toBe(true);
  expect(submitButton("Send reply again")?.disabled).toBe(true);
  expect(document.body.textContent).toContain("Couldn’t confirm your change.");
  const slotKeys = Object.keys(sessionStorage).filter(k => k.startsWith("pirate.comment.v1."));
  expect(slotKeys).toHaveLength(1);
  expect(sessionStorage.getItem(slotKeys[0]!)).toBe(missWrites[0]!.requestId);

  actionButton("Cancel")!.click();
  await vi.waitFor(() => expect(inputField("Add a comment")?.value).toBe("Separate root draft"));
  expect(missWrites).toHaveLength(1);
});

test("rotates reply receipt with vanished vote, handles return holds, 401 expiry and storage cleanup warning", async () => {
  // Part 1: rotation between a vanished comment vote (miss) and a saved reply (match).
  const postIdRotate = makePostId(104);
  const rows = makeRows(4);
  const parentRow = rows[0]!;
  const voteRow = rows[1]!;
  const replyBody = "Rotated saved reply";
  const replyHash = await sha256Hex(replyBody);
  const savedReplyId = makeRowId(904);
  let vanished = false;
  const reads: string[] = [];
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      writes.push(JSON.parse(String(options.body)));
      if (writes.length === 2) vanished = true;
      throw new Error("lost ack");
    }
    reads.push(url.search);
    if (url.searchParams.has("receipt")) {
      if (url.searchParams.get("kind") === "comment") {
        const replyWrite = writes[0]!;
        return Response.json({
          communityId, postId: postIdRotate, authorId, kind: "comment", requestId: replyWrite.requestId,
          targetId: savedReplyId, parentId: parentRow.id, bodyHash: replyHash,
        });
      }
      return Response.json({});
    }
    const visible = vanished ? rows.slice(2) : rows;
    return Response.json(paginate(postIdRotate, visible, url.searchParams.get("cursor")));
  });

  mount(postIdRotate);
  await vi.waitFor(() => expect(actionButton("Reply")?.disabled).toBe(false));
  actionButton("Reply")!.click();
  await vi.waitFor(() => expect(inputField("Add a reply")?.readOnly).toBe(false));
  fill(inputField("Add a reply")!, replyBody);
  submitButton("Send reply")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));
  commentVoteButton("member 2", "Upvote")!.click();
  await vi.waitFor(() => {
    expect(writes).toHaveLength(2);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });

  // Pending order is [vote, reply]. Retry 1 checks vote (miss); Retry 2 rotates to reply (match).
  reads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(reads.filter(s => s.includes("receipt="))).toHaveLength(1);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(reads[1]).toContain("kind=vote");

  reads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(reads.filter(s => s.includes("receipt="))).toHaveLength(1);
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(reads[1]).toContain("kind=comment");
  expect(document.body.textContent).toContain("Original request received.");
  expect(writes).toHaveLength(2);
  dispose();
  document.body.replaceChildren();
  sessionStorage.clear();

  // Part 2: return hold on reply receipt falls back to ?view=vote without losing draft.
  const postIdHold = makePostId(105);
  const holdRows = makeRows(3);
  let holdDeleted = false;
  const holdReads: string[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      holdDeleted = true;
      throw new Error("lost ack");
    }
    holdReads.push(url.search);
    if (url.searchParams.has("receipt") || url.search === "?view=vote") return heldResponse();
    const visible = holdDeleted ? holdRows.slice(1) : holdRows;
    return Response.json(paginate(postIdHold, visible, url.searchParams.get("cursor")));
  });

  mount(postIdHold);
  await vi.waitFor(() => expect(actionButton("Reply")?.disabled).toBe(false));
  actionButton("Reply")!.click();
  await vi.waitFor(() => expect(inputField("Add a reply")?.readOnly).toBe(false));
  fill(inputField("Add a reply")!, "Held reply");
  submitButton("Send reply")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));
  holdReads.length = 0;
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Votes and comments are temporarily unavailable.");
    expect(document.body.textContent).toContain("Couldn’t confirm your change.");
    expect(actionButton("Retry comments")?.disabled).toBe(false);
  });
  expect(holdReads[0]).toBe("");
  expect(holdReads[1]).toContain("kind=comment");
  expect(holdReads[2]).toBe("?view=vote");
  dispose();
  document.body.replaceChildren();
  sessionStorage.clear();

  // Part 3: 401 on reply receipt triggers session recheck without retiring reply.
  const postIdExpired = makePostId(106);
  const expiredRows = makeRows(3);
  const recheck = vi.fn(async () => {});
  setSessionRecheck(recheck);
  let expiredDeleted = false;
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      expiredDeleted = true;
      throw new Error("lost ack");
    }
    if (url.searchParams.has("receipt")) return Response.json({ error: "session_required" }, { status: 401 });
    const visible = expiredDeleted ? expiredRows.slice(1) : expiredRows;
    return Response.json(paginate(postIdExpired, visible, url.searchParams.get("cursor")));
  });

  mount(postIdExpired);
  await vi.waitFor(() => expect(actionButton("Reply")?.disabled).toBe(false));
  actionButton("Reply")!.click();
  await vi.waitFor(() => expect(inputField("Add a reply")?.readOnly).toBe(false));
  fill(inputField("Add a reply")!, "Expired reply");
  submitButton("Send reply")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledOnce());
  expect(document.body.textContent).toContain("Couldn’t confirm your change.");
  expect(Object.keys(sessionStorage).filter(k => k.startsWith("pirate.comment.v1."))).toHaveLength(1);
  dispose();
  document.body.replaceChildren();
  sessionStorage.clear();

  // Part 4: read-only sessionStorage during receipt cleanup reports cleanup warning without dropping settlement.
  const postIdStorage = makePostId(107);
  const storageRows = makeRows(3);
  const storageBody = "Cleanup warning reply";
  const storageHash = await sha256Hex(storageBody);
  const storageReplyId = makeRowId(907);
  let storageDeleted = false;
  const storageWrites: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "https://discussion.invalid");
    if (options.method === "POST") {
      storageWrites.push(JSON.parse(String(options.body)));
      storageDeleted = true;
      throw new Error("lost ack");
    }
    if (url.searchParams.has("receipt")) {
      const saved = storageWrites[0]!;
      return Response.json({
        communityId, postId: postIdStorage, authorId, kind: "comment", requestId: saved.requestId,
        targetId: storageReplyId, parentId: storageRows[0]!.id, bodyHash: storageHash,
      });
    }
    const visible = storageDeleted ? storageRows.slice(1) : storageRows;
    return Response.json(paginate(postIdStorage, visible, url.searchParams.get("cursor")));
  });

  mount(postIdStorage);
  await vi.waitFor(() => expect(actionButton("Reply")?.disabled).toBe(false));
  actionButton("Reply")!.click();
  await vi.waitFor(() => expect(inputField("Add a reply")?.readOnly).toBe(false));
  fill(inputField("Add a reply")!, storageBody);
  submitButton("Send reply")!.click();
  await vi.waitFor(() => expect(actionButton("Retry comments")?.disabled).toBe(false));
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("read-only"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("read-only"); });
  actionButton("Retry comments")!.click();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Original request received.");
    expect(document.body.textContent).toContain("Couldn’t clear the request in this tab.");
    expect(actionButton("Retry comments")).toBeUndefined();
  });
});
