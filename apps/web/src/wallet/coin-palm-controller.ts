// Coin-scoped Very palm verification controller, completely independent of Rewards.
// Drives VeryClaimPrompt / VeryClaimPresentation against /api/coin/palm/intents*.
import { createSignal, onCleanup } from "solid-js";
import QRCode from "qrcode";
import type { VerificationIntent } from "../../../../packages/rewards/contracts.ts";
import {
  deviceRunsVerifierApp,
  type VerifierAppStore,
} from "../lib/verifier-device.ts";
import type { LocaleCode } from "../locale.ts";
import {
  postCoinPalmComplete,
  postCoinPalmIntent,
} from "./coin-send-model.ts";
import {
  safeVerifierLaunchUrl,
  type ScanProblem,
} from "./established/very-claim-presentation.tsx";
import { walletStatusMessage } from "./wallet-status-locale.ts";

const DEFAULT_POLL_MS = 2_500;
const MISSED_CHECKS = 5;
const APP_OPEN_LIMIT_MS = 2_500;

export interface CoinPalmControllerOptions {
  readonly account: () => string;
  readonly csrf: () => string;
  readonly locale: () => LocaleCode;
  readonly fetcher?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly onVerified: () => void;
  readonly onAccountChanged?: () => void;
}

export function createCoinPalmController(options: CoinPalmControllerOptions) {
  const [open, setOpen] = createSignal(false, { ownedWrite: true });
  const [busy, setBusy] = createSignal(false, { ownedWrite: true });
  const [intent, setIntent] = createSignal<VerificationIntent | null>(null, {
    ownedWrite: true,
  });
  const [qr, setQr] = createSignal("", { ownedWrite: true });
  const [problem, setProblem] = createSignal<ScanProblem | null>(null, {
    ownedWrite: true,
  });
  const [notice, setNotice] = createSignal("", { ownedWrite: true });
  const [verifierOpened, setVerifierOpened] = createSignal(false, {
    ownedWrite: true,
  });
  const [notOpened, setNotOpened] = createSignal(false, { ownedWrite: true });
  const [gettingApp, setGettingApp] = createSignal<VerifierAppStore | null>(
    null,
    { ownedWrite: true },
  );
  const [failedPolls, setFailedPolls] = createSignal(0, { ownedWrite: true });

  let serial = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRequest: AbortController | undefined;
  let disposed = false;

  const pollMs = () => options.pollIntervalMs ?? DEFAULT_POLL_MS;

  function clearTimers() {
    clearTimeout(pollTimer);
    clearTimeout(openTimer);
    clearTimeout(retryTimer);
    pollTimer = undefined;
    openTimer = undefined;
    retryTimer = undefined;
    activeRequest?.abort();
    activeRequest = undefined;
  }

  function resetState() {
    clearTimers();
    setBusy(false);
    setIntent(null);
    setQr("");
    setProblem(null);
    setNotice("");
    setVerifierOpened(false);
    setNotOpened(false);
    setGettingApp(null);
    setFailedPolls(0);
  }

  function close() {
    serial += 1;
    resetState();
    setOpen(false);
  }

  function schedulePoll(gen: number, intentId: string) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      void pollOnce(gen, intentId);
    }, pollMs());
  }

  function formatWaitDuration(seconds: number): string {
    const loc = options.locale() === "ar" ? "ar" : "en";
    if (seconds >= 60) {
      const minutes = Math.ceil(seconds / 60);
      return new Intl.NumberFormat(loc, {
        style: "unit",
        unit: "minute",
        unitDisplay: "long",
      }).format(minutes);
    }
    return new Intl.NumberFormat(loc, {
      style: "unit",
      unit: "second",
      unitDisplay: "long",
    }).format(Math.max(1, seconds));
  }

  function scheduleRateLimitWait(gen: number, seconds: number | undefined) {
    setProblem("tooSoon");
    if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
      setNotice(walletStatusMessage(options.locale(), "scanTooSoon"));
      retryTimer = setTimeout(() => {
        if (!disposed && gen === serial && open()) void startScan();
      }, 5_000);
      return;
    }
    const untilMs = Date.now() + Math.ceil(seconds) * 1_000;
    const step = () => {
      if (disposed || gen !== serial || !open()) return;
      const left = Math.ceil((untilMs - Date.now()) / 1_000);
      if (left <= 0) {
        void startScan();
        return;
      }
      setNotice(
        walletStatusMessage(options.locale(), "nextScan", {
          time: formatWaitDuration(left),
        }),
      );
      const nextTickSec = left >= 60 ? left % 60 || 60 : left % 10 || 10;
      retryTimer = setTimeout(step, nextTickSec * 1_000);
    };
    step();
  }

  async function renderQrIfDesktop(gen: number, launchUrl: string | null) {
    if (!launchUrl || deviceRunsVerifierApp()) return;
    try {
      const dataUrl = await QRCode.toDataURL(launchUrl, {
        width: 672,
        margin: 2,
      });
      if (!disposed && gen === serial) setQr(dataUrl);
    } catch {
      // Keep waiting state even if canvas/QR fails in a headless test DOM.
    }
  }

  async function startScan() {
    const gen = ++serial;
    clearTimers();
    setOpen(true);
    setBusy(true);
    setIntent(null);
    setQr("");
    setProblem(null);
    setNotice("");
    setVerifierOpened(false);
    setNotOpened(false);
    setGettingApp(null);
    setFailedPolls(0);

    const request = new AbortController();
    activeRequest = request;
    const res = await postCoinPalmIntent({
      account: options.account(),
      csrf: options.csrf(),
      signal: request.signal,
      fetcher: options.fetcher,
    });
    if (disposed || gen !== serial || request.signal.aborted) return;
    setBusy(false);

    if (!res.ok) {
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      if (res.status === 429 || res.code === "coin_palm_rate_limited") {
        scheduleRateLimitWait(gen, res.retryAfterSeconds);
        return;
      }
      setProblem("noCode");
      return;
    }

    if (res.data.alreadyScanned) {
      close();
      options.onVerified();
      return;
    }

    const openedIntent = res.data.intent;
    if (!openedIntent || openedIntent.state === "expired") {
      setProblem("timedOut");
      return;
    }
    if (openedIntent.state === "subject_conflict") {
      setProblem("linked");
      return;
    }
    const safeUrl = safeVerifierLaunchUrl(openedIntent.launch_url);
    if (openedIntent.state === "pending" && !safeUrl) {
      setProblem("noCode");
      return;
    }

    setIntent(openedIntent);
    void renderQrIfDesktop(gen, safeUrl);
    schedulePoll(gen, openedIntent.intent_id);
  }

  async function pollOnce(gen: number, intentId: string) {
    if (disposed || gen !== serial) return;
    const request = new AbortController();
    activeRequest = request;
    setBusy(true);
    const res = await postCoinPalmComplete({
      account: options.account(),
      csrf: options.csrf(),
      intentId,
      signal: request.signal,
      fetcher: options.fetcher,
    });
    if (disposed || gen !== serial || request.signal.aborted) return;
    setBusy(false);

    if (!res.ok) {
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      if (res.code === "coin_palm_expired" || res.status === 404) {
        setIntent(null);
        setProblem("timedOut");
        return;
      }
      const nextMissed = failedPolls() + 1;
      setFailedPolls(nextMissed);
      if (nextMissed < MISSED_CHECKS) {
        schedulePoll(gen, intentId);
      }
      return;
    }

    setFailedPolls(0);
    if (res.data.scanned || res.data.intent.state === "verified") {
      close();
      options.onVerified();
      return;
    }
    if (res.data.intent.state === "subject_conflict") {
      setIntent(null);
      setProblem("linked");
      return;
    }
    if (res.data.rejected) {
      setIntent(null);
      setProblem("unchecked");
      return;
    }
    if (res.data.intent.state === "expired") {
      setIntent(null);
      setProblem(
        res.data.intent.expires_at > Date.now() ? "unchecked" : "timedOut",
      );
      return;
    }
    const safeUrl = safeVerifierLaunchUrl(res.data.intent.launch_url);
    if (res.data.intent.state === "pending" && !safeUrl) {
      setIntent(null);
      setProblem("noCode");
      return;
    }
    setIntent(res.data.intent);
    if (safeUrl && !qr()) {
      void renderQrIfDesktop(gen, safeUrl);
    }
    schedulePoll(gen, intentId);
  }

  const checkNow = () => {
    const current = intent();
    if (!current || busy()) return;
    setFailedPolls(0);
    void pollOnce(serial, current.intent_id);
  };

  const onOpenVerifier = (native: boolean) => {
    setNotOpened(false);
    setVerifierOpened(true);
    if (native && deviceRunsVerifierApp()) {
      clearTimeout(openTimer);
      openTimer = setTimeout(() => {
        if (!disposed && typeof document !== "undefined" && document.visibilityState !== "hidden") {
          setVerifierOpened(false);
          setNotOpened(true);
        }
      }, APP_OPEN_LIMIT_MS);
    }
  };

  const begin = () => {
    if (!deviceRunsVerifierApp()) {
      void startScan();
      return;
    }
    serial += 1;
    resetState();
    setOpen(true);
  };

  onCleanup(() => {
    disposed = true;
    serial += 1;
    clearTimers();
  });

  return {
    open,
    busy,
    intent,
    qr,
    problem,
    notice,
    verifierOpened,
    notOpened,
    gettingApp,
    retrying: () => failedPolls() >= MISSED_CHECKS,
    begin,
    startScan,
    checkNow,
    close,
    onOpenVerifier,
    onGetApp: (store: VerifierAppStore) => setGettingApp(store),
    onBackFromApp: () => setGettingApp(null),
  };
}

export type CoinPalmController = ReturnType<typeof createCoinPalmController>;
