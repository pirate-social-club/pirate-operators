import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import coinAddressQrUrl from "./coin-address-qr.svg";
import harborCoinUrl from "./coin-harbor.svg";
import {
  formatCoinEstimateHeadline,
  formatCoinFee,
} from "./coin-locale.ts";
import {
  AddMoneyPage,
  COIN_SETUP_STEPS,
  CoinLivePage,
  CoinSettingsPage,
  CoinUnconfirmedPage,
  CoinUnavailablePage,
  CreateCoinApprovalPage,
  DailyRewardsPage,
  YourCoinPage,
} from "./coin-pages.tsx";
import { SetupNav } from "./setup-shell.tsx";

// Community coin setup and Settings screens (Paper board a2E8K, Flows/Rewards/Coin).
// Sample Harbor Lights / HARBOR assets stay in Storybook only; production pages
// never fall back to example pictures or QR codes.
const meta = {
  title: "Wizard/Screens/Coin (planned)",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};
const sampleAddress = "0xfa170000000000000000000000000000000014b1";
const sampleSigner = "0x1212000000000000000000000000000000003434";
const withCoinRail = (render: () => ReturnType<typeof YourCoinPage>) => () => (
  <SetupNav value={{ steps: COIN_SETUP_STEPS }}>{render()}</SetupNav>
);

export const YourCoin: Story = {
  name: "Your coin",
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
        pictureSrc={harborCoinUrl}
        symbol={symbol()}
      />
    );
  }),
};

export const YourCoinNameMissing: Story = {
  name: "Your coin, name missing",
  render: withCoinRail(() => (
    <YourCoinPage
      name=""
      nameError="empty"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      pictureSrc={harborCoinUrl}
      symbol="HARBOR"
    />
  )),
};

export const YourCoinSymbolWrong: Story = {
  name: "Your coin, symbol wrong",
  render: withCoinRail(() => (
    <YourCoinPage
      name="Harbor Lights"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      pictureSrc={harborCoinUrl}
      symbol="H"
      symbolError="invalid"
    />
  )),
};

export const YourCoinArabic: Story = {
  name: "Your coin, Arabic",
  render: withCoinRail(() => (
    <YourCoinPage
      locale="ar"
      name="أضواء الميناء"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      symbol="HARBOR"
    />
  )),
};

export const DailyRewards: Story = {
  name: "Daily rewards",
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
        pictureSrc={harborCoinUrl}
        streakBonus={streakBonus()}
        symbol="HARBOR"
      />
    );
  }),
};

export const DailyRewardsBonusOff: Story = {
  name: "Daily rewards, bonus off",
  render: withCoinRail(() => (
    <DailyRewardsPage
      dollars="$50"
      estimateCoins="50 million $HARBOR"
      estimateDuration="Lasts 100 daily members about 16 months"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      perDay="1,000"
      pictureSrc={harborCoinUrl}
      streakBonus={false}
      symbol="HARBOR"
    />
  )),
};

export const DailyRewardsAmountWrong: Story = {
  name: "Daily rewards, amount wrong",
  render: withCoinRail(() => (
    <DailyRewardsPage
      dollars="$0"
      error="amount"
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      perDay="1,000"
      pictureSrc={harborCoinUrl}
      streakBonus
      symbol="HARBOR"
    />
  )),
};

export const DailyRewardsLoading: Story = {
  name: "Daily rewards, result loading",
  render: withCoinRail(() => (
    <DailyRewardsPage
      dollars="$50"
      estimateLoading
      onBack={noop}
      onContinue={noop}
      onSkip={noop}
      perDay="1,000"
      pictureSrc={harborCoinUrl}
      streakBonus
      symbol="HARBOR"
    />
  )),
};

export const AddMoneyEmpty: Story = {
  name: "Add money, empty wallet",
  render: withCoinRail(() => (
    <AddMoneyPage
      address={sampleAddress}
      inWallet="$0.00"
      missingDollars={51}
      onAddMoney={noop}
      onBack={noop}
      onSkip={noop}
      qrSrc={coinAddressQrUrl}
    />
  )),
};

export const AddMoneyPartial: Story = {
  name: "Add money, part arrived",
  render: withCoinRail(() => (
    <AddMoneyPage
      address={sampleAddress}
      inWallet="$20.00"
      missingDollars={31}
      onAddMoney={noop}
      onBack={noop}
      onSkip={noop}
      qrSrc={coinAddressQrUrl}
    />
  )),
};

export const AddMoneyCopyAddress: Story = {
  name: "Add money, copy address",
  render: withCoinRail(() => (
    <AddMoneyPage
      address={sampleAddress}
      canAddMoney={false}
      inWallet="$0.00"
      missingDollars={51}
      networkLabel="MegaETH testnet"
      onBack={noop}
      onSkip={noop}
    />
  )),
};

export const CreateCoinReady: Story = {
  name: "Create your coin, ready",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      feeLabel="About $0.60"
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onApprove={noop}
      onBack={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinOneMoment: Story = {
  name: "Create your coin, one moment",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      approving
      feeLabel="About $0.60"
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onApprove={noop}
      onBack={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinNotApproved: Story = {
  name: "Create your coin, not approved",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      error="not-approved"
      feeLabel="About $0.60"
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onApprove={noop}
      onBack={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinPriceChanged: Story = {
  name: "Create your coin, price changed",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      error="price-changed"
      feeLabel="About $0.64"
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onApprove={noop}
      onBack={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel="49 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinNotReady: Story = {
  name: "Create your coin, not ready yet",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      error="not-ready"
      feeLabel="About $0.60"
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onApprove={noop}
      onBack={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinFailed: Story = {
  name: "Create your coin, failed",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      error="failed"
      feeLabel="About $0.60"
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onApprove={noop}
      onBack={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel="50 million $HARBOR"
      symbol="HARBOR"
    />
  )),
};

export const CreateCoinTermsUnknown: Story = {
  name: "Create your coin, fee or estimate unknown",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      feeLabel="Couldn’t check"
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onBack={noop}
      onRetryTerms={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel="Couldn’t check"
      symbol="HARBOR"
      termsUnknown
    />
  )),
};

export const CreateCoinArabic: Story = {
  name: "Create your coin, Arabic",
  render: withCoinRail(() => (
    <CreateCoinApprovalPage
      count="5 من 5"
      feeLabel={formatCoinFee(0.6, "ar")}
      locale="ar"
      name="أضواء الميناء"
      networkLabel="شبكة MegaETH التجريبية"
      onApprove={noop}
      onBack={noop}
      ownerAddress={sampleAddress}
      putInLabel="$50.00"
      rewardsLabel={formatCoinEstimateHeadline(50_000_000, "HARBOR", "ar")}
      symbol="HARBOR"
    />
  )),
};

export const CoinUnconfirmed: Story = {
  name: "Checking your coin, unresolved attempt",
  render: () => (
    <CoinUnconfirmedPage
      code="launch_time_missing"
      onCheckAgain={noop}
      onLeave={noop}
    />
  ),
};

export const CoinUnconfirmedArabic: Story = {
  name: "Checking your coin, Arabic",
  render: () => (
    <CoinUnconfirmedPage
      code="coin_unavailable"
      locale="ar"
      onCheckAgain={noop}
      onLeave={noop}
    />
  ),
};

export const CoinIsLive: Story = {
  name: "Coin is live",
  render: () => (
    <CoinLivePage
      coinsLabel="50 million"
      onDone={noop}
      pictureSrc={harborCoinUrl}
      symbol="HARBOR"
    />
  ),
};

export const CoinSettingsLive: Story = {
  name: "Coin settings, live",
  render: () => (
    <CoinSettingsPage
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onBack={noop}
      onSaveRules={noop}
      ownerAddress={sampleAddress}
      perDay="1,000"
      pictureSrc={harborCoinUrl}
      signerAddress={sampleSigner}
      stockDuration="Lasts 100 daily members about 6 months"
      stockHeadline="50 million $HARBOR"
      streakBonus
      symbol="HARBOR"
    />
  ),
};

export const CoinSettingsFeeEmpty: Story = {
  name: "Coin settings, fee account empty",
  render: () => (
    <CoinSettingsPage
      feeAccountEmpty
      name="Harbor Lights"
      networkLabel="MegaETH testnet"
      onBack={noop}
      onSaveRules={noop}
      ownerAddress={sampleAddress}
      perDay="1,000"
      signerAddress={sampleSigner}
      stockDuration="Lasts 100 daily members about 6 months"
      stockHeadline="50 million $HARBOR"
      streakBonus
      symbol="HARBOR"
    />
  ),
};

export const CoinSettingsLiveArabic: Story = {
  name: "Coin settings, live Arabic",
  render: () => (
    <CoinSettingsPage
      feeAccountEmpty
      locale="ar"
      name="أضواء الميناء"
      networkLabel="شبكة MegaETH التجريبية"
      onBack={noop}
      onSaveRules={noop}
      ownerAddress={sampleAddress}
      perDay="1,000"
      pictureSrc={harborCoinUrl}
      signerAddress={sampleSigner}
      stockDuration="تكفي 100 عضو يومياً لنحو 6 شهراً"
      stockHeadline={formatCoinEstimateHeadline(50_000_000, "HARBOR", "ar")}
      streakBonus
      symbol="HARBOR"
    />
  ),
};

export const CoinSettingsUnavailable: Story = {
  name: "Coin settings, unavailable",
  render: () => (
    <CoinUnavailablePage code="coin_key_missing" onBack={noop} />
  ),
};

export const CoinSettingsUnavailableArabic: Story = {
  name: "Coin settings, unavailable Arabic",
  render: () => (
    <CoinUnavailablePage code="coin_key_missing" locale="ar" onBack={noop} />
  ),
};
