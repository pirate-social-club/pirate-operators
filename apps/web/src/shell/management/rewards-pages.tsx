// The Rewards section's state: which page is open inside Management and which
// payment is on screen. What became of each payment is kept in payment-holds.
import { createEffect, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import { checkUntilAnswered, type Checking } from "../../../../../packages/page/check-until-answered.ts";
import { GasPage, PaymentCheck, PrizeMoney, type PrizeMoneyProps } from "./account-pages.tsx";
import { RewardPayment } from "./reward-payment.tsx";
import { createPaymentHolds } from "./payment-holds.ts";
import {
  accountCopy,
  openPayment,
  payOne,
  type AccountTask,
  type PaymentAnswer,
  type RewardPayments,
  type RewardSong,
  type RewardTask,
} from "./reward-tasks.ts";
import { RewardRows, RewardsHome, RewardWinners, type RewardsHomeProps } from "./rewards-section.tsx";

/** A payment normally clears in 2 to 10 minutes. */
const PATIENCE_MS = 15 * 60_000;

export interface RewardsPagesProps {
  readonly tasks: readonly RewardTask[];
  readonly songs: readonly RewardSong[];
  readonly rewards: Pick<RewardsHomeProps, "drawing" | "past" | "state" | "onRetry">;
  readonly payments: RewardPayments;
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
  const holds = createPaymentHolds(
    () => props.tasks,
    () => props.money?.tasks ?? [],
  );
  const tasks = holds.tasks;
  // A payment that may be out is looked for while Management is open, whether
  // or not its screen is.
  const looking = new Map<string, Checking>();
  createEffect(holds.unclearIds, (joined) => {
    const ids = joined ? joined.split("\n") : [];
    for (const [id, look] of looking) {
      if (ids.includes(id)) continue;
      look.stop();
      looking.delete(id);
      holds.setQuiet(id, false);
    }
    for (const id of ids) {
      if (looking.has(id)) continue;
      looking.set(
        id,
        checkUntilAnswered({
          ask: (signal) => holds.look(id, props.payments.onCheck, signal),
          patienceMs: PATIENCE_MS,
          onQuiet: (quiet) => holds.setQuiet(id, quiet),
        }),
      );
    }
  });
  onCleanup(() => looking.forEach((look) => look.stop()));
  function openPaymentScreen(task: RewardTask) {
    holds.opened(task.id);
    setPaying(task);
  }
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
              state={holds.checkView(task.id)}
              onAnswer={(forWinner) =>
                void holds.answer(task.id, () => props.money!.onAnswer!(task.id, forWinner))
              }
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
              onReview={() => openPaymentScreen(task())}
              onPayOne={(winner) => openPaymentScreen(payOne(task(), winner))}
              onOpen={() => openPaymentScreen(openPayment(task()))}
            />
          )}
        </Match>
        <Match when={song()}>{(current) => <RewardRows rows={current().facts} />}</Match>
        <Match when={true}>
          <RewardsHome
            {...props.rewards}
            accountTasks={props.money ? holds.accounts() : undefined}
            tasks={tasks()}
            songs={props.songs}
            onAccountTask={(task) => {
              if (task.kind === "payment_check") holds.checkOpened(task.id);
              setMoneyPage(task);
            }}
            onTask={(task) => {
              // An unclear or unfinished payment opens on itself, not on the list to pay from.
              if (task.kind === "winners" && !task.checking && !task.open) setWinnersId(task.id);
              else openPaymentScreen(openPayment(task));
            }}
            onSong={(item) => setSongId(item.id)}
          />
        </Match>
      </Switch>
    );
  }

  function Payment() {
    return (
      <Show when={paying()} keyed>
        {(task) => (
          <RewardPayment
            task={task}
            accounts={props.payments.accounts}
            view={holds.view(task)}
            prizeMoney={{
              balance: props.money?.balance,
              onCheckTransaction: props.money?.onCheckTransaction,
            }}
            onPay={() => void holds.send(task, props.payments.onPay)}
            onCheckAgain={() => looking.get(task.id)?.again()}
            onCancel={
              props.payments.onCancel
                ? () => holds.cancel(task, props.payments.onCancel!)
                : undefined
            }
            onRetry={() => holds.opened(task.id)}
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
    waiting: () => holds.accounts().length + tasks().length,
    /** Names the page inside Rewards; undefined on its home. */
    title: () => moneyTitle() ?? (winners() ? "Pay winners" : song()?.title),
  };
}
