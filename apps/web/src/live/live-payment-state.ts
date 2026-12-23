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
  | { kind: "released"; tx?: string };

type LastCheck =
  | { kind: "idle" | "stale" }
  | { kind: "verified"; result: Observation }
  | { kind: "failed"; message: string };

type InFlight = "manual" | "auto";

export interface PaymentState {
  purchase: Purchase;
  last: LastCheck;
  inFlight?: InFlight;
  quote: "open" | "expired";
}

type Event =
  | { type: "submitted"; tx?: string; sent?: boolean }
  | { type: "receipt"; outcome: ReceiptOutcome; tx: string }
  | { type: "verify"; automatic?: boolean }
  | { type: "verified"; result: Observation }
  | { type: "failed"; message: string }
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
      if (result.phase === "released") {
        purchase = { kind: "released", tx: result.tx ?? (purchase.kind === "none" ? undefined : purchase.tx) };
      } else if (purchase.kind !== "recorded" && purchase.kind !== "released") {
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
        quote: result.phase === "expired" || result.phase === "released" ? "expired" : state.quote,
      };
    }
  }
}

const checkingPayment = "Checking your payment. Don’t pay again.";
const priceExpired = "This price expired. Check any payment you sent.";
const messages: Record<Observation["phase"], string> = {
  waiting: "",
  expired: priceExpired,
  confirming: checkingPayment,
  preparing: "Paid. Getting storage ready.",
  released: "No longer covers a full replay. The host can set up a new stream.",
  ready: "Paid. Storage is ready.",
};

export function paymentView({ purchase, last, inFlight, quote }: PaymentState) {
  const result = last.kind === "verified" ? last.result : undefined;
  const open = quote === "open" && purchase.kind === "none";
  const error = last.kind === "failed" ? last.message
    : last.kind === "stale" ? "Checked a while ago. Check again before you go live." : "";
  // Only a receipt for this exact purchase says so, never a missing answer.
  const failed = purchase.kind === "submitted" && purchase.receipt === "reverted";
  const message = () => {
    if (purchase.kind === "submitted") {
      if (purchase.display.source === "server") {
        return purchase.display.phase === "expired" ? priceExpired
          // Without a hash only the wallet can say whether anything was sent.
          : purchase.tx ? "Not found yet. Don’t pay again." : "Check your wallet. Don’t pay again.";
      }
      return purchase.tx ? checkingPayment : "Check your wallet. Don’t pay again.";
    }
    if (purchase.kind === "missing") return "This payment can’t be seen now. Don’t pay again.";
    if (purchase.kind === "released") return messages.released;
    if (purchase.kind === "none" && quote === "expired") return messages.expired;
    if (result) return messages[result.phase];
    if (purchase.kind === "seen") return checkingPayment;
    if (purchase.kind === "recorded") return messages.preparing;
    return "";
  };
  return {
    error, message: message(), failed,
    tx: purchase.kind === "none" ? undefined : purchase.tx,
    recorded: purchase.kind === "recorded" || purchase.kind === "released" ? purchase.tx : undefined,
    released: purchase.kind === "released",
    ready: result?.phase === "ready" ? result : undefined,
    checking: inFlight !== undefined,
    answered: result !== undefined,
    sent: purchase.kind !== "none",
    /** The service may still have something new to say. */
    follow: purchase.kind !== "released" && result?.phase !== "ready" && last.kind !== "stale",
    /** The message already says why the check cannot go further by itself. */
    unclear: purchase.kind === "missing" || (purchase.kind === "none" && quote === "expired") ||
      (purchase.kind === "submitted" && purchase.display.source === "server" && purchase.display.phase === "expired"),
    /** The wallet can still say what became of this purchase. */
    receiptOf: purchase.kind === "submitted" && purchase.receipt !== "mined" && purchase.receipt !== "reverted"
      ? purchase.tx : undefined,
    canPay: open && !error,
    open,
  };
}
