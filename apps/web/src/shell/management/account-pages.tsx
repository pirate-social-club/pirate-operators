// Paper Flows/Rewards/Manage, Group/Accounts: gas, prize money and a payment
// to check. These name the token and network because money has to be sent.
import { createSignal, Match, Show, Switch } from "solid-js";
import { Button, TextField, TextFieldInput, TextFieldLabel, Type } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { CopyValue } from "./copy-value.tsx";
import { PageActions } from "./page-actions.tsx";
import type { RewardAccounts } from "./reward-tasks.ts";

/** A result takes the place of what had focus, so its title takes it. */
const focusSoon = (element: HTMLElement) => queueMicrotask(() => element.focus());

export function GasPage(props: { readonly accounts: RewardAccounts }) {
  return (
    <div class="flex flex-col gap-5">
      <p class="text-muted-foreground">
        Send {props.accounts.payoutGas} on {props.accounts.payoutNetwork} to the payout account.
      </p>
      <CopyValue label="Payout account" value={props.accounts.payoutAccount} />
    </div>
  );
}

export interface PrizeMoneyProps {
  readonly accounts: RewardAccounts;
  readonly balance?: string;
  /** Looks for a transfer the owner says they made. `null`: not found yet. */
  readonly onCheckTransaction?: (
    transaction: string,
  ) => Promise<{ readonly added: string; readonly balance: string } | null>;
  readonly onDone: () => void;
}

export function PrizeMoney(props: PrizeMoneyProps) {
  const [transaction, setTransaction] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [added, setAdded] = createSignal<{ added: string; balance: string } | null>(null);
  let input: HTMLElement | undefined;
  let running = false;
  async function check() {
    const value = transaction().trim();
    if (!value) return void input?.focus();
    if (running) return;
    running = true;
    setBusy(true);
    setError(null);
    try {
      const found = await props.onCheckTransaction!(value);
      if (found) setAdded(found);
      else setError("Not found. It can take 10 minutes to show.");
    } catch {
      setError("Couldn’t check. Try again.");
    } finally {
      running = false;
      setBusy(false);
    }
  }
  return (
    <Show
      when={added()}
      fallback={
        <div class="flex flex-col gap-5">
          <Show when={props.balance}>
            {(balance) => (
              <div>
                <Type as="p" variant="h2">{balance()}</Type>
                <p class="text-sm text-muted-foreground">
                  {props.accounts.payoutToken} on {props.accounts.payoutNetwork}
                </p>
              </div>
            )}
          </Show>
          <div class="flex flex-col gap-2">
            <p class="text-muted-foreground">Send prize money to this address.</p>
            <CopyValue value={props.accounts.payoutAccount} />
          </div>
          <Show when={props.onCheckTransaction}>
            <form
              class="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void check();
              }}
            >
              <TextField value={transaction()} onChange={setTransaction}>
                <TextFieldLabel class="text-muted-foreground">Sent it? Paste the transaction.</TextFieldLabel>
                <TextFieldInput ref={(element: HTMLElement) => (input = element)} placeholder="Transaction" />
              </TextField>
              <Show when={error()}>
                {(message) => <p role="alert" class="text-sm text-destructive-text">{message()}</p>}
              </Show>
              <Button type="submit" class="w-full" disabled={busy()}>
                {busy() ? "Checking" : "Check"}
              </Button>
            </form>
          </Show>
        </div>
      }
    >
      {(result) => (
        <>
          <ErrorState
            page
            tone="done"
            titleRef={focusSoon}
            title={`Added ${result().added}`}
            description={`${result().balance} in the account.`}
          />
          <PageActions>
            <Button onClick={() => props.onDone()}>Done</Button>
          </PageActions>
        </>
      )}
    </Show>
  );
}

/** How an answer about an outside payment ended. */
export type PaymentAnswer = "cleared" | "short" | "unrecorded";

export function PaymentCheck(props: {
  readonly amount: string;
  readonly to: string;
  /** Says whether the money went to a winner. */
  readonly onAnswer: (forWinner: boolean) => Promise<PaymentAnswer>;
  readonly onAddPrizeMoney: () => void;
  readonly onDone: () => void;
}) {
  const [answer, setAnswer] = createSignal<PaymentAnswer | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let running = false;
  async function send(forWinner: boolean) {
    if (running) return;
    running = true;
    setBusy(true);
    setFailed(false);
    try {
      const result = await props.onAnswer(forWinner);
      if (result === "cleared") props.onDone();
      else setAnswer(result);
    } catch {
      setFailed(true);
    } finally {
      running = false;
      setBusy(false);
    }
  }
  return (
    <Switch>
      <Match when={answer() === "unrecorded"}>
        <ErrorState
          page
          tone="calm"
          titleRef={focusSoon}
          title="Don’t pay this person again"
          description="Drawings and payouts stay paused until this is recorded."
        />
        <PageActions>
          <Button onClick={() => props.onDone()}>Done</Button>
        </PageActions>
      </Match>
      <Match when={true}>
        <ErrorState
          page
          tone="calm"
          title={`${props.amount} left the payout account`}
          description="Was this for a winner?"
          footnote={`To ${props.to}`}
        />
        <PageActions>
          <Show
            when={answer() === "short"}
            fallback={
              <>
                <Show when={failed()}>
                  <p role="alert" class="text-center text-sm text-destructive-text">
                    Couldn’t save. Choose again.
                  </p>
                </Show>
                <Button variant="secondary" disabled={busy()} onClick={() => void send(false)}>
                  No
                </Button>
                <Button variant="secondary" disabled={busy()} onClick={() => void send(true)}>
                  Yes
                </Button>
              </>
            }
          >
            <p role="alert" class="text-center text-sm text-destructive-text">Add prize money first.</p>
            <Button onClick={() => props.onAddPrizeMoney()}>Add prize money</Button>
          </Show>
        </PageActions>
      </Match>
    </Switch>
  );
}
