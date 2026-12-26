import { For, Show } from "solid-js";
import { Button, Card, CardContent, CardHeader, Spinner, Type } from "../design-system.ts";
import {
  dollars,
  RewardWalletAccountError,
  signRewardPayment,
} from "./reward-wallet.ts";
import {
  isOldPaymentId,
  OLD_PAYMENT_MESSAGE,
} from "../../../../packages/rewards/pay-once.ts";
import type { RewardPayment } from "../../../../packages/rewards/contracts.ts";
import type { RewardsData } from "./rewards-data.ts";
export interface RewardSelection {
  payment: RewardPayment;
  action: "pay" | "cancel";
}
export function RewardPaymentPanel(props: {
  selected: RewardSelection | null;
  onSelect: (selection: RewardSelection | null) => void;
  payments: RewardPayment[];
  busy: boolean;
  /** Looked for without an answer for a while. */
  unconfirmed: boolean;
  onCheckAgain: () => void;
  /** The wallet step reached the service, and its end is not known here. */
  onReplyLost: () => void;
  data: RewardsData;
  /** The heading of the recorded payments, for what leads there. */
  heading?: (element: HTMLElement) => void;
  run: (work: () => Promise<void>) => Promise<void>;
  sign?: typeof signRewardPayment;
}) {
  async function sign() {
    const selected = props.selected;
    if (!selected) return;
    const { payment, action } = selected,
      attemptId = crypto.randomUUID();
    let keepReview = false,
      dispatched = false;
    try {
      const result = await (props.sign ?? signRewardPayment)(
        payment,
        action,
        attemptId,
        () => {
          dispatched = true;
          return props.data.operation<RewardPayment>(
            `/payments/${payment.paymentId}/dispatch`,
            { action, attemptId },
          );
        },
      );
      // The wallet may already have paid. Bound only the report and let the
      // page read the recorded payment again, even if the transport stays open.
      const report = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          props.data.operation(`/payments/${payment.paymentId}/outcome`, {
            attemptId,
            ...result,
          }, report.signal),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              resolve();
              report.abort();
              props.onReplyLost();
            }, 15_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      keepReview = error instanceof RewardWalletAccountError;
      if (dispatched) props.onReplyLost();
      throw error;
    } finally {
      if (!keepReview) props.onSelect(null);
    }
  }
  const active = (p: RewardPayment) =>
    !["confirmed", "cancelled"].includes(p.state);
  /** It may be out, whatever the wallet answered: a window closed while it
   * sends answers the same as a refusal. Only the chain settles it. */
  const checking = (p: RewardPayment) =>
    active(p) &&
    p.everDispatched &&
    !isOldPaymentId(p.guardNonce);
  return (
    <>
      <Show when={props.selected}>
        {(selected) => (
          <Card>
            <CardHeader>
              <Type as="h2" variant="h3">
                {selected().action === "pay"
                  ? "Review payment"
                  : "Review cancellation"}
              </Type>
            </CardHeader>
            <CardContent class="flex flex-col gap-3">
              <Type as="p" variant="h2">
                {dollars(
                  selected().payment.amountAtomic,
                  selected().payment.decimals,
                )}
              </Type>
              <Type as="p" class="break-all">
                To: {selected().payment.recipient}
              </Type>
              <Type as="p" class="break-all">
                From: {selected().payment.sender}
              </Type>
              <Type as="p" class="break-all">
                Token: {selected().payment.token} · Chain:{" "}
                {selected().payment.chainId}
              </Type>
              <Type as="p">
                {selected().action === "pay"
                  ? "The wallet asks to allow this exact amount and to pay it."
                  : "This cancels the payment from this account. Once that’s confirmed, the winner can be paid again."}
              </Type>
              <details>
                <summary>Payment details</summary>
                <Type as="p" class="break-all">
                  Payment: {selected().payment.paymentId}
                </Type>
                <Type as="p" class="break-all">
                  On-chain ID: {selected().payment.guardNonce}
                </Type>
              </details>
              <Button
                disabled={props.busy}
                onClick={() => void props.run(sign)}
              >
                {selected().action === "pay"
                  ? "Approve in wallet"
                  : "Cancel"}
              </Button>
              <Show when={!selected().payment.everDispatched}>
                <Button
                  variant="outline"
                  disabled={props.busy}
                  onClick={() =>
                    void props.run(async () => {
                      await props.data.operation(
                        `/payments/${selected().payment.paymentId}/cancel`,
                        {},
                      );
                      props.onSelect(null);
                    })
                  }
                >
                  Cancel
                </Button>
              </Show>
              <Button
                variant="ghost"
                disabled={props.busy}
                onClick={() => props.onSelect(null)}
              >
                Close review
              </Button>
            </CardContent>
          </Card>
        )}
      </Show>
      <Card>
        <CardHeader>
          <h2 ref={(element) => props.heading?.(element)} tabindex={-1} class="outline-none">
            <Type as="span" variant="h3">
              Recorded payments
            </Type>
          </h2>
        </CardHeader>
        <CardContent class="flex flex-col gap-5">
          <For each={props.payments}>
            {(payment) => (
              <div class="flex flex-col gap-2 border-t border-border-soft pt-3">
                <Type as="p">
                  {dollars(payment.amountAtomic, payment.decimals)} ·{" "}
                  {payment.state.replaceAll("_", " ")}
                </Type>
                <Type as="p" class="break-all">
                  {payment.recipient}
                </Type>
                <Type as="p" variant="caption">
                  {payment.paymentId}
                </Type>
                <Show when={payment.transactionHash}>
                  <Type as="p" class="break-all">
                    Confirmed transaction: {payment.transactionHash}
                  </Type>
                </Show>
                <Show when={checking(payment)}>
                  <Show
                    when={props.unconfirmed}
                    fallback={
                      <div role="status" class="flex items-center gap-2">
                        <Spinner class="size-5" decorative />
                        <Type as="p">Checking this payment</Type>
                      </div>
                    }
                  >
                    <Type as="p" role="status">
                      Couldn’t confirm the payment
                    </Type>
                    <Button onClick={() => props.onCheckAgain()}>
                      Check again
                    </Button>
                  </Show>
                </Show>
                <Show when={active(payment) && isOldPaymentId(payment.guardNonce)}>
                  <Type as="p">{OLD_PAYMENT_MESSAGE}</Type>
                </Show>
                <Show when={active(payment)}>
                  <Button
                    variant="outline"
                    disabled={props.busy}
                    onClick={() => props.onSelect({ payment, action: "pay" })}
                  >
                    {payment.everDispatched
                      ? "Review retry"
                      : "Review payment"}
                  </Button>
                  <Show
                    when={payment.everDispatched}
                    fallback={
                      <Button
                        variant="ghost"
                        disabled={props.busy}
                        onClick={() =>
                          void props.run(async () => {
                            await props.data.operation(
                              `/payments/${payment.paymentId}/cancel`,
                              {},
                            );
                          })
                        }
                      >
                        Cancel
                      </Button>
                    }
                  >
                    <Button
                      variant="outline"
                      disabled={props.busy}
                      onClick={() =>
                        props.onSelect({ payment, action: "cancel" })
                      }
                    >
                      Cancel
                    </Button>
                  </Show>
                </Show>
                <Show when={payment.attempts.length}>
                  <details>
                    <summary>
                      Recent wallet attempts ({payment.attempts.length})
                    </summary>
                    <For each={payment.attempts}>
                      {(attempt) => (
                        <div class="pt-2">
                          <Type as="p">
                            {attempt.action} · {attempt.outcome === "cancelled" ? "unconfirmed" : attempt.outcome}
                          </Type>
                          <Type as="p" class="break-all">
                            {attempt.transactionHash ??
                              "No transaction hash received"}
                          </Type>
                        </div>
                      )}
                    </For>
                  </details>
                </Show>
              </div>
            )}
          </For>
        </CardContent>
      </Card>
    </>
  );
}
