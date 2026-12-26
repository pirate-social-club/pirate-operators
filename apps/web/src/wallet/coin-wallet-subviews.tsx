// Shared Coin detail and Streak subviews for MemberWallet and LiveRewardWallet.
// Part 4a adds coin-only Send (OneAtATime with Earlier/Checking/Sent/Not sent)
// and coin-scoped Very palm verification apart from Rewards. Swap stays absent.
import { createEffect, createSignal, Match, onCleanup, Switch } from "solid-js";
import { toast } from "../design-system.ts";
import { createCoinSendController } from "./coin-send-controller.ts";
import { CoinSendFlow } from "./coin-send-flow.tsx";
import {
  readStoredCoinSend,
  type CoinSendApprover,
  type CoinSendStorageLike,
} from "./coin-send-model.ts";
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
  readonly csrf?: string;
  readonly chainSections: readonly WalletHubChainSection[];
  readonly beforeOpen?: () => Promise<void>;
  readonly accountInDoubt?: boolean;
  readonly onAccountChanged?: () => void;
  readonly coinFetcher?: typeof fetch;
  readonly coinSendApprover?: CoinSendApprover;
  readonly coinSendStorage?: CoinSendStorageLike | null;
  readonly coinSendPollMs?: number;
  readonly coinSendNowMs?: () => number;
}

export function CoinWalletSubviews(props: CoinWalletSubviewsProps) {
  const [receiveOpen, setReceiveOpen] = createSignal(false, {
    ownedWrite: true,
  });

  const sendCtrl = createCoinSendController({
    wallet: () => props.controller.wallet(),
    address: () => props.walletAddress,
    csrf: () => props.csrf ?? "",
    locale: () => props.controller.locale(),
    fetcher: props.coinFetcher,
    approver: props.coinSendApprover,
    storage: props.coinSendStorage,
    pollIntervalMs: props.coinSendPollMs,
    nowMs: props.coinSendNowMs,
    onRefreshWallet: () => props.controller.refresh(),
    onAccountChanged: props.onAccountChanged,
  });

  createEffect(
    () => `${props.walletAddress}:${props.controller.subview()}`,
    () => {
      setReceiveOpen(false);
      sendCtrl.close();
      sendCtrl.palm.close();
    },
  );
  createEffect(
    () => props.accountInDoubt,
    (doubt) => {
      if (!doubt) return;
      const anyOpen =
        receiveOpen() || sendCtrl.step() !== "closed" || sendCtrl.palm.open();
      if (!anyOpen) return;
      setReceiveOpen(false);
      sendCtrl.close();
      sendCtrl.palm.close();
      toast.error("Your account may have changed.");
    },
  );

  let asking = false;
  let gone = false;
  onCleanup(() => {
    gone = true;
  });

  const checkedOpen = (openAction: () => void) => {
    if (!props.beforeOpen) {
      openAction();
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
        else openAction();
      });
  };

  const openReceive = () => checkedOpen(() => setReceiveOpen(true));
  const openSend = () => checkedOpen(() => void sendCtrl.openSend());

  const hasActiveSend = (coinAddress: string) =>
    sendCtrl.step() === "checking" ||
    readStoredCoinSend(
      props.walletAddress,
      coinAddress,
      props.coinSendStorage,
    ).unfinalized !== null;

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
            onSend={openSend}
            onStreak={
              current().wallet.coin.streakEnabled
                ? props.controller.openStreak
                : undefined
            }
            showStreak={current().wallet.coin.streakEnabled}
            streakDays={current().wallet.streak.days}
            symbol={current().wallet.coin.symbol}
            usdValue={current().view.coinUsdValue}
            zeroBalance={
              current().view.coinZeroBalance &&
              !hasActiveSend(current().wallet.coin.address)
            }
          >
            <WalletReceiveSheet
              chainSections={[...props.chainSections]}
              onOpenChange={setReceiveOpen}
              open={receiveOpen()}
              walletAddress={props.walletAddress}
            />
            <CoinSendFlow
              controller={sendCtrl}
              locale={props.controller.locale()}
              wallet={current().wallet}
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
