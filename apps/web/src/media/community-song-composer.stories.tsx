import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal } from "solid-js";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunitySongComposer } from "./community-ui/post-composer.tsx";
import {
  CommunityComposerHost,
  type ComposerUnavailableState,
} from "./community-host.tsx";
import { createCommunityComposerScope } from "./community-composer-scope.ts";
import { CATALOG_RELEASE_POLICY } from "./community-contracts.ts";
import type {
  SongComposerState,
  SongUploadProgress,
} from "./reference/src/features/posts/post-composer/types.ts";

const meta = {
  title: "Community/Flows/Song composer",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Production CommunitySongComposer and CommunityComposerHost route states matching Paper Flows/Posts/Song launch (node ZTS-0): Song step and its cover art, Uploading, Review (Song, Lyrics, Language), and distinct profile/community ErrorStates. There is no Release policy or videos step: every song can be used in members' videos and dances.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

function fixtureMp3(name: string) {
  const bytes = new Uint8Array(1024);
  bytes[0] = 0xff;
  bytes[1] = 0xfb;
  bytes[2] = 0x90;
  return new File([bytes], name, { type: "audio/mpeg" });
}

const cover = new File(
  [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="darkslategray"/><stop offset="1" stop-color="burlywood"/></linearGradient></defs><path fill="url(#g)" d="M0 0h96v96H0z"/></svg>',
  ],
  "harbor-at-night-from-the-end-of-the-long-pier.jpg",
  { type: "image/svg+xml" },
);

function ComposerPreview(props: {
  initialStep: 1 | 2;
  prefilled?: boolean;
  cover?: "embedded" | "upload";
  uploading?: boolean;
  uploadProgress?: { completedFiles: number; totalFiles: number } | null;
  submitError?: string | null;
  autoAdvancePrepare?: boolean;
}) {
  const [song, setSong] = createSignal<SongComposerState>(
    props.prefilled
      ? {
          title: "Midnight Waves",
          primaryAudioUpload: fixtureMp3("midnight-waves.mp3"),
          primaryAudioLabel: "midnight-waves.mp3",
          instrumentalAudioUpload: fixtureMp3("midnight-waves-inst.mp3"),
          instrumentalAudioLabel: "midnight-waves-inst.mp3",
          vocalAudioUpload: fixtureMp3("midnight-waves-vocals.mp3"),
          vocalAudioLabel: "midnight-waves-vocals.mp3",
          ...(props.cover
            ? {
                coverUpload: cover,
                coverLabel: cover.name,
                coverSource: props.cover,
              }
            : {}),
        }
      : {},
  );
  const [lyrics, setLyrics] = createSignal(
    props.prefilled ? "Hold the melody across the water\nUnder harbor lights" : "",
  );
  const [prepared, setPrepared] = createSignal(props.initialStep === 2);
  const [progress, setProgress] = createSignal<SongUploadProgress | null>(
    props.uploadProgress ?? null,
  );

  return (
    <main class="min-h-screen bg-background px-4 text-foreground md:py-8">
      <div class="mx-auto max-w-3xl">
        <CommunitySongComposer
          mode="song"
          presentation="inline"
          attachmentBarPlacement="inline"
          availableCapabilities={["song"]}
          canCreateSongPost
          initialSongStep={props.initialStep}
          song={song()}
          onSongChange={setSong}
          titleValue={song().title ?? ""}
          lyricsValue={lyrics()}
          onLyricsValueChange={setLyrics}
          onClose={fn()}
          release={{
            authorized: () => true,
            policy: () => CATALOG_RELEASE_POLICY,
            language: () => "en",
            issue: () => "",
          }}
          songFlowRuntime={{
            get prepared() {
              return prepared();
            },
            get retained() {
              return prepared();
            },
            locked: props.uploading === true,
            uploading: props.uploading === true,
            get uploadProgress() {
              return progress();
            },
            onStopUpload: fn(),
            prepare: async () => {
              if (!props.autoAdvancePrepare) return false;
              setProgress({ completedFiles: 1, totalFiles: 3 });
              await Promise.resolve();
              setPrepared(true);
              setProgress({ completedFiles: 3, totalFiles: 3 });
              return true;
            },
          }}
          submit={{
            label: "Post",
            disabled: !prepared(),
            loading: false,
            error: props.submitError ?? null,
            onSubmit: fn(),
          }}
        />
      </div>
    </main>
  );
}

function UnavailablePreview(props: { failure: ComposerUnavailableState }) {
  const scope = createCommunityComposerScope({
    current: () => null,
    loading: () => false,
    refreshFeed: async () => {},
  });
  return (
    <main class="min-h-screen bg-background text-foreground">
      <CommunityComposerHost
        open
        scope={scope}
        onOpenChange={fn()}
        unavailable={() => props.failure}
      />
    </main>
  );
}

export const SongStepEmpty: Story = {
  render: () => <ComposerPreview initialStep={1} />,
};

export const SongStepReady: Story = {
  render: () => <ComposerPreview initialStep={1} prefilled />,
};

// Paper shows the song's card with its cover; the cover has its own row so the
// author can add, replace or remove it before Next.
export const CoverFromAudioFile: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("button", {
      name: "From the audio file Replace cover art",
    })).toBeVisible();
  },
  render: () => <ComposerPreview initialStep={1} prefilled cover="embedded" />,
};

export const CoverRemoved: Story = {
  render: () => <ComposerPreview initialStep={1} prefilled cover="embedded" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole("button", { name: "Remove cover art" }),
    );
    await expect(
      await canvas.findByRole("button", { name: "Add cover art" }),
    ).toBeVisible();
    await expect(canvasElement.querySelector("[data-cover-preview]")).toBeNull();
  },
};

export const OwnCover: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("button", {
      name: `${cover.name} Replace cover art`,
    })).toBeVisible();
  },
  render: () => <ComposerPreview initialStep={1} prefilled cover="upload" />,
};

export const CoverRefused: Story = {
  render: () => <ComposerPreview initialStep={1} prefilled />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.upload(
      canvas.getByLabelText("Upload cover art"),
      new File(["GIF89a"], "harbor.png", { type: "image/png" }),
    );
    await expect(
      await canvas.findByText("Choose a JPEG, PNG or WebP image."),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Add cover art" }),
    ).toBeEnabled();
  },
};

export const ReviewWithCover: Story = {
  render: () => <ComposerPreview initialStep={2} prefilled cover="upload" />,
};

export const Uploading: Story = {
  render: () => (
    <ComposerPreview
      initialStep={1}
      prefilled
      uploading
      uploadProgress={{ completedFiles: 1, totalFiles: 3 }}
    />
  ),
};

export const UploadFailed: Story = {
  render: () => (
    <ComposerPreview
      initialStep={1}
      prefilled
      submitError="The release service is temporarily unavailable. Your recording is saved. Try this step again."
    />
  ),
};

// The normal uploaded state: the draft is retained, so Song and Lyrics show
// without Change, and Post is ready.
export const Review: Story = {
  render: () => (
    <ComposerPreview initialStep={2} prefilled />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("heading", { name: "Review" }),
    ).toBeVisible();
    await expect(canvas.getByText("Midnight Waves")).toBeVisible();
    await expect(canvas.getByText("English")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Change" })).toBeNull();
    await expect(canvas.getByRole("button", { name: "Post" })).toBeEnabled();
  },
};

export const ReleaseFlowWalkthrough: Story = {
  render: () => (
    <ComposerPreview initialStep={1} prefilled autoAdvancePrepare />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // Song goes straight to Review: no release-policy or videos step.
    await userEvent.click(canvas.getByRole("button", { name: "Next" }));
    await expect(
      await canvas.findByRole("heading", { name: "Review" }),
    ).toBeVisible();
    await expect(canvas.getByText("English")).toBeVisible();
    await expect(canvas.queryByText("Release policy")).toBeNull();
    await expect(canvas.queryByText("Catalog release")).toBeNull();
    await expect(canvas.queryByText(/derivative|videos/i)).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Change" })).toBeNull();
  },
};

export const ProfileRetryableError: Story = {
  render: () => (
    <UnavailablePreview
      failure={{
        tone: "retryable",
        title: "Couldn’t load your profile",
        description:
          "Your community profile is temporarily unavailable. Try again.",
        actionLabel: "Try again",
        onAction: fn(),
      }}
    />
  ),
};

export const ProfileAuthRequired: Story = {
  render: () => (
    <UnavailablePreview
      failure={{
        tone: "blocked",
        title: "Sign in required",
        description: "Sign in again to open the song composer.",
        actionLabel: "Sign in",
        onAction: fn(),
      }}
    />
  ),
};

export const CommunityUnavailable: Story = {
  render: () => (
    <UnavailablePreview
      failure={{
        tone: "retryable",
        title: "Couldn’t load this community",
        description: "The community is temporarily unavailable. Please try again.",
        actionLabel: "Try again",
        onAction: fn(),
      }}
    />
  ),
};
