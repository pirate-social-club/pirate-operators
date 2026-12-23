// Established WalletPortfolio page composition with explicit decentralized account/reward/MOSS ports.
import { createMemo, Show } from "solid-js";
import { deviceRunsVerifierApp } from "../lib/verifier-device.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { ListSkeleton } from "../ui/list-skeleton.tsx";
import { Button, Type } from "../design-system.ts";
import { liveStatusLocaleAttrs } from "../live-status-locale.ts";
import {
  walletStatusMessage,
  type WalletStatusKey,
} from "../wallet/wallet-status-locale.ts";
import { dollars } from "./reward-wallet.ts";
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
  const presentation = createMemo(() =>
    wallet.view()
      ? walletPortfolioView(wallet.view()!, wallet.credits(), props.identity)
      : null,
  );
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
  const verifyingAmountLabel = createMemo(() => {
    const id =
      wallet.verifyingCreditId() ??
      wallet.promptCreditId() ??
      wallet.creditFromUrl();
    if (!id) return undefined;
    const credit = wallet.credits().find((item) => item.credit_id === id);
    if (!credit) return undefined;
    const formatted = dollars(credit.amount_atomic, credit.token_decimals);
    const amount = formatted.startsWith("$") ? formatted.slice(1) : formatted;
    return `${amount} test USDm`;
  });
  const returnAccountLabel = createMemo(() => {
    const view = wallet.view();
    if (!view || !props.identity?.displayName) return undefined;
    if (props.identity.address.toLowerCase() !== view.address.toLowerCase())
      return undefined;
    const label = props.identity.displayName.trim();
    return label && !/^0x[0-9a-fA-F]{6,}/.test(label) ? label : undefined;
  });
  return (
    <main data-learner-wallet>
      <Show when={!wallet.view()}>
        <Type as="h1" variant="h1">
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
              description={t("unavailableDescription")}
              tone="failed"
              page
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
          <ListSkeleton label="Loading wallets…" rows={3} />
        </Show>
      </Show>
      <Show when={presentation()}>
        {(current) => (
          <>
            <WalletHub
              variant="pilot"
              walletLabel={current().wallet.displayName}
              walletAddress={current().wallet.address}
              assetsUnavailable={wallet.busy()}
              totalBalanceUsd={current().balance}
              rewardsSummary={current().rewards}
              showChangeWalletAction={false}
              walletActionsPending={wallet.busy()}
              beforeOpen={props.checkSession}
              onRefresh={() => void wallet.run(wallet.refresh)}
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
                      onConfirmed={wallet.refreshAfterSend}
                      onClose={() => controls.onOpenChange(false)}
                    />
                  </Show>
                ) : null
              }
            />
            <WalletWinnings
              data={claimData}
              chainId={6343}
              currentCredits={wallet.credits()}
              drawings={wallet.view()?.drawings}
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
          </>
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
        <div class="mx-auto mt-3 flex w-full max-w-[640px] flex-wrap items-center justify-between gap-3">
          <Type
            role="alert"
            class="text-destructive-text"
            lang={noticeAttrs().lang}
            dir={noticeAttrs().dir}
          >
            {wallet.notice()}
          </Type>
          <Show when={wallet.refreshFailed()}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              lang={statusAttrs.lang}
              dir={statusAttrs.dir}
              disabled={wallet.busy()}
              onClick={() => void wallet.run(wallet.refresh)}
            >
              {t("tryAgain")}
            </Button>
          </Show>
        </div>
      </Show>
      <Show when={!wallet.intent() ? wallet.promptCreditId() : null}>
        {(creditId) => (
          <VeryClaimPrompt
            amountLabel={verifyingAmountLabel()}
            notice={wallet.notice()}
            noticeLang={noticeAttrs().lang}
            noticeDir={noticeAttrs().dir}
            busy={wallet.busy()}
            timedOut={wallet.codeTimedOut()}
            onScanPalm={() => wallet.startScanPalm(creditId())}
            onCancel={wallet.dismissClaimPrompt}
          />
        )}
      </Show>
      <Show when={wallet.intent()}>
        {(intent) => (
          <VeryClaimPresentation
            intent={intent()}
            amountLabel={verifyingAmountLabel()}
            accountLabel={returnAccountLabel()}
            qr={wallet.qr()}
            notice={wallet.notice()}
            noticeLang={noticeAttrs().lang}
            noticeDir={noticeAttrs().dir}
            busy={wallet.busy()}
            retrying={wallet.failedPolls() >= 5}
            verifierOpened={wallet.verifierOpened()}
            onOpenVerifier={wallet.markVerifierOpened}
            onCheck={() => void wallet.run(wallet.resumeVerification)}
            onCancel={wallet.cancelVerification}
          />
        )}
      </Show>
    </main>
  );
}
