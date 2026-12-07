import { Show } from "solid-js";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  IconArrowDown,
  IconArrowUp,
  Type,
} from "../design-system.ts";

export type WalletPortfolioShellState =
  | "loading"
  | "signed-out"
  | "rewards-off";

export interface WalletPortfolioShellProps {
  readonly state: WalletPortfolioShellState;
  readonly title?: string;
  readonly rewardsEnabled?: boolean;
  readonly canSignIn?: boolean;
  readonly signInBusy?: boolean;
  readonly notice?: string | null;
  readonly onSignIn?: () => void;
}

/**
 * Designed Wallet portfolio anatomy (Paper Screens/Wallet/Portfolio ATU-0:
 * AU1-0, B08-0, 10LS-0, B8N-0) kept stable across loading, signed-out, and
 * rewards-off states. Unknown balances and rewards render skeletons or "—"
 * (never "$0.00" or "0"), and protected actions remain visibly gated.
 */
export function WalletPortfolioShell(props: WalletPortfolioShellProps) {
  const isLoading = () => props.state === "loading";
  const isSignedOut = () => props.state === "signed-out";
  const isRewardsOff = () => props.state === "rewards-off";

  const rewardsNote = () => {
    if (isLoading()) return undefined;
    if (isSignedOut()) {
      if (props.notice?.trim()) return props.notice.trim();
      return props.rewardsEnabled === false
        ? "Rewards are turned off on this community."
        : "Sign in to view your wallet.";
    }
    return "Rewards are turned off on this community.";
  };

  return (
    <main
      class="mx-auto flex w-full max-w-[640px] flex-col gap-4 px-5 py-6 md:px-0 md:pt-8"
      data-wallet-portfolio-state={props.state}
    >
      <header class="flex flex-wrap items-center justify-between gap-3">
        <Type variant="h2" as="h1">
          {props.title ?? "Wallet"}
        </Type>
      </header>

      <Card>
        <CardHeader>
          <Type variant="overline">Balance</Type>
          <Show
            when={!isLoading()}
            fallback={
              <div
                aria-label="Balance loading"
                class="mt-1 h-10 w-36 rounded-md bg-surface-skeleton animate-pulse"
                data-wallet-balance="loading"
              />
            }
          >
            <Type
              variant="display"
              as="p"
              class="text-muted-foreground"
              aria-label="Balance unavailable"
              data-wallet-balance="unknown"
            >
              —
            </Type>
          </Show>
        </CardHeader>
        <CardContent class="flex gap-3">
          <Button
            class="flex-1"
            leadingIcon={<IconArrowDown class="size-[18px]" />}
            disabled
          >
            Receive
          </Button>
          <Button
            class="flex-1"
            variant="outline"
            leadingIcon={<IconArrowUp class="size-[18px]" />}
            disabled
          >
            Send
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardContent class="flex flex-col gap-3 p-6">
          <div class="flex flex-col gap-1">
            <Type variant="overline">Rewards</Type>
            <Show
              when={!isLoading()}
              fallback={
                <div
                  aria-label="Rewards loading"
                  class="mt-1 h-7 w-20 rounded-md bg-surface-skeleton animate-pulse"
                  data-wallet-rewards="loading"
                />
              }
            >
              <Type
                variant="h3"
                as="p"
                class="text-muted-foreground"
                aria-label="Rewards unavailable"
                data-wallet-rewards="unknown"
              >
                —
              </Type>
            </Show>
            <Show when={rewardsNote()}>
              {(note) => (
                <Type
                  variant="caption"
                  class="pt-1"
                  role={isRewardsOff() ? "status" : undefined}
                >
                  {note()}
                </Type>
              )}
            </Show>
          </div>
          <div class="flex flex-col gap-2">
            <Button class="w-full" variant="secondary" disabled>
              Claim
            </Button>
            <Show when={isSignedOut() && props.canSignIn && props.onSignIn}>
              <Button
                class="w-full"
                disabled={props.signInBusy}
                onClick={() => props.onSignIn?.()}
              >
                Sign in
              </Button>
            </Show>
          </div>
        </CardContent>
      </Card>

      <section
        aria-label="Activity"
        class="flex flex-col gap-3 border-t border-border-soft pt-4"
      >
        <Type as="h2" variant="h3">
          Activity
        </Type>
        <Show
          when={!isLoading()}
          fallback={
            <div class="flex items-center justify-between gap-3 py-2">
              <div
                aria-hidden="true"
                class="h-4 w-28 rounded bg-surface-skeleton animate-pulse"
              />
              <div
                aria-hidden="true"
                class="h-4 w-16 rounded bg-surface-skeleton/70 animate-pulse"
              />
            </div>
          }
        >
          <Type variant="caption" class="text-muted-foreground">
            —
          </Type>
        </Show>
      </section>
    </main>
  );
}
