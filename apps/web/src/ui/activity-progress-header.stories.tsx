import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { ActivityProgressHeader } from "./activity-progress-header.tsx";

const meta = {
  id: "components-feedback-activity-progress-header",
  title: "Components/Feedback/ActivityProgressHeader",
  component: ActivityProgressHeader,
  tags: ["part"],
  args: { progressMax: 10, progressValue: 6, rewardLabel: "$0.25", exitIcon: "close", rewardPresentation: "badge", onExit: fn() },
} satisfies Meta<typeof ActivityProgressHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Study: Story = {
  args: { exitLabel: "Exit study", progressTone: "success" },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "6");
    await expect(canvas.getByRole("img", { name: "$0.25" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Exit study" }));
    await expect(args.onExit).toHaveBeenCalledOnce();
  },
};

export const Karaoke: Story = {
  args: { exitLabel: "Exit karaoke", progressTone: "warning", progressMax: 120000, progressValue: 72000 },
};
