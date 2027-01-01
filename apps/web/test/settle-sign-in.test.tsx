// Settling sign-in through the real app entry with HTTP and the MOSS SDK stubbed.
// Ways this can fail:
//  1. A normal sign-in re-reads the community config, feed, capabilities,
//     session, or reward offers even though the verified session matches the
//     committed community and account, or reuses a pre-sign-in video read.
//  2. Skipping the second refresh aborts or duplicates a delayed /api/capabilities
//     read, or blocks sign-in on a failed initial /api/capabilities retry.
//  3. A same-origin community switch, missing communityId, or slow-chain
//     waiting state skips the full refresh.
//  4. A 401 session check after verify closes silently instead of failing.
//  5. A V4 public-results second prompt keeps a stale CSRF token after a
//     second verify replaces the cookie, fails to recover session 2 on the
//     final refresh, or drops session 1 on decline or a failed second verify.
//  6. A session read returning another account (such as a second tab signing in
//     with another account) reports "Signed in", remembers the signing address,
//     or opens a pending lesson instead of showing the real account and a short
//     notice.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { holdWallet } from "../src/wallet/wallet-lock.ts";
import { browser } from "./support/song-post.tsx";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const COMMUNITY_A = "0x" + "1".repeat(64);
const COMMUNITY_B = "0x" + "2".repeat(64);
const AUTHOR = "0x" + "3".repeat(64);
const AUTHOR_B = "0x" + "6".repeat(64);
const WALLET_A = ("0x" + "4".repeat(40)) as `0x${string}`;
const WALLET_B = ("0x" + "5".repeat(40)) as `0x${string}`;
const SONG_ID = "0x" + "7".repeat(64);
const SAMPLE_SONG = {
  manifest: {
    schema: "pirate.community-post/3",
    postId: SONG_ID,
    authorId: AUTHOR,
    title: "Harbor Song",
    language: "en",
    rating: "general",
  },
  audioUrl: "/fixture-audio/harbor-song.mp3",
  postUrl: `/#song-${SONG_ID}`,
  transactionHash: "0x" + "8".repeat(64),
  lyricsText: "Hold the line across the harbor",
};
const CONFIG = "/.well-known/pirate-client.json";

type SessionReply =
  | number
  | {
      readonly communityId?: string | null;
      readonly authorId?: string;
      readonly mossAddress?: string;
      readonly csrf?: string;
      readonly publicResults?: "on" | "pending" | "off" | "unavailable";
      readonly publisher?: boolean;
      readonly gate?: Promise<void>;
    };

type CapabilitiesReply =
  | { readonly status: number; readonly gate?: Promise<void> }
  | { readonly rewards?: boolean; readonly waiting?: true; readonly gate?: Promise<void> };

let wallet: {
  connected: `0x${string}` | null;
  connectAddress: `0x${string}`;
  signOutcomes: Array<"success" | "cancelled">;
  signMessageCalls: number;
  initialiseCalls: number;
  initialise?: () => Promise<void>;
  /** The settings of each start. The real SDK reads only the first. */
  settings?: unknown[];
  connects?: number;
  status?: () => Promise<void>;
  disconnect?: () => Promise<void>;
  connect?: () => Promise<void>;
  signMessage?: () => Promise<void>;
  connectFail?: Error;
};

const walletStub = {
  initialise: async (settings?: unknown) => {
    wallet.initialiseCalls++;
    wallet.settings?.push(settings);
    if (wallet.initialise) await wallet.initialise();
  },
  status: async () => {
    if (wallet.status) await wallet.status();
    return wallet.connected
      ? { status: "connected" as const, address: wallet.connected, network: "testnet" as const }
      : { status: "disconnected" as const, network: "testnet" as const };
  },
  disconnect: async () => {
    if (wallet.disconnect) await wallet.disconnect();
    wallet.connected = null;
    return { status: "disconnected" as const, network: "testnet" as const };
  },
  connect: async (request?: { address?: `0x${string}` }) => {
    wallet.connects = (wallet.connects ?? 0) + 1;
    if (wallet.connect) await wallet.connect();
    if (wallet.connectFail) throw wallet.connectFail;
    const address = request?.address ?? wallet.connected ?? wallet.connectAddress;
    wallet.connected = address;
    return { status: "connected" as const, address, network: "testnet" as const };
  },
  open: async () => {},
  callContract: async () => ({ status: "cancelled" as const }),
  signMessage: async () => {
    wallet.signMessageCalls++;
    if (wallet.signMessage) await wallet.signMessage();
    const outcome = wallet.signOutcomes.shift() ?? "success";
    if (outcome === "cancelled") return { status: "cancelled" as const };
    return { status: "success" as const, signature: ("0x" + "a".repeat(130)) as `0x${string}` };
  },
};

vi.mock("@megaeth-labs/wallet-sdk", () => ({ mega: walletStub }));
vi.mock("../src/media/home-feed.tsx", () => ({
  HomeFeed: (props: { transport?: typeof fetch }) => (
    <button
      type="button"
      data-testid="read-early-videos"
      onClick={() => void props.transport?.("/api/media/feed")}
    >
      Read videos
    </button>
  ),
}));

let server: {
  communityId: string;
  communityName: string;
  firstCommunity?: "offline" | "stalled";
  publicVideo: boolean;
  rewards: boolean;
  study: boolean;
  membership: boolean;
  posts: readonly unknown[];
  profiles: Record<string, string>;
  activeAuthor: string;
  capabilitiesQueue: CapabilitiesReply[];
  defaultCapabilities: CapabilitiesReply;
  sessionQueue: SessionReply[];
  defaultSession: SessionReply;
  sessionSignals: (AbortSignal | null | undefined)[];
  challengeQueue: Array<{ status: number; error: string }>;
  challengeAddresses: string[];
  challengeSignals: (AbortSignal | null | undefined)[];
  challengeGate?: () => Promise<void> | undefined;
  verifyQueue: number[];
  verifySignals: (AbortSignal | null | undefined)[];
  verifyGate?: () => Promise<void> | undefined;
  publicResultsOnCalls: number;
  stallAfterVerify?: string;
  stalledSignal?: AbortSignal | null;
  joinPostCalls: number;
  challengeCount: number;
  logoutCsrf: string[];
  onVerify?: () => void;
};

let asked: string[] = [];
const times = (path: string) => asked.filter((entry) => entry === path).length;
let host: HTMLElement;
let dispose: (() => void) | undefined;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  asked.push(url.pathname);
  if (server.stallAfterVerify === url.pathname && server.verifySignals.length) {
    server.stalledSignal = init?.signal;
    return new Promise<Response>(() => {});
  }
  if (url.pathname === CONFIG) {
    return Response.json({
      schema: "pirate.community-client-config/1",
      communityId: server.communityId,
      canonicalOrigin: location.origin,
      apiBase: "/api",
      protocolVersions: [5],
      defaultLanguage: "en",
      supportedLanguages: ["en"],
      mirrors: [],
      ...(server.publicVideo ? { publicVideo: true } : {}),
    });
  }
  if (url.pathname === "/api/public/community") {
    if (times(url.pathname) === 1) {
      if (server.firstCommunity === "offline") throw new TypeError("Offline");
      if (server.firstCommunity === "stalled") return new Promise<Response>(() => {});
    }
    return Response.json({
      communityId: server.communityId,
      name: server.communityName,
      posts: server.stallAfterVerify === "/api/feed" ? undefined : server.posts,
      livePosts: [],
    });
  }
  if (url.pathname === "/api/live/posts") {
    return Response.json({
      schema: "pirate.community-live-posts/1",
      communityId: server.communityId,
      livePosts: [],
    });
  }
  if (url.pathname === "/api/feed") {
    return Response.json({
      schema: "pirate.community-feed/1",
      communityId: server.communityId,
      posts: server.posts,
      livePosts: [],
    });
  }
  if (url.pathname === "/api/media/feed") {
    return Response.json({ schema: "pirate.community-media-feed/1", items: [] });
  }
  if (url.pathname === "/api/capabilities") {
    const reply = server.capabilitiesQueue.shift() ?? server.defaultCapabilities;
    if (reply.gate) await reply.gate;
    if ("status" in reply) {
      return Response.json({ error: "capabilities_unavailable" }, { status: reply.status });
    }
    return Response.json({
      schema: "pirate.community-capabilities/1",
      signIn: true,
      creatorConnection: false,
      upload: true,
      publication: true,
      membership: server.membership,
      study: server.study,
      rewards: reply.rewards ?? server.rewards,
      ...(reply.waiting ? { waiting: true } : {}),
      policyVersion: "pirate-owner-catalog/2026-11-13/1",
    });
  }
  if (url.pathname === "/api/rewards/offers") {
    return Response.json({ schema: "pirate.reward-offers/1", offers: [] });
  }
  if (url.pathname === "/api/session") {
    server.sessionSignals.push(init?.signal);
    const reply = server.sessionQueue.shift() ?? server.defaultSession;
    if (typeof reply === "number") {
      return Response.json({ error: "session_error" }, { status: reply });
    }
    if (reply.gate) await reply.gate;
    server.activeAuthor = reply.authorId ?? AUTHOR;
    return Response.json({
      authenticated: true,
      ...(reply.communityId === null
        ? {}
        : { communityId: reply.communityId ?? server.communityId }),
      authorId: server.activeAuthor,
      mossAddress: reply.mossAddress ?? WALLET_A,
      csrf: reply.csrf ?? "csrf-1",
      creator: null,
      pendingConnection: null,
      publicResults: reply.publicResults ?? "unavailable",
      publisher: reply.publisher ?? false,
    });
  }
  if (url.pathname === "/api/profile/owner") {
    return Response.json({
      schema: "pirate.community-profile-owner/1",
      communityId: server.communityId,
      accountId: "22222222-2222-4222-8222-222222222222",
      capabilities: { metadata: true, handles: false, publicMedia: false },
      profile: {
        schema: "pirate.community-profile/1",
        communityId: server.communityId,
        authorId: server.activeAuthor,
        revision: 0,
        displayName: server.profiles[server.activeAuthor] ?? null,
        bio: null,
        avatarRef: null,
        coverRef: null,
      },
    });
  }
  if (url.pathname === "/api/uploads") {
    return Response.json({ uploads: [] });
  }
  if (url.pathname === "/api/auth/challenge") {
    server.challengeSignals.push(init?.signal);
    const gate = server.challengeGate?.();
    if (gate) await gate;
    const body = init?.body ? (JSON.parse(String(init.body)) as { address?: string }) : {};
    if (body.address) server.challengeAddresses.push(body.address);
    const queued = server.challengeQueue.shift();
    if (queued) {
      return Response.json({ error: queued.error }, { status: queued.status });
    }
    const n = ++server.challengeCount;
    return Response.json({ id: `challenge-${n}`, message: `Sign in #${n}` });
  }
  if (url.pathname === "/api/auth/verify") {
    server.verifySignals.push(init?.signal);
    const gate = server.verifyGate?.();
    if (gate) await gate;
    const status = server.verifyQueue.shift() ?? 200;
    if (status !== 200) {
      return Response.json({ error: "verify_failed" }, { status });
    }
    server.onVerify?.();
    return Response.json({ authenticated: true, csrf: `csrf-${server.challengeCount}` });
  }
  if (url.pathname === "/api/learning/public-results/on") {
    server.publicResultsOnCalls++;
    return Response.json({ ok: true });
  }
  if (url.pathname === "/api/community/join") {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "POST") {
      server.joinPostCalls++;
      return Response.json({
        schema: "pirate.community-join/1",
        ownerScope: "fixture-owner-scope",
        revision: 2,
        state: "accepted",
        receipt: { joinId: "fixture-join", acceptedAtMs: 1000 },
      });
    }
    return Response.json({
      schema: "pirate.community-join/1",
      ownerScope: "fixture-owner-scope",
      revision: 1,
      state: "not_joined",
    });
  }
  if (url.pathname === "/api/logout") {
    const headers = new Headers(init?.headers);
    server.logoutCsrf.push(headers.get("x-csrf-token") ?? "");
    return Response.json({ ok: true });
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}

async function open(
  set: Partial<typeof server> = {},
  path = "/#/community",
) {
  server = {
    communityId: COMMUNITY_A,
    communityName: "Harbor Collective",
    publicVideo: false,
    rewards: false,
    study: false,
    membership: false,
    posts: [],
    profiles: {},
    activeAuthor: AUTHOR,
    capabilitiesQueue: [],
    defaultCapabilities: {},
    sessionQueue: [401],
    defaultSession: { communityId: COMMUNITY_A, mossAddress: WALLET_A, publicResults: "unavailable" },
    sessionSignals: [],
    challengeQueue: [],
    challengeAddresses: [],
    challengeSignals: [],
    verifyQueue: [],
    verifySignals: [],
    publicResultsOnCalls: 0,
    joinPostCalls: 0,
    challengeCount: 0,
    logoutCsrf: [],
    ...set,
  };
  history.replaceState(null, "", path);
  host = document.body.appendChild(document.createElement("div"));
  host.id = "app";
  vi.resetModules();
  await import("../src/live/sign-in-sheet.tsx");
  const app = await import("../src/live/entry.tsx");
  dispose = app.disposeApplication;
}

const bodyText = () => document.body.textContent ?? "";
const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (node) => node.textContent!.trim() === name,
  );
const until = <T,>(check: () => T) =>
  vi.waitFor(
    () => {
      const value = check();
      if (!value) throw new Error(`Still waiting: ${bodyText()}`);
      return value;
    },
    { timeout: 30_000, interval: 25 },
  );

beforeEach(() => {
  vi.stubGlobal("fetch", answer);
  const platform = browser().platform();
  vi.stubGlobal("indexedDB", platform.indexedDB);
  Object.defineProperty(navigator, "locks", { configurable: true, value: platform.locks });
  localStorage.clear();
  asked = [];
  wallet = { connected: null, connectAddress: WALLET_A, signOutcomes: [], signMessageCalls: 0, initialiseCalls: 0 };
});

afterEach(() => {
  vi.useRealTimers();
  dispose?.();
  dispose = undefined;
  Reflect.deleteProperty(navigator, "locks");
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

test("matching Web2 sign-in skips redundant refresh, clears earlyVideos, and reads offers once", async () => {
  await open({ publicVideo: true, rewards: true }, "/#/");
  const signIn = await until(() => button("Sign in"));
  const readVideos = await until(() =>
    document.querySelector<HTMLButtonElement>('[data-testid="read-early-videos"]'),
  );
  // Initial Home load started earlyVideos once before sign-in.
  expect(times("/api/media/feed")).toBe(1);
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
  expect(times("/api/capabilities")).toBe(1);
  expect(times("/api/session")).toBe(2);
  expect(times("/api/rewards/offers")).toBe(1);

  // earlyVideos was cleared on sign-in, so videoTransport must issue a fresh fetch.
  readVideos.click();
  await until(() => times("/api/media/feed") === 2);
});

test("delayed /api/capabilities stays in flight across sign-in and commits cleanly once answered", async () => {
  let releaseCapabilities!: () => void;
  await open({
    rewards: true,
    capabilitiesQueue: [
      {
        rewards: true,
        gate: new Promise<void>((resolve) => {
          releaseCapabilities = resolve;
        }),
      },
    ],
  });
  const signIn = await until(() => button("Sign in"));
  expect(times("/api/capabilities")).toBe(1);

  signIn.click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
  expect(times("/api/capabilities")).toBe(1);
  expect(times("/api/session")).toBe(2);
  expect(times("/api/rewards/offers")).toBe(0);

  releaseCapabilities();
  await until(() => times("/api/rewards/offers") === 1);
  expect(times("/api/capabilities")).toBe(1);
});

test("same-origin community switch falls back to full refresh", async () => {
  await open({
    sessionQueue: [401, { communityId: COMMUNITY_B, mossAddress: WALLET_A }],
    defaultSession: { communityId: COMMUNITY_B, mossAddress: WALLET_A },
    onVerify: () => {
      server.communityId = COMMUNITY_B;
      server.communityName = "North Pier";
    },
  });
  const signIn = await until(() => button("Sign in"));
  expect(bodyText()).toContain("Harbor Collective");

  signIn.click();
  await until(() => bodyText().includes("Signed in") && bodyText().includes("North Pier"));
  expect(times(CONFIG)).toBe(2);
  expect(times("/api/public/community")).toBe(2);
  expect(times("/api/capabilities")).toBe(2);
  expect(times("/api/session")).toBe(3);
});

test("missing communityId falls back to full refresh", async () => {
  await open({
    sessionQueue: [401, { communityId: null, mossAddress: WALLET_A }],
    defaultSession: { communityId: null, mossAddress: WALLET_A },
  });
  (await until(() => button("Sign in"))).click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  expect(times(CONFIG)).toBe(2);
  expect(times("/api/public/community")).toBe(2);
  expect(times("/api/session")).toBe(3);
});

// Settings can show the button before the initial refresh enables it.
function enabledSettingsSignIn() {
  const action = button("Sign in");
  return action?.matches(":enabled") ? action : undefined;
}

// Adapted from the earlier test that checked fallback to full refresh with
// "Signed in": returning another account from /api/session must never finish as
// a silent account swap. signInOnce stops on the mismatch without remembering
// the signing address, without calling public-results/on for the other account,
// and without showing "Signed in", leaving the real signed-in account visible
// alongside a short notice.
test("mismatched session address stops without Signed in, remembering, or extra refresh", async () => {
  await open(
    {
      profiles: { [AUTHOR]: "Account A", [AUTHOR_B]: "Account B" },
      sessionQueue: [
        401,
        {
          communityId: COMMUNITY_A,
          authorId: AUTHOR_B,
          mossAddress: WALLET_B,
          csrf: "csrf-b",
          publicResults: "off",
        },
      ],
      defaultSession: {
        communityId: COMMUNITY_A,
        authorId: AUTHOR_B,
        mossAddress: WALLET_B,
        csrf: "csrf-b",
        publicResults: "off",
      },
    },
    "/#/settings",
  );
  (await until(enabledSettingsSignIn)).click();
  await until(
    () =>
      bodyText().includes("Another account is signed in.") &&
      bodyText().includes("Account B") &&
      Boolean(button("Sign out")),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(bodyText()).not.toContain("Signed in");
  expect(localStorage.getItem("last-sign-in")).toBeNull();
  expect(server.publicResultsOnCalls).toBe(0);
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
  expect(times("/api/session")).toBe(2);

  button("Sign out")!.click();
  await until(() => server.logoutCsrf.length === 1);
  expect(server.logoutCsrf).toEqual(["csrf-b"]);
});

test("second tab signing in to another account during Study sign-in does not open a lesson or remember the signing address", async () => {
  let releaseVerifySession!: () => void;
  await open(
    {
      study: true,
      posts: [SAMPLE_SONG],
      profiles: { [AUTHOR]: "Account A", [AUTHOR_B]: "Account B" },
      sessionQueue: [
        401,
        {
          communityId: COMMUNITY_A,
          authorId: AUTHOR_B,
          mossAddress: WALLET_B,
          csrf: "csrf-b",
          gate: new Promise<void>((resolve) => {
            releaseVerifySession = resolve;
          }),
        },
      ],
      defaultSession: {
        communityId: COMMUNITY_A,
        authorId: AUTHOR_B,
        mossAddress: WALLET_B,
        csrf: "csrf-b",
      },
    },
    `/#song-${SONG_ID}`,
  );
  await until(() => Boolean(button("Sign in")));
  const studyLink = await until(() =>
    [...document.querySelectorAll("a")].find(
      (node) => node.textContent?.trim() === "Study",
    ),
  );
  studyLink.click();
  // Tab 1 verified WALLET_A and is waiting on /api/session while a second tab signs in as WALLET_B.
  await until(() => times("/api/session") === 2);
  localStorage.setItem("last-sign-in", WALLET_B.toLowerCase());
  releaseVerifySession();

  await until(
    () =>
      bodyText().includes("Another account is signed in.") &&
      bodyText().includes("Account B"),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(bodyText()).not.toContain("Signed in");
  expect(localStorage.getItem("last-sign-in")).toBe(WALLET_B.toLowerCase());
  expect(location.search).toBe("");
  expect(location.hash).toBe(`#song-${SONG_ID}`);
  expect(document.querySelector(".live-study-overlay")).toBeNull();
  expect(asked.some((path) => path.startsWith("/api/study/"))).toBe(false);
});

test("second tab replacing the session before final refresh stops with the real account and Arabic notice under ?lang=ar", async () => {
  let releaseFinalSession!: () => void;
  await open(
    {
      study: true,
      posts: [SAMPLE_SONG],
      profiles: { [AUTHOR]: "Account A", [AUTHOR_B]: "Account B" },
      sessionQueue: [
        401,
        // Post-verify session matches WALLET_A with pending publicResults so settleSignIn runs refresh().
        {
          communityId: COMMUNITY_A,
          authorId: AUTHOR,
          mossAddress: WALLET_A,
          csrf: "csrf-a",
          publicResults: "pending",
        },
        // Before refresh() reads /api/session, a second tab signs in as WALLET_B.
        {
          communityId: COMMUNITY_A,
          authorId: AUTHOR_B,
          mossAddress: WALLET_B,
          csrf: "csrf-b",
          publicResults: "on",
          gate: new Promise<void>((resolve) => {
            releaseFinalSession = resolve;
          }),
        },
      ],
      defaultSession: {
        communityId: COMMUNITY_A,
        authorId: AUTHOR_B,
        mossAddress: WALLET_B,
        csrf: "csrf-b",
        publicResults: "on",
      },
    },
    `/?lang=ar#song-${SONG_ID}`,
  );
  await until(() => Boolean(button("Sign in")));
  const studyLink = await until(() =>
    [...document.querySelectorAll("a")].find(
      (node) => node.textContent?.trim() === "Study",
    ),
  );
  studyLink.click();
  await until(() => times("/api/session") === 3);
  expect(localStorage.getItem("last-sign-in")).toBeNull();
  releaseFinalSession();

  await until(
    () =>
      bodyText().includes("تم تسجيل الدخول بحساب آخر.") &&
      bodyText().includes("Account B"),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(bodyText()).not.toContain("Signed in");
  expect(bodyText()).not.toContain("Another account is signed in.");
  expect(localStorage.getItem("last-sign-in")).toBeNull();
  expect(location.search).toBe("?lang=ar");
  expect(location.hash).toBe(`#song-${SONG_ID}`);
  expect(document.querySelector(".live-study-overlay")).toBeNull();
  expect(asked.some((path) => path.startsWith("/api/study/"))).toBe(false);
});

test("second tab replacing the session on Study deep-link sign-in closes the lesson instead of opening it for the other account", async () => {
  await open(
    {
      study: true,
      posts: [SAMPLE_SONG],
      profiles: { [AUTHOR]: "Account A", [AUTHOR_B]: "Account B" },
      sessionQueue: [
        401,
        {
          communityId: COMMUNITY_A,
          authorId: AUTHOR_B,
          mossAddress: WALLET_B,
          csrf: "csrf-b",
        },
      ],
      defaultSession: {
        communityId: COMMUNITY_A,
        authorId: AUTHOR_B,
        mossAddress: WALLET_B,
        csrf: "csrf-b",
      },
    },
    `/?study=${SONG_ID}`,
  );
  (await until(() => button("Sign in to study"))).click();
  await until(
    () =>
      bodyText().includes("Another account is signed in.") &&
      bodyText().includes("Account B"),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(bodyText()).not.toContain("Signed in");
  expect(localStorage.getItem("last-sign-in")).toBeNull();
  expect(location.search).toBe("");
  expect(document.querySelector(".live-study-overlay")).toBeNull();
  expect(asked.some((path) => path.startsWith("/api/study/"))).toBe(false);
});

test("V4 second verify stops on mismatched session address without running a third refresh", async () => {
  await open(
    {
      profiles: { [AUTHOR]: "Account A", [AUTHOR_B]: "Account B" },
      sessionQueue: [
        401,
        { communityId: COMMUNITY_A, authorId: AUTHOR, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
        { communityId: COMMUNITY_A, authorId: AUTHOR_B, mossAddress: WALLET_B, csrf: "csrf-b", publicResults: "on" },
      ],
      defaultSession: {
        communityId: COMMUNITY_A,
        authorId: AUTHOR_B,
        mossAddress: WALLET_B,
        csrf: "csrf-b",
        publicResults: "on",
      },
    },
    "/#/settings",
  );
  (await until(enabledSettingsSignIn)).click();
  await until(
    () =>
      bodyText().includes("Another account is signed in.") &&
      bodyText().includes("Account B") &&
      Boolean(button("Sign out")),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(bodyText()).not.toContain("Signed in");
  expect(localStorage.getItem("last-sign-in")).toBeNull();
  expect(times("/api/auth/verify")).toBe(2);
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/session")).toBe(3);

  button("Sign out")!.click();
  await until(() => server.logoutCsrf.length === 1);
  expect(server.logoutCsrf).toEqual(["csrf-b"]);
});

test("Join sign-in stops without posting /api/community/join for the other account", async () => {
  await open(
    {
      membership: true,
      sessionQueue: [
        401,
        { communityId: COMMUNITY_A, authorId: AUTHOR_B, mossAddress: WALLET_B, csrf: "csrf-b" },
      ],
      defaultSession: {
        communityId: COMMUNITY_A,
        authorId: AUTHOR_B,
        mossAddress: WALLET_B,
        csrf: "csrf-b",
      },
    },
    "/#/community",
  );
  (await until(() => button("Join"))).click();
  await until(() => bodyText().includes("Another account is signed in."));
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(bodyText()).not.toContain("Signed in");
  expect(localStorage.getItem("last-sign-in")).toBeNull();
  expect(times("/api/auth/verify")).toBe(1);
  expect(server.joinPostCalls).toBe(0);
});

test("401 on /api/session after verify still shows failed sign-in sheet", async () => {
  await open({ sessionQueue: [401, 401], defaultSession: 401 });
  (await until(() => button("Sign in"))).click();
  const sheet = await until(() =>
    document.querySelector('[data-sign-in-state="failed"]'),
  );
  expect(sheet.textContent).toContain("Couldn’t sign in");
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
});

test("V4 publicResults off keeps refresh on Study decline and retains session 1", async () => {
  wallet.signOutcomes = ["success", "cancelled"];
  await open({
    sessionQueue: [
      401,
      { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
      { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
    ],
    defaultSession: { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
  });
  (await until(() => button("Sign in"))).click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  expect(server.publicResultsOnCalls).toBe(1);
  expect(times("/api/auth/verify")).toBe(1);
  expect(times(CONFIG)).toBe(2);
  expect(times("/api/public/community")).toBe(2);
});

test("V4 failed second verify keeps refresh and retains session 1 without cookie change", async () => {
  await open({
    sessionQueue: [
      401,
      { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
      { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
    ],
    defaultSession: { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
    verifyQueue: [200, 500],
  });
  (await until(() => button("Sign in"))).click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  expect(server.publicResultsOnCalls).toBe(1);
  expect(times("/api/auth/verify")).toBe(2);
  expect(times(CONFIG)).toBe(2);
});

test("V4 second verify recovers session 2 CSRF on final refresh after one 500", async () => {
  await open(
    {
      sessionQueue: [
        401,
        { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
        500,
        { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-2", publicResults: "on" },
      ],
      defaultSession: { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-2", publicResults: "on" },
    },
    "/#/settings",
  );
  (await until(enabledSettingsSignIn)).click();
  await until(() => bodyText().includes("Signed in") && Boolean(button("Sign out")));
  expect(times("/api/auth/verify")).toBe(2);
  expect(times(CONFIG)).toBe(2);

  button("Sign out")!.click();
  await until(() => server.logoutCsrf.length === 1);
  expect(server.logoutCsrf).toEqual(["csrf-2"]);
});

test("V4 second verify fails closed instead of keeping stale session 1 CSRF when both session reads return 500", async () => {
  await open({
    sessionQueue: [
      401,
      { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
      500,
      500,
    ],
    defaultSession: 500,
  });
  (await until(() => button("Sign in"))).click();
  await until(() => document.querySelector('[data-sign-in-state="failed"]'));
  expect(bodyText()).not.toContain("Signed in");
  expect(times("/api/auth/verify")).toBe(2);
  expect(times(CONFIG)).toBe(2);
});

test("V4 second verify still refuses 401 on /api/session", async () => {
  await open({
    sessionQueue: [
      401,
      { communityId: COMMUNITY_A, mossAddress: WALLET_A, csrf: "csrf-1", publicResults: "off" },
      401,
      401,
    ],
    defaultSession: 401,
  });
  (await until(() => button("Sign in"))).click();
  await until(() => document.querySelector('[data-sign-in-state="failed"]'));
  expect(bodyText()).not.toContain("Signed in");
  expect(times("/api/auth/verify")).toBe(2);
  expect(times(CONFIG)).toBe(2);
});

test("slow-chain waiting state falls back to full refresh so an owner regains Post on recovery", async () => {
  await open(
    {
      capabilitiesQueue: [{ waiting: true }, {}],
      defaultCapabilities: {},
      sessionQueue: [
        401,
        // Slow-chain session omits publisher while chain is waiting.
        { communityId: COMMUNITY_A, mossAddress: WALLET_A, publisher: false },
        // Recovery refresh confirms owner publisher role.
        { communityId: COMMUNITY_A, mossAddress: WALLET_A, publisher: true },
      ],
      defaultSession: { communityId: COMMUNITY_A, mossAddress: WALLET_A, publisher: true },
    },
    "/#/publish",
  );
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  await until(() => bodyText().includes("Signed in") && Boolean(document.querySelector("#song-track-title")));
  expect(times(CONFIG)).toBe(2);
  expect(times("/api/public/community")).toBe(2);
  expect(times("/api/capabilities")).toBe(2);
  expect(times("/api/session")).toBe(3);
});

test("slow-chain recovery while post-verify /api/session is in flight still refreshes so an owner regains Post", async () => {
  let releaseStaleSession!: () => void;
  await open(
    {
      capabilitiesQueue: [{ waiting: true }, {}],
      defaultCapabilities: {},
      sessionQueue: [
        401,
        // Stale slow-chain session held while the 15 s chain timer clears waiting.
        {
          communityId: COMMUNITY_A,
          mossAddress: WALLET_A,
          publisher: false,
          gate: new Promise<void>((resolve) => {
            releaseStaleSession = resolve;
          }),
        },
        // Follow-up refresh restores publisher: true after chain recovery.
        { communityId: COMMUNITY_A, mossAddress: WALLET_A, publisher: true },
      ],
      defaultSession: { communityId: COMMUNITY_A, mossAddress: WALLET_A, publisher: true },
    },
    "/#/publish",
  );
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  // Post-verify session is now held in flight while settling() is true.
  await until(() => times("/api/session") === 2);
  // Wait for the 15 s chainTimer to fetch recovered capabilities and clear waiting.
  await until(() => times("/api/capabilities") === 2);
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Release the stale publisher:false reply after chainWaiting() is already false.
  releaseStaleSession();
  await until(() => bodyText().includes("Signed in") && Boolean(document.querySelector("#song-track-title")));
  expect(times(CONFIG)).toBe(2);
  expect(times("/api/public/community")).toBe(2);
  expect(times("/api/session")).toBe(3);
});

test("session-only degraded read with healthy capabilities omits communityId and refreshes so an owner regains Post", async () => {
  await open(
    {
      capabilitiesQueue: [{}],
      defaultCapabilities: {},
      sessionQueue: [
        401,
        // Degraded/slow-chain session omits communityId and publisher while capabilities stay healthy.
        { communityId: null, mossAddress: WALLET_A, publisher: false },
        // Follow-up refresh restores full session with publisher: true.
        { communityId: COMMUNITY_A, mossAddress: WALLET_A, publisher: true },
      ],
      defaultSession: { communityId: COMMUNITY_A, mossAddress: WALLET_A, publisher: true },
    },
    "/#/publish",
  );
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  await until(() => bodyText().includes("Signed in") && Boolean(document.querySelector("#song-track-title")));
  expect(times(CONFIG)).toBe(2);
  expect(times("/api/public/community")).toBe(2);
  expect(times("/api/session")).toBe(3);
});

test("failed initial /api/capabilities retries non-blockingly on fast-path sign-in", async () => {
  let releaseRetry!: () => void;
  await open({
    rewards: true,
    capabilitiesQueue: [
      { status: 503 },
      {
        rewards: true,
        gate: new Promise<void>((resolve) => {
          releaseRetry = resolve;
        }),
      },
    ],
  });
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  // Sign-in completes before the held /api/capabilities retry resolves.
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  await until(() => times("/api/capabilities") === 2);
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
  expect(times("/api/session")).toBe(2);
  expect(times("/api/rewards/offers")).toBe(0);

  releaseRetry();
  await until(() => times("/api/rewards/offers") === 1);
  expect(times("/api/capabilities")).toBe(2);
});

test("wallet page sign-in completes with held capabilities retry without repeating public reads", async () => {
  let releaseRetry!: () => void;
  await open(
    {
      capabilitiesQueue: [
        { status: 503 },
        {
          gate: new Promise<void>((resolve) => {
            releaseRetry = resolve;
          }),
        },
      ],
    },
    "/wallet",
  );
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  await until(() => times("/api/capabilities") === 2);
  expect(document.querySelector("[data-member-wallet]")).toBeNull();
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
  expect(times("/api/session")).toBe(2);

  releaseRetry();
  await until(() =>
    Boolean(document.querySelector('[data-member-wallet] [data-wallet-hub][data-variant="pilot"]')) &&
    Boolean(button("Receive")),
  );
  expect(times("/api/capabilities")).toBe(2);
});

test("sign-out of account A then fast-path sign-in of account B skips redundant refresh and replaces session state", async () => {
  await open(
    {
      sessionQueue: [
        401,
        { communityId: COMMUNITY_A, authorId: AUTHOR, mossAddress: WALLET_A, csrf: "csrf-a" },
        { communityId: COMMUNITY_A, authorId: AUTHOR_B, mossAddress: WALLET_B, csrf: "csrf-b" },
      ],
      defaultSession: {
        communityId: COMMUNITY_A,
        authorId: AUTHOR_B,
        mossAddress: WALLET_B,
        csrf: "csrf-b",
      },
    },
    "/#/settings",
  );
  const firstSignIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  firstSignIn.click();
  await until(() => bodyText().includes("Signed in") && Boolean(button("Sign out")));
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
  expect(times("/api/capabilities")).toBe(1);
  expect(times("/api/session")).toBe(2);

  button("Sign out")!.click();
  await until(() => server.logoutCsrf.length === 1 && Boolean(button("Sign in")));
  expect(server.logoutCsrf).toEqual(["csrf-a"]);

  wallet.connectAddress = WALLET_B;
  button("Sign in")!.click();
  (await until(() => button("Use another account"))).click();
  await until(() => bodyText().includes("Signed in") && Boolean(button("Sign out")));
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(server.challengeAddresses).toEqual([WALLET_A, WALLET_B]);
  expect(times(CONFIG)).toBe(1);
  expect(times("/api/public/community")).toBe(1);
  expect(times("/api/capabilities")).toBe(1);
  expect(times("/api/session")).toBe(3);

  button("Sign out")!.click();
  await until(() => server.logoutCsrf.length === 2);
  expect(server.logoutCsrf).toEqual(["csrf-a", "csrf-b"]);
});

test("waiting on chain during challenge forces full refresh instead of fast path", async () => {
  await open({
    challengeQueue: [{ status: 503, error: "community_configuration_changed" }],
  });
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  await until(() => Boolean(document.querySelector('[data-sign-in-state="waiting"]')));
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));

  expect(times("/api/auth/challenge")).toBe(2);
  expect(times(CONFIG)).toBe(2);
  expect(times("/api/public/community")).toBe(2);
  expect(times("/api/capabilities")).toBe(2);
  expect(times("/api/session")).toBe(3);
});

function pressEscape(target: Element) {
  for (const type of ["keydown", "keyup"])
    target.dispatchEvent(
      new KeyboardEvent(type, { key: "Escape", bubbles: true, cancelable: true }),
    );
}

test("a hung /api/auth/verify times out after 20 s into a closable, retryable failed sheet, and a late answer never signs in", async () => {
  let releaseStaleVerify!: () => void;
  let holdFirstVerify = true;
  await open({
    verifyGate: () => {
      if (!holdFirstVerify) return undefined;
      holdFirstVerify = false;
      return new Promise<void>((resolve) => {
        releaseStaleVerify = resolve;
      });
    },
  });
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();
  expect(times("/api/auth/verify")).toBe(1);
  expect(server.verifySignals[0]?.aborted).toBe(false);

  // Escape still cannot close while actively working before the 20 s limit.
  pressEscape(document.querySelector('[role="dialog"]')!);
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();

  await vi.advanceTimersByTimeAsync(19_948);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();
  expect(server.verifySignals[0]?.aborted).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  expect(server.verifySignals[0]?.aborted).toBe(true);
  const failed = document.querySelector('[data-sign-in-state="failed"]');
  expect(failed?.textContent).toContain("Couldn’t sign in");
  expect(button("Try again")).toBeDefined();

  // Closing the failed sheet lets the user move on; a late verify answer never signs in.
  pressEscape(document.querySelector('[role="dialog"]')!);
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();

  releaseStaleVerify();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).not.toContain("Signed in");
  expect(button("Sign in")).toBeDefined();
  expect(times("/api/session")).toBe(1);

  // Trying again afterwards signs in cleanly.
  button("Sign in")!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
  expect(times("/api/auth/verify")).toBe(2);
  expect(times("/api/session")).toBe(2);
});

test("a hung /api/auth/challenge times out after 20 s into a retryable failed sheet, and a late answer never prompts or signs in", async () => {
  let releaseStaleChallenge!: () => void;
  let holdFirstChallenge = true;
  await open({
    challengeGate: () => {
      if (!holdFirstChallenge) return undefined;
      holdFirstChallenge = false;
      return new Promise<void>((resolve) => {
        releaseStaleChallenge = resolve;
      });
    },
  });
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(1);
  expect(times("/api/auth/challenge")).toBe(1);
  expect(server.challengeSignals[0]?.aborted).toBe(false);
  expect(wallet.signMessageCalls).toBe(0);

  await vi.advanceTimersByTimeAsync(19_998);
  expect(document.querySelector('[data-sign-in-state="failed"]')).toBeNull();
  expect(server.challengeSignals[0]?.aborted).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  expect(server.challengeSignals[0]?.aborted).toBe(true);
  expect(document.querySelector('[data-sign-in-state="failed"]')?.textContent).toContain(
    "Couldn’t sign in",
  );
  const retry = button("Try again");
  expect(retry).toBeDefined();

  // Resolving the stale challenge late never calls signMessage or verify.
  releaseStaleChallenge();
  await vi.advanceTimersByTimeAsync(50);
  expect(wallet.signMessageCalls).toBe(0);
  expect(times("/api/auth/verify")).toBe(0);
  expect(bodyText()).not.toContain("Signed in");

  // Try again right from the failed sheet succeeds.
  retry!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
  expect(wallet.signMessageCalls).toBe(1);
  expect(times("/api/auth/challenge")).toBe(2);
  expect(times("/api/auth/verify")).toBe(1);
});

test("going back while a sign-in request is pending still signs in, keeps the shown page, and opens no exercise", async () => {
  let releaseChallenge!: () => void;
  await open(
    {
      study: true,
      posts: [SAMPLE_SONG],
      challengeGate: () =>
        new Promise<void>((resolve) => {
          releaseChallenge = resolve;
        }),
    },
    `/#song-${SONG_ID}`,
  );
  const studyLink = await until(() =>
    [...document.querySelectorAll<HTMLAnchorElement>("a")].find(
      (node) => node.textContent?.trim() === "Study",
    ),
  );
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  studyLink.click();
  await vi.advanceTimersByTimeAsync(1);
  expect(times("/api/auth/challenge")).toBe(1);
  expect(server.challengeSignals[0]?.aborted).toBe(false);

  history.pushState(null, "", "/#/songs");
  window.dispatchEvent(new Event("popstate"));
  await vi.advanceTimersByTimeAsync(50);
  expect(server.challengeSignals[0]?.aborted).toBe(false);
  expect(location.hash).toBe("#/songs");

  releaseChallenge();
  await vi.advanceTimersByTimeAsync(50);
  expect(wallet.signMessageCalls).toBe(1);
  expect(times("/api/auth/verify")).toBe(1);
  expect(times("/api/session")).toBe(2);
  expect(bodyText()).toContain("Signed in");
  expect(location.hash).toBe("#/songs");
  expect(new URL(location.href).searchParams.get("study")).toBeNull();
  expect(document.querySelector(".live-study-overlay")).toBeNull();
  expect(asked.some((path) => path.includes("/study"))).toBe(false);
});

test("timed-out sign-in shows Arabic copy with RTL direction on ?lang=ar", async () => {
  await open(
    {
      verifyGate: () => new Promise<void>(() => {}),
    },
    "/?lang=ar#/community",
  );
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(20_000);
  await vi.advanceTimersByTimeAsync(0);

  const failed = document.querySelector('[data-sign-in-state="failed"]');
  expect(failed?.getAttribute("lang")).toBe("ar");
  expect(failed?.getAttribute("dir")).toBe("rtl");
  expect(failed?.textContent).toContain("تعذّر تسجيل الدخول");
  const retry = button("حاول مرة أخرى");
  expect(retry).toBeDefined();
  expect(retry?.getAttribute("lang")).toBe("ar");
  expect(retry?.getAttribute("dir")).toBe("rtl");
});

test("reaching the wallet shows a cancellable waiting state, ignores late resolution, and shares an in-flight handshake on retry", async () => {
  let releaseInit!: () => void;
  wallet.initialise = () =>
    new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
  await open();
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  const opening = await until(() =>
    document.querySelector('[data-sign-in-state="opening"]'),
  );
  expect(opening.textContent).toContain("Signing in…");
  expect(wallet.initialiseCalls).toBe(1);
  const cancel = button("Cancel");
  expect(cancel).toBeDefined();

  // Cancelling frees Sign in; retrying before the handshake settles joins the same initialise call.
  cancel!.click();
  await until(() => document.querySelector("[data-sign-in-state]") === null);
  expect(signIn.disabled).toBe(false);

  signIn.click();
  await until(() => document.querySelector('[data-sign-in-state="opening"]'));
  expect(wallet.initialiseCalls).toBe(1);

  // Escape also cancels; a late handshake resolution never calls verify or signs in.
  pressEscape(document.querySelector('[role="dialog"]')!);
  await until(() => document.querySelector("[data-sign-in-state]") === null);
  releaseInit();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(wallet.signMessageCalls).toBe(0);
  expect(times("/api/auth/verify")).toBe(0);
  expect(bodyText()).not.toContain("Signed in");

  // Starting again after the handshake resolved signs in cleanly.
  wallet.initialise = undefined;
  signIn.click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  expect(times("/api/auth/verify")).toBe(1);
});

test("a slow wallet handshake shows Safari/Chrome advice with Copy link after 8 s without cutting sign-in", async () => {
  let releaseInit!: () => void;
  wallet.initialise = () =>
    new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  await open({}, "/#/community");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(7_999);
  expect(document.querySelector('[data-sign-in-state="opening"]')).not.toBeNull();
  expect(document.querySelector('[data-sign-in-state="opening-slow"]')).toBeNull();

  await vi.advanceTimersByTimeAsync(1);
  const slow = document.querySelector('[data-sign-in-state="opening-slow"]');
  expect(slow?.textContent).toContain("Safari or Chrome");
  const copy = button("Copy link");
  expect(copy).toBeDefined();
  expect(button("Cancel")).toBeDefined();

  copy!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(writeText).toHaveBeenCalledWith(location.href);
  expect(button("Copied")).toBeDefined();

  // Ordinary slow sign-in is not cut: resolving at 12 s completes cleanly.
  await vi.advanceTimersByTimeAsync(4_000);
  releaseInit();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(times("/api/auth/verify")).toBe(1);
});

test("a wallet that fails to open shows Safari/Chrome advice, a selectable link fallback when clipboard fails, and Try again", async () => {
  let failInit = true;
  wallet.initialise = async () => {
    if (failInit) {
      failInit = false;
      throw new Error("Handshake timed out");
    }
  };
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => { throw new Error("blocked"); } },
  });
  await open({}, "/#/community");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  const failed = await until(() =>
    document.querySelector('[data-sign-in-state="open-failed"]'),
  );
  expect(failed.textContent).toContain("Couldn’t sign in");
  expect(failed.textContent).toContain("Safari or Chrome");
  const copy = button("Copy link");
  expect(copy).toBeDefined();
  expect(button("Try again")).toBeDefined();

  copy!.click();
  const field = await until(() =>
    document.querySelector<HTMLInputElement>('input[aria-label="Page link"]'),
  );
  expect(field.value).toBe(location.href);
  expect(field.readOnly).toBe(true);

  button("Try again")!.click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  expect(times("/api/auth/verify")).toBe(1);
});

test("a failing wallet connect also shows the Safari/Chrome advice and Copy link", async () => {
  wallet.connectFail = new Error("popup blocked");
  await open({}, "/#/community");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  signIn.click();
  const failed = await until(() =>
    document.querySelector('[data-sign-in-state="open-failed"]'),
  );
  expect(failed.textContent).toContain("Safari or Chrome");
  expect(button("Copy link")).toBeDefined();
  expect(button("Try again")).toBeDefined();

  wallet.connectFail = undefined;
  button("Try again")!.click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
});

test("wallet opening, slow advice, and open-failed states render in Arabic with RTL direction on ?lang=ar", async () => {
  let rejectInit!: (error: Error) => void;
  wallet.initialise = () =>
    new Promise<void>((_, reject) => {
      rejectInit = reject;
    });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  await open({}, "/?lang=ar#/community");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(0);
  const opening = document.querySelector('[data-sign-in-state="opening"]');
  expect(opening?.getAttribute("lang")).toBe("ar");
  expect(opening?.getAttribute("dir")).toBe("rtl");
  expect(opening?.textContent).toContain("جارٍ تسجيل الدخول…");
  expect(button("إلغاء")?.getAttribute("dir")).toBe("rtl");

  await vi.advanceTimersByTimeAsync(8_000);
  const slow = document.querySelector('[data-sign-in-state="opening-slow"]');
  expect(slow?.getAttribute("lang")).toBe("ar");
  expect(slow?.getAttribute("dir")).toBe("rtl");
  expect(slow?.textContent).toContain("Safari");
  expect(slow?.textContent).toContain("Chrome");
  const copySlow = button("نسخ الرابط");
  expect(copySlow).toBeDefined();
  copySlow!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(writeText).toHaveBeenCalledWith(location.href);
  expect(button("تم النسخ")).toBeDefined();

  rejectInit(new Error("blocked"));
  await vi.advanceTimersByTimeAsync(0);
  const openFailed = document.querySelector('[data-sign-in-state="open-failed"]');
  expect(openFailed?.getAttribute("lang")).toBe("ar");
  expect(openFailed?.getAttribute("dir")).toBe("rtl");
  expect(openFailed?.textContent).toContain("تعذّر تسجيل الدخول");
  expect(openFailed?.textContent).toContain("Safari");
  expect(button("نسخ الرابط")).toBeDefined();
  expect(button("حاول مرة أخرى")).toBeDefined();
});

function mountMossFrame(display: "none" | "block" = "none") {
  const frame = document.createElement("iframe");
  frame.src = "https://account.megaeth.com/?network=testnet";
  frame.style.display = display;
  document.body.append(frame);
  return frame;
}

test("a stalled status() keeps the 8 s advice armed and can be cancelled cleanly", async () => {
  let releaseStatus!: () => void;
  wallet.status = () =>
    new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
  await open({}, "/#/community");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(7_999);
  expect(document.querySelector('[data-sign-in-state="opening"]')).not.toBeNull();

  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector('[data-sign-in-state="opening-slow"]')?.textContent).toContain("Safari or Chrome");

  button("Cancel")!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(signIn.disabled).toBe(false);

  releaseStatus();
  await vi.advanceTimersByTimeAsync(50);
  expect(times("/api/auth/verify")).toBe(0);
  expect(bodyText()).not.toContain("Signed in");

  wallet.status = undefined;
  signIn.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
});

test.each(["disconnect", "connect", "signMessage"] as const)(
  "a wallet that never shows during %s offers opening-slow after 8 s, Cancel frees Sign in and wallet locks, and a second try works",
  async (step) => {
    let releaseHung!: () => void;
    let holdOnce = true;
    const gate = () => {
      if (!holdOnce) return Promise.resolve();
      holdOnce = false;
      return new Promise<void>((resolve) => {
        releaseHung = resolve;
      });
    };
    if (step === "disconnect") {
      wallet.connected = WALLET_B;
      localStorage.setItem("last-sign-in", WALLET_A);
      wallet.disconnect = gate;
    } else if (step === "connect") {
      wallet.connect = gate;
    } else {
      wallet.signMessage = gate;
    }

    await open({}, "/#/community");
    mountMossFrame("none");
    const signIn = await until(() => button("Sign in"));
    await until(() => times("/api/capabilities") === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));

    vi.useFakeTimers();
    signIn.click();
    await vi.advanceTimersByTimeAsync(0);
    if (step === "disconnect") {
      expect(document.querySelector('[data-sign-in-state="account"]')).not.toBeNull();
      button("Use another account")!.click();
      await vi.advanceTimersByTimeAsync(0);
    }

    // Sheet stays away while the wallet is given 8 s to show itself.
    expect(document.querySelector("[data-sign-in-state]")).toBeNull();
    await vi.advanceTimersByTimeAsync(7_999);
    expect(document.querySelector("[data-sign-in-state]")).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    const slow = document.querySelector('[data-sign-in-state="opening-slow"]');
    expect(slow?.textContent).toContain("Safari or Chrome");
    expect(button("Copy link")).toBeDefined();
    const cancel = button("Cancel");
    expect(cancel).toBeDefined();

    // Cancelling frees Sign in, releases the shared wallet lock, and ignores a late answer.
    cancel!.click();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector("[data-sign-in-state]")).toBeNull();
    expect(signIn.disabled).toBe(false);

    let exclusiveAcquired = false;
    await holdWallet("exclusive", async () => {
      exclusiveAcquired = true;
    });
    expect(exclusiveAcquired).toBe(true);

    releaseHung();
    await vi.advanceTimersByTimeAsync(50);
    expect(times("/api/auth/verify")).toBe(0);
    expect(bodyText()).not.toContain("Signed in");

    // Second try succeeds cleanly.
    wallet.connected = null;
    signIn.click();
    await vi.advanceTimersByTimeAsync(50);
    expect(bodyText()).toContain("Signed in");
    expect(times("/api/auth/verify")).toBe(1);
  },
);

test("a wallet that becomes visible after 3 s stays uninterrupted for 10 minutes and then signs in", async () => {
  let releaseSign!: () => void;
  wallet.signMessage = () =>
    new Promise<void>((resolve) => {
      releaseSign = resolve;
    });
  await open({}, "/#/community");
  const frame = mountMossFrame("none");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();

  frame.style.display = "block";
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();

  frame.style.display = "none";
  releaseSign();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
  expect(times("/api/auth/verify")).toBe(1);
});

test("opening-slow clears immediately when a delayed wallet becomes visible at 9 s", async () => {
  let releaseConnect!: () => void;
  wallet.connect = () =>
    new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
  await open({}, "/#/community");
  const frame = mountMossFrame("none");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(document.querySelector('[data-sign-in-state="opening-slow"]')).not.toBeNull();

  await vi.advanceTimersByTimeAsync(1_000);
  frame.style.display = "block";
  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();

  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();

  frame.style.display = "none";
  releaseConnect();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
  expect(times("/api/auth/verify")).toBe(1);
});

test.each(["opening", "opening-slow", "account", "open-failed"] as const)(
  "going back while our closable %s sheet is on screen cancels sign-in and releases wallet locks",
  async (sheet) => {
    let releaseHung: (() => void) | undefined;
    if (sheet === "opening") {
      wallet.initialise = () =>
        new Promise<void>((resolve) => {
          releaseHung = resolve;
        });
    } else if (sheet === "opening-slow") {
      wallet.connect = () =>
        new Promise<void>((resolve) => {
          releaseHung = resolve;
        });
    } else if (sheet === "account") {
      wallet.connected = WALLET_B;
      localStorage.setItem("last-sign-in", WALLET_A);
    } else {
      wallet.connectFail = new Error("popup blocked");
    }

    await open({}, "/#/community");
    if (sheet === "opening-slow") mountMossFrame("none");
    const signIn = await until(() => button("Sign in"));
    await until(() => times("/api/capabilities") === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));

    vi.useFakeTimers();
    signIn.click();
    await vi.advanceTimersByTimeAsync(sheet === "opening-slow" ? 8_000 : 1);
    expect(document.querySelector(`[data-sign-in-state="${sheet}"]`)).not.toBeNull();

    history.pushState(null, "", "/#/");
    window.dispatchEvent(new Event("popstate"));
    await vi.advanceTimersByTimeAsync(50);

    expect(document.querySelector("[data-sign-in-state]")).toBeNull();
    expect(button("Sign in")?.disabled).toBe(false);

    let exclusiveAcquired = false;
    await holdWallet("exclusive", async () => {
      exclusiveAcquired = true;
    });
    expect(exclusiveAcquired).toBe(true);

    releaseHung?.();
    await vi.advanceTimersByTimeAsync(50);
    expect(times("/api/auth/verify")).toBe(0);
    expect(bodyText()).not.toContain("Signed in");

    wallet.initialise = undefined;
    wallet.connect = undefined;
    wallet.connectFail = undefined;
    wallet.connected = null;
    button("Sign in")!.click();
    await vi.advanceTimersByTimeAsync(50);
    expect(bodyText()).toContain("Signed in");
    expect(times("/api/auth/verify")).toBe(1);
  },
);

test("going back while a visible wallet prompt is open does not cut sign-in", async () => {
  let releaseSign!: () => void;
  wallet.signMessage = () =>
    new Promise<void>((resolve) => {
      releaseSign = resolve;
    });
  await open({}, "/#/community");
  const frame = mountMossFrame("block");
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(wallet.signMessageCalls).toBe(1);

  history.pushState(null, "", "/#/");
  window.dispatchEvent(new Event("popstate"));
  await vi.advanceTimersByTimeAsync(50);
  expect(location.hash).toBe("#/");

  frame.style.display = "none";
  releaseSign();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
  expect(times("/api/auth/verify")).toBe(1);
});

test("going back while the non-closable working sheet checks sign-in does not cut verify", async () => {
  let releaseVerify!: () => void;
  await open(
    {
      verifyGate: () =>
        new Promise<void>((resolve) => {
          releaseVerify = resolve;
        }),
    },
    "/#/community",
  );
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();
  expect(server.verifySignals[0]?.aborted).toBe(false);

  history.pushState(null, "", "/#/");
  window.dispatchEvent(new Event("popstate"));
  await vi.advanceTimersByTimeAsync(50);
  expect(location.hash).toBe("#/");
  expect(server.verifySignals[0]?.aborted).toBe(false);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();

  releaseVerify();
  await vi.advanceTimersByTimeAsync(50);
  expect(bodyText()).toContain("Signed in");
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(times("/api/auth/verify")).toBe(1);
});

test("a hung post-verify /api/session on a signed-out browser times out after 20 s and recovers on its single automatic retry without another signature", async () => {
  let releaseHung!: () => void;
  const hung = new Promise<void>((resolve) => {
    releaseHung = resolve;
  });
  await open({
    sessionQueue: [
      401,
      { gate: hung },
      { communityId: COMMUNITY_A, mossAddress: WALLET_A, publicResults: "unavailable" },
    ],
  });
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();
  expect(times("/api/session")).toBe(2);
  expect(wallet.signMessageCalls).toBe(1);
  expect(server.sessionSignals[1]?.aborted).toBe(false);

  // Just before 20 s, still waiting on the first post-verify session read.
  await vi.advanceTimersByTimeAsync(19_998);
  expect(times("/api/session")).toBe(2);
  expect(server.sessionSignals[1]?.aborted).toBe(false);

  // At 20 s it aborts and automatically retries once, signing in with no second signature.
  await vi.advanceTimersByTimeAsync(1);
  expect(server.sessionSignals[1]?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(50);
  expect(times("/api/session")).toBe(3);
  expect(bodyText()).toContain("Signed in");
  expect(wallet.signMessageCalls).toBe(1);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  releaseHung();
});

test("Escape during a session retry discards Study even if the verified account arrives late", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await open({
    study: true,
    posts: [SAMPLE_SONG],
    sessionQueue: [401, 503, { gate, mossAddress: WALLET_A }],
  }, `/#song-${SONG_ID}`);
  await until(() => button("Sign in"));
  const study = await until(() => [...document.querySelectorAll("a")].find(
    (node) => node.textContent?.trim() === "Study",
  ));
  study.click();
  (await until(() => button("Try again"))).click();
  await until(() => times("/api/session") === 3);
  vi.useFakeTimers();
  pressEscape(document.querySelector('[role="dialog"]')!);
  await vi.advanceTimersByTimeAsync(100);
  expect.soft(document.querySelector("[data-sign-in-state]") === null).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(100);
  expect(button("Sign in")?.disabled).toBe(false);
  expect(localStorage.getItem("last-sign-in")).toBeNull();
  expect(location.search).toBe("");
  expect(location.hash).toBe(`#song-${SONG_ID}`);
  expect(wallet.signMessageCalls).toBe(1);
});

test("two hung post-verify /api/session reads fall back to the closable failed sheet and Try again signs in without a new signature", async () => {
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstHung = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondHung = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let recover!: () => void;
  const checking = new Promise<void>((resolve) => { recover = resolve; });
  localStorage.setItem("last-sign-in", "signed-out");
  await open({
    sessionQueue: [
      401,
      { gate: firstHung },
      { gate: secondHung },
      { gate: checking, mossAddress: WALLET_A, publicResults: "unavailable" },
    ],
  });
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(1);
  expect(times("/api/session")).toBe(2);
  expect(wallet.signMessageCalls).toBe(1);

  // First 20 s timeout triggers the single automatic retry while keeping working locked.
  await vi.advanceTimersByTimeAsync(20_000);
  expect(server.sessionSignals[1]?.aborted).toBe(true);
  expect(times("/api/session")).toBe(3);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();
  pressEscape(document.querySelector('[role="dialog"]')!);
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();

  // Second 20 s timeout lands on the existing failed state with Try again.
  await vi.advanceTimersByTimeAsync(19_950);
  expect(server.sessionSignals[2]?.aborted).toBe(true);
  const failed = document.querySelector('[data-sign-in-state="failed"]');
  expect(failed?.textContent).toContain("Couldn’t sign in");
  expect(button("Try again")).toBeDefined();

  // Try again reads the session without requesting a new wallet signature.
  button("Try again")!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(times("/api/session")).toBe(4);
  expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();
  expect(server.sessionSignals[3]?.aborted).toBe(false);
  recover();
  await vi.advanceTimersByTimeAsync(50);
  expect(localStorage.getItem("last-sign-in")).toBe(WALLET_A);
  expect(bodyText()).toContain("Signed in");
  expect(wallet.signMessageCalls).toBe(1);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  expect(button("Sign in")).toBeUndefined();

  releaseFirst();
  releaseSecond();
});

test.each([CONFIG, "/api/public/community", "/api/feed", "/api/learning/public-results/on"])(
  "a stalled %s after verification cannot hold the sign-in sheet open",
  async (path) => {
    await open({
      stallAfterVerify: path,
      sessionQueue: [401, { publicResults: path.endsWith("/on") ? "off" : "pending" }],
    });
    const signIn = await until(() => button("Sign in"));
    vi.useFakeTimers();
    signIn.click();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector('[data-sign-in-state="working"]')).not.toBeNull();
    expect(server.stalledSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(server.stalledSignal?.aborted).toBe(true);
    expect(document.querySelector("[data-sign-in-state]")).toBeNull();
    expect(bodyText()).toContain("Signed in");
    expect(wallet.signMessageCalls).toBe(1);
  },
);

test.each([WALLET_A, WALLET_B])("Try again checks the verified account before clearing a withdrawal for %s", async (address) => {
  const gate = new Promise<void>(() => {});
  await open({ sessionQueue: [401, { gate }, { gate }, { mossAddress: address, publicResults: "off" }] });
  const signIn = await until(() => button("Sign in"));
  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(40_050);
  button("Try again")!.click();
  await vi.advanceTimersByTimeAsync(100);
  expect(document.querySelector("[data-sign-in-state]")).toBeNull();
  if (address === WALLET_B) {
    expect(bodyText()).toContain("Another account is signed in.");
    expect(bodyText()).not.toContain("Signed in");
    expect(server.publicResultsOnCalls).toBe(0);
    expect(wallet.signMessageCalls).toBe(1);
  } else {
    expect(bodyText()).toContain("Signed in");
    expect(server.publicResultsOnCalls).toBe(1);
    expect(wallet.signMessageCalls).toBe(2);
    expect(times(CONFIG)).toBe(2);
  }
});

test("a second verification with two session timeouts waits for Try again before any further reads", async () => {
  const gate = new Promise<void>(() => {});
  await open({ sessionQueue: [401, { publicResults: "off" }, { gate }, { gate }, { publicResults: "on" }] });
  const signIn = await until(() => button("Sign in"));
  vi.useFakeTimers();
  signIn.click();
  await vi.advanceTimersByTimeAsync(40_050);
  expect(times("/api/session")).toBe(4);
  expect(document.querySelector('[data-sign-in-state="failed"]')).not.toBeNull();
  button("Try again")!.click();
  await vi.advanceTimersByTimeAsync(100);
  expect(bodyText()).toContain("Signed in");
  expect(wallet.signMessageCalls).toBe(2);
  expect(server.publicResultsOnCalls).toBe(1);
  expect(times(CONFIG)).toBe(2);
});

test("signing in for chat on a shared Live keeps the video mounted and sends nothing", async () => {
  let finish!: () => void;
  const verification = new Promise<void>(resolve => { finish = resolve; });
  // The optional chat UI consumes this page contract in the separate interface change.
  let connected: ReturnType<typeof import("../src/live/live-chat-client.ts").createLiveChat> | undefined;
  vi.doMock("../src/media/live-watch.tsx", () => ({
    LiveWatchPage(props: { chat?: typeof connected }) {
      connected = props.chat;
      return document.createElement("video");
    },
  }));
  try {
    await open({ verifyGate: () => verification }, "/posts/tonight/");
    const player = await until(() => host.querySelector("video"));
    expect(connected?.access()).toBe("signed-out");
    expect(wallet.initialiseCalls).toBe(0);
    connected!.signIn();
    await until(() => server.verifySignals.length === 1);
    await until(() => document.querySelector('[data-sign-in-state="working"]'));
    expect(connected?.access()).toBe("signing-in");
    expect(host.querySelector("video")).toBe(player);
    finish();
    await until(() => connected?.access() === "ready");
    expect(host.querySelector("video")).toBe(player);
    expect(wallet.signMessageCalls).toBe(1);
    expect(asked.some(path => path.startsWith("/api/live-chat/"))).toBe(false);
  } finally {
    finish();
    vi.doUnmock("../src/media/live-watch.tsx");
  }
});

test.each(["offline", "stalled"] as const)("shared Live guest retries a failed community read in place (%s)", async firstCommunity => {
  let chat: ReturnType<typeof import("../src/live/live-chat-client.ts").createLiveChat> | undefined;
  vi.doMock("../src/media/live-watch.tsx", () => ({
    LiveWatchPage(props: { chat?: typeof chat }) {
      chat = props.chat;
      return <div><video /><input aria-label="Draft" /></div>;
    },
  }));
  try {
    await open({
      firstCommunity, defaultSession: 401,
      onVerify: () => { server.defaultSession = { mossAddress: WALLET_A, csrf: "csrf-1" }; },
    }, "/posts/tonight/");
    const player = await until(() => host.querySelector("video"));
    const draft = host.querySelector<HTMLInputElement>('[aria-label="Draft"]')!;
    draft.value = "Still here";
    expect(times("/api/session")).toBe(0);
    expect(document.querySelector("[data-sign-in-state]")).toBeNull();
    vi.useFakeTimers();
    chat!.signIn();
    await vi.advanceTimersByTimeAsync(26_000);
    vi.useRealTimers();
    expect(chat?.access()).toBe("signed-out");
    expect(wallet.initialiseCalls).toBe(0);
    await until(() => document.querySelector("[data-sign-in-state]"));
    expect(button("Try again")).toBeDefined();
    button("Try again")!.click();
    await until(() => chat?.access() === "ready");
    expect(times("/api/public/community")).toBeGreaterThanOrEqual(2);
    expect(wallet.signMessageCalls).toBe(1);
    expect(host.querySelector("video")).toBe(player);
    expect(host.querySelector<HTMLInputElement>('[aria-label="Draft"]')?.value).toBe("Still here");
    expect(asked.some(path => path.startsWith("/api/live-chat/"))).toBe(false);
  } finally {
    vi.doUnmock("../src/media/live-watch.tsx");
  }
});

// The SDK reads the settings of its first start only, and a second start made
// while the first is open returns before the wallet can be used.
test("signing in and opening the wallet share one start with the settings a payment needs", async () => {
  let fail!: (error: Error) => void;
  wallet.settings = [];
  wallet.initialise = () => new Promise<void>((_, reject) => { fail = reject; });
  await open();
  const signIn = await until(() => button("Sign in"));
  await until(() => times("/api/capabilities") === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const { openRewardWallet } = await import("../src/live/reward-wallet.ts");
  const view = { address: WALLET_A, chainId: 6343 } as Parameters<typeof openRewardWallet>[0];

  signIn.click();
  await until(() => document.querySelector('[data-sign-in-state="opening"]'));
  const opening = openRewardWallet(view, async () => walletStub).then(() => "open", () => "failed");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(wallet.settings).toEqual([{
    network: "testnet",
    logging: "error",
    debug: false,
    sponsorMode: "explicit",
    handshakeTimeoutMs: 45000,
  }]);
  expect(wallet.connects).toBeUndefined();

  // A start that failed fails for both, and the next press starts again.
  fail(new Error("Handshake timed out"));
  expect(await opening).toBe("failed");
  await until(() => document.querySelector('[data-sign-in-state="open-failed"]'));
  wallet.initialise = undefined;
  button("Try again")!.click();
  await until(() => bodyText().includes("Signed in") && !button("Sign in"));
  expect(wallet.settings).toHaveLength(2);
  expect(wallet.settings[1]).toEqual(wallet.settings[0]);
  await openRewardWallet(view, async () => walletStub);
});
