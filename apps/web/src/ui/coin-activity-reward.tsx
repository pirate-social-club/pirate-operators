// Post-activity community coin streak and earned-coins screens.
// Reference: Paper board a2E8K (Flows/Rewards/Coin). Planned display component;
// production does not import this module yet.
import { For, Show } from "solid-js";
import { IconFire, Type, cn } from "../design-system.ts";
import { ActivityFooter } from "./activity-footer.tsx";
import { LearningActivityFrame } from "./learning-activity-frame.tsx";
import harborCoinUrl from "../wallet/established/assets/harbor-coin.svg";

const WEEK_DAYS = ["M", "T", "W", "T", "F", "S", "S"] as const;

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

export interface ActivityStreakScreenProps {
  readonly streakDays: number;
  readonly symbol: string;
  /** Server-reported Monday-to-Sunday completion flags; omitted when unavailable. */
  readonly week?: readonly boolean[];
  /** Bonus earned today (for example 5,000 on day 7 or 20,000 on day 30). */
  readonly bonusToday?: number;
  /** Upcoming bonus shown when today is not a bonus day. */
  readonly nextBonus?: Readonly<{ day: number; coins: number }>;
  readonly onContinue?: () => void;
}

export function ActivityStreakScreen(props: ActivityStreakScreenProps) {
  const week = () => (props.week?.length === 7 ? props.week : undefined);
  const pillText = () => {
    if (props.bonusToday) {
      return `+${formatCompactCoins(props.bonusToday)} $${props.symbol}`;
    }
    if (props.nextBonus) {
      return `Day ${props.nextBonus.day}: ${formatCompactCoins(props.nextBonus.coins)} $${props.symbol}`;
    }
    return undefined;
  };

  return (
    <LearningActivityFrame
      ariaLabel="Streak"
      as="main"
      footer={
        <ActivityFooter
          onPrimaryAction={props.onContinue}
          primaryLabel="Continue"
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
            aria-label={`${props.streakDays} day streak`}
            class="text-[64px] font-bold leading-[72px] tracking-[-0.03em] tabular-nums text-foreground"
          >
            {props.streakDays}
          </h1>
          <p aria-hidden="true" class="text-lg font-semibold leading-[26px] text-foreground">
            day streak
          </p>
        </div>
        <Show when={week()}>
          {(days) => (
            <div
              aria-label={`${days().filter(Boolean).length} of 7 days this week`}
              class="flex w-full max-w-[320px] justify-between"
              role="group"
            >
              <For each={WEEK_DAYS}>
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
            <p class="rounded-full bg-warning/15 px-3.5 py-1.5 text-sm font-semibold leading-5 text-warning">
              {pill()}
            </p>
          )}
        </Show>
      </div>
    </LearningActivityFrame>
  );
}

export interface ActivityCoinsScreenProps {
  readonly symbol: string;
  readonly coinImageSrc?: string;
  readonly coinsEarned: number;
  readonly tomorrowCoins?: number;
  /** True when today's daily coin pool has run out. */
  readonly emptyToday?: boolean;
  /** Secondary footer button, e.g. "Study again" or "Sing again". Omit for Dance. */
  readonly againLabel?: string;
  readonly onAgain?: () => void;
  readonly onDone?: () => void;
}

export function ActivityCoinsScreen(props: ActivityCoinsScreenProps) {
  return (
    <LearningActivityFrame
      ariaLabel="Coins earned"
      as="main"
      footer={
        <ActivityFooter
          onPrimaryAction={props.onDone}
          onSecondaryAction={props.onAgain}
          primaryLabel="Done"
          results={Boolean(props.againLabel)}
          secondaryLabel={props.againLabel}
        />
      }
    >
      <div class="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 px-4 py-10 text-center sm:px-6">
        <span class="block size-24 shrink-0 overflow-hidden rounded-full border border-border-soft">
          <img
            alt=""
            class="size-full object-cover"
            src={props.coinImageSrc ?? harborCoinUrl}
          />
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
                No coins left today
              </Type>
              <Type as="p" class="text-muted-foreground" variant="body">
                Your streak goes on.
              </Type>
            </div>
          }
        >
          <div class="flex flex-col items-center">
            <h1
              aria-label={`${formatWholeCoins(props.coinsEarned)} $${props.symbol} earned`}
              class="text-[64px] font-bold leading-[72px] tracking-[-0.03em] tabular-nums text-foreground"
            >
              {formatWholeCoins(props.coinsEarned)}
            </h1>
            <p aria-hidden="true" class="text-lg font-semibold leading-[26px] text-foreground">
              ${props.symbol} earned
            </p>
          </div>
          <Show when={props.tomorrowCoins !== undefined}>
            <p class="rounded-full bg-warning/15 px-3.5 py-1.5 text-sm font-semibold leading-5 text-warning">
              Tomorrow: {formatWholeCoins(props.tomorrowCoins!)}
            </p>
          </Show>
        </Show>
      </div>
    </LearningActivityFrame>
  );
}
