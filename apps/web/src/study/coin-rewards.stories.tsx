import { createSignal, Match, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import {
  ActivityCoinsScreen,
  ActivityStreakScreen,
} from "../ui/coin-activity-reward.tsx";
import { StudyingSurface } from "./presentation/studying-surface.tsx";

const meta = {
  title: "Studying/Flows/Coin rewards (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed community coin streak and earned-coins steps after Study (Paper board a2E8K, Flows/Rewards/Coin). Uses sample HARBOR data; production Study does not import these screens yet.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};
const studyResultState = {
  kind: "complete" as const,
  correctCount: 13,
  totalCount: 16,
  scorePercent: 81,
};

function StudyToCoinFlow() {
  const [step, setStep] = createSignal<"result" | "streak" | "coins">("result");
  return (
    <Switch>
      <Match when={step() === "result"}>
        <main aria-label="Study results">
          <h1 class="sr-only">Study results</h1>
          <StudyingSurface
            onExit={() => setStep("streak")}
            onStudyAgain={noop}
            state={studyResultState}
          />
        </main>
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
          againLabel="Study again"
          coinsEarned={1300}
          onAgain={noop}
          onDone={noop}
          symbol="HARBOR"
          tomorrowCoins={1400}
        />
      </Match>
    </Switch>
  );
}

export const AfterStudyFlow: Story = {
  name: "After Study: result, streak, coins (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => <StudyToCoinFlow />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("81%")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(canvas.getByRole("heading", { name: "4 day streak" })).toBeVisible();
    await expect(canvas.getByText("Day 7: 5k $HARBOR")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(canvas.getByRole("heading", { name: "1,300 $HARBOR earned" })).toBeVisible();
    await expect(canvas.getByText("Tomorrow: 1,400")).toBeVisible();
  },
};

export const StreakDay1: Story = {
  name: "Streak, day 1 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityStreakScreen
      nextBonus={{ day: 7, coins: 5000 }}
      onContinue={noop}
      streakDays={1}
      symbol="HARBOR"
      week={[true, false, false, false, false, false, false]}
    />
  ),
};

export const StreakDay4: Story = {
  name: "Streak, day 4 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityStreakScreen
      nextBonus={{ day: 7, coins: 5000 }}
      onContinue={noop}
      streakDays={4}
      symbol="HARBOR"
      week={[true, true, true, true, false, false, false]}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "4 day streak" })).toBeVisible();
    await expect(canvas.getByText("Day 7: 5k $HARBOR")).toBeVisible();
  },
};

export const StreakDay7: Story = {
  name: "Streak, day 7 with bonus (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityStreakScreen
      bonusToday={5000}
      onContinue={noop}
      streakDays={7}
      symbol="HARBOR"
      week={[true, true, true, true, true, true, true]}
    />
  ),
};

export const StreakDay30: Story = {
  name: "Streak, day 30 with bonus (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityStreakScreen
      bonusToday={20000}
      onContinue={noop}
      streakDays={30}
      symbol="HARBOR"
      week={[true, true, false, false, false, false, false]}
    />
  ),
};

export const CoinsDay1: Story = {
  name: "Coins, day 1 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityCoinsScreen
      againLabel="Study again"
      coinsEarned={1000}
      onAgain={noop}
      onDone={noop}
      symbol="HARBOR"
      tomorrowCoins={1100}
    />
  ),
};

export const CoinsDay4: Story = {
  name: "Coins, day 4 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityCoinsScreen
      againLabel="Study again"
      coinsEarned={1300}
      onAgain={noop}
      onDone={noop}
      symbol="HARBOR"
      tomorrowCoins={1400}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "1,300 $HARBOR earned" })).toBeVisible();
    await expect(canvas.getByText("Tomorrow: 1,400")).toBeVisible();
  },
};

export const CoinsDay7: Story = {
  name: "Coins, day 7 with bonus (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityCoinsScreen
      againLabel="Study again"
      coinsEarned={6600}
      onAgain={noop}
      onDone={noop}
      symbol="HARBOR"
      tomorrowCoins={1700}
    />
  ),
};

export const NoCoinsLeftToday: Story = {
  name: "Coins, no coins left today (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <ActivityCoinsScreen
      againLabel="Study again"
      coinsEarned={0}
      emptyToday
      onAgain={noop}
      onDone={noop}
      symbol="HARBOR"
    />
  ),
};

export const AlreadyEarnedToday: Story = {
  name: "Second activity today, Study (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <main aria-label="Study results">
      <h1 class="sr-only">Study results</h1>
      <StudyingSurface
        completeExitLabel="Done"
        completeNote="You already earned today’s $HARBOR."
        onExit={noop}
        onStudyAgain={noop}
        state={studyResultState}
      />
    </main>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("81%")).toBeVisible();
    await expect(canvas.getByText("You already earned today’s $HARBOR.")).toBeVisible();
  },
};
