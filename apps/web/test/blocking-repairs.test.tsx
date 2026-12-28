// Ways blocking repairs can fail:
// 1. Mid-session block (starting unblocked) shows "signed out" / "Couldn't load" on Study, Karaoke,
//    Settings, Dance, or Dance queue, or Dance clears the live session and locks out Wallet/Sign out.
// 2. A failed-video notice drops that the video failed, tells an unblocked member they are still
//    restricted, or withholds recovery after unblocking.
// 3. Profile (/#/account) or Post (/#/publish) after reload shows "Couldn't load" with "Try again"
//    instead of the shared restricted sentence, or Profile loses Settings / Sign out.
// 4. The owner's blocked list hides a load failure as empty, shows when empty, or drops ?lang=ar.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import {
  accountRestrictedSentence,
  blockedAccountsFailedText,
  isAccountRestricted,
  restrictedVideoFailedText,
  setAccountRestricted,
  setRestrictedSessionCheck,
} from "../src/live/account-restricted.ts";
import { learningRequest } from "../src/karaoke/operator-learning-http.ts";
import { StudyPage } from "../src/study/page.tsx";
import { KaraokePage } from "../src/karaoke/page.tsx";
import { CommunityAccountSettings } from "../src/shell/profiles/settings.tsx";
import { CommunityProfilePage } from "../src/shell/profiles/pages.tsx";
import { createCommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import { BlockedAccounts } from "../src/shell/profiles/blocked-accounts.tsx";
import { LiveNotifications } from "../src/live/notifications.tsx";
import { DanceOperatorQueueView } from "../src/dance/operator-queue.tsx";
import {
  DanceProductionPage,
  createProductionDanceProducer,
} from "../src/dance/production.tsx";
import { fallbackUserName } from "../src/shell/fallback-name.ts";
import { danceUrl } from "../src/shell/routing.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const communityId = "0x" + "1".repeat(64);
const postId = "0x" + "2".repeat(64);
const authorId = "0x" + "3".repeat(64);
const otherAuthorId = "0x" + "4".repeat(64);
const wallet = "0x" + "a".repeat(40);
const sentence = accountRestrictedSentence("en");
const studySong = {
  chainId: 6343,
  postsContract: "0x" + "5".repeat(40),
  communityId,
  postId,
  lyricRevision: 1,
};
const danceCapability = {
  version: "pirate.dance-capability/2",
  captureProfile: "private-v2",
  communityId,
  media: {
    version: "pirate.community-media/1",
    purpose: "private-review",
    policyVersion: "pirate.dance-private/1",
    maximumBytes: 50_000_000,
  },
};

let dispose: (() => void) | undefined;
const originalUrl = location.href;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  setRestrictedSessionCheck(null);
  setAccountRestricted(false);
  localStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, "", originalUrl);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function held403() {
  let reads = 0;
  const response = new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 403,
  });
  const original = response.json.bind(response);
  response.json = () => {
    reads++;
    return original();
  };
  return { response, reads: () => reads };
}

test("mid-session block switches Study, private-v5 Study, Karaoke, and Settings to the restricted sentence via one session check", async () => {
  // Opening Study 403 while starting unblocked: re-reads /api/session once, never reads held 403 body.
  const studyHeld = held403();
  let sessionCalls = 0;
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    if (String(url) === "/api/session") {
      sessionCalls++;
      return Response.json({ authenticated: true, mossAddress: wallet, blocked: true });
    }
    return studyHeld.response;
  });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => <StudyPage postId={postId} title="Evening song" account={wallet} csrf="csrf-1" onExit={() => {}} onConnect={() => {}} />,
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(sessionCalls).toBe(1);
  expect(studyHeld.reads()).toBe(0);
  expect(host.textContent).not.toContain("Sign in to study");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(false);
  dispose();

  // Web2 private-v5 Study (StudyingRouteView) 403 while starting unblocked.
  setAccountRestricted(false);
  const v5Held = held403();
  sessionCalls = 0;
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    if (String(url) === "/api/session") {
      sessionCalls++;
      return Response.json({ authenticated: true, mossAddress: wallet, csrf: "csrf-1", blocked: true });
    }
    return v5Held.response;
  });
  host.replaceChildren();
  dispose = render(
    () => (
      <StudyPage
        postId={postId}
        title="Evening song"
        account={wallet}
        csrf="csrf-1"
        studyRuntime="private-v5"
        lessonId="11111111-1111-4111-8111-111111111111"
        song={studySong}
        onExit={() => {}}
        onConnect={() => {}}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(sessionCalls).toBe(1);
  // v5Held's stream never closes: the restricted sentence appeared without awaiting the held 403 body.
  expect(host.textContent).not.toContain("Sign in to study");
  dispose();

  // Opening Karaoke 403 while starting unblocked.
  setAccountRestricted(false);
  const karaokeHeld = held403();
  sessionCalls = 0;
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    const path = String(url);
    if (path === "/api/session") {
      sessionCalls++;
      return Response.json({ authenticated: true, mossAddress: wallet, blocked: true });
    }
    if (path.endsWith("/karaoke"))
      return Response.json({ lines: [{ lineId: "l1", ordinal: 0, text: "Line", startMs: 0, endMs: 2000, words: [] }], segments: [] });
    return karaokeHeld.response;
  });
  host.replaceChildren();
  dispose = render(
    () => <KaraokePage communityId={communityId} postId={postId} title="Evening song" account={wallet} csrf="csrf-1" onExit={() => {}} onConnect={() => {}} />,
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(sessionCalls).toBe(1);
  expect(karaokeHeld.reads()).toBe(0);
  expect(host.textContent).not.toContain("Sign in to sing");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(false);
  dispose();

  // Settings 403 while session prop does not yet have blocked: true; keeps Wallet and Sign out.
  setAccountRestricted(false);
  const settingsHeld = held403();
  sessionCalls = 0;
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    if (String(url) === "/api/session") {
      sessionCalls++;
      return Response.json({ authenticated: true, authorId, mossAddress: wallet, csrf: "csrf-1", blocked: true });
    }
    return settingsHeld.response;
  });
  const navigated: string[] = [];
  const logout = vi.fn(async () => {});
  host.replaceChildren();
  dispose = render(() => {
    const integration = createCommunityProfileIntegration({
      communityId: () => communityId,
      identity: () => ({ authorId, csrf: "csrf-1", scopeKey: "csrf-1" }),
      ready: () => true,
      skipAnonymousOwnerRead: true,
    });
    return (
      <CommunityAccountSettings
        integration={integration}
        session={{ authenticated: true, authorId, mossAddress: wallet, csrf: "csrf-1" }}
        navigate={(href) => navigated.push(href)}
        signIn={async () => {}}
        logout={logout}
        canSignIn
        canSignOut
      />
    );
  }, host);
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(sessionCalls).toBe(1);
  expect(settingsHeld.reads()).toBe(0);
  expect(host.textContent).not.toContain("Couldn’t load your account");
  const buttons = [...host.querySelectorAll("button")];
  buttons.find((b) => b.textContent?.trim() === "Wallet")!.click();
  expect(navigated).toEqual(["/wallet"]);
  buttons.find((b) => b.textContent?.trim() === "Sign out")!.click();
  await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  dispose();

  // Really signed out (403 followed by 401 on /api/session) still shows Sign in.
  setAccountRestricted(false);
  const outHeld = held403();
  vi.stubGlobal("fetch", async (url: string | URL | Request) =>
    String(url) === "/api/session" ? new Response(null, { status: 401 }) : outHeld.response,
  );
  host.replaceChildren();
  dispose = render(
    () => <StudyPage postId={postId} title="Evening song" account={wallet} csrf="csrf-1" onExit={() => {}} onConnect={() => {}} />,
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain("Sign in to study"));
  expect(outHeld.reads()).toBe(0);
  expect(isAccountRestricted()).toBe(false);
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(true);
  dispose();

  // Non-opening learningRequest still marks restricted on blocked session.
  setAccountRestricted(false);
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    if (String(url) === "/api/session")
      return Response.json({ authenticated: true, mossAddress: wallet, blocked: true });
    throw Error("unexpected");
  });
  await expect(
    learningRequest("/api/karaoke/tickets", { account: wallet, csrf: "csrf-1", body: { postId } }),
  ).rejects.toMatchObject({ status: 403, code: "account_blocked", message: sentence });
  expect(isAccountRestricted()).toBe(true);
});

test("mid-session block on Dance and Dance queue shows the restricted sentence without clearing session, while sign-out still clears", async () => {
  const held = held403();
  let sessionCalls = 0;
  const onAccessLost = vi.fn();
  const producer = createProductionDanceProducer({
    session: {
      current: () => ({ communityId, generation: "gen-1", csrf: "csrf-1", authorId }),
      subscribe: () => () => {},
    },
    maximumBytes: 1024 * 1024,
    fetcher: async (url) => {
      if (String(url) === "/api/session") {
        sessionCalls++;
        return Response.json({ authenticated: true, authorId, mossAddress: wallet, csrf: "csrf-1", blocked: true });
      }
      return held.response;
    },
  });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <DanceProductionPage
        producer={producer}
        communityId={communityId}
        route={{ kind: "post", postId }}
        onBack={() => {}}
        onSignIn={() => {}}
        onReview={() => {}}
        onManage={() => {}}
        onAccessLost={onAccessLost}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(sessionCalls).toBe(1);
  expect(held.reads()).toBe(0);
  expect(onAccessLost).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Sign in to view");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(false);
  dispose();
  producer.dispose();

  // Dance queue (observation 1) uses the same helper and does not clear session when blocked.
  setAccountRestricted(false);
  const queueHeld = held403();
  const queueAccessLost = vi.fn();
  const queueProducer = createProductionDanceProducer({
    session: {
      current: () => ({ communityId, generation: "gen-2", csrf: "csrf-1", authorId }),
      subscribe: () => () => {},
    },
    maximumBytes: 1024 * 1024,
    fetcher: async (url) =>
      String(url) === "/api/session"
        ? Response.json({ authenticated: true, authorId, mossAddress: wallet, csrf: "csrf-1", blocked: true })
        : queueHeld.response,
  });
  host.replaceChildren();
  dispose = render(
    () => <DanceOperatorQueueView producer={queueProducer} onBack={() => {}} onSignIn={() => {}} onAccessLost={queueAccessLost} />,
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(queueHeld.reads()).toBe(0);
  expect(queueAccessLost).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Sign in to review");
  dispose();
  queueProducer.dispose();

  // Really signed out on Dance still reports access loss and offers Sign in.
  setAccountRestricted(false);
  const signedOutHeld = held403();
  const signedOutAccessLost = vi.fn();
  const signedOutProducer = createProductionDanceProducer({
    session: {
      current: () => ({ communityId, generation: "gen-3", csrf: "csrf-1", authorId }),
      subscribe: () => () => {},
    },
    maximumBytes: 1024 * 1024,
    fetcher: async (url) =>
      String(url) === "/api/session" ? new Response(null, { status: 401 }) : signedOutHeld.response,
  });
  host.replaceChildren();
  dispose = render(
    () => (
      <DanceProductionPage
        producer={signedOutProducer}
        communityId={communityId}
        route={{ kind: "post", postId }}
        onBack={() => {}}
        onSignIn={() => {}}
        onReview={() => {}}
        onManage={() => {}}
        onAccessLost={signedOutAccessLost}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(signedOutAccessLost).toHaveBeenCalledTimes(1));
  expect(host.textContent).toContain("Sign in to view");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(true);
  expect(signedOutHeld.reads()).toBe(0);
  signedOutProducer.dispose();
});

test("failed video notice states the video failed because the account was restricted at the time, and restores recovery of that recording once unblocked", async () => {
  const at = Date.now() - 60_000;
  const items = [{
    kind: "video_failed", id: "11111111-1111-4111-8111-111111111111",
    at, reason: "media_account_inactive", retryUntil: at + 86_400_000,
  }];
  const read = vi.fn(async () => Response.json({ communityId, viewerAuthorId: authorId, items }));
  vi.stubGlobal("fetch", read);
  const host = document.body.appendChild(document.createElement("div"));

  // While blocked now: names the failed video + past-tense restriction, no /#/publish link.
  setAccountRestricted(true);
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(restrictedVideoFailedText("en")));
  expect(host.textContent).toContain("Your video couldn’t be posted.");
  expect(host.textContent).not.toContain("Your account is restricted.");
  expect(host.textContent).not.toContain("Post it again.");
  expect(host.querySelector('a[href="/#/publish"]')).toBeNull();
  expect(host.querySelector('button')).toBeNull();

  // Same page, same response after the block ends.
  setAccountRestricted(false);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const clock = vi.spyOn(Date, "now").mockReturnValue(at + 180_000);
  try {
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe("Check recording"));
  } finally {
    clock.mockRestore();
    visibility.mockRestore();
  }
  dispose();

  // After reopening, the same recording can still be checked.
  host.replaceChildren();
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(restrictedVideoFailedText("en")));
  expect(host.textContent).not.toContain("Your account is restricted.");
  expect(host.querySelector('a[href="/#/publish"]')).toBeNull();
  expect(host.querySelector('button')?.textContent).toBe('Check recording');
  dispose();

  // Arabic while restricted: RTL past-tense wording, no /#/publish link.
  setAccountRestricted(true);
  history.replaceState(null, "", "/?lang=ar");
  host.replaceChildren();
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(restrictedVideoFailedText("ar")));
  expect(host.querySelector('[dir="rtl"]')).not.toBeNull();
  expect(host.querySelector('a[href="/#/publish"]')).toBeNull();
  expect(host.querySelector('button')).toBeNull();
});

test("Profile (/#/account) after reload shows the restricted sentence without Try again and keeps Settings and Sign out", async () => {
  const held = held403();
  vi.stubGlobal("fetch", async () => held.response);
  const logout = vi.fn(async () => {});
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => {
    const integration = createCommunityProfileIntegration({
      communityId: () => communityId,
      identity: () => ({ authorId, csrf: "csrf-1", scopeKey: "csrf-1" }),
      ready: () => true,
      skipAnonymousOwnerRead: true,
    });
    return (
      <CommunityProfilePage
        communityId={communityId}
        authorityKey="csrf-1"
        integration={integration}
        session={{ authenticated: true, authorId, mossAddress: wallet, csrf: "csrf-1", blocked: true }}
        navigate={() => {}}
        signIn={async () => {}}
        logout={logout}
        canSignIn
        canSignOut
      />
    );
  }, host);
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(held.reads()).toBe(0);
  expect(host.textContent).not.toContain("Couldn’t load");
  expect(host.textContent).not.toContain("Try again");
  const settingsLink = [...host.querySelectorAll("a")].find((a) => a.textContent?.trim() === "Settings");
  expect(settingsLink).toBeDefined();
  expect(new URL(settingsLink!.href).hash).toBe("#/settings");
  const signOut = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Sign out");
  expect(signOut).toBeDefined();
  signOut!.click();
  await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  dispose();

  // Arabic preserves ?lang=ar on Settings link and sets dir="rtl".
  history.replaceState(null, "", "/?lang=ar#/account");
  host.replaceChildren();
  dispose = render(() => {
    const integration = createCommunityProfileIntegration({
      communityId: () => communityId,
      identity: () => ({ authorId, csrf: "csrf-1", scopeKey: "csrf-1" }),
      ready: () => true,
      skipAnonymousOwnerRead: true,
    });
    return (
      <CommunityProfilePage
        communityId={communityId}
        authorityKey="csrf-1"
        integration={integration}
        session={{ authenticated: true, authorId, mossAddress: wallet, csrf: "csrf-1", blocked: true }}
        navigate={() => {}}
        signIn={async () => {}}
        logout={logout}
        canSignIn
        canSignOut
      />
    );
  }, host);
  await vi.waitFor(() => expect(host.textContent).toContain(accountRestrictedSentence("ar")));
  expect(host.querySelector('[dir="rtl"]')).not.toBeNull();
  const arSettings = [...host.querySelectorAll("a")].find((a) => a.textContent?.trim() === "Settings");
  expect(new URL(arSettings!.href).search).toBe("?lang=ar");
});

test("BlockedAccounts hides when empty, shows an error on load failure, and renders links in English and Arabic", async () => {
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ accounts: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({
        accounts: [
          { authorId, displayName: "Member One" },
          { authorId: otherAuthorId, displayName: null },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        accounts: [{ authorId, displayName: "Member One" }],
      }),
    );
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <BlockedAccounts authorityKey="owner-1" transport={http} />, host);
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
  expect(host.textContent?.trim()).toBe("");
  dispose();

  host.replaceChildren();
  dispose = render(() => <BlockedAccounts authorityKey="owner-fail" transport={http} />, host);
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain(blockedAccountsFailedText("en")));
  dispose();

  host.replaceChildren();
  dispose = render(() => <BlockedAccounts authorityKey="owner-2" transport={http} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("a")).toHaveLength(2));
  expect(host.textContent).toContain("Blocked accounts");
  const links = [...host.querySelectorAll("a")];
  expect(links[0]!.textContent).toContain("Member One");
  expect(new URL(links[0]!.href).hash).toBe(`#profile-${authorId}`);
  expect(links[1]!.textContent).toContain(fallbackUserName(otherAuthorId));
  expect(new URL(links[1]!.href).hash).toBe(`#profile-${otherAuthorId}`);
  dispose();

  history.replaceState(null, "", "/?lang=ar");
  host.replaceChildren();
  dispose = render(() => <BlockedAccounts authorityKey="owner-3" transport={http} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("a")).toHaveLength(1));
  expect(host.textContent).toContain("الحسابات المحظورة");
  const arLink = new URL(host.querySelector("a")!.href);
  expect(arLink.search).toBe("?lang=ar");
  expect(arLink.hash).toBe(`#profile-${authorId}`);
});

test("real app entry: Post (/#/publish) after reload shows restricted sentence with no banner, and mid-session Dance block keeps session open", async () => {
  const server = { blocked: true, publicVideo: true, sessionReads: 0, capsReads: 0, ownerReads: 0 };
  const ownerReply = {
    schema: "pirate.community-profile-owner/1",
    communityId,
    accountId: "22222222-2222-4222-8222-222222222222",
    capabilities: { metadata: true, handles: false, publicMedia: true },
    profile: {
      schema: "pirate.community-profile/1",
      communityId,
      authorId,
      revision: 0,
      displayName: null,
      bio: null,
      avatarRef: null,
      coverRef: null,
    },
  };
  let held = held403();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname === "/.well-known/pirate-client.json")
      return Response.json({
        schema: "pirate.community-client-config/1",
        communityId,
        canonicalOrigin: location.origin,
        apiBase: "/api",
        protocolVersions: [5],
        defaultLanguage: "en",
        supportedLanguages: ["en", "ar"],
        mirrors: [],
      });
    if (url.pathname === "/api/session") {
      server.sessionReads++;
      return Response.json({
        authenticated: true,
        authorId,
        mossAddress: wallet,
        csrf: "csrf-1",
        creator: null,
        pendingConnection: null,
        publicResults: "on",
        ...(server.blocked ? { blocked: true } : {}),
      });
    }
    if (url.pathname === "/api/public/community")
      return Response.json({
        communityId,
        name: "Harbor Collective",
        posts: [{
          manifest: { schema: "pirate.community-post/3", postId, authorId: otherAuthorId, title: "Harbor Lights", language: "en", rating: "general" },
          audioUrl: `/api/public/posts/${postId}/audio`,
          postUrl: `/#song-${postId}`,
          transactionHash: communityId,
        }],
      });
    if (url.pathname === "/api/live/posts")
      return Response.json({ schema: "pirate.community-live-posts/1", communityId, livePosts: [] });
    if (url.pathname === "/api/feed")
      return Response.json({ schema: "pirate.community-feed/1", communityId, posts: [] });
    if (url.pathname === "/api/capabilities") {
      server.capsReads++;
      return Response.json({
        schema: "pirate.community-capabilities/1",
        signIn: true,
        publicVideo: server.publicVideo,
        publicVideoPublishing: server.publicVideo,
        dance: danceCapability,
        policyVersion: "pirate-owner-catalog/2026-11-13/1",
      });
    }
    if (url.pathname === "/api/profile/owner") {
      server.ownerReads++;
      return server.blocked ? held.response : Response.json(ownerReply);
    }
    if (url.pathname === "/api/notifications") return Response.json({ items: [] });
    if (url.pathname.startsWith("/api/dance/")) return held.response;
    return Response.json({ error: "not_found" }, { status: 404 });
  });

  // Part A: Post (/#/publish) after reload while blocked -> shared sentence, no Try again, no top banner.
  history.replaceState(null, "", "/#/publish");
  const appHost = document.body.appendChild(document.createElement("div"));
  appHost.id = "app";
  vi.resetModules();
  let app = await import("../src/live/entry.tsx");
  dispose = app.disposeApplication;
  await vi.waitFor(() => expect(appHost.textContent).toContain(sentence), { timeout: 60_000 });
  expect(appHost.textContent).not.toContain("Couldn’t load your profile");
  expect(appHost.textContent).not.toContain("Try again");
  expect(appHost.querySelector("[data-account-restricted]")).toBeNull();
  expect(held.reads()).toBe(0);
  dispose();
  dispose = undefined;

  // Part B: Blocked mid-session -> open Dance -> 403 re-checks /api/session -> Dance shows sentence, session stays alive for Settings & Wallet.
  server.blocked = false;
  server.publicVideo = false;
  server.sessionReads = 0;
  server.capsReads = 0;
  server.ownerReads = 0;
  held = held403();
  appHost.replaceChildren();
  history.replaceState(null, "", "/#/community");
  vi.resetModules();
  app = await import("../src/live/entry.tsx");
  dispose = app.disposeApplication;
  await vi.waitFor(() => {
    expect(appHost.textContent).toContain("Harbor Collective");
    expect(server.sessionReads).toBeGreaterThanOrEqual(1);
    expect(server.capsReads).toBeGreaterThanOrEqual(1);
    expect(server.ownerReads).toBeGreaterThanOrEqual(1);
  }, { timeout: 60_000 });
  expect([...appHost.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(false);

  // Owner blocks member while tab is open, then member opens Dance.
  server.blocked = true;
  const beforeReads = server.sessionReads;
  history.pushState(null, "", danceUrl(new URL(location.href), communityId, { kind: "post", postId }).href);
  window.dispatchEvent(new PopStateEvent("popstate"));
  await vi.waitFor(() => expect(appHost.textContent).toContain(sentence), { timeout: 60_000 });
  expect(server.sessionReads).toBeGreaterThan(beforeReads);
  expect(held.reads()).toBe(0);
  expect(appHost.textContent).not.toContain("Sign in to view");

  // Leaving Dance to Settings keeps the live session open so Wallet and Sign out remain available.
  history.pushState(null, "", "/#/settings");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await vi.waitFor(() => {
    expect(appHost.textContent).toContain(sentence);
    expect([...appHost.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Wallet")).toBe(true);
    expect([...appHost.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign out")).toBe(true);
  }, { timeout: 60_000 });
});
