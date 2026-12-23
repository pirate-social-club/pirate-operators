import { createEffect, createMemo, createSignal, flush, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { CommunitySessionView } from "../api-contract.ts";
import {
  Button, buttonVariants, IconCheckCircle, IconWarningCircle, IconX, Input, MobilePageHeader, Spinner,
} from "../design-system.ts";
import { checkUntilAnswered, type Checking } from "../../../../packages/page/check-until-answered.ts";
import {
  createStoragePayer, roundedUp, storagePrice, transactionHref, type StoragePayer,
} from "../media/live-storage-payment.tsx";
import {
  CheckoutUnavailable, liveCheckout, stillSettling, whileSettling, type LiveCheckout,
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

function CopyPaymentLink(props: { handle: string }) {
  const [state, setState] = createSignal<"ready" | "copied" | "select">("ready");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(location.origin + "/#/live-payment/" + props.handle);
      setState("copied");
    } catch { setState("select"); }
  };
  return <Show when={state() !== "select"} fallback={
    <ShareLink label="Payment link" route="live-payment" handle={props.handle} />
  }>
    <Button class="justify-self-center" variant="ghost" onClick={() => void copy()}>
      {state() === "copied" ? "Copied" : "Copy payment link"}
    </Button>
  </Show>;
}

type Line = {
  text: string;
  mark?: "checking" | "warning" | "note" | "failed" | "done";
  button?: { label: string; press?: () => void };
};

/** What it pays for, the price, one status line and one button. */
function StorageCard(props: { price?: string; line: Line; details?: string }) {
  const line = createMemo(() => props.line);
  const mark = () => line().mark;
  return <section aria-label="Storage payment"
    class="grid min-w-0 gap-4 rounded-2xl border border-border-soft bg-card p-5 text-foreground">
    <div class="grid gap-1">
      <h2 class="text-sm font-normal text-muted-foreground">Storage for this live stream and its replay</h2>
      <Show when={props.price}>
        <p class="text-2xl font-semibold leading-8 tabular-nums">{props.price}</p>
      </Show>
    </div>
    <Show when={line().text}>
      <div class="flex items-start gap-2">
        <Show when={mark()}>
          <span class="mt-0.5 shrink-0" aria-hidden="true">
            {mark() === "checking" ? <Spinner class="size-5" decorative />
              : mark() === "done" ? <IconCheckCircle class="size-5 text-success" />
              : mark() === "failed" ? <IconX class="size-5 text-destructive-text" />
              : <IconWarningCircle class={"size-5 " + (mark() === "note" ? "text-muted-foreground" : "text-warning")} />}
          </span>
        </Show>
        <p role={mark() === "warning" || mark() === "failed" ? "alert" : "status"}
          class={"min-w-0 flex-1 text-base " + (mark() === "failed" ? "font-semibold text-destructive-text"
            : mark() === "done" ? "text-success" : "")}>{line().text}</p>
      </div>
    </Show>
    <Show when={line().button}>
      {button => <Button class="w-full" size="lg" disabled={!button().press} onClick={() => button().press?.()}>
        {button().label}
      </Button>}
    </Show>
    <Show when={props.details}>
      {hash => <a class={buttonVariants({ variant: "link", size: "sm" }) + " justify-self-center"} target="_blank"
        rel="noopener noreferrer" href={transactionHref(hash())}>Details</a>}
    </Show>
  </section>;
}

const confirmationWindowMs = 5 * 60_000;
export const couldNotCheck = "Couldn’t check. Don’t pay again.";
const couldNotCheckApproval = "Couldn’t check the wallet or order. Check the payment first.";
const signInAgain = "Sign in again to check this payment.";
const notYours = "No payment of yours on this link. Check the account.";
const time = (at: number, day: boolean) => new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit", minute: "2-digit", ...(day ? { day: "numeric", month: "short" } : {}),
}).format(at);

export function LiveOrder(props: {
  handle: string; community: string; client: LiveCheckout;
  payer?: string; current: () => string; signIn?: () => void;
  ready?: (tx: string) => void;
  released?: () => void;
  leave: () => void;
  /** The host can send the link to a sponsor while nothing is paid. */
  share?: boolean;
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
  let checking: AbortController | undefined;
  let payerActive = false;
  const stopChecking = () => {
    const active = checking;
    checking = undefined;
    active?.abort();
    if (active && !stopped) send({ type: "cancelled" });
  };
  // Another payer or link ends the checks begun here.
  const [replaced, setReplaced] = createSignal(false);
  let first = true;
  createEffect(() => [props.handle, props.payer, props.community] as const, () => {
    stopChecking();
    if (!first) setReplaced(true);
    first = false;
  });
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

  // One payer for one order and account, whatever its status becomes.
  const terms = createMemo(() => loaded()?.value);
  const account = createMemo(() => props.payer?.toLowerCase());
  const payer = createMemo<StoragePayer | undefined>(() => {
    const value = terms(), address = account();
    if (!value || !address || replaced()) return;
    return untrack(() => createStoragePayer({
      handle: props.handle, terms: value.funding, client: props.client, payer: address, current: props.current,
      canPay: () => !!view()?.canPay,
      async look() {
        stopChecking();
        try { if (!await confirm(false, view()?.recorded)) return false; }
        catch (failure) {
          const message = refused(failure);
          if (!message) { send({ type: "cancelled" }); throw failure; }
          send({ type: "failed", message });
        }
        flush();
        return !!view()?.canPay;
      },
      submitted: (tx, sent) => send({ type: "submitted", tx, sent }),
      receipt: (outcome, tx) => send({ type: "receipt", outcome, tx }),
      onActive(active) {
        payerActive = active;
        if (active) stopChecking();
      },
    }));
  });
  createEffect(payer, current => { if (view()?.open) void current?.recall(); });
  function retry() {
    if (order() !== "failed") return;
    setOrder("loading");
    void read();
  }
  /** One look by the service. It reads the chain and never starts a payment. */
  async function confirm(automatic: boolean, known: string | undefined) {
    const controller = new AbortController();
    const { signal } = controller;
    checking = controller;
    clearTimeout(expires);
    send({ type: "verify", automatic });
    const done = () => {
      if (checking === controller) checking = undefined;
    };
    try {
      const result = await props.client.confirm(props.handle, known, signal);
      if (stopped || signal.aborted) return;
      props.current();
      done();
      send({ type: "verified", result });
      if (result.phase === "released") props.released?.();
      else if (result.phase === "ready") {
        expires = setTimeout(() => send({ type: "stale", result }),
          Math.max(0, result.validUntilMs! - Date.now()));
      }
      return result;
    } catch (failure) {
      if (stopped || signal.aborted) return;
      done();
      throw failure;
    }
  }
  const refused = (failure: unknown) => {
    const status = failure instanceof CheckoutUnavailable ? failure.status : 0;
    return status === 401 || status === 403
      ? signInAgain : status === 404 ? notYours : undefined;
  };

  // The page looks by itself: for a payment made elsewhere while the price
  // holds, and for the end of one that was sent.
  const [quiet, setQuiet] = createSignal(false);
  let following: Checking | undefined;
  const follow = createMemo(() => {
    const current = view();
    if (!props.payer || replaced() || !current?.follow) return "";
    return current.sent ? "sent" : current.open ? "open" : "expired";
  });
  createEffect(follow, what => {
    if (!what) return;
    const checks = checkUntilAnswered({
      async ask() {
        const previous = view();
        if (stopped || !previous || previous.checking || payerActive) return false;
        let result: Awaited<ReturnType<typeof confirm>>;
        try { result = await confirm(true, previous.recorded); }
        catch (failure) {
          const message = refused(failure);
          if (message) { send({ type: "failed", message }); return "quiet"; }
          // The last answer stays on screen. The wallet may still know more.
          send({ type: "cancelled" });
          if (previous.receiptOf) await payer()?.readReceipt();
          throw failure;
        }
        if (!result) return false;
        if (result.phase === "ready" || result.phase === "released") return true;
        if (!result.tx && previous.receiptOf) await payer()?.readReceipt();
        flush();
        return view()?.unclear ? "quiet" : false;
      },
      justAsked: untrack(() => view()?.answered),
      patienceMs: confirmationWindowMs,
      onQuiet: setQuiet,
    });
    following = checks;
    return () => { checks.stop(); setQuiet(false); };
  });

  function openCamera() {
    const checked = view()?.ready;
    if (checked?.tx && checked.validUntilMs && checked.validUntilMs > Date.now()) {
      props.current();
      props.ready?.(checked.tx);
    } else if (checked) send({ type: "stale", result: checked });
  }
  async function recheck() {
    if (view()?.checking) return;
    try { await confirm(false, view()?.recorded); }
    catch (failure) { send({ type: "failed", message: refused(failure) ?? couldNotCheck }); }
  }
  const checkAgain = () => { if (follow()) following?.again(); else void recheck(); };
  const again = { label: "Check again", press: checkAgain };
  const done = { label: "Done", press: () => props.leave() };

  /** While nothing was sent: the price, then the two steps of paying it. */
  function payLine(current: StoragePayer, value: Public): Line {
    const step = current.step(), price = storagePrice(value.funding.amountDisplay);
    const held = "Price held until " + time(value.funding.expiresAtMs, true) + ".";
    switch (step.kind) {
      case "working": return step.text
        ? { text: step.text, mark: "checking", button: { label: step.sending ? "Paying" : "Pay" } }
        : { text: held, mark: "checking", button: { label: "Pay" } };
      case "offer": {
        const press = () => void current.spend(step.action);
        if (step.replaces !== undefined) return {
          text: "Your wallet already allows " + roundedUp(step.replaces, 16) + " xBZZ. This changes it to " + price + ".",
          button: { label: "Change allowance", press },
        };
        const buy = step.action === "buy";
        return {
          text: "Step " + (buy ? 2 : 1) + " of 2. Fee about " + roundedUp(step.feeWei, 18) + " xDAI.",
          button: { label: (buy ? "Pay " : "Allow ") + price + " xBZZ", press },
        };
      }
      case "approval": return step.stopped
        ? { text: couldNotCheckApproval, mark: "warning", button: { label: "Check again", press: current.checkApproval } }
        : { text: "Approval sent. Waiting for it to confirm.", mark: "checking" };
      case "problem": return {
        text: step.text, mark: "warning",
        button: step.button === "Done" ? done : { label: step.button, press: () => void current.pay() },
      };
      default: return { text: held + " The fee is paid in xDAI.", button: { label: "Pay", press: () => void current.pay() } };
    }
  }
  const line = (value: Public): Line => {
    const now = view()!, current = payer();
    if (now.error === signInAgain && props.signIn) return { text: now.error, mark: "warning", button: { label: "Sign in", press: props.signIn } };
    if (now.error) return { text: now.error, mark: "warning", button: now.error === notYours ? done : again };
    // A request that is open in the wallet stays in view when the price runs out.
    if (current && !now.sent && current.step().kind === "working") return payLine(current, value);
    if (now.open) return current ? payLine(current, value) : {
      text: "Price held until " + time(value.funding.expiresAtMs, true) + ".",
      button: props.signIn && { label: "Sign in", press: props.signIn },
    };
    if (now.failed) {
      const until = value.funding.expiresAtMs;
      return { text: "Payment failed. No storage was bought. " + (until > Date.now()
        ? "After " + time(until, false) + ", start with a new invitation." : "Start with a new invitation."),
        mark: "failed", button: done };
    }
    if (now.released) return { text: now.message, mark: "note", button: done };
    if (now.ready) return { text: now.message, mark: "done",
      button: props.ready ? { label: "Open camera", press: openCamera } : done };
    // Without a session only the public status is known.
    if (!props.payer) return { text: now.message };
    if (now.unclear) return { text: now.message, mark: "warning", button: again };
    if (follow() && !quiet()) return { text: now.message, mark: "checking" };
    return { text: couldNotCheck, mark: "warning", button: again };
  };
  const details = () => {
    const step = payer()?.step();
    return view()?.tx ?? (view()?.open && step?.kind === "approval" ? step.hash : undefined);
  };
  return <Show when={loaded()?.value} keyed fallback={
    <StorageCard line={order() === "failed"
      ? { text: "Couldn’t load this payment. Check the link.", mark: "warning", button: { label: "Try again", press: retry } }
      : { text: "Checking the storage order…", mark: "checking" }} />
  }>
    {value => <>
      <StorageCard price={storagePrice(value.funding.amountDisplay) + " xBZZ"} line={line(value)} details={details()} />
      <Show when={props.share && view()?.open}><CopyPaymentLink handle={props.handle} /></Show>
    </>}
  </Show>;
}

export function LivePageHeader(props: { title: string; onClose: () => void }) {
  return <>
    <h1 class="sr-only">{props.title}</h1>
    <MobilePageHeader class="static -mx-4 border-b-0 sm:-mx-5" density="compact" title={props.title}
      onCloseClick={() => props.onClose()} />
  </>;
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
  type Reserving = "ready" | "waiting" | "reserved" | "settling" | "failed";
  const [reserving, setReserving] = createSignal<Reserving>("ready");
  const [settling, setSettling] = createSignal(false);
  async function reserve() {
    if (reserving() === "waiting") return;
    setReserving("waiting");
    try {
      await whileSettling(() => client.reserve(handle), lifetime.signal, message => setSettling(!!message));
      current();
      setReserving("reserved");
    } catch (error) {
      if (!lifetime.signal.aborted) setReserving(stillSettling(error) ? "settling" : "failed");
    }
  }
  const line = (): Line => {
    if (!session) return { text: "Nothing is reserved yet.", button: { label: "Sign in", press: props.signIn } };
    const press = () => void reserve();
    switch (reserving()) {
      case "ready": return { text: "Nothing is reserved yet.", button: { label: "Reserve", press } };
      case "waiting": return { text: "Nothing is reserved yet.", mark: "checking", button: { label: "Reserve" } };
      case "reserved": return { text: "Storage reserved. Ask the host for the payment link.", mark: "done" };
      case "settling": return { text: "Prices are still updating. Nothing was reserved. Try again in a few minutes.",
        mark: "warning", button: { label: "Try again", press } };
      case "failed": return { text: "Couldn’t reserve. Ask the host before trying again.",
        mark: "warning", button: { label: "Try again", press } };
    }
  };
  return <section class="mx-auto grid w-full min-w-0 max-w-lg gap-3 px-4 pb-4 sm:px-5 sm:pb-8">
    <LivePageHeader title="Sponsor a live stream" onClose={props.leave} />
    <Show when={route.startsWith("#/live-invite/")} fallback={
      <LiveOrder client={client} community={props.community} handle={handle} leave={props.leave}
        payer={session?.mossAddress} current={current} signIn={props.signIn} />
    }>
      <StorageCard price={settling() ? "Getting the price" : undefined} line={line()} />
    </Show>
  </section>;
}
