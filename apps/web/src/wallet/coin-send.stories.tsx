import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import {
  CoinSendSheet,
  type CoinSendTokenOption,
} from "./established/coin-send-swap-sheets.tsx";
import {
  CoinDetailScreen,
  type CoinActivityItem,
} from "./established/coin-wallet-view.tsx";

const meta = {
  title: "Wallet/Flows/Coin send (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed Send sheet with token picker, daily transfer limit, and sent confirmation over the coin page (Paper board a2E8K, Flows/Rewards/Coin). Display-only sample data.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};

const sendTokens: readonly CoinSendTokenOption[] = [
  {
    id: "harbor",
    kind: "coin",
    symbol: "HARBOR",
    name: "Harbor Lights",
    available: 48_000,
    availableLabel: "48,000",
  },
  {
    id: "usdm",
    kind: "usdm",
    symbol: "USDm",
    name: "MegaUSD",
    available: 12.4,
    availableLabel: "12.40",
  },
  {
    id: "eth",
    kind: "eth",
    symbol: "ETH",
    name: "Ether",
    available: 0.002,
    availableLabel: "0.002",
  },
];

const largeBalanceTokens: readonly CoinSendTokenOption[] = [
  {
    id: "harbor",
    kind: "coin",
    symbol: "HARBOR",
    name: "Harbor Lights",
    available: 120_000,
    availableLabel: "120,000",
  },
  sendTokens[1]!,
  sendTokens[2]!,
];

const sampleActivity: readonly CoinActivityItem[] = [
  { id: "a1", kind: "study", dateKey: "today", amountLabel: "+1,300", positive: true },
  { id: "a2", kind: "karaoke", dateKey: "yesterday", amountLabel: "+1,200", positive: true },
  { id: "a3", kind: "dance", dateLabel: "23 Dec", amountLabel: "+1,100", positive: true },
];

export const ChooseToken: Story = {
  name: "Send, choose token (planned)",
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
      <CoinSendSheet
        forceMobile
        initialAmount="5,000"
        initialTokenId="harbor"
        onClose={fn()}
        tokens={sendTokens}
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "Send" },
    );
    const sheet = within(dialog);
    await expect(sheet.getByRole("button", { name: /HARBOR/ })).toBeVisible();
    await expect(sheet.getByText("48,000 available")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Next" })).toBeEnabled();
  },
};

export const ChooseTokenComputer: Story = {
  name: "Send, choose token on computer (planned)",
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
      <CoinSendSheet
        forceMobile={false}
        initialAmount="5,000"
        initialTokenId="harbor"
        onClose={fn()}
        tokens={sendTokens}
      />
    </CoinDetailScreen>
  ),
};

export const MoreThanCanMoveToday: Story = {
  name: "Send, more than can move today (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="120,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={5}
      symbol="HARBOR"
      usdValue="$0.12"
    >
      <CoinSendSheet
        forceMobile
        initialAmount="119,000"
        initialTokenId="harbor"
        onClose={fn()}
        readyToday={50_000}
        tokens={largeBalanceTokens}
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "Send" },
    );
    const sheet = within(dialog);
    await expect(sheet.getByRole("alert")).toHaveTextContent(
      "50,000 ready today. More arrive tomorrow.",
    );
    await expect(sheet.getByRole("button", { name: "Next" })).toBeDisabled();
  },
};

export const Sent: Story = {
  name: "Send, sent (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={sampleActivity}
      balanceLabel="43,000"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.04"
    >
      <CoinSendSheet
        forceMobile
        initialAmount="5,000"
        initialStep="sent"
        initialTo="0x7a3f00000000000000000000000000000000c21d"
        initialTokenId="harbor"
        onClose={fn()}
        tokens={sendTokens}
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: "Send" },
    );
    await expect(within(dialog).getByRole("heading", { name: "Sent" })).toBeVisible();
  },
};
