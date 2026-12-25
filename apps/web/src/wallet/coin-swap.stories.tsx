import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { CoinSwapSheet } from "./established/coin-send-swap-sheets.tsx";
import {
  CoinDetailScreen,
  type CoinActivityItem,
} from "./established/coin-wallet-view.tsx";

const meta = {
  title: "Wallet/Flows/Coin swap (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed Swap sheet states over the coin page (Paper board a2E8K, Flows/Rewards/Coin, with waiting, declined, failed and not confirmed states matching 2BN-0). Display-only sample data.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};

const sampleActivity: readonly CoinActivityItem[] = [
  { id: "a1", kind: "study", dateKey: "today", amountLabel: "+1,300", positive: true },
  { id: "a2", kind: "karaoke", dateKey: "yesterday", amountLabel: "+1,200", positive: true },
  { id: "a3", kind: "dance", dateLabel: "23 Dec", amountLabel: "+1,100", positive: true },
];

const arabicSampleActivity: readonly CoinActivityItem[] = [
  { id: "a1", kind: "study", dateKey: "today", amountLabel: "+1,300", positive: true },
  { id: "a2", kind: "karaoke", dateKey: "yesterday", amountLabel: "+1,200", positive: true },
  { id: "a3", kind: "dance", dateLabel: "23 ديسمبر", amountLabel: "+1,100", positive: true },
];

export const Swap: Story = {
  name: "Swap, amount and quote (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "Swap" },
    );
    const sheet = within(dialog);
    await expect(sheet.getByText("48,000 available")).toBeVisible();
    await expect(sheet.getByText("0.05 USDm")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Swap" })).toBeEnabled();
  },
};

export const SwapComputer: Story = {
  name: "Swap, computer dialog (planned)",
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile={false}
        initialAmount="48,000"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
};

export const UnderMinimum: Story = {
  name: "Swap, under 10,000 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="4,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="Less than $0.01"
    >
      <CoinSwapSheet
        available={4_000}
        forceMobile
        initialAmount="4,000"
        onClose={fn()}
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "Swap" },
    );
    const sheet = within(dialog);
    await expect(sheet.getByText("At least 10,000 HARBOR.")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Swap" })).toBeDisabled();
  },
};

export const PriceChanged: Story = {
  name: "Swap, price changed (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        onClose={fn()}
        priceChanged
        quoteUsd="0.04"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
};

export const Waiting: Story = {
  name: "Swap, waiting (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        initialStep="waiting"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
};

export const Declined: Story = {
  name: "Swap, declined (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        initialStep="declined"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
};

export const Failed: Story = {
  name: "Swap, failed (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        initialStep="failed"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
};

export const NotConfirmed: Story = {
  name: "Swap, not confirmed (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        initialStep="not-confirmed"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
};

export const Done: Story = {
  name: "Swap, done (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="48,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        initialStep="done"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "Swap" },
    );
    await expect(within(dialog).getByRole("heading", { name: "0.05 USDm added" })).toBeVisible();
  },
};

export const SwapArabic: Story = {
  name: "Swap, Arabic (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={arabicSampleActivity}
      balanceLabel="48,000"
      locale="ar"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.05"
    >
      <CoinSwapSheet
        available={48_000}
        forceMobile
        initialAmount="48,000"
        locale="ar"
        onClose={fn()}
        quoteUsd="0.05"
        symbol="HARBOR"
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "مبادلة" },
    );
    const sheet = within(dialog);
    await expect(sheet.getByDisplayValue("48,000")).toBeVisible();
    await expect(sheet.getByText("0.05 USDm")).toBeVisible();
  },
};
