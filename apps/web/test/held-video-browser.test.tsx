// Browser-side regression coverage for parking unconfirmed public video
// attempts into scoped Cell.held so an author can explicitly start a different
// recording without losing receipt evidence or weakening duplicate/retry fences.
import { File as Upload } from "node:buffer";
import { webcrypto } from "node:crypto";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  MEDIA_VERSION,
  VIDEO_CONSENT,
  type MediaFeedItem,
  type MediaStatus,
  type PublishedMediaSong,
  type ReadyMedia,
} from "../../../packages/community-media/contracts.ts";
import { mediaClient } from "../src/media/client.ts";
import {
  createBrowserMediaStorage,
  MAX_HELD_MEDIA,
  ReleaseChanged,
  UnreadableCopy,
  type BrowserStoragePlatform,
} from "../src/media/community-browser-storage.ts";
import { browser } from "../src/media/community-song.fixtures.ts";
import {
  digestBytes,
  MediaAttemptController,
  mediaCanParkHeld,
  mediaMayStartOver,
  mediaNeedsConfirmation,
  mediaNeedsStartOver,
  type MediaAttempt,
} from "../src/media/media-attempt.ts";
import { VideoComposerSurface } from "../src/media/reference/src/features/posts/video-submission/video-composer-surface.tsx";
import { useCommunityVideoFlow, type VideoComposerPorts } from "../src/media/video-flow.ts";
import { videoPostText } from "../src/media/video-post-locale.ts";
import { storyGuide } from "./media-reference/story-doubles.ts";

const COMMUNITY = "0x" + "2".repeat(64);
const OTHER_COMMUNITY = "0x" + "4".repeat(64);
const AUTHOR = "0x" + "1".repeat(64);
const SONG_POST = "0x" + "3".repeat(64);
const ACCOUNT = "member-account";
const OTHER_ACCOUNT = "other-member-account";
type FixtureStatus = MediaStatus & { sourceMissing?: true };

const songFor = (communityId = COMMUNITY, key = "song-key", title = "Fixture Song"): PublishedMediaSong => ({
  communityId,
  songKey: key,
  songRevision: 1,
  audioSha256: "a".repeat(64),
  durationSamples: 960_000,
  title,
});

const fileOf = (label: string) =>
  new Upload([label], `${label}.mp4`, { type: "video/mp4", lastModified: 12_345 }) as unknown as File;

const readyReceipt = (record: MediaAttempt, id: string, expiresAt: number): ReadyMedia => ({
  version: MEDIA_VERSION,
  id,
  revision: 2,
  accountId: record.accountId,
  communityId: record.communityId,
  songKey: record.song.songKey,
  songRevision: record.song.songRevision,
  audioSha256: record.song.audioSha256,
  recordingSha256: record.intent.recordingSha256,
  startSample: record.intent.startSample,
  durationSamples: record.intent.durationSamples,
  mediaPolicyVersion: "fixture-policy/1",
  purpose: "public-feed",
  readyAt: expiresAt - 10_000,
  expiresAt,
  rendition: {
    sha256: "b".repeat(64),
    bytes: 120,
    durationMs: 6_000,
    width: 720,
    height: 1280,
    videoCodec: "h264",
    audioCodec: "aac",
  },
});

const expectedPostId = async (communityId: string, mediaId: string) =>
  "0x" +
  (await digestBytes(
    new TextEncoder().encode(
      JSON.stringify({ communityId, mediaId, schema: "pirate.video-id/1" }),
    ),
  ));

const disposers: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal("File", Upload);
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
  URL.createObjectURL = () => "blob:held-video-test";
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect() {},
  } as unknown as CanvasRenderingContext2D);
  history.replaceState(null, "", "/");
});

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createHarness(options: {
  communityId?: string;
  accountId?: string;
  platform?: BrowserStoragePlatform;
  firstUpload?: "waitForStop" | "lose" | "auth";
} = {}) {
  const communityId = options.communityId ?? COMMUNITY;
  const accountId = options.accountId ?? ACCOUNT;
  const env = browser();
  const platform = options.platform ?? env.platform();
  const storage = createBrowserMediaStorage({ communityId, accountId, platform });
  const expiresAt = Date.now() + 7 * 86_400_000;
  const writes: string[] = [];
  const reads: string[] = [];
  const uploadedBodies = new Map<string, string>();
  const statuses = new Map<string, FixtureStatus | 404>();
  const feedItems = new Map<string, MediaFeedItem>();
  const uploadBehavior = new Map<string, "lose" | "ok">();
  let seq = 0;

  const wire: typeof fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET") reads.push(`${method} ${path}`);
    else writes.push(`${method} ${path}`);
    if (path.startsWith("/api/media/capability?")) {
      return Response.json({
        version: MEDIA_VERSION,
        publicPosting: { allowed: true, reason: "fixture" },
        privateReview: { allowed: false, reason: "fixture" },
      });
    }
    if (path.startsWith("/api/media/feed?")) {
      const video = new URL(path, "https://community.example").searchParams.get("video") ?? "";
      const item = feedItems.get(video);
      return Response.json({
        version: MEDIA_VERSION,
        items: item ? [item] : [],
        cursor: null,
      });
    }
    if (path === "/api/media" && method === "POST") {
      const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
      const next: MediaStatus = {
        id,
        state: "uploading",
        purpose: "public-feed",
        canRetry: false,
        expiresAt,
      };
      statuses.set(id, next);
      return Response.json(next);
    }
    const match = /^\/api\/media\/([^/?]+)(?:\/(upload|retry))?/.exec(path);
    if (!match) throw new Error(`Unexpected path: ${method} ${path}`);
    const [, id, sub] = match;
    if (method === "PUT" && sub === "upload") {
      if (seq === 1 && options.firstUpload === "auth")
        return Response.json({ error: "media_authentication_required" }, { status: 403 });
      if (seq === 1 && options.firstUpload === "waitForStop")
        return new Promise<Response>((_, reject) => {
          const signal = init!.signal!;
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      if (seq === 1 && options.firstUpload === "lose")
        throw new TypeError("lost upload reply");
      if ((uploadBehavior.get(id!) ?? "ok") === "lose")
        throw new TypeError("lost upload reply");
      const body = init?.body as { text?: () => Promise<string> } | string | undefined;
      uploadedBodies.set(
        id!,
        typeof body === "string"
          ? body
          : typeof body?.text === "function"
            ? await body.text()
            : "",
      );
      const next: MediaStatus = {
        id: id!,
        state: "queued",
        purpose: "public-feed",
        canRetry: false,
        expiresAt,
      };
      statuses.set(id!, next);
      return Response.json(next);
    }
    if (method === "POST" && sub === "retry") {
      const next: MediaStatus = {
        id: id!,
        state: "queued",
        purpose: "public-feed",
        canRetry: false,
        expiresAt,
      };
      statuses.set(id!, next);
      return Response.json(next);
    }
    if (method === "DELETE") {
      if (statuses.get(id!) === 404) {
        return Response.json({ error: "media_not_found" }, { status: 404 });
      }
      const next: MediaStatus = {
        id: id!,
        state: "withdrawn",
        purpose: "public-feed",
        canRetry: false,
        expiresAt,
      };
      statuses.set(id!, next);
      return Response.json(next);
    }
    const current = statuses.get(id!);
    if (current === undefined || current === 404) {
      return Response.json({ error: "media_not_found" }, { status: 404 });
    }
    return Response.json(current);
  };

  const client = mediaClient(() => "fixture-csrf", wire);
  const makeController = (onReady?: (receipt: ReadyMedia) => void) =>
    new MediaAttemptController({
      accountId,
      communityId,
      storage,
      client,
      currentAuthor: () => AUTHOR,
      onReady: onReady ? (receipt) => onReady(receipt) : undefined,
    });

  const readState = () =>
    storage.exclusive(async () => ({
      value: await storage.load(),
      held: await storage.held!(),
    }));

  const createUnanswered = async (
    label: string,
    hostAfter: (id: string) => FixtureStatus | 404,
    song = songFor(communityId),
  ) => {
    const controller = makeController();
    const file = fileOf(label);
    await controller.begin({
      file,
      rating: "general",
      song,
      startSample: 0,
      durationSamples: 288_000,
      publicConsent: true,
    });
    const id = controller.current!.status!.id;
    uploadBehavior.set(id, "lose");
    if (options.firstUpload === "auth")
      await expect(controller.submit()).rejects.toMatchObject({ code: "media_authentication_required" });
    else await expect(controller.submit()).rejects.toThrow("lost upload reply");
    statuses.set(id, hostAfter(id));
    controller.dispose();
    return { id, file, song };
  };

  return {
    env,
    platform,
    storage,
    client,
    expiresAt,
    writes,
    reads,
    uploadedBodies,
    statuses,
    feedItems,
    uploadBehavior,
    makeController,
    readState,
    createUnanswered,
  };
}

function mountComposer(
  h: ReturnType<typeof createHarness>,
  song: PublishedMediaSong,
  options: {
    onExit?: () => void;
    onMediaReady?: (receipt: ReadyMedia) => void;
    initialSong?: { readonly postId: string; readonly communityId?: string };
  } = {},
) {
  const unused = async (): Promise<never> => {
    throw new Error("Unused port in held-video UI test");
  };
  const ports: VideoComposerPorts = {
    storage: h.storage,
    currentAuthor: () => AUTHOR,
    songReader: async () => ({
      postId: SONG_POST,
      title: song.title,
      audioUrl: "blob:held-video-song",
      readBytes: async () => new Blob([new Uint8Array(8)]),
    }),
    songPicker: async () => ({
      nextCursor: null,
      songs: [{ postId: SONG_POST, title: song.title, artist: "artist", artworkSrc: null }],
    }),
    songPreflight: async (request) => ({
      state: "ready",
      song_post_id: SONG_POST,
      audio_revision: 1,
      canonical_duration_samples: song.durationSamples,
      interval_policy: {
        sample_rate_hz: 48_000,
        policy_revision: 1,
        min_clip_duration_samples: 3 * 48_000,
        max_clip_duration_samples: 15 * 48_000,
      },
      interval: request.body.interval ? { accepted: true } : null,
    }),
    prepareGuideSource: unused,
    resolveSong: async () => ({
      version: "pirate.video-song-resolution/1",
      sourcePostId: SONG_POST,
      audioRevision: 1,
      song,
    }),
    device: {
      createGuideAudio: () => storyGuide(),
      openPreview: unused,
      startCapture: unused as never,
      inspectFile: async (file) => file,
      measureDuration: async () => 15_200,
    },
  };

  const onExit = options.onExit ?? vi.fn();
  const onMediaReady = options.onMediaReady ?? vi.fn();
  const host = document.createElement("div");
  document.body.append(host);

  const loaded = new WeakSet<HTMLAudioElement>();
  const timer = setInterval(() => {
    for (const audio of host.querySelectorAll("audio")) {
      if (loaded.has(audio)) continue;
      loaded.add(audio);
      Object.defineProperty(audio, "duration", {
        configurable: true,
        value: song.durationSamples / 48_000,
      });
      audio.dispatchEvent(new Event("loadedmetadata"));
    }
    flush();
  }, 20);
  disposers.push(() => clearInterval(timer));

  let flow!: ReturnType<typeof useCommunityVideoFlow>;
  disposers.push(
    render(() => {
      flow = useCommunityVideoFlow({
        accountId: ACCOUNT,
        communityId: COMMUNITY,
        client: h.client,
        ports,
        onExit,
        onMediaReady,
      });
      return (
        <VideoComposerSurface
          flow={flow}
          communityId={COMMUNITY}
          songReader={ports.songReader}
          songPicker={ports.songPicker}
          initialSong={options.initialSong}
          onExit={onExit}
        />
      );
    }, host),
  );
  const findButton = (label: string) =>
    [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);
  const press = async (label: string) => {
    const button = await vi.waitFor(() => {
      const found = findButton(label);
      expect(found, label).toBeDefined();
      expect(found!.disabled, label).toBe(false);
      return found!;
    });
    button.click();
  };
  return { host, flow, onExit, onMediaReady, findButton, press };
}

function createWebKitFallbackPlatform() {
  // Node's File and structuredClone make Node's own ArrayBuffer, and jsdom puts
  // another in its place. A browser has one, which the saved bytes are checked by.
  vi.stubGlobal("ArrayBuffer", structuredClone(new ArrayBuffer(0)).constructor);
  const records = new Map<string, unknown>();
  const tails = new Map<string, Promise<unknown>>();
  let filePutAttempts = 0;

  const hasFile = (value: unknown, depth = 0): boolean => {
    if (value instanceof File) return true;
    if (depth >= 4 || typeof value !== "object" || value === null) return false;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false;
    return Object.values(value).some((entry) => hasFile(entry, depth + 1));
  };

  const indexedDB = {
    open() {
      const request: Record<string, unknown> = {};
      queueMicrotask(() => {
        const db = {
          onversionchange: null,
          close() {},
          transaction(_name: string, mode: string) {
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onabort: null,
              onerror: null,
              abort() {
                queueMicrotask(() => {
                  (tx.onabort as (() => void) | null)?.();
                });
              },
              objectStore() {
                return {
                  get(key: string) {
                    const req: Record<string, unknown> = { result: undefined };
                    queueMicrotask(() => {
                      req.result = records.get(key);
                      (req.onsuccess as (() => void) | null)?.();
                      if (mode === "readonly") {
                        queueMicrotask(() => {
                          (tx.oncomplete as (() => void) | null)?.();
                        });
                      }
                    });
                    return req;
                  },
                  put(val: unknown, key: string) {
                    const req: Record<string, unknown> = { error: null };
                    queueMicrotask(() => {
                      if (hasFile(val)) {
                        filePutAttempts += 1;
                        const err = new DOMException(
                          "Failed to write File in private browsing",
                          "UnknownError",
                        );
                        req.error = err;
                        tx.error = err;
                        (req.onerror as (() => void) | null)?.();
                        (tx.onabort as (() => void) | null)?.();
                        return;
                      }
                      records.set(key, structuredClone(val));
                      (req.onsuccess as (() => void) | null)?.();
                      (tx.oncomplete as (() => void) | null)?.();
                    });
                    return req;
                  },
                };
              },
            };
            return tx;
          },
        };
        request.result = db;
        (request.onsuccess as (() => void) | null)?.();
      });
      return request;
    },
  } as unknown as IDBFactory;

  const locks = {
    request: (name: string, _opts: unknown, work: (lock: Lock | null) => Promise<unknown>) => {
      const prior = tails.get(name) ?? Promise.resolve();
      const next = prior.then(() => work(null));
      tails.set(name, next.catch(() => {}));
      return next;
    },
  } as unknown as LockManager;

  return {
    records,
    filePutAttempts: () => filePutAttempts,
    platform: (): BrowserStoragePlatform => ({ indexedDB, locks }),
    bypassPlatform: (): BrowserStoragePlatform => ({
      indexedDB,
      locks: {
        request: (_name: string, _opts: unknown, work: (lock: Lock | null) => Promise<unknown>) =>
          work(null),
      } as unknown as LockManager,
    }),
  };
}

for (const state of ["withdrawn", "revoked"] as const) {
  test(`a Settings ${state} status cannot clear an unanswered public upload`, async () => {
    const h = createHarness();
    const first = await h.createUnanswered("lost-before-settings", id => ({
      id, state, purpose: "public-feed", canRetry: false, expiresAt: h.expiresAt,
    }));
    h.writes.length = 0;
    const page = h.makeController();
    expect((await page.openNew())?.missing).toBe(true);
    page.dispose();
    const next = h.makeController();
    await next.openNew();
    await expect(next.startOver()).rejects.toThrow(videoPostText("unconfirmed"));
    await expect(next.discard()).rejects.toThrow(videoPostText("unconfirmed"));
    await expect(next.withdraw()).rejects.toThrow(videoPostText("unconfirmed"));
    await next.parkHeld();
    const saved = await h.readState();
    expect(saved.value).toBeNull();
    expect(saved.held[0]).toMatchObject({
      pending: "upload", commandDispatched: true, missing: true, status: { id: first.id },
    });
    expect(await saved.held[0]!.file.text()).toBe("lost-before-settings");
    expect(h.writes).toEqual([]);
    next.dispose();
  });
}

for (const scenario of [
  {
    name: "restored media_public_consent_required",
    after: (id: string, expiresAt: number): MediaStatus => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt,
      error: "media_public_consent_required",
    }),
  },
  {
    name: "post-backup publication hazard (media_public_posting_not_permitted)",
    after: (id: string, expiresAt: number): MediaStatus => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt,
      error: "media_public_posting_not_permitted",
    }),
  },
  {
    name: "routine dropFailedFiles (sourceMissing: true)",
    after: (id: string, expiresAt: number): FixtureStatus => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt,
      error: "media_public_posting_not_permitted",
      sourceMissing: true,
    }),
  },
  {
    name: "legacy source cleanup (media_source_missing)",
    after: (id: string, expiresAt: number): MediaStatus => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt,
      error: "media_source_missing",
    }),
  },
  {
    name: "restored site predating reservation (404 media_not_found)",
    after: (): 404 => 404,
  },
  {
    name: "restored uploading snapshot after unanswered PUT",
    after: (id: string, expiresAt: number): MediaStatus => ({
      id,
      state: "uploading",
      purpose: "public-feed",
      canRetry: false,
      expiresAt,
    }),
  },
  {
    name: "restored receiving snapshot after unanswered PUT",
    after: (id: string, expiresAt: number): MediaStatus => ({
      id,
      state: "receiving",
      purpose: "public-feed",
      canRetry: false,
      expiresAt,
    }),
  },
  {
    name: "restored expired snapshot after unanswered PUT",
    after: (id: string, expiresAt: number): MediaStatus => ({
      id,
      state: "expired",
      purpose: "public-feed",
      canRetry: false,
      expiresAt,
      posted: false,
    }),
  },
] as const) {
  test(`parking preserves evidence, blocks same recording, and allows unrelated video (${scenario.name})`, async () => {
    const h = createHarness();
    const first = await h.createUnanswered("clip-a", (id) => scenario.after(id, h.expiresAt));
    const page = h.makeController();
    const opened = await page.openNew();
    expect(opened?.missing).toBe(true);
    expect(mediaNeedsConfirmation(opened)).toBe(true);
    expect(mediaCanParkHeld(opened)).toBe(true);
    expect(mediaNeedsStartOver(opened)).toBe(false);
    expect(mediaMayStartOver(opened)).toBe(false);

    h.writes.length = 0;
    await expect(page.submit()).rejects.toThrow(videoPostText("unconfirmed"));
    await expect(page.startOver()).rejects.toThrow(videoPostText("unconfirmed"));
    await expect(page.discard()).rejects.toThrow(videoPostText("unconfirmed"));
    await expect(page.withdraw()).rejects.toThrow(videoPostText("unconfirmed"));
    expect(h.writes).toEqual([]);

    // Explicit parkHeld performs only read-only checks and moves A into Cell.held.
    h.reads.length = 0;
    await page.parkHeld();
    expect(h.writes).toEqual([]);
    expect(h.reads).toEqual([
      `GET /api/media/${first.id}`,
      `GET /api/media/feed?video=${encodeURIComponent(first.id)}`,
    ]);
    expect(page.current).toBeNull();

    const afterPark = await h.readState();
    expect(afterPark.value).toBeNull();
    expect(afterPark.held).toHaveLength(1);
    expect(afterPark.held[0]).toMatchObject({
      accountId: ACCOUNT,
      communityId: COMMUNITY,
      authorId: AUTHOR,
      missing: true,
      pending: "upload",
      commandDispatched: true,
      intent: { publicationConsent: VIDEO_CONSENT },
      status: { id: first.id },
    });
    expect(await afterPark.held[0]!.file.text()).toBe("clip-a");

    // Re-selecting A's exact bytes is blocked before creating a second reservation.
    h.writes.length = 0;
    await expect(
      page.begin({
        file: fileOf("clip-a"),
        rating: "general",
        song: first.song,
        startSample: 0,
        durationSamples: 288_000,
        publicConsent: true,
      }),
    ).rejects.toThrow(videoPostText("sameRecordingHeld"));
    expect(h.writes).toEqual([]);

    // Unrelated recording B succeeds on the same song while keeping A parked.
    await page.begin({
      file: fileOf("clip-b"),
      rating: "general",
      song: first.song,
      startSample: 0,
      durationSamples: 288_000,
      publicConsent: true,
    });
    const uploaded = await page.submit();
    expect(uploaded?.state).toBe("queued");
    expect(await page.openNew()).toBeNull();

    const finalState = await h.readState();
    expect(finalState.value).toBeNull();
    expect(finalState.held).toHaveLength(1);
    expect(finalState.held[0]!.status?.id).toBe(first.id);
    page.dispose();
  });
}

test("a direct withdrawal after an unanswered public PUT cannot authorize discard", async () => {
  const h = createHarness();
  const sent = await h.createUnanswered("direct-withdraw", id => ({
    id, state: "uploading", purpose: "public-feed", canRetry: false, expiresAt: h.expiresAt,
  }));
  await h.makeController().withdraw();
  const next = h.makeController();
  await next.openNew();
  await expect(next.discard()).rejects.toThrow(videoPostText("unconfirmed"));
  await next.parkHeld();
  const { held } = await h.readState();
  expect(held[0]?.status?.id).toBe(sent.id);
  expect(await held[0]!.file.text()).toBe("direct-withdraw");
  next.dispose();
});

test("stale tab holding A cannot write or mutate Cell.held after Tab 2 parks A", async () => {
  const h = createHarness();
  const first = await h.createUnanswered("clip-stale", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: true,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));

  const tab1 = h.makeController();
  const tab2 = h.makeController();
  expect((await tab1.openNew())?.missing).toBe(true);
  expect((await tab2.openNew())?.missing).toBe(true);

  await tab2.parkHeld();
  expect(tab2.current).toBeNull();

  h.writes.length = 0;
  await expect(tab1.submit()).rejects.toThrow(videoPostText("unconfirmed"));
  await tab1.refresh();
  await tab1.stop();
  await tab1.startOver();
  expect(tab1.current).toBeNull();

  // Also test stale tab calling withdraw() and parkHeld() after Tab 2 parked A.
  const second = await h.createUnanswered("clip-stale-2", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));
  const tab3 = h.makeController();
  const tab4 = h.makeController();
  const tab5 = h.makeController();
  await tab3.openNew();
  await tab4.openNew();
  await tab5.openNew();
  await tab4.parkHeld();

  h.writes.length = 0;
  await tab3.withdraw();
  await tab5.parkHeld();
  expect(tab3.current).toBeNull();
  expect(tab5.current).toBeNull();
  expect(h.writes).toEqual([]);

  const state = await h.readState();
  expect(state.value).toBeNull();
  expect(state.held.map((entry) => entry.status?.id)).toEqual([first.id, second.id]);

  tab1.dispose();
  tab2.dispose();
  tab3.dispose();
  tab4.dispose();
  tab5.dispose();
});

test("unreadable active draft cleanup deletes only B and preserves Cell.held, while tampered Cell.held fails closed", async () => {
  const h = createHarness();
  const first = await h.createUnanswered("clip-held", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));
  const page = h.makeController();
  await page.openNew();
  await page.parkHeld();

  // Start valid draft B, then corrupt only active value B in IndexedDB.
  await page.begin({
    file: fileOf("clip-b"),
    rating: "general",
    song: first.song,
    startSample: 0,
    durationSamples: 288_000,
    publicConsent: true,
  });
  const key = JSON.stringify([COMMUNITY, ACCOUNT, "media"]);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = h.platform.indexedDB.open("pirate-community-composer-v1");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("records", "readwrite");
    const store = tx.objectStore("records");
    const get = store.get(key);
    get.onsuccess = () => {
      store.put(
        {
          ...get.result,
          revision: get.result.revision + 1,
          value: { ...get.result.value, version: "pirate.media-attempt/2" },
        },
        key,
      );
    };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
  db.close();

  const recovery = h.makeController();
  await expect(recovery.openNew()).rejects.toBeInstanceOf(UnreadableCopy);
  await recovery.dropUnreadable();

  const afterDrop = await h.readState();
  expect(afterDrop.value).toBeNull();
  expect(afterDrop.held).toHaveLength(1);
  expect(afterDrop.held[0]!.status?.id).toBe(first.id);
  expect(await afterDrop.held[0]!.file.text()).toBe("clip-held");

  // Tamper Cell.held with foreign accountId -> fails closed and dropUnreadable refuses removal.
  const db2 = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = h.platform.indexedDB.open("pirate-community-composer-v1");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db2.transaction("records", "readwrite");
    const store = tx.objectStore("records");
    const get = store.get(key);
    get.onsuccess = () => {
      store.put(
        {
          ...get.result,
          revision: get.result.revision + 1,
          held: [{ ...get.result.held[0], accountId: OTHER_ACCOUNT }],
        },
        key,
      );
    };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
  db2.close();

  const tampered = h.makeController();
  await expect(tampered.openNew()).rejects.toBeInstanceOf(UnreadableCopy);
  await expect(tampered.dropUnreadable()).rejects.toBeInstanceOf(UnreadableCopy);
  await expect(
    tampered.begin({
      file: fileOf("clip-c"),
      rating: "general",
      song: first.song,
      startSample: 0,
      durationSamples: 288_000,
      publicConsent: true,
    }),
  ).rejects.toThrow(videoPostText("lastUnreadable"));

  page.dispose();
  recovery.dispose();
  tampered.dispose();
});

test("account and community isolation keeps Cell.held scoped per (community, account)", async () => {
  const shared = browser();
  const platform = shared.platform();
  const h1 = createHarness({ communityId: COMMUNITY, accountId: ACCOUNT, platform });
  const hOtherAccount = createHarness({ communityId: COMMUNITY, accountId: OTHER_ACCOUNT, platform });
  const hOtherCommunity = createHarness({ communityId: OTHER_COMMUNITY, accountId: ACCOUNT, platform });

  await h1.createUnanswered("same-bytes", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h1.expiresAt,
    error: "media_public_consent_required",
  }));
  const c1 = h1.makeController();
  await c1.openNew();
  await c1.parkHeld();

  // Same bytes in another account and in another community both succeed.
  const cOtherAccount = hOtherAccount.makeController();
  await cOtherAccount.begin({
    file: fileOf("same-bytes"),
    rating: "general",
    song: songFor(COMMUNITY),
    startSample: 0,
    durationSamples: 288_000,
    publicConsent: true,
  });
  expect((await cOtherAccount.submit())?.state).toBe("queued");

  const cOtherCommunity = hOtherCommunity.makeController();
  await cOtherCommunity.begin({
    file: fileOf("same-bytes"),
    rating: "general",
    song: songFor(OTHER_COMMUNITY),
    startSample: 0,
    durationSamples: 288_000,
    publicConsent: true,
  });
  expect((await cOtherCommunity.submit())?.state).toBe("queued");

  // Original scope still blocks same-bytes.
  await expect(
    c1.begin({
      file: fileOf("same-bytes"),
      rating: "general",
      song: songFor(COMMUNITY),
      startSample: 0,
      durationSamples: 288_000,
      publicConsent: true,
    }),
  ).rejects.toThrow(videoPostText("sameRecordingHeld"));

  c1.dispose();
  cOtherAccount.dispose();
  cOtherCommunity.dispose();
});

for (const proof of ["ready receipt", "public feed"] as const) {
  test(`eventual verified settlement removes only the confirmed parked entry via ${proof}`, async () => {
    const hSeq = createHarness();
    const a = await hSeq.createUnanswered("clip-a-settle", (id) => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: hSeq.expiresAt,
      error: "media_public_consent_required",
    }));
    const p1 = hSeq.makeController();
    await p1.openNew();
    await p1.parkHeld();

    const b = await hSeq.createUnanswered("clip-b-keep", (id) => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: hSeq.expiresAt,
      error: "media_public_consent_required",
    }));
    const p2 = hSeq.makeController();
    await p2.openNew();
    await p2.parkHeld();

    const before = await hSeq.readState();
    expect(before.held.map((entry) => entry.status?.id)).toEqual([a.id, b.id]);
    const parkedA = before.held[0]!;

    const readySeen: ReadyMedia[] = [];
    const checker = hSeq.makeController((receipt) => readySeen.push(receipt));
    if (proof === "ready receipt") {
      hSeq.statuses.set(a.id, {
        id: a.id,
        state: "ready",
        purpose: "public-feed",
        canRetry: false,
        expiresAt: hSeq.expiresAt,
        ready: readyReceipt(parkedA, a.id, hSeq.expiresAt),
      });
    } else {
      hSeq.statuses.set(a.id, 404);
      hSeq.feedItems.set(a.id, {
        id: a.id,
        postId: await expectedPostId(COMMUNITY, a.id),
        authorId: AUTHOR,
        songKey: parkedA.intent.songKey,
        songRevision: parkedA.intent.songRevision,
        title: a.song.title,
        playbackUrl: `/api/media/${a.id}/playback`,
        readyAt: hSeq.expiresAt - 10_000,
        durationMs: 6_000,
      });
    }

    // First deliberate attempt with A's bytes settles A without reserving and keeps B parked.
    hSeq.writes.length = 0;
    await expect(
      checker.begin({
        file: fileOf("clip-a-settle"),
        rating: "general",
        song: a.song,
        startSample: 0,
        durationSamples: 288_000,
        publicConsent: true,
      }),
    ).rejects.toThrow(videoPostText("earlierPosted"));
    expect(hSeq.writes).toEqual([]);
    if (proof === "ready receipt") expect(readySeen).toHaveLength(1);

    const mid = await hSeq.readState();
    expect(mid.held.map((entry) => entry.status?.id)).toEqual([b.id]);

    // A fresh deliberate submission of A's bytes is now permitted, while B stays blocked.
    await checker.begin({
      file: fileOf("clip-a-settle"),
      rating: "general",
      song: a.song,
      startSample: 0,
      durationSamples: 288_000,
      publicConsent: true,
    });
    expect((await checker.submit())?.state).toBe("queued");
    expect(await checker.openNew()).toBeNull();

    await expect(
      checker.begin({
        file: fileOf("clip-b-keep"),
        rating: "general",
        song: b.song,
        startSample: 0,
        durationSamples: 288_000,
        publicConsent: true,
      }),
    ).rejects.toThrow(videoPostText("sameRecordingHeld"));

    // Active parkHeld() also settles directly without parking if the host confirms ready.
    const c = await hSeq.createUnanswered("clip-c-active-ready", (id) => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: hSeq.expiresAt,
      error: "media_public_consent_required",
    }));
    const p3 = hSeq.makeController();
    const openedC = (await p3.openNew())!;
    hSeq.statuses.set(c.id, {
      id: c.id,
      state: "ready",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: hSeq.expiresAt,
      ready: readyReceipt(openedC, c.id, hSeq.expiresAt),
    });
    await p3.parkHeld();
    expect(p3.current).toBeNull();
    const afterActiveSettle = await hSeq.readState();
    expect(afterActiveSettle.value).toBeNull();
    expect(afterActiveSettle.held.map((entry) => entry.status?.id)).toEqual([b.id]);

    p1.dispose();
    p2.dispose();
    p3.dispose();
    checker.dispose();
  });
}

test("cap exhaustion, QuotaExceededError, and CAS conflict all fail closed without losing receipts", async () => {
  const h = createHarness();
  const parkedIds: string[] = [];
  for (let i = 0; i < MAX_HELD_MEDIA; i++) {
    const item = await h.createUnanswered(`clip-cap-${i}`, (id) => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: h.expiresAt,
      error: "media_public_consent_required",
    }));
    const page = h.makeController();
    await page.openNew();
    await page.parkHeld();
    page.dispose();
    parkedIds.push(item.id);
  }

  // Attempting to park one more beyond MAX_HELD_MEDIA fails closed.
  const overflow = await h.createUnanswered("clip-overflow", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));
  const overPage = h.makeController();
  await overPage.openNew();
  await expect(overPage.parkHeld()).rejects.toThrow(videoPostText("cannotParkHeld"));
  expect(overPage.current?.status?.id).toBe(overflow.id);
  const afterCap = await h.readState();
  expect(afterCap.value?.status?.id).toBe(overflow.id);
  expect(afterCap.held.map((entry) => entry.status?.id)).toEqual(parkedIds);
  overPage.dispose();

  // A colliding id cannot replace another entry, even when there is no space.
  await h.storage.exclusive(async () => {
    const current = (await h.storage.load())!;
    await expect(h.storage.parkHeld!({
      ...current, status: { ...current.status!, id: parkedIds[0]! },
    })).rejects.toThrow();
  });
  expect(await h.readState()).toEqual(afterCap);

  // QuotaExceededError on IndexedDB write fails closed without modifying active or held.
  const hQuota = createHarness();
  const first = await hQuota.createUnanswered("clip-q-1", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: hQuota.expiresAt,
    error: "media_public_consent_required",
  }));
  const q1 = hQuota.makeController();
  await q1.openNew();
  await q1.parkHeld();
  q1.dispose();

  const second = await hQuota.createUnanswered("clip-q-2", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: hQuota.expiresAt,
    error: "media_public_consent_required",
  }));
  const q2 = hQuota.makeController();
  await q2.openNew();
  hQuota.env.faults.refuseWrites = true;
  await expect(q2.parkHeld()).rejects.toThrow(videoPostText("cannotParkHeld"));
  hQuota.env.faults.refuseWrites = false;
  expect(q2.current?.status?.id).toBe(second.id);
  const afterQuota = await hQuota.readState();
  expect(afterQuota.value?.status?.id).toBe(second.id);
  expect(afterQuota.held.map((entry) => entry.status?.id)).toEqual([first.id]);

  // Bypassing Web Locks with a stale revision rejects with ReleaseChanged.
  const stale = createBrowserMediaStorage({
    communityId: COMMUNITY,
    accountId: ACCOUNT,
    platform: {
      indexedDB: hQuota.platform.indexedDB,
      locks: {
        request: (_name: string, _opts: unknown, work: (lock: Lock | null) => Promise<unknown>) =>
          work(null),
      } as unknown as LockManager,
    },
  });
  await stale.exclusive(async () => {
    const activeCopy = (await stale.load())!;
    await hQuota.storage.exclusive(async () => {
      await hQuota.storage.load();
      await hQuota.storage.save({ ...activeCopy, missing: true });
    });
    await expect(stale.parkHeld!({ ...activeCopy, missing: true })).rejects.toBeInstanceOf(
      ReleaseChanged,
    );
  });
  q2.dispose();
});

for (const lang of ["en", "ar"] as const) {
  test(`composer UI renders localized Post another video action and parks held attempt (${lang})`, async () => {
    history.replaceState(null, "", lang === "ar" ? "?lang=ar" : "/");
    const h = createHarness();
    const first = await h.createUnanswered("clip-ui", (id) => ({
      id,
      state: "failed",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: h.expiresAt,
      error: "media_public_consent_required",
    }));

    const unused = async (): Promise<never> => {
      throw new Error("Unused port in held-video UI test");
    };
    const ports: VideoComposerPorts = {
      storage: h.storage,
      currentAuthor: () => AUTHOR,
      songReader: unused,
      songPicker: async () => ({
        nextCursor: null,
        songs: [{ postId: SONG_POST, title: first.song.title, artist: "artist", artworkSrc: null }],
      }),
      songPreflight: unused,
      prepareGuideSource: unused,
      resolveSong: unused,
    };

    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(() => {
        const flow = useCommunityVideoFlow({
          accountId: ACCOUNT,
          communityId: COMMUNITY,
          client: h.client,
          ports,
          onExit: () => {},
        });
        return (
          <VideoComposerSurface
            flow={flow}
            communityId={COMMUNITY}
            songReader={ports.songReader}
            songPicker={ports.songPicker}
            onExit={() => {}}
          />
        );
      }, host),
    );

    const expectedStatus = videoPostText("unconfirmedHeld");
    const expectedButton = videoPostText("postAnotherVideo");

    await vi.waitFor(() => {
      const status = host.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent?.trim()).toBe(expectedStatus);
      const parkButton = [...host.querySelectorAll("button")].find(
        (el) => el.textContent?.trim() === expectedButton,
      );
      expect(parkButton).toBeTruthy();
      expect(
        [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Start over"),
      ).toBeUndefined();
      if (lang === "ar") {
        expect([status?.lang, status?.dir]).toEqual(["ar", "rtl"]);
        expect([parkButton?.lang, parkButton?.dir]).toEqual(["ar", "rtl"]);
      }
    });

    // First, verify quota failure stays in retained and surfaces the localized alert.
    h.env.faults.refuseWrites = true;
    const parkButton = [...host.querySelectorAll("button")].find(
      (el) => el.textContent?.trim() === expectedButton,
    )!;
    parkButton.click();

    const expectedQuotaAlert = videoPostText("cannotParkHeld");
    await vi.waitFor(() => {
      const alert = host.querySelector<HTMLElement>('[role="alert"]');
      expect(alert?.textContent?.trim()).toBe(expectedQuotaAlert);
      if (lang === "ar") expect([alert?.lang, alert?.dir]).toEqual(["ar", "rtl"]);
    });
    h.env.faults.refuseWrites = false;

    // Clicking Post another video once storage is available parks A and returns to the song picker.
    const retryParkButton = [...host.querySelectorAll("button")].find(
      (el) => el.textContent?.trim() === expectedButton,
    )!;
    retryParkButton.click();

    await vi.waitFor(() => {
      expect(host.textContent).not.toContain(expectedStatus);
      expect(host.querySelector("[data-song-choice-screen]")).toBeTruthy();
    });

    const state = await h.readState();
    expect(state.value).toBeNull();
    expect(state.held).toHaveLength(1);
    expect(state.held[0]!.status?.id).toBe(first.id);
  });
}

test("unanswered withdrawal resolving ready settles cleanly across controller, storage, and composer", async () => {
  // Part 1: controller + storage level when DELETE hit 404 and GET later resolves ready.
  const h1 = createHarness();
  const first = await h1.createUnanswered("clip-withdraw-ready", () => 404);
  const withdrawer = h1.makeController();
  await withdrawer.withdraw();
  withdrawer.dispose();
  expect(h1.writes).toContain(`DELETE /api/media/${first.id}?unless=held`);

  const heldWithdrawal = await h1.readState();
  expect(heldWithdrawal.value?.missing).toBe(true);
  expect(heldWithdrawal.value?.pending).toBe("withdraw");
  expect(mediaCanParkHeld(heldWithdrawal.value)).toBe(true);

  const readySeen: ReadyMedia[] = [];
  const controller = h1.makeController((receipt) => readySeen.push(receipt));
  const opened = (await controller.openNew())!;
  expect(opened.missing).toBe(true);
  expect(opened.pending).toBe("withdraw");

  const receipt = readyReceipt(opened, first.id, h1.expiresAt);
  h1.statuses.set(first.id, {
    id: first.id,
    state: "ready",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h1.expiresAt,
    ready: receipt,
  });

  h1.writes.length = 0;
  await controller.parkHeld();
  expect(h1.writes).toEqual([]);
  expect(controller.current).toBeNull();
  expect(readySeen).toEqual([receipt]);

  const settled = await h1.readState();
  expect(settled.value).toBeNull();
  expect(settled.held).toEqual([]);

  // A fresh recording begins and submits cleanly without stale withdrawal interference.
  await controller.begin({
    file: fileOf("clip-after-withdraw-ready"),
    rating: "general",
    song: first.song,
    startSample: 0,
    durationSamples: 288_000,
    publicConsent: true,
  });
  const submitted = await controller.submit();
  expect(submitted?.state).toBe("queued");
  expect(h1.uploadedBodies.get(submitted!.id)).toBe("clip-after-withdraw-ready");
  controller.dispose();

  // Part 2: full composer UI stays consistent across controller, storage, and composer
  // and posts the newly chosen video instead of stranding on the old withdrawing attempt.
  const h2 = createHarness();
  const second = await h2.createUnanswered("clip-ui-withdraw-ready", () => 404);
  const w2 = h2.makeController();
  await w2.withdraw();
  w2.dispose();
  expect(h2.writes).toContain(`DELETE /api/media/${second.id}?unless=held`);

  const storedBefore = (await h2.readState()).value!;
  expect(storedBefore.missing).toBe(true);
  expect(storedBefore.pending).toBe("withdraw");

  const uiReceipt = readyReceipt(storedBefore, second.id, h2.expiresAt);
  const onExit = vi.fn();
  const onMediaReady = vi.fn();
  const ui = mountComposer(h2, second.song, {
    onExit,
    onMediaReady,
    initialSong: { postId: SONG_POST, communityId: COMMUNITY },
  });

  const parkLabel = videoPostText("postAnotherVideo");
  await vi.waitFor(() => {
    expect(ui.flow.record()?.status?.id).toBe(second.id);
    expect(ui.flow.record()?.pending).toBe("withdraw");
    expect(ui.findButton(parkLabel)).toBeDefined();
  });

  // DELETE 404 left a real rejection. It must not mask a later storage error.
  expect(ui.flow.record()?.rejection).toBe("media_not_found");
  h2.env.faults.refuseWrites = true;
  await ui.press(parkLabel);
  await vi.waitFor(() => {
    expect(ui.host.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      videoPostText("cannotParkHeld"),
    );
  });
  expect((await h2.readState()).value?.status?.id).toBe(second.id);
  h2.env.faults.refuseWrites = false;

  // Host now answers ready before the author clicks Post another video.
  h2.statuses.set(second.id, {
    id: second.id,
    state: "ready",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h2.expiresAt,
    ready: uiReceipt,
  });

  h2.writes.length = 0;
  await ui.press(parkLabel);

  await vi.waitFor(() => {
    expect(ui.flow.record()).toBeNull();
    expect(ui.host.querySelector("[data-song-choice-screen]")).toBeTruthy();
  });
  expect(h2.writes).toEqual([]);
  expect(onMediaReady).toHaveBeenCalledWith(uiReceipt);

  const afterUiSettle = await h2.readState();
  expect(afterUiSettle.value).toBeNull();
  expect(afterUiSettle.held).toEqual([]);

  // Pick song, choose a brand-new recording, and publish it cleanly.
  await ui.press("Next");
  await vi.waitFor(() => expect(ui.host.textContent).toContain("Choose a video"));
  ui.flow.chooseFile(fileOf("clip-fresh-after-withdraw"));
  await ui.press("Post");

  await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
  expect(ui.host.textContent).not.toContain("The video attempt could not be completed safely");
  const afterNewPost = await h2.readState();
  expect(afterNewPost.value).not.toBeNull();
  expect(afterNewPost.value!.status?.id).not.toBe(second.id);
  expect(afterNewPost.value!.status?.state).toBe("queued");
  expect(h2.uploadedBodies.get(afterNewPost.value!.status!.id)).toBe(
    "clip-fresh-after-withdraw",
  );
  expect(afterNewPost.held).toEqual([]);
});

for (const lang of ["en", "ar"] as const) {
  for (const firstUpload of ["waitForStop", "lose"] as const) {
    test(`live ${firstUpload} keeps the chosen song until parking succeeds (${lang})`, async () => {
      history.replaceState(null, "", lang === "ar" ? "?lang=ar" : "/");
      const h = createHarness({ firstUpload });
      const ui = mountComposer(h, songFor());
      const chooseSong = async () => {
        const play = await vi.waitFor(() => {
          const button = ui.host.querySelector<HTMLButtonElement>('[aria-label="Play Fixture Song by artist"]');
          expect(button).toBeTruthy();
          return button!;
        });
        play.click();
        await ui.press("Next");
        await vi.waitFor(() =>
          expect(ui.host.querySelector("[data-song-choice-screen]")?.getAttribute("aria-label")).toBe("Start"));
        await ui.press("Next");
        await vi.waitFor(() => {
          expect(ui.flow.songSheetOpen()).toBe(false);
          expect(ui.flow.approvedSelection()?.songPostId).toBe(SONG_POST);
        });
      };
      await chooseSong();
      ui.flow.chooseFile(fileOf("live-take"));
      await ui.press("Post");
      await vi.waitFor(() => expect(h.writes.some(call => call.startsWith("PUT "))).toBe(true));
      if (firstUpload === "waitForStop") await ui.press("Stop");
      const label = lang === "ar" ? "نشر فيديو آخر" : "Post another video";
      await vi.waitFor(() => {
        expect(ui.findButton(label)?.disabled).toBe(false);
        if (firstUpload === "waitForStop") {
          expect(ui.host.textContent).toContain(videoPostText("stoppedTitle"));
          expect(ui.host.querySelector('[role="alert"]')).toBeNull();
        }
        expect(ui.host.textContent).toContain(lang === "ar"
          ? "تعذّر التأكيد. الفيديو محفوظ هنا."
          : "Couldn’t confirm it. Your video is saved here.");
        expect(ui.host.textContent).not.toContain("The video attempt could not be completed safely");
      });
      expect(ui.flow.selection()?.songPostId).toBe(SONG_POST);
      const id = ui.flow.record()!.status!.id;
      h.writes.length = 0;
      if (firstUpload === "lose") {
        let resume!: () => void;
        const waiting = new Promise<void>(resolve => { resume = resolve; });
        const status = h.client.status;
        const poll = vi.spyOn(h.client, "status").mockImplementationOnce(async (mediaId, account, signal) => {
          await waiting;
          return status(mediaId, account, signal);
        });
        ui.flow.send({ type: "TICK" });
        try {
          await vi.waitFor(() => {
            expect(poll).toHaveBeenCalled();
            expect(ui.findButton(label)?.disabled).toBe(true);
          });
        } finally {
          resume();
        }
        await vi.waitFor(() => expect(ui.findButton(label)?.disabled).toBe(false));
      }
      h.env.faults.refuseWrites = true;
      await ui.press(label);
      await vi.waitFor(() => {
        const alert = ui.host.querySelector<HTMLElement>('[role="alert"]');
        expect(alert?.textContent?.trim()).toBe(lang === "ar"
          ? "تعذّر حفظ هذا الفيديو جانبًا. لا يزال محفوظًا في هذا المتصفح."
          : "Couldn’t set this video aside. It’s still saved in this browser.");
        if (lang === "ar") expect([alert?.lang, alert?.dir]).toEqual(["ar", "rtl"]);
      });
      expect(ui.flow.selection()?.songPostId).toBe(SONG_POST);
      expect((await h.readState()).value?.status?.id).toBe(id);
      h.env.faults.refuseWrites = false;
      await ui.press(label);
      await vi.waitFor(() => {
        expect(ui.flow.record()).toBeNull();
        expect(ui.flow.selection()).toBeNull();
        expect(ui.flow.songActive()).toBe(false);
        expect(ui.flow.approvedSelection()).toBeUndefined();
        expect(ui.findButton("Next")?.disabled).toBe(true);
        expect(ui.host.querySelector('[role="alert"]')).toBeNull();
      });
      expect(h.writes).toEqual([]);
      await chooseSong();
      ui.flow.chooseFile(fileOf("next-take"));
      await ui.press("Post");
      await vi.waitFor(() => expect(ui.onExit).toHaveBeenCalledOnce());
      const saved = await h.readState();
      expect(h.uploadedBodies.get(saved.value!.status!.id)).toBe("next-take");
      expect(await saved.held[0]!.file.text()).toBe("live-take");
    });
  }
}

for (const lang of ["en", "ar"] as const) {
  test(`unsuccessful park shows visible localized alert on stopped unconfirmed screen (${lang})`, async () => {
    history.replaceState(null, "", lang === "ar" ? "?lang=ar" : "/");
    const h = createHarness({ firstUpload: "auth" });
    const first = await h.createUnanswered("clip-stopped", (id) => ({
      id,
      state: "uploading",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: h.expiresAt,
    }));
    const stopper = h.makeController();
    await stopper.openNew();
    await stopper.stop();
    stopper.dispose();

    const stoppedState = await h.readState();
    expect(stoppedState.value?.rejection).toBe("media_authentication_required");
    expect(stoppedState.value?.stopped).toBe(true);
    expect(stoppedState.value?.missing).toBe(true);
    expect(stoppedState.value?.pending).toBe("upload");

    const ui = mountComposer(h, first.song);
    const expectedTitle = videoPostText("stoppedTitle");
    const expectedStatus = videoPostText("unconfirmedHeld");
    const expectedButton = videoPostText("postAnotherVideo");
    const expectedAlert = videoPostText("cannotParkHeld");

    await vi.waitFor(() => {
      expect(ui.flow.statusPage()).toBe("stopped");
      expect(ui.host.textContent).toContain(expectedTitle);
      expect(ui.host.textContent).toContain(expectedStatus);
      expect(ui.findButton(expectedButton)).toBeDefined();
      expect(ui.host.querySelector('[role="alert"]')).toBeNull();
    });

    // QuotaExceededError leaves the stopped attempt intact and renders a visible alert.
    h.env.faults.refuseWrites = true;
    await ui.press(expectedButton);

    await vi.waitFor(() => {
      expect(ui.flow.statusPage()).toBe("stopped");
      expect(ui.flow.record()?.status?.id).toBe(first.id);
      const alert = ui.host.querySelector<HTMLElement>('[role="alert"]');
      expect(alert?.textContent?.trim()).toBe(expectedAlert);
      if (lang === "ar") expect([alert?.lang, alert?.dir]).toEqual(["ar", "rtl"]);
    });
    h.env.faults.refuseWrites = false;

    const afterQuotaFail = await h.readState();
    expect(afterQuotaFail.value?.status?.id).toBe(first.id);
    expect(afterQuotaFail.value?.stopped).toBe(true);
    expect(afterQuotaFail.held).toEqual([]);

    // Capacity exhaustion (MAX_HELD_MEDIA) also shows the visible alert on a stopped screen.
    const hCap = createHarness();
    for (let i = 0; i < MAX_HELD_MEDIA; i++) {
      await hCap.createUnanswered(`clip-cap-stopped-${i}`, (id) => ({
        id,
        state: "failed",
        purpose: "public-feed",
        canRetry: false,
        expiresAt: hCap.expiresAt,
        error: "media_public_consent_required",
      }));
      const filler = hCap.makeController();
      await filler.openNew();
      await filler.parkHeld();
      filler.dispose();
    }
    const cappedStopped = await hCap.createUnanswered("clip-stopped-cap", (id) => ({
      id,
      state: "uploading",
      purpose: "public-feed",
      canRetry: false,
      expiresAt: hCap.expiresAt,
    }));
    const capStopper = hCap.makeController();
    await capStopper.openNew();
    await capStopper.stop();
    capStopper.dispose();

    const uiCap = mountComposer(hCap, cappedStopped.song);
    await vi.waitFor(() => {
      expect(uiCap.flow.statusPage()).toBe("stopped");
      expect(uiCap.flow.record()?.status?.id).toBe(cappedStopped.id);
      expect(uiCap.findButton(expectedButton)).toBeDefined();
    });

    await uiCap.press(expectedButton);
    await vi.waitFor(() => {
      expect(uiCap.flow.statusPage()).toBe("stopped");
      expect(uiCap.flow.record()?.status?.id).toBe(cappedStopped.id);
      const alert = uiCap.host.querySelector<HTMLElement>('[role="alert"]');
      expect(alert?.textContent?.trim()).toBe(expectedAlert);
      if (lang === "ar") expect([alert?.lang, alert?.dir]).toEqual(["ar", "rtl"]);
    });

    const afterCapFail = await hCap.readState();
    expect(afterCapFail.value?.status?.id).toBe(cappedStopped.id);
    expect(afterCapFail.held).toHaveLength(MAX_HELD_MEDIA);

    // Only an explicit read can free a slot. Even withdrawn is not evidence.
    const check = videoPostText("checkHeld");
    const earlier = afterCapFail.held[1]!;
    const id = earlier.status!.id;
    const status = { id, purpose: "public-feed", canRetry: false, expiresAt: hCap.expiresAt } as const;
    hCap.writes.length = 0;
    hCap.reads.length = 0;
    hCap.statuses.set(id, { ...status, state: "withdrawn" });
    await uiCap.press(check);
    await vi.waitFor(() => expect(uiCap.host.textContent).toContain(videoPostText("noneConfirmed")));
    expect(hCap.reads).toContain(`GET /api/media/${id}`);
    expect((await hCap.readState()).held).toEqual(afterCapFail.held);
    const receipt = readyReceipt(earlier, id, hCap.expiresAt);
    hCap.statuses.set(id, { ...status, state: "ready", ready: { ...receipt, recordingSha256: "0".repeat(64) } });
    await uiCap.press(check);
    await vi.waitFor(() => expect(uiCap.host.textContent).toContain(videoPostText("tryAgain")));
    expect((await hCap.readState()).held).toEqual(afterCapFail.held);
    hCap.statuses.set(id, { ...status, state: "ready", ready: receipt });
    hCap.env.faults.refuseWrites = true;
    hCap.reads.length = 0;
    await uiCap.press(check);
    await vi.waitFor(() => {
      expect(hCap.reads).toContain(`GET /api/media/${id}`);
      expect(uiCap.findButton(check)?.disabled).toBe(false);
    });
    expect((await hCap.readState()).held).toEqual(afterCapFail.held);
    hCap.env.faults.refuseWrites = false;
    await uiCap.press(check);
    await vi.waitFor(() => expect(uiCap.host.textContent).toContain(videoPostText("heldConfirmed")));
    const rechecked = await hCap.readState();
    expect(rechecked.held).toEqual(afterCapFail.held.filter(entry => entry.status?.id !== id));
    expect(await rechecked.value!.file.text()).toBe("clip-stopped-cap");
    expect(uiCap.flow.record()?.status?.id).toBe(cappedStopped.id);
    expect(uiCap.host.querySelector('[role="alert"]')).toBeNull();

    await uiCap.press(expectedButton);
    await vi.waitFor(() => {
      expect(uiCap.flow.record()).toBeNull();
      expect(uiCap.host.querySelector("[data-song-choice-screen]")).toBeTruthy();
    });

    expect(hCap.writes).toEqual([]);
    const afterSuccess = await hCap.readState();
    expect(afterSuccess.value).toBeNull();
    expect(afterSuccess.held).toHaveLength(MAX_HELD_MEDIA);
    expect(afterSuccess.held.some((entry) => entry.status?.id === cappedStopped.id)).toBe(true);
  });
}

test("composer keeps chosen record consistent across controller, storage, and composer after parking", async () => {
  const h = createHarness();
  const first = await h.createUnanswered("clip-consistency-a", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));

  const onExit = vi.fn();
  const ui = mountComposer(h, first.song, {
    onExit,
    initialSong: { postId: SONG_POST, communityId: COMMUNITY },
  });

  const parkLabel = videoPostText("postAnotherVideo");
  await vi.waitFor(() => {
    expect(ui.flow.record()?.status?.id).toBe(first.id);
    expect(ui.findButton(parkLabel)).toBeDefined();
  });

  // Unsuccessful park keeps controller, storage, and composer pinned to A.
  h.env.faults.refuseWrites = true;
  await ui.press(parkLabel);
  await vi.waitFor(() => {
    expect(ui.host.querySelector<HTMLElement>('[role="alert"]')?.textContent?.trim()).toBe(
      videoPostText("cannotParkHeld"),
    );
  });
  h.env.faults.refuseWrites = false;
  expect(ui.flow.record()?.status?.id).toBe(first.id);
  expect((await h.readState()).value?.status?.id).toBe(first.id);
  expect((await h.readState()).held).toEqual([]);

  // Successful park aligns controller, storage, and composer to no active record + A in held.
  await ui.press(parkLabel);
  await vi.waitFor(() => {
    expect(ui.flow.record()).toBeNull();
    expect(ui.host.querySelector("[data-song-choice-screen]")).toBeTruthy();
  });
  const afterPark = await h.readState();
  expect(afterPark.value).toBeNull();
  expect(afterPark.held.map((entry) => entry.status?.id)).toEqual([first.id]);

  // Choosing A's exact bytes again blocks with sameRecordingHeld and zero writes.
  await ui.press("Next");
  await vi.waitFor(() => expect(ui.host.textContent).toContain("Choose a video"));
  ui.flow.chooseFile(fileOf("clip-consistency-a"));
  h.writes.length = 0;
  await ui.press("Post");
  await vi.waitFor(() => {
    expect(ui.host.textContent).toContain(videoPostText("sameRecordingHeld"));
  });
  expect(h.writes).toEqual([]);
  expect(ui.flow.record()).toBeNull();
  expect((await h.readState()).value).toBeNull();
  expect((await h.readState()).held.map((entry) => entry.status?.id)).toEqual([first.id]);

  // Dropping duplicate A and choosing unrelated B uploads B's exact bytes while keeping A held.
  ui.flow.dropFile();
  await vi.waitFor(() => expect(ui.host.textContent).toContain("Choose a video"));
  ui.flow.chooseFile(fileOf("clip-consistency-b"));
  await ui.press("Post");

  await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
  const finalState = await h.readState();
  expect(finalState.value).not.toBeNull();
  expect(finalState.value!.status?.id).not.toBe(first.id);
  expect(finalState.value!.status?.state).toBe("queued");
  expect(h.uploadedBodies.get(finalState.value!.status!.id)).toBe("clip-consistency-b");
  expect(finalState.held.map((entry) => entry.status?.id)).toEqual([first.id]);
  expect(await finalState.held[0]!.file.text()).toBe("clip-consistency-a");
});

test("WebKit byte-fallback preserves held files and enforces revision CAS on settleHeld", async () => {
  const webkit = createWebKitFallbackPlatform();
  const h = createHarness({ platform: webkit.platform() });

  const first = await h.createUnanswered("clip-wk-a", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));
  const p1 = h.makeController();
  await p1.openNew();
  await p1.parkHeld();
  p1.dispose();

  const second = await h.createUnanswered("clip-wk-b", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));
  const p2 = h.makeController();
  await p2.openNew();
  await p2.parkHeld();
  p2.dispose();

  // Also keep an active draft C alongside held [A, B].
  const activeDraft = await h.createUnanswered("clip-wk-c", (id) => ({
    id,
    state: "failed",
    purpose: "public-feed",
    canRetry: false,
    expiresAt: h.expiresAt,
    error: "media_public_consent_required",
  }));

  expect(webkit.filePutAttempts()).toBeGreaterThan(0);

  const before = await h.readState();
  expect(before.value?.status?.id).toBe(activeDraft.id);
  expect(await before.value!.file.text()).toBe("clip-wk-c");
  expect(before.held.map((entry) => entry.status?.id)).toEqual([first.id, second.id]);
  expect(await before.held[0]!.file.text()).toBe("clip-wk-a");
  expect(await before.held[1]!.file.text()).toBe("clip-wk-b");

  // Bypassing Web Locks: advancing revision between load() and settleHeld() must reject
  // with ReleaseChanged on the byte-fallback path instead of re-reading revision and clobbering.
  const stale = createBrowserMediaStorage({
    communityId: COMMUNITY,
    accountId: ACCOUNT,
    platform: webkit.bypassPlatform(),
  });
  await stale.exclusive(async () => {
    const loaded = (await stale.load())!;
    const loadedHeld = await stale.held!();
    expect(loadedHeld).toHaveLength(2);
    // Concurrent writer advances revision by settling B while stale holds the old revision.
    await h.storage.exclusive(async () => {
      await h.storage.load();
      await h.storage.settleHeld!(loadedHeld[1]!.intent.requestId);
    });
    // Stale writer attempting to settle A on byte-fallback must fail CAS with ReleaseChanged.
    await expect(stale.settleHeld!(loadedHeld[0]!.intent.requestId)).rejects.toBeInstanceOf(
      ReleaseChanged,
    );
    expect(loaded.status?.id).toBe(activeDraft.id);
  });

  // Concurrent settlement of B stayed intact and A + active draft C remain preserved.
  const afterConflict = await h.readState();
  expect(afterConflict.value?.status?.id).toBe(activeDraft.id);
  expect(await afterConflict.value!.file.text()).toBe("clip-wk-c");
  expect(afterConflict.held.map((entry) => entry.status?.id)).toEqual([first.id]);
  expect(await afterConflict.held[0]!.file.text()).toBe("clip-wk-a");

  // Normal settleHeld on the byte-fallback path removes A while preserving active draft C.
  await h.storage.exclusive(async () => {
    await h.storage.load();
    const [remainingA] = await h.storage.held!();
    await h.storage.settleHeld!(remainingA!.intent.requestId);
  });
  const afterSettle = await h.readState();
  expect(afterSettle.value?.status?.id).toBe(activeDraft.id);
  expect(await afterSettle.value!.file.text()).toBe("clip-wk-c");
  expect(afterSettle.held).toEqual([]);
});
