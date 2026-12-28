import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { canvasStream, captureDouble, recordedDevice, storyGuide } from "../../test/media-reference/story-doubles.ts";
import { toneWavUrl } from "../../test/media-reference/story-fixtures-media.ts";
import { VIDEO_CONSENT, type MediaIntent, type MediaStatus } from "../../../../packages/community-media/contracts.ts";
import type { PostingStep } from "../api-contract.ts";
import { mediaClient, type MediaClient } from "./client.ts";
import { CommunityPostComposer } from "./community-post-composer.tsx";
import { digestBytes, MEDIA_ATTEMPT_VERSION, type MediaAttempt } from "./media-attempt.ts";
import type { VideoComposerPorts } from "./video-flow.ts";

/**
 * The video post of Paper Flows/Posts/Video: the composer the app mounts, with
 * a generated tone for the song and a drawn picture for the camera. No camera,
 * microphone or server is used and nothing is posted, so these show layout and
 * words, not how a device records.
 */

const COMMUNITY = "0x" + "2".repeat(64);
const SONG_MS = 214_000;
const SONGS = [
  ["Midnight Waves", "tide.pirate"],
  ["Harbor Lights", "tidewater.pirate"],
  ["Low Tide", "saltline.pirate"],
  ["Paper Boats", "tide.pirate"],
  ["North Pier", "gull.pirate"],
].map(([title, artist], index) => ({
  postId: "0x" + String(index + 3).repeat(64),
  title: title!,
  artist: artist!,
  artworkSrc: null,
}));

function ports(): VideoComposerPorts {
  return {
    storage: {
      exclusive: (work) => work(),
      load: async () => null,
      save: async () => {},
      remove: async () => {},
    },
    songPicker: async () => ({ nextCursor: null, songs: SONGS }),
    songReader: async (request) => {
      const postId = request.kind === "post" ? request.postId : SONGS[0]!.postId;
      return {
        postId,
        title: SONGS.find((song) => song.postId === postId)?.title ?? SONGS[0]!.title,
        artist: SONGS.find((song) => song.postId === postId)?.artist ?? SONGS[0]!.artist,
        audioUrl: toneWavUrl(SONG_MS),
        readBytes: async () => songFile(),
      };
    },
    songPreflight: async (request) => ({
      state: "ready",
      song_post_id: request.body.song_post_id,
      audio_revision: 1,
      canonical_duration_samples: SONG_MS * 48,
      interval_policy: {
        policy_revision: 1,
        sample_rate_hz: 48_000,
        min_clip_duration_samples: 3 * 48_000,
        max_clip_duration_samples: 15 * 48_000,
      },
      interval: request.body.interval ? { accepted: true } : null,
    }),
    prepareGuideSource: async () => ({
      url: toneWavUrl(SONG_MS),
      blob: new Blob(),
      release: () => {},
    }),
    resolveSong: async () => {
      throw new Error("Stories post nothing.");
    },
    device: {
      createGuideAudio: () => storyGuide(),
      openPreview: async () => canvasStream(),
      startCapture: captureDouble(),
      inspectFile: async (file) => file,
      measureDuration: async () => 12_000,
    },
  };
}

/** A song that swells and falls, so its shape can be seen. */
let swellingSong: Blob | undefined;
function songFile(): Blob {
  if (swellingSong) return swellingSong;
  const rate = 8_000;
  const samples = new Int16Array((SONG_MS / 1_000) * rate);
  for (let at = 0; at < samples.length; at += 1) {
    const seconds = at / rate;
    const beat = 0.35 + 0.65 * Math.abs(Math.sin(seconds * 1.9) * Math.sin(seconds * 0.53 + 1));
    samples[at] = Math.sin(seconds * 2 * Math.PI * 220) * beat * 24_000;
  }
  const head = new DataView(new ArrayBuffer(44));
  const text = (at: number, value: string) =>
    [...value].forEach((letter, index) => head.setUint8(at + index, letter.charCodeAt(0)));
  text(0, "RIFF");
  head.setUint32(4, 36 + samples.byteLength, true);
  text(8, "WAVEfmt ");
  head.setUint32(16, 16, true);
  head.setUint16(20, 1, true);
  head.setUint16(22, 1, true);
  head.setUint32(24, rate, true);
  head.setUint32(28, rate * 2, true);
  head.setUint16(32, 2, true);
  head.setUint16(34, 16, true);
  text(36, "data");
  head.setUint32(40, samples.byteLength, true);
  swellingSong = new Blob([head, samples], { type: "audio/wav" });
  return swellingSong;
}

/** The composer asks the browser once whether this is a phone. */
const device = (phone: boolean) => () => {
  const real = window.matchMedia;
  window.matchMedia = (query) =>
    query.includes("pointer: coarse")
      ? ({ ...real.call(window, query), media: query, matches: phone } as MediaQueryList)
      : real.call(window, query);
  return () => {
    window.matchMedia = real;
  };
};

const ACCOUNT = "22222222-2222-4222-8222-222222222222";

/** A take the server already has, waiting because posting is paused. */
const PAUSED: MediaStatus = {
  id: "33333333-3333-4333-8333-333333333333",
  state: "processing",
  purpose: "public-feed",
  error: "publication_permission_ended",
  canRetry: false,
  expiresAt: 4_102_444_800_000,
};

/** A take whose bytes the server is still waiting for. */
const UPLOADING: MediaStatus = {
  id: PAUSED.id,
  state: "uploading",
  purpose: "public-feed",
  canRetry: false,
  expiresAt: PAUSED.expiresAt,
};

async function savedTake(): Promise<MediaAttempt> {
  const bytes = new Uint8Array(8);
  const intent: MediaIntent = {
    requestId: "44444444-4444-4444-8444-444444444444",
    songKey: "midnight-waves",
    songRevision: 1,
    recordingSha256: await digestBytes(bytes),
    bytes: bytes.length,
    startSample: 0,
    durationSamples: 12 * 48_000,
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: VIDEO_CONSENT,
  };
  return {
    version: MEDIA_ATTEMPT_VERSION,
    accountId: ACCOUNT,
    communityId: COMMUNITY,
    file: new File([bytes], "take.mp4", { type: "video/mp4" }),
    rating: "general",
    song: {
      communityId: COMMUNITY,
      songKey: intent.songKey,
      songRevision: intent.songRevision,
      audioSha256: "a".repeat(64),
      durationSamples: SONG_MS * 48,
      title: SONGS[0]!.title,
    },
    intent,
    intentDigest: await digestBytes(new TextEncoder().encode(JSON.stringify(intent))),
    status: PAUSED,
    pending: null,
  };
}

function VideoPost(props: { song?: boolean; ports?: VideoComposerPorts; client?: MediaClient; onOpenChange?: (open: boolean) => void }) {
  return (
    <main class="mx-auto min-h-screen max-w-2xl bg-background px-4 text-foreground">
      <CommunityPostComposer
        open
        onOpenChange={props.onOpenChange ?? fn()}
        community={{ id: COMMUNITY, name: "Harbor Collective" }}
        accountId={ACCOUNT}
        client={
          props.client ??
          mediaClient(
            () => "story",
            async () => {
              throw new Error("Stories send nothing.");
            },
          )
        }
        video={props.ports ?? ports()}
        initialMode="video"
        initialVideo={props.song ? { song: { postId: SONGS[0]!.postId, communityId: COMMUNITY } } : undefined}
      />
    </main>
  );
}

const phone = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
  beforeEach: device(true),
};

const meta = {
  title: "Community/Flows/Video post",
  tags: ["flow"],
  parameters: { layout: "fullscreen" },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const button = (root: HTMLElement, name: string) =>
  waitFor(
    () => {
      const found = within(root).getByRole("button", { name });
      expect(found).toBeEnabled();
      return found;
    },
    { timeout: 5_000 },
  );

const title = (root: HTMLElement) =>
  root.querySelector("[data-song-choice-screen]")?.getAttribute("aria-label");

export const ChooseSong: Story = {
  ...phone,
  render: () => <VideoPost />,
  play: async ({ canvasElement }) => {
    // The songs load behind the hidden screen while a saved video is looked for.
    await waitFor(() =>
      expect(canvasElement.querySelector("[data-song-choice-screen]")).not.toHaveAttribute("aria-hidden"),
    );
    await expect(await within(canvasElement).findByText("North Pier")).toBeInTheDocument();
    await expect(title(canvasElement)).toBe("Song");
    const page = within(canvasElement);
    await expect(page.queryByRole("button", { name: "Next" })).toBeNull();
    await userEvent.click(await button(canvasElement, "Play Midnight Waves by tide.pirate"));
    await button(canvasElement, "Next");
    await expect(canvasElement.querySelectorAll("[data-song-picked]")).toHaveLength(1);
    await button(canvasElement, "Close");
    await expect(page.queryByRole("button", { name: "Back" })).toBeNull();
  },
};

/** Back from Start keeps the song ticked; only Next takes another. */
export const AnotherSong: Story = {
  name: "Back to another song",
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await button(canvasElement, "Next");
    await expect(page.getByText("tide.pirate")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Change" })).toBeNull();
    await userEvent.click(await button(canvasElement, "Back"));
    await waitFor(() => expect(title(canvasElement)).toBe("Song"));
    const row = await page.findByRole("button", { name: "Play Midnight Waves by tide.pirate" });
    await expect(row).toHaveAttribute("aria-current", "true");
    await userEvent.click(await button(canvasElement, "Next"));
    await waitFor(() => expect(title(canvasElement)).toBe("Start"));
    await userEvent.click(await button(canvasElement, "Back"));
    await userEvent.click(await page.findByRole("button", { name: "Play Harbor Lights by tidewater.pirate" }));
    await userEvent.click(await button(canvasElement, "Next"));
    await waitFor(() => expect(title(canvasElement)).toBe("Start"));
    await expect(await page.findByText("Harbor Lights")).toBeVisible();
    await expect(page.getByText("tidewater.pirate")).toBeVisible();
    await button(canvasElement, "Next");
  },
};

export const ChooseStart: Story = {
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await button(canvasElement, "Next");
    await expect(title(canvasElement)).toBe("Start");
    const track = within(canvasElement).getByRole("slider", { name: "Where the song starts" });
    // The browser's own decoder draws the song; without one the track is flat.
    await waitFor(
      () => expect(track.dataset.songTrack).toBe(typeof OfflineAudioContext === "undefined" ? "flat" : "drawn"),
      { timeout: 10_000 },
    );
    track.focus();
    await userEvent.keyboard("{PageUp}{PageUp}{ArrowRight}");
    await waitFor(() => expect(within(canvasElement).getByText("0:31 – 0:46")).toBeInTheDocument());
    track.blur();
  },
};

export const Camera: Story = {
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Next"));
    await button(canvasElement, "Start recording");
    await expect(within(canvasElement).getByRole("timer")).toHaveTextContent("0:15");
    await button(canvasElement, "Flip");
  },
};

export const Recording: Story = {
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Next"));
    await userEvent.click(await button(canvasElement, "Start recording"));
    await button(canvasElement, "Stop recording");
    await waitFor(() => expect(within(canvasElement).getByRole("timer")).toHaveTextContent("0:13"), {
      timeout: 5_000,
    });
    for (const name of ["Upload", "Flip", "Close video capture"])
      await expect(within(canvasElement).queryByRole("button", { name })).toBeNull();
  },
};

export const KeepThenDiscard: Story = {
  ...phone,
  render: () => <VideoPost song ports={{ ...ports(), device: recordedDevice() }} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const arabic = new URLSearchParams(location.search).get("lang") === "ar";
    const name = arabic ? "تجاهل هذا الفيديو؟" : "Discard this video?";
    const click = async (label: string) => userEvent.click(await button(canvasElement, label));
    const back = async (choice: string) => {
      await click("Back to capture");
      const dialog = await page.findByRole("dialog", { name });
      await expect(dialog).toHaveAttribute("dir", arabic ? "rtl" : "ltr");
      await userEvent.click(await button(dialog, choice));
      await waitFor(() => expect(page.queryByRole("dialog", { name })).toBeNull());
    };
    await click("Next");
    await click("Start recording");
    await click("Stop recording");
    await button(canvasElement, "Post");
    await back(arabic ? "إبقاء" : "Keep");
    await button(canvasElement, "Post");
    await back(arabic ? "تجاهل" : "Discard");
    await button(canvasElement, "Start recording");
    await expect(within(canvasElement).queryByRole("button", { name: "Post" })).toBeNull();
  },
};

export const Review: Story = {
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Next"));
    await button(canvasElement, "Start recording");
    await userEvent.upload(
      canvasElement.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File([new Uint8Array(8)], "take.mp4", { type: "video/mp4" }),
    );
    await button(canvasElement, "Post");
    await expect(within(canvasElement).getByRole("heading", { name: "Review" })).toBeInTheDocument();
  },
};

/** A computer takes a file and does not record. */
export const ChooseFileComputer: Story = {
  name: "Choose a file, computer",
  beforeEach: device(false),
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Next"));
    await button(canvasElement, "Choose a video");
  },
};

export const ChooseStartComputer: Story = {
  name: "Choose the start, computer",
  beforeEach: device(false),
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await button(canvasElement, "Next");
    await expect(within(canvasElement).getByText("tide.pirate")).toBeVisible();
    await button(canvasElement, "Change");
  },
};

export const ChooseSongComputer: Story = {
  name: "Choose a song, computer",
  beforeEach: device(false),
  render: () => <VideoPost />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByText("North Pier")).toBeInTheDocument();
    await expect(page.getByText("Pick a song first")).toBeInTheDocument();
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
    await userEvent.click(await button(canvasElement, "Play Midnight Waves by tide.pirate"));
    await button(canvasElement, "Next");
  },
};

export const ReviewComputer: Story = {
  name: "Review, computer",
  beforeEach: device(false),
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Next"));
    await button(canvasElement, "Choose a video");
    await userEvent.upload(
      canvasElement.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File([new Uint8Array(8)], "take.mp4", { type: "video/mp4" }),
    );
    await button(canvasElement, "Post");
    // The way back asks for another file and keeps the song.
    await userEvent.click(await button(canvasElement, "Choose another video"));
    await button(canvasElement, "Choose a video");
    await userEvent.upload(
      canvasElement.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File([new Uint8Array(8)], "take.mp4", { type: "video/mp4" }),
    );
    await button(canvasElement, "Post");
    // The song is the way back to the songs, and shows no button of its own.
    const song = await button(canvasElement, "Midnight Waves tide.pirate Change song");
    await expect(within(canvasElement).queryByRole("button", { name: "Change song" })).toBeNull();
    await expect(within(song).getByText("tide.pirate")).toBeVisible();
  },
};

const sent = fn();
/** A reserved take whose bytes have not left yet; the simulated server never
 * answers the bytes. With `slowRead` its first status answer stays out too. */
function UploadingPost(props: { slowRead?: boolean }) {
  let saved: MediaAttempt | null = null;
  let read = false;
  const untilStopped = (signal?: AbortSignal | null) =>
    new Promise<Response>((_resolve, reject) => {
      const stop = () => reject(new DOMException("Stopped", "AbortError"));
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
  return (
    <VideoPost
      ports={{
        ...ports(),
        storage: {
          exclusive: (work) => work(),
          load: async () =>
            (saved ??= { ...(await savedTake()), status: { ...UPLOADING }, commandDispatched: false }),
          save: async (record) => {
            saved = record;
          },
          remove: async () => {
            saved = null;
          },
        },
      }}
      client={mediaClient(
        () => "story",
        async (_input, init) => {
          if (init?.method === "PUT") {
            sent();
            return untilStopped(init.signal);
          }
          const first = !read;
          read = true;
          return props.slowRead && first ? untilStopped(init?.signal) : Response.json(UPLOADING);
        },
      )}
    />
  );
}

export const Uploading: Story = {
  ...phone,
  render: () => <UploadingPost />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Try again"));
    await button(canvasElement, "Stop");
    await expect(within(canvasElement).getByRole("heading", { name: "Uploading" })).toBeInTheDocument();
  },
};

/** Stopped before any byte left, so nothing can have been posted. */
export const UploadStopped: Story = {
  name: "Upload stopped",
  ...phone,
  render: () => <UploadingPost slowRead />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Stop"));
    await button(canvasElement, "Try again");
    await waitFor(() =>
      expect(within(canvasElement).getByRole("heading", { name: "Upload stopped" })).toBeVisible(),
    );
    await expect(within(canvasElement).getByText("Your video is saved here.")).toBeVisible();
    await button(canvasElement, "Close");
    await expect(within(canvasElement).queryByRole("button", { name: "Back" })).toBeNull();
    await button(canvasElement, "Start over");
  },
};

/** Stopped with bytes on the way. The host may have them, so the video is held:
 * starting over would let go of the only copy of what may be a post. */
export const UploadStoppedAfterSending: Story = {
  name: "Upload stopped after bytes left",
  ...phone,
  render: () => <UploadingPost />,
  play: async ({ canvasElement }) => {
    sent.mockClear();
    const page = within(canvasElement);
    await userEvent.click(await button(canvasElement, "Try again"));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    await userEvent.click(await button(canvasElement, "Stop"));
    await expect(
      await page.findByText(/^Couldn’t confirm it\. Your video is saved here\./, {}, { timeout: 5_000 }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Upload stopped" })).toBeVisible();
    await button(canvasElement, "Try again");
    await button(canvasElement, "Close");
    await expect(page.queryByRole("button", { name: "Start over" })).toBeNull();
    await expect(sent).toHaveBeenCalledTimes(1);
  },
};

/** The member or the community has as many videos as fit. */
function NoRoomPost(props: { code?: string }) {
  let saved: MediaAttempt | null = null;
  let refused = false;
  return (
    <VideoPost
      ports={{
        ...ports(),
        storage: {
          exclusive: (work) => work(),
          load: async () =>
            (saved ??= { ...(await savedTake()), status: null, pending: "reserve", commandDispatched: true }),
          save: async (record) => {
            saved = record;
          },
          remove: async () => {
            saved = null;
          },
        },
      }}
      client={mediaClient(
        () => "story",
        async (_input, init) => {
          if (init?.method === "PUT") return new Promise<Response>(() => {});
          const full = !refused;
          refused = true;
          return Response.json(full ? { error: props.code ?? "media_capacity_full" } : UPLOADING, { status: full ? 429 : 200 });
        },
      )}
    />
  );
}

export const NoRoom: Story = {
  name: "No room for another video",
  ...phone,
  render: () => <NoRoomPost />,
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(within(canvasElement).getByRole("alert")).toHaveTextContent(
        "Posting isn’t possible right now. Try again later.",
      ),
    );
    await button(canvasElement, "Start over");
    await expect(within(canvasElement).queryByText(/Couldn’t confirm/)).toBeNull();
  },
};

/** Failed videos count too, and the member can withdraw them in Settings. */
export const TooManyUnfinished: Story = {
  name: "Too many unfinished videos",
  ...phone,
  render: () => <NoRoomPost code="media_capacity_full_unfinished" />,
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(within(canvasElement).getByRole("alert")).toHaveTextContent(
        "Too many unfinished videos or dances. Withdraw a video in Settings, Your videos. Unfinished dances clear after 2 days.",
      ),
    );
  },
};

/** Once there is room, the same video goes up. */
export const NoRoomTriedAgain: Story = {
  ...NoRoom,
  name: "No room, then sent again",
  play: async (context) => {
    await NoRoom.play!(context);
    await userEvent.click(await button(context.canvasElement, "Try again"));
    await expect(await within(context.canvasElement).findByRole("heading", { name: "Uploading" })).toBeInTheDocument();
  },
};

/** One saved video, and a host that gives these answers in turn. */
function SavedPost(props: {
  saved: Partial<MediaAttempt>;
  answers: readonly { status?: number; body: unknown }[];
  /** The host has the whole video by the time the author starts over. */
  held?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  let saved: MediaAttempt | null | undefined;
  let at = 0;
  let refused = false;
  return (
    <VideoPost
      onOpenChange={props.onOpenChange}
      ports={{
        ...ports(),
        storage: {
          exclusive: (work) => work(),
          load: async () => (saved === undefined ? (saved = { ...(await savedTake()), ...props.saved }) : saved),
          save: async (record) => {
            saved = record;
          },
          remove: async () => {
            saved = null;
          },
        },
      }}
      client={mediaClient(
        () => "story",
        async (_input, init) => {
          if (props.held && init?.method === "DELETE") {
            refused = true;
            return Response.json({ error: "media_already_held" }, { status: 409 });
          }
          if (refused) return Response.json({ ...UPLOADING, state: "queued" });
          const answer = props.answers[Math.min(at++, props.answers.length - 1)]!;
          return Response.json(answer.body, { status: answer.status ?? 200 });
        },
      )}
    />
  );
}

/** Once the host has the video, the author is back on the community page. */
const leave = fn();
export const UploadedThenLeaves: Story = {
  name: "Uploaded, then the community page",
  ...phone,
  render: () => (
    <SavedPost
      saved={{ status: UPLOADING, stopped: true, commandDispatched: false }}
      answers={[{ body: UPLOADING }, { body: UPLOADING }, { body: { ...UPLOADING, state: "queued" } }]}
      onOpenChange={leave}
    />
  ),
  play: async ({ canvasElement }) => {
    leave.mockClear();
    await userEvent.click(await button(canvasElement, "Try again"));
    await waitFor(() => expect(leave).toHaveBeenCalledWith(false));
  },
};

/** Start over, when another tab has already finished the upload. */
export const Uploaded: Story = {
  ...phone,
  render: () => (
    <SavedPost
      saved={{ status: UPLOADING, stopped: true, commandDispatched: false }}
      answers={[{ body: UPLOADING }]}
      held
      onOpenChange={leave}
    />
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Start over"));
    await expect(
      await within(canvasElement).findByRole("heading", { name: "Video uploaded" }, { timeout: 5_000 }),
    ).toBeVisible();
    await button(canvasElement, "Close");
    await button(canvasElement, "Home");
  },
};

/** The last video is with the host, here held because posting is paused. It
 * must not keep the member from starting another. */
export const NextAfterUpload: Story = {
  name: "The next video after an upload",
  ...phone,
  render: () => <SavedPost saved={{}} answers={[{ body: PAUSED }]} />,
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(canvasElement.querySelector("[data-song-choice-screen]")).not.toHaveAttribute("aria-hidden"),
    );
    await expect(await within(canvasElement).findByText("North Pier")).toBeInTheDocument();
    await expect(title(canvasElement)).toBe("Song");
  },
};

export const SongTakesNoVideos: Story = {
  name: "The song takes no videos",
  ...phone,
  render: () => (
    <SavedPost
      saved={{ status: null, pending: "reserve", commandDispatched: false }}
      answers={[{ status: 403, body: { error: "derivative_video_blocked" } }]}
    />
  ),
  play: async ({ canvasElement }) => {
    await button(canvasElement, "Start over");
    await expect(within(canvasElement).getByRole("alert")).toHaveTextContent(
      "This song’s owner doesn’t allow videos to be posted to it.",
    );
    await expect(within(canvasElement).queryByRole("button", { name: "Try again" })).toBeNull();
  },
};

/** The reservation is over. Sending again makes a new one, which gets the video. */
const RAN_OUT = [
  { body: { ...UPLOADING, state: "expired", posted: false } },
  { body: { ...UPLOADING, state: "expired", posted: false } },
  { body: { ...UPLOADING, id: "next-video" } },
  { body: { ...UPLOADING, id: "next-video", state: "queued" } },
];

/** The author was gone for longer than a reservation lasts, and no byte had left. */
export const UploadRanOut: Story = {
  name: "Back after the upload ran out",
  ...phone,
  render: () => (
    <SavedPost
      saved={{ status: UPLOADING, commandDispatched: false }}
      answers={RAN_OUT}
      onOpenChange={leave}
    />
  ),
  play: async ({ canvasElement }) => {
    leave.mockClear();
    await button(canvasElement, "Start over");
    await expect(
      within(canvasElement).getByText("Your video wasn’t posted. It’s saved here. Try again."),
    ).toBeInTheDocument();
    await userEvent.click(await button(canvasElement, "Try again"));
    await waitFor(() => expect(leave).toHaveBeenCalledWith(false));
  },
};

/** The same, but the answer to its bytes was lost. A restored host can say this
 * of a video it has posted, so it is held and never sent under a new name. */
export const UploadRanOutAfterSending: Story = {
  name: "Back after the upload ran out, bytes had left",
  ...phone,
  render: () => (
    <SavedPost saved={{ status: UPLOADING, pending: "upload" }} answers={RAN_OUT} onOpenChange={leave} />
  ),
  play: async ({ canvasElement }) => {
    leave.mockClear();
    const page = within(canvasElement);
    const held = async () => {
      await button(canvasElement, "Try again");
      await expect(page.getByText(/^Couldn’t confirm it\. Your video is saved here\./)).toBeInTheDocument();
      await expect(page.queryByText(/wasn’t posted/)).toBeNull();
      await expect(page.queryByRole("button", { name: "Start over" })).toBeNull();
      await expect(leave).not.toHaveBeenCalled();
    };
    await held();
    await userEvent.click(await button(canvasElement, "Try again"));
    await held();
  },
};

const removed = fn();
/** The saved copy is damaged, or of another version of the page. */
export const LastVideoUnreadable: Story = {
  name: "The last video can’t be opened",
  ...phone,
  render: () => {
    let gone = false;
    return (
      <VideoPost
        ports={{
          ...ports(),
          storage: {
            exclusive: (work) => work(),
            revision: () => gone ? 2 : 1,
            load: async () => (gone ? null : { ...(await savedTake()), intentDigest: "of other bytes" }),
            save: async () => {},
            remove: async () => {
              removed();
              gone = true;
            },
          },
        }}
      />
    );
  },
  play: async ({ canvasElement }) => {
    removed.mockClear();
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await button(canvasElement, "Start over"));
    await expect(page.getByText("Your last video can’t be opened here.")).toBeInTheDocument();
    await expect(title(canvasElement)).toBeUndefined();
    await userEvent.click(await page.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(page.queryByRole("dialog")).toBeNull());
    await expect(removed).not.toHaveBeenCalled();
    await userEvent.click(await button(canvasElement, "Start over"));
    await userEvent.click(await page.findByRole("button", { name: "Delete video" }));
    await waitFor(() =>
      expect(canvasElement.querySelector("[data-song-choice-screen]")).not.toHaveAttribute("aria-hidden"),
    );
    await expect(title(canvasElement)).toBe("Song");
    await expect(removed).toHaveBeenCalledTimes(1);
  },
};

/** The host says why; the member can choose better. */
export const FailedWithReason: Story = {
  name: "Failed, with the reason",
  ...phone,
  render: () => (
    <SavedPost
      saved={{ status: { ...UPLOADING, state: "failed" } }}
      answers={[{ body: { ...UPLOADING, state: "failed", canRetry: true, error: "media_video_too_short" } }]}
    />
  ),
  play: async ({ canvasElement }) => {
    await button(canvasElement, "Start over");
    await expect(
      within(canvasElement).getByText("The picture is shorter than your part of the song."),
    ).toBeInTheDocument();
  },
};

const videoSteps = (states: readonly PostingStep["state"][]): PostingStep[] =>
  (["converting", "saving", "publishing"] as const).map((key, index) => ({
    key,
    state: states[index]!,
    startedAt: states[index] === "todo" ? null : 1_000 + index * 7_000,
  }));

export const PostingVideo: Story = {
  name: "Posting your video",
  ...phone,
  render: () => {
    const status: MediaStatus = {
      ...PAUSED,
      error: undefined,
      steps: videoSteps(["done", "current", "todo"]),
      observedAt: 12_000,
    };
    return <SavedPost saved={{ status }} answers={[{ body: status }]} />;
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByRole("heading", { name: "Posting your video" }, { timeout: 5_000 })).toBeVisible();
    await expect(page.getByText("Saving to Filebase (IPFS)")).toBeVisible();
    await button(canvasElement, "Post another video");
  },
};

export const PostedVideo: Story = {
  name: "Video posted",
  ...phone,
  render: () => {
    const saving: MediaStatus = {
      ...PAUSED,
      error: undefined,
      steps: videoSteps(["done", "current", "todo"]),
      observedAt: 12_000,
    };
    const ready: MediaStatus = {
      ...PAUSED,
      state: "ready",
      error: undefined,
      steps: videoSteps(["done", "done", "done"]),
      observedAt: 42_000,
    };
    return <SavedPost saved={{ status: saving }} answers={[{ body: ready }]} />;
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByRole("heading", { name: "Posted" }, { timeout: 5_000 })).toBeVisible();
    await expect(page.getByText("Midnight Waves")).toBeVisible();
    await expect(page.getByRole("link", { name: "View video" })).toHaveAttribute(
      "href",
      `/#video-${PAUSED.id}`,
    );
  },
};
