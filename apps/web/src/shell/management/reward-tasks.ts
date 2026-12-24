// What the Rewards section shows. Amounts arrive formatted: this layer never
// does money arithmetic.
export interface RewardRow {
  readonly label: string;
  readonly value: string;
}

export interface RewardSong {
  readonly id: string;
  readonly title: string;
  readonly coverSrc?: string;
  /** "4 entered · 2 tickets", or "6 entered · No ticket today". */
  readonly summary: string;
  /** "$8 left". */
  readonly left: string;
  readonly facts: readonly RewardRow[];
}

export interface PastDrawing {
  readonly date: string;
  readonly results: readonly { readonly song: string; readonly outcome: string }[];
}

export type WinnerStatus = "ready" | "paying" | "unclaimed" | "on_hold" | "paid" | "expired";

export interface RewardWinner {
  readonly id: string;
  readonly name: string;
  readonly amount: string;
  readonly status: WinnerStatus;
  /** Their shortened address, under a name that anyone could have chosen. */
  readonly wallet?: string;
  /** "until 28 Dec": when the time to claim ends or ended. */
  readonly until?: string;
}

interface RewardTaskBase {
  readonly id: string;
  readonly amount: string;
  /** A payment may already be out. The task opens on that check and cannot be paid. */
  readonly checking?: boolean;
  /** Review rows, in order. */
  readonly rows: readonly RewardRow[];
}

export type RewardTask =
  | (RewardTaskBase & { readonly kind: "tickets"; readonly songs: number; readonly tickets: number })
  | (RewardTaskBase & { readonly kind: "prize"; readonly song: string })
  | (RewardTaskBase & {
      readonly kind: "winners";
      readonly winners: readonly RewardWinner[];
      /** Each ready person is paid on their own, when one payment cannot cover them. */
      readonly oneAtATime?: boolean;
      /**
       * A payment already set up and not finished: nothing else may be paid
       * while it is open. With `checking` it may have gone out; without, it
       * waits for approval.
       */
      readonly open?: OpenPayment;
    });

export interface OpenPayment {
  /** Set when it pays one person only. */
  readonly winnerId?: string;
  /** The wallet was closed or refused it, which look the same. */
  readonly declined?: boolean;
}

type Winners = Extract<RewardTask, { kind: "winners" }>;

/**
 * One winner of a payment that cannot cover everyone. It keeps the task's id:
 * nothing else in that task may be paid while this payment is unclear.
 */
export function payOne(task: Winners, winner: RewardWinner): Winners {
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

/** The part of a task its open payment covers. */
export function openPayment(task: RewardTask): RewardTask {
  if (task.kind !== "winners") return task;
  const winner = task.winners.find((item) => item.id === task.open?.winnerId);
  return winner ? payOne(task, winner) : task;
}

/**
 * How one wallet approval ended. From a first send, `cancelled`,
 * `wrong_account` and `not_enough` mean nothing was sent. `uncertain` means it
 * may have been, so the screen must not offer a second payment. The wallet's
 * own "cancelled" is `uncertain` here: it answers that also when its window is
 * closed while it sends.
 */
export type RewardOutcome = "done" | "cancelled" | "wrong_account" | "not_enough" | "uncertain";

/** The two accounts money is sent to, and what the payout account takes. */
export interface RewardAccounts {
  readonly ticketWallet: string;
  readonly payoutAccount: string;
  /** "test ETH", "Test USDm" and "MegaETH testnet": someone has to send these. */
  readonly payoutGas: string;
  readonly payoutToken: string;
  readonly payoutNetwork: string;
}

/** The calls that move money, and where it goes. */
export interface RewardPayments {
  readonly accounts: RewardAccounts;
  /** One wallet approval. A failure counts as uncertain. */
  readonly onPay: (task: RewardTask) => Promise<RewardOutcome>;
  /**
   * Looks for a payment that may be out. It is asked again by itself until it
   * answers, so it only reads. Answer `cancelled` only when the payment certainly
   * did not go out; any other answer but `done` keeps the check open.
   */
  readonly onCheck: (task: RewardTask) => Promise<RewardOutcome>;
  /** Winners only: withdraws a payment that was declined or has not cleared. */
  readonly onCancel?: (task: RewardTask) => Promise<void>;
}

/** How an answer about money sent from outside Management ended. */
export type PaymentAnswer = "cleared" | "short" | "unrecorded";

/** Money the owner has to look after, listed above the payments. */
export type AccountTask =
  | { readonly id: string; readonly kind: "payment_check"; readonly amount: string; readonly to: string }
  | { readonly id: string; readonly kind: "prize_money"; readonly balance: string }
  | { readonly id: string; readonly kind: "gas" };

export function accountCopy(task: AccountTask) {
  switch (task.kind) {
    case "payment_check":
      return {
        title: "Check a payment",
        detail: `${task.amount} left the payout account`,
        header: "Check a payment",
      };
    case "prize_money":
      return { title: "Add prize money", detail: `${task.balance} in the account`, header: "Prize money" };
    case "gas":
      return { title: "Add gas", detail: "Payout account is low", header: "Gas" };
  }
}

const count = (value: number, one: string, many: string) =>
  `${value} ${value === 1 ? one : many}`;
export const people = (value: number) => count(value, "person", "people");
export const ready = (winners: readonly RewardWinner[]) =>
  winners.filter((winner) => winner.status === "ready" || winner.status === "paying").length;

export function taskCopy(task: RewardTask) {
  switch (task.kind) {
    case "tickets":
      return {
        title: "Buy today’s tickets",
        detail: `${count(task.songs, "song", "songs")} · ${task.amount}`,
        action: `Pay ${task.amount}`,
        header: "Pay",
        sending: `Sending ${task.amount}`,
        doneTitle: "Tickets bought",
        doneDetail: `${count(task.tickets, "ticket", "tickets")} for today’s drawing.`,
        checkingTitle: "Checking this payment",
        unconfirmedTitle: "Couldn’t confirm the payment",
        checkingDetail: "Nothing else can be bought until it clears.",
        shortTitle: "Not enough USDC",
        shortDetail: "Add USDC to the ticket wallet, then pay. Nothing was sent.",
        addLabel: "Add USDC",
      };
    case "prize":
      return {
        title: "Collect prize",
        detail: `${task.song} · ${task.amount}`,
        action: `Collect ${task.amount}`,
        header: "Collect",
        sending: `Collecting ${task.amount}`,
        doneTitle: "Collected",
        doneDetail: `${task.amount} is in the ticket wallet. Add prize money before you pay winners.`,
        checkingTitle: "Checking this collection",
        unconfirmedTitle: "Couldn’t confirm the collection",
        checkingDetail: "Don’t collect again until it clears.",
        shortTitle: "Can’t pay the fee",
        shortDetail: "The ticket wallet needs a little ETH. Nothing was sent.",
        addLabel: "Add funds",
      };
    case "winners": {
      const paid = people(ready(task.winners));
      const waiting = !!task.open && !task.checking;
      const only = task.winners.find((winner) => winner.id === task.open?.winnerId);
      return {
        title: waiting ? "Finish a payment" : "Pay winners",
        detail: waiting
          ? only
            ? `${only.amount} to ${only.name}`
            : `${task.amount} to ${paid}`
          : `${paid} · ${task.amount}`,
        action: "Approve in wallet",
        header: "Pay",
        sending: `Sending ${task.amount}`,
        doneTitle: "Paid",
        doneDetail: `${task.amount} sent to ${paid}.`,
        checkingTitle: "Checking this payment",
        unconfirmedTitle: "Couldn’t confirm the payment",
        checkingDetail: "Nothing else can be paid until it clears.",
        shortTitle: "Not enough prize money",
        shortDetail: "Add prize money, then pay. Nothing was sent.",
        addLabel: "Add prize money",
      };
    }
  }
}
