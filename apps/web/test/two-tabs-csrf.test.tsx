// Two open tabs: 403 csrf_required recovery and storage-event sign-in/sign-out sync.
// Ways this can fail:
//  1. A write refused with 403 csrf_required throws "Couldn’t load the community.",
//     fails to re-read /api/session once, retries more than once, or retries on a
//     non-csrf_required / non-JSON / stalled 403.
//  2. Same-account recovery drops typed text in Profile Editor or fails to resend
//     once with the refreshed CSRF token.
//  3. Another account or signed-out refusal retries onto the wrong account, clears
//     the other account's last-sign-in, or fails to show the real state and plain sentence.
//  4. Sign-in or sign-out storage events fail to trigger one /api/session read in
//     another tab, or trigger extra /api/session reads in an ordinary single tab.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  CommunityRequestError,
  post,
  putAudio,
  switchDanceForSong,
} from "../src/live/api.ts";
import {
  csrfRefusalMessage,
  setCsrfRecovery,
  type CsrfRecoveryResult,
} from "../src/live/session-recheck.ts";
import {
  forgetSignIn,
  LAST_SIGN_IN_KEY,
  rememberSignIn,
} from "../src/live/last-sign-in.ts";
import { browser } from "./support/song-post.tsx";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const COMMUNITY = "0x" + "1".repeat(64);
const AUTHOR_A = "0x" + "3".repeat(64);
const AUTHOR_B = "0x" + "6".repeat(64);
const WALLET_A = ("0x" + "4".repeat(40)) as `0x${string}`;
const WALLET_B = ("0x" + "5".repeat(40)) as `0x${string}`;
const SONG_ID = "0x" + "7".repeat(64);

const walletStub = {
  initialise: async () => {},
  status: () => ({ status: "disconnected" as const, network: "testnet" as const }),
  disconnect: async () => ({ status: "disconnected" as const, network: "testnet" as const }),
  connect: async () => ({ status: "connected" as const, address: WALLET_A, network: "testnet" as const }),
  signMessage: async () => ({ status: "success" as const, signature: ("0x" + "a".repeat(130)) as `0x${string}` }),
};

vi.mock("@megaeth-labs/wallet-sdk", () => ({ mega: walletStub }));
vi.mock("../src/media/home-feed.tsx", () => ({ HomeFeed: () => null }));
vi.mock("../src/media/public-video-feed-section.tsx", () => ({ PublicVideoFeedSection: () => null }));
vi.mock("../src/live/notifications.tsx", () => ({ LiveNotifications: () => null }));
vi.mock("../src/live/notifications-seen.ts", () => ({ createUnreadNotifications: () => () => false }));

type SessionState =
  | {
      readonly authorId: string;
      readonly mossAddress: string;
      readonly csrf: string;
      readonly displayName: string;
    }
  | null;

const originalUrl = location.href;
let dispose: (() => void) | undefined;

function resetBrowser() {
  dispose?.();
  dispose = undefined;
  setCsrfRecovery(null);
  Reflect.deleteProperty(navigator, "locks");
  document.body.replaceChildren();
  localStorage.clear();
  history.replaceState(null, "", originalUrl);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
}

beforeEach(() => {
  resetBrowser();
  const platform = browser().platform();
  vi.stubGlobal("indexedDB", platform.indexedDB);
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: platform.locks,
  });
});

afterEach(() => {
  resetBrowser();
});

async function until<T>(
  read: () => T,
  timeout = 20_000,
): Promise<NonNullable<T>> {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for condition: ${bodyText()}`);
}

function bodyText() {
  return document.body.textContent ?? "";
}

function button(label: string) {
  return [...document.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );
}

test("post, putAudio, and switchDanceForSong recover 403 csrf_required once for the same account and never retry twice or on other 403s", async () => {
  const recoveryCalls: string[] = [];
  const recoveryQueue: CsrfRecoveryResult[] = [];
  setCsrfRecovery(async (stale) => {
    recoveryCalls.push(stale);
    return recoveryQueue.shift() ?? { kind: "unavailable" };
  });

  // 1. post() same-account single retry succeeds.
  const sentTokens: string[] = [];
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const token = new Headers(init?.headers).get("x-csrf-token") ?? "";
    sentTokens.push(token);
    if (sentTokens.length === 1) {
      return Response.json({ error: "csrf_required" }, { status: 403 });
    }
    return Response.json({ ok: true });
  });
  recoveryQueue.push({ kind: "same-account", csrf: "csrf-2" });
  const result = await post<{ ok: boolean }>("/api/logout", {}, "csrf-1");
  expect(result).toEqual({ ok: true });
  expect(recoveryCalls).toEqual(["csrf-1"]);
  expect(sentTokens).toEqual(["csrf-1", "csrf-2"]);

  // 2. post() double 403 csrf_required stops after one retry, never "Couldn’t load the community.".
  sentTokens.length = 0;
  recoveryCalls.length = 0;
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    sentTokens.push(new Headers(init?.headers).get("x-csrf-token") ?? "");
    return Response.json({ error: "csrf_required" }, { status: 403 });
  });
  recoveryQueue.push({ kind: "same-account", csrf: "csrf-2" });
  await expect(post("/api/logout", {}, "csrf-1")).rejects.toMatchObject({
    status: 403,
    code: "csrf_required",
    message: "This changed. Reload to continue.",
  });
  expect(recoveryCalls).toEqual(["csrf-1"]);
  expect(sentTokens).toEqual(["csrf-1", "csrf-2"]);

  // 3. Other-account and signed-out refusals never retry and use Arabic under ?lang=ar.
  history.replaceState(null, "", "/?lang=ar");
  sentTokens.length = 0;
  recoveryCalls.length = 0;
  recoveryQueue.push({ kind: "other-account" });
  await expect(post("/api/logout", {}, "csrf-1")).rejects.toMatchObject({
    status: 403,
    code: "csrf_required",
    message: csrfRefusalMessage("other-account", "ar"),
  });
  expect(sentTokens).toEqual(["csrf-1"]);

  sentTokens.length = 0;
  recoveryQueue.push({ kind: "signed-out" });
  await expect(post("/api/logout", {}, "csrf-1")).rejects.toMatchObject({
    status: 403,
    code: "csrf_required",
    message: csrfRefusalMessage("signed-out", "ar"),
  });
  expect(sentTokens).toEqual(["csrf-1"]);
  history.replaceState(null, "", originalUrl);

  // 4. Non-csrf_required JSON 403 and stalled non-JSON 403 never call recovery or hang.
  recoveryCalls.length = 0;
  vi.stubGlobal("fetch", async () =>
    Response.json({ error: "owner_publication_only" }, { status: 403 }),
  );
  await expect(post("/api/uploads", {}, "csrf-1")).rejects.toMatchObject({
    status: 403,
    code: "owner_publication_only",
    message: "Only the community owner can release songs here.",
  });
  expect(recoveryCalls).toEqual([]);

  let stalledReads = 0;
  const stalled403 = new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 403,
  });
  stalled403.json = () => {
    stalledReads++;
    return new Promise(() => {});
  };
  vi.stubGlobal("fetch", async () => stalled403);
  let stalledError: unknown;
  try {
    await post("/api/uploads", {}, "csrf-1");
  } catch (err) {
    stalledError = err;
  }
  expect(stalledError).toBeInstanceOf(CommunityRequestError);
  expect((stalledError as CommunityRequestError).status).toBe(403);
  expect((stalledError as CommunityRequestError).message).not.toContain(
    "Couldn’t load the community.",
  );
  expect(stalledReads).toBe(0);
  expect(recoveryCalls).toEqual([]);

  // 5. putAudio() and switchDanceForSong() also retry once for same account.
  sentTokens.length = 0;
  recoveryCalls.length = 0;
  recoveryQueue.push({ kind: "same-account", csrf: "csrf-audio-2" });
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const token = new Headers(init?.headers).get("x-csrf-token") ?? "";
    sentTokens.push(token);
    if (sentTokens.length === 1) {
      return Response.json({ error: "csrf_required" }, { status: 403 });
    }
    return Response.json({ ok: true });
  });
  await putAudio("/api/uploads/1/audio", new File(["a"], "a.mp3", { type: "audio/mpeg" }), "csrf-audio-1");
  expect(sentTokens).toEqual(["csrf-audio-1", "csrf-audio-2"]);
  expect(recoveryCalls).toEqual(["csrf-audio-1"]);

  sentTokens.length = 0;
  recoveryCalls.length = 0;
  recoveryQueue.push({ kind: "same-account", csrf: "csrf-dance-2" });
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const token = new Headers(init?.headers).get("x-csrf-token") ?? "";
    sentTokens.push(token);
    if (sentTokens.length === 1) {
      return Response.json({ error: "csrf_required" }, { status: 403 });
    }
    return Response.json({
      version: "pirate.dance-song-switch/1",
      communityId: COMMUNITY,
      postId: SONG_ID,
      enabled: true,
    });
  });
  const switched = await switchDanceForSong(SONG_ID, true, "csrf-dance-1");
  expect(switched.enabled).toBe(true);
  expect(sentTokens).toEqual(["csrf-dance-1", "csrf-dance-2"]);
  expect(recoveryCalls).toEqual(["csrf-dance-1"]);
});

async function mountLiveApp(initialSession: SessionState, path = "/#/settings") {
  let currentSession: SessionState = initialSession;
  let sessionFailureCount = 0;
  const profiles: Record<string, { revision: number; displayName: string | null; bio: string | null }> = {
    [AUTHOR_A]: { revision: 1, displayName: "Account A", bio: null },
    [AUTHOR_B]: { revision: 1, displayName: "Account B", bio: null },
  };
  const counts = {
    session: 0,
    profilePutTokens: [] as string[],
    logoutTokens: [] as string[],
  };

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      location.origin,
    );
    const pathname = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const token = new Headers(init?.headers).get("x-csrf-token") ?? "";

    if (pathname === "/.well-known/pirate-client.json") {
      return Response.json({
        schema: "pirate.community-client-config/1",
        canonicalOrigin: location.origin,
        communityId: COMMUNITY,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en", "ar"],
        mirrors: [],
      });
    }
    if (pathname === "/api/public/community") {
      return Response.json({ communityId: COMMUNITY, name: "Harbor", posts: [] });
    }
    if (pathname === "/api/capabilities" || pathname === "/api/capabilities/opening") {
      return Response.json({
        schema: "pirate.community-capabilities/1",
        signIn: true,
        upload: false,
        publication: false,
        membership: false,
      });
    }
    if (pathname === "/api/session") {
      counts.session++;
      if (sessionFailureCount > 0) {
        sessionFailureCount--;
        return Response.json({ error: "session_unavailable" }, { status: 503 });
      }
      if (!currentSession) {
        return Response.json({ error: "session_required" }, { status: 401 });
      }
      return Response.json({
        authenticated: true,
        communityId: COMMUNITY,
        authorId: currentSession.authorId,
        mossAddress: currentSession.mossAddress,
        csrf: currentSession.csrf,
        creator: null,
        pendingConnection: null,
        publicResults: "on",
        publisher: false,
      });
    }
    if (pathname === "/api/profile/owner") {
      if (!currentSession) return Response.json({ error: "session_required" }, { status: 401 });
      if (method === "PUT") {
        counts.profilePutTokens.push(token);
        if (token !== currentSession.csrf) {
          return Response.json({ error: "csrf_required" }, { status: 403 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          mutationId: string;
          expectedRevision: number;
          displayName: string | null;
          bio: string | null;
        };
        const current = profiles[currentSession.authorId]!;
        profiles[currentSession.authorId] = {
          revision: current.revision + 1,
          displayName: body.displayName,
          bio: body.bio,
        };
        return Response.json({
          schema: "pirate.community-profile-mutation/1",
          mutationId: body.mutationId,
          profile: {
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY,
            authorId: currentSession.authorId,
            revision: profiles[currentSession.authorId]!.revision,
            displayName: profiles[currentSession.authorId]!.displayName,
            bio: profiles[currentSession.authorId]!.bio,
            avatarRef: null,
            coverRef: null,
          },
        });
      }
      const p = profiles[currentSession.authorId]!;
      return Response.json({
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY,
        accountId:
          currentSession.authorId === AUTHOR_A
            ? "11111111-1111-4111-8111-111111111111"
            : "22222222-2222-4222-8222-222222222222",
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY,
          authorId: currentSession.authorId,
          revision: p.revision,
          displayName: p.displayName,
          bio: p.bio,
          avatarRef: null,
          coverRef: null,
        },
        capabilities: { metadata: true, handles: false, publicMedia: false },
      });
    }
    if (pathname.startsWith("/api/profile/owner/mutations/")) {
      if (!currentSession) return Response.json({ error: "session_required" }, { status: 401 });
      return Response.json({
        schema: "pirate.community-profile-receipt-read/1",
        receipt: null,
      });
    }
    if (pathname === "/api/logout") {
      counts.logoutTokens.push(token);
      if (!currentSession) return Response.json({ error: "session_required" }, { status: 401 });
      if (token !== currentSession.csrf) {
        return Response.json({ error: "csrf_required" }, { status: 403 });
      }
      currentSession = null;
      return Response.json({ signedOut: true });
    }
    if (pathname === "/api/pirate-names/mine") {
      return new Response("not_found", { status: 404 });
    }
    if (pathname === "/api/public/authors") {
      return Response.json({
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY,
        profiles: [],
      });
    }
    if (pathname === "/api/live/posts") {
      return Response.json({
        schema: "pirate.community-live-posts/1",
        communityId: COMMUNITY,
        livePosts: [],
      });
    }
    return Response.json({});
  });

  history.replaceState(null, "", path);
  const root = document.createElement("div");
  root.id = "app";
  document.body.append(root);
  const entry = await import("../src/live/entry.tsx");
  dispose = entry.disposeApplication;

  return {
    counts,
    profiles,
    setSession: (next: SessionState) => {
      currentSession = next;
    },
    failNextSessions: (n: number) => {
      sessionFailureCount = n;
    },
  };
}

async function setField(selector: string, value: string) {
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  expect(el).not.toBeNull();
  el!.value = value;
  el!.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("entry recovers 403 csrf_required on Profile Editor save without losing typed text, and refuses another account plainly", async () => {
  const app = await mountLiveApp({
    authorId: AUTHOR_A,
    mossAddress: WALLET_A,
    csrf: "csrf-a-1",
    displayName: "Account A",
  });

  await until(() => bodyText().includes("Account A") && Boolean(button("Edit profile")));
  button("Edit profile")!.click();
  await until(() => document.querySelector("#profile-display-name"));

  // 1. Same-account stale CSRF: reads /api/session once, retries PUT once, saves typed fields.
  await setField("#profile-display-name", "Updated Name");
  await setField("#profile-bio", "Updated Bio");
  app.setSession({
    authorId: AUTHOR_A,
    mossAddress: WALLET_A,
    csrf: "csrf-a-2",
    displayName: "Account A",
  });
  app.counts.session = 0;
  app.counts.profilePutTokens.length = 0;
  button("Save profile")!.click();
  await until(() => bodyText().includes("Profile saved."));
  expect(app.counts.session).toBe(1);
  expect(app.counts.profilePutTokens).toEqual(["csrf-a-1", "csrf-a-2"]);
  expect(app.profiles[AUTHOR_A]!.displayName).toBe("Updated Name");
  expect(app.profiles[AUTHOR_A]!.bio).toBe("Updated Bio");
  expect(bodyText()).not.toContain("Couldn’t load the community.");

  // 2. Stale CSRF when /api/session is unavailable: keeps typed text and shows plain sentence.
  await setField("#profile-display-name", "Unsaved Name");
  await setField("#profile-bio", "Unsaved Bio");
  app.setSession({
    authorId: AUTHOR_A,
    mossAddress: WALLET_A,
    csrf: "csrf-a-3",
    displayName: "Account A",
  });
  app.failNextSessions(1);
  app.counts.session = 0;
  app.counts.profilePutTokens.length = 0;
  button("Save profile")!.click();
  await until(() => bodyText().includes("This changed. Reload to continue."));
  expect(app.counts.session).toBe(1);
  expect(app.counts.profilePutTokens).toEqual(["csrf-a-2"]);
  expect(document.querySelector<HTMLInputElement>("#profile-display-name")?.value).toBe("Unsaved Name");
  expect(document.querySelector<HTMLTextAreaElement>("#profile-bio")?.value).toBe("Unsaved Bio");
  expect(bodyText()).not.toContain("Couldn’t load the community.");

  // 3. Stale CSRF when another account is signed in: does not retry, shows real account + plain sentence.
  app.setSession({
    authorId: AUTHOR_B,
    mossAddress: WALLET_B,
    csrf: "csrf-b-1",
    displayName: "Account B",
  });
  app.counts.session = 0;
  app.counts.profilePutTokens.length = 0;
  button("Save profile")!.click();
  await until(
    () =>
      bodyText().includes("Another account is signed in.") &&
      bodyText().includes("Account B"),
  );
  expect(app.counts.session).toBe(1);
  expect(app.counts.profilePutTokens).toEqual(["csrf-a-2"]);
  expect(app.profiles[AUTHOR_B]!.displayName).toBe("Account B");
  expect(app.profiles[AUTHOR_B]!.bio).toBeNull();
  expect(bodyText()).not.toContain("Couldn’t load the community.");
});

test("entry handles stale CSRF on Sign out for same account and refuses signing out another account", async () => {
  const app = await mountLiveApp({
    authorId: AUTHOR_A,
    mossAddress: WALLET_A,
    csrf: "csrf-a-1",
    displayName: "Account A",
  });
  await until(() => bodyText().includes("Account A") && Boolean(button("Sign out")));

  // Another account signed in: Sign out must not retry onto Account B or overwrite last-sign-in.
  localStorage.setItem(LAST_SIGN_IN_KEY, WALLET_B.toLowerCase());
  app.setSession({
    authorId: AUTHOR_B,
    mossAddress: WALLET_B,
    csrf: "csrf-b-1",
    displayName: "Account B",
  });
  app.counts.session = 0;
  app.counts.logoutTokens.length = 0;
  button("Sign out")!.click();
  await until(
    () =>
      bodyText().includes("Another account is signed in.") &&
      bodyText().includes("Account B") &&
      Boolean(button("Sign out")) &&
      !button("Sign out")!.disabled,
  );
  expect(app.counts.session).toBe(1);
  expect(app.counts.logoutTokens).toEqual(["csrf-a-1"]);
  expect(localStorage.getItem(LAST_SIGN_IN_KEY)).toBe(WALLET_B.toLowerCase());
  expect(bodyText()).not.toContain("Couldn’t load the community.");

  // Same account with rotated CSRF: Sign out refreshes once, retries once, and signs out.
  app.setSession({
    authorId: AUTHOR_B,
    mossAddress: WALLET_B,
    csrf: "csrf-b-2",
    displayName: "Account B",
  });
  app.counts.session = 0;
  app.counts.logoutTokens.length = 0;
  button("Sign out")!.click();
  await until(() => Boolean(button("Sign in")));
  expect(app.counts.session).toBe(1);
  expect(app.counts.logoutTokens).toEqual(["csrf-b-1", "csrf-b-2"]);
  expect(localStorage.getItem(LAST_SIGN_IN_KEY)).toBe("signed-out");
});

test("storage events from rememberSignIn and forgetSignIn sync another tab once, keep typed edits on same-account refresh, and add zero single-tab reads", async () => {
  const app = await mountLiveApp({
    authorId: AUTHOR_A,
    mossAddress: WALLET_A,
    csrf: "csrf-a-1",
    displayName: "Account A",
  });
  await until(() => bodyText().includes("Account A") && Boolean(button("Edit profile")));
  expect(app.counts.session).toBe(1);

  // Ordinary single tab: local rememberSignIn / forgetSignIn do not trigger extra /api/session reads.
  rememberSignIn(WALLET_A);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(app.counts.session).toBe(1);

  // Open editor and type unsaved text; same-account storage event updates CSRF without clearing fields.
  button("Edit profile")!.click();
  await until(() => document.querySelector("#profile-display-name"));
  await setField("#profile-display-name", "Still Typing");
  await setField("#profile-bio", "Keep This Draft");

  // Unrelated key and removeItem (newValue === null) cause zero /api/session reads.
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "unrelated-key",
      newValue: "1",
      storageArea: localStorage,
    }),
  );
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: LAST_SIGN_IN_KEY,
      newValue: null,
      oldValue: WALLET_A.toLowerCase(),
      storageArea: localStorage,
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(app.counts.session).toBe(1);

  // Same account signed in on another tab: one /api/session read, typed fields remain intact.
  app.setSession({
    authorId: AUTHOR_A,
    mossAddress: WALLET_A,
    csrf: "csrf-a-2",
    displayName: "Account A",
  });
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: LAST_SIGN_IN_KEY,
      newValue: WALLET_A.toLowerCase(),
      oldValue: null,
      storageArea: localStorage,
    }),
  );
  await until(() => app.counts.session === 2);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(app.counts.session).toBe(2);
  expect(document.querySelector<HTMLInputElement>("#profile-display-name")?.value).toBe("Still Typing");
  expect(document.querySelector<HTMLTextAreaElement>("#profile-bio")?.value).toBe("Keep This Draft");

  // Another tab signs out (forgetSignIn): one /api/session read, tab shows signed out.
  app.setSession(null);
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: LAST_SIGN_IN_KEY,
      newValue: "signed-out",
      oldValue: WALLET_A.toLowerCase(),
      storageArea: localStorage,
    }),
  );
  await until(() => Boolean(button("Sign in")));
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(app.counts.session).toBe(3);

  // Another tab signs in as Account B (rememberSignIn): one /api/session read, tab shows Account B.
  app.setSession({
    authorId: AUTHOR_B,
    mossAddress: WALLET_B,
    csrf: "csrf-b-1",
    displayName: "Account B",
  });
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: LAST_SIGN_IN_KEY,
      newValue: WALLET_B.toLowerCase(),
      oldValue: "signed-out",
      storageArea: localStorage,
    }),
  );
  await until(() => bodyText().includes("Account B"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(app.counts.session).toBe(4);
  forgetSignIn();
});
