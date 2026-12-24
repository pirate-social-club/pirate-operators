import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { LiveRewardOperator } from "../live/reward-operator.tsx";
import {
  createRewardOperatorStoryData,
  storyLongNames,
  storyWinners,
  type RewardOperatorStoryScenario,
} from "./reward-operator-story-fixtures.ts";

function RewardOperatorRouteFixture(props: {
  scenario: RewardOperatorStoryScenario;
  /** As wide as a phone, whatever the window; with names that need room. */
  phone?: "ltr" | "rtl";
}) {
  return (
    <div
      class="min-h-screen bg-background text-foreground"
      dir={props.phone}
      style={props.phone && { width: "390px" }}
    >
      <LiveRewardOperator
        csrf="catalog-session"
        onExit={fn()}
        data={createRewardOperatorStoryData(props.scenario)}
        winners={props.phone ? storyLongNames : storyWinners}
        sign={async () => ({ outcome: "approved", transactionHash: null })}
      />
    </div>
  );
}

const meta = {
  title: "Wallet/Screens/Reward operator",
  tags: ["screen"],
  component: RewardOperatorRouteFixture,
  args: { scenario: "ready" },
  render: (args) => <RewardOperatorRouteFixture {...args} />,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Renders the real LiveRewardOperator route and its controller. The RewardsData port supplies production-shaped operator data; no chain read, wallet signature, payment dispatch or reward write runs. Stories cover the ready operational surface, loading and service failure, plus the guarded payment-review transition.",
      },
    },
  },
} satisfies Meta<typeof RewardOperatorRouteFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("heading", { name: "Reward payments" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("heading", { name: "Payout inventory" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("heading", { name: "Attach purchased tickets" }),
    ).toBeVisible();
  },
};

/** Who won, in the words of the drawing, above the payments. */
export const Winners: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const drawing = await canvas.findByRole("region", { name: /^Paper Moon · / });
    const rows = within(drawing).getAllByRole("listitem");
    const said = ["Finish payment", "Ready", "Paying", "Not claimed yet", "Paid", "Expired"];
    await expect(rows).toHaveLength(said.length);
    for (const [index, text] of said.entries()) await expect(rows[index]).toHaveTextContent(text);
  },
};

/** The state must not take the room of the name on a phone. */
const namesStayReadable: NonNullable<Story["play"]> = async ({ canvasElement }) => {
  const drawing = await within(canvasElement).findByRole("region", { name: /^Paper Moon · / });
  for (const row of within(drawing).getAllByRole("listitem")) {
    const name = row.querySelector<HTMLElement>("[data-winner-name]")!;
    await expect(name.clientWidth).toBeGreaterThanOrEqual(120);
    await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    await expect(row).toHaveTextContent(/Finish payment$|Not claimed yet.*until /);
  }
  // An ordinary name is there to its last letter; only a very long one is cut.
  for (const text of ["tidewatcher.pirate", "مغنية البحر والليل الطويل"]) {
    const name = within(drawing).getByText(text).closest<HTMLElement>("[data-winner-name]")!;
    await expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
    await expect(name.scrollHeight).toBeLessThanOrEqual(name.clientHeight);
  }
};
export const WinnersPhone: Story = { args: { phone: "ltr" }, play: namesStayReadable };
export const WinnersPhoneRightToLeft: Story = { args: { phone: "rtl" }, play: namesStayReadable };

export const Loading: Story = {
  args: { scenario: "loading" },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole("status"),
    ).toHaveTextContent("Loading reward operations…");
  },
};

export const LoadFailure: Story = {
  args: { scenario: "failure" },
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByRole("status"),
    ).toHaveTextContent("Reward service unavailable.");
    await expect(
      within(canvasElement).getByRole("button", { name: "Refresh records" }),
    ).toBeEnabled();
  },
};

export const PaymentReview: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Review payment" }),
    );
    await expect(
      await canvas.findByRole("heading", { name: "Review payment" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Approve in wallet" }),
    ).toBeEnabled();
  },
};
