// Installed Wizard controller for community coin setup and Settings detail.
// Wires #705 display components to the host coin service owner actions,
// generates the owner's real QR code (never an example fallback), polls launch
// funds with the 90% rule, binds approval terms to one exact draft, keeps
// unresolved launch attempts in a read-only Check-again state per (community,
// owner) until the chain answers, and never blocks leaving setup when the coin
// service is slow or silent.
import QRCode from "qrcode";
import { createEffect, createSignal, Match, onCleanup, Switch } from "solid-js";
import type { Address } from "viem";
import { artworkType } from "../../../packages/community/artwork-image.ts";
import {
  communityJpeg,
  imageLimits,
} from "../../../packages/community-setup/community-images.ts";
import type { CoinNetworkName } from "../../../packages/community-coin/network.ts";
import type {
  Web2CoinAction,
  Web2CoinRefreshResult,
} from "../server/web2-coin-setup.ts";
import type { Web2Snapshot, Web2WizardView } from "./web2-api.ts";
import {
  pollCoinLaunchConfirmation,
  runCoinLaunchApproval,
  type CoinLaunchWallet,
} from "./web2-coin-wallet.ts";
import {
  coinMessage,
  coinNetworkLabel,
  formatCoinDuration,
  formatCoinEstimateHeadline,
  formatCoinFee,
  formatCoinMillions,
  formatCoinUsd,
  type CoinLocale,
} from "./setup/coin-locale.ts";
import {
  AddMoneyPage,
  COIN_SETUP_STEPS,
  CoinCheckingPage,
  CoinLivePage,
  CoinSettingsPage,
  CoinUnconfirmedPage,
  CoinUnavailablePage,
  CreateCoinApprovalPage,
  DailyRewardsPage,
  YourCoinPage,
  type CreateCoinError,
} from "./setup/coin-pages.tsx";
import {
  COIN_ESTIMATE_DEBOUNCE_MS,
  COIN_FUNDS_POLL_MS,
  COIN_LOST_ANSWER_TIMEOUT_MS,
  canPersistCoinAttempt,
  clearPendingCoinAttempt,
  coinApprovalCount,
  coinFormFromView,
  coinPictureUrl,
  evaluatePendingCoinExpiry,
  hasSharedBrowserLock,
  isKnownCoinFee,
  loadPendingCoinAttempt,
  parseCoinDollars,
  parseCoinPerDay,
  pendingCoinAttemptStorageKey,
  resumesAtFunding,
  retainPendingCoinAttempt,
  validateCoinIdentity,
  validateCoinRewards,
  type CoinAttemptScope,
} from "./setup/coin-step.ts";
import type { CoinReconcileResult } from "./setup/coin-upkeep-page.tsx";
import { COMMUNITY_IMAGE_MAX_BYTES } from "./setup/community-images.tsx";
import { isArabic, SetupNav } from "./setup/setup-shell.tsx";

type CoinScreen =
  | "checking"
  | "unconfirmed"
  | "your-coin"
  | "daily-rewards"
  | "add-money"
  | "approve"
  | "live-done"
  | "settings-live"
  | "settings-unavailable";

const JPEG_PREFIX = "data:image/jpeg;base64,";

function draftTermKey(dollars: number, perDay: number, streak: boolean): string {
  return `${dollars}|${perDay}|${streak ? 1 : 0}`;
}

function stripCanvasJpeg(url: string): string | undefined {
  if (!url.startsWith(JPEG_PREFIX)) return undefined;
  const bytes = atob(url.slice(JPEG_PREFIX.length));
  if (!bytes.startsWith("\xff\xd8")) return undefined;
  const parts = [bytes.slice(0, 2)];
  for (let i = 2; i + 4 <= bytes.length; ) {
    if (bytes.charCodeAt(i) !== 255) return undefined;
    const marker = bytes.charCodeAt(i + 1);
    const length = bytes.charCodeAt(i + 2) * 256 + bytes.charCodeAt(i + 3);
    const end = i + 2 + length;
    if (length < 2 || end > bytes.length) return undefined;
    if (marker === 0xda) return btoa(parts.join("") + bytes.slice(i));
    if ((marker < 0xe0 || marker > 0xef) && marker !== 0xfe) {
      parts.push(bytes.slice(i, end));
    }
    i = end;
  }
  return undefined;
}

async function redrawCoinAvatar(source: Blob): Promise<string | undefined> {
  const image = await createImageBitmap(source);
  try {
    const { edge, encoded } = imageLimits.avatar;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    for (let size = edge; size >= 64; size = Math.floor(size * 0.75)) {
      const side = Math.min(image.width, image.height);
      const sx = Math.floor((image.width - side) / 2);
      const sy = Math.floor((image.height - side) / 2);
      canvas.width = size;
      canvas.height = size;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, size, size);
      ctx.drawImage(image, sx, sy, side, side, 0, 0, size, size);
      for (const quality of [0.88, 0.72]) {
        const value = stripCanvasJpeg(canvas.toDataURL("image/jpeg", quality));
        if (!value) return undefined;
        if (value.length <= encoded) return communityJpeg(value, "avatar");
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    image.close();
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

export interface Web2CoinFlowProps {
  view: Web2WizardView;
  entry: "setup" | "settings";
  wallet: CoinLaunchWallet;
  sendCoinAction: (
    action: Web2CoinAction,
    input: Record<string, unknown>,
  ) => Promise<Web2Snapshot | null>;
  onDone: () => void;
  onBackToSettings: () => void;
  onSkipped: (skip: {
    hasInput: boolean;
    payload: Record<string, unknown>;
  }) => void;
  /** Leaves an unresolved launch check without clearing the retained attempt. */
  onLeaveUnconfirmed: () => void;
  /** Notifies parent when the retained pending attempt changes (including late
   * refusal settlement after leaving the page). */
  onPendingChanged?: () => void;
  /** Optional live-coin upkeep actions (pause, resume, reconcile) when coinUpkeep is present. */
  upkeepBusy?: boolean;
  reconciling?: boolean;
  reconcileResult?: CoinReconcileResult | null;
  upkeepError?: { message: string; code?: string };
  onPauseDelivery?: () => void;
  onResumeDelivery?: () => void;
  onReconcileDelivery?: () => void;
}

export function Web2CoinFlow(props: Web2CoinFlowProps) {
  const locale = (): CoinLocale => (isArabic() ? "ar" : "en");
  const initialCoin = props.view.coin ?? null;
  const initialOwner = (
    props.view.selection?.controller?.toLowerCase() ??
    initialCoin?.ownerAddress?.toLowerCase() ??
    "0x0000000000000000000000000000000000000000"
  ) as Address;
  const initialScope: CoinAttemptScope = {
    communityId: props.view.selection?.communityId,
    ownerAddress: initialOwner,
  };
  const initialPending = loadPendingCoinAttempt(initialScope);
  const initialForm = coinFormFromView(initialCoin, props.view.selection?.name);

  const openingScreen = (): CoinScreen => {
    if (!initialCoin || !initialCoin.available) return "settings-unavailable";
    if (initialCoin.status === "live" && initialCoin.coin) return "settings-live";
    if (resumesAtFunding(initialCoin, Boolean(initialPending))) return "checking";
    return "your-coin";
  };

  let alive = true;
  let screenGen = 0;
  let pictureGen = 0;
  let estimateGen = 0;
  let approvalTermsGen = 0;
  let qrGen = 0;
  let fundsPollBusy = false;
  let skipping = false;

  const [screen, setRawScreen] = createSignal<CoinScreen>(openingScreen());
  const setScreen = (next: CoinScreen) => {
    screenGen++;
    setRawScreen(next);
  };

  const [name, setName] = createSignal(initialForm.name);
  const [symbol, setSymbol] = createSignal(initialForm.symbol);
  const [picture, setPicture] = createSignal(initialForm.picture);
  const [pictureSrc, setPictureSrc] = createSignal<string | undefined>(
    initialForm.pictureSrc,
  );
  const [pictureReading, setPictureReading] = createSignal(false);
  const [pictureError, setPictureError] = createSignal<string>();
  const [nameError, setNameError] = createSignal<"empty" | "long">();
  const [symbolError, setSymbolError] = createSignal<"invalid">();
  const [dirty, setDirty] = createSignal(
    Boolean(initialCoin?.skippedInput || initialCoin?.draft),
  );

  const [dollars, setDollars] = createSignal(initialForm.dollars);
  const [perDay, setPerDay] = createSignal(initialForm.perDay);
  const [streakBonus, setStreakBonus] = createSignal(initialForm.streak);
  const [rewardsError, setRewardsError] = createSignal<"amount" | "perDay">();
  const [busy, setBusy] = createSignal(false);

  const [estimateLoading, setEstimateLoading] = createSignal(false);
  const [estimateCoins, setEstimateCoins] = createSignal<number | null>(null);
  const [estimateDays, setEstimateDays] = createSignal<number | null>(null);
  const [estimateKey, setEstimateKey] = createSignal<string | null>(null);
  const [estimateError, setEstimateError] = createSignal<string>();

  const [checkingMode, setCheckingMode] = createSignal<"checking" | "confirming">(
    initialPending ? "confirming" : "checking",
  );
  const [checkingError, setCheckingError] = createSignal<string>();
  const [unconfirmedCode, setUnconfirmedCode] = createSignal<string>();
  const [unconfirmedNotYet, setUnconfirmedNotYet] = createSignal(false);
  const [unconfirmedChecking, setUnconfirmedChecking] = createSignal(false);
  const [earlierApprovalNotice, setEarlierApprovalNotice] = createSignal(false);
  const [browserLockMissing, setBrowserLockMissing] = createSignal(
    !hasSharedBrowserLock(),
  );

  const [fundingMissing, setFundingMissing] = createSignal(0);
  const [fundingHas, setFundingHas] = createSignal(0);
  const [fundingAddress, setFundingAddress] = createSignal<Address>(initialOwner);
  const [fundingNetwork, setFundingNetwork] = createSignal<CoinNetworkName>(
    initialCoin?.network ?? "test",
  );
  const [fundingChainId, setFundingChainId] = createSignal<number>(
    initialCoin?.chainId ?? 6343,
  );
  const [qrSrc, setQrSrc] = createSignal<string | undefined>(undefined);
  const [addingMoney, setAddingMoney] = createSignal(false);
  const [addMoneyError, setAddMoneyError] = createSignal<string>();

  // Frozen for one exact draft when CreateCoinApprovalPage opens.
  const [approvalDollars, setApprovalDollars] = createSignal<number>(50);
  const [approvalFee, setApprovalFee] = createSignal<number | null>(null);
  const [approvalCoins, setApprovalCoins] = createSignal<number | null>(null);
  const [approvalEstimateLoading, setApprovalEstimateLoading] =
    createSignal(false);
  const [approvalTermsFailed, setApprovalTermsFailed] = createSignal(false);
  const [approving, setApproving] = createSignal(false);
  const [approvalError, setApprovalError] = createSignal<CreateCoinError>();

  const [liveResult, setLiveResult] = createSignal<{
    symbol: string;
    coins: number;
    pictureSrc?: string;
  } | null>(null);

  // Live Coin Settings detail state.
  const [refreshData, setRefreshData] =
    createSignal<Web2CoinRefreshResult | null>(null);
  const [refreshLoading, setRefreshLoading] = createSignal(false);
  const [livePerDay, setLivePerDay] = createSignal(
    initialCoin?.coin ? initialCoin.coin.perDay.toLocaleString("en-US") : "1,000",
  );
  const [liveStreak, setLiveStreak] = createSignal(
    initialCoin?.coin ? initialCoin.coin.streakEnabled : true,
  );
  const [rulesError, setRulesError] = createSignal<string>();
  const [rulesSaved, setRulesSaved] = createSignal(false);
  const [savingRules, setSavingRules] = createSignal(false);

  const attemptScope = (): CoinAttemptScope => ({
    communityId: props.view.selection?.communityId,
    ownerAddress:
      (props.view.selection?.controller?.toLowerCase() as Address | undefined) ??
      fundingAddress(),
  });
  const currentPendingAttempt = () => loadPendingCoinAttempt(attemptScope());

  // Cross-tab lock: if a second window starts a launch for this same
  // (community, owner), switch this window to the read-only Check-again screen
  // so it can neither edit the coin nor trigger a second approval.
  if (typeof window !== "undefined") {
    const onStorage = (event: StorageEvent) => {
      if (!alive) return;
      const myKey = pendingCoinAttemptStorageKey(attemptScope());
      if (!myKey || (event.key !== null && event.key !== myKey)) return;
      if (loadPendingCoinAttempt(attemptScope())) {
        const s = screen();
        if (
          s === "your-coin" ||
          s === "daily-rewards" ||
          s === "add-money" ||
          s === "approve"
        ) {
          setUnconfirmedCode(undefined);
          setScreen("unconfirmed");
        }
      }
    };
    window.addEventListener("storage", onStorage);
    onCleanup(() => window.removeEventListener("storage", onStorage));
  }

  onCleanup(() => {
    alive = false;
    screenGen++;
    approvalTermsGen++;
  });

  const currentCoinView = () => props.view.coin ?? initialCoin;
  const isSetupStep = () => props.entry === "setup";
  const railStep = (step: "coin" | "approve") =>
    isSetupStep() ? step : (false as const);

  const showLiveResult = (live: {
    symbol: string;
    coins: number;
    pictureHash: string;
  }) => {
    clearPendingCoinAttempt(attemptScope());
    props.onPendingChanged?.();
    setEarlierApprovalNotice(false);
    const resolvedSrc = coinPictureUrl(live.pictureHash) ?? pictureSrc();
    setLiveResult({
      symbol: live.symbol,
      coins: live.coins,
      ...(resolvedSrc ? { pictureSrc: resolvedSrc } : {}),
    });
    setScreen("live-done");
  };

  const enterUnconfirmed = (code?: string) => {
    setUnconfirmedCode(code);
    setUnconfirmedNotYet(false);
    setUnconfirmedChecking(false);
    setScreen("unconfirmed");
  };

  async function fetchApprovalTerms(
    frozenDollars: number,
    perDayVal: number,
    streakVal: boolean,
    myTermsGen: number,
    knownFee: number | null,
  ) {
    const myScreenGen = screenGen;
    setApprovalEstimateLoading(true);
    setApprovalTermsFailed(false);
    try {
      let fee = isKnownCoinFee(knownFee) ? knownFee : null;
      const fundsDollars =
        parseCoinDollars(dollars()) ??
        currentCoinView()?.draft?.dollars ??
        frozenDollars;
      const [estSnap, fundsSnap] = await Promise.all([
        props
          .sendCoinAction("coin-estimate", {
            dollars: frozenDollars,
            perDay: perDayVal,
            streak: streakVal,
          })
          .catch(() => null),
        isKnownCoinFee(fee)
          ? Promise.resolve(null)
          : props
              .sendCoinAction("coin-funds", {
                dollars: fundsDollars,
                what: "launch",
              })
              .catch(() => null),
      ]);
      if (!alive || screenGen !== myScreenGen || approvalTermsGen !== myTermsGen) {
        return;
      }
      if (fundsSnap?.view.outcome?.action === "coin-funds") {
        const f = fundsSnap.view.outcome.funds;
        if (f.came > 0) {
          await confirmLiveOrShowUnconfirmed();
          return;
        }
        fee = isKnownCoinFee(f.fee) ? f.fee : null;
        setApprovalFee(fee);
      }
      if (
        estSnap?.view.outcome?.action === "coin-estimate" &&
        Number.isFinite(estSnap.view.outcome.estimate.coins) &&
        estSnap.view.outcome.estimate.coins > 0
      ) {
        setApprovalCoins(estSnap.view.outcome.estimate.coins);
        setApprovalTermsFailed(!isKnownCoinFee(fee));
      } else {
        setApprovalCoins(null);
        setApprovalTermsFailed(true);
      }
    } finally {
      if (alive && screenGen === myScreenGen && approvalTermsGen === myTermsGen) {
        setApprovalEstimateLoading(false);
      }
    }
  }

  function enterApproval(input: {
    pays: number;
    fee: number | null;
    address: Address;
    network: CoinNetworkName;
    chainId: number;
    precomputedCoins?: number | null;
  }) {
    const myTermsGen = ++approvalTermsGen;
    const knownFee = isKnownCoinFee(input.fee) ? input.fee : null;
    setApprovalDollars(input.pays);
    setApprovalFee(knownFee);
    setFundingAddress(input.address);
    setFundingNetwork(input.network);
    setFundingChainId(input.chainId);
    setApprovalError(undefined);
    setApprovalTermsFailed(false);
    const parsedPerDay = parseCoinPerDay(perDay()) ?? 1000;
    const expectedKey = draftTermKey(input.pays, parsedPerDay, streakBonus());
    setApprovalCoins(
      input.precomputedCoins &&
        input.precomputedCoins > 0 &&
        estimateKey() === expectedKey
        ? input.precomputedCoins
        : null,
    );
    setScreen("approve");
    void fetchApprovalTerms(
      input.pays,
      parsedPerDay,
      streakBonus(),
      myTermsGen,
      knownFee,
    );
  }

  function enterAddMoney(input: {
    missing: number;
    has: number;
    fee: number | null;
    address: Address;
    network: CoinNetworkName;
    chainId: number;
  }) {
    setFundingMissing(input.missing);
    setFundingHas(input.has);
    setApprovalFee(isKnownCoinFee(input.fee) ? input.fee : null);
    setFundingAddress(input.address);
    setFundingNetwork(input.network);
    setFundingChainId(input.chainId);
    setAddMoneyError(undefined);
    setScreen("add-money");
  }

  async function confirmLiveOrShowUnconfirmed(timeoutMs?: number) {
    const myGen = screenGen;
    const polled = await pollCoinLaunchConfirmation({
      confirmLaunch: async () => {
        const snap = await props.sendCoinAction("coin-confirm-launch", {});
        if (snap?.view.outcome?.action === "coin-confirm-launch") {
          return snap.view.outcome.confirmed;
        }
        throw Object.assign(new Error("coin_unavailable"), {
          code: "coin_unavailable",
        });
      },
      isStillOpen: () => alive && screenGen === myGen,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (!alive || screenGen !== myGen) return;
    if (polled.status === "live") {
      showLiveResult(polled.coin);
      return;
    }
    if (polled.status === "left") return;
    enterUnconfirmed(polled.status === "unconfirmed" ? polled.code : undefined);
  }

  async function waitForIndexedLaunch(timeoutMs?: number): Promise<void> {
    setCheckingMode("confirming");
    setCheckingError(undefined);
    setScreen("checking");
    await confirmLiveOrShowUnconfirmed(timeoutMs);
  }

  async function checkUnconfirmedAgain() {
    if (unconfirmedChecking()) return;
    const myGen = screenGen;
    setUnconfirmedChecking(true);
    setUnconfirmedCode(undefined);
    setUnconfirmedNotYet(false);
    try {
      const polled = await pollCoinLaunchConfirmation({
        confirmLaunch: async () => {
          const snap = await props.sendCoinAction("coin-confirm-launch", {});
          if (snap?.view.outcome?.action === "coin-confirm-launch") {
            return snap.view.outcome.confirmed;
          }
          throw Object.assign(new Error("coin_unavailable"), {
            code: "coin_unavailable",
          });
        },
        isStillOpen: () => alive && screenGen === myGen,
        stopOnCleanNotFound: true,
        timeoutMs: COIN_LOST_ANSWER_TIMEOUT_MS,
      });
      if (!alive || screenGen !== myGen) return;
      if (polled.status === "live") {
        showLiveResult(polled.coin);
        return;
      }
      if (polled.status === "not-found") {
        const pending = currentPendingAttempt();
        if (!pending) {
          await reconcileAndCheckFunding();
          return;
        }
        // One "not there" never clears an attempt: it ends only when a
        // call-embedded deadline has passed on chain, or after five minutes by
        // the chain's own block time when the call carries no deadline.
        const expiry = evaluatePendingCoinExpiry(pending, polled.chainTime);
        if (!expiry.expired) {
          if (expiry.anchorChainTime !== undefined) {
            retainPendingCoinAttempt({
              ...pending,
              preparedChainTime: expiry.anchorChainTime,
            });
          }
          setUnconfirmedChecking(false);
          setUnconfirmedNotYet(true);
          return;
        }
        clearPendingCoinAttempt(attemptScope());
        props.onPendingChanged?.();
        if (expiry.mayStillGoThrough) {
          setEarlierApprovalNotice(true);
        }
        await reconcileAndCheckFunding();
        return;
      }
      if (polled.status === "unconfirmed") {
        setUnconfirmedChecking(false);
        setUnconfirmedCode(polled.code);
      }
    } finally {
      if (alive) setUnconfirmedChecking(false);
    }
  }

  /** Reconciles any saved attempt against the chain before asking for funds
   * or approval again. When a pending attempt is retained for this
   * (community, owner), an unresolved answer enters the read-only Check-again
   * state and NEVER falls through to funding or Approve. */
  async function reconcileAndCheckFunding() {
    const pending = currentPendingAttempt();
    if (pending) {
      await waitForIndexedLaunch(COIN_LOST_ANSWER_TIMEOUT_MS);
      return;
    }

    setCheckingMode("checking");
    setCheckingError(undefined);
    setScreen("checking");
    const myGen = screenGen;

    // 1. Check existing attempts in SQLite against the chain first.
    try {
      const confirmSnap = await props.sendCoinAction("coin-confirm-launch", {});
      if (!alive || screenGen !== myGen) return;
      if (
        confirmSnap?.view.outcome?.action === "coin-confirm-launch" &&
        confirmSnap.view.outcome.confirmed.live &&
        confirmSnap.view.outcome.confirmed.coin
      ) {
        showLiveResult(confirmSnap.view.outcome.confirmed.coin);
        return;
      }
    } catch (error) {
      if (!alive || screenGen !== myGen) return;
      const code = errorCodeOf(error);
      if (code === "launch_time_missing") {
        await waitForIndexedLaunch();
        return;
      }
      setCheckingError(coinMessage(locale(), "errorUnavailable"));
      return;
    }

    // 2. Check launch funds (which also checks #isLive on chain).
    const parsedDollars =
      parseCoinDollars(dollars()) ?? currentCoinView()?.draft?.dollars ?? 50;
    try {
      const fundsSnap = await props.sendCoinAction("coin-funds", {
        dollars: parsedDollars,
        what: "launch",
      });
      if (!alive || screenGen !== myGen) return;
      if (fundsSnap?.view.outcome?.action !== "coin-funds") {
        setCheckingError(coinMessage(locale(), "errorUnavailable"));
        return;
      }
      const f = fundsSnap.view.outcome.funds;
      if (f.came > 0) {
        await waitForIndexedLaunch();
        return;
      }
      if (f.missing > 0) {
        enterAddMoney({
          missing: f.missing,
          has: f.has,
          fee: f.fee,
          address: f.address,
          network: f.network,
          chainId: f.chainId,
        });
      } else {
        enterApproval({
          pays: f.pays || parsedDollars,
          fee: f.fee,
          address: f.address,
          network: f.network,
          chainId: f.chainId,
          precomputedCoins:
            f.pays === parsedDollars ? estimateCoins() : null,
        });
      }
    } catch (error) {
      if (!alive || screenGen !== myGen) return;
      const code = errorCodeOf(error);
      if (code === "launch_time_missing") {
        await waitForIndexedLaunch();
        return;
      }
      setCheckingError(coinMessage(locale(), "errorUnavailable"));
    }
  }

  // Initial startup work when opening directly into checking or live settings.
  if (openingScreen() === "checking") {
    void reconcileAndCheckFunding();
  } else if (openingScreen() === "settings-live") {
    setRefreshLoading(true);
    void props
      .sendCoinAction("coin-refresh", {})
      .then((snap) => {
        if (!alive) return;
        if (snap?.view.outcome?.action === "coin-refresh") {
          setRefreshData(snap.view.outcome.refresh);
          if (snap.view.outcome.refresh.coin) {
            setLivePerDay(
              snap.view.outcome.refresh.coin.perDay.toLocaleString("en-US"),
            );
            setLiveStreak(snap.view.outcome.refresh.coin.streakEnabled);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setRefreshLoading(false);
      });
  }

  // Debounced rewards estimate bound to the exact (dollars, perDay, streak)
  // draft on DailyRewardsPage. Changing any input clears stale values first.
  createEffect(
    () =>
      screen() === "daily-rewards"
        ? {
            dollars: parseCoinDollars(dollars()),
            perDay: parseCoinPerDay(perDay()),
            streak: streakBonus(),
          }
        : null,
    (params) => {
      if (!params) return;
      const gen = ++estimateGen;
      if (params.dollars === null || params.perDay === null) {
        setEstimateLoading(false);
        setEstimateCoins(null);
        setEstimateDays(null);
        setEstimateKey(null);
        setEstimateError(undefined);
        return;
      }
      const d = params.dollars;
      const p = params.perDay;
      const s = params.streak;
      const key = draftTermKey(d, p, s);
      if (estimateKey() !== key) {
        setEstimateCoins(null);
        setEstimateDays(null);
        setEstimateKey(null);
      }
      setEstimateLoading(true);
      setEstimateError(undefined);
      const timer = window.setTimeout(() => {
        void props
          .sendCoinAction("coin-estimate", { dollars: d, perDay: p, streak: s })
          .then((snap) => {
            if (!alive || gen !== estimateGen) return;
            if (snap?.view.outcome?.action === "coin-estimate") {
              setEstimateCoins(snap.view.outcome.estimate.coins);
              setEstimateDays(snap.view.outcome.estimate.days);
              setEstimateKey(key);
              setEstimateError(undefined);
            } else {
              setEstimateCoins(null);
              setEstimateDays(null);
              setEstimateKey(null);
              setEstimateError(coinMessage(locale(), "estimateUnavailable"));
            }
          })
          .catch(() => {
            if (!alive || gen !== estimateGen) return;
            setEstimateCoins(null);
            setEstimateDays(null);
            setEstimateKey(null);
            setEstimateError(coinMessage(locale(), "estimateUnavailable"));
          })
          .finally(() => {
            if (alive && gen === estimateGen) setEstimateLoading(false);
          });
      }, COIN_ESTIMATE_DEBOUNCE_MS);
      return () => window.clearTimeout(timer);
    },
  );

  // Real QR code generation exclusively for the host-resolved owner address
  // (Audit point 5: never an example QR code on a real page).
  createEffect(
    () => (screen() === "add-money" ? fundingAddress() : null),
    (addr) => {
      const gen = ++qrGen;
      setQrSrc(undefined);
      if (!addr || !/^0x[0-9a-f]{40}$/i.test(addr)) return;
      void QRCode.toDataURL(addr, { width: 352, margin: 2 })
        .then((url) => {
          if (alive && gen === qrGen) setQrSrc(url);
        })
        .catch(() => {
          if (alive && gen === qrGen) setQrSrc(undefined);
        });
    },
  );

  // Quiet background funds polling while on AddMoneyPage.
  createEffect(
    () => screen() === "add-money",
    (active) => {
      if (!active) return;
      const myGen = screenGen;
      const pollOnce = async () => {
        if (
          !alive ||
          screenGen !== myGen ||
          fundsPollBusy ||
          document.hidden
        ) {
          return;
        }
        const parsedDollars =
          parseCoinDollars(dollars()) ?? currentCoinView()?.draft?.dollars ?? 50;
        fundsPollBusy = true;
        try {
          const snap = await props.sendCoinAction("coin-funds", {
            dollars: parsedDollars,
            what: "launch",
          });
          if (!alive || screenGen !== myGen) return;
          if (snap?.view.outcome?.action !== "coin-funds") return;
          const f = snap.view.outcome.funds;
          if (f.came > 0) {
            await waitForIndexedLaunch();
            return;
          }
          if (f.missing === 0) {
            enterApproval({
              pays: f.pays || parsedDollars,
              fee: f.fee,
              address: f.address,
              network: f.network,
              chainId: f.chainId,
              precomputedCoins:
                f.pays === parsedDollars ? estimateCoins() : null,
            });
            return;
          }
          setFundingMissing(f.missing);
          setFundingHas(f.has);
          setApprovalFee(isKnownCoinFee(f.fee) ? f.fee : null);
          setFundingAddress(f.address);
          setFundingNetwork(f.network);
          setFundingChainId(f.chainId);
        } catch (error) {
          if (!alive || screenGen !== myGen) return;
          if (errorCodeOf(error) === "launch_time_missing") {
            void waitForIndexedLaunch();
          }
        } finally {
          fundsPollBusy = false;
        }
      };
      const timer = window.setInterval(() => void pollOnce(), COIN_FUNDS_POLL_MS);
      const onVis = () => {
        if (!document.hidden) void pollOnce();
      };
      document.addEventListener("visibilitychange", onVis);
      return () => {
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", onVis);
      };
    },
  );

  async function choosePicture(file: File) {
    if (busy()) return;
    const req = ++pictureGen;
    const loc = locale();
    setPictureError(undefined);
    if (file.size > COMMUNITY_IMAGE_MAX_BYTES) {
      setPictureError(coinMessage(loc, "imageSize"));
      return;
    }
    setPictureReading(true);
    try {
      const type = artworkType(
        new Uint8Array(await file.slice(0, 16).arrayBuffer()),
      );
      if (!type || (file.type && file.type !== type)) {
        if (req === pictureGen) setPictureError(coinMessage(loc, "imageType"));
        return;
      }
      const prepared = await redrawCoinAvatar(file.slice(0, file.size, type));
      if (!prepared) {
        if (req === pictureGen) {
          setPictureError(coinMessage(loc, "imagePrepare"));
        }
        return;
      }
      if (alive && req === pictureGen) {
        setPicture(prepared);
        setPictureSrc(JPEG_PREFIX + prepared);
        setDirty(true);
      }
    } catch {
      if (alive && req === pictureGen) {
        setPictureError(coinMessage(loc, "imageUnreadable"));
      }
    } finally {
      if (alive && req === pictureGen) setPictureReading(false);
    }
  }

  function removePicture() {
    pictureGen++;
    setPicture("");
    setPictureSrc(undefined);
    setPictureError(undefined);
    setDirty(true);
  }

  /** Leaves setup immediately and saves behind; explicit empty fields stay
   * empty instead of falling back to an earlier draft. Works even while
   * Continue or checking is in flight. */
  function handleSkip(kind: "your-coin" | "daily-rewards" | "keep-draft") {
    if (skipping) return;
    skipping = true;
    screenGen++;
    setBusy(false);
    const shouldSaveInput =
      kind === "daily-rewards" ||
      (kind === "your-coin" &&
        (dirty() || currentCoinView()?.status === "not-finished"));
    const payload: Record<string, unknown> = shouldSaveInput
      ? {
          input: {
            name: name().trim(),
            symbol: symbol().trim().toUpperCase(),
            pictureHash: picture(),
            dollars: dollars(),
            perDay: perDay(),
            streak: streakBonus(),
          },
        }
      : {};
    props.onSkipped({ hasInput: shouldSaveInput, payload });
  }

  function continueFromYourCoin() {
    if (busy() || pictureReading()) return;
    const errors = validateCoinIdentity({ name: name(), symbol: symbol() });
    setNameError(errors.nameError);
    setSymbolError(errors.symbolError);
    if (errors.nameError || errors.symbolError) return;
    setDirty(true);
    setRewardsError(undefined);
    setScreen("daily-rewards");
  }

  async function continueFromDailyRewards() {
    if (busy()) return;
    const err = validateCoinRewards({ dollars: dollars(), perDay: perDay() });
    setRewardsError(err);
    if (err) return;
    const parsedDollars = parseCoinDollars(dollars())!;
    const parsedPerDay = parseCoinPerDay(perDay())!;
    const previousLocalSrc = pictureSrc();
    const myGen = screenGen;
    setBusy(true);
    try {
      const snap = await props.sendCoinAction("coin-keep", {
        draft: {
          name: name().trim(),
          symbol: symbol().trim().toUpperCase(),
          picture: picture(),
          dollars: parsedDollars,
          perDay: parsedPerDay,
          streak: streakBonus(),
        },
      });
      if (!alive || screenGen !== myGen) return;
      if (snap?.view.outcome?.action !== "coin-keep") {
        setCheckingError(coinMessage(locale(), "errorUnavailable"));
        setScreen("checking");
        return;
      }
      const kept = snap.view.outcome.keep;
      setPicture(kept.draft.picture);
      setPictureSrc(
        previousLocalSrc?.startsWith("data:")
          ? previousLocalSrc
          : coinPictureUrl(kept.draft.picture),
      );
      if (kept.funds === null) {
        setFundingAddress(kept.owner);
        setFundingNetwork(kept.network);
        setFundingChainId(kept.chainId);
        setCheckingError(coinMessage(locale(), "errorUnavailable"));
        setScreen("checking");
        return;
      }
      if (kept.funds.came > 0) {
        await waitForIndexedLaunch();
        return;
      }
      if (kept.funds.missing > 0) {
        enterAddMoney({
          missing: kept.funds.missing,
          has: kept.funds.has,
          fee: kept.funds.fee,
          address: kept.owner,
          network: kept.network,
          chainId: kept.chainId,
        });
      } else {
        enterApproval({
          pays: kept.funds.pays || parsedDollars,
          fee: kept.funds.fee,
          address: kept.owner,
          network: kept.network,
          chainId: kept.chainId,
          precomputedCoins:
            kept.funds.pays === parsedDollars ? estimateCoins() : null,
        });
      }
    } catch (error) {
      if (!alive || screenGen !== myGen) return;
      const code = errorCodeOf(error);
      if (code === "name_invalid") {
        setNameError("empty");
        setScreen("your-coin");
      } else if (code === "symbol_invalid") {
        setSymbolError("invalid");
        setScreen("your-coin");
      } else if (code === "picture_invalid") {
        setPictureError(coinMessage(locale(), "imageUnreadable"));
        setScreen("your-coin");
      } else if (code === "amount_invalid") {
        setRewardsError("amount");
      } else if (code === "per_day_invalid") {
        setRewardsError("perDay");
      } else if (code === "launch_time_missing") {
        await waitForIndexedLaunch();
      } else {
        setCheckingError(coinMessage(locale(), "errorUnavailable"));
        setScreen("checking");
      }
    } finally {
      if (alive) setBusy(false);
    }
  }

  async function handleAddMoney() {
    if (addingMoney() || !props.wallet.canOpenDeposit || !props.wallet.openDeposit) {
      return;
    }
    setAddingMoney(true);
    setAddMoneyError(undefined);
    try {
      const res = await props.wallet.openDeposit({
        network: fundingNetwork(),
        chainId: fundingChainId(),
        ownerAddress: fundingAddress(),
        missingDollars: fundingMissing(),
      });
      if (!alive) return;
      if (res.status === "not-ready") {
        setAddMoneyError(coinMessage(locale(), "errorNotReady"));
      } else if (res.status === "failed") {
        setAddMoneyError(coinMessage(locale(), "errorFailed"));
      }
    } catch {
      if (alive) setAddMoneyError(coinMessage(locale(), "errorFailed"));
    } finally {
      if (alive) setAddingMoney(false);
    }
  }

  async function handleApprove() {
    if (approving()) return;
    const communityId = props.view.selection?.communityId;
    if (!communityId) {
      setApprovalError("unavailable");
      return;
    }
    const myGen = screenGen;
    const lockedScope = attemptScope();
    setApproving(true);
    setApprovalError(undefined);
    const parsedPerDay = parseCoinPerDay(perDay()) ?? 1000;
    try {
      const outcome = await runCoinLaunchApproval({
        wallet: props.wallet,
        ownerAddress: fundingAddress(),
        communityId,
        wish: {
          name: name().trim(),
          symbol: symbol().trim().toUpperCase(),
          picture: picture(),
          dollars: approvalDollars(),
          perDay: parsedPerDay,
          streak: streakBonus(),
        },
        shownCoins: approvalCoins(),
        shownFee: approvalFee(),
        existingPendingAttempt: currentPendingAttempt(),
        readPendingAttempt: () => loadPendingCoinAttempt(lockedScope),
        locale: locale(),
        isStillOpen: () => alive && screen() === "approve" && screenGen === myGen,
        prepareLaunch: async (wish) => {
          const snap = await props.sendCoinAction("coin-prepare-launch", {
            wish,
          });
          if (snap?.view.outcome?.action === "coin-prepare-launch") {
            return snap.view.outcome.prepared;
          }
          throw Object.assign(new Error("coin_unavailable"), {
            code: "coin_unavailable",
          });
        },
        confirmLaunch: async () => {
          const snap = await props.sendCoinAction("coin-confirm-launch", {});
          if (snap?.view.outcome?.action === "coin-confirm-launch") {
            return snap.view.outcome.confirmed;
          }
          throw Object.assign(new Error("coin_unavailable"), {
            code: "coin_unavailable",
          });
        },
        onAttemptPrepared: (attempt) => {
          const written = retainPendingCoinAttempt(attempt);
          if (written) props.onPendingChanged?.();
          return written;
        },
        onAttemptSettled: () => {
          clearPendingCoinAttempt(lockedScope);
          props.onPendingChanged?.();
        },
      });
      if (!alive || screenGen !== myGen) return;
      switch (outcome.status) {
        case "live":
          showLiveResult(outcome.coin);
          break;
        case "unconfirmed":
          enterUnconfirmed(outcome.code);
          break;
        case "browser-unsupported":
          setBrowserLockMissing(true);
          break;
        case "not-ready":
          setApprovalError("not-ready");
          break;
        case "not-approved":
          setApprovalError("not-approved");
          break;
        case "price-changed":
          // Cancel any slower in-flight estimate so it cannot overwrite the
          // freshly simulated price-changed terms.
          approvalTermsGen++;
          setApprovalEstimateLoading(false);
          setApprovalCoins(outcome.coins);
          setApprovalFee(isKnownCoinFee(outcome.fee) ? outcome.fee : null);
          setApprovalTermsFailed(!isKnownCoinFee(outcome.fee));
          setApprovalError("price-changed");
          break;
        case "draft-mismatch":
          // Prepared launch differed from the wish shown on screen: display the
          // changed terms with NO Approve until reviewed/retried.
          approvalTermsGen++;
          setApprovalEstimateLoading(false);
          setApprovalDollars(outcome.dollars);
          setApprovalCoins(outcome.coins);
          setApprovalFee(isKnownCoinFee(outcome.fee) ? outcome.fee : null);
          setApprovalTermsFailed(true);
          break;
        case "terms-unknown":
          approvalTermsGen++;
          setApprovalEstimateLoading(false);
          setApprovalFee(null);
          setApprovalTermsFailed(true);
          break;
        case "not-enough":
          await reconcileAndCheckFunding();
          break;
        case "unavailable":
          if (outcome.code === "storage_unavailable") {
            setApprovalTermsFailed(true);
          } else {
            setApprovalError("unavailable");
          }
          break;
        case "failed":
          setApprovalError("failed");
          break;
        case "left":
          break;
      }
    } finally {
      if (alive) setApproving(false);
    }
  }

  async function handleSaveRules() {
    if (savingRules()) return;
    const parsedPerDay = parseCoinPerDay(livePerDay());
    if (parsedPerDay === null) {
      setRulesError(coinMessage(locale(), "perDayError"));
      setRulesSaved(false);
      return;
    }
    setSavingRules(true);
    setRulesError(undefined);
    setRulesSaved(false);
    try {
      const snap = await props.sendCoinAction("coin-set-rules", {
        perDay: parsedPerDay,
        streak: liveStreak(),
      });
      if (!alive) return;
      if (snap?.view.outcome?.action === "coin-set-rules") {
        setLivePerDay(
          snap.view.outcome.rules.perDay.toLocaleString("en-US"),
        );
        setLiveStreak(snap.view.outcome.rules.streak);
        setRulesSaved(true);
      } else {
        setRulesError(coinMessage(locale(), "errorUnavailable"));
      }
    } catch {
      if (alive) setRulesError(coinMessage(locale(), "errorUnavailable"));
    } finally {
      if (alive) setSavingRules(false);
    }
  }

  const coinRailNav = () => ({
    steps: COIN_SETUP_STEPS,
    ...(locale() === "ar"
      ? { labels: { coin: coinMessage("ar", "railCoin") } }
      : {}),
  });

  const approvalCountText = () =>
    isSetupStep()
      ? coinApprovalCount(Boolean(props.view.activation), locale())
      : undefined;

  const liveCoin = () => refreshData()?.coin ?? currentCoinView()?.coin ?? null;
  const approvalStorageWritable = () =>
    !props.wallet.ready || canPersistCoinAttempt(attemptScope());
  const approvalTermsUnknown = () =>
    !approvalEstimateLoading() &&
    (approvalTermsFailed() ||
      !approvalStorageWritable() ||
      approvalCoins() === null ||
      !isKnownCoinFee(approvalFee()));

  return (
    <SetupNav value={coinRailNav()}>
      <Switch>
        <Match when={screen() === "your-coin"}>
          <YourCoinPage
            busy={busy()}
            disabled={pictureReading()}
            locale={locale()}
            name={name()}
            nameError={nameError()}
            onBack={isSetupStep() ? undefined : props.onBackToSettings}
            onChoosePicture={(file) => void choosePicture(file)}
            onContinue={continueFromYourCoin}
            onNameInput={(value) => {
              setName(value);
              setNameError(undefined);
              setDirty(true);
            }}
            onRemovePicture={pictureSrc() ? removePicture : undefined}
            onSkip={() => handleSkip("your-coin")}
            onSymbolInput={(value) => {
              setSymbol(value);
              setSymbolError(undefined);
              setDirty(true);
            }}
            pictureError={pictureError()}
            pictureSrc={pictureSrc()}
            step={railStep("coin")}
            symbol={symbol()}
            symbolError={symbolError()}
          />
        </Match>
        <Match when={screen() === "daily-rewards"}>
          <DailyRewardsPage
            busy={busy()}
            dollars={dollars()}
            error={rewardsError()}
            estimateCoins={
              estimateCoins() !== null
                ? formatCoinEstimateHeadline(
                    estimateCoins()!,
                    symbol() || "COIN",
                    locale(),
                  )
                : undefined
            }
            estimateDuration={
              estimateDays() !== null
                ? formatCoinDuration(estimateDays()!, locale())
                : undefined
            }
            estimateError={estimateError()}
            estimateLoading={estimateLoading()}
            locale={locale()}
            onBack={() => {
              setBusy(false);
              setScreen("your-coin");
            }}
            onContinue={() => void continueFromDailyRewards()}
            onDollarsInput={(value) => {
              setDollars(value);
              setRewardsError(undefined);
              setEstimateCoins(null);
              setEstimateDays(null);
              setEstimateKey(null);
              setDirty(true);
            }}
            onPerDayInput={(value) => {
              setPerDay(value);
              setRewardsError(undefined);
              setEstimateCoins(null);
              setEstimateDays(null);
              setEstimateKey(null);
              setDirty(true);
            }}
            onSkip={() => handleSkip("daily-rewards")}
            onStreakBonusChange={(checked) => {
              setStreakBonus(checked);
              setEstimateCoins(null);
              setEstimateDays(null);
              setEstimateKey(null);
              setDirty(true);
            }}
            perDay={perDay()}
            pictureSrc={pictureSrc()}
            step={railStep("coin")}
            streakBonus={streakBonus()}
            symbol={symbol()}
          />
        </Match>
        <Match when={screen() === "add-money"}>
          <AddMoneyPage
            addingMoney={addingMoney()}
            address={fundingAddress()}
            canAddMoney={props.wallet.canOpenDeposit}
            count={approvalCountText()}
            earlierApprovalNotice={earlierApprovalNotice()}
            error={addMoneyError()}
            inWallet={formatCoinUsd(fundingHas())}
            locale={locale()}
            missingDollars={fundingMissing()}
            networkLabel={coinNetworkLabel(fundingNetwork(), locale())}
            onAddMoney={() => void handleAddMoney()}
            onBack={() => setScreen("daily-rewards")}
            onSkip={() => handleSkip("keep-draft")}
            qrSrc={qrSrc()}
            step={railStep("approve")}
          />
        </Match>
        <Match when={screen() === "approve"}>
          <CreateCoinApprovalPage
            approving={approving()}
            browserUnsupported={browserLockMissing()}
            count={approvalCountText()}
            earlierApprovalNotice={earlierApprovalNotice()}
            error={approvalError()}
            feeLabel={
              approvalEstimateLoading() && !isKnownCoinFee(approvalFee())
                ? "…"
                : formatCoinFee(approvalFee(), locale())
            }
            locale={locale()}
            name={name().trim()}
            networkLabel={coinNetworkLabel(fundingNetwork(), locale())}
            onApprove={() => void handleApprove()}
            onBack={() => setScreen("daily-rewards")}
            onRetryTerms={() => {
              const myTermsGen = ++approvalTermsGen;
              const parsedPerDay = parseCoinPerDay(perDay()) ?? 1000;
              void fetchApprovalTerms(
                approvalDollars(),
                parsedPerDay,
                streakBonus(),
                myTermsGen,
                approvalFee(),
              );
            }}
            ownerAddress={fundingAddress()}
            putInLabel={formatCoinUsd(approvalDollars())}
            rewardsLabel={
              approvalCoins() !== null
                ? formatCoinEstimateHeadline(
                    approvalCoins()!,
                    symbol().trim().toUpperCase(),
                    locale(),
                  )
                : approvalEstimateLoading()
                  ? "…"
                  : coinMessage(locale(), "termsUnavailable")
            }
            step={railStep("approve")}
            symbol={symbol().trim().toUpperCase()}
            termsLoading={approvalEstimateLoading()}
            termsUnknown={approvalTermsUnknown()}
          />
        </Match>
        <Match when={screen() === "unconfirmed"}>
          <CoinUnconfirmedPage
            checking={unconfirmedChecking()}
            code={unconfirmedCode()}
            leaveLabel={
              isSetupStep()
                ? coinMessage(locale(), "skip")
                : coinMessage(locale(), "backLabel")
            }
            locale={locale()}
            notYetConfirmed={unconfirmedNotYet()}
            onCheckAgain={() => void checkUnconfirmedAgain()}
            onLeave={
              isSetupStep() ? props.onLeaveUnconfirmed : props.onBackToSettings
            }
          />
        </Match>
        <Match when={screen() === "live-done" && liveResult()}>
          {(done) => (
            <CoinLivePage
              coinsLabel={formatCoinMillions(done().coins, locale())}
              locale={locale()}
              onDone={props.onDone}
              pictureSrc={done().pictureSrc}
              symbol={done().symbol}
            />
          )}
        </Match>
        <Match when={screen() === "checking"}>
          <CoinCheckingPage
            error={checkingError()}
            locale={locale()}
            mode={checkingMode()}
            onBack={
              currentPendingAttempt()
                ? undefined
                : () => setScreen("daily-rewards")
            }
            onRetry={() => void reconcileAndCheckFunding()}
            onSkip={
              currentPendingAttempt()
                ? props.onLeaveUnconfirmed
                : () => handleSkip("keep-draft")
            }
          />
        </Match>
        <Match when={screen() === "settings-live" && liveCoin()}>
          {(live) => {
            const stock = () => refreshData()?.stock ?? null;
            const upkeep = () => props.view.coinUpkeep ?? null;
            return (
              <CoinSettingsPage
                copyNeededAfterLaunch={upkeep()?.copyNeededAfterLaunch}
                deliveryHeld={upkeep()?.deliveryHeld}
                deliveryHoldReason={upkeep()?.deliveryHoldReason}
                deliveryPaused={
                  upkeep()?.deliveryPaused ??
                  currentCoinView()?.deliveryPaused ??
                  refreshData()?.deliveryPaused
                }
                feeAccountEmpty={refreshData()?.feeAccountEmpty}
                lastDelivery={upkeep() ? upkeep()!.lastDelivery : undefined}
                locale={locale()}
                name={live().name}
                networkLabel={coinNetworkLabel(
                  currentCoinView()?.network ?? "test",
                  locale(),
                )}
                onBack={props.onBackToSettings}
                onChainPaused={refreshData()?.onChainPaused}
                onPause={upkeep() ? props.onPauseDelivery : undefined}
                onPerDayInput={(value) => {
                  setLivePerDay(value);
                  setRulesError(undefined);
                  setRulesSaved(false);
                }}
                onReconcile={upkeep() ? props.onReconcileDelivery : undefined}
                onResume={upkeep() ? props.onResumeDelivery : undefined}
                onSaveRules={() => void handleSaveRules()}
                onStreakBonusChange={(checked) => {
                  setLiveStreak(checked);
                  setRulesError(undefined);
                  setRulesSaved(false);
                }}
                ownerAddress={live().owner}
                perDay={livePerDay()}
                pictureSrc={coinPictureUrl(live().pictureHash)}
                reconcileResult={props.reconcileResult}
                reconciling={props.reconciling}
                rulesError={rulesError()}
                rulesSaved={rulesSaved()}
                savingRules={savingRules()}
                signerAddress={
                  refreshData()?.signerAddress ??
                  currentCoinView()?.signerAddress
                }
                signerMatchesOnChain={
                  props.reconcileResult?.signerMatchesOnChain ??
                  refreshData()?.signerMatchesOnChain
                }
                stockDuration={
                  stock()
                    ? formatCoinDuration(stock()!.days, locale())
                    : null
                }
                stockHeadline={
                  stock()
                    ? formatCoinEstimateHeadline(
                        stock()!.left,
                        live().symbol,
                        locale(),
                      )
                    : null
                }
                stockLoading={refreshLoading()}
                streakBonus={liveStreak()}
                symbol={live().symbol}
                upkeepBusy={props.upkeepBusy}
                upkeepError={props.upkeepError}
              />
            );
          }}
        </Match>
        <Match when={screen() === "settings-unavailable"}>
          <CoinUnavailablePage
            code={currentCoinView()?.error}
            locale={locale()}
            onBack={props.onBackToSettings}
          />
        </Match>
      </Switch>
    </SetupNav>
  );
}
