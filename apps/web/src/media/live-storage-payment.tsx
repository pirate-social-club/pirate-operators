import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { checkUntilAnswered, type Checking } from "../../../../packages/page/check-until-answered.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import {
  CheckoutUnavailable, diskFull, diskUnknown, liveHeld, otherPurchaseError, paymentOnItsWay, smartAccount, stillSettling, tryAfter, whileSettling, type LiveCheckout,
} from "../live/live-checkout.ts";
import { livePayerCatalog } from "../live/live-payer-locale.ts";
import { sponsorReview, type MountedFunding } from "./live-storage-review.ts";
import { askedBefore, createRecoveryWallet, pendingStoragePurchase, pendingStoragePurchaseNonce } from "./live-storage-recovery.ts";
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

type Press = string;
export interface PayProblem {
  title: string; detail: string; button: Press;
  unsure?: boolean; sent?: boolean; otherWallet?: boolean;
}
const unsure = (title: string, detail: string): PayProblem => ({ title, detail, button: "Check again", unsure: true });
const fix = (title: string, detail: string, button: Press = "Check again"): PayProblem => ({ title, detail, button });
const wallet = unsure("Couldn’t check your wallet", "Check it before you pay.");
const changed = fix("This order changed", "Check it before you pay.");
const onItsWay = (untilMs?: number) => fix("An earlier payment may still arrive", "Don’t pay yet. " + tryAfter(untilMs), "Try again");
const notApproved = fix("Couldn’t approve", "Check your wallet.");
const smartAccountProblem = (): PayProblem => {
  const words = livePayerCatalog(liveStatusLocale());
  return { title: words.smartAccount, detail: words.smartAccountDetail, button: words.checkAgain, otherWallet: true };
};
const otherPurchaseProblem = (): PayProblem => {
  const words = livePayerCatalog(liveStatusLocale());
  return { title: words.otherPurchase, detail: words.otherPurchasePayer, button: words.done };
};

const problems = {
  unavailable: wallet,
  rejected: fix("Not paid", "You declined it in your wallet.", "Try again"),
  chain: fix("Switch to Gnosis", "Your wallet is on another network."),
  account: { ...fix("Wrong account", "Switch to the one you signed in with."), otherWallet: true },
  token_balance: fix("Not enough xBZZ", "Add xBZZ to this wallet."),
  gas_balance: fix("Not enough xDAI", "The fee is paid in xDAI."),
  allowance: notApproved,
  approval_failed: notApproved,
  approval_replaced: fix("Approval cancelled", "Nothing was paid. Ask the host for a new link."),
  ending: fix("This price is about to end", "Nothing was paid. Ask the host for a new link.", "Done"),
  on_its_way: onItsWay(),
  busy: fix("Finish in your wallet", "A request is already open."),
  check_required: wallet,
  cancelled: wallet,
  hidden: wallet,
  stale: changed,
  expired: fix("This price expired", "Check any payment you sent. Ask the host for a new link."),
  changed,
  settling: fix("Couldn’t get the price", "Try again in a few minutes.", "Try again"),
  price_changed: fix("This price changed", "Ask the host for a new link.", "Done"),
  disk_full: fix("No room for a live", "Don’t pay yet. Ask the host to make room.", "Try again"),
  live_held: fix("Live is on hold", "Don’t pay yet. The owner has to start it again.", "Try again"),
  disk_unknown: fix("Storage isn’t ready", "Don’t pay yet. Try again in a few minutes.", "Try again"),
  no_wallet: fix("Connect a wallet", "You pay from a Gnosis wallet.", "Connect wallet"),
  /** A request went out and its answer was lost. */
  unknown: { ...unsure("Couldn’t find your payment", "Don’t pay again."), sent: true },
};
/** An approval nobody could follow to its end. It is not known to have failed. */
export const approvalUnknown: PayProblem = { ...unsure("Couldn’t check the approval", "Check your wallet."), sent: true };
/** The order could not be read, so an earlier request may exist. */
const unread = unsure("Couldn’t check this payment", "Check it before you pay.");

type Spend = "approve" | "buy";
export type PayStep =
  /** Not known yet whether this wallet can pay. */
  | { kind: "looking"; again?: boolean }
  | { kind: "ready" }
  /** Reading the order, or a request is open in the wallet. */
  | { kind: "working"; on?: "payment" | "price" | "connect" | "wallet"; asked?: boolean }
  | { kind: "offer"; action: Spend; feeWei: bigint; replaces?: bigint }
  | { kind: "approval"; hash: string; stopped: boolean }
  /** The service offers this account nothing to pay here. */
  | { kind: "elsewhere" }
  | { kind: "problem"; about: PayProblem };

interface PayProps {
  /** Nothing was sent and the price still holds. */
  canPay: () => boolean;
  /** True when the device clock is too far from the server clock to pay yet. */
  clockOff?: () => boolean;
  /** Looks for an earlier payment. False when the order may no longer be paid. */
  look: () => Promise<boolean>;
  submitted: (tx?: string, sent?: boolean) => void;
  receipt: (outcome: "pending" | "mined" | "reverted", tx: string) => void;
  onActive: (active: boolean) => void;
  handle: string; terms: MountedFunding; client: LiveCheckout; payer: string;
  current: () => string;
}

/**
 * The payer's way through one order. Which wallet is connected is read before
 * Pay is offered, without opening a request. Pay then reads everything, and the
 * exact amount is approved and paid, each with its own press. Only `spend`
 * opens a request that can cost anything.
 */
export function createStoragePayer(props: PayProps) {
  const [step, setStep] = createSignal<PayStep>({ kind: "looking" });
  const lifetime = new AbortController();
  const visible = () => document.visibilityState === "visible";
  let reviewed: WalletOrder | undefined;
  let running = false;
  /** The chain showed that a lost request bought nothing. */
  let cleared = false;
  const [hindered, setHindered] = createSignal<PayProblem>();
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let attempt: { wallet: ReturnType<typeof createRecoveryWallet>; end(): void } | undefined;

  /** Until when an earlier payment may still arrive, from the last reading of the order. */
  let heldUntilMs: number | undefined;
  const load = (signal: AbortSignal) => props.client.review(props.handle, props.terms, props.payer, signal)
    .catch((error: unknown) => { heldUntilMs = paymentOnItsWay(error)?.untilMs; throw error; });
  /** While a sent payment is not mined, the service offers nobody another price. */
  let sentState: "none" | "sending" | "sent" = "none";
  let sentNonceReported: string | undefined;
  let pendingNonce: string | undefined;
  async function sendProgress(nonce?: string) {
    for (let tries = 0; tries < 6 && !lifetime.signal.aborted; tries++) {
      const useNonce = nonce ?? pendingNonce;
      try {
        await props.client.progress(props.handle, "sent", lifetime.signal, useNonce);
        if (useNonce) sentNonceReported = useNonce;
        return true;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 5_000));
      }
    }
    return false;
  }
  async function report(nonce?: string) {
    if (nonce) pendingNonce = nonce;
    if (nonce && sentNonceReported === nonce) return;
    if (sentState === "none") {
      sentState = "sending";
      const ok = await sendProgress(nonce);
      sentState = ok ? "sent" : "none";
      if (ok && pendingNonce && sentNonceReported !== pendingNonce) {
        void sendProgress(pendingNonce);
      }
      return;
    }
    if (sentState === "sent" && nonce && sentNonceReported !== nonce) {
      await sendProgress(nonce);
    }
  }
  const settled = (next: PayStep) => { clearTimeout(renewal); setStep(next); };
  const looking = () => settled({ kind: "looking" });
  const problem = (about: PayProblem) => {
    settled({ kind: "problem", about });
    // The next press starts over, and until then only the connected wallet is watched.
    attempt?.end();
  };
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
      canSubmit: () => props.canPay() && !props.clockOff?.(), signal: own.signal,
      opening: signal => props.client.progress(props.handle, "opened", signal),
      sent: () => void report(),
      sentNonce: nonce => void report(nonce),
    });
    // Nothing went out while a price is only on offer: look again who is connected.
    const stop = (about: PayProblem) => {
      end();
      if (step().kind === "offer") looking();
      else if (step().kind !== "problem") problem(about);
    };
    // A mobile wallet may hide the browser until it answers a request.
    // Nothing can be spent while an approval is only being waited for.
    const visibility = () => {
      if (visible() || wallet.sending() || step().kind === "approval") return;
      stop(problems.cancelled);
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
    // An older look must not put its answer over what this press shows.
    turn++;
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
    const before = step();
    const asked = before.kind === "problem" && before.about === problems.no_wallet;
    // After a request without an answer the price stays away until that is known.
    const sent = (before.kind === "problem" && before.about.sent) ||
      (!!reviewed && await askedBefore(reviewed.funding.review!.order, props.payer));
    if (lifetime.signal.aborted) return;
    if (!sent && props.clockOff?.()) return;
    settled({ kind: "working", on: sent ? "payment" : undefined });
    // A payment made elsewhere counts, so the service is asked first.
    if (!await props.look()) { looking(); return; }
    let order: WalletOrder;
    try {
      order = await whileSettling(() => load(lifetime.signal), lifetime.signal,
        message => { if (message) setStep({ kind: "working", on: "price", asked: sent }); });
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (!refused(error)) problem(stillSettling(error) ? problems.settling : problems.unavailable);
      return;
    }
    if (await known(order) || lifetime.signal.aborted) return;
    const provider = selectedWallet();
    if (!provider || typeof provider.request !== "function") { problem(problems.no_wallet); return; }
    setStep({ kind: "working", on: asked ? "connect" : undefined });
    const { wallet } = open(provider, order);
    const connected = await wallet.connect();
    if (connected.state !== "connected") { show(connected); return; }
    setStep({ kind: "working" });
    show(await wallet.check());
  });

  /** The service will not let this account, this price or a full server be paid. */
  function refused(error: unknown) {
    if (!(error instanceof CheckoutUnavailable)) return false;
    if (error.code === "live_quote_changed") problem(problems.price_changed);
    else if (diskFull(error)) problem(problems.disk_full);
    else if (liveHeld(error)) problem(problems.live_held);
    else if (paymentOnItsWay(error)) problem(onItsWay(error.untilMs));
    else if (smartAccount(error)) problem(smartAccountProblem());
    else if (otherPurchaseError(error)) problem(otherPurchaseProblem());
    else if (diskUnknown(error)) problem(problems.disk_unknown);
    else if (error.status === 404) settled({ kind: "elsewhere" });
    else return false;
    return true;
  }

  /** Who is connected, as the wallet says without asking anyone. */
  async function connected(): Promise<PayProblem | undefined> {
    const provider = selectedWallet();
    if (!provider || typeof provider.request !== "function") return problems.no_wallet;
    let late: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const accounts = await provider.request({ method: "eth_accounts" });
          if (!Array.isArray(accounts) || !accounts.length) return problems.no_wallet;
          if (String(accounts[0]).toLowerCase() !== props.payer) return problems.account;
          if (await provider.request({ method: "eth_chainId" }) !== "0x64") return problems.chain;
          return undefined;
        })(),
        new Promise<PayProblem>(resolve => { late = setTimeout(() => resolve(problems.unavailable), 10_000); }),
      ]);
    } catch { return problems.unavailable; }
    finally { clearTimeout(late); }
  }

  let turn = 0;
  /** Before Pay is offered: an earlier purchase, then the connected wallet. */
  async function look() {
    const mine = ++turn;
    const over = () => mine !== turn || running || lifetime.signal.aborted || !props.canPay();
    if (over()) return;
    try {
      // Another tab may have asked the wallet since, so the mark is read each time.
      if (reviewed) {
        if (await known(reviewed) || over()) return;
        // The server may have run out of room, or the price may have moved, since
        // this page read the order. Without an answer Pay stays: it asks again.
        try { reviewed = await load(lifetime.signal); }
        catch (error) { if (over() || refused(error)) return; }
      }
      const order = reviewed ?? await whileSettling(() => load(lifetime.signal), lifetime.signal,
        message => { if (message && !over()) setStep({ kind: "looking", again: true }); });
      if (over() || await known(order)) return;
    } catch (error) {
      // Without the order nobody knows of an earlier request: no Pay.
      if (!over() && !refused(error)) problem(stillSettling(error) ? problems.settling : unread);
      return;
    }
    const found = await connected();
    if (over()) return;
    if (found) problem(found);
    else settled({ kind: "ready" });
  }
  const unlooked = createMemo(() => props.canPay() && step().kind === "looking");
  createEffect(unlooked, wanted => { if (wanted) void look(); });
  /** What a changed wallet can put right or wrong while nothing is going on. */
  const follows = () => {
    const now = step();
    return !running && !attempt && (now.kind === "ready" || (now.kind === "problem" &&
      [problems.no_wallet, problems.account, problems.chain].includes(now.about)));
  };
  const changedWallet = () => { if (visible() && follows()) void look(); };
  const watched = selectedWallet();
  for (const name of ["accountsChanged", "chainChanged"]) watched?.on?.(name, changedWallet);
  document.addEventListener("visibilitychange", changedWallet);
  onCleanup(() => {
    for (const name of ["accountsChanged", "chainChanged"]) watched?.removeListener?.(name, changedWallet);
    document.removeEventListener("visibilitychange", changedWallet);
  });

  /** A purchase this browser sent earlier is followed, never repeated. */
  async function known(order: WalletOrder) {
    props.current();
    reviewed = order;
    const pending = await pendingStoragePurchase(order.funding.review!.order, props.payer);
    if (lifetime.signal.aborted || !pending) return false;
    // The wallet reads the chain again before it shows a price.
    if (cleared && pending.action === "buy" && !pending.hash) return false;
    if (pending.action === "buy") {
      if (pending.hash) {
        const nonce = await pendingStoragePurchaseNonce(order.funding.review!.order, props.payer);
        if (!lifetime.signal.aborted) void report(nonce);
      }
      props.submitted(pending.hash);
    }
    else problem(problems.unknown);
    return true;
  }

  const spend = (action: Spend) => alone(async () => {
    const offered = step();
    if (!attempt || offered.kind !== "offer" || offered.action !== action || !props.canPay() || props.clockOff?.()) return;
    const { wallet } = attempt;
    setStep({ kind: "working", on: "wallet" });
    const result = await wallet[action]();
    // The estimate ran out before the press. Nothing was sent: show a new one.
    show(result.state === "check_required" && props.canPay() ? await wallet.check() : result, action);
  });

  function show(result: WalletResult, spent?: Spend) {
    // Also after a stop: a request that went out is followed whatever happened here.
    if ((result.state === "pending" || result.state === "unknown") && result.action === "buy") {
      cleared = false;
      looking();
      props.submitted(result.hash, spent === "buy" && result.state === "pending" && Boolean(result.hash));
      return;
    }
    if (lifetime.signal.aborted) return;
    switch (result.state) {
      case "estimate": {
        settled({ kind: "offer", action: result.action, feeWei: result.feeWei, replaces: result.replaces });
        // The fee stays current without a press. This only reads.
        renewal = setTimeout(() => void renew(), Math.max(0, result.validUntilMono - performance.now()));
        return;
      }
      case "purchase_mined": case "purchase_failed":
        looking();
        props.receipt(result.state === "purchase_mined" ? "mined" : "reverted", result.hash);
        return;
      case "pending": case "unknown":
        if (result.action && result.hash) settled({ kind: "approval", hash: result.hash, stopped: false });
        else problem(result.action ? approvalUnknown : problems.busy);
        return;
      case "connected": problem(problems.unavailable); return;
      // The reason for a stop, such as another account, is already on screen.
      case "cancelled": case "stale": if (step().kind === "problem") return;
    }
    if (result.state === "not_eoa") { problem(smartAccountProblem()); return; }
    if (result.state === "other_purchase") { problem(otherPurchaseProblem()); return; }
    problem(result.state === "on_its_way" ? onItsWay(heldUntilMs) : problems[result.state]);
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
    /** Another account or network is only looked at again. The rest starts Pay over. */
    again() {
      const now = step();
      if (now.kind === "elsewhere") {
        reviewed = undefined;
        settled({ kind: "looking", again: true });
      }
      if (now.kind !== "problem") return;
      if (!reviewed) { settled({ kind: "looking", again: true }); return; }
      if (now.about === problems.account || now.about === problems.chain) looking();
      else void pay();
    },
    /** Why the chain could not be asked about a lost request. */
    hindered,
    /** True when the chain shows that a lost request bought nothing. No request is opened. */
    async settle() {
      const provider = selectedWallet();
      if (!reviewed || running || typeof provider?.request !== "function") return false;
      const { wallet, end } = open(provider, reviewed);
      const result = await wallet.settle().finally(end);
      if (lifetime.signal.aborted) return false;
      setHindered(result.state === "chain" ? problems.chain : undefined);
      return cleared = result.state === "check_required";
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
