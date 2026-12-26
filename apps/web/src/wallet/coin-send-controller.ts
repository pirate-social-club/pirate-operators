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
  sameCoinSendResult,
  updateStoredCoinSend,
  verifyPreparedCoinSend,
  type CoinApiResult,
  type CoinSendApprover,
  type CoinSendPaymentSnapshot,
  type CoinSendStatusResponse,
  type CoinSendPrepareResponse,
  type StoredCoinSendState,
  type CoinSendStorageLike,
  type StoredCoinPress,
} from "./coin-send-model.ts";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";

const DEFAULT_POLL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 30_000;

// Bound both fetch and body consumption, even if a stream ignores abort.
async function boundedRequest<T>(request: AbortController, result: Promise<CoinApiResult<T>>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<CoinApiResult<T>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, status: 0, code: "send_timeout" });
      request.abort();
    }, REQUEST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([result, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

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
  readonly original?: StoredCoinPress;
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
  readonly original?: StoredCoinPress;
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
  let receipt: { what: string; seen: string; press?: StoredCoinPress } | undefined;
  let failure: { press?: StoredCoinPress; gone: boolean; seen: string } | undefined;
  let retry: StoredCoinPress | undefined;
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
    receipt = undefined;
    reviewShown = shown;
    review = null;
    failure = undefined;
    retry = undefined;
    setNotice("");
    setNotSentMessage("");
    if (clear) {
      setTo("");
      setAmount("");
    }
    setStep("details");
  }

  function showPayment(payment: CoinSendPaymentSnapshot, own: boolean, seen: string, press?: StoredCoinPress) {
    receipt = payment.status === "checking" ? undefined : { what: payment.what, seen, press };
    const original = press?.reported === "replaced" ? press : undefined;
    failure = undefined;
    retry = undefined;
    if (payment.status === "checking") {
      setCheckingSlow(true);
      setStep("checking");
    } else if (payment.status === "unclear") {
      setUnclear({ ...payment, original });
      setStep("unclear");
    } else if (own) {
      setSettled(payment);
      setStep("sent");
    } else {
      setEarlier({
        ...payment, original,
        timeLabel: formatCoinSendTime(payment.at, nowMs(), options.locale()),
      });
      setStep("earlier");
    }
  }

  function showAbsent(seen: string, gone: boolean, press?: StoredCoinPress) {
    receipt = undefined;
    failure = { press, seen, gone };
    retry = undefined;
    const amount = press?.amount ?? 0;
    setNotSentAmount(amount);
    setNotSentMessage(amount ? "" : message("notSentHeadGone"));
    setStep("not-sent");
  }

  // A winner can be shared by several corrections. Only the original press
  // and the acknowledgement visible with this receipt authorize a dismissal.
  function staleReceipt(state: StoredCoinSendState) {
    if (!receipt) return false;
    if (receipt.seen !== state.seen) return true;
    const original = receipt.press;
    if (!original) return false;
    const saved = state.presses[original.what];
    return !saved || !sameCoinSendResult(saved, original) ||
      (original.reported === "replaced" ? !saved.noticePending : Boolean(saved.acknowledged));
  }

  function staleRetry(state: StoredCoinSendState) {
    if (failure && failure.seen !== state.seen) return true;
    const original = failure?.press ?? retry;
    if (!original) return false;
    if (retry && reviewShown !== state.seen) return true;
    const saved = state.presses[original.what];
    if (!saved) return !(retry && retry.finalized);
    return !sameCoinSendResult(saved, original) || Boolean(saved.noticePending) !== Boolean(original.noticePending);
  }

  function targets(state: StoredCoinSendState) {
    // Two isolated stores can recover more than one request can carry.
    // Drain a bounded batch before opening the form or preparing a new press.
    return Object.values(state.presses).slice(0, MAX_UNRESOLVED_PRESSES)
      .map(({ what, before, until, to, amount, acknowledged }) =>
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
      const stale = staleRetry(state);
      if (expected && stale) return null;
      const presses = { ...state.presses };
      let seen = state.seen;
      let paid: CoinSendPaymentSnapshot | undefined;
      let waiting: StoredCoinPress | undefined;
      let absent: StoredCoinPress | undefined;
      const reversed = new Map<string, string>();
      const batch = new Set(targets(sent).map((target) => target.what));
      let partial = false;
      for (const press of Object.values(presses)) {
        if (!sent.presses[press.what]) return null;
        if (!batch.has(press.what)) {
          partial = true;
          continue;
        }
        const { what } = press;
        const out = answer.results[what];
        if (!out || out.what !== what ||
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
            noticePending: false, replacement: undefined, acknowledged: Boolean(acknowledged) };
          if (!acknowledged) paid ??= out;
          continue;
        }
        // A missing read proves neither reversal nor a new outcome.
        if (out.status === "checking") {
          waiting ??= press;
          continue;
        }
        if (wasSent) {
          refresh = true;
          reversed.set(what, press.before);
        }
        if (out.status !== "not_sent" && out.status !== "replaced") return null;
        const replacement = out.status === "replaced" ? out.lastHash : undefined;
        // Retain each correction until its own dismissal, including after
        // finality. A different winner (or its disappearance) is a new result.
        const noticePending = press.noticePending || press.reported !== out.status ||
          press.replacement !== replacement;
        const updated = { ...press, reported: out.status, acknowledged: false,
          noticePending, replacement, finalized: out.finalized };
        if (noticePending) absent ??= updated;
        if (out.finalized && !noticePending) delete presses[what];
        else presses[what] = updated;
      }
      while (reversed.has(seen)) {
        const prior = reversed.get(seen)!;
        reversed.delete(seen);
        seen = prior;
      }

      // A rediscovered payment takes precedence over the retry and the
      // account head, even when a later payment came from another device.
      if (paid) {
        display = () => showPayment(paid, true, seen, presses[paid.what]);
      } else if (waiting) {
        const check = answer.results[waiting.what];
        const slow = check?.status === "checking" && check.waitingForFinality;
        display = () => {
          setCheckingSlow(Boolean(slow || answer.blockTime > waiting.until));
          setStep("checking");
        };
      } else if (absent) {
        const result = answer.results[absent.what];
        const winner = result?.status === "replaced" ? result.replacedBy : undefined;
        display = winner && winner.status !== "none"
          ? () => showPayment(winner, false, seen, absent)
          : () => showAbsent(seen, winner?.status === "none", absent);
      } else if (partial) {
        keepPolling = true;
        display = () => {
          setCheckingSlow(true);
          setStep("checking");
        };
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
          retry = undefined;
          setCheckingSlow(false);
          setStep("checking");
        };
      } else {
        const head = "head" in answer ? answer.head : answer;
        if (!head || head.kind === "checking") return null;
        if (head.kind === "unseen" || head.kind === "prior_went") {
          display = () => showPayment(head.payment, head.kind === "prior_went", seen);
          keepPolling = !head.payment.finalized;
        } else if (head.kind === "none") {
          display = () => showAbsent(seen, true);
        } else if (head.kind === "ready") {
          // An outstanding receipt tied to a press would have been selected
          // above. Ready also supersedes a vanished, untracked account head.
          if (receipt || stale || step() === "loading" || step() === "checking") {
            display = () => startDetails(seen, true);
          }
        } else return null;
      }
      accepted = true;
      keepPolling ||= Object.values(presses).some((p) => !p.finalized);
      return { seen, maxBlock: answer.blockNumber, presses };
    });
    if (!current(gen) || !accepted) return false;
    // A final negative answer may retire the original while its retry is
    // being edited. Only this exact observation permits a missing record.
    if (retry && sent.presses[retry.what]) {
      const result = answer.results[retry.what];
      if (result?.status === "not_sent" && result.finalized) retry = { ...retry, finalized: true };
    }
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
    if (staleReceipt(snapshot) || (failure && staleRetry(snapshot))) {
      setCheckingSlow(true);
      setStep("checking");
    }
    const request = new AbortController();
    activeRequest = request;
    try {
      const response = await boundedRequest(request, fetchCoinSendStatus({
        account: options.address(), csrf: options.csrf(), shown: snapshot.seen,
        minBlock: snapshot.maxBlock, presses: targets(snapshot),
        signal: request.signal, fetcher: options.fetcher,
      }));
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
    receipt = undefined;
    review = null;
    failure = undefined;
    retry = undefined;
    setNotice("");
    setNotSentMessage("");
    setCheckingSlow(false);
    setTo("");
    setAmount("");
    setEarlier(null);
    setSettled(null);
    setUnclear(null);
    setStep("loading");
    await poll(gen);
  }

  async function acknowledge(panel: "sent" | "earlier" | "unclear", next: boolean) {
    if (step() !== panel || !receipt) return;
    const shown = receipt;
    const { what } = shown;
    const gen = cancel();
    if (!next) setStep("closed");
    if (!current(gen)) return;
    let dismissed = false;
    await updateStoredCoinSend(options.address(), coinAddress(), storage, (state) => {
      if (!current(gen) || receipt !== shown || staleReceipt(state)) return null;
      const presses = { ...state.presses };
      const press = shown.press && presses[shown.press.what];
      if (press) {
        if (press.finalized) delete presses[press.what];
        else if (press.reported === "replaced") presses[press.what] = { ...press, noticePending: false };
        else presses[press.what] = { ...press, acknowledged: true };
      }
      dismissed = true;
      return { ...state, seen: what, presses };
    });
    if (next && current(gen)) {
      const state = read();
      if (!dismissed || state.seen !== what || Object.values(state.presses).some((p) => p.noticePending)) {
        return openSend();
      }
      startDetails(what, true);
      if (Object.keys(state.presses).length) schedule(gen);
    }
  }

  async function dismissFailure(again: boolean) {
    const shown = failure;
    if (!shown || step() !== "not-sent") return;
    const gen = cancel();
    if (!again) setStep("closed");
    let original: StoredCoinPress | undefined;
    let dismissed = false;
    await updateStoredCoinSend(options.address(), coinAddress(), storage, (state) => {
      if (!current(gen) || staleRetry(state)) return null;
      const presses = { ...state.presses };
      original = shown.press && presses[shown.press.what];
      if (original) {
        if (original.finalized) delete presses[original.what];
        else presses[original.what] = { ...original, noticePending: false };
      }
      dismissed = true;
      return { ...state, seen: shown.gone ? ZERO_HASH : state.seen, presses };
    });
    if (!again || !current(gen)) return;
    const state = read();
    if (!dismissed || Object.values(state.presses).some((press) => press.noticePending)) {
      return openSend();
    }
    // Only a retry of the original predecessor may carry the form forward.
    // If the predecessor disappeared, require fresh details at the empty head.
    if (!original || shown.gone || state.seen !== original.before) {
      startDetails(state.seen, true);
    } else {
      startDetails(original.before);
      retry = { ...original, noticePending: false };
      setTo(original.to);
      setAmount(String(original.amount));
    }
    if (Object.keys(state.presses).length) schedule(gen);
  }

  function close() {
    if (step() === "not-sent") void dismissFailure(false);
    else {
      cancel();
      setStep("closed");
    }
  }

  async function goToReview() {
    if (step() !== "details") return;
    if (staleRetry(read())) return openSend();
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
    if (staleRetry(snapshot)) return openSend();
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
      const res = await boundedRequest(request, postCoinSendPress({
        account: options.address(), csrf: options.csrf(), to: expected.to,
        amount: expected.amount, shown: expected.before, nonce: expected.nonce,
        minBlock: snapshot.maxBlock, presses: targets(snapshot),
        signal: request.signal, fetcher: options.fetcher,
      }));
      if (!current(gen)) return;
      if (res.ok) {
        if (!await accept(gen, snapshot, res.data, expected) && current(gen)) {
          if (staleRetry(read())) return openSend();
          setNotice(message("sendUnavailable"));
          schedule(gen);
        }
        return;
      }
      if (res.code === "send_timeout") {
        setCheckingSlow(true);
        setStep("checking");
        schedule(gen);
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
    markEarlierSeenAndNewSend: () => void acknowledge("earlier", true),
    markSentSeenAndDone: () => void acknowledge("sent", false),
    markSentSeenAndNewSend: () => void acknowledge("sent", true),
    markUnclearSeenAndDone: () => void acknowledge("unclear", false),
    markUnclearSeenAndNewSend: () => void acknowledge("unclear", true),
    tryAgainAfterNotSent: () => void dismissFailure(true),
  };
}

export type CoinSendController = ReturnType<typeof createCoinSendController>;
