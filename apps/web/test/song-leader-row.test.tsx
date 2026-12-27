// A tied board can be accidentally re-sorted or replaced by a personal streak.
// A late read can belong to a different song, publication, community or viewer.
// A refresh must remove the entire shortcut without disturbing the discussion.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import type { ShellSongLeaderboard } from "../src/shell/interfaces.ts";

const id = (digit: string) => "0x" + digit.repeat(64);
const scope = {
  chainId: 6343, posts: "0x" + "1".repeat(40), communityId: id("2"), postId: id("3"),
  transactionHash: id("4"), viewerId: id("5"),
};
const song: PublicSongView = {
  manifest: { schema: "pirate.community-post/3", postId: scope.postId, authorId: id("6"),
    title: "Harbor Lights", language: "en", rating: "general" },
  transactionHash: scope.transactionHash, audioUrl: "/fixture.wav", postUrl: "/#song-" + scope.postId,
  practice: { chainId: scope.chainId, postsContract: scope.posts },
};
const viewer: CommunitySessionView = {
  authenticated: true, communityId: scope.communityId, authorId: scope.viewerId,
  csrf: "fixture", mossAddress: "fixture", creator: null, pendingConnection: null,
  publicResults: "off", publisher: false,
};
const first = { rank: 1, current: 41, handle: "deckhand.pirate" };
const ready = {
  scope, verified: true, fresh: true,
  board: { kind: "ready", rows: [first, { ...first, handle: "anchor.pirate" }] },
} as const;
type Snapshot = ReturnType<ShellSongLeaderboard["read"]>;

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mount() {
  const [snapshot, update] = createSignal<Snapshot>(ready);
  const [session, changeViewer] = createSignal<CommunitySessionView | null>(viewer);
  const read = vi.fn<ShellSongLeaderboard["read"]>(() => snapshot());
  const open = vi.fn<ShellSongLeaderboard["open"]>();
  const navigate = vi.fn();
  const back = vi.fn();
  vi.stubGlobal("fetch", async () => Response.json({
    communityId: scope.communityId, postId: scope.postId, viewer: { authorId: scope.viewerId, access: "verified" },
    score: 0, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
  }));
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + scope.postId} name="Community" communityId={scope.communityId}
      feed={{ schema: "pirate.community-feed/1", communityId: scope.communityId, posts: [song] }}
      settling={false} busy={false} error={false} study={false} karaoke={false}
      publisher={false} canSignIn rewards={false} offers={null} session={session()}
      integrations={{ version: 1, songLeaderboard: { read, open } }}
      context={() => { throw new Error("unexpected feature"); }}
      onBack={back} onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()}
      onNavigate={navigate} onLearningLink={vi.fn()} />
  ), host);
  const row = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Leaderboard"]');
  await vi.waitFor(() => expect(row()).toBeTruthy());
  return { host, row, update, read, open, navigate, back, changeViewer };
}

test("the first shared number one opens only this song's board and Back targets the original song", async () => {
  const { host, row, read, open, navigate, back } = await mount();
  expect(read).toHaveBeenCalledWith(scope);
  const button = row()!;
  expect(button.getAttribute("aria-label")).toBe("Leaderboard, number 1 is deckhand.pirate, 41 day streak");
  expect(button.textContent).not.toContain("anchor");
  expect(button.querySelector("button,a")).toBeNull();
  expect(host.querySelector("article")?.nextElementSibling).toBe(button);
  expect(button.nextElementSibling).toBe(host.querySelector('section[aria-label="Comments"]'));
  button.click();
  expect(open).toHaveBeenCalledOnce();
  const target = open.mock.calls[0]![0];
  expect(target.scope).toEqual(scope);
  expect(target.title).toBe("Harbor Lights");
  target.onBack();
  expect(navigate).toHaveBeenCalledWith("/#song-" + scope.postId);
  expect(back).not.toHaveBeenCalled();
});

test("a missing or untrusted leader leaves no placeholder above the same discussion", async () => {
  const { host, row, update, changeViewer } = await mount();
  const comments = host.querySelector('section[aria-label="Comments"]');
  expect(comments).toBeTruthy();
  const hidden: Snapshot[] = [
    undefined, { ...ready, fresh: false }, { ...ready, verified: false },
    { ...ready, board: { kind: "loading" } }, { ...ready, board: { kind: "unavailable" } },
    { ...ready, board: { kind: "signed-out" } },
    { ...ready, board: { kind: "ready", rows: [] } },
    ...[{ rank: 2 }, { current: -1 }, { handle: " " }, { handle: id("8") }].map(change =>
      ({ ...ready, board: { kind: "ready" as const, rows: [{ ...first, ...change }] } })),
    ...[{ communityId: id("7") }, { postId: id("8") }, { transactionHash: id("9") },
      { viewerId: id("a") }, { posts: "0x" + "b".repeat(40) }, { chainId: 1 }]
      .map(change => ({ ...ready, scope: { ...scope, ...change } })),
  ];
  for (const value of hidden) {
    update(ready);
    flush();
    expect(row()).toBeTruthy();
    update(value);
    flush();
    expect(row()).toBeNull();
    expect(host.querySelector("article")?.nextElementSibling).toBe(comments);
  }
  update({ ...ready, board: { kind: "ready", rows: [{ ...first, current: 0 }] } });
  flush();
  expect(row()?.getAttribute("aria-label")).toContain("0 day streak");
  changeViewer(null);
  flush();
  expect(row()).toBeNull();
});
