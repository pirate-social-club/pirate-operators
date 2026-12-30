import { createSignal, onCleanup, Show } from "solid-js";
import { deviceRunsVerifierApp, verifierAppStore, type VerifierAppStore } from "../lib/verifier-device.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import { memberFetch, namedChatLease, publicService } from "../live/member-service.ts";
import { recheckSessionOn401 } from "../live/session-recheck.ts";
import type { VerifyDevice, VerifyState } from "../verification/verify-sheet.tsx";
import type { ShellIntegrations } from "./interfaces.ts";
import { CommentWait, commentWait, DiscussionSessionExpired, discussionTransport, ScanEnded } from "./song-discussion-client.ts";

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
/** Own bound for re-syncing a rotated .eth session marker after a failed pageshow refresh. */
const recheckLimit = 10_000;
/** Matches the server's fifteen-minute scan lifetime so expiry shows Try again whatever wakes first. */
const scanLimit = 900_000;
/** An app that opens covers the page well before this, as for a prize. */
const appOpenLimit = 2500;

class OpenRefused extends Error {}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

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
  type Handlers = {
    cancel: () => void;
    dismiss: () => void;
    retry: () => void;
    showCode: () => void;
    hideCode: () => void;
    canOpen: () => boolean;
  };

  const [waiting, setWaiting] = createSignal<undefined | { VerifySheet: Sheet }>(undefined, { ownedWrite: true });
  const [scan, setScan] = createSignal<Scan | undefined>(undefined, { ownedWrite: true });
  const [qrSrc, setQrSrc] = createSignal<string | undefined>(undefined, { ownedWrite: true });
  const [step, setStep] = createSignal<ScanStep>("waiting", { ownedWrite: true });
  const [showingCode, setShowingCode] = createSignal(false, { ownedWrite: true });
  const [sheetGen, setSheetGen] = createSignal(0, { ownedWrite: true });

  const noop = () => {};
  let handlers: Handlers = { cancel: noop, dismiss: noop, retry: noop, showCode: noop, hideCode: noop, canOpen: () => false };
  // Decoupled lifetimes: activeScan owns one verify() promise; lingering owns a held expired/unchecked sheet.
  let activeScan: { abandon: () => void } | undefined;
  let lingering: { detach: () => void; close: () => void } | undefined;
  let retryToken = 0;

  const detachLingering = () => {
    const current = lingering;
    lingering = undefined;
    current?.detach();
  };
  const closeSheet = () => {
    detachLingering();
    handlers = { cancel: noop, dismiss: noop, retry: noop, showCode: noop, hideCode: noop, canOpen: () => false };
    setWaiting(undefined);
    setScan(undefined);
    setQrSrc(undefined);
    setShowingCode(false);
  };
  onCleanup(() => {
    activeScan?.abandon();
    closeSheet();
  });

  const verify: Verify = scope => new Promise<boolean>((resolve, reject) => {
    if (activeScan || !scope.current() || (source !== "member" && !source.transport)) return resolve(false);
    // Detach any old lingering sheet listeners before starting the new scan so they can never close it.
    detachLingering();
    const hadSheet = !!waiting();
    retryToken++;

    const controller = new AbortController();
    let poll: ReturnType<typeof setTimeout> | undefined;
    let roundTimer: ReturnType<typeof setTimeout> | undefined;
    let roundUntil = Infinity;
    // The question under way. A newer one takes its place, and its late answer counts for nothing.
    let asking: AbortController | undefined;
    let missed = 0;
    // The submitting tap owns the deadline, including lazy loading and readback.
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelUntil = Infinity;
    let openedOnServer = false;
    let settled = false;

    const cleanupActive = () => {
      clearTimeout(cancelTimer);
      clearTimeout(poll);
      clearTimeout(roundTimer);
      roundTimer = undefined;
      roundUntil = Infinity;
      asking?.abort();
      asking = undefined;
      scope.signal.removeEventListener("abort", onScopeAbort);
      controller.abort();
      if (activeScan === token) activeScan = undefined;
    };
    const abandon = () => {
      if (settled) return;
      settled = true;
      cleanupActive();
      closeSheet();
      resolve(false);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanupActive();
      closeSheet();
      reject(error);
    };
    const complete = () => {
      if (settled) return;
      settled = true;
      cleanupActive();
      closeSheet();
      resolve(true);
    };
    const token = { abandon };
    activeScan = token;

    const holdSheet = (nextStep: "expired" | "unchecked", refused: boolean, fromDeadlineAbort = false) => {
      if (settled) return;
      if (!waiting() || scope.pageSignal?.aborted) {
        if (fromDeadlineAbort) abandon();
        else fail(new ScanEnded(refused));
        return;
      }
      settled = true;
      cleanupActive();
      const sheetStop = new AbortController();
      let prepStop: AbortController | undefined;
      const close = () => {
        if (lingering?.close !== close) return;
        prepStop?.abort();
        prepStop = undefined;
        closeSheet();
      };
      const detach = () => {
        // Handing off to the new verify(): detach lingering listeners without aborting the retry attempt.
        prepStop = undefined;
        sheetStop.abort();
      };
      lingering = { detach, close };
      scope.pageSignal?.addEventListener("abort", close, { once: true, signal: sheetStop.signal });
      if (source === "member") window.addEventListener("pirate-address-lost", close, { once: true, signal: sheetStop.signal });

      setShowingCode(false);
      setStep(nextStep);
      setSheetGen(value => value + 1);
      const dismissLingering = () => {
        close();
        scope.onDismiss?.();
      };
      const retryLingering = () => {
        if (lingering?.close !== close || activeScan || prepStop) return;
        const attemptToken = ++retryToken;
        const stop = prepStop = new AbortController();
        setShowingCode(false);
        setStep("waiting");
        setSheetGen(value => value + 1);
        const cancelPrep = () => {
          stop.abort();
          if (lingering?.close === close) close();
        };
        // Cancel during retry preparation aborts the retry attempt through endScan, never calling onDismiss().
        handlers = {
          cancel: cancelPrep,
          dismiss: cancelPrep,
          retry: noop,
          showCode: noop,
          hideCode: noop,
          canOpen: () => false,
        };
        if (scope.retry) {
          void scope.retry(stop.signal).finally(() => {
            if (prepStop === stop) prepStop = undefined;
            if (retryToken === attemptToken && !activeScan && lingering?.close === close) close();
          });
        } else {
          // Standalone fixture mode without createSongDiscussion: start a fresh round in this sheet.
          void verify(scope).catch(() => {});
        }
      };
      handlers = {
        cancel: dismissLingering,
        dismiss: dismissLingering,
        retry: retryLingering,
        showCode: noop,
        hideCode: () => setShowingCode(false),
        canOpen: () => false,
      };
      if (fromDeadlineAbort) resolve(false);
      else reject(new ScanEnded(refused));
    };

    const onScopeAbort = () => {
      if (scope.signal.reason === "deadline" && waiting() && !scope.pageSignal?.aborted) {
        holdSheet("expired", false, true);
        return;
      }
      abandon();
    };
    scope.signal.addEventListener("abort", onScopeAbort, { once: true });
    if (source === "member") window.addEventListener("pirate-address-lost", abandon, { signal: controller.signal });

    const ensureMarker = async (signal: AbortSignal) => {
      if (source !== "member" || !publicService || !globalThis.window?.pirateAddressGuard) return true;
      if (namedChatLease(scope.csrf)) return true;
      await new Promise<void>(resolveCheck => {
        if (signal.aborted) return resolveCheck();
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolveCheck();
        };
        const timer = setTimeout(done, recheckLimit);
        signal.addEventListener("abort", done, { once: true });
        void recheckSessionOn401().finally(done);
      });
      return !signal.aborted && !!namedChatLease(scope.csrf);
    };
    const request = (verification: "open" | "poll" | "cancel", signal: AbortSignal) =>
      memberFetch(`/api/posts/${scope.postId}/engagement`, {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
        headers: { "content-type": "application/json", "x-csrf-token": scope.csrf },
        body: JSON.stringify({ ...scope.command, verification }),
      }, discussionTransport({
        signal, current: () => scope.current() && Date.now() < cancelUntil,
      }, fixture?.transport));

    const cancel = () => {
      if (settled || controller.signal.aborted) return;
      if (!openedOnServer) {
        abandon();
        return;
      }
      controller.abort();
      clearTimeout(poll);
      clearTimeout(roundTimer);
      asking?.abort();
      closeSheet();
      // Ignore the outstanding poll even if the transport ignores abort.
      // The cancel response can still tell us that the session ended.
      cancelUntil = Date.now() + 5000;
      const cancelStop = new AbortController();
      const onAbort = () => cancelStop.abort();
      scope.signal.addEventListener("abort", onAbort, { once: true });
      cancelTimer = setTimeout(() => { cancelStop.abort(); abandon(); }, 5000);
      void ensureMarker(cancelStop.signal).then(synced => {
        if (!synced) return abandon();
        return request("cancel", cancelStop.signal).then(response => {
          if (response.status === 401) fail(new DiscussionSessionExpired());
          else abandon();
        });
      }, abandon).finally(() => scope.signal.removeEventListener("abort", onAbort));
    };

    const showCode = () => {
      const currentScan = scan();
      if (!currentScan || currentScan.device === "desktop" || controller.signal.aborted || !scope.current()) return;
      setShowingCode(true);
      if (qrSrc()) return;
      void renderQr(currentScan.url).then(src => {
        if (!controller.signal.aborted && scan() === currentScan) setQrSrc(src);
      }, () => {
        if (!controller.signal.aborted && scan() === currentScan) setShowingCode(false);
      });
    };

    handlers = {
      cancel,
      dismiss: cancel,
      retry: noop,
      showCode,
      hideCode: () => setShowingCode(false),
      canOpen: () => !settled && !controller.signal.aborted && scope.current(),
    };

    // A question that got no answer says nothing about the scan, so it is asked again
    // until the server ends the scan, the deadline passes, or the member cancels.
    const ask = async () => {
      clearTimeout(poll);
      asking?.abort();
      const question = asking = new AbortController();
      const limit = setTimeout(() => question.abort(), answerLimit);
      let status = 0, body: { state?: unknown; error?: unknown } | undefined;
      try {
        if (await ensureMarker(question.signal)) {
          const response = await request("poll", question.signal);
          status = response.status;
          body = await response.json();
        }
      } catch { /* lost, or cut off part-way */ }
      clearTimeout(limit);
      if (asking !== question || controller.signal.aborted || !scope.current()) return;
      if (status === 401) return fail(new DiscussionSessionExpired());
      if (status === 200 && body?.state === "complete") return complete();
      const pending = status === 200 && body?.state === "complete" ? false : status === 200 && body?.state === "pending";
      const permanent = status >= 400 && status < 500 && ![408, 425, 429].includes(status) &&
        !(status === 409 && body?.error === "verification_pending");
      const unanswered = !permanent && (!body || status >= 500 || [408, 425, 429].includes(status) ||
        (status === 409 && body?.error === "verification_pending"));
      if (!pending && !unanswered) {
        if (body?.error === "verification_changed") return holdSheet("expired", false);
        if (body?.error === "verification_refused") return holdSheet("unchecked", true);
        return fail(new Error("Verification unavailable"));
      }
      missed = pending ? 0 : missed + 1;
      poll = setTimeout(() => void ask(), Math.min(askEvery * 2 ** missed, askAtMost));
    };

    const open = async () => {
      let openSettled = false;
      const sheetPromise = waiting()
        ? Promise.resolve(waiting()!)
        : import("../verification/verify-sheet.tsx").then(({ VerifySheet }) => ({ VerifySheet }));
      if (!waiting()) {
        void sheetPromise.then(loaded => {
          if (!openSettled && !controller.signal.aborted && scope.current() && !waiting()) {
            setScan(undefined);
            setQrSrc(undefined);
            setShowingCode(false);
            setStep("waiting");
            setSheetGen(value => value + 1);
            setWaiting(loaded);
          }
        }, () => {});
      }
      const openStop = new AbortController();
      const abortOpen = () => openStop.abort();
      controller.signal.addEventListener("abort", abortOpen, { once: true });
      const openTimer = setTimeout(() => openStop.abort("timeout"), answerLimit);
      let result: { state?: unknown; launchUrl?: unknown };
      try {
        if (!await ensureMarker(openStop.signal)) {
          if (controller.signal.aborted || !scope.current()) return;
          throw new Error("Verification unavailable");
        }
        const response = await raceSignal(request("open", openStop.signal), openStop.signal);
        if (controller.signal.aborted || !scope.current()) return;
        if (response.status === 401) throw new DiscussionSessionExpired();
        if (response.status !== 200) {
          const wait = await commentWait(response);
          if (wait) throw wait;
          if (response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status))
            throw new OpenRefused("Verification refused");
          throw new Error("Verification unavailable");
        }
        result = await raceSignal(response.json(), openStop.signal);
      } finally {
        openSettled = true;
        clearTimeout(openTimer);
        controller.signal.removeEventListener("abort", abortOpen);
      }
      if (controller.signal.aborted || !scope.current()) return;
      // An active membership completes at open, without showing a scan or polling.
      if (result.state === "complete") return complete();
      if (result.state !== "pending") throw new Error("Invalid verification response");
      openedOnServer = true;
      const [{ VerifySheet }, presentation] = await Promise.all([
        sheetPromise,
        fixture?.simulateOpenApp && import("./song-scan.ts"),
      ]);
      if (controller.signal.aborted || !scope.current()) return;
      const nextScan = source === "member" ? await memberScan(result.launchUrl)
        : await presentation?.songScan(result.launchUrl, source.device);
      if (controller.signal.aborted || !scope.current()) return;
      setScan(nextScan);
      setQrSrc(nextScan?.qrSrc);
      setShowingCode(false);
      setStep(nextScan ? "scan" : "waiting");
      setSheetGen(value => value + 1);
      if (!waiting()) setWaiting({ VerifySheet });

      roundUntil = Date.now() + scanLimit;
      const expireRound = () => {
        if (controller.signal.aborted || !scope.current()) return;
        holdSheet("expired", false);
      };
      roundTimer = setTimeout(expireRound, scanLimit);
      // A phone that comes back from Very.org, or online again, asks at once.
      const again = () => {
        if (document.visibilityState === "hidden" || controller.signal.aborted) return;
        if (Date.now() >= roundUntil) {
          expireRound();
          return;
        }
        missed = 0;
        void ask();
      };
      document.addEventListener("visibilitychange", again, { signal: controller.signal });
      window.addEventListener("pageshow", again, { signal: controller.signal });
      window.addEventListener("online", again, { signal: controller.signal });
      await ask();
    };
    void open().catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (hadSheet && !(error instanceof DiscussionSessionExpired) && !(error instanceof CommentWait) && !(error instanceof OpenRefused)) {
        holdSheet("unchecked", true);
        return;
      }
      fail(error);
    });
  });

  const Sheet = () => (
    <Show when={waiting()} keyed>
      {({ VerifySheet }) => {
        const [gettingApp, setGettingApp] = createSignal<VerifierAppStore | null>(null);
        const launch = source === "member" ? (url: string) => location.assign(url) : source.simulateOpenApp;
        // `asked`: for Very.org, and for no store since. `opening`: until the page stayed in view.
        let asked = false, opening = false, lastGen = -1, unopened: ReturnType<typeof setTimeout> | undefined;
        const resetOpenState = () => {
          clearTimeout(unopened);
          asked = false;
          opening = false;
        };
        const syncGen = () => {
          const g = sheetGen();
          if (g !== lastGen) {
            lastGen = g;
            resetOpenState();
          }
        };
        const openApp = () => {
          syncGen();
          const currentScan = scan();
          if (!currentScan || currentScan.device === "desktop" || !launch || opening || !handlers.canOpen()) return;
          opening = asked = true;
          setStep("waiting");
          unopened = setTimeout(() => {
            opening = false;
            if (step() === "waiting" && handlers.canOpen()) setStep("notOpened");
          }, appOpenLimit);
          try { launch(currentScan.url); } catch { handlers.cancel(); }
        };
        // Also after a system question that took longer to answer.
        const covered = () => {
          syncGen();
          if (document.visibilityState !== "hidden" || !asked || !handlers.canOpen()) return;
          clearTimeout(unopened);
          opening = true;
          if (step() === "scan" || step() === "notOpened") setStep("waiting");
        };
        document.addEventListener("visibilitychange", covered);
        onCleanup(() => {
          clearTimeout(unopened);
          document.removeEventListener("visibilitychange", covered);
        });
        const getApp = (store: VerifierAppStore) => {
          asked = false;
          if (scan()?.device === "desktop") setGettingApp(store);
        };
        const sheetState = (): VerifyState => {
          syncGen();
          const currentStep = step();
          if (currentStep === "expired" || currentStep === "unchecked") return { step: currentStep };
          return { step: currentStep, method: "palm" };
        };
        const defaultDevice = (): VerifyDevice =>
          fixture?.device ?? (!deviceRunsVerifierApp() ? "desktop" : verifierAppStore() === "google" ? "android" : "iphone");
        return (
          <VerifySheet device={scan()?.device ?? defaultDevice()} qrSrc={qrSrc()}
            locale={liveStatusLocale()} state={sheetState()}
            gettingApp={gettingApp()} onGetApp={getApp}
            showingCode={showingCode()} onShowCode={scan() ? () => handlers.showCode() : undefined}
            onClose={() => handlers.dismiss()} onCancel={() => handlers.cancel()}
            onBack={() => gettingApp() ? setGettingApp(null) : showingCode() ? handlers.hideCode() : handlers.dismiss()}
            onChoose={() => handlers.dismiss()} onRetry={() => { resetOpenState(); handlers.retry(); }} onOpenApp={openApp} />
        );
      }}
    </Show>
  );
  return { verify, Sheet };
}
