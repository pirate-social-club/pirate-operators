import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { ActiveLiveHost, LiveSetupView } from "../../../../packages/community/live.ts";
import { Button, Input } from "../design-system.ts";
import { LiveBroadcastFlow, LiveStorageCheckFailed } from "../media/live-broadcast.tsx";
import { TransactionLink } from "../media/live-storage-payment.tsx";
import { browserLivePorts } from "../media/live-host-ports.ts";
import { CheckoutUnavailable, diskFull, diskUnknown, liveCheckout, liveHeld, networkUnconfirmed, networkWait } from "./live-checkout.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import { livePayerCatalog } from "./live-payer-locale.ts";
import { LiveOrder, ShareLink } from "./live-payment-status.tsx";

interface HostProps {
  csrf: () => string;
  host: { mossAddress: string; livePaid?: true };
  onClose: () => void;
}

export function LiveBroadcastMount(props: HostProps) {
  if (props.host.livePaid === true) return <PaidLiveHost {...props} />;
  return <UnpaidLiveHost {...props} />;
}

function UnpaidLiveHost(props: HostProps) {
  const lifetime = new AbortController();
  const [captureNotice, setCaptureNotice] = createSignal("");
  onCleanup(() => lifetime.abort());
  void checkBrowserStreamingSupport().then((supported) => {
    if (!lifetime.signal.aborted && !supported) {
      setCaptureNotice("This browser may not stream video. Try another browser.");
    }
  });
  return (
    <LiveBroadcastFlow
      onClose={props.onClose}
      ports={browserLivePorts(props.csrf)}
      setupNotice={captureNotice()}
    />
  );
}

type Reservation = { setup: LiveSetupView; handle?: string };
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
  // The host's account is no Gnosis wallet, so whoever pays uses the link.
  const locale = liveStatusLocale(), words = liveStatusLocaleAttrs(locale), payerWords = livePayerCatalog(locale);
  const lifetime = new AbortController();
  const csrf = props.csrf();
  const currentToken = () => {
    if (lifetime.signal.aborted || csrf !== props.csrf()) throw new CheckoutUnavailable();
    return csrf;
  };
  const client = liveCheckout(currentToken, lifetime.signal);
  const ports = browserLivePorts(currentToken);
  const [title, setTitle] = createSignal("");
  const [busy, setBusy] = createSignal(true);
  const [problem, setProblem] = createSignal("");
  const [releaseNotice, setReleaseNotice] = createSignal("");
  const [released, setReleased] = createSignal<string>();
  const [loaded, setLoaded] = createSignal(false);
  const [invitation, setInvitation] = createSignal<string>();
  const [reservation, setReservation] = createSignal<Reservation>();
  const [capture, setCapture] = createSignal<Capture>();
  let creation: { title: string; requestId: string } | undefined;
  onCleanup(() => lifetime.abort());

  async function perform(action: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setProblem("");
    await run(action);
  }
  async function run(action: () => Promise<void>) {
    try { await action(); }
    catch (error) {
      if (!lifetime.signal.aborted) setProblem(networkUnconfirmed(error) ? networkWait
        : diskFull(error) ? "The server has no room for a live. Nothing was reserved. Make room, then try again."
        : liveHeld(error) ? "Live is on hold. Nothing was reserved. The owner can start it again in Settings."
        : diskUnknown(error) ? "Couldn’t check the server for room right now. Nothing was reserved. Try again in a moment."
        : "Couldn’t check live storage. Try again before starting.");
    } finally {
      if (!lifetime.signal.aborted) setBusy(false);
    }
  }
  async function recover(initial = false) {
    if (!ports.active) throw new CheckoutUnavailable();
    const active = await ports.active();
    currentToken();
    if (active) {
      setCapture({active});
      return;
    }
    const setup = await client.reserved();
    if (setup) {
      let handle: string | undefined;
      try { handle = await client.paymentLink(setup, false); }
      catch (e) {
        // A reservation can exist before its host issues the public link.
        if (!(e instanceof CheckoutUnavailable) || e.status !== 404) throw e;
      }
      currentToken();
      setReservation({setup, handle});
    } else if (reservation()) {
      // The server released the order on screen. Reusing its request would
      // return the same setup, so the next invitation needs a new one.
      creation = undefined;
      setInvitation(undefined);
      setReservation(undefined);
    } else if (!initial) {
      setProblem("No reservation yet. Ask the payer to use the invitation, then check again.");
    }
    setLoaded(true);
  }
  onSettled(() => { void run(() => recover(true)); });
  /** The order being paid has the whole screen. A released one gives it back. */
  const paying = createMemo(() => {
    const handle = reservation()?.handle;
    return handle !== undefined && handle !== released() ? handle : undefined;
  });
  function renew() {
    setReleased(reservation()?.handle);
    setReleaseNotice("Your storage no longer covers a replay. Your payment is still recorded.");
    void perform(() => recover());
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
  }
  async function issue(setup: LiveSetupView) {
    const handle = await client.paymentLink(setup, true);
    currentToken();
    setReservation({setup, handle});
  }
  function camera(allowed: Capture) {
    // A resume never reserves a new order. A new capture rechecks readiness
    // for this setup even if the preview has been open for several minutes.
    const setup = "setup" in allowed ? allowed.setup : undefined;
    return <LiveBroadcastFlow onClose={props.onClose} initialSetup={setup}
      purchaseLink={"setup" in allowed ? () => <TransactionLink label="Purchase" hash={allowed.tx} /> : undefined}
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

  return <Show when={capture()} keyed fallback={<Show when={paying()} keyed fallback={
    <section aria-label="Live setup" class="mx-auto grid w-full min-w-0 max-w-lg gap-3 px-4 py-4 sm:gap-5 sm:px-5 sm:py-8">
      <div class="flex items-center justify-between gap-3">
        <h1 class="text-xl font-semibold">Set up a live stream</h1>
        <Button variant="ghost" onClick={props.onClose}>Close</Button>
      </div>
      <Show when={loaded()} fallback={
        <Show when={busy()} fallback={<Button onClick={() => void perform(() => recover(true))}>Try again</Button>}>
          <p role="status">Checking for an existing stream…</p>
        </Show>
      }>
        <Show when={captureNotice()}><p role="status">{captureNotice()}</p></Show>
        <Show when={reservation()} keyed fallback={
          <Show when={invitation()} keyed fallback={
            <>
              <Show when={!problem() && !captureNotice() && !releaseNotice()}><p {...words}>{payerWords.beforeInvite}</p></Show>
              <label class="grid gap-2">Live title
                <Input maxlength={300} value={title()} disabled={busy()}
                  placeholder="Give your live a title" onInput={e => setTitle(e.currentTarget.value)} />
              </label>
              <Button disabled={busy() || !title().trim()} onClick={() => void perform(create)}>Create invitation</Button>
            </>
          }>
            {invite => <>
              <h2 class="break-words font-semibold">{title()}</h2>
              <ShareLink label="Invitation link" route="live-invite" handle={invite} />
              <p {...words}>{payerWords.invite}</p>
              <Button disabled={busy()} onClick={() => void perform(() => recover())}>Check reservation</Button>
            </>}
          </Show>
        }>
          {row => <>
            <h2 class="break-words font-semibold">{row.setup.title}</h2>
            <Show when={!row.handle} fallback={
              <Button disabled={busy()} onClick={() => void perform(() => recover())}>Try again</Button>
            }>
              <Button disabled={busy()} onClick={() => void perform(() => issue(row.setup))}>Show payment link</Button>
            </Show>
          </>}
        </Show>
      </Show>
      <Show when={releaseNotice()}><p role="status">{releaseNotice()}</p></Show>
      <Show when={problem()}><p role="alert">{problem()}</p></Show>
    </section>
  }>
    {handle => {
      const { setup } = untrack(reservation)!;
      return <LiveOrder handle={handle} community={setup.communityId} client={client}
        payer={props.host.mossAddress} current={currentToken} leave={props.onClose}
        share={{ title: setup.title, warning: captureNotice() }}
        released={renew}
        ready={tx => setCapture({setup, handle, tx})} />;
    }}
  </Show>}>{camera}</Show>;
}
