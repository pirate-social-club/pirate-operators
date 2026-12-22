// What is known about payments before the server's list says so. It only ever
// holds a task back, or records what a payment certainly did; it never offers a
// payment the list would not.
import { createMemo, createSignal } from "solid-js";
import type { OpenPayment, RewardOutcome, RewardTask } from "./reward-tasks.ts";

type Hold =
  /** Out, maybe out, or set up and not finished: kept until something settles it. */
  | { readonly kind: "held"; readonly checking: boolean; readonly open?: OpenPayment }
  /** Settled here. The list's older word is not believed; a newer one is. */
  | { readonly kind: "settled"; readonly listed: RewardTask | undefined };

type Work = (task: RewardTask) => Promise<RewardOutcome>;

/** The one person a payment covers, when it pays one of several one at a time. */
const onePerson = (task: RewardTask) =>
  task.kind === "winners" && task.oneAtATime && task.winners.length === 1
    ? task.winners[0].id
    : undefined;

export function createPaymentHolds(listed: () => readonly RewardTask[]) {
  const [holds, setHolds] = createSignal<ReadonlyMap<string, Hold>>(new Map());
  const [paid, setPaid] = createSignal<ReadonlySet<string>>(new Set<string>());
  const key = (task: string, winner: string) => `${task}/${winner}`;

  function known(task: RewardTask): RewardTask {
    const hold = holds().get(task.id);
    const settled = hold?.kind === "settled" && hold.listed === task;
    const state =
      hold?.kind === "held"
        ? { checking: hold.checking, open: hold.open }
        : settled
          ? { checking: false, open: undefined }
          : {};
    if (task.kind !== "winners") return { ...task, ...("checking" in state && { checking: state.checking }) };
    return {
      ...task,
      ...state,
      winners: task.winners.map((winner) =>
        paid().has(key(task.id, winner.id)) ? { ...winner, status: "paid" as const } : winner,
      ),
    };
  }

  /** Nothing left to pay because it was paid here: the list drops it next. */
  const finished = (task: RewardTask) =>
    task.kind === "winners" &&
    !task.open &&
    !task.checking &&
    task.winners.some((winner) => paid().has(key(task.id, winner.id))) &&
    !task.winners.some((winner) => winner.status === "ready" || winner.status === "paying");

  const tasks = createMemo(() => listed().map(known).filter((task) => !finished(task)));

  const put = (id: string, hold: Hold | undefined) =>
    setHolds((all) => {
      const next = new Map(all);
      if (hold) next.set(id, hold);
      else next.delete(id);
      return next;
    });
  const settle = (id: string) =>
    put(id, { kind: "settled", listed: listed().find((task) => task.id === id) });
  const declined = (task: RewardTask) =>
    put(task.id, { kind: "held", checking: false, open: { winnerId: onePerson(task), declined: true } });

  function done(task: RewardTask) {
    // Tickets and prizes stay held until the list drops them.
    if (task.kind !== "winners") return;
    const covered = onePerson(task)
      ? task.winners
      : task.winners.filter((winner) => winner.status === "ready" || winner.status === "paying");
    setPaid((all) => new Set([...all, ...covered.map((winner) => key(task.id, winner.id))]));
    settle(task.id);
  }

  return {
    tasks,
    /** The one winners task with a payment out or unfinished. */
    openId: () =>
      tasks().find(
        (task) =>
          task.kind === "winners" &&
          (!!task.open || !!task.checking || task.winners.some((winner) => winner.status === "paying")),
      )?.id,
    async send(task: RewardTask, work: Work) {
      const before = holds().get(task.id);
      put(task.id, {
        kind: "held",
        checking: true,
        open: task.kind === "winners" ? { winnerId: onePerson(task) } : undefined,
      });
      const outcome = await work(task);
      if (outcome === "done") done(task);
      // A winners payment refused in the wallet is still open on the server.
      else if (outcome === "cancelled" && task.kind === "winners") declined(task);
      // Certainly not sent: back to how it was before this try.
      else if (outcome !== "uncertain") put(task.id, before);
      return outcome;
    },
    async check(task: RewardTask, work: Work) {
      const outcome = await work(task);
      if (outcome === "done") done(task);
      else if (outcome === "cancelled") {
        if (task.kind === "winners") declined(task);
        else settle(task.id);
      }
      return outcome;
    },
    /** The first send may be out, so only `done` changes anything. */
    async resend(task: RewardTask, work: Work) {
      const outcome = await work(task);
      if (outcome === "done") done(task);
      return outcome;
    },
    async cancel(task: RewardTask, work: (task: RewardTask) => Promise<void>) {
      await work(task);
      settle(task.id);
    },
  };
}
