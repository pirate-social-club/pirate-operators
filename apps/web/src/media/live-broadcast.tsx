import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import {
  Button,
  FormNote,
  IconArrowsClockwise,
  IconCopy,
  IconCheck,
  IconMicrophone,
  IconPlus,
  IconX,
  Input,
  Type,
} from "../design-system.ts";
import { createPhoneLayout } from "./reference/src/features/shell/composing-surface.tsx";
import type { LiveSetupView } from "../../../../packages/community/live.ts";

export interface LivePreviewOptions {
  readonly facingMode?: "user" | "environment";
}
export interface LiveBroadcastPorts {
  readonly openPreview: (options?: LivePreviewOptions) => Promise<MediaStream | null>;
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

/** Production owner live setup surface. A phone uses the composer convention:
 * the camera is the flat full-screen surface and the controls float over it.
 * Desktop keeps the same funding journey inside the centered Paper dialog. */
export function LiveBroadcastFlow(props: LiveBroadcastFlowProps) {
  const phone = createPhoneLayout();
  const [stream, setStream] = createSignal<MediaStream | null>(null);
  const [facingMode, setFacingMode] = createSignal<"user" | "environment">("user");
  const [title, setTitle] = createSignal(props.initialSetup?.title ?? "");
  const [setup, setSetup] = createSignal<LiveSetupView | null>(props.initialSetup ?? null);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [flipping, setFlipping] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [micOn, setMicOn] = createSignal(true);
  let video: HTMLVideoElement | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  void (async () => {
    try {
      const opened = await props.ports.openPreview({ facingMode: facingMode() });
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
  const paying = () => setup() !== null && phase() !== "ready";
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
  const flipCamera = async () => {
    if (flipping()) return;
    setFlipping(true);
    setError("");
    const next = facingMode() === "user" ? "environment" : "user";
    try {
      stream()?.getTracks().forEach((track) => track.stop());
      setStream(null);
      const opened = await props.ports.openPreview({ facingMode: next });
      if (!opened) throw new Error("No camera stream");
      setStream(opened);
      setFacingMode(next);
    } catch {
      setError("The other camera could not be opened.");
    } finally {
      setFlipping(false);
    }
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

  const setVideoElement = (element: HTMLVideoElement) => {
    video = element;
    element.srcObject = stream();
  };
  const closeButton = (light = false) => (
    <Button
      aria-label="Close live setup"
      class={`size-10 rounded-full p-0 ${light ? "text-white hover:bg-white/10" : ""}`}
      onClick={close}
      type="button"
      variant="ghost"
    >
      <IconX class="size-5" />
    </Button>
  );
  const micButton = (light = false) => (
    <Button
      aria-label={micOn() ? "Turn microphone off" : "Turn microphone on"}
      class={`size-10 rounded-full p-0 ${light ? "text-white hover:bg-white/10" : ""}`}
      onClick={() => setMicOn(!micOn())}
      type="button"
      variant="ghost"
    >
      <IconMicrophone class="size-5" />
    </Button>
  );
  const flipButton = () => (
    <Button
      aria-label="Flip camera"
      class="size-10 rounded-full p-0 text-white hover:bg-white/10"
      disabled={flipping()}
      onClick={() => void flipCamera()}
      type="button"
      variant="ghost"
    >
      <IconArrowsClockwise class="size-5" />
    </Button>
  );
  const titleField = (light = false) => (
    <label class={`grid gap-2 text-sm font-medium ${light ? "text-white" : "text-foreground"}`}>
      <span>Title <span class="text-destructive">*</span></span>
      <Input
        aria-label="Live title"
        aria-required="true"
        class="h-12 rounded-xl border-border-soft bg-black/60 text-base"
        maxlength={300}
        onInput={(event) => setTitle(event.currentTarget.value)}
        placeholder="Give your live a title"
        value={title()}
      />
    </label>
  );
  const addCause = () => (
    <Button
      aria-label="Add a cause"
      class="h-12 w-full rounded-xl border-border-soft disabled:opacity-100"
      disabled
      leadingIcon={<IconPlus class="size-4" />}
      title="Cause support is not available in this local slice"
      type="button"
      variant="outline"
    >
      Add a cause
    </Button>
  );
  const storageReady = (current: LiveSetupView) => (
    <div class="grid gap-2 rounded-xl border border-border-soft bg-muted p-4">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <Type as="div" variant="body-strong">Storage ready</Type>
        <Type as="div" variant="caption">
          Funded until {current.fundedUntilMs ? dateTime(current.fundedUntilMs) : "storage preparation"}
        </Type>
      </div>
      <Type as="p" variant="caption">
        This is public media. Viewers can capture and keep what they watch. The replay is offered for about 72 hours after you end; ending stops publication, not copies already made.
      </Type>
    </div>
  );
  const paymentInstructions = (current: LiveSetupView, mobile: boolean) => (
    <section aria-label="Pay for live" class={`grid gap-6 ${mobile ? "px-6" : ""}`}>
      <div class={`${mobile ? "pt-44" : "pt-6"} text-center`}>
        <Type as="h3" class="text-4xl font-semibold tracking-tight" variant="h2">{current.amountDisplay}</Type>
        <Type as="p" class="mt-2" variant="caption">Gnosis</Type>
      </div>
      <div class="grid gap-3">
        <Type as="div" variant="body-strong">Send to</Type>
        <code class="break-all rounded-xl border border-border-soft bg-muted p-4 font-mono text-lg leading-7 text-foreground">
          {current.paymentAddress}
        </code>
        <Button class="h-12 w-full rounded-xl" onClick={() => void copyAddress()} type="button">
          <Show when={copied()} fallback={<IconCopy class="size-4" />}>
            <IconCheck class="size-4" />
          </Show>
          {copied() ? "Copied" : "Copy address"}
        </Button>
      </div>
      <div aria-live="polite" class="flex items-center justify-center gap-2 py-3 text-center">
        <span class="size-4 animate-spin rounded-full border-2 border-border border-t-foreground" aria-hidden="true" />
        <Type as="p" variant="caption">Waiting for payment</Type>
      </div>
    </section>
  );
  const paymentProgress = (current: LiveSetupView, mobile: boolean) => (
    <section
      aria-label="Payment"
      class={`flex items-center justify-center ${mobile ? "h-full px-2 pb-14 pt-22" : "min-h-64"}`}
    >
      <div aria-live="polite" class="grid justify-items-center gap-5 text-center">
        <span class="size-12 animate-spin rounded-full border-[3px] border-[#333333] border-t-[#dcdde0]" aria-hidden="true" />
        <div class="grid justify-items-center gap-3">
          <Type as="h3" class="text-2xl font-semibold tracking-tight" variant="h3">
            {current.phase === "confirming" ? "Confirming payment" : "Preparing your live"}
          </Type>
          <Type as="p" class="text-center text-base text-muted-foreground" variant="body">
            {current.phase === "confirming"
              ? `${current.confirmations} of ${current.requiredConfirmations} confirmations`
              : "Payment confirmed"}
          </Type>
        </div>
      </div>
    </section>
  );
  const payment = (current: LiveSetupView, mobile: boolean) =>
    current.phase === "waiting"
      ? paymentInstructions(current, mobile)
      : paymentProgress(current, mobile);
  const paymentTitle = () => phase() === "waiting" ? "Pay for live" : "Payment";
  const continueAction = (mobile: boolean) => (
    <Button
      class={mobile ? "h-12 w-full rounded-xl" : "min-w-28"}
      disabled={busy() || !title().trim()}
      loading={busy()}
      onClick={() => void continueToFunding()}
      type="button"
    >
      Continue
    </Button>
  );
  const goLiveAction = (mobile: boolean) => (
    <Button
      class={mobile ? "h-12 w-full rounded-xl" : "min-w-28"}
      disabled={busy()}
      loading={busy()}
      onClick={() => void goLive()}
      type="button"
    >
      Go live
    </Button>
  );

  const mobileSurface = () => (
    <section
      aria-label={paying() ? paymentTitle() : phase() === "ready" ? "Ready to go live" : "Live"}
      class="live-broadcast-surface relative h-dvh w-full overflow-hidden bg-black text-white"
      data-live-broadcast
      data-live-phase={phase()}
    >
      <Show when={!paying()}>
        <div class="absolute inset-0 bg-[#111417]" aria-hidden="true" />
        <video autoplay class="absolute inset-0 h-full w-full object-cover" muted playsinline ref={setVideoElement} />
        <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-black/20" aria-hidden="true" />
      </Show>
      <header class="absolute inset-x-0 top-0 z-20 grid grid-cols-[3rem_1fr_3rem] items-center px-2 pt-[calc(env(safe-area-inset-top)+1rem)]">
        <div class="justify-self-start self-start">{closeButton(true)}</div>
        <Show when={paying()}>
          <Type as="h2" class="text-center" variant="h3">{paymentTitle()}</Type>
        </Show>
        <div class="flex flex-col items-center gap-2 justify-self-end">
          <Show when={!paying()}>
            {flipButton()}
            {micButton(true)}
          </Show>
        </div>
      </header>
      <Show when={error()}>
        {(message) => (
          <div class="absolute inset-x-4 top-20 z-20">
            <FormNote tone="warning">{message()}</FormNote>
          </div>
        )}
      </Show>
      <Show
        when={setup() && paying() ? setup() : undefined}
        fallback={
          <div class="absolute inset-x-0 bottom-0 z-20 grid gap-3 px-4 pb-[calc(env(safe-area-inset-bottom)+2rem)]">
            {titleField(true)}
            <Show when={setup()?.phase === "ready" ? setup() : undefined}>
              {(current) => storageReady(current())}
            </Show>
            {addCause()}
            <Show
              when={setup()?.phase === "ready"}
              fallback={continueAction(true)}
            >
              {goLiveAction(true)}
            </Show>
          </div>
        }
      >
        {(current) => (
          <div class={`absolute inset-0 z-10 ${current().phase === "waiting" ? "overflow-y-auto pt-[calc(env(safe-area-inset-top)+5rem)]" : ""}`}>
            {payment(current(), true)}
          </div>
        )}
      </Show>
    </section>
  );

  const desktopCamera = () => (
    <div class="relative aspect-video overflow-hidden rounded-xl bg-[#111417]">
      <video autoplay class="h-full w-full object-cover" muted playsinline ref={setVideoElement} />
      <div class="absolute right-3 top-3">{micButton(true)}</div>
    </div>
  );
  const desktopSurface = () => (
    <section
      aria-label={phase() === "ready" ? "Ready to go live" : paying() ? paymentTitle() : "Live"}
      class="live-broadcast-surface mx-auto grid w-full max-w-[544px] gap-5 rounded-2xl border border-border-soft bg-card p-5 shadow-lg md:p-6"
      data-live-broadcast
      data-live-phase={phase()}
    >
      <header class={`items-center gap-3 ${paying() ? "grid grid-cols-[2.5rem_1fr_2.5rem]" : "flex"}`}>
        {closeButton()}
        <Type as="h2" class={paying() ? "text-center" : undefined} variant="h2">
          {paying() ? paymentTitle() : phase() === "ready" ? "Ready to go live" : "Live"}
        </Type>
      </header>
      <Show when={error()}>{(message) => <FormNote tone="warning">{message()}</FormNote>}</Show>
      <Show
        when={setup()}
        fallback={
          <>
            {desktopCamera()}
            {titleField()}
            {addCause()}
            <div class="flex justify-end border-t border-border-soft pt-4">
              {continueAction(false)}
            </div>
          </>
        }
      >
        {(current) => (
          <Show
            when={current().phase === "ready"}
            fallback={payment(current(), false)}
          >
            <div class="grid gap-5">
              {desktopCamera()}
              {titleField()}
              {storageReady(current())}
              {addCause()}
              <div class="flex justify-end border-t border-border-soft pt-4">
                {goLiveAction(false)}
              </div>
            </div>
          </Show>
        )}
      </Show>
    </section>
  );

  return (
    <Show when={phone()} fallback={desktopSurface()}>
      {mobileSurface()}
    </Show>
  );
}
