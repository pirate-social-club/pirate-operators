import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import {
  Button,
  FormNote,
  IconCopy,
  IconCheck,
  IconMicrophone,
  IconX,
  Input,
  Type,
} from "../design-system.ts";
import type { LiveSetupView } from "../../../../packages/community/live.ts";

export interface LiveBroadcastPorts {
  readonly openPreview: () => Promise<MediaStream | null>;
  readonly createSetup: (input: { requestId: string; title: string }) => Promise<LiveSetupView>;
  readonly readSetup: (id: string) => Promise<LiveSetupView>;
  readonly goLive: (id: string) => Promise<LiveSetupView>;
  readonly copyAddress?: (address: string) => Promise<boolean>;
}

export interface LiveBroadcastFlowProps {
  readonly ports: LiveBroadcastPorts;
  readonly onClose: () => void;
  readonly onGoLive?: (setup: LiveSetupView) => void;
  /** Recovered setup for the same owner/browser session. */
  readonly initialSetup?: LiveSetupView;
}

function dateTime(ms: number) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}
function requestId() {
  return `live-${crypto.randomUUID()}`;
}

/** Production owner live setup surface. The camera preview remains open while
 * funding progresses; only a usable funded setup exposes the explicit Go live. */
export function LiveBroadcastFlow(props: LiveBroadcastFlowProps) {
  const [stream, setStream] = createSignal<MediaStream | null>(null);
  const [title, setTitle] = createSignal(props.initialSetup?.title ?? "");
  const [setup, setSetup] = createSignal<LiveSetupView | null>(props.initialSetup ?? null);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [micOn, setMicOn] = createSignal(true);
  let video: HTMLVideoElement | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  void (async () => {
    try {
      const opened = await props.ports.openPreview();
      if (disposed) {
        opened?.getTracks().forEach((track) => track.stop());
        return;
      }
      setStream(opened);
    } catch {
      if (!disposed) setError("Camera or microphone access is off.");
    }
  })();
  createEffect(stream, (current) => {
    if (video) video.srcObject = current;
  });
  createEffect(
    () => [stream(), micOn()] as const,
    ([current, microphone]) => {
      for (const track of current?.getAudioTracks() ?? []) track.enabled = microphone;
    },
  );
  createEffect(setup, (current) => {
    clearInterval(timer);
    if (!current || current.phase === "ready") return;
    timer = setInterval(() => {
      void props.ports.readSetup(current.id).then((next) => {
        if (!disposed) setSetup(next);
      }).catch(() => undefined);
    }, 1_000);
  });
  onCleanup(() => {
    disposed = true;
    clearInterval(timer);
    stream()?.getTracks().forEach((track) => track.stop());
  });

  const phase = () => setup()?.phase ?? "preview";
  const close = () => props.onClose();
  const continueToFunding = async () => {
    if (busy() || !title().trim()) return;
    setBusy(true);
    setError("");
    try {
      setSetup(await props.ports.createSetup({ requestId: requestId(), title: title().trim() }));
    } catch {
      setError("The live setup could not be started safely.");
    } finally {
      setBusy(false);
    }
  };
  const copyAddress = async () => {
    const current = setup();
    if (!current) return;
    const copiedValue = props.ports.copyAddress
      ? await props.ports.copyAddress(current.paymentAddress)
      : await navigator.clipboard.writeText(current.paymentAddress).then(() => true, () => false);
    setCopied(copiedValue);
    if (copiedValue) setTimeout(() => !disposed && setCopied(false), 2_000);
  };
  const goLive = async () => {
    const current = setup();
    if (!current || current.phase !== "ready" || busy()) return;
    setBusy(true);
    try {
      const confirmed = await props.ports.goLive(current.id);
      props.onGoLive?.(confirmed);
    } catch {
      setError("The live could not be started safely.");
    } finally {
      setBusy(false);
    }
  };

  const camera = (heightClass: string) => (
    <div class={`relative overflow-hidden rounded-xl bg-[#111417] ${heightClass}`}>
      <video autoplay class="h-full w-full object-cover" muted playsinline ref={video} />
      <Button
        aria-label={micOn() ? "Turn microphone off" : "Turn microphone on"}
        class="absolute right-3 top-3 size-10 rounded-full p-0"
        onClick={() => setMicOn(!micOn())}
        type="button"
        variant={micOn() ? "secondary" : "outline"}
      >
        <IconMicrophone class="size-5" />
      </Button>
    </div>
  );
  const titleField = () => (
    <label class="grid gap-2 text-sm font-medium text-foreground">
      <span>Title <span class="text-destructive">*</span></span>
      <Input
        aria-label="Live title"
        aria-required="true"
        maxlength={300}
        onInput={(event) => setTitle(event.currentTarget.value)}
        placeholder="Give your live a title"
        value={title()}
      />
    </label>
  );
  const payment = (current: LiveSetupView) => (
    <section aria-label="Pay for live" class="grid gap-5">
      <div class="text-center">
        <Type as="h3" variant="h2">{current.amountDisplay}</Type>
        <Type as="p" variant="caption">Gnosis</Type>
      </div>
      <div class="grid gap-2">
        <Type as="div" variant="body-strong">Send to</Type>
        <code class="break-all rounded-lg border border-border-soft bg-muted p-3 text-sm leading-6 text-foreground">
          {current.paymentAddress}
        </code>
        <Button onClick={() => void copyAddress()} type="button" variant="secondary">
          <Show when={copied()} fallback={<IconCopy class="size-4" />}>
            <IconCheck class="size-4" />
          </Show>
          {copied() ? "Copied" : "Copy address"}
        </Button>
      </div>
      <div aria-live="polite" class="grid justify-items-center gap-2 py-4 text-center">
        <span class="size-6 animate-spin rounded-full border-2 border-border border-t-foreground" aria-hidden="true" />
        <Show when={current.phase === "waiting"}>
          <Type as="p" variant="body-strong">Waiting for payment</Type>
        </Show>
        <Show when={current.phase === "confirming"}>
          <Type as="p" variant="body-strong">Confirming payment</Type>
          <Type as="p" variant="caption">{current.confirmations} of {current.requiredConfirmations} confirmations</Type>
        </Show>
        <Show when={current.phase === "preparing"}>
          <Type as="p" variant="body-strong">Preparing your live</Type>
          <Type as="p" variant="caption">Payment confirmed</Type>
        </Show>
      </div>
    </section>
  );

  return (
    <section
      aria-label={phase() === "ready" ? "Ready to go live" : "Live"}
      class="mx-auto grid w-full max-w-xl gap-5 rounded-2xl border border-border-soft bg-card p-5 shadow-lg md:p-6"
      data-live-broadcast
      data-live-phase={phase()}
    >
      <header class="flex items-center gap-3">
        <Button aria-label="Close live setup" class="size-9 p-0" onClick={close} type="button" variant="ghost">
          <IconX class="size-5" />
        </Button>
        <Type as="h2" variant="h2">{phase() === "ready" ? "Ready to go live" : "Live"}</Type>
      </header>
      <Show when={error()}>{(message) => <FormNote tone="warning">{message()}</FormNote>}</Show>
      <Show
        when={setup()}
        fallback={
          <>
            {camera("aspect-video")}
            {titleField()}
            <div class="flex justify-end border-t border-border-soft pt-4">
              <Button disabled={busy() || !title().trim()} loading={busy()} onClick={() => void continueToFunding()} type="button">
                Continue
              </Button>
            </div>
          </>
        }
      >
        {(current) => (
          <Show
            when={current().phase === "ready"}
            fallback={payment(current())}
          >
            <div class="grid gap-5">
              {camera("aspect-video")}
              {titleField()}
              <div class="grid gap-3 rounded-xl border border-border-soft bg-muted p-4">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <Type as="div" variant="body-strong">Storage ready</Type>
                  <Type as="div" variant="caption">
                    Funded until {current().fundedUntilMs ? dateTime(current().fundedUntilMs!) : "storage preparation"}
                  </Type>
                </div>
                <Type as="p" variant="caption">
                  This is public media. Viewers can capture and keep what they watch. The replay is offered for about 72 hours after you end; ending stops publication, not copies already made.
                </Type>
              </div>
              <div class="flex justify-end border-t border-border-soft pt-4">
                <Button disabled={busy()} loading={busy()} onClick={() => void goLive()} type="button">
                  Go live
                </Button>
              </div>
            </div>
          </Show>
        )}
      </Show>
    </section>
  );
}
