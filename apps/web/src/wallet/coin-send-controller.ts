// Stateless reactive OneAtATime coin Send controller (SIMPLER.md rules 1 to 17).
// - Keeps per-review frozen `shown` and 6-byte random `nonce` in memory so
//   another tab can never overwrite a review in progress, and denied storage
//   never locks out sending.
// - Keeps the last press until finalized (including after Done) and checks it
//   first on reopen to catch reorgs cleanly.
// - Carries up to 10 prior `Not sent` presses on retries and checks all of them
//   in the same block before looking at `last`.
// - Accepts at most one in-flight request per press and ignores older blocks or
//   late-arriving responses.
import { createSignal, onCleanup } from "solid-js";
import type { LiveCoinWalletData } from "./coin-wallet-model.ts";
import type { LocaleCode } from "../locale.ts";
import { formatWholeCoins } from "../ui/coin-format.ts";
import { createCoinPalmController } from "./coin-palm-controller.ts";
import {
  MAX_PRIOR_NOT_SENT,
  ZERO_HASH,
  fetchCoinSendStatus,
  formatCoinSendTime,
  isValidCoinRecipient,
  newCoinSendNonce,
  parseWholeCoinSendAmount,
  postCoinSendPress,
  readStoredCoinSend,
  refusedCoinRecipientsForWallet,
  writeStoredCoinSend,
  type CoinSendApprover,
  type CoinSendPaymentSnapshot,
  type CoinSendPressOutcome,
  type CoinSendPriorEntry,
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

  // Authoritative per-tab memory state (mirrored to storage when available so
  // broken/denied storage never locks out sending, and another tab cannot
  // overwrite this tab's active review or checking press).
  let hydratedKey = "";
  let memSeen = ZERO_HASH;
  let memMaxBlock = 0n;
  let memUnfinalized: StoredCoinPress | null = null;
  let memPriorNotSent: CoinSendPriorEntry[] = [];

  // Frozen per-review values (Rule 2 + Rule 8).
  let reviewShown = ZERO_HASH;
  let reviewNonce = newCoinSendNonce();

  // Request serialization (Rule 9: one question at a time per press).
  let serial = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRequest: AbortController | undefined;
  let pollAgainNow = false;
  let pendingAfterPalm: {
    to: string;
    amount: number;
    shown: string;
    nonce: string;
  } | null = null;
  let headGonePendingReset = false;
  let disposed = false;

  const nowMs = () => (options.nowMs ?? Date.now)();
  const pollMs = () => options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const coinAddress = () => options.wallet()?.coin.address ?? "";
  const coinSymbol = () => options.wallet()?.coin.symbol ?? "";
  const refusedRecipients = () => refusedCoinRecipientsForWallet(options.wallet());

  function ensureHydrated() {
    const addr = options.address().toLowerCase();
    const coin = coinAddress().toLowerCase();
    if (!addr || !coin) return;
    const key = `${addr}:${coin}`;
    if (hydratedKey === key) return;
    hydratedKey = key;
    const stored = readStoredCoinSend(addr, coin, options.storage);
    memSeen = stored.seen;
    try {
      memMaxBlock = BigInt(stored.maxBlock);
    } catch {
      memMaxBlock = 0n;
    }
    memUnfinalized = stored.unfinalized;
    memPriorNotSent = [...stored.priorNotSent];
    reviewShown = memSeen;
    reviewNonce = newCoinSendNonce();
  }

  function persistState() {
    const addr = options.address();
    const coin = coinAddress();
    if (!addr || !coin) return;
    writeStoredCoinSend(
      addr,
      coin,
      {
        seen: memSeen,
        maxBlock: String(memMaxBlock),
        unfinalized: memUnfinalized,
        priorNotSent: memPriorNotSent,
      },
      options.storage,
    );
  }

  function acceptBlock(blockNumberStr: string): boolean {
    let n: bigint;
    try {
      n = BigInt(blockNumberStr);
    } catch {
      return false;
    }
    if (n < memMaxBlock) return false;
    if (n > memMaxBlock) {
      memMaxBlock = n;
      persistState();
    }
    return true;
  }

  function pruneFinalizedPrior(finalized: readonly string[] | undefined) {
    if (!finalized || finalized.length === 0) return;
    const doneSet = new Set(finalized.map((h) => h.toLowerCase()));
    const next = memPriorNotSent.filter((p) => !doneSet.has(p.what.toLowerCase()));
    if (next.length !== memPriorNotSent.length) {
      memPriorNotSent = next;
      persistState();
    }
  }

  function recordPriorNotSent(press: StoredCoinPress) {
    const w = press.what.toLowerCase();
    if (memPriorNotSent.some((p) => p.what.toLowerCase() === w)) return;
    if (memPriorNotSent.length < MAX_PRIOR_NOT_SENT) {
      memPriorNotSent = [
        ...memPriorNotSent,
        { what: w, to: press.to, amount: press.amount, until: press.until },
      ];
      persistState();
    }
  }

  function clearPolling() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
    pollAgainNow = false;
    activeRequest?.abort();
    activeRequest = undefined;
  }

  function startFreshReview(clearFields: boolean) {
    reviewShown = memSeen;
    reviewNonce = newCoinSendNonce();
    headGonePendingReset = false;
    setNotice("");
    setNotSentMessage("");
    if (clearFields) {
      setTo("");
      setAmount("");
    }
    setStep("details");
  }

  function showPaymentAsEarlierOrUnclear(
    gen: number,
    payment: CoinSendPaymentSnapshot,
    mode: "earlier" | "sent",
  ) {
    if (payment.status === "sent") {
      if (mode === "sent") {
        const matchedPrior = memPriorNotSent.find(
          (p) => p.what.toLowerCase() === payment.what.toLowerCase(),
        );
        const alreadySent = step() === "sent";
        const wasFinal = settled()?.finalized ?? false;
        memPriorNotSent = [];
        memUnfinalized = payment.finalized
          ? null
          : {
              what: payment.what.toLowerCase(),
              before: (
                payment.before ??
                memUnfinalized?.before ??
                reviewShown
              ).toLowerCase(),
              until:
                payment.until ??
                matchedPrior?.until ??
                memUnfinalized?.until ??
                payment.at + 120,
              to: payment.to.toLowerCase(),
              amount: payment.amount,
              reported: "sent",
            };
        persistState();
        setSettled({
          what: payment.what.toLowerCase(),
          to: payment.to,
          amount: payment.amount,
          finalized: payment.finalized,
        });
        setStep("sent");
        if (!alreadySent || (payment.finalized && !wasFinal)) {
          options.onRefreshWallet();
        }
        if (!payment.finalized && memUnfinalized) {
          schedulePoll(gen);
        }
        return;
      }
      setEarlier({
        what: payment.what.toLowerCase(),
        to: payment.to,
        amount: payment.amount,
        timeLabel: formatCoinSendTime(payment.at, nowMs(), options.locale()),
      });
      setStep("earlier");
      return;
    }

    if (payment.status === "unclear") {
      memPriorNotSent = [];
      memUnfinalized = null;
      persistState();
      setUnclear({
        what: payment.what.toLowerCase(),
        txHash: payment.txHash,
        blockNumber: payment.blockNumber,
      });
      setStep("unclear");
      options.onRefreshWallet();
      return;
    }

    // payment.status === "checking" (unfinalized non-matching or unreadable last on forgotten device).
    setCheckingSlow(true);
    setStep("checking");
    schedulePoll(gen);
  }

  function applyPressCheckOutcome(
    gen: number,
    target: StoredCoinPress,
    outcome: CoinSendPressOutcome,
    reopenAfterDone: boolean,
  ) {
    if (disposed || gen !== serial) return;

    if (outcome.status === "sent") {
      const alreadySent = step() === "sent";
      const wasFinal = settled()?.finalized ?? false;
      memPriorNotSent = [];
      memUnfinalized = outcome.finalized
        ? null
        : { ...target, reported: "sent" };
      persistState();
      if (reopenAfterDone) {
        // Already confirmed via Done earlier and still sent -> proceed to head check.
        void checkHeadState(gen);
        return;
      }
      setSettled({
        what: outcome.what.toLowerCase(),
        to: outcome.to,
        amount: outcome.amount,
        finalized: outcome.finalized,
      });
      setStep("sent");
      if (!alreadySent || (outcome.finalized && !wasFinal)) {
        options.onRefreshWallet();
      }
      if (!outcome.finalized) {
        schedulePoll(gen);
      }
      return;
    }

    if (outcome.status === "unclear") {
      memPriorNotSent = [];
      memUnfinalized = null;
      persistState();
      setUnclear({
        what: outcome.what.toLowerCase(),
        txHash: outcome.txHash,
        blockNumber: outcome.blockNumber,
      });
      setStep("unclear");
      options.onRefreshWallet();
      return;
    }

    if (outcome.status === "replaced") {
      // Rule 14: another payment took the slot -> show THAT payment, never "didn't move" alone.
      memUnfinalized = null;
      if (outcome.replacedBy.status === "none") {
        memSeen = ZERO_HASH;
        memPriorNotSent = [];
        headGonePendingReset = false;
        persistState();
        setNotSentAmount(target.amount);
        setNotSentMessage("");
        setStep("not-sent");
        return;
      }
      if (outcome.replacedBy.status === "sent") {
        memPriorNotSent = [];
        persistState();
        setEarlier({
          what: outcome.replacedBy.what.toLowerCase(),
          to: outcome.replacedBy.to,
          amount: outcome.replacedBy.amount,
          timeLabel: formatCoinSendTime(
            outcome.replacedBy.at,
            nowMs(),
            options.locale(),
          ),
        });
        setStep("earlier");
        return;
      }
      memPriorNotSent = [];
      persistState();
      setUnclear({
        what: outcome.replacedBy.what.toLowerCase(),
        txHash: outcome.replacedBy.txHash,
        blockNumber: outcome.replacedBy.blockNumber,
      });
      setStep("unclear");
      options.onRefreshWallet();
      return;
    }

    if (outcome.status === "not_sent") {
      // Rule 13: if this press had previously been reported Sent and was taken back,
      // reset `shown` back to `target.before` and tell the member for that payment!
      if (target.reported === "sent") {
        memSeen = target.before;
      }
      memUnfinalized = null;
      if (!outcome.finalized) {
        recordPriorNotSent(target);
      }
      persistState();
      setNotSentAmount(target.amount);
      setNotSentMessage("");
      setStep("not-sent");
      return;
    }

    // outcome.status === "checking"
    if (target.reported === "sent") {
      // Reorg while still inside `until`: revert `shown` back to `before` and show Checking.
      memSeen = target.before;
    }
    memUnfinalized = { ...target, reported: "checking" };
    persistState();
    const pastWindow = Math.floor(nowMs() / 1000) > target.until;
    setCheckingSlow(Boolean(outcome.waitingForFinality || pastWindow));
    setStep("checking");
    schedulePoll(gen);
  }

  function schedulePoll(gen: number, delayMs?: number) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      void pollOnce(gen);
    }, delayMs ?? pollMs());
  }

  async function pollOnce(gen: number) {
    if (disposed || gen !== serial) return;
    const currentStep = step();
    if (currentStep !== "checking" && currentStep !== "sent") return;
    if (activeRequest) {
      // Rule 9: strictly one in-flight request at a time; re-poll immediately after it finishes.
      pollAgainNow = true;
      return;
    }
    clearTimeout(pollTimer);
    pollTimer = undefined;
    pollAgainNow = false;

    const target = memUnfinalized;
    const request = new AbortController();
    activeRequest = request;

    let res: Awaited<ReturnType<typeof fetchCoinSendStatus>>;
    try {
      res = await fetchCoinSendStatus({
        account: options.address(),
        csrf: options.csrf(),
        shown: memSeen,
        minBlock: memMaxBlock > 0n ? String(memMaxBlock) : undefined,
        ...(target
          ? {
              check: {
                what: target.what,
                before: target.before,
                until: target.until,
                to: target.to,
                amount: target.amount,
              },
            }
          : { priorWhats: memPriorNotSent }),
        signal: request.signal,
        fetcher: options.fetcher,
      });
    } finally {
      if (activeRequest === request) activeRequest = undefined;
    }
    if (disposed || gen !== serial || request.signal.aborted) return;

    const followUpDelay = pollAgainNow ? 0 : undefined;
    pollAgainNow = false;

    if (!res.ok) {
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      if (currentStep === "checking") {
        // Outage while checking: drop the 2-minute promise and keep waiting.
        setCheckingSlow(true);
      }
      const backoff =
        res.retryAfterSeconds !== undefined
          ? Math.max(pollMs(), res.retryAfterSeconds * 1000)
          : followUpDelay;
      schedulePoll(gen, backoff);
      return;
    }

    if (!acceptBlock(res.data.blockNumber)) {
      // Rule 9: older block answer changes nothing.
      schedulePoll(gen, followUpDelay);
      return;
    }

    if (target && res.data.check) {
      applyPressCheckOutcome(gen, target, res.data.check, false);
      if (followUpDelay === 0 && step() === "checking") {
        schedulePoll(gen, 0);
      }
      return;
    }

    pruneFinalizedPrior(res.data.finalizedNotSent);
    if (res.data.head) {
      applyHeadResult(gen, res.data.head);
    }
  }

  function applyHeadResult(
    gen: number,
    head: NonNullable<
      Extract<
        Awaited<ReturnType<typeof fetchCoinSendStatus>>,
        { ok: true }
      >["data"]["head"]
    >,
  ) {
    if (disposed || gen !== serial) return;

    if (head.kind === "prior_went") {
      showPaymentAsEarlierOrUnclear(gen, head.payment, "sent");
      return;
    }
    if (head.kind === "unseen") {
      showPaymentAsEarlierOrUnclear(gen, head.payment, "earlier");
      return;
    }
    if (head.kind === "none") {
      // Rule 2: chain head reverted to zero while device had non-zero `shown`.
      headGonePendingReset = true;
      setNotSentAmount(0);
      setNotSentMessage(coinWalletMessage(options.locale(), "notSentHeadGone"));
      setStep("not-sent");
      return;
    }

    // head.kind === "ready"
    startFreshReview(false);
  }

  async function checkHeadState(gen: number) {
    if (disposed || gen !== serial) return;
    const request = new AbortController();
    activeRequest = request;
    let res: Awaited<ReturnType<typeof fetchCoinSendStatus>>;
    try {
      res = await fetchCoinSendStatus({
        account: options.address(),
        csrf: options.csrf(),
        shown: memSeen,
        minBlock: memMaxBlock > 0n ? String(memMaxBlock) : undefined,
        priorWhats: memPriorNotSent,
        signal: request.signal,
        fetcher: options.fetcher,
      });
    } finally {
      if (activeRequest === request) activeRequest = undefined;
    }
    if (disposed || gen !== serial || request.signal.aborted) return;

    if (!res.ok) {
      if (res.code === "study_account_changed") {
        close();
        options.onAccountChanged?.();
        return;
      }
      setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
      reviewShown = memSeen;
      reviewNonce = newCoinSendNonce();
      setStep("details");
      return;
    }

    if (!acceptBlock(res.data.blockNumber)) {
      setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
      reviewShown = memSeen;
      reviewNonce = newCoinSendNonce();
      setStep("details");
      return;
    }

    pruneFinalizedPrior(res.data.finalizedNotSent);
    if (res.data.head) {
      applyHeadResult(gen, res.data.head);
      return;
    }
    startFreshReview(false);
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
        reviewShown = pending.shown;
        reviewNonce = pending.nonce;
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
    ensureHydrated();
    const gen = ++serial;
    clearPolling();
    palm.close();
    pendingAfterPalm = null;
    headGonePendingReset = false;
    setNotice("");
    setNotSentMessage("");
    setSubmitting(false);
    setCheckingSlow(false);
    setEarlier(null);
    setSettled(null);
    setUnclear(null);

    // Rule 13: check the device's last unfinalized press first (including after Done!).
    if (memUnfinalized) {
      const target = memUnfinalized;
      const reopenAfterDone = target.reported === "sent";
      setStep(reopenAfterDone ? "loading" : "checking");
      if (!reopenAfterDone) {
        setCheckingSlow(Math.floor(nowMs() / 1000) > target.until);
      }

      const request = new AbortController();
      activeRequest = request;
      let res: Awaited<ReturnType<typeof fetchCoinSendStatus>>;
      try {
        res = await fetchCoinSendStatus({
          account: options.address(),
          csrf: options.csrf(),
          shown: memSeen,
          minBlock: memMaxBlock > 0n ? String(memMaxBlock) : undefined,
          check: {
            what: target.what,
            before: target.before,
            until: target.until,
            to: target.to,
            amount: target.amount,
          },
          signal: request.signal,
          fetcher: options.fetcher,
        });
      } finally {
        if (activeRequest === request) activeRequest = undefined;
      }
      if (disposed || gen !== serial || request.signal.aborted) return;

      if (!res.ok) {
        if (res.code === "study_account_changed") {
          close();
          options.onAccountChanged?.();
          return;
        }
        if (!reopenAfterDone) {
          setCheckingSlow(true);
          schedulePoll(gen);
          return;
        }
        setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
        reviewShown = memSeen;
        reviewNonce = newCoinSendNonce();
        setStep("details");
        return;
      }

      if (!acceptBlock(res.data.blockNumber)) {
        if (!reopenAfterDone) {
          schedulePoll(gen);
          return;
        }
        setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
        reviewShown = memSeen;
        reviewNonce = newCoinSendNonce();
        setStep("details");
        return;
      }

      if (res.data.check) {
        applyPressCheckOutcome(gen, target, res.data.check, reopenAfterDone);
        return;
      }
    }

    setStep("loading");
    await checkHeadState(gen);
  }

  function close() {
    serial += 1;
    clearPolling();
    pendingAfterPalm = null;
    setSubmitting(false);
    setNotice("");
    setNotSentMessage("");
    // On "sent", the member has already seen Sent; advance `shown` while
    // keeping `memUnfinalized` until its block is final (Rule 13).
    // On "earlier" and "unclear", accidental dismiss does NOT mark seen.
    const done = step() === "sent" ? settled() : null;
    if (done) {
      memSeen = done.what;
      memPriorNotSent = [];
      persistState();
    }
    if (step() === "not-sent" && headGonePendingReset) {
      memSeen = ZERO_HASH;
      memPriorNotSent = [];
      headGonePendingReset = false;
      persistState();
    }
    setStep("closed");
  }

  function markEarlierSeenAndNewSend() {
    const prev = earlier();
    if (prev) {
      memSeen = prev.what;
      memPriorNotSent = [];
      persistState();
    }
    serial += 1;
    clearPolling();
    setEarlier(null);
    startFreshReview(true);
  }

  function markSentSeenAndDone() {
    const done = settled();
    if (done) {
      memSeen = done.what;
      memPriorNotSent = [];
      // Rule 13: keep memUnfinalized until finalized so reopen catches reorgs!
      persistState();
    }
    serial += 1;
    clearPolling();
    setSettled(null);
    setStep("closed");
  }

  function markSentSeenAndNewSend() {
    const done = settled();
    if (done) {
      memSeen = done.what;
      memPriorNotSent = [];
      persistState();
    }
    serial += 1;
    clearPolling();
    setSettled(null);
    startFreshReview(true);
  }

  function markUnclearSeenAndDone() {
    const item = unclear();
    if (item) {
      memSeen = item.what;
      memPriorNotSent = [];
      memUnfinalized = null;
      persistState();
    }
    serial += 1;
    clearPolling();
    setUnclear(null);
    setStep("closed");
  }

  function markUnclearSeenAndNewSend() {
    const item = unclear();
    if (item) {
      memSeen = item.what;
      memPriorNotSent = [];
      memUnfinalized = null;
      persistState();
    }
    serial += 1;
    clearPolling();
    setUnclear(null);
    startFreshReview(true);
  }

  function tryAgainAfterNotSent() {
    if (headGonePendingReset) {
      memSeen = ZERO_HASH;
      memPriorNotSent = [];
      headGonePendingReset = false;
      persistState();
    }
    // Keep the user's recipient and amount filled for quick retry, with a fresh
    // Rule 8 random nonce and frozen `reviewShown` (same `before`, Rule 5 + 7).
    startFreshReview(false);
  }

  function goToReview() {
    setNotice("");
    const recipient = to().trim();
    const wholeAmount = parseWholeCoinSendAmount(amount());
    if (
      !isValidCoinRecipient(recipient, options.address(), refusedRecipients()) ||
      wholeAmount < 1
    ) {
      return;
    }
    if (memPriorNotSent.length >= MAX_PRIOR_NOT_SENT) {
      // Rule 17: at most ten unfinalized Not sent presses; check if any finalized first.
      void prunePriorBeforeReview();
      return;
    }
    reviewNonce = newCoinSendNonce();
    setStep("review");
  }

  async function prunePriorBeforeReview() {
    const gen = ++serial;
    clearPolling();
    const request = new AbortController();
    activeRequest = request;
    let res: Awaited<ReturnType<typeof fetchCoinSendStatus>>;
    try {
      res = await fetchCoinSendStatus({
        account: options.address(),
        csrf: options.csrf(),
        shown: memSeen,
        minBlock: memMaxBlock > 0n ? String(memMaxBlock) : undefined,
        priorWhats: memPriorNotSent,
        signal: request.signal,
        fetcher: options.fetcher,
      });
    } finally {
      if (activeRequest === request) activeRequest = undefined;
    }
    if (disposed || gen !== serial || request.signal.aborted) return;
    if (res.ok && acceptBlock(res.data.blockNumber)) {
      pruneFinalizedPrior(res.data.finalizedNotSent);
      if (res.data.head && res.data.head.kind !== "ready") {
        applyHeadResult(gen, res.data.head);
        return;
      }
      if (memPriorNotSent.length < MAX_PRIOR_NOT_SENT) {
        reviewNonce = newCoinSendNonce();
        setStep("review");
        return;
      }
    }
    setNotice(coinWalletMessage(options.locale(), "sendWaitPriorFinal"));
  }

  async function submitReview() {
    if (submitting()) return;
    ensureHydrated();
    const recipient = to().trim();
    const wholeAmount = parseWholeCoinSendAmount(amount());
    if (
      !isValidCoinRecipient(recipient, options.address(), refusedRecipients()) ||
      wholeAmount < 1
    ) {
      setStep("details");
      return;
    }
    if (memPriorNotSent.length >= MAX_PRIOR_NOT_SENT) {
      setNotice(coinWalletMessage(options.locale(), "sendWaitPriorFinal"));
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

    const frozenShown = reviewShown;
    const frozenNonce = reviewNonce;
    const request = new AbortController();
    activeRequest = request;
    let res: Awaited<ReturnType<typeof postCoinSendPress>>;
    try {
      res = await postCoinSendPress({
        account: options.address(),
        csrf: options.csrf(),
        to: recipient,
        amount: wholeAmount,
        shown: frozenShown,
        nonce: frozenNonce,
        minBlock: memMaxBlock > 0n ? String(memMaxBlock) : undefined,
        priorWhats: memPriorNotSent,
        signal: request.signal,
        fetcher: options.fetcher,
      });
    } finally {
      if (activeRequest === request) activeRequest = undefined;
    }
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
          to: recipient,
          amount: wholeAmount,
          shown: frozenShown,
          nonce: frozenNonce,
        };
        setStep("closed");
        palm.begin();
        return;
      }
      if (res.code === "delivery_slow") {
        // Rule 11: delivery took longer than its short limit -> offer what is in the wallet already.
        const readyInWallet = res.onChainCoins ?? 0;
        if (readyInWallet > 0) {
          setAmount(String(readyInWallet));
          setNotice(
            coinWalletMessage(options.locale(), "sendDeliverySlowWithCoins", {
              amount: formatWholeCoins(readyInWallet),
              symbol: coinSymbol(),
            }),
          );
          setStep("details");
        } else {
          setNotice(coinWalletMessage(options.locale(), "sendDeliverySlow"));
        }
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

    // Rule 9: refuse late or older-block prepare responses without handing them to the wallet.
    if (!acceptBlock(res.data.blockNumber)) {
      setNotice(coinWalletMessage(options.locale(), "sendUnavailable"));
      return;
    }

    const answer = res.data;
    if (answer.kind === "prior_went") {
      // Rule 7 & Rule 17: an earlier Not sent press went after all -> show it and prepare nothing!
      showPaymentAsEarlierOrUnclear(gen, answer.payment, "sent");
      return;
    }
    if (answer.kind === "unseen") {
      // Rule 2: chain's last payment differs from this review's frozen `shown`.
      showPaymentAsEarlierOrUnclear(gen, answer.payment, "earlier");
      return;
    }
    if (answer.kind === "none") {
      // Rule 2: chain head reverted to zero.
      headGonePendingReset = true;
      setNotSentAmount(0);
      setNotSentMessage(coinWalletMessage(options.locale(), "notSentHeadGone"));
      setStep("not-sent");
      return;
    }

    // Rule 3: save exact press in memory AND storage BEFORE handing calls to the wallet!
    memUnfinalized = {
      what: answer.what.toLowerCase(),
      before: answer.before.toLowerCase(),
      until: answer.until,
      to: answer.to.toLowerCase(),
      amount: answer.amount,
      reported: "checking",
    };
    persistState();
    setCheckingSlow(false);
    setStep("checking");
    schedulePoll(gen);

    const approver = options.approver;
    void Promise.resolve()
      .then(() =>
        approver({
          chainId: answer.chainId,
          wallet: answer.wallet,
          calls: answer.calls,
        }),
      )
      .catch(() => {
        // Ignored on purpose: a lost, dropped, or cancelled answer from the
        // wallet never decides Not sent; look() is the sole judge.
      })
      .finally(() => {
        if (!disposed && gen === serial && step() === "checking") {
          void pollOnce(gen);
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
    checkingSlow,
    earlier,
    settled,
    unclear,
    notSentAmount,
    notSentMessage,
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
