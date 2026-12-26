// A member's own MOSS wallet in a community without rewards. When no community
// coin is live, nothing here reads balances or moves funds and the hub shows "—".
// When a community coin is live, the hub also reads ETH, USDm, coin balances,
// activity, coin detail, and streak without offering Send, Swap, or palm scan.
import { Show } from "solid-js";
import type { CommunityCoinCapability } from "../api-contract.ts";
import type { LocaleCode } from "../locale.ts";
import type {
  CoinSendApprover,
  CoinSendStorageLike,
} from "./coin-send-model.ts";
import { createCoinWalletController } from "./coin-wallet-controller.ts";
import { CoinWalletSubviews } from "./coin-wallet-subviews.tsx";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";
import { WalletHub } from "./established/wallet-hub.tsx";
import type { WalletHubChainSection } from "./established/wallet-hub.types.ts";
import { WalletReceiveSheet } from "./established/wallet-receive-sheet.tsx";

export function MemberWallet(props: {
  address: string;
  csrf?: string;
  checkSession?: () => Promise<void>;
  accountInDoubt?: boolean;
  onAccountChanged?: () => void;
  coin?: CommunityCoinCapability | null;
  coinFetcher?: typeof fetch;
  coinSendApprover?: CoinSendApprover;
  coinSendStorage?: CoinSendStorageLike | null;
  coinSendPollMs?: number;
  coinSendNowMs?: () => number;
  locale?: LocaleCode;
}) {
  const coinCtrl = createCoinWalletController({
    coin: () => props.coin,
    address: () => props.address,
    locale: props.locale ? () => props.locale! : undefined,
    fetcher: props.coinFetcher,
  });
  const chainSections = (): WalletHubChainSection[] => [
    {
      chainId: "megaeth",
      title: "MegaETH testnet",
      availability: "ready",
      walletAddress: props.address,
      tokens: [],
      balancesUnavailable: true,
    },
  ];
  const showingCoinHub = () =>
    coinCtrl.active() && (coinCtrl.presentation() !== null || coinCtrl.failed());
  const tokensEmptyMessage = () =>
    coinCtrl.failed() || coinCtrl.presentation()?.chainUnavailable
      ? coinWalletMessage(coinCtrl.locale(), "balancesUnavailable")
      : coinWalletMessage(coinCtrl.locale(), "noTokensYet");

  return (
    <Show
      when={coinCtrl.subview() === "hub"}
      fallback={
        <div data-member-wallet>
          <CoinWalletSubviews
            accountInDoubt={props.accountInDoubt}
            beforeOpen={props.checkSession}
            chainSections={chainSections()}
            coinFetcher={props.coinFetcher}
            coinSendApprover={props.coinSendApprover}
            coinSendNowMs={props.coinSendNowMs}
            coinSendPollMs={props.coinSendPollMs}
            coinSendStorage={props.coinSendStorage}
            controller={coinCtrl}
            csrf={props.csrf}
            onAccountChanged={props.onAccountChanged}
            walletAddress={props.address}
          />
        </div>
      }
    >
      <main class="px-4 py-6 md:py-8" data-member-wallet>
        <WalletHub
          variant="pilot"
          walletAddress={props.address}
          beforeOpen={props.checkSession}
          accountInDoubt={props.accountInDoubt}
          showChangeWalletAction={false}
          locale={coinCtrl.active() ? coinCtrl.locale() : undefined}
          totalBalanceUsd={
            coinCtrl.active() ? coinCtrl.presentation()?.totalUsd ?? null : undefined
          }
          onRefresh={coinCtrl.active() ? coinCtrl.refresh : undefined}
          walletActionsPending={coinCtrl.active() ? coinCtrl.loading() : undefined}
          tokenRows={
            showingCoinHub()
              ? (coinCtrl.presentation()?.tokens ?? [])
              : undefined
          }
          activityItems={
            showingCoinHub()
              ? (coinCtrl.presentation()?.hubActivity ?? [])
              : undefined
          }
          tokensEmptyMessage={showingCoinHub() ? tokensEmptyMessage() : undefined}
          onSelectToken={
            showingCoinHub()
              ? (token) => {
                  if (token.kind === "coin") coinCtrl.openCoinDetail();
                }
              : undefined
          }
          chainSections={chainSections()}
          renderReceiveSheet={(controls) => (
            <WalletReceiveSheet
              {...controls}
              chainSections={chainSections()}
              walletAddress={props.address}
            />
          )}
        />
      </main>
    </Show>
  );
}
