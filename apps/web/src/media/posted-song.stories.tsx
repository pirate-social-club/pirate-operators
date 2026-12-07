import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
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
          "After-Post song status screens matching Paper Flows/Posts/Song launch (102F-0, 101Y-0, 101H-0) plus uncertain reconciliation, review, and post-reload recovery states.",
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

function PostedSongScreen(props: {
  item: SongSubmissionItem;
  resuming?: boolean;
  resumeError?: string | null;
}) {
  return (
    <main class="min-h-screen bg-background px-4 text-foreground md:py-8">
      <h1 class="sr-only">Song publication status</h1>
      <div class="mx-auto max-w-2xl">
        <PostedSong
          item={props.item}
          onClose={fn()}
          onCheck={fn()}
          onRetry={fn()}
          onResume={fn()}
          resuming={props.resuming}
          resumeError={props.resumeError}
          onDismiss={fn()}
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

export const UncertainResumable: Story = {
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

export const AfterReloadConfirming: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "reconciling",
          submissionId: baseItem.submissionId,
          resumable: false,
          reasonCode: null,
        },
      }}
    />
  ),
};

export const ManualReview: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "manual_review",
          submissionId: baseItem.submissionId,
          reasonCode: "review_required",
          reviewRef: "review-1",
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

export const FailedRetryable: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "temporary_failure",
          retryable: true,
        },
      }}
    />
  ),
};

export const FailedDefinitive: Story = {
  render: () => (
    <PostedSongScreen
      item={{
        ...baseItem,
        view: {
          status: "processing_failed",
          submissionId: baseItem.submissionId,
          reasonCode: "policy_rejected",
          retryable: false,
        },
      }}
    />
  ),
};
