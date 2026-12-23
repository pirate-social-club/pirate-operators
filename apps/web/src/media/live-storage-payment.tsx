import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { checkUntilAnswered, type Checking } from "../../../../packages/page/check-until-answered.ts";
import { CheckoutUnavailable, stillSettling, whileSettling, type LiveCheckout } from "../live/live-checkout.ts";
import { sponsorReview, type MountedFunding } from "./live-storage-review.ts";
import { createRecoveryWallet, mayHoldStoragePurchase, pendingStoragePurchase } from "./live-storage-recovery.ts";
import type { EIP1193Provider, WalletOrder, WalletResult } from "./live-storage-wallet.ts";

export const transactionHref = (hash: string) => "https://gnosisscan.io/tx/" + hash;

export function TransactionLink(props: {label: "Approval" | "Purchase"; hash: string}) {
  return <a class="grid min-w-0 gap-1 text-sm underline" target="_blank" rel="noopener noreferrer"
    href={transactionHref(props.hash)}>
    {props.label} transaction
    <code class="break-all text-xs sm:text-sm">{props.hash}</code>
  </a>;
}

/** Never less than what is paid. Small fees keep their first digit. */
export function roundedUp(units: bigint, decimals: number) {
  const digits = units.toString().padStart(decimals + 1, "0").slice(-decimals);
  const first = digits.search(/[1-9]/);
  const places = Math.min(decimals, units < 10n ** BigInt(decimals) && first > 1 ? first + 1 : 2);
  const step = 10n ** BigInt(decimals - places);
  const rounded = ((units + step - 1n) / step).toString().padStart(places + 1, "0");
  return rounded.slice(0, -places) + "." + rounded.slice(-places);
}
export const storagePrice = (amountDisplay: string) =>
  roundedUp(BigInt(amountDisplay.slice(0, -5).replace(".", "")), 16);

type DirectWallet = EIP1193Provider & {
  on?(event: string, listener: (value?: unknown) => void): void;
  removeListener?(event: string, listener: (value?: unknown) => void): void;
};
const selectedWallet = () => (window as Window & {ethereum?: DirectWallet}).ethereum;

const problems = {
  unavailable: "Couldn’t check the wallet or order. Check the payment first.",
  rejected: "You declined. Nothing was sent.",
  chain: "Switch your wallet to Gnosis.",
  account: "Switch to the account you signed in with.",
  not_eoa: "Use the wallet that reserved this.",
  token_balance: "You need more xBZZ in this wallet.",
  gas_balance: "You need more xDAI for the fee.",
  allowance: "Check the allowance in your wallet.",
  approval_failed: "Approval failed. Check your wallet first.",
  busy: "A wallet request is already open.",
  check_required: "Couldn’t check the wallet or order. Check the payment first.",
  cancelled: "Wallet check stopped. Look for requests in your wallet.",
  hidden: "Wallet check stopped. Look for requests in your wallet.",
  stale: "The order changed. Check again.",
  expired: "This price expired. Check any payment you sent.",
  changed: "The order changed. Check again.",
  settling: "Prices are still updating. Nothing was sent.",
  price_changed: "The price changed, so this order can’t be paid.",
};
const noWallet = "Open this page in a browser with a Gnosis wallet.";
const unknownRequest = "Check your wallet. Don’t pay again.";

type Spend = "approve" | "buy";
export type PayStep =
  | { kind: "idle" }
  /** Reading the order, or a request is open in the wallet. */
  | { kind: "working"; text?: string; sending?: boolean }
  | { kind: "offer"; action: Spend; feeWei: bigint; replaces?: bigint }
  | { kind: "approval"; hash: string; stopped: boolean }
  | { kind: "problem"; text: string; button: "Check again" | "Connect wallet" | "Pay" | "Done" };

interface PayProps {
  /** Nothing was sent and the price still holds. */
  canPay: () => boolean;
  /** Looks for an earlier payment. False when the order may no longer be paid. */
  look: () => Promise<boolean>;
  submitted: (tx?: string, sent?: boolean) => void;
  receipt: (outcome: "pending" | "mined" | "reverted", tx: string) => void;
  onActive: (active: boolean) => void;
  handle: string; terms: MountedFunding; client: LiveCheckout; payer: string;
  current: () => string;
}

/**
 * The payer's way through one order: Pay reads everything, then the exact
 * amount is allowed and paid, each with its own press. Only `spend` opens a
 * request that can cost anything.
 */
export function createStoragePayer(props: PayProps) {
  const [step, setStep] = createSignal<PayStep>({ kind: "idle" });
  const lifetime = new AbortController();
  const visible = () => document.visibilityState === "visible";
  let reviewed: WalletOrder | undefined;
  let running = false;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let attempt: { wallet: ReturnType<typeof createRecoveryWallet>; end(): void } | undefined;

  const load = (signal: AbortSignal) => props.client.review(props.handle, props.terms, props.payer, signal);
  const settled = (next: PayStep) => { clearTimeout(renewal); setStep(next); };
  const problem = (text: string, button: "Check again" | "Connect wallet" | "Pay" | "Done" = "Check again") =>
    settled({ kind: "problem", text, button });
  const awaiting = createMemo(() => {
    const now = step();
    return now.kind === "approval" ? now.hash : undefined;
  });

  function open(provider: DirectWallet, order: WalletOrder) {
    attempt?.end();
    const own = new AbortController();
    const wallet = createRecoveryWallet({
      provider, payer: props.payer, reviewed: order, readCurrent: load, visible,
      current: () => {
        try { return !own.signal.aborted && !lifetime.signal.aborted && !!props.current() && selectedWallet() === provider; }
        catch { return false; }
      },
      canSubmit: () => props.canPay(), signal: own.signal,
    });
    const stop = (text: string) => {
      end();
      if (step().kind !== "problem") problem(text);
    };
    // A mobile wallet may hide the browser until it answers a request.
    // Nothing can be spent while an approval is only being waited for.
    const visibility = () => {
      if (visible() || wallet.sending() || step().kind === "approval") return;
      if (step().kind === "offer") { end(); settled({ kind: "idle" }); }
      else stop(problems.cancelled);
    };
    const accounts = (values?: unknown) => {
      if (!Array.isArray(values) || String(values[0]).toLowerCase() !== props.payer) stop(problems.account);
    };
    const changed = () => stop(problems.cancelled);
    const events = [["accountsChanged", accounts], ["chainChanged", changed], ["disconnect", changed]] as const;
    const end = () => {
      own.abort();
      wallet.cancel();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", changed);
      for (const [name, fn] of events) provider.removeListener?.(name, fn);
      if (attempt?.wallet === wallet) attempt = undefined;
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", changed);
    for (const [name, fn] of events) provider.on?.(name, fn);
    return attempt = { wallet, end };
  }
  onCleanup(() => {
    lifetime.abort();
    clearTimeout(renewal);
    attempt?.end();
    props.onActive(false);
  });

  /** One thing at a time. The page asks the service again once it is over. */
  async function alone(work: () => Promise<void>) {
    if (running || lifetime.signal.aborted) return;
    running = true;
    props.onActive(true);
    clearTimeout(renewal);
    try { await work(); }
    catch { if (!lifetime.signal.aborted) problem(problems.unavailable); }
    finally {
      running = false;
      if (!lifetime.signal.aborted) props.onActive(false);
    }
  }

  const pay = () => alone(async () => {
    if (!props.canPay()) return;
    settled({ kind: "working" });
    // A payment made elsewhere counts, so the service is asked first.
    if (!await props.look()) { settled({ kind: "idle" }); return; }
    let order: WalletOrder;
    try {
      order = await whileSettling(() => load(lifetime.signal), lifetime.signal,
        message => { if (message) setStep({ kind: "working", text: "Prices are still updating. Nothing was sent." }); });
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (stillSettling(error)) problem(problems.settling);
      else if (error instanceof CheckoutUnavailable && error.code === "live_quote_changed")
        problem(problems.price_changed, "Done");
      else problem(error instanceof CheckoutUnavailable && error.status === 404 ? problems.not_eoa : problems.unavailable);
      return;
    }
    if (await known(order) || lifetime.signal.aborted) return;
    const provider = selectedWallet();
    if (!provider || typeof provider.request !== "function") { problem(noWallet, "Connect wallet"); return; }
    setStep({ kind: "working", text: "Confirm in your wallet." });
    const { wallet } = open(provider, order);
    const connected = await wallet.connect();
    if (connected.state !== "connected") { show(connected); return; }
    setStep({ kind: "working" });
    show(await wallet.check());
  });

  /** A purchase this browser sent earlier is followed, never repeated. */
  async function known(order: WalletOrder) {
    props.current();
    reviewed = order;
    const pending = await pendingStoragePurchase(order.funding.review!.order, props.payer);
    if (lifetime.signal.aborted || !pending) return false;
    if (pending.action === "buy") { settled({ kind: "idle" }); props.submitted(pending.hash); }
    else problem(unknownRequest);
    return true;
  }

  const spend = (action: Spend) => alone(async () => {
    const offered = step();
    if (!attempt || offered.kind !== "offer" || offered.action !== action || !props.canPay()) return;
    const { wallet } = attempt;
    setStep({ kind: "working", text: "Confirm in your wallet.", sending: action === "buy" });
    const result = await wallet[action]();
    // The estimate ran out before the press. Nothing was sent: show a new one.
    show(result.state === "check_required" && props.canPay() ? await wallet.check() : result, action);
  });

  function show(result: WalletResult, spent?: Spend) {
    // Also after a stop: a request that went out is followed whatever happened here.
    if ((result.state === "pending" || result.state === "unknown") && result.action === "buy") {
      settled({ kind: "idle" });
      props.submitted(result.hash, spent === "buy" && result.state === "pending" && Boolean(result.hash));
      return;
    }
    if (lifetime.signal.aborted) return;
    switch (result.state) {
      case "estimate": {
        settled({ kind: "offer", action: result.action, feeWei: result.feeWei, replaces: result.replaces });
        // The fee stays current without a press. This only reads.
        renewal = setTimeout(() => void renew(), Math.max(0, result.validUntilMs - Date.now()));
        return;
      }
      case "purchase_mined": case "purchase_failed":
        settled({ kind: "idle" });
        props.receipt(result.state === "purchase_mined" ? "mined" : "reverted", result.hash);
        return;
      case "pending": case "unknown":
        if (result.action && result.hash) settled({ kind: "approval", hash: result.hash, stopped: false });
        else problem(result.action ? unknownRequest : problems.busy);
        return;
      case "connected": problem(problems.unavailable); return;
      case "rejected": problem(problems.rejected, "Pay"); return;
      case "price_changed": problem(problems.price_changed, "Done"); return;
      // The reason for a stop, such as another account, is already on screen.
      case "cancelled": case "stale": if (step().kind === "problem") return;
    }
    problem(problems[result.state]);
  }
  const renew = () => alone(async () => {
    if (attempt && step().kind === "offer" && props.canPay()) show(await attempt.wallet.check());
  });

  // A check asks the wallet for its state and never for a signature.
  let approvalCheck: Checking | undefined;
  createEffect(awaiting, hash => {
    if (!hash) return;
    const checks = checkUntilAnswered({
      async ask() {
        if (!attempt || running || !props.canPay()) return false;
        const { wallet } = attempt;
        const result = await wallet.check();
        if (lifetime.signal.aborted || running || attempt?.wallet !== wallet) return false;
        if (result.state === "pending" && result.action === "approve") return false;
        if (result.state === "busy" || result.state === "hidden") return false;
        if (result.state === "unavailable" || result.state === "settling") throw new Error(result.state);
        show(result);
        return true;
      },
      patienceMs: 5 * 60_000,
      onQuiet: stopped => setStep(now => now.kind === "approval" ? { ...now, stopped } : now),
    });
    approvalCheck = checks;
    return () => checks.stop();
  });

  return {
    step, pay, spend,
    checkApproval: () => approvalCheck?.again(),
    /** After a reload: finds a purchase this browser already sent. */
    async recall() {
      try { if (!reviewed && mayHoldStoragePurchase()) await known(await load(lifetime.signal)); }
      catch { /* Pay looks again, and the saved record still blocks a second purchase. */ }
    },
    /** What the chain says of a sent purchase, for display. No request is opened. */
    async readReceipt() {
      const provider = selectedWallet();
      if (!reviewed || running || typeof provider?.request !== "function") return;
      const { wallet, end } = open(provider, reviewed);
      const result = await wallet.check().finally(end);
      if (lifetime.signal.aborted) return;
      if (result.state === "purchase_mined" || result.state === "purchase_failed")
        props.receipt(result.state === "purchase_mined" ? "mined" : "reverted", result.hash);
    },
  };
}
export type StoragePayer = ReturnType<typeof createStoragePayer>;
