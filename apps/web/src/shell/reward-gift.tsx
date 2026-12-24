import { IconGift } from "../design-system.ts";

export const rewardGiftClass =
  "flex h-11 shrink-0 items-center gap-2 rounded-full border border-border-soft bg-background px-3.5 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** The gift and how many activities earn now. */
export function RewardGift(props: { count: number }) {
  return (
    <>
      <IconGift class="size-[22px] shrink-0 text-warning" />
      <span class="text-base leading-6 font-semibold tabular-nums text-foreground">{props.count}</span>
    </>
  );
}
/** What its accessible name says. */
export const rewardGiftLabel = (count: number) => `Rewards, ${count} ${count === 1 ? "activity" : "activities"}`;
