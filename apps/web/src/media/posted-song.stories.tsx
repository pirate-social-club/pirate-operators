import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import type { PostingStep } from "../api-contract.ts";
import { inArabic } from "../../test/story-language.ts";
import { PostedSong } from "./reference/src/features/posts/song-submission/posted-song.tsx";
import type { SongSubmissionItem } from "./reference/src/features/posts/song-submission/song-submission-store.tsx";

const meta = {
  title: "Community/Screens/Posted song",
  tags: ["screen"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "After-Post song status screens matching Paper Flows/Posts/Song launch (102F-0, 101Y-0, 101H-0) plus every state after Post from Song states (a21IU-0): waiting, posted but not shown, unconfirmed, refused, on hold and paused.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const baseItem = {
  submissionId: "11111111-1111-4111-8111-111111111111",
  accountId: "22222222-2222-4222-8222-222222222222",
  communityId: "0x" + "1".repeat(64),
  title: "Midnight Waves",
  authorHandle: "Harbor Artist",
  slow: false,
  rerunning: false,
  canBindOriginal: false,
  bindingOriginal: false,
  originalUnconfirmed: false,
  originalError: null,
} as const;

function PostedSongScreen(props: { item: SongSubmissionItem; startAgain?: boolean }) {
  return (
    <main class="min-h-screen bg-background px-4 text-foreground md:py-8">
      <h1 class="sr-only">Song publication status</h1>
      <div class="mx-auto max-w-2xl">
        <PostedSong
          item={props.item}
          onClose={fn()}
          onCheck={fn()}
          onDismiss={fn()}
          actions={props.startAgain ? { edit: fn(), another: fn() } : undefined}
        />
      </div>
    </main>
  );
}

export const Processing: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "analysis",
        },
      }}
    />
  ),
};

export const ProcessingSlow: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        slow: true,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
        },
      }}
    />
  ),
};

export const PausedOnServer: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "reconciling",
          submissionId: baseItem.submissionId,
          resumable: true,
          reasonCode: "catalog_pending",
        },
      }}
    />
  ),
};

export const PublishedNotInFeedYet: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
          reasonCode: "publication_posted",
        },
      }}
    />
  ),
};

export const Published: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "published",
          submissionId: baseItem.submissionId,
          postId: "0x" + "4".repeat(64),
          postHref: "/#song-" + "0x" + "4".repeat(64),
        },
      }}
    />
  ),
};

/** The community's settings changed before the song reached the chain. */
export const FailedSettingsChanged: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "publication_configuration_outdated",
          retryable: false,
        },
      }}
    />
  ),
};

/** Posting was paused until the owner renewed the permission. */
export const FailedPostingPaused: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "publication_permission_renewed",
          retryable: false,
        },
      }}
    />
  ),
};

/** The community's publishing permission does not cover the song now. */
export const FailedCommunityCannotPublish: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "owner_budget_window_not_current",
          retryable: false,
          held: true,
        },
      }}
    />
  ),
};

/** The audio check found an existing recording. */
export const FailedMatchedRecording: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "recognition_music_match",
          retryable: false,
        },
      }}
    />
  ),
};

/** The audio could not be checked. */
export const FailedAudioUnchecked: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "recognition_original_unresolved",
          retryable: false,
        },
      }}
    />
  ),
};

/** The server holds the song for a reason that does not allow a second post. */
export const OnHold: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "moderation_held",
          retryable: false,
          held: true,
        },
      }}
    />
  ),
};

/** Nobody knows whether anything was posted, so no claim is made. */
export const FailedWithoutListedReason: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "failed",
          retryable: false,
        },
      }}
    />
  ),
};

export const PausedPermission: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
          reasonCode: "publication_permission_ended",
        },
      }}
    />
  ),
};

/** The permission was renewed, and the server is still checking an upload. */
export const UploadStillChecked: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
          reasonCode: "publication_upload_unclear",
        },
      }}
    />
  ),
};

/** On the chain already, and not in the community's list yet. */
export const SavedNotListed: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
          reasonCode: "publication_outdated_posted",
        },
      }}
    />
  ),
};

/** The receipt is confirmed; the community's list does not carry the song yet. */
export const PostedNotListed: Story = {
  render: () => (
    <PostedSongScreen
      startAgain
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
          reasonCode: "publication_posted",
        },
      }}
    />
  ),
};

const songSteps = (states: readonly PostingStep["state"][], startedAt: number | null = 10_000): PostingStep[] =>
  (["checking", "saving", "registering", "publishing", "timing"] as const).map((key, index) => ({
    key,
    state: states[index]!,
    startedAt: states[index] === "todo" ? null : startedAt,
  }));

export const WaitingToStart: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "reserve",
          reasonCode: "community_registration_confirming",
          steps: songSteps(["todo", "todo", "todo", "todo", "todo"]),
          observedAt: 20_000,
        },
      }}
    />
  ),
};

export const SavingAndRegistering: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "analysis",
          steps: songSteps(["done", "current", "current", "todo", "todo"]),
          observedAt: 20_000,
        },
      }}
    />
  ),
};

export const SavingAndRegisteringArabic: Story = {
  beforeEach: inArabic,
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "analysis",
          steps: songSteps(["done", "current", "current", "todo", "todo"]),
          observedAt: 20_000,
        },
      }}
    />
  ),
};

export const GeneratingKaraokeTiming: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
          postHref: "/#song-" + "0x" + "4".repeat(64),
          steps: songSteps(["done", "done", "done", "done", "current"]),
          observedAt: 12_000,
        },
      }}
    />
  ),
};

export const WaitingForFees: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "publish",
          reasonCode: "publication_fee_exceeds_cap",
          steps: songSteps(["done", "done", "done", "waiting", "todo"]),
          observedAt: 20_000,
        },
      }}
    />
  ),
};

export const SlowerThanUsual: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing",
          submissionId: baseItem.submissionId,
          phase: "analysis",
          steps: songSteps(["done", "done", "current", "todo", "todo"], 1_000),
          observedAt: 120_000,
        },
      }}
    />
  ),
};

export const PostedKaraokeBeingMade: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "published",
          submissionId: baseItem.submissionId,
          postId: "0x" + "4".repeat(64),
          postHref: "/#song-" + "0x" + "4".repeat(64),
          karaokePending: true,
        },
      }}
    />
  ),
};
