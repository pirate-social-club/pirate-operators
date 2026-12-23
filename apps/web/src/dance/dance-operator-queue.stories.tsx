// The live review route over a simulated service. No provider, chain or
// upload runs, and the recording is a bundled neutral clip.
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import type { DanceOperatorReview } from "../../../../packages/dance/contracts.ts";
import { DanceClientError } from "./client.ts";
import { DancePageLoading } from "./dance-page.tsx";
import { DanceOperatorQueueView } from "./operator-queue.tsx";

type Answer = "published" | "stored" | "saving" | "failed" | "already_reviewed";
interface FixtureProps {
  queue?: "ready" | "empty" | "loading" | "failed" | "signed_out" | "some_gone";
  answer?: Answer;
}

const due = (hour: number) => new Date(2026, 11, 28, hour).getTime();
const review = (n: number, hour: number): DanceOperatorReview => ({
  version: "pirate.dance-operator-review/1",
  reviewId: `review-${n}`,
  revision: 1,
  communityId: "harbor-collective",
  songKey: n === 2 ? "midnight" : "harbor",
  songRevision: 1,
  audioSha256: "0".repeat(64),
  reference: { id: `reference-${n}`, revision: 1 },
  offerId: null,
  startSample: 0,
  durationSamples: 30 * 48_000,
  rubricText:
    "Do the whole dance, in time with the song. Stay in frame from head to feet. Small slips are fine. Stopping or skipping a part is not.",
  mediaId: `media-${n}`,
  reviewDeadlineMs: due(hour),
  state: "awaiting_review",
});

function producer(props: FixtureProps) {
  let items = [review(1, 9), review(2, 12), review(3, 14)];
  return {
    account: {
      current: () => ({ accountId: "reviewer", sessionKey: "story", profileLabel: "Reviewer" }),
      subscribe: () => () => {},
    },
    catalogue: {
      options: async ({ songKey }: { songKey: string }) => ({
        choices: [{ title: songKey === "midnight" ? "Midnight Waves" : "Harbor Lights" }],
      }),
    },
    playback: { reference: () => new Promise(() => {}) },
    queue: async () => {
      if (props.queue === "loading") await new Promise(() => {});
      if (props.queue === "failed") throw new DanceClientError("dance_unavailable", false, 500);
      if (props.queue === "signed_out") throw new DanceClientError("dance_request_denied", false, 401);
      return {
        version: "pirate.dance-operator-queue/1",
        items: props.queue === "empty" ? [] : items,
        cursor: null,
        skipped: props.queue === "some_gone"
          ? { count: 1, reasons: { dance_media_unavailable: 1 } }
          : { count: 0, reasons: {} },
      };
    },
    operatorReview: async (id: string) => items.find((item) => item.reviewId === id),
    decide: async (id: string) => {
      if (props.answer === "saving") await new Promise(() => {});
      if (props.answer === "failed") throw new DanceClientError("dance_unavailable", false, 500);
      if (props.answer === "already_reviewed")
        throw new DanceClientError("dance_decision_already_pending", false, 409);
      items = items.filter((item) => item.reviewId !== id);
      if (props.answer === "stored") throw new DanceClientError("dance_chain_time_pending", false, 503);
      return {};
    },
  } as unknown as Parameters<typeof DanceOperatorQueueView>[0]["producer"];
}

const back = fn();
function LiveQueue(props: FixtureProps) {
  return (
    <DanceOperatorQueueView
      producer={producer({ queue: props.queue, answer: props.answer })}
      onBack={back}
      onSignIn={fn()}
      onAccessLost={fn()}
    />
  );
}

const meta = {
  title: "Dance/Flows/Review queue",
  tags: ["flow"],
  component: LiveQueue,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The review route as mounted in the app: the Management queue and verdict screens over a simulated service.",
      },
    },
  },
} satisfies Meta<typeof LiveQueue>;

export default meta;
type Story = StoryObj<typeof meta>;

const openFirst = async (root: HTMLElement) => {
  const page = within(root);
  await userEvent.click(await page.findByRole("button", { name: /Harbor Lights.*09:00|Harbor Lights.*9:00/ }));
  return page;
};
const pass = async (root: HTMLElement) => {
  const page = await openFirst(root);
  await userEvent.click(await page.findByRole("button", { name: "Pass" }));
  return page;
};

export const Queue: Story = {
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByText("Midnight Waves")).toBeVisible();
  },
};
export const Review: Story = {
  play: async ({ canvasElement }) => {
    const page = await openFirst(canvasElement);
    await expect(await page.findByRole("button", { name: "Not passed" })).toBeEnabled();
  },
};
export const Published: Story = {
  args: { answer: "published" },
  play: async ({ canvasElement }) => {
    const page = await pass(canvasElement);
    await expect(await page.findByText("Midnight Waves")).toBeVisible();
    await expect(page.getAllByRole("listitem")).toHaveLength(2);
  },
};
/** Stored, and still being published: saved as far as the reviewer is concerned. */
export const Saved: Story = {
  args: { answer: "stored" },
  play: async ({ canvasElement }) => {
    const page = await pass(canvasElement);
    await expect(await page.findByText("Saved")).toBeVisible();
    await expect(page.queryByRole("alert")).not.toBeInTheDocument();
    await expect(page.getAllByRole("button", { name: /Review by/ })).toHaveLength(2);
  },
};
export const Saving: Story = {
  args: { answer: "saving" },
  play: async ({ canvasElement }) => {
    const page = await pass(canvasElement);
    await expect(await page.findByText("Saving… You can leave.")).toBeVisible();
  },
};
export const LeftWhileSaving: Story = {
  args: { answer: "saving" },
  play: async ({ canvasElement }) => {
    const page = await pass(canvasElement);
    await page.findByText("Saving… You can leave.");
    await userEvent.click(page.getByRole("button", { name: "Back" }));
    await expect(await page.findByText("Saving…")).toBeVisible();
  },
};
export const NotSaved: Story = {
  args: { answer: "failed" },
  play: async ({ canvasElement }) => {
    const page = await pass(canvasElement);
    await expect(await page.findByRole("alert")).toHaveTextContent("Couldn’t save. Choose again.");
    await expect(page.getByRole("button", { name: "Pass" })).toBeEnabled();
  },
};
export const AlreadyReviewed: Story = {
  args: { answer: "already_reviewed" },
  play: async ({ canvasElement }) => {
    const page = await pass(canvasElement);
    await expect(await page.findByText("Already reviewed")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Back to queue" }));
    await expect(await page.findAllByRole("listitem")).toHaveLength(2);
  },
};
export const SomeGone: Story = { args: { queue: "some_gone" } };
export const Empty: Story = { args: { queue: "empty" } };
export const Loading: Story = { args: { queue: "loading" } };
export const CouldNotLoad: Story = { args: { queue: "failed" } };
export const SignedOut: Story = { args: { queue: "signed_out" } };
export const RecordingLoading: Story = {
  render: () => <DancePageLoading kind="recording" onBack={back} />,
};
