import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import {
  AddMoneyPage,
  COIN_SETUP_STEPS,
  CoinLivePage,
  CreateCoinApprovalPage,
  DailyRewardsPage,
  YourCoinPage,
} from "./coin-pages.tsx";
import { SetupNav } from "./setup-shell.tsx";

// Community coin setup screens (Paper board a2E8K, Flows/Rewards/Coin).
// Display-only stories with sample Harbor Lights / HARBOR data; nothing in
// setup imports these components yet.
const meta = {
  title: "Wizard/Screens/Coin (planned)",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};
const sampleAddress = "0xfa170000000000000000000000000000000014b1";
const withCoinRail = (render: () => ReturnType<typeof YourCoinPage>) => () => (
  <SetupNav.Provider value={{ steps: COIN_SETUP_STEPS }}>{render()}</SetupNav.Provider>
);

export const YourCoin: Story = {
  name: "Your coin (planned)",
  render: withCoinRail(() => {
    const [name, setName] = createSignal("Harbor Lights");
    const [symbol, setSymbol] = createSignal("HARBOR");
    return (
      <YourCoinPage
        name={name()}
        onBack={noop}
        onContinue={noop}
        onNameInput={setName}
        onSkip={noop}
        onSymbolInput={setSymbol}
        symbol={symbol()}
      />
    );
  }),
};

export const YourCoinNameMissing: Story = {
  name: "Your coin, name missing (planned)",
  render: withCoinRail(() => (
    <YourCoinPage
      name=""
      nameError="empty"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      symbol="HARBOR"
    />
  )),
};

export const YourCoinSymbolWrong: Story = {
  name: "Your coin, symbol wrong (planned)",
  render: withCoinRail(() => (
    <YourCoinPage
      name="Harbor Lights"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      symbol="H"
      symbolError="invalid"
    />
  )),
};

export const DailyRewards: Story = {
  name: "Daily rewards (planned)",
  render: withCoinRail(() => {
    const [dollars, setDollars] = createSignal("$50");
    const [perDay, setPerDay] = createSignal("1,000");
    const [streakBonus, setStreakBonus] = createSignal(true);
    return (
      <DailyRewardsPage
        dollars={dollars()}
        estimateCoins="50 million $HARBOR"
        estimateDuration={
          streakBonus()
            ? "Lasts 100 daily members about 6 months"
            : "Lasts 100 daily members about 16 months"
        }
        onBack={noop}
        onContinue={noop}
        onDollarsInput={setDollars}
        onPerDayInput={setPerDay}
        onSkip={noop}
        onStreakBonusChange={setStreakBonus}
        perDay={perDay()}
        streakBonus={streakBonus()}
        symbol="HARBOR"
      />
    );
  }),
};

export const DailyRewardsBonusOff: Story = {
  name: "Daily rewards, bonus off (planned)",
  render: withCoinRail(() => (
    <DailyRewardsPage
      dollars="$50"
      estimateCoins="50 million $HARBOR"
      estimateDuration="Lasts 100 daily members about 16 months"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      perDay="1,000"
      streakBonus={false}
      symbol="HARBOR"
    />
  )),
};

export const DailyRewardsAmountWrong: Story = {
  name: "Daily rewards, amount wrong (planned)",
  render: withCoinRail(() => (
    <DailyRewardsPage
      dollars="$0"
      error="amount"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      perDay="1,000"
      streakBonus
      symbol="HARBOR"
    />
  )),
};

export const DailyRewardsLoading: Story = {
  name: "Daily rewards, result loading (planned)",
  render: withCoinRail(() => (
    <DailyRewardsPage
      dollars="$50"
      estimateLoading
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      perDay="1,000"
      streakBonus
      symbol="HARBOR"
    />
  )),
};

export const AddMoneyEmpty: Story = {
  name: "Add money, empty wallet (planned)",
  render: withCoinRail(() => (
    <AddMoneyPage
      address={sampleAddress}
      inWallet="$0.00"
      missingDollars={51}
      onAddMoney={noop}
      onBack={noop}
      onSkip={noop}
    />
  )),
};

export const AddMoneyPartial: Story = {
  name: "Add money, part arrived (planned)",
  render: withCoinRail(() => (
    <AddMoneyPage
      address={sampleAddress}
      inWallet="$20.00"
      missingDollars={31}
      onAddMoney={noop}
      onBack={noop}
      onSkip={noop}
    />
  )),
};

export const AddMoneyCopyAddress: Story = {
  name: "Add money, copy address (planned)",
  render: withCoinRail(() => (
    <AddMoneyPage
      address={sampleAddress}
      canAddMoney={false}
      inWallet="$0.00"
      missingDollars={51}
      onBack={noop}
      onSkip={noop}
    />
  )),
};

export const CreateCoinReady: Story = {
  name: "Create your coin, ready (planned)",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      feeLabel="About $0.60"
      name="Harbor Lights"
      onApprove={noop}
      onBack={noop}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinOneMoment: Story = {
  name: "Create your coin, one moment (planned)",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      approving
      feeLabel="About $0.60"
      name="Harbor Lights"
      onApprove={noop}
      onBack={noop}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinNotApproved: Story = {
  name: "Create your coin, not approved (planned)",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      error="not-approved"
      feeLabel="About $0.60"
      name="Harbor Lights"
      onApprove={noop}
      onBack={noop}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinPriceChanged: Story = {
  name: "Create your coin, price changed (planned)",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      error="price-changed"
      feeLabel="About $0.60"
      name="Harbor Lights"
      onApprove={noop}
      onBack={noop}
      putInLabel="$50.00"
      rewardsLabel="49 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinFailed: Story = {
  name: "Create your coin, failed (planned)",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      error="failed"
      feeLabel="About $0.60"
      name="Harbor Lights"
      onApprove={noop}
      onBack={noop}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CoinIsLive: Story = {
  name: "Coin is live (planned)",
  render: () => <CoinLivePage coinsLabel="50 million" onDone={noop} symbol="HARBOR" />,
};
