import { createEffect, createMemo, createSignal, onCleanup, onSettled, Show } from "solid-js";
import type { CommunitySessionView } from "../api-contract.ts";
import { Button, Input } from "../design-system.ts";
import { LivePayerReview, TransactionLink } from "../media/live-storage-payment.tsx";
import {
  CheckoutUnavailable, liveCheckout, reserveWaitEnded, stillSettling, whileSettling, type LiveCheckout,
} from "./live-checkout.ts";
import { initialPayment, paymentTransition, paymentView, type PaymentState } from "./live-payment-state.ts";

export function ShareLink(props: {label: string; route: "live-payment" | "live-invite"; handle: string}) {
  const [action, setAction] = createSignal("Copy link");
  const url = () => location.origin + "/#/" + props.route + "/" + props.handle;
  const copy = async () => {
    try { await navigator.clipboard.writeText(url()); setAction("Copied"); }
    catch { setAction("Select the link to copy"); }
  };
  return <label class="grid min-w-0 gap-2 text-sm">
    <span>{props.label}</span>
    <div class="flex min-w-0 flex-wrap gap-2">
      <Input aria-label={props.label} class="min-w-0 flex-1" readonly value={url()}
        onFocus={event => event.currentTarget.select()} />
      <Button variant="outline" onClick={() => void copy()}>{action()}</Button>
    </div>
  </label>;
}

const checkEveryMs = 4_000, confirmationWindowMs = 5 * 60_000;
const waitingAttempts = 6;

export function LiveOrder(props: {
  handle: string; community: string; client: LiveCheckout;
  payer?: string; current: () => string; signIn?: () => void;
  ready?: (tx: string) => void;
  released?: () => void;
}) {
  type Public = Awaited<ReturnType<LiveCheckout["status"]>>;
  type Order = { value: Public; payment: PaymentState };
  const [order, setOrder] = createSignal<Order | "loading" | "failed">("loading");
  const loaded = () => {
    const current = order();
    return typeof current === "string" ? undefined : current;
  };
  const view = createMemo(() => {
    const current = loaded();
    return current && paymentView(current.payment);
  });
  function send(event: Parameters<typeof paymentTransition>[1]) {
    setOrder(current => typeof current === "string" ? current
      : { ...current, payment: paymentTransition(current.payment, event) });
  }
  let stopped = false;
  let expires: ReturnType<typeof setTimeout> | undefined;
  let quoteTimer: ReturnType<typeof setTimeout> | undefined;
  let nextCheck: ReturnType<typeof setTimeout> | undefined;
  let checking: AbortController | undefined;
  let checkingAutomatic = false;
  let walletActive = false;
  const stopChecking = (onlyAutomatic = false) => {
    clearTimeout(nextCheck);
    nextCheck = undefined;
    if (checking && (!onlyAutomatic || checkingAutomatic)) {
      const active = checking;
      checking = undefined;
      checkingAutomatic = false;
      active.abort();
      if (!stopped) send({ type: "cancelled" });
    }
  };
  createEffect(() => [props.handle, props.payer, props.community] as const, () => stopChecking());
  onCleanup(() => { stopped = true; stopChecking(); clearTimeout(expires); clearTimeout(quoteTimer); });

  function watchQuote(deadline: number) {
    if (stopped) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) send({ type: "quoteExpired" });
    else quoteTimer = setTimeout(() => watchQuote(deadline), Math.min(remaining, 2_147_483_647));
  }
  async function read() {
    try {
      const value = await props.client.status(props.handle, props.community);
      if (stopped) return;
      setOrder({ value, payment: initialPayment(value.view) });
      if (value.view.phase === "review") watchQuote(value.funding.expiresAtMs);
    } catch {
      if (!stopped) setOrder("failed");
    }
  }
  onSettled(() => { void read(); });
  function retry() {
    if (order() !== "failed") return;
    setOrder("loading");
    void read();
  }
  async function verify(attempt = 1, deadline?: number, automatic = false) {
    const previous = view();
    if (stopped || !previous || previous.checking || (automatic && walletActive)) return;
    clearTimeout(nextCheck);
    nextCheck = undefined;
    clearTimeout(expires);
    const controller = new AbortController();
    const { signal } = controller;
    checking = controller;
    checkingAutomatic = automatic;
    send({ type: "verify", automatic });
    try {
      const result = await props.client.confirm(props.handle, previous.recorded, signal);
      if (stopped || signal.aborted) return;
      props.current();
      if (checking === controller) { checking = undefined; checkingAutomatic = false; }
      send({ type: "verified", result });
      if (result.phase === "released") props.released?.();
      else if (result.validUntilMs) {
        expires = setTimeout(() => send({ type: "stale", result }),
          Math.max(0, result.validUntilMs - Date.now()));
      }
      if (stopped || signal.aborted || walletActive) return;
      if (result.phase === "waiting" && attempt < waitingAttempts) {
        nextCheck = setTimeout(() => void verify(attempt + 1, deadline, true), checkEveryMs);
      } else if (result.phase === "confirming" || result.phase === "preparing") {
        // Both phases share one window, starting when the server sees the purchase.
        const now = Date.now(), until = deadline ?? now + confirmationWindowMs;
        if (now < until)
          nextCheck = setTimeout(() => void verify(attempt + 1, until, true), Math.min(checkEveryMs, until - now));
      }
    } catch (failure) {
      if (stopped || signal.aborted) return;
      if (checking === controller) { checking = undefined; checkingAutomatic = false; }
      const status = failure instanceof CheckoutUnavailable ? failure.status : 0;
      const message = status === 401 || status === 403
        ? "Sign in again to verify this purchase."
        : status === 404
          ? "Couldn’t find this purchase for your account. Check the link and account."
          : "We couldn’t check the purchase. Verify it again before making another payment.";
      send({ type: "failed", message });
    }
  }
  function open() {
    const checked = view()?.ready;
    if (checked?.tx && checked.validUntilMs && checked.validUntilMs > Date.now()) {
      props.current();
      props.ready?.(checked.tx);
    } else if (checked) send({ type: "stale", result: checked });
  }
  return <section aria-label="Storage payment" class="grid min-w-0 gap-3 rounded-2xl border border-border-soft bg-card p-4 text-foreground sm:gap-4 sm:p-5">
    <Show when={loaded()?.value} keyed fallback={
      <Show when={order() === "failed"} fallback={<p role="status">Checking the storage order…</p>}>
        <p role="alert">Payment details are unavailable. Check the link and try again.</p>
        <Button onClick={retry}>Try again</Button>
      </Show>
    }>
      {value => <>
        <div class="grid gap-1">
          <h2 class="text-sm font-medium">Live storage · Gnosis (100)</h2>
          <p class="text-lg font-semibold tabular-nums [overflow-wrap:anywhere] sm:text-2xl">{value.funding.amountDisplay}</p>
          <Show when={view()?.open}>
            <p class="text-sm">Fees in xDAI · Expires {value.view.deadline}</p>
          </Show>
        </div>
        <div class="grid min-w-0 gap-1 border-y border-border-soft py-3 text-sm">
          <span>Payment contract</span>
          <code class="select-all break-all text-xs sm:text-sm">{value.funding.contractAddress}</code>
          <p>Never send tokens directly to this address.</p>
        </div>
        <Show when={view()?.tx} keyed>{hash => <TransactionLink label="Purchase" hash={hash} />}</Show>
        <Show when={view()?.message}>{text => <p role="status">{text()}</p>}</Show>
        <Show when={props.payer} keyed fallback={
          <Show when={props.signIn && view()?.canPay}><Button onClick={props.signIn}>Sign in to pay</Button></Show>
        }>
          {payer => <>
            <Show when={view()?.showReview}>
              <LivePayerReview payer={payer.toLowerCase()} terms={value.funding} handle={props.handle}
                submitted={(tx, sent) => send({ type: "submitted", tx, sent })}
                receipt={(outcome, tx) => send({ type: "receipt", outcome, tx })}
                onWalletAction={() => stopChecking(true)}
                onWalletActive={active => { walletActive = active; }}
                open={!!view()?.open} canPay={!!view()?.canPay} canCheck={!!view()?.canCheck}
                canReview={!!view()?.canReview}
                client={props.client} current={props.current} />
            </Show>
            <Show when={view()?.ready} fallback={
              <Button variant="outline" disabled={view()?.checking} onClick={() => void verify()}>Verify purchase</Button>
            }>
              <Show when={props.ready}><Button onClick={open}>Open camera</Button></Show>
            </Show>
          </>}
        </Show>
      </>}
    </Show>
    <Show when={view()?.error}>{message => <p role="alert">{message()}</p>}</Show>
  </section>;
}

export function LivePaymentPage(props: {
  route: string; community: string; session: CommunitySessionView | null;
  signIn: () => void; leave: () => void;
}) {
  const route = props.route;
  const session = props.session;
  const lifetime = new AbortController();
  const current = () => {
    if (lifetime.signal.aborted || !session || session.csrf !== props.session?.csrf || location.hash !== route ||
        session.mossAddress !== props.session?.mossAddress) throw new CheckoutUnavailable();
    return session.csrf;
  };
  onCleanup(() => lifetime.abort());
  const client = liveCheckout(current, lifetime.signal);
  const handle = route.split("/").at(-1)!;
  const [busy, setBusy] = createSignal(false);
  const [reserved, setReserved] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [waiting, setWaiting] = createSignal("");
  async function reserve() {
    if (busy()) return;
    setBusy(true);
    setProblem("");
    try {
      await whileSettling(() => client.reserve(handle), lifetime.signal, setWaiting);
      current();
      setReserved(true);
    } catch (error) {
      if (!lifetime.signal.aborted) setProblem(stillSettling(error) ? reserveWaitEnded
        : "Couldn’t reserve this invitation. Check with the host before trying again.");
    } finally { if (!lifetime.signal.aborted) setBusy(false); }
  }
  return <section class="mx-auto grid w-full min-w-0 max-w-lg gap-3 px-4 py-4 sm:gap-5 sm:px-5 sm:py-8">
    <div class="flex items-center justify-between gap-3">
      <h1 class="text-xl font-semibold">Sponsor a live stream</h1>
      <Button variant="ghost" onClick={props.leave}>Close</Button>
    </div>
    <Show when={route.startsWith("#/live-invite/")} fallback={
      <LiveOrder client={client} community={props.community} handle={handle}
        payer={session?.mossAddress} current={current} signIn={props.signIn} />
    }>
      <Show when={!reserved()} fallback={<p role="status">Storage reserved. Ask the host for the payment link.</p>}>
        <p>Reserve with your paying account. You’ll review the price before you pay.</p>
        <Show when={session} fallback={<Button onClick={props.signIn}>Sign in to reserve</Button>}>
          <Button disabled={busy()} onClick={() => void reserve()}>Reserve storage</Button>
        </Show>
        <Show when={waiting()}><p role="status">{waiting()} Nothing is reserved yet.</p></Show>
        <Show when={problem()}><p role="alert">{problem()}</p></Show>
      </Show>
    </Show>
  </section>;
}
