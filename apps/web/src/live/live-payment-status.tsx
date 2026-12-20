import { createSignal, onCleanup, Show } from "solid-js";
import type { CommunitySessionView } from "../api-contract.ts";
import { Button, Input } from "../design-system.ts";
import { LivePayerReview, TransactionLink } from "../media/live-storage-payment.tsx";
import { CheckoutUnavailable, liveCheckout, type LiveCheckout, type Observation } from "./live-checkout.ts";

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

const messages = {
  waiting: "No purchase found yet. Already paid? Wait and check again.",
  expired: "The quote has expired. Check any pending payment.",
  confirming: "Confirming payment. Don’t pay again.",
  preparing: "Preparing storage. Payment confirmed.",
  ready: "Storage is ready.",
};

export function LiveOrder(props: {
  handle: string; community: string; client: LiveCheckout;
  payer?: string; current: () => string; signIn?: () => void;
  ready?: (tx: string) => void;
}) {
  type Public = Awaited<ReturnType<LiveCheckout["status"]>>;
  const [status, setStatus] = createSignal<Public>();
  const [result, setResult] = createSignal<Observation>();
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(true);
  let stopped = false;
  let expires: ReturnType<typeof setTimeout> | undefined;
  let quoteTimer: ReturnType<typeof setTimeout> | undefined;
  const [pinned, setPinned] = createSignal<string>();
  const [expired, setExpired] = createSignal(false);
  onCleanup(() => { stopped = true; clearTimeout(expires); clearTimeout(quoteTimer); });
  // A pending transaction may be replaced. Remember it across checks for
  // display and to suppress payment, but only validate against a final hash.
  const [pending, setPending] = createSignal<string>();
  const tx = () => pinned() ?? pending();
  const canPay = () => status()?.view.phase === "review" && !expired() && !tx();
  function watchQuote(deadline: number) {
    if (stopped) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) setExpired(true);
    else quoteTimer = setTimeout(() => watchQuote(deadline), Math.min(remaining, 2_147_483_647));
  }
  // The first read starts busy. Only a user retry writes loading state.
  function retry() {
    if (busy()) return;
    setBusy(true);
    setError("");
    void read();
  }
  async function read() {
    try {
      const value = await props.client.status(props.handle, props.community);
      if (stopped) return;
      setStatus(value);
      setPinned(value.view.purchaseHash);
      if (value.view.phase === "review") watchQuote(value.funding.expiresAtMs);
    } catch {
      if (!stopped) setError("Payment details are unavailable. Check the link and try again.");
    } finally { if (!stopped) setBusy(false); }
  }
  void read();
  async function verify() {
    if (busy()) return;
    clearTimeout(expires);
    setBusy(true);
    setResult(undefined);
    setError("");
    try {
      const checked = await props.client.confirm(props.handle, pinned());
      if (stopped) return;
      props.current();
      if (checked.phase === "confirming") setPending(checked.tx);
      else if (checked.tx) setPinned(checked.tx);
      if (checked.phase === "expired") setExpired(true);
      setResult(checked);
      if (checked.validUntilMs) {
        expires = setTimeout(() => {
          setResult(undefined);
          setError("Verify the purchase again to refresh the storage check.");
        }, Math.max(0, checked.validUntilMs - Date.now()));
      }
    } catch (failure) {
      if (stopped) return;
      const status = failure instanceof CheckoutUnavailable ? failure.status : 0;
      setError(status === 401 || status === 403
        ? "Sign in again to verify this purchase."
        : status === 404
          ? "Couldn’t find this purchase for your account. Check the link and account."
          : "We couldn’t check the purchase. Verify it again before making another payment.");
    } finally { if (!stopped) setBusy(false); }
  }
  function open() {
    const checked = result();
    if (checked?.phase === "ready" && checked.tx && checked.validUntilMs && checked.validUntilMs > Date.now()) {
      props.current();
      props.ready?.(checked.tx);
    } else setError("Verify storage again before opening the camera.");
  }
  return <section aria-label="Storage payment" class="grid min-w-0 gap-3 rounded-2xl border border-border-soft bg-card p-4 text-foreground sm:gap-4 sm:p-5">
    <Show when={status()} keyed fallback={
      <Show when={!busy()} fallback={<p role="status">Checking the storage order…</p>}>
        <Button onClick={retry}>Try again</Button>
      </Show>
    }>
      {value => <>
        <div class="grid gap-1">
          <h2 class="text-sm font-medium">Live storage · Gnosis (100)</h2>
          <p class="text-lg font-semibold tabular-nums [overflow-wrap:anywhere] sm:text-2xl">{value.funding.amountDisplay}</p>
          <Show when={canPay()}>
            <p class="text-sm">Fees in xDAI · Expires {value.view.deadline}</p>
          </Show>
        </div>
        <div class="grid min-w-0 gap-1 border-y border-border-soft py-3 text-sm">
          <span>Payment contract</span>
          <code class="select-all break-all text-xs sm:text-sm">{value.funding.contractAddress}</code>
          <p>Never send tokens directly to this address.</p>
        </div>
        <Show when={tx()} keyed>{hash => <TransactionLink label="Purchase" hash={hash} />}</Show>
        <Show when={result()} keyed fallback={<>
          <Show when={pending() && !pinned()}><p>Purchase seen. Verify again before paying.</p></Show>
          <Show when={value.view.phase === "preparing"}><p>Purchase recorded. Don’t pay again.</p></Show>
          <Show when={value.view.phase === "expired" || (expired() && !tx())}><p>{messages.expired}</p></Show>
        </>}>{verified => <p role="status">{messages[verified.phase]}</p>}</Show>
        <Show when={props.payer} keyed fallback={
          <Show when={props.signIn && canPay()}><Button onClick={props.signIn}>Sign in to pay</Button></Show>
        }>
          {payer => <>
            <Show when={canPay()}>
              <LivePayerReview payer={payer.toLowerCase()} terms={value.funding} handle={props.handle}
                client={props.client} current={props.current} />
            </Show>
            <Show when={result()?.phase === "ready"} fallback={
              <Button variant="outline" disabled={busy()} onClick={() => void verify()}>Verify purchase</Button>
            }>
              <Show when={props.ready}><Button onClick={open}>Open camera</Button></Show>
            </Show>
          </>}
        </Show>
      </>}
    </Show>
    <Show when={error()}><p role="alert">{error()}</p></Show>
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
  async function reserve() {
    if (busy()) return;
    setBusy(true);
    try {
      await client.reserve(handle);
      current();
      setReserved(true);
    } catch {
      if (!lifetime.signal.aborted) setProblem("Couldn’t reserve this invitation. Check with the host before trying again.");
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
        <Show when={problem()}><p role="alert">{problem()}</p></Show>
      </Show>
    </Show>
  </section>;
}
