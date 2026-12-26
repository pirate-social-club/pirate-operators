// Established WalletPortfolio page composition with explicit decentralized account/reward/MOSS ports.
import { createEffect, createMemo, Show } from "solid-js";
import { deviceRunsVerifierApp } from "../lib/verifier-device.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { WalletSkeleton } from "../ui/wallet-skeleton.tsx";
import { toast, Type } from "../design-system.ts";
import { liveStatusLocaleAttrs } from "../live-status-locale.ts";
import {
  walletStatusMessage,
  type WalletStatusKey,
} from "../wallet/wallet-status-locale.ts";
import { createCoinWalletController } from "../wallet/coin-wallet-controller.ts";
import { CoinWalletSubviews } from "../wallet/coin-wallet-subviews.tsx";
import { coinWalletMessage } from "../wallet/established/coin-wallet-locale.ts";
import { WalletHub } from "../wallet/established/wallet-hub.tsx";
import { WalletReceiveSheet } from "../wallet/established/wallet-receive-sheet.tsx";
import { WalletWinnings } from "../wallet/established/wallet-winnings.tsx";
import {
  VeryClaimPresentation,
  VeryClaimPrompt,
} from "../wallet/established/very-claim-presentation.tsx";
import { WalletSendPanel } from "../wallet/send-panel.tsx";
import { walletPortfolioView } from "../wallet/wallet-portfolio-view.ts";
import { useRewardWalletController } from "../wallet/use-reward-wallet.ts";
import type { LiveRewardWalletProps } from "../wallet/wallet-page-ports.ts";
export type { LiveRewardWalletProps } from "../wallet/wallet-page-ports.ts";

/** Stable shell mount. No application shell, routing, profile authoring or operator redesign. */
export function LiveRewardWallet(props: LiveRewardWalletProps) {
  const wallet = useRewardWalletController(props);
  const statusAttrs = liveStatusLocaleAttrs(wallet.locale);
  const noticeAttrs = () =>
    wallet.noticeLocalized()
      ? statusAttrs
      : { lang: undefined, dir: "ltr" as const };
  const t = (key: WalletStatusKey) =>
    walletStatusMessage(wallet.locale, key);
  // It stays until a refresh succeeds or it is closed, because the numbers stay
  // old for as long. It would cover the buttons of a sheet, so it waits for one.
  createEffect(
    () => (wallet.intent() || wallet.promptCreditId() ? 0 : wallet.failedRefreshes()),
    (failures) => {
      if (!failures) return;
      const shown = toast.error(t("refreshFailed"), { persistent: true });
      // Leaving the page also comes through here, where state may not be written.
      return () => queueMicrotask(() => toast.dismiss(shown));
    },
  );
  const presentation = createMemo(() =>
    wallet.view()
      ? walletPortfolioView(wallet.view()!, wallet.credits(), props.identity)
      : null,
  );
  const coinCtrl = createCoinWalletController({
    coin: () => props.coin,
    address: () => presentation()?.wallet.address ?? null,
    locale: () => wallet.locale,
    fetcher: props.coinFetcher,
  });
  const showingCoinHub = () =>
    coinCtrl.active() && (coinCtrl.presentation() !== null || coinCtrl.failed());
  const coinTokensEmptyMessage = () =>
    coinCtrl.failed() || coinCtrl.presentation()?.chainUnavailable
      ? coinWalletMessage(wallet.locale, "balancesUnavailable")
      : coinWalletMessage(wallet.locale, "noTokensYet");
  const showingCoinSubview = () =>
    coinCtrl.subview() !== "hub" &&
    !wallet.intent() &&
    !wallet.promptCreditId();
  const claimData = {
    async credits() {
      return { items: wallet.credits() };
    },
    claim: wallet.claimFromRow,
  };
  async function verifyFromReturn(url: string) {
    const target = new URL(url, location.origin),
      returnTo = target.searchParams.get("return_to");
    if (
      target.origin !== location.origin ||
      target.pathname !== "/verify/very" ||
      !returnTo
    )
      throw Error("This isn’t here.");
    const resume = new URL(returnTo, location.origin),
      id = resume.searchParams.get("claim");
    if (
      resume.origin !== location.origin ||
      resume.pathname !== "/wallet" ||
      !id ||
      !/^[a-zA-Z0-9_-]{8,128}$/.test(id)
    )
      throw Error("This isn’t here.");
    wallet.openClaimPrompt(id);
    // WalletWinnings only comes here from a click on Claim, never from a load or
    // a return. A phone waits for the tap that opens Very; a computer has nothing
    // to open, so that click already asks for the QR code. verify() takes over
    // from a balance refresh still running, where startScanPalm() would refuse.
    if (!deviceRunsVerifierApp())
      void wallet.verify(id, { userInitiated: true });
  }
  return (
    <main data-learner-wallet>
      <Show when={!wallet.view()}>
        {/* The page around it leaves 1.5rem, on a computer 2rem, above and below. */}
        <div class="mx-auto flex w-full max-w-[640px] flex-col gap-4 [--state-above:calc(var(--shell-above,0rem)_+_4.5rem)] [--state-below:calc(var(--shell-below,0rem)_+_1.5rem)] md:[--state-above:5rem]">
        <Type as="h1" variant="h2">
          {location.pathname === "/verify/very"
            ? "Claim your winnings"
            : "Wallet"}
        </Type>
        <Show
          when={
            wallet.busy() ||
            wallet.loadState() === "loading" ||
            wallet.loadState() === "reloading"
          }
          fallback={
            <ErrorState
              lang={statusAttrs.lang}
              dir={statusAttrs.dir}
              title={t("unavailableTitle")}
              tone="failed"
              page="whole"
              error
              primaryAction={wallet.authorityLost()
                ? {
                    label: t("signInAgain"),
                    href: "/wallet",
                  }
                : {
                    label: t("tryAgain"),
                    onClick: () => void wallet.run(wallet.refresh),
                  }}
            />
          }
        >
          <WalletSkeleton label="Loading wallets…" />
        </Show>
        </div>
      </Show>
      <Show when={presentation()}>
        {(current) => (
          <Show
            when={!showingCoinSubview()}
            fallback={
              <CoinWalletSubviews
                accountInDoubt={props.accountInDoubt}
                beforeOpen={props.checkSession}
                chainSections={current().sections}
                coinFetcher={props.coinFetcher}
                coinSendApprover={props.coinSendApprover}
                coinSendNowMs={props.coinSendNowMs}
                coinSendPollMs={props.coinSendPollMs}
                coinSendStorage={props.coinSendStorage}
                controller={coinCtrl}
                csrf={props.csrf}
                onAccountChanged={props.onAccountChanged}
                walletAddress={current().wallet.address ?? ""}
              />
            }
          >
            <WalletHub
              variant="pilot"
              walletLabel={current().wallet.displayName}
              walletAddress={current().wallet.address}
              assetsUnavailable={wallet.busy()}
              locale={coinCtrl.active() ? wallet.locale : undefined}
              totalBalanceUsd={
                coinCtrl.active()
                  ? (coinCtrl.presentation()?.totalUsd ?? current().balance)
                  : current().balance
              }
              showChangeWalletAction={false}
              walletActionsPending={
                wallet.busy() ||
                wallet.claiming() ||
                (coinCtrl.active() && coinCtrl.loading())
              }
              beforeOpen={props.checkSession}
              accountInDoubt={props.accountInDoubt}
              onRefresh={() => {
                void wallet.run(wallet.refresh);
                if (coinCtrl.active()) coinCtrl.refresh();
              }}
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
              tokensEmptyMessage={
                showingCoinHub() ? coinTokensEmptyMessage() : undefined
              }
              onSelectToken={
                showingCoinHub()
                  ? (token) => {
                      if (token.kind === "coin") coinCtrl.openCoinDetail();
                    }
                  : undefined
              }
              chainSections={current().sections}
              renderReceiveSheet={(controls) => (
                <WalletReceiveSheet
                  {...controls}
                  chainSections={current().sections}
                  walletAddress={current().wallet.address}
                />
              )}
              renderSendSheet={(controls) =>
                controls.open ? (
                  // Read inside Show: a new balance must not start the send
                  // over, because the empty form would offer a second one.
                  <Show when={wallet.view()}>
                    <WalletSendPanel
                      view={wallet.view()!}
                      adapter={props.sendAdapter}
                      send={props.send}
                      onConfirmed={async () => {
                        await wallet.refreshAfterSend();
                        if (coinCtrl.active()) coinCtrl.refresh();
                      }}
                      onClose={() => controls.onOpenChange(false)}
                    />
                  </Show>
                ) : null
              }
            />
            <WalletWinnings
              data={claimData}
              walletLabel={current().wallet.displayName}
              chainId={6343}
              currentCredits={wallet.credits()}
              creditsReadAt={wallet.creditsReadAt()}
              onLapsed={wallet.refreshAfterSend}
              drawings={wallet.view()?.drawings}
              locale={wallet.locale}
              disabled={
                wallet.busy() || !!wallet.intent() || !!wallet.promptCreditId()
              }
              resumeCreditId={
                !wallet.intent() &&
                !wallet.promptCreditId() &&
                location.pathname === "/wallet"
                  ? (wallet.creditFromUrl() ?? undefined)
                  : undefined
              }
              onResumeConsumed={wallet.consumeResume}
              navigate={verifyFromReturn}
            />
          </Show>
        )}
      </Show>
      <Show
        when={
          wallet.view() &&
          !wallet.intent() &&
          !wallet.promptCreditId() &&
          wallet.notice()
        }
      >
        <div class="mx-auto mt-3 w-full max-w-[640px]">
          <Type
            role="alert"
            class="text-destructive-text"
            lang={noticeAttrs().lang}
            dir={noticeAttrs().dir}
          >
            {wallet.notice()}
          </Type>
        </div>
      </Show>
      <Show when={!wallet.intent() ? wallet.promptCreditId() : null}>
        {(creditId) => (
          <VeryClaimPrompt
            problem={wallet.scanProblem()}
            notice={wallet.notice()}
            noticeLang={noticeAttrs().lang}
            noticeDir={noticeAttrs().dir}
            locale={wallet.locale}
            busy={wallet.busy()}
            gettingApp={wallet.gettingApp()}
            onGetApp={wallet.getApp}
            onBack={wallet.leaveStore}
            onScanPalm={() => wallet.startScanPalm(creditId())}
            onCancel={wallet.dismissClaimPrompt}
          />
        )}
      </Show>
      <Show when={wallet.intent()}>
        {(intent) => (
          <VeryClaimPresentation
            intent={intent()}
            qr={wallet.qr()}
            locale={wallet.locale}
            busy={wallet.busy()}
            retrying={wallet.checksMissed()}
            verifierOpened={wallet.verifierOpened()}
            notOpened={wallet.notOpened()}
            gettingApp={wallet.gettingApp()}
            onGetApp={wallet.getApp}
            onBack={wallet.leaveStore}
            onOpenVerifier={wallet.markVerifierOpened}
            onCheck={() => void wallet.run(wallet.resumeVerification)}
            onCancel={wallet.cancelVerification}
          />
        )}
      </Show>
    </main>
  );
}
