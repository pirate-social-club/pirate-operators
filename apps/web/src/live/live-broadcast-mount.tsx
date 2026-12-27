import { createEffect, createMemo, createSignal, Match, onCleanup, onSettled, Show, Switch, untrack } from "solid-js";
import { checkUntilAnswered } from "../../../../packages/page/check-until-answered.ts";
import { LIVE_MIN_SESSION_MS, type ActiveLiveHost, type LiveSetupView } from "../../../../packages/community/live.ts";
import { Button } from "../design-system.ts";
import { LiveBroadcastFlow, LiveStorageCheckFailed } from "../media/live-broadcast.tsx";
import { LiveEnding } from "../media/live-broadcast-ending.tsx";
import { LiveTitle } from "../media/live-title.tsx";
import { PostKindsContext, type PostKinds } from "../media/post-page.tsx";
import { createPhoneLayout } from "../media/reference/src/features/shell/composing-surface.tsx";
import { transactionHref } from "../media/live-storage-payment.tsx";
import { hostChat } from "./live-chat-client.ts";
import { publicService } from "./member-service.ts";
import { namedChat } from "./member-live.ts";
import { browserLivePorts } from "../media/live-host-ports.ts";
import { liveSessionWallEnd, rememberedDeadline, serverClock } from "../media/live-site-time.ts";
import { CheckoutUnavailable, diskFull, diskUnknown, liveCheckout, liveHeld, networkUnconfirmed, networkWait, waitOver } from "./live-checkout.ts";
import { liveStatusLocale, wordsAttrs } from "../live-status-locale.ts";
import { message } from "../locale.ts";
import { livePayerCatalog } from "./live-payer-locale.ts";
import { CopyLink, createClockOff, hasWallet, LiveOrder, PayFrame, PayHere } from "./live-payment-status.tsx";

interface HostProps {
  csrf: () => string;
  host: { mossAddress: string; livePaid?: true; liveRemainingMs?: number; expiresAt?: number; expiresInMs?: number };
  onClose: () => void;
  /** The row of kinds above the title. */
  kinds?: PostKinds;
  /** The title typed so far, which outlives a look at another kind of post. */
  typedTitle?: { read: () => string; keep: (title: string) => void };
  /** For a session that ended while this page was open. */
  signIn?: () => void;
}

export function LiveBroadcastMount(props: HostProps) {
  return (
    <PostKindsContext value={props.kinds ?? null}>
      {props.host.livePaid === true ? <PaidLiveHost {...props} /> : <UnpaidLiveHost {...props} />}
    </PostKindsContext>
  );
}

function sessionDeadlineMono(host: HostProps["host"], mountedAt: number): number | undefined {
  const remembered = rememberedDeadline(host);
  if (host.liveRemainingMs !== undefined && host.expiresInMs !== undefined && Number.isSafeInteger(host.liveRemainingMs)) {
    const mono = (remembered === undefined ? mountedAt : remembered - host.expiresInMs) + host.liveRemainingMs;
    // The monotonic clock may pause even after the session body was read.
    const wall = liveSessionWallEnd.get(host);
    return wall === undefined ? mono : Math.min(mono, performance.now() + (wall - Date.now()));
  }
  if (remembered !== undefined) return remembered;
  return typeof host.expiresInMs === "number" && Number.isSafeInteger(host.expiresInMs)
    ? mountedAt + Math.max(0, host.expiresInMs)
    : undefined;
}

function broadcastChat(props: HostProps) {
  if (publicService && !namedChat) return {};
  const { chat, onGoLive, dispose } = hostChat({ csrf: props.csrf, signIn: () => props.signIn?.() }, namedChat);
  onCleanup(dispose);
  return { get chat() { return !namedChat || chat.available() ? chat : undefined; }, onGoLive };
}

function UnpaidLiveHost(props: HostProps) {
  const liveChat = broadcastChat(props);
  const mountedAt = performance.now();
  const lifetime = new AbortController();
  const clock = serverClock();
  const [clockTick, setClockTick] = createSignal(0);
  onCleanup(clock.subscribe(() => setClockTick(count => count + 1)));
  const [captureNotice, setCaptureNotice] = createSignal("");
  onCleanup(() => lifetime.abort());
  void checkBrowserStreamingSupport().then((supported) => {
    if (!lifetime.signal.aborted && !supported) {
      setCaptureNotice("This browser may not stream video. Try another browser.");
    }
  });
  const sessionMono = () => {
    const mono = sessionDeadlineMono(props.host, mountedAt);
    if (mono !== undefined) return mono;
    if (props.host.expiresAt === undefined) return undefined;
    clockTick();
    const server = clock.serverNow();
    return server !== undefined ? performance.now() + Math.max(0, props.host.expiresAt - server) : undefined;
  };
  return (
    <LiveBroadcastFlow
      {...liveChat}
      onClose={props.onClose}
      onSignIn={props.signIn}
      ports={browserLivePorts(props.csrf, clock)}
      sessionExpiresAt={props.host.expiresAt}
      sessionExpiresMono={sessionMono()}
      setupNotice={captureNotice()}
      typedTitle={props.typedTitle}
    />
  );
}

type Reservation = { setup: LiveSetupView; handle: string };
const sessionEnded = (error: unknown) => error instanceof CheckoutUnavailable ? error.status === 401
  : error instanceof Error && (error.message === "session_required" || error.message === "live_session_expiring");
type Capture = { setup: LiveSetupView; handle: string; tx: string } | { active: ActiveLiveHost };

// Setup-time streaming check uses browser encoder APIs directly without
// importing live-capture.ts so a transient load error during setup cannot
// cache a rejected module import and block Go live later. Never warns a
// browser that can stream; Go live runs the full recorder check.
async function checkBrowserStreamingSupport(): Promise<boolean> {
  if (!globalThis.isSecureContext ||
      typeof VideoEncoder !== "function" || typeof VideoEncoder.isConfigSupported !== "function" ||
      typeof AudioEncoder !== "function" || typeof AudioEncoder.isConfigSupported !== "function") {
    return false;
  }
  try {
    const videoConfigs: VideoEncoderConfig[] = [
      { codec: "avc1.42e01e", width: 640, height: 480, bitrate: 1_100_000, bitrateMode: "constant", latencyMode: "realtime" },
      { codec: "avc1.42e01f", width: 1280, height: 720, bitrate: 1_100_000, bitrateMode: "constant", latencyMode: "realtime" },
      { codec: "avc1.42e028", width: 1920, height: 1080, bitrate: 1_100_000, bitrateMode: "constant", latencyMode: "realtime" },
    ];
    const audioConfigs: AudioEncoderConfig[] = [
      { codec: "mp4a.40.2", numberOfChannels: 1, sampleRate: 48_000, bitrate: 96_000 },
      { codec: "mp4a.40.2", numberOfChannels: 2, sampleRate: 48_000, bitrate: 96_000 },
      { codec: "opus", numberOfChannels: 1, sampleRate: 48_000, bitrate: 96_000 },
      { codec: "opus", numberOfChannels: 2, sampleRate: 48_000, bitrate: 96_000 },
    ];
    const [videoResults, audioResults] = await Promise.all([
      Promise.all(videoConfigs.map(config => VideoEncoder.isConfigSupported(config).catch(() => ({ supported: false })))),
      Promise.all(audioConfigs.map(config => AudioEncoder.isConfigSupported(config).catch(() => ({ supported: false })))),
    ]);
    return videoResults.some(result => result.supported === true) &&
      audioResults.some(result => result.supported === true);
  } catch {
    return true;
  }
}

function PaidLiveHost(props: HostProps) {
  const liveChat = broadcastChat(props);
  // The host's account is no Gnosis wallet, so whoever pays uses the link.
  const mountedAt = performance.now();
  const locale = liveStatusLocale(), words = livePayerCatalog(locale);
  const phone = createPhoneLayout();
  const lifetime = new AbortController();
  const csrf = props.csrf();
  const currentToken = () => {
    if (lifetime.signal.aborted || csrf !== props.csrf()) throw new CheckoutUnavailable();
    return csrf;
  };
  const clock = serverClock();
  const [clockTick, setClockTick] = createSignal(0);
  onCleanup(clock.subscribe(() => setClockTick(count => count + 1)));
  const client = liveCheckout(currentToken, lifetime.signal, false, clock);
  const ports = browserLivePorts(currentToken, clock);
  const [title, setTitle] = createSignal(untrack(() => props.typedTitle?.read() ?? ""));
  const [busy, setBusy] = createSignal(true);
  const [problem, setProblem] = createSignal("");
  const [signedOut, setSignedOut] = createSignal(false);
  const [sessionExpiring, setSessionExpiring] = createSignal(false);
  const sessionMono = () => {
    const mono = sessionDeadlineMono(props.host, mountedAt);
    if (mono !== undefined) return mono;
    if (props.host.expiresAt === undefined) return undefined;
    clockTick();
    const server = clock.serverNow();
    return server !== undefined ? performance.now() + Math.max(0, props.host.expiresAt - server) : undefined;
  };
  const timeToSignIn = () => {
    const mono = sessionMono();
    const left = mono !== undefined ? mono - performance.now()
      : props.host.expiresAt !== undefined ? props.host.expiresAt - Date.now() : Infinity;
    return left - LIVE_MIN_SESSION_MS;
  };
  // A quote or invitation can stay open across the sign-in boundary.
  const [checkTime, setCheckTime] = createSignal(0);
  const recheck = () => setCheckTime(n => n + 1);
  document.addEventListener("visibilitychange", recheck);
  window.addEventListener("pageshow", recheck);
  window.addEventListener("focus", recheck);
  onCleanup(() => {
    document.removeEventListener("visibilitychange", recheck);
    window.removeEventListener("pageshow", recheck);
    window.removeEventListener("focus", recheck);
  });
  createEffect(() => { checkTime(); return timeToSignIn(); }, left => {
    if (!Number.isFinite(left) || left < 0) return;
    const timer = setTimeout(recheck, Math.min(left + 1, 2_147_483_647));
    return () => clearTimeout(timer);
  });
  const expiring = () => {
    checkTime();
    return sessionExpiring() || timeToSignIn() < 0;
  };
  // A click can be the first event after waking, before timers or focus.
  const blockPayment = () => {
    recheck();
    return expiring();
  };
  const [releaseNotice, setReleaseNotice] = createSignal("");
  const [otherPurchaseNotice, setOtherPurchaseNotice] = createSignal(false);
  const [released, setReleased] = createSignal<string>();
  const [loaded, setLoaded] = createSignal(false);
  const [invitation, setInvitation] = createSignal<string>();
  const [reservation, setReservation] = createSignal<Reservation>();
  const [capture, setCapture] = createSignal<Capture>();
  /** An earlier payment may still arrive, so the next price has to wait. */
  const [heldUntil, setHeldUntil] = createSignal<{ untilMs: number; untilMono?: number }>();
  createEffect(heldUntil, until => {
    if (!until) return;
    const left = until.untilMono !== undefined
      ? until.untilMono - performance.now()
      : until.untilMs - (clock.serverNow() ?? Date.now());
    const over = setTimeout(() => setHeldUntil(undefined), Math.max(0, left));
    return () => clearTimeout(over);
  });
  const heldNotice = () => {
    const until = heldUntil();
    return until ? message(words, "earlierPayment", { time: waitOver(until.untilMs, locale) }) : "";
  };
  let creation: { title: string; requestId: string } | undefined;
  onCleanup(() => lifetime.abort());

  async function perform(action: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setProblem("");
    setSignedOut(false);
    setSessionExpiring(false);
    await run(action);
  }
  async function run(action: () => Promise<void>) {
    try { await action(); }
    catch (error) {
      if (!lifetime.signal.aborted) {
        setSignedOut(sessionEnded(error));
        setSessionExpiring(error instanceof CheckoutUnavailable && error.code === "live_session_expiring");
      }
      if (!lifetime.signal.aborted) setProblem(networkUnconfirmed(error) ? networkWait
        : diskFull(error) ? "The server has no room for a live. Nothing was reserved. Make room, then try again."
        : liveHeld(error) ? "Live is on hold. Nothing was reserved. The owner can start it again in Settings."
        : diskUnknown(error) ? "Storage isn’t ready. Nothing was reserved. Try again in a few minutes."
        : "Couldn’t check live storage. Try again before starting.");
    } finally {
      if (!lifetime.signal.aborted) setBusy(false);
    }
  }
  async function recover() {
    if (!ports.active) throw new CheckoutUnavailable();
    const active = await ports.active();
    currentToken();
    if (active) {
      setCapture({active});
      return;
    }
    const waiting = await client.reserved(
      (untilMs, untilMono) => setHeldUntil(untilMs === undefined ? undefined : { untilMs, untilMono }),
      seen => setOtherPurchaseNotice(seen),
    );
    if (waiting?.setup) {
      setOtherPurchaseNotice(false);
      const { setup } = waiting;
      const handle = await client.paymentLink(setup, false).catch((e: unknown) => {
        // A reservation can exist before its host issues the public link.
        // Issuing it again gives the same link, and pays nothing.
        if (e instanceof CheckoutUnavailable && e.status === 404) return client.paymentLink(setup, true);
        throw e;
      });
      currentToken();
      setReservation({setup, handle});
    } else {
      currentToken();
      // The server released the order on screen. Reusing its request would
      // return the same setup, so the next invitation needs a new one.
      if (reservation()) {
        creation = undefined;
        setInvitation(undefined);
        setReservation(undefined);
      }
      if (!waiting && invitation()) {
        // It was used and its order is over. It takes no second one.
        creation = undefined;
        setInvitation(undefined);
        setProblem("This link no longer works. Continue for a new one.");
      } else if (waiting && !loaded()) {
        // One made before a reload, or on another device. Not the one just left.
        setTitle(waiting.title);
        setInvitation(waiting.invitation);
      }
    }
    setLoaded(true);
  }
  onSettled(() => { void run(recover); });
  // Whoever has the invitation reserves in their own time, on any device. The
  // question only reads, except that it issues the link of a found reservation.
  createEffect(() => !!invitation() && !reservation() && !capture(), waiting => {
    if (!waiting) return;
    const checks = checkUntilAnswered({
      async ask() {
        await recover().catch(error => { if (sessionEnded(error)) setSignedOut(true); throw error; });
        setSignedOut(false);
        return !!untrack(reservation) || !!untrack(capture);
      },
      justAsked: true, patienceMs: 5 * 60_000, onQuiet: () => {},
    });
    return () => checks.stop();
  });
  /** The order being paid has the whole screen. A released one gives it back. */
  const paying = createMemo(() => {
    const handle = reservation()?.handle;
    return handle !== released() ? handle : undefined;
  });
  const clockOff = createClockOff(clock, () => !capture() && !paying());
  function renew() {
    setReleased(reservation()?.handle);
    setReleaseNotice("Your storage no longer covers a replay. Your payment is still recorded.");
    void perform(recover);
  }

  // A host may reserve on one device and broadcast on another. This check
  // never asks for camera access, imports no capture module, and must not
  // block an existing reservation. Go live runs the full recorder check.
  const [captureNotice, setCaptureNotice] = createSignal("");
  void checkBrowserStreamingSupport().then(supported => {
    if (!lifetime.signal.aborted && !supported) {
      setCaptureNotice("This browser may not stream video. Check the device you’ll stream from before paying.");
    }
  });
  async function create() {
    const text = title().trim();
    if (!text) return;
    if (creation?.title !== text) creation = {title: text, requestId: crypto.randomUUID()};
    const created = await client.create(creation.requestId, text);
    currentToken();
    setInvitation(created.invitation);
    setReleaseNotice("");
    setOtherPurchaseNotice(false);
  }
  function camera(allowed: Capture) {
    // A resume never reserves a new order. A new capture rechecks readiness
    // for this setup even if the preview has been open for several minutes.
    const setup = "setup" in allowed ? allowed.setup : undefined;
    return <LiveBroadcastFlow {...liveChat} onClose={props.onClose} onSignIn={props.signIn} initialSetup={setup}
      sessionExpiresAt={"setup" in allowed ? props.host.expiresAt : undefined}
      sessionExpiresMono={"setup" in allowed ? sessionMono() : undefined}
      paymentHref={"setup" in allowed ? transactionHref(allowed.tx) : undefined}
      resumeHost={"active" in allowed ? allowed.active : undefined}
      ports={{
        ...ports,
        createSetup: async () => { throw new CheckoutUnavailable(); },
        async goLive(id) {
          if (!("setup" in allowed) || allowed.setup.id !== id) throw new CheckoutUnavailable();
          try {
            const result = await client.confirm(allowed.handle, allowed.tx);
            currentToken();
            if (result.phase === "released") {
              setCapture(undefined);
              renew();
              throw new LiveStorageCheckFailed();
            }
            if (result.phase !== "ready") throw new CheckoutUnavailable();
          } catch {
            throw new LiveStorageCheckFailed();
          }
          return ports.goLive(id);
        },
      }} />;
  }

  /** Not while the host has to sign in, or while the next price has to wait. */
  const canPayHere = () => hasWallet() && !signedOut() && !expiring() && !heldUntil();
  const notices = () => [releaseNotice(), otherPurchaseNotice() ? words.otherPurchaseNotice : "", heldNotice(), clockOff() ? words.clockWrong : "", captureNotice()].filter(Boolean);
  // A released order stays known until the server has been asked again.
  const unread = () => !busy() && (!loaded() || !!reservation());
  const signInBeforePay = () => !busy() && loaded() && !reservation() && expiring();
  const askSignIn = () => signedOut() || signInBeforePay();
  return <Show when={capture()} keyed fallback={<Show when={paying()} keyed fallback={
    <Switch fallback={
      <LiveTitle busy={busy()} error={problem()} next="toPayment" notices={notices()} onClose={props.onClose}
        onContinue={() => void perform(create)} onTitle={text => { setTitle(text); props.typedTitle?.keep(text); }} phone={phone()} title={title()}
        waiting={!loaded() || !!reservation()} />
    }>
      <Match when={unread() || signInBeforePay() || (signedOut() && !invitation())}>
        <LiveEnding title={askSignIn() ? "Sign in again" : "Couldn’t open Live"}
          line={[releaseNotice(), signInBeforePay() ? "Your sign-in ends soon. Sign in again before going live."
            : signedOut() ? "Then your live can be checked." : problem()].filter(Boolean).join(" ")}
          action={askSignIn() && props.signIn ? "Sign in" : "Try again"}
          onAction={() => askSignIn() && props.signIn ? props.signIn() : void perform(recover)}
          onClose={props.onClose} phase="unread" phone={phone()} />
      </Match>
      <Match when={invitation()}>
        {invite => <PayFrame locale={locale} onClose={props.onClose}
          screen={{ title: words.whoPays, detail: words.invite, rows: [[words.stream, title().trim()]],
            button: signedOut() && props.signIn ? { label: words.signIn, press: props.signIn } : undefined }}
          extra={<>
            <Show when={heldNotice()}><p class="text-center text-muted-foreground">{heldNotice()}</p></Show>
            <Show when={clockOff()}><p {...wordsAttrs(words.clockWrong)} class="text-center text-muted-foreground">{words.clockWrong}</p></Show>
            <Show when={captureNotice()}><p class="text-center text-muted-foreground">{captureNotice()}</p></Show>
            <Show when={canPayHere()}>
              <Show when={!clockOff()} fallback={<Button class="w-full" size="lg" disabled>{words.pay}</Button>}>
                <PayHere route="live-invite" blocked={blockPayment} handle={invite()} label={words.pay} />
              </Show>
            </Show>
            <CopyLink route="live-invite" blocked={blockPayment} handle={invite()} variant={canPayHere() ? "secondary" : undefined}
              words={{ copy: words.copyLink, copied: words.copied, field: words.inviteLink }} />
            <Button class="w-full" size="lg" variant="ghost" onClick={() => setInvitation(undefined)}>{words.changeTitle}</Button>
          </>} />}
      </Match>
    </Switch>
  }>
    {handle => {
      const { setup } = untrack(reservation)!;
      return <LiveOrder handle={handle} community={setup.communityId} client={client}
        payer={props.host.mossAddress} current={currentToken} leave={props.onClose} signIn={props.signIn}
        share={{ title: setup.title, warning: captureNotice(), expiring, blockPayment }}
        released={renew}
        ready={tx => setCapture({setup, handle, tx})} />;
    }}
  </Show>}>{camera}</Show>;
}
