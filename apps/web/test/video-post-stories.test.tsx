// The Video post stories drive the composer the app mounts. No browser runs in
// these checks, so this stands in the media APIs jsdom lacks and plays each one:
// a story that no longer reaches its screen fails here.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { userEvent } from "storybook/test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mediaClient } from "../src/media/client.ts";
import { CommunityPostComposer } from "../src/media/community-post-composer.tsx";
import type { MediaAttempt } from "../src/media/media-attempt.ts";
import type { VideoComposerPorts } from "../src/media/video-flow.ts";
import meta, * as stories from "../src/media/video-post.stories.tsx";
import { storyGuide } from "./media-reference/story-doubles.ts";

const disposers: (() => void)[] = [];
const HEADINGS: Record<string, string> = {
  ChooseSong: "Song",
  ChooseStart: "Start",
  Camera: "New video",
  Recording: "New video",
  Review: "Review",
  ChooseFileComputer: "New post",
  ChooseSongComputer: "New post",
  ReviewComputer: "New post",
  Uploading: "Video",
  UploadStopped: "Video",
  NoRoom: "Video",
  TooManyUnfinished: "Video",
  NoRoomTriedAgain: "Video",
  UploadedThenLeaves: "Video",
  NextAfterUpload: "Song",
  SongTakesNoVideos: "Video",
  UploadRanOut: "Video",
  LastVideoUnreadable: "Song",
  FailedWithReason: "Video",
};

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
  URL.createObjectURL = () => "blob:story";
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect() {},
  } as unknown as CanvasRenderingContext2D);
  const track = { kind: "video", readyState: "ended", stop() {}, getSettings: () => ({}), addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
    configurable: true,
    value: () => ({ getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] }),
  });
  // jsdom never loads audio, so give the song its length.
  const loaded = new WeakSet<HTMLAudioElement>();
  const timer = setInterval(() => {
    for (const audio of document.querySelectorAll("audio")) {
      if (loaded.has(audio)) continue;
      loaded.add(audio);
      Object.defineProperty(audio, "duration", { configurable: true, value: 214 });
      audio.dispatchEvent(new Event("loadedmetadata"));
    }
    flush();
  }, 20);
  disposers.push(() => clearInterval(timer));
});

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  delete (HTMLCanvasElement.prototype as { captureStream?: unknown }).captureStream;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

test.each(Object.entries(stories).filter(([name]) => name !== "default"))("%s reaches its screen", async (name, value) => {
  const story = value as {
    beforeEach?: () => () => void;
    render: () => ReturnType<typeof document.createElement>;
    play: (context: { canvasElement: HTMLElement }) => Promise<void>;
  };
  expect(meta.title).toBe("Community/Flows/Video post");
  const restore = story.beforeEach?.();
  if (restore) disposers.push(restore);
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => story.render(), host));
  await story.play({ canvasElement: host });
  // Every screen names itself once for a screen reader.
  const headings = [...host.querySelectorAll("h1")].filter((each) => !each.closest('[aria-hidden="true"]'));
  expect(headings.map((each) => each.textContent?.trim())).toEqual([HEADINGS[name]]);
}, 20_000);

test("the song is read and decoded once, however often its start changes", async () => {
  let decodes = 0;
  vi.stubGlobal("OfflineAudioContext", class {
    async decodeAudioData() {
      decodes += 1;
      return { duration: 214, numberOfChannels: 1, getChannelData: () => new Float32Array(2_140).fill(0.5) };
    }
  });
  const restore = (stories.ChooseStart as { beforeEach: () => () => void }).beforeEach();
  disposers.push(restore);
  const song = { postId: "0x" + "3".repeat(64), title: "Midnight Waves" };
  const readBytes = vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(8) }) as Blob);
  let timings = 0;
  const unused = async (): Promise<never> => {
    throw new Error("Not reached before the camera.");
  };
  const ports: VideoComposerPorts = {
    storage: { exclusive: (work) => work(), load: async () => null, save: async () => {}, remove: async () => {} },
    songPicker: async () => ({ nextCursor: null, songs: [] }),
    songReader: async () => ({ ...song, audioUrl: "blob:song", readBytes }),
    songPreflight: async (request) => {
      if (request.body.interval) timings += 1;
      return {
        state: "ready",
        song_post_id: song.postId,
        audio_revision: 1,
        canonical_duration_samples: 214 * 48_000,
        interval_policy: {
          policy_revision: 1,
          sample_rate_hz: 48_000,
          min_clip_duration_samples: 3 * 48_000,
          max_clip_duration_samples: 15 * 48_000,
        },
        interval: request.body.interval ? { accepted: true } : null,
      };
    },
    prepareGuideSource: unused,
    resolveSong: unused,
    device: {
      createGuideAudio: () => { throw new Error("Not reached before the camera."); },
      openPreview: unused,
      startCapture: unused as never,
      inspectFile: unused,
      measureDuration: unused,
    },
  };
  const community = { id: "0x" + "2".repeat(64), name: "Harbor Collective" };
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => (
    <CommunityPostComposer
      open
      onOpenChange={() => {}}
      community={community}
      accountId="22222222-2222-4222-8222-222222222222"
      client={mediaClient(() => "test", unused)}
      video={ports}
      initialMode="video"
      initialVideo={{ song: { postId: song.postId, communityId: community.id } }}
    />
  ), host));
  const track = () => host.querySelector<HTMLElement>("[data-song-track]");
  await vi.waitFor(() => expect(track()?.dataset.songTrack).toBe("drawn"), { timeout: 5_000 });
  for (let move = 1; move <= 4; move += 1) {
    const before = timings;
    track()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    // The new part is checked, and its answer brings the song's timing again.
    await vi.waitFor(() => expect(timings).toBeGreaterThan(before), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(track()!.getAttribute("aria-valuenow")).toBe(String(move));
    expect(track()!.dataset.songTrack).toBe("drawn");
  }
  expect(decodes).toBe(1);
  expect(readBytes).toHaveBeenCalledTimes(1);
}, 20_000);

/** Two tabs of one browser: they share the saved copy and its lock, and a host
 * that tells their videos apart by request. */
function twoTabs(detailed = false, videoId?: string) {
  const community = { id: "0x" + "2".repeat(64), name: "Harbor Collective" };
  const song = { postId: "0x" + "3".repeat(64), title: "Midnight Waves" };
  const timing = { sample_rate_hz: 48_000, policy_revision: 1, min_clip_duration_samples: 3 * 48_000, max_clip_duration_samples: 15 * 48_000 } as const;
  const unused = async (): Promise<never> => { throw new Error("Not used on a computer."); };
  let saved: MediaAttempt | null = null;
  let lock: Promise<unknown> = Promise.resolve();
  const storage: VideoComposerPorts["storage"] = {
    exclusive: (work) => {
      const next = lock.then(work);
      lock = next.catch(() => {});
      return next;
    },
    load: async () => saved,
    save: async (record) => { saved = record; },
    remove: async () => { saved = null; },
  };
  const host = { online: true, slow: false, waiting: false, beforeRead: async () => {}, reserved: [] as string[], received: [] as string[], withdrawn: [] as string[] };
  const states = new Map<string, string>();
  const transport: typeof fetch = async (input, init) => {
    const path = String(input);
    if (path.includes("/capability"))
      return Response.json({ version: "pirate.community-media/1", publicPosting: { allowed: true, reason: "fixture" }, privateReview: { allowed: false, reason: "fixture" } });
    let id = path.split(/[/?]/)[3]!;
    if (path.endsWith("/retry")) states.set(id, "queued");
    else if (init?.method === "POST") {
      const { requestId } = JSON.parse(String(init.body)) as { requestId: string };
      id = videoId ?? `media-${requestId}`;
      if (!states.has(id)) host.reserved.push(id);
      states.set(id, states.get(id) ?? "uploading");
    } else if (!host.online) throw new TypeError("offline");
    else if (init?.method === "DELETE") {
      // It keeps a video that it has whole (test/community-media-owned.test.ts).
      if (path.endsWith("?unless=held") && states.get(id) === "queued")
        return Response.json({ error: "media_already_held" }, { status: 409 });
      host.withdrawn.push(id);
      states.set(id, "withdrawn");
    } else if (init?.method === "PUT") {
      if (host.slow)
        await new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError"))),
        );
      host.received.push((init.body as File).name);
      states.set(id, "queued");
    }
    if (detailed && states.get(id) === "queued") {
      if (init?.method !== "PUT") await host.beforeRead();
      if (host.waiting)
        return Response.json({ id, state: "processing", purpose: "public-feed", canRetry: false,
          expiresAt: 4_102_444_800_000, error: "publication_publisher_balance_low",
          steps: [{ key: "saving", state: "waiting", startedAt: 1000 }] });
      const ready = init?.method !== "PUT";
      return Response.json({ id, state: ready ? "ready" : "queued", purpose: "public-feed", canRetry: false,
        expiresAt: 4_102_444_800_000, observedAt: 2000,
        steps: ["converting", "saving", "publishing"].map((key, index) => ({
          key, state: ready ? "done" : index === 0 ? "current" : "todo", startedAt: ready || !index ? 1000 : null,
        })) });
    }
    const failed = states.get(id) === "failed";
    return Response.json({ id, state: states.get(id), purpose: "public-feed", canRetry: failed, ...(failed ? { error: "media_render_timeout" } : {}), expiresAt: 4_102_444_800_000 });
  };
  /** The host fails what it was working on. */
  const fail = () => { for (const id of states.keys()) states.set(id, "failed"); };
  const mount = () => {
    const left = vi.fn();
    const root = document.createElement("div");
    document.body.append(root);
    disposers.push(render(() => (
      <CommunityPostComposer
        open
        onOpenChange={left}
        community={community}
        accountId="22222222-2222-4222-8222-222222222222"
        client={mediaClient(() => "test", transport)}
        video={{
          storage,
          songPicker: async () => ({ nextCursor: null, songs: [] }),
          songReader: async () => ({ ...song, audioUrl: "blob:song", readBytes: async () => new Blob() }),
          songPreflight: async (request) => ({
            state: "ready",
            song_post_id: song.postId,
            audio_revision: 1,
            canonical_duration_samples: 214 * 48_000,
            interval_policy: timing,
            interval: request.body.interval ? { accepted: true } : null,
          }),
          prepareGuideSource: unused,
          resolveSong: async () => ({
            version: "pirate.video-song-resolution/1",
            sourcePostId: song.postId,
            audioRevision: 1,
            song: { communityId: community.id, songKey: "midnight-waves", songRevision: 1, audioSha256: "a".repeat(64), durationSamples: 214 * 48_000, title: song.title },
          }),
          device: {
            createGuideAudio: () => storyGuide(),
            openPreview: unused,
            startCapture: unused as never,
            inspectFile: async (file) => file,
            measureDuration: async () => 12_000,
          },
        }}
        initialMode="video"
        initialVideo={{ song: { postId: song.postId, communityId: community.id } }}
      />
    ), root));
    const press = async (name: string) => {
      const found = await vi.waitFor(() => {
        const button = [...root.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
        expect(button, name).toBeDefined();
        expect(button!.disabled, name).toBe(false);
        return button!;
      }, { timeout: 5_000 });
      await userEvent.click(found);
    };
    return { root, left, press };
  };
  const open = async (fileName: string) => {
    const { root, left, press } = mount();
    await press("Next");
    await vi.waitFor(() => expect(root.textContent).toContain("Choose a video"), { timeout: 5_000 });
    await userEvent.upload(root.querySelector<HTMLInputElement>('input[type="file"]')!, new File([fileName], fileName, { type: "video/mp4" }));
    return { root, left, press, post: () => press("Post") };
  };
  return { host, fail, mount, open, saved: () => saved?.file.name };
}

/** Opens the song step from the review of a chosen file. */
async function changeSong(root: HTMLElement) {
  const change = await vi.waitFor(() => {
    const button = root.querySelector<HTMLButtonElement>('button[aria-label="Change song"]');
    expect(button?.disabled).toBe(false);
    return button!;
  }, { timeout: 5_000 });
  await userEvent.click(change);
}

/** Chooses a file once the page asks for one. */
async function chooseFile(root: HTMLElement, fileName: string) {
  await vi.waitFor(() => {
    const button = [...root.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Choose a video");
    expect(button?.disabled).toBe(false);
  }, { timeout: 5_000 });
  await userEvent.upload(root.querySelector<HTMLInputElement>('input[type="file"]')!, new File([fileName], fileName, { type: "video/mp4" }));
}

test("a video chosen in one tab is the one sent after another tab has posted", async () => {
  const { host, open, saved } = twoTabs();
  const first = await open("first.mp4");
  const second = await open("second.mp4");
  await second.post();
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["second.mp4"]);

  await first.post();
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["second.mp4", "first.mp4"]);
  expect(host.reserved).toHaveLength(2);
  expect(saved()).toBe("first.mp4");
}, 30_000);

test("on a computer the song step takes the review's place, and Next brings the same video back", async () => {
  const { host, open } = twoTabs();
  const { root, left, press } = await open("kept.mp4");
  await changeSong(root);
  const named = () => [...root.querySelectorAll("button")].map((each) => each.textContent?.trim());
  await vi.waitFor(() => expect(named()).toContain("Next"), { timeout: 5_000 });
  expect(root.querySelector("[data-song-choice-screen]")?.getAttribute("aria-hidden")).toBeNull();
  expect(root.querySelectorAll("[data-video-review-frame]")).toHaveLength(1);
  expect(named()).not.toContain("Post");
  expect(named()).not.toContain("Choose another video");

  await press("Next");
  await press("Post");
  await vi.waitFor(() => expect(left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["kept.mp4"]);
}, 30_000);

test("a video replaced after changing its song is never the one posted", async () => {
  const { host, open } = twoTabs();
  const { root, left, press } = await open("first.mp4");
  await changeSong(root);
  await press("Next");
  await press("Choose another video");
  await chooseFile(root, "second.mp4");
  await press("Post");
  await vi.waitFor(() => expect(left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["second.mp4"]);
}, 30_000);

test("another tab's unfinished video stays, and the one chosen here waits on its review page", async () => {
  const { host, open, saved } = twoTabs();
  const first = await open("first.mp4");
  const second = await open("second.mp4");
  host.online = false;
  await second.post();
  await vi.waitFor(() => expect(second.root.textContent).toContain("Couldn’t confirm it."), { timeout: 5_000 });

  await first.post();
  await vi.waitFor(() => expect(first.root.textContent).toContain("Your last video isn’t finished."), { timeout: 5_000 });
  expect(first.root.textContent).not.toContain("Your video has uploaded.");
  expect(saved()).toBe("second.mp4");
  expect(host.reserved).toHaveLength(1);
  // Longer than the page waits before it looks at an upload again.
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  expect(first.left).not.toHaveBeenCalled();

  host.online = true;
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 10_000 });
  await first.post();
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["second.mp4", "first.mp4"]);
}, 40_000);

test("Start over in one tab leaves a newer video of another tab posted and saved", async () => {
  const { host, mount, open, saved } = twoTabs();
  const first = await open("first.mp4");
  host.slow = true;
  await first.post();
  await first.press("Stop");
  await vi.waitFor(() => expect(first.root.textContent).toContain("Stopped. Your video is saved here."), { timeout: 5_000 });
  host.slow = false;
  // Another tab finishes that one, and then posts the next.
  const second = mount();
  await second.press("Try again");
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  const third = await open("third.mp4");
  await third.post();
  await vi.waitFor(() => expect(third.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["first.mp4", "third.mp4"]);

  await first.press("Start over");
  await vi.waitFor(() =>
    expect(first.root.querySelector("[data-song-choice-screen]")?.getAttribute("aria-hidden")).toBeNull(),
    { timeout: 5_000 },
  );
  expect(first.root.textContent).not.toContain("Couldn’t start over");
  expect(host.withdrawn).toEqual([]);
  expect(saved()).toBe("third.mp4");
}, 40_000);

test("Start over in one tab leaves the same video posted when another tab has finished it", async () => {
  const { host, mount, open, saved } = twoTabs();
  const first = await open("first.mp4");
  host.slow = true;
  await first.post();
  await first.press("Stop");
  await vi.waitFor(() => expect(first.root.textContent).toContain("Stopped. Your video is saved here."), { timeout: 5_000 });
  host.slow = false;
  const second = mount();
  await second.press("Try again");
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.reserved).toHaveLength(1);

  await first.press("Start over");
  await vi.waitFor(() => expect(first.root.textContent).toContain("Your video has uploaded."), { timeout: 5_000 });
  expect(host.withdrawn).toEqual([]);
  expect(saved()).toBe("first.mp4");
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 10_000 });
}, 40_000);

test("a video that another tab finished and let go is posted here too, not sent a second time", async () => {
  const { host, mount, open } = twoTabs();
  const first = await open("first.mp4");
  host.slow = true;
  await first.post();
  await first.press("Stop");
  await vi.waitFor(() => expect(first.root.textContent).toContain("Stopped. Your video is saved here."), { timeout: 5_000 });
  host.slow = false;
  const second = mount();
  await second.press("Try again");
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  // New video opens at the song and lets that copy go.
  const third = mount();
  await third.press("Next");

  await first.press("Try again");
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.reserved).toHaveLength(1);
  expect(host.received).toEqual(["first.mp4"]);
}, 40_000);

test("Start over withdraws the stopped video this tab shows", async () => {
  const { host, open, saved } = twoTabs();
  const first = await open("first.mp4");
  host.slow = true;
  await first.post();
  await first.press("Stop");
  await first.press("Start over");
  await vi.waitFor(() => expect(saved()).toBeUndefined(), { timeout: 5_000 });
  expect(host.withdrawn).toEqual(host.reserved);
}, 30_000);

test("a video the host has failed since keeps its only copy, and can be retried before the one chosen here", async () => {
  const { host, fail, mount, open, saved } = twoTabs();
  const first = await open("first.mp4");
  const second = await open("second.mp4");
  await second.post();
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  fail();

  await first.post();
  await vi.waitFor(() => expect(first.root.textContent).toContain("Your last video isn’t finished."), { timeout: 5_000 });
  expect(saved()).toBe("second.mp4");
  expect(host.reserved).toHaveLength(1);

  // What the line says to do.
  const third = mount();
  await third.press("Try again");
  await vi.waitFor(() => expect(third.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  await first.post();
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["second.mp4", "first.mp4"]);
}, 40_000);

test("while the host cannot be asked, the last video's copy stays, also when New video is opened", async () => {
  const { host, open, saved } = twoTabs();
  const first = await open("first.mp4");
  await first.post();
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 5_000 });

  host.online = false;
  const next = await open("next.mp4");
  await next.post();
  await vi.waitFor(() => expect(next.root.textContent).toContain("Your last video isn’t finished."), { timeout: 5_000 });
  expect(saved()).toBe("first.mp4");
  expect(host.reserved).toHaveLength(1);

  host.online = true;
  await next.post();
  await vi.waitFor(() => expect(next.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.received).toEqual(["first.mp4", "next.mp4"]);
}, 40_000);

test.each([undefined, "33333333-3333-4333-8333-333333333333"])(
  "a video with steps stays open until Posted and links a routable video (%s)",
  async (videoId) => {
    const { host, open } = twoTabs(true, videoId);
    const { root, left, post, press } = await open("steps.mp4");
    await post();
    await vi.waitFor(() => expect(root.querySelector('li[aria-current="step"]')?.textContent).toBe("Converting"), { timeout: 5_000 });
    expect(left).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Posted"), { timeout: 8_000 });
    expect(root.querySelector("h2 + *")?.textContent).toBe("Midnight Waves");
    if (videoId) {
      const link = root.querySelector("a");
      expect(link?.textContent).toBe("View video");
      expect(link?.getAttribute("href")).toBe(`/#video-${videoId}`);
    } else {
      await press("Home");
      expect(left).toHaveBeenCalledWith(false);
    }
    expect(host.received).toEqual(["steps.mp4"]);
  }, 20_000);

test("another video can be posted while the host waits for funds for the first", async () => {
  const { host, open } = twoTabs(true);
  host.waiting = true;
  const first = await open("first.mp4");
  await first.post();
  await first.press("Post another video");
  await first.press("Next");
  await chooseFile(first.root, "second.mp4");
  await first.post();
  await vi.waitFor(() => expect(host.received).toEqual(["first.mp4", "second.mp4"]), { timeout: 5000 });
  expect(host.withdrawn).toEqual([]);
  expect(host.reserved).toHaveLength(2);
}, 20_000);

test("reopening a ready video waits for the host, which can have lost its block", async () => {
  const { host, open, mount } = twoTabs(true);
  const first = await open("before.mp4");
  await first.post();
  await vi.waitFor(() => expect(first.root.querySelector("h2")?.textContent).toBe("Posted"), { timeout: 8000 });
  let resume!: () => void;
  host.beforeRead = () => new Promise<void>(resolve => { resume = resolve; });
  const next = mount();
  await vi.waitFor(() => expect(resume).toBeDefined());
  flush();
  expect(next.root.textContent).not.toContain("Posted");
  host.waiting = true;
  resume();
  await vi.waitFor(() => expect(next.root.textContent).toContain("Waiting for funds to post."));
  expect(host.received).toEqual(["before.mp4"]);
}, 20_000);
