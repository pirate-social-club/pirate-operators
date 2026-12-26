import { createMemo, createSignal, flush, lazy } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { loadOnce } from "../src/live/load-once.ts";
import {
  createPrefetchStep,
  mayPrefetchPages,
  prefetchPagesSequentially,
} from "../src/live/prefetch-pages.ts";
import {
  createDelayedLoading,
  DeferredFeatureBoundary,
} from "../src/ui/deferred-feature-boundary.tsx";
import type { CommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import {
  ProfilePagesMount,
  type OwnerVideosConfig,
} from "../src/shell/profiles/profile-pages.tsx";
import { videoClipSummary } from "../src/media/video-moderation.tsx";
import { VideoRevokeDialog } from "../src/media/video-revoke-dialog.tsx";

const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("loadOnce forgets a rejected load by default so the next tap retries, and keeps failure only with keepFailure", async () => {
  let calls = 0;
  const loader = loadOnce(async () => {
    calls++;
    if (calls === 1) throw new Error("network_drop");
    return { ok: true, attempt: calls };
  });

  await expect(loader()).rejects.toThrow("network_drop");
  const recovered = await loader();
  expect(recovered).toEqual({ ok: true, attempt: 2 });
  // Resolved promise stays shared across subsequent callers.
  expect(await loader()).toBe(recovered);
  expect(calls).toBe(2);

  // Failed background prefetch must never spoil a later user tap.
  let prefetchCalls = 0;
  const prefetched = loadOnce(async () => {
    prefetchCalls++;
    if (prefetchCalls === 1) throw new Error("prefetch_404");
    return { page: "community" };
  });
  await prefetchPagesSequentially([prefetched], () => true);
  expect(prefetchCalls).toBe(1);
  expect(await prefetched()).toEqual({ page: "community" });
  expect(prefetchCalls).toBe(2);

  // Stylesheet-bearing chunks (learningPages) keep the failed promise when opted in.
  let styledCalls = 0;
  const keepFailed = loadOnce(
    async () => {
      styledCalls++;
      throw new Error("style_failed");
    },
    { keepFailure: true },
  );
  await expect(keepFailed()).rejects.toThrow("style_failed");
  await expect(keepFailed()).rejects.toThrow("style_failed");
  expect(styledCalls).toBe(1);
});

test("createDelayedLoading stays quiet under 300 ms and shows loading after 300 ms", () => {
  vi.useFakeTimers();
  const [pending, setPending] = createSignal(false);
  let showing!: () => boolean;
  const dispose = render(() => {
    showing = createDelayedLoading(pending, 300);
    return <span data-busy={showing() ? "true" : "false"} />;
  }, document.body);
  disposers.push(dispose);

  setPending(true);
  flush();
  vi.advanceTimersByTime(250);
  flush();
  expect(showing()).toBe(false);

  vi.advanceTimersByTime(60);
  flush();
  expect(showing()).toBe(true);

  setPending(false);
  flush();
  expect(showing()).toBe(false);

  // Clearing before 300 ms never flashes loading.
  setPending(true);
  flush();
  vi.advanceTimersByTime(150);
  flush();
  setPending(false);
  flush();
  vi.advanceTimersByTime(300);
  flush();
  expect(showing()).toBe(false);
});

test("mayPrefetchPages skips hidden or offline tabs and createPrefetchStep uses plain fetch without poisoning import()", async () => {
  expect(mayPrefetchPages({ onLine: false }, { visibilityState: "visible" })).toBe(false);
  expect(mayPrefetchPages({ onLine: true }, { visibilityState: "hidden" })).toBe(false);
  expect(mayPrefetchPages({ onLine: true, connection: { saveData: false, effectiveType: "4g" } }, { visibilityState: "visible" })).toBe(true);

  const script = document.createElement("script");
  script.setAttribute("data-code-testpage", "app/assets/test-page-abc12345.js");
  document.head.append(script);
  const fallback = vi.fn(async () => ({ ok: true }));
  let hits = 0;
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const transport: typeof fetch = async () => {
    hits++;
    if (hits === 1) return new Response("missing", { status: 404 });
    await secondGate;
    return new Response("export const ok = 1;", { status: 200 });
  };
  try {
    const step = createPrefetchStep("testpage", fallback, transport);
    await expect(step()).rejects.toThrow("prefetch_404");
    expect(fallback).not.toHaveBeenCalled();
    // Concurrent hover + focus calls share one in-flight fetch instead of firing duplicates.
    const first = step();
    const second = step();
    releaseSecond();
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(hits).toBe(2);
    expect(fallback).not.toHaveBeenCalled();
  } finally {
    script.remove();
  }
});

test("DeferredFeatureBoundary suppresses error wall while suppressError is true and shows Close beside Reload when false", async () => {
  const [suppress, setSuppress] = createSignal(true);
  const onExit = vi.fn();
  const FailingLazy = lazy(() =>
    Promise.reject<{ default: () => null }>(new Error("chunk_404")),
  );
  const dispose = render(
    () => (
      <DeferredFeatureBoundary
        feature="Sign in"
        loadingFallback={null}
        suppressError={suppress()}
        exitLabel="Close"
        onExit={onExit}
      >
        <FailingLazy />
      </DeferredFeatureBoundary>
    ),
    document.body,
  );
  disposers.push(dispose);

  await Promise.resolve();
  await Promise.resolve();
  expect(document.querySelector("[data-deferred-feature-error]")).toBeNull();

  setSuppress(false);
  flush();
  await vi.waitFor(() =>
    expect(document.querySelector("[data-deferred-feature-error]")).not.toBeNull(),
  );
  const buttons = Array.from(document.querySelectorAll("button")).map((b) =>
    b.textContent?.trim(),
  );
  expect(buttons).toContain("Reload page");
  expect(buttons).toContain("Close");

  const closeBtn = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "Close",
  );
  closeBtn!.click();
  expect(onExit).toHaveBeenCalledTimes(1);
});

test("ProfilePagesMount keeps OwnerVideos mounted without aborting in-flight reads when boot refreshes in the background", async () => {
  const COMMUNITY = `0x${"b".repeat(64)}`;
  const AUTHOR = `0x${"8".repeat(64)}`;
  const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";

  let aborted = false;
  let resolveList!: (response: Response) => void;
  const fetchSpy = vi.fn<typeof fetch>((_input, init) => {
    init?.signal?.addEventListener("abort", () => {
      aborted = true;
    });
    return new Promise<Response>((done) => {
      resolveList = done;
    });
  });
  vi.stubGlobal("fetch", fetchSpy);

  const [boot, setBoot] = createSignal({
    communityId: COMMUNITY,
    publicVideo: true,
    rev: 1,
  });

  const integration: CommunityProfileIntegration = {
    state: () => ({
      view: {
        kind: "ready",
        owner: {
          schema: "pirate.community-profile-owner/1",
          communityId: COMMUNITY,
          accountId: ACCOUNT_ID,
          profile: {
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY,
            authorId: AUTHOR,
            revision: 1,
            displayName: "Harbor Member",
            bio: null,
            avatarRef: null,
            coverRef: null,
          },
          capabilities: { metadata: true, handles: false, publicMedia: true },
        },
      },
      mutation: "idle",
    }),
    authorityKey: () => `${COMMUNITY}:csrf-1`,
    ownerAccountId: () => ACCOUNT_ID,
    client: () => undefined,
    controller: () => undefined,
  };

  const showOwnerVideos = createMemo(() =>
    Boolean(boot().publicVideo && integration.ownerAccountId()),
  );
  const authorityKey = createMemo(
    () => `${boot().communityId}:${integration.authorityKey()}`,
  );
  const accountId = createMemo(() => integration.ownerAccountId() ?? "");
  const ownerVideos: OwnerVideosConfig = {
    show: showOwnerVideos,
    authorityKey,
    accountId,
    csrf: () => "csrf-1",
    onWithdrawn: () => {},
  };

  const dispose = render(
    () => (
      <ProfilePagesMount
        integration={integration}
        view="settings"
        communityId={boot().communityId}
        authorityKey="csrf-1"
        navigate={() => {}}
        signIn={async () => {}}
        logout={async () => {}}
        canSignIn
        canSignOut
        publicVideo={boot().publicVideo}
        ownerVideos={ownerVideos}
      />
    ),
    document.body,
  );
  disposers.push(dispose);

  const videosButton = () =>
    Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Your videos"),
    );

  await vi.waitFor(() => expect(videosButton()).toBeTruthy());
  videosButton()!.click();
  await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  expect(videosButton()!.getAttribute("aria-expanded")).toBe("true");

  // Simulate a background refresh() updating boot() with a new object for the same community.
  setBoot({ communityId: COMMUNITY, publicVideo: true, rev: 2 });
  flush();
  await Promise.resolve();

  expect(aborted).toBe(false);
  expect(videosButton()!.getAttribute("aria-expanded")).toBe("true");
  expect(fetchSpy).toHaveBeenCalledTimes(1);

  resolveList(
    Response.json({
      version: "pirate.community-media/1",
      items: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          title: "Harbor Signal",
          state: "ready",
          durationMs: 4000,
          createdAt: 1_796_582_400_000,
          readyAt: 1_796_582_400_000,
        },
      ],
      cursor: null,
    }),
  );
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Harbor Signal"),
  );
});

test("videoClipSummary and VideoRevokeDialog distinguish two takes of the same song by author and time", async () => {
  const take1 = {
    id: "11111111-1111-4111-8111-111111111111",
    songKey: "0x" + "2".repeat(64),
    songRevision: 1,
    title: "Harbor Signal",
    readyAt: Date.UTC(2026, 11, 26, 4, 10, 0),
    playbackUrl: "/api/media/11111111-1111-4111-8111-111111111111/playback",
    durationMs: 4000,
  };
  const take2 = {
    ...take1,
    id: "22222222-2222-4222-8222-222222222222",
    readyAt: Date.UTC(2026, 11, 26, 4, 15, 30),
    playbackUrl: "/api/media/22222222-2222-4222-8222-222222222222/playback",
  };
  const s1 = videoClipSummary(take1, "member-one", "en");
  const s2 = videoClipSummary(take2, "member-two", "en");
  expect(s1.title).toBe("Harbor Signal");
  expect(s1.detail).toContain("member-one");
  expect(s2.detail).toContain("member-two");
  expect(s1.detail).not.toBe(s2.detail);

  // Even for the same author, two takes have distinct timestamps.
  const sameAuthor2 = videoClipSummary(take2, "member-one", "en");
  expect(sameAuthor2.detail).not.toBe(s1.detail);

  const dispose = render(
    () => (
      <VideoRevokeDialog
        target={take2}
        authorHandle="member-two"
        pending={false}
        error=""
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    ),
    document.body,
  );
  disposers.push(dispose);

  await vi.waitFor(() =>
    expect(document.querySelector("[data-video-revoke-clip]")).not.toBeNull(),
  );
  const clipText =
    document.querySelector("[data-video-revoke-clip]")?.textContent ?? "";
  expect(clipText).toContain("Harbor Signal");
  expect(clipText).toContain("member-two");
});
