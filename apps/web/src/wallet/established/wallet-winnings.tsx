// Independently ported 2026-11-11; exact source/blob and adaptations: docs/archive/lanes/v1/v1-wallet-owner-parity-20261111.md.
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
} from "solid-js";
import {
  Button,
  Card,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Type,
} from "../../design-system.ts";
import type {
  ClaimOutcome,
  RewardCredit,
  RewardWalletView,
} from "../../../../../packages/rewards/contracts.ts";
import type { LocaleCode } from "../../locale.ts";
import { drawingStatus } from "../reward-status.ts";
type RewardClaimData = {
  credits(): Promise<{ items: readonly RewardCredit[] }>;
  claim(id: string): Promise<{ outcome: ClaimOutcome; credit: RewardCredit }>;
};
import {
  claimStep,
  verifyToClaimUrl,
  winningViews,
  type WinningView,
} from "./winnings-model.ts";

const TERMINAL_CLAIM_ERROR_CODES = new Set([
  "reward_credit_expired",
  "reward_claim_not_available",
  "reward_verification_expired",
]);
const REWARD_UNAVAILABLE_NOTICE = "This reward can no longer be claimed.";

function isTerminalClaimUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "status" in error ? error.status : undefined;
  const code = "code" in error ? error.code : undefined;
  if (status === 410) return true;
  return typeof code === "string" && TERMINAL_CLAIM_ERROR_CODES.has(code);
}

export type WalletWinningsProps = Readonly<{
  data: Pick<RewardClaimData, "credits" | "claim">;
  /** A claim to resume once, after returning from the palm scan. */
  resumeCreditId?: string;
  navigate?: (url: string) => void | Promise<void>;
  currentCredits?: readonly RewardCredit[];
  drawings?: RewardWalletView["drawings"];
  locale?: LocaleCode;
  disabled?: boolean;
  /** Called once the resumed claim starts, so the caller can drop it from the URL. */
  onResumeConsumed?: () => void;
  /** Whose wallet is paid. Asked on the sheet before a claim. */
  walletLabel: string;
  /** Show only winnings belonging to the selected wallet persona. */
  personaId?: string;
  /** Show only winnings on this chain, the row's own. */
  chainId?: number;
}>;

/** Spec 015 §5.2a: held pool winnings and the verify-to-claim action. */
export function WalletWinnings(props: WalletWinningsProps) {
  const [credits, setCredits] = createSignal<readonly RewardCredit[]>();
  const [loaded, setLoaded] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [leaving, setLeaving] = createSignal(false);
  const [busy, setBusy] = createSignal<string>();
  const [notice, setNotice] = createSignal("");
  const [confirming, setConfirming] = createSignal<WinningView>();
  let alive = true;
  let lastResumed: string | undefined;
  onCleanup(() => {
    alive = false;
  });
  const navigate = (url: string) =>
    (props.navigate ?? ((next: string) => window.location.assign(next)))(url);

  // While rewards are disabled the API answers unavailable. Without known
  // winnings a failed load renders nothing rather than alarming every user.
  const load = async (): Promise<boolean> => {
    setFailed(false);
    try {
      setCredits((await props.data.credits()).items);
      return true;
    } catch {
      setFailed(credits() !== undefined);
      return false;
    }
  };

  const claim = async (creditId: string, resumed: boolean) => {
    setBusy(creditId);
    setNotice("");
    try {
      const result = await props.data.claim(creditId);
      setCredits((current) =>
        current?.map((item) =>
          item.credit_id === creditId ? result.credit : item,
        ),
      );
      const step = claimStep(result.outcome);
      if (step.kind === "verify") {
        if (resumed) {
          setNotice(
            "Couldn’t claim with this scan. Scan again.",
          );
          return;
        }
        setLeaving(true);
        await navigate(verifyToClaimUrl(creditId));
        return;
      }
      if (step.kind === "support") {
        setNotice(
          "Your winnings are held.",
        );
      }
      if (step.kind === "unavailable")
        setNotice(REWARD_UNAVAILABLE_NOTICE);
    } catch (error) {
      if (isTerminalClaimUnavailableError(error)) {
        setCredits((current) =>
          current?.filter((item) => item.credit_id !== creditId),
        );
        await load();
        if (alive) setNotice(REWARD_UNAVAILABLE_NOTICE);
        return;
      }
      if (alive) setNotice("Couldn’t confirm the claim. Try again.");
    } finally {
      if (alive) {
        setBusy(undefined);
        setLeaving(false);
      }
    }
  };

  // Start after the settle callback returns: Solid 2 rejects signal writes
  // made synchronously inside effect callbacks.
  onSettled(() => {
    void Promise.resolve()
      .then(load)
      .then((ok) => {
        if (alive && ok) setLoaded(true);
      });
  });

  createEffect(
    () => [loaded(), props.resumeCreditId, props.disabled] as const,
    ([isLoaded, resume, isDisabled]) => {
      if (!resume) {
        lastResumed = undefined;
        return;
      }
      if (!isLoaded || isDisabled || resume === lastResumed) return;
      lastResumed = resume;
      void Promise.resolve().then(() => {
        if (!alive) return;
        props.onResumeConsumed?.();
        return claim(resume, true);
      });
    },
  );

  const views = createMemo(() =>
    winningViews(
      (props.currentCredits ?? credits() ?? []).filter(
        (credit) =>
          props.chainId === undefined || credit.chain_id === props.chainId,
      ),
      props.locale,
    ),
  );
  const claimable = () => views().filter((view) => view.canClaim);
  const others = () => views().filter((view) => !view.canClaim);
  const drawings = () =>
    (props.drawings ?? []).filter((drawing) => drawingStatus(drawing) !== null);
  return (
    <div
      role="group"
      aria-label="Pool winnings"
      class="mx-auto mt-4 flex w-full max-w-[640px] flex-col gap-4"
    >
      <Card class="flex flex-col p-6">
        <Type variant="overline" class="text-xs">Rewards</Type>
        <Show when={failed()}>
          <Type role="alert">Couldn’t load your winnings.</Type>
          <Button variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </Show>
        <Show when={!failed() && claimable().length === 0}>
          <Type variant="body-strong" class="text-xl">0</Type>
        </Show>
        <ul class="flex flex-col divide-y divide-border-soft">
          <For each={claimable()}>
            {(view) => (
              <li class="flex items-center justify-between gap-3 py-3 last:pb-0">
                <div class="flex min-w-0 flex-col">
                  <Type variant="body-strong">{view.amount}</Type>
                  <Type variant="caption" class="text-sm">{view.source}</Type>
                  <Type variant="caption" class="text-sm" dir="auto">{view.detail}</Type>
                </div>
                <Button
                  class="shrink-0"
                  disabled={props.disabled || busy() !== undefined || leaving()}
                  onClick={() => setConfirming(view)}
                >
                  {busy() === view.creditId ? "Claiming…" : "Claim"}
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Card>
      <Show when={others().length > 0 || drawings().length > 0}>
        <section class="flex flex-col">
          <Type as="h2" variant="caption" class="border-b border-border-soft pb-2">
            Activity
          </Type>
          <ul class="flex flex-col divide-y divide-border-soft">
            <For each={others()}>
              {(view) => (
                <li class="flex flex-col py-3">
                  <div class="flex items-baseline justify-between gap-3">
                    <Type variant="body-strong">{view.amount}</Type>
                    <Type
                      variant="caption"
                      class={
                        view.status === "Paid" ? "text-success"
                          : view.status === "On hold" ? "text-warning" : undefined
                      }
                    >
                      {view.status}
                    </Type>
                  </div>
                  <Type variant="caption" class="text-sm">{view.source}</Type>
                  <Show when={view.detail}>
                    {(detail) => <Type variant="caption" class="text-sm">{detail()}</Type>}
                  </Show>
                </li>
              )}
            </For>
            <For each={drawings()}>
              {(drawing) => (
                <li class="py-3">
                  <Type variant="caption" class="text-sm">
                    {new Date(drawing.cutoffAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}:{" "}
                    {drawingStatus(drawing)}
                  </Type>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
      <Show when={notice().length > 0}>
        <Type role="alert" class="text-destructive-text">
          {notice()}
        </Type>
      </Show>
      <Show when={confirming()}>
        {(view) => (
          <Modal
            open
            onOpenChange={(open) => {
              if (!open) setConfirming(undefined);
            }}
          >
            <ModalContent
              mobileSide="bottom"
              class="flex w-full flex-col gap-4 px-5 pb-6 pt-4 md:max-w-[480px] md:p-6"
            >
              <ModalHeader class="gap-1.5 text-start">
                <ModalTitle>Claim {view().amount}</ModalTitle>
                <ModalDescription>
                  Pays to {props.walletLabel}’s wallet.
                </ModalDescription>
              </ModalHeader>
              <div class="flex w-full flex-col gap-2">
                <Button
                  class="h-12 w-full"
                  onClick={() => {
                    const { creditId } = view();
                    setConfirming(undefined);
                    void claim(creditId, false);
                  }}
                >
                  Claim
                </Button>
                <Button
                  variant="outline"
                  class="h-12 w-full"
                  onClick={() => setConfirming(undefined)}
                >
                  Cancel
                </Button>
              </div>
            </ModalContent>
          </Modal>
        )}
      </Show>
    </div>
  );
}
