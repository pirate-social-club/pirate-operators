import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { Web2CoinUpkeepView } from "../../server/web2-coin-upkeep.ts";
import { CoinUpkeepPage } from "./coin-upkeep-page.tsx";

const meta = {
  title: "Wizard/Screens/Coin upkeep",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};
const liveCoin = {
  address: "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1" as const,
  rewards: "0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2" as const,
  name: "Harbor Lights",
  symbol: "HARBOR",
  launchedAt: 1_793_552_400,
  perDay: 1000,
  streakEnabled: true,
};

const baseLive: Web2CoinUpkeepView = {
  available: true,
  network: "test",
  chainId: 6343,
  status: "live",
  coin: liveCoin,
  foundOnChain: null,
  returnCheck: "not-applicable",
  creationBlocked: false,
  deliveryPaused: false,
  deliveryHeld: false,
  deliveryHoldReason: null,
  copyNeededAfterLaunch: false,
  lastDelivery: { at: 1_793_640_000, waitingCount: 0, failedCount: 0 },
};

export const Live: Story = {
  name: "coin-upkeep-live",
  render: () => (
    <CoinUpkeepPage
      coin={baseLive}
      onBack={noop}
      onPause={noop}
      onReconcile={noop}
    />
  ),
};

export const CopyNeededAfterLaunch: Story = {
  name: "coin-upkeep-copy-needed",
  render: () => (
    <CoinUpkeepPage
      coin={{ ...baseLive, copyNeededAfterLaunch: true, lastDelivery: null }}
      onBack={noop}
      onPause={noop}
      onReconcile={noop}
    />
  ),
};

export const Paused: Story = {
  name: "coin-upkeep-paused",
  render: () => (
    <CoinUpkeepPage
      coin={{ ...baseLive, deliveryPaused: true }}
      onBack={noop}
      onReconcile={noop}
      onResume={noop}
    />
  ),
};

export const PausedArabic: Story = {
  name: "coin-upkeep-paused-ar",
  render: () => (
    <CoinUpkeepPage
      coin={{ ...baseLive, deliveryPaused: true }}
      locale="ar"
      onBack={noop}
      onReconcile={noop}
      onResume={noop}
    />
  ),
};

export const HeldForUpdate: Story = {
  name: "coin-upkeep-held-update",
  render: () => (
    <CoinUpkeepPage
      coin={{ ...baseLive, deliveryHeld: true, deliveryHoldReason: "upgrade" }}
      onBack={noop}
      onPause={noop}
      onReconcile={noop}
    />
  ),
};

export const KeyMissingOnReturn: Story = {
  name: "coin-upkeep-key-missing",
  render: () => (
    <CoinUpkeepPage
      coin={{
        ...baseLive,
        status: "key-missing",
        error: "coin_key_missing_on_return",
        coin: null,
        foundOnChain: {
          address: liveCoin.address,
          rewards: liveCoin.rewards,
          starter: "0x85a24c57519ff931c7e3704d625b80db26ef2383",
          signer: "0x1212121212121212121212121212121212121212",
          name: liveCoin.name,
          symbol: liveCoin.symbol,
          launchedAt: liveCoin.launchedAt,
        },
        returnCheck: "coin-found-key-missing",
        creationBlocked: true,
        lastDelivery: null,
      }}
      onBack={noop}
    />
  ),
};

export const KeyMatchesOnReturn: Story = {
  name: "coin-upkeep-key-matches",
  render: () => (
    <CoinUpkeepPage
      coin={{
        ...baseLive,
        status: "not-finished",
        coin: null,
        foundOnChain: {
          address: liveCoin.address,
          rewards: liveCoin.rewards,
          starter: "0x85a24c57519ff931c7e3704d625b80db26ef2383",
          signer: "0x1212121212121212121212121212121212121212",
          name: liveCoin.name,
          symbol: liveCoin.symbol,
          launchedAt: liveCoin.launchedAt,
        },
        returnCheck: "coin-found-key-matches",
        creationBlocked: true,
        lastDelivery: null,
      }}
      onBack={noop}
      onCheckReturn={noop}
    />
  ),
};

export const UnknownChecking: Story = {
  name: "coin-upkeep-unknown",
  render: () => (
    <CoinUpkeepPage
      coin={{
        ...baseLive,
        available: false,
        status: "unknown",
        coin: null,
        lastDelivery: null,
      }}
      onBack={noop}
    />
  ),
};

export const ChainUnreachableOnReturn: Story = {
  name: "coin-upkeep-chain-unreachable",
  render: () => (
    <CoinUpkeepPage
      coin={{
        ...baseLive,
        status: "unknown",
        hasLocalState: true,
        coin: null,
        returnCheck: "chain-unreachable",
        creationBlocked: true,
        lastDelivery: null,
      }}
      onBack={noop}
      onCheckReturn={noop}
    />
  ),
};

export const NotSetUp: Story = {
  name: "coin-upkeep-not-set-up",
  render: () => (
    <CoinUpkeepPage
      coin={{ ...baseLive, status: "not-set-up", coin: null, lastDelivery: null }}
      onBack={noop}
    />
  ),
};
