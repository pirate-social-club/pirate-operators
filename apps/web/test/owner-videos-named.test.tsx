import { createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunityClientConfig } from "../src/api-contract.ts";

const service = "https://service.invalid";
const pageOrigin = "https://site.eth.limo";
const canonicalOrigin = "https://community.example";
const communityId = "0x" + "a".repeat(64);
const token = "b".repeat(64);
const accountId = "33333333-3333-4333-8333-333333333333";
const readyVideo = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Evening song",
  state: "ready",
  durationMs: 7000,
  createdAt: 1700000000000,
  readyAt: 1700000030000,
};
const secondReadyVideo = {
  id: "55555555-5555-4555-8555-555555555555",
  title: "Morning chorus",
  state: "ready",
  durationMs: 8000,
  createdAt: 1700000005000,
  readyAt: 1700000035000,
};
const untitledVideo = {
  id: "22222222-2222-4222-8222-222222222222",
  title: null,
  state: "ready",
  durationMs: 5000,
  createdAt: 1700000010000,
  readyAt: 1700000020000,
};
const processingVideo = {
  id: "44444444-4444-4444-8444-444444444444",
  title: "Still processing",
  state: "processing",
  durationMs: 6000,
  createdAt: 1700000015000,
  readyAt: null,
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function page(items: Array<Record<string, unknown>> = [readyVideo]) {
  return Response.json({
    version: "pirate.community-media/1",
    items,
    cursor: null,
  });
}

function namedBoot(): CommunityClientConfig {
  sessionStorage.setItem(
    "pirate.named-member.scope",
    JSON.stringify({
      scope: JSON.stringify([pageOrigin, communityId, canonicalOrigin, 2, communityId]),
      until: Date.now() + 60_000,
    }),
  );
  sessionStorage.setItem("pirate.named-member.token", token);
  return {
    schema: "pirate.community-client-config/1",
    communityId,
    canonicalOrigin,
    apiBase: "/api",
    protocolVersions: [1],
    defaultLanguage: "en",
    supportedLanguages: ["en"],
    mirrors: [],
    memberAccess: { authority: communityId, generation: 2, origins: [pageOrigin] },
  };
}

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  delete window.pirateAddressGuard;
  delete window.pirateMediaWait;
  sessionStorage.clear();
  for (const attr of [
    "data-community-service",
    "data-community-origin",
    "data-community-id",
    "data-member-generation",
  ]) {
    document.documentElement.removeAttribute(attr);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (node) => node.textContent?.trim() === label,
  );

async function click(label: string) {
  await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
  button(label)!.click();
}

function configureNamedDom() {
  vi.stubGlobal("location", new URL(pageOrigin));
  const html = document.documentElement;
  html.setAttribute("data-community-service", service);
  html.setAttribute("data-community-origin", canonicalOrigin);
  html.setAttribute("data-community-id", communityId);
  html.setAttribute("data-member-generation", "2");
  window.pirateAddressGuard = (transport, url, init) => transport(url, init);
}

function createMediaHarness() {
  const events: string[] = [];
  const state = new WeakMap<HTMLMediaElement, boolean>();
  const unlocked = new WeakSet<HTMLMediaElement>();

  const setPlaying = (media: HTMLMediaElement, playing: boolean) => {
    state.set(media, playing);
    Object.defineProperty(media, "paused", {
      configurable: true,
      get: () => !(state.get(media) ?? false),
    });
  };

  const playSpy = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(function (this: HTMLMediaElement) {
      const src = this.getAttribute("src");
      events.push(`play:${src ?? "empty"}`);
      if (!src) {
        unlocked.add(this);
        return Promise.resolve();
      }
      setPlaying(this, true);
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
  const pauseSpy = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(function (this: HTMLMediaElement) {
      events.push(`pause:${this.getAttribute("src") ?? "empty"}`);
      setPlaying(this, false);
    });
  const loadSpy = vi
    .spyOn(HTMLMediaElement.prototype, "load")
    .mockImplementation(function (this: HTMLMediaElement) {
      events.push(`load:${this.getAttribute("src") ?? "empty"}`);
    });

  function installMemberPageWait(nextWait: () => Promise<void> | undefined) {
    const waitSpy = vi.fn((tap?: HTMLMediaElement) => {
      const pending = nextWait();
      if (!pending) return undefined;
      // Enforce the exact member-page.ts:251-256 gesture unlock preconditions.
      if (tap?.paused && (!tap.src || tap.error)) {
        tap.removeAttribute("src");
        tap.load();
        void tap.play().catch(() => {});
        tap.pause();
      }
      return pending;
    });
    window.pirateMediaWait = waitSpy;
    return waitSpy;
  }

  return {
    events,
    isUnlocked: (media: HTMLMediaElement) => unlocked.has(media),
    isPlaying: (media: HTMLMediaElement) => state.get(media) ?? false,
    playSpy,
    pauseSpy,
    loadSpy,
    installMemberPageWait,
  };
}

test("ordinary Web keeps relative preview with native controls, no crossorigin and x-media-account on withdrawal", async () => {
  const { OwnerVideos } = await import("../src/media/owner-videos.tsx");
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page([readyVideo, untitledVideo, processingVideo]))
    .mockResolvedValueOnce(
      Response.json({
        id: readyVideo.id,
        purpose: "public-feed",
        state: "withdrawn",
      }),
    );
  const withdrawn = vi.fn();
  const [key] = createSignal("ordinary-csrf");
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={key()}
        accountId={accountId}
        csrf={key}
        transport={http}
        onWithdrawn={withdrawn}
      />
    ),
    document.body,
  );

  await click("Your videos");
  await vi.waitFor(() =>
    expect(document.querySelectorAll("[data-owner-video]")).toHaveLength(3),
  );
  const previews = document.querySelectorAll("video");
  expect(previews).toHaveLength(1);
  expect(previews[0]!.getAttribute("src")).toBe(
    `/api/media/${readyVideo.id}/playback`,
  );
  expect(previews[0]!.getAttribute("crossorigin")).toBeNull();
  expect(previews[0]!.hasAttribute("controls")).toBe(true);
  expect(document.querySelector('button[aria-label^="Play "]')).toBeNull();

  await click("Withdraw");
  await click("Confirm withdrawal");
  await vi.waitFor(() => expect(withdrawn).toHaveBeenCalledWith(readyVideo.id));
  expect(http).toHaveBeenCalledTimes(2);
  const [deleteUrl, deleteInit] = http.mock.calls[1]!;
  expect(deleteUrl).toBe(`/api/media/${readyVideo.id}`);
  expect(deleteInit?.method).toBe("DELETE");
  expect(deleteInit?.credentials).toBe("same-origin");
  expect(deleteInit?.mode).toBe("same-origin");
  const deleteHeaders = new Headers(deleteInit?.headers);
  expect(deleteHeaders.get("x-csrf-token")).toBe("ordinary-csrf");
  expect(deleteHeaders.get("x-media-account")).toBe(accountId);
});

test("ordinary Web clears the list and shows signed-out alert on media_account_changed", async () => {
  const { OwnerVideos } = await import("../src/media/owner-videos.tsx");
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page())
    .mockResolvedValueOnce(
      Response.json({ error: "media_account_changed" }, { status: 409 }),
    );
  const withdrawn = vi.fn();
  const [key] = createSignal("ordinary-csrf");
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={key()}
        accountId={accountId}
        csrf={key}
        transport={http}
        onWithdrawn={withdrawn}
      />
    ),
    document.body,
  );

  await click("Your videos");
  await click("Withdraw");
  await click("Confirm withdrawal");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "You were signed out.",
    ),
  );
  expect(document.querySelector("[data-owner-video]")).toBeNull();
  expect(withdrawn).not.toHaveBeenCalled();
});

test("named .eth withdrawal dispatches through named actions with verified account and Bearer auth", async () => {
  configureNamedDom();
  const { configureNamedMember, memberFetch, resumeNamedSession } =
    await import("../src/live/member-service.ts");
  const { OwnerVideos } = await import("../src/media/owner-videos.tsx");

  expect(
    configureNamedMember(
      namedBoot(),
      () => import("../src/live/member-actions.ts"),
    ),
  ).toBe(true);
  resumeNamedSession();
  const sessionReply = await memberFetch("/api/session", {}, async () =>
    Response.json({ communityId, generation: 2, expiresInMs: 60_000 }),
  );
  const { csrf } = (await sessionReply.json()) as { csrf: string };

  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page())
    .mockResolvedValueOnce(
      Response.json({
        id: readyVideo.id,
        purpose: "public-feed",
        state: "withdrawn",
      }),
    );
  const withdrawn = vi.fn();
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={csrf}
        accountId={accountId}
        csrf={() => csrf}
        transport={http}
        onWithdrawn={withdrawn}
      />
    ),
    document.body,
  );

  await click("Your videos");
  await click("Withdraw");
  await click("Confirm withdrawal");
  await vi.waitFor(() => expect(withdrawn).toHaveBeenCalledWith(readyVideo.id));

  expect(http).toHaveBeenCalledTimes(2);
  const [listUrl, listInit] = http.mock.calls[0]!;
  expect(listUrl).toBe(`${service}/api/named/actions/media`);
  expect(listInit?.credentials).toBe("omit");
  expect(listInit?.mode).toBe("cors");
  expect(listInit?.referrerPolicy).toBe("no-referrer");
  const listHeaders = new Headers(listInit?.headers);
  expect(listHeaders.get("authorization")).toBe(`Bearer ${token}`);
  expect(listHeaders.get("x-media-account")).toBe(accountId);
  expect(listHeaders.has("x-csrf-token")).toBe(false);

  const [deleteUrl, deleteInit] = http.mock.calls[1]!;
  expect(deleteUrl).toBe(`${service}/api/named/actions/media/${readyVideo.id}`);
  expect(deleteInit?.method).toBe("DELETE");
  expect(deleteInit?.credentials).toBe("omit");
  expect(deleteInit?.mode).toBe("cors");
  expect(deleteInit?.referrerPolicy).toBe("no-referrer");
  const deleteHeaders = new Headers(deleteInit?.headers);
  expect(deleteHeaders.get("authorization")).toBe(`Bearer ${token}`);
  expect(deleteHeaders.get("x-media-account")).toBe(accountId);
  expect(deleteHeaders.has("x-csrf-token")).toBe(false);
  expect(document.querySelector('[role="status"]')?.textContent).toContain(
    "Video withdrawn from this community.",
  );
  expect(document.body.textContent).not.toContain(service);
});

test("named .eth preview enforces member-page pirateMediaWait preconditions and begins playback on one tap", async () => {
  configureNamedDom();
  const harness = createMediaHarness();
  const expiredWait = deferred<void>();
  let call = 0;
  const waitSpy = harness.installMemberPageWait(() =>
    call++ === 0 ? expiredWait.promise : undefined,
  );

  const { configureNamedMember, memberFetch, resumeNamedSession } =
    await import("../src/live/member-service.ts");
  const { OwnerVideos } = await import("../src/media/owner-videos.tsx");

  expect(
    configureNamedMember(
      namedBoot(),
      () => import("../src/live/member-actions.ts"),
    ),
  ).toBe(true);
  resumeNamedSession();
  const sessionReply = await memberFetch("/api/session", {}, async () =>
    Response.json({ communityId, generation: 2, expiresInMs: 60_000 }),
  );
  const { csrf } = (await sessionReply.json()) as { csrf: string };

  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page([readyVideo, secondReadyVideo]));
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={csrf}
        accountId={accountId}
        csrf={() => csrf}
        transport={http}
        onWithdrawn={vi.fn()}
      />
    ),
    document.body,
  );

  await click("Your videos");
  await vi.waitFor(() =>
    expect(document.querySelectorAll("video")).toHaveLength(2),
  );
  const [firstVideo, secondVideo] = Array.from(
    document.querySelectorAll("video"),
  );
  const firstPlay = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Play Evening song"]',
  )!;
  const secondPlay = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Play Morning chorus"]',
  )!;

  // No premature source fetch or native controls before a user tap.
  expect(firstVideo!.getAttribute("crossorigin")).toBe("anonymous");
  expect(firstVideo!.getAttribute("src")).toBeNull();
  expect(firstVideo!.hasAttribute("controls")).toBe(false);
  expect(secondVideo!.getAttribute("crossorigin")).toBe("anonymous");
  expect(secondVideo!.getAttribute("src")).toBeNull();
  expect(secondVideo!.hasAttribute("controls")).toBe(false);
  expect(waitSpy).not.toHaveBeenCalled();

  // Expired proof: single tap satisfies paused + empty src preconditions and unlocks gesture.
  firstPlay.click();
  expect(waitSpy).toHaveBeenCalledTimes(1);
  expect(waitSpy).toHaveBeenLastCalledWith(firstVideo);
  expect(harness.isUnlocked(firstVideo!)).toBe(true);
  expect(harness.events).toEqual(["load:empty", "play:empty", "pause:empty"]);
  expect(firstVideo!.getAttribute("src")).toBeNull();
  expect(firstVideo!.hasAttribute("controls")).toBe(false);
  expect(harness.isPlaying(firstVideo!)).toBe(false);

  expiredWait.resolve();
  await vi.waitFor(() => expect(harness.isPlaying(firstVideo!)).toBe(true));
  expect(firstVideo!.getAttribute("src")).toBe(
    `${service}/api/media/${readyVideo.id}/playback`,
  );
  expect(firstVideo!.paused).toBe(false);
  expect(firstVideo!.hasAttribute("controls")).toBe(true);
  expect(
    document.querySelector('button[aria-label="Play Evening song"]'),
  ).toBeNull();

  // Valid proof (non-pending wait): single tap assigns confirmed source and starts playback immediately.
  secondPlay.click();
  expect(waitSpy).toHaveBeenCalledTimes(2);
  expect(waitSpy).toHaveBeenLastCalledWith(secondVideo);
  await vi.waitFor(() => expect(harness.isPlaying(secondVideo!)).toBe(true));
  expect(secondVideo!.getAttribute("src")).toBe(
    `${service}/api/media/${secondReadyVideo.id}/playback`,
  );
  expect(secondVideo!.paused).toBe(false);
  expect(secondVideo!.hasAttribute("controls")).toBe(true);
  expect(
    document.querySelector('button[aria-label="Play Morning chorus"]'),
  ).toBeNull();
  expect(document.body.textContent).not.toContain(service);
});

test("named .eth preview denial stays private without source fetch and cancellation blocks late playback", async () => {
  configureNamedDom();
  const harness = createMediaHarness();
  const deniedWait = deferred<void>();
  const cancelledWait = deferred<void>();
  let call = 0;
  const waitSpy = harness.installMemberPageWait(() =>
    call++ === 0 ? deniedWait.promise : cancelledWait.promise,
  );

  const { configureNamedMember, memberFetch, resumeNamedSession } =
    await import("../src/live/member-service.ts");
  const { OwnerVideos } = await import("../src/media/owner-videos.tsx");

  expect(
    configureNamedMember(
      namedBoot(),
      () => import("../src/live/member-actions.ts"),
    ),
  ).toBe(true);
  resumeNamedSession();
  const sessionReply = await memberFetch("/api/session", {}, async () =>
    Response.json({ communityId, generation: 2, expiresInMs: 60_000 }),
  );
  const { csrf } = (await sessionReply.json()) as { csrf: string };

  const http = vi.fn<typeof fetch>().mockResolvedValueOnce(page());
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={csrf}
        accountId={accountId}
        csrf={() => csrf}
        transport={http}
        onWithdrawn={vi.fn()}
      />
    ),
    document.body,
  );

  await click("Your videos");
  await vi.waitFor(() => expect(document.querySelector("video")).toBeTruthy());
  const video = document.querySelector("video")!;
  const playButton = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Play Evening song"]',
  )!;

  // Denial: source stays unset, play never starts, play button remains, and no private error leaks.
  playButton.click();
  expect(waitSpy).toHaveBeenCalledTimes(1);
  expect(harness.isUnlocked(video)).toBe(true);
  deniedWait.reject(new Error("address_unavailable"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(video.getAttribute("src")).toBeNull();
  expect(video.hasAttribute("controls")).toBe(false);
  expect(harness.isPlaying(video)).toBe(false);
  expect(
    document.querySelector('button[aria-label="Play Evening song"]'),
  ).toBeTruthy();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.body.textContent).not.toContain(service);
  expect(document.body.textContent).not.toContain("address_unavailable");

  // Cancellation: collapsing Your videos invalidates the in-flight wait so late resolution does not fetch or play.
  document
    .querySelector<HTMLButtonElement>('button[aria-label="Play Evening song"]')!
    .click();
  expect(waitSpy).toHaveBeenCalledTimes(2);
  await click("Your videos");
  expect(document.querySelector("video")).toBeNull();
  cancelledWait.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(video.getAttribute("src")).toBeNull();
  expect(harness.isPlaying(video)).toBe(false);
  expect(
    harness.events.filter((entry) => entry.startsWith(`play:${service}`)),
  ).toHaveLength(0);
});

test("named .eth guest and stale-session requests refuse without network calls or service leakage", async () => {
  configureNamedDom();
  const { configureNamedMember, forgetNamedSession, memberFetch, resumeNamedSession } =
    await import("../src/live/member-service.ts");
  const { OwnerVideos } = await import("../src/media/owner-videos.tsx");

  // Guest: no named session resumed.
  const guestHttp = vi.fn<typeof fetch>();
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey="guest-key"
        accountId={accountId}
        csrf={() => "guest-key"}
        transport={guestHttp}
        onWithdrawn={vi.fn()}
      />
    ),
    document.body,
  );
  await click("Your videos");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')).toBeTruthy(),
  );
  expect(guestHttp).not.toHaveBeenCalled();
  expect(document.querySelector("video")).toBeNull();
  expect(document.body.textContent).not.toContain(service);
  dispose();
  dispose = undefined;
  document.body.replaceChildren();

  // Signed-in session forgotten before withdrawal confirm: no DELETE sent.
  expect(
    configureNamedMember(
      namedBoot(),
      () => import("../src/live/member-actions.ts"),
    ),
  ).toBe(true);
  resumeNamedSession();
  const sessionReply = await memberFetch("/api/session", {}, async () =>
    Response.json({ communityId, generation: 2, expiresInMs: 60_000 }),
  );
  const { csrf } = (await sessionReply.json()) as { csrf: string };

  const http = vi.fn<typeof fetch>().mockResolvedValueOnce(page());
  const withdrawn = vi.fn();
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={csrf}
        accountId={accountId}
        csrf={() => csrf}
        transport={http}
        onWithdrawn={withdrawn}
      />
    ),
    document.body,
  );
  await click("Your videos");
  await click("Withdraw");
  forgetNamedSession();
  await click("Confirm withdrawal");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')).toBeTruthy(),
  );
  expect(http).toHaveBeenCalledTimes(1);
  expect(withdrawn).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Evening song");
  expect(document.body.textContent).not.toContain(service);
});

test("named .eth 401 withdrawal refusal clears the list and reports signed-out", async () => {
  configureNamedDom();
  const { configureNamedMember, memberFetch, resumeNamedSession } =
    await import("../src/live/member-service.ts");
  const { OwnerVideos } = await import("../src/media/owner-videos.tsx");

  expect(
    configureNamedMember(
      namedBoot(),
      () => import("../src/live/member-actions.ts"),
    ),
  ).toBe(true);
  resumeNamedSession();
  const sessionReply = await memberFetch("/api/session", {}, async () =>
    Response.json({ communityId, generation: 2, expiresInMs: 60_000 }),
  );
  const { csrf } = (await sessionReply.json()) as { csrf: string };

  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(page())
    .mockResolvedValueOnce(
      Response.json({ error: "media_authentication_required" }, { status: 401 }),
    );
  const withdrawn = vi.fn();
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey={csrf}
        accountId={accountId}
        csrf={() => csrf}
        transport={http}
        onWithdrawn={withdrawn}
      />
    ),
    document.body,
  );
  await click("Your videos");
  await click("Withdraw");
  await click("Confirm withdrawal");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "You were signed out.",
    ),
  );
  expect(http).toHaveBeenCalledTimes(2);
  expect(document.querySelector("[data-owner-video]")).toBeNull();
  expect(withdrawn).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain(service);
});
