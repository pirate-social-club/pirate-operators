// Paper Flows/Rewards/Manage, the Parts/Payments/PayStep screens: one Review
// and one approval. Full screen on a phone, a dialog on desktop.
import type { JSX } from "@solidjs/web";
import { createSignal, Match, Show, Switch } from "solid-js";
import {
  ActionFooterShell,
  Button,
  MobilePageHeader,
  Modal,
  ModalContent,
  ModalTitle,
  createMediaQuery,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { taskCopy, type RewardOutcome, type RewardTask } from "./reward-tasks.ts";
import { RewardRows } from "./rewards-section.tsx";

type Step = "review" | "sending" | Exclude<RewardOutcome, "cancelled">;

export function RewardPayment(props: {
  readonly task: RewardTask;
  /** One wallet approval. A rejection counts as uncertain. */
  readonly onPay: (task: RewardTask) => Promise<RewardOutcome>;
  readonly onAddFunds: () => void;
  readonly onClose: () => void;
}) {
  const desktop = createMediaQuery("(min-width: 768px)");
  const [step, setStep] = createSignal<Step>("review");
  const copy = () => taskCopy(props.task);
  const title = () =>
    step() === "review" ? "Review" : props.task.kind === "prize" ? "Collect" : "Pay";
  // Signal writes are batched, so a plain flag stops a second press.
  let sent = false;
  async function pay() {
    if (sent) return;
    sent = true;
    setStep("sending");
    let outcome: RewardOutcome;
    try {
      outcome = await props.onPay(props.task);
    } catch {
      outcome = "uncertain";
    }
    // Only a payment that certainly did not go out may be tried again.
    if (outcome === "cancelled") {
      sent = false;
      setStep("review");
    } else setStep(outcome);
  }
  const state = (content: JSX.Element) => (
    <div class="grid min-h-64 flex-1 place-items-center px-6 py-8" aria-live="polite">
      {content}
    </div>
  );
  const body = () => (
    <Switch>
      <Match when={step() === "review"}>
        <RewardRows rows={props.task.rows} />
      </Match>
      <Match when={step() === "sending"}>
        {state(
          <ErrorState
            centered
            tone="waiting"
            title={
              props.task.kind === "prize"
                ? `Collecting ${props.task.amount}`
                : `Sending ${props.task.amount}`
            }
            description="You can leave this page."
          />,
        )}
      </Match>
      <Match when={step() === "done"}>
        {state(
          <ErrorState centered tone="done" title={copy().doneTitle} description={copy().doneDetail} />,
        )}
      </Match>
      <Match when={step() === "not_enough"}>
        {state(
          <ErrorState
            centered
            tone="failed"
            error
            title="Not enough USDC"
            description="Add USDC to this wallet, then pay again. Nothing was sent."
          />,
        )}
      </Match>
      <Match when={step() === "uncertain"}>
        {state(
          <ErrorState
            centered
            tone="uncertain"
            title="We can't tell if it sent"
            description="We're checking. Don't send again yet."
          />,
        )}
      </Match>
    </Switch>
  );
  const footer = () => (
    <Switch>
      <Match when={step() === "review"}>
        <Button class="w-full" onClick={() => void pay()}>{copy().action}</Button>
      </Match>
      <Match when={step() === "not_enough"}>
        <Button class="w-full" onClick={() => props.onAddFunds()}>Add USDC</Button>
      </Match>
      <Match when={step() === "done" || step() === "uncertain"}>
        <Button class="w-full" onClick={() => props.onClose()}>Done</Button>
      </Match>
    </Switch>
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
                onBackClick={step() === "review" ? () => props.onClose() : undefined}
                onCloseClick={step() === "review" ? undefined : () => props.onClose()}
              />
            }
            bodyClass="flex flex-col px-5 pt-2"
            footer={footer()}
            footerClass={step() === "sending" ? "hidden" : undefined}
          >
            <main class="flex flex-1 flex-col">
              <h1 class="sr-only">{title()}</h1>
              {body()}
            </main>
          </ActionFooterShell>
        </div>
      }
    >
      <Modal open onOpenChange={(open) => { if (!open) props.onClose(); }}>
        <ModalContent class="flex max-w-[440px] flex-col gap-4" aria-label={title()}>
          <ModalTitle variant="h4">{title()}</ModalTitle>
          {body()}
          {footer()}
        </ModalContent>
      </Modal>
    </Show>
  );
}
