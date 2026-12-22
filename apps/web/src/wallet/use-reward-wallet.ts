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
import { deviceRunsVerifierApp } from "../lib/verifier-device.ts";
import { rewardsData } from "../live/rewards-data.ts";
import {
  rewardAuthorityLost,
  rewardWalletOwner,
  assertRewardCreditOwner,
} from "./private-reward-scope.ts";
import { rewardSummary } from "./reward-status.ts";
import { rewardWalletIdentity } from "./hosted-send.ts";
import {
  isNativeVerifierScheme,
  safeVerifierLaunchUrl,
} from "./established/very-claim-presentation.tsx";
import type {
  ClaimOutcome,
  RewardCredit,
  RewardWalletView,
  VerificationIntent,
} from "../../../../packages/rewards/contracts.ts";
import type { LiveRewardWalletProps } from "./wallet-page-ports.ts";

const TERMINAL_CLAIM_ERROR_CODES = new Set([
  "reward_credit_expired",
  "reward_claim_not_available",
  "reward_verification_expired",
]);
const REWARD_UNAVAILABLE_NOTICE = "This reward is no longer available to claim.";
const OPENING_RECOVERY_NOTICE =
  "That did not open. Press Claim again in a moment.";
/** Longer than the 15 seconds the server gives Very, so its own answer comes first. */
const CODE_REQUEST_LIMIT_MS = 20_000;
const CODE_TIMEOUT_NOTICE = "The code took too long to load.";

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

export function useRewardWalletController(props: LiveRewardWalletProps) {
  // Deliberate snapshot: later changes latch loss through the effect below.
  const capturedSession = untrack(() => props.csrf);
  const data = props.data ?? rewardsData(capturedSession);
  const [view, setView] = createSignal<RewardWalletView | null>(null),
    [credits, setCredits] = createSignal<RewardCredit[]>([]),
    [busy, setBusy] = createSignal(false),
    [notice, setNotice] = createSignal("Loading wallet…"),
    [intent, setIntent] = createSignal<VerificationIntent | null>(null),
    [promptCreditId, setPromptCreditId] = createSignal<string | null>(null),
    [verifyingCreditId, setVerifyingCreditId] = createSignal<string | null>(null),
    [verifierOpened, setVerifierOpened] = createSignal(false),
    [qr, setQr] = createSignal(""),
    [failedPolls, setFailedPolls] = createSignal(0),
    [authorityLost, setAuthorityLost] = createSignal(false);
  let refreshSerial = 0,
    verificationSerial = 0,
    busySerial = 0,
    reloadingAccount = false,
    stopped = false,
    readRequest: AbortController | undefined,
    codeRequest: AbortController | undefined,
    pendingPopup: Window | null = null,
    timer: ReturnType<typeof setTimeout> | undefined;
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
  onCleanup(() => {
    stopped = true;
    invalidateVerification();
    ++busySerial;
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
    setView(null);
    setCredits([]);
    setNotice("Sign in again to view your wallet.");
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
    clearTimeout(timer);
    timer = undefined;
    return verificationSerial;
  }
  function clearClaimVerificationUi() {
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
    if (options?.showNotice !== false) setNotice(REWARD_UNAVAILABLE_NOTICE);
  }
  function handleExpiredCode(creditId: string) {
    history.replaceState(null, "", "/wallet");
    setIntent(null);
    setVerifyingCreditId(null);
    setVerifierOpened(false);
    setQr("");
    if (deviceRunsVerifierApp()) {
      setNotice(
        "Verification expired. Your winnings stay held. Press Claim again.",
      );
      return;
    }
    // Stay on the sheet. Only its New code button asks the server for another.
    setNotice("This code expired. Your winnings stay held.");
    setPromptCreditId(creditId);
  }
  function handleOpeningIntentRecovery(serial: number) {
    if (!currentVerification(serial)) return;
    clearClaimVerificationUi();
    setNotice(OPENING_RECOVERY_NOTICE);
  }
  async function refreshWallet(current = active) {
    if (!current()) return;
    const serial = ++refreshSerial;
    const belongs = () => active() && current() && serial === refreshSerial;
    const superseded = () => active() && current() && serial !== refreshSerial;
    readRequest?.abort();
    const request = new AbortController();
    readRequest = request;
    const lifetime = { signal: request.signal, current: belongs };
    let wallet: RewardWalletView;
    try {
      wallet = await privateRequest(() => data.wallet(lifetime), belongs);
    } catch (error) {
      if (superseded() && !rewardAuthorityLost(error)) return;
      throw error;
    }
    if (!belongs()) return;
    const owner = rewardWalletOwner(wallet);
    const previousOwner = view() ? rewardWalletOwner(view()!) : null;
    if (previousOwner !== null && previousOwner !== owner) {
      loseAuthority();
      if (props.onAccountChanged) props.onAccountChanged();
      else location.replace("/wallet");
      return;
    }
    let rows: RewardCredit[];
    try {
      rows = await privateRequest(
        () => data.credits(owner, lifetime),
        belongs,
      );
    } catch (error) {
      if (superseded() && !rewardAuthorityLost(error)) return;
      throw error;
    }
    if (!belongs()) return;
    rewardSummary(wallet, rows);
    const previous = view();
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
      setView(null);
      setCredits([]);
      setNotice("Account changed. Reloading your wallet…");
      if (props.onAccountChanged) props.onAccountChanged();
      else location.replace("/wallet");
      return;
    }
    setView(wallet);
    setCredits(rows);
    setNotice("");
  }
  async function refresh() {
    const serial = verificationSerial;
    await refreshWallet(() => currentVerification(serial));
  }
  async function perform(action: () => Promise<void>, current = active) {
    if (!current()) return;
    const serial = ++busySerial;
    const ownsBusy = () => current() && serial === busySerial;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      if (ownsBusy() && rewardAuthorityLost(error)) loseAuthority();
      else if (ownsBusy())
        setNotice(
          error instanceof Error
            ? error.message
            : "This step could not complete. Refresh to check again.",
        );
    } finally {
      if (ownsBusy()) setBusy(false);
    }
  }
  async function run(action: () => Promise<void>) {
    if (busy() || !active()) return;
    await perform(action);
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
      next = await data.poll(id);
    } catch (error) {
      if (currentVerification(serial) && rewardAuthorityLost(error)) {
        loseAuthority();
        return;
      }
      if (
        currentVerification(serial) &&
        !deviceRunsVerifierApp() &&
        isExpiredCodeError(error)
      ) {
        handleExpiredCode(creditId);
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
        const failures = failedPolls() + 1;
        setFailedPolls(failures);
        setNotice("Verification is still pending. Your winnings stay held.");
        if (failures >= 5) {
          setNotice(
            "Verification could not be checked. Your winnings stay held. Press Check palm scan to resume this same verification.",
          );
          return;
        }
        timer = setTimeout(() => void poll(id, creditId, serial), 3000);
      }
      return;
    }
    if (!currentVerification(serial)) return;
    if (next.state === "opening") {
      handleOpeningIntentRecovery(serial);
      return;
    }
    setFailedPolls(0);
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
      history.replaceState(null, "", "/wallet");
      setIntent(null);
      setVerifyingCreditId(null);
      setVerifierOpened(false);
      setQr("");
      try {
        await refreshWallet(() => currentVerification(serial));
      } catch (error) {
        if (currentVerification(serial) && rewardAuthorityLost(error)) {
          loseAuthority();
          return;
        }
      }
      if (!currentVerification(serial)) return;
      setNotice(
        "This palm scan is linked to another reward account. Your amount stays held; contact support.",
      );
      return;
    }
    if (next.state === "expired") {
      handleExpiredCode(creditId);
      return;
    }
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
    setFailedPolls(0);
    setIntent(null);
    setVerifyingCreditId(creditId);
    setVerifierOpened(false);
    setQr("");
    setNotice("");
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
            throw Error(
              "This palm verification link is incomplete. Press Claim to start again.",
            );
          }
          let next: VerificationIntent;
          try {
            next = existing ? await data.poll(existing) : await requestCode();
          } catch (error) {
            if (
              currentVerification(serial) &&
              !deviceRunsVerifierApp() &&
              isExpiredCodeError(error)
            ) {
              handleExpiredCode(creditId);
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
            throw error;
          }
          if (!currentVerification(serial)) return;
          if (next.state === "opening") {
            closePopup(handoffWindow);
            handleOpeningIntentRecovery(serial);
            return;
          }
          if (next.state === "expired" && !deviceRunsVerifierApp()) {
            handleExpiredCode(creditId);
            return;
          }
          const safeUrl = safeVerifierLaunchUrl(next.launch_url);
          if (next.state === "pending" && safeUrl) {
            if (isNativeVerifierScheme(safeUrl)) {
              // Never leave an empty about:blank tab open for custom URI schemes
              // when an ordinary browser has no registered native handler.
              closePopup(handoffWindow);
              if (userInitiated) launchNativeVerifierUri(safeUrl);
              setVerifierOpened(false);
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
              }
            } else {
              closePopup(handoffWindow);
              setVerifierOpened(false);
            }
          } else {
            closePopup(handoffWindow);
            setVerifierOpened(false);
          }
          setPromptCreditId(null);
          setIntent(next);
          const returnTo = `/wallet?claim=${encodeURIComponent(creditId)}`;
          history.replaceState(
            null,
            "",
            `/verify/very?purpose=reward_claim&return_to=${encodeURIComponent(returnTo)}&intent=${encodeURIComponent(next.intent_id)}`,
          );
          if (safeUrl) {
            const image = await QRCode.toDataURL(safeUrl, {
              width: 672,
              margin: 2,
            });
            if (!currentVerification(serial)) return;
            setQr(image);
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
        setNotice(
          "Your palm scan could not be used to claim yet. Try verifying again.",
        );
        return;
      }
      await verify(id);
      return;
    }
    history.replaceState(null, "", "/wallet");
    await refreshWallet(() => currentVerification(serial));
    if (!currentVerification(serial)) return;
    if (outcome.outcome === "subject_conflict")
      setNotice("Your amount stays held; contact support.");
    else if (outcome.outcome === "expired")
      setNotice(REWARD_UNAVAILABLE_NOTICE);
  }
  // Solid 2 tracks only the compute phase. Scope loss permanently closes this
  // controller even if a later prop returns to the captured session value.
  createEffect(
    () => props.csrf,
    (session) => {
      if (session !== capturedSession || !session) loseAuthority();
    },
  );
  let initialized = false;
  onSettled(() => {
    if (initialized) return;
    initialized = true;
    void Promise.resolve().then(() =>
      run(async () => {
        const serial = verificationSerial;
        await refresh();
        if (!currentVerification(serial)) return;
        const id = creditFromUrl();
        if (id) {
          if (location.pathname === "/verify/very") await verify(id);
        }
      }),
    );
  });
  return {
    view: () => (active() ? view() : null),
    credits: () => (active() ? credits() : []),
    busy: () => active() && busy(),
    authorityLost: () =>
      authorityLost() || props.csrf !== capturedSession || !capturedSession,
    notice,
    codeTimedOut: () => active() && notice() === CODE_TIMEOUT_NOTICE,
    intent: () => (active() ? intent() : null),
    promptCreditId: () => (active() ? promptCreditId() : null),
    verifyingCreditId: () => (active() ? verifyingCreditId() : null),
    verifierOpened: () => active() && verifierOpened(),
    markVerifierOpened() {
      if (active() && intent()) setVerifierOpened(true);
    },
    startScanPalm(creditId: string) {
      if (busy() || !active()) return;
      let popup: Window | null = null;
      try {
        // A computer shows the QR code instead, so it needs no window to hand off.
        popup =
          deviceRunsVerifierApp() && typeof window.open === "function"
            ? window.open("", "_blank")
            : null;
      } catch {
        popup = null;
      }
      void run(() =>
        verify(creditId, { handoffWindow: popup, userInitiated: true }),
      );
    },
    openClaimPrompt(creditId: string) {
      if (!active()) return;
      setNotice("");
      setPromptCreditId(creditId);
    },
    dismissClaimPrompt() {
      if (!active()) return;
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
      setNotice("");
    },
    qr: () => (active() ? qr() : ""),
    failedPolls,
    summary: () => (active() ? summary() : null),
    refresh,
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
        throw Error("The account or wallet changed. Reopen your wallet.");
      const serial = verificationSerial;
      let result: { outcome: ClaimOutcome; credit: RewardCredit };
      try {
        result = await privateRequest(
          () => data.claim(id),
          () => currentVerification(serial),
        );
      } catch (error) {
        if (
          currentVerification(serial) &&
          isTerminalClaimUnavailableError(error)
        ) {
          await handleTerminalClaimUnavailable(serial, { showNotice: false });
        }
        throw error;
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
      if (currentVerification(serial))
        await refreshWallet(() => currentVerification(serial));
      if (!currentVerification(serial))
        throw Error("The account or wallet changed. Reopen your wallet.");
      return result;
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
      setNotice("");
    },
  };
}
