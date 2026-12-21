import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import type { ActiveLiveHost, LiveSetupView } from "../../../../packages/community/live.ts";
import { Button, Input } from "../design-system.ts";
import { LiveBroadcastFlow, LiveStorageCheckFailed } from "../media/live-broadcast.tsx";
import { TransactionLink } from "../media/live-storage-payment.tsx";
import { browserLivePorts } from "../media/live-host-ports.ts";
import { CheckoutUnavailable, liveCheckout, reserveWaitEnded, stillSettling, whileSettling } from "./live-checkout.ts";
import { LiveOrder, ShareLink } from "./live-payment-status.tsx";

interface HostProps {
  csrf: () => string;
  host: { mossAddress: string; livePaid?: true };
  onClose: () => void;
}

export function LiveBroadcastMount(props: HostProps) {
  if (props.host.livePaid === true) return <PaidLiveHost {...props} />;
  return <LiveBroadcastFlow onClose={props.onClose} ports={browserLivePorts(props.csrf)} />;
}

type Reservation = { setup: LiveSetupView; handle?: string };
type Capture = { setup: LiveSetupView; handle: string; tx: string } | { active: ActiveLiveHost };

function PaidLiveHost(props: HostProps) {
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
  const [waiting, setWaiting] = createSignal("");
  const [releaseNotice, setReleaseNotice] = createSignal("");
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
      if (!lifetime.signal.aborted) setProblem(stillSettling(error) ? reserveWaitEnded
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
  function renew() {
    setReleaseNotice("Your earlier storage no longer covers a full replay, so it was set aside. The payment stays on record.");
    void perform(() => recover());
  }

  // A host may reserve on one device and broadcast on another. This check
  // never asks for camera access and must not block an existing reservation.
  const [captureNotice, setCaptureNotice] = createSignal("");
  void ports.checkCapture?.().catch(failure => {
    if (lifetime.signal.aborted) return;
    setCaptureNotice(failure instanceof Error && failure.message === "live_capture_capability_unavailable"
      ? "This browser may not stream video. Check the device you’ll stream from before paying."
      : "Couldn’t check this browser. Check your streaming device before paying.");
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
            if (result.phase !== "ready") throw new CheckoutUnavailable();
            currentToken();
          } catch {
            throw new LiveStorageCheckFailed();
          }
          return ports.goLive(id);
        },
      }} />;
  }

  return <Show when={capture()} keyed fallback={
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
              <p>Pay for storage or invite a sponsor.</p>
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
              <p>Share with one sponsor. Once they reserve, send the payment link.</p>
              <Button disabled={busy()} onClick={() => void perform(() => recover())}>Check reservation</Button>
              <Button disabled={busy()} variant="outline" onClick={() => void perform(async () => {
                await whileSettling(() => client.reserve(invite), lifetime.signal, setWaiting);
                await recover();
              })}>Reserve for myself</Button>
            </>}
          </Show>
        }>
          {row => <>
            <h2 class="break-words font-semibold">{row.setup.title}</h2>
            <Show when={row.handle} keyed fallback={
              <Button disabled={busy()} onClick={() => void perform(() => issue(row.setup))}>Show payment link</Button>
            }>
              {handle => <>
                <ShareLink label="Payment link" route="live-payment" handle={handle} />
                <LiveOrder handle={handle} community={row.setup.communityId} client={client}
                  payer={props.host.mossAddress} current={currentToken}
                  released={renew}
                  ready={tx => setCapture({setup: row.setup, handle, tx})} />
              </>}
            </Show>
          </>}
        </Show>
      </Show>
      <Show when={waiting()}><p role="status">{waiting()} Nothing is reserved yet.</p></Show>
      <Show when={releaseNotice()}><p role="status">{releaseNotice()}</p></Show>
      <Show when={problem()}><p role="alert">{problem()}</p></Show>
    </section>
  }>{camera}</Show>;
}
