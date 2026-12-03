// The Karaoke results panel in every state the operator's record can take
// (`services/learning-results.ts`). With no publication record the panel is not
// shown at all, so that case has no story.
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { KaraokeCompletionStatus } from "./completion-status.tsx";

const meta = {
  title: "Karaoke/Parts/Publication status",
  tags: ["part"],
  component: KaraokeCompletionStatus,
  args: { onCheck: fn() },
  parameters: {
    docs: {
      description: {
        component:
          "Shown on the Karaoke results screen only when the result has a publication record. Check again re-reads the result and never retries publishing; it is offered only while the operator may still change the record.",
      },
    },
  },
} satisfies Meta<typeof KaraokeCompletionStatus>;
export default meta;
type Story = StoryObj<typeof meta>;

const offersCheck =
  (words: string, check: boolean) =>
  async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("status")).toHaveTextContent(words);
    const buttons = canvas.queryAllByRole("button", { name: "Check again" });
    await expect(buttons).toHaveLength(check ? 1 : 0);
  };

export const Pending: Story = {
  args: { publication: { state: "pending" } },
  play: offersCheck("Your result is saved but not published yet.", true),
};
export const AwaitingConfirmation: Story = {
  args: { publication: { state: "published", confirmed: false } },
  play: offersCheck("Publication is awaiting confirmation.", true),
};
export const Published: Story = {
  args: { publication: { state: "published", confirmed: true } },
  play: offersCheck("Your result is published.", false),
};
export const KeptPrivate: Story = {
  args: { publication: { state: "private" } },
  play: offersCheck("Your result is saved but not published.", false),
};
export const PrivateBeingChecked: Story = {
  args: { publication: { state: "private", checkedAt: 1764763200000 } },
  play: offersCheck("Your result is saved but not published.", true),
};
export const CouldNotPublish: Story = {
  args: { publication: { state: "failed" } },
  play: offersCheck("Your result is saved but could not be published.", false),
};
export const CheckFailed: Story = {
  args: {
    publication: { state: "pending" },
    error: "Couldn't check right now.",
  },
  play: async (context) => {
    await offersCheck("Your result is saved but not published yet.", true)(
      context,
    );
    await expect(
      within(context.canvasElement).getByRole("alert"),
    ).toHaveTextContent("Couldn't check right now.");
  },
};
