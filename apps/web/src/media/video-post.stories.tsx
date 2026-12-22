import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { canvasStream, captureDouble, storyGuide } from "../../test/media-reference/story-doubles.ts";
import { toneWavUrl } from "../../test/media-reference/story-fixtures-media.ts";
import { mediaClient } from "./client.ts";
import { CommunityPostComposer } from "./community-post-composer.tsx";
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
        audioUrl: toneWavUrl(SONG_MS),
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

function VideoPost(props: { song?: boolean }) {
  return (
    <main class="mx-auto min-h-screen max-w-2xl bg-background text-foreground">
      <CommunityPostComposer
        open
        onOpenChange={fn()}
        community={{ id: COMMUNITY, name: "Harbor Collective" }}
        accountId="22222222-2222-4222-8222-222222222222"
        client={mediaClient(
          () => "story",
          async () => {
            throw new Error("Stories send nothing.");
          },
        )}
        video={ports()}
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
    await expect(await within(canvasElement).findByText("North Pier")).toBeInTheDocument();
    await expect(title(canvasElement)).toBe("Song");
  },
};

export const ChooseStart: Story = {
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await button(canvasElement, "Next");
    await expect(title(canvasElement)).toBe("Start");
  },
};

export const Camera: Story = {
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Next"));
    await button(canvasElement, "Start recording");
  },
};

export const Recording: Story = {
  ...phone,
  render: () => <VideoPost song />,
  play: async ({ canvasElement }) => {
    await userEvent.click(await button(canvasElement, "Next"));
    await userEvent.click(await button(canvasElement, "Start recording"));
    await button(canvasElement, "Stop recording");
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
    await expect(within(canvasElement).getByText("Review", { selector: "h1, h2, div, span, p" })).toBeInTheDocument();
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
