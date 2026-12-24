// Paper Screens/Wallet/Portfolio: while the wallet loads, its two cards stand
// where they will be. No balance is shown before it is read.
import { Skeleton } from "../design-system.ts";

export function WalletSkeleton(props: { /** Announced to screen readers. */ label: string }) {
  return (
    <div role="status" aria-label={props.label} class="flex w-full flex-col gap-4" data-wallet-skeleton>
      <span class="sr-only">{props.label}</span>
      <div aria-hidden="true" class="flex flex-col gap-3 rounded-xl bg-card p-5">
        <Skeleton class="h-3.5 w-18" />
        <Skeleton class="h-9 w-35" />
        <div class="flex gap-3">
          <Skeleton class="h-11 flex-1" />
          <Skeleton class="h-11 flex-1" />
        </div>
      </div>
      <Skeleton class="h-16 w-full rounded-xl" />
    </div>
  );
}
