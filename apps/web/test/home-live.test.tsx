// The video home shows the broadcast that is on now, once, with the card and
// address the Community feed uses. It shows no ended one, except the replay of
// one that ended while home was open, in its place. A broadcast
// that starts must not move a viewer off the video they are watching.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import type { PublicLivePostView } from "../src/api-contract.ts";
import { HomeFeed } from "../src/media/home-feed.tsx";

const HEIGHT = 800;
const communityId = `0x${"c".repeat(64)}`;
const onAir: PublicLivePostView = {
  schema: "pirate.community-live-post/1",
  postId: `0x${"a".repeat(64)}`,
  slug: "harbor-set-aaaa",
  title: "Harbor set",
  authorId: `0x${"d".repeat(64)}`,
  state: "live",
  postUrl: "/posts/harbor-set-aaaa/",
  startedAtMs: 1_797_800_000_000,
  replayUntilMs: 1_798_059_200_000,
};
const ended: PublicLivePostView = {
  ...onAir,
  postId: `0x${"b".repeat(64)}`,
  slug: "older-set-bbbb",
  title: "Older set",
  state: "ended",
  postUrl: "/posts/older-set-bbbb/",
  endedAtMs: 1_797_700_000_000,
};
const video = (index: number) => ({
  id: `00000000-0000-4000-8000-00000000000${index}`,
  songKey: `0x${String(index).repeat(64)}`,
  songRevision: 1,
  title: `Track ${index}`,
  readyAt: 1_797_000_000_000 - index,
  playbackUrl: `/api/media/${index}/playback`,
  durationMs: 4_000,
});

let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEIGHT);
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === "object" ? options.top ?? 0 : 0;
  } as typeof HTMLElement.prototype.scrollTo;
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function settle() {
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    flush();
  }
}

async function home(options: {
  live?: readonly PublicLivePostView[];
  videos?: number;
  failVideos?: boolean;
  startAt?: string;
}) {
  const [live, setLive] = createSignal(options.live);
  let feedReads = 0;
  const seen: string[] = [];
  const transport = (async (input: RequestInfo | URL) => {
    if (!String(input).startsWith("/api/media/feed")) return new Response(null, { status: 404 });
    feedReads++;
    if (options.failVideos) return Response.json({ error: "media_service_unavailable" }, { status: 503 });
    return Response.json({
      version: MEDIA_VERSION, cursor: null,
      items: Array.from({ length: options.videos ?? 0 }, (_, i) => video(i + 1)),
    });
  }) as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <HomeFeed
      communityId={communityId}
      songs={[]}
      livePosts={live()}
      authorOf={(id) => (id === onAir.authorId ? { handle: "harbor" } : undefined)}
      communityName="Harbor Sound"
      activities={() => []}
      navigate={() => {}}
      startAt={options.startAt}
      onVideo={(id) => seen.push(id)}
      transport={transport}
    />
  ), host);
  await settle();
  return {
    host, seen,
    feedReads: () => feedReads,
    region: () => host.querySelector<HTMLElement>('[role="region"]')!,
    links: () => [...host.querySelectorAll<HTMLAnchorElement>('a[href^="/posts/"]')],
    order: () => [...host.querySelectorAll("article")].map((row) => row.getAttribute("aria-label")),
    async show(next: readonly PublicLivePostView[] | undefined) { setLive(next); await settle(); },
    async swipeTo(index: number) {
      const region = host.querySelector<HTMLElement>('[role="region"]')!;
      region.scrollTop = index * HEIGHT;
      region.dispatchEvent(new Event("scroll"));
      await settle();
    },
  };
}

for (const input of ["wheel", "touchstart", "pointerdown"]) {
  test(`${input} interrupts a key scroll even without scrollend`, async () => {
    const page = await home({ videos: 3 });
    await page.swipeTo(1);
    const region = page.region();
    // The smooth scroll stops short of the third video and sends no scrollend.
    region.scrollTo = () => {};
    region.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle();
    await page.swipeTo(1);
    expect(page.seen).toEqual([video(1).id, video(2).id, video(3).id]);

    region.dispatchEvent(new Event(input, { bubbles: true }));
    await page.swipeTo(0);
    expect(page.seen).toEqual([video(1).id, video(2).id, video(3).id, video(1).id]);
  });
}

for (const input of ["PageUp", "wheel", "touchstart", "pointerdown"]) {
  test(`${input} interrupts an arrow between rows without scrollend`, async () => {
    const page = await home({ videos: 3 });
    await page.swipeTo(1);
    const region = page.region();
    region.scrollTo = () => { region.scrollTop = HEIGHT * 1.25; };
    const press = (key: string) =>
      region.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    press("ArrowDown");
    await settle();
    region.dispatchEvent(new Event("scroll"));
    await settle();
    expect(page.seen.at(-1)).toBe(video(3).id);
    if (input === "PageUp") {
      press(input);
      await page.swipeTo(0);
    } else {
      // The gesture stops the animation here. No further scroll event arrives.
      region.dispatchEvent(new Event(input, { bubbles: true }));
    }
    await settle();
    expect(page.seen.at(-1)).toBe(video(input === "PageUp" ? 1 : 2).id);
  });
}

test("an active broadcast opens home once, at its Community address", async () => {
  const page = await home({ live: [onAir, { ...onAir }, ended], videos: 2 });
  expect(page.order()).toEqual(["Harbor set", "Track 1", "Track 2"]);
  expect(page.links().map((link) => link.getAttribute("href"))).toEqual([onAir.postUrl]);
  // The whole document changes, as it does from the Community feed.
  expect(page.links()[0]!.rel).toBe("external");
  expect(page.links()[0]!.getAttribute("aria-label")).toBe("Live Harbor set");
  expect(page.links()[0]!.textContent).toBe("LiveharborHarbor setHarbor Sound");
  // A broadcast is not the video home reopens on.
  expect(page.seen).toEqual([]);
});

test("the replay of a broadcast that ends takes its place, and home opens with no ended one", async () => {
  const page = await home({ live: [ended], videos: 1 });
  expect(page.links()).toEqual([]);
  await page.show([onAir, ended]);
  expect(page.links()).toHaveLength(1);
  const over: PublicLivePostView = { ...onAir, state: "ended", endedAtMs: onAir.startedAtMs + 42 * 60_000 };
  await page.show([{ ...over, replay: "preparing" }, ended]);
  expect(page.order()).toEqual(["Harbor set", "Track 1"]);
  expect(page.links()).toEqual([]);
  expect(page.host.textContent).toContain("Preparing the replay");
  await page.show([over, ended]);
  expect(page.order()).toEqual(["Harbor set", "Track 1"]);
  expect(page.links().map((link) => [link.textContent, link.getAttribute("href")]))
    .toEqual([["Watch replay", onAir.postUrl]]);
  expect(page.host.textContent).toContain("Replay ready42 minutes");
  await page.show([{ ...over, replay: "ended" }, ended]);
  expect(page.order()).toEqual(["Track 1"]);
});

test("a broadcast that starts comes after the video being watched further down", async () => {
  const page = await home({ videos: 3 });
  await page.swipeTo(1);
  await page.show([onAir]);
  expect(page.order()).toEqual(["Track 1", "Track 2", "Harbor set", "Track 3"]);
  // The next read of the feed brings new objects and must not move the row.
  await page.swipeTo(3);
  await page.show([{ ...onAir }]);
  expect(page.order()).toEqual(["Track 1", "Track 2", "Harbor set", "Track 3"]);
  expect(page.seen).toEqual([video(1).id, video(2).id, video(3).id]);
});

test("the videos on both sides of the broadcast load ahead while it is in view", async () => {
  const page = await home({ videos: 5 });
  await page.swipeTo(2);
  await page.show([onAir]);
  await page.swipeTo(3);
  const ahead = [...page.host.querySelectorAll("article")]
    .filter((row) => row.querySelector("video")?.preload === "auto")
    .map((row) => row.getAttribute("aria-label"));
  expect(ahead).toEqual(["Track 3", "Track 4"]);
});

test("home reopened on a later video keeps it in view with the broadcast next", async () => {
  const page = await home({ live: [onAir], videos: 3, startAt: video(2).id });
  expect(page.order()).toEqual(["Track 1", "Track 2", "Harbor set", "Track 3"]);
  expect(page.region().scrollTop).toBe(HEIGHT);
});

test("home reopened on the first video shows a broadcast that is on", async () => {
  const page = await home({ live: [onAir], videos: 2, startAt: video(1).id });
  expect(page.order()[0]).toBe("Harbor set");
  expect(page.region().scrollTop).toBe(0);
});

test("the broadcast is reachable when there are no videos or they cannot be read", async () => {
  const empty = await home({ live: [onAir] });
  expect(empty.links()).toHaveLength(1);
  expect(empty.host.textContent).not.toContain("Nothing here yet");
  await empty.show([ended]);
  expect(empty.links()).toEqual([]);
  expect(empty.host.textContent).toContain("Nothing here yet");
  dispose!();

  const failed = await home({ live: [onAir], failVideos: true });
  expect(failed.links()).toHaveLength(1);
  expect([...failed.host.querySelectorAll("button")].map((b) => b.textContent)).toContain("Try again");
  // Showing the card must not start a loop of failing video reads.
  expect(failed.feedReads()).toBe(1);
});
