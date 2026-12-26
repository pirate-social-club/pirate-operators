// Reconcile all saved presses against one snapshot before advancing a review.
import { createSignal, onCleanup } from "solid-js";
import type { LiveCoinWalletData } from "./coin-wallet-model.ts";
import type { LocaleCode } from "../locale.ts";
import { formatWholeCoins } from "../ui/coin-format.ts";
import { createCoinPalmController } from "./coin-palm-controller.ts";
import {
  MAX_UNRESOLVED_PRESSES,
  TESTNET_ONE_AT_A_TIME_ADDRESS,
  coinSendStorage,
  ZERO_HASH,
  fetchCoinSendStatus,
  formatCoinSendTime,
  isValidCoinRecipient,
  newCoinSendNonce,
  parseWholeCoinSendAmount,
  postCoinSendPress,
  readStoredCoinSend,
  refusedCoinRecipientsForWallet,
  updateStoredCoinSend,
  verifyPreparedCoinSend,
  type CoinSendApprover,
  type CoinSendPaymentSnapshot,
  type CoinSendPressOutcome,
  type CoinSendStatusResponse,
  type CoinSendPrepareResponse,
  type StoredCoinSendState,
  type CoinSendStorageLike,
  type StoredCoinPress,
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
  readonly finalized: boolean;
}

export interface UnclearSendView {
  readonly what: string;
  readonly txHash: string | null;
  readonly blockNumber: string;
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
  const [checkingSlow, setCheckingSlow] = createSignal(false, {
    ownedWrite: true,
  });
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
  const [notSentMessage, setNotSentMessage] = createSignal<string>("", {
    ownedWrite: true,
  });

  const storage = coinSendStorage(options.storage);
  const read = () => readStoredCoinSend(options.address(), coinAddress(), storage);
  const nowMs = () => (options.nowMs ?? Date.now)();
  const pollMs = () => options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const coinAddress = () => options.wallet()?.coin.address ?? "";
  const identity = () => [options.address(), coinAddress()].join(":").toLowerCase();
  const message = (key: Parameters<typeof coinWalletMessage>[1]) =>
    coinWalletMessage(options.locale(), key);

  let serial = 0;
  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRequest: AbortController | undefined;
  let reviewShown = ZERO_HASH;
  let headGone = false;
  let session = "";
  let review: ReturnType<typeof freezeReview> = null;

  function freezeReview() {
    const wallet = options.wallet();
    const recipient = to().trim().toLowerCase();
    const value = parseWholeCoinSendAmount(amount());
    if (!wallet || !wallet.coin.communityId || !wallet.coin.pool ||
        !/^0x[0-9a-f]{40}$/i.test(wallet.coin.pool) || /^0x0{40}$/i.test(wallet.coin.pool) ||
        wallet.chainId !== 6343 || wallet.wallet.toLowerCase() !== options.address().toLowerCase() ||
        !isValidCoinRecipient(to(), wallet.wallet, refusedCoinRecipientsForWallet(wallet)) ||
        value < 1) return null;
    return {
      wallet: wallet.wallet, chainId: wallet.chainId, coin: wallet.coin.address,
      communityId: wallet.coin.communityId,
      contract: wallet.coin.oneAtATime ?? TESTNET_ONE_AT_A_TIME_ADDRESS,
      pool: wallet.coin.pool, to: recipient, amount: value, before: reviewShown,
      nonce: newCoinSendNonce(),
    };
  }

  function cancel() {
    clearTimeout(pollTimer);
    activeRequest?.abort();
    activeRequest = undefined;
    setSubmitting(false);
    return ++serial;
  }

  function current(gen: number) {
    return !disposed && gen === serial && session === identity();
  }

  function schedule(gen: number, delay = pollMs()) {
    clearTimeout(pollTimer);
    if (current(gen) && step() !== "closed") {
      pollTimer = setTimeout(() => void poll(gen), delay);
    }
  }

  function startDetails(shown: string, clear = false) {
    reviewShown = shown;
    review = null;
    headGone = false;
    setNotice("");
    setNotSentMessage("");
    if (clear) {
      setTo("");
      setAmount("");
    }
    setStep("details");
  }

  function showPayment(payment: CoinSendPaymentSnapshot, own: boolean) {
    if (payment.status === "checking") {
      setCheckingSlow(true);
      setStep("checking");
    } else if (payment.status === "unclear") {
      setUnclear(payment);
      setStep("unclear");
    } else if (own) {
      setSettled(payment);
      setStep("sent");
    } else {
      setEarlier({
        ...payment,
        timeLabel: formatCoinSendTime(payment.at, nowMs(), options.locale()),
      });
      setStep("earlier");
    }
  }

  function showAbsent(amount: number, gone: boolean) {
    headGone = gone;
    setNotSentAmount(amount);
    setNotSentMessage(amount ? "" : message("notSentHeadGone"));
    setStep("not-sent");
  }

  function targets(state: StoredCoinSendState) {
    return Object.values(state.presses).map(({ what, before, until, to, amount, acknowledged }) =>
      ({ what, before, until, to, amount, acknowledged }));
  }

  // Apply only answers for the exact records sent with this request. If a
  // second tab added a press in the meantime, ask again before any handoff.
  async function accept(
    gen: number,
    sent: StoredCoinSendState,
    answer: CoinSendStatusResponse | CoinSendPrepareResponse,
    expected?: NonNullable<typeof review>,
  ) {
    if (!/^\d{1,30}$/.test(answer.blockNumber) || !answer.results) return false;
    let accepted = false;
    let refresh = false;
    let handoff = false;
    let keepPolling = false;
    let display: (() => void) | undefined;
    await updateStoredCoinSend(options.address(), coinAddress(), storage, (state) => {
      if (!current(gen) || BigInt(answer.blockNumber) < BigInt(state.maxBlock) ||
          BigInt(answer.blockNumber) < BigInt(sent.maxBlock)) return null;
      if ("head" in answer && state.seen !== sent.seen) return null;
      const presses = { ...state.presses };
      let seen = state.seen;
      let paid: CoinSendPaymentSnapshot | undefined;
      let waiting: StoredCoinPress | undefined;
      let absent: StoredCoinPress | undefined;
      let replaced: Extract<CoinSendPressOutcome, { status: "replaced" }> | undefined;
      for (const press of Object.values(presses)) {
        const { what } = press;
        const out = answer.results[what];
        if (!sent.presses[what] || !out || out.what !== what ||
            typeof out.finalized !== "boolean" || (press.finalized && !out.finalized)) return null;
        const wasSent = press.reported === "sent";
        if (out.status === "sent" || out.status === "unclear") {
          if (out.status === "sent" &&
              (typeof out.to !== "string" || out.to.toLowerCase() !== press.to || out.amount !== press.amount ||
               out.before !== press.before || out.until !== press.until)) return null;
          if (!wasSent || (out.finalized && !press.finalized)) refresh = true;
          const acknowledged = wasSent && press.acknowledged && out.status === "sent";
          if (acknowledged && out.finalized) delete presses[what];
          else presses[what] = { ...press, reported: "sent", finalized: out.finalized,
            acknowledged: Boolean(acknowledged) };
          if (!acknowledged) paid ??= out;
          continue;
        }
        if (wasSent) {
          refresh = true;
          if (seen === what) seen = press.before;
        }
        if (out.status === "checking") {
          waiting ??= press;
        } else if (out.status === "not_sent" || out.status === "replaced") {
          if (wasSent || press.reported === "checking" ||
              (out.status === "replaced" && press.reported !== "replaced")) {
            absent = press;
            if (out.status === "replaced") replaced = out;
          }
        } else return null;
        if (out.finalized) delete presses[what];
        else presses[what] = { ...press, reported: out.status, acknowledged: false };
      }

      // A rediscovered payment takes precedence over the retry and the
      // account head, even when a later payment came from another device.
      if (paid) {
        display = () => showPayment(paid, true);
      } else if (waiting) {
        const check = answer.results[waiting.what];
        const slow = check?.status === "checking" && check.waitingForFinality;
        display = () => {
          setCheckingSlow(Boolean(slow || answer.blockTime > waiting.until));
          setStep("checking");
        };
      } else if (replaced && replaced.replacedBy.status !== "none") {
        const winner = replaced.replacedBy;
        display = () => showPayment(winner, false);
      } else if (absent) {
        display = () => showAbsent(absent.amount, replaced?.replacedBy.status === "none");
      } else if ("kind" in answer && answer.kind === "prepared") {
        const wallet = options.wallet();
        if (!expected || !wallet || wallet.coin.pool !== expected.pool ||
            wallet.coin.communityId !== expected.communityId ||
            wallet.chainId !== expected.chainId || wallet.wallet.toLowerCase() !== expected.wallet.toLowerCase() ||
            !verifyPreparedCoinSend({ prepared: answer, expected }) ||
            presses[answer.what] || Object.keys(presses).length >= MAX_UNRESOLVED_PRESSES) return null;
        presses[answer.what] = {
          what: answer.what, before: answer.before, until: answer.until, to: expected.to,
          amount: expected.amount, calls: answer.calls, reported: "checking",
        };
        handoff = true;
        display = () => {
          setCheckingSlow(false);
          setStep("checking");
        };
      } else {
        const head = "head" in answer ? answer.head : answer;
        if (!head || head.kind === "checking") return null;
        if (head.kind === "unseen" || head.kind === "prior_went") {
          display = () => showPayment(head.payment, head.kind === "prior_went");
          keepPolling = head.payment.status === "checking";
        } else if (head.kind === "none") {
          display = () => showAbsent(0, true);
        } else if (head.kind === "ready") {
          if (step() === "loading" || step() === "checking") {
            display = () => startDetails(seen);
          }
        } else return null;
      }
      accepted = true;
      keepPolling ||= Object.values(presses).some((p) => !p.finalized);
      return { seen, maxBlock: answer.blockNumber, presses };
    });
    if (!current(gen) || !accepted) return false;
    display?.();
    if (refresh) options.onRefreshWallet();
    if (keepPolling) schedule(gen);
    if (handoff && "kind" in answer && answer.kind === "prepared") {
      // Persisted before the double is called. Its answer never settles a press.
      const approver = options.approver!;
      void Promise.resolve().then(() => approver({
        wallet: answer.wallet, chainId: answer.chainId, calls: answer.calls,
      })).catch(() => {}).finally(() => {
        if (current(gen) && step() === "checking" && !activeRequest) schedule(gen, 0);
      });
    }
    return true;
  }

  async function poll(gen: number) {
    if (!current(gen) || activeRequest) return;
    clearTimeout(pollTimer);
    const snapshot = read();
    const request = new AbortController();
    activeRequest = request;
    try {
      const response = await fetchCoinSendStatus({
        account: options.address(), csrf: options.csrf(), shown: snapshot.seen,
        minBlock: snapshot.maxBlock, presses: targets(snapshot),
        signal: request.signal, fetcher: options.fetcher,
      });
      if (!current(gen)) return;
      if (response.ok && await accept(gen, snapshot, response.data)) return;
      if (!response.ok && response.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      if (step() === "loading" || step() === "checking") {
        setCheckingSlow(true);
        setStep("checking");
      }
      schedule(gen, Math.max(pollMs(), response.ok ? 0 : (response.retryAfterSeconds ?? 0) * 1000));
    } finally {
      if (activeRequest === request) activeRequest = undefined;
    }
  }

  const palm = createCoinPalmController({
    account: options.address, csrf: options.csrf, locale: options.locale,
    fetcher: options.fetcher, pollIntervalMs: options.pollIntervalMs,
    onAccountChanged: options.onAccountChanged,
    onVerified: () => {
      options.onRefreshWallet();
      if (review && session === identity()) {
        setStep("review");
        void submitReview(true);
      } else void openSend();
    },
  });

  async function openSend() {
    if (!options.wallet()) return;
    const gen = cancel();
    session = identity();
    palm.close();
    review = null;
    headGone = false;
    setNotice("");
    setNotSentMessage("");
    setCheckingSlow(false);
    setEarlier(null);
    setSettled(null);
    setUnclear(null);
    setStep("loading");
    await poll(gen);
  }

  async function acknowledge(what: string | undefined, next: boolean, clear = true) {
    const gen = cancel();
    if (!next) setStep("closed");
    if (!current(gen)) return;
    if (what !== undefined) {
      await updateStoredCoinSend(options.address(), coinAddress(), storage, (state) => {
        const presses = { ...state.presses };
        const press = presses[what];
        if (press?.reported === "sent") {
          if (press.finalized) delete presses[what];
          else presses[what] = { ...press, acknowledged: true };
        }
        return { ...state, seen: what, presses };
      });
    }
    if (next && current(gen)) {
      const state = read();
      startDetails(what ?? state.seen, clear);
      if (Object.keys(state.presses).length) schedule(gen);
    }
  }

  function close() {
    const what = step() === "not-sent" && headGone ? ZERO_HASH : undefined;
    void acknowledge(what, false);
  }

  async function goToReview() {
    if (step() !== "details") return;
    setNotice("");
    if (Object.keys(read().presses).length >= MAX_UNRESOLVED_PRESSES) {
      await poll(serial);
      if (step() !== "details") return;
      if (Object.keys(read().presses).length >= MAX_UNRESOLVED_PRESSES) {
        setNotice(message("sendWaitPriorFinal"));
        return;
      }
    }
    review = freezeReview();
    if (!review) {
      setNotice(message("sendUnavailable"));
      return;
    }
    setStep("review");
  }

  async function submitReview(resuming = false) {
    if (submitting() || (!resuming && step() !== "review") || !review || session !== identity()) return;
    const expected = review;
    const wallet = options.wallet();
    if (!options.approver || !wallet || wallet.coin.pool !== expected.pool ||
        wallet.coin.communityId !== expected.communityId || wallet.chainId !== expected.chainId ||
        !isValidCoinRecipient(expected.to, options.address(), refusedCoinRecipientsForWallet(wallet))) {
      setNotice(message("sendUnavailable"));
      return;
    }
    const snapshot = read();
    if (Object.keys(snapshot.presses).length >= MAX_UNRESOLVED_PRESSES) {
      setNotice(message("sendWaitPriorFinal"));
      setStep("details");
      return;
    }
    const gen = cancel();
    const request = new AbortController();
    activeRequest = request;
    setSubmitting(true);
    setNotice("");
    try {
      const res = await postCoinSendPress({
        account: options.address(), csrf: options.csrf(), to: expected.to,
        amount: expected.amount, shown: expected.before, nonce: expected.nonce,
        minBlock: snapshot.maxBlock, presses: targets(snapshot),
        signal: request.signal, fetcher: options.fetcher,
      });
      if (!current(gen)) return;
      if (res.ok) {
        if (!await accept(gen, snapshot, res.data, expected)) setNotice(message("sendUnavailable"));
        return;
      }
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      if (res.code === "palm_scan_needed") {
        setStep("closed");
        palm.begin();
        return;
      }
      if (res.code === "presses_full") {
        setNotice(message("sendWaitPriorFinal"));
        setStep("details");
        return;
      }
      const paused = res.code === "coin_delivery_paused" || res.code === "coin_delivery_held";
      if (res.code === "rest_later" || paused || res.code === "delivery_slow") {
        const coins = res.onChainCoins ?? 0;
        const reason = paused ? "paused" : res.reason ?? res.ready?.reason;
        const key = res.code === "delivery_slow" ? "sendDeliverySlow" :
          reason === "paused" ? "sendDeliveryPaused" :
          reason === "empty" ? "sendSupplyEmpty" :
          reason === "daily_cap" ? "sendRestLater" : "sendNotReady";
        if (coins > 0) setAmount(String(coins));
        setNotice(coinWalletMessage(options.locale(), coins > 0 ? `${key}WithCoins` : key, {
          amount: formatWholeCoins(coins), symbol: wallet.coin.symbol,
        }));
        if (res.code !== "delivery_slow") options.onRefreshWallet();
        setStep("details");
        return;
      }
      setNotice(message("sendUnavailable"));
    } finally {
      if (activeRequest === request) activeRequest = undefined;
      if (current(gen)) {
        setSubmitting(false);
        if (step() !== "closed" && Object.values(read().presses).some((p) => !p.finalized)) {
          schedule(gen);
        }
      }
    }
  }

  onCleanup(() => {
    disposed = true;
    cancel();
  });

  return {
    step, to, setTo, amount, setAmount, notice, submitting, checkingSlow,
    earlier, settled, unclear, notSentAmount, notSentMessage, palm, openSend,
    close, goToReview, submitReview: () => submitReview(),
    backToDetails: () => {
      setNotice("");
      setStep("details");
    },
    markEarlierSeenAndNewSend: () => void acknowledge(earlier()?.what, true),
    markSentSeenAndDone: () => void acknowledge(settled()?.what, false),
    markSentSeenAndNewSend: () => void acknowledge(settled()?.what, true),
    markUnclearSeenAndDone: () => void acknowledge(unclear()?.what, false),
    markUnclearSeenAndNewSend: () => void acknowledge(unclear()?.what, true),
    tryAgainAfterNotSent: () => void acknowledge(headGone ? ZERO_HASH : undefined, true, false),
  };
}

export type CoinSendController = ReturnType<typeof createCoinSendController>;
