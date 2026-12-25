import type { ParentProps } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { liveStatusLocaleAttrs } from "../live-status-locale.ts";
import type { LocaleCode } from "../locale.ts";
import {
  AppSidebar,
  SidebarContent,
  type SidebarItem,
} from "../shell/reference/app-sidebar.tsx";
import { MobileFooterNav } from "../shell/reference/mobile-footer-nav.tsx";
import { VerifySheet } from "../verification/verify-sheet.tsx";
import {
  CoinDetailScreen,
  CoinStreakScreen,
  CoinWalletScreen,
  type CoinActivityItem,
  type CoinWalletToken,
} from "./established/coin-wallet-view.tsx";

const meta = {
  title: "Wallet/Screens/Coin (planned)",
  tags: ["screen"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed Wallet, Coin detail, Streak, and palm-scan screens for the community coin (Paper board a2E8K, Flows/Rewards/Coin). Sample HARBOR / Harbor Lights data; production routes do not import these components yet.",
      },
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};

const SHELL_LABELS = {
  en: {
    ariaLabel: "Navigation",
    home: "For You",
    songs: "Your songs",
    wallet: "Wallet",
    notifications: "Notifications",
    profile: "Profile",
  },
  ar: {
    ariaLabel: "التنقل",
    home: "لك",
    songs: "أغانيك",
    wallet: "المحفظة",
    notifications: "الإشعارات",
    profile: "الملف الشخصي",
  },
} as const;

function WalletStoryShell(props: ParentProps<{ locale?: LocaleCode }>) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const labels = () => (locale() === "ar" ? SHELL_LABELS.ar : SHELL_LABELS.en);
  const items = (): readonly SidebarItem[] => [
    { id: "home", label: labels().home, href: "/#/", iconKind: "home" },
    { id: "songs", label: labels().songs, href: "/#/songs", iconKind: "songs" },
    { id: "wallet", label: labels().wallet, href: "/wallet", iconKind: "wallet" },
    {
      id: "notifications",
      label: labels().notifications,
      href: "/#/notifications",
      iconKind: "notifications",
    },
    { id: "profile", label: labels().profile, href: "/#/account", iconKind: "profile" },
  ];

  return (
    <div
      class="min-h-screen bg-background text-foreground"
      dir={attrs().dir}
      lang={attrs().lang}
    >
      <div class="flex min-h-screen">
        <div class="hidden md:block">
          <AppSidebar
            accountControl={{
              avatarSeed: "harbor.club",
              displayName: "harbor.club",
              label: labels().profile,
              onClick: noop,
              subtitle: "Harbor Lights",
            }}
            activeItemId="wallet"
            ariaLabel={labels().ariaLabel}
            class="sticky top-0 hidden h-dvh md:flex"
            communities={[]}
            onHomeClick={noop}
            onNavigate={noop}
            primaryItems={items()}
          />
        </div>
        <SidebarContent class="min-h-[100dvh] bg-background pb-20 md:min-h-screen md:pb-0">
          {props.children}
          <MobileFooterNav
            accountHandle="harbor.club"
            activeItem="wallet"
            avatarFallback="harbor.club"
            class="md:hidden"
            forceMobile
            labels={{
              home: labels().home,
              notifications: labels().notifications,
              primaryNavAriaLabel: labels().ariaLabel,
              profile: labels().profile,
              songs: labels().songs,
              wallet: labels().wallet,
            }}
            onHomeClick={noop}
            onNotificationsClick={noop}
            onProfileClick={noop}
            onSongsClick={noop}
            onWalletClick={noop}
            showNotifications
            signedIn
          />
        </SidebarContent>
      </div>
    </div>
  );
}

const harborToken: CoinWalletToken = {
  id: "harbor",
  kind: "coin",
  symbol: "HARBOR",
  name: "Harbor Lights",
  amount: "48,000",
  usdValue: "$0.05",
  hasBalance: true,
};

const allTokens: readonly CoinWalletToken[] = [
  {
    id: "usdm",
    kind: "usdm",
    symbol: "USDm",
    name: "MegaUSD",
    amount: "12.40",
    usdValue: "$12.40",
    hasBalance: true,
  },
  {
    id: "eth",
    kind: "eth",
    symbol: "ETH",
    name: "Ether",
    amount: "0.002",
    usdValue: "$3.05",
    hasBalance: true,
  },
  harborToken,
];

const coinAtZeroTokens: readonly CoinWalletToken[] = [
  allTokens[0]!,
  allTokens[1]!,
  {
    ...harborToken,
    amount: "0",
    usdValue: "$0.00",
    hasBalance: false,
  },
];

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

const zeroActivity: readonly CoinActivityItem[] = [
  { id: "z0", kind: "sent", dateKey: "today", amountLabel: "-48,000", positive: false },
  ...sampleActivity,
];

export const OnlyTheCoin: Story = {
  name: "Wallet, only the coin (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <WalletStoryShell>
      <CoinWalletScreen
        activity={sampleActivity}
        onReceive={noop}
        onRefresh={noop}
        onSelectToken={noop}
        onSend={noop}
        tokens={[harborToken]}
        totalUsd="$0.05"
      />
    </WalletStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "Wallet" })).toBeVisible();
    await expect(canvas.getByText("HARBOR")).toBeVisible();
    await expect(canvas.getByText("48,000")).toBeVisible();
  },
};

export const TokensPhone: Story = {
  name: "Wallet, tokens on phone (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <WalletStoryShell>
      <CoinWalletScreen
        activity={sampleActivity}
        onReceive={noop}
        onRefresh={noop}
        onSelectToken={noop}
        onSend={noop}
        tokens={allTokens}
        totalUsd="$15.50"
      />
    </WalletStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("$15.50")).toBeVisible();
    await expect(canvas.getByText("MegaUSD")).toBeVisible();
    await expect(canvas.getByText("HARBOR")).toBeVisible();
  },
};

export const TokensComputer: Story = {
  name: "Wallet, tokens on computer (planned)",
  render: () => (
    <WalletStoryShell>
      <CoinWalletScreen
        activity={sampleActivity}
        onReceive={noop}
        onRefresh={noop}
        onSelectToken={noop}
        onSend={noop}
        tokens={allTokens}
        totalUsd="$15.50"
      />
    </WalletStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("$15.50")).toBeVisible();
    await expect(canvas.getByText("MegaUSD")).toBeVisible();
  },
};

export const CoinAtZeroInWallet: Story = {
  name: "Wallet, coin at 0 after sending all (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <WalletStoryShell>
      <CoinWalletScreen
        activity={zeroActivity}
        onReceive={noop}
        onRefresh={noop}
        onSelectToken={noop}
        onSend={noop}
        tokens={coinAtZeroTokens}
        totalUsd="$15.45"
      />
    </WalletStoryShell>
  ),
};

export const CoinPage: Story = {
  name: "Coin page, with activity (planned)",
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
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "HARBOR" })).toBeVisible();
    await expect(canvas.getByText("48,000")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Swap" })).toBeEnabled();
  },
};

export const CoinPageAtZero: Story = {
  name: "Coin page, at 0 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinDetailScreen
      activity={zeroActivity}
      balanceLabel="0"
      onBack={noop}
      onReceive={noop}
      onSend={noop}
      onStreak={noop}
      onSwap={noop}
      streakDays={4}
      symbol="HARBOR"
      usdValue="$0.00"
      zeroBalance
    />
  ),
};

export const StreakDay4: Story = {
  name: "Streak page, day 4 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinStreakScreen onBack={noop} streakDays={4} symbol="HARBOR" />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "Streak" })).toBeVisible();
    await expect(canvas.getByText("5k $HARBOR")).toBeVisible();
  },
};

export const StreakDay100: Story = {
  name: "Streak page, day 100 (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <CoinStreakScreen onBack={noop} streakDays={100} symbol="HARBOR" />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("100")).toBeVisible();
    await expect(canvas.getByText("Day 120")).toBeVisible();
  },
};

export const PalmScanOverCoin: Story = {
  name: "Palm scan over coin page (planned)",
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
      <VerifySheet
        device="iphone"
        onBack={fn()}
        onCancel={fn()}
        onChoose={fn()}
        onClose={fn()}
        onOpenApp={fn()}
        onRetry={fn()}
        qrSrc="/storybook/sample-scan.svg"
        state={{ step: "scan", method: "palm" }}
      />
    </CoinDetailScreen>
  ),
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await expect(await body.findByRole("heading", { name: "Scan your palm" })).toBeVisible();
  },
};

export const TokensArabic: Story = {
  name: "Wallet, tokens in Arabic (planned)",
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => (
    <WalletStoryShell locale="ar">
      <CoinWalletScreen
        activity={arabicSampleActivity}
        locale="ar"
        onReceive={noop}
        onRefresh={noop}
        onSelectToken={noop}
        onSend={noop}
        tokens={allTokens}
        totalUsd="$15.50"
      />
    </WalletStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "المحفظة" })).toBeVisible();
  },
};

export const CoinPageArabic: Story = {
  name: "Coin page, Arabic (planned)",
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
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "HARBOR" })).toBeVisible();
    await expect(canvas.getByText("السلسلة")).toBeVisible();
  },
};
