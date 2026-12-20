// What the Rewards section shows. Amounts arrive formatted: this layer never
// does money arithmetic.
export interface RewardSong {
  readonly id: string;
  readonly title: string;
  readonly coverSrc?: string;
  /** "$8 left · ends 11 November", or "Ended". */
  readonly summary: string;
  readonly facts: readonly RewardRow[];
}

export interface RewardRow {
  readonly label: string;
  readonly value: string;
}

export interface RewardWinner {
  readonly id: string;
  readonly name: string;
  readonly amount: string;
}

interface RewardTaskBase {
  readonly id: string;
  readonly song: string;
  readonly amount: string;
  /** A payment may already be out. The task stays listed but cannot be paid. */
  readonly checking?: boolean;
  /** Review rows, in order. */
  readonly rows: readonly RewardRow[];
}

export type RewardTask =
  | (RewardTaskBase & { readonly kind: "ticket" })
  | (RewardTaskBase & { readonly kind: "prize" })
  | (RewardTaskBase & {
      readonly kind: "winners";
      /** Only people who have claimed. */
      readonly winners: readonly RewardWinner[];
      readonly unclaimed: number;
    });

/**
 * How one wallet approval ended. `uncertain` means it may have been sent, so
 * the screen must not offer to pay again.
 */
export type RewardOutcome = "done" | "cancelled" | "not_enough" | "uncertain";

export const people = (count: number) => (count === 1 ? "1 person" : `${count} people`);

export function taskCopy(task: RewardTask) {
  switch (task.kind) {
    case "ticket":
      return {
        title: "Buy today's ticket",
        detail: `${task.song} · ${task.amount}`,
        action: `Pay ${task.amount}`,
        doneTitle: "Ticket bought",
        doneDetail: `${task.song} is in tonight's drawing.`,
      };
    case "prize":
      return {
        title: "Collect prize",
        detail: `${task.song} · ${task.amount}`,
        action: `Collect ${task.amount}`,
        doneTitle: "Collected",
        doneDetail: `${task.amount} is in your wallet.`,
      };
    case "winners": {
      const count = people(task.winners.length);
      return {
        title: "Pay winners",
        detail: `${task.song} · ${count} · ${task.amount}`,
        action: `Pay ${task.amount}`,
        doneTitle: "Paid",
        doneDetail: `${task.amount} sent to ${count}.`,
      };
    }
  }
}
