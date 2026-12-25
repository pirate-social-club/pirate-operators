import { createSignal, Match, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { PrivateDanceResultStory } from "../../test/dance-private-review-story-fixtures.tsx";
import {
  ActivityCoinsScreen,
  ActivityStreakScreen,
} from "../ui/coin-activity-reward.tsx";

const meta = {
  title: "Dance/Flows/Coin rewards (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed community coin streak and earned-coins steps after a passing Dance result (Paper board a2E8K, Flows/Rewards/Coin). Uses sample HARBOR data; production Dance does not import these screens yet.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};

function DanceToCoinFlow() {
  const [step, setStep] = createSignal<"result" | "streak" | "coins">("result");
  return (
    <Switch>
      <Match when={step() === "result"}>
        <PrivateDanceResultStory
          onBack={() => setStep("streak")}
          outcome="passed_posted"
        />
      </Match>
      <Match when={step() === "streak"}>
        <ActivityStreakScreen
          nextBonus={{ day: 7, coins: 5000 }}
          onContinue={() => setStep("coins")}
          streakDays={4}
          symbol="HARBOR"
          week={[true, true, true, true, false, false, false]}
        />
      </Match>
      <Match when={step() === "coins"}>
        <ActivityCoinsScreen
          coinsEarned={1300}
          onDone={noop}
          symbol="HARBOR"
          tomorrowCoins={1400}
        />
      </Match>
    </Switch>
  );
}

export const AfterDanceStreak: Story = {
  name: "After Dance: streak (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => <DanceToCoinFlow />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Passed" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Done" }));
    await expect(canvas.getByRole("heading", { name: "4 day streak" })).toBeVisible();
    await expect(canvas.getByText("Day 7: 5k $HARBOR")).toBeVisible();
  },
};

export const AfterDanceCoins: Story = {
  name: "After Dance: coins (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => <DanceToCoinFlow />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Passed" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Done" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Continue" }));
    await expect(canvas.getByRole("heading", { name: "1,300 $HARBOR earned" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Done" })).toBeEnabled();
  },
};

export const AlreadyEarnedToday: Story = {
  name: "Second activity today, Dance (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <PrivateDanceResultStory
      outcome="passed_posted"
      participation={
        <p class="text-center text-muted-foreground">
          You already earned today’s $HARBOR.
        </p>
      }
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Passed" })).toBeVisible();
    await expect(canvas.getByText("You already earned today’s $HARBOR.")).toBeVisible();
  },
};
