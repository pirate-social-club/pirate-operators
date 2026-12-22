// Paper Flows/Rewards/Manage, the Tickets, TicketProblems and Win groups: one
// Review and one approval. Full screen on a phone, a dialog on desktop.
import { createEffect, createSignal, Match, Show, Switch, untrack } from "solid-js";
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
import { taskCopy, type RewardAccounts, type RewardOutcome, type RewardTask } from "./reward-tasks.ts";
import { RewardRows } from "./rewards-section.tsx";

type Step = "review" | "wrong_account" | "sending" | "done" | "uncertain" | "not_enough" | "add";

export interface RewardPaymentProps {
  readonly task: RewardTask;
  readonly accounts: RewardAccounts;
  /** One wallet approval. A failure counts as uncertain. */
  readonly onPay: (task: RewardTask) => Promise<RewardOutcome>;
  /**
   * Looks again for a payment that may be out. Answer `cancelled` only when it
   * certainly did not go out; any other answer but `done` keeps the check open.
   */
  readonly onCheck?: (task: RewardTask) => Promise<RewardOutcome>;
  /**
   * Winners only. Wire this only where a second send cannot pay twice, such as
   * a payout the contract pays once; otherwise leave it out and no
   * "Send again" is drawn.
   */
  readonly onResend?: (task: RewardTask) => Promise<RewardOutcome>;
  /** Winners only: withdraws a payment that was declined or has not cleared. */
  readonly onCancel?: (task: RewardTask) => Promise<void>;
  /** The balance and transaction check on the prize money screen. */
  readonly prizeMoney?: Pick<PrizeMoneyProps, "balance" | "onCheckTransaction">;
  readonly onClose: () => void;
}

async function ask(send: () => Promise<RewardOutcome>): Promise<RewardOutcome> {
  try {
    return await send();
  } catch {
    return "uncertain";
  }
}

export function RewardPayment(props: RewardPaymentProps) {
  const desktop = createMediaQuery("(min-width: 768px)");
  const [step, setStep] = createSignal<Step>(
    untrack(() => (props.task.checking ? "uncertain" : "review")),
  );
  const [declined, setDeclined] = createSignal(
    untrack(() => props.task.kind === "winners" && !!props.task.open?.declined),
  );
  /** What the last "Check again" or "Send again" answered. */
  const [answer, setAnswer] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [cancelFailed, setCancelFailed] = createSignal(false);
  /** Where the add-money screen was opened from. */
  const [addFrom, setAddFrom] = createSignal<"not_enough" | "done">("not_enough");
  const copy = () => taskCopy(props.task);
  const winners = () => props.task.kind === "winners";
  const unfinished = () =>
    props.task.kind === "winners" && !!props.task.open && !props.task.checking;
  /** A payment already set up can be withdrawn instead of approved. */
  const withdrawable = () => declined() || unfinished();
  // Signal writes are batched, so plain flags stop a second press.
  let sent = false;
  let working = false;

  async function pay() {
    if (sent) return;
    sent = true;
    setStep("sending");
    const outcome = await ask(() => props.onPay(props.task));
    // Only a payment that certainly did not go out may be tried again.
    if (outcome === "cancelled" || outcome === "wrong_account") {
      sent = false;
      setDeclined(outcome === "cancelled");
      setStep(outcome === "cancelled" ? "review" : "wrong_account");
    } else setStep(outcome);
  }
  async function once(work: () => Promise<void>) {
    if (working) return;
    working = true;
    setBusy(true);
    try {
      await work();
    } finally {
      working = false;
      setBusy(false);
    }
  }
  const wrongAccount = () =>
    winners()
      ? "Wrong account. Open the payout account in your wallet."
      : "Wrong account. Open the ticket wallet in your wallet.";
  const check = () =>
    once(async () => {
      setAnswer("");
      const outcome = await ask(() => props.onCheck!(props.task));
      if (outcome === "done") return void setStep("done");
      // Only a payment that certainly did not go out may be offered again.
      if (outcome === "cancelled") {
        sent = false;
        setDeclined(true);
        return void setStep("review");
      }
      setAnswer(
        outcome === "wrong_account"
          ? wrongAccount()
          : outcome === "not_enough"
            ? "Not enough money. Still checking."
            : "Still checking.",
      );
    });
  // The first payment may be out, whatever the second send answers: it never
  // opens Pay again.
  const resend = () =>
    once(async () => {
      setAnswer("");
      const outcome = await ask(() => props.onResend!(props.task));
      if (outcome === "done") return void setStep("done");
      setAnswer(
        outcome === "wrong_account"
          ? wrongAccount()
          : outcome === "cancelled"
            ? "You declined. Nothing new was sent."
            : outcome === "not_enough"
              ? "Not enough prize money to send again."
              : "Still checking.",
      );
    });
  const cancel = () =>
    once(async () => {
      setCancelFailed(false);
      try {
        await props.onCancel!(props.task);
      } catch {
        setCancelFailed(true);
        return;
      }
      props.onClose();
    });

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
    if (step() !== "add") return props.onClose();
    if (addFrom() === "done") return void setStep("done");
    // Nothing was sent, so paying may be tried again.
    sent = false;
    setDeclined(false);
    setStep("review");
  }
  function openAdd(from: "not_enough" | "done") {
    setAddFrom(from);
    setStep("add");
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
        description={mark.detail}
      />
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
          tone: winners() ? "calm" : "uncertain",
          title: copy().checkingTitle,
          detail:
            winners() && !props.onResend
              ? "Nothing else can be paid until it clears."
              : copy().checkingDetail,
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
    <Show when={winners() && props.onCancel}>
      <Button class="w-full" variant="ghost" disabled={busy()} onClick={() => void cancel()}>
        Cancel payment
      </Button>
      <Show when={cancelFailed()}>
        <p role="alert" class="text-center text-sm text-destructive-text">Couldn’t cancel. Try again.</p>
      </Show>
    </Show>
  );
  const footer = () => (
    <div class="flex w-full flex-col gap-2">
      <Switch>
        <Match when={step() === "review"}>
          <Show when={declined()}>
            <p role="status" class="text-center text-sm text-warning">You declined. Nothing was sent.</p>
          </Show>
          <Button class="w-full" onClick={() => void pay()}>{copy().action}</Button>
          <Show when={withdrawable()}>
            {cancelButton()}
            <Show when={winners() && props.onCancel}>
              <p class="text-center text-sm text-muted-foreground">
                Cancelling also needs approval in your wallet.
              </p>
            </Show>
          </Show>
        </Match>
        <Match when={step() === "wrong_account"}>
          <p role="alert" class="text-center text-sm text-destructive-text">{wrongAccount()}</p>
          <CopyValue
            label={winners() ? "Payout account" : "Ticket wallet"}
            value={winners() ? props.accounts.payoutAccount : props.accounts.ticketWallet}
          />
          <Button class="w-full" onClick={() => void pay()}>Try again</Button>
        </Match>
        <Match when={step() === "uncertain"}>
          <p role="status" class="text-center text-sm text-warning empty:sr-only">{answer()}</p>
          <Show
            when={props.onCheck}
            fallback={<Button class="w-full" onClick={() => props.onClose()}>Done</Button>}
          >
            <Button class="w-full" disabled={busy()} onClick={() => void check()}>
              {busy() ? "Checking" : "Check again"}
            </Button>
          </Show>
          <Show when={winners() && props.onResend}>
            <Button class="w-full" variant="secondary" disabled={busy()} onClick={() => void resend()}>
              Send again
            </Button>
          </Show>
          {cancelButton()}
        </Match>
        <Match when={step() === "not_enough"}>
          <Button class="w-full" onClick={() => openAdd("not_enough")}>{copy().addLabel}</Button>
        </Match>
        <Match when={step() === "done"}>
          <Show
            when={props.task.kind === "prize"}
            fallback={<Button class="w-full" onClick={() => props.onClose()}>Done</Button>}
          >
            <Button class="w-full" onClick={() => openAdd("done")}>Add prize money</Button>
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
            footerClass={step() === "sending" || step() === "add" ? "hidden" : undefined}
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
            <span ref={(element) => (header = element)} tabindex={-1}>{title()}</span>
          </ModalTitle>
          {body()}
          {footer()}
        </ModalContent>
      </Modal>
    </Show>
  );
}
