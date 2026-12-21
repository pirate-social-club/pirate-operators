import type { Observation } from "./live-checkout.ts";

type ReceiptOutcome = "pending" | "mined" | "reverted";

// An observed transaction can disappear or be replaced before confirmation.
// Only a recorded transaction is authoritative on the next server check.
// A wallet receipt outcome is display only; only the service marks an order paid.
type Purchase =
  | { kind: "none" }
  | { kind: "submitted"; tx?: string; receipt?: ReceiptOutcome }
  | { kind: "seen" | "missing" | "recorded"; tx: string }
  | { kind: "released"; tx?: string };

type Check =
  | { kind: "idle" | "checking" | "stale" }
  | { kind: "verified"; result: Observation }
  | { kind: "failed"; message: string };

export interface PaymentState {
  purchase: Purchase;
  check: Check;
  quote: "open" | "expired";
}

type Event =
  | { type: "submitted"; tx?: string }
  | { type: "receipt"; outcome: ReceiptOutcome; tx: string }
  | { type: "verify" }
  | { type: "verified"; result: Observation }
  | { type: "failed"; message: string }
  | { type: "quoteExpired" }
  | { type: "stale"; result: Observation };

export function initialPayment(view: { phase: string; purchaseHash?: string }): PaymentState {
  return {
    purchase: view.phase === "released"
      ? { kind: "released", tx: view.purchaseHash }
      : view.purchaseHash
        ? { kind: "recorded", tx: view.purchaseHash }
        : { kind: "none" },
    check: { kind: "idle" },
    quote: view.phase === "expired" || view.phase === "released" ? "expired" : "open",
  };
}

export function paymentTransition(state: PaymentState, event: Event): PaymentState {
  switch (event.type) {
    case "submitted":
      // A wallet reply can arrive while a server check is in flight.
      // Never replace a transaction already observed by the service.
      return state.purchase.kind === "none"
        ? { ...state, purchase: { kind: "submitted", tx: event.tx } }
        : state;
    case "receipt":
      // Receipt status is display only and never replaces service observation.
      if (state.purchase.kind === "none")
        return { ...state, purchase: { kind: "submitted", tx: event.tx, receipt: event.outcome } };
      if (state.purchase.kind === "submitted")
        return { ...state, purchase: { ...state.purchase, tx: state.purchase.tx ?? event.tx, receipt: event.outcome } };
      return state;
    case "verify":
      return { ...state, check: { kind: "checking" } };
    case "failed":
      return { ...state, check: { kind: "failed", message: event.message } };
    case "quoteExpired":
      return { ...state, quote: "expired" };
    case "stale":
      // A queued timer from an earlier check cannot invalidate a newer result.
      return state.check.kind === "verified" && state.check.result === event.result
        ? { ...state, check: { kind: "stale" } }
        : state;
    case "verified": {
      const { result } = event;
      let purchase = state.purchase;
      if (result.phase === "released") {
        purchase = { kind: "released", tx: result.tx ?? (purchase.kind === "none" ? undefined : purchase.tx) };
      } else if (purchase.kind !== "recorded" && purchase.kind !== "released") {
        if (result.tx) {
          purchase = { kind: result.phase === "confirming" ? "seen" : "recorded", tx: result.tx };
        } else if (purchase.kind === "seen") {
          // A submitted buy may still be waiting to be mined. Only a
          // transaction previously seen by the service can disappear.
          purchase = { kind: "missing", tx: purchase.tx };
        }
      }
      return {
        purchase,
        check: { kind: "verified", result },
        quote: result.phase === "expired" || result.phase === "released" ? "expired" : state.quote,
      };
    }
  }
}

const messages: Record<Observation["phase"], string> = {
  waiting: "No purchase found yet. Already paid? Wait and check again.",
  expired: "The quote has expired. Check any pending payment.",
  confirming: "Confirming payment. Don’t pay again.",
  preparing: "Preparing storage. Payment confirmed.",
  released: "This storage no longer covers a full replay. The host can set up a new stream.",
  ready: "Storage is ready.",
};

export function paymentView({ purchase, check, quote }: PaymentState) {
  const result = check.kind === "verified" ? check.result : undefined;
  const open = quote === "open" && purchase.kind === "none";
  const error = check.kind === "failed" ? check.message
    : check.kind === "stale" ? "Verify the purchase again to refresh the storage check." : "";
  const message = () => {
    if (purchase.kind === "submitted") {
      if (purchase.receipt === "mined")
        return "Purchase mined. Verify it to confirm storage.";
      if (purchase.receipt === "reverted")
        return "The purchase reverted. Check the transaction and payment status before starting a new order.";
      if (purchase.receipt === "pending")
        return "Purchase sent. Check again after it confirms.";
      return purchase.tx
        ? "This browser already submitted a purchase. Don’t pay again."
        : "Check your wallet. Don’t pay again.";
    }
    if (purchase.kind === "missing") return "This purchase is no longer visible. Check the transaction. Don’t pay again.";
    if (purchase.kind === "released") return messages.released;
    if (purchase.kind === "none" && quote === "expired") return messages.expired;
    if (result) return messages[result.phase];
    if (purchase.kind === "seen") return "Purchase seen. Don’t pay again.";
    if (purchase.kind === "recorded") return "Purchase recorded. Don’t pay again.";
    return "";
  };
  const canCheckReceipt = quote === "open" && purchase.kind === "submitted" && Boolean(purchase.tx) &&
    purchase.receipt !== "mined" && purchase.receipt !== "reverted";
  return {
    error, message: message(),
    tx: purchase.kind === "none" ? undefined : purchase.tx,
    recorded: purchase.kind === "recorded" || purchase.kind === "released" ? purchase.tx : undefined,
    ready: result?.phase === "ready" ? result : undefined,
    checking: check.kind === "checking",
    showReview: open || purchase.kind === "submitted",
    canPay: open && check.kind !== "checking" && !error,
    canCheck: (open || canCheckReceipt) && check.kind !== "checking" && !error,
    open,
  };
}
