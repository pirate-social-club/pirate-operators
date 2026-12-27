import type { JSX } from "@solidjs/web";
import {
  children, createEffect, createMemo, createSignal, flush, For, onCleanup, onSettled, Show, untrack,
} from "solid-js";
import type { CommunitySessionView } from "../api-contract.ts";
import {
  ActionFooterShell, Button, buttonVariants, cn, createMediaQuery, IconArrowSquareOut, Input, MobilePageHeader,
  Modal, ModalContent, ModalTitle,
} from "../design-system.ts";
import { type ErrorStateTone, resolveStatusGlyphKind, StatusGlyph } from "../ui/error-state.tsx";
import { liveStatusLocale, liveStatusLocaleAttrs, wordsAttrs, type LocaleCode } from "../live-status-locale.ts";
import { livePayerCatalog } from "./live-payer-locale.ts";
import { message } from "../locale.ts";
import { checkUntilAnswered, type Checking } from "../../../../packages/page/check-until-answered.ts";
import { deadlineFrom, serverClock, type ServerClock } from "../media/live-site-time.ts";
import {
  approvalUnknown, createStoragePayer, roundedUp, storagePrice, transactionHref, type StoragePayer,
} from "../media/live-storage-payment.tsx";
import { classifyAccountCode } from "../media/live-storage-wallet.ts";
import {
  CheckoutUnavailable, diskFull, diskUnknown, liveCheckout, liveHeld, networkUnconfirmed, paymentOnItsWay, smartAccount, stillSettling, tryAfter, waitOver, whileSettling, type LiveCheckout, type Observation,
} from "./live-checkout.ts";
import { initialPayment, paymentTransition, paymentView, type PaymentState, type Refusal, youCanLeave } from "./live-payment-state.ts";

interface LinkProps {
  route: "live-payment" | "live-invite";
  handle: string;
  blocked?: () => boolean;
}

export function ShareLink(props: LinkProps & { label: string }) {
  const [action, setAction] = createSignal("Copy link");
  const url = () => location.origin + "/#/" + props.route + "/" + props.handle;
  const copy = async () => {
    if (props.blocked?.()) return;
    try { await navigator.clipboard.writeText(url()); setAction("Copied"); }
    catch { setAction("Select the link to copy"); }
  };
  return <label class="grid min-w-0 gap-2 text-sm">
    <span>{props.label}</span>
    <div class="flex min-w-0 flex-wrap gap-2">
      <Input aria-label={props.label} class="min-w-0 flex-1" readonly value={url()}
        onCopy={event => { if (props.blocked?.()) event.preventDefault(); }}
        onFocus={event => event.currentTarget.select()} />
      <Button variant="outline" onClick={() => void copy()}>{action()}</Button>
    </div>
  </label>;
}

export function CopyLink(props: LinkProps & {
  variant?: "secondary";
  words?: { copy: string; copied: string; field: string };
}) {
  const words = () => props.words ?? { copy: "Copy payment link", copied: "Copied", field: "Payment link" };
  const [state, setState] = createSignal<"ready" | "copied" | "select">("ready");
  const copy = async () => {
    if (props.blocked?.()) return;
    try {
      await navigator.clipboard.writeText(location.origin + "/#/" + props.route + "/" + props.handle);
      setState("copied");
    } catch { setState("select"); }
  };
  return <Show when={state() !== "select"} fallback={
    <ShareLink blocked={props.blocked} label={words().field} route={props.route} handle={props.handle} />
  }>
    <Button class="w-full" size="lg" variant={props.variant} onClick={() => void copy()}>
      {state() === "copied" ? words().copied : words().copy}
    </Button>
  </Show>;
}

export const hasWallet = () =>
  typeof (window as Window & { ethereum?: { request?: unknown } }).ethereum?.request === "function";
/** Opens the payer's own page beside the host's, which stays and follows the
 * payment. The wallet itself is not asked anything here. */
export function PayHere(props: LinkProps & { label: string }) {
  const guard = (event: Event) => { if (props.blocked?.()) event.preventDefault(); };
  return <a class={cn(buttonVariants({ size: "lg" }), "w-full")} target="_blank" rel="noopener noreferrer"
    onClick={guard} onAuxClick={guard} onContextMenu={guard}
    href={location.origin + "/#/" + props.route + "/" + props.handle}>{props.label}</a>;
}

export interface Screen {
  mark?: ErrorStateTone;
  title: string;
  detail?: string;
  /** The amount takes the place of the mark and heading. */
  amount?: boolean;
  storageWarning?: boolean;
  rows?: readonly (readonly [string, string])[];
  button?: { label: string; press?: () => void };
}

/** Full screen on a phone, a dialog of one height on a computer. */
export function PayFrame(props: {
  /** Set where the words come from a catalog. The rest of this page is English. */
  locale?: LocaleCode;
  screen: Screen; tx?: string; extra?: JSX.Element; onClose: () => void;
  /** A request is open in the wallet: its answer must find this page. */
  held?: boolean;
}) {
  const desktop = createMediaQuery("(min-width: 768px)");
  const screen = createMemo(() => props.screen);
  const extra = children(() => props.extra);
  const words = () => props.locale ? liveStatusLocaleAttrs(props.locale) : {};
  const failure = () => ["failed", "recoverable", "uncertain"].includes(screen().mark ?? "");
  // A button that leaves with its screen must not take the focus with it.
  let heading: HTMLElement | undefined;
  let shown: string | undefined;
  createEffect(() => screen().title, title => {
    const changed = shown !== undefined && shown !== title;
    shown = title;
    if (changed) queueMicrotask(() => {
      if (!document.activeElement || document.activeElement === document.body) heading?.focus();
    });
  });
  const detail = () => desktop() && screen().detail === youCanLeave ? "You can close this." : screen().detail;
  const transaction = (place?: string) => <Show when={props.tx}>
    {hash => <a class={cn(buttonVariants({ variant: "ghost", size: "icon" }), "size-10", place)} target="_blank"
      rel="noopener noreferrer" href={transactionHref(hash())} aria-label="View transaction">
      <IconArrowSquareOut class="size-5" />
    </a>}
  </Show>;
  const title = () => <span ref={element => (heading = element)} tabindex={-1}>Pay</span>;
  const body = () => <div role={failure() ? "alert" : "status"}
    class="flex flex-1 flex-col items-center justify-center gap-4 text-center">
    <Show when={!screen().amount} fallback={<>
      <p class="text-[40px] font-semibold leading-[48px] tabular-nums">{screen().title}</p>
      <p {...wordsAttrs(detail() ?? "")} class="text-muted-foreground">{detail()}</p>
    </>}>
      <Show when={screen().mark}>
        {mark => <StatusGlyph kind={resolveStatusGlyphKind(mark())!} size="page" />}
      </Show>
      <h2 {...wordsAttrs(screen().title)} class="text-xl font-semibold">{screen().title}</h2>
      <Show when={detail()}><p {...wordsAttrs(detail() ?? "")} class="text-muted-foreground">{detail()}</p></Show>
    </Show>
    <Show when={screen().storageWarning}>
      <p class="text-sm">If the storage server is lost, a backup can’t recover this payment.</p>
    </Show>
  </div>;
  const acts = () => !!screen().button || !!screen().rows || extra.toArray().some(Boolean);
  const footer = () => <div class="flex w-full flex-col gap-2">
    <Show when={screen().rows}>
      {rows => <dl class="mb-2 grid gap-3">
        <For each={rows()}>
          {row => <div class="flex justify-between gap-4">
            <dt class="shrink-0 text-muted-foreground">{row[0]}</dt>
            <dd class="min-w-0 truncate font-medium">{row[1]}</dd>
          </div>}
        </For>
      </dl>}
    </Show>
    <Show when={screen().button}>
      {button => <Button {...wordsAttrs(button().label)} class="w-full" size="lg" disabled={!button().press} onClick={() => button().press?.()}>
        {button().label}
      </Button>}
    </Show>
    {extra()}
  </div>;
  return <Show when={desktop()} fallback={
    <section {...words()} aria-label="Storage payment" class="fixed inset-0 z-50 bg-background text-foreground">
      <ActionFooterShell
        fullViewport
        header={<MobilePageHeader class="static border-b-0" density="compact" title="Pay"
          onCloseClick={props.held ? undefined : () => props.onClose()} trailingAction={transaction()} />}
        bodyClass="flex flex-col px-5"
        footer={footer()}
        footerClass={acts() ? "px-5" : "hidden"}
      >
        <h1 class="sr-only">{title()}</h1>
        {body()}
      </ActionFooterShell>
    </section>
  }>
    <Modal open onOpenChange={open => { if (!open && !props.held) props.onClose(); }}>
      <ModalContent {...words()} closeButtonDisabled={props.held} class="flex min-h-[420px] max-w-[480px] flex-col gap-4">
        <ModalTitle class="sr-only">{title()}</ModalTitle>
        {transaction("absolute end-14 top-4")}
        {body()}
        <Show when={acts()}>{footer()}</Show>
      </ModalContent>
    </Modal>
  </Show>;
}

/** Under the button, where another wallet may be the way on. */
function OtherWallet(props: { press: () => void }) {
  const locale = liveStatusLocale();
  return <Button class="w-full" size="lg" variant="ghost" {...liveStatusLocaleAttrs(locale)} onClick={() => props.press()}>
    {livePayerCatalog(locale).otherWallet}
  </Button>;
}

const streamRow = (title: string | undefined) => title ? [["Live stream", title] as const] : [];

const confirmationWindowMs = 5 * 60_000;
const dontPayAgain = "Don’t pay again.";
/** A new community takes no payment before its registration is final. */
export const unconfirmed: Screen = { mark: "recoverable", title: "This community is being confirmed", detail: "Paying opens in a few minutes." };
const time = (at: number, day: boolean, locale: LocaleCode = "en") => new Intl.DateTimeFormat(locale === "ar" ? "ar" : "en-GB", {
  hour: "2-digit", minute: "2-digit", ...(day ? { day: "numeric", month: "short" } : {}),
}).format(at);

/** Reactive check of whether the device clock is > 30 s away from the server's,
 * using only the `Date` headers already received and local timers/visibility. */
export function createClockOff(clock: ServerClock, active: () => boolean) {
  const [off, setOff] = createSignal(clock.clockOff());
  const check = () => setOff(clock.clockOff());
  onCleanup(clock.subscribe(check));
  createEffect(active, watching => {
    if (!watching) return;
    check();
    const onShow = () => check();
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", onShow);
    return () => {
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("focus", onShow);
    };
  });
  createEffect(() => active() && off(), waiting => {
    if (!waiting) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      check();
      if (clock.clockOff()) timer = setTimeout(poll, 1_000);
    };
    timer = setTimeout(poll, 1_000);
    return () => clearTimeout(timer);
  });
  return () => active() && off();
}

export function LiveOrder(props: {
  handle: string; community: string; client: LiveCheckout;
  payer?: string; current: () => string; signIn?: () => void;
  /** Ends this payer's session, so that another wallet can sign in. */
  otherWallet?: () => void;
  ready?: (tx: string) => void;
  released?: () => void;
  leave: () => void;
  /** What the payer pays for. */
  title?: string;
  /** The host's own stream. Its link can go to a sponsor while nothing is paid. */
  share?: { title: string; warning?: string; expiring?: () => boolean; blockPayment?: () => boolean };
}) {
  type Public = Awaited<ReturnType<LiveCheckout["status"]>>;
  type Order = { value: Public; payment: PaymentState };
  const [order, setOrder] = createSignal<Order | "loading" | "failed" | "unconfirmed">("loading");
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

  function watchQuote(deadlineMono: number) {
    if (stopped) return;
    const remaining = deadlineMono - performance.now();
    if (remaining <= 0) send({ type: "quoteExpired" });
    else quoteTimer = setTimeout(() => watchQuote(deadlineMono), Math.min(remaining, 2_147_483_647));
  }
  async function read() {
    try {
      const value = await props.client.status(props.handle, props.community);
      if (stopped) return;
      setOrder({ value, payment: initialPayment(value.view) });
      if (value.view.phase === "review") {
        const deadlineMono = deadlineFrom(value.funding, value.funding.expiresInMs, value.funding.expiresAtMs);
        if (deadlineMono !== undefined) watchQuote(deadlineMono);
      }
    } catch (error) {
      if (!stopped) setOrder(networkUnconfirmed(error) ? "unconfirmed" : "failed");
    }
  }
  onSettled(() => { void read(); });

  const locale = liveStatusLocale();
  const clockWords = livePayerCatalog(locale);
  /** This page knows itself what became of a request it made. */
  const [openedHere, setOpenedHere] = createSignal(false);
  /** A payment was sent from another browser or tab. It has not arrived yet. */
  const sentElsewhere = () => view()?.reported === "sent";

  // One payer for one order and account, whatever its status becomes. The host's
  // page pays nothing: it asks for no order to sign and reads no wallet.
  const terms = createMemo(() => loaded()?.value);
  const account = createMemo(() => props.payer?.toLowerCase());
  const payer = createMemo<StoragePayer | undefined>(() => {
    const value = terms(), address = account();
    if (!value || !address || replaced() || props.share) return;
    return untrack(() => createStoragePayer({
      handle: props.handle, terms: value.funding, payer: address, current: props.current,
      client: { ...props.client, progress(order, step, signal) {
        if (step === "opened") setOpenedHere(true);
        return props.client.progress(order, step, signal);
      } },
      canPay: () => !!view()?.canPay,
      clockOff: () => clockOff(),
      async look() {
        stopChecking();
        try { if (!await confirm(false, view()?.recorded)) return false; }
        catch (failure) {
          const message = refused(failure);
          if (!message) { send({ type: "cancelled" }); throw failure; }
          send({ type: "failed", message });
        }
        flush();
        return !!view()?.canPay && !sentElsewhere();
      },
      submitted: (tx, sent) => send({ type: "submitted", tx, sent }),
      receipt: (outcome, tx) => send({ type: "receipt", outcome, tx }),
      onActive(active) {
        payerActive = active;
        if (active) stopChecking();
      },
    }));
  });
  const held = () => {
    const step = payer()?.step();
    return step?.kind === "working" && (step.on === "wallet" || step.on === "connect");
  };
  const beforePayment = () => {
    const current = view();
    return !!current && current.open && !current.sent && !sentElsewhere() && !held() && (!!props.payer || !!props.share);
  };
  const clockOff = createClockOff(props.client.clock, beforePayment);
  function retry() {
    if (order() !== "failed" && order() !== "unconfirmed") return;
    setOrder("loading");
    void read();
  }
  /** One look by the service. It reads the chain and never starts a payment. */
  const [second, setSecond] = createSignal<Observation["second"]>();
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
      if (result.phase === "ready") setSecond(result.second);
      if (result.phase === "released") props.released?.();
      else if (result.phase === "ready") {
        const left = result.validUntilMono !== undefined
          ? result.validUntilMono - performance.now()
          : result.validUntilMs! - Date.now();
        expires = setTimeout(() => send({ type: "stale", result }), Math.max(0, left));
      }
      return result;
    } catch (failure) {
      if (stopped || signal.aborted) return;
      done();
      throw failure;
    }
  }
  const refused = (failure: unknown): Refusal | undefined => {
    const status = failure instanceof CheckoutUnavailable ? failure.status : 0;
    return status === 401 || status === 403 ? "sign_in" : status === 404 ? "not_found" : undefined;
  };

  // The page looks by itself: for a payment made elsewhere while the price
  // holds, and for the end of one that was sent.
  const [quiet, setQuiet] = createSignal(false);
  let following: Checking | undefined;
  let pressed = false;
  const follow = createMemo(() => {
    const current = view();
    if (!props.payer || replaced() || !current?.follow) return "";
    return current.sent ? "sent" : current.open ? "open" : "expired";
  });
  createEffect(follow, what => {
    if (!what) return;
    const checks = checkUntilAnswered({
      async ask() {
        const previous = untrack(view);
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
        if (["ready", "released", "live", "ended"].includes(result.phase)) return true;
        if (!result.tx && previous.receiptOf) await payer()?.readReceipt();
        // The person asks, the service found nothing, and the chain decides.
        if (pressed && result.phase === "waiting" && untrack(view)?.lost) {
          pressed = false;
          if (await payer()?.settle()) send({ type: "unsent" });
        }
        flush();
        return untrack(view)?.unclear ? "quiet" : false;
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
    if (checked?.tx && (checked.validUntilMono !== undefined
      ? checked.validUntilMono > performance.now()
      : !!(checked.validUntilMs && checked.validUntilMs > Date.now()))) {
      props.current();
      props.ready?.(checked.tx);
    } else if (checked) send({ type: "stale", result: checked });
  }
  async function recheck() {
    if (view()?.checking) return;
    try { await confirm(false, view()?.recorded); }
    catch (failure) { send({ type: "failed", message: refused(failure) ?? "unchecked" }); }
  }
  const checkAgain = () => { pressed = true; if (follow()) following?.again(); else void recheck(); };
  const again = { label: "Check again", press: checkAgain };
  const done = { label: "Done", press: () => props.leave() };

  /** The amount, with what it costs and until when. */
  function price(value: Public, button?: Screen["button"], fee = "Paid in xDAI", step?: string, detail?: string): Screen {
    return {
      amount: true, storageWarning: true, title: storagePrice(value.funding.amountDisplay) + " xBZZ",
      // Keep these alerts independent of the storage warning.
      detail: detail || (!props.share && view()?.reported && !openedHere() ? "A payment may be on its way. Check your wallet first."
        : props.share ? props.share.warning || livePayerCatalog("en").invite : "For this live stream and its replay"),
      rows: [
        ...streamRow(props.share?.title ?? props.title),
        ...(step ? [["Step", step] as const] : []),
        ["Fee", fee], ["Price held until", time(value.funding.expiresAtMs, true)],
        // The storage runs from the payment. Paid too early, it ends too soon.
        ["Start within", "About four days"],
      ],
      button,
    };
  }
  /** While nothing was sent: who pays, then the two steps of paying it. */
  function payScreen(current: StoragePayer, value: Public): Screen {
    const step = current.step(), amount = storagePrice(value.funding.amountDisplay) + " xBZZ";
    const wrongClock = clockOff();
    const clockLine = wrongClock ? clockWords.clockWrong : undefined;
    switch (step.kind) {
      case "looking": return step.again ? { mark: "waiting", title: "Checking your payment", detail: youCanLeave } : price(value, { label: "Pay" }, undefined, undefined, clockLine);
      case "ready": return price(value, wrongClock ? { label: "Pay" } : { label: "Pay", press: () => void current.pay() }, undefined, undefined, clockLine);
      case "elsewhere": return notFound({ label: "Check again", press: current.again });
      case "working":
        if (step.on === "payment") return { mark: "waiting", title: "Checking your payment", detail: youCanLeave };
        if (step.on === "price") return { mark: "waiting", title: "Getting the price", detail: step.asked ? undefined : "Nothing was sent." };
        if (step.on) return { mark: "waiting", title: "Confirm in your wallet", detail: step.on === "wallet" ? amount : undefined };
        return price(value, { label: "Pay" });
      case "offer": {
        const press = wrongClock ? undefined : () => void current.spend(step.action);
        if (step.replaces !== undefined) return {
          mark: "recoverable", title: "Change the approved amount", storageWarning: true,
          detail: clockLine ?? "Your wallet allows " + roundedUp(step.replaces, 16) + " xBZZ now.",
          button: { label: "Approve " + amount, press },
        };
        const buy = step.action === "buy";
        return price(value, { label: (buy ? "Pay " : "Approve ") + amount, press },
          "About " + roundedUp(step.feeWei, 18) + " xDAI", (buy ? "2" : "1") + " of 2", clockLine);
      }
      case "approval": return step.stopped
        ? { mark: "uncertain", title: approvalUnknown.title, detail: approvalUnknown.detail,
          button: { label: "Check again", press: current.checkApproval } }
        : { mark: "waiting", title: "Approving", detail: "Waiting for it to confirm." };
      case "problem": {
        const { title, detail, button, unsure, sent } = step.about;
        const isDone = button === "Done" || button === clockWords.done;
        const heldByClock = wrongClock && !isDone && !sent;
        return { mark: unsure ? "uncertain" : "recoverable", title,
          detail: heldByClock ? clockWords.clockWrong : detail,
          button: isDone ? { label: button, press: () => props.leave() }
            : heldByClock ? { label: button } : { label: button, press: current.again } };
      }
    }
  }
  // The same answer for another account and for the payer, so it blames neither.
  const notFound = (button: Screen["button"]): Screen => ({ mark: "uncertain", title: "Couldn’t find this payment",
    detail: "Check the link and your account.", button });
  const screen = (value: Public): Screen => {
    const now = view()!, current = payer();
    const waitsUntil = now.heldUntilMs ?? 0;
    const heldStill = now.heldUntilMono !== undefined
      ? now.heldUntilMono > performance.now()
      : waitsUntil > (props.client.clock.serverNow() ?? Date.now());
    // Once this price is over the host reads here from when there can be another.
    const said: Screen = props.share && !now.open && !now.sent && heldStill
      ? { ...now.message, detail: message(livePayerCatalog("en"), "earlierPayment", { time: waitOver(waitsUntil) }) }
      // The payer needs another link, and the host cannot make one before then.
      : !props.share && now.over ? { ...now.message, detail: heldStill
        ? message(livePayerCatalog("en"), "priceOverUntil", { time: waitOver(waitsUntil) }) : livePayerCatalog("en").priceOver }
      : now.message;
    if (now.refused === "not_found") return notFound(again);
    // The host's price and link still hold. Only whether it is paid cannot be read.
    if (now.refused === "sign_in" && props.share && now.open)
      return price(value, props.signIn ? { label: "Sign in", press: props.signIn } : again, undefined, undefined,
        "Sign in again to see when it’s paid.");
    if (now.refused === "sign_in") return { mark: "recoverable", title: "Sign in again",
      detail: "Then this payment can be checked.", button: props.signIn ? { label: "Sign in", press: props.signIn } : again };
    if (now.refused === "unchecked")
      return { mark: "uncertain", title: "Couldn’t check your payment", detail: dontPayAgain, button: again };
    if (now.used) return { ...said, button: done };
    // A sponsor has nothing left to do, however long ago it was checked. By now
    // the live may have started or be over, so nothing is said about it.
    if (now.stale) return props.ready
      ? { mark: "recoverable", title: "Checked a while ago", detail: "Check before you go live.", button: again }
      : { mark: "done", title: "Paid", detail: "Your part is done.", button: done };
    if (now.other) {
      const until = Math.max(waitsUntil, value.funding.expiresAtMs);
      const quoteMono = deadlineFrom(value.funding, value.funding.expiresInMs, value.funding.expiresAtMs);
      const stillWaiting = heldStill || (quoteMono !== undefined && quoteMono > performance.now());
      const detailKey = props.share
        ? (!now.answered ? "otherPurchaseHostLater" : stillWaiting ? "otherPurchaseHostUntil" : "otherPurchaseHost")
        : (!now.answered ? "otherPurchasePayerLater" : stillWaiting ? "otherPurchasePayerUntil" : "otherPurchasePayer");
      return {
        mark: "failed",
        title: clockWords.otherPurchase,
        detail: message(clockWords, detailKey, { time: waitOver(until, locale) }),
        button: { label: clockWords.done, press: () => props.leave() },
      };
    }
    if (sentElsewhere() && !held()) return { mark: "waiting", title: "A payment is on its way", detail: dontPayAgain };
    // A request that is open in the wallet stays in view when the price runs out.
    if (current && !now.sent && (now.open || current.step().kind === "working")) return payScreen(current, value);
    // The host's account cannot pay, so signing in here would lead nowhere.
    if (now.open) return price(
      value,
      !props.share && props.signIn ? { label: "Sign in to pay", press: props.signIn } : undefined,
      undefined,
      undefined,
      props.share && clockOff() ? clockWords.clockWrong : undefined,
    );
    if (now.failed) {
      // The service knows how long a payment may still arrive. Until it has
      // answered, the end of the price would be too early a promise.
      const until = Math.max(waitsUntil, value.funding.expiresAtMs);
      const quoteMono = deadlineFrom(value.funding, value.funding.expiresInMs, value.funding.expiresAtMs);
      const stillWaiting = heldStill || (quoteMono !== undefined && quoteMono > performance.now());
      const detailKey = props.share
        ? (!now.answered ? "paymentFailedHostLater" : stillWaiting ? "paymentFailedHostUntil" : "paymentFailedHost")
        : (!now.answered ? "paymentFailedPayerLater" : stillWaiting ? "paymentFailedPayerUntil" : "paymentFailedPayer");
      return {
        mark: "failed",
        title: clockWords.paymentFailed,
        detail: message(clockWords, detailKey, { time: waitOver(until, locale) }),
        button: { label: clockWords.done, press: () => props.leave() },
      };
    }
    if (now.released) return { ...said, button: done };
    if (now.ready) return props.ready
      ? { ...said, detail: "You can go live now.", button: { label: "Open camera", press: openCamera } }
      : { ...said, button: done };
    // Without a session only the public status is known, and nothing looks further.
    if (!props.payer) {
      const button = props.signIn && { label: "Sign in", press: props.signIn };
      return now.recorded ? { mark: "done", title: "Paid", detail: "Sign in to check the storage.", button }
        : { ...said, button };
    }
    const hindered = now.lost && current?.hindered();
    if (hindered) return { mark: "recoverable", title: hindered.title, detail: hindered.detail, button: again };
    if (now.unclear) return { ...said, button: again };
    if (follow() && !quiet()) return said;
    if (now.recorded) return { mark: "uncertain", title: "Couldn’t check the storage", detail: said.detail, button: again };
    return { mark: "uncertain", detail: dontPayAgain, button: again,
      title: now.unseen ? "Couldn’t find your payment" : "Couldn’t check your payment" };
  };
  /** A host can still follow an existing payment while sign-in is too short for a new one. */
  const shares = () => !!props.share && !!view()?.open && !sentElsewhere();
  const needsSignIn = () => shares() && props.share?.expiring?.();
  const shown = (value: Public): Screen => {
    if (needsSignIn()) return { mark: "recoverable", title: "Sign in again",
      detail: "Your sign-in ends soon. Sign in again before going live.",
      button: props.signIn && { label: "Sign in", press: props.signIn } };
    // Both were charged: which storage has to wait, until when, and how it is used.
    const now = screen(value), other = second();
    if (!other || now.mark !== "done") return now;
    const currentNow = props.client.clock.serverNow() ?? Date.now();
    // Only promise a future date when more than a minute remains after HTTP Date truncation.
    const hasDate = other.untilMs > currentNow + 60_000;
    const detailKey = props.share
      ? (hasDate ? "secondHostUntil" : "secondHostSoon")
      : other.own
        ? (hasDate ? "secondOwnUntil" : "secondOwnSoon")
        : (hasDate ? "secondOtherUntil" : "secondOtherSoon");
    return {
      ...now,
      detail: message(clockWords, detailKey, { time: time(other.untilMs, true, locale) }),
    };
  };
  const tx = () => {
    const step = payer()?.step();
    return view()?.tx ?? (view()?.open && step?.kind === "approval" ? step.hash : undefined);
  };
  /** This wallet cannot pay the order, and nothing was sent from it. */
  const wrongWallet = () => {
    const step = payer()?.step(), now = view();
    return !now?.sent && !now?.recorded && (now?.refused === "not_found" || (!!now?.open &&
      (step?.kind === "elsewhere" || (step?.kind === "problem" && !!step.about.otherWallet))));
  };
  return <Show when={loaded()?.value} keyed fallback={
    <PayFrame onClose={props.leave} screen={order() === "unconfirmed" ? { ...unconfirmed, button: { label: "Try again", press: retry } } : order() === "failed"
      ? { mark: "recoverable", title: "Couldn’t load this payment", detail: "Check the link.", button: { label: "Try again", press: retry } }
      : { mark: "waiting", title: "Opening this payment" }} />
  }>
    {value => <PayFrame onClose={props.leave} held={held()} screen={shown(value)} tx={tx()} extra={<>
      <Show when={shares() && !needsSignIn()}>
        <Show when={props.share?.warning && !screen(value).amount}><p class="text-center text-muted-foreground">{props.share?.warning}</p></Show>
        <Show when={hasWallet() && !screen(value).button}>
          <Show when={!clockOff()} fallback={<Button class="w-full" size="lg" disabled>Pay</Button>}>
            <PayHere route="live-payment" blocked={props.share?.blockPayment} handle={props.handle} label="Pay" />
          </Show>
        </Show>
        <CopyLink route="live-payment" blocked={props.share?.blockPayment} handle={props.handle} variant="secondary" />
      </Show>
      <Show when={wrongWallet() && props.otherWallet}>
        {press => <OtherWallet press={press()} />}
      </Show>
    </>} />}
  </Show>;
}

const shortAddress = (address: string) => address.slice(0, 6) + "…" + address.slice(-4);

export function LivePaymentPage(props: {
  route: string; community: string; session: Pick<CommunitySessionView, "mossAddress" | "csrf"> | null;
  title?: string;
  clock?: ServerClock;
  signIn: () => void; otherWallet?: () => void; leave: () => void;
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
  const clock = props.clock ?? serverClock();
  const client = liveCheckout(current, lifetime.signal, true, clock);
  const handle = route.split("/").at(-1)!;
  const invited = route.startsWith("#/live-invite/");
  const locale = liveStatusLocale();
  const clockWords = livePayerCatalog(locale);
  type Reserving = "opening" | "ready" | "waiting" | "reserved" | "settling" | "unconfirmed" | "full" | "unknown" | "held" | "earlier" | "smart-account" | "failed" | "stuck" | "unopened" | "signed-out";
  const [reserving, setReserving] = createSignal<Reserving>(invited && session ? "opening" : "ready");
  const [settling, setSettling] = createSignal(false);
  const [earlierUntil, setEarlierUntil] = createSignal<number>();
  const [smartAccountFromServer, setSmartAccountFromServer] = createSignal(false);
  const [checkingSmartAccount, setCheckingSmartAccount] = createSignal(false);
  const canReserve = (state: Reserving) => state === "ready" || state === "settling" || state === "unconfirmed" ||
    state === "full" || state === "held" || state === "earlier" || state === "unknown" || state === "failed" ||
    (state === "smart-account" && smartAccountFromServer());
  const clockOff = createClockOff(clock, () => invited && !!session && canReserve(reserving()));
  const SMART_ACCOUNT_PROBE_MS = 3_000;
  async function browserAccountCode(): Promise<"eoa" | "smart" | "unknown"> {
    const wallet = (window as Window & {
      ethereum?: { request?(args: { method: string; params?: readonly unknown[] }): Promise<unknown> };
    }).ethereum;
    const req = typeof wallet?.request === "function" ? wallet.request.bind(wallet) : undefined;
    if (!session || !req) return "unknown";
    const payerAddress = session.mossAddress.toLowerCase();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"unknown">(resolve => {
      timer = setTimeout(() => resolve("unknown"), SMART_ACCOUNT_PROBE_MS);
    });
    const onAbort = () => clearTimeout(timer);
    lifetime.signal.addEventListener("abort", onAbort, { once: true });
    const probe = (async (): Promise<"eoa" | "smart" | "unknown"> => {
      try {
        const [chain, accounts] = await Promise.all([
          req({ method: "eth_chainId" }),
          req({ method: "eth_accounts" }),
        ]);
        if (chain !== "0x64" || !Array.isArray(accounts) ||
            typeof accounts[0] !== "string" || accounts[0].toLowerCase() !== payerAddress)
          return "unknown";
        return classifyAccountCode(
          await req({ method: "eth_getCode", params: [payerAddress, "latest"] }),
        );
      } catch {
        return "unknown";
      }
    })();
    try {
      return await Promise.race([probe, timeout]);
    } finally {
      clearTimeout(timer);
      lifetime.signal.removeEventListener("abort", onAbort);
    }
  }
  createEffect(() => invited && !!session && reserving() === "ready", ready => {
    if (!ready) return;
    void browserAccountCode().then(code => {
      if (!lifetime.signal.aborted && code === "smart" && untrack(reserving) === "ready") {
        setSmartAccountFromServer(false);
        setReserving("smart-account");
      }
    });
  });
  /** From the invitation to the price of the order this wallet reserved. */
  async function goOn(otherwise: "unopened" | "stuck") {
    try {
      const payment = await client.carryOn(handle);
      current();
      location.replace("#/live-payment/" + payment);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      const status = error instanceof CheckoutUnavailable ? error.status : 0;
      // Only the service's own no means that nothing is reserved. Anything else
      // may hide a payment, so it never leads to another reservation.
      setReserving(status === 401 ? "signed-out" : status === 404 && otherwise === "unopened" ? "ready" : otherwise);
    }
  }
  // Whoever opens the one link again finds the order they reserved with it.
  onSettled(() => { if (untrack(reserving) === "opening") void goOn("unopened"); });
  async function reserve() {
    if (reserving() === "waiting" || clockOff() || clock.clockOff()) return;
    setReserving("waiting");
    const code = await browserAccountCode();
    if (lifetime.signal.aborted) return;
    if (code === "smart") {
      setSmartAccountFromServer(false);
      setReserving("smart-account");
      return;
    }
    try {
      await whileSettling(() => client.reserve(handle), lifetime.signal, message => setSettling(!!message));
      current();
      setReserving("reserved");
      void goOn("stuck");
    } catch (error) {
      if (!lifetime.signal.aborted) setEarlierUntil(paymentOnItsWay(error)?.untilMs);
      if (!lifetime.signal.aborted) {
        if (smartAccount(error)) {
          setSmartAccountFromServer(true);
          setReserving("smart-account");
        } else {
          setReserving(error instanceof CheckoutUnavailable && error.status === 401 ? "signed-out" : paymentOnItsWay(error) ? "earlier" : networkUnconfirmed(error) ? "unconfirmed" : stillSettling(error) ? "settling" : diskFull(error) ? "full" : diskUnknown(error) ? "unknown" : liveHeld(error) ? "held" : "failed");
        }
      }
    }
  }
  const screen = (): Screen => {
    if (settling()) return { mark: "waiting", title: "Getting the price", detail: "Nothing is reserved yet." };
    const line = "Reserve with the account that pays.";
    // Whoever comes back may have reserved and paid already. Only the sign-in tells.
    if (!session) return { title: "Sign in to open this link", detail: "Use the wallet that pays.", button: { label: "Sign in", press: props.signIn } };
    const wrongClock = clockOff();
    const press = wrongClock ? undefined : () => void reserve();
    const retry = (base: Screen): Screen => wrongClock
      ? { ...base, detail: clockWords.clockWrong, button: { label: "Try again" } }
      : { ...base, button: { label: "Try again", press } };
    const rows = [...streamRow(props.title), ["Wallet", shortAddress(session.mossAddress)] as const];
    switch (reserving()) {
      case "ready": return {
        title: "Reserve storage",
        detail: wrongClock ? clockWords.clockWrong : line,
        rows,
        button: { label: "Reserve", press },
      };
      case "waiting": return { title: "Reserve storage", detail: line, rows, button: { label: "Reserve" } };
      case "opening": return { mark: "waiting", title: "Opening this link" };
      case "reserved": return { mark: "waiting", title: "Opening this payment" };
      case "unopened": return { mark: "recoverable", title: "Couldn’t open this link",
        button: { label: "Try again", press: () => { setReserving("opening"); void goOn("unopened"); } } };
      case "signed-out": return { mark: "recoverable", title: "Sign in again", detail: "Then this link opens.",
        button: { label: "Sign in", press: props.signIn } };
      case "stuck": return { mark: "recoverable", title: "Couldn’t open this payment", detail: "It’s reserved. Nothing was paid.",
        button: { label: "Try again", press: () => { setReserving("reserved"); void goOn("stuck"); } } };
      case "settling": return retry({ mark: "recoverable", title: "Couldn’t get the price", detail: "Try again in a few minutes." });
      case "unconfirmed": return retry(unconfirmed);
      case "full": return retry({ mark: "recoverable", title: "No room for a live", detail: "Nothing is reserved. Ask the host to make room." });
      case "held": return retry({ mark: "recoverable", title: "Live is on hold", detail: "Nothing is reserved. The owner has to start it again." });
      case "earlier": return retry({ mark: "recoverable", title: "An earlier payment may still arrive",
        detail: "Nothing is reserved. " + tryAfter(earlierUntil()) });
      case "smart-account": {
        if (checkingSmartAccount()) return { mark: "waiting", title: clockWords.checkingWallet };
        const fromServer = smartAccountFromServer();
        const heldByClock = fromServer && wrongClock;
        return {
          mark: "recoverable",
          title: clockWords.smartAccount,
          detail: heldByClock ? clockWords.clockWrong : clockWords.smartAccountDetail,
          button: {
            label: fromServer ? clockWords.tryAgain : clockWords.checkAgain,
            ...(heldByClock ? {} : {
              press: () => {
                if (fromServer) { void reserve(); return; }
                if (checkingSmartAccount()) return;
                setCheckingSmartAccount(true);
                void browserAccountCode().then(code => {
                  if (lifetime.signal.aborted) return;
                  setCheckingSmartAccount(false);
                  if (code !== "smart") setReserving("ready");
                });
              },
            }),
          },
        };
      }
      case "unknown": return retry({ mark: "recoverable", title: "Storage isn’t ready", detail: "Nothing is reserved. Try again in a few minutes." });
      case "failed": return retry({ mark: "uncertain", title: "Couldn’t reserve", detail: "Ask the host before trying again." });
    }
  };
  return <Show when={invited} fallback={
    <LiveOrder client={client} community={props.community} handle={handle} leave={props.leave}
      payer={session?.mossAddress} current={current} signIn={props.signIn} otherWallet={props.otherWallet} title={props.title} />
  }>
    <PayFrame screen={screen()} onClose={props.leave} extra={
      <Show when={session && (reserving() === "ready" || reserving() === "smart-account") && props.otherWallet}>
        {press => <OtherWallet press={press()} />}
      </Show>
    } />
  </Show>;
}
