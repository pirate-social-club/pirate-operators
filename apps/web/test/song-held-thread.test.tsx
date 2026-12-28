import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { setSessionRecheck } from "../src/live/session-recheck.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";

const communityId = "0x" + "1".repeat(64);
const postId = "0x" + "2".repeat(64);
const authorId = "0x" + "3".repeat(64);
const other = "0x" + "4".repeat(64);
const path = `/api/posts/${postId}/engagement`;
const cursor = "a".repeat(64);
const hold = { error: "song_discussion_temporarily_unavailable" };
const held = () => Response.json(hold, { status: 503 });
const vote = { communityId, postId, viewer: { authorId, access: "verified" }, score: 8, viewerVote: null, voteVersion: 3 };
const page = { ...vote, commentCount: 2, nextCursor: cursor, comments: [
  { id: cursor, authorId, parentId: null, createdAt: 1800000000000, handle: null, body: "Earlier comment",
    score: 0, viewerVote: null, voteVersion: 0, moderation: "delete" },
] };
const up = () => document.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
const action = (text: string) => [...document.querySelectorAll("button")].find(button => button.textContent.trim() === text);
const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');
function noComments() {
  expect(input()).toBeNull();
  expect(document.querySelector('[aria-label^="Comments,"], [aria-label="Comment options"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Earlier comment");
  expect(action("Reply")).toBeUndefined();
  expect(action("More comments")).toBeUndefined();
  expect(action("Join to comment")).toBeUndefined();
}

let dispose = () => {};
afterEach(() => {
  dispose();
  setSessionRecheck(null);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(guest = false, verify?: (scope: { command?: unknown }) => Promise<boolean>) {
  const session = { authorId, csrf: "fixture", communityId } as CommunitySessionView;
  const [viewer, signIn] = createSignal<CommunitySessionView | null>(guest ? null : session);
  const [post, select] = createSignal(postId);
  const song = () => ({
    manifest: { schema: "pirate.community-post/3", postId: post(), authorId, title: "Fixture song",
      language: "en", rating: "general", media: [] },
    audioUrl: "/fixture.wav", postUrl: "/#song-" + post(),
  } as unknown as PublicSongView);
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + post()} name="Community" communityId={communityId}
      feed={{ posts: [song()] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer()}
      signInForSong={async () => { signIn(session); return authorId; }}
      integrations={{ version: 1, verifySongEngagement: verify }}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  return select;
}

test.each(["verified", "changed version", "blocked"])("a held song vote after guest sign-in and verification: %s", async outcome => {
  const verify = vi.fn(async (_scope: { command?: unknown }) => true);
  const reads: string[] = [], writes: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (options.method === "POST") {
      const body = JSON.parse(String(options.body));
      writes.push({ url, body });
      return Response.json({ requestId: body.requestId, targetId: postId });
    }
    if (!url.includes("?")) return held();
    reads.push(url);
    if (url.includes("/public/"))
      return Response.json({ ...vote, viewer: null, voteVersion: 0, participation: true });
    if (!verify.mock.calls.length) return Response.json({ ...vote, viewer: { authorId, access: "verify" } });
    if (outcome === "blocked") return Response.json({ ...vote, viewer: { authorId, access: "blocked" } });
    return Response.json(writes.length ? { ...vote, viewerVote: "up", score: 9, voteVersion: 4 }
      : { ...vote, voteVersion: outcome === "changed version" ? 4 : 3 });
  });
  mount(true, verify);
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  noComments();
  up()!.click();
  await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  expect(reads.slice(0, 3)).toEqual([`/api/public/posts/${postId}/engagement?view=vote`, path + "?view=vote", path + "?view=vote"]);
  expect(verify.mock.calls[0]![0].command).toEqual({ communityId, authorId, kind: "vote", commentId: null,
    vote: "up", version: 3, requestId: expect.any(String) });
  if (outcome === "verified") {
    expect(writes).toEqual([{ url: path, body: verify.mock.calls[0]![0].command }]);
    expect(up()?.getAttribute("aria-pressed")).toBe("true");
  } else expect(writes).toEqual([]);
  noComments();
});

test("More clears the whole page before the separate vote read and preserves the draft for retry", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    paths.push(url);
    if (url === path) return Response.json(page);
    if (url === path + "?cursor=" + cursor) return held();
    return pending;
  });
  mount();
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  input()!.value = "Unsent";
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(document.body.textContent).toContain("Earlier comment");
  action("More comments")!.click();
  await vi.waitFor(() => expect(paths.at(-1)).toBe(path + "?view=vote"));
  noComments();
  expect(up()).toBeNull();
  release(Response.json({ ...vote, viewerVote: "up" }));
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  noComments();
  expect(up()?.getAttribute("aria-pressed")).toBe("true");
  action("Retry comments")!.click();
  await vi.waitFor(() => expect(input()?.value).toBe("Unsent"));
  expect(paths).toEqual([path, path + "?cursor=" + cursor, path + "?view=vote", path]);
  input()!.value = "";
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
});

test.each(["wrong status", "other error", "extra fields", "wrong post"])("no vote fallback for %s", async failure => {
  const fetch = vi.fn(async () => {
    if (failure === "wrong post") return Response.json({ ...page, postId: other });
    if (failure === "wrong status") return Response.json(hold, { status: 500 });
    return Response.json(failure === "other error" ? { error: "verification_unavailable" } : { ...hold, postId: other },
      { status: 503 });
  });
  vi.stubGlobal("fetch", fetch);
  mount();
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  expect(fetch).toHaveBeenCalledOnce();
  expect(up()).toBeNull();
  noComments();
});

test.each([
  { communityId: other }, { postId: other }, { viewer: { authorId: other, access: "verified" } },
  { viewer: { authorId, access: "unknown" } }, { voteVersion: -1 }, { score: "8" }, { viewerVote: "other" },
  { comments: [] }, { nextCursor: null }, { commentCount: 0 },
])("a vote-only response with invalid fields cannot restore actions: %j", async fields => {
  const check = vi.fn(async () => {});
  setSessionRecheck(check);
  const fetch = vi.fn(async (url: string) => url === path ? held() : Response.json({ ...vote, ...fields }));
  vi.stubGlobal("fetch", fetch);
  mount();
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(check).toHaveBeenCalledTimes("viewer" in fields && fields.viewer?.authorId === other ? 1 : 0);
  expect(up()).toBeNull();
  noComments();
});

test.each(["thread", "vote"])("a late %s response cannot affect the next song", async phase => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const paths: string[] = [];
  const check = vi.fn(async () => {});
  setSessionRecheck(check);
  vi.stubGlobal("fetch", async (url: string) => {
    paths.push(url);
    if (url.includes(other)) return Response.json({ ...page, postId: other });
    if (phase === "vote" && url === path) return held();
    return pending;
  });
  const select = mount();
  await vi.waitFor(() => expect(paths).toHaveLength(phase === "vote" ? 2 : 1));
  select(other);
  flush();
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  release(phase === "thread" ? held() : Response.json({ ...vote, viewer: { authorId: other, access: "verified" } }));
  await new Promise(resolve => setTimeout(resolve, 0));
  flush();
  expect(paths).toHaveLength(phase === "vote" ? 3 : 2);
  expect(check).not.toHaveBeenCalled();
  expect(input()?.readOnly).toBe(false);
  expect(document.body.textContent).toContain("Earlier comment");
});

test("a lost comment and a held song vote keep independent request IDs through explicit retries", async () => {
  const writes: string[] = [];
  let open = true;
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (options.method === "POST") {
      writes.push(String(options.body));
      if (writes.length <= 2) {
        open = false;
        throw new Error("Lost response");
      }
      const command = JSON.parse(String(options.body));
      return Response.json({ requestId: command.requestId, targetId: command.kind === "vote" ? postId : cursor });
    }
    if (url === path) return open ? Response.json(page) : held();
    return Response.json(writes.length < 3 ? vote : { ...vote, viewerVote: "up", voteVersion: 4 });
  });
  mount();
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  input()!.value = "Pending comment";
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  const send = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Send comment"]');
  send()!.click();
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  noComments();
  up()!.click();
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  up()!.click();
  await vi.waitFor(() => expect(up()?.getAttribute("aria-pressed")).toBe("true"));
  expect(writes[2]).toBe(writes[1]);
  expect(JSON.parse(writes[0]!).requestId).not.toBe(JSON.parse(writes[1]!).requestId);
  open = true;
  action("Retry comments")!.click();
  await vi.waitFor(() => expect(send()?.disabled).toBe(false));
  expect(input()?.value).toBe("Pending comment");
  expect(writes).toHaveLength(3);
  send()!.click();
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  expect(writes).toEqual([writes[0], writes[1], writes[1], writes[0]]);
});

test("a hold during verification cannot authorize the original root comment", async () => {
  const verify = vi.fn(async () => true);
  const writes: string[] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (options.method === "POST") writes.push(String(options.body));
    if (url === path) return verify.mock.calls.length ? held() : Response.json(page);
    return Response.json(vote);
  });
  mount(false, verify);
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  input()!.value = "Keep private";
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  document.querySelector<HTMLButtonElement>('button[aria-label="Send comment"]')!.click();
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  expect(verify).toHaveBeenCalledOnce();
  noComments();
  expect(up()?.disabled).toBe(false);
  expect(writes).toEqual([]);
});

test.each([true, false])("withheld votes and comments omit scores and never claim zero (guest: %s)", async guest => {
  let open = false;
  const calls: { url: string; cache: RequestCache | undefined }[] = [];
  const guestPage = {
    ...page, viewer: null, viewerVote: null, voteVersion: 0, participation: true,
    comments: [{ ...page.comments[0]!, viewerVote: null, voteVersion: 0, moderation: null }],
  };
  vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
    calls.push({ url, cache: options.cache });
    if (!open) return held();
    return Response.json(guest ? guestPage : page);
  });
  mount(guest);
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  expect(up()).toBeNull();
  expect(document.querySelector('button[aria-label="Downvote"]')).toBeNull();
  noComments();
  expect(document.body.textContent).toContain("Votes and comments are temporarily unavailable.");
  expect(document.body.textContent).not.toContain("Couldn’t load comments.");
  expect(calls).toHaveLength(2);
  expect(calls.every(entry => entry.cache === "no-store")).toBe(true);
  open = true;
  action("Retry comments")!.click();
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  expect(document.body.textContent).toContain("8");
  expect(document.body.textContent).not.toContain("Votes and comments are temporarily unavailable.");
});

test.each(["guest", "member"] as const)("cached view clears old vote counts on pagehide and withholds them after return — %s", async mode => {
  const guest = mode === "guest";
  let returned = false;
  const loaded = guest ? {
    ...page, viewer: null, viewerVote: null, voteVersion: 0, participation: true,
    comments: [{ ...page.comments[0]!, viewerVote: null, voteVersion: 0, moderation: null }],
  } : { ...page, viewerVote: "up" as const };
  vi.stubGlobal("fetch", async () => returned ? held() : Response.json(loaded));
  mount(guest);
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  expect(document.body.textContent).toContain("8");
  if (!guest) expect(up()?.getAttribute("aria-pressed")).toBe("true");
  window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
  flush();
  expect(up()).toBeNull();
  expect(document.body.textContent).not.toContain("8");
  returned = true;
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  expect(up()).toBeNull();
  noComments();
  expect(document.body.textContent).toContain("Votes and comments are temporarily unavailable.");
  expect(document.body.textContent).not.toContain("8");
});
