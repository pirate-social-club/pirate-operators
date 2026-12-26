// Reactive OneAtATime coin Send controller with per-device seen/recovery storage,
// automatic palm-scan handoff on palm_scan_needed, and self-polling status checks
// where look() (/api/coin/send/status) is the sole judge of Sent vs Not sent.
import { createSignal, onCleanup } from "solid-js";
import type { LiveCoinWalletData } from "./coin-wallet-model.ts";
import type { LocaleCode } from "../locale.ts";
import { createCoinPalmController } from "./coin-palm-controller.ts";
import {
  ZERO_HASH,
  fetchCoinSendStatus,
  formatCoinSendTime,
  isValidCoinRecipient,
  newCoinSendPressId,
  parseWholeCoinSendAmount,
  postCoinSendPress,
  readStoredCoinSend,
  writeStoredCoinSend,
  type ActiveCoinPressRecovery,
  type CoinSendApprover,
  type CoinSendRecordView,
  type CoinSendStatusResponse,
  type CoinSendStorageLike,
} from "./coin-send-model.ts";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";

const DEFAULT_POLL_MS = 2_000;

export type CoinSendFlowStep =
  | "closed"
  | "loading"
  | "earlier"
  | "details"
  | "review"
  | "checking"
  | "sent"
  | "not-sent"
  | "unclear";

export interface EarlierSendView {
  readonly what: string;
  readonly to: string;
  readonly amount: number;
  readonly timeLabel: string;
}

export interface SettledSendView {
  readonly what: string;
  readonly to: string;
  readonly amount: number;
}

export interface UnclearSendView {
  readonly what: string;
  readonly txHash: string;
}

export interface CoinSendControllerOptions {
  readonly wallet: () => LiveCoinWalletData | null;
  readonly address: () => string;
  readonly csrf: () => string;
  readonly locale: () => LocaleCode;
  readonly fetcher?: typeof fetch;
  readonly approver?: CoinSendApprover;
  readonly storage?: CoinSendStorageLike | null;
  readonly pollIntervalMs?: number;
  readonly nowMs?: () => number;
  readonly onRefreshWallet: () => void;
  readonly onAccountChanged?: () => void;
}

export function createCoinSendController(options: CoinSendControllerOptions) {
  const [step, setStep] = createSignal<CoinSendFlowStep>("closed", {
    ownedWrite: true,
  });
  const [to, setTo] = createSignal("", { ownedWrite: true });
  const [amount, setAmount] = createSignal("", { ownedWrite: true });
  const [notice, setNotice] = createSignal("", { ownedWrite: true });
  const [submitting, setSubmitting] = createSignal(false, { ownedWrite: true });
  const [earlier, setEarlier] = createSignal<EarlierSendView | null>(null, {
    ownedWrite: true,
  });
  const [settled, setSettled] = createSignal<SettledSendView | null>(null, {
    ownedWrite: true,
  });
  const [unclear, setUnclear] = createSignal<UnclearSendView | null>(null, {
    ownedWrite: true,
  });
  const [notSentAmount, setNotSentAmount] = createSignal<number>(0, {
    ownedWrite: true,
  });

  let serial = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRequest: AbortController | undefined;
  let currentPressId = newCoinSendPressId();
  let activeRecovery: ActiveCoinPressRecovery | null = null;
  let pendingAfterPalm: { press: string; to: string; amount: number } | null =
    null;
  let disposed = false;

  const nowMs = () => (options.nowMs ?? Date.now)();
  const pollMs = () => options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const coinAddress = () => options.wallet()?.coin.address ?? "";

  function readStorage() {
    const addr = options.address();
    const coin = coinAddress();
    if (!addr || !coin) return { seen: ZERO_HASH, activePress: null };
    return readStoredCoinSend(addr, coin, options.storage);
  }

  function saveStorage(patch: {
    seen?: string;
    activePress?: ActiveCoinPressRecovery | null;
  }) {
    const addr = options.address();
    const coin = coinAddress();
    if (!addr || !coin) return;
    const prev = readStoredCoinSend(addr, coin, options.storage);
    writeStoredCoinSend(
      addr,
      coin,
      {
        seen: patch.seen !== undefined ? patch.seen.toLowerCase() : prev.seen,
        activePress:
          patch.activePress !== undefined
            ? patch.activePress
            : prev.activePress,
      },
      options.storage,
    );
  }

  function clearPolling() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
    activeRequest?.abort();
    activeRequest = undefined;
  }

  function extractUnclearView(
    data: CoinSendStatusResponse,
    seenHash: string,
  ): UnclearSendView | null {
    const lastHash = data.lastHash.toLowerCase();
    if (lastHash === ZERO_HASH || lastHash === seenHash.toLowerCase()) {
      return null;
    }
    const recentMatch = data.recent.find(
      (r) => r.what.toLowerCase() === lastHash,
    );
    const isUnclear =
      data.last?.unclear === true ||
      (data.last !== null &&
        (data.last.to === null || data.last.amount === null)) ||
      recentMatch?.status === "unclear";
    if (!isUnclear) return null;
    return {
      what: lastHash,
      txHash: data.last?.txHash ?? recentMatch?.txHash ?? lastHash,
    };
  }

  function extractEarlierView(
    data: CoinSendStatusResponse,
    seenHash: string,
  ): EarlierSendView | null {
    const lastHash = data.lastHash.toLowerCase();
    if (lastHash === ZERO_HASH || lastHash === seenHash.toLowerCase()) {
      return null;
    }
    if (data.last?.unclear === true) return null;
    const recentExact = data.recent.find(
      (r) => r.what.toLowerCase() === lastHash,
    );
    if (recentExact?.status === "unclear") return null;
    const recentMatch = recentExact?.status === "sent" ? recentExact : undefined;
    const toAddr = data.last?.to ?? recentMatch?.to ?? null;
    const coins = data.last?.amount ?? recentMatch?.amount ?? null;
    const at = data.last?.at ?? recentMatch?.sentAt ?? Math.floor(nowMs() / 1000);
    if (!toAddr || !coins) return null;
    return {
      what: lastHash,
      to: toAddr,
      amount: coins,
      timeLabel: formatCoinSendTime(at, nowMs(), options.locale()),
    };
  }

  function recordToRecovery(
    record: CoinSendRecordView,
  ): ActiveCoinPressRecovery {
    return {
      press: record.press,
      to: record.to.toLowerCase(),
      amount: record.amount,
      what: record.what.toLowerCase(),
      before: record.before.toLowerCase(),
      until: record.until,
    };
  }

  function applyStatusResponse(
    gen: number,
    data: CoinSendStatusResponse,
    mode: "open" | "poll",
  ) {
    if (disposed || gen !== serial) return;
    const stored = readStorage();

    // 1. An open checking press (on this device or another) always owns the sheet.
    if (data.open && data.open.status === "checking") {
      activeRecovery = recordToRecovery(data.open);
      saveStorage({ activePress: activeRecovery });
      setStep("checking");
      schedulePoll(gen);
      return;
    }

    // 2. Check whether the press we were tracking just settled.
    const tracked = data.press;
    if (tracked) {
      if (tracked.status === "checking") {
        activeRecovery = recordToRecovery(tracked);
        saveStorage({ activePress: activeRecovery });
        setStep("checking");
        schedulePoll(gen);
        return;
      }
      if (tracked.status === "sent") {
        activeRecovery = null;
        saveStorage({ activePress: null });
        setSettled({
          what: tracked.what.toLowerCase(),
          to: tracked.to,
          amount: tracked.amount,
        });
        setStep("sent");
        options.onRefreshWallet();
        return;
      }
      if (tracked.status === "not_sent") {
        activeRecovery = null;
        saveStorage({ activePress: null });
        setNotSentAmount(tracked.amount);
        setStep("not-sent");
        return;
      }
      if (tracked.status === "unclear") {
        activeRecovery = null;
        saveStorage({ activePress: null });
        setUnclear({
          what: tracked.what.toLowerCase(),
          txHash: tracked.txHash ?? tracked.what.toLowerCase(),
        });
        setStep("unclear");
        options.onRefreshWallet();
        return;
      }
    }

    // If we were polling an active press and the server didn't return a record
    // for it yet, check if `lastHash` already matches our tracked `what`.
    if (mode === "poll" && activeRecovery) {
      if (data.lastHash.toLowerCase() === activeRecovery.what.toLowerCase()) {
        const done = activeRecovery;
        activeRecovery = null;
        saveStorage({ activePress: null });
        if (
          data.last?.unclear === true ||
          (data.last !== null &&
            (data.last.to === null || data.last.amount === null))
        ) {
          setUnclear({
            what: done.what,
            txHash: data.last?.txHash ?? done.what,
          });
          setStep("unclear");
        } else {
          setSettled({ what: done.what, to: done.to, amount: done.amount });
          setStep("sent");
        }
        options.onRefreshWallet();
        return;
      }
      schedulePoll(gen);
      return;
    }

    // 3. No open send: if this device has not confirmed an unclear finalized
    // transaction yet, show "Check your wallet’s history" before allowing a new send.
    const unseenUnclear = extractUnclearView(data, stored.seen);
    if (unseenUnclear) {
      activeRecovery = null;
      saveStorage({ activePress: null });
      setUnclear(unseenUnclear);
      setStep("unclear");
      return;
    }

    // Otherwise if this device has not shown the latest completed send yet,
    // show Screen 1 ("Sent earlier") first.
    const unseen = extractEarlierView(data, stored.seen);
    if (unseen) {
      activeRecovery = null;
      saveStorage({ activePress: null });
      setEarlier(unseen);
      setStep("earlier");
      return;
    }

    // 4. Clean start: open the Send form.
    activeRecovery = null;
    saveStorage({ activePress: null });
    setNotice("");
    setStep("details");
  }

  function schedulePoll(gen: number, delayMs?: number) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      void pollStatus(gen);
    }, delayMs ?? pollMs());
  }

  async function pollStatus(gen: number) {
    if (disposed || gen !== serial || step() !== "checking") return;
    const request = new AbortController();
    activeRequest = request;
    const rec = activeRecovery ?? readStorage().activePress;
    const res = await fetchCoinSendStatus({
      account: options.address(),
      csrf: options.csrf(),
      ...(rec
        ? {
            press: rec.press,
            recovery: {
              to: rec.to,
              amount: rec.amount,
              what: rec.what,
              before: rec.before,
              until: rec.until,
            },
          }
        : {}),
      signal: request.signal,
      fetcher: options.fetcher,
    });
    if (disposed || gen !== serial || request.signal.aborted) return;
    if (!res.ok) {
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      // Network hiccup or rate limit while checking: keep waiting and ask again.
      const backoff =
        res.retryAfterSeconds !== undefined
          ? Math.max(pollMs(), res.retryAfterSeconds * 1000)
          : undefined;
      schedulePoll(gen, backoff);
      return;
    }
    applyStatusResponse(gen, res.data, "poll");
  }

  const palm = createCoinPalmController({
    account: options.address,
    csrf: options.csrf,
    locale: options.locale,
    fetcher: options.fetcher,
    pollIntervalMs: options.pollIntervalMs,
    onAccountChanged: options.onAccountChanged,
    onVerified: () => {
      options.onRefreshWallet();
      const pending = pendingAfterPalm;
      pendingAfterPalm = null;
      if (pending) {
        currentPressId = pending.press;
        setTo(pending.to);
        setAmount(String(pending.amount));
        setStep("review");
        void submitReview();
      } else {
        void openSend();
      }
    },
  });

  async function openSend() {
    if (!options.wallet()) return;
    const gen = ++serial;
    clearPolling();
    palm.close();
    pendingAfterPalm = null;
    setNotice("");
    setSubmitting(false);
    setEarlier(null);
    setSettled(null);
    setUnclear(null);

    const stored = readStorage();
    activeRecovery = stored.activePress;
    if (activeRecovery) {
      // Reopening Send while checking returns immediately to Checking without
      // flashing the Send form.
      setStep("checking");
    } else {
      currentPressId = newCoinSendPressId();
      setStep("loading");
    }

    const request = new AbortController();
    activeRequest = request;
    const res = await fetchCoinSendStatus({
      account: options.address(),
      csrf: options.csrf(),
      ...(activeRecovery
        ? {
            press: activeRecovery.press,
            recovery: {
              to: activeRecovery.to,
              amount: activeRecovery.amount,
              what: activeRecovery.what,
              before: activeRecovery.before,
              until: activeRecovery.until,
            },
          }
        : {}),
      signal: request.signal,
      fetcher: options.fetcher,
    });
    if (disposed || gen !== serial || request.signal.aborted) return;

    if (!res.ok) {
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      if (activeRecovery) {
        schedulePoll(gen);
        return;
      }
      setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
      setStep("details");
      return;
    }

    applyStatusResponse(gen, res.data, "open");
  }

  function close() {
    serial += 1;
    clearPolling();
    pendingAfterPalm = null;
    setSubmitting(false);
    setNotice("");
    // On "sent", the member has already seen the Sent confirmation; mark it seen
    // so closing via desktop close icon/Escape doesn't re-show "Sent earlier".
    // On "earlier", Close must NOT mark seen (per TEXTS.md).
    const done = step() === "sent" ? settled() : null;
    if (done) {
      saveStorage({ seen: done.what, activePress: null });
    }
    setStep("closed");
  }

  function markEarlierSeenAndNewSend() {
    const prev = earlier();
    if (prev) {
      saveStorage({ seen: prev.what, activePress: null });
    }
    setEarlier(null);
    setTo("");
    setAmount("");
    setNotice("");
    currentPressId = newCoinSendPressId();
    setStep("details");
  }

  function markSentSeenAndDone() {
    const done = settled();
    if (done) {
      saveStorage({ seen: done.what, activePress: null });
    }
    serial += 1;
    clearPolling();
    setSettled(null);
    setStep("closed");
  }

  function markSentSeenAndNewSend() {
    const done = settled();
    if (done) {
      saveStorage({ seen: done.what, activePress: null });
    }
    setSettled(null);
    setTo("");
    setAmount("");
    setNotice("");
    currentPressId = newCoinSendPressId();
    setStep("details");
  }

  function markUnclearSeenAndDone() {
    const item = unclear();
    if (item) {
      saveStorage({ seen: item.what, activePress: null });
    }
    serial += 1;
    clearPolling();
    setUnclear(null);
    setStep("closed");
  }

  function markUnclearSeenAndNewSend() {
    const item = unclear();
    if (item) {
      saveStorage({ seen: item.what, activePress: null });
    }
    setUnclear(null);
    setTo("");
    setAmount("");
    setNotice("");
    currentPressId = newCoinSendPressId();
    setStep("details");
  }

  function tryAgainAfterNotSent() {
    setNotice("");
    currentPressId = newCoinSendPressId();
    setStep("details");
  }

  function goToReview() {
    setNotice("");
    const recipient = to().trim();
    const wholeAmount = parseWholeCoinSendAmount(amount());
    if (!isValidCoinRecipient(recipient, options.address()) || wholeAmount < 1) {
      return;
    }
    setStep("review");
  }

  async function submitReview() {
    if (submitting()) return;
    const recipient = to().trim();
    const wholeAmount = parseWholeCoinSendAmount(amount());
    if (!isValidCoinRecipient(recipient, options.address()) || wholeAmount < 1) {
      setStep("details");
      return;
    }
    if (!options.approver) {
      // MOSS opening is deliberately not wired in part 4a; never open MOSS.
      setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
      return;
    }

    const gen = ++serial;
    clearPolling();
    setSubmitting(true);
    setNotice("");

    const stored = readStorage();
    const request = new AbortController();
    activeRequest = request;
    const res = await postCoinSendPress({
      account: options.address(),
      csrf: options.csrf(),
      press: currentPressId,
      to: recipient,
      amount: wholeAmount,
      seen: stored.seen,
      signal: request.signal,
      fetcher: options.fetcher,
    });
    if (disposed || gen !== serial || request.signal.aborted) return;
    setSubmitting(false);

    if (!res.ok) {
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      if (res.code === "palm_scan_needed") {
        pendingAfterPalm = {
          press: currentPressId,
          to: recipient,
          amount: wholeAmount,
        };
        setStep("closed");
        palm.begin();
        return;
      }
      if (res.code === "payment_open" || res.code === "payment_unseen") {
        // Sync directly from server look() state.
        void openSend();
        return;
      }
      if (res.code === "rest_later") {
        options.onRefreshWallet();
        setNotice(coinWalletMessage(options.locale(), "sendRestLater"));
        setStep("details");
        return;
      }
      if (
        res.code === "coin_delivery_paused" ||
        res.code === "coin_delivery_held"
      ) {
        setNotice(coinWalletMessage(options.locale(), "sendPaused"));
        return;
      }
      setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
      return;
    }

    const record = res.data;
    if (record.status === "sent") {
      activeRecovery = null;
      saveStorage({ activePress: null });
      setSettled({
        what: record.what.toLowerCase(),
        to: record.to,
        amount: record.amount,
      });
      setStep("sent");
      options.onRefreshWallet();
      return;
    }
    if (record.status === "not_sent") {
      activeRecovery = null;
      saveStorage({ activePress: null });
      setNotSentAmount(record.amount);
      setStep("not-sent");
      return;
    }
    if (record.status === "unclear") {
      activeRecovery = null;
      saveStorage({ activePress: null });
      setUnclear({
        what: record.what.toLowerCase(),
        txHash: record.txHash ?? record.what.toLowerCase(),
      });
      setStep("unclear");
      options.onRefreshWallet();
      return;
    }

    // Store recovery tuple BEFORE handing calls to the wallet/MOSS double.
    // From this point on, ONLY look() (/api/coin/send/status) judges Sent vs Not sent.
    activeRecovery = recordToRecovery(record);
    saveStorage({ activePress: activeRecovery });
    setStep("checking");
    schedulePoll(gen);

    const approver = options.approver;
    void Promise.resolve()
      .then(() =>
        approver({
          chainId: record.chainId,
          wallet: record.wallet,
          calls: record.calls,
        }),
      )
      .catch(() => {
        // Ignored on purpose: a lost, dropped, or cancelled answer from the
        // wallet never decides Not sent; look() is the sole judge.
      })
      .finally(() => {
        if (!disposed && gen === serial && step() === "checking") {
          void pollStatus(gen);
        }
      });
  }

  onCleanup(() => {
    disposed = true;
    serial += 1;
    clearPolling();
  });

  return {
    step,
    to,
    setTo,
    amount,
    setAmount,
    notice,
    submitting,
    earlier,
    settled,
    unclear,
    notSentAmount,
    palm,
    openSend,
    close,
    goToReview,
    backToDetails: () => {
      setNotice("");
      setStep("details");
    },
    submitReview,
    markEarlierSeenAndNewSend,
    markSentSeenAndDone,
    markSentSeenAndNewSend,
    markUnclearSeenAndDone,
    markUnclearSeenAndNewSend,
    tryAgainAfterNotSent,
  };
}

export type CoinSendController = ReturnType<typeof createCoinSendController>;
