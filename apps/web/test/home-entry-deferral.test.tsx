// @vitest-environment-options {"url":"https://community.invalid/"}
// Focused behavioral checks for deferred supporting modules on the automatic
// live entry. Ways these deferrals could fail:
//  1. A missing practice-opening chunk on a direct Study link could leave a
//     blank page, drop the destination URL, or trigger study/sign-in calls.
//  2. A missing practice-opening chunk for a signed-out practice prompt could
//     escape as an uncaught error or start sign-in without a tap.
//  3. A missing wallet-page chunk on /wallet could hang or start reward reads.
//  4. A missing dance-pages chunk on a Dance link could fail without recovery
//     or trap the viewer instead of exiting to the community.
//  5. A missing handle-runtime chunk for a signed-in member could break the
//     community shell, leave a stuck modal, or throw an unhandled rejection.
//  6. An anonymous visit could read /api/pirate-names/*, or a signed-in visit
//     could fail to load the deferred handle flow and restore focus on close.
//  7. Deferred saved learning history could lose a remembered study lesson
//     when Study closes or keep it after the session changes.
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import {
  createSavedLearningHistory,
  LearningPageMount,
  type CreateSavedLearningHistory,
} from "../src/live/learning-pages.tsx";
import type { LearningActionOwner } from "../src/live/learning-action-owner.ts";
import {
  fixtureMine,
  fixtureQuote,
  fixtureSuggestion,
} from "./pirate-names-fixtures.ts";

vi.setConfig({ testTimeout: 60_000 });

const id = (digit: string) => "0x" + digit.repeat(64);
const communityId = id("1");
const postId = id("2");
const authorId = id("3");
const walletAddress = "0x" + "6".repeat(40);
const soon = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.doUnmock("../src/live/practice-opening.tsx");
  vi.doUnmock("../src/live/wallet-page.tsx");
  vi.doUnmock("../src/live/dance-pages.tsx");
  vi.doUnmock("../src/live/handle-runtime.ts");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

interface StubOptions {
  readonly signedIn: boolean;
  readonly path: string;
  readonly study?: boolean;
  readonly dance?: boolean;
  readonly pirateNames?: boolean;
  readonly holdCommunity?: Promise<void>;
}

async function mountEntry(options: StubOptions) {
  vi.resetModules();
  const root = document.body.appendChild(document.createElement("div"));
  root.id = "app";
  history.replaceState(null, "", options.path);
  const original = location.href;
  const asked: string[] = [];
  const posts = [
    {
      manifest: {
        schema: "pirate.community-post/3",
        postId,
        authorId: id("4"),
        title: "Harbor Lights",
        language: "en",
        rating: "general",
      },
      audioUrl: "/api/public/posts/" + postId + "/audio",
      transactionHash: id("5"),
      postUrl: "/#song-" + postId,
      practice: {
        chainId: 6343,
        postsContract: "0x" + "7".repeat(40),
      },
    },
  ];
  const transport: typeof fetch = async (input) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      location.href,
    );
    asked.push(url.pathname);
    if (url.pathname === "/api/public/community" && options.holdCommunity) {
      await options.holdCommunity;
    }
    switch (url.pathname) {
      case "/.well-known/pirate-client.json":
        return Response.json({
          schema: "pirate.community-client-config/1",
          communityId,
          canonicalOrigin: location.origin,
          apiBase: "/api",
          protocolVersions: [5],
          defaultLanguage: "en",
          supportedLanguages: ["en"],
          mirrors: [],
        });
      case "/api/public/community":
        return Response.json({
          communityId,
          name: "Harbor",
          posts,
          livePosts: [],
        });
      case "/api/feed":
        return Response.json({
          schema: "pirate.community-feed/1",
          communityId,
          posts,
        });
      case "/api/live/posts":
        return Response.json({
          schema: "pirate.community-live-posts/1",
          communityId,
          livePosts: [],
        });
      case "/api/capabilities":
      case "/api/capabilities/opening":
        return Response.json({
          schema: "pirate.community-capabilities/1",
          signIn: true,
          membership: false,
          study: options.study === true,
          ...(options.study
            ? {
                learningServiceMode: "internal",
                studyRuntime: "private-v5",
              }
            : {}),
          ...(options.dance
            ? {
                dance: {
                  version: "pirate.dance-capability/2",
                  communityId,
                  captureProfile: "private-v2",
                  media: {
                    version: "pirate.community-media/1",
                    purpose: "private-review",
                    policyVersion: "pirate.dance-private/1",
                    maximumBytes: 50 * 1024 * 1024,
                  },
                },
              }
            : {}),
          policyVersion: "fixture",
        });
      case "/api/session":
        return options.signedIn
          ? Response.json({
              authenticated: true,
              communityId,
              authorId,
              csrf: "fixture-csrf",
              expiresInMs: 60_000,
              mossAddress: walletAddress,
              creator: null,
              pendingConnection: null,
              publicResults: "unavailable",
              publisher: false,
            })
          : Response.json({ error: "session_required" }, { status: 401 });
      case "/api/profile/owner":
        return options.signedIn
          ? Response.json({
              schema: "pirate.community-profile-owner/1",
              communityId,
              accountId: "22222222-2222-4222-8222-222222222222",
              capabilities: {
                metadata: true,
                handles: false,
                publicMedia: false,
              },
              profile: {
                schema: "pirate.community-profile/1",
                communityId,
                authorId,
                displayName: null,
                bio: null,
                avatarRef: null,
                coverRef: null,
                revision: 0,
              },
            })
          : Response.json({ error: "session_required" }, { status: 401 });
      case "/api/pirate-names/mine":
        return options.pirateNames
          ? Response.json(fixtureMine(null))
          : Response.json({ error: "not_found" }, { status: 404 });
      case "/api/pirate-names/suggest":
        return options.pirateNames
          ? Response.json(fixtureSuggestion("quiet-harbor-4821"))
          : Response.json({ error: "not_found" }, { status: 404 });
      case "/api/pirate-names/quote":
        return options.pirateNames
          ? Response.json(
              fixtureQuote(url.searchParams.get("label") ?? "quiet-harbor-4821"),
            )
          : Response.json({ error: "not_found" }, { status: 404 });
      default:
        return Response.json({}, { status: 404 });
    }
  };
  vi.stubGlobal("fetch", transport);
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: media.includes("min-width"),
    media,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  dispose = (await import("../src/live/entry.tsx")).disposeApplication;
  return { root, original, asked };
}

const findButton = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) =>
      (button.getAttribute("aria-label") ?? button.textContent.trim()) ===
      label,
  );

test("a failed practice-opening download offers reload and exits cleanly without starting study or sign-in", async () => {
  vi.doMock("../src/live/practice-opening.tsx", async () => {
    throw new Error("Chunk unavailable");
  });
  let releaseCommunity!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseCommunity = resolve;
  });
  try {
    const page = await mountEntry({
      signedIn: true,
      study: true,
      path: `/?study=${postId}#/songs`,
      holdCommunity: held,
    });
    await soon(() =>
      expect(
        page.root.querySelector("main[data-deferred-feature-error]")
          ?.textContent,
      ).toContain("Study could not be loaded"),
    );
    expect(findButton(page.root, "Reload page")).toBeTruthy();
    const exit = findButton(page.root, "Back to community");
    expect(exit).toBeTruthy();
    expect(location.href).toBe(page.original);
    expect(page.asked.some((path) => path.startsWith("/api/auth/"))).toBe(
      false,
    );
    expect(page.asked.some((path) => path.startsWith("/api/study/"))).toBe(
      false,
    );

    exit!.click();
    await soon(() =>
      expect(
        page.root.querySelector("main[data-deferred-feature-error]"),
      ).toBeNull(),
    );
  } finally {
    releaseCommunity();
  }
});

test("a failed practice sign-in download offers reload and exit without starting sign-in", async () => {
  vi.doMock("../src/live/practice-opening.tsx", async () => {
    throw new Error("Chunk unavailable");
  });
  const page = await mountEntry({
    signedIn: false,
    study: true,
    path: `/?study=${postId}#/songs`,
  });
  await soon(() => {
    expect(
      page.root.querySelector("main[data-deferred-feature-error]")?.textContent,
    ).toContain("Study could not be loaded");
    expect(findButton(page.root, "Exit study")).toBeTruthy();
  });
  expect(findButton(page.root, "Reload page")).toBeTruthy();
  expect(location.href).toBe(page.original);
  expect(page.asked.some((path) => path.startsWith("/api/auth/"))).toBe(false);
  expect(page.asked.some((path) => path.startsWith("/api/study/"))).toBe(false);
});

test("a failed wallet page download offers reload and back link without reward reads", async () => {
  vi.doMock("../src/live/wallet-page.tsx", async () => {
    throw new Error("Chunk unavailable");
  });
  const page = await mountEntry({
    signedIn: true,
    path: "/wallet",
  });
  await soon(() =>
    expect(
      page.root.querySelector("main[data-deferred-feature-error]")?.textContent,
    ).toContain("Wallet could not be loaded"),
  );
  expect(findButton(page.root, "Reload page")).toBeTruthy();
  const backLink = page.root.querySelector<HTMLAnchorElement>(
    'main[data-deferred-feature-error] a[href="/"]',
  );
  expect(backLink?.textContent.trim()).toBe("Back to community");
  expect(page.asked.some((path) => path.startsWith("/api/rewards/"))).toBe(
    false,
  );
});

test("a failed dance-pages download offers reload and exits cleanly to the community", async () => {
  vi.doMock("../src/live/dance-pages.tsx", async () => {
    throw new Error("Chunk unavailable");
  });
  const page = await mountEntry({
    signedIn: true,
    dance: true,
    path: `/?dance=${postId}`,
  });
  await soon(() =>
    expect(
      page.root.querySelector("main[data-deferred-feature-error]")?.textContent,
    ).toContain("Dance could not be loaded"),
  );
  expect(findButton(page.root, "Reload page")).toBeTruthy();
  const exit = findButton(page.root, "Back to community");
  expect(exit).toBeTruthy();
  exit!.click();
  await soon(() =>
    expect(
      page.root.querySelector("main[data-deferred-feature-error]"),
    ).toBeNull(),
  );
});

test("a failed handle runtime download leaves a signed-in community usable without pirate-names reads", async () => {
  vi.doMock("../src/live/handle-runtime.ts", async () => {
    throw new Error("Chunk unavailable");
  });
  const page = await mountEntry({
    signedIn: true,
    pirateNames: true,
    path: "/#/community",
  });
  await soon(() => expect(page.root.textContent).toContain("Harbor"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(page.asked.some((path) => path.startsWith("/api/pirate-names/"))).toBe(
    false,
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(findButton(page.root, "Sign in")).toBeUndefined();
});

test("anonymous visits skip pirate-names and signed-in visits load the deferred handle dialog and restore focus", async () => {
  const anon = await mountEntry({
    signedIn: false,
    pirateNames: true,
    path: "/#/community",
  });
  await soon(() => expect(anon.root.textContent).toContain("Harbor"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(anon.asked.some((path) => path.startsWith("/api/pirate-names/"))).toBe(
    false,
  );
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();

  const opener = document.body.appendChild(document.createElement("button"));
  opener.type = "button";
  opener.textContent = "Focus anchor";
  vi.spyOn(opener, "getClientRects").mockReturnValue(
    [{}] as unknown as DOMRectList,
  );
  opener.focus();

  const member = await mountEntry({
    signedIn: true,
    pirateNames: true,
    path: "/#/community",
  });
  await soon(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Choose your handle",
    ),
  );
  expect(member.asked).toContain("/api/pirate-names/mine");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const close = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) =>
      /close/i.test(button.getAttribute("aria-label") ?? button.textContent),
  );
  expect(close).toBeTruthy();
  close!.click();
  await soon(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  await soon(() => expect(document.activeElement).toBe(opener));
});

test("deferred learning history factory survives LearningPageMount unmount and clears on session change", () => {
  let delivered: CreateSavedLearningHistory | undefined;
  const accountId = "22222222-2222-4222-8222-222222222222";
  const lessonId = "lesson_0123456789abcdef";
  const [auth, setAuth] = createSignal<{
    communityId: string;
    wallet: string;
    authorId: string;
    csrf: string;
  } | null>({
    communityId,
    wallet: walletAddress,
    authorId,
    csrf: "csrf-1",
  });

  const actions: LearningActionOwner = {
    clear: () => {},
    current: () => null,
    claim: () => ({
      current: () => true,
      publish: () => {},
      release: () => {},
    }),
  };

  const { history, disposeChild } = createRoot((stop) => {
    dispose = stop;
    let disposeChild!: () => void;
    createRoot((stopChild) => {
      disposeChild = stopChild;
      LearningPageMount({
        communityId,
        route: null,
        account: walletAddress,
        csrf: "csrf-1",
        wallet: { signConsent: async () => "0x00" },
        signInPermission: false,
        actions,
        onExit: () => {},
        onConnect: () => {},
        onLessonOpened: () => {},
        onHistoryFactory: (factory) => {
          delivered = factory;
        },
      });
    });

    expect(delivered).toBe(createSavedLearningHistory);
    const history = delivered!(
      auth,
      () => {
        const current = auth();
        return current ? { ...current, accountId } : null;
      },
      () => {
        const current = auth();
        return current ? { ...current, generation: 1, accountId } : null;
      },
    );
    return { history, disposeChild };
  });

  history.study.remember(lessonId, postId);
  flush();
  expect(history.study.available()).toBe(true);

  // Leaving the learning page keeps the saved history available.
  disposeChild();
  flush();
  expect(history.study.available()).toBe(true);

  // Changing the session clears saved history.
  setAuth(null);
  flush();
  expect(history.study.available()).toBe(false);
});
