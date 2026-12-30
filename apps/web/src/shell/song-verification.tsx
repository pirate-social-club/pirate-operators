import { createSignal, onCleanup, Show, type Accessor } from "solid-js";
import { deviceRunsVerifierApp, verifierAppStore, type VerifierAppStore } from "../lib/verifier-device.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import { memberFetch } from "../live/member-service.ts";
import type { VerifyDevice, VerifyState } from "../verification/verify-sheet.tsx";
import type { ShellIntegrations } from "./interfaces.ts";
import { commentWait, DiscussionSessionExpired, discussionTransport } from "./song-discussion-client.ts";

type Sheet = typeof import("../verification/verify-sheet.tsx").VerifySheet;
type Verify = NonNullable<ShellIntegrations["verifySongEngagement"]>;
type ScanStep = "scan" | "waiting" | "notOpened" | "expired" | "unchecked";

export interface SongVerificationFixture {
  device?: VerifyDevice;
  transport: typeof fetch;
  simulateOpenApp?: (url: string) => void;
}

const askEvery = 1500, askAtMost = 12_000;
/** Longer than the server gives the provider and its verifier together. */
const answerLimit = 35_000;
/** The server gives a scan fifteen minutes; show the expired sheet before the attempt deadline. */
const scanLimit = 900_000;
/** An app that opens covers the page well before this, as for a prize. */
const appOpenLimit = 2500;

async function renderQr(url: string) {
  const { default: QRCode } = await import("qrcode");
  return QRCode.toDataURL(url, { width: 672, margin: 2 });
}

// Accept only the native URI emitted by the song provider. Keep it in this
// sheet, render codes locally and never use a launch as proof of membership.
async function memberScan(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 512) throw new Error("Invalid verification link");
  const params = new URL(raw).searchParams;
  const sessionId = params.get("sessionId") ?? "", key = params.get("key") ?? "";
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(sessionId) || !/^[A-Za-z0-9+/]{43}=$/.test(key) ||
      raw !== "veros://verify?" + new URLSearchParams({ sessionId, key, action: "verify" }))
    throw new Error("Invalid verification link");
  const device: VerifyDevice = !deviceRunsVerifierApp() ? "desktop" : verifierAppStore() === "google" ? "android" : "iphone";
  const qrSrc = device === "desktop" ? await renderQr(raw) : undefined;
  return { device, qrSrc, url: raw };
}

export function createSongVerification(source: "member" | SongVerificationFixture) {
  const fixture = source === "member" ? undefined : source;
  type Scan = Awaited<ReturnType<typeof import("./song-scan.ts").songScan>>;
  const [waiting, setWaiting] = createSignal<undefined | {
    VerifySheet: Sheet;
    scan: Accessor<Scan | undefined>;
    qrSrc: Accessor<string | undefined>;
    step: Accessor<ScanStep>;
    setStep: (next: ScanStep) => void;
    showingCode: Accessor<boolean>;
    showCode: () => void;
    hideCode: () => void;
    retry: () => void;
    cancel: () => void;
    dismiss: () => void;
    signal: AbortSignal;
    current: () => boolean;
  }>(undefined, { ownedWrite: true }); // Leaving the page during a scan closes it from a cleanup.
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());

  const verify: Verify = scope => new Promise<boolean>((resolve, reject) => {
    if (stop || !scope.current() || (source !== "member" && !source.transport)) return resolve(false);
    const controller = new AbortController();
    let round: AbortController | undefined;
    let poll: ReturnType<typeof setTimeout> | undefined;
    let roundTimer: ReturnType<typeof setTimeout> | undefined;
    let roundUntil = Infinity;
    // The question under way. A newer one takes its place, and its late answer counts for nothing.
    let asking: AbortController | undefined;
    let missed = 0;
    // The submitting tap owns the deadline, including lazy loading and readback.
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelUntil = Infinity;
    const [scan, setScan] = createSignal<Scan | undefined>(undefined, { ownedWrite: true });
    const [qrSrc, setQrSrc] = createSignal<string | undefined>(undefined, { ownedWrite: true });
    const [step, setStep] = createSignal<ScanStep>("waiting", { ownedWrite: true });
    const [showingCode, setShowingCode] = createSignal(false, { ownedWrite: true });

    const stopRound = () => {
      clearTimeout(poll);
      clearTimeout(roundTimer);
      roundTimer = undefined;
      roundUntil = Infinity;
      asking?.abort();
      asking = undefined;
      round?.abort();
      round = undefined;
    };
    const finish = () => {
      clearTimeout(cancelTimer);
      stopRound();
      scope.signal.removeEventListener("abort", abandon);
      controller.abort();
      stop = undefined;
      setWaiting(undefined);
    };
    const abandon = () => {
      if (stop !== abandon) return;
      finish();
      resolve(false);
    };
    const fail = (error: unknown) => {
      if (stop !== abandon) return;
      finish();
      reject(error);
    };
    stop = abandon;
    scope.signal.addEventListener("abort", abandon, { once: true });
    if (source === "member") window.addEventListener("pirate-address-lost", abandon, { signal: controller.signal });

    const request = (verification: "open" | "poll" | "cancel", signal: AbortSignal) =>
      memberFetch(`/api/posts/${scope.postId}/engagement`, {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
        headers: { "content-type": "application/json", "x-csrf-token": scope.csrf },
        body: JSON.stringify({ ...scope.command, verification }),
      }, discussionTransport({
        signal, current: () => scope.current() && Date.now() < cancelUntil,
      }, fixture?.transport));
    const cancel = () => {
      if (stop !== abandon || controller.signal.aborted) return;
      controller.abort();
      stopRound();
      setWaiting(undefined);
      // Ignore the outstanding poll even if the transport ignores abort.
      // The cancel response can still tell us that the session ended.
      cancelUntil = Date.now() + 5000;
      cancelTimer = setTimeout(abandon, 5000);
      void request("cancel", scope.signal).then(response => {
        if (response.status === 401) fail(new DiscussionSessionExpired());
        else abandon();
      }, abandon);
    };
    const dismiss = () => {
      if (step() === "expired" || step() === "unchecked") abandon();
      else cancel();
    };
    const complete = () => { finish(); resolve(true); };
    const showCode = () => {
      setShowingCode(true);
      const currentScan = scan();
      if (!currentScan || qrSrc()) return;
      const targetUrl = currentScan.url;
      void renderQr(targetUrl).then(src => {
        if (!controller.signal.aborted && scan()?.url === targetUrl) setQrSrc(src);
      }, () => {});
    };
    // A question that got no answer says nothing about the scan, so it is asked again
    // until the server ends the scan or the member does.
    const ask = async (currentRound: AbortController) => {
      clearTimeout(poll);
      asking?.abort();
      const question = asking = new AbortController();
      const limit = setTimeout(() => question.abort(), answerLimit);
      let status = 0, body: { state?: unknown; error?: unknown } | undefined;
      try {
        const response = await request("poll", question.signal);
        status = response.status;
        body = await response.json();
      } catch { /* lost, or cut off part-way */ }
      clearTimeout(limit);
      if (asking !== question || currentRound.signal.aborted || controller.signal.aborted || !scope.current()) return;
      if (status === 401) return fail(new DiscussionSessionExpired());
      if (status === 200 && body?.state === "complete") return complete();
      const pending = status === 200 && body?.state === "pending";
      const unanswered = !body || status >= 500 || [408, 425, 429].includes(status) ||
        (status === 409 && body.error === "verification_pending");
      if (!pending && !unanswered) {
        const over = body?.error === "verification_changed", refused = body?.error === "verification_refused";
        if (over || refused) {
          stopRound();
          setShowingCode(false);
          setStep(refused ? "unchecked" : "expired");
          scope.onEnded?.();
          return;
        }
        return fail(new Error("Verification unavailable"));
      }
      missed = pending ? 0 : missed + 1;
      poll = setTimeout(() => void ask(currentRound), Math.min(askEvery * 2 ** missed, askAtMost));
    };
    const open = async () => {
      stopRound();
      const currentRound = round = new AbortController();
      missed = 0;
      const response = await request("open", currentRound.signal);
      if (currentRound.signal.aborted || controller.signal.aborted || !scope.current()) return;
      if (response.status === 401) throw new DiscussionSessionExpired();
      if (response.status !== 200)
        throw await commentWait(response) ?? new Error("Verification unavailable");
      const result = await response.json();
      if (currentRound.signal.aborted || controller.signal.aborted || !scope.current()) return;
      // An active membership completes at open, without showing a scan or polling.
      if (result.state === "complete") return complete();
      if (result.state !== "pending") throw new Error("Invalid verification response");
      const [{ VerifySheet }, presentation] = await Promise.all([
        import("../verification/verify-sheet.tsx"),
        fixture?.simulateOpenApp && import("./song-scan.ts"),
      ]);
      if (currentRound.signal.aborted || controller.signal.aborted || !scope.current()) return;
      const nextScan = source === "member" ? await memberScan(result.launchUrl)
        : await presentation?.songScan(result.launchUrl, source.device);
      if (currentRound.signal.aborted || controller.signal.aborted || !scope.current()) return;
      setScan(nextScan);
      setQrSrc(nextScan?.qrSrc);
      setShowingCode(false);
      setStep(nextScan ? "scan" : "waiting");
      if (!waiting()) {
        setWaiting({
          VerifySheet, scan, qrSrc, step, setStep, showingCode, showCode,
          hideCode: () => setShowingCode(false),
          retry, cancel, dismiss, signal: controller.signal, current: scope.current,
        });
      }
      // Keep the expired sheet open until the member tries again, closes it, or leaves the song.
      roundUntil = Date.now() + scanLimit;
      const expireRound = () => {
        if (currentRound.signal.aborted || controller.signal.aborted || !scope.current()) return;
        stopRound();
        setShowingCode(false);
        setStep("expired");
        scope.onEnded?.();
      };
      roundTimer = setTimeout(expireRound, scanLimit);
      // A phone that comes back from Very.org, or online again, asks at once.
      const again = () => {
        if (document.visibilityState === "hidden" || currentRound.signal.aborted) return;
        if (Date.now() >= roundUntil) {
          expireRound();
          return;
        }
        missed = 0;
        void ask(currentRound);
      };
      document.addEventListener("visibilitychange", again, { signal: currentRound.signal });
      window.addEventListener("pageshow", again, { signal: currentRound.signal });
      window.addEventListener("online", again, { signal: currentRound.signal });
      await ask(currentRound);
    };
    const retry = () => {
      if (controller.signal.aborted || !scope.current()) return;
      if (step() !== "expired" && step() !== "unchecked") return;
      scope.extend?.();
      setShowingCode(false);
      setStep("waiting");
      void open().catch((error: unknown) => { if (!controller.signal.aborted) fail(error); });
    };
    void open().catch((error: unknown) => { if (!controller.signal.aborted) fail(error); });
  });

  const Sheet = () => (
    <Show when={waiting()} keyed>
      {({ VerifySheet, scan, qrSrc, step, setStep, showingCode, showCode, hideCode, retry, cancel, dismiss, signal, current }) => {
        const [gettingApp, setGettingApp] = createSignal<VerifierAppStore | null>(null);
        const launch = source === "member" ? (url: string) => location.assign(url) : source.simulateOpenApp;
        // `asked`: for Very.org, and for no store since. `opening`: until the page stayed in view.
        let asked = false, opening = false, unopened: ReturnType<typeof setTimeout> | undefined;
        onCleanup(() => clearTimeout(unopened));
        const openApp = () => {
          const currentScan = scan();
          if (!currentScan || currentScan.device === "desktop" || !launch || opening || signal.aborted || !current()) return;
          opening = asked = true;
          setStep("waiting");
          unopened = setTimeout(() => {
            opening = false;
            if (step() === "waiting") setStep("notOpened");
          }, appOpenLimit);
          try { launch(currentScan.url); } catch { cancel(); }
        };
        const retryRound = () => {
          clearTimeout(unopened);
          asked = false;
          opening = false;
          retry();
        };
        // Also after a system question that took longer to answer.
        const covered = () => {
          if (document.visibilityState !== "hidden" || !asked) return;
          clearTimeout(unopened);
          opening = true;
          if (step() === "scan" || step() === "notOpened") setStep("waiting");
        };
        document.addEventListener("visibilitychange", covered, { signal });
        const getApp = (store: VerifierAppStore) => {
          asked = false;
          if (scan()?.device === "desktop") setGettingApp(store);
        };
        const sheetState = (): VerifyState => {
          const currentStep = step();
          if (currentStep === "expired" || currentStep === "unchecked") return { step: currentStep };
          return { step: currentStep, method: "palm" };
        };
        return (
          <VerifySheet device={scan()?.device ?? fixture?.device ?? "desktop"} qrSrc={qrSrc()}
            locale={liveStatusLocale()} state={sheetState()}
            gettingApp={gettingApp()} onGetApp={getApp}
            showingCode={showingCode()} onShowCode={scan() ? showCode : undefined}
            onClose={dismiss} onCancel={cancel}
            onBack={() => gettingApp() ? setGettingApp(null) : showingCode() ? hideCode() : dismiss()}
            onChoose={dismiss} onRetry={retryRound} onOpenApp={openApp} />
        );
      }}
    </Show>
  );
  return { verify, Sheet };
}
