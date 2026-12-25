// First-day song readiness behaviors:
// 1. Karaoke and Study wait calmly while a just-posted song is still preparing,
//    and go on by themselves with no error page (English and Arabic).
// 2. A song with fewer than four Study lyric lines does not offer Study.
// 3. The song picker speaks of no links; with no songs yet it says so in one
//    short sentence (English and Arabic).
// 4. "Use this song" on a song just posted waits calmly while catalog_confirm
//    finishes instead of failing (English and Arabic).
//
// Ways these can fail:
// - Karaoke or Study renders an error heading, alert role, or Try again button
//   on catalog_pending or karaoke_timing_unavailable, or fails to recheck and
//   open automatically, or keeps polling after unmount.
// - Study treats insufficient_study_lines as preparing and spins forever.
// - Song detail or Your songs still shows Study when practice.study is false,
//   or hides Study on a freshly posted song with >= 4 lines.
// - Song picker placeholder, empty state, or pasted URL mentions links or calls
//   onLink, or stays in English under ?lang=ar.
// - createCommunityVideoPorts lets catalog_pending escape as an unknown failure
//   or capability_unavailable instead of measuring, or SongExcerptComposer shows
//   an alert instead of calm waiting text and automatic continuation.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type {
  CommunityFeed,
  CommunitySessionView,
  PublicSongView,
} from "../src/api-contract.ts";
import type { StudyLesson, StudySong } from "../../../packages/study/lesson.ts";
import type { KaraokeCaptureState } from "../../../packages/karaoke/capture-controller.ts";
import { KaraokePage } from "../src/karaoke/page.tsx";
import type { OperatorKaraokePort } from "../src/karaoke/operator-karaoke-adapter.ts";
import { LearningServiceError } from "../src/karaoke/operator-learning-http.ts";
import type { KaraokePlaybackGraph } from "../src/karaoke/playback-graph.ts";
import type {
  UseKaraokeCaptureOptions,
  UseKaraokeCaptureResult,
} from "../src/karaoke/use-karaoke-capture.ts";
import { StudyPage } from "../src/study/page.tsx";
import { SONG_PREPARE_WAIT_MS } from "../src/live/song-prepare-wait.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import { songLibrary } from "../src/shell/decentralized-adapter.ts";
import { SongPicker } from "../src/media/reference/src/features/posts/post-composer/song-picker.tsx";
import { SongExcerptComposer } from "../src/media/reference/src/features/posts/post-composer/song-excerpt-composer.tsx";
import { createMemoryExcerptDraftStore } from "../src/media/reference/src/features/posts/post-composer/song-excerpt-draft.ts";
import { createCommunityVideoPorts } from "../src/media/community-video-ports.ts";
import {
  captureCommunityOwner,
  type CommunityHostContext,
} from "../src/media/community-contracts.ts";
import { communityHttp } from "../src/media/community-http.ts";
import { mediaClient } from "../src/media/client.ts";

const COMMUNITY = `0x${"2".repeat(64)}`;
const POSTS = `0x${"1".repeat(40)}`;
const POST_ID = `0x${"3".repeat(64)}`;
const SHORT_POST_ID = `0x${"4".repeat(64)}`;
const AUTHOR = `0x${"8".repeat(64)}`;
const ACCOUNT = `0x${"7".repeat(40)}`;
const TX_HASH = `0x${"9".repeat(64)}`;
const AUDIO_SHA = `0x${"a".repeat(64)}`;
const CSRF = "fixture-csrf";

const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).reverse().forEach((stop) => stop());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  flush();
};

function idleCapture(
  options: UseKaraokeCaptureOptions,
): UseKaraokeCaptureResult {
  const [state] = createSignal<KaraokeCaptureState>({
    status: "idle",
    phase: "idle",
    micError: null,
    error: null,
  });
  return {
    playbackGraph: {} as KaraokePlaybackGraph,
    playbackInterrupted: () => false,
    state,
    readyFor: (id) => options.enabled && id === options.ticketId,
    controls: {
      start: async () => {},
      abort: () => {},
      stop: () => {},
      reconnect: () => true,
      send: () => false,
      attachPlaybackElement() {},
      resumePlayback: async () => false,
      noteTime() {},
      notePlay() {},
      notePause() {},
      noteSeek() {},
      noteFinish() {},
    },
  };
}

function studySongFixture(): StudySong {
  return {
    chainId: 6343,
    postsContract: POSTS,
    communityId: COMMUNITY,
    postId: POST_ID,
    lyricRevision: 1,
  };
}

function activeLessonFixture(): StudyLesson {
  const song = studySongFixture();
  return {
    schema: "pirate.study.lesson/1",
    kind: "say-it-back",
    lessonId: "22222222-2222-4222-8222-222222222222",
    song,
    startedAt: 100,
    expiresAt: Number.MAX_SAFE_INTEGER,
    completedAt: null,
    status: "active",
    completionReason: null,
    current: {
      line: {
        ...song,
        lineId: `0x${"5".repeat(64)}`,
        lineVersion: 1,
        text: "Hold me close by the pier",
        language: "en",
        manifestDigest: `0x${"6".repeat(64)}`,
      },
      presentationNumber: 1,
      takeNumber: 1,
      attempt: null,
    },
    lastAttempt: null,
    progress: {
      total: 4,
      resolved: 0,
      mastered: 0,
      presentations: 0,
      presentationCap: 12,
      firstPassGraded: 0,
      firstPassCorrect: 0,
    },
    qualification: "not_evaluated",
  };
}

test("Karaoke waits calmly through catalog_pending and karaoke_timing_unavailable, then opens by itself", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let reads = 0;
  const song = vi.fn(async () => {
    reads++;
    if (reads === 1)
      throw new LearningServiceError(503, "catalog_pending", "That didn’t work. Try again.");
    if (reads === 2)
      throw new LearningServiceError(404, "karaoke_timing_unavailable", "That didn’t work. Try again.");
    return {
      lines: [
        {
          lineId: "line-1",
          ordinal: 0,
          text: "Meet me by the old harbor",
          startMs: 1000,
          endMs: 4000,
          words: [],
        },
      ],
      segments: [],
    };
  });
  const port: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song,
    attempt: vi.fn(async () => ({ state: "none" as const })),
    ticket: vi.fn(async () => {
      throw new Error("unused");
    }),
    request: async () => {
      throw new Error("unused");
    },
    dispose: vi.fn(),
  };

  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <KaraokePage
          postId={POST_ID}
          title="Harbor Lights"
          account={ACCOUNT}
          csrf={CSRF}
          serviceMode="internal"
          signInPermission
          port={port}
          createCapture={idleCapture}
          onExit={() => {}}
        />
      ),
      host,
    ),
  );

  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  expect(host.textContent).toContain("This page goes on by itself.");
  expect(host.querySelector('[data-status-glyph="waiting"]')).not.toBeNull();
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Couldn’t load Karaoke");
  expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain("Try again");
  expect(song).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(SONG_PREPARE_WAIT_MS);
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(2);
  expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  await vi.advanceTimersByTimeAsync(SONG_PREPARE_WAIT_MS);
  await flushMicrotasks();
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Meet me by the old harbor");
  });
  expect(host.textContent).not.toContain("Getting Karaoke ready");
});

test("Karaoke preparing state renders Arabic RTL and stops polling on exit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  history.replaceState(null, "", "/?lang=ar");
  const song = vi.fn(async () => {
    throw new LearningServiceError(404, "karaoke_timing_unavailable", "That didn’t work. Try again.");
  });
  const port: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song,
    attempt: vi.fn(async () => ({ state: "none" as const })),
    ticket: vi.fn(async () => {
      throw new Error("unused");
    }),
    request: async () => {
      throw new Error("unused");
    },
    dispose: vi.fn(),
  };

  const host = document.body.appendChild(document.createElement("div"));
  const stop = render(
    () => (
      <KaraokePage
        postId={POST_ID}
        title="Harbor Lights"
        account={ACCOUNT}
        csrf={CSRF}
        serviceMode="internal"
        signInPermission
        port={port}
        createCapture={idleCapture}
        onExit={() => {}}
      />
    ),
    host,
  );
  disposers.push(stop);

  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("جارٍ تجهيز الكاريوكي");
  });
  const status = host.querySelector<HTMLElement>('[role="status"]');
  expect([status?.lang, status?.dir]).toEqual(["ar", "rtl"]);
  expect(host.textContent).toContain("ستتابع هذه الصفحة من تلقاء نفسها.");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  stop();
  disposers.pop();
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_WAIT_MS * 2);
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(1);
});

test("Study waits calmly on catalog_pending and opens automatically once ready", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let songCalls = 0;
  let pending = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === "/api/session")
      return Response.json({
        authenticated: true,
        mossAddress: ACCOUNT,
        authorId: AUTHOR,
        csrf: CSRF,
      });
    if (path === "/api/study/song") {
      songCalls++;
      if (pending)
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      return Response.json(studySongFixture());
    }
    if (path === "/api/study/lessons")
      return Response.json(activeLessonFixture());
    throw new Error(`unexpected fetch ${path}`);
  });

  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <StudyPage
          account={ACCOUNT}
          postId={POST_ID}
          title="Harbor Lights"
          csrf={CSRF}
          studyRuntime="private-v5"
          onExit={() => {}}
        />
      ),
      host,
    ),
  );

  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");
  });
  expect(host.textContent).toContain("This page goes on by itself.");
  expect(host.querySelector('[data-status-glyph="waiting"]')).not.toBeNull();
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Couldn’t load this lesson");
  const buttons = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
  expect(buttons).not.toContain("Try again");
  expect(buttons).not.toContain("Go Home");
  expect(songCalls).toBe(1);

  pending = false;
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_WAIT_MS);
  await flushMicrotasks();
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Hold me close by the pier");
  });
  expect(host.textContent).not.toContain("Getting Study ready");
});

test("Study preparing state renders Arabic RTL, and insufficient_study_lines does not wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  history.replaceState(null, "", "/?lang=ar");
  let code = "catalog_pending";
  let status = 503;
  let calls = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === "/api/study/song") {
      calls++;
      return Response.json({ error: code }, { status });
    }
    throw new Error(`unexpected fetch ${path}`);
  });

  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <StudyPage
          account={ACCOUNT}
          postId={POST_ID}
          title="Harbor Lights"
          csrf={CSRF}
          studyRuntime="private-v5"
          onExit={() => {}}
        />
      ),
      host,
    ),
  );

  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("جارٍ تجهيز Study");
  });
  const live = host.querySelector<HTMLElement>('[role="status"]');
  expect([live?.lang, live?.dir]).toEqual(["ar", "rtl"]);
  expect(host.textContent).toContain("ستتابع هذه الصفحة من تلقاء نفسها.");

  code = "insufficient_study_lines";
  status = 409;
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_WAIT_MS);
  await flushMicrotasks();
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Couldn’t load this lesson");
  });
  expect(calls).toBe(2);
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_WAIT_MS * 2);
  await flushMicrotasks();
  expect(calls).toBe(2);
});

test("a song with fewer than four lyric lines does not offer Study on its page or in Your songs", () => {
  const shortSong: PublicSongView = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: SHORT_POST_ID,
      authorId: AUTHOR,
      title: "Instrumental Drift",
      language: "en",
      rating: "general",
      publishedAt: 1_700_000_000,
    },
    audioUrl: `/api/public/posts/${SHORT_POST_ID}/audio`,
    postUrl: `/#song-${SHORT_POST_ID}`,
    transactionHash: TX_HASH,
    practice: { chainId: 6343, postsContract: POSTS, study: false },
  };
  const waitingFourLineSong: PublicSongView = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: POST_ID,
      authorId: AUTHOR,
      title: "Harbor Lights",
      language: "en",
      rating: "general",
      publishedAt: 1_700_000_001,
    },
    audioUrl: `/api/public/posts/${POST_ID}/audio`,
    postUrl: `/#song-${POST_ID}`,
    transactionHash: TX_HASH,
    practice: { chainId: 6343, postsContract: POSTS },
  };
  const feed: CommunityFeed = {
    schema: "pirate.community-feed/1",
    communityId: COMMUNITY,
    posts: [shortSong, waitingFourLineSong],
  };

  const library = songLibrary({
    feed,
    communityId: COMMUNITY,
    currentUrl: new URL("https://community.example/#/songs"),
    study: true,
    karaoke: () => true,
  });
  const shortRow = library.remaining.find((item) => item.id === SHORT_POST_ID)!;
  const freshRow = library.remaining.find((item) => item.id === POST_ID)!;
  expect(shortRow.studyPath).toBeUndefined();
  expect(shortRow.activities).toEqual(["karaoke"]);
  expect(freshRow.studyPath).toContain(`?study=${POST_ID}`);
  expect(freshRow.activities).toEqual(["study", "karaoke"]);

  for (const [id, expectsStudy] of [
    [SHORT_POST_ID, false],
    [POST_ID, true],
  ] as const) {
    const host = document.body.appendChild(document.createElement("div"));
    const stop = render(
      () => (
        <CommunityPages
          view="song"
          hash={`#song-${id}`}
          name="Harbor Collective"
          communityId={COMMUNITY}
          feed={feed}
          settling={false}
          busy={false}
          error={false}
          study
          karaoke
          publisher={false}
          canSignIn
          rewards={false}
          offers={null}
          session={{ authorId: AUTHOR } as CommunitySessionView}
          context={() => {
            throw new Error("unused");
          }}
          onSignIn={vi.fn()}
          onSignOut={vi.fn()}
          onRefresh={vi.fn()}
          onNavigate={vi.fn()}
          onLearningLink={vi.fn()}
        />
      ),
      host,
    );
    disposers.push(stop);
    const links = [...host.querySelectorAll("a")].map((a) => a.textContent?.trim());
    expect(links.includes("Study")).toBe(expectsStudy);
    expect(links).toContain("Karaoke");
  }
});

test("song picker never speaks of links and states empty songs in one short sentence, English and Arabic", async () => {
  for (const [query, placeholder, emptySentence, dir] of [
    ["/", "Search songs", "No songs yet.", null],
    ["/?lang=ar", "ابحث عن أغنية", "لا توجد أغانٍ بعد.", "rtl"],
  ] as const) {
    history.replaceState(null, "", query);
    const onLink = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const stop = render(
      () => (
        <SongPicker
          communityId={COMMUNITY}
          personaId="member"
          source={async () => ({ songs: [], nextCursor: null })}
          onPick={() => {}}
          onLink={onLink}
        />
      ),
      host,
    );
    disposers.push(stop);

    await vi.waitFor(() => {
      const status = host.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent?.trim()).toBe(emptySentence);
    });
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input.getAttribute("aria-label")).toBe(placeholder);
    expect(input.placeholder).toBe(placeholder);
    expect(host.textContent?.toLowerCase()).not.toContain("link");
    if (dir === "rtl") {
      const status = host.querySelector<HTMLElement>('[role="status"]')!;
      expect([status.lang, status.dir]).toEqual(["ar", "rtl"]);
      expect([input.lang, input.dir]).toEqual(["ar", "rtl"]);
    }

    input.value = "https://example.com/posts/harbor-lights";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(host.textContent).not.toContain("Use the song at this link");
    expect(host.textContent?.toLowerCase()).not.toContain("link");
    expect(onLink).not.toHaveBeenCalled();

    stop();
    disposers.pop();
    host.remove();
  }

  // Paginated empty match also speaks of no links.
  history.replaceState(null, "", "/");
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongPicker
          communityId={COMMUNITY}
          personaId="member"
          source={async () => ({
            songs: [{ postId: POST_ID, title: "Harbor Lights", artist: "tide", artworkSrc: null }],
            nextCursor: "2",
          })}
          onPick={() => {}}
        />
      ),
      host,
    ),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("Harbor Lights"));
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = "no-such-title";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe("No songs match yet."));
  expect(host.textContent?.toLowerCase()).not.toContain("link");
});

test("Use this song on a song still in catalog_confirm waits calmly and becomes ready automatically", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let pending = true;
  let preflightPending = false;
  const samples = 20 * 48_000;
  const feed: CommunityFeed = {
    schema: "pirate.community-feed/1",
    communityId: COMMUNITY,
    posts: [
      {
        manifest: {
          schema: "pirate.community-post/4",
          postId: POST_ID,
          authorId: AUTHOR,
          title: "Harbor Lights",
          language: "en",
          rating: "general",
        },
        audioUrl: `/api/public/posts/${POST_ID}/audio`,
        postUrl: `/#song-${POST_ID}`,
        transactionHash: TX_HASH,
      },
    ],
  };
  const context = (): CommunityHostContext => ({
    community: { id: COMMUNITY, name: "Harbor Collective", origin: location.origin },
    language: "en",
    session: {
      authenticated: true,
      authorId: AUTHOR,
      mossAddress: ACCOUNT,
      csrf: CSRF,
    } as CommunityHostContext["session"],
    owner: {
      accountId: "11111111-1111-4111-8111-111111111111",
      authorId: AUTHOR,
      communityId: COMMUNITY,
      generation: "g",
    },
    capabilities: {} as CommunityHostContext["capabilities"],
    feed,
  });
  const owner = captureCommunityOwner(context);
  disposers.push(() => owner.dispose());

  const transport: typeof fetch = async (input) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === `/api/public/posts/${POST_ID}/proof`) {
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: TX_HASH,
        post: {
          communityId: COMMUNITY,
          postId: POST_ID,
          authorId: AUTHOR,
          revision: 1,
          media: [{ role: "audio", sha256: AUDIO_SHA, byteLength: 320_044 }],
        },
      });
    }
    if (path === `/api/media/songs/${POST_ID}`) {
      if (pending)
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      return Response.json({
        version: "pirate.community-video-song-facts/1",
        communityId: COMMUNITY,
        postId: POST_ID,
        postRevision: 1,
        songKey: "song-key",
        songRevision: 1,
        audioRevision: 1,
        audioSha256: AUDIO_SHA.slice(2),
        durationSamples: samples,
        title: "Harbor Lights",
        audioUrl: `/api/public/posts/${POST_ID}/audio`,
      });
    }
    if (path === "/api/media/capability") {
      return Response.json({
        publicPosting: { allowed: true, reason: "" },
        privateReview: { allowed: true, reason: "" },
      });
    }
    if (path === `/api/media/songs/${POST_ID}/preflight`) {
      if (preflightPending)
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      return Response.json({
        state: "ready",
        song_post_id: POST_ID,
        audio_revision: 1,
        canonical_duration_samples: samples,
        interval_policy: {
          min_clip_duration_samples: 3 * 48_000,
          max_clip_duration_samples: 15 * 48_000,
          policy_revision: 1,
          sample_rate_hz: 48_000,
        },
        interval: { accepted: true },
      });
    }
    throw new Error(`unexpected request ${path}`);
  };

  const { ports } = createCommunityVideoPorts({
    owner,
    http: communityHttp(owner, transport),
    media: mediaClient(() => CSRF, transport),
    storage: {
      exclusive: (work) => work(),
      load: async () => null,
      save: async () => {},
      remove: async () => {},
    },
    transport,
  });

  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongExcerptComposer
          communityId={COMMUNITY}
          personaId="member"
          initialSong={{ postId: POST_ID, communityId: COMMUNITY }}
          read={ports.songReader}
          songs={ports.songPicker}
          preflight={ports.songPreflight}
          store={createMemoryExcerptDraftStore()}
        />
      ),
      host,
    ),
  );

  await vi.waitFor(() => expect(host.querySelector("audio")).not.toBeNull());
  const audio = host.querySelector("audio")!;
  Object.defineProperty(audio, "duration", { configurable: true, value: 20 });
  audio.dispatchEvent(new Event("loadedmetadata"));

  await vi.advanceTimersByTimeAsync(400);
  await flushMicrotasks();

  await vi.waitFor(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  });
  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe("Getting this song ready");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Couldn’t use this part of the song.");
  expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain("Try again");

  pending = false;
  await vi.advanceTimersByTimeAsync(3_100);
  await flushMicrotasks();

  await vi.waitFor(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("ready");
  });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Getting this song ready");

  // Also verify catalog_pending on /preflight itself yields measuring rather than capability_unavailable.
  preflightPending = true;
  const answer = await ports.songPreflight({
    path: { communityId: COMMUNITY },
    body: { song_post_id: POST_ID },
  });
  expect(answer).toEqual({
    state: "measuring",
    song_post_id: POST_ID,
    retry_after_ms: 3_000,
  });
});

test("Use this song preparing message renders Arabic RTL under ?lang=ar", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  history.replaceState(null, "", "/?lang=ar");
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongExcerptComposer
          communityId={COMMUNITY}
          personaId="member"
          initialSong={{ postId: POST_ID, communityId: COMMUNITY }}
          read={async () => ({
            postId: POST_ID,
            title: "Harbor Lights",
            audioUrl: "blob:song",
          })}
          songs={async () => ({ songs: [], nextCursor: null })}
          preflight={async () => ({
            state: "measuring",
            song_post_id: POST_ID,
            retry_after_ms: 3_000,
          })}
          store={createMemoryExcerptDraftStore()}
        />
      ),
      host,
    ),
  );

  await vi.waitFor(() => expect(host.querySelector("audio")).not.toBeNull());
  const audio = host.querySelector("audio")!;
  Object.defineProperty(audio, "duration", { configurable: true, value: 20 });
  audio.dispatchEvent(new Event("loadedmetadata"));

  await vi.advanceTimersByTimeAsync(400);
  await flushMicrotasks();

  await vi.waitFor(() => {
    const status = host.querySelector<HTMLElement>('[role="status"]');
    expect(status?.textContent?.trim()).toBe("جارٍ تجهيز هذه الأغنية");
    expect([status?.lang, status?.dir]).toEqual(["ar", "rtl"]);
  });
});
