// Community coin Wallet, Coin detail, and Streak views.
// Reference: Paper board a2E8K (Flows/Rewards/Coin).
import type { JSX } from "@solidjs/web";
import { createEffect, For, Show, createSignal } from "solid-js";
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
import { formatCompactCoins, formatWholeCoins } from "../../ui/coin-activity-reward.tsx";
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
  /** Optional custom icon URL; pass null for a live coin with no picture. */
  readonly iconSrc?: string | null;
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
  src?: string | null;
  fallbackSymbol?: string;
}) {
  const sizeClass = () => {
    switch (props.size) {
      case "xs":
        return "size-6 text-xs";
      case "sm":
        return "size-7 text-xs";
      case "md":
        return "size-10 text-base";
      case "lg":
        return "size-16 text-2xl";
    }
  };
  const resolvedSrc = () =>
    props.src === undefined ? TOKEN_ICONS[props.kind] : props.src;
  const [failed, setFailed] = createSignal(false);
  createEffect(resolvedSrc, () => {
    setFailed(false);
  });
  const monogram = () =>
    props.fallbackSymbol?.trim().slice(0, 1).toUpperCase() || "$";

  return (
    <span
      class={cn(
        "grid shrink-0 place-items-center overflow-hidden rounded-full",
        props.kind === "coin" && "border border-border-soft bg-warning/15 text-warning",
        sizeClass(),
      )}
    >
      <Show
        when={!failed() ? resolvedSrc() : null}
        fallback={
          <span aria-hidden="true" class="font-bold leading-none">
            {monogram()}
          </span>
        }
      >
        {(src) => (
          <img
            alt=""
            aria-hidden="true"
            class="size-full object-cover"
            draggable={false}
            onError={() => setFailed(true)}
            src={src()}
          />
        )}
      </Show>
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

export function ActivityRows(props: {
  items: readonly CoinActivityItem[];
  locale: LocaleCode;
  emptyMessage?: string;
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
    <Show
      when={props.items.length > 0}
      fallback={
        <Show when={props.emptyMessage}>
          {(empty) => (
            <p class="py-4 text-sm text-muted-foreground">{empty()}</p>
          )}
        </Show>
      }
    >
      <ul class="flex w-full flex-col">
        <For each={props.items}>
          {(item) => (
            <li class="flex min-h-16 items-center justify-between gap-3 py-3">
              <div class="flex min-w-0 flex-1 flex-col">
                <span class="font-semibold leading-6 text-foreground">
                  {titleOf(item.kind)}
                </span>
                <Show when={dateOf(item)}>
                  {(date) => (
                    <span class="text-sm leading-5 text-muted-foreground">
                      {date()}
                    </span>
                  )}
                </Show>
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
    </Show>
  );
}

export interface CoinWalletScreenProps {
  readonly totalUsd: string;
  readonly tokens: readonly CoinWalletToken[];
  readonly activity?: readonly CoinActivityItem[];
  readonly locale?: LocaleCode;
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

  return (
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
                  <CoinTokenIcon
                    fallbackSymbol={token.symbol}
                    kind={token.kind}
                    size="md"
                    src={token.iconSrc}
                  />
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
}

export interface CoinDetailScreenProps {
  readonly symbol: string;
  readonly coinImageSrc?: string | null;
  readonly balanceLabel: string;
  readonly usdValue: string;
  readonly zeroBalance?: boolean;
  readonly streakDays: number;
  readonly showStreak?: boolean;
  readonly activity: readonly CoinActivityItem[];
  readonly activityEmptyMessage?: string;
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
          <CoinTokenIcon
            fallbackSymbol={props.symbol}
            kind="coin"
            size="lg"
            src={props.coinImageSrc}
          />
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
          <Show when={props.onSend}>
            <ActionTile
              disabled={props.zeroBalance}
              icon={<IconArrowUp class="size-5" />}
              label={t("send")}
              onClick={props.onSend}
            />
          </Show>
          <Show when={props.onSwap}>
            <ActionTile
              disabled={props.zeroBalance}
              icon={<SwapArrowsIcon class="size-5" />}
              label={t("swap")}
              onClick={props.onSwap}
            />
          </Show>
        </div>

        <Show when={props.showStreak !== false}>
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
        </Show>

        <section aria-label={t("activity")} class="flex w-full flex-col">
          <h2 class="text-sm font-medium leading-5 text-muted-foreground">
            {t("activity")}
          </h2>
          <ActivityRows
            emptyMessage={props.activityEmptyMessage}
            items={props.activity}
            locale={locale()}
          />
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
  readonly streakEnabled?: boolean;
  readonly locale?: LocaleCode;
  readonly onBack?: () => void;
}

export function CoinStreakScreen(props: CoinStreakScreenProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey, values?: Record<string, string>) =>
    coinWalletMessage(locale(), key, values);
  const basePerDay = () => props.dailyMin ?? 1000;
  const minPerDay = () => formatWholeCoins(basePerDay());
  const maxPerDay = () => formatWholeCoins(props.dailyMax ?? basePerDay() * 2);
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
              {props.streakEnabled === false
                ? t("everyDayFixed", { amount: minPerDay() })
                : t("dayRange", { max: maxPerDay(), min: minPerDay() })}
            </span>
          </div>
          <Show when={props.streakEnabled !== false}>
            <For each={milestones()}>
              {(day) => {
                const reached = () => day <= props.streakDays;
                const rewardCoins = () =>
                  day === 7 ? basePerDay() * 5 : basePerDay() * 20;
                return (
                  <div class="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
                    <span class="font-medium text-foreground">
                      {t("dayNumber", { day: String(day) })}
                    </span>
                    <Show
                      when={reached()}
                      fallback={
                        <span class="text-base tabular-nums text-muted-foreground" dir="ltr">
                          {formatCompactCoins(rewardCoins())} ${props.symbol}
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
          </Show>
        </div>

        <Show when={props.streakEnabled !== false}>
          <p class="text-center text-sm leading-5 text-muted-foreground">
            {t("missDayNote")}
          </p>
        </Show>
      </main>
    </div>
  );
}
