// Community coin Wallet, Coin detail, and Streak views.
// Reference: Paper board a2E8K (Flows/Rewards/Coin). Planned display
// components; production does not import this module yet.
import type { JSX } from "@solidjs/web";
import { For, Show, createSignal } from "solid-js";
import {
  FlatTabBar,
  FlatTabButton,
  IconArrowCounterClockwise,
  IconArrowDown,
  IconArrowLeft,
  IconArrowUp,
  IconButton,
  IconCaretRight,
  IconFire,
  Type,
  cn,
} from "../../design-system.ts";
import { liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import type { LocaleCode } from "../../locale.ts";
import { AppSidebar, SidebarContent, type SidebarItem } from "../../shell/reference/app-sidebar.tsx";
import { MobileFooterNav } from "../../shell/reference/mobile-footer-nav.tsx";
import { formatCompactCoins } from "../../ui/coin-activity-reward.tsx";
import ethIconUrl from "./assets/eth.svg";
import harborCoinUrl from "./assets/harbor-coin.svg";
import usdmIconUrl from "./assets/usdm.svg";
import { coinWalletMessage, type CoinWalletKey } from "./coin-wallet-locale.ts";

export type CoinTokenKind = "coin" | "usdm" | "eth";

export interface CoinWalletToken {
  readonly id: string;
  readonly kind: CoinTokenKind;
  readonly symbol: string;
  readonly name: string;
  readonly amount: string;
  readonly usdValue: string;
  readonly hasBalance: boolean;
}

export interface CoinActivityItem {
  readonly id: string;
  readonly kind: "study" | "karaoke" | "dance" | "sent";
  readonly dateLabel?: string;
  readonly dateKey?: "today" | "yesterday";
  readonly amountLabel: string;
  readonly positive: boolean;
}

const TOKEN_ICONS: Record<CoinTokenKind, string> = {
  coin: harborCoinUrl,
  usdm: usdmIconUrl,
  eth: ethIconUrl,
};

export function CoinTokenIcon(props: {
  kind: CoinTokenKind;
  size: "xs" | "sm" | "md" | "lg";
  src?: string;
}) {
  const sizeClass = () => {
    switch (props.size) {
      case "xs":
        return "size-6";
      case "sm":
        return "size-7";
      case "md":
        return "size-10";
      case "lg":
        return "size-16";
    }
  };
  return (
    <span
      class={cn(
        "block shrink-0 overflow-hidden rounded-full",
        props.kind === "coin" && "border border-border-soft",
        sizeClass(),
      )}
    >
      <img
        alt=""
        aria-hidden="true"
        class="size-full object-cover"
        draggable={false}
        src={props.src ?? TOKEN_ICONS[props.kind]}
      />
    </span>
  );
}

export function SwapArrowsIcon(props: { class?: string }) {
  return (
    <svg
      aria-hidden="true"
      class={cn("shrink-0 rtl:-scale-x-100", props.class ?? "size-5")}
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
      stroke-width="20"
      viewBox="0 0 256 256"
    >
      <path d="M176 168H40m36-36-36 36 36 36M80 88h136m-36-36 36 36-36 36" />
    </svg>
  );
}

function ActionTile(props: {
  icon: JSX.Element;
  label: string;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      class="flex h-[68px] min-w-0 flex-1 flex-col items-center justify-center gap-1.5 rounded-lg bg-secondary text-sm font-medium leading-5 text-foreground transition-colors hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      disabled={props.disabled}
      onClick={() => props.onClick?.()}
      type="button"
    >
      {props.icon}
      <span>{props.label}</span>
    </button>
  );
}

function ActivityRows(props: {
  items: readonly CoinActivityItem[];
  locale: LocaleCode;
}) {
  const t = (key: CoinWalletKey) => coinWalletMessage(props.locale, key);
  const titleOf = (kind: CoinActivityItem["kind"]) => {
    switch (kind) {
      case "study":
        return t("study");
      case "karaoke":
        return t("karaoke");
      case "dance":
        return t("dance");
      case "sent":
        return t("sentActivity");
    }
  };
  const dateOf = (item: CoinActivityItem) =>
    item.dateKey ? t(item.dateKey) : (item.dateLabel ?? "");
  return (
    <ul class="flex w-full flex-col">
      <For each={props.items}>
        {(item) => (
          <li class="flex min-h-16 items-center justify-between gap-3 py-3">
            <div class="flex min-w-0 flex-1 flex-col">
              <span class="font-semibold leading-6 text-foreground">
                {titleOf(item.kind)}
              </span>
              <span class="text-sm leading-5 text-muted-foreground">
                {dateOf(item)}
              </span>
            </div>
            <span
              class={cn(
                "shrink-0 font-semibold leading-6 tabular-nums",
                item.positive ? "text-success" : "text-muted-foreground",
              )}
              dir="ltr"
            >
              {item.amountLabel}
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

const SHELL_ITEMS: readonly SidebarItem[] = [
  { id: "home", label: "For You", href: "/#/", iconKind: "home" },
  { id: "songs", label: "Your songs", href: "/#/songs", iconKind: "songs" },
  { id: "wallet", label: "Wallet", href: "/wallet", iconKind: "wallet" },
  { id: "notifications", label: "Notifications", href: "/#/notifications", iconKind: "notifications" },
  { id: "profile", label: "Profile", href: "/#/account", iconKind: "profile" },
];

export interface CoinWalletScreenProps {
  readonly totalUsd: string;
  readonly tokens: readonly CoinWalletToken[];
  readonly activity?: readonly CoinActivityItem[];
  readonly locale?: LocaleCode;
  readonly withShell?: boolean;
  readonly onRefresh?: () => void;
  readonly onReceive?: () => void;
  readonly onSend?: () => void;
  readonly onSelectToken?: (token: CoinWalletToken) => void;
}

export function CoinWalletScreen(props: CoinWalletScreenProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey) => coinWalletMessage(locale(), key);
  const [tab, setTab] = createSignal<"tokens" | "activity">("tokens");
  const canSend = () => props.tokens.some((token) => token.hasBalance);
  const noop = () => {};

  const body = () => (
    <main
      class="mx-auto flex w-full max-w-[640px] flex-col gap-5 px-4 py-5 md:px-6 md:py-10"
      dir={attrs().dir}
      lang={attrs().lang}
    >
      <header class="flex items-center justify-between gap-3">
        <Type as="h1" variant="h2">
          {t("wallet")}
        </Type>
        <IconButton
          aria-label={t("refresh")}
          class="-me-2 text-muted-foreground"
          onClick={() => props.onRefresh?.()}
          variant="ghost"
        >
          <IconArrowCounterClockwise class="size-5 -scale-x-100" />
        </IconButton>
      </header>

      <section
        aria-label={t("wallet")}
        class="flex flex-col gap-5 rounded-xl bg-card p-5"
      >
        <p class="text-start text-[40px] font-bold leading-[48px] tracking-[-0.02em] tabular-nums text-foreground">
          <span dir="ltr">{props.totalUsd}</span>
        </p>
        <div class="flex gap-3">
          <ActionTile
            icon={<IconArrowDown class="size-5" />}
            label={t("receive")}
            onClick={props.onReceive}
          />
          <ActionTile
            disabled={!canSend()}
            icon={<IconArrowUp class="size-5" />}
            label={t("send")}
            onClick={props.onSend}
          />
        </div>
      </section>

      <FlatTabBar class="w-full" columns={2}>
        <FlatTabButton
          active={tab() === "tokens"}
          onClick={() => setTab("tokens")}
        >
          {t("tokens")}
        </FlatTabButton>
        <FlatTabButton
          active={tab() === "activity"}
          onClick={() => setTab("activity")}
        >
          {t("activity")}
        </FlatTabButton>
      </FlatTabBar>

      <Show
        when={tab() === "tokens"}
        fallback={
          <ActivityRows items={props.activity ?? []} locale={locale()} />
        }
      >
        <ul class="flex w-full flex-col">
          <For each={props.tokens}>
            {(token) => (
              <li>
                <button
                  class="flex min-h-16 w-full items-center gap-3 rounded-lg py-3 text-start transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => props.onSelectToken?.(token)}
                  type="button"
                >
                  <CoinTokenIcon kind={token.kind} size="md" />
                  <span class="flex min-w-0 flex-1 flex-col">
                    <span class="font-semibold leading-6 text-foreground">
                      {token.symbol}
                    </span>
                    <span class="truncate text-sm leading-5 text-muted-foreground">
                      {token.name}
                    </span>
                  </span>
                  <span class="flex shrink-0 flex-col items-end tabular-nums">
                    <span class="font-semibold leading-6 text-foreground" dir="ltr">
                      {token.amount}
                    </span>
                    <span class="text-sm leading-5 text-muted-foreground" dir="ltr">
                      {token.usdValue}
                    </span>
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </main>
  );

  return (
    <Show
      when={props.withShell !== false}
      fallback={
        <div class="min-h-dvh bg-background text-foreground">{body()}</div>
      }
    >
      <div class="min-h-screen bg-background text-foreground" dir={attrs().dir}>
        <div class="flex min-h-screen">
          <div class="hidden md:block">
            <AppSidebar
              accountControl={{
                avatarSeed: "harbor.pirate",
                displayName: "harbor.pirate",
                label: "Profile",
                onClick: noop,
                subtitle: "Harbor Collective",
              }}
              activeItemId="wallet"
              ariaLabel="Navigation"
              class="sticky top-0 hidden h-dvh md:flex"
              communities={[]}
              onHomeClick={noop}
              onNavigate={noop}
              primaryItems={SHELL_ITEMS}
            />
          </div>
          <SidebarContent class="min-h-[100dvh] bg-background pb-20 md:min-h-screen md:pb-0">
            {body()}
            <MobileFooterNav
              accountHandle="harbor.pirate"
              activeItem="wallet"
              avatarFallback="harbor.pirate"
              class="md:hidden"
              forceMobile
              labels={{
                home: "For You",
                notifications: "Notifications",
                profile: "Profile",
                songs: "Your songs",
                wallet: "Wallet",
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
    </Show>
  );
}

export interface CoinDetailScreenProps {
  readonly symbol: string;
  readonly balanceLabel: string;
  readonly usdValue: string;
  readonly zeroBalance?: boolean;
  readonly streakDays: number;
  readonly activity: readonly CoinActivityItem[];
  readonly locale?: LocaleCode;
  readonly onBack?: () => void;
  readonly onReceive?: () => void;
  readonly onSend?: () => void;
  readonly onSwap?: () => void;
  readonly onStreak?: () => void;
  readonly children?: JSX.Element;
}

export function CoinDetailScreen(props: CoinDetailScreenProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey, values?: Record<string, string>) =>
    coinWalletMessage(locale(), key, values);
  const streakLabel = () =>
    props.streakDays === 1
      ? t("daySingle")
      : t("daysCount", { count: String(props.streakDays) });

  return (
    <div class="min-h-dvh bg-background text-foreground" dir={attrs().dir} lang={attrs().lang}>
      <main class="mx-auto flex min-h-dvh w-full max-w-[640px] flex-col gap-6 px-4 pb-8 pt-2">
        <header class="flex h-12 items-center justify-between">
          <IconButton
            aria-label={t("back")}
            class="size-10 rounded-full border border-border-soft"
            onClick={() => props.onBack?.()}
            variant="ghost"
          >
            <IconArrowLeft class="size-5 rtl:rotate-180" />
          </IconButton>
          <Type as="h1" variant="h4">
            {props.symbol}
          </Type>
          <span aria-hidden="true" class="size-10 shrink-0" />
        </header>

        <section
          aria-label={props.symbol}
          class="flex flex-col items-center gap-4 pt-2 text-center"
        >
          <CoinTokenIcon kind="coin" size="lg" />
          <div class="flex flex-col items-center">
            <p
              class="text-[48px] font-bold leading-[56px] tracking-[-0.03em] tabular-nums text-foreground"
              dir="ltr"
            >
              {props.balanceLabel}
            </p>
            <p class="text-base leading-6 text-muted-foreground" dir="ltr">
              {props.usdValue}
            </p>
          </div>
        </section>

        <div class="flex w-full gap-3">
          <ActionTile
            icon={<IconArrowDown class="size-5" />}
            label={t("receive")}
            onClick={props.onReceive}
          />
          <ActionTile
            disabled={props.zeroBalance}
            icon={<IconArrowUp class="size-5" />}
            label={t("send")}
            onClick={props.onSend}
          />
          <ActionTile
            disabled={props.zeroBalance}
            icon={<SwapArrowsIcon class="size-5" />}
            label={t("swap")}
            onClick={props.onSwap}
          />
        </div>

        <button
          class="flex min-h-16 w-full items-center gap-3 rounded-2xl border border-border px-4 py-3 text-start transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => props.onStreak?.()}
          type="button"
        >
          <span class="flex-1 font-medium text-foreground">{t("streak")}</span>
          <span class="text-base text-muted-foreground">{streakLabel()}</span>
          <IconCaretRight
            aria-hidden="true"
            class="size-5 shrink-0 text-muted-foreground rtl:rotate-180"
          />
        </button>

        <section aria-label={t("activity")} class="flex w-full flex-col">
          <h2 class="text-sm font-medium leading-5 text-muted-foreground">
            {t("activity")}
          </h2>
          <ActivityRows items={props.activity} locale={locale()} />
        </section>
      </main>
      {props.children}
    </div>
  );
}

export interface CoinStreakScreenProps {
  readonly streakDays: number;
  readonly symbol: string;
  readonly dailyMin?: number;
  readonly dailyMax?: number;
  readonly locale?: LocaleCode;
  readonly onBack?: () => void;
}

export function CoinStreakScreen(props: CoinStreakScreenProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey, values?: Record<string, string>) =>
    coinWalletMessage(locale(), key, values);
  const minPerDay = () => (props.dailyMin ?? 1000).toLocaleString("en");
  const maxPerDay = () => (props.dailyMax ?? 2000).toLocaleString("en");
  const milestones = () => {
    const base = [7, 30, 60, 90];
    if (props.streakDays >= 90) {
      const next = (Math.floor(props.streakDays / 30) + 1) * 30;
      return [...base, next];
    }
    return base;
  };

  return (
    <div class="min-h-dvh bg-background text-foreground" dir={attrs().dir} lang={attrs().lang}>
      <main class="mx-auto flex min-h-dvh w-full max-w-[640px] flex-col gap-6 px-4 pb-8 pt-2">
        <header class="flex h-12 items-center justify-between">
          <IconButton
            aria-label={t("back")}
            class="size-10 rounded-full border border-border-soft"
            onClick={() => props.onBack?.()}
            variant="ghost"
          >
            <IconArrowLeft class="size-5 rtl:rotate-180" />
          </IconButton>
          <Type as="h1" variant="h4">
            {t("streak")}
          </Type>
          <span aria-hidden="true" class="size-10 shrink-0" />
        </header>

        <section
          aria-label={t("streak")}
          class="flex flex-col items-center gap-5 pt-4 text-center"
        >
          <div
            aria-hidden="true"
            class="grid size-24 shrink-0 place-items-center rounded-full bg-warning/15 text-warning"
          >
            <IconFire class="size-14" filled />
          </div>
          <div class="flex flex-col items-center">
            <p
              class="text-[64px] font-bold leading-[72px] tracking-[-0.03em] tabular-nums text-foreground"
              dir="ltr"
            >
              {props.streakDays}
            </p>
            <p class="text-lg font-semibold leading-[26px] text-foreground">
              {t("dayStreak")}
            </p>
          </div>
        </section>

        <div class="flex w-full flex-col divide-y divide-border-soft rounded-2xl border border-border">
          <div class="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
            <span class="font-medium text-foreground">{t("everyDay")}</span>
            <span class="text-base tabular-nums text-muted-foreground">
              {t("dayRange", { max: maxPerDay(), min: minPerDay() })}
            </span>
          </div>
          <For each={milestones()}>
            {(day) => {
              const reached = () => day <= props.streakDays;
              const rewardCoins = day === 7 ? 5000 : 20000;
              return (
                <div class="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
                  <span class="font-medium text-foreground">
                    {t("dayNumber", { day: String(day) })}
                  </span>
                  <Show
                    when={reached()}
                    fallback={
                      <span class="text-base tabular-nums text-muted-foreground" dir="ltr">
                        {formatCompactCoins(rewardCoins)} ${props.symbol}
                      </span>
                    }
                  >
                    <span class="text-base font-medium text-success">
                      {t("earned")}
                    </span>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>

        <p class="text-center text-sm leading-5 text-muted-foreground">
          {t("missDayNote")}
        </p>
      </main>
    </div>
  );
}
