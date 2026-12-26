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
  sameRemote,
  sameReceipt,
  observeCoinPress,
  observeRemote,
  pendingRemoteReceipt,
  acknowledgedReceipt,
  type RemoteObservation,
  updateStoredCoinSend,
  verifyPreparedCoinSend,
  type CoinApiResult,
  type CoinSendApprover,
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

interface SendDecision {
  readonly seen: string;
  readonly remote?: RemoteObservation;
  readonly press?: StoredCoinPress;
  readonly payment?: StoredCoinPress["payment"];
}

function pendingDecision(state: StoredCoinSendState): SendDecision | undefined {
  const { seen, remote } = state;
  const all = Object.values(state.presses);
  const paid = all.find((p) => !p.checking && p.payment && p.noticePending &&
    (p.reported === "sent" || p.reported === "unclear"));
  if (paid) return { seen, remote, press: paid, payment: paid.payment };
  if (all.some((p) => p.checking || p.reported === "checking")) return;
  const correction = all.find((p) => p.noticePending && (p.reported === "not_sent" || p.reported === "replaced"));
  if (correction) return { seen, remote, press: correction, payment: correction.payment };
  if (remote?.kind === "unseen" && !remote.acknowledged) {
    return { seen, remote, payment: remote.payment };
  }
  if (remote?.kind === "none" && seen !== ZERO_HASH) return { seen, remote };
}

// Re-select under the storage lock. Finality can change without changing
// the decision. A different original or even a warning for the same hash cannot.
function currentDecision(state: StoredCoinSendState, shown: SendDecision) {
  const current = pendingDecision(state);
  if (!current || current.seen !== shown.seen || !sameRemote(current.remote, shown.remote)) return;
  if (!current.press || !shown.press) return current.press === shown.press ? current : undefined;
  return sameCoinSendResult(current.press, shown.press) ? current : undefined;
}

function needsPoll(state: StoredCoinSendState) {
  return state.remote?.finalized === false ||
    Object.values(state.presses).some((p) => p.checking || !p.finalized);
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
  const [decision, setDecision] = createSignal<SendDecision | undefined>(undefined, { ownedWrite: true });
  const earlier = () => {
    const item = decision();
    const payment = item?.payment;
    return payment?.status === "sent" ? {
      ...payment, original: item?.press,
      timeLabel: formatCoinSendTime(payment.at, nowMs(), options.locale()),
    } : null;
  };
  const settled = () => {
    const payment = decision()?.payment;
    return payment?.status === "sent" ? payment : null;
  };
  const unclear = () => {
    const item = decision();
    const payment = item?.payment;
    return payment?.status === "unclear" ? { ...payment, original: item?.press } : null;
  };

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
  let retry: StoredCoinPress | undefined;
  let session = "";
  let review: ReturnType<typeof freezeReview> = null;

  function freezeReview(state: StoredCoinSendState) {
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
      receipt: acknowledgedReceipt(state), nonce: newCoinSendNonce(),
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
    setDecision(undefined);
    reviewShown = shown;
    review = null;
    retry = undefined;
    setNotice("");
    if (clear) {
      setTo("");
      setAmount("");
    }
    setStep("details");
  }

  function showDecision(item: SendDecision) {
    retry = undefined;
    setDecision(item);
    setStep(!item.payment ? "not-sent" : item.payment.status === "unclear" ? "unclear"
      : item.press?.reported === "sent" ? "sent" : "earlier");
  }

  function staleReview(state: StoredCoinSendState) {
    if (!retry && step() !== "details" && step() !== "review") return false;
    if (review && !sameReceipt(review.receipt, acknowledgedReceipt(state))) return true;
    if (reviewShown !== state.seen || pendingDecision(state) ||
        state.remote?.kind === "checking" || Object.values(state.presses).some((p) =>
          p.checking || p.reported === "checking" || p.noticePending)) return true;
    if (!retry) return false;
    const saved = state.presses[retry.what];
    return saved ? !sameCoinSendResult(saved, retry) : !retry.finalized;
  }

  function targetCount(state: StoredCoinSendState) {
    return Object.keys(state.presses).length + (pendingRemoteReceipt(state) ? 1 : 0);
  }

  function targets(state: StoredCoinSendState) {
    const prior = pendingRemoteReceipt(state);
    const batch = Object.values(state.presses).slice(0, MAX_UNRESOLVED_PRESSES - (prior ? 1 : 0))
      .map(({ what, before, until, to, amount, reported, noticePending }) =>
        ({ what, before, until, to, amount, acknowledged: reported === "sent" && !noticePending }));
    if (prior) {
      const { what, before, until, to, amount } = prior;
      batch.push({ what, before, until, to, amount, acknowledged: true });
    }
    return batch;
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
      if (state.seen !== sent.seen || !sameRemote(state.remote, sent.remote)) return null;
      const stale = staleReview(state);
      if (expected && (stale || expected !== review || expected.before !== sent.seen)) return null;
      const presses = { ...state.presses };
      let seen = state.seen;
      let waiting: StoredCoinPress | undefined;
      const reversed = new Map<string, string>();
      const batch = new Set(targets(sent).map((target) => target.what));
      if (Object.keys(presses).length !== Object.keys(sent.presses).length) return null;
      const prior = pendingRemoteReceipt(sent);
      const partial = targetCount(sent) > batch.size;
      for (const press of Object.values(presses)) {
        const { what } = press;
        const requested = sent.presses[what];
        if (!requested || !sameCoinSendResult(press, requested) ||
            press.noticePending !== requested.noticePending || press.checking !== requested.checking) return null;
        if (!batch.has(what)) continue;
        const next = observeCoinPress(press, answer.results[what], answer.blockNumber)
          ?? { ...press, checking: true };
        // Rotate the queried records behind the rest, even if every result
        // still needs a decision. Persist this order across close and reload.
        if (partial) delete presses[what];
        presses[what] = next;
        if (next.checking) {
          waiting ??= next;
          continue;
        }
        const wasPaid = press.reported === "sent" || press.reported === "unclear";
        const paid = next.reported === "sent" || next.reported === "unclear";
        if (wasPaid !== paid || (paid && next.finalized && !press.finalized)) refresh = true;
        if (wasPaid && !paid) reversed.set(what, press.before);
      }
      while (reversed.has(seen)) {
        const before = reversed.get(seen)!;
        reversed.delete(seen);
        seen = before;
      }

      const result = answer.results[sent.seen];
      let head = "head" in answer ? answer.head : answer.kind === "prepared"
        ? { kind: "ready" as const } : answer.kind === "prior_went" ? undefined : answer;
      if (!head && prior) {
        head = result?.what === prior.what && result.status === "unclear"
          ? { kind: "unseen", payment: result } : { kind: "checking" };
      }
      const remote = head ? observeRemote(head, sent, result) : state.remote;
      // When a newer payment takes the head, the old receipt still needs
      // its own final result. Keep it alongside the other originals.
      if (prior && head?.kind === "unseen" && head.payment.what !== prior.what) {
        const original: StoredCoinPress = { ...prior, calls: [], reported: "sent", payment: prior };
        const observed = observeCoinPress(original, result, answer.blockNumber)
          ?? { ...original, checking: true };
        presses[prior.what] = observed;
        if (observed.checking) waiting ??= observed;
      }
      const next = { ...state, seen, maxBlock: answer.blockNumber, presses, remote };
      const item = pendingDecision(next);
      if (item?.press || (item && !partial)) {
        display = () => showDecision(item);
      } else if (waiting || partial || remote?.kind === "checking" || !head) {
        const check = waiting && answer.results[waiting.what];
        const slow = check?.status === "checking" && check.waitingForFinality;
        keepPolling = true;
        display = () => {
          setDecision(undefined);
          setCheckingSlow(!waiting || Boolean(slow || answer.blockTime > waiting.until));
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
      } else if (decision() || stale || step() === "loading" || step() === "checking") {
        display = () => startDetails(seen, true);
      }
      accepted = true;
      keepPolling ||= needsPoll(next);
      return next;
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
    const shown = decision();
    if ((shown && !currentDecision(snapshot, shown)) || staleReview(snapshot)) {
      setDecision(undefined);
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
    setDecision(undefined);
    review = null;
    retry = undefined;
    setNotice("");
    setCheckingSlow(false);
    setTo("");
    setAmount("");
    setStep("loading");
    await poll(gen);
  }

  async function decide(panel: CoinSendFlowStep, next: boolean) {
    const shown = decision();
    if (step() !== panel || !shown) return;
    const gen = cancel();
    if (!next) setStep("closed");
    let accepted: SendDecision | undefined;
    await updateStoredCoinSend(options.address(), coinAddress(), storage, (state) => {
      if (!current(gen) || decision() !== shown) return null;
      accepted = currentDecision(state, shown);
      if (!accepted) return null;
      const { payment, press } = accepted;
      const presses = { ...state.presses };
      if (press) presses[press.what] = { ...press, noticePending: false };
      const seen = payment?.what ?? (press?.reported === "not_sent" ? state.seen : ZERO_HASH);
      const remote = state.remote?.kind === "unseen" && sameReceipt(state.remote.payment, payment)
        ? { ...state.remote, acknowledged: true } : state.remote;
      return { ...state, seen, presses, remote };
    });
    if (!next || !current(gen)) return;
    const state = read();
    if (!accepted || pendingDecision(state) || (accepted.payment && state.seen !== accepted.payment.what) ||
        Object.values(state.presses).some((p) => p.checking || p.reported === "checking")) {
      return openSend();
    }
    const original = accepted.press;
    startDetails(state.seen, true);
    if (original?.reported === "not_sent" && original.before === state.seen) {
      retry = { ...original, noticePending: false };
      if (staleReview(state)) return openSend();
      setTo(original.to);
      setAmount(String(original.amount));
    }
    if (needsPoll(state)) schedule(gen);
  }

  function close() {
    if (step() === "not-sent") void decide("not-sent", false);
    else {
      cancel();
      setStep("closed");
    }
  }

  async function goToReview() {
    if (step() !== "details") return;
    let snapshot = read();
    if (staleReview(snapshot)) return openSend();
    setNotice("");
    if (targetCount(snapshot) >= MAX_UNRESOLVED_PRESSES) {
      await poll(serial);
      if (step() !== "details") return;
      snapshot = read();
      if (staleReview(snapshot)) return openSend();
      if (targetCount(snapshot) >= MAX_UNRESOLVED_PRESSES) {
        setNotice(message("sendWaitPriorFinal"));
        return;
      }
    }
    review = freezeReview(snapshot);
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
    if (staleReview(snapshot)) return openSend();
    if (targetCount(snapshot) >= MAX_UNRESOLVED_PRESSES) {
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
          if (staleReview(read())) return openSend();
          setNotice(message("sendUnavailable"));
          schedule(gen);
        }
        return;
      }
      if (res.code !== "study_account_changed" && staleReview(read())) return openSend();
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
        if (step() !== "closed" && needsPoll(read())) {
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
    earlier, settled, unclear, palm, openSend,
    notSentOriginal: () => {
      const item = decision();
      const prior = item?.remote?.kind === "none" ? item.remote.prior : undefined;
      return item?.press ?? (prior?.status === "sent" ? prior : undefined);
    },
    notSentMessage: () => decision()?.press ? "" : message("notSentHeadGone"),
    close, goToReview, submitReview: () => submitReview(),
    backToDetails: () => {
      setNotice("");
      setStep("details");
    },
    markEarlierSeenAndNewSend: () => void decide("earlier", true),
    markSentSeenAndDone: () => void decide("sent", false),
    markSentSeenAndNewSend: () => void decide("sent", true),
    markUnclearSeenAndDone: () => void decide("unclear", false),
    markUnclearSeenAndNewSend: () => void decide("unclear", true),
    tryAgainAfterNotSent: () => void decide("not-sent", true),
  };
}

export type CoinSendController = ReturnType<typeof createCoinSendController>;
