// Every payment in Management is owned here, not by the screen that shows it. A
// task with a call out (pay, cancel) cannot start another,
// whether or not its screen is open, and closing a screen releases nothing.
// A payment that may be out is looked for by itself; looking holds nothing back.
// Until the server's list says so, this only holds a task back or records what a
// payment certainly did; it never offers a payment the list would not.
//
// The screen only avoids double taps; the server must refuse a second payment
// for the same winners, and this must not be connected until it does. Nothing
// here outlives Management being closed.
import { createMemo, createSignal } from "solid-js";
import { openPayment, type AccountTask, type OpenPayment, type PaymentAnswer, type RewardOutcome, type RewardTask } from "./reward-tasks.ts";

export type PaymentCall = "pay" | "cancel";

export type StopReason = "wrong_account" | "not_enough";

/** What a payment's screen shows. */
export interface PaymentView {
  readonly step: "review" | "wrong_account" | "sending" | "done" | "uncertain" | "unconfirmed" | "not_enough";
  /** A call is out: nothing else may start. */
  readonly calling?: PaymentCall;
  /** A winners payment set up and not finished, so it can still be cancelled. */
  readonly open: boolean;
  readonly declined: boolean;
  /** Why looking for the payment stopped, when that is known. */
  readonly reason?: StopReason;
  readonly cancelFailed: boolean;
}

/** What the screen for money that left the payout account shows. */
export interface CheckView {
  readonly busy: boolean;
  readonly result?: PaymentAnswer;
  readonly failed: boolean;
}

type Hold =
  /** Out, maybe out, or set up and not finished: kept until something settles it. */
  | { readonly kind: "held"; readonly checking: boolean; readonly open?: OpenPayment }
  /** Settled here. The list's older word is not believed; a newer one is. */
  | { readonly kind: "settled"; readonly listed: RewardTask | undefined; readonly finished: boolean };

interface Note {
  readonly result?: "done" | "wrong_account" | "not_enough";
  readonly cancelFailed?: boolean;
  /** Refused in the wallet with nothing left open. */
  readonly declined?: boolean;
}

interface Check {
  readonly attempt: number;
  readonly busy: boolean;
  readonly result?: PaymentAnswer;
  readonly failed?: boolean;
  readonly listed?: AccountTask;
}

type Work = (task: RewardTask) => Promise<RewardOutcome>;

/** The one person a payment covers, when it pays one of several one at a time. */
const onePerson = (task: RewardTask) =>
  task.kind === "winners" && task.oneAtATime && task.winners.length === 1
    ? task.winners[0].id
    : undefined;

/** A call that fails may still have gone out. */
async function ask(work: () => Promise<RewardOutcome>): Promise<RewardOutcome> {
  try {
    return await work();
  } catch {
    return "uncertain";
  }
}

export function createPaymentHolds(
  listed: () => readonly RewardTask[],
  listedAccounts: () => readonly AccountTask[] = () => [],
) {
  // Plain maps, so that a hold exists before the call it guards goes out: a
  // signal write is only seen after the current turn.
  const holds = new Map<string, Hold>();
  const calls = new Map<string, { readonly attempt: number; readonly call: PaymentCall }>();
  const notes = new Map<string, Note>();
  const checks = new Map<string, Check>();
  const paid = new Set<string>();
  /** Looked for without an answer for a while, with the reason when known. */
  const quiet = new Map<string, StopReason | undefined>();
  let attempts = 0;
  const [version, setVersion] = createSignal(0);
  const changed = () => void setVersion((value) => value + 1);

  const key = (task: string, winner: string) => `${task}/${winner}`;
  const current = (id: string) => listed().find((task) => task.id === id);
  const account = (id: string) => listedAccounts().find((task) => task.id === id);

  function known(task: RewardTask): RewardTask {
    const hold = holds.get(task.id);
    const state =
      hold?.kind === "held"
        ? { checking: hold.checking, open: hold.open }
        : hold?.listed === task
          ? { checking: false, open: undefined }
          : {};
    if (task.kind !== "winners") return { ...task, ...("checking" in state && { checking: state.checking }) };
    return {
      ...task,
      ...state,
      winners: task.winners.map((winner) =>
        paid.has(key(task.id, winner.id)) ? { ...winner, status: "paid" as const } : winner,
      ),
    };
  }

  /** Paid here, with nothing left to do: gone until the list says otherwise. */
  function finished(task: RewardTask) {
    const hold = holds.get(task.id);
    if (hold?.kind === "settled" && hold.finished) return hold.listed === task;
    const shown = known(task);
    return (
      shown.kind === "winners" &&
      !shown.open &&
      !shown.checking &&
      shown.winners.some((winner) => paid.has(key(task.id, winner.id))) &&
      !shown.winners.some((winner) => winner.status === "ready" || winner.status === "paying")
    );
  }

  const tasks = createMemo(() => {
    version();
    return listed().filter((task) => !finished(task)).map(known);
  });

  const settle = (id: string, done = false) =>
    holds.set(id, { kind: "settled", listed: current(id), finished: done });
  const declined = (task: RewardTask) =>
    holds.set(task.id, { kind: "held", checking: false, open: { winnerId: onePerson(task), declined: true } });

  function done(task: RewardTask) {
    notes.set(task.id, { result: "done" });
    if (task.kind !== "winners") return void settle(task.id, true);
    const covered = onePerson(task)
      ? task.winners
      : task.winners.filter((winner) => winner.status === "ready" || winner.status === "paying");
    for (const winner of covered) paid.add(key(task.id, winner.id));
    settle(task.id);
  }

  /**
   * Makes one call for a task, or refuses while another is out. `begin` takes
   * the hold before the call goes out. A late answer only counts while its
   * attempt is still the task's own.
   */
  async function run<T>(
    id: string,
    call: PaymentCall,
    begin: () => void,
    work: () => Promise<T>,
    answered: (result: T) => void,
  ) {
    if (calls.has(id)) return false;
    const attempt = ++attempts;
    calls.set(id, { attempt, call });
    notes.delete(id);
    begin();
    changed();
    const result = await work();
    if (calls.get(id)?.attempt !== attempt) return false;
    calls.delete(id);
    answered(result);
    changed();
    return true;
  }

  /** Payments that may be out, once our own send has ended. */
  const unclear = () => {
    version();
    return tasks().filter((task) => task.checking && calls.get(task.id)?.call !== "pay");
  };

  return {
    tasks,
    /** Their ids, in one value that only changes when they do. */
    unclearIds: createMemo(() => unclear().map((task) => task.id).join("\n")),
    /** The one winners task with a payment out or unfinished. */
    openId: () =>
      tasks().find(
        (task) =>
          task.kind === "winners" &&
          (!!task.open || !!task.checking || task.winners.some((winner) => winner.status === "paying")),
      )?.id,

    view(task: RewardTask): PaymentView {
      version();
      const hold = holds.get(task.id);
      const note = notes.get(task.id);
      const calling = calls.get(task.id)?.call;
      const newest = current(task.id);
      const listedState = newest ?? task;
      const state =
        hold?.kind === "held"
          ? hold
          : hold && hold.listed === newest
            ? { checking: false, open: undefined }
            : {
                checking: !!listedState.checking,
                open: listedState.kind === "winners" ? listedState.open : undefined,
              };
      return {
        step: note?.result ?? (calling === "pay" ? "sending" : !state.checking ? "review" : quiet.has(task.id) ? "unconfirmed" : "uncertain"),
        calling,
        // One that may be out has not cleared, so it can be cancelled too.
        open: !!state.open || (task.kind === "winners" && state.checking),
        declined: !state.checking && !!(state.open?.declined || note?.declined),
        reason: quiet.get(task.id),
        cancelFailed: !!note?.cancelFailed,
      };
    },
    /** A screen opened or started again shows no old answer. A call still out stays. */
    opened(id: string) {
      if (calls.has(id)) return;
      notes.delete(id);
      const hold = holds.get(id);
      if (hold?.kind === "settled" && hold.listed !== current(id)) holds.delete(id);
      changed();
    },

    send(task: RewardTask, work: Work) {
      const before = holds.get(task.id);
      // Certainly not sent: back to how it was before this try.
      const restore = () => void (before ? holds.set(task.id, before) : holds.delete(task.id));
      return run(
        task.id,
        "pay",
        () =>
          holds.set(task.id, {
            kind: "held",
            checking: true,
            open: task.kind === "winners" ? { winnerId: onePerson(task) } : undefined,
          }),
        () => ask(() => work(task)),
        (outcome) => {
          if (outcome === "done") done(task);
          // A winners payment refused in the wallet is still open on the server.
          else if (outcome === "cancelled" && task.kind === "winners") declined(task);
          else if (outcome === "cancelled") {
            restore();
            notes.set(task.id, { declined: true });
          } else if (outcome !== "uncertain") {
            restore();
            notes.set(task.id, { result: outcome });
          }
        },
      );
    },
    /**
     * Looks once for a payment that may be out: true when it needs no further
     * look, "quiet" when it gives a reason only a person can put right. It holds nothing back, so an answer that comes after a newer call
     * began is dropped, and a failed look leaves everything as it was.
     */
    async look(id: string, work: Work, signal: AbortSignal) {
      const listedTask = unclear().find((task) => task.id === id);
      if (!listedTask || calls.has(id)) return false;
      const task = openPayment(listedTask);
      const started = attempts;
      const outcome = await work(task);
      if (signal.aborted || attempts !== started || calls.has(id)) return false;
      if (outcome === "done") done(task);
      else if (outcome === "cancelled") {
        if (task.kind === "winners") declined(task);
        else {
          settle(id);
          notes.set(id, { declined: true });
        }
      } else if (outcome === "uncertain") {
        if (quiet.has(id)) quiet.set(id, undefined);
      } else quiet.set(id, outcome);
      changed();
      if (outcome === "done" || outcome === "cancelled") return true;
      return outcome === "uncertain" ? false : "quiet";
    },
    /** Looking has gone on without an answer, or started afresh. */
    setQuiet(id: string, now: boolean) {
      if (!now) quiet.delete(id);
      else if (!quiet.has(id)) quiet.set(id, undefined);
      changed();
    },
    /** True only when this call withdrew the payment. */
    async cancel(task: RewardTask, work: (task: RewardTask) => Promise<void>) {
      let withdrawn = false;
      await run(
        task.id,
        "cancel",
        () => {},
        async () => {
          try {
            await work(task);
            return true;
          } catch {
            return false;
          }
        },
        (answered) => {
          withdrawn = answered;
          if (answered) settle(task.id);
          else notes.set(task.id, { cancelFailed: true });
        },
      );
      return withdrawn;
    },

    /** The account tasks, without a payment check already answered here. */
    accounts(): readonly AccountTask[] {
      version();
      return listedAccounts().filter((task) => {
        const check = checks.get(task.id);
        return !(check?.result === "cleared" && check.listed === task);
      });
    },
    checkView(id: string): CheckView {
      version();
      const check = checks.get(id);
      return { busy: !!check?.busy, result: check?.result, failed: !!check?.failed };
    },
    /** "Don't pay this person again" stays; anything else is asked again. */
    checkOpened(id: string) {
      const check = checks.get(id);
      if (!check || check.busy) return;
      const stays = check.result === "cleared" || check.result === "unrecorded";
      if (stays && check.listed === account(id)) return;
      checks.delete(id);
      changed();
    },
    /** One answer at a time, and a late one only counts for its own attempt. */
    async answer(id: string, work: () => Promise<PaymentAnswer>) {
      if (checks.get(id)?.busy) return;
      const attempt = ++attempts;
      checks.set(id, { attempt, busy: true });
      changed();
      let answered: Pick<Check, "result" | "failed" | "listed">;
      try {
        answered = { result: await work(), listed: account(id) };
      } catch {
        answered = { failed: true };
      }
      if (checks.get(id)?.attempt !== attempt) return;
      checks.set(id, { attempt, busy: false, ...answered });
      changed();
    },
  };
}
