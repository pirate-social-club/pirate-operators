import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { formatUnits } from "viem";
import { checkUntilAnswered, type Checking } from "../../../../packages/page/check-until-answered.ts";
import { Button, Spinner } from "../design-system.ts";
import { CheckoutUnavailable, stillSettling, whileSettling, type LiveCheckout } from "../live/live-checkout.ts";
import { sponsorReview, type MountedFunding } from "./live-storage-review.ts";
import { createRecoveryWallet, pendingStoragePurchase } from "./live-storage-recovery.ts";
import type { EIP1193Provider, WalletOrder, WalletResult } from "./live-storage-wallet.ts";

export function TransactionLink(props: {label: "Approval" | "Purchase"; hash: string}) {
  return <a class="grid min-w-0 gap-1 text-sm underline" target="_blank" rel="noopener noreferrer"
    href={"https://gnosisscan.io/tx/" + props.hash}>
    {props.label} transaction
    <code class="break-all text-xs sm:text-sm">{props.hash}</code>
  </a>;
}

interface PayerProps {
  open: boolean;
  canPay: boolean;
  canCheck: boolean;
  canReview: boolean;
  submitted: (tx?: string, sent?: boolean) => void;
  receipt: (outcome: "pending" | "mined" | "reverted", tx: string) => void;
  onWalletAction?: () => void;
  onWalletActive?: (active: boolean) => void;
  handle: string; terms: MountedFunding; client: LiveCheckout; payer: string;
  current: () => string;
}

const priceChanged = "The price changed, so this can’t be paid. When this quote ends, start again with a new invitation.";

export function LivePayerReview(props: PayerProps) {
  const [reviewed, setReviewed] = createSignal<WalletOrder>();
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const lifetime = new AbortController();
  let reviewBusy = false;
  let stepsActive = false;
  const syncActive = () => { props.onWalletActive?.(reviewBusy || stepsActive); };
  createEffect(busy, active => { reviewBusy = active; syncActive(); });
  onCleanup(() => {
    lifetime.abort();
    reviewBusy = false;
    stepsActive = false;
    syncActive();
  });
  const load = (signal: AbortSignal) => props.client.review(props.handle, props.terms, props.payer, signal);
  async function review() {
    if (busy() || !props.canReview || !props.canCheck) return;
    props.onWalletAction?.();
    reviewBusy = true;
    syncActive();
    setBusy(true);
    setNotice("");
    try {
      const order = await whileSettling(() => load(lifetime.signal), lifetime.signal,
        message => setNotice(message && message + " Your order hasn’t changed."));
      const pending = await pendingStoragePurchase(order.funding.review!.order, props.payer);
      props.current();
      if (lifetime.signal.aborted) return;
      if (pending?.action === "buy") {
        props.submitted(pending.hash);
        if (pending.hash && props.canCheck) setReviewed(order);
      } else if (pending) {
        setNotice("Check your wallet before trying again. A payment may be pending.");
      } else if (props.canPay) {
        setReviewed(order);
      }
    } catch (error) {
      if (!lifetime.signal.aborted)
        setNotice(stillSettling(error) ? "Prices are updating. Your order hasn’t changed."
          : error instanceof CheckoutUnavailable && error.code === "live_quote_changed" ? priceChanged
          : "Couldn’t check this order. Only the payer or host can.");
    } finally { if (!lifetime.signal.aborted) setBusy(false); }
  }
  return <div class="grid min-w-0 gap-3">
    <Show when={reviewed()} keyed fallback={
      <Show when={props.canReview && props.canCheck}>
        <Button onClick={() => void review()} disabled={busy()}>Review wallet order</Button>
      </Show>
    }>
      {order => <WalletSteps open={props.open} canPay={props.canPay} canCheck={props.canCheck} submitted={props.submitted} receipt={props.receipt}
        onWalletAction={props.onWalletAction} onWalletActive={active => { stepsActive = active; syncActive(); }}
        order={order} refresh={load} current={props.current} close={() => setReviewed(undefined)} />}
    </Show>
    <Show when={notice()}><p role="status">{notice()}</p></Show>
  </div>;
}

type DirectWallet = EIP1193Provider & {
  on?(event: string, listener: (value?: unknown) => void): void;
  removeListener?(event: string, listener: (value?: unknown) => void): void;
};
const selectedWallet = () => (window as Window & {ethereum?: DirectWallet}).ethereum;

const problems = {
  unavailable: "Couldn’t verify the wallet or order. Check the payment status before trying again.",
  rejected: "Wallet request declined.",
  chain: "Switch your wallet to Gnosis.",
  account: "Select the payer address shown above in your wallet.",
  not_eoa: "Use the direct wallet that reserved this order.",
  token_balance: "The payer needs more xBZZ to buy storage.",
  gas_balance: "The payer needs more xDAI for network fees.",
  allowance: "Check the allowance in your wallet.",
  approval_failed: "Approval failed. Check your wallet before trying again.",
  busy: "A wallet check is already running.",
  check_required: "Check the wallet again for an updated estimate.",
  cancelled: "Wallet review stopped. Check any pending requests in your wallet.",
  hidden: "Return to this page and check again.",
  stale: "The session changed. Reopen the order to review it.",
  expired: "This price expired. Check any pending payment.",
  changed: "The order changed. Close and check it again.",
  settling: "Prices are updating. Nothing was sent to your wallet.",
  price_changed: priceChanged,
};

function WalletSteps(props: Pick<PayerProps, "open" | "canPay" | "canCheck" | "submitted" | "receipt" | "onWalletAction" | "onWalletActive"> & {
  order: WalletOrder; current: () => string; refresh(signal: AbortSignal): Promise<WalletOrder>; close(): void;
}) {
  const calls = sponsorReview(props.order.funding).view.requests!;
  const [connected, setConnected] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [approval, setApproval] = createSignal<string>();
  const [last, setLast] = createSignal<WalletResult>();
  const [notice, setNotice] = createSignal("");
  const [stopped, setStopped] = createSignal(false);
  const [quiet, setQuiet] = createSignal(false);
  /** An approval was sent and is not confirmed yet. */
  const awaiting = createMemo(() => {
    const result = last();
    return result?.state === "pending" && result.action === "approve" ? result.hash : undefined;
  });
  const lifetime = new AbortController();
  const visible = () => document.visibilityState === "visible";
  let wallet: ReturnType<typeof createRecoveryWallet> | undefined;
  let provider: DirectWallet | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const current = () => {
    try { return !lifetime.signal.aborted && !!props.current() && selectedWallet() === provider; }
    catch { return false; }
  };
  const stop = () => {
    lifetime.abort();
    wallet?.cancel();
    setStopped(true);
    setLast(undefined);
    setNotice(problems.cancelled);
  };
  // A mobile wallet may hide the browser until it answers the signing request.
  // Nothing can be spent while an approval is only being waited for.
  const visibility = () => { if (!visible() && !wallet?.sending() && !awaiting()) stop(); };
  const accounts = (values?: unknown) => {
    if (!Array.isArray(values) || String(values[0]).toLowerCase() !== calls.payer) stop();
  };
  const events = [["accountsChanged", accounts], ["chainChanged", stop], ["disconnect", stop]] as const;
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", stop);
  onCleanup(() => {
    lifetime.abort();
    clearTimeout(refreshTimer);
    wallet?.cancel();
    props.onWalletActive?.(false);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", stop);
    for (const [name, fn] of events) provider?.removeListener?.(name, fn);
  });

  async function act(action: "connect" | "check" | "approve" | "buy") {
    const spend = action === "approve" || action === "buy";
    if (busy() || (spend ? !props.canPay : !props.canCheck) || lifetime.signal.aborted) return;
    props.onWalletAction?.();
    setBusy(true);
    setNotice("");
    setLast(undefined);
    clearTimeout(refreshTimer);
    try {
      if (!wallet) {
        provider = selectedWallet();
        if (action !== "connect" || !provider || typeof provider.request !== "function") {
          setNotice("Open this page in a browser with a Gnosis wallet.");
          return;
        }
        for (const [name, fn] of events) provider.on?.(name, fn);
        wallet = createRecoveryWallet({
          provider, payer: calls.payer, reviewed: props.order, readCurrent: props.refresh,
          current, visible, canSubmit: () => props.canPay, signal: lifetime.signal,
        });
      }
      show(await wallet[action](), action);
    } catch { setNotice(problems.unavailable); }
    // Also after a stop, such as a phone hiding the page behind its wallet: the
    // page asks the service again only once no wallet step is running.
    finally { setBusy(false); }
  }

  function show(result: WalletResult, action: "connect" | "check" | "approve" | "buy") {
    // Closing the review cancels the wait, not an already dispatched buy.
    if ((result.state === "pending" || result.state === "unknown") && result.action === "buy")
      props.submitted(result.hash, action === "buy" && result.state === "pending" && Boolean(result.hash));
    if (!current()) { stop(); return; }
    setLast(result);
    if (result.state === "connected") setConnected(true);
    else if (result.state === "estimate") {
      if (!props.canPay) return;
      refreshTimer = setTimeout(() => {
        setLast(undefined);
        setNotice(problems.check_required);
      }, Math.max(0, result.validUntilMs - Date.now()));
    } else if (result.state === "purchase_mined" || result.state === "purchase_failed") {
      props.receipt(result.state === "purchase_mined" ? "mined" : "reverted", result.hash);
      setStopped(true);
    } else if (result.state === "pending" || result.state === "unknown") {
      if (result.action === "approve" && result.hash) {
        setApproval(result.hash);
      } else if (result.action === "buy" && result.hash) {
        if (action === "check") props.receipt("pending", result.hash);
      } else if (result.action) {
        if (result.action === "approve") setNotice("Check your wallet. Don’t pay again.");
        setStopped(true);
      } else setNotice("A wallet request is already open.");
    } else setNotice(problems[result.state]);
  }

  // A check asks the wallet for its state and never for a signature.
  let approvalCheck: Checking | undefined;
  createEffect(awaiting, hash => {
    if (!hash) return;
    const checks = checkUntilAnswered({
      async ask() {
        if (!wallet || busy() || !props.canCheck || lifetime.signal.aborted) return false;
        const result = await wallet.check();
        if (lifetime.signal.aborted || busy()) return false;
        if (result.state === "pending" && result.action === "approve") return false;
        if (result.state === "busy" || result.state === "hidden") return false;
        if (result.state === "unavailable" || result.state === "settling") throw new Error(result.state);
        setNotice("");
        show(result, "check");
        return true;
      },
      patienceMs: 5 * 60_000,
      onQuiet: setQuiet,
    });
    approvalCheck = checks;
    return () => { checks.stop(); setQuiet(false); };
  });

  const estimate = () => {
    const view = last();
    return props.canPay && view?.state === "estimate" ? view : undefined;
  };
  createEffect(() => busy() || last()?.state === "estimate", active => { props.onWalletActive?.(active); });

  return <section aria-label="Wallet order" class="grid min-w-0 gap-2 text-sm sm:gap-3">
    <div class="grid min-w-0 gap-1">
      <span>Payer</span><code class="select-all break-all text-xs sm:text-sm">{calls.payer}</code>
      <span>Storage owner</span><code class="select-all break-all text-xs sm:text-sm">{calls.owner}</code>
    </div>
    <Show when={props.open && !notice() && !awaiting() && !estimate()?.replaces}>
      <p>Start within about four days.</p>
    </Show>
    <details class="min-w-0 rounded-xl border border-border-soft p-3">
      <summary class="cursor-pointer">Transaction details</summary>
      <div class="mt-3 grid min-w-0 gap-2 break-all">
        <Show when={props.open}>
          <p>Approve the exact amount, then buy storage. Approval lasts until spent or revoked.</p>
        </Show>
        <p>Both requests send 0 xDAI. Network fees are separate.</p>
        <p>1. Approve {calls.total} PLUR on xBZZ {calls.token}</p>
        <p>Spender and purchase contract {calls.postage}</p>
        <code>{calls.approval}</code>
        <p>2. Buy an immutable batch at {calls.perChunk} PLUR per chunk. Depth 21, bucket depth 16.</p>
        <p>Order {calls.order}</p>
        <code>{calls.purchase}</code>
      </div>
    </details>
    <Show when={approval()} keyed>{hash => <TransactionLink label="Approval" hash={hash} />}</Show>
    <Show when={notice() && (stopped() || !awaiting())}><p role="status">{notice()}</p></Show>
    <Show when={!stopped() && awaiting()}>
      <Show when={quiet()} fallback={
        <div class="flex items-center gap-2">
          <Spinner class="size-5 shrink-0" decorative />
          <p role="status">Approval sent. Waiting for it to confirm.</p>
        </div>
      }>
        <p role="status">{problems.unavailable}</p>
        <Button onClick={() => approvalCheck?.again()}>Check again</Button>
      </Show>
    </Show>
    <Show when={!stopped() && props.canCheck && !awaiting()}>
      <Show when={estimate()} keyed fallback={
        <Button disabled={busy()} onClick={() => void act(connected() ? "check" : "connect")}>
          {connected() ? "Check wallet" : "Connect wallet"}
        </Button>
      }>
        {fee => <>
          <Show when={notice() ? undefined : fee.replaces}>
            {current => <p class="[overflow-wrap:anywhere]">This wallet currently allows {formatUnits(current(), 16)} xBZZ for storage
              purchases. Approving changes it to exactly {props.order.funding.amountDisplay}.</p>}
          </Show>
          <dl class="flex justify-between gap-3"><dt>Fee</dt><dd>About {formatUnits(fee.feeWei, 18)} xDAI</dd></dl>
          <Button disabled={busy()} onClick={() => void act(fee.action)}>
            {fee.action === "buy" ? "Buy storage" : fee.replaces ? "Change approval" : "Approve xBZZ"}
          </Button>
        </>}
      </Show>
    </Show>
    <Button variant="ghost" onClick={props.close}>Close review</Button>
  </section>;
}
