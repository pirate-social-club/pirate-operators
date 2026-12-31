// Songs behind the newest ones, through the real app entry with only HTTP and
// browser APIs stubbed. Sign-in uses a simulated SDK. Ways this can fail:
//  1. Scrolling to the end of the community page or Your Songs loads nothing.
//  2. A page is read before anybody is near the end.
//  3. A song comes twice, or one falls out when a new song moves the feed on.
//  4. A failed page is asked for again and again, or never again.
//  5. A new button appears.
//  6. A song withdrawn by the operator stays in the list, because the feed
//     never named it.
//  7. The names of the authors go away when there are many of them, are asked
//     for again with every page, or are lost for good after one failure.
//  8. The video picker or the author's page stops at the first page.
//  9. The community page stops at the first page of videos, puts one of a later
//     page below older songs, moves it when those songs come, or the Songs tab
//     reads videos that it does not show.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import type { CommunityFeed } from "../src/api-contract.ts";
import { captureCommunityOwner, type CommunityHostContext } from "../src/media/community-contracts.ts";
import { createCommunityVideoPorts } from "../src/media/community-video-ports.ts";
import { SongPicker } from "../src/media/reference/src/features/posts/post-composer/song-picker.tsx";
import { ProfileActivity } from "../src/shell/reference/profile-activity.tsx";

const connect = vi.hoisted(() => vi.fn());
vi.mock("@megaeth-labs/wallet-sdk", () => ({ mega: {
  initialise: async () => {},
  status: async () => ({ status: "disconnected" }),
  connect,
  signMessage: async () => ({ status: "success", signature: "simulated" }),
} }));

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const id = "0x" + "1".repeat(64), author = "0x" + "3".repeat(64);
const postId = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const singer = (n: number) => "0x" + (0xa000 + n).toString(16).padStart(64, "0");
const revisedSongs = new Map<number, string>();
const song = (n: number) => ({
  manifest: { schema: "pirate.community-post/3", postId: postId(n), authorId: manyAuthors ? singer(n) : author, title: `Song number ${n}.${revisedSongs.has(n) ? " Revised" : ""}`, language: "en", rating: "general",
    ...(clips.length ? { publishedAt: n * 1000 } : {}) },
  audioUrl: `/api/public/posts/${postId(n)}/audio`, postUrl: `/#song-${postId(n)}`, transactionHash: revisedSongs.get(n) ?? id,
});
const noStudy = { chainId: 6343, postsContract: "0x" + "2".repeat(40), study: false } as const;
const profile = (authorId: string) => ({ schema: "pirate.community-profile/1", communityId: id, authorId, revision: 1,
  displayName: `Singer ${Number(BigInt(authorId)) - 0xa000}.`, bio: null, avatarRef: null, coverRef: null });
/** All songs, newest first. The feed lists the first four, a page has three. */
let first: number, size: number, manyAuthors: boolean, asked: string[][], refuseAuthor: string | undefined;
let all: number[], pages: string[], failing: boolean, signedIn: boolean, operator: boolean;
let withdrawVideos: number | "fail", withdrawReads: number;
/** Videos by the time of the songs around them, newest first, two on a page. */
let clips: number[], clipPages: string[], refuseClips: string | undefined;
let broadcast: boolean, videoHome: boolean, studyEnabled: boolean, studyDisabled: boolean, lookedUpSongs: string[];
let clipSongPostId: ((at: number) => string | undefined) | undefined;
const clipId = (at: number) => `00000000-0000-4000-8000-${String(at * 10).padStart(12, "0")}`;
let dispose: (() => void) | undefined, host: HTMLElement;
const ends = new Set<{ node: Element; tell: (near: boolean) => void }>();

class Watcher {
  mine = new Set<{ node: Element; tell: (near: boolean) => void }>();
  private readonly told: IntersectionObserverCallback;
  constructor(told: IntersectionObserverCallback) { this.told = told; }
  observe(node: Element) {
    const end = { node, tell: (near: boolean) =>
      this.told([{ isIntersecting: near, target: node } as IntersectionObserverEntry], this as unknown as IntersectionObserver) };
    this.mine.add(end);
    if (node.hasAttribute("data-list-end")) ends.add(end);
  }
  unobserve() {}
  disconnect() { for (const end of this.mine) ends.delete(end); }
  takeRecords() { return []; }
}
const scroll = (near: boolean) => { for (const end of [...ends]) end.tell(near); };

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const feed = { communityId: id, name: "Harbor Collective", posts: all.slice(0, first).map(song),
    livePosts: broadcast ? [{
      schema: "pirate.community-live-post/1", postId: postId(50), authorId: author,
      slug: "harbor-set-aaaa", title: "Harbor set", state: "live", postUrl: "/posts/harbor-set-aaaa/",
      startedAtMs: Date.now() - 1000, replayUntilMs: Date.now() + 86400000,
    }] : [],
    ...(all.length > first ? { older: postId(all[first - 1]!) } : {}) };
  const withdrawn = /^\/api\/operator\/songs\/(0x[0-9a-f]{64})\/withdraw$/.exec(url.pathname);
  if (withdrawn) {
    if ((init?.method ?? "GET") === "GET") {
      withdrawReads++;
      return withdrawVideos === "fail"
        ? Response.json({ error: "fresh_community_authority_required" }, { status: 503 })
        : Response.json({ videos: withdrawVideos });
    }
    all = all.filter((n) => postId(n) !== withdrawn[1]);
    return Response.json({});
  }
  if (url.pathname.startsWith("/api/public/live/"))
    return Response.json({ error: "live_broadcast_not_found" }, { status: 404 });
  const oneSong = /^\/api\/public\/posts\/(0x[0-9a-f]{64})$/.exec(url.pathname);
  if (oneSong) {
    lookedUpSongs.push(oneSong[1]!);
    const found = all.find((n) => postId(n) === oneSong[1]);
    return found !== undefined
      ? Response.json({ ...song(found), ...(studyDisabled ? { practice: noStudy } : {}) })
      : Response.json({ error: "public_song_not_found" }, { status: 404 });
  }
  if (url.pathname === "/api/public/authors") {
    const ids = url.searchParams.get("ids")!.split(",");
    asked.push(ids);
    if (ids.length > 32) return Response.json({ error: "invalid_profile_authors" }, { status: 400 });
    if (refuseAuthor && ids.includes(refuseAuthor)) {
      refuseAuthor = undefined;
      return Response.json({ error: "internal_error" }, { status: 500 });
    }
    return Response.json({ schema: "pirate.community-profile-list/1", communityId: id, profiles: ids.map(profile) });
  }
  switch (url.pathname) {
    case "/api/session":
      return signedIn ? Response.json({ authenticated: true, authorId: author, mossAddress: "0x" + "4".repeat(40), csrf: "c",
        creator: null, pendingConnection: null, publicResults: "on", publisher: false, operator }) : Response.json({ error: "session_required" }, { status: 401 });
    case "/.well-known/pirate-client.json":
      return Response.json({ schema: "pirate.community-client-config/1", communityId: id, canonicalOrigin: location.origin,
        apiBase: "/api", protocolVersions: [5], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
        ...(videoHome ? { publicVideo: true } : {}) });
    case "/api/public/community": return Response.json(feed);
    case "/api/feed": return Response.json({ schema: "pirate.community-feed/1", ...feed });
    case "/api/capabilities":
      return Response.json({ schema: "pirate.community-capabilities/1", signIn: true, ...(clips.length ? { publicVideo: true } : {}), ...(studyEnabled ? { study: true } : {}), learningServiceMode: "internal", policyVersion: "x" });
    case "/api/media/feed": {
      const cursor = url.searchParams.get("cursor") ?? "0", from = Number(cursor);
      clipPages.push(cursor);
      if (cursor === refuseClips) {
        refuseClips = undefined;
        return Response.json({ error: "media_service_unavailable" }, { status: 503 });
      }
      return Response.json({ version: MEDIA_VERSION, items: clips.slice(from, from + 2).map((at) => ({
        id: clipId(at), authorId: author, songKey: id, songRevision: 1, title: `Clip at ${at}`, durationMs: 4000,
        ...(clipSongPostId?.(at) ? { songPostId: clipSongPostId(at) } : {}),
        readyAt: at * 1_000_000, playbackUrl: `/api/media/${clipId(at)}/playback` })),
        cursor: from + 2 < clips.length ? String(from + 2) : null });
    }
    case "/api/public/songs": {
      const after = url.searchParams.get("after")!;
      pages.push(after);
      if (failing) return Response.json({ error: "posts_not_confirmed" }, { status: 503 });
      const from = all.findIndex((n) => postId(n) === after) + 1, page = all.slice(from, from + size);
      return Response.json({ schema: "pirate.community-songs/1", communityId: id, posts: page.map(song),
        next: from + size < all.length ? postId(page.at(-1)!) : null });
    }
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}
async function open(url: string) {
  history.replaceState(null, "", url);
  host = document.body.appendChild(document.createElement("div"));
  host.id = "app";
  vi.resetModules();
  dispose = (await import("../src/live/entry.tsx")).disposeApplication;
}
const shown = () => [...new Set([...host.textContent!.matchAll(/Song number (\d+)\./g)].map((match) => Number(match[1])))];
const listed = () => [...host.textContent!.matchAll(/Song number (\d+)\./g)].map((match) => Number(match[1]));
const soon = (check: () => void) => vi.waitFor(check, { timeout: 30_000, interval: 50 });
const quiet = () => new Promise((done) => setTimeout(done, 300));

// A replacement list waits for the previous fetch to settle after cancellation.
function cancelledFetch(signal?: AbortSignal | null) {
  return new Promise<never>((_, reject) => {
    if (!signal) throw new Error("Expected a cancellable video request");
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

beforeEach(() => {
  connect.mockReset().mockResolvedValue({ status: "connected", address: "0x" + "4".repeat(40) });
  // jsdom has no scrollTo. A shared link scrolls to its opening video.
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === "object" ? options.top ?? 0 : 0;
  } as typeof HTMLElement.prototype.scrollTo;
  all = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
  revisedSongs.clear();
  first = 4;
  size = 3;
  manyAuthors = false;
  asked = [];
  refuseAuthor = undefined;
  pages = [];
  clips = [];
  clipPages = [];
  refuseClips = undefined;
  broadcast = videoHome = false;
  studyEnabled = studyDisabled = false;
  lookedUpSongs = [];
  clipSongPostId = undefined;
  failing = signedIn = operator = false;
  withdrawVideos = 0;
  withdrawReads = 0;
  vi.stubGlobal("fetch", answer);
  vi.stubGlobal("IntersectionObserver", Watcher);
  localStorage.clear();
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  ends.clear();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

test("the community page goes on when somebody scrolls to its end", async () => {
  await open("/#/community");
  await soon(() => expect(shown()).toEqual([10, 9, 8, 7]));
  const buttons = () => new Set([...host.querySelectorAll("button")].map((button) => button.textContent!.trim()));
  const before = buttons();
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  await quiet();
  expect(pages).toEqual([]);
  scroll(true);
  await soon(() => expect(shown()).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]));
  expect(pages).toEqual([postId(7), postId(4)]);
  expect(listed()).toHaveLength(10);
  await soon(() => expect(ends.size).toBe(0));
  expect(buttons()).toEqual(before);
});

/** Songs and videos by their time, as the page lists them. */
const posts = () => [...host.querySelectorAll("[data-community-post]")].map((post) => {
  const key = post.getAttribute("data-community-post")!;
  return key.startsWith("0x") ? Number(BigInt(key)) : Number(key.slice(-12)) / 10;
});
const tab = (name: string) =>
  [...host.querySelectorAll("button")].find((button) => button.textContent!.trim() === name)!;

test("the community page goes on with its videos, each between the songs of its time", async () => {
  clips = [10.5, 9.5, 8.5, 7.5, 6.5, 5.5, 4.5, 3.5, 2.5, 1.5, 0.5, 0.4, 0.3, 0.2, 0.1];
  await open("/#/community");
  await soon(() => expect(posts()).toEqual([10.5, 10, 9.5, 9, 8.5, 8, 7.5, 7]));
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  await quiet();
  expect(clipPages).toEqual(["0", "2", "4"]);
  const standing = host.querySelector(`[data-community-post="${clipId(7.5)}"]`);
  // One page of videos fails on the way. It is asked for again.
  refuseClips = "8";
  scroll(true);
  await soon(() => expect(posts()).toEqual([...clips, ...all].sort((a, b) => b - a)));
  await soon(() => expect(ends.size).toBe(0));
  expect(clipPages.filter((cursor) => cursor === "8")).toHaveLength(2);
  expect(host.querySelector(`[data-community-post="${clipId(7.5)}"]`)).toBe(standing);
});

test("the Songs tab reads no videos", async () => {
  all = [2, 1];
  clips = [1.5, 0.9, 0.8, 0.7, 0.6, 0.5];
  await open("/#/community");
  await soon(() => expect(posts()).toEqual([2, 1.5, 1, 0.9]));
  tab("Songs").click();
  await soon(() => expect(posts()).toEqual([2, 1]));
  scroll(true);
  await quiet();
  expect(clipPages).toEqual(["0"]);
  tab("Feed").click();
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  scroll(true);
  await soon(() => expect(posts()).toEqual([2, 1.5, 1, 0.9, 0.8, 0.7, 0.6, 0.5]));
});

test("Your Songs goes on in the same way", async () => {
  signedIn = true;
  await open("/#/songs");
  await soon(() => expect(shown()).toHaveLength(4));
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  scroll(true);
  await soon(() => expect([...shown()].sort((a, b) => b - a)).toEqual(all));
});

test("150 authors keep their names over several pages, and each is asked for once", async () => {
  all = Array.from({ length: 150 }, (_, index) => 150 - index);
  first = 100;
  size = 20;
  manyAuthors = true;
  refuseAuthor = singer(45);
  const named = () => new Set([...host.textContent!.matchAll(/Singer (\d+)\./g)].map((match) => Number(match[1])));
  await open("/#/community");
  await soon(() => expect(named().size).toBe(100));
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  // One page, whose names cannot be read. The names above it stay.
  scroll(true);
  scroll(false);
  await soon(() => expect(shown()).toHaveLength(120));
  await soon(() => expect(refuseAuthor).toBeUndefined());
  await quiet();
  expect(named().size).toBeGreaterThanOrEqual(100);
  scroll(true);
  await soon(() => expect(shown()).toHaveLength(150));
  await soon(() => expect([...named()].sort((a, b) => b - a)).toEqual(all));
  expect(asked.every((ids) => ids.length <= 32)).toBe(true);
  const times = new Map<string, number>();
  for (const one of asked.flat()) times.set(one, (times.get(one) ?? 0) + 1);
  // Only the ones that failed were asked for a second time.
  expect([...times].filter(([, count]) => count > 1).map(([one]) => one).sort())
    .toEqual(asked.find((ids) => ids.includes(singer(45)))!.slice().sort());
});

test("a failed page is tried again for somebody who waits at the end", async () => {
  await open("/#/community");
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  const real = setTimeout;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // The page's own work goes on in real time, only its waiting does not.
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    // Two frames are drawn between one page and the next.
    await new Promise((done) => real(done, 40));
  };
  try {
    failing = true;
    scroll(true);
    await pass(10_000);
    expect(pages).toHaveLength(1);
    failing = false;
    await pass(5_000);
    expect(pages.length).toBeGreaterThan(1);
    for (let n = 0; n < 200 && shown().length < 10; n++) await pass(20);
    expect(shown()).toEqual(all);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed page waits until somebody scrolls to the end again", async () => {
  await open("/#/community");
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  failing = true;
  scroll(true);
  await soon(() => expect(pages.length).toBeGreaterThan(0));
  await quiet();
  const asked = pages.length;
  await quiet();
  expect(pages).toHaveLength(asked);
  expect(shown()).toEqual([10, 9, 8, 7]);
  failing = false;
  scroll(false);
  scroll(true);
  await soon(() => expect(shown()).toEqual(all));
});

test("a new song moves the feed on and no older one falls out", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(shown()).toEqual(all));
    all = [12, 11, ...all];
    for (let n = 0; n < 40 && shown().length < 12; n++) {
      await vi.advanceTimersByTimeAsync(5_000);
      await quiet();
    }
    expect(listed()).toEqual(all);
  } finally {
    vi.useRealTimers();
  }
});

// Only the server's answers change when another browser withdraws a song.
const poll = () => vi.advanceTimersByTimeAsync(16_000);
// Keep pending frames on this clock. jsdom shares one interval across tests.
const pollClock = () => vi.useFakeTimers({
  toFake: ["setInterval", "clearInterval", "Date", "performance", "requestAnimationFrame", "cancelAnimationFrame"],
});

// Capture the original HTTP answer, even if the fixture changes before delivery.
function holdNext(path: string, substitute?: Response) {
  let release!: () => void, waiting = false, polls = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const reply = answer(input, init);
    if (url.pathname === "/api/feed") polls++;
    if (url.pathname === path && !waiting) {
      waiting = true;
      await held;
      if (substitute) return substitute;
    }
    return reply;
  });
  return { release, polls: () => polls };
}

// A lookup has no position. The last page cannot tell a new post above
// yesterday's head from one withdrawn before the first scroll.
test.each(["immediate", "delayed"])("a new link survives the last page with an older head (%s)", async timing => {
  pollClock();
  try {
    studyEnabled = true;
    await open("/#/community");
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
    all.unshift(11);
    const link = timing === "delayed" ? holdNext(`/api/public/posts/${postId(11)}`) : undefined;
    location.hash = `#song-${postId(11)}`;
    await soon(() => expect(lookedUpSongs).toEqual([postId(11)]));
    if (!link) await soon(() => expect(shown()).toEqual([11]));
    location.hash = "#/community";
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    const before = songTitle(11);
    if (!link) expect(before).toBeTruthy();
    scroll(true);
    await soon(() => expect(ends.size).toBe(0));
    expect(pages).toEqual([postId(7), postId(4)]);
    link?.release();
    await soon(() => expect(listed()).toEqual([...all.slice(1), 11]));
    if (before) expect(songTitle(11)).toBe(before);
    const title = songTitle(11)!;
    await poll();
    await soon(() => expect(listed()).toEqual(all));
    expect(songTitle(11)).toBe(title);
    expect(lookedUpSongs).toEqual([postId(11), postId(11), postId(7)]);
    expect(pages).toEqual([postId(7), postId(4), postId(8)]);
    location.hash = title.hash;
    await soon(() => expect(shown()).toEqual([11]));
    await soon(() => expect([...host.querySelectorAll("a")].some(a => a.textContent?.trim() === "Study")).toBe(true));
  } finally {
    vi.useRealTimers();
  }
});

test("a failed recheck after a moved head leaves an older valid answer usable", async () => {
  pollClock();
  try {
    const link = holdNext(`/api/public/posts/${postId(1)}`);
    await open(`/#song-${postId(1)}`);
    await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
    all.unshift(11);
    const gateway = holdNext(`/api/public/posts/${postId(1)}`, new Response(null, { status: 503 }));
    gateway.release();
    await poll();
    await soon(() => expect(lookedUpSongs).toEqual([postId(1), postId(1)]));
    expect(listed()).toEqual([11, 10, 9, 8, 7]);
    link.release();
    await soon(() => expect(listed()).toEqual([11, 10, 9, 8, 7, 1]));
    expect(pages).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("a terminal refresh from an earlier feed cannot refuse the current visit", async () => {
  pollClock();
  try {
    size = 6;
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    const head = holdNext("/api/feed");
    await poll();
    expect(head.polls()).toBe(1);
    all.unshift(11);
    const link = holdNext(`/api/public/posts/${postId(11)}`);
    location.hash = `#song-${postId(11)}`;
    await soon(() => expect(lookedUpSongs).toEqual([postId(11)]));
    head.release();
    await soon(() => expect(pages).toEqual([postId(7), postId(7)]));
    await quiet();
    expect(host.textContent).not.toContain("This post is gone");
    link.release();
    await soon(() => expect(shown()).toEqual([11]));
    expect(lookedUpSongs).toEqual([postId(11)]);
  } finally {
    vi.useRealTimers();
  }
});

const songTitle = (n: number) => host.querySelector<HTMLAnchorElement>(
  `[data-community-post="${postId(n)}"] a[href="/#song-${postId(n)}"]`,
);

// A revision keeps the same ID but moves to the front. A shared ID
// therefore cannot tell us which neighbors the new head covered.
test("revising 7 and posting 11 keeps 8 focused behind the new head", async () => {
  pollClock();
  try {
    studyEnabled = true;
    await open("/#/community");
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
    const title = songTitle(8)!;
    title.focus();
    revisedSongs.set(7, postId(70));
    all = [11, 7, 10, 9, 8, 6, 5, 4, 3, 2, 1];
    const check = holdNext(`/api/public/posts/${postId(8)}`);
    await poll();
    await soon(() => expect(listed()).toEqual([11, 7, 10, 9, 8]));
    expect(songTitle(8)).toBe(title);
    expect(document.activeElement).toBe(title);
    expect(lookedUpSongs).toEqual([postId(8)]);
    check.release();
    await quiet();
    await poll();
    expect(lookedUpSongs).toEqual([postId(8), postId(8)]);
    expect(pages).toEqual([]);
    expect(listed()).toEqual([11, 7, 10, 9, 8]);
    expect(songTitle(8)).toBe(title);
    expect(document.activeElement).toBe(title);
    location.hash = title.hash;
    await soon(() => expect(shown()).toEqual([8]));
    await soon(() => expect([...host.querySelectorAll("a")].some(a => a.textContent?.trim() === "Study")).toBe(true));
  } finally {
    vi.useRealTimers();
  }
});

test.each(["posts", "posts and revisions"])("a withdrawal reaches the loaded tail during steady %s", async changes => {
  pollClock();
  try {
    studyEnabled = true;
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    await soon(() => expect(ends.size).toBe(0));
    expect(pages).toEqual([postId(7), postId(4)]);
    const title = songTitle(2)!;
    title.focus();
    all.pop();
    for (let n = 11; n <= 20; n++) {
      const from = pages.length, checks = lookedUpSongs.length;
      if (changes === "posts and revisions") {
        // Move a different retained position into each new head.
        const [revised] = all.splice(5, 1);
        revisedSongs.set(revised!, postId(100 + n));
        all.unshift(revised!);
      }
      all.unshift(n);
      await poll();
      await soon(() => expect(listed()[0]).toBe(n));
      expect(pages.length - from).toBeLessThanOrEqual(1);
      expect(lookedUpSongs.length - checks).toBeLessThanOrEqual(1);
      expect(listed().filter(id => id !== 1)).toEqual(all);
      expect(songTitle(2)).toBe(title);
      expect(document.activeElement).toBe(title);
    }
    expect(listed()).toEqual(all);
    expect(lookedUpSongs.filter(id => id === postId(1))).toEqual([postId(1)]);
    location.hash = title.hash;
    await soon(() => expect(shown()).toEqual([2]));
    await soon(() => expect([...host.querySelectorAll("a")].some(a => a.textContent?.trim() === "Study")).toBe(true));
  } finally {
    vi.useRealTimers();
  }
});

// Match the failed page and retry in the unchanged-cursor test below.
// The head still says [10, 9, 8, 7]. A revision published after that
// read produces exactly the same page as withdrawing 5 before it.
test.each(["revision", "withdrawal"])("5 leaves its page between reads by %s", async change => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    scroll(false);
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]));
    const title = songTitle(5)!;
    title.focus();
    if (change === "withdrawal") all = all.filter(n => n !== 5);
    failing = true;
    await poll();
    expect(pages).toEqual([postId(7), postId(7)]);
    expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]);
    failing = false;
    const head = holdNext("/api/feed");
    await poll();
    expect(head.polls()).toBe(1);
    if (change === "revision") {
      revisedSongs.set(5, postId(50));
      all = [5, ...all.filter(n => n !== 5)];
    }
    const check = holdNext(`/api/public/posts/${postId(5)}`);
    head.release();
    await soon(() => expect(pages).toEqual(Array(3).fill(postId(7))));
    await soon(() => expect(lookedUpSongs).toEqual([postId(5)]));
    expect(songTitle(5)).toBe(title);
    await soon(() => expect(document.activeElement).toBe(title));
    check.release();
    await quiet();
    vi.advanceTimersToNextFrame();
    expect(head.polls()).toBe(1);
    expect(lookedUpSongs).toEqual([postId(5)]);
    expect(listed().filter(n => n !== 5)).toEqual([10, 9, 8, 7, 6, 4, 3]);
    if (change === "revision") {
      // A changed transaction supplies a new card, still for the same link.
      const revised = songTitle(5)!;
      expect(revised.href).toBe(title.href);
      expect(revised.textContent).toContain("Revised");
      expect(document.activeElement).toBe(revised);
      await poll();
      await soon(() => expect(listed()[0]).toBe(5));
      expect(songTitle(5)).toBe(revised);
      await soon(() => expect(document.activeElement).toBe(revised));
      expect(lookedUpSongs.filter(id => id === postId(5))).toHaveLength(1);
    } else {
      expect(songTitle(5)).toBeNull();
    }
  } finally {
    vi.useRealTimers();
  }
});

test("a late head shares one check between a saved link and the open detail", async () => {
  pollClock();
  try {
    await open(`/#song-${postId(1)}`);
    await soon(() => expect(shown()).toEqual([1]));
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 1]));
    const head = holdNext("/api/feed");
    await poll();
    expect(head.polls()).toBe(1);
    location.hash = `#song-${postId(2)}`;
    await soon(() => expect(shown()).toEqual([2]));
    expect(lookedUpSongs).toEqual([postId(1), postId(2)]);
    all.pop();
    head.release();
    await soon(() => expect(lookedUpSongs).toEqual([postId(1), postId(2), postId(1)]));
    await quiet();
    expect(shown()).toEqual([2]);
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 2]));
    expect(pages).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("two omitted cards share one check per poll, even when the first check fails", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    scroll(false);
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]));
    expect(lookedUpSongs).toEqual([]);
    await poll();
    expect(lookedUpSongs).toEqual([]);
    const title = songTitle(4)!;
    title.focus();
    all = all.filter(n => n !== 6 && n !== 5);
    const gateway = holdNext(`/api/public/posts/${postId(6)}`, new Response(null, { status: 503 }));
    gateway.release();
    await poll();
    expect(lookedUpSongs).toEqual([postId(6)]);
    expect(listed().filter(n => n !== 5 && n !== 6)).toEqual(all.slice(0, 7));
    expect(songTitle(6)).toBeTruthy();
    expect(songTitle(5)).toBeTruthy();
    await poll();
    expect(lookedUpSongs).toEqual([postId(6), postId(5)]);
    expect(songTitle(5)).toBeNull();
    expect(songTitle(6)).toBeTruthy();
    await poll();
    expect(lookedUpSongs).toEqual([postId(6), postId(5), postId(6)]);
    expect(listed()).toEqual(all.slice(0, 7));
    expect(pages).toEqual(Array(5).fill(postId(7)));
    expect(songTitle(4)).toBe(title);
    await soon(() => expect(document.activeElement).toBe(title));
  } finally {
    vi.useRealTimers();
  }
});

test.each(["visible", "withdrawn", "filtered"])("restoring the boundary checks its displaced neighbor (%s)", async state => {
  pollClock();
  try {
    all = all.filter(n => n !== 4);
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    scroll(false);
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 3]));
    const title = songTitle(3)!;
    title.focus();
    all.splice(6, 0, 4);
    if (state === "withdrawn") all = all.filter(n => n !== 3);
    // A page can stop at 4 without displaying it.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      const reply = await answer(input, init);
      if (path === "/api/public/songs" && state === "filtered")
        return Response.json({
          schema: "pirate.community-songs/1", communityId: id, posts: [song(6), song(5)], next: postId(4),
        });
      if (path === `/api/public/posts/${postId(3)}`) return new Response(null, { status: 503 });
      return reply;
    });
    await poll();
    await soon(() => expect(pages).toEqual([postId(7), postId(7)]));
    await quiet();
    const visible = state === "filtered" ? [10, 9, 8, 7, 6, 5, 3] : [10, 9, 8, 7, 6, 5, 4, 3];
    expect(listed()).toEqual(visible);
    expect(songTitle(3)).toBe(title);
    expect(document.activeElement).toBe(title);
    expect(lookedUpSongs).toEqual([postId(3)]);
    const gateway = holdNext(`/api/public/posts/${postId(3)}`, new Response(null, { status: 404 }));
    gateway.release();
    await poll();
    await soon(() => expect(lookedUpSongs).toEqual([postId(3), postId(3)]));
    await quiet();
    expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4, 3]);
    expect(document.activeElement).toBe(title);
    await poll();
    await soon(() => expect(lookedUpSongs).toEqual(Array(3).fill(postId(3))));
    await soon(() => expect(listed()).toEqual(all.slice(0, -2)));
    expect(pages).toEqual(Array(4).fill(postId(7)));
    if (state !== "withdrawn") {
      expect(songTitle(3)).toBe(title);
      expect(document.activeElement).toBe(title);
    }
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    expect(pages.at(-1)).toBe(postId(4));
    if (state !== "withdrawn") expect(songTitle(3)).toBe(title);
  } finally {
    vi.useRealTimers();
  }
});

test("a new head keeps the displaced card focused until its own refusal", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
    const title = songTitle(7)!;
    title.focus();
    all.unshift(11);
    const link = holdNext(`/api/public/posts/${postId(7)}`);
    await poll();
    await soon(() => expect(listed()).toEqual([11, 10, 9, 8, 7]));
    expect(lookedUpSongs).toEqual([postId(7)]);
    expect(document.activeElement).toBe(title);
    link.release();
    await quiet();
    expect(songTitle(7)).toBe(title);
    expect(document.activeElement).toBe(title);
    all = all.filter(n => n !== 7);
    await poll();
    await soon(() => expect(listed()).toEqual([11, 10, 9, 8]));
    expect(lookedUpSongs).toEqual([postId(7), postId(7)]);
    expect(pages).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test.each(["before", "after"])("an unplaced withdrawal survives an answer released %s the last page", async timing => {
  const link = holdNext(`/api/public/posts/${postId(5)}`);
  await open(`/#song-${postId(5)}`);
  await soon(() => expect(lookedUpSongs).toEqual([postId(5)]));
  location.hash = "#/community";
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  all = all.filter(n => n !== 5);
  if (timing === "before") {
    scroll(true);
    scroll(false);
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 4, 3]));
    link.release();
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 4, 3, 5]));
  }
  scroll(true);
  await soon(() => expect(listed()).toEqual(all));
  expect(pages).toEqual([postId(7), postId(3)]);
  // One direct check covers what the old head cannot establish.
  await soon(() => expect(lookedUpSongs).toEqual([postId(5), postId(5)]));
  if (timing === "after") link.release();
  await quiet();
  expect(listed()).toEqual(all);
  all.splice(5, 0, 5);
  location.hash = `#song-${postId(5)}`;
  await soon(() => expect(shown()).toEqual([5]));
  expect(lookedUpSongs).toEqual([postId(5), postId(5), postId(5)]);
});

test("a partial scroll leaves a pending song beyond its continuation alone", async () => {
  const link = holdNext(`/api/public/posts/${postId(1)}`);
  await open(`/#song-${postId(1)}`);
  await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
  location.hash = "#/community";
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  scroll(true);
  scroll(false);
  await soon(() => expect(listed()).toEqual(all.slice(0, 7)));
  link.release();
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4, 1]));
  scroll(true);
  await soon(() => expect(listed()).toEqual(all));
  expect(pages).toEqual([postId(7), postId(4)]);
  expect(lookedUpSongs).toEqual([postId(1)]);
});

test.each(["head", "scroll", "refresh"])("a delayed complete feed keeps a newer link without asking twice (%s)", async source => {
  pollClock();
  try {
    all = source === "head" ? [10, 9, 8] : [10, 9, 8, 7, 6];
    await open("/#/community");
    await soon(() => expect(listed()).toEqual(all.slice(0, first)));
    let page: ReturnType<typeof holdNext> | undefined;
    if (source !== "head") {
      await soon(() => expect(ends.size).toBeGreaterThan(0));
      if (source === "refresh") {
        scroll(true);
        await soon(() => expect(listed()).toEqual(all));
      }
      page = holdNext("/api/public/songs");
      if (source === "refresh") await poll();
      else scroll(true);
      await soon(() => expect(pages).toEqual(source === "refresh" ? [postId(7), postId(7)] : [postId(7)]));
    }
    all = [10, 9, 8];
    revisedSongs.set(10, postId(50));
    const head = holdNext("/api/feed");
    await poll();
    expect(head.polls()).toBe(1);
    all.unshift(11);
    location.hash = `#song-${postId(11)}`;
    await soon(() => expect(shown()).toEqual([11]));
    expect(lookedUpSongs).toEqual([postId(11)]);

    // Deliver the terminal page first in the same turn so the complete
    // feed can overtake its continuation. The direct read has finished.
    page?.release();
    head.release();
    await quiet();
    expect(shown()).toEqual([11]);
    location.hash = "#/community";
    await soon(() => expect(songTitle(10)?.textContent).toContain("Revised"));
    expect(listed()).toEqual([10, 9, 8, 11]);
    expect(lookedUpSongs).toEqual([postId(11)]);

    all.unshift(12);
    await poll();
    await soon(() => expect(listed()).toEqual(all));
    expect(lookedUpSongs).toEqual([postId(11), postId(8)]);
  } finally {
    vi.useRealTimers();
  }
});

test("a complete feed without a cursor supersedes an unplaced lookup", async () => {
  pollClock();
  try {
    all = [10, 9, 8];
    await open("/#/community");
    await soon(() => expect(listed()).toEqual(all));
    const link = holdNext(`/api/public/posts/${postId(11)}`);
    all.unshift(11);
    location.hash = `#song-${postId(11)}`;
    await soon(() => expect(lookedUpSongs).toEqual([postId(11)]));
    location.hash = "#/community";
    all = [10, 9];
    await soon(() => expect(listed()).toEqual([10, 9, 8]));
    await poll();
    await soon(() => expect(listed()).toEqual(all));
    link.release();
    await quiet();
    expect(listed()).toEqual(all);
    expect(pages).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("a Home tap after leaving a detail gets its own answer before the old refusal arrives", async () => {
  prepareVideoHome();
  signedIn = true;
  clips = [1];
  clipSongPostId = () => postId(1);
  all.pop();
  const detail = holdNext(`/api/public/posts/${postId(1)}`);
  await open(`/#song-${postId(1)}`);
  await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
  location.hash = "#/";
  const study = () => host.querySelector<HTMLButtonElement>(
    `[data-media-post="${clipId(1)}"] button[data-feed-action="study"]`,
  );
  await soon(() => expect(study()).toBeTruthy());
  all.push(1);
  study()!.click();
  await soon(() => expect(new URL(location.href).searchParams.get("study")).toBe(postId(1)));
  expect(lookedUpSongs).toEqual([postId(1), postId(1)]);
  detail.release();
  await quiet();
  expect(location.search).toBe(`?study=${postId(1)}`);
  expect(document.body.textContent).not.toContain("This song isn’t here.");
});

test("Exit study keeps Community visible after a late song refusal", async () => {
  studyEnabled = true;
  all.pop();
  const link = holdNext(`/api/public/posts/${postId(1)}`);
  await open(`/?study=${postId(1)}#/community`);
  const exit = () => host.querySelector<HTMLButtonElement>('[aria-label="Exit study"]');
  await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
  await soon(() => expect(exit()).toBeTruthy());
  exit()!.click();
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
  link.release();
  await quiet();
  expect(location.search).toBe("");
  expect(host.textContent).not.toContain("This isn’t here");
  expect(listed()).toEqual([10, 9, 8, 7]);
});

test("a failing first page keeps its rows and gives the next page a turn", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    pages = [];
    all.pop();
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname === "/api/public/songs" && url.searchParams.get("after") === postId(7)) {
        pages.push(postId(7));
        return Promise.resolve(Response.json({ error: "posts_not_confirmed" }, { status: 503 }));
      }
      return answer(input, init);
    });
    await poll();
    expect(pages).toEqual([postId(7)]);
    expect(listed()).toEqual([...all, 1]);
    await poll();
    await soon(() => expect(listed()).toEqual(all));
    expect(pages).toEqual([postId(7), postId(4)]);
    await poll();
    expect(pages).toEqual([postId(7), postId(4), postId(7)]);
    expect(listed()).toEqual(all);
    expect(lookedUpSongs).toEqual([postId(1)]);
  } finally {
    vi.useRealTimers();
  }
});

test("a refused detail stays gone across an earlier scroll, then a fresh page can restore it", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    const page = holdNext("/api/public/songs");
    scroll(true);
    scroll(false);
    await soon(() => expect(pages).toEqual([postId(7)]));
    all = all.filter(n => n !== 5);
    location.hash = `#song-${postId(5)}`;
    await soon(() => expect(host.textContent).toContain("This post is gone"));
    page.release();
    await quiet();
    expect(host.textContent).toContain("This post is gone");
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 4]));
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    expect(pages).toEqual([postId(7), postId(4)]);
    all.splice(5, 0, 5);
    await poll();
    await soon(() => expect(listed()).toEqual(all));
    expect(lookedUpSongs).toEqual([postId(5)]);
  } finally {
    vi.useRealTimers();
  }
});

test("an earlier newest list cannot restore a refusal but a new visit can", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
    all.unshift(11);
    const feed = holdNext("/api/feed");
    await poll();
    expect(feed.polls()).toBe(1);
    all.shift();
    location.hash = `#song-${postId(11)}`;
    await soon(() => expect(host.textContent).toContain("This post is gone"));
    feed.release();
    await quiet();
    expect(host.textContent).toContain("This post is gone");
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
    all.unshift(11);
    location.hash = `#song-${postId(11)}`;
    await soon(() => expect(shown()).toEqual([11]));
    expect(lookedUpSongs).toEqual([postId(11), postId(7), postId(11)]);
  } finally {
    vi.useRealTimers();
  }
});

test("a gateway 404 after a scroll cannot remove its row or suppress the next visit", async () => {
  await open("/#/community");
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  const page = holdNext("/api/public/songs");
  scroll(true);
  scroll(false);
  await soon(() => expect(pages).toHaveLength(1));
  const lookup = holdNext(`/api/public/posts/${postId(5)}`, new Response(null, { status: 404 }));
  location.hash = `#song-${postId(5)}`;
  await soon(() => expect(lookedUpSongs).toEqual([postId(5)]));
  page.release();
  await soon(() => expect(shown()).toEqual([5]));
  lookup.release();
  await quiet();
  expect(shown()).toEqual([5]);
  location.hash = "#/community";
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]));
  location.hash = `#song-${postId(5)}`;
  await soon(() => expect(lookedUpSongs).toEqual([postId(5), postId(5)]));
  await soon(() => expect(shown()).toEqual([5]));
});

test.each(["success", "refusal"])("a later page wins over a delayed direct %s", async result => {
  pollClock();
  try {
    if (result === "refusal") all = all.filter(n => n !== 5);
    const link = holdNext(`/api/public/posts/${postId(5)}`);
    await open(`/#song-${postId(5)}`);
    await soon(() => expect(lookedUpSongs).toEqual([postId(5)]));
    location.hash = "#/community";
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    if (result === "refusal") all.splice(5, 0, 5);
    scroll(true);
    scroll(false);
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]));
    if (result === "success") {
      all = all.filter(n => n !== 5);
      await poll();
      await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 4, 3]));
    }
    link.release();
    await quiet();
    expect(listed()).toEqual(all.slice(0, 7));
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
  } finally {
    vi.useRealTimers();
  }
});

test("a new check updates Study on a retained link and an earlier page cannot undo it", async () => {
  studyEnabled = studyDisabled = true;
  await open(`/#song-${postId(5)}`);
  const offersStudy = () => [...host.querySelectorAll("a")].some(a => a.textContent?.trim() === "Study");
  await soon(() => expect(shown()).toEqual([5]));
  expect(offersStudy()).toBe(false);
  location.hash = "#/community";
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  const page = holdNext("/api/public/songs", Response.json({
    schema: "pirate.community-songs/1", communityId: id,
    posts: [song(6), { ...song(5), practice: noStudy }], next: postId(4),
  }));
  scroll(true);
  scroll(false);
  await soon(() => expect(pages).toEqual([postId(7)]));
  studyDisabled = false;
  location.hash = `#song-${postId(5)}`;
  await soon(() => expect(offersStudy()).toBe(true));
  page.release();
  await quiet();
  expect(offersStudy()).toBe(true);
  location.hash = "#/community";
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5]));
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  scroll(true);
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 3, 2, 1]));
  expect(pages).toEqual([postId(7), postId(4)]);
});

test("a Home tap can use the song from a scroll when its own lookup fails", async () => {
  prepareVideoHome();
  signedIn = true;
  clips = [5];
  clipSongPostId = () => postId(5);
  await open("/#/community");
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  const page = holdNext("/api/public/songs");
  scroll(true);
  scroll(false);
  await soon(() => expect(pages).toHaveLength(1));
  location.hash = "#/";
  const action = (type: string) => host.querySelector<HTMLButtonElement>(
    `[data-media-post="${clipId(5)}"] button[data-feed-action="${type}"]`,
  );
  await soon(() => expect(action("karaoke")).toBeTruthy());
  const link = holdNext(`/api/public/posts/${postId(5)}`, new Response(null, { status: 503 }));
  action("karaoke")!.click();
  await soon(() => expect(lookedUpSongs).toEqual([postId(5)]));
  page.release();
  await quiet();
  link.release();
  await soon(() => expect(new URL(location.href).searchParams.get("sing")).toBe(postId(5)));
  expect(lookedUpSongs).toEqual([postId(5)]);
});

test("a Home tap keeps its pending lookup across two cursor changes", async () => {
  pollClock();
  try {
    prepareVideoHome();
    signedIn = true;
    clips = [1];
    clipSongPostId = () => postId(1);
    await open("/#/");
    const action = () => host.querySelector<HTMLButtonElement>(
      `[data-media-post="${clipId(1)}"] button[data-feed-action="study"]`,
    );
    await soon(() => expect(action()).toBeTruthy());
    const link = holdNext(`/api/public/posts/${postId(1)}`);
    action()!.click();
    await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
    for (const count of [1, 2]) {
      all.unshift(10 + count);
      await poll();
      expect(link.polls()).toBe(count);
      await quiet();
      expect(location.search).toBe("");
      expect(lookedUpSongs.filter(id => id === postId(1))).toEqual([postId(1)]);
      expect(lookedUpSongs).toHaveLength(count + 1);
    }
    link.release();
    await soon(() => expect(new URL(location.href).searchParams.get("study")).toBe(postId(1)));
  } finally {
    vi.useRealTimers();
  }
});

test.each(["study", "karaoke"])("a delayed Home %s tap survives an unchanged feed poll", async (action) => {
  pollClock();
  try {
    prepareVideoHome();
    signedIn = true;
    clips = [1];
    clipSongPostId = () => postId(1);
    await open("/#/");
    const button = () => host.querySelector<HTMLButtonElement>(
      `[data-media-post="${clipId(1)}"] button[data-feed-action="${action}"]`,
    );
    await soon(() => expect(button()).toBeTruthy());
    const song = holdNext(`/api/public/posts/${postId(1)}`);
    button()!.click();
    await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
    await poll();
    expect(song.polls()).toBe(1);
    expect(location.search).toBe("");
    song.release();
    const target = action === "study" ? "study" : "sing";
    await soon(() => expect(new URL(location.href).searchParams.get(target)).toBe(postId(1)));
    expect(lookedUpSongs).toEqual([postId(1)]);
  } finally {
    vi.useRealTimers();
  }
});

// Starting at zero depth, every scroll can be slower than the next post.
// Neither an obsolete page nor its terminal cursor can answer for today's list.
test.each(["visible", "refused"])("slow first scrolls keep advancing during publication (5 %s)", async state => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    const firstPage = holdNext("/api/public/songs");
    scroll(true);
    scroll(false);
    await soon(() => expect(pages).toEqual([postId(7)]));
    all.unshift(11);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(firstPage.polls()).toBe(1);
    expect(lookedUpSongs).toEqual([postId(7)]);
    if (state === "refused") {
      all = all.filter(n => n !== 5);
      location.hash = `#song-${postId(5)}`;
      await soon(() => expect(host.textContent).toContain("This post is gone"));
      location.hash = "#/community";
      await soon(() => expect(ends.size).toBeGreaterThan(0));
      expect(lookedUpSongs).toEqual([postId(7), postId(5)]);
    }
    firstPage.release();
    await quiet();
    expect(listed()).toEqual([11, 10, 9, 8, 7]);

    const second = holdNext("/api/public/songs");
    scroll(true);
    scroll(false);
    await soon(() => expect(pages).toEqual([postId(7), postId(4)]));
    all.unshift(12);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(second.polls()).toBe(1);
    second.release();
    await quiet();
    expect(listed()).toEqual([12, 11, 10, 9, 8, 7]);
    expect(ends.size).toBeGreaterThan(0);
    expect(pages).toEqual([postId(7), postId(4)]);
    expect(lookedUpSongs).toEqual((state === "visible" ? [7, 8] : [7, 5, 8]).map(postId));

    // The current first page never gets below 7. Keep every continuation
    // slow in one run, and let the moving prefix catch up in the other.
    let oldest = 7, newest = 12;
    async function publish(expected: number, delay: number, startsPage: boolean) {
      const from = pages.length, before = lookedUpSongs.length;
      all.unshift(++newest);
      if (delay) await vi.advanceTimersByTimeAsync(delay);
      else for (let i = 0; i < 16 && pages.length === from; i++) await vi.advanceTimersByTimeAsync(1_000);
      oldest = Math.min(oldest, expected);
      await soon(() => expect(listed()).toEqual(all.filter(n => n >= oldest)));
      expect(pages.slice(from)).toEqual(startsPage ? [postId(newest - 3)] : []);
      expect(lookedUpSongs.slice(before)).toEqual([postId(expected)]);
    }
    if (state === "visible") {
      for (const [one, two] of [[7, 6], [5, 4], [9, 8], [3, 2], [1, 10]] as const) {
        const slow = holdNext("/api/public/songs");
        await publish(one, 0, true);
        await publish(two, 18_000, false);
        expect(slow.polls()).toBe(2);
        slow.release();
        await quiet();
        expect(listed()).toEqual(all.filter(n => n >= oldest));
      }
    } else {
      for (const expected of [7, 6, 4, 3, 2, 1]) await publish(expected, 15_000, true);
      const from = pages.length, before = lookedUpSongs.length;
      revisedSongs.set(5, postId(50));
      all.unshift(5);
      await vi.advanceTimersByTimeAsync(15_000);
      await soon(() => expect(listed()).toEqual(all));
      expect(songTitle(5)?.textContent).toContain("Revised");
      expect(pages.slice(from)).toEqual([postId(16)]);
      expect(lookedUpSongs.slice(before)).toEqual([postId(7)]);
      expect(lookedUpSongs.filter(id => id === postId(5))).toEqual([postId(5)]);
    }
  } finally {
    vi.useRealTimers();
  }
});

test("a complete head retires queued IDs and an outstanding scroll even after more posts", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    const page = holdNext("/api/public/songs");
    scroll(true);
    scroll(false);
    await soon(() => expect(pages).toEqual([postId(7)]));
    all.unshift(11);
    await vi.advanceTimersByTimeAsync(18_000);
    page.release();
    await quiet();
    await vi.advanceTimersByTimeAsync(11_000);
    const last = holdNext("/api/public/songs");
    scroll(true);
    scroll(false);
    await soon(() => expect(pages).toEqual([postId(7), postId(4)]));
    all = [11, 10, 9, 8];
    await vi.advanceTimersByTimeAsync(5_000);
    await soon(() => expect(ends.size).toBe(0));
    all.unshift(12);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(last.polls()).toBe(2);
    last.release();
    await quiet();
    expect(listed()).toEqual(all);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(lookedUpSongs).toEqual([postId(7), postId(8), postId(8)]);
    expect(pages).toEqual([postId(7), postId(4)]);
    all.push(3);
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    expect(pages).toEqual([postId(7), postId(4), postId(9)]);
    expect(lookedUpSongs).toEqual([postId(7), postId(8), postId(8)]);
  } finally {
    vi.useRealTimers();
  }
});

test("an 18-second scroll and page refresh both finish across a 15-second poll", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    const page = holdNext("/api/public/songs");
    scroll(true);
    scroll(false);
    await soon(() => expect(pages).toEqual([postId(7)]));
    await vi.advanceTimersByTimeAsync(18_000);
    expect(page.polls()).toBe(1);
    expect(listed()).toEqual([10, 9, 8, 7]);
    page.release();
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]));

    all = all.filter(n => n !== 5);
    const refresh = holdNext("/api/public/songs");
    for (let i = 0; i < 16 && pages.length === 1; i++) await vi.advanceTimersByTimeAsync(1_000);
    expect(pages).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(refresh.polls()).toBe(2);
    expect(pages).toEqual([postId(7), postId(7)]);
    refresh.release();
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 4, 3]));
    expect(lookedUpSongs).toEqual([postId(5)]);
  } finally {
    vi.useRealTimers();
  }
});

test("a new detail visit checks withdrawal despite an older successful lookup in flight", async () => {
  pollClock();
  try {
    await open(`/#song-${postId(1)}`);
    await soon(() => expect(shown()).toEqual([1]));
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 1]));
    const previous = holdNext(`/api/public/posts/${postId(1)}`);
    await poll();
    expect(lookedUpSongs).toEqual([postId(1), postId(1)]);
    all = all.filter(n => n !== 1);
    location.hash = `#song-${postId(1)}`;
    await soon(() => expect(host.textContent).toContain("This post is gone"));
    previous.release();
    await quiet();
    expect(host.textContent).toContain("This post is gone");
    expect(lookedUpSongs).toEqual([postId(1), postId(1), postId(1)]);
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
  } finally {
    vi.useRealTimers();
  }
});

test("an unchanged feed cursor refreshes an older page, keeps it on failure and lets scrolling continue", async () => {
  pollClock();
  try {
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    scroll(false);
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]));
    const standing = host.querySelector(`[data-community-post="${postId(4)}"]`)!;
    all = all.filter(n => n !== 5);
    failing = true;
    await poll();
    expect(pages).toEqual([postId(7), postId(7)]);
    expect(listed()).toEqual([10, 9, 8, 7, 6, 5, 4]);
    failing = false;
    await poll();
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 6, 4, 3]));
    expect(standing.isConnected).toBe(true);
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    expect(pages.at(-1)).toBe(postId(3));
    expect(lookedUpSongs).toEqual([postId(5)]);
  } finally {
    vi.useRealTimers();
  }
});

test("Try again refreshes deeper pages and a separate saved link after missed polls", async () => {
  pollClock();
  try {
    let missed = 0;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      if (path === "/api/feed" && missed < 2) {
        missed++;
        return Promise.resolve(Response.json({ error: "posts_not_confirmed" }, { status: 503 }));
      }
      return answer(input, init);
    });
    size = 2;
    await open(`/#song-${postId(1)}`);
    await soon(() => expect(shown()).toEqual([1]));
    location.hash = "#/community";
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    for (const count of [7, 9]) {
      scroll(true);
      scroll(false);
      await soon(() => expect(listed()).toHaveLength(count));
      if (count === 7) {
        // LoadAtEnd clears its loading flag after two frames and a real timer turn.
        vi.advanceTimersToNextFrame();
        vi.advanceTimersToNextFrame();
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }
    all = all.filter(n => n !== 4 && n !== 1);
    await poll();
    await poll();
    const retry = () => host.querySelector<HTMLButtonElement>("[data-refresh-notice] button");
    await soon(() => expect(retry()).toBeTruthy());
    expect(lookedUpSongs).toEqual([postId(1)]);
    pages = [];
    retry()!.click();
    await soon(() => expect(lookedUpSongs).toEqual([postId(1), postId(1)]));
    await soon(() => expect(songTitle(1)).toBeNull());
    expect(songTitle(4)).toBeTruthy();
    expect(pages).toEqual([postId(7)]);
    await poll();
    expect(pages).toEqual([postId(7), postId(5)]);
    expect(lookedUpSongs).toEqual([postId(1), postId(1), postId(4)]);
    await soon(() => expect(listed()).toEqual(all));
    await soon(() => expect(ends.size).toBe(0));
    location.hash = `#song-${postId(1)}`;
    await soon(() => expect(host.textContent).toContain("This post is gone"));
  } finally {
    vi.useRealTimers();
  }
});

test("polls revisit deeper pages without rereading the whole list or keeping a linked duplicate", async () => {
  pollClock();
  try {
    await open(`/#song-${postId(1)}`);
    await soon(() => expect(shown()).toEqual([1]));
    location.hash = "#/community";
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(ends.size).toBe(0));
    expect(listed()).toEqual(all);
    all = all.filter(n => n !== 1);
    pages = [];
    lookedUpSongs = [];
    await poll();
    expect(pages).toHaveLength(1);
    expect(lookedUpSongs).toEqual([]);
    await poll();
    await soon(() => expect(listed()).toEqual(all));
    expect(pages).toHaveLength(2);
    expect(lookedUpSongs).toEqual([postId(1)]);
  } finally {
    vi.useRealTimers();
  }
});

test("the last older page goes away when the feed has no cursor", async () => {
  pollClock();
  try {
    all = [5, 4, 3, 2, 1];
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
    all = all.slice(0, first);
    await poll();
    await soon(() => expect(listed()).toEqual(all));
    expect(ends.size).toBe(0);
    expect(lookedUpSongs).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("reopening a saved link checks the song again and only a song refusal removes its card", async () => {
  await open(`/#song-${postId(1)}`);
  await soon(() => expect(shown()).toEqual([1]));
  location.hash = "#/community";
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 1]));
  let gateway = true;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    if (gateway && path === `/api/public/posts/${postId(1)}`) {
      gateway = false;
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    return answer(input, init);
  });
  location.hash = `#song-${postId(1)}`;
  await soon(() => expect(gateway).toBe(false));
  await soon(() => expect(shown()).toEqual([1]));
  location.hash = "#/community";
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7, 1]));
  all = all.filter(n => n !== 1);
  location.hash = `#song-${postId(1)}`;
  await soon(() => expect(host.textContent).toContain("This post is gone"));
  location.hash = "#/community";
  await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
});

test("late page and saved link replies cannot put withdrawn songs back after a refresh", async () => {
  pollClock();
  try {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      const result = await answer(input, init);
      if (path === "/api/public/songs" || path === `/api/public/posts/${postId(1)}`) await held;
      return result;
    });
    await open("/#/community");
    await soon(() => expect(ends.size).toBeGreaterThan(0));
    scroll(true);
    await soon(() => expect(pages).toHaveLength(1));
    location.hash = `#song-${postId(1)}`;
    await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
    location.hash = "#/community";
    await soon(() => expect(listed()).toEqual([10, 9, 8, 7]));
    all = [11, 10, 9, 8, 7, 3, 2];
    await poll();
    expect(lookedUpSongs).toEqual([postId(1), postId(1)]);
    await soon(() => expect(listed()).toEqual([11, 10, 9, 8, 7]));
    release();
    await quiet();
    expect(listed()).toEqual([11, 10, 9, 8, 7]);
    scroll(true);
    await soon(() => expect(listed()).toEqual(all));
  } finally {
    vi.useRealTimers();
  }
});

test("a song that the operator withdraws leaves the older ones too", async () => {
  // The menu calls it, and jsdom has none.
  Element.prototype.scrollIntoView ??= () => {};
  signedIn = operator = true;
  await open("/#/community");
  await soon(() => expect(ends.size).toBeGreaterThan(0));
  scroll(true);
  await soon(() => expect(shown()).toEqual(all));
  location.hash = `#song-${postId(3)}`;
  const key = (node: Element) => {
    (node as HTMLElement).focus();
    node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  await soon(() => expect(shown()).toEqual([3]));
  await soon(() => {
    if (!document.querySelector('[role="menu"]')) key(host.querySelector('#app-content [aria-haspopup]')!);
    expect(document.querySelector('[role="menu"]')).toBeTruthy();
  });
  key([...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent!.trim() === "Withdraw song")!);
  const confirm = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent!.trim() === "Withdraw")!;
  await soon(() => expect(confirm()).toBeTruthy());
  await soon(() => {
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(withdrawReads).toBe(1);
    expect(text).toContain("The public record and independent copies may remain.");
    expect(text).toContain("You can’t undo this.");
    expect(text).not.toMatch(/video/i);
  });
  confirm().click();
  await soon(() => expect(all).not.toContain(3));
  await soon(() => expect(location.hash).not.toContain("song-"));
  location.hash = "#/community";
  await soon(() => expect(shown()).toEqual([10, 9, 8, 7, 6, 5, 4, 2, 1]));
});

test("song withdrawal confirmation names affected member videos and never blocks when the count fails", async () => {
  Element.prototype.scrollIntoView ??= () => {};
  signedIn = operator = true;
  await open(`/#song-${postId(10)}`);
  const key = (node: Element) => {
    (node as HTMLElement).focus();
    node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  const openWithdraw = async () => {
    await soon(() => expect(shown()).toEqual([10]));
    await soon(() => {
      if (!document.querySelector('[role="menu"]')) key(host.querySelector('#app-content [aria-haspopup]')!);
      expect(document.querySelector('[role="menu"]')).toBeTruthy();
    });
    key([...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent!.trim() === "Withdraw song")!);
    await soon(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
  };
  const dialogButton = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent!.trim() === label)!;

  withdrawVideos = 1;
  await openWithdraw();
  await soon(() => {
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(text).toContain("1 member video made with it also leaves this site.");
    expect(text).toContain("The public record and independent copies may remain.");
  });
  dialogButton("Cancel").click();
  await soon(() => expect(document.querySelector('[role="dialog"]')).toBeNull());

  withdrawVideos = 3;
  await openWithdraw();
  await soon(() => expect(document.querySelector('[role="dialog"]')!.textContent).toContain("3 member videos made with it also leave this site."));
  dialogButton("Cancel").click();
  await soon(() => expect(document.querySelector('[role="dialog"]')).toBeNull());

  withdrawVideos = "fail";
  await openWithdraw();
  await soon(() => expect(withdrawReads).toBe(3));
  await soon(() => {
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(text).toContain("Members’ videos made with it also leave this site.");
    expect(text).toContain("The public record and independent copies may remain.");
  });
  expect(dialogButton("Withdraw").disabled).toBe(false);
  dialogButton("Withdraw").click();
  await soon(() => expect(all).not.toContain(10));
});

test("the video picker reads on, also with a song that a link put last", async () => {
  let feed: CommunityFeed = { schema: "pirate.community-feed/1", communityId: id, older: "a",
    posts: [10, 9, 1].map(song) as unknown as CommunityFeed["posts"] };
  const rest = [[8, 7], [6, 5]];
  const context = (): CommunityHostContext => ({
    community: { id, name: "Harbor Collective", origin: location.origin }, language: "en",
    session: { authenticated: true, authorId: author, mossAddress: "0x" + "4".repeat(40), csrf: "c" } as CommunityHostContext["session"],
    owner: { accountId: "11111111-1111-4111-8111-111111111111", authorId: author, communityId: id, generation: "g" },
    capabilities: {} as CommunityHostContext["capabilities"], feed,
    olderSongs: async () => {
      const next = rest.shift()!, posts = [...feed.posts.slice(0, -1), ...next.map(song), feed.posts.at(-1)!];
      const { older: _, ...ended } = feed;
      feed = { ...(rest.length ? feed : ended), posts: posts as CommunityFeed["posts"] };
      return rest.length > 0;
    },
  });
  const owner = captureCommunityOwner(context), unused = {} as never,
    { ports } = createCommunityVideoPorts({ owner, http: unused, media: unused, storage: unused });
  host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <SongPicker communityId={id} personaId="member" source={ports.songPicker}
    preview={async () => "blob:x"} onPick={() => {}} onLink={() => {}} />, host);
  await soon(() => expect(ends.size).toBe(1));
  scroll(true);
  await soon(() => expect(shown()).toEqual([10, 9, 1, 8, 7, 6, 5]));
  expect(host.textContent).not.toContain("couldn’t load");
});

test("the author's page reads on by itself", async () => {
  const item = (n: number) => ({ kind: "post" as const, activity_id: `a${n}`, community_id: id,
    post: { id: postId(n), title: `Song number ${n}.`, author: "Author" } as never });
  const asked: (string | null)[] = [];
  host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <ProfileActivity profileId="p" dependencies={{ loadPage: async ({ cursor }) => {
    asked.push(cursor);
    const from = Number(cursor ?? 0);
    return { items: [from, from + 1].map(item), next_cursor: from < 4 ? String(from + 2) : null };
  } }} />, host);
  await soon(() => expect(ends.size).toBe(1));
  expect(asked).toEqual([null]);
  scroll(true);
  await soon(() => expect(asked).toEqual([null, "2", "4"]));
});

function prepareVideoHome() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  videoHome = true;
  studyEnabled = true;
}

test("an older video on Home shows practice buttons without pre-fetching and looks up its one song on tap", async () => {
  prepareVideoHome();
  clips = [2, 1];
  clipSongPostId = (at) => postId(at);
  await open("/#/");

  await soon(() => {
    expect(host.querySelector(`[data-media-post="${clipId(2)}"]`)).toBeTruthy();
    expect(host.querySelector(`[data-media-post="${clipId(2)}"] button[data-feed-action="study"]`)).toBeTruthy();
    expect(host.querySelector(`[data-media-post="${clipId(2)}"] button[data-feed-action="karaoke"]`)).toBeTruthy();
  });
  // No per-video lookup runs before a tap.
  await quiet();
  expect(lookedUpSongs).toEqual([]);

  // Tapping the song opens that song via the single-song lookup instead of Community.
  host.querySelector<HTMLButtonElement>(`[data-media-post="${clipId(2)}"] button[data-feed-action="song"]`)!.click();
  await soon(() => {
    expect(location.hash).toBe(`#song-${postId(2)}`);
    expect(lookedUpSongs).toEqual([postId(2)]);
    expect(host.textContent).toContain("Song number 2.");
  });

  // Tapping Study on another older song looks up only that song and opens Study.
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  signedIn = true;
  lookedUpSongs = [];
  clips = [1];
  clipSongPostId = () => postId(1);
  await open("/#/");

  await soon(() => {
    expect(host.querySelector(`[data-media-post="${clipId(1)}"] button[data-feed-action="study"]`)).toBeTruthy();
  });
  expect(lookedUpSongs).toEqual([]);
  host.querySelector<HTMLButtonElement>(`[data-media-post="${clipId(1)}"] button[data-feed-action="study"]`)!.click();
  await soon(() => {
    expect(lookedUpSongs).toEqual([postId(1)]);
    expect(new URL(location.href).searchParams.get("study")).toBe(postId(1));
  });
});

test.each([
  "study", "karaoke", "newer tap", "same clip", "removal",
  "broadcast", "broadcast and return", "broadcast and tap again",
])("a delayed Home action follows the active clip and latest choice (%s)", async (choice) => {
  prepareVideoHome();
  signedIn = true;
  operator = choice === "removal";
  broadcast = choice.startsWith("broadcast");
  clips = [1, 10];
  clipSongPostId = (at) => postId(at);
  let release!: () => void;
  const older = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    if (path === `/api/media/${clipId(1)}/revoke` && init?.method === "POST") {
      clips = [10];
      return new Response(null, { status: 204 });
    }
    const response = await answer(input, init);
    if (path === `/api/public/posts/${postId(1)}`) await older;
    return response;
  });
  await open("/#/");
  const clip = (at: number) => host.querySelector<HTMLElement>(`[data-media-post="${clipId(at)}"]`);
  const action = (kind: string) => clip(1)?.querySelector<HTMLButtonElement>(`button[data-feed-action="${kind}"]`);
  const playing = (at: number) => clip(at)?.querySelector('[aria-label="Pause video"]');
  await soon(() => expect(action("study")).toBeTruthy());
  const region = host.querySelector<HTMLElement>('[role="region"][aria-label="Videos"]')!;
  Object.defineProperty(region, "clientHeight", { value: 800 });
  const swipe = (row: number) => {
    region.scrollTop = row * 800;
    region.dispatchEvent(new Event("scroll"));
  };
  if (broadcast) {
    await soon(() => expect(host.querySelector('[aria-label="Live Harbor set"]')).toBeTruthy());
    swipe(1);
  }
  await soon(() => expect(playing(1)).toBeTruthy());
  action(choice === "karaoke" ? "karaoke" : "study")!.click();
  await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
  if (choice === "newer tap" || choice === "broadcast and return") action("karaoke")!.click();
  if (broadcast) {
    swipe(0);
    await soon(() => expect(clip(1)?.querySelector('[aria-label="Play video"]')).toBeTruthy());
    if (choice !== "broadcast") {
      swipe(1);
      await soon(() => expect(playing(1)).toBeTruthy());
      if (choice === "broadcast and tap again") action("karaoke")!.click();
    }
  } else if (choice === "removal") {
    clip(1)!.querySelector<HTMLButtonElement>('[data-media-more="phone"] button')!.click();
    const remove = () => document.querySelector<HTMLButtonElement>('[data-media-more-row="revoke"]');
    await soon(() => expect(remove()).toBeTruthy());
    remove()!.click();
    const confirm = () => [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Confirm removal");
    await soon(() => expect(confirm()).toBeTruthy());
    confirm()!.click();
    await soon(() => expect(clip(1)).toBeNull());
    await soon(() => expect(playing(10)).toBeTruthy());
  } else if (choice === "study" || choice === "karaoke") {
    swipe(1);
    await soon(() => expect(playing(10)).toBeTruthy());
  }
  release();
  if (choice === "newer tap" || choice === "broadcast and tap again") {
    await soon(() => expect(new URL(location.href).searchParams.get("sing")).toBe(postId(1)));
  } else if (choice === "same clip") {
    await soon(() => expect(new URL(location.href).searchParams.get("study")).toBe(postId(1)));
  } else {
    await quiet();
    expect(location.search).toBe("");
    if (choice === "broadcast") expect(host.querySelector('[aria-label="Live Harbor set"]')).toBeTruthy();
    else if (choice === "broadcast and return") expect(playing(1)).toBeTruthy();
    else expect(host.querySelector(`[data-media-post="${clipId(10)}"] video`)).toBeTruthy();
  }
  expect(lookedUpSongs).toEqual([postId(1)]);
});

// A delayed song must not reopen a separate connection after the listener cancels it.
test.each(["study", "karaoke"])("signed-out Home practice after cancelling a separate sign-in (%s)", async (action) => {
  prepareVideoHome();
  clips = [1, 9];
  clipSongPostId = (at) => postId(at);
  let cancel!: () => void, releaseSong!: () => void;
  const prompt = new Promise<void>((resolve) => { cancel = resolve; });
  const older = new Promise<void>((resolve) => { releaseSong = resolve; });
  connect.mockImplementation(async () => {
    await prompt;
    return { status: "cancelled" };
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    const response = await answer(input, init);
    if (path === `/api/public/posts/${postId(1)}`) await older;
    return response;
  });
  await open("/#/");
  const clip = () => host.querySelector(`[role="region"][aria-label="Videos"] [data-media-post="${clipId(1)}"]`);
  const playing = () => expect(clip()?.querySelector('[aria-label="Pause video"]')).toBeTruthy();
  await soon(playing);
  location.hash = "#/community";
  await soon(() => expect(posts()).toContain(10));
  refuseClips = "0";
  location.hash = "#/";
  await soon(() => expect(host.querySelector("[data-refresh-notice]")).toBeTruthy());
  await soon(playing);

  const retained = clip()!, home = location.href;
  const pushed = vi.spyOn(history, "pushState");
  retained.querySelector<HTMLButtonElement>(`[data-feed-action="${action}"]`)!.click();
  await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
  expect(connect).not.toHaveBeenCalled();
  tab("Sign in").click();
  await soon(() => expect(connect).toHaveBeenCalledTimes(1));
  await soon(() => expect(retained.isConnected).toBe(false));
  await soon(playing);
  cancel();
  await soon(() => expect(tab("Sign in").disabled).toBe(false));
  releaseSong();
  await quiet();
  expect(connect).toHaveBeenCalledTimes(1);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(location.href).toBe(home);
  expect(pushed).not.toHaveBeenCalled();
});

// The connection prompt has closed but the challenge is still on its way.
// Home must follow the last valid tap, even if sign-in replaces the video rows.
test.each([
  [10, "retained", "study"], [1, "retained", "study"],
  [10, "replaced", ""], [1, "removed", ""],
  [10, "late return", "study"], [1, "late replacement", ""],
  [10, "remembered", "study"], [1, "late remembered", "study"],
  [10, "remembered swipe", ""], [1, "remembered missing", ""],
  [1, "broadcast first", ""], [10, "remembered broadcast", "study"],
  [10, "repeat", "study"], [1, "repeat", "study"],
  [10, "switch", "sing"], [1, "switch", "sing"],
  [10, "dance then swipe", ""], [1, "dance then swipe", ""],
  [1, "return then swipe", ""], [10, "leave Home", ""], [1, "other account", ""], [10, "failed", ""],
] as const)("signed-out Home practice on song %i during sign-in (%s)", async (at, change, destination) => {
  prepareVideoHome();
  const remembered = change.includes("remembered");
  broadcast = change.includes("broadcast");
  clips = remembered ? [9, at] : [at, 9];
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  clipSongPostId = (n) => postId(n);
  let challenges = 0, verifications = 0, release!: () => void;
  const challenge = new Promise<void>((resolve) => { release = resolve; });
  let resumeFeed!: () => void, reloading = false;
  const reload = new Promise<void>((resolve) => { resumeFeed = resolve; });
  const late = change.startsWith("late");
  let holdRefresh = false, refreshing = false, finishRefresh!: () => void;
  const refreshReply = new Promise<void>((resolve) => { finishRefresh = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    if (path === "/api/auth/challenge") {
      challenges++;
      await challenge;
      return Response.json({ id: "practice", message: "Sign in" });
    }
    if (path === "/api/auth/verify") {
      verifications++;
      if (change === "failed") return Response.json({ error: "verify_failed" }, { status: 401 });
      signedIn = true;
      return Response.json({ authenticated: true, csrf: "c" });
    }
    if (path === "/api/media/feed" && holdRefresh) {
      holdRefresh = false;
      refreshing = true;
      await Promise.race([refreshReply, cancelledFetch(init?.signal)]);
    } else if (path === "/api/media/feed" && late && reloading) await reload;
    const reply = await answer(input, init);
    if (path === "/api/capabilities") return Response.json({ ...await reply.json(), dance: true });
    if (path === "/api/session" && signedIn) return Response.json({
      ...await reply.json(), communityId: id,
      ...(change === "other account" ? { mossAddress: "0x" + "5".repeat(40) } : {}),
    });
    return reply;
  });
  await open("/#/");
  const clip = (n: number) => host.querySelector(`[role="region"][aria-label="Videos"] [data-media-post="${clipId(n)}"]`);
  const playing = (n: number) => clip(n)?.querySelector('[aria-label="Pause video"]');
  const tap = (kind: string) => clip(at)!.querySelector<HTMLButtonElement>(`[data-feed-action="${kind}"]`)!.click();
  const region = () => host.querySelector<HTMLElement>('[role="region"][aria-label="Videos"]')!;
  const swipe = (row: number) => {
    region().scrollTop = row * 800;
    region().dispatchEvent(new Event("scroll"));
  };
  const liveFirst = () => {
    expect(region().scrollTop).toBe(0);
    expect(region().querySelector("article")?.querySelector('[aria-label="Live Harbor set"]')).toBeTruthy();
    expect(clip(at)?.querySelector('[aria-label="Play video"]')).toBeTruthy();
  };
  if (broadcast) await soon(liveFirst);
  else if (remembered) await soon(() => expect(playing(9)).toBeTruthy());
  if (remembered || broadcast) swipe(remembered && broadcast ? 2 : 1);
  await soon(() => expect(playing(at)).toBeTruthy());
  const refresh = remembered || broadcast || late || change === "return then swipe" || ["retained", "replaced", "removed"].includes(change);
  // Community can show the same clip as a thumbnail after Home has unmounted.
  if (refresh) {
    const original = clip(at)!;
    location.hash = "#/community";
    await soon(() => expect(clip(at)).toBeNull());
    expect(original.isConnected).toBe(false);
    await soon(() => expect(posts()).toContain(10));
    if (remembered || broadcast) holdRefresh = true;
    else refuseClips = "0";
    location.hash = "#/";
    if (remembered || broadcast) await soon(() => expect(refreshing).toBe(true));
    else await soon(() => expect(host.querySelector("[data-refresh-notice]")).toBeTruthy());
    if (change === "broadcast first") {
      await soon(liveFirst);
      swipe(1);
    }
    if (remembered) await soon(() => expect(region().scrollTop).toBe(800));
    await soon(() => expect(playing(at)).toBeTruthy());
    reloading = true;
    if (change === "replaced" || change === "late replacement" || change === "remembered missing") clips = [9];
    if (change === "removed") clips = [];
  }
  await soon(() => expect(clip(at)?.querySelector('[data-feed-action="study"]')).toBeTruthy());
  const pushed = vi.spyOn(history, "pushState");
  const before = clip(at);
  tap("study");
  await soon(() => expect(challenges).toBe(1));
  await soon(() => expect(document.querySelector("[data-sign-in-state]")).toBeNull());
  if (refresh) {
    await soon(() => expect(before!.isConnected).toBe(false));
    if (late) expect(clip(at)).toBeNull();
    else if (change === "broadcast first") await soon(liveFirst);
    else if (remembered && change !== "remembered missing") {
      await soon(() => expect(playing(at)).toBeTruthy());
      expect(region().scrollTop).toBe(800);
    } else if (change === "removed") await soon(() => expect(host.textContent).toContain("Nothing here yet"));
    else await soon(() => expect(playing(clips[0]!)).toBeTruthy());
  } else if (change === "repeat" || change === "switch") {
    tap(change === "repeat" ? "study" : "karaoke");
  }
  if (change === "dance then swipe" || change === "return then swipe") {
    if (change === "dance then swipe") tap("dance");
    swipe(1);
    await soon(() => expect(playing(9)).toBeTruthy());
  } else if (change === "remembered swipe") {
    swipe(0);
    await soon(() => expect(playing(9)).toBeTruthy());
  } else if (change === "leave Home") {
    location.hash = "#/community";
    await soon(() => expect(clip(at)).toBeNull());
    expect(before!.isConnected).toBe(false);
  }
  expect(location.search).toBe("");
  release();
  const outcome = change === "failed" ? "Couldn’t sign in" :
    change === "other account" ? "Another account is signed in." : "Signed in";
  await soon(() => expect(document.body.textContent).toContain(outcome));
  finishRefresh();
  if (late) {
    expect(location.search).toBe("");
    resumeFeed();
    if (!destination) await soon(() => expect(playing(9)).toBeTruthy());
  }
  await quiet();
  expect(challenges).toBe(1);
  expect(verifications).toBe(1);
  const expected = destination ? `?${destination}=${postId(at)}` : "";
  expect(location.search).toBe(expected);
  expect(pushed.mock.calls.map(([, , url]) => new URL(String(url), location.href).search))
    .toEqual(destination ? [expected] : []);
});

test("a later Karaoke tap on Home supersedes queued Study before the older song arrives", async () => {
  prepareVideoHome();
  signedIn = true;
  clips = [10, 1];
  clipSongPostId = (at) => postId(at);
  let releaseSession!: () => void, releaseSong!: () => void;
  const session = new Promise<void>((resolve) => { releaseSession = resolve; });
  const older = new Promise<void>((resolve) => { releaseSong = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    if (path === "/api/session") await session;
    const response = await answer(input, init);
    if (path === `/api/public/posts/${postId(1)}`) await older;
    return response;
  });
  await open("/#/");
  const action = (at: number, type: string) =>
    host.querySelector<HTMLButtonElement>(`[data-media-post="${clipId(at)}"] button[data-feed-action="${type}"]`);
  await soon(() => {
    expect(action(10, "study")).toBeTruthy();
    expect(action(1, "karaoke")).toBeTruthy();
  });
  action(10, "study")!.click();
  action(1, "karaoke")!.click();
  await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
  releaseSession();
  await quiet();
  expect(location.search).toBe("");
  releaseSong();
  await soon(() => expect(new URL(location.href).searchParams.get("sing")).toBe(postId(1)));
});

test.each(["study", "karaoke", "study-disabled"])("an unavailable older song explains a %s tap and removes unavailable actions", async (action) => {
  prepareVideoHome();
  clips = [1];
  clipSongPostId = () => postId(1);
  await open("/#/");
  const control = (type: string) =>
    host.querySelector<HTMLButtonElement>(`[data-media-post="${clipId(1)}"] button[data-feed-action="${type}"]`);
  await soon(() => expect(control("study")).toBeTruthy());
  studyDisabled = action === "study-disabled";
  if (!studyDisabled) all = all.filter((n) => n !== 1);
  control(studyDisabled ? "study" : action)!.click();
  await soon(() => {
    expect(document.body.textContent).toContain(studyDisabled ? "Not available here." : "This song isn’t here.");
    expect(control("study")).toBeNull();
    expect(Boolean(control("karaoke"))).toBe(studyDisabled);
  });
  expect(lookedUpSongs).toEqual([postId(1)]);
  expect(location.search).toBe("");
});

test("a complete song list removes and restores both actions on the same Home clip", async () => {
  pollClock();
  try {
    prepareVideoHome();
    clips = [1];
    all = [5, 4, 3, 2, 1];
    clipSongPostId = () => postId(1);
    studyDisabled = true;
    await open("/#/");
    const clip = () => host.querySelector(`[data-media-post="${clipId(1)}"]`);
    const action = (type: string) => clip()?.querySelector<HTMLButtonElement>(`button[data-feed-action="${type}"]`);
    await soon(() => expect(action("study")).toBeTruthy());
    const mounted = clip();
    action("study")!.click();
    await soon(() => {
      expect(document.body.textContent).toContain("Not available here.");
      expect(action("study")).toBeNull();
      expect(action("karaoke")).toBeTruthy();
    });
    expect(lookedUpSongs).toEqual([postId(1)]);

    all.pop();
    await poll();
    await soon(() => expect(action("karaoke")).toBeNull());
    expect(action("study")).toBeNull();
    expect(clip()).toBe(mounted);
    expect(lookedUpSongs).toEqual([postId(1)]);

    studyDisabled = false;
    all = [5, 4, 3, 1];
    await poll();
    await soon(() => {
      expect(action("study")).toBeTruthy();
      expect(action("karaoke")).toBeTruthy();
    });
    expect(clip()).toBe(mounted);
    expect(location.search).toBe("");
    expect(lookedUpSongs).toEqual([postId(1)]);
    expect(pages).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test.each(["pending tap", "previous detail"])("Home applies a refusal to the mounted clip (%s)", async source => {
  pollClock();
  try {
    prepareVideoHome();
    clips = [1, 6];
    clipSongPostId = postId;
    all = [5, 4, 3, 2, 1];
    studyDisabled = source === "previous detail";
    await open("/#/");
    const clip = (n = 1) => host.querySelector(`[data-media-post="${clipId(n)}"]`);
    const action = (type: string, n = 1) =>
      clip(n)?.querySelector<HTMLButtonElement>(`button[data-feed-action="${type}"]`);
    await soon(() => expect(action("study")).toBeTruthy());
    const path = `/api/public/posts/${postId(1)}`;
    const pending = source === "pending tap" ? holdNext(path) : undefined;
    let mounted = clip();
    action("study")!.click();
    await soon(() => expect(lookedUpSongs).toEqual([postId(1)]));
    if (!pending) {
      await soon(() => expect(action("study")).toBeNull());
      all.pop();
      const detail = holdNext(path);
      location.hash = `#song-${postId(1)}`;
      await soon(() => expect(lookedUpSongs).toEqual([postId(1), postId(1)]));
      await soon(() => expect(action("karaoke")).toBeFalsy());
      location.hash = "#/";
      await soon(() => expect(action("karaoke")).toBeTruthy());
      expect(action("study")).toBeNull();
      mounted = clip();
      detail.release();
      await soon(() => expect(action("karaoke")).toBeNull());
      expect(document.body.textContent).not.toContain("This song isn’t here.");
    } else {
      all.pop();
      await poll();
      expect(pending.polls()).toBe(1);
      await soon(() => expect(action("karaoke")).toBeNull());
      pending.release();
      await quiet();
    }
    expect(clip()).toBe(mounted);
    expect(action("karaoke")).toBeNull();
    expect(action("study")).toBeNull();
    expect(action("study", 6)).toBeTruthy();
    expect(action("karaoke", 6)).toBeTruthy();
    expect(location.hash).toBe("#/");
    expect(location.search).toBe("");
    expect(lookedUpSongs).toEqual(pending ? [postId(1)] : [postId(1), postId(1)]);

    all = [5, 4, 3, 1];
    await poll();
    await soon(() => expect(action("study")).toBeTruthy());
    expect(action("karaoke")).toBeTruthy();
    expect(clip()).toBe(mounted);
    expect(lookedUpSongs).toHaveLength(pending ? 1 : 2);
    expect(pages).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("a stalled Home prefetch is aborted and can be retried without replacing the shared video", async () => {
  prepareVideoHome();
  clips = [1];
  clipSongPostId = (at) => postId(at);
  let requests = 0;
  let early: AbortSignal | null | undefined;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (input === "/api/media/feed" && ++requests === 1) {
      early = init?.signal;
      return cancelledFetch(early);
    }
    return answer(input, init);
  });
  await open(`/#video-${clipId(1)}`);
  const shared = () => host.querySelector(`[data-media-post="${clipId(1)}"] video`);
  await soon(() => expect(shared()).toBeTruthy());
  const original = shared();
  expect(early?.aborted).toBe(false);
  await soon(() => expect(host.textContent).toContain("Couldn’t load more."));
  expect(early?.aborted).toBe(true);
  expect(requests).toBe(1);
  clips = [1, 2];
  tab("Try again").click();
  await soon(() => expect(host.querySelector(`[data-media-post="${clipId(2)}"]`)).toBeTruthy());
  expect(shared()).toBe(original);
  expect(requests).toBe(2);
});
