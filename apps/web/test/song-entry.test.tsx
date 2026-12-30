// @vitest-environment-options {"url":"https://member.invalid/"}
// A guest's first vote must survive sign-in and a held thread without
// bypassing the address guard, sending before readback or sending twice.
// Exercise the automatic entry. A linked song can lose either input at boot,
// Back can replace the draft, and a launch or late poll must never approve it.
import { afterEach, expect, test, vi } from "vitest";
import { ordinarySignInMessage } from "../../../packages/community/ordinary-sign-in.ts";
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
// What the site's own count answers, when no simulation supplies a board.
let standings: object = { kind: "ready", rows: [] };
let asked: { path: string; headers: Headers }[] = [];
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  qr.mockClear();
  standings = { kind: "ready", rows: [] };
  asked = [];
  sessionStorage.clear();
  vi.doUnmock("@megaeth-labs/wallet-sdk");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

async function mount(mode: "desktop" | "board" | "phone" | "disabled" | "unsafe" | "member" | "own", signedIn = false) {
  vi.resetModules();
  const root = document.body.appendChild(document.createElement("div"));
  root.id = "app";
  history.replaceState(null, "", "/#song-" + postId);
  const original = location.href;
  const member = mode === "member";
  const address = `0x${"6".repeat(40)}` as const;
  const service = "https://service.invalid";
  const canonicalOrigin = member ? "https://community.invalid" : location.origin;
  const engagement = "/api/named/actions/posts/" + postId + "/engagement";
  const guarded: string[] = [];
  if (member) {
    vi.stubGlobal("pirateEarlyReads", Object.assign(new Map(), {
      publicService: service, expectedCommunityId: communityId, communityOrigin: canonicalOrigin,
      memberGeneration: 2,
    }));
    const guard: NonNullable<Window["pirateAddressGuard"]> = (send, url, options) => {
      if (String(url).startsWith(service + engagement))
        guarded.push((options?.method ?? "GET") + new URL(String(url)).search);
      return send(url, options);
    };
    vi.stubGlobal("pirateAddressGuard", guard);
    if (signedIn) {
      sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ until: Date.now() + 60_000,
        scope: JSON.stringify([location.origin, communityId, canonicalOrigin, 2, id("7")]) }));
      sessionStorage.setItem("pirate.named-member.token", "c".repeat(64));
    }
    let connected = false;
    vi.doMock("@megaeth-labs/wallet-sdk", () => ({ mega: {
      initialise: async () => {},
      status: async () => connected ? { status: "connected", address, network: "testnet" } : { status: "disconnected" },
      connect: async () => { connected = true; return { status: "connected", address }; },
      signMessage: async () => ({ status: "success", signature: "simulated" }),
    } }));
  }
  const requests: Record<string, unknown>[] = [], events: string[] = [];
  const comments: object[] = [];
  let verified = false, voted = false;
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
    if (String(path) !== (member ? service + engagement : "/api/posts/" + postId + "/engagement"))
      throw new Error("Unexpected verification path");
    const command = JSON.parse(String(options?.body));
    requests.push(command);
    events.push(command.verification ?? "send");
    if (command.verification === "open") return Response.json(verified ? { state: "complete" }
      : { state: "pending", launchUrl: member
        ? "veros://verify?" + new URLSearchParams({ sessionId: "offline", key: btoa("0".repeat(32)), action: "verify" })
        : mode === "unsafe" ? link + "&extra=unexpected" : link });
    if (command.verification === "poll") {
      await poll; // Ignore abort deliberately.
      verified = true;
      return Response.json({ state: "complete" });
    }
    if (command.verification === "cancel") return Response.json({ state: "cancelled" });
    if (member) {
      voted = true;
      return Response.json({ requestId: command.requestId, targetId: postId });
    }
    const targetId = String(comments.length + 1);
    comments.push({ id: targetId, parentId: null, body: command.body, authorId, handle: null,
      createdAt: 1800000000000, score: 0, viewerVote: null, voteVersion: 0, moderation: null });
    return Response.json({ requestId: command.requestId, targetId });
  };
  const fetchPage: typeof fetch = async (path, options) => {
    const url = new URL(String(path), location.href);
    switch (url.pathname) {
      case "/.well-known/pirate-client.json":
        return Response.json({ schema: "pirate.community-client-config/1", communityId, canonicalOrigin,
          ...(member && { memberAccess: { authority: id("7"), generation: 2, origins: [location.origin] } }),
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
      case "/api/named/challenge":
        return Response.json({ id: "a".repeat(64), message: ordinarySignInMessage(location.origin, address,
          "b".repeat(64), Date.now(), { service: canonicalOrigin, communityId, generation: 2 }) });
      case "/api/named/verify":
        return Response.json({ token: "c".repeat(64), expiresInMs: 60_000 });
      case "/api/named/session":
        return Response.json({ authenticated: true, communityId, authorId, mossAddress: address, generation: 2,
          expiresAt: Date.now() + 60_000, expiresInMs: 60_000, creator: null, pendingConnection: null, publicResults: "on", publisher: false });
      case "/api/public/posts/" + postId + "/engagement":
        return Response.json({ communityId, postId, viewer: null, participation: true, score: 0,
          viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null });
      case engagement:
        if (options?.method === "POST") return transport(path, options);
        if (!url.search) return Response.json({ error: "song_discussion_temporarily_unavailable" }, { status: 503 });
        if (requests.length) events.push(verified ? "verified" : "verify");
        return Response.json({ communityId, postId, viewer: { authorId, access: verified ? "verified" : "verify" },
          score: voted ? 1 : 0, viewerVote: voted ? "up" : null, voteVersion: voted ? 1 : 0 });
      case "/api/posts/" + postId + "/leaderboard":
      case "/api/named/actions/posts/" + postId + "/leaderboard":
        asked.push({ path: url.pathname, headers: new Headers(options?.headers) });
        return Response.json(standings);
      case "/api/session":
        return Response.json({ authenticated: true, communityId, authorId, csrf: "fixture", mossAddress: address,
          ...(mode === "own" && { expiresAt: Date.now() + 60_000, expiresInMs: 60_000 }),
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
  if (!member && mode !== "disabled" && mode !== "own") {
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
  return { root, original, requests, events, guarded, complete, openApp, source, read, fill, submit };
}

test("an admitted named page verifies the first upvote while comments are held", async () => {
  const page = await mount("member");
  const up = () => page.root.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
  await soon(() => expect(up()?.disabled).toBe(false));
  expect(page.requests).toEqual([]);
  expect(page.guarded).toEqual([]);
  expect(dialog()).toBeNull();
  const button = up()!;
  button.click();
  button.click();
  await soon(() => expect(page.events).toEqual(["open", "poll"]));
  await soon(() => expect(dialog()?.querySelector("img")).toBeTruthy());
  expect(input()).toBeNull();
  expect(page.guarded.slice(-4)).toEqual(["GET", "GET?view=vote", "POST", "POST"]);
  page.complete();
  await soon(() => expect(up()?.getAttribute("aria-pressed")).toBe("true"));
  const command = { kind: "vote", commentId: null, vote: "up", version: 0, authorId, communityId,
    requestId: page.requests[0]!.requestId };
  expect(command.requestId).toEqual(expect.any(String));
  expect(page.requests).toEqual([{ ...command, verification: "open" }, { ...command, verification: "poll" }, command]);
  expect(page.events).toEqual(["open", "poll", "verified", "send", "verified"]);
  expect(page.guarded.slice(-5)).toEqual(["GET", "GET?view=vote", "POST", "GET", "GET?view=vote"]);
  expect(input()).toBeNull();
  expect(dialog()).toBeNull();
  expect(location.href).toBe(page.original);
});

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
  await soon(() => expect(page.events).toEqual(["open", "poll", "cancel", "verify"]));
  page.complete();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(page.events).toEqual(["open", "poll", "cancel", "verify"]);
  expect(page.events).not.toContain("send");
  expect(page.requests.map(request => request.verification)).toEqual(["open", "poll", "cancel"]);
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

test.each([
  ["own", "/api/posts/"], ["member", "/api/named/actions/posts/"],
] as const)("a member of an installed %s site opens the counted board from the song and comes back", async (mode, path) => {
  const first = { rank: 1, current: 3, handle: "crew.pirate" };
  standings = { kind: "ready", rows: [first, { rank: 2, current: 1, handle: "port.pirate" }],
    viewer: { rank: 2, current: 1, handle: "port.pirate", best: 2, days: 4, week: [true, ...Array(6).fill(false)] } };
  const page = await mount(mode, true);
  await soon(() => expect(row()?.textContent).toContain("crew.pirate"));
  expect(asked.at(-1)!.path).toBe(path + postId + "/leaderboard");
  expect(asked.at(-1)!.headers.get("authorization")).toBe(mode === "member" ? "Bearer " + "c".repeat(64) : null);
  row()!.click();
  await soon(() => expect(dialog()?.textContent).toContain("High tide"));
  expect(dialog()!.textContent).toContain("port.pirate");
  action("Back").click();
  await soon(() => expect(dialog()).toBeNull());
  expect(location.href).toBe(page.original);
  expect(row()).toBeTruthy();
});

test.each(["own", "member"] as const)("nothing stands above the comments of an installed %s site without a first place", async mode => {
  const page = await mount(mode, true);
  await soon(() => expect(asked.length).toBeGreaterThan(0));
  await soon(() => expect(page.root.querySelector('button[aria-label="Upvote"]')).toBeTruthy());
  expect(row()).toBeNull();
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
