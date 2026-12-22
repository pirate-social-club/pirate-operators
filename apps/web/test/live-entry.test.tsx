// Going live, through the real app entry with only HTTP stubbed. Ways this can
// fail:
//  1. A live host who can post has no way to choose Live.
//  2. Live is offered inside the song form, or to someone who is not the host.
//  3. The broadcast sits inside the composer, so a composer refusal stops it.
//  4. A session check that fails for a passing reason signs the member out and
//     stops the camera, or a real refusal does not.
//  5. Going live and back loses the song the host had begun.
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
  /** How the next session reads fail, if they do. */
  session?: number | "offline";
};
let host: HTMLElement;
let dispose: (() => void) | undefined;

async function answer(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (url.pathname === "/api/session") {
    server.sessionReads++;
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
  if (url.pathname === "/api/feed") return Response.json({ schema: "pirate.community-feed/1", communityId: id, posts: [] });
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

async function open(set: Partial<typeof server> = {}) {
  server = { liveHost: true, publisher: true, sessionReads: 0, ...set };
  history.replaceState(null, "", "/#/publish");
  host = document.body.appendChild(document.createElement("div"));
  host.id = "app";
  vi.resetModules();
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
const broadcast = () => host.querySelector("[data-live-broadcast]");

beforeEach(() => {
  vi.stubGlobal("fetch", answer);
  // jsdom has no saved storage or locks for the composer.
  const platform = browser().platform();
  vi.stubGlobal("indexedDB", platform.indexedDB);
  Object.defineProperty(navigator, "locks", { configurable: true, value: platform.locks });
  // No camera here; a browser refuses it after a moment.
  Object.defineProperty(navigator, "mediaDevices", { configurable: true,
    value: { getUserMedia: async () => { throw new DOMException("None", "NotFoundError"); } } });
  localStorage.clear();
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
  const shown = await until(broadcast);
  expect(host.querySelector('input[aria-label="Choose a song file"]')).toBeNull();

  // The composer would now be refused: this member may no longer post.
  server.publisher = false;
  const before = server.sessionReads;
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await until(() => server.sessionReads > before);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(broadcast()).toBe(shown);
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
  return await until(broadcast);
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

test("back from the broadcast the host is on New post, and Song returns to the draft", async () => {
  await open();
  await until(() => button("Live"));
  const field = <T extends Element>(selector: string) => host.querySelector<T>(selector);
  const press = (label: string) => field<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
  const picker = () => field<HTMLInputElement>('input[aria-label="Choose a song file"]');
  Object.defineProperty(picker()!, "files", { configurable: true, value: [mp3("master")] });
  picker()!.dispatchEvent(new Event("change", { bubbles: true }));
  const title = await until(() => field<HTMLTextAreaElement>("#song-track-title"));
  title.value = "Tonight";
  title.dispatchEvent(new Event("input", { bubbles: true }));

  // Out to the community and back to posting, then live and out again.
  press("Close composer");
  await until(() => !field("#song-track-title"));
  location.hash = "#/publish";
  (await until(() => button("Live"))).click();
  await until(broadcast);
  (await until(() => field<HTMLButtonElement>('button[aria-label="Close live setup"]'))).click();
  await until(() => !broadcast() && button("Live"));
  expect(text()).toContain("New post");
  expect(picker()).toBeNull();

  press("Post a song");
  await until(() => field<HTMLTextAreaElement>("#song-track-title")?.value === "Tonight");
});
