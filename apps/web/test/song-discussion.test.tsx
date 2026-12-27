// Exercise the lazy route with a held verification response. Cancellation, a
// changed viewer, a missing post, or an unchanged permission must never write.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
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
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const invalidated = ["logout", "different viewer", "new session", "different community", "different post", "gone"];
test.each(["cancel", ...invalidated, "unverified", "verified"])(
  "a pending vote after verification: %s", async outcome => {
    const [viewer, setViewer] = createSignal<CommunitySessionView | null>({ authorId, csrf: "fixture" } as CommunitySessionView);
    const [community, changeCommunity] = createSignal(communityId);
    const [visible, show] = createSignal(true);
    const [selected, select] = createSignal(postId);
    let release!: (verified: boolean) => void;
    const held = new Promise<boolean>(resolve => { release = resolve; });
    const verify = vi.fn((_scope: { signal: AbortSignal }) => held);
    const writes: unknown[] = [];
    let access = "verify", reads = 0;
    vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
      if (options.method === "POST") {
        const command = JSON.parse(String(options.body));
        writes.push(command);
        return Response.json({ requestId: command.requestId, targetId: postId });
      }
      reads++;
      return Response.json({ communityId, postId, viewer: { authorId, access }, score: 0,
        viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null });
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
    release(outcome !== "cancel");
    await new Promise(resolve => setTimeout(resolve, 0));
    flush();
    if (outcome === "verified") {
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(writes).toEqual([{ kind: "vote", vote: "up", commentId: null, version: 0,
        communityId, authorId, requestId: expect.any(String) }]);
    } else expect(writes).toEqual([]);
  },
);

// A lost response can leave a committed comment behind. Cancellation or
// re-verification must not send anything until the user retries the same command.
test.each([false, true])("verify after a lost comment response before retrying the original request, refused retry: %s", async refused => {
  const viewer = { authorId, csrf: "fixture" } as CommunitySessionView;
  const writes: string[] = [];
  let access = "verified";
  const verify = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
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
  const action = (text: string) => [...host.querySelectorAll("button")].find(button => button.textContent.trim() === text);
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  input()!.value = "  One comment  ";
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  host.querySelector<HTMLButtonElement>('button[aria-label="Send comment"]')!.click();
  await vi.waitFor(() => expect(action("Verify")?.disabled).toBe(false));
  action("Verify")!.click();
  await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(action("Verify")?.disabled).toBe(false));
  expect(action("Retry change")).toBeUndefined();
  access = "verified";
  action("Verify")!.click();
  await vi.waitFor(() => expect(action("Retry change")?.disabled).toBe(false));
  expect(verify).toHaveBeenCalledTimes(2);
  expect(input()?.value).toBe("  One comment  ");
  expect(input()?.readOnly).toBe(true);
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!)).toEqual({ kind: "comment", parentId: null, body: "One comment",
    communityId, authorId, requestId: expect.any(String) });
  action("Retry change")!.click();
  if (refused) {
    await vi.waitFor(() => expect(action("Verify")?.disabled).toBe(false));
    expect(writes).toEqual([writes[0], writes[0]]);
    access = "verified";
    action("Verify")!.click();
    await vi.waitFor(() => expect(action("Retry change")?.disabled).toBe(false));
    expect(input()?.readOnly).toBe(true);
    expect(input()?.value).toBe("  One comment  ");
    expect(writes).toHaveLength(2);
    action("Retry change")!.click();
  }
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  expect(writes).toEqual(refused ? [writes[0], writes[0], writes[0]] : [writes[0], writes[0]]);
});

// Returning to a reply can require a new proof after its parent has gone.
// Switching viewers must hide both drafts, and verification must never post.
test("a missing parent keeps the same viewer’s unsent reply through verification", async () => {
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
  await vi.waitFor(() => expect(action("Join to comment")?.disabled).toBe(false));
  action("Join to comment")!.click();
  await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(input("reply")?.value).toBe("Keep this reply"));
  expect(host.textContent).toContain("You can copy your reply.");
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Send reply"]')?.disabled).toBe(true);
  action("Cancel")!.click();
  await vi.waitFor(() => expect(input("comment")?.value).toBe("Root draft"));
  expect(writes).toEqual([]);
});
