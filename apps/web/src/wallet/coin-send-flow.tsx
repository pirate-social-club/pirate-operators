// Live mount for the community coin Send sheet and coin-scoped Very palm check.
// Only the community's own coin; ETH, USDm, and Swap stay absent.
import { Show } from "solid-js";
import type { LocaleCode } from "../locale.ts";
import { coinPictureUrl, formatWholeCoins } from "../ui/coin-format.ts";
import type { CoinSendController } from "./coin-send-controller.ts";
import { refusedCoinRecipientsForWallet } from "./coin-send-model.ts";
import type { LiveCoinWalletData } from "./coin-wallet-model.ts";
import {
  CoinSendSheet,
  type CoinSendSheetStep,
  type CoinSendTokenOption,
} from "./established/coin-send-swap-sheets.tsx";
import {
  VeryClaimPresentation,
  VeryClaimPrompt,
} from "./established/very-claim-presentation.tsx";

export interface CoinSendFlowProps {
  readonly controller: CoinSendController;
  readonly wallet: LiveCoinWalletData;
  readonly walletAddress: string;
  readonly locale: LocaleCode;
}

export function CoinSendFlow(props: CoinSendFlowProps) {
  const available = () => Math.max(0, props.wallet.coins ?? 0);
  const coinOption = (): readonly CoinSendTokenOption[] => [
    {
      id: `coin:${props.wallet.coin.address.toLowerCase()}`,
      kind: "coin",
      symbol: props.wallet.coin.symbol,
      name: props.wallet.coin.name,
      available: available(),
      availableLabel: formatWholeCoins(available()),
      iconSrc: coinPictureUrl(props.wallet.coin.pictureHash),
    },
  ];
  const readyToday = () => {
    const r = props.wallet.ready;
    if (!r) return undefined;
    return r.coins < available() ? r.coins : undefined;
  };
  const step = () => props.controller.step();
  const sheetStep = (): CoinSendSheetStep => {
    const current = step();
    return current === "closed" ? "details" : current;
  };

  return (
    <>
      <Show when={step() !== "closed"}>
        <CoinSendSheet
          amount={props.controller.amount()}
          checkingSlow={props.controller.checkingSlow()}
          earlier={props.controller.earlier()}
          locale={props.locale}
          notSentOriginal={props.controller.notSentOriginal()}
          notSentMessage={props.controller.notSentMessage() || undefined}
          notice={props.controller.notice()}
          onAmountChange={props.controller.setAmount}
          onBackToDetails={props.controller.backToDetails}
          onClose={props.controller.close}
          onEarlierNewSend={props.controller.markEarlierSeenAndNewSend}
          onNext={props.controller.goToReview}
          onSentDone={props.controller.markSentSeenAndDone}
          onSentNewSend={props.controller.markSentSeenAndNewSend}
          onSubmitReview={() => void props.controller.submitReview()}
          onToChange={props.controller.setTo}
          onTryAgain={props.controller.tryAgainAfterNotSent}
          onUnclearDone={props.controller.markUnclearSeenAndDone}
          onUnclearNewSend={props.controller.markUnclearSeenAndNewSend}
          readyReason={props.wallet.ready?.reason}
          readyToday={readyToday()}
          refusedRecipients={refusedCoinRecipientsForWallet(props.wallet)}
          senderAddress={props.walletAddress}
          settled={props.controller.settled()}
          step={sheetStep()}
          submitting={props.controller.submitting()}
          to={props.controller.to()}
          tokens={coinOption()}
          unclear={props.controller.unclear()}
        />
      </Show>

      <Show when={props.controller.palm.open()}>
        <Show
          when={props.controller.palm.intent()}
          fallback={
            <VeryClaimPrompt
              busy={props.controller.palm.busy()}
              gettingApp={props.controller.palm.gettingApp()}
              locale={props.locale}
              notice={props.controller.palm.notice() || undefined}
              onBack={props.controller.palm.onBackFromApp}
              onCancel={props.controller.palm.close}
              onGetApp={props.controller.palm.onGetApp}
              onScanPalm={() => void props.controller.palm.startScan()}
              problem={props.controller.palm.problem()}
            />
          }
        >
          {(intent) => (
            <VeryClaimPresentation
              busy={props.controller.palm.busy()}
              gettingApp={props.controller.palm.gettingApp()}
              intent={intent()}
              locale={props.locale}
              notOpened={props.controller.palm.notOpened()}
              onBack={props.controller.palm.onBackFromApp}
              onCancel={props.controller.palm.close}
              onCheck={props.controller.palm.checkNow}
              onGetApp={props.controller.palm.onGetApp}
              onOpenVerifier={props.controller.palm.onOpenVerifier}
              qr={props.controller.palm.qr()}
              retrying={props.controller.palm.retrying()}
              verifierOpened={props.controller.palm.verifierOpened()}
            />
          )}
        </Show>
      </Show>
    </>
  );
}
