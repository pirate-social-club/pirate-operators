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
test("verify after a lost comment response before retrying the original request", async () => {
  const viewer = { authorId, csrf: "fixture" } as CommunitySessionView;
  const writes: string[] = [];
  let access = "verified";
  const verify = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    if (options.method === "POST") {
      writes.push(String(options.body));
      if (writes.length === 1) {
        access = "verify";
        throw new Error("Lost response");
      }
      return Response.json({ requestId: JSON.parse(writes[0]!).requestId, targetId: "saved" });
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
  await vi.waitFor(() => expect(input()?.value).toBe(""));
  expect(writes).toEqual([writes[0], writes[0]]);
});
