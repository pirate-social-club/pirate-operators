// Existing decentralized claim/session controller retained from reviewed af714492; composition port owns no economic authority.
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from "solid-js";
import QRCode from "qrcode";
import { deviceRunsVerifierApp, type VerifierAppStore } from "../lib/verifier-device.ts";
import { rewardsData } from "../live/rewards-data.ts";
import {
  rewardAuthorityLost,
  rewardWalletOwner,
  assertRewardCreditOwner,
} from "./private-reward-scope.ts";
import { rewardSummary } from "./reward-status.ts";
import { ClaimStillOpenError, isOtherWallet } from "./established/winnings-model.ts";
import { rewardWalletIdentity } from "./hosted-send.ts";
import {
  isNativeVerifierScheme,
  safeVerifierLaunchUrl,
  type ScanProblem,
} from "./established/very-claim-presentation.tsx";
import type {
  ClaimOutcome,
  RewardCredit,
  RewardWalletView,
  VerificationIntent,
} from "../../../../packages/rewards/contracts.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import {
  walletStatusMessage,
  type WalletStatusKey,
} from "./wallet-status-locale.ts";
import type { LocaleCode } from "../locale.ts";
import type { LiveRewardWalletProps } from "./wallet-page-ports.ts";

const TERMINAL_CLAIM_ERROR_CODES = new Set([
  "reward_credit_expired",
  "reward_claim_not_available",
  "reward_verification_expired",
]);

/** Longer than the 15 seconds the server gives Very, so its own answer comes first. */
const CODE_REQUEST_LIMIT_MS = 20_000;
const CODE_TIMEOUT_NOTICE = "The code took too long to load.";
/** An app that opens covers the page well before this. */
const APP_OPEN_LIMIT_MS = 2_500;
/** In the history entry of a scan, so that it outlives a page that the phone
 * drops while the app installs. */
const GETTING_APP = "pirateVeryApp";
/** A claim, a check of the scan or a read of the wallet without an answer by now is given up. */
const ANSWER_LIMIT_MS = 20_000;
/** Checks without an answer, three seconds apart, before the sheet says so. */
const MISSED_CHECKS = 5;

const noAnswer = (error: unknown) =>
  error instanceof DOMException && error.name === "TimeoutError";

/** Gives up waiting, not the request: it may still arrive at the server. */
async function answered<T>(request: Promise<T>): Promise<T> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        limit = setTimeout(
          () => reject(new DOMException("No answer in time.", "TimeoutError")),
          ANSWER_LIMIT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(limit);
  }
}

function isBrowserNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    (error.name === "AbortError" ||
      error.name === "TimeoutError" ||
      error.name === "NetworkError")
  ) {
    return true;
  }
  return (
    error instanceof Error &&
    /\b(?:failed to fetch|load failed|fetch failed|networkerror|network request failed)\b/i.test(
      error.message,
    )
  );
}

function walletActionNotice(
  error: unknown,
  locale: LocaleCode,
): { text: string; localized: boolean } {
  if (isBrowserNetworkError(error)) {
    return {
      text: walletStatusMessage(locale, "networkAction"),
      localized: true,
    };
  }
  // Several scans in a row: the account has to wait before the next one.
  if ((error as { code?: unknown } | null)?.code === "reward_scan_too_soon")
    return { text: walletStatusMessage(locale, "scanTooSoon"), localized: true };
  if (error instanceof Error && error.message.trim()) {
    return { text: error.message, localized: false };
  }
  return {
    text: walletStatusMessage(locale, "stepFailed"),
    localized: true,
  };
}

/** The seconds that the server asks to wait before the next scan, or 0. */
function scanWait(error: unknown): number {
  const { code, retryAfterSeconds } = (error ?? {}) as { code?: unknown; retryAfterSeconds?: unknown };
  return code === "reward_scan_too_soon" && Number.isSafeInteger(retryAfterSeconds)
    ? Math.max(0, Number(retryAfterSeconds))
    : 0;
}

function isTerminalClaimUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "status" in error ? error.status : undefined;
  const code = "code" in error ? error.code : undefined;
  if (status === 410) return true;
  return typeof code === "string" && TERMINAL_CLAIM_ERROR_CODES.has(code);
}

/** The scan arrived after its code ran out; the reward itself is still held. */
function isExpiredCodeError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "reward_verification_expired"
  );
}

/** The server answered, and its answer is no. Asking again gives the same. */
function isRefusedCheck(error: unknown): boolean {
  const status =
    !!error && typeof error === "object" && "status" in error
      ? Number(error.status)
      : 0;
  return status >= 400 && status < 500 && ![408, 425, 429].includes(status);
}

/** The address holds a scan that another wallet started. */
function isUnknownIntentError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "reward_intent_not_found"
  );
}

export function useRewardWalletController(props: LiveRewardWalletProps) {
  // Deliberate snapshot: later changes latch loss through the effect below.
  const capturedSession = untrack(() => props.csrf);
  const locale = untrack(() => props.locale) ?? liveStatusLocale();
  const t = (key: WalletStatusKey) => walletStatusMessage(locale, key);
  const data = props.data ?? rewardsData(capturedSession);
  const [view, setView] = createSignal<RewardWalletView | null>(null),
    [credits, setCredits] = createSignal<RewardCredit[]>([]),
    // When the server last said how the prizes stand.
    [creditsReadAt, setCreditsReadAt] = createSignal(0),
    [busy, setBusy] = createSignal(false),
    [claiming, setClaiming] = createSignal(false),
    [loadState, setLoadState] = createSignal<
      "loading" | "ready" | "reloading" | "failed"
    >("loading"),
    [notice, setNoticeText] = createSignal(""),
    [noticeLocalized, setNoticeLocalized] = createSignal(false),
    [intent, setIntent] = createSignal<VerificationIntent | null>(null),
    [promptCreditId, setPromptCreditId] = createSignal<string | null>(null),
    [verifyingCreditId, setVerifyingCreditId] = createSignal<string | null>(null),
    [verifierOpened, setVerifierOpened] = createSignal(false),
    [notOpened, setNotOpened] = createSignal(false),
    [gettingApp, setGettingApp] = createSignal<VerifierAppStore | null>(null),
    [scanProblem, setScanProblem] = createSignal<ScanProblem | null>(null),
    [qr, setQr] = createSignal(""),
    [failedPolls, setFailedPolls] = createSignal(0),
    // Counted, so that a second failure is said again. Zero: the numbers are current.
    [failedRefreshes, setFailedRefreshes] = createSignal(0),
    [authorityLost, setAuthorityLost] = createSignal(false);
  const clearNotice = () => {
    setNoticeText("");
    setNoticeLocalized(false);
    setScanProblem(null);
  };
  const setNotice = (text: string, localized = false) => {
    setNoticeText(text);
    setNoticeLocalized(localized);
  };
  const setLocalizedNotice = (key: WalletStatusKey) => {
    setNotice(t(key), true);
  };
  // A partial read leaves some queued prizes with only their old status.
  let uncheckedClaims = new Set<string>();
  let refreshSerial = 0,
    refreshFailures = 0,
    verificationSerial = 0,
    busySerial = 0,
    reloadingAccount = false,
    stopped = false,
    readAgain = false,
    // The member went to get the app. Until they come for the scan, a code that
    // ends is nothing to tell them.
    fetchingApp: VerifierAppStore | null = null,
    codeEnded = false,
    readRequest: AbortController | undefined,
    codeRequest: AbortController | undefined,
    pendingPopup: Window | null = null,
    openTimer: ReturnType<typeof setTimeout> | undefined,
    timer: ReturnType<typeof setTimeout> | undefined;
  const refreshed = () => void setFailedRefreshes(0);
  /** The numbers stay, and the page says that they are from before. */
  const refreshFailed = () => void setFailedRefreshes(++refreshFailures);
  function closePopup(target?: Window | null) {
    if (!target) return;
    try {
      if (!target.closed) target.close();
    } catch {
      // Ignore cross-origin or synthetic window close restrictions.
    }
    if (pendingPopup === target) pendingPopup = null;
  }
  const summary = createMemo(() =>
    active() && view() ? rewardSummary(view()!, credits()) : null,
  );
  // An app that opens covers this page. When the page stays in view, the app
  // did not open, and the sheet says so and keeps offering it.
  const covered = () => {
    if (document.visibilityState !== "hidden" || !deviceRunsVerifierApp()) return;
    clearTimeout(openTimer);
    // Here it is the store that covers the page.
    if (intent() && !fetchingApp) setVerifierOpened(true);
  };
  const scanState = () => (fetchingApp ? { [GETTING_APP]: fetchingApp } : null);
  function markFetchingApp(store: VerifierAppStore | null) {
    fetchingApp = store;
    setGettingApp(store);
    if (intent()) history.replaceState(scanState(), "", location.href);
  }
  /** Whether the code on the sheet can no longer be scanned. */
  const codeOver = () => {
    const current = intent();
    return codeEnded || (!!current?.launch_url && current.expires_at <= Date.now());
  };
  function askedForApp() {
    clearTimeout(openTimer);
    setVerifierOpened(true);
    openTimer = setTimeout(() => {
      setVerifierOpened(false);
      setNotOpened(true);
    }, APP_OPEN_LIMIT_MS);
  }
  onCleanup(() => {
    stopped = true;
    invalidateVerification();
    ++busySerial;
    document.removeEventListener("visibilitychange", covered);
  });
  function active() {
    return (
      !stopped &&
      !reloadingAccount &&
      !authorityLost() &&
      !!capturedSession &&
      props.csrf === capturedSession
    );
  }
  function loseAuthority() {
    if (stopped || authorityLost()) return;
    // Mask accessors first, before clearing the cached private projections.
    setAuthorityLost(true);
    uncheckedClaims.clear();
    ++refreshSerial;
    invalidateVerification();
    ++busySerial;
    setBusy(false);
    // Keep original server intents/receipts; remove automatic URL resume on reauthentication.
    history.replaceState(null, "", "/wallet");
    setIntent(null);
    setPromptCreditId(null);
    setVerifyingCreditId(null);
    setVerifierOpened(false);
    setQr("");
    setFailedPolls(0);
    refreshed();
    setView(null);
    setCredits([]);
    setLoadState("failed");
    setLocalizedNotice("signInAgainNotice");
  }
  async function privateRequest<T>(
    action: () => Promise<T>,
    current = active,
  ): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (current() && rewardAuthorityLost(error)) loseAuthority();
      throw error;
    }
  }
  const currentVerification = (serial: number) =>
    active() && serial === verificationSerial;
  function invalidateVerification() {
    ++verificationSerial;
    readRequest?.abort();
    codeRequest?.abort();
    closePopup(pendingPopup);
    clearTimeout(openTimer);
    clearTimeout(timer);
    timer = undefined;
    return verificationSerial;
  }
  function clearClaimVerificationUi() {
    setScanProblem(null);
    clearTimeout(timer);
    timer = undefined;
    closePopup(pendingPopup);
    history.replaceState(null, "", "/wallet");
    setIntent(null);
    setPromptCreditId(null);
    setVerifyingCreditId(null);
    setVerifierOpened(false);
    setQr("");
    setFailedPolls(0);
  }
  async function handleTerminalClaimUnavailable(
    serial: number,
    options?: { showNotice?: boolean },
  ) {
    if (!currentVerification(serial)) return;
    clearClaimVerificationUi();
    try {
      await refreshWallet(() => currentVerification(serial));
    } catch (error) {
      if (currentVerification(serial) && rewardAuthorityLost(error)) {
        loseAuthority();
        return;
      }
    }
    if (!currentVerification(serial)) return;
    if (options?.showNotice !== false)
      setLocalizedNotice("rewardUnavailable");
  }
  /** The code is over. The sheet stays, and only its button asks for another. */
  function endScan(creditId: string, ended: ScanProblem) {
    let problem: ScanProblem | null = ended;
    if (fetchingApp && ended === "linked") markFetchingApp(null);
    else if (fetchingApp) {
      codeEnded = true;
      if (intent()) return;
      problem = null;
    }
    history.replaceState(null, "", "/wallet");
    setIntent(null);
    setVerifyingCreditId(null);
    setVerifierOpened(false);
    setQr("");
    setScanProblem(problem);
    setPromptCreditId(creditId);
  }
  /** Says how long, and asks for the code when that is over. The line is read
   * aloud when it changes, so it changes at each full ten seconds only. */
  function waitForScan(creditId: string, seconds: number, serial: number) {
    endScan(creditId, "tooSoon");
    const until = Date.now() + seconds * 1000;
    const step = () => {
      if (!currentVerification(serial)) return;
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) return void verify(creditId);
      const time = new Intl.NumberFormat(locale === "ar" ? "ar" : "en", {
        style: "unit", unit: "second", unitDisplay: "long",
      }).format(left);
      setNotice(walletStatusMessage(locale, "nextScan", { time }), true);
      timer = setTimeout(step, (left % 10 || 10) * 1000);
    };
    step();
  }
  /** The server calls a refused scan expired too, but then before its time. */
  const endedBy = (next: VerificationIntent): ScanProblem =>
    next.expires_at > Date.now() ? "unchecked" : "timedOut";
  async function showCode(url: string, serial: number) {
    const image = await QRCode.toDataURL(url, { width: 672, margin: 2 });
    if (currentVerification(serial)) setQr(image);
  }
  /** The prizes as just read, or nothing when another read took over. */
  async function readWallet(
    current: () => boolean,
    keepNotice: boolean,
    claimId?: string,
  ): Promise<RewardCredit[] | undefined> {
    const serial = ++refreshSerial;
    const belongs = () => active() && current() && serial === refreshSerial;
    const superseded = () => active() && current() && serial !== refreshSerial;
    readRequest?.abort();
    const request = new AbortController();
    readRequest = request;
    const lifetime = { signal: request.signal, current: belongs };
    function failed(error: unknown): undefined {
      if (superseded() && !rewardAuthorityLost(error)) return;
      if (belongs()) {
        if (rewardAuthorityLost(error)) loseAuthority();
        else {
          if (claimId && noAnswer(error)) request.abort();
          if (view()) refreshFailed();
          else setLoadState("failed");
        }
      }
      throw error;
    }
    let wallet: RewardWalletView, owner: string;
    try {
      const read = data.wallet(lifetime, !!claimId);
      wallet = await (claimId ? answered(read) : read);
      if (!belongs()) return;
      owner = rewardWalletOwner(wallet);
    } catch (error) {
      return failed(error);
    }
    const previous = view();
    const previousOwner = previous ? rewardWalletOwner(previous) : null;
    if (previousOwner !== null && previousOwner !== owner) {
      loseAuthority();
      if (props.onAccountChanged) props.onAccountChanged();
      else location.replace("/wallet");
      return;
    }
    if (
      previous &&
      rewardWalletIdentity(previous) !== rewardWalletIdentity(wallet)
    ) {
      reloadingAccount = true;
      invalidateVerification();
      ++busySerial;
      setBusy(false);
      history.replaceState(null, "", "/wallet");
      setIntent(null);
      setPromptCreditId(null);
      setVerifyingCreditId(null);
      setQr("");
      setFailedPolls(0);
      refreshed();
      setView(null);
      setCredits([]);
      setLoadState("reloading");
      clearNotice();
      if (props.onAccountChanged) props.onAccountChanged();
      else location.replace("/wallet");
      return;
    }
    let rows: RewardCredit[];
    let complete = true;
    try {
      if (claimId && data.claimRead) {
        ({ items: rows, complete } = await data.claimRead(owner, lifetime, claimId, credits(), answered));
      } else {
        const read = data.credits(owner, lifetime);
        rows = await (claimId ? answered(read) : read);
      }
      if (!belongs()) return;
      rewardSummary(wallet, rows);
      const found = claimId ? rows.find((row) => row.credit_id === claimId) : undefined;
      if (found && !["unclaimed", "accepted", "expired", "subject_conflict"].includes(found.claim.status))
        throw Error("Couldn’t load the rewards.");
      if (claimId && uncheckedClaims.has(claimId)) {
        const queued = credits().find((row) => row.credit_id === claimId);
        if (!found || !queued || !samePrize(queued, found))
          throw Error("This changed. Refresh to check again.");
      }
      if (!complete) {
        // A batch must skip other prizes this read saw accepted. Keep the
        // rest of the last full snapshot and its age.
        if (previous) {
          const observed = new Map(rows.map((row) => [row.credit_id, row]));
          const unchecked = new Set<string>();
          const next = credits().map((row) => {
            const fresh = observed.get(row.credit_id);
            if (fresh && row.credit_id === claimId) return fresh;
            if (row.claim.status !== "unclaimed") return row;
            if (fresh && samePrize(row, fresh)) {
              if (fresh.claim.status === "accepted") return fresh;
              if (fresh.claim.status === "unclaimed") return row;
            }
            unchecked.add(row.credit_id);
            return row;
          });
          rewardSummary(previous, next);
          uncheckedClaims = unchecked;
          setCredits(next);
        }
        refreshFailed();
        return rows;
      }
    } catch (error) {
      return failed(error);
    }
    // The server could not read this balance. The last one it read stays.
    const kept = wallet.balanceAtomic === null ? (previous?.balanceAtomic ?? null) : null;
    setView(kept === null ? wallet : { ...wallet, balanceAtomic: kept });
    uncheckedClaims.clear();
    setCredits(rows);
    setCreditsReadAt(Date.now());
    setLoadState("ready");
    // A read that nobody asked for leaves the words of a claim alone.
    if (!keepNotice) clearNotice();
    if (kept === null) refreshed();
    else refreshFailed();
    return rows;
  }
  /** Claim and Refresh wait for a read, so one that hangs is stopped and counts as
   * failed. The first one has no limit: a slow page is better than an error. */
  async function refreshWallet(
    current = active,
    keepNotice = false,
  ): Promise<RewardCredit[] | undefined> {
    if (!current()) return;
    const first = !view();
    const read = readWallet(current, keepNotice);
    if (first) return read;
    const serial = refreshSerial;
    try {
      return await answered(read);
    } catch (error) {
      if (!noAnswer(error)) throw error;
      // A newer read took over, and has a limit of its own.
      if (serial !== refreshSerial) return;
      if (active() && current()) {
        // Its late answer is dropped, so that the failure is said once, here.
        ++refreshSerial;
        readRequest?.abort();
        refreshFailed();
      }
      throw error;
    }
  }
  async function refresh() {
    const serial = verificationSerial;
    await refreshWallet(() => currentVerification(serial));
  }
  async function readBalance() {
    const serial = verificationSerial;
    await refreshWallet(() => currentVerification(serial), true);
  }
  async function perform(action: () => Promise<void>, current = active) {
    if (!current()) return;
    const serial = ++busySerial;
    const failures = refreshFailures;
    const ownsBusy = () => current() && serial === busySerial;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      if (ownsBusy() && rewardAuthorityLost(error)) loseAuthority();
      else if (ownsBusy()) {
        if (!view()) setLoadState("failed");
        if (refreshFailures === failures) {
          const next = walletActionNotice(error, locale);
          setNotice(next.text, next.localized);
        }
      }
    } finally {
      if (ownsBusy()) {
        setBusy(false);
        readWhatWaited();
      }
    }
  }
  function readWhatWaited() {
    if (!readAgain) return;
    readAgain = false;
    void Promise.resolve().then(() => run(readBalance));
  }
  async function run(action: () => Promise<void>) {
    if (busy() || !active()) return;
    await perform(action);
  }
  /** A read that is under way may have begun before what this one is for. */
  function refreshAfterSend() {
    if (busy() || claiming()) readAgain = true;
    else void run(readBalance);
  }
  function creditFromUrl() {
    if (!active()) return null;
    const url = new URL(location.href);
    let path =
      url.pathname === "/verify/very"
        ? url.searchParams.get("return_to")
        : null;
    const target = path ? new URL(path, location.origin) : url;
    if (target.origin !== location.origin || target.pathname !== "/wallet")
      return null;
    const id = target.searchParams.get("claim");
    return id && /^[a-zA-Z0-9_-]{8,128}$/.test(id) ? id : null;
  }
  async function poll(id: string, creditId: string, serial: number) {
    if (!currentVerification(serial)) return;
    clearTimeout(timer);
    timer = undefined;
    let next: VerificationIntent;
    try {
      next = await answered(data.poll(id));
    } catch (error) {
      if (currentVerification(serial) && rewardAuthorityLost(error)) {
        loseAuthority();
        return;
      }
      if (
        currentVerification(serial) &&
        isExpiredCodeError(error)
      ) {
        endScan(creditId, "timedOut");
        return;
      }
      if (
        currentVerification(serial) &&
        isTerminalClaimUnavailableError(error)
      ) {
        await handleTerminalClaimUnavailable(serial);
        return;
      }
      if (currentVerification(serial)) {
        if (isRefusedCheck(error)) {
          endScan(creditId, "unchecked");
          return;
        }
        if (fetchingApp) {
          if (!codeOver())
            timer = setTimeout(() => void poll(id, creditId, serial), 3000);
          return;
        }
        // No answer says nothing about the scan, so the sheet stays as it is.
        const failures = failedPolls() + 1;
        setFailedPolls(failures);
        if (failures >= MISSED_CHECKS) return;
        timer = setTimeout(() => void poll(id, creditId, serial), 3000);
      }
      return;
    }
    if (!currentVerification(serial)) return;
    if (next.state === "opening") {
      endScan(creditId, "noCode");
      return;
    }
    setFailedPolls(0);
    if (next.state === "expired") {
      endScan(creditId, endedBy(next));
      return;
    }
    setIntent(next);
    if (next.state === "verified") {
      history.replaceState(
        null,
        "",
        `/wallet?claim=${encodeURIComponent(creditId)}`,
      );
      setIntent(null);
      setVerifyingCreditId(null);
      setVerifierOpened(false);
      setQr("");
      // The copied WalletWinnings resume machine consumes this URL and claims once.
      // Keep the verified server intent; do not start a competing page-level claim.
      // Terminal verification must never fall back into poll failure handling or reschedule polling.
      try {
        await refreshWallet(() => currentVerification(serial));
      } catch (error) {
        if (currentVerification(serial) && rewardAuthorityLost(error)) {
          loseAuthority();
        }
      }
      return;
    }
    if (next.state === "subject_conflict") {
      // Only this scan was refused. The prize can still be claimed with another palm.
      endScan(creditId, "linked");
      try {
        await refreshWallet(() => currentVerification(serial), true);
      } catch (error) {
        if (currentVerification(serial) && rewardAuthorityLost(error))
          loseAuthority();
      }
      return;
    }
    const url = safeVerifierLaunchUrl(next.launch_url);
    if (url && !qr()) void showCode(url, serial);
    if (currentVerification(serial))
      timer = setTimeout(() => void poll(id, creditId, serial), 3000);
  }
  /** Settles when the answer, the time limit or a cancel comes first; later ones are lost. */
  async function requestCode(): Promise<VerificationIntent> {
    const request = new AbortController(),
      { signal } = request;
    codeRequest = request;
    const limit = setTimeout(
      () => request.abort(Error(CODE_TIMEOUT_NOTICE)),
      CODE_REQUEST_LIMIT_MS,
    );
    try {
      return await Promise.race([
        data.intent(signal),
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        ),
      ]);
    } finally {
      clearTimeout(limit);
      if (codeRequest === request) codeRequest = undefined;
    }
  }
  function launchNativeVerifierUri(uri: string) {
    if (typeof document === "undefined" || !document.body) return;
    if (!deviceRunsVerifierApp()) return;
    const link = document.createElement("a");
    link.href = uri;
    link.style.display = "none";
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
  }
  async function verify(
    creditId: string,
    options?: { handoffWindow?: Window | null; userInitiated?: boolean },
  ) {
    const handoffWindow = options?.handoffWindow ?? null;
    const userInitiated = options?.userInitiated === true;
    let handedOff = false;
    if (!active()) {
      closePopup(handoffWindow);
      return;
    }
    const serial = invalidateVerification();
    pendingPopup = handoffWindow;
    codeEnded = false;
    setFailedPolls(0);
    setIntent(null);
    setVerifyingCreditId(creditId);
    setVerifierOpened(false);
    setNotOpened(false);
    setQr("");
    clearNotice();
    // Verification owns a fresh busy ticket, including when started inside run().
    // An older wrapper's catch/finally must not clear this request's busy state.
    try {
      await perform(
        async () => {
          const url = new URL(location.href),
            candidate =
              url.pathname === "/verify/very"
                ? url.searchParams.get("intent")
                : null,
            existing =
              candidate && /^[a-zA-Z0-9_-]{8,128}$/.test(candidate)
                ? candidate
                : null;
          if (url.pathname === "/verify/very" && !existing) {
            history.replaceState(null, "", "/wallet");
            setVerifyingCreditId(null);
            setLocalizedNotice("palmLinkIncomplete");
            return;
          }
          let next: VerificationIntent;
          try {
            next = existing ? await answered(data.poll(existing)) : await requestCode();
          } catch (error) {
            if (
              currentVerification(serial) &&
              isExpiredCodeError(error)
            ) {
              endScan(creditId, "timedOut");
              return;
            }
            if (
              currentVerification(serial) &&
              isTerminalClaimUnavailableError(error)
            ) {
              closePopup(handoffWindow);
              await handleTerminalClaimUnavailable(serial);
              return;
            }
            if (currentVerification(serial) && isUnknownIntentError(error)) {
              // Left in the address, it would fail every later claim too.
              clearClaimVerificationUi();
              setLocalizedNotice("palmLinkIncomplete");
              return;
            }
            if (!currentVerification(serial) || rewardAuthorityLost(error))
              throw error;
            if (!existing) {
              const seconds = scanWait(error);
              if (seconds) {
                waitForScan(creditId, seconds, serial);
                return;
              }
              if (!(error instanceof Error && error.message === CODE_TIMEOUT_NOTICE))
                throw error;
              endScan(creditId, "noCode");
              return;
            }
            if (isRefusedCheck(error)) {
              endScan(creditId, "unchecked");
              return;
            }
            // Back from Very, and this check got no answer. That says nothing
            // about the scan, so it goes on; the next answer brings the rest.
            next = {
              intent_id: existing,
              state: "pending",
              expires_at: Date.now(),
              launch_url: null,
            };
          }
          if (!currentVerification(serial)) return;
          if (next.state === "opening") {
            closePopup(handoffWindow);
            endScan(creditId, "noCode");
            return;
          }
          if (next.state === "expired") {
            endScan(creditId, endedBy(next));
            return;
          }
          const safeUrl = safeVerifierLaunchUrl(next.launch_url);
          if (next.state === "pending" && safeUrl) {
            if (isNativeVerifierScheme(safeUrl)) {
              // Never leave an empty about:blank tab open for custom URI schemes
              // when an ordinary browser has no registered native handler.
              closePopup(handoffWindow);
              if (userInitiated) {
                launchNativeVerifierUri(safeUrl);
                askedForApp();
              } else setVerifierOpened(false);
            } else if (handoffWindow && !handoffWindow.closed) {
              try {
                handoffWindow.opener = null;
              } catch {
                // Ignore read-only opener restrictions.
              }
              try {
                handoffWindow.location.replace(safeUrl);
                handedOff = true;
                if (pendingPopup === handoffWindow) pendingPopup = null;
                setVerifierOpened(true);
              } catch {
                closePopup(handoffWindow);
                setVerifierOpened(false);
                setNotOpened(true);
              }
            } else {
              closePopup(handoffWindow);
              setVerifierOpened(false);
              setNotOpened(userInitiated);
            }
          } else {
            closePopup(handoffWindow);
            setVerifierOpened(false);
          }
          setPromptCreditId(null);
          setIntent(next);
          const returnTo = `/wallet?claim=${encodeURIComponent(creditId)}`;
          history.replaceState(
            scanState(),
            "",
            `/verify/very?purpose=reward_claim&return_to=${encodeURIComponent(returnTo)}&intent=${encodeURIComponent(next.intent_id)}`,
          );
          if (safeUrl) {
            await showCode(safeUrl, serial);
            if (!currentVerification(serial)) return;
          }
          await poll(next.intent_id, creditId, serial);
        },
        () => currentVerification(serial),
      );
    } finally {
      if (!handedOff) closePopup(handoffWindow);
    }
  }
  async function claim(id: string, resumed = false) {
    if (!active()) return;
    const serial = verificationSerial;
    let outcome: { outcome: ClaimOutcome; credit: RewardCredit };
    try {
      outcome = await privateRequest(
        () => data.claim(id),
        () => currentVerification(serial),
      );
    } catch (error) {
      if (
        currentVerification(serial) &&
        isTerminalClaimUnavailableError(error)
      ) {
        await handleTerminalClaimUnavailable(serial);
        return;
      }
      throw error;
    }
    if (!currentVerification(serial)) return;
    try {
      if (!view()) throw Error("Reopen your wallet to continue.");
      assertRewardCreditOwner([outcome.credit], rewardWalletOwner(view()!));
    } catch (error) {
      loseAuthority();
      throw error;
    }
    if (
      outcome.outcome === "verification_missing" ||
      outcome.outcome === "verification_stale"
    ) {
      if (resumed) {
        setLocalizedNotice("palmClaimNotReady");
        return;
      }
      await verify(id);
      return;
    }
    history.replaceState(null, "", "/wallet");
    await refreshWallet(() => currentVerification(serial));
    if (!currentVerification(serial)) return;
    if (outcome.outcome === "subject_conflict" || outcome.outcome === "expired")
      setLocalizedNotice("rewardUnavailable");
  }
  // Owner and currency are checked by rewardSummary. An open prize must
  // still be the offer and balance the member confirmed.
  function samePrize(queued: RewardCredit, fresh: RewardCredit) {
    return queued.offer_id === fresh.offer_id &&
      queued.amount_atomic === fresh.amount_atomic &&
      queued.token_decimals === fresh.token_decimals &&
      (fresh.claim.status !== "unclaimed" || queued.paid_atomic === fresh.paid_atomic);
  }
  /** Claims one prize. Its state is read again before anything is said about it. */
  async function claimAndRead(id: string) {
    const serial = verificationSerial;
    if (uncheckedClaims.has(id)) {
      // Check only when the batch reaches this prize. A failed check must
      // stop here, before the path that handles an unanswered POST.
      const read = readWallet(() => currentVerification(serial), true, id);
      const generation = refreshSerial;
      const fresh = (await read)?.find((row) => row.credit_id === id);
      if (!fresh || !currentVerification(serial) || generation !== refreshSerial)
        throw Error("This changed. Refresh to check again.");
      if (fresh.claim.status !== "unclaimed")
        return { outcome: fresh.claim.status, credit: fresh };
    }
    let result: { outcome: ClaimOutcome; credit: RewardCredit };
    try {
      result = await privateRequest(
        () => answered(data.claim(id)),
        () => currentVerification(serial),
      );
    } catch (error) {
      if (
        currentVerification(serial) &&
        isTerminalClaimUnavailableError(error)
      ) {
        await handleTerminalClaimUnavailable(serial, { showNotice: false });
        throw error;
      }
      if (!currentVerification(serial) || !view() || rewardAuthorityLost(error) || isOtherWallet(error)) throw error;
      // The claim may have arrived although its answer did not, so the prize
      // is read again before anything is said about it.
      let rows: RewardCredit[] | undefined;
      try {
        rows = await readWallet(() => currentVerification(serial), false, id);
      } catch {
        throw error;
      }
      const now = rows?.find((credit) => credit.credit_id === id);
      if (!now || !currentVerification(serial)) throw error;
      if (now.claim.status === "unclaimed") {
        // One without an answer may still arrive, so this says nothing final.
        if (noAnswer(error)) throw error;
        throw new ClaimStillOpenError();
      }
      return { outcome: now.claim.status, credit: now };
    }
    if (currentVerification(serial)) {
      const owner = view() ? rewardWalletOwner(view()!) : null;
      if (!owner) {
        loseAuthority();
        throw Error("Reopen your wallet to continue.");
      }
      try {
        assertRewardCreditOwner([result.credit], owner);
      } catch (error) {
        loseAuthority();
        throw error;
      }
    }
    if (currentVerification(serial)) {
      const failures = refreshFailures;
      try {
        await refreshWallet(() => currentVerification(serial));
      } catch (error) {
        if (!currentVerification(serial) || rewardAuthorityLost(error)) {
          throw error;
        }
        // The claim itself succeeded and passed owner checks; only the
        // post-claim refresh failed. Retain the returned credit locally and
        // say that the numbers are old instead of claiming failure.
        const current = credits();
        const nextCredits = current.some(
          (item) => item.credit_id === result.credit.credit_id,
        )
          ? current.map((item) =>
              item.credit_id === result.credit.credit_id
                ? result.credit
                : item,
            )
          : [...current, result.credit];
        if (view()) rewardSummary(view()!, nextCredits);
        setCredits(nextCredits);
        if (refreshFailures === failures) refreshFailed();
      }
    }
    if (!currentVerification(serial))
      throw Error("This changed. Reopen your wallet.");
    return result;
  }
  // Solid 2 tracks only the compute phase. Scope loss permanently closes this
  // controller even if a later prop returns to the captured session value.
  createEffect(
    () => props.csrf,
    (session) => {
      if (session !== capturedSession || !session) loseAuthority();
    },
  );
  /** A window for the app, opened by the tap itself or not at all. */
  function openHandoff(): Window | null {
    try {
      // A computer shows the QR code instead, so it needs no window to hand off.
      return deviceRunsVerifierApp() && typeof window.open === "function"
        ? window.open("", "_blank")
        : null;
    } catch {
      return null;
    }
  }
  /** A new code in place of one that ended while the member got the app. */
  function renewCode(creditId: string) {
    history.replaceState(null, "", "/wallet");
    setPromptCreditId(creditId);
    void verify(creditId, { handoffWindow: openHandoff(), userInitiated: true });
  }
  let initialized = false;
  onSettled(() => {
    document.addEventListener("visibilitychange", covered);
    if (initialized) return;
    initialized = true;
    void Promise.resolve().then(() =>
      run(async () => {
        const serial = verificationSerial;
        await refresh();
        if (!currentVerification(serial)) return;
        const id = creditFromUrl();
        if (id) {
          if (location.pathname === "/verify/very") {
            const store = history.state?.[GETTING_APP];
            if (store === "apple" || store === "google") markFetchingApp(store);
            await verify(id);
          }
        }
      }),
    );
  });
  return {
    locale,
    view: () => (active() ? view() : null),
    credits: () => (active() ? credits() : []),
    creditsReadAt,
    busy: () => active() && busy(),
    loadState,
    authorityLost: () =>
      authorityLost() || props.csrf !== capturedSession || !capturedSession,
    notice,
    noticeLocalized,
    scanProblem: () => (active() ? scanProblem() : null),
    intent: () => (active() ? intent() : null),
    promptCreditId: () => (active() ? promptCreditId() : null),
    verifyingCreditId: () => (active() ? verifyingCreditId() : null),
    verifierOpened: () => active() && verifierOpened(),
    notOpened: () => active() && notOpened(),
    gettingApp: () => (active() ? gettingApp() : null),
    /** The store or its code is shown. The scan stays, and the sheet is at its start. */
    getApp(store: VerifierAppStore) {
      if (!active()) return;
      markFetchingApp(store);
      setScanProblem(null);
      setVerifierOpened(false);
      setNotOpened(false);
      setFailedPolls(0);
    },
    /** Back from the code of a store to that of the scan. */
    leaveStore() {
      if (!active()) return;
      markFetchingApp(null);
      const creditId = verifyingCreditId() ?? promptCreditId();
      if (creditId && (intent() ? codeOver() : !busy())) renewCode(creditId);
    },
    markVerifierOpened(native: boolean, event?: Event) {
      if (!active() || !intent()) return;
      const creditId = verifyingCreditId();
      const renew = fetchingApp && codeOver() && creditId;
      if (fetchingApp) markFetchingApp(null);
      if (renew) {
        event?.preventDefault();
        renewCode(renew);
        return;
      }
      if (native) askedForApp();
      else setVerifierOpened(true);
    },
    startScanPalm(creditId: string) {
      if (busy() || !active()) return;
      markFetchingApp(null);
      const popup = openHandoff();
      void run(() =>
        verify(creditId, { handoffWindow: popup, userInitiated: true }),
      );
    },
    openClaimPrompt(creditId: string) {
      if (!active()) return;
      clearNotice();
      markFetchingApp(null);
      setPromptCreditId(creditId);
    },
    dismissClaimPrompt() {
      if (!active()) return;
      // A wait for the next scan ends with its sheet.
      clearTimeout(timer);
      if (verifyingCreditId()) {
        invalidateVerification();
        ++busySerial;
        setBusy(false);
        setVerifyingCreditId(null);
        setVerifierOpened(false);
        setQr("");
        setFailedPolls(0);
      }
      setPromptCreditId(null);
      clearNotice();
    },
    qr: () => (active() ? qr() : ""),
    claiming,
    failedPolls,
    checksMissed: () => active() && failedPolls() >= MISSED_CHECKS,
    failedRefreshes: () => (active() ? failedRefreshes() : 0),
    summary: () => (active() ? summary() : null),
    refresh,
    refreshAfterSend,
    run,
    claim,
    verify,
    creditFromUrl,
    consumeResume() {
      if (!active()) return;
      history.replaceState(null, "", "/wallet");
    },
    async claimFromRow(id: string) {
      if (!active())
        throw Error("This changed. Reopen your wallet.");
      // No refresh may take over the read that settles this claim.
      setClaiming(true);
      try {
        return await claimAndRead(id);
      } finally {
        if (!stopped) {
          setClaiming(false);
          if (active() && !busy()) readWhatWaited();
        }
      }
    },
    async resumeVerification() {
      const id = creditFromUrl(),
        current = intent();
      if (id && current) {
        const serial = invalidateVerification();
        setFailedPolls(0);
        await perform(
          () => poll(current.intent_id, id, serial),
          () => currentVerification(serial),
        );
      }
    },
    cancelVerification() {
      if (!active()) return;
      invalidateVerification();
      ++busySerial;
      setBusy(false);
      history.replaceState(null, "", "/wallet");
      setIntent(null);
      setPromptCreditId(null);
      setVerifyingCreditId(null);
      setQr("");
      setFailedPolls(0);
      clearNotice();
    },
  };
}
