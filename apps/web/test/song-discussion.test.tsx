// Exercise the lazy route with a held verification response. Cancellation, a
// changed viewer, a missing post, or an unchanged permission must never write.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { setSessionRecheck } from "../src/live/session-recheck.ts";
import { createSongVerification } from "../src/shell/song-verification.tsx";
import { CommunityPages } from "../src/shell/community-pages.tsx";

const communityId = "0x" + "1".repeat(64);
const postId = "0x" + "2".repeat(64);
const authorId = "0x" + "3".repeat(64);
const song = {
  manifest: { schema: "pirate.community-post/3", postId, authorId, title: "Fixture song",
    language: "en", rating: "general", media: [] },
  audioUrl: "/fixture.wav", postUrl: "/#song-" + postId,
} as unknown as PublicSongView;
let dispose = () => {};
afterEach(() => {
  dispose();
  setSessionRecheck(null);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const invalidated = ["logout", "different viewer", "new session", "different community", "different post", "gone"];
test.each(["cancel", ...invalidated, "unverified", "changed version", "verified"])(
  "a pending vote after verification: %s", async outcome => {
    const [viewer, setViewer] = createSignal<CommunitySessionView | null>({ authorId, csrf: "fixture" } as CommunitySessionView);
    const [community, changeCommunity] = createSignal(communityId);
    const [visible, show] = createSignal(true);
    const [selected, select] = createSignal(postId);
    let release!: (verified: boolean) => void;
    const held = new Promise<boolean>(resolve => { release = resolve; });
    const verify = vi.fn((_scope: { signal: AbortSignal; command?: unknown }) => held);
    const writes: unknown[] = [];
    let access = "verify", reads = 0, voteVersion = 0;
    vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
      if (options.method === "POST") {
        const command = JSON.parse(String(options.body));
        writes.push(command);
        return Response.json({ requestId: command.requestId, targetId: postId });
      }
      reads++;
      return Response.json({ communityId, postId, viewer: { authorId, access }, score: 0,
        viewerVote: null, voteVersion, comments: [], commentCount: 0, nextCursor: null });
    });
    const host = document.createElement("div");
    document.body.append(host);
    dispose = render(() => (
      <CommunityPages view="song" hash={"#song-" + selected()} name="Community" communityId={community()}
        feed={{ posts: visible() ? [{ ...song, manifest: { ...song.manifest, postId: selected() } }] : [] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer()}
        integrations={{ version: 1, verifySongEngagement: verify }}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
    ), host);
    const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    await vi.waitFor(() => expect(button()?.disabled).toBe(false));
    button()!.click();
    await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
    expect(writes).toEqual([]);
    if (outcome === "logout") setViewer(null);
    if (outcome === "different viewer") setViewer({ authorId: "0x" + "4".repeat(64), csrf: "changed" } as CommunitySessionView);
    if (outcome === "different community") changeCommunity("0x" + "5".repeat(64));
    if (outcome === "new session") setViewer({ authorId, csrf: "changed" } as CommunitySessionView);
    if (outcome === "different post") select("0x" + "6".repeat(64));
    if (outcome === "gone") show(false);
    flush();
    if (invalidated.includes(outcome))
      expect(verify.mock.calls[0]![0].signal.aborted).toBe(true);
    access = outcome === "unverified" ? "verify" : "verified";
    if (outcome === "changed version") voteVersion++;
    release(outcome !== "cancel");
    await new Promise(resolve => setTimeout(resolve, 0));
    flush();
    if (outcome === "verified") {
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(writes).toEqual([{ kind: "vote", vote: "up", commentId: null, version: 0,
        communityId, authorId, requestId: expect.any(String) }]);
      expect(verify.mock.calls[0]![0].command).toEqual(writes[0]);
      // A verified viewer alone cannot carry the approval over to another action.
      host.querySelector<HTMLButtonElement>('button[aria-label="Downvote"]')!.click();
      await vi.waitFor(() => expect(writes).toHaveLength(2));
      expect(verify).toHaveBeenCalledTimes(2);
      expect(verify.mock.calls[1]![0].command).toEqual(writes[1]);
      expect(writes[1]).toMatchObject({ vote: "down", requestId: expect.any(String) });
      expect(writes[1]).not.toMatchObject({ requestId: (writes[0] as { requestId: string }).requestId });
    } else expect(writes).toEqual([]);
  },
);

// The sign-in callback can finish after the recovery GET. Neither should
// start command verification for a vote made before the interruption.
test.each([503, 404, 405])("Retry comments cannot verify or vote after a guest read fails with %s", async status => {
  const late = status === 503;
  const [viewer, setViewer] = createSignal<CommunitySessionView | null>(null);
  let confirm!: (author: string) => void;
  const signedIn = new Promise<string>(resolve => { confirm = resolve; });
  const verify = vi.fn(async (_scope: { command?: unknown }) => true);
  const writes: unknown[] = [];
  let failed = false;
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    const anonymous = path.includes("/public/");
    if (options.method === "POST") {
      const command = JSON.parse(String(options.body));
      writes.push(command);
      return Response.json({ requestId: command.requestId, targetId: postId });
    }
    if (!anonymous && !failed && (late || verify.mock.calls.length)) {
      failed = true;
      return Response.json({}, { status });
    }
    return Response.json({ communityId, postId, participation: true, score: 0,
      viewer: anonymous ? null : { authorId, access: "verified" }, viewerVote: null,
      voteVersion: anonymous ? 0 : failed ? 7 : 6, comments: [], commentCount: 0, nextCursor: null });
  });
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer()}
      signInForSong={() => { setViewer({ authorId, csrf: "fixture" } as CommunitySessionView); return signedIn; }}
      integrations={{ version: 1, verifySongEngagement: verify }}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
  const retry = () => [...host.querySelectorAll("button")].find(button => button.textContent.trim() === "Retry comments");
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  up()!.click();
  if (!late) confirm(authorId);
  await vi.waitFor(() => expect(failed).toBe(true));
  expect(verify).toHaveBeenCalledTimes(late ? 0 : 1);
  if (!late) expect(verify.mock.calls[0]![0].command).toMatchObject({ kind: "vote", version: 6 });
  await vi.waitFor(() => expect(retry()?.disabled).toBe(false));
  expect(host.textContent).toContain("Couldn’t load comments.");
  retry()!.click();
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  if (late) confirm(authorId);
  await new Promise(resolve => setTimeout(resolve, 0));
  flush();
  expect(verify).toHaveBeenCalledTimes(late ? 0 : 1);
  expect(writes).toEqual([]);
  up()!.click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(verify).toHaveBeenCalledTimes(late ? 1 : 2);
  expect(verify.mock.calls.at(-1)![0].command).toEqual(writes[0]);
  expect(writes[0]).toMatchObject({ kind: "vote", version: 7, vote: "up", commentId: null, authorId });
});

// Let the old GET answer after abort, with a new vote or a recovered composer on screen.
test.each(["thread", "vote", "Reply", "Join to comment"])("the first private read shares the guest tap deadline — %s", async read => {
  const compose = read === "Reply" || read === "Join to comment";
  const authorId = "0x" + crypto.randomUUID().replaceAll("-", "").repeat(2);
  const [viewer, setViewer] = createSignal<CommunitySessionView | null>(null);
  let confirm!: (author: string) => void, release!: () => void, approve!: (ok: boolean) => void;
  const signedIn = new Promise<string>(resolve => { confirm = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const approval = new Promise<boolean>(resolve => { approve = resolve; });
  const verify = vi.fn((_scope: { command?: unknown }) => approval);
  const writes: unknown[] = [];
  const reads: string[] = [];
  const parent = { id: "b".repeat(64), parentId: null, authorId, handle: "member", body: "First verse",
    createdAt: 1800000000000, score: 0, viewerVote: null, voteVersion: 0, moderation: null };
  const rows = { comments: compose ? [parent] : [], commentCount: compose ? 1 : 0, nextCursor: null };
  let stalled: AbortSignal | null | undefined;
  const score = { communityId, postId, score: 0, viewerVote: null, voteVersion: 0 };
  const member = { ...score, viewer: { authorId, access: read === "Reply" ? "verify" : "verified" } };
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    if (path.includes("/public/")) return Response.json({ ...score, ...rows, viewer: null, participation: true });
    if (options.method === "POST") {
      const command = JSON.parse(String(options.body));
      writes.push(command);
      return Response.json({ requestId: command.requestId, targetId: postId });
    }
    const voteOnly = path.endsWith("?view=vote");
    reads.push(voteOnly ? "vote" : "thread");
    if (reads.length === 1 && read === "vote")
      return Response.json({ error: "song_discussion_temporarily_unavailable" }, { status: 503 });
    if (reads.length === (read === "vote" ? 2 : 1)) {
      stalled = options.signal;
      await delayed;
      return Response.json({ ...member, ...(!voteOnly && rows), voteVersion: 3, viewerVote: "up" });
    }
    // The first retry can restore voting before comments return.
    if (read === "Reply" && reads.length === 2)
      return Response.json({ error: "song_discussion_temporarily_unavailable" }, { status: 503 });
    if (voteOnly) return Response.json(member);
    return Response.json({ ...member, ...rows, voteVersion: 7 + writes.length, viewerVote: writes.length ? "down" : null });
  });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer()}
      signInForSong={() => signedIn} integrations={{ version: 1, verifySongEngagement: verify }}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
  const down = () => host.querySelector<HTMLButtonElement>('button[aria-label="Downvote"]');
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');
  const action = (label: string) => [...host.querySelectorAll("button")].find(button => button.textContent.trim() === label);
  const retry = () => action("Retry comments");
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    (compose ? action(read) : up())!.click();
    await vi.advanceTimersByTimeAsync(65_000);
    setViewer({ authorId, csrf: "fixture" } as CommunitySessionView);
    flush();
    if (read === "thread" || read === "Join to comment") confirm(authorId);
    await vi.advanceTimersByTimeAsync(54_999);
    flush();
    expect(reads).toEqual(read === "vote" ? ["thread", "vote"] : ["thread"]);
    expect(stalled?.aborted).toBe(false);
    expect(retry()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    flush();
    expect(host.textContent).toContain("Couldn’t load comments.");
    expect(retry()?.disabled).toBe(false);
    expect(stalled?.aborted).toBe(true);
    retry()!.click();
    await vi.waitFor(() => expect(down()?.disabled).toBe(false));
    if (read === "vote" || read === "Reply") confirm(authorId);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    if (compose) {
      if (read === "Reply") {
        expect(retry()?.disabled).toBe(false);
        retry()!.click();
      }
      const field = () => read === "Reply" ? host.querySelector<HTMLInputElement>('input[aria-label="Add a reply"]') : input();
      await vi.waitFor(() => expect(field()?.readOnly).toBe(false));
      if (read === "Reply") expect(host.textContent).toContain("Replying to member");
      field()!.value = "Unsent draft";
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
      release();
      await vi.advanceTimersByTimeAsync(0);
      flush();
      expect(field()?.value).toBe("Unsent draft");
      expect(up()?.getAttribute("aria-pressed")).toBe("false");
      expect(reads).toEqual(read === "Reply" ? ["thread", "thread", "vote", "thread"] : ["thread", "thread"]);
      expect(verify).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      return;
    }
    expect(input()?.readOnly).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    down()!.click();
    await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
    release();
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(input()?.readOnly).toBe(true);
    expect(down()?.disabled).toBe(true);
    expect(up()?.getAttribute("aria-pressed")).toBe("false");
    expect(writes).toEqual([]);
    approve(true);
    await vi.waitFor(() => expect(down()?.getAttribute("aria-pressed")).toBe("true"));
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    expect(verify).toHaveBeenCalledOnce();
    expect(writes).toEqual([{ kind: "vote", vote: "down", commentId: null, version: 7,
      authorId, communityId, requestId: expect.any(String) }]);
    expect(verify.mock.calls[0]![0].command).toEqual(writes[0]);
  } finally {
    vi.useRealTimers();
  }
});

// A lost response can leave a committed comment behind. Cancellation or
// re-verification must not send anything until the user retries the same command.
test.each([false, true])("verify after a lost comment response before retrying the original request, refused retry: %s", async refused => {
  const authorId = "0x" + (refused ? "d" : "e").repeat(64);
  const viewer = { authorId, csrf: "fixture" } as CommunitySessionView;
  const writes: string[] = [];
  let access = "verified";
  const verify = vi.fn(async (_scope: { command?: unknown; signal: AbortSignal }) => true)
    .mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    if (options.method === "POST") {
      writes.push(String(options.body));
      if (writes.length === 1) {
        access = "verify";
        throw new Error("Lost response");
      }
      if (refused && writes.length === 2) {
        access = "verify";
        return Response.json({ error: "verification_required" }, { status: 403 });
      }
      return Response.json({ requestId: JSON.parse(writes[0]!).requestId, targetId: "a".repeat(64) });
    }
    return Response.json({ communityId, postId, viewer: { authorId, access }, score: 0,
      viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null });
  });
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer}
      integrations={{ version: 1, verifySongEngagement: verify }}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');
  const resend = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send comment again"]');
  const action = (text: string) => [...host.querySelectorAll("button")].find(button => button.textContent.trim() === text);
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  input()!.value = "  One comment  ";
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  host.querySelector<HTMLButtonElement>('button[aria-label="Send comment"]')!.click();
  await vi.waitFor(() => expect(action("Verify")?.disabled).toBe(false));
  action("Verify")!.click();
  await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(action("Verify")?.disabled).toBe(false));
  expect(resend()).toBeNull();
  access = "verified";
  action("Verify")!.click();
  await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
  expect(verify).toHaveBeenCalledTimes(3);
  expect(input()?.value).toBe("  One comment  ");
  expect(input()?.readOnly).toBe(true);
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!)).toEqual({ kind: "comment", parentId: null, body: "One comment",
    communityId, authorId, requestId: expect.any(String) });
  resend()!.click();
  if (refused) {
    await vi.waitFor(() => expect(action("Verify")?.disabled).toBe(false));
    expect(writes).toEqual([writes[0], writes[0]]);
    access = "verified";
    action("Verify")!.click();
    await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
    expect(input()?.readOnly).toBe(true);
    expect(input()?.value).toBe("  One comment  ");
    expect(writes).toHaveLength(2);
    resend()!.click();
  }
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  for (const [scope] of verify.mock.calls) expect(scope.command).toEqual(JSON.parse(writes[0]!));
  expect(writes).toEqual(refused ? [writes[0], writes[0], writes[0]] : [writes[0], writes[0]]);
});

// Returning to a reply must not require proof just to recover the text.
// Switching viewers must hide both drafts, and verification must never post.
test("a missing parent keeps the same viewer’s unsent reply before verification", async () => {
  const authorId = "0x" + "7".repeat(64);
  const account = { authorId, csrf: "first" } as CommunitySessionView;
  const [viewer, setViewer] = createSignal(account);
  const parent = { id: "a".repeat(64), parentId: null, authorId, handle: "member", createdAt: 1800000000000,
    body: "First verse", score: 0, viewerVote: null, voteVersion: 0, moderation: "delete" };
  let removed = false, access = "verified";
  const verify = vi.fn(async () => { access = "verified"; return true; });
  const writes: string[] = [];
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    if (options.method === "POST") writes.push(String(options.body));
    return Response.json({ communityId, postId, viewer: { authorId: viewer().authorId, access }, score: 0,
      viewerVote: null, voteVersion: 0, comments: removed ? [] : [parent], commentCount: removed ? 0 : 1, nextCursor: null });
  });
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer()}
      integrations={{ version: 1, verifySongEngagement: verify }}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  const input = (kind: string) => host.querySelector<HTMLInputElement>('input[aria-label="Add a ' + kind + '"]');
  const action = (text: string) => [...host.querySelectorAll("button")].find(button => button.textContent.trim() === text);
  const fill = (kind: string, value: string) => {
    const field = input(kind)!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  await vi.waitFor(() => expect(input("comment")?.readOnly).toBe(false));
  fill("comment", "Root draft");
  action("Reply")!.click();
  await vi.waitFor(() => expect(input("reply")?.readOnly).toBe(false));
  fill("reply", "Keep this reply");
  removed = true;
  setViewer({ authorId: "0x" + "4".repeat(64), csrf: "other" } as CommunitySessionView);
  flush();
  await vi.waitFor(() => expect(input("comment")?.value).toBe(""));
  expect(input("reply")).toBeNull();
  access = "verify";
  setViewer({ ...account, csrf: "returned" });
  flush();
  await vi.waitFor(() => expect(input("reply")?.value).toBe("Keep this reply"));
  expect(verify).not.toHaveBeenCalled();
  expect(host.textContent).toContain("You can copy your reply.");
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Send reply"]')?.disabled).toBe(true);
  action("Cancel")!.click();
  await vi.waitFor(() => expect(input("comment")?.value).toBe("Root draft"));
  expect(writes).toEqual([]);
});

// A failed session check cannot grant access. A late denial belongs to the
// previous viewer, and a refused retry must retain the unknown first result.
test.each(["first read", "send", "retry", "late More", "public"])("discussion 401 on %s", async phase => {
  const account = { authorId: "0x" + (phase === "retry" ? "a" : phase === "late More" ? "b" : "8").repeat(64), csrf: "fixture" } as CommunitySessionView;
  const other = { authorId: "0x" + "9".repeat(64), csrf: "other" } as CommunitySessionView;
  const [viewer, setViewer] = createSignal<CommunitySessionView | null>(phase === "public" ? null : account);
  const check = vi.fn(async () => { throw new Error("Session unavailable"); });
  setSessionRecheck(check);
  const writes: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let refused = false, started = false;
  const deny = () => {
    refused = true;
    return Response.json({}, { status: 401 });
  };
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    if (options.method === "POST") {
      writes.push(String(options.body));
      if (phase === "retry" && writes.length === 1) throw new Error("Lost response");
      if (!refused) return deny();
      return Response.json({ requestId: JSON.parse(writes.at(-1)!).requestId, targetId: "saved" });
    }
    if (!refused && (phase === "first read" || phase === "public")) return deny();
    if (path.includes("?cursor=")) {
      started = true;
      await held;
      return deny();
    }
    return Response.json({ communityId, postId, viewer: { authorId: viewer()!.authorId, access: "verified" },
      score: 0, viewerVote: null, voteVersion: 0, comments: [], commentCount: 1, nextCursor: "next" });
  });
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer()}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');
  const resend = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send comment again"]');
  const action = (text: string) => [...host.querySelectorAll("button")].find(button => button.textContent.trim() === text);
  const send = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send comment"]')!.click();
  if (phase === "late More" || phase === "send" || phase === "retry") {
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    input()!.value = "Original draft";
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    if (phase === "late More") {
      action("More comments")!.click();
      await vi.waitFor(() => expect(started).toBe(true));
      setViewer(other);
      flush();
      await vi.waitFor(() => expect(input()?.value).toBe(""));
      release();
      await vi.waitFor(() => expect(refused).toBe(true));
      flush();
      expect(check).not.toHaveBeenCalled();
      expect(input()?.readOnly).toBe(false);
      expect(writes).toEqual([]);
      return;
    }
    send();
    if (phase === "retry") {
      await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
      resend()!.click();
      await vi.waitFor(() => {
        expect(refused).toBe(true);
        expect(check).toHaveBeenCalledOnce();
      });
    }
  }
  await vi.waitFor(() => expect(action("Retry comments")?.disabled).toBe(false));
  expect(input()).toBeNull();
  if (phase === "public") {
    expect(check).not.toHaveBeenCalled();
    return;
  }
  expect(check).toHaveBeenCalledOnce();
  action("Retry comments")!.click();
  if (phase === "retry") {
    await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
    expect(input()?.readOnly).toBe(true);
    setViewer(other);
    flush();
    await vi.waitFor(() => expect(input()?.value).toBe(""));
    expect(resend()).toBeNull();
    setViewer(account);
    flush();
    await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
    expect(input()?.value).toBe("Original draft");
    expect(writes).toEqual([writes[0], writes[0]]);
    resend()!.click();
    await vi.waitFor(() => expect(input()?.value).toBe(""));
    expect(writes).toEqual([writes[0], writes[0], writes[0]]);
  } else {
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    expect(input()?.value).toBe(phase === "send" ? "Original draft" : "");
    expect(writes).toHaveLength(phase === "send" ? 1 : 0);
  }
});

// The old song's delayed page may identify a different viewer even after
// navigation has loaded a matching thread. It cannot invalidate the new song.
test("a changed viewer on an obsolete More response leaves the current song alone", async () => {
  const account = { authorId: "0x" + "e".repeat(64), csrf: "fixture" } as CommunitySessionView;
  const [selected, select] = createSignal(postId);
  const next = "0x" + "f".repeat(64);
  const check = vi.fn(async () => {});
  setSessionRecheck(check);
  const writes: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = false, answered = false;
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    if (options.method === "POST") writes.push(String(options.body));
    const page = { communityId, postId: selected(), score: 0, viewerVote: null, voteVersion: 0,
      comments: [], commentCount: 1, nextCursor: "next" };
    if (path.includes("?cursor=")) {
      started = true;
      await held;
      answered = true;
      return Response.json({ ...page, viewer: { authorId, access: "verified" }, nextCursor: null });
    }
    return Response.json({ ...page, viewer: { authorId: account.authorId, access: "verified" } });
  });
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + selected()} name="Community" communityId={communityId}
      feed={{ posts: [{ ...song, manifest: { ...song.manifest, postId: selected() } }] } as never}
      settling={false} busy={false} error={false} study karaoke publisher={false} canSignIn rewards={false}
      offers={null} session={account} context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');
  const more = () => [...host.querySelectorAll("button")].find(button => button.textContent.trim() === "More comments");
  await vi.waitFor(() => expect(more()?.disabled).toBe(false));
  more()!.click();
  await vi.waitFor(() => expect(started).toBe(true));
  select(next);
  flush();
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  input()!.value = "New song draft";
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  release();
  await vi.waitFor(() => expect(answered).toBe(true));
  flush();
  expect(input()?.value).toBe("New song draft");
  expect(input()?.readOnly).toBe(false);
  expect(more()?.disabled).toBe(false);
  expect(check).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

// Drive the route, sheet and authenticated requests together. The only proof
// source here is a held response from the simulated engagement endpoint.
test.each(["root", "reply", "cancel", "cancel 401", "removed", "revoked", "expired", "new session", "disabled"])(
  "first song comment with scoped verification: %s", async outcome => {
    const authorId = "0x" + crypto.randomUUID().replaceAll("-", "").repeat(2);
    const [viewer, setViewer] = createSignal({ authorId, csrf: "first" } as CommunitySessionView);
    const parent = { id: "b".repeat(64), parentId: null, authorId, handle: "member", createdAt: 1800000000000,
      body: "First verse", score: 0, viewerVote: null, voteVersion: 0, moderation: null };
    const reply = outcome === "reply" || outcome === "removed";
    const check = vi.fn(async () => {});
    setSessionRecheck(check);
    const requests: { path: string; body: Record<string, unknown>; csrf: string | null }[] = [];
    const events: string[] = [];
    let access = "verify", removed = false, member = false;
    let finish!: (response: Response) => void;
    const proof = new Promise<Response>(resolve => { finish = resolve; });
    const transport: typeof fetch = async (path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        requests.push({ path: String(path), body, csrf: new Headers(options.headers).get("x-csrf-token") });
        events.push(body.verification ?? "send");
        if (body.verification === "open")
          return Response.json(member ? { state: "complete" } : { state: "pending", launchUrl: "unused" });
        if (body.verification === "poll") return proof;
        if (body.verification === "cancel")
          return Response.json({ state: "cancelled" }, { status: outcome === "cancel 401" ? 401 : 200 });
        member = true;
        return Response.json({ requestId: body.requestId, targetId: "c".repeat(64) });
      }
      events.push("read " + access);
      return Response.json({ communityId, postId, viewer: { authorId, access }, score: 0,
        viewerVote: null, voteVersion: 0, comments: removed ? [] : [parent], commentCount: removed ? 0 : 1, nextCursor: null });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = outcome === "disabled" ? undefined : createSongVerification({ device: "desktop", transport });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null} session={viewer()}
          integrations={{ version: 1, verifySongEngagement: verification?.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        {verification && <verification.Sheet />}
      </>;
    }, host);
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label^="Add a "]');
    const button = (label: string) => host.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!;
    const dialog = () => document.querySelector('[role="dialog"]');
    const fill = (value: string) => {
      input()!.value = value;
      input()!.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
    };
    await vi.waitFor(() => expect(host.textContent).toContain("First verse"));
    if (outcome === "disabled") {
      expect(input()).toBeNull();
      expect(button("Upvote").disabled).toBe(true);
      expect(requests).toEqual([]);
      return;
    }
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    fill("  Root draft  ");
    if (reply) {
      [...host.querySelectorAll("button")].find(item => item.textContent.trim() === "Reply")!.click();
      await vi.waitFor(() => expect(input()?.getAttribute("aria-label")).toBe("Add a reply"));
      fill("  Reply draft  ");
    }
    expect(requests).toEqual([]);
    const send = button(reply ? "Send reply" : "Send comment");
    send.click();
    send.click();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("Waiting"));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const command = { kind: "comment", parentId: reply ? parent.id : null, body: reply ? "Reply draft" : "Root draft",
      communityId, authorId, requestId: requests[0]!.body.requestId };
    expect(command.requestId).toEqual(expect.any(String));
    const expected = (body: object) => ({ path: "/api/posts/" + postId + "/engagement", body, csrf: "first" });
    expect(requests).toEqual(["open", "poll"].map(verification => expected({ ...command, verification })));
    if (outcome.startsWith("cancel")) {
      [...dialog()!.querySelectorAll("button")].find(item => item.textContent.trim() === "Cancel")!.click();
      await vi.waitFor(() => expect(requests[2]).toEqual(expected({ ...command, verification: "cancel" })));
    }
    if (outcome === "new session") {
      setViewer({ authorId, csrf: "second" } as CommunitySessionView);
      flush();
    }
    removed = outcome === "removed";
    access = outcome === "revoked" ? "blocked" : "verified";
    finish(Response.json({ state: "complete" }, { status: outcome === "expired" ? 401 : 200 }));
    await vi.waitFor(() => expect(dialog()).toBeNull());
    if (outcome === "root" || outcome === "reply") {
      await vi.waitFor(() => expect(input()?.value).toBe(reply ? "  Root draft  " : ""));
      expect(events).toEqual(["read verify", "open", "poll", "read verified", "send", "read verified"]);
      expect(requests[2]).toEqual(expected(command));
      await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
      fill("Later comment");
      button("Send comment").click();
      await vi.waitFor(() => expect(input()?.value).toBe(""));
      expect(events.filter(event => event === "poll")).toHaveLength(1);
      expect(events.filter(event => event === "send")).toHaveLength(2);
      expect(requests.at(-1)?.body).toMatchObject({ kind: "comment", body: "Later comment" });
      expect(requests.at(-1)?.body.requestId).not.toBe(command.requestId);
    } else {
      const expired = outcome === "expired" || outcome === "cancel 401";
      if (expired) await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
      if (outcome === "revoked") await vi.waitFor(() => expect(host.textContent).toContain("You can’t vote"));
      if (expired || outcome === "revoked") expect(input()).toBeNull();
      else {
        await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
        expect(input()?.value).toBe(reply ? "  Reply draft  " : "  Root draft  ");
        if (removed) expect(button("Send reply").disabled).toBe(true);
      }
      expect(events).not.toContain("send");
    }
  },
);

// Dispatch the form itself so a disabled button cannot hide a second submit.
// Hold each response independently, including a poll that ignores dismissal.
test.each(["active member", "dismiss then edit"])("one comment across concurrent submits: %s", async scenario => {
  const authorId = "0x" + crypto.randomUUID().replaceAll("-", "").repeat(2);
  const session = { authorId, csrf: "fixture" } as CommunitySessionView;
  function hold() {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    return { pending, release };
  }
  const poll = hold(), open = hold(), readback = hold(), write = hold(), refresh = hold();
  let member = scenario === "active member";
  const steps: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const comments: object[] = [];
  const transport: typeof fetch = async (_path, options) => {
    if (options?.method === "POST") {
      const command = JSON.parse(String(options.body));
      requests.push(command);
      steps.push(command.verification ?? "send");
      if (command.verification === "open") {
        if (!member) return Response.json({ state: "pending" });
        await open.pending;
        return Response.json({ state: "complete" });
      }
      if (command.verification === "poll") {
        await poll.pending;
        return Response.json({ state: "complete" });
      }
      if (command.verification === "cancel") return Response.json({ state: "cancelled" });
      await write.pending;
      const id = String(comments.length + 1);
      comments.push({ id, parentId: null, authorId, handle: null, createdAt: 1800000000000,
        body: command.body, score: 0, viewerVote: null, voteVersion: 0, moderation: null });
      return Response.json({ requestId: command.requestId, targetId: id });
    }
    if (requests.length) {
      if (!member) {
        steps.push("recheck");
      } else {
        steps.push(comments.length ? "refresh" : "readback");
        await (comments.length ? refresh : readback).pending;
      }
    }
    return Response.json({ communityId, postId, viewer: { authorId, access: member ? "verified" : "verify" },
      score: 0, viewerVote: null, voteVersion: 0, comments, commentCount: comments.length, nextCursor: null });
  };
  vi.stubGlobal("fetch", transport);
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => {
    const verification = createSongVerification({ device: "desktop", transport });
    return <>
      <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
        feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards={false} offers={null} session={session}
        integrations={{ version: 1, verifySongEngagement: verification.verify }}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
      <verification.Sheet />
    </>;
  }, host);
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]')!;
  const submit = () => input().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  const fill = (value: string) => {
    input().value = value;
    input().dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  const locked = () => {
    flush();
    expect(input().readOnly).toBe(true);
    expect(input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  };
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  if (!member) {
    fill("Unsent draft");
    submit();
    submit();
    await vi.waitFor(() => expect(steps).toEqual(["open", "poll"]));
    locked();
    const close = () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
    await vi.waitFor(() => expect(close()).not.toBeNull());
    close()!.click();
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    expect(steps).toEqual(["open", "poll", "cancel", "recheck"]);
    expect(input().value).toBe("Unsent draft");
    member = true;
  }
  const previous = requests.length;
  const previousSteps = steps.length;
  fill("Only this comment");
  submit();
  submit();
  await vi.waitFor(() => expect(steps.slice(previousSteps)).toEqual(["open"]));
  locked();
  open.release();
  await vi.waitFor(() => expect(steps.at(-1)).toBe("readback"));
  poll.release();
  await new Promise(resolve => setTimeout(resolve, 0));
  locked();
  submit();
  readback.release();
  await vi.waitFor(() => expect(steps.at(-1)).toBe("send"));
  locked();
  submit();
  write.release();
  await vi.waitFor(() => expect(steps.at(-1)).toBe("refresh"));
  locked();
  refresh.release();
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  expect(input().value).toBe("");
  expect(steps.slice(previousSteps)).toEqual(["open", "readback", "send", "refresh"]);
  const command = { kind: "comment", body: "Only this comment", parentId: null,
    authorId, communityId, requestId: requests[previous]!.requestId };
  expect(command.requestId).toEqual(expect.any(String));
  if (previous) expect(command.requestId).not.toBe(requests[0]!.requestId);
  expect(requests.slice(previous)).toEqual([{ ...command, verification: "open" }, command]);
  expect(comments).toHaveLength(1);
  expect(host.textContent).toContain("Only this comment");
});

const oneEndCases = [
  ...(["done", "provider-over", "provider-refused", "given-up", "deadline", "opening-hangs",
    "signed-out", "blocked", "other-account", "song-left"] as const)
    .flatMap(end => ([0, 1, 2] as const).map(hops => [end, hops] as const)),
  ["return-after-deadline", 1] as const,
  ["return-after-deadline", 2] as const,
];

test.each(oneEndCases)("one-end scan table: %s (%d page hops)", async (end, hops) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const otherAuthor = "0x" + "9".repeat(64);
    const otherPost = "0x" + "8".repeat(64);
    const [viewer, setViewer] = createSignal<CommunitySessionView | null>({ authorId, csrf: "csrf-1" } as CommunitySessionView);
    const [selected, select] = createSignal(postId);
    let score = 5, access: "verify" | "verified" | "blocked" = "verify", voted = false;
    let openCount = 0, pollCount = 0;
    let hangOpen = end === "opening-hangs";
    let pollAnswer: "pending" | "complete" | "over" | "refused" = "pending";
    const writes: Record<string, unknown>[] = [];
    const cancels: number[] = [];
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") {
          openCount++;
          if (hangOpen) return new Promise<Response>(() => {});
          return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
        }
        if (body.verification === "poll") {
          pollCount++;
          if (pollAnswer === "complete") return Response.json({ state: "complete" });
          if (pollAnswer === "over") return Response.json({ error: "verification_changed" }, { status: 409 });
          if (pollAnswer === "refused") return Response.json({ error: "verification_refused" }, { status: 403 });
          return Response.json({ state: "pending" });
        }
        if (body.verification === "cancel") {
          cancels.push(openCount);
          return Response.json({ state: "cancelled" });
        }
        writes.push(body);
        voted = true;
        return Response.json({ requestId: body.requestId, targetId: selected() });
      }
      const who = viewer();
      return Response.json({
        communityId, postId: selected(),
        viewer: who ? { authorId: who.authorId, access: who.authorId === authorId ? access : "verify" } : null,
        score: voted ? score + 1 : score,
        viewerVote: voted ? "up" : null,
        voteVersion: voted ? 1 : 0,
        comments: [], commentCount: 0, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + selected()} name="Community" communityId={communityId}
          feed={{ posts: [song, { ...song, manifest: { ...song.manifest, postId: otherPost, title: "Other song" } }] } as never}
          settling={false} busy={false} error={false} study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={viewer()} integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const dialogButton = (name: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
      .find(button => (button.getAttribute("aria-label") ?? button.textContent!.trim()) === name);

    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    expect(host.textContent).toContain("5");
    up()!.click();
    if (hangOpen) {
      await vi.waitFor(() => expect(openCount).toBe(1));
      expect(up()?.disabled).toBe(true);
    } else {
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      expect(pollCount).toBeGreaterThanOrEqual(1);
    }

    score = 70 + hops;
    for (let i = 0; i < hops; i++) {
      window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
      if (end === "return-after-deadline" && i === hops - 1) {
        // Simulate device sleep: clock advances past 15-min deadline before pageshow fires.
        vi.setSystemTime(Date.now() + 901_000);
        window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
        flush();
        break;
      }
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      flush();
      if (!hangOpen) expect(dialog()).not.toBeNull();
      expect(cancels).toEqual([]);
    }

    if (end === "done") {
      access = "verified";
      pollAnswer = "complete";
      await vi.advanceTimersByTimeAsync(1500);
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0]).toMatchObject({ kind: "vote", vote: "up", authorId });
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(dialog()).toBeNull();
      expect(host.textContent).toContain(String(score + 1));
    } else if (end === "provider-over" || end === "provider-refused") {
      pollAnswer = end === "provider-over" ? "over" : "refused";
      await vi.advanceTimersByTimeAsync(1500);
      await vi.waitFor(() => expect(dialog()?.textContent).toContain(end === "provider-over" ? "Scan timed out" : "Couldn’t check"));
      expect(dialogButton("Try again")).toBeTruthy();
      dialogButton("Back")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain(String(score));
      expect(host.textContent).not.toContain("5");
      expect(writes).toEqual([]);
    } else if (end === "given-up") {
      dialogButton("Back")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain(String(score));
      expect(writes).toEqual([]);
    } else if (end === "deadline") {
      await vi.advanceTimersByTimeAsync(900_000);
      flush();
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
      expect(dialogButton("Try again")).toBeTruthy();
      dialogButton("Back")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain(String(score));
      expect(writes).toEqual([]);
    } else if (end === "opening-hangs") {
      await vi.advanceTimersByTimeAsync(900_000);
      flush();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain(String(score));
      expect(writes).toEqual([]);
    } else if (end === "return-after-deadline") {
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
      expect(dialogButton("Try again")).toBeTruthy();
      dialogButton("Back")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain(String(score));
      expect(writes).toEqual([]);
    } else {
      if (end === "signed-out") setViewer(null);
      else if (end === "blocked") setViewer({ authorId, csrf: "csrf-1", blocked: true } as CommunitySessionView);
      else if (end === "other-account") setViewer({ authorId: otherAuthor, csrf: "csrf-2" } as CommunitySessionView);
      else if (end === "song-left") select(otherPost);
      flush();
      expect(dialog()).toBeNull();
      if (end === "other-account" || end === "song-left") {
        await vi.waitFor(() => expect(up()?.disabled).toBe(false));
        expect(host.textContent).toContain(String(score));
      }
      expect(writes).toEqual([]);
    }

    // Second scan after a non-terminal first scan survives hops and still has a live deadline.
    if (["provider-over", "provider-refused", "given-up", "deadline", "return-after-deadline", "opening-hangs"].includes(end)) {
      hangOpen = false;
      pollAnswer = "pending";
      score = 90 + hops;
      up()!.click();
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      expect(openCount).toBe(2);
      for (let i = 0; i < hops; i++) {
        window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
        window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
        flush();
        expect(dialog()).not.toBeNull();
      }
      await vi.advanceTimersByTimeAsync(900_000);
      flush();
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
      dialogButton("Back")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain(String(score));
    }
  } finally {
    vi.useRealTimers();
  }
});

test("post-end fresh read drops old score immediately, never holds the action, and is bounded", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0;
    let hungSignal: AbortSignal | undefined;
    let failFresh = false;
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
        if (body.verification === "cancel") return Response.json({ state: "cancelled" });
        return Response.json({ state: "pending" });
      }
      reads++;
      if (reads === 2 && failFresh) {
        hungSignal = options?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: "verify" },
        score: reads === 1 ? 14 : 88, viewerVote: null, voteVersion: 0,
        comments: [], commentCount: 0, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    const retry = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Retry comments");
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    expect(host.textContent).toContain("14");
    failFresh = true;
    up()!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    await vi.advanceTimersByTimeAsync(900_000);
    flush();
    // Old score dropped immediately and Retry is enabled while the post-end read hangs (behind expired sheet).
    expect(up()).toBeNull();
    expect(host.textContent).not.toContain("14");
    expect(retry()?.disabled).toBe(false);
    expect(hungSignal?.aborted).toBe(false);
    // Bounded at readLimit (35s).
    await vi.advanceTimersByTimeAsync(35_000);
    flush();
    expect(hungSignal?.aborted).toBe(true);
    expect(retry()?.disabled).toBe(false);
    const back = [...(document.querySelector('[role="dialog"]')?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
      .find(b => b.textContent?.trim() === "Back");
    back?.click();
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    expect(host.textContent).toContain("88");
  } finally {
    vi.useRealTimers();
  }
});

test.each(["stale-data", "late-error"] as const)(
  "late post-end fresh read cannot overwrite a new scan begun at the same moment (%s)", async mode => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      let reads = 0;
      let releaseLateRead!: () => void;
      const lateRead = new Promise<void>(resolve => { releaseLateRead = resolve; });
      let pollComplete = false;
      let access: "verify" | "verified" = "verify";
      let voted = false;
      const writes: Record<string, unknown>[] = [];
      const transport: typeof fetch = async (_path, options) => {
        if (options?.method === "POST") {
          const body = JSON.parse(String(options.body));
          if (body.verification === "open") return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
          if (body.verification === "cancel") return Response.json({ state: "cancelled" });
          if (body.verification === "poll")
            return Response.json(pollComplete ? { state: "complete" } : { state: "pending" });
          writes.push(body);
          voted = true;
          return Response.json({ requestId: body.requestId, targetId: postId });
        }
        reads++;
        if (reads === 2) {
          // Deliberately ignore options.signal to prove late settlement cannot overwrite scan 2.
          await lateRead;
          if (mode === "late-error") return Response.json({ error: "fail" }, { status: 500 });
          return Response.json({
            communityId, postId, viewer: { authorId, access: "verify" },
            score: 11, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
          });
        }
        return Response.json({
          communityId, postId, viewer: { authorId, access },
          score: voted ? 51 : 50, viewerVote: voted ? "up" : null, voteVersion: voted ? 1 : 0,
          comments: [], commentCount: 0, nextCursor: null,
        });
      };
      vi.stubGlobal("fetch", transport);
      const host = document.body.appendChild(document.createElement("div"));
      dispose = render(() => {
        const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
        return <>
          <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
            feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
            study karaoke publisher={false} canSignIn rewards={false} offers={null}
            session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
            integrations={{ version: 1, verifySongEngagement: verification.verify }}
            context={() => { throw new Error("unexpected feature"); }}
            onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
          <verification.Sheet />
        </>;
      }, host);
      const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      // Scan 1 hits 15-min deadline -> starts post-end read #2 (held) and keeps sheet open with Try again.
      up()!.click();
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      await vi.advanceTimersByTimeAsync(900_000);
      await vi.waitFor(() => expect(reads).toBe(2));
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
      // User taps Try again immediately -> read #3 loads fresh score 50 -> starts scan 2 while read #2 is still unresolved.
      [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Try again")!.click();
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Open Very.org app"));
      // Now late read #2 resolves with stale data or 500 error during scan 2.
      releaseLateRead();
      await vi.advanceTimersByTimeAsync(50);
      flush();
      expect(dialog()).not.toBeNull();
      expect(host.textContent).not.toContain("11");
      expect(host.textContent).not.toContain("Couldn’t load comments.");
      // Scan 2 completes cleanly.
      access = "verified";
      pollComplete = true;
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain("51");
    } finally {
      vi.useRealTimers();
    }
  },
);

test("scan ended while hidden re-reads on return after a failed hidden refresh", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0;
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
        return Response.json({ state: "pending" });
      }
      reads++;
      if (reads === 2) return new Response(null, { status: 502 });
      return Response.json({
        communityId, postId, viewer: { authorId, access: "verify" },
        score: reads === 1 ? 7 : 93, viewerVote: null, voteVersion: 0,
        comments: [], commentCount: 0, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    up()!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    // Page hides during scan, then scan hits 15-min deadline while hidden and hidden refresh fails (502).
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    await vi.advanceTimersByTimeAsync(900_000);
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(up()).toBeNull();
    // Returning via persisted pageshow re-reads fresh and keeps expired sheet with Try again.
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    expect(host.textContent).toContain("93");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Scan timed out");
  } finally {
    vi.useRealTimers();
  }
});

test("Verify approval for a pending comment counts 120s from scan end, not scan start", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const pendingAuthor = "0x" + crypto.randomUUID().replaceAll("-", "").repeat(2);
    let access: "verify" | "verified" = "verified";
    let failFirstSend = true;
    let verifyCalls = 0;
    let releaseScan!: (ok: boolean) => void;
    const writes: Record<string, unknown>[] = [];
    const verify = vi.fn(() => {
      verifyCalls++;
      return new Promise<boolean>(resolve => { releaseScan = resolve; });
    });
    vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
      if (options.method === "POST") {
        const body = JSON.parse(String(options.body));
        writes.push(body);
        if (failFirstSend) {
          failFirstSend = false;
          access = "verify";
          throw new Error("lost answer");
        }
        return Response.json({ requestId: body.requestId, targetId: "c".repeat(64) });
      }
      return Response.json({
        communityId, postId, viewer: { authorId: pendingAuthor, access },
        score: 0, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
      });
    });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => (
      <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
        feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards={false} offers={null}
        session={{ authorId: pendingAuthor, csrf: "csrf-1" } as CommunitySessionView}
        integrations={{ version: 1, verifySongEngagement: verify }}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
    ), host);
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === label);
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    input()!.value = "Pending after slow scan";
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    // Initial send loses its response -> comment is pending, then viewer needs Verify.
    button("Send comment")!.click();
    await vi.waitFor(() => expect(verifyCalls).toBe(1));
    releaseScan(true);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    await vi.waitFor(() => expect(button("Verify")?.disabled).toBe(false));
    // Verify scan takes 150 seconds (> 120s actionLimit) before completing.
    button("Verify")!.click();
    await vi.waitFor(() => expect(verifyCalls).toBe(2));
    await vi.advanceTimersByTimeAsync(150_000);
    access = "verified";
    releaseScan(true);
    await vi.waitFor(() => expect(button("Send comment again")?.disabled).toBe(false));
    // Clicking Send comment again uses the fresh approval without starting a 3rd scan.
    button("Send comment again")!.click();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(verifyCalls).toBe(2);
  } finally {
    vi.useRealTimers();
    sessionStorage.clear();
  }
});

test("scan on a comment past page 1 finds it again via mode=refresh after dropping cached data", async () => {
  const page1 = { id: "a".repeat(64), parentId: null, authorId, handle: "one", createdAt: 1800000000000,
    body: "Page one comment", score: 1, viewerVote: null, voteVersion: 0, moderation: null };
  const page2 = { id: "b".repeat(64), parentId: null, authorId, handle: "two", createdAt: 1800000000001,
    body: "Page two comment", score: 4, viewerVote: null, voteVersion: 2, moderation: null };
  let access: "verify" | "verified" = "verify", voted = false;
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    if (options.method === "POST") {
      const body = JSON.parse(String(options.body));
      writes.push(body);
      voted = true;
      return Response.json({ requestId: body.requestId, targetId: page2.id });
    }
    const cursor = new URL(path, "http://local").searchParams.get("cursor");
    return Response.json({
      communityId, postId, viewer: { authorId, access }, score: 0, viewerVote: null, voteVersion: 0,
      comments: cursor === page1.id
        ? [{ ...page2, score: voted ? 5 : 4, viewerVote: voted ? "up" : null, voteVersion: voted ? 3 : 2 }]
        : [page1],
      commentCount: 2, nextCursor: cursor === page1.id ? null : page1.id,
    });
  });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null}
      session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
      integrations={{ version: 1, verifySongEngagement: async () => { access = "verified"; return true; } }}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);
  const more = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "More comments");
  await vi.waitFor(() => expect(more()?.disabled).toBe(false));
  more()!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("Page two comment"));
  const page2Up = () => host.querySelector<HTMLButtonElement>('[aria-label="Votes on comment by two"] button[aria-label="Upvote"]');
  await vi.waitFor(() => expect(page2Up()?.disabled).toBe(false));
  page2Up()!.click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({ kind: "vote", commentId: page2.id, vote: "up", version: 2 });
  await vi.waitFor(() => expect(page2Up()?.getAttribute("aria-pressed")).toBe("true"));
  expect(host.textContent).not.toContain("The original comment is no longer available.");
});

test.each(["pending-read", "failed-read"] as const)(
  "Try again works immediately while post-end fresh read is %s and completes the original vote", async mode => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      let reads = 0, opens = 0, access: "verify" | "verified" = "verify", voted = false;
      let pollMode: "over" | "pending" | "complete" = "over";
      let releaseSlowRead!: () => void;
      const slowRead = new Promise<void>(resolve => { releaseSlowRead = resolve; });
      const writes: Record<string, unknown>[] = [];
      const transport: typeof fetch = async (_path, options) => {
        if (options?.method === "POST") {
          const body = JSON.parse(String(options.body));
          if (body.verification === "open") {
            opens++;
            return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
          }
          if (body.verification === "poll") {
            if (pollMode === "over") return Response.json({ error: "verification_changed" }, { status: 409 });
            return Response.json(pollMode === "complete" ? { state: "complete" } : { state: "pending" });
          }
          if (body.verification === "cancel") return Response.json({ state: "cancelled" });
          writes.push(body);
          voted = true;
          return Response.json({ requestId: body.requestId, targetId: postId });
        }
        reads++;
        if (reads === 2) {
          if (mode === "failed-read") return new Response(null, { status: 502 });
          await slowRead;
        }
        return Response.json({
          communityId, postId, viewer: { authorId, access },
          score: voted ? 31 : 30, viewerVote: voted ? "up" : null, voteVersion: voted ? 1 : 0,
          comments: [], commentCount: 0, nextCursor: null,
        });
      };
      vi.stubGlobal("fetch", transport);
      const host = document.body.appendChild(document.createElement("div"));
      dispose = render(() => {
        const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
        return <>
          <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
            feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
            study karaoke publisher={false} canSignIn rewards={false} offers={null}
            session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
            integrations={{ version: 1, verifySongEngagement: verification.verify }}
            context={() => { throw new Error("unexpected feature"); }}
            onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
          <verification.Sheet />
        </>;
      }, host);
      const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
      const dialogButton = (name: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
        .find(button => (button.getAttribute("aria-label") ?? button.textContent!.trim()) === name);
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      up()!.click();
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
      await vi.waitFor(() => expect(reads).toBe(2));
      expect(opens).toBe(1);
      // data() is still undefined (pending-read or failed-read); tapping Try again must reload and open scan 2.
      expect(up()).toBeNull();
      pollMode = "pending";
      dialogButton("Try again")!.click();
      await vi.waitFor(() => expect(opens).toBe(2));
      await vi.waitFor(() => expect(dialogButton("Open Very.org app")).toBeTruthy());
      // Releasing the old slow read during scan 2 cannot overwrite or close scan 2.
      releaseSlowRead();
      await vi.advanceTimersByTimeAsync(100);
      expect(dialog()).not.toBeNull();
      access = "verified";
      pollMode = "complete";
      await vi.advanceTimersByTimeAsync(1500);
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0]).toMatchObject({ kind: "vote", vote: "up", commentId: null });
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain("31");
    } finally {
      vi.useRealTimers();
    }
  },
);

test("Cancel during Try again preparation stops the attempt and never sends afterwards", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0, opens = 0;
    let releasePrepRead!: () => void;
    const prepRead = new Promise<void>(resolve => { releasePrepRead = resolve; });
    const writes: Record<string, unknown>[] = [];
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") {
          opens++;
          return Response.json(opens === 1
            ? { state: "pending", launchUrl: "veros://verify?action=verify" }
            : { state: "complete" });
        }
        if (body.verification === "poll")
          return Response.json({ error: "verification_changed" }, { status: 409 });
        if (body.verification === "cancel") return Response.json({ state: "cancelled" });
        writes.push(body);
        return Response.json({ requestId: body.requestId, targetId: postId });
      }
      reads++;
      if (reads === 2) return new Response(null, { status: 502 });
      if (reads === 3) {
        // Deliberately ignore abort signal to prove late resolution after Cancel never sends.
        await prepRead;
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verified" },
          score: 12, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
        });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: "verify" },
        score: 12, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const dialogButton = (name: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
      .find(button => (button.getAttribute("aria-label") ?? button.textContent!.trim()) === name);
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    up()!.click();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
    await vi.waitFor(() => expect(reads).toBe(2));
    dialogButton("Try again")!.click();
    await vi.waitFor(() => expect(reads).toBe(3));
    await vi.waitFor(() => expect(dialogButton("Cancel")).toBeTruthy());
    dialogButton("Cancel")!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull());
    releasePrepRead();
    await vi.advanceTimersByTimeAsync(200);
    expect(opens).toBe(1);
    expect(writes).toEqual([]);
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  } finally {
    vi.useRealTimers();
  }
});

test.each(["cancel", "back", "deadline"] as const)(
  "%s during Try again preparation frees the action without permanent lock", async mode => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      let reads = 0, opens = 0;
      const writes: Record<string, unknown>[] = [];
      const transport: typeof fetch = async (_path, options) => {
        if (options?.method === "POST") {
          const body = JSON.parse(String(options.body));
          if (body.verification === "open") {
            opens++;
            return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
          }
          if (body.verification === "poll")
            return Response.json({ error: "verification_changed" }, { status: 409 });
          if (body.verification === "cancel") return Response.json({ state: "cancelled" });
          writes.push(body);
          return Response.json({ requestId: body.requestId, targetId: postId });
        }
        reads++;
        if (reads === 2) return new Response(null, { status: 502 });
        if (reads === 3) {
          return new Promise<Response>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        }
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verify" },
          score: reads === 1 ? 10 : 55, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
        });
      };
      vi.stubGlobal("fetch", transport);
      const host = document.body.appendChild(document.createElement("div"));
      dispose = render(() => {
        const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
        return <>
          <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
            feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
            study karaoke publisher={false} canSignIn rewards={false} offers={null}
            session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
            integrations={{ version: 1, verifySongEngagement: verification.verify }}
            context={() => { throw new Error("unexpected feature"); }}
            onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
          <verification.Sheet />
        </>;
      }, host);
      const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
      const dialogButton = (name: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
        .find(button => (button.getAttribute("aria-label") ?? button.textContent!.trim()) === name);
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      up()!.click();
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
      await vi.waitFor(() => expect(reads).toBe(2));
      dialogButton("Try again")!.click();
      await vi.waitFor(() => expect(reads).toBe(3));
      await vi.waitFor(() => expect(dialogButton("Cancel")).toBeTruthy());
      if (mode === "cancel") {
        dialogButton("Cancel")!.click();
      } else if (mode === "back") {
        window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
        window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      } else {
        await vi.advanceTimersByTimeAsync(35_000);
      }
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(up()?.disabled).toBe(false));
      expect(host.textContent).toContain("55");
      expect(opens).toBe(1);
      expect(writes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("open() shows Cancel at once while hanging and frees the action after 35 seconds or Cancel", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let opens = 0;
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") {
          opens++;
          return new Promise<Response>(() => {});
        }
        return Response.json({ state: "cancelled" });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: "verify" },
        score: 14, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const dialogButton = (name: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
      .find(button => (button.getAttribute("aria-label") ?? button.textContent!.trim()) === name);
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    // Round 1: Cancel appears at once while open() hangs; 35s timeout closes sheet and frees action.
    up()!.click();
    await vi.waitFor(() => expect(dialogButton("Cancel")).toBeTruthy());
    expect(opens).toBe(1);
    await vi.advanceTimersByTimeAsync(35_000);
    await vi.waitFor(() => expect(dialog()).toBeNull());
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    // Round 2: tapping Cancel while open() hangs closes sheet and frees action immediately.
    up()!.click();
    await vi.waitFor(() => expect(dialogButton("Cancel")).toBeTruthy());
    expect(opens).toBe(2);
    dialogButton("Cancel")!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull());
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  } finally {
    vi.useRealTimers();
  }
});

test.each(["account_blocked", "membership_inactive"] as const)(
  "403 %s on Try again open() closes the sheet at once", async code => {
    let opens = 0, blocked = false;
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") {
          opens++;
          if (opens === 1) return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
          blocked = true;
          return Response.json({ error: code }, { status: 403 });
        }
        if (body.verification === "poll") return Response.json({ error: "verification_changed" }, { status: 409 });
        return Response.json({ state: "cancelled" });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: blocked ? "blocked" : "verify" },
        score: 8, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const dialogButton = (name: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
      .find(button => (button.getAttribute("aria-label") ?? button.textContent!.trim()) === name);
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    up()!.click();
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
    dialogButton("Try again")!.click();
    await vi.waitFor(() => expect(opens).toBe(2));
    await vi.waitFor(() => expect(dialog()).toBeNull());
    await vi.waitFor(() => expect(host.textContent).toContain("You can’t vote or comment here."));
  },
);

test("stalled read-back after scan success ends after 35 seconds with notice, freed action, and no stale scores", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0;
    const writes: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
      if (options.method === "POST") {
        const body = JSON.parse(String(options.body));
        writes.push(body);
        return Response.json({ requestId: body.requestId, targetId: postId });
      }
      reads++;
      if (reads === 2) {
        return new Promise<Response>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: reads === 1 ? "verify" : "verified" },
        score: reads === 1 ? 10 : 88, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
      });
    });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => (
      <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
        feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards={false} offers={null}
        session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
        integrations={{ version: 1, verifySongEngagement: async () => true }}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
    ), host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    const retryComments = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.trim() === "Retry comments");
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    up()!.click();
    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.advanceTimersByTimeAsync(34_000);
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(retryComments()?.disabled).toBe(false));
    expect(up()).toBeNull();
    expect(host.textContent).toContain("This action expired. Please try again.");
    expect(writes).toEqual([]);
    retryComments()!.click();
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    expect(host.textContent).toContain("88");
  } finally {
    vi.useRealTimers();
  }
});

test("scan ended while hidden re-reads on return by visibilitychange even after hidden read succeeded", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  try {
    let reads = 0;
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
        return Response.json({ state: "pending" });
      }
      reads++;
      return Response.json({
        communityId, postId, viewer: { authorId, access: "verify" },
        score: reads === 1 ? 7 : reads === 2 ? 44 : 99, viewerVote: null, voteVersion: 0,
        comments: [], commentCount: 0, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    up()!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    // Scan expires while hidden and hidden background refresh succeeds with score 44.
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(900_000);
    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.waitFor(() => expect(host.textContent).toContain("44"));
    // Returning by visibilitychange alone must still read fresh (score 99).
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(reads).toBe(3));
    await vi.waitFor(() => expect(host.textContent).toContain("99"));
  } finally {
    delete (document as unknown as { visibilityState?: DocumentVisibilityState }).visibilityState;
    vi.useRealTimers();
  }
});

test("stalled Retry comments and More comments free at 35s, keep draft and loaded rows, ignore late replies, and recover with one write", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0;
    const writes: Record<string, unknown>[] = [];
    const lateResolvers: (() => void)[] = [];
    let stallMore = false;
    const existingComment = {
      id: "b".repeat(64), parentId: null, authorId, handle: "crew", body: "Loaded row",
      createdAt: 1800000000000, score: 1, viewerVote: null, voteVersion: 0, moderation: null,
    };
    const transport: typeof fetch = async (path, options) => {
      const url = new URL(String(path), "https://member.invalid");
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") return Response.json(reads >= 4 ? { state: "complete" } : { state: "pending", launchUrl: "veros://verify?action=verify" });
        if (body.verification === "poll") return Response.json({ state: "pending" });
        if (body.verification === "cancel") return Response.json({ state: "cancelled" });
        writes.push(body);
        return Response.json({ requestId: body.requestId, targetId: "c".repeat(64) });
      }
      if (url.searchParams.get("cursor") && stallMore) {
        // Ignore abort on purpose to prove a late reply after 35 s changes nothing.
        await new Promise<void>(resolve => { lateResolvers.push(resolve); });
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verified" },
          score: 77, viewerVote: null, voteVersion: 0,
          comments: [{ ...existingComment, id: "d".repeat(64), body: "Late page row" }],
          commentCount: 2, nextCursor: null,
        });
      }
      reads++;
      if (reads === 2 || reads === 3) {
        // Both the post-cancel read (2) and the first Retry comments read (3) stall and ignore abort.
        await new Promise<void>(resolve => { lateResolvers.push(resolve); });
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verified" },
          score: 999, viewerVote: null, voteVersion: 0,
          comments: [{ ...existingComment, id: "e".repeat(64), body: "Stale late read" }],
          commentCount: 1, nextCursor: null,
        });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: reads >= 4 ? "verified" : "verify" },
        score: reads === 1 ? 5 : 12, viewerVote: null, voteVersion: 0,
        comments: [existingComment], commentCount: 2, nextCursor: "f".repeat(64),
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');

    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    input()!.value = "Keep draft";
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button("Send comment")?.disabled).toBe(false));
    input()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());

    // Cancel scan -> first post-end read (reads === 2) stalls -> frees at 35 s with Retry comments.
    const back = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => b.textContent?.trim() === "Back");
    back!.click();
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(button("Send comment")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(35_000);
    flush();
    expect(button("Retry comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("Couldn’t load comments.");

    // Tap Retry comments -> second read (reads === 3) also stalls -> button disabled, then frees at 35 s.
    button("Retry comments")!.click();
    await vi.waitFor(() => expect(reads).toBe(3));
    expect(button("Retry comments")?.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(35_000);
    flush();
    expect(button("Retry comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("Couldn’t load comments.");

    // Late replies from the first two stalled reads must change nothing.
    while (lateResolvers.length) lateResolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(host.textContent).not.toContain("Stale late read");
    expect(button("Retry comments")?.disabled).toBe(false);

    // Third read (reads === 4) succeeds -> draft and controls return -> send once with one write.
    button("Retry comments")!.click();
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    expect(input()!.value).toBe("Keep draft");
    expect(host.textContent).toContain("Loaded row");
    input()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ kind: "comment", body: "Keep draft", parentId: null });

    // Stalled More comments frees at 35 s while keeping already-loaded rows and ignoring a late reply.
    stallMore = true;
    await vi.waitFor(() => expect(button("More comments")?.disabled).toBe(false));
    button("More comments")!.click();
    await vi.waitFor(() => expect(button("More comments")?.disabled).toBe(true));
    await vi.advanceTimersByTimeAsync(35_000);
    flush();
    expect(button("More comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("Loaded row");
    expect(host.textContent).toContain("Couldn’t load comments.");
    while (lateResolvers.length) lateResolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(host.textContent).not.toContain("Late page row");
    expect(writes).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test("stalled Refresh comments shows usable Retry comments at 35s, keeps draft, and recovers on next read", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0;
    let resolveStalled!: () => void;
    const existingComment = {
      id: "b".repeat(64), parentId: null, authorId, handle: "crew", body: "Visible row",
      createdAt: 1800000000000, score: 3, viewerVote: null, voteVersion: 0, moderation: null,
    };
    const transport: typeof fetch = async () => {
      reads++;
      if (reads === 2) {
        await new Promise<void>(resolve => { resolveStalled = resolve; });
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verified" },
          score: 999, viewerVote: null, voteVersion: 0,
          comments: [{ ...existingComment, id: "e".repeat(64), body: "Late restart row" }],
          commentCount: 1, nextCursor: null,
        });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: "verified" },
        score: reads === 1 ? 3 : 8, viewerVote: null, voteVersion: 0,
        comments: [existingComment], commentCount: 1, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => (
      <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
        feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards={false} offers={null}
        session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
    ), host);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');

    await vi.waitFor(() => expect(host.textContent).toContain("Visible row"));
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    input()!.value = "Keep restart draft";
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button("Refresh comments")?.disabled).toBe(false));

    // Tap Refresh comments (restart) -> read 2 stalls -> after 35 s Retry comments is visible and usable.
    button("Refresh comments")!.click();
    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.advanceTimersByTimeAsync(35_000);
    flush();
    expect(host.textContent).not.toContain("Visible row");
    expect(button("Retry comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("Couldn’t load comments.");

    // A late answer from the timed-out restart changes nothing.
    resolveStalled();
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(host.textContent).not.toContain("Late restart row");
    expect(button("Retry comments")?.disabled).toBe(false);

    // Next read via Retry comments restores the rows and keeps the draft.
    button("Retry comments")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Visible row"));
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    expect(input()!.value).toBe("Keep restart draft");
    expect(host.textContent).toContain("8");
  } finally {
    vi.useRealTimers();
  }
});

test("stalled first load frees at 35s with Retry comments, ignores late reply, and recovers on next read", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0;
    let resolveFirst!: () => void;
    const writes: Record<string, unknown>[] = [];
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        writes.push(JSON.parse(String(options.body)));
        return Response.json({});
      }
      reads++;
      if (reads === 1) {
        await new Promise<void>(resolve => { resolveFirst = resolve; });
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verified" },
          score: 999, viewerVote: null, voteVersion: 0,
          comments: [{ id: "e".repeat(64), parentId: null, authorId, handle: "crew", body: "Stale first load",
            createdAt: 1800000000000, score: 0, viewerVote: null, voteVersion: 0, moderation: null }],
          commentCount: 1, nextCursor: null,
        });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: "verified" },
        score: 4, viewerVote: null, voteVersion: 0,
        comments: [{ id: "b".repeat(64), parentId: null, authorId, handle: "crew", body: "Recovered row",
          createdAt: 1800000000000, score: 4, viewerVote: null, voteVersion: 0, moderation: null }],
        commentCount: 1, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => (
      <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
        feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards={false} offers={null}
        session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
    ), host);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');

    await vi.waitFor(() => expect(reads).toBe(1));
    await vi.advanceTimersByTimeAsync(35_000);
    flush();
    expect(button("Retry comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("Couldn’t load comments.");

    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(host.textContent).not.toContain("Stale first load");
    expect(button("Retry comments")?.disabled).toBe(false);

    button("Retry comments")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Recovered row"));
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    expect(writes).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("stalled persisted pageshow replacement read after cancelled scan frees at 35s, keeps draft, and ignores late replies", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let reads = 0;
    const writes: Record<string, unknown>[] = [];
    const lateResolvers: (() => void)[] = [];
    const existingComment = {
      id: "b".repeat(64), parentId: null, authorId, handle: "crew", body: "Visible row",
      createdAt: 1800000000000, score: 6, viewerVote: null, voteVersion: 0, moderation: null,
    };
    const transport: typeof fetch = async (_path, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") return Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
        if (body.verification === "poll") return Response.json({ state: "pending" });
        if (body.verification === "cancel") return Response.json({ state: "cancelled" });
        writes.push(body);
        return Response.json({ requestId: body.requestId, targetId: "c".repeat(64) });
      }
      reads++;
      if (reads === 2 || reads === 3) {
        await new Promise<void>(resolve => { lateResolvers.push(resolve); });
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verified" },
          score: 999, viewerVote: null, voteVersion: 0,
          comments: [{ ...existingComment, id: "e".repeat(64), body: "Stale bfcache read" }],
          commentCount: 1, nextCursor: null,
        });
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: reads === 1 ? "verify" : "verified" },
        score: reads === 1 ? 6 : 11, viewerVote: null, voteVersion: 0,
        comments: [existingComment], commentCount: 1, nextCursor: null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]');

    await vi.waitFor(() => expect(host.textContent).toContain("Visible row"));
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    input()!.value = "Keep bfcache draft";
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button("Send comment")?.disabled).toBe(false));
    input()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());

    // Cancel scan -> read 2 hangs -> persisted pagehide + pageshow starts replacement read 3, which also hangs.
    const back = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => b.textContent?.trim() === "Back");
    back!.click();
    await vi.waitFor(() => expect(reads).toBe(2));
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await vi.waitFor(() => expect(reads).toBe(3));

    await vi.advanceTimersByTimeAsync(35_000);
    flush();
    expect(host.textContent).not.toContain("Visible row");
    expect(button("Retry comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("Couldn’t load comments.");

    while (lateResolvers.length) lateResolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(host.textContent).not.toContain("Stale bfcache read");
    expect(button("Retry comments")?.disabled).toBe(false);

    button("Retry comments")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Visible row"));
    await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
    expect(input()!.value).toBe("Keep bfcache draft");
    expect(host.textContent).toContain("11");
    expect(writes).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("multi-page refresh completes across four 10s pages with draft and one write, and stalls on page 3 after 35s without progress", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const pages = [1, 2, 3, 4].map(n => ({
      id: String(n).repeat(64),
      parentId: null,
      authorId,
      handle: `crew${n}`,
      body: `Page ${n} row`,
      createdAt: 1800000000000 + n * 1000,
      score: n,
      viewerVote: null,
      voteVersion: 0,
      moderation: null,
    }));
    const cursors = [null, "a".repeat(64), "b".repeat(64), "c".repeat(64)];
    let slowRefresh = false;
    let stallPage3 = false;
    let verifiedMode = false;
    let resolveStalledPage3: (() => void) | undefined;
    const writes: Record<string, unknown>[] = [];
    const transport: typeof fetch = async (path, options) => {
      const url = new URL(String(path), "https://member.invalid");
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        if (body.verification === "open") {
          return Response.json(verifiedMode ? { state: "complete" } : { state: "pending", launchUrl: "veros://verify?action=verify" });
        }
        if (body.verification === "poll") return Response.json({ state: "pending" });
        if (body.verification === "cancel") return Response.json({ state: "cancelled" });
        writes.push(body);
        return Response.json({ requestId: body.requestId, targetId: "d".repeat(64) });
      }
      const cursor = url.searchParams.get("cursor");
      const index = cursors.indexOf(cursor);
      expect(index).toBeGreaterThanOrEqual(0);
      if (stallPage3 && index === 2) {
        await new Promise<void>(resolve => { resolveStalledPage3 = resolve; });
        return Response.json({
          communityId, postId, viewer: { authorId, access: "verified" },
          score: 999, viewerVote: null, voteVersion: 0,
          comments: [{ ...pages[2]!, body: "Late page 3" }], commentCount: 4, nextCursor: cursors[3],
        });
      }
      if (slowRefresh) {
        await new Promise<void>(resolve => setTimeout(resolve, 10_000));
      }
      return Response.json({
        communityId, postId, viewer: { authorId, access: verifiedMode ? "verified" : "verify" },
        score: 10, viewerVote: null, voteVersion: 0,
        comments: [pages[index]!], commentCount: 4, nextCursor: cursors[index + 1] ?? null,
      });
    };
    vi.stubGlobal("fetch", transport);
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification({ device: "android", transport, simulateOpenApp: () => {} });
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={{ authorId, csrf: "csrf-1" } as CommunitySessionView}
          integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
    const replyInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Add a reply"]');

    // Load all 4 pages, start a reply to Page 4 row, and type a draft.
    await vi.waitFor(() => expect(host.textContent).toContain("Page 1 row"));
    for (const expected of ["Page 2 row", "Page 3 row", "Page 4 row"]) {
      button("More comments")!.click();
      await vi.waitFor(() => expect(host.textContent).toContain(expected));
    }
    const replyButtons = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .filter(b => b.textContent?.trim() === "Reply");
    replyButtons[3]!.click();
    await vi.waitFor(() => expect(replyInput()?.readOnly).toBe(false));
    replyInput()!.value = "Deep reply draft";
    replyInput()!.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button("Send reply")?.disabled).toBe(false));

    // Part 1: cancel scan -> four 10 s pages (40 s total > 35 s) must finish whole with draft & parent intact.
    slowRefresh = true;
    replyInput()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    const back1 = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => b.textContent?.trim() === "Back");
    back1!.click();
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(10_000);
      flush();
    }
    await vi.waitFor(() => expect(host.textContent).toContain("Page 4 row"));
    expect(host.textContent).toContain("Page 1 row");
    expect(host.textContent).toContain("Page 2 row");
    expect(host.textContent).toContain("Page 3 row");
    expect(host.textContent).toContain("Replying to crew4");
    expect(replyInput()?.value).toBe("Deep reply draft");

    // Part 2: page 1 (10 s) and page 2 (10 s) arrive, then page 3 stalls -> Retry comments after 35 s without progress.
    stallPage3 = true;
    replyInput()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    const back2 = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")]
      .find(b => b.textContent?.trim() === "Back");
    back2!.click();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(34_000);
    flush();
    expect(button("Retry comments")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    flush();
    expect(button("Retry comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("Couldn’t load comments.");

    // Late page 3 changes nothing; Retry comments restores all 4 pages + draft (still with slowRefresh ON).
    resolveStalledPage3?.();
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(host.textContent).not.toContain("Late page 3");
    stallPage3 = false;
    verifiedMode = true;
    button("Retry comments")!.click();
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(10_000);
      flush();
    }
    await vi.waitFor(() => expect(host.textContent).toContain("Page 4 row"));
    await vi.waitFor(() => expect(replyInput()?.readOnly).toBe(false));
    expect(replyInput()!.value).toBe("Deep reply draft");
    expect(host.textContent).toContain("Replying to crew4");

    // Part 3: page 3 stalls while reading back after a passed check -> 35 s without progress gives Retry comments, draft kept, no write.
    stallPage3 = true;
    resolveStalledPage3 = undefined;
    replyInput()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(34_000);
    flush();
    expect(button("Retry comments")).toBeUndefined();
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    flush();
    expect(button("Retry comments")?.disabled).toBe(false);
    expect(host.textContent).toContain("This action expired. Please try again.");
    expect(writes).toEqual([]);

    // Recover via Retry comments (still slowRefresh ON), then Send through four 10 s readback pages -> one write, draft gone.
    (resolveStalledPage3 as (() => void) | undefined)?.();
    await Promise.resolve();
    await Promise.resolve();
    flush();
    stallPage3 = false;
    button("Retry comments")!.click();
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(10_000);
      flush();
    }
    await vi.waitFor(() => expect(replyInput()?.readOnly).toBe(false));
    expect(replyInput()!.value).toBe("Deep reply draft");
    replyInput()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(10_000);
      flush();
    }
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ kind: "comment", parentId: pages[3]!.id, body: "Deep reply draft" });
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(10_000);
      flush();
    }
    await vi.waitFor(() => expect(replyInput()).toBeNull());
    Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(b => b.textContent?.trim() === "Reply").at(-1)!.click();
    flush();
    expect(replyInput()?.value).toBe("");
    expect(writes).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});
