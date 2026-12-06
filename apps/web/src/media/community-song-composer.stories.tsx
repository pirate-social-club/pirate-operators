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
          "Production CommunitySongComposer and CommunityComposerHost route states matching Paper Flows/Posts/Song launch (node ZTS-0): Song step, Release policy, Uploading, Review, and distinct profile/community ErrorStates.",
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

function ComposerPreview(props: {
  initialStep: 1 | 2 | 3;
  prefilled?: boolean;
  allowsDerivatives?: boolean | null;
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
        }
      : {},
  );
  const [lyrics, setLyrics] = createSignal(
    props.prefilled ? "Hold the melody across the water\nUnder harbor lights" : "",
  );
  const [allowsDerivatives, setAllowsDerivatives] = createSignal<boolean | null>(
    props.allowsDerivatives ?? null,
  );
  const [prepared, setPrepared] = createSignal(props.initialStep === 3);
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
            allowsDerivatives,
            onAllowsDerivatives: setAllowsDerivatives,
            language: () => "en",
            issue: () =>
              allowsDerivatives() === null
                ? "Choose whether derivative use is allowed before uploading."
                : "",
          }}
          songFlowRuntime={{
            get prepared() {
              return prepared();
            },
            retained: false,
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

export const ReleasePolicy: Story = {
  render: () => (
    <ComposerPreview initialStep={2} prefilled allowsDerivatives={true} />
  ),
};

export const Uploading: Story = {
  render: () => (
    <ComposerPreview
      initialStep={2}
      prefilled
      allowsDerivatives={true}
      uploading
      uploadProgress={{ completedFiles: 1, totalFiles: 3 }}
    />
  ),
};

export const UploadFailed: Story = {
  render: () => (
    <ComposerPreview
      initialStep={2}
      prefilled
      allowsDerivatives={true}
      submitError="The release service is temporarily unavailable. Your recording is saved. Try this step again."
    />
  ),
};

export const Review: Story = {
  render: () => (
    <ComposerPreview initialStep={3} prefilled allowsDerivatives={true} />
  ),
};

export const ReleaseFlowWalkthrough: Story = {
  render: () => (
    <ComposerPreview initialStep={1} prefilled autoAdvancePrepare />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Next" }));
    await expect(
      canvas.getByRole("heading", { name: "Release policy" }),
    ).toBeVisible();
    await userEvent.click(canvas.getByText("Allow derivative use"));
    await userEvent.click(canvas.getByRole("button", { name: "Next" }));
    await expect(
      await canvas.findByRole("heading", { name: "Review" }),
    ).toBeVisible();
    await expect(canvas.getByText("Catalog release")).toBeVisible();
    await expect(canvas.getByText("English")).toBeVisible();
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
