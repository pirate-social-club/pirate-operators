import type { Observation } from "./live-checkout.ts";

type ReceiptOutcome = "pending" | "mined" | "reverted";
type SubmittedNotice =
  | { source: "reload" }
  | { source: "receipt"; outcome: ReceiptOutcome }
  | { source: "server"; phase: "waiting" | "expired" };

// An observed transaction can disappear or be replaced before confirmation.
// Only a recorded transaction is authoritative on the next server check.
// A wallet receipt outcome is display only; only the service marks an order paid.
type Purchase =
  | { kind: "none" }
  | { kind: "submitted"; tx?: string; receipt?: ReceiptOutcome; display: SubmittedNotice }
  | { kind: "seen" | "missing" | "recorded"; tx: string }
  | { kind: "released" | "other"; tx?: string };

type LastCheck =
  | { kind: "idle" | "stale" }
  | { kind: "verified"; result: Observation }
  | { kind: "failed"; message: Refusal };

/** Signed out, nothing here for this account, or no answer to a press. */
export type Refusal = "sign_in" | "not_found" | "unchecked";

type InFlight = "manual" | "auto";

export interface PaymentState {
  purchase: Purchase;
  last: LastCheck;
  inFlight?: InFlight;
  quote: "open" | "expired";
}

type Event =
  | { type: "submitted"; tx?: string; sent?: boolean }
  | { type: "unsent" }
  | { type: "receipt"; outcome: ReceiptOutcome; tx: string }
  | { type: "verify"; automatic?: boolean }
  | { type: "verified"; result: Observation }
  | { type: "failed"; message: Refusal }
  | { type: "cancelled" }
  | { type: "quoteExpired" }
  | { type: "stale"; result: Observation };

export function initialPayment(view: { phase: string; purchaseHash?: string }): PaymentState {
  return {
    purchase: view.phase === "released"
      ? { kind: "released", tx: view.purchaseHash }
      : view.purchaseHash
        ? { kind: "recorded", tx: view.purchaseHash }
        : { kind: "none" },
    last: { kind: "idle" },
    inFlight: undefined,
    quote: view.phase === "expired" || view.phase === "released" ? "expired" : "open",
  };
}

export function paymentTransition(state: PaymentState, event: Event): PaymentState {
  switch (event.type) {
    case "submitted":
      // A wallet reply can arrive while a server check is in flight.
      // Never replace a transaction already observed by the service.
      if (state.purchase.kind === "none") {
        const purchase: Purchase = event.sent && event.tx
          ? { kind: "submitted", tx: event.tx, receipt: "pending", display: { source: "receipt", outcome: "pending" } }
          : { kind: "submitted", tx: event.tx, display: { source: "reload" } };
        return { ...state, purchase };
      }
      if (state.purchase.kind === "submitted" && event.sent && event.tx &&
          state.purchase.receipt !== "mined" && state.purchase.receipt !== "reverted") {
        return {
          ...state,
          purchase: {
            ...state.purchase,
            tx: state.purchase.tx ?? event.tx,
            receipt: "pending",
            display: { source: "receipt", outcome: "pending" },
          },
        };
      }
      return state;
    case "unsent":
      // Only a request without a hash can turn out to have bought nothing.
      return state.purchase.kind === "submitted" && !state.purchase.tx
        ? { ...state, purchase: { kind: "none" } } : state;
    case "receipt":
      // Receipt status is display only and never replaces service observation,
      // but a newer wallet receipt replaces a prior waiting or expired notice.
      if (state.purchase.kind === "none") {
        return {
          ...state,
          purchase: {
            kind: "submitted",
            tx: event.tx,
            receipt: event.outcome,
            display: { source: "receipt", outcome: event.outcome },
          },
        };
      }
      if (state.purchase.kind === "submitted") {
        return {
          ...state,
          purchase: {
            ...state.purchase,
            tx: state.purchase.tx ?? event.tx,
            receipt: event.outcome,
            display: { source: "receipt", outcome: event.outcome },
          },
        };
      }
      return state;
    case "verify":
      // Keep the last verified answer visible during repeat checks without flicker.
      return {
        ...state,
        last: event.automatic || state.last.kind === "verified" ? state.last : { kind: "idle" },
        inFlight: event.automatic ? "auto" : "manual",
      };
    case "cancelled":
      return state.inFlight === undefined ? state : { ...state, inFlight: undefined };
    case "failed":
      return { ...state, last: { kind: "failed", message: event.message }, inFlight: undefined };
    case "quoteExpired":
      return { ...state, quote: "expired" };
    case "stale":
      // A queued timer from an earlier check cannot invalidate a newer result.
      return state.last.kind === "verified" && state.last.result === event.result
        ? { ...state, last: { kind: "stale" } }
        : state;
    case "verified": {
      const { result } = event;
      let purchase = state.purchase;
      if (result.phase === "other_purchase") {
        purchase = { kind: "other", tx: result.tx ?? (purchase.kind === "none" ? undefined : purchase.tx) };
      } else if (result.phase === "released") {
        purchase = { kind: "released", tx: result.tx ?? (purchase.kind === "none" ? undefined : purchase.tx) };
      } else if (purchase.kind !== "recorded" && purchase.kind !== "released" && purchase.kind !== "other") {
        if (result.tx) {
          purchase = { kind: result.phase === "confirming" ? "seen" : "recorded", tx: result.tx };
        } else if (purchase.kind === "submitted") {
          if (result.phase === "expired" && purchase.receipt !== "reverted") {
            purchase = { ...purchase, display: { source: "server", phase: "expired" } };
          } else if (result.phase === "waiting" &&
              purchase.receipt !== "mined" && purchase.receipt !== "reverted") {
            purchase = { ...purchase, display: { source: "server", phase: "waiting" } };
          }
        } else if (purchase.kind === "seen") {
          // A submitted buy may still be waiting to be mined. Only a
          // transaction previously seen by the service can disappear.
          purchase = { kind: "missing", tx: purchase.tx };
        }
      }
      return {
        purchase,
        last: { kind: "verified", result },
        inFlight: undefined,
        quote: result.phase === "expired" || result.phase === "released" || result.phase === "other_purchase" ? "expired" : state.quote,
      };
    }
  }
}

/** One screen: a mark, a heading and one line. */
export interface PaymentNotice {
  title: string;
  detail: string;
  mark: "waiting" | "done" | "failed" | "recoverable" | "uncertain";
}
const notice = (mark: PaymentNotice["mark"], title: string, detail: string): PaymentNotice => ({ mark, title, detail });

export const youCanLeave = "You can leave this page.";
const checkingPayment = notice("waiting", "Checking your payment", youCanLeave);
const notFound = notice("uncertain", "Couldn’t find your payment", "Don’t pay again.");
const messages: Record<Exclude<Observation["phase"], "waiting">, PaymentNotice> = {
  expired: notice("recoverable", "This price expired", "Check any payment you sent."),
  confirming: checkingPayment,
  preparing: notice("waiting", "Getting storage ready", "Your payment went through."),
  released: notice("recoverable", "This storage ends too soon", "The host can set up a new stream."),
  other_purchase: notice("failed", "This payment doesn’t count", "It came from another sender or with different terms, so it can’t be used here."),
  ready: notice("done", "Paid", "The host can go live now."),
  live: notice("done", "Paid", "The live has started."),
  ended: notice("done", "Paid", "The live is over."),
};

export function paymentView({ purchase, last, inFlight, quote }: PaymentState) {
  const result = last.kind === "verified" ? last.result : undefined;
  const open = quote === "open" && purchase.kind === "none";
  // Only a receipt for this exact purchase says so, never a missing answer.
  const failed = purchase.kind === "submitted" && purchase.receipt === "reverted";
  /** The service has the payment, whatever the last look said. */
  const kept = purchase.kind === "recorded" || purchase.kind === "released" ? purchase.tx : undefined;
  // Without a hash only the chain can say whether anything was sent.
  const lost = purchase.kind === "submitted" && !purchase.tx;
  const missed = purchase.kind === "missing" || lost;
  const expired = purchase.kind === "submitted" && purchase.display.source === "server" &&
    purchase.display.phase === "expired";
  /** The live has begun, so nothing about this payment can change any more. */
  const used = result?.phase === "live" || result?.phase === "ended" ? result.phase : undefined;
  const message = (): PaymentNotice => {
    if (used) return messages[used];
    if (purchase.kind === "other") return messages.other_purchase;
    if (purchase.kind === "released") return messages.released;
    if (expired || (purchase.kind === "none" && quote === "expired")) return messages.expired;
    if (missed) return notFound;
    if (purchase.kind === "recorded") return result?.phase === "ready" ? messages.ready : messages.preparing;
    return checkingPayment;
  };
  return {
    /** Why only a person can go further, when the service refused. */
    refused: last.kind === "failed" ? last.message : undefined,
    stale: last.kind === "stale",
    message: message(),
    /** The service itself says that this price is over and has found no payment. */
    over: result?.phase === "expired" && message() === messages.expired,
    failed, recorded: kept,
    tx: purchase.kind === "none" ? undefined : purchase.tx,
    released: purchase.kind === "released",
    other: purchase.kind === "other",
    ready: result?.phase === "ready" ? result : undefined,
    used: used !== undefined,
    /** What another page of this payer said, while the service has found nothing. */
    reported: open ? result?.reported : undefined,
    checking: inFlight !== undefined,
    answered: result !== undefined,
    heldUntilMs: result?.heldUntilMs,
    heldUntilMono: result?.heldUntilMono,
    sent: purchase.kind !== "none",
    lost,
    /** Looking has gone on without the service finding it. */
    unseen: purchase.kind === "submitted" && purchase.display.source === "server" && purchase.display.phase === "waiting",
    /** The service may still have something new to say. */
    follow: purchase.kind !== "released" && purchase.kind !== "other" && !used && result?.phase !== "ready" && last.kind !== "stale",
    /** The message already says why the check cannot go further by itself. */
    unclear: expired || missed || (purchase.kind === "none" && quote === "expired"),
    /** The wallet can still say what became of this purchase. */
    receiptOf: purchase.kind === "submitted" && purchase.receipt !== "mined" && purchase.receipt !== "reverted"
      ? purchase.tx : undefined,
    canPay: open && last.kind !== "failed" && last.kind !== "stale",
    open,
  };
}
