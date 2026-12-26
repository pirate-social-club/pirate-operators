import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { inArabic } from "../../test/story-language.ts";
import { PendingSongs } from "./reference/src/features/posts/song-submission/pending-songs.tsx";
import type { SongSubmissionItem } from "./reference/src/features/posts/song-submission/song-submission-store.tsx";

const meta = {
  title: "Community/Parts/Pending songs",
  tags: ["part"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Feed cards for submitted songs in progress, paused on the server, published, and post-reload restored states.",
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

function PendingList(props: { items: readonly SongSubmissionItem[] }) {
  return (
    <div class="mx-auto max-w-2xl bg-background px-4 py-4 text-foreground">
      <PendingSongs
        items={props.items}
        onCheck={fn()}
        onDismiss={fn()}
        onOpenStatus={fn()}
      />
    </div>
  );
}

export const Processing: Story = {
  render: () => (
    <PendingList
      items={[
        {
          ...baseItem,
          view: {
            status: "processing",
            submissionId: baseItem.submissionId,
            phase: "analysis",
          },
        },
      ]}
    />
  ),
};

export const ProcessingSlow: Story = {
  render: () => (
    <PendingList
      items={[
        {
          ...baseItem,
          slow: true,
          view: {
            status: "processing",
            submissionId: baseItem.submissionId,
            phase: "publish",
          },
        },
      ]}
    />
  ),
};

export const PausedOnServer: Story = {
  render: () => (
    <PendingList
      items={[
        {
          ...baseItem,
          view: {
            status: "reconciling",
            submissionId: baseItem.submissionId,
            resumable: true,
            reasonCode: "catalog_pending",
          },
        },
      ]}
    />
  ),
};

export const Published: Story = {
  render: () => (
    <PendingList
      items={[
        {
          ...baseItem,
          view: {
            status: "published",
            submissionId: baseItem.submissionId,
            postId: "0x" + "4".repeat(64),
            postHref: "/#song-" + "0x" + "4".repeat(64),
          },
        },
      ]}
    />
  ),
};

export const AfterReload: Story = {
  render: () => (
    <PendingList
      items={[
        {
          ...baseItem,
          view: {
            status: "reconciling",
            submissionId: baseItem.submissionId,
            resumable: false,
            reasonCode: null,
          },
        },
      ]}
    />
  ),
};

const savingItem: SongSubmissionItem = {
  ...baseItem,
  view: {
    status: "processing",
    submissionId: baseItem.submissionId,
    phase: "analysis",
    steps: [
      { key: "checking", state: "done", startedAt: 1_000 },
      { key: "saving", state: "current", startedAt: 33_000 },
      { key: "registering", state: "current", startedAt: 33_000 },
      { key: "publishing", state: "todo", startedAt: null },
      { key: "timing", state: "todo", startedAt: null },
    ],
    observedAt: 40_000,
  },
};

export const SavingStep: Story = {
  render: () => <PendingList items={[savingItem]} />,
};

export const SavingStepArabic: Story = {
  beforeEach: inArabic,
  render: () => <PendingList items={[savingItem]} />,
};
