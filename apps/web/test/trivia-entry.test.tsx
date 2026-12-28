// @vitest-environment-options {"url":"https://community.invalid/"}
// The installed app: what an owner, a member and a site without trivia see.
import { afterEach, expect, test, vi } from "vitest";
import { flush } from "solid-js";

// Use the same cold application mount budget as song-entry.test.tsx.
vi.setConfig({ testTimeout: 60_000 });

const id = (digit: string) => "0x" + digit.repeat(64);
const communityId = id("1"), postId = id("2"), authorId = id("3");
const soon = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

async function open(hash: string, site: { operator: boolean; trivia?: { ready: boolean } }) {
  vi.resetModules();
  const root = document.body.appendChild(document.createElement("div"));
  root.id = "app";
  history.replaceState(null, "", "/" + hash);
  vi.stubGlobal("scrollTo", vi.fn());
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value() {} });
  const posts = [{
    manifest: { schema: "pirate.community-post/3", postId, authorId: id("4"), title: "High tide", language: "en", rating: "general" },
    audioUrl: "/api/public/posts/" + postId + "/audio", transactionHash: id("5"),
    postUrl: "/#song-" + postId, practice: { chainId: 6343, postsContract: "0x" + "7".repeat(40) },
  }];
  const trivia: string[] = [];
  vi.stubGlobal("fetch", (async (input, init = {}) => {
    const path = String(input);
    if (path.startsWith("/api/trivia")) {
      trivia.push((init.method ?? "GET") + " " + path);
      if (!site.trivia) return Response.json({ error: "not_found" }, { status: 404 });
      if (path === "/api/trivia") return Response.json(site.trivia);
      if (path.startsWith("/api/trivia/songs/")) return Response.json({ revision: "a".repeat(64), state: "none", linked: false });
      return Response.json({ generation: 0, requestId: null, saved: null });
    }
    switch (path) {
      case "/.well-known/pirate-client.json":
        return Response.json({ schema: "pirate.community-client-config/1", communityId, canonicalOrigin: location.origin,
          apiBase: "/api", protocolVersions: [5], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [] });
      case "/api/public/community": return Response.json({ communityId, name: "Harbor", posts, livePosts: [] });
      case "/api/feed": return Response.json({ schema: "pirate.community-feed/1", communityId, posts });
      case "/api/capabilities":
        return Response.json({ schema: "pirate.community-capabilities/1", signIn: true, policyVersion: "fixture" });
      case "/api/session":
        return Response.json({ authenticated: true, communityId, authorId, csrf: "fixture", expiresInMs: 600_000,
          mossAddress: "0x" + "6".repeat(40), creator: null, pendingConnection: null, publicResults: "unavailable",
          publisher: site.operator, operator: site.operator });
      default: return Response.json({}, { status: 404 });
    }
  }) satisfies typeof fetch);
  dispose = (await import("../src/live/entry.tsx")).disposeApplication;
  return { root, trivia };
}
async function menu(root: HTMLElement) {
  await soon(() => expect(root.querySelector('[aria-label="Post options"]')).toBeTruthy());
  const node = root.querySelector<HTMLElement>('[aria-label="Post options"]')!;
  node.focus();
  const init = { key: "Enter", bubbles: true, cancelable: true };
  node.dispatchEvent(new KeyboardEvent("keydown", init));
  node.dispatchEvent(new KeyboardEvent("keyup", init));
  flush();
  await soon(() => expect(document.querySelector('[role="menuitem"]')).toBeTruthy());
  return () => [...document.querySelectorAll('[role="menuitem"]')].map(entry => entry.textContent!.trim());
}

test("an owner with both connections finds Add trivia between Edit song and Withdraw song", async () => {
  const { root, trivia } = await open("#song-" + postId, { operator: true, trivia: { ready: true } });
  await soon(() => expect(trivia).toContain("GET /api/trivia/songs/" + postId));
  const labels = await menu(root);
  await soon(() => expect(labels()).toContain("Add trivia"));
  const at = labels().indexOf("Add trivia");
  expect([labels()[at - 1], labels()[at + 1]]).toEqual(["Edit song", "Withdraw song"]);
});

test.each([
  ["a member", { operator: false, trivia: { ready: true } }, []],
  ["an owner without the connections", { operator: true, trivia: { ready: false } }, ["GET /api/trivia"]],
  ["an owner of a site without trivia", { operator: true }, ["GET /api/trivia"]],
])("%s sees no trivia on the song", async (_, site, reads) => {
  const { root, trivia } = await open("#song-" + postId, site);
  const labels = await menu(root);
  await soon(() => expect(labels().length).toBeGreaterThan(0));
  if (site.operator) await soon(() => expect(trivia).toEqual(reads));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(labels().join()).not.toMatch(/trivia/i);
  expect(root.textContent).not.toMatch(/trivia/i);
  expect(trivia).toEqual(reads);
});

test("an owner opens each connection by its address", async () => {
  const { root } = await open("#/manage/genius", { operator: true, trivia: { ready: false } });
  await soon(() => expect(root.querySelector("input[type=password]")).toBeTruthy());
  expect(root.textContent).toContain("Client access token");
  const router = [...root.querySelectorAll("button, a")].find(node => node.textContent?.startsWith("OpenRouter")) as HTMLElement;
  router.click();
  await soon(() => expect(root.textContent).toContain("OpenRouter key"));
  expect(location.hash).toBe("#/manage/openrouter");
  expect(root.textContent).not.toContain("Client access token");
});

test.each([["a member", { operator: false, trivia: { ready: true } }], ["a site without trivia", { operator: true }]])(
  "Management does not exist for %s", async (_, site) => {
    const { root } = await open("#/manage/genius", site);
    await soon(() => expect(root.textContent).toMatch(/not found|isn’t|doesn’t|can’t/i));
    expect(root.querySelector("input[type=password]")).toBeNull();
    expect(root.textContent).not.toMatch(/Genius|OpenRouter/);
  });
