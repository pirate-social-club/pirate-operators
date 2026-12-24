// Paper Flows/Rewards/Manage, the Tickets, TicketProblems and Win groups: one
// Review and one approval. Full screen on a phone, a dialog on desktop.
import { createEffect, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import {
  ActionFooterShell,
  Button,
  MobilePageHeader,
  Modal,
  ModalContent,
  ModalTitle,
  createMediaQuery,
} from "../../design-system.ts";
import { ErrorState, type ErrorStateTone } from "../../ui/error-state.tsx";
import { PrizeMoney, type PrizeMoneyProps } from "./account-pages.tsx";
import { CopyValue } from "./copy-value.tsx";
import type { PaymentView } from "./payment-holds.ts";
import { taskCopy, type RewardAccounts, type RewardTask } from "./reward-tasks.ts";
import { RewardRows } from "./rewards-section.tsx";

type Step = PaymentView["step"] | "add";

export interface RewardPaymentProps {
  readonly task: RewardTask;
  readonly accounts: RewardAccounts;
  /** What this payment is doing. payment-holds keeps it, not this screen. */
  readonly view: PaymentView;
  readonly onPay: () => void;
  readonly onCheckAgain: () => void;
  /** Winners only. True when the payment was withdrawn. */
  readonly onCancel?: () => Promise<boolean>;
  /** Back from "Not enough money": nothing was sent. */
  readonly onRetry: () => void;
  /** The balance and transaction check on the prize money screen. */
  readonly prizeMoney?: Pick<PrizeMoneyProps, "balance" | "onCheckTransaction">;
  readonly onClose: () => void;
}

export function RewardPayment(props: RewardPaymentProps) {
  const desktop = createMediaQuery("(min-width: 768px)");
  /** Where the add-money screen was opened from, while it is on screen. */
  const [addFrom, setAddFrom] = createSignal<"not_enough" | "done" | null>(null);
  const step = (): Step => (addFrom() ? "add" : props.view.step);
  const calling = () => props.view.calling;
  const busy = () => !!calling();
  const copy = () => taskCopy(props.task);
  const winners = () => props.task.kind === "winners";

  const wrongAccount = () =>
    winners()
      ? "Wrong account. Open the payout account in your wallet."
      : "Wrong account. Open the ticket wallet in your wallet.";
  const stoppedBy = () => {
    if (step() !== "unconfirmed" || !props.view.reason) return "";
    return props.view.reason === "wrong_account" ? wrongAccount() : "Not enough money.";
  };
  const canCancel = () => winners() && props.view.open && !!props.onCancel;
  const cancelFailed = () =>
    props.view.cancelFailed && canCancel() && step() !== "sending" && step() !== "done";
  const cancelFailedLine = () => (
    <p role="alert" class="text-center text-sm text-destructive-text">Couldn’t cancel. Try again.</p>
  );

  // A screen closed while its call is out must not close the one opened since.
  let gone = false;
  onCleanup(() => (gone = true));
  async function cancel() {
    if ((await props.onCancel!()) && !gone) props.onClose();
  }

  const addsPrizeMoney = () => addFrom() === "done" || props.task.kind === "winners";
  const adding = () => {
    if (addsPrizeMoney()) return { title: "Prize money", line: "", value: "" };
    return {
      title: props.task.kind === "tickets" ? "Add USDC" : "Add funds",
      line:
        props.task.kind === "tickets"
          ? "Send USDC on Base to the ticket wallet."
          : "Send a little ETH on Base to the ticket wallet.",
      value: props.accounts.ticketWallet,
    };
  };
  const reviewing = () => step() === "review" || step() === "wrong_account";
  const title = () => (step() === "add" ? adding().title : reviewing() ? "Review" : copy().header);
  const back = () => reviewing() || step() === "add";
  function goBack() {
    const from = addFrom();
    if (!from) return props.onClose();
    setAddFrom(null);
    // Nothing was sent, so paying may be tried again.
    if (from === "not_enough") props.onRetry();
  }

  // The button just used leaves with its step: focus moves to the new title.
  let header: HTMLElement | undefined;
  let outcome: HTMLElement | undefined;
  let shown: Step | undefined;
  createEffect(
    () => step(),
    (next) => {
      const changed = shown !== undefined && shown !== next;
      shown = next;
      const reads = next === "review" || next === "wrong_account" || next === "add";
      if (changed) queueMicrotask(() => (reads ? header : outcome)?.focus());
    },
  );

  const state = (mark: { tone: ErrorStateTone; title: string; detail: string; error?: boolean }) => (
    <div class="grid min-h-64 flex-1 place-items-center px-6 py-8">
      <ErrorState
        centered
        page={!desktop()}
        titleRef={(element) => (outcome = element)}
        tone={mark.tone}
        error={mark.error}
        title={mark.title}
        description={cancelFailed() || stoppedBy() ? undefined : mark.detail}
      >
        {/* What went wrong takes the place of the line, never a third text. */}
        <Show when={cancelFailed()}>{cancelFailedLine()}</Show>
        <p role="status" class="text-center text-sm text-warning empty:sr-only">
          {cancelFailed() ? "" : stoppedBy()}
        </p>
      </ErrorState>
    </div>
  );
  const body = () => (
    <Switch>
      <Match when={reviewing()}>
        <RewardRows rows={props.task.rows} />
      </Match>
      <Match when={step() === "sending"}>
        {state({ tone: "waiting", title: copy().sending, detail: "You can leave this page." })}
      </Match>
      <Match when={step() === "done"}>
        {state({ tone: "done", title: copy().doneTitle, detail: copy().doneDetail })}
      </Match>
      <Match when={step() === "not_enough"}>
        {state({ tone: "recoverable", title: copy().shortTitle, detail: copy().shortDetail, error: true })}
      </Match>
      <Match when={step() === "uncertain"}>
        {state({
          tone: "waiting",
          title: copy().checkingTitle,
          detail: copy().checkingDetail,
        })}
      </Match>
      <Match when={step() === "unconfirmed"}>
        {state({
          tone: "uncertain",
          title: copy().unconfirmedTitle,
          detail: copy().checkingDetail,
        })}
      </Match>
      <Match when={step() === "add" && addsPrizeMoney()}>
        <PrizeMoney
          {...props.prizeMoney}
          accounts={props.accounts}
          onDone={() => (addFrom() === "done" ? props.onClose() : goBack())}
        />
      </Match>
      <Match when={step() === "add"}>
        <div class="flex flex-col gap-5">
          <p class="text-muted-foreground">{adding().line}</p>
          <CopyValue label="Ticket wallet" value={adding().value} />
        </div>
      </Match>
    </Switch>
  );
  const cancelButton = () => (
    <Show when={canCancel()}>
      <Button class="w-full" variant="ghost" disabled={busy()} onClick={() => void cancel()}>
        Cancel
      </Button>
    </Show>
  );
  /** Nothing to press: tickets and prizes cannot be cancelled. */
  const clearsItself = () => step() === "uncertain" && !winners();
  const footer = () => (
    <div class="flex w-full flex-col gap-2">
      <Switch>
        <Match when={step() === "review"}>
          <Show
            when={cancelFailed()}
            fallback={
              <Show when={props.view.declined}>
                <p role="status" class="text-center text-sm text-warning">Couldn’t confirm the payment. Check your wallet before you pay again.</p>
              </Show>
            }
          >
            {cancelFailedLine()}
          </Show>
          <Button class="w-full" disabled={busy()} onClick={() => props.onPay()}>{copy().action}</Button>
          {cancelButton()}
        </Match>
        <Match when={step() === "wrong_account"}>
          <Show when={!cancelFailed()} fallback={cancelFailedLine()}>
            <p role="alert" class="text-center text-sm text-destructive-text">{wrongAccount()}</p>
          </Show>
          <CopyValue
            label={winners() ? "Payout account" : "Ticket wallet"}
            value={winners() ? props.accounts.payoutAccount : props.accounts.ticketWallet}
          />
          <Button class="w-full" disabled={busy()} onClick={() => props.onPay()}>Try again</Button>
          {cancelButton()}
        </Match>
        <Match when={step() === "uncertain"}>{cancelButton()}</Match>
        <Match when={step() === "unconfirmed"}>
          <Button class="w-full" onClick={() => props.onCheckAgain()}>Check again</Button>
          {cancelButton()}
        </Match>
        <Match when={step() === "not_enough"}>
          <Button class="w-full" disabled={busy()} onClick={() => setAddFrom("not_enough")}>{copy().addLabel}</Button>
          {cancelButton()}
        </Match>
        <Match when={step() === "done"}>
          <Show
            when={props.task.kind === "prize"}
            fallback={<Button class="w-full" onClick={() => props.onClose()}>Done</Button>}
          >
            <Button class="w-full" onClick={() => setAddFrom("done")}>Add prize money</Button>
            <Button class="w-full" variant="ghost" onClick={() => props.onClose()}>Done</Button>
          </Show>
        </Match>
        <Match when={step() === "add" && desktop()}>
          <Button class="w-full" variant="secondary" onClick={goBack}>Back</Button>
        </Match>
      </Switch>
    </div>
  );
  return (
    <Show
      when={desktop()}
      fallback={
        <div class="fixed inset-0 z-50 bg-background text-foreground" data-reward-payment>
          <ActionFooterShell
            fullViewport
            header={
              <MobilePageHeader
                class="static"
                density="compact"
                title={title()}
                onBackClick={back() ? goBack : undefined}
                onCloseClick={back() ? undefined : () => props.onClose()}
              />
            }
            bodyClass="flex flex-col px-5 pt-2"
            footer={footer()}
            footerClass={step() === "sending" || step() === "add" || clearsItself() ? "hidden" : undefined}
          >
            <main class="flex flex-1 flex-col">
              <h1 ref={(element) => (header = element)} tabindex={-1} class="sr-only">
                {title()}
              </h1>
              {body()}
            </main>
          </ActionFooterShell>
        </div>
      }
    >
      <Modal open onOpenChange={(open) => { if (!open) props.onClose(); }}>
        <ModalContent class="flex max-w-[440px] flex-col gap-4" aria-label={title()}>
          <ModalTitle variant="h4">
            <span ref={(element) => (header = element)} tabindex={-1} class="outline-none">{title()}</span>
          </ModalTitle>
          {body()}
          <Show when={!clearsItself()}>{footer()}</Show>
        </ModalContent>
      </Modal>
    </Show>
  );
}
