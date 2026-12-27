// A tied board can be accidentally re-sorted or replaced by a personal streak.
// A late read can belong to a different song, publication, community or viewer.
// A refresh must remove the entire shortcut without disturbing the discussion.
import { render } from "@solidjs/web";
import { createSignal, flush, onCleanup } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunityFeed, CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import type { ShellSongLeaderboard, SongLeaderboardSource } from "../src/shell/interfaces.ts";
import type { Leaderboard } from "../src/shell/leaderboard/projection.ts";
import { createSongLeaderboard } from "../src/live/song-leaderboard.tsx";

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
  history.replaceState(null, "", "/");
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

// Exercise the actual row, destination and discussion together. A read may
// ignore cancellation, and a history traversal need not change the URL.
async function mountBoard(initialSession = viewer) {
  const [session, changeSession] = createSignal<CommunitySessionView | null>(initialSession);
  const [selected, select] = createSignal<PublicSongView | undefined>();
  const [available, allow] = createSignal(true);
  const [expiry, expire] = createSignal(Date.now() + 60_000);
  const reads: { signal: AbortSignal; resolve: (board: Leaderboard) => void }[] = [];
  const source: SongLeaderboardSource = requested => available() ? {
    scope: requested, verified: true, expiresAt: expiry(),
    read: signal => new Promise<Leaderboard>(resolve => reads.push({ signal, resolve })),
  } : undefined;
  const board = {
    kind: "ready", rows: [{ ...first, current: 0 }, { ...first, handle: "anchor.pirate", current: 0 }],
    viewer: { rank: 9, handle: "crew.pirate", current: 0, best: 3, days: 5, week: Array(7).fill(false) },
  } as const;
  const feed = (): CommunityFeed => ({
    schema: "pirate.community-feed/1", communityId: scope.communityId, posts: selected() ? [selected()!] : [],
  });
  const hash = "#song-" + scope.postId;
  let depth = 3;
  history.replaceState({ extra: 7, pirateNav: { version: 1, origin: location.origin, index: depth, canBackInApp: true } }, "", hash);
  const writes: unknown[] = [];
  let verify!: (result: boolean) => void;
  const proof = vi.fn(() => new Promise<boolean>(resolve => { verify = resolve; }));
  const parent = { id: "parent", parentId: null, authorId: id("7"), handle: "listener", body: "First verse",
    score: 0, voteVersion: 0, viewerVote: null, moderation: null, createdAt: 1800000000000 };
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    if (options.method === "POST") {
      const command = JSON.parse(String(options.body));
      writes.push(command);
      return Response.json({ requestId: command.requestId, targetId: "reply" });
    }
    const comments = writes.length ? [parent, { ...parent, id: "reply", parentId: parent.id, body: "Second verse" }] : [parent];
    return Response.json({ communityId: scope.communityId, postId: scope.postId,
      viewer: session() && { authorId: scope.viewerId, access: "verified" }, score: 0,
      viewerVote: null, voteVersion: 0, comments, commentCount: comments.length, nextCursor: null });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const signIn = vi.fn();
  dispose = render(() => {
    const owner = createSongLeaderboard(source, () => ({
      fragment: hash, communityId: scope.communityId, feed: feed(), session: session(), pending: false,
      sessionGeneration: 1, unavailable: false,
    }), { depth: () => depth, setDepth: value => { depth = value; }, signIn });
    window.addEventListener("popstate", owner.syncLocation);
    onCleanup(() => window.removeEventListener("popstate", owner.syncLocation));
    return <owner.Surfaces>
      <CommunityPages view="song" hash={hash} name="Community" communityId={scope.communityId}
        feed={feed()} settling={false} busy={false} error={false} study={false} karaoke={false}
        publisher={false} canSignIn rewards={false} offers={null} session={session()}
        integrations={{ version: 1, songLeaderboard: owner.navigation, verifySongEngagement: proof }}
        context={() => { throw new Error("unexpected feature"); }}
        onBack={vi.fn()} onSignIn={signIn} onSignOut={vi.fn()} onRefresh={vi.fn()}
        onNavigate={vi.fn()} onLearningLink={vi.fn()} />
    </owner.Surfaces>;
  }, host);
  flush();
  expect(reads).toHaveLength(0);
  select(song);
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  const row = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Leaderboard"]');
  const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');
  const back = () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!;
  const show = async () => {
    reads.at(-1)!.resolve(board);
    await vi.waitFor(() => expect(row()?.getAttribute("aria-label")).toContain("deckhand.pirate, 0 day streak"));
  };
  return { reads, show, select, allow, expire, changeSession, board, row, dialog, back, host,
    depth: () => depth, signIn, proof, finish: () => verify(true), writes };
}

test.each(["button", "browser"])("board %s Back keeps both drafts and the pending command", async method => {
  const page = await mountBoard();
  await page.show();
  const input = () => page.host.querySelector<HTMLInputElement>('input[aria-label^="Add a "]')!;
  const fill = (text: string) => {
    input().value = text;
    input().dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  await vi.waitFor(() => expect(input()?.readOnly).toBe(false));
  fill("Root draft");
  [...page.host.querySelectorAll("button")].find(button => button.textContent.trim() === "Reply")!.click();
  await vi.waitFor(() => expect(input().getAttribute("aria-label")).toBe("Add a reply"));
  fill("Second verse");
  const form = input().form!;
  const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  submit();
  submit();
  flush();
  await vi.waitFor(() => expect(page.proof).toHaveBeenCalledOnce());
  const original = location.href;
  const row = page.row()!;
  row.focus();
  vi.stubGlobal("scrollY", 321);
  const scroll = vi.fn();
  vi.stubGlobal("scrollTo", scroll);
  row.click();
  row.click();
  flush();
  expect(location.href).toBe(original);
  expect(history.state).toMatchObject({ extra: 7, pirateNav: { index: 4 } });
  expect(JSON.stringify(history.state)).not.toContain(scope.viewerId);
  expect(page.depth()).toBe(4);
  expect(page.reads).toHaveLength(1);
  expect(page.dialog()?.textContent).toContain(song.manifest.title);
  expect(page.dialog()?.querySelector('[aria-label="Your rank 9"]')).toBeTruthy();
  expect([...page.dialog()!.querySelectorAll("ol bdi")].map(node => node.textContent)).toEqual(["deckhand.pirate", "anchor.pirate"]);
  expect(form.closest("[inert]") || form.closest<HTMLElement>(".contents")?.inert).toBeTruthy();
  vi.stubGlobal("scrollY", 0);
  if (method === "button") {
    const back = page.back();
    back.click();
    back.click();
  } else history.back();
  await vi.waitFor(() => expect(page.dialog()).toBeNull());
  expect(page.depth()).toBe(3);
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
  expect(scroll).toHaveBeenCalledWith(0, 321);
  expect(input().form).toBe(form);
  expect(input().value).toBe("Second verse");
  submit();
  expect(page.writes).toEqual([]);
  page.finish();
  await vi.waitFor(() => expect(input()?.value).toBe("Root draft"));
  expect(page.proof).toHaveBeenCalledOnce();
  expect(page.writes).toEqual([expect.objectContaining({ kind: "comment", body: "Second verse", parentId: "parent" })]);
  await vi.waitFor(() => expect(page.host.textContent).toContain("Second verse"));
  history.forward();
  await vi.waitFor(() => expect(page.depth()).toBe(4));
  expect(page.dialog()).toBeNull();
  expect(page.reads).toHaveLength(1);
});

test("late reads cannot survive session rotation, publication change or leave and return", async () => {
  const page = await mountBoard();
  page.changeSession({ ...viewer, csrf: "rotated" });
  flush();
  page.select({ ...song, transactionHash: id("9") });
  flush();
  page.select(undefined);
  flush();
  page.select(song);
  flush();
  expect(page.reads).toHaveLength(4);
  for (const read of page.reads.slice(0, 3)) {
    expect(read.signal.aborted).toBe(true);
    read.resolve(page.board);
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  flush();
  expect(page.row()).toBeNull();
  await page.show();
  page.row()!.click();
  flush();
  page.allow(false);
  flush();
  expect(page.row()).toBeNull();
  expect(page.dialog()?.textContent).toContain("Leaderboard unavailable");
  page.allow(true);
  flush();
  expect(page.dialog()?.textContent).not.toContain("deckhand");
  page.reads.at(-1)!.resolve({ kind: "unavailable" });
  await vi.waitFor(() => expect(page.dialog()?.textContent).toContain("Try again"));
  [...page.dialog()!.querySelectorAll("button")].find(button => button.textContent.trim() === "Try again")!.click();
  flush();
  expect(page.reads).toHaveLength(6);
  await page.show();
  expect(page.dialog()?.textContent).toContain("deckhand");
  page.expire(Date.now() - 1);
  flush();
  expect(page.row()).toBeNull();
  expect(page.dialog()?.textContent).not.toContain("deckhand");
  page.changeSession(null);
  flush();
  expect(page.dialog()?.textContent).toContain("Sign in to see the leaderboard");
  history.replaceState({ extra: 8 }, "", location.href);
  [...page.dialog()!.querySelectorAll("button")].find(button => button.textContent.trim() === "Sign in")!.click();
  await vi.waitFor(() => expect(page.signIn).toHaveBeenCalledOnce());
  expect(page.dialog()).toBeNull();
  expect(history.state).toEqual({ extra: 8 });
});

test.each(["deadline", "retry"])("a retained expired session reaches sign-in on %s", async path => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 27, 12), toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const expiresAt = Date.now() + 10_000;
    const page = await mountBoard({ ...viewer, expiresAt });
    await page.show();
    page.row()!.click();
    flush();
    expect(page.dialog()?.textContent).toContain("deckhand");
    const action = (label: string) =>
      [...page.dialog()!.querySelectorAll("button")].find(button => button.textContent.trim() === label);
    if (path === "retry") {
      page.allow(false);
      flush();
      expect(action("Try again")).toBeTruthy();
    }
    await vi.advanceTimersByTimeAsync(expiresAt - Date.now());
    flush();
    if (path === "retry") {
      action("Try again")?.click();
      flush();
    }
    expect(page.row()).toBeNull();
    expect(page.dialog()?.textContent).not.toContain("deckhand");
    expect(page.dialog()?.querySelector('[aria-label="Your rank 9"]')).toBeNull();
    expect(action("Try again")).toBeUndefined();
    expect(page.reads).toHaveLength(1);
    expect(page.reads[0]!.signal.aborted).toBe(true);
    vi.useRealTimers();
    action("Sign in")!.click();
    await vi.waitFor(() => expect(page.signIn).toHaveBeenCalledOnce());
    expect(page.dialog()).toBeNull();
    expect(page.depth()).toBe(3);
    expect(location.hash).toBe("#song-" + scope.postId);
  } finally {
    vi.useRealTimers();
  }
});

test("a board cannot consume a new route or redirect it to the old song", async () => {
  const page = await mountBoard();
  await page.show();
  page.row()!.click();
  flush();
  const back = page.back();
  const other = "#song-" + id("8");
  history.pushState({ extra: 9 }, "", other);
  // The address can change before the shell receives popstate.
  back.click();
  window.dispatchEvent(new PopStateEvent("popstate"));
  flush();
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(location.hash).toBe(other);
  expect(history.state).toEqual({ extra: 9 });
  expect(page.dialog()).toBeNull();
  expect(page.row()).toBeNull();
  expect(page.reads).toHaveLength(1);
  expect(page.reads[0]!.signal.aborted).toBe(true);
});
