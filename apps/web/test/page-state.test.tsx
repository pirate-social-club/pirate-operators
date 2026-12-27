// The page states (Paper Patterns/States/PageStates) through the real app
// entry, with only HTTP stubbed. Ways this can fail:
//  1. A community that is not open yet shows an error, words about networks or
//     registration, a Try again, or controls that cannot work yet.
//  2. Two messages at once: a line above the page as well as the page's own.
//  3. The wrong state wins. The order is: not open, could not load, signed out,
//     then the page's own.
//  4. Nothing rechecks, or it rechecks too often, keeps going while the tab is
//     hidden or after opening, or restarts the wait on reload.
//  5. When it opens, the visitor lands somewhere other than what they asked for.
//  6. Server or browser text reaches the page: a code, "Failed to fetch".
//  7. "Sign in" flashes while the session is still being checked, or is shown
//     where signing in is not possible.
//  8. A public page is hidden from a signed-out visitor.
//  9. Home waits forever for headers or a body, repeats a preload, blocks
//     retry on the session, or replaces fresh data with a late answer.
// 10. A direct post or notifications link waits forever after the session
//     answers, or asks for sign-in before the community has been validated.
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const id = "0x" + "1".repeat(64);
const postId = "0x" + "2".repeat(64);
const olderId = "0x" + "6".repeat(64);
const liveId = "0x" + "7".repeat(64);
const CONFIG = "/.well-known/pirate-client.json";

interface Server {
  community: "open" | "not-open" | "broken" | "offline" | "slow";
  session: "out" | "in" | "pending" | "broken" | "refused";
  signIn: boolean;
  reads: string[];
  release?: () => void;
  /** The full answer about the community never comes; the quick one does. */
  fullAnswer?: "waits";
  publisher?: boolean;
  /** The community no longer takes the session that was read a moment ago. */
  sessionEnds?: boolean;
  /** A song older than the feed lists. The link to it can also fail once. */
  olderSong?: "there" | "fails" | "slow" | "removed";
  /** The answers about the community wait for this. */
  held?: Promise<void>;
  /** A broadcast. The feed lists it, unless that has not caught up. */
  live?: "live" | "ended";
  unlisted?: boolean;
}

let server: Server;
let host: HTMLElement;
let dispose: (() => void) | undefined;

const fail = (status: number, error: string) => Response.json({ error }, { status });

async function answer(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  server.reads.push(url.pathname);
  if (url.pathname === "/api/session") {
    if (server.session === "pending")
      await new Promise<void>((resolve) => { server.release = resolve; });
    if (server.session === "broken") return fail(500, "internal_error");
    if (server.session === "refused") return fail(403, "session_refused");
    if (server.session !== "in") return fail(401, "session_required");
    return Response.json({ authenticated: true, authorId: "0x" + "3".repeat(64), mossAddress: "0x" + "4".repeat(40),
      csrf: "c", creator: null, pendingConnection: null, publicResults: "on", publisher: server.publisher === true });
  }
  if ([CONFIG, "/api/public/community", "/api/capabilities", "/api/feed"].includes(url.pathname)) {
    await server.held;
    if (server.community === "slow") await new Promise<void>(() => {});
    if (server.community === "offline") throw new TypeError("Failed to fetch");
    if (server.community === "broken") return fail(500, "community_storage_unreadable");
    if (server.community === "not-open") return fail(503, "community_registration_confirming");
  }
  const times = { startedAtMs: 1, replayUntilMs: Date.now() + 3_600_000, ...(server.live === "ended" ? { endedAtMs: 2 } : {}) };
  const livePosts = server.live && !server.unlisted ? [{ schema: "pirate.community-live-post/1", postId: liveId, slug: "harbor-live",
    title: "Harbor Live", state: server.live, postUrl: "/posts/harbor-live/", ...times }] : [];
  if (url.pathname === "/api/live/posts")
    return Response.json({ schema: "pirate.community-live-posts/1", communityId: id, livePosts });
  if (url.pathname === CONFIG)
    return Response.json({ schema: "pirate.community-client-config/1", communityId: id, canonicalOrigin: location.origin,
      apiBase: "/api", protocolVersions: [5], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [] });
  if (url.pathname === "/api/public/community")
    return Response.json({ communityId: id, name: "Harbor Collective", livePosts, posts: [{
      manifest: { schema: "pirate.community-post/3", postId, authorId: "0x" + "5".repeat(64), title: "Harbor Lights", language: "en", rating: "general" },
      audioUrl: "/api/public/posts/" + postId + "/audio", postUrl: "/api/public/posts/" + postId, transactionHash: id }] });
  if (url.pathname === "/api/capabilities" && server.fullAnswer === "waits") await new Promise<void>(() => {});
  if (url.pathname === "/api/capabilities/opening" && server.fullAnswer === "waits")
    return Response.json({ schema: "pirate.community-capabilities/1", signIn: true, study: true,
      learningServiceMode: "internal", upload: false, publication: false, policyVersion: "x" });
  if (url.pathname === "/api/capabilities")
    return Response.json({ schema: "pirate.community-capabilities/1", signIn: server.signIn, study: true,
      learningServiceMode: "internal", policyVersion: "x" });
  if (server.live && url.pathname === "/api/public/live/" + liveId)
    return Response.json({ broadcast: { postId: liveId, slug: "harbor-live", title: "Harbor Live", state: server.live,
      playlistPath: "live.m3u8", ...times } });
  if (url.pathname.startsWith("/api/public/live/")) return fail(404, "live_broadcast_not_found");
  if (url.pathname === "/api/public/posts/" + olderId && server.olderSong === "slow")
    await new Promise<void>((resolve) => { server.release = resolve; });
  if (url.pathname === "/api/public/posts/" + olderId && server.olderSong === "removed")
    return fail(404, "public_song_not_found");
  if (url.pathname === "/api/public/posts/" + olderId && server.olderSong)
    return server.olderSong === "fails" ? fail(503, "posts_not_confirmed") : Response.json({
      manifest: { schema: "pirate.community-post/3", postId: olderId, authorId: "0x" + "5".repeat(64), title: "First Tide", language: "en", rating: "general" },
      audioUrl: "/api/public/posts/" + olderId + "/audio", postUrl: "/#song-" + olderId, transactionHash: id });
  if (url.pathname === "/api/community/join" && server.sessionEnds) {
    server.session = "out";
    return fail(401, "session_required");
  }
  if (url.pathname === "/api/logout") {
    server.session = "out";
    return Response.json({});
  }
  return fail(404, "not_found");
}

/** Let real I/O finish: the stubbed replies and the lazy parts of the page. */
const turn = async (times = 30) => {
  for (let n = 0; n < times; n++) await new Promise<void>((resolve) => setImmediate(resolve));
};

async function open(url: string, set: Partial<Server> = {}) {
  server = { community: "open", session: "out", signIn: true, reads: [], ...set };
  history.replaceState(null, "", url);
  host = document.body.appendChild(document.createElement("div"));
  host.id = "app";
  vi.resetModules();
  const app = await import("../src/live/entry.tsx");
  dispose = app.disposeApplication;
}

const text = () => host.textContent ?? "";
const shows = (words: string) => vi.waitFor(() => expect(text()).toContain(words), { timeout: 30_000, interval: 100 });
const buttons = (name: string) =>
  [...host.querySelectorAll("button, a")].filter((node) => node.textContent!.trim() === name) as HTMLElement[];
const marks = () => [...host.querySelectorAll("[data-status-glyph]")].map((n) => n.getAttribute("data-status-glyph"));
const reads = () => server.reads.filter((path) => path === CONFIG).length;

function hidden(value: boolean) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (value ? "hidden" : "visible") });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.stubGlobal("fetch", answer);
  localStorage.clear();
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
  document.body.replaceChildren();
});

const RAW = /registration|confirming|network|_|TypeError|Failed to fetch|\bHTTP\b/;

test.each([
  "/", "/#/community", "/#/songs", "/#/account", "/#/settings", "/#/notifications", "/#/publish",
  "/wallet", `/?study=${postId}`, `/#/live-payment/${"a".repeat(64)}`,
])("a community that is not open yet is the only thing on %s", async (url) => {
  await open(url, { community: "not-open" });
  await shows("Almost ready");
  expect(text()).toBe("Almost readyThis page will open by itself in a few minutes.");
  expect(host.querySelectorAll("button, a, nav")).toHaveLength(0);
  expect(marks()).toEqual(["waiting"]);
});

test("it rechecks by itself, waits while hidden, then opens the page that was asked for", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  await open("/#/notifications", { community: "not-open" });
  for (let n = 0; n < 200 && !text().includes("Almost ready"); n++) await turn();
  expect(text()).toContain("Almost ready");
  const after = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await turn(); };
  let seen = reads();
  await after(14_000);
  expect(reads()).toBe(seen);
  await after(1_000);
  expect(reads()).toBe(seen + 1);
  // Eight checks in the first two minutes, then every thirty seconds.
  for (let n = 0; n < 7; n++) await after(15_000);
  expect(reads()).toBe(seen + 8);
  await after(15_000);
  expect(reads()).toBe(seen + 8);
  await after(15_000);
  expect(reads()).toBe(seen + 9);
  // A recheck is one light read, not the whole load.
  expect(server.reads.filter((path) => path === "/api/session")).toHaveLength(1);
  hidden(true);
  seen = reads();
  await after(5 * 60_000);
  expect(reads()).toBe(seen);
  hidden(false);
  await turn();
  expect(reads()).toBe(seen + 1);
  server.community = "open";
  await after(30_000);
  for (let n = 0; n < 200 && !text().includes("Sign in to see notifications"); n++) await turn();
  expect(text()).toContain("Sign in to see notifications");
  expect(location.hash).toBe("#/notifications");
  seen = reads();
  await after(5 * 60_000);
  expect(reads()).toBe(seen);
});

test("the slow wording comes fifteen minutes after this visitor first saw it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  await open("/#/community", { community: "not-open" });
  for (let n = 0; n < 200 && !text().includes("Almost ready"); n++) await turn();
  await vi.advanceTimersByTimeAsync(14 * 60_000);
  await turn();
  expect(buttons("Check again")).toHaveLength(0);
  // A reload does not start the wait again.
  dispose!();
  document.body.replaceChildren();
  await open("/#/community", { community: "not-open" });
  for (let n = 0; n < 200 && !text().includes("Almost ready"); n++) await turn();
  await vi.advanceTimersByTimeAsync(60_000);
  await turn();
  expect(text()).toContain("This is taking longer than usual.");
  server.community = "open";
  buttons("Check again")[0]!.click();
  for (let n = 0; n < 200 && !text().includes("Harbor Lights"); n++) await turn();
  expect(text()).toContain("Harbor Lights");
});

test.each([
  ["/#/community", "Couldn’t load songs"],
  ["/#/notifications", "Couldn’t load notifications"],
  ["/#/account", "Couldn’t load your profile"],
  ["/#/settings", "Couldn’t load your settings"],
  ["/#/songs", "Couldn’t load your songs"],
])("a failed load is one message with one button on %s", async (url, title) => {
  await open(url, { community: "broken" });
  await shows(title);
  expect(marks()).toEqual(["failed"]);
  expect(buttons("Try again")).toHaveLength(1);
  // The page itself asks for one thing. Signing in is in the header and the sidebar.
  const content = host.querySelector("#app-content")!;
  expect(buttons("Sign in").filter((button) => content.contains(button))).toHaveLength(0);
  // Settings has a header of its own on a phone. The session is read on its own.
  await vi.waitFor(() =>
    expect(buttons("Sign in").filter((button) => !content.contains(button)))
      .toHaveLength(url === "/#/settings" ? 1 : 2), { timeout: 30_000, interval: 100 });
  expect(content.textContent).not.toMatch(RAW);
  server.community = "open";
  buttons("Try again")[0]!.click();
  await vi.waitFor(() => expect(text()).not.toContain(title), { timeout: 30_000, interval: 100 });
});

test.each(["/#/account", "/#/settings"])("a member can still sign out from %s while nothing loads", async (url) => {
  await open(url, { community: "broken", session: "in" });
  await shows("Try again");
  await vi.waitFor(() => expect(buttons("Sign out")).toHaveLength(1), { timeout: 30_000, interval: 100 });
  buttons("Sign out")[0]!.click();
  await vi.waitFor(() => expect(server.reads).toContain("/api/logout"), { timeout: 30_000, interval: 100 });
});

const COMMUNITY = "/api/public/community", FEED = "/api/feed";
const pages = [
  { route: "/", prompt: null },
  { route: "/#/publish", prompt: "Sign in to post" },
  { route: "/#/notifications", prompt: "Sign in to see notifications" },
];
const stalledReads = [
  { path: CONFIG, body: false, early: false },
  { path: CONFIG, body: true, early: true },
  { path: COMMUNITY, body: false, early: false },
  { path: COMMUNITY, body: true, early: true },
  { path: FEED, body: false, early: false },
  { path: FEED, body: true, early: false },
];
const cases = pages.flatMap((page) => stalledReads.map((read) => ({ ...page, ...read })));
test.each(cases)("$route retries a silent $path (body $body, preload $early)", async ({ route, prompt, path, body, early }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const asked: string[] = [];
  const count = (url: string) => asked.filter((read) => read === url).length;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  // Ignore abort so the old response can still arrive after the retry.
  async function read(url: string) {
    asked.push(url);
    const value = url === CONFIG
      ? { schema: "pirate.community-client-config/1", communityId: id, canonicalOrigin: location.origin }
      : url === COMMUNITY
        ? { communityId: id, name: count(url) === 1 ? "Old harbor" : "New harbor", posts: path === FEED ? undefined : [] }
        : { schema: "pirate.community-feed/1", communityId: id, posts: [] };
    if (url === path && count(url) === 1) {
      if (body) return new Response(new ReadableStream({
        async start(stream) {
          await held;
          stream.enqueue(new TextEncoder().encode(JSON.stringify(value)));
          stream.close();
        },
      }));
      await held;
    }
    return Response.json(value);
  }
  const stop = new AbortController();
  vi.stubGlobal("pirateEarlyReads", new Map(early ? [[path, { answer: read(path), stop, at: performance.now() }]] : []));
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    return [CONFIG, COMMUNITY, FEED].includes(url) ? read(url) : answer(input);
  });
  try {
    await open(route, { session: route === "/" ? "pending" : "out" });
    await turn();
    expect(server.reads).toContain("/api/session");
    if (route === "/") expect(server.release).toBeDefined();
    expect([count(CONFIG), count(COMMUNITY), count(FEED)]).toEqual([1, 1, path === FEED ? 1 : 0]);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(text()).not.toContain("Sign in to");
    expect(buttons("Try again")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await turn();
    expect(text()).toContain("Can’t connect");
    expect(text()).not.toContain("Sign in to");
    const [retry] = buttons("Try again");
    expect(retry).toBeInstanceOf(HTMLButtonElement);
    expect(retry.hasAttribute("disabled")).toBe(false);
    if (early) expect(stop.signal.aborted).toBe(true);

    server.session = "out";
    retry.click();
    await turn();
    expect([count(CONFIG), count(COMMUNITY), count(FEED)]).toEqual([2, 2, path === FEED ? 2 : 0]);
    expect(document.title).toBe("New harbor");
    if (prompt) expect(text()).toContain(prompt);
    release();
    await turn();
    expect(document.title).toBe("New harbor");
    if (prompt) expect(text()).toContain(prompt);
    expect(buttons("Try again")).toHaveLength(0);
  } finally {
    release();
    server.release?.();
    vi.unstubAllGlobals();
  }
});

test("no connection says so, in our words", async () => {
  await open("/#/community", { community: "offline" });
  await shows("Can’t connect");
  expect(text()).toContain("Check your connection.");
  expect(host.querySelector("#app-content")!.textContent).not.toMatch(RAW);
});

test.each([
  ["/wallet", "Sign in to see your wallet"],
  ["/#/account", "Sign in to see your profile"],
  ["/#/settings", "Sign in to change your settings"],
  ["/#/notifications", "Sign in to see notifications"],
  ["/#/publish", "Sign in to post"],
  ["/#/songs", "Sign in to see your songs"],
])("signed out on %s is calm, with one Sign in", async (url, title) => {
  await open(url);
  await shows(title);
  expect(marks()).toEqual(["calm"]);
  expect(buttons("Sign in")).toHaveLength(1);
});

test.each(["/#/songs", `/?study=${postId}`, `/?sing=${postId}`])(
  "a session that ends is said once, by the page itself, on %s", async (url) => {
    await open(url, { session: "in", sessionEnds: true });
    await shows("You were signed out");
    await turn(200);
    expect(document.body.textContent!.split("You were signed out")).toHaveLength(2);
    expect(buttons("Sign in")).toHaveLength(1);
  },
);

test("a refused session reads as signed out, with a way back in", async () => {
  await open("/#/account", { session: "refused" });
  await shows("Sign in to see your profile");
  expect(marks()).toEqual(["calm"]);
  expect(buttons("Sign in")).toHaveLength(1);
  expect(buttons("Try again")).toHaveLength(0);
});

test("a signed-out visitor still reads the public community", async () => {
  await open("/#/community");
  await shows("Harbor Lights");
  expect(marks()).toEqual([]);
});

test("nothing says Sign in while the session is being checked", async () => {
  await open("/#/notifications", { session: "pending" });
  await shows("Notifications");
  await vi.waitFor(() => expect(server.release).toBeDefined(), { timeout: 30_000 });
  await turn(200);
  expect(text()).not.toContain("Sign in");
  expect(host.querySelector("[data-list-skeleton]")).not.toBeNull();
  server.session = "out";
  server.release!();
  await shows("Sign in to see notifications");
});

test.each(["/#/notifications", "/wallet"])("nothing says Sign in on %s before the community answers", async (url) => {
  await open(url, { community: "slow" });
  await vi.waitFor(() => expect(server.reads).toContain("/api/session"), { timeout: 30_000 });
  await turn(200);
  expect(text()).not.toContain("Sign in to");
  expect(host.querySelector("[data-list-skeleton]")).not.toBeNull();
});

test("a practice link opens by itself once the community does", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  await open(`/?study=${postId}`, { community: "not-open" });
  for (let n = 0; n < 200 && !text().includes("Almost ready"); n++) await turn();
  server.community = "open";
  await vi.advanceTimersByTimeAsync(15_000);
  for (let n = 0; n < 400 && !text().includes("Sign in to study"); n++) await turn();
  expect(text()).toContain("Sign in to study");
  expect(host.querySelector(".live-study-overlay h1")!.textContent).toBe("Harbor Lights");
  expect(location.search).toBe(`?study=${postId}`);
});

test("a session that could not be checked is a failed load, not signed out", async () => {
  await open("/wallet", { session: "broken" });
  await shows("Couldn’t load your wallet");
  expect(text()).not.toContain("Sign in");
  expect(buttons("Try again")).toHaveLength(1);
});

test("where signing in is off there is no button to press", async () => {
  await open("/#/notifications", { signIn: false });
  await shows("Sign in to see notifications");
  await turn(200);
  expect(buttons("Sign in")).toHaveLength(0);
});

test("a signed-out practice link shows the song and one button", async () => {
  await open(`/?study=${postId}`);
  await shows("Sign in to study");
  expect(host.querySelector(".live-study-overlay h1")!.textContent).toBe("Harbor Lights");
  expect(buttons("Sign in to study")).toHaveLength(1);
});

test("a payment link does not say the post is unavailable while it loads", async () => {
  await open(`/#/live-payment/${"a".repeat(64)}`, { session: "pending" });
  await vi.waitFor(() => expect(server.release).toBeDefined(), { timeout: 30_000 });
  await turn(200);
  expect(text()).not.toContain("This isn’t here");
  expect(host.querySelector("[data-list-skeleton]")).not.toBeNull();
});

test("a practice link opens on the quick answer while the full one still waits for the chain", async () => {
  await open(`/?study=${postId}`, { fullAnswer: "waits" });
  await shows("Sign in to study");
  expect(host.querySelector(".live-study-overlay h1")!.textContent).toBe("Harbor Lights");
});

test("the quick answer never opens New post, whatever it says", async () => {
  await open("/#/publish", { fullAnswer: "waits", session: "in", publisher: true });
  await vi.waitFor(() => expect(server.reads).toContain("/api/capabilities/opening"), { timeout: 30_000, interval: 100 });
  await turn(200);
  expect(host.querySelectorAll("input, textarea")).toHaveLength(0);
});

test("a practice link to a missing song is one message with a way on", async () => {
  await open(`/?study=${id}`);
  await shows("This isn’t here");
  expect(marks()).toEqual(["calm"]);
  expect(text()).not.toContain("Harbor Lights");
  expect(buttons("Browse songs")).toHaveLength(1);
});

// A community with more songs than the feed lists. Ways a link can fail there:
// the older song reads as missing; a busy server reads as missing too; or the
// song is asked for again and again.
test("a practice link to a song older than the feed lists opens it", async () => {
  await open(`/?study=${olderId}`, { olderSong: "there" });
  await shows("First Tide");
  expect(text()).not.toContain("This isn’t here");
  expect(buttons("Sign in to study")).toHaveLength(1);
  await turn(200);
  expect(server.reads.filter((path) => path.endsWith(olderId))).toHaveLength(1);
});

test("a song page link to a song older than the feed lists shows the song", async () => {
  await open(`/#song-${olderId}`, { olderSong: "there" });
  await shows("First Tide");
  expect(text()).not.toContain("This post is gone");
});

test("an older song that cannot be read now is not called missing", async () => {
  await open(`/?sing=${olderId}`, { olderSong: "fails" });
  await shows("Couldn’t load this song");
  expect(text()).not.toContain("This isn’t here");
});

// The page also asks whether the link is a broadcast, and shows that on top of
// the song page. Neither of the two may call a song gone too early: not while the song is still read, nor after its read failed.
const askedForBroadcast = () => vi.waitFor(() =>
  expect(server.reads.some((path) => path.startsWith("/api/public/live/"))).toBe(true), { timeout: 30_000, interval: 100 });

test("a song page link is not gone while an older song is still being read", async () => {
  await open(`/#song-${olderId}`, { olderSong: "slow" });
  await askedForBroadcast();
  await turn(200);
  expect(text()).not.toContain("This post is gone");
  server.release!();
  await shows("First Tide");
});

test("a song page link to an older song that cannot be read now can be tried again", async () => {
  await open(`/#song-${olderId}`, { olderSong: "fails" });
  await askedForBroadcast();
  await shows("This post could not be loaded here.");
  await turn(200);
  expect(text()).not.toContain("This post is gone");
  // The button goes away while the song is read. If that fails again, the new
  // one has the focus, so the keyboard does not start from the top of the page.
  const tryAgain = () => buttons("Try again").find((button) => button.closest("[data-live-watch]"));
  const first = tryAgain()!;
  first.focus();
  first.click();
  await vi.waitFor(() => {
    expect(first.isConnected).toBe(false);
    expect(tryAgain()).toBeDefined();
    expect(document.activeElement === tryAgain()).toBe(true);
  }, { timeout: 5_000, interval: 50 });
  server.olderSong = "there";
  tryAgain()!.click();
  await shows("First Tide");
});

test.each([["removed", "removed"], ["unknown", undefined]] as const)("a song page link to a song that is %s says so", async (_, olderSong) => {
  await open(`/#song-${olderId}`, { olderSong });
  await shows("This post is gone");
  expect(buttons("Try again")).toHaveLength(0);
});

// A link does not say whether it names a song or a broadcast. Ways the wait can
// fail: it has the shape of a song; while the Live page's code loads, a
// broadcast is drawn as a song, or called gone where the feed does not list it; there is no way back; nothing is said to a screen reader; or the
// wait stays behind the page that follows it.
const holding = () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
};
const waiting = () => host.querySelector('[role="status"][aria-label="Loading post"]');
const canGoBack = () => host.querySelector('main button[aria-label^="Back"]') !== null;
/** Whatever was on the page at any moment, however short. */
function watchFor(wrong: Record<string, () => boolean>) {
  const seen = new Set<string>();
  const look = () => { for (const [name, there] of Object.entries(wrong)) if (there()) seen.add(name); };
  look();
  const observer = new MutationObserver(look);
  observer.observe(host, { childList: true, subtree: true, characterData: true });
  return () => { look(); observer.disconnect(); return [...seen]; };
}
const songShape = () => host.querySelector("main[data-public-post-state] [data-list-skeleton-row]") !== null;
const songPage = () => host.querySelector('main[data-public-post-state="content"]') !== null;
const gone = () => text().includes("This post is gone");

test.each([
  ["a Live", { live: "live" }],
  ["a replay", { live: "ended" }],
  ["a Live that the feed does not list", { live: "live", unlisted: true }],
] as const)("a link to %s never shows a song page first", async (_, broadcast) => {
  const feed = holding(), code = holding();
  let asked = false;
  vi.doMock("../src/media/live-watch.tsx", async () => {
    asked = true;
    await code.held;
    return vi.importActual("../src/media/live-watch.tsx");
  });
  try {
    await open(`/#song-${liveId}`, { ...broadcast, held: feed.held });
    const wrong = watchFor({ "the shape of a song": songShape, "a song page": songPage, "This post is gone": gone });
    await vi.waitFor(() => expect(host.querySelector("main")).not.toBeNull(), { timeout: 30_000, interval: 50 });
    await turn(200);
    const beforeFeed = { waiting: waiting() !== null, canGoBack: canGoBack() };
    feed.release();
    await vi.waitFor(() => expect(asked).toBe(true), { timeout: 30_000, interval: 50 });
    await turn(200);
    const beforeCode = { waiting: waiting() !== null, canGoBack: canGoBack() };
    code.release();
    await vi.waitFor(() =>
      expect(host.querySelector(`[data-live-watch][data-live-broadcast-state="${broadcast.live}"]`)).not.toBeNull(),
    { timeout: 30_000, interval: 50 });
    expect(wrong()).toEqual([]);
    expect(beforeFeed).toEqual({ waiting: true, canGoBack: true });
    expect(beforeCode).toEqual({ waiting: true, canGoBack: true });
    expect(host.querySelector("main[data-public-post-state]")).toBeNull();
  } finally {
    code.release();
    vi.doUnmock("../src/media/live-watch.tsx");
  }
});

test("a link to a listed song waits the same way, then shows the song", async () => {
  const feed = holding();
  await open(`/#song-${postId}`, { held: feed.held });
  const wrong = watchFor({ "the shape of a song": songShape, "This post is gone": gone });
  await vi.waitFor(() => expect(waiting()).not.toBeNull(), { timeout: 30_000, interval: 50 });
  expect(canGoBack()).toBe(true);
  feed.release();
  await shows("Harbor Lights");
  expect(waiting()).toBeNull();
  expect(host.querySelector("[data-live-watch]")).toBeNull();
  expect(wrong()).toEqual([]);
});

// The opening answer can show Home. It cannot let a member post. A transport
// may ignore abort and deliver old permission after the member has tried again.
test.each(["headers", "body", "superseded"])("New post bounds the full permissions read (%s)", async (phase) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first: AbortSignal | null | undefined, count = 0;
  const permission = { schema: "pirate.community-capabilities/1", upload: true, publication: true };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    if (path === "/api/capabilities/opening") return Response.json(permission);
    if (path === "/api/media/feed") return Response.json({ version: "pirate.community-media/1", items: [], cursor: null });
    if (path !== "/api/capabilities") return answer(input);
    if (++count > 1) return Response.json({ ...permission, upload: false, publication: false, waiting: true });
    first = init?.signal;
    if (phase === "body") return new Response(new ReadableStream({
      async start(stream) {
        await held;
        stream.enqueue(new TextEncoder().encode(JSON.stringify(permission)));
        stream.close();
      },
    }));
    await held;
    return Response.json(permission);
  });
  try {
    const superseded = phase === "superseded";
    await open(superseded ? "/#/publish" : "/", {
      session: "in", publisher: true, community: superseded ? "broken" : "open",
    });
    await turn(200);
    if (!superseded) {
      expect(document.title).toBe("Harbor Collective");
      history.pushState(null, "", "/#/publish");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await turn(200);
      await vi.advanceTimersByTimeAsync(24_999);
      expect(text()).toContain("Loading composer");
      expect(buttons("Try again")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await turn();
      expect(text()).not.toContain("Loading composer");
      expect(first?.aborted).toBe(true);
    }
    expect(count).toBe(1);
    expect(host.querySelectorAll("input, textarea")).toHaveLength(0);
    expect(buttons("Try again")).toHaveLength(1);
    server.community = "open";
    buttons("Try again")[0].click();
    await turn(200);
    expect(count).toBe(2);
    expect(first?.aborted).toBe(true);
    expect(text()).toContain("Posting comes back by itself.");
    release();
    await turn();
    expect(text()).toContain("Posting comes back by itself.");
    expect(host.querySelectorAll("input, textarea")).toHaveLength(0);
  } finally {
    release();
    vi.unstubAllGlobals();
  }
});
