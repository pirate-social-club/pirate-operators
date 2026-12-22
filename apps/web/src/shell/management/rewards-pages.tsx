// The Rewards section's state: which page is open inside Management and which
// payment is on screen. Payments that went out, or may have, stay locked here.
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import { GasPage, PaymentCheck, PrizeMoney, type PaymentAnswer, type PrizeMoneyProps } from "./account-pages.tsx";
import { RewardPayment, type RewardPaymentProps } from "./reward-payment.tsx";
import {
  accountCopy,
  type AccountTask,
  type RewardOutcome,
  type RewardSong,
  type RewardTask,
  type RewardWinner,
} from "./reward-tasks.ts";
import { RewardRows, RewardsHome, RewardWinners, type RewardsHomeProps } from "./rewards-section.tsx";

export interface RewardsPagesProps {
  readonly tasks: readonly RewardTask[];
  readonly songs: readonly RewardSong[];
  readonly rewards: Pick<RewardsHomeProps, "drawing" | "past" | "state" | "onRetry">;
  readonly payments: Pick<RewardPaymentProps, "accounts" | "onPay" | "onCheck" | "onResend" | "onCancel">;
  readonly money?: {
    readonly tasks: readonly AccountTask[];
    readonly balance?: string;
    readonly onCheckTransaction?: PrizeMoneyProps["onCheckTransaction"];
    readonly onAnswer?: (taskId: string, forWinner: boolean) => Promise<PaymentAnswer>;
  };
}

type Winners = Extract<RewardTask, { kind: "winners" }>;
type MoneyPage = AccountTask | { readonly kind: "prize_money" };

/**
 * One winner of a payment that cannot cover everyone. It keeps the task's id:
 * nothing else in that task may be paid while this payment is unclear.
 */
function payOne(task: Winners, winner: RewardWinner): RewardTask {
  return {
    ...task,
    amount: winner.amount,
    winners: [winner],
    rows: [
      { label: "Person", value: winner.name },
      { label: "Amount", value: winner.amount },
      ...task.rows.filter((row) => row.label === "From"),
    ],
  };
}

export function createRewardsPages(props: RewardsPagesProps) {
  const [songId, setSongId] = createSignal<string | null>(null);
  const [winners, setWinners] = createSignal<Winners | null>(null);
  const [moneyPage, setMoneyPage] = createSignal<MoneyPage | null>(null);
  // Held apart from the list: a finished task leaves the list while its
  // result is still on screen.
  const [paying, setPaying] = createSignal<RewardTask | null>(null);
  // Payments that went out, or may have. The server's `checking` covers a
  // reload; this covers the time before its list catches up.
  const [locked, setLocked] = createSignal<ReadonlySet<string>>(new Set());
  const tasks = createMemo(() =>
    props.tasks.map((task) => (locked().has(task.id) ? { ...task, checking: true } : task)),
  );
  const song = () => props.songs.find((item) => item.id === songId()) ?? null;
  const check = () => {
    const page = moneyPage();
    return page?.kind === "payment_check" ? page : null;
  };
  const moneyTitle = () => {
    const page = moneyPage();
    if (!page) return undefined;
    return page.kind === "prize_money" ? "Prize money" : accountCopy(page).header;
  };

  function leave() {
    setSongId(null);
    setWinners(null);
    setMoneyPage(null);
  }

  /** Holds a task while its payment is out, or may be. */
  async function send(
    task: RewardTask,
    work: (task: RewardTask) => Promise<RewardOutcome>,
  ): Promise<RewardOutcome> {
    setLocked((ids) => new Set(ids).add(task.id));
    const outcome = await work(task);
    if (outcome === "cancelled" || outcome === "wrong_account" || outcome === "not_enough")
      release(task.id);
    return outcome;
  }
  const release = (id: string) =>
    setLocked((ids) => new Set([...ids].filter((item) => item !== id)));
  async function checkPayment(task: RewardTask): Promise<RewardOutcome> {
    const outcome = await props.payments.onCheck!(task);
    if (outcome === "done" || outcome === "cancelled") release(task.id);
    return outcome;
  }
  // Wire `onResend` only where a second send cannot pay twice (a payout the
  // contract pays once). Without that guard this would pay someone again.
  async function resendPayment(task: RewardTask): Promise<RewardOutcome> {
    const outcome = await props.payments.onResend!(task);
    if (outcome === "done") release(task.id);
    return outcome;
  }
  async function cancelPayment(task: RewardTask) {
    await props.payments.onCancel!(task);
    release(task.id);
  }

  function Page() {
    return (
      <Switch>
        <Match when={moneyPage()?.kind === "gas"}>
          <GasPage accounts={props.payments.accounts} />
        </Match>
        <Match when={moneyPage()?.kind === "prize_money"}>
          <PrizeMoney
            accounts={props.payments.accounts}
            balance={props.money?.balance}
            onCheckTransaction={props.money?.onCheckTransaction}
            onDone={leave}
          />
        </Match>
        <Match when={check()} keyed>
          {(task) => (
            <PaymentCheck
              amount={task.amount}
              to={task.to}
              onAnswer={(forWinner) => props.money!.onAnswer!(task.id, forWinner)}
              onAddPrizeMoney={() => setMoneyPage({ kind: "prize_money" })}
              onDone={leave}
            />
          )}
        </Match>
        <Match when={winners()}>
          {(task) => (
            <RewardWinners
              task={task()}
              onReview={() => setPaying(task())}
              onPayOne={(winner) => setPaying(payOne(task(), winner))}
            />
          )}
        </Match>
        <Match when={song()}>{(current) => <RewardRows rows={current().facts} />}</Match>
        <Match when={true}>
          <RewardsHome
            {...props.rewards}
            accountTasks={props.money?.tasks}
            tasks={tasks()}
            songs={props.songs}
            onAccountTask={setMoneyPage}
            onTask={(task) => {
              // An unclear or unfinished payment opens on itself, not on the list to pay from.
              if (task.kind === "winners" && !task.checking && !task.unfinished) setWinners(task);
              else setPaying(task);
            }}
            onSong={(item) => setSongId(item.id)}
          />
        </Match>
      </Switch>
    );
  }

  function Payment() {
    return (
      <Show when={paying()}>
        {(task) => (
          <RewardPayment
            task={task()}
            accounts={props.payments.accounts}
            prizeMoney={{
              balance: props.money?.balance,
              onCheckTransaction: props.money?.onCheckTransaction,
            }}
            onPay={(item) => send(item, props.payments.onPay)}
            onCheck={props.payments.onCheck ? checkPayment : undefined}
            onResend={props.payments.onResend ? resendPayment : undefined}
            onCancel={props.payments.onCancel ? cancelPayment : undefined}
            onClose={() => {
              setPaying(null);
              leave();
            }}
          />
        )}
      </Show>
    );
  }

  return {
    Page,
    Payment,
    leave,
    /** A payment covers the page on a phone. */
    paying: () => paying() !== null,
    /** Things waiting for the owner. */
    waiting: () => (props.money?.tasks.length ?? 0) + props.tasks.length,
    /** Names the page inside Rewards; undefined on its home. */
    title: () => moneyTitle() ?? (winners() ? "Pay winners" : song()?.title),
  };
}
