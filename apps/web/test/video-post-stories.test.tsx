// The Video post stories drive the composer the app mounts. No browser runs in
// these checks, so this stands in the media APIs jsdom lacks and plays each one:
// a story that no longer reaches its screen fails here.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { userEvent } from "storybook/test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  MEDIA_VERSION,
  type MediaIntent,
  type ReadyMedia,
} from "../../../packages/community-media/contracts.ts";
import { mediaClient } from "../src/media/client.ts";
import { askBeforeLeaving, liveHolds } from "../src/live/live-hold.ts";
import {
  captureCommunityOwner,
  fileHash,
  OWNER_RELEASE_POLICY,
  type CommunityHostContext,
} from "../src/media/community-contracts.ts";
import { communityHttp } from "../src/media/community-http.ts";
import { CommunityPostComposer } from "../src/media/community-post-composer.tsx";
import { createCommunityVideoPorts } from "../src/media/community-video-ports.ts";
import type { MediaAttempt } from "../src/media/media-attempt.ts";
import type { VideoComposerPorts } from "../src/media/video-flow.ts";
import meta, * as stories from "../src/media/video-post.stories.tsx";
import { canvasStream, captureDouble, recordedDevice, storyGuide } from "./media-reference/story-doubles.ts";

const disposers: (() => void)[] = [];
const HEADINGS: Record<string, string> = {
  ChooseSong: "Song",
  AnotherSong: "Start",
  ChooseStart: "Start",
  Camera: "New video",
  KeepThenDiscard: "New video",
  Recording: "New video",
  Review: "Review",
  ChooseFileComputer: "New post",
  ChooseSongComputer: "New post",
  ChooseStartComputer: "New post",
  ReviewComputer: "New post",
  Uploading: "Video",
  UploadStopped: "Video",
  UploadStoppedAfterSending: "Video",
  NoRoom: "Video",
  TooManyUnfinished: "Video",
  NoRoomTriedAgain: "Video",
  UploadedThenLeaves: "Video",
  Uploaded: "Video",
  NextAfterUpload: "Song",
  SongTakesNoVideos: "Video",
  UploadRanOut: "Video",
  UploadRanOutAfterSending: "Video",
  LastVideoUnreadable: "Song",
  FailedWithReason: "Video",
  PostingVideo: "Video",
  PostedVideo: "Video",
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
  const host = {
    online: true, slow: false, waiting: false, beforeRead: async () => {},
    /** Keeps the next reservation, and its answer never comes. */
    slowReserve: false,
    /** Gets the next bytes whole, and the connection goes before the answer. */
    loseUpload: false,
    reserved: [] as string[], sent: [] as string[], received: [] as string[], withdrawn: [] as string[],
    /** How often it was asked about a video. */
    asked: 0,
  };
  const states = new Map<string, string>();
  const intents = new Map<string, MediaIntent>();
  const untilStopped = (signal?: AbortSignal | null) =>
    new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new DOMException("Stopped", "AbortError"));
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
  /** What the host signs off once it has made the video. */
  const receipt = (id: string): ReadyMedia => {
    const intent = intents.get(id)!;
    return {
      version: MEDIA_VERSION, id, revision: 2, purpose: "public-feed",
      accountId: "22222222-2222-4222-8222-222222222222", communityId: community.id,
      songKey: intent.songKey, songRevision: intent.songRevision, audioSha256: "a".repeat(64),
      recordingSha256: intent.recordingSha256, startSample: intent.startSample, durationSamples: intent.durationSamples,
      mediaPolicyVersion: "fixture-policy/1", readyAt: 4_102_444_000_000, expiresAt: 4_102_444_800_000,
      rendition: { sha256: "b".repeat(64), bytes: 120, durationMs: 12_000, width: 720, height: 1280, videoCodec: "h264", audioCodec: "aac" },
    };
  };
  const transport: typeof fetch = async (input, init) => {
    const path = String(input);
    if (path.includes("/capability"))
      return Response.json({ version: "pirate.community-media/1", publicPosting: { allowed: true, reason: "fixture" }, privateReview: { allowed: false, reason: "fixture" } });
    let id = path.split(/[/?]/)[3]!;
    if (path.endsWith("/retry")) states.set(id, "queued");
    else if (init?.method === "POST") {
      const intent = JSON.parse(String(init.body)) as MediaIntent;
      id = videoId ?? `media-${intent.requestId}`;
      intents.set(id, intent);
      if (!states.has(id)) host.reserved.push(id);
      states.set(id, states.get(id) ?? "uploading");
      if (host.slowReserve) {
        host.slowReserve = false;
        await untilStopped(init.signal);
      }
    } else if (!host.online) throw new TypeError("offline");
    else if (init?.method === "DELETE") {
      // It keeps a video that it has whole (test/community-media-owned.test.ts).
      if (path.endsWith("?unless=held") && states.get(id) === "queued")
        return Response.json({ error: "media_already_held" }, { status: 409 });
      host.withdrawn.push(id);
      states.set(id, "withdrawn");
    } else if (init?.method === "PUT") {
      host.sent.push((init.body as File).name);
      if (host.slow) await untilStopped(init.signal);
      host.received.push((init.body as File).name);
      states.set(id, "queued");
      if (host.loseUpload) {
        host.loseUpload = false;
        host.online = false;
        throw new TypeError("offline");
      }
    } else host.asked += 1;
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
    return Response.json({ id, state: states.get(id), purpose: "public-feed", canRetry: failed, ...(failed ? { error: "media_render_timeout" } : {}),
      ...(states.get(id) === "ready" ? { ready: receipt(id) } : {}), expiresAt: 4_102_444_800_000 });
  };
  /** The host fails what it was working on. */
  const fail = () => { for (const id of states.keys()) states.set(id, "failed"); };
  /** The host has made and posted every video it knows of. */
  const finish = () => { for (const id of states.keys()) states.set(id, "ready"); };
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
  return { host, fail, finish, mount, open, copy: () => saved, saved: () => saved?.file.name };
}

const named = (root: HTMLElement) => [...root.querySelectorAll("button")].map((each) => each.textContent?.trim());

/** Posts a file and stops while its reservation is unanswered: no byte has left. */
async function stopBeforeSending(tabs: ReturnType<typeof twoTabs>, fileName: string) {
  const { host, open, copy } = tabs;
  const tab = await open(fileName);
  host.slowReserve = true;
  await tab.post();
  await vi.waitFor(() => expect(host.reserved).toHaveLength(1), { timeout: 5_000 });
  await tab.press("Stop");
  // The same reservation is answered now, and the stop is kept with it.
  await vi.waitFor(() => expect(copy()).toMatchObject({ stopped: true, pending: null, status: { state: "uploading" } }), { timeout: 5_000 });
  await vi.waitFor(() => expect(tab.root.textContent).toContain("Upload stopped"), { timeout: 5_000 });
  expect(tab.root.textContent).not.toContain("Couldn’t confirm it.");
  expect(host.reserved).toHaveLength(1);
  expect(host.sent).toEqual([]);
  return tab;
}

/** Opens the song step from the review of a chosen file. */
async function changeSong(root: HTMLElement) {
  const change = await vi.waitFor(() => {
    const button = root.querySelector<HTMLButtonElement>('button[data-video-song]');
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

test("a recorded video stays through a visit to the songs, and only Discard takes it away", async () => {
  disposers.push((stories.Recording as { beforeEach: () => () => void }).beforeEach());
  const root = document.createElement("div");
  document.body.append(root);
  const other = { postId: "0x" + "4".repeat(64), title: "Harbor Lights", artist: "tidewater.pirate", artworkSrc: null };
  const current = { ...RECORDED_SONG, artist: "tide.pirate", artworkSrc: null };
  disposers.push(render(() => (
    <CommunityPostComposer
      open
      onOpenChange={() => {}}
      community={RECORDED_COMMUNITY}
      accountId="22222222-2222-4222-8222-222222222222"
      client={mediaClient(() => "csrf-1", async () => { throw new Error("unused"); })}
      video={jsdomPhonePorts({
        songPicker: async () => ({ nextCursor: null, songs: [current, other] }),
        songReader: async (request) => ({
          ...(request.kind === "post" && request.postId === other.postId ? other : current),
          audioUrl: "blob:song", readBytes: async () => new Blob([new Uint8Array(8)]),
        }),
      })}
      initialMode="video"
      initialVideo={{ song: { postId: current.postId, communityId: RECORDED_COMMUNITY.id } }}
    />
  ), root));
  const press = async (name: string) => userEvent.click(await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((each) =>
      !each.closest("[inert]") && (each.getAttribute("aria-label") ?? each.textContent?.trim()) === name);
    expect(found, name).toBeTruthy();
    expect(found!.disabled, name).toBe(false);
    return found!;
  }, { timeout: 5_000 }));
  const post = () => [...root.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Post");
  await press("Next");
  await press("Start recording");
  await press("Stop recording");
  await vi.waitFor(() => expect(post()?.disabled).toBe(false), { timeout: 5_000 });

  // A look at the songs, closed again, changes nothing.
  await press("Song: Midnight Waves. Change the sound");
  await press("Back");
  await press("Close");
  await vi.waitFor(() => expect(post()?.disabled).toBe(false), { timeout: 5_000 });
  expect(liveHolds()).toBe(true);

  // Another song keeps the video too, and says why it cannot go up with it.
  await press("Song: Midnight Waves. Change the sound");
  await press("Back");
  await press("Play Harbor Lights by tidewater.pirate");
  await press("Next");
  await vi.waitFor(() => expect(root.querySelector("[data-song-choice-screen]")?.getAttribute("aria-label")).toBe("Start"));
  await press("Next");
  await vi.waitFor(() => expect(post()?.disabled).toBe(true), { timeout: 5_000 });
  expect(root.querySelector("[data-video-review-frame]")).not.toBeNull();
  expect(liveHolds()).toBe(true);
  await press("Back to capture");
  await press("Keep");
  expect(post()).toBeTruthy();
  await press("Back to capture");
  await press("Discard");
  await vi.waitFor(() => expect(liveHolds()).toBe(false));
}, 30_000);

test("going back to the songs calls off a Next that was still being checked", async () => {
  disposers.push((stories.Recording as { beforeEach: () => () => void }).beforeEach());
  const root = document.createElement("div");
  document.body.append(root);
  const ready = jsdomPhonePorts().songPreflight;
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  let answered = 0;
  disposers.push(render(() => (
    <CommunityPostComposer
      open
      onOpenChange={() => {}}
      community={RECORDED_COMMUNITY}
      accountId="22222222-2222-4222-8222-222222222222"
      client={mediaClient(() => "csrf-1", async () => { throw new Error("unused"); })}
      video={jsdomPhonePorts({
        songPreflight: async (request, signal) => {
          if (request.body.interval) { await held; answered += 1; }
          return ready(request, signal);
        },
      })}
      initialMode="video"
      initialVideo={{ song: { postId: RECORDED_SONG.postId, communityId: RECORDED_COMMUNITY.id } }}
    />
  ), root));
  const screen = () => root.querySelector("[data-song-choice-screen]");
  const press = async (name: string) => userEvent.click(await vi.waitFor(() => {
    const found = [...root.querySelectorAll("button")].find((each) =>
      (each.getAttribute("aria-label") ?? each.textContent?.trim()) === name);
    expect(found, name).toBeTruthy();
    expect(found!.disabled, name).toBe(false);
    return found!;
  }, { timeout: 5_000 }));
  await press("Next");
  await press("Back");
  await vi.waitFor(() => expect(screen()?.getAttribute("aria-label")).toBe("Song"));
  answer();
  await vi.waitFor(() => expect(answered).toBeGreaterThan(0), { timeout: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(screen()?.getAttribute("aria-label")).toBe("Song");
  expect(screen()?.getAttribute("aria-hidden")).toBeNull();
}, 20_000);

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
  const { host, finish, open, copy, saved } = twoTabs();
  const first = await open("first.mp4");
  const second = await open("second.mp4");
  host.loseUpload = true;
  await second.post();
  await vi.waitFor(() => expect(second.root.textContent).toContain("Couldn’t confirm it."), { timeout: 5_000 });

  await first.post();
  await vi.waitFor(() => expect(first.root.textContent).toContain("Your last video isn’t finished."), { timeout: 5_000 });
  expect(first.root.textContent).not.toContain("Video uploaded");
  expect(saved()).toBe("second.mp4");
  expect(host.reserved).toHaveLength(1);
  // Longer than the page waits before it looks at an upload again.
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  expect(first.left).not.toHaveBeenCalled();

  // Back online the host has it, but only its receipt settles the lost answer.
  host.online = true;
  await vi.waitFor(() => expect(copy()).toMatchObject({ pending: "upload", status: { state: "queued" } }), { timeout: 10_000 });
  expect(second.left).not.toHaveBeenCalled();
  finish();
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 10_000 });
  await first.post();
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.sent).toEqual(["second.mp4", "first.mp4"]);
  expect(host.received).toEqual(["second.mp4", "first.mp4"]);
}, 45_000);

test("a video whose bytes may have left is held while the host still waits for them, and none takes its place", async () => {
  const { host, open, copy, saved } = twoTabs();
  const first = await open("first.mp4");
  const second = await open("second.mp4");
  host.online = false;
  await second.post();
  await vi.waitFor(() => expect(second.root.textContent).toContain("Couldn’t confirm it."), { timeout: 5_000 });
  host.online = true;
  await vi.waitFor(() => expect(copy()?.missing).toBe(true), { timeout: 10_000 });
  await vi.waitFor(() => expect(named(second.root)).not.toContain("Start over"), { timeout: 5_000 });

  const asked = host.asked;
  await second.press("Try again");
  await vi.waitFor(() => {
    expect(host.asked).toBeGreaterThan(asked);
    expect(named(second.root)).toContain("Try again");
  }, { timeout: 5_000 });
  expect(second.root.textContent).toContain("Couldn’t confirm it.");
  expect(named(second.root)).not.toContain("Start over");
  await first.post();
  await vi.waitFor(() => expect(first.root.textContent).toContain("Your last video isn’t finished."), { timeout: 5_000 });
  expect(second.left).not.toHaveBeenCalled();
  expect(first.left).not.toHaveBeenCalled();
  expect(saved()).toBe("second.mp4");
  expect(host.reserved).toHaveLength(1);
  expect(host.sent).toEqual([]);
  expect(host.withdrawn).toEqual([]);
}, 40_000);

test("a video stopped after its bytes left is not sent again or let go, and leaves once the host has posted it", async () => {
  const { host, finish, mount, open, saved } = twoTabs();
  const first = await open("first.mp4");
  host.slow = true;
  await first.post();
  await vi.waitFor(() => expect(host.sent).toEqual(["first.mp4"]), { timeout: 5_000 });
  await first.press("Stop");
  await vi.waitFor(() => {
    expect(first.root.textContent).toContain("Upload stopped");
    expect(first.root.textContent).toContain("Couldn’t confirm it.");
  }, { timeout: 5_000 });
  expect(named(first.root)).not.toContain("Start over");
  host.slow = false;

  // Another tab shows the same hold, and Try again only asks.
  const second = mount();
  await vi.waitFor(() => expect(second.root.textContent).toContain("Couldn’t confirm it."), { timeout: 5_000 });
  expect(named(second.root)).not.toContain("Start over");
  const asked = host.asked;
  await second.press("Try again");
  await vi.waitFor(() => {
    expect(host.asked).toBeGreaterThan(asked);
    expect(named(second.root)).toContain("Try again");
  }, { timeout: 5_000 });
  expect(second.root.textContent).toContain("Couldn’t confirm it.");
  expect(second.left).not.toHaveBeenCalled();
  expect(saved()).toBe("first.mp4");

  finish();
  await second.press("Try again");
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.sent).toEqual(["first.mp4"]);
  expect(host.reserved).toHaveLength(1);
  expect(host.withdrawn).toEqual([]);
}, 40_000);

test("Start over in one tab leaves a newer video of another tab posted and saved", async () => {
  const tabs = twoTabs();
  const { host, mount, open, saved } = tabs;
  const first = await stopBeforeSending(tabs, "first.mp4");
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
  const tabs = twoTabs();
  const { host, mount, saved } = tabs;
  const first = await stopBeforeSending(tabs, "first.mp4");
  const second = mount();
  await second.press("Try again");
  await vi.waitFor(() => expect(second.left).toHaveBeenCalledWith(false), { timeout: 5_000 });
  expect(host.reserved).toHaveLength(1);

  await first.press("Start over");
  await vi.waitFor(() => expect(first.root.textContent).toContain("Video uploaded"), { timeout: 5_000 });
  expect(host.withdrawn).toEqual([]);
  expect(saved()).toBe("first.mp4");
  await vi.waitFor(() => expect(first.left).toHaveBeenCalledWith(false), { timeout: 10_000 });
}, 40_000);

test("a video that another tab finished and let go is posted here too, not sent a second time", async () => {
  const tabs = twoTabs();
  const { host, mount } = tabs;
  const first = await stopBeforeSending(tabs, "first.mp4");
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
  const tabs = twoTabs();
  const { host, saved } = tabs;
  const first = await stopBeforeSending(tabs, "first.mp4");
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
    await vi.waitFor(() => expect(root.querySelector('li[aria-current="step"]')?.textContent).toBe("Converting, In progress"), { timeout: 5_000 });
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

test("mobile composer preview and Use each issue one proof via readMobileSong and never fall back on failure", async () => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: media.includes("pointer: coarse"),
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("OfflineAudioContext", class {
    async decodeAudioData() {
      return { duration: 214, numberOfChannels: 1, getChannelData: () => new Float32Array(2_140).fill(0.5) };
    }
  });
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  URL.createObjectURL = () => {
    const next = `blob:mobile-ui-${createdUrls.length + 1}`;
    createdUrls.push(next);
    return next;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  const community = { id: "0x" + "2".repeat(64), name: "Harbor Collective" };
  const postId = "0x" + "3".repeat(64);
  const authorId = "0x" + "4".repeat(64);
  const tx = "0x" + "5".repeat(64);
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const sha = await fileHash(new Blob([bytes]));
  const current: CommunityHostContext = {
    community: { id: community.id, name: community.name, origin: "https://harbor.invalid" },
    language: "en",
    owner: { accountId: "22222222-2222-4222-8222-222222222222", authorId, communityId: community.id, generation: "g1" },
    session: {
      authenticated: true,
      authorId,
      mossAddress: "0x" + "6".repeat(40),
      csrf: "csrf-1",
      creator: null,
      pendingConnection: null,
      publicResults: "off",
      publisher: true,
    },
    capabilities: {
      schema: "pirate.community-capabilities/1",
      upload: true,
      publication: true,
      signIn: true,
      creatorConnection: false,
      policyVersion: OWNER_RELEASE_POLICY,
    },
    feed: {
      schema: "pirate.community-feed/1",
      communityId: community.id,
      posts: [
        {
          schema: "pirate.community-post/1",
          transactionHash: tx,
          audioUrl: `/api/public/posts/${postId}/audio`,
          manifest: {
            schema: "pirate.community-post/1",
            postId,
            authorId,
            title: "Midnight Waves",
            lyrics: "lines",
            audio: { uri: "ipfs://audio", sha256: sha, byteLength: bytes.byteLength, mediaType: "audio/mpeg" },
          },
        },
      ],
    } as unknown as CommunityHostContext["feed"],
  };
  const owner = captureCommunityOwner(() => current);
  disposers.push(() => owner.dispose());

  let proofs = 0;
  let audios = 0;
  const transport: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/proof")) {
      proofs++;
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: tx,
        post: {
          communityId: community.id,
          postId,
          authorId,
          revision: 1,
          media: [{ role: "audio", sha256: sha, byteLength: bytes.byteLength }],
        },
      });
    }
    if (url.endsWith("/audio")) {
      audios++;
      return new Response(bytes, { headers: { "content-type": "audio/mpeg" } });
    }
    return new Response("not found", { status: 404 });
  };
  const realPorts = createCommunityVideoPorts({
    owner,
    http: communityHttp(owner, transport),
    media: mediaClient(() => "csrf-1", transport),
    storage: { exclusive: (work) => work(), load: async () => null, save: async () => {}, remove: async () => {} },
    transport,
  }).ports;
  const fallbackSongReader = vi.fn(realPorts.songReader);
  const fallbackGuide = vi.fn(realPorts.prepareGuideSource);
  const ports: VideoComposerPorts = {
    ...realPorts,
    songReader: fallbackSongReader,
    prepareGuideSource: fallbackGuide,
    songPreflight: async (request) => ({
      state: "ready",
      song_post_id: postId,
      audio_revision: 1,
      canonical_duration_samples: 214 * 48_000,
      interval_policy: {
        policy_revision: 1,
        sample_rate_hz: 48_000,
        min_clip_duration_samples: 3 * 48_000,
        max_clip_duration_samples: 15 * 48_000,
      },
      interval: request.body.interval ? { accepted: true } : null,
    }),
  };

  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => (
    <CommunityPostComposer
      open
      onOpenChange={() => {}}
      community={community}
      accountId="22222222-2222-4222-8222-222222222222"
      client={mediaClient(() => "csrf-1", transport)}
      video={ports}
      initialMode="video"
    />
  ), host);
  disposers.push(dispose);

  // Tap song row to preview: 1 proof + 1 audio via readMobileSong (zero fallback calls).
  const rowButton = await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Midnight Waves"));
    expect(btn).toBeTruthy();
    return btn!;
  }, { timeout: 5_000 });
  await userEvent.click(rowButton);
  const nextButton = await vi.waitFor(() => {
    const playToggle = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Pause Midnight Waves"][aria-pressed="true"]',
    );
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Next");
    expect(playToggle).toBeTruthy();
    expect(btn).toBeTruthy();
    expect(createdUrls).toHaveLength(1);
    return btn!;
  }, { timeout: 5_000 });
  expect(proofs).toBe(1);
  expect(audios).toBe(1);
  expect(revokedUrls).toHaveLength(0);

  // Tap Next: preview URL is revoked once, Next reads once more (2 proofs total, not 4).
  await userEvent.click(nextButton);
  await vi.waitFor(() => expect(host.querySelector<HTMLElement>("[data-song-track]")?.dataset.songTrack).toBe("drawn"), { timeout: 5_000 });
  expect(proofs).toBe(2);
  expect(audios).toBe(2);
  expect(fallbackSongReader).not.toHaveBeenCalled();
  expect(fallbackGuide).not.toHaveBeenCalled();
  expect(revokedUrls).toEqual([createdUrls[0]]);

  dispose();
  expect(revokedUrls).toEqual([createdUrls[0], createdUrls[1]]);

  // Failed readMobileSong must never fall back to songReader or prepareGuideSource.
  const failingPorts: VideoComposerPorts = {
    ...ports,
    readMobileSong: async () => { throw new Error("Canonical audio proof changed."); },
  };
  const failHost = document.createElement("div");
  document.body.append(failHost);
  disposers.push(render(() => (
    <CommunityPostComposer
      open
      onOpenChange={() => {}}
      community={community}
      accountId="22222222-2222-4222-8222-222222222222"
      client={mediaClient(() => "csrf-1", transport)}
      video={failingPorts}
      initialMode="video"
      initialVideo={{ song: { postId, communityId: community.id } }}
    />
  ), failHost));
  await vi.waitFor(() => expect(failHost.textContent).toContain("couldn’t load"), { timeout: 5_000 });
  expect(fallbackSongReader).not.toHaveBeenCalled();
  expect(fallbackGuide).not.toHaveBeenCalled();
}, 20_000);

const RECORDED_SONG = { postId: "0x" + "3".repeat(64), title: "Midnight Waves" };
const RECORDED_COMMUNITY = { id: "0x" + "2".repeat(64), name: "Harbor Collective" };

/** Phone ports whose capture session and take alignment work in jsdom without WebCodecs. */
function jsdomPhonePorts(
  overrides: Partial<VideoComposerPorts> = {},
): VideoComposerPorts {
  return {
    storage: {
      exclusive: (work) => work(),
      load: async () => null,
      save: async () => {},
      remove: async () => {},
    },
    songPicker: async () => ({ nextCursor: null, songs: [] }),
    songReader: async () => ({
      ...RECORDED_SONG,
      audioUrl: "blob:song",
      readBytes: async () => new Blob([new Uint8Array(8)]),
    }),
    songPreflight: async (request) => ({
      state: "ready",
      song_post_id: request.body.song_post_id,
      audio_revision: 1,
      canonical_duration_samples: 214 * 48_000,
      interval_policy: {
        policy_revision: 1,
        sample_rate_hz: 48_000,
        min_clip_duration_samples: 3 * 48_000,
        max_clip_duration_samples: 15 * 48_000,
      },
      interval: request.body.interval ? { accepted: true } : null,
    }),
    prepareGuideSource: async () => ({
      url: "blob:song",
      blob: new Blob([new Uint8Array(8)]),
      release: () => {},
    }),
    resolveSong: async () => {
      throw new Error("unused");
    },
    device: recordedDevice(),
    ...overrides,
  };
}

test("Back and browser navigation confirm before discarding a recorded video in English and Arabic", async () => {
  const findButton = (root: ParentNode, label: string) =>
    [...root.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label,
    );
  const waitButton = (root: ParentNode, label: string) =>
    vi.waitFor(() => {
      const found = findButton(root, label);
      expect(found, `button ${label}`).toBeTruthy();
      return found!;
    }, { timeout: 5_000 });
  const recordIntoReview = async (host: HTMLElement) => {
    await userEvent.click(await waitButton(host, "Next"));
    await userEvent.click(await waitButton(host, "Start recording"));
    await userEvent.click(await waitButton(host, "Stop recording"));
    await waitButton(host, "Back to capture");
    await waitButton(host, "Post");
  };
  const mountPhone = (onExit: () => void = () => {}, video = jsdomPhonePorts()) => {
    const el = document.createElement("div");
    document.body.append(el);
    const dispose = render(() => (
      <CommunityPostComposer
        open
        onOpenChange={(open) => {
          if (!open) onExit();
        }}
        community={RECORDED_COMMUNITY}
        accountId="22222222-2222-4222-8222-222222222222"
        client={mediaClient(() => "csrf-1", async () => {
          throw new Error("unused");
        })}
        video={video}
        initialMode="video"
        initialVideo={{
          song: { postId: RECORDED_SONG.postId, communityId: RECORDED_COMMUNITY.id },
        }}
      />
    ), el);
    disposers.push(dispose);
    return { el, dispose };
  };

  // English: UI Back and browser Back (askBeforeLeaving) keep the take until Discard.
  const recordingStory = stories.Recording as { beforeEach: () => () => void };
  const restorePhone = recordingStory.beforeEach();
  disposers.push(restorePhone);
  // Stop has started finishing the take, but the file is not ready yet.
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const { el: host, dispose: disposeEn } = mountPhone(undefined, jsdomPhonePorts({
    device: { ...recordedDevice(), measureDuration: async () => { await pending; return 15_100; } },
  }));
  await userEvent.click(await waitButton(host, "Next"));
  await userEvent.click(await waitButton(host, "Start recording"));
  await userEvent.click(await waitButton(host, "Stop recording"));
  await vi.waitFor(() => expect(liveHolds()).toBe(true));
  expect(findButton(host, "Post")).toBeUndefined();
  expect(askBeforeLeaving()).toBe(true);
  const finishingDialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Discard this video?"]');
  await vi.waitFor(() => expect(finishingDialog()).toBeTruthy());
  expect(findButton(finishingDialog()!, "Discard")?.disabled).toBe(false);
  await userEvent.click(await waitButton(finishingDialog()!, "Keep"));
  await vi.waitFor(() => expect(finishingDialog()).toBeNull());
  expect(liveHolds()).toBe(true);
  finish();
  await waitButton(host, "Back to capture");
  await waitButton(host, "Post");
  expect(liveHolds()).toBe(true);

  await userEvent.click(await waitButton(host, "Back to capture"));
  const enDialog = await vi.waitFor(() => {
    const node = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Discard this video?"]');
    expect(node).toBeTruthy();
    return node!;
  }, { timeout: 5_000 });
  expect(enDialog.textContent).toContain("Discard this video?");
  expect(findButton(enDialog, "Keep")).toBeTruthy();
  expect(findButton(enDialog, "Discard")).toBeTruthy();

  // Keep leaves the recorded video on Review.
  await userEvent.click(findButton(enDialog, "Keep")!);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"][aria-label="Discard this video?"]')).toBeNull(), { timeout: 5_000 });
  expect(findButton(host, "Post")).toBeTruthy();
  expect(liveHolds()).toBe(true);

  // Browser Back / in-app navigation goes through the same confirmation dialog.
  expect(askBeforeLeaving()).toBe(true);
  const navDialog = await vi.waitFor(() => {
    const node = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Discard this video?"]');
    expect(node).toBeTruthy();
    return node!;
  }, { timeout: 5_000 });
  await userEvent.click(findButton(navDialog, "Keep")!);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"][aria-label="Discard this video?"]')).toBeNull(), { timeout: 5_000 });
  expect(findButton(host, "Post")).toBeTruthy();

  // Discard returns to capture and drops the hold.
  await userEvent.click(await waitButton(host, "Back to capture"));
  const confirmDialog = await vi.waitFor(() => {
    const node = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Discard this video?"]');
    expect(node).toBeTruthy();
    return node!;
  }, { timeout: 5_000 });
  await userEvent.click(findButton(confirmDialog, "Discard")!);
  await waitButton(host, "Start recording");
  expect(liveHolds()).toBe(false);
  disposeEn();
  host.remove();

  // Arabic: ?lang=ar renders RTL confirmation copy and Discard on browser Back releases hold.
  const originalHref = location.href;
  history.replaceState(null, "", "/?lang=ar");
  try {
    let exits = 0;
    const { el: arHost, dispose: disposeAr } = mountPhone(() => {
      exits += 1;
    });

    await recordIntoReview(arHost);
    expect(liveHolds()).toBe(true);

    expect(askBeforeLeaving()).toBe(true);
    const arDialog = await vi.waitFor(() => {
      const node = document.querySelector<HTMLElement>('[role="dialog"][aria-label="تجاهل هذا الفيديو؟"]');
      expect(node).toBeTruthy();
      return node!;
    }, { timeout: 5_000 });
    expect(arDialog.getAttribute("dir")).toBe("rtl");
    expect(arDialog.querySelector('[lang="ar"]')).toBeTruthy();
    expect(findButton(arDialog, "إبقاء")).toBeTruthy();
    expect(findButton(arDialog, "تجاهل")).toBeTruthy();

    await userEvent.click(findButton(arDialog, "إبقاء")!);
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"][aria-label="تجاهل هذا الفيديو؟"]')).toBeNull(), { timeout: 5_000 });
    expect(findButton(arHost, "Post")).toBeTruthy();

    expect(askBeforeLeaving()).toBe(true);
    const arExitDialog = await vi.waitFor(() => {
      const node = document.querySelector<HTMLElement>('[role="dialog"][aria-label="تجاهل هذا الفيديو؟"]');
      expect(node).toBeTruthy();
      return node!;
    }, { timeout: 5_000 });
    await userEvent.click(findButton(arExitDialog, "تجاهل")!);
    await vi.waitFor(() => expect(liveHolds()).toBe(false), { timeout: 5_000 });
    expect(exits).toBe(1);
    disposeAr();
    arHost.remove();
  } finally {
    history.replaceState(null, "", originalHref);
  }
}, 25_000);

test("Back while posting opens nothing, and an upload after a failed recording is never asked about", async () => {
  const findButton = (root: ParentNode, label: string) =>
    [...root.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label,
    );
  const waitButton = (root: ParentNode, label: string) =>
    vi.waitFor(() => {
      const found = findButton(root, label);
      expect(found, `button ${label}`).toBeTruthy();
      return found!;
    }, { timeout: 5_000 });

  const recordingStory = stories.Recording as { beforeEach: () => () => void };
  const restorePhone = recordingStory.beforeEach();
  disposers.push(restorePhone);

  // 1. Back (UI or browser navigation) while posting never opens "Discard this video?".
  let resolving = false;
  let releaseResolve!: () => void;
  const resolveHold = new Promise<never>((_resolve, reject) => {
    releaseResolve = () => reject(new Error("aborted"));
  });
  resolveHold.catch(() => undefined);
  const postHost = document.createElement("div");
  document.body.append(postHost);
  const disposePost = render(() => (
    <CommunityPostComposer
      open
      onOpenChange={() => {}}
      community={RECORDED_COMMUNITY}
      accountId="22222222-2222-4222-8222-222222222222"
      client={mediaClient(() => "csrf-1", async () => {
        throw new Error("unused");
      })}
      video={jsdomPhonePorts({
        resolveSong: async (_selection, signal) => {
          resolving = true;
          signal.addEventListener("abort", () => releaseResolve(), { once: true });
          return resolveHold;
        },
      })}
      initialMode="video"
      initialVideo={{
        song: { postId: RECORDED_SONG.postId, communityId: RECORDED_COMMUNITY.id },
      }}
    />
  ), postHost);
  disposers.push(disposePost);

  await userEvent.click(await waitButton(postHost, "Next"));
  await userEvent.click(await waitButton(postHost, "Start recording"));
  await userEvent.click(await waitButton(postHost, "Stop recording"));
  await waitButton(postHost, "Back to capture");
  await userEvent.click(await waitButton(postHost, "Post"));
  await vi.waitFor(() => expect(resolving).toBe(true), { timeout: 5_000 });

  await userEvent.click(await waitButton(postHost, "Back to capture"));
  expect(document.querySelector('[role="dialog"][aria-label="Discard this video?"]')).toBeNull();
  expect(askBeforeLeaving()).toBe(true);
  expect(document.querySelector('[role="dialog"][aria-label="Discard this video?"]')).toBeNull();
  releaseResolve();
  disposePost();
  postHost.remove();

  // 2. An uploaded file after a failed recording is never asked about during inspection or review.
  let inspecting = false;
  let releaseInspect!: (file: File) => void;
  const uploadHost = document.createElement("div");
  document.body.append(uploadHost);
  const disposeUpload = render(() => (
    <CommunityPostComposer
      open
      onOpenChange={() => {}}
      community={RECORDED_COMMUNITY}
      accountId="22222222-2222-4222-8222-222222222222"
      client={mediaClient(() => "csrf-1", async () => {
        throw new Error("unused");
      })}
      video={jsdomPhonePorts({
        device: {
          createGuideAudio: () => storyGuide(),
          openPreview: async () => canvasStream(),
          startCapture: captureDouble({ encoderFailsAfterMs: 10 }),
          inspectFile: async (file) => {
            inspecting = true;
            return new Promise<File>((resolve) => {
              releaseInspect = () => resolve(file);
            });
          },
          measureDuration: async () => 12_000,
        },
      })}
      initialMode="video"
      initialVideo={{
        song: { postId: RECORDED_SONG.postId, communityId: RECORDED_COMMUNITY.id },
      }}
    />
  ), uploadHost);
  disposers.push(disposeUpload);

  await userEvent.click(await waitButton(uploadHost, "Next"));
  await userEvent.click(await waitButton(uploadHost, "Start recording"));
  await waitButton(uploadHost, "Upload a video");
  expect(uploadHost.textContent).toContain("Recording stopped");

  const chosen = new File([new Uint8Array(8)], "upload.mp4", { type: "video/mp4" });
  await userEvent.upload(
    uploadHost.querySelector<HTMLInputElement>('input[type="file"]')!,
    chosen,
  );
  await vi.waitFor(() => expect(inspecting).toBe(true), { timeout: 5_000 });
  expect(liveHolds()).toBe(false);
  expect(askBeforeLeaving()).toBe(false);
  expect(document.querySelector('[role="dialog"][aria-label="Discard this video?"]')).toBeNull();

  releaseInspect(chosen);
  await waitButton(uploadHost, "Post");
  expect(liveHolds()).toBe(false);
  expect(askBeforeLeaving()).toBe(false);
  await userEvent.click(await waitButton(uploadHost, "Back to capture"));
  await waitButton(uploadHost, "Start recording");
  expect(document.querySelector('[role="dialog"][aria-label="Discard this video?"]')).toBeNull();
  disposeUpload();
  uploadHost.remove();
}, 25_000);
