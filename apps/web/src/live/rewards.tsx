// Established WalletPortfolio page composition with explicit decentralized account/reward/MOSS ports.
import { createMemo, Show } from "solid-js";
import { ErrorState, Type } from "../design-system.ts";
import { dollars } from "./reward-wallet.ts";
import { WalletHub } from "../wallet/established/wallet-hub.tsx";
import { WalletPortfolioShell } from "../wallet/wallet-portfolio-shell.tsx";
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
      throw Error("This link is incomplete. Go back and try again.");
    const resume = new URL(returnTo, location.origin),
      id = resume.searchParams.get("claim");
    if (
      resume.origin !== location.origin ||
      resume.pathname !== "/wallet" ||
      !id ||
      !/^[a-zA-Z0-9_-]{8,128}$/.test(id)
    )
      throw Error("This link is incomplete. Go back and try again.");
    wallet.openClaimPrompt(id);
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
        <Show
          when={
            wallet.busy() ||
            wallet.notice() === "Loading wallet…" ||
            wallet.notice().startsWith("Account changed.")
          }
          fallback={
            <div class="mx-auto flex w-full max-w-[640px] flex-col gap-4 px-5 py-6 md:px-0 md:pt-8">
              <Type as="h1" variant="h2">
                {location.pathname === "/verify/very"
                  ? "Claim your winnings"
                  : "Wallet"}
              </Type>
              <ErrorState
                title="Wallet unavailable"
                description="Your wallets could not be loaded."
                tone={wallet.authorityLost() ? "blocked" : "retryable"}
                error
                primaryAction={
                  wallet.authorityLost()
                    ? {
                        label: "Sign in again",
                        href: "/wallet",
                      }
                    : {
                        label: "Try again",
                        onClick: () => void wallet.run(wallet.refresh),
                      }
                }
              />
            </div>
          }
        >
          <WalletPortfolioShell
            state="loading"
            title={
              location.pathname === "/verify/very"
                ? "Claim your winnings"
                : "Wallet"
            }
          />
        </Show>
      </Show>
      <Show when={presentation()}>
        {(current) => (
          <div class="px-5 py-6 md:px-0 md:pt-8">
            <WalletHub
              variant="pilot"
              walletLabel={current().wallet.displayName}
              walletAddress={current().wallet.address}
              assetsUnavailable={wallet.busy()}
              totalBalanceUsd={current().balance}
              rewardsSummary={
                current().summary.claimable === "0"
                  ? {
                      ...current().rewards,
                      actionDisabled: true,
                      onAction: () => {},
                    }
                  : current().rewards
              }
              showChangeWalletAction={false}
              walletActionsPending={wallet.busy()}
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
                controls.open && wallet.view() ? (
                  <WalletSendPanel
                    view={wallet.view()!}
                    adapter={props.sendAdapter}
                    send={props.send}
                    onConfirmed={() => void wallet.run(wallet.refresh)}
                    onClose={() => controls.onOpenChange(false)}
                  />
                ) : null
              }
            />
            <section
              aria-label="Activity"
              class="mx-auto mt-4 flex w-full max-w-[640px] flex-col gap-3 border-t border-border-soft pt-4"
            >
              <Type as="h2" variant="h3">
                Activity
              </Type>
              <Show
                when={
                  wallet.credits().length > 0 ||
                  (wallet.view()?.drawings?.length ?? 0) > 0
                }
                fallback={<Type variant="caption">No activity yet.</Type>}
              >
                <WalletWinnings
                  data={claimData}
                  chainId={6343}
                  currentCredits={wallet.credits()}
                  drawings={wallet.view()?.drawings}
                  disabled={
                    wallet.busy() ||
                    !!wallet.intent() ||
                    !!wallet.promptCreditId()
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
            </section>
          </div>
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
        <Type role="status">{wallet.notice()}</Type>
      </Show>
      <Show when={!wallet.intent() ? wallet.promptCreditId() : null}>
        {(creditId) => (
          <VeryClaimPrompt
            amountLabel={verifyingAmountLabel()}
            notice={wallet.notice()}
            busy={wallet.busy()}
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
