import { createSignal, Match, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import {
  ActivityCoinsScreen,
  ActivityStreakScreen,
} from "../ui/coin-activity-reward.tsx";
import { KaraokePracticeSurface } from "./practice-surface.tsx";
import type { KaraokeResultsSummary } from "./results-model.ts";
import { storyArtworkSrc, storyStageLines } from "./story-fixtures.ts";

const meta = {
  title: "Karaoke/Flows/Coin rewards (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed community coin streak and earned-coins steps after Karaoke (Paper board a2E8K, Flows/Rewards/Coin). Uses sample HARBOR data; production Karaoke does not import these screens yet.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};
const endedSummary: KaraokeResultsSummary = {
  finalScore: 0.84,
  lyricsScore: 0.88,
  timingScore: 0.79,
  timingTrend: "on_time",
  scoredLineCount: 3,
  uncertainLineCount: 0,
  totalLineCount: 3,
  status: "completed",
};

function KaraokeToCoinFlow() {
  const [step, setStep] = createSignal<"result" | "streak" | "coins">("result");
  return (
    <Switch>
      <Match when={step() === "result"}>
        <KaraokePracticeSurface
          artworkSrc={storyArtworkSrc}
          bestCombo={3}
          lines={storyStageLines}
          onExit={() => setStep("streak")}
          onStartSinging={noop}
          singingStatus="ended"
          summary={endedSummary}
          title="Harbor Lights"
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
          againLabel="Sing again"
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

export const AfterKaraokeStreak: Story = {
  name: "After Karaoke: streak (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => <KaraokeToCoinFlow />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("84%")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(canvas.getByRole("heading", { name: "4 day streak" })).toBeVisible();
    await expect(canvas.getByText("Day 7: 5k $HARBOR")).toBeVisible();
  },
};

export const AfterKaraokeCoins: Story = {
  name: "After Karaoke: coins (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => <KaraokeToCoinFlow />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Continue" }));
    await expect(canvas.getByRole("heading", { name: "1,300 $HARBOR earned" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Sing again" })).toBeEnabled();
  },
};

export const AlreadyEarnedToday: Story = {
  name: "Second activity today, Karaoke (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <KaraokePracticeSurface
      artworkSrc={storyArtworkSrc}
      bestCombo={3}
      lines={storyStageLines}
      onExit={noop}
      onStartSinging={noop}
      resultExitLabel="Done"
      resultNote="You already earned today’s $HARBOR."
      singingStatus="ended"
      summary={endedSummary}
      title="Harbor Lights"
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("84%")).toBeVisible();
    await expect(canvas.getByText("You already earned today’s $HARBOR.")).toBeVisible();
  },
};
