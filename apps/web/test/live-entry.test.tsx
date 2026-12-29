// Going live, through the real app entry with only HTTP stubbed. Ways this can
// fail:
//  1. A live host who can post has no way to choose Live.
//  2. Live is offered inside the song form, or to someone who is not the host.
//  3. The broadcast sits inside the composer, so a composer refusal stops it.
//  4. A session check that fails for a passing reason signs the member out and
//     stops the camera, or a real refusal does not.
//  5. Going live and back loses the song the host had begun.
//  6. A broadcast given to a host who could not post is taken away once they
//     can, or a host is put into one before the community has said.
//  7. The broadcast's close does nothing.
//  8. The reads Home waits for leave only once the page is built, leave twice,
//     or a failure of the first ones cannot be tried again.
//  9. The wallet page loads for ever when the community fails after the
//     capabilities have been answered.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { browser, mp3 } from "./support/song-post.tsx";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const id = "0x" + "1".repeat(64);
const author = "0x" + "3".repeat(64);
const CONFIG = "/.well-known/pirate-client.json";

let server: {
  liveHost: boolean;
  publisher: boolean;
  sessionReads: number;
  firstSession?: Promise<void>;
  /** How the next session reads fail, if they do. */
  session?: number | "offline";
  /** Held until the community says what members may post. */
  capabilities?: Promise<void>;
  /** How many reads of the community fail before one is answered. */
  communityFailures?: number;
  /** Held until the community is read, or fails to be. */
  community?: Promise<void>;
  /** Whether /api/feed responds with X-Pirate-Public-Stale: 1. */
  feedStale?: boolean;
};
/** Every path asked for, in order. */
let asked: string[] = [];
const times = (path: string) => asked.filter((entry) => entry === path).length;
let cameraAsks = 0;
let host: HTMLElement;
let dispose: (() => void) | undefined;

async function answer(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  asked.push(url.pathname);
  if (url.pathname === "/api/public/community") await server.community;
  if (url.pathname === "/api/public/community" && server.communityFailures) {
    server.communityFailures--;
    throw new TypeError("Failed to fetch");
  }
  if (url.pathname === "/api/session") {
    server.sessionReads++;
    if (server.sessionReads === 1 && server.firstSession) await server.firstSession;
    if (server.session === "offline") throw new TypeError("Failed to fetch");
    if (server.session) return Response.json({ error: "refused" }, { status: server.session });
    return Response.json({ authenticated: true, authorId: author, mossAddress: "0x" + "4".repeat(40),
      csrf: "c", creator: null, pendingConnection: null, publicResults: "on",
      publisher: server.publisher, liveHost: server.liveHost });
  }
  if (url.pathname === CONFIG)
    return Response.json({ schema: "pirate.community-client-config/1", communityId: id, canonicalOrigin: location.origin,
      apiBase: "/api", protocolVersions: [5], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [] });
  if (url.pathname === "/api/public/community") return Response.json({ communityId: id, name: "Harbor Collective", posts: [] });
  if (url.pathname === "/api/live/posts")
    return Response.json({ schema: "pirate.community-live-posts/1", communityId: id, livePosts: [] });
  if (url.pathname === "/api/feed")
    return Response.json(
      { schema: "pirate.community-feed/1", communityId: id, posts: [] },
      server.feedStale ? { headers: { "X-Pirate-Public-Stale": "1" } } : undefined,
    );
  if (url.pathname === "/api/capabilities") await server.capabilities;
  if (url.pathname === "/api/capabilities")
    return Response.json({ schema: "pirate.community-capabilities/1", signIn: true, upload: true, publication: true,
      policyVersion: "pirate-owner-catalog/2026-11-13/1" });
  if (url.pathname === "/api/profile/owner")
    return Response.json({ schema: "pirate.community-profile-owner/1", communityId: id, accountId: "22222222-2222-4222-8222-222222222222",
      capabilities: { metadata: true, handles: false, publicMedia: false },
      profile: { schema: "pirate.community-profile/1", communityId: id, authorId: author, revision: 0,
        displayName: null, bio: null, avatarRef: null, coverRef: null } });
  if (url.pathname === "/api/uploads") return Response.json({ uploads: [] });
  return Response.json({ error: "not_found" }, { status: 404 });
}

async function open(set: Partial<typeof server> = {}, path = "/#/publish") {
  server = { liveHost: true, publisher: true, sessionReads: 0, ...set };
  history.replaceState(null, "", path);
  host = document.body.appendChild(document.createElement("div"));
  host.id = "app";
  vi.resetModules();
  if (path.startsWith("/posts/")) {
    vi.stubGlobal("pirateEarlyReads", undefined);
    await import("../src/live/early-reads.ts");
  }
  const app = await import("../src/live/entry.tsx");
  dispose = app.disposeApplication;
}

const text = () => host.textContent ?? "";
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((node) => node.textContent!.trim() === name);
const until = <T,>(check: () => T) =>
  vi.waitFor(() => {
    const value = check();
    if (!value) throw new Error(`Still waiting: ${text()}`);
    return value;
  }, { timeout: 90_000, interval: 100 });
/** Going live, from its title on. */
const broadcast = () => host.querySelector("[data-live-title], [data-live-broadcast]");
/** Names the live, after which its camera opens. */
async function toCamera() {
  const title = await until(() => host.querySelector<HTMLInputElement>('input[aria-label="Live title"]'));
  expect(cameraAsks).toBe(0);
  title.value = "Tonight, live";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await until(() => button("Continue")?.disabled === false);
  button("Continue")!.click();
  return await until(() => host.querySelector("[data-live-broadcast]"));
}

beforeEach(() => {
  vi.stubGlobal("fetch", answer);
  // jsdom has no saved storage or locks for the composer.
  const platform = browser().platform();
  vi.stubGlobal("indexedDB", platform.indexedDB);
  Object.defineProperty(navigator, "locks", { configurable: true, value: platform.locks });
  // No camera here; a browser refuses it after a moment.
  Object.defineProperty(navigator, "mediaDevices", { configurable: true,
    value: { getUserMedia: async () => { cameraAsks++; throw new DOMException("None", "NotFoundError"); } } });
  localStorage.clear();
  cameraAsks = 0;
  asked = [];
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  Reflect.deleteProperty(navigator, "locks");
  Reflect.deleteProperty(navigator, "mediaDevices");
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

test("a live host picks Live from New post, and the composer cannot take the broadcast down", async () => {
  await open();
  const live = await until(() => button("Live"));
  expect(text()).toContain("New post");
  expect(broadcast()).toBeNull();
  live.click();
  const shown = await toCamera();
  expect(host.querySelector('input[aria-label="Choose a song file"]')).toBeNull();

  // The composer would now be refused: this member may no longer post.
  server.publisher = false;
  const before = server.sessionReads;
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await until(() => server.sessionReads > before);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(broadcast()).toBe(shown);
});

test("on a computer the title of a live keeps the row of kinds, and another kind opens its form", async () => {
  await open();
  (await until(() => button("Live"))).click();
  await until(() => broadcast());
  expect(host.querySelector("[data-post-page] h1")!.textContent!.trim()).toBe("New post");
  const kind = (name: string) => host.querySelector<HTMLButtonElement>(`[data-post-kind="${name}"]`);
  expect(kind("live")!.getAttribute("aria-pressed")).toBe("true");
  const title = () => host.querySelector<HTMLInputElement>('input[aria-label="Live title"]');
  (await until(title)).value = "Tonight, live";
  title()!.dispatchEvent(new Event("input", { bubbles: true }));
  kind("song")!.click();
  await until(() => host.querySelector("#song-track-title"));
  expect(broadcast()).toBeNull();
  expect(kind("song")!.getAttribute("aria-pressed")).toBe("true");
  kind("live")!.click();
  await until(() => title()?.value === "Tonight, live");
  expect(cameraAsks).toBe(0);
  // Closing it is not a look at another kind: the next live starts empty.
  button("Cancel")!.click();
  await until(() => !broadcast());
  (await until(() => button("Live"))).click();
  expect((await until(title)).value).toBe("");
});

/** The browser restores the page, and the app reads the session again. */
async function recheck() {
  const before = server.sessionReads;
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await until(() => server.sessionReads > before);
  await new Promise((resolve) => setTimeout(resolve, 100));
}
async function live() {
  await open();
  (await until(() => button("Live"))).click();
  return await toCamera();
}

test("a session check that cannot be made keeps the host signed in and broadcasting; a 401 signs out", async () => {
  const shown = await live();
  for (const failure of [500, 503, "offline"] as const) {
    server.session = failure;
    await recheck();
    expect(broadcast()).toBe(shown);
    expect(button("Sign in")).toBeUndefined();
  }
  server.session = 401;
  await recheck();
  await until(() => !broadcast());
  await until(() => button("Sign in"));
});

test("a 403 session check is not kept", async () => {
  await live();
  server.session = 403;
  await recheck();
  await until(() => !broadcast());
});

test("someone who is not the live host is offered no Live", async () => {
  await open({ liveHost: false });
  await until(() => host.querySelector("#song-track-title"));
  expect(button("Live")).toBeUndefined();
  expect(broadcast()).toBeNull();
});

test("back from the broadcast the host is on New post, with the draft still in the form", async () => {
  await open();
  await until(() => button("Live"));
  const field = <T extends Element>(selector: string) => host.querySelector<T>(selector);
  const picker = () => field<HTMLInputElement>('input[aria-label="Upload audio"]');
  Object.defineProperty(picker()!, "files", { configurable: true, value: [mp3("master")] });
  picker()!.dispatchEvent(new Event("change", { bubbles: true }));
  const title = await until(() => field<HTMLInputElement>("#song-track-title"));
  title.value = "Tonight";
  title.dispatchEvent(new Event("input", { bubbles: true }));

  // Out to the community and back to posting, then live and out again.
  button("Cancel")!.click();
  await until(() => !field("#song-track-title"));
  location.hash = "#/publish";
  (await until(() => button("Live"))).click();
  await toCamera();
  (await until(() => field<HTMLButtonElement>('button[aria-label="Close live setup"]'))).click();
  await until(() => !broadcast() && button("Live"));
  expect(text()).toContain("New post");
  await until(() => field<HTMLInputElement>("#song-track-title")?.value === "Tonight");
});

const closeLive = async () =>
  (await until(() => host.querySelector<HTMLButtonElement>('button[aria-label="Close live setup"]'))).click();

test("a host who could not post keeps the broadcast when they can, and it still closes", async () => {
  await open({ publisher: false });
  const shown = await toCamera();
  server.publisher = true;
  await recheck();
  expect(broadcast()).toBe(shown);
  await closeLive();
  await until(() => !broadcast());
  expect(location.hash).toBe("#/community");
});

test("a broadcast chosen from New post closes even when the host can no longer post", async () => {
  const shown = await live();
  server.publisher = false;
  await recheck();
  expect(broadcast()).toBe(shown);
  await closeLive();
  await until(() => !broadcast());
  expect(location.hash).toBe("#/community");
});

test("a host is not put into a broadcast before the community says what may be posted", async () => {
  let say!: () => void;
  await open({ capabilities: new Promise<void>((resolve) => { say = resolve; }) });
  await until(() => server.sessionReads);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(broadcast()).toBeNull();
  say();
  await until(() => button("Live"));
  expect(text()).toContain("New post");
  expect(broadcast()).toBeNull();
  expect(cameraAsks).toBe(0);
});

test("the two public reads leave while the page is built, and each is asked for once", async () => {
  await open();
  await until(() => button("Live"));
  // The first load asks for the session and the capabilities before it turns to
  // the public reads, so these are ahead only if they left before it started.
  const first = (path: string) => asked.indexOf(path);
  for (const early of [CONFIG, "/api/public/community"]) {
    expect(first(early)).toBeGreaterThanOrEqual(0);
    expect(first(early)).toBeLessThan(first("/api/session"));
    expect(first(early)).toBeLessThan(first("/api/capabilities"));
    expect(times(early)).toBe(1);
  }
});

test("a failed early read gives the usual page, and Try again reads anew", async () => {
  await open({ communityFailures: 1 });
  const again = await until(() => button("Try again"));
  expect(times("/api/public/community")).toBe(1);
  again.click();
  await until(() => button("Live"));
  expect(times("/api/public/community")).toBe(2);
  expect(times(CONFIG)).toBe(2);
});

test("a failed community can be retried while the first session read is still pending", async () => {
  let answer!: () => void;
  await open({ communityFailures: 1, firstSession: new Promise<void>((resolve) => { answer = resolve; }) });
  try {
    const again = await until(() => button("Try again"));
    expect(again.disabled).toBe(false);
    again.click();
    await until(() => button("Live"));
    expect(times("/api/public/community")).toBe(2);
    expect(server.sessionReads).toBe(2);
  } finally {
    answer();
  }
});

test("a community that could not be read puts no host into a broadcast", async () => {
  // The community fails first, and the capabilities are answered after it.
  let say!: () => void;
  await open({ communityFailures: 1, capabilities: new Promise<void>((resolve) => { say = resolve; }) });
  const again = await until(() => button("Try again"));
  say();
  await new Promise((resolve) => setTimeout(resolve, 500));
  again.click();
  await until(() => button("Live"));
  expect(text()).toContain("New post");
  expect(broadcast()).toBeNull();
  expect(cameraAsks).toBe(0);
});

test("the wallet page stops loading when the community fails after the capabilities are answered", async () => {
  let fail!: () => void;
  await open({ communityFailures: 1, community: new Promise<void>((resolve) => { fail = resolve; }) }, "/wallet");
  await until(() => times("/api/capabilities") === 1 && text().includes("Loading wallet…"));
  await new Promise((resolve) => setTimeout(resolve, 500));
  fail();
  await until(() => !text().includes("Loading wallet…") && button("Try again"));
});

test.each(["ready", "stalled"])("a shared watch keeps its player and existing session with a %s community read", async state => {
  // Consume the optional page contract, including on a branch predating its UI.
  let attached: ReturnType<typeof import("../src/live/live-chat-client.ts").createLiveChat> | undefined;
  vi.doMock("../src/media/live-watch.tsx", () => ({
    LiveWatchPage(props: { chat?: typeof attached }) {
      attached = props.chat;
      return document.createElement("video");
    },
  }));
  try {
    await open(state === "stalled" ? { community: new Promise<void>(() => {}) } : {}, "/posts/tonight/");
    const player = await until(() => host.querySelector("video"));
    expect(server.sessionReads).toBe(0);
    expect(attached?.access()).toBe("signed-out");
    attached!.signIn();
    await vi.waitFor(() => expect(attached?.access()).toBe("ready"), { timeout: 3000 });
    expect(server.sessionReads).toBe(1);
    expect(host.querySelector("video")).toBe(player);
    expect(asked.some(path => path.startsWith("/api/live-chat/"))).toBe(false);
  } finally {
    vi.doUnmock("../src/media/live-watch.tsx");
  }
});

test("automatic feed refresh shows the waiting notice on X-Pirate-Public-Stale and clears it when fresh again", async () => {
  let perfOffset = 0;
  const realPerfNow = performance.now.bind(performance);
  const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => realPerfNow() + perfOffset);
  try {
    await open({ feedStale: false }, "/");
    await until(() => text().includes("Harbor Collective"));
    expect(text()).not.toContain("Waiting for the network");

    server.feedStale = true;
    perfOffset += 20_000;
    await until(() => times("/api/feed") >= 1 && text().includes("Waiting for the network"));

    server.feedStale = false;
    perfOffset += 20_000;
    await until(() => times("/api/feed") >= 2 && !text().includes("Waiting for the network"));
  } finally {
    perfSpy.mockRestore();
  }
});
