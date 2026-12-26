// Post-activity community coin streak and earned-coins screens.
// Reference: Paper board a2E8K (Flows/Rewards/Coin).
import { createEffect, createSignal, For, Show } from "solid-js";
import type { CoinCompletionResult } from "../api-contract.ts";
import { IconFire, Type, cn } from "../design-system.ts";
import { liveStatusLocaleAttrs } from "../live-status-locale.ts";
import type { LocaleCode } from "../locale.ts";
import { ActivityFooter } from "./activity-footer.tsx";
import { LearningActivityFrame } from "./learning-activity-frame.tsx";
import harborCoinUrl from "../wallet/established/assets/harbor-coin.svg";
import {
  coinWalletMessage,
  coinWeekDays,
  type CoinWalletKey,
} from "../wallet/established/coin-wallet-locale.ts";

/** Whole coin count written out: "1,000", "1,300", "6,600". */
export function formatWholeCoins(amount: number): string {
  return Math.floor(amount).toLocaleString("en");
}

/** Compact coin count for pills and lists: "1k", "5k", "20k". */
export function formatCompactCoins(amount: number): string {
  if (amount >= 1000) {
    const tenths = Math.floor(amount / 100) / 10;
    return `${tenths}k`;
  }
  return formatWholeCoins(amount);
}

/** Site URL for a coin's immutable JPEG picture, or null when missing. */
export function coinPictureUrl(pictureHash: string | null | undefined): string | null {
  return pictureHash && /^[0-9a-f]{64}$/.test(pictureHash)
    ? `/api/coin/picture/${pictureHash}`
    : null;
}

/** Coins promised for tomorrow, including tomorrow's streak bonus when it lands
 * on the very next day (for example day 6 showing day 7's daily + bonus). */
export function coinTomorrowTotal(
  result: Pick<CoinCompletionResult, "tomorrow" | "streak" | "nextBonus">,
): number {
  return (
    result.tomorrow +
    (result.nextBonus && result.nextBonus.day === result.streak + 1
      ? result.nextBonus.coins
      : 0)
  );
}

export interface ActivityStreakScreenProps {
  readonly streakDays: number;
  readonly symbol: string;
  /** Server-reported Monday-to-Sunday completion flags; omitted when unavailable. */
  readonly week?: readonly boolean[];
  /** Bonus earned today (for example 5,000 on day 7 or 20,000 on day 30). */
  readonly bonusToday?: number;
  /** Upcoming bonus shown when today is not a bonus day. */
  readonly nextBonus?: Readonly<{ day: number; coins: number }>;
  readonly locale?: LocaleCode;
  readonly onContinue?: () => void;
}

export function ActivityStreakScreen(props: ActivityStreakScreenProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey, values?: Record<string, string>) =>
    coinWalletMessage(locale(), key, values);
  const week = () => (props.week?.length === 7 ? props.week : undefined);
  const pillText = () => {
    if (props.bonusToday) {
      return `+${formatCompactCoins(props.bonusToday)} $${props.symbol}`;
    }
    if (props.nextBonus) {
      return t("dayBonus", {
        amount: formatCompactCoins(props.nextBonus.coins),
        day: String(props.nextBonus.day),
        symbol: props.symbol,
      });
    }
    return undefined;
  };

  return (
    <div class="contents" dir={attrs().dir} lang={attrs().lang}>
      <LearningActivityFrame
        ariaLabel={t("streak")}
        as="main"
        footer={
          <ActivityFooter
            onPrimaryAction={props.onContinue}
            primaryLabel={t("continue")}
          />
        }
      >
        <div class="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 px-4 py-10 text-center sm:px-6">
          <div
            aria-hidden="true"
            class="grid size-24 shrink-0 place-items-center rounded-full bg-warning/15 text-warning"
          >
            <IconFire class="size-14" filled />
          </div>
          <div class="flex flex-col items-center">
            <h1
              aria-label={t("streakAria", { count: String(props.streakDays) })}
              class="text-[64px] font-bold leading-[72px] tracking-[-0.03em] tabular-nums text-foreground"
              dir="ltr"
            >
              {props.streakDays}
            </h1>
            <p aria-hidden="true" class="text-lg font-semibold leading-[26px] text-foreground">
              {t("dayStreak")}
            </p>
          </div>
          <Show when={week()}>
            {(days) => (
              <div
                aria-label={t("weekProgress", {
                  count: String(days().filter(Boolean).length),
                })}
                class="flex w-full max-w-[320px] justify-between"
                role="group"
              >
                <For each={coinWeekDays(locale())}>
                  {(label, index) => (
                    <div class="flex flex-col items-center gap-2">
                      <span aria-hidden="true" class="text-sm leading-5 text-muted-foreground">
                        {label}
                      </span>
                      <span
                        aria-hidden="true"
                        class={cn(
                          "size-7 shrink-0 rounded-full",
                          days()[index()]
                            ? "bg-warning"
                            : "border border-border",
                        )}
                      />
                    </div>
                  )}
                </For>
              </div>
            )}
          </Show>
          <Show when={pillText()}>
            {(pill) => (
              <p
                class="rounded-full bg-warning/15 px-3.5 py-1.5 text-sm font-semibold leading-5 text-warning"
                dir={props.bonusToday ? "ltr" : undefined}
              >
                {pill()}
              </p>
            )}
          </Show>
        </div>
      </LearningActivityFrame>
    </div>
  );
}

export interface ActivityCoinsScreenProps {
  readonly symbol: string;
  /** Pass null when a live coin has no picture; omit in sample stories to keep the default mark. */
  readonly coinImageSrc?: string | null;
  readonly coinsEarned: number;
  readonly tomorrowCoins?: number;
  /** True when today's daily coin pool has run out. */
  readonly emptyToday?: boolean;
  /** False when the community turned streaks off; omits the streak reassurance line when empty. */
  readonly streakEnabled?: boolean;
  /** Secondary footer button, e.g. "Study again" or "Sing again". Omit for Dance. */
  readonly againLabel?: string;
  readonly locale?: LocaleCode;
  readonly onAgain?: () => void;
  readonly onDone?: () => void;
}

export function ActivityCoinsScreen(props: ActivityCoinsScreenProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey, values?: Record<string, string>) =>
    coinWalletMessage(locale(), key, values);
  const imageSrc = () =>
    props.coinImageSrc === undefined ? harborCoinUrl : props.coinImageSrc;
  const [imageFailed, setImageFailed] = createSignal(false);
  createEffect(imageSrc, () => {
    setImageFailed(false);
  });
  const monogram = () => props.symbol.trim().slice(0, 1).toUpperCase() || "$";

  return (
    <div class="contents" dir={attrs().dir} lang={attrs().lang}>
      <LearningActivityFrame
        ariaLabel={t("coinsEarnedAria")}
        as="main"
        footer={
          <ActivityFooter
            onPrimaryAction={props.onDone}
            onSecondaryAction={props.onAgain}
            primaryLabel={t("done")}
            results={Boolean(props.againLabel)}
            secondaryLabel={props.againLabel}
          />
        }
      >
        <div class="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 px-4 py-10 text-center sm:px-6">
          <span class="grid size-24 shrink-0 place-items-center overflow-hidden rounded-full border border-border-soft bg-warning/15 text-warning">
            <Show
              when={!imageFailed() ? imageSrc() : null}
              fallback={
                <span aria-hidden="true" class="text-3xl font-bold leading-none">
                  {monogram()}
                </span>
              }
            >
              {(src) => (
                <img
                  alt=""
                  class="size-full object-cover"
                  onError={() => setImageFailed(true)}
                  src={src()}
                />
              )}
            </Show>
          </span>
          <Show
            when={!props.emptyToday}
            fallback={
              <div class="flex flex-col items-center gap-2">
                <Type
                  as="h1"
                  class="text-[32px] font-semibold leading-10 tracking-[-0.025em]"
                  variant="h1"
                >
                  {t("noCoinsLeftToday")}
                </Type>
                <Show when={props.streakEnabled !== false}>
                  <Type as="p" class="text-muted-foreground" variant="body">
                    {t("streakGoesOn")}
                  </Type>
                </Show>
              </div>
            }
          >
            <div class="flex flex-col items-center">
              <h1
                aria-label={t("earnedAria", {
                  amount: formatWholeCoins(props.coinsEarned),
                  symbol: props.symbol,
                })}
                class="text-[64px] font-bold leading-[72px] tracking-[-0.03em] tabular-nums text-foreground"
                dir="ltr"
              >
                {formatWholeCoins(props.coinsEarned)}
              </h1>
              <p aria-hidden="true" class="text-lg font-semibold leading-[26px] text-foreground">
                {t("symbolEarned", { symbol: props.symbol })}
              </p>
            </div>
            <Show when={props.tomorrowCoins !== undefined}>
              <p class="rounded-full bg-warning/15 px-3.5 py-1.5 text-sm font-semibold leading-5 text-warning">
                {t("tomorrowAmount", {
                  amount: formatWholeCoins(props.tomorrowCoins!),
                })}
              </p>
            </Show>
          </Show>
        </div>
      </LearningActivityFrame>
    </div>
  );
}
