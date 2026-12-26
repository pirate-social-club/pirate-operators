// Shared Coin detail and Streak subviews for MemberWallet and LiveRewardWallet.
// Part 3 shows Receive, Streak, and Activity only; Send, Swap, and palm scan
// belong to Part 4 and are intentionally absent here.
import { createEffect, createSignal, Match, onCleanup, Switch } from "solid-js";
import { toast } from "../design-system.ts";
import type { CoinWalletController } from "./coin-wallet-controller.ts";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";
import {
  CoinDetailScreen,
  CoinStreakScreen,
} from "./established/coin-wallet-view.tsx";
import type { WalletHubChainSection } from "./established/wallet-hub.types.ts";
import { WalletReceiveSheet } from "./established/wallet-receive-sheet.tsx";

export interface CoinWalletSubviewsProps {
  readonly controller: CoinWalletController;
  readonly walletAddress: string;
  readonly chainSections: readonly WalletHubChainSection[];
  readonly beforeOpen?: () => Promise<void>;
  readonly accountInDoubt?: boolean;
}

export function CoinWalletSubviews(props: CoinWalletSubviewsProps) {
  const [receiveOpen, setReceiveOpen] = createSignal(false, {
    ownedWrite: true,
  });

  createEffect(
    () => `${props.walletAddress}:${props.controller.subview()}`,
    () => {
      setReceiveOpen(false);
    },
  );
  createEffect(
    () => props.accountInDoubt,
    (doubt) => {
      if (!doubt || !receiveOpen()) return;
      setReceiveOpen(false);
      toast.error("Your account may have changed.");
    },
  );

  let asking = false;
  let gone = false;
  onCleanup(() => {
    gone = true;
  });

  const openReceive = () => {
    if (!props.beforeOpen) {
      setReceiveOpen(true);
      return;
    }
    if (asking) return;
    asking = true;
    let limit: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([
      props.beforeOpen(),
      new Promise<void>((resolve) => {
        limit = setTimeout(resolve, 5_000);
      }),
    ])
      .catch(() => {})
      .then(() => new Promise((resolve) => setTimeout(resolve)))
      .then(() => {
        clearTimeout(limit);
        asking = false;
        if (gone) return;
        if (props.accountInDoubt) toast.error("Couldn’t check your account");
        else setReceiveOpen(true);
      });
  };

  return (
    <Switch>
      <Match
        when={
          props.controller.subview() === "coin" &&
          props.controller.wallet() &&
          props.controller.presentation()
            ? {
                wallet: props.controller.wallet()!,
                view: props.controller.presentation()!,
              }
            : null
        }
      >
        {(current) => (
          <CoinDetailScreen
            activity={current().view.detailActivity}
            activityEmptyMessage={coinWalletMessage(
              props.controller.locale(),
              "noActivityYet",
            )}
            balanceLabel={current().view.coinBalanceLabel}
            coinImageSrc={current().view.coinImageSrc}
            locale={props.controller.locale()}
            onBack={props.controller.backToHub}
            onReceive={openReceive}
            onStreak={
              current().wallet.coin.streakEnabled
                ? props.controller.openStreak
                : undefined
            }
            showStreak={current().wallet.coin.streakEnabled}
            streakDays={current().wallet.streak.days}
            symbol={current().wallet.coin.symbol}
            usdValue={current().view.coinUsdValue}
            zeroBalance={current().view.coinZeroBalance}
          >
            <WalletReceiveSheet
              chainSections={[...props.chainSections]}
              onOpenChange={setReceiveOpen}
              open={receiveOpen()}
              walletAddress={props.walletAddress}
            />
          </CoinDetailScreen>
        )}
      </Match>
      <Match
        when={
          props.controller.subview() === "streak" && props.controller.wallet()
            ? props.controller.wallet()!
            : null
        }
      >
        {(wallet) => (
          <CoinStreakScreen
            dailyMax={wallet().coin.dailyMax}
            dailyMin={wallet().coin.dailyMin}
            locale={props.controller.locale()}
            onBack={props.controller.backToCoin}
            streakDays={wallet().streak.days}
            streakEnabled={wallet().coin.streakEnabled}
            symbol={wallet().coin.symbol}
          />
        )}
      </Match>
    </Switch>
  );
}
