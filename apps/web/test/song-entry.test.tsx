// Exercise the automatic entry. A linked song can lose either input at boot,
// Back can replace the draft, and a launch or late poll must never approve it.
import { afterEach, expect, test, vi } from "vitest";
import type { SongLeaderboardSource } from "../src/shell/interfaces.ts";

const qr = vi.hoisted(() => vi.fn(async (_url: string, _options: { width: number; margin: number }) => "data:image/png;base64,AA=="));
vi.mock("qrcode", () => ({ default: { toDataURL: qr } }));
vi.setConfig({ testTimeout: 60_000 });

const id = (digit: string) => "0x" + digit.repeat(64);
const communityId = id("1"), postId = id("2"), authorId = id("3");
const scope = { chainId: 6343, posts: "0x" + "4".repeat(40), communityId, postId,
  transactionHash: id("5"), viewerId: authorId };
const link = "veros://verify?action=verify";
const row = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Leaderboard"]');
const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Add a comment"]')!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const action = (label: string) => [...dialog()!.querySelectorAll("button")]
  .find(button => (button.getAttribute("aria-label") ?? button.textContent.trim()) === label)!;
const soon = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  qr.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

async function mount(mode: "desktop" | "board" | "phone" | "disabled" | "unsafe") {
  vi.resetModules();
  const root = document.body.appendChild(document.createElement("div"));
  root.id = "app";
  history.replaceState(null, "", "/#song-" + postId);
  const original = location.href;
  const requests: Record<string, unknown>[] = [], events: string[] = [];
  const comments: object[] = [];
  let verified = false;
  let complete!: () => void;
  const poll = new Promise<void>(resolve => { complete = resolve; });
  const openApp = vi.fn();
  const read = vi.fn(async (_signal: AbortSignal) => ({
    kind: "ready" as const, rows: [{ rank: 1, current: 0, handle: "crew.pirate" }],
  }));
  const source = vi.fn<SongLeaderboardSource>(() => ({
    scope, verified: true as const, expiresAt: Date.now() + 60_000, read,
  }));
  const transport: typeof fetch = async (path, options) => {
    if (String(path) !== "/api/posts/" + postId + "/engagement") throw new Error("Unexpected verification path");
    const command = JSON.parse(String(options?.body));
    requests.push(command);
    events.push(command.verification ?? "send");
    if (command.verification === "open") return Response.json(verified ? { state: "complete" }
      : { state: "pending", launchUrl: mode === "unsafe" ? link + "&extra=unexpected" : link });
    if (command.verification === "poll") {
      await poll; // Ignore abort deliberately.
      verified = true;
      return Response.json({ state: "complete" });
    }
    if (command.verification === "cancel") return Response.json({ state: "cancelled" });
    const targetId = String(comments.length + 1);
    comments.push({ id: targetId, parentId: null, body: command.body, authorId, handle: null,
      createdAt: 1800000000000, score: 0, viewerVote: null, voteVersion: 0, moderation: null });
    return Response.json({ requestId: command.requestId, targetId });
  };
  const fetchPage: typeof fetch = async (path, options) => {
    const url = new URL(String(path), location.href);
    switch (url.pathname) {
      case "/.well-known/pirate-client.json":
        return Response.json({ schema: "pirate.community-client-config/1", communityId, canonicalOrigin: location.origin,
          apiBase: "/api", protocolVersions: [5], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [] });
      case "/api/public/community": return Response.json({ communityId, name: "Harbor", posts: [], livePosts: [] });
      case "/api/feed": return Response.json({ schema: "pirate.community-feed/1", communityId, posts: [] });
      case "/api/public/posts/" + postId:
        return Response.json({ manifest: { schema: "pirate.community-post/3", postId, authorId,
          title: "High tide", language: "en", rating: "general" }, audioUrl: url.pathname + "/audio",
          transactionHash: scope.transactionHash, postUrl: "/#song-" + postId,
          practice: { chainId: scope.chainId, postsContract: scope.posts } });
      case "/api/capabilities":
        return Response.json({ schema: "pirate.community-capabilities/1", signIn: true, policyVersion: "fixture" });
      case "/api/session":
        return Response.json({ authenticated: true, communityId, authorId, csrf: "fixture", mossAddress: "0x" + "6".repeat(40),
          creator: null, pendingConnection: null, publicResults: "off", publisher: false });
      case "/api/posts/" + postId + "/engagement":
        if (options?.method === "POST") {
          if (JSON.parse(String(options.body)).verification) throw new Error("Verification bypassed simulation");
          return transport(path, options);
        }
        if (requests.length) events.push(verified ? "verified" : "verify");
        return Response.json({ communityId, postId, viewer: { authorId, access: verified ? "verified" : "verify" },
          score: 0, viewerVote: null, voteVersion: 0, comments, commentCount: comments.length, nextCursor: null });
    }
    return Response.json({}, { status: 404 });
  };
  vi.stubGlobal("fetch", fetchPage);
  vi.stubGlobal("scrollTo", vi.fn());
  if (mode !== "disabled") {
    const { songSimulations } = await import("../src/live/song-entry.ts");
    if (mode === "phone") vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
    songSimulations.set(root, {
      songVerification: mode === "board" ? undefined : { transport, simulateOpenApp: openApp },
      songLeaderboardSource: mode === "desktop" || mode === "board" ? source : undefined,
    });
  }
  dispose = (await import("../src/live/entry.tsx")).disposeApplication;
  const fill = async (value: string) => {
    await soon(() => expect(input()?.readOnly).toBe(false));
    input().value = value;
    input().dispatchEvent(new Event("input", { bubbles: true }));
    await soon(() => expect(input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false));
  };
  const submit = () => {
    const form = input().form!;
    for (let i = 0; i < 2; i++) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  };
  return { root, original, requests, events, complete, openApp, source, read, fill, submit };
}

test("linked song, board Back, desktop scan and the next comment share one mounted discussion", async () => {
  const page = await mount("desktop");
  await page.fill("First draft");
  await soon(() => expect(row()?.textContent).toContain("crew.pirate"));
  expect(page.source).toHaveBeenCalledWith(scope);
  const form = input().form, reads = page.read.mock.calls.length;
  row()!.click();
  await soon(() => expect(dialog()?.textContent).toContain("High tide"));
  action("Back").click();
  await soon(() => expect(dialog()).toBeNull());
  expect(page.read).toHaveBeenCalledTimes(reads);
  expect(location.href).toBe(page.original);
  expect(input().form).toBe(form);
  expect(input().value).toBe("First draft");
  page.submit();
  await soon(() => expect(dialog()?.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA=="));
  expect(qr).toHaveBeenCalledWith(link, { width: 672, margin: 2 });
  expect(page.openApp).not.toHaveBeenCalled();
  expect(input().readOnly).toBe(true);
  expect(page.events).toEqual(["open", "poll"]);
  page.complete();
  await soon(() => expect(page.root.textContent).toContain("First draft"));
  const command = { kind: "comment", parentId: null, body: "First draft", communityId, authorId,
    requestId: page.requests[0]!.requestId };
  expect(command.requestId).toEqual(expect.any(String));
  expect(page.requests).toEqual([{ ...command, verification: "open" }, { ...command, verification: "poll" }, command]);
  await page.fill("Next draft");
  page.submit();
  await soon(() => expect(page.root.textContent).toContain("Next draft"));
  expect(page.requests[3]!.requestId).not.toBe(command.requestId);
  expect(page.events).toEqual(["open", "poll", "verified", "send", "verified", "open", "verified", "send", "verified"]);
  expect(qr).toHaveBeenCalledOnce();
  expect(location.href).toBe(page.original);
});

test.each(["Back", "Cancel"])("a phone launch needs a tap and %s wins over a late poll", async dismiss => {
  const page = await mount("phone");
  await page.fill("Keep this");
  page.submit();
  await soon(() => expect(action("Open Very.org app")).toBeTruthy());
  expect(page.openApp).not.toHaveBeenCalled();
  expect(qr).not.toHaveBeenCalled();
  if (dismiss === "Cancel") {
    const launch = action("Open Very.org app");
    launch.click();
    launch.click();
    await soon(() => expect(dialog()?.textContent).toContain("Waiting"));
    expect(page.openApp).toHaveBeenCalledWith(link);
  }
  expect(page.events).toEqual(["open", "poll"]);
  action(dismiss).click();
  await soon(() => expect(input()?.readOnly).toBe(false));
  page.complete();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(page.events).toEqual(["open", "poll", "cancel"]);
  expect(page.openApp).toHaveBeenCalledTimes(dismiss === "Cancel" ? 1 : 0);
  expect(input().value).toBe("Keep this");
  expect(dialog()).toBeNull();
  expect(location.href).toBe(page.original);
  expect(row()).toBeNull();
});

test("unrecognized launch data never reaches either presentation", async () => {
  const page = await mount("unsafe");
  await page.fill("Stay here");
  page.submit();
  await soon(() => expect(page.events).toEqual(["open", "verify"]));
  expect(page.openApp).not.toHaveBeenCalled();
  expect(qr).not.toHaveBeenCalled();
  expect(dialog()).toBeNull();
  expect(location.href).toBe(page.original);
});

test("a normal visit without simulation has no board or verification controls", async () => {
  const page = await mount("disabled");
  await soon(() => expect(page.root.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]')?.disabled).toBe(true));
  expect(input()).toBeNull();
  expect(row()).toBeNull();
  expect(page.requests).toEqual([]);
});

test("a board alone opens and returns focus without granting comment access", async () => {
  const page = await mount("board");
  await soon(() => expect(row()?.textContent).toContain("crew.pirate"));
  await soon(() => expect(page.root.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]')?.disabled).toBe(true));
  expect(input()).toBeNull();
  const opener = row()!;
  opener.focus();
  opener.click();
  await soon(() => expect(dialog()?.textContent).toContain("High tide"));
  action("Back").click();
  await soon(() => expect(dialog()).toBeNull());
  await soon(() => expect(document.activeElement).toBe(opener));
  expect(location.href).toBe(page.original);
  expect(input()).toBeNull();
  expect(page.requests).toEqual([]);
});

test("a failed song actions download offers reload before any discussion or board opens", async () => {
  vi.doMock("../src/live/song-actions.tsx", async () => { throw new Error("Chunk unavailable"); });
  try {
    const page = await mount("desktop");
    await soon(() => expect(page.root.textContent).toContain("Song actions could not be loaded"));
    expect(page.root.querySelector<HTMLButtonElement>("main button")?.textContent.trim()).toBe("Reload page");
    expect(location.href).toBe(page.original);
    expect(input()).toBeNull();
    expect(row()).toBeNull();
    expect(dialog()).toBeNull();
    expect(page.source).not.toHaveBeenCalled();
    expect(page.requests).toEqual([]);
  } finally {
    vi.doUnmock("../src/live/song-actions.tsx");
  }
});
