// The Rewards section's state: which page is open inside Management and which
// payment is on screen. What became of each payment is kept in payment-holds.
import { createSignal, Match, Show, Switch } from "solid-js";
import { GasPage, PaymentCheck, PrizeMoney, type PaymentAnswer, type PrizeMoneyProps } from "./account-pages.tsx";
import { RewardPayment, type RewardPaymentProps } from "./reward-payment.tsx";
import { createPaymentHolds } from "./payment-holds.ts";
import {
  accountCopy,
  openPayment,
  payOne,
  type AccountTask,
  type RewardSong,
  type RewardTask,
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

export function createRewardsPages(props: RewardsPagesProps) {
  const [songId, setSongId] = createSignal<string | null>(null);
  const [winnersId, setWinnersId] = createSignal<string | null>(null);
  const [moneyPage, setMoneyPage] = createSignal<MoneyPage | null>(null);
  // Held apart from the list: a finished task leaves the list while its
  // result is still on screen.
  const [paying, setPaying] = createSignal<RewardTask | null>(null);
  const holds = createPaymentHolds(() => props.tasks);
  const tasks = holds.tasks;
  // The list is read again each time, so it shows what is true now.
  const winners = () =>
    tasks().find((task): task is Winners => task.kind === "winners" && task.id === winnersId());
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
    setWinnersId(null);
    setMoneyPage(null);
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
              blocked={holds.openId() !== undefined && holds.openId() !== task().id}
              onReview={() => setPaying(task())}
              onPayOne={(winner) => setPaying(payOne(task(), winner))}
              onOpen={() => setPaying(openPayment(task()))}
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
              if (task.kind === "winners" && !task.checking && !task.open) setWinnersId(task.id);
              else setPaying(openPayment(task));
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
            onPay={(item) => holds.send(item, props.payments.onPay)}
            onCheck={
              props.payments.onCheck
                ? (item) => holds.check(item, props.payments.onCheck!)
                : undefined
            }
            // Wire `onResend` only where a second send cannot pay twice (a
            // payout the contract pays once). Without that guard this would pay
            // someone again.
            onResend={
              props.payments.onResend
                ? (item) => holds.resend(item, props.payments.onResend!)
                : undefined
            }
            onCancel={
              props.payments.onCancel
                ? (item) => holds.cancel(item, props.payments.onCancel!)
                : undefined
            }
            onClose={() => {
              setPaying(null);
              // One at a time keeps its list: the next Pay is there.
              if (!winners()?.oneAtATime) leave();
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
