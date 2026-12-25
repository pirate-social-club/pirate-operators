// Installed Wizard controller for community coin setup and Settings detail.
// Wires #705 display components to the host coin service owner actions,
// generates the owner's real QR code (never an example fallback), polls launch
// funds with the 90% rule, persists attempts before any wallet handoff, checks
// the chain before asking again, and never blocks setup when the coin service
// fails or stays silent.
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
  CoinUnavailablePage,
  CreateCoinApprovalPage,
  DailyRewardsPage,
  YourCoinPage,
  type CreateCoinError,
} from "./setup/coin-pages.tsx";
import {
  COIN_ESTIMATE_DEBOUNCE_MS,
  COIN_FUNDS_POLL_MS,
  clearPendingCoinAttempt,
  coinApprovalCount,
  coinFormFromView,
  coinPictureUrl,
  loadPendingCoinAttempt,
  parseCoinDollars,
  parseCoinPerDay,
  resumesAtFunding,
  retainPendingCoinAttempt,
  validateCoinIdentity,
  validateCoinRewards,
} from "./setup/coin-step.ts";
import { COMMUNITY_IMAGE_MAX_BYTES } from "./setup/community-images.tsx";
import { isArabic, SetupNav } from "./setup/setup-shell.tsx";

type CoinScreen =
  | "checking"
  | "your-coin"
  | "daily-rewards"
  | "add-money"
  | "approve"
  | "live-done"
  | "settings-live"
  | "settings-unavailable";

const JPEG_PREFIX = "data:image/jpeg;base64,";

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
  onSkipped: () => void;
}

export function Web2CoinFlow(props: Web2CoinFlowProps) {
  const locale = (): CoinLocale => (isArabic() ? "ar" : "en");
  const initialCoin = props.view.coin ?? null;
  const initialPending = loadPendingCoinAttempt();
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
  let qrGen = 0;
  let fundsPollBusy = false;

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
  const [estimateError, setEstimateError] = createSignal<string>();

  const [checkingMode, setCheckingMode] = createSignal<"checking" | "confirming">(
    initialPending ? "confirming" : "checking",
  );
  const [checkingError, setCheckingError] = createSignal<string>();

  const [fundingMissing, setFundingMissing] = createSignal(0);
  const [fundingHas, setFundingHas] = createSignal(0);
  const [fundingAddress, setFundingAddress] = createSignal<Address>(
    (props.view.selection?.controller?.toLowerCase() ??
      initialCoin?.ownerAddress ??
      "0x0000000000000000000000000000000000000000") as Address,
  );
  const [fundingNetwork, setFundingNetwork] = createSignal<CoinNetworkName>(
    initialCoin?.network ?? "test",
  );
  const [fundingChainId, setFundingChainId] = createSignal<number>(
    initialCoin?.chainId ?? 6343,
  );
  const [qrSrc, setQrSrc] = createSignal<string | undefined>(undefined);
  const [addingMoney, setAddingMoney] = createSignal(false);
  const [addMoneyError, setAddMoneyError] = createSignal<string>();

  // Frozen at the moment CreateCoinApprovalPage opens.
  const [approvalDollars, setApprovalDollars] = createSignal<number>(50);
  const [approvalFee, setApprovalFee] = createSignal<number>(0);
  const [approvalCoins, setApprovalCoins] = createSignal<number | null>(null);
  const [approvalEstimateLoading, setApprovalEstimateLoading] =
    createSignal(false);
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

  onCleanup(() => {
    alive = false;
    screenGen++;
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
    clearPendingCoinAttempt();
    const resolvedSrc = coinPictureUrl(live.pictureHash) ?? pictureSrc();
    setLiveResult({
      symbol: live.symbol,
      coins: live.coins,
      ...(resolvedSrc ? { pictureSrc: resolvedSrc } : {}),
    });
    setScreen("live-done");
  };

  async function fetchApprovalEstimate(
    frozenDollars: number,
    perDayVal: number,
    streakVal: boolean,
  ) {
    const myGen = screenGen;
    setApprovalEstimateLoading(true);
    try {
      const snap = await props.sendCoinAction("coin-estimate", {
        dollars: frozenDollars,
        perDay: perDayVal,
        streak: streakVal,
      });
      if (!alive || screenGen !== myGen) return;
      if (snap?.view.outcome?.action === "coin-estimate") {
        setApprovalCoins(snap.view.outcome.estimate.coins);
      }
    } catch {
      // If estimate fails, keep any prior estimate or allow retry cleanly.
    } finally {
      if (alive && screenGen === myGen) setApprovalEstimateLoading(false);
    }
  }

  function enterApproval(input: {
    pays: number;
    fee: number;
    address: Address;
    network: CoinNetworkName;
    chainId: number;
    precomputedCoins?: number | null;
  }) {
    setApprovalDollars(input.pays);
    setApprovalFee(input.fee);
    setFundingAddress(input.address);
    setFundingNetwork(input.network);
    setFundingChainId(input.chainId);
    setApprovalError(undefined);
    setApprovalCoins(input.precomputedCoins ?? null);
    setScreen("approve");
    const parsedPerDay = parseCoinPerDay(perDay()) ?? 1000;
    void fetchApprovalEstimate(input.pays, parsedPerDay, streakBonus());
  }

  function enterAddMoney(input: {
    missing: number;
    has: number;
    fee: number;
    address: Address;
    network: CoinNetworkName;
    chainId: number;
  }) {
    setFundingMissing(input.missing);
    setFundingHas(input.has);
    setApprovalFee(input.fee);
    setFundingAddress(input.address);
    setFundingNetwork(input.network);
    setFundingChainId(input.chainId);
    setAddMoneyError(undefined);
    setScreen("add-money");
  }

  async function waitForIndexedLaunch(): Promise<boolean> {
    setCheckingMode("confirming");
    setCheckingError(undefined);
    setScreen("checking");
    const myGen = screenGen;
    const polled = await pollCoinLaunchConfirmation({
      confirmLaunch: async () => {
        const snap = await props.sendCoinAction("coin-confirm-launch", {});
        if (snap?.view.outcome?.action === "coin-confirm-launch") {
          return snap.view.outcome.confirmed;
        }
        return { live: false, coin: null };
      },
      isStillOpen: () => alive && screenGen === myGen,
    });
    if (!alive || screenGen !== myGen) return true;
    if (polled.status === "live") {
      showLiveResult(polled.coin);
      return true;
    }
    if (polled.status === "left") return true;
    setCheckingError(coinMessage(locale(), "errorFailed"));
    return false;
  }

  /** Reconciles any saved attempt against the chain before asking for funds
   * or approval again. */
  async function reconcileAndCheckFunding() {
    setCheckingMode(loadPendingCoinAttempt() ? "confirming" : "checking");
    setCheckingError(undefined);
    setScreen("checking");
    const myGen = screenGen;

    // 1. Check existing attempts on chain first (zero RPC if none saved).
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
      if (code === "coin_unavailable" || code === "coin_key_missing") {
        setCheckingError(coinMessage(locale(), "errorUnavailable"));
        return;
      }
    }

    // 2. Check launch funds (which also runs #isLive on chain).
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
        showLiveResult({
          symbol: symbol().trim().toUpperCase() || "COIN",
          coins: f.came,
          pictureHash: picture(),
        });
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

  // Debounced rewards estimate while editing DailyRewardsPage.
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
        setEstimateError(undefined);
        return;
      }
      const d = params.dollars;
      const p = params.perDay;
      const s = params.streak;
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
              setEstimateError(undefined);
            } else {
              setEstimateCoins(null);
              setEstimateDays(null);
              setEstimateError(coinMessage(locale(), "estimateUnavailable"));
            }
          })
          .catch(() => {
            if (!alive || gen !== estimateGen) return;
            setEstimateCoins(null);
            setEstimateDays(null);
            setEstimateError(coinMessage(locale(), "estimateUnavailable"));
          })
          .finally(() => {
            if (alive && gen === estimateGen) setEstimateLoading(false);
          });
      }, COIN_ESTIMATE_DEBOUNCE_MS);
      onCleanup(() => window.clearTimeout(timer));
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
            const cSnap = await props
              .sendCoinAction("coin-confirm-launch", {})
              .catch(() => null);
            if (!alive || screenGen !== myGen) return;
            if (
              cSnap?.view.outcome?.action === "coin-confirm-launch" &&
              cSnap.view.outcome.confirmed.live &&
              cSnap.view.outcome.confirmed.coin
            ) {
              showLiveResult(cSnap.view.outcome.confirmed.coin);
              return;
            }
            showLiveResult({
              symbol: symbol().trim().toUpperCase() || "COIN",
              coins: f.came,
              pictureHash: picture(),
            });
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
          setApprovalFee(f.fee);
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
      onCleanup(() => {
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", onVis);
      });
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

  async function handleSkip(kind: "your-coin" | "daily-rewards" | "keep-draft") {
    const loc = locale();
    const shouldSaveInput =
      kind === "daily-rewards" ||
      (kind === "your-coin" &&
        (dirty() || currentCoinView()?.status === "not-finished"));
    const payload = shouldSaveInput
      ? {
          input: {
            ...(name().trim() ? { name: name().trim() } : {}),
            ...(symbol().trim() ? { symbol: symbol().trim().toUpperCase() } : {}),
            ...(picture() ? { pictureHash: picture() } : {}),
            ...(kind === "daily-rewards" || dirty()
              ? {
                  dollars: dollars(),
                  perDay: perDay(),
                  streak: streakBonus(),
                }
              : {}),
          },
        }
      : {};
    // Leave immediately after best-effort save so a coin service failure never
    // holds up setup or traps the owner.
    try {
      await props.sendCoinAction("coin-skip", payload);
    } catch {
      void loc;
    }
    if (alive) props.onSkipped();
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
      if (!alive) return;
      if (snap?.view.outcome?.action !== "coin-keep") {
        setCheckingError(coinMessage(locale(), "errorUnavailable"));
        setScreen("checking");
        return;
      }
      const kept = snap.view.outcome.keep;
      setPicture(kept.draft.picture);
      // Preserve local JPEG data URL in-session while also storing the hash for
      // reloads (fallback if readPicture is not yet mounted on the host).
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
        const cSnap = await props
          .sendCoinAction("coin-confirm-launch", {})
          .catch(() => null);
        if (!alive) return;
        if (
          cSnap?.view.outcome?.action === "coin-confirm-launch" &&
          cSnap.view.outcome.confirmed.live &&
          cSnap.view.outcome.confirmed.coin
        ) {
          showLiveResult(cSnap.view.outcome.confirmed.coin);
          return;
        }
        showLiveResult({
          symbol: kept.draft.symbol,
          coins: kept.funds.came,
          pictureHash: kept.draft.picture,
        });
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
      if (!alive) return;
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
    const myGen = screenGen;
    setApproving(true);
    setApprovalError(undefined);
    const parsedPerDay = parseCoinPerDay(perDay()) ?? 1000;
    try {
      const outcome = await runCoinLaunchApproval({
        wallet: props.wallet,
        ownerAddress: fundingAddress(),
        ...(props.view.selection?.communityId
          ? { communityId: props.view.selection.communityId }
          : {}),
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
          return { live: false, coin: null };
        },
        onAttemptPrepared: retainPendingCoinAttempt,
        onAttemptSettled: clearPendingCoinAttempt,
      });
      if (!alive || screenGen !== myGen) return;
      switch (outcome.status) {
        case "live":
          showLiveResult(outcome.coin);
          break;
        case "not-ready":
          setApprovalError("not-ready");
          break;
        case "not-approved":
          setApprovalError("not-approved");
          break;
        case "price-changed":
          setApprovalCoins(outcome.coins);
          setApprovalFee(outcome.fee);
          setApprovalError("price-changed");
          break;
        case "not-enough":
          await reconcileAndCheckFunding();
          break;
        case "unavailable":
          setApprovalError("unavailable");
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
            onSkip={() => void handleSkip("your-coin")}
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
            onBack={() => setScreen("your-coin")}
            onContinue={() => void continueFromDailyRewards()}
            onDollarsInput={(value) => {
              setDollars(value);
              setRewardsError(undefined);
              setDirty(true);
            }}
            onPerDayInput={(value) => {
              setPerDay(value);
              setRewardsError(undefined);
              setDirty(true);
            }}
            onSkip={() => void handleSkip("daily-rewards")}
            onStreakBonusChange={(checked) => {
              setStreakBonus(checked);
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
            error={addMoneyError()}
            inWallet={formatCoinUsd(fundingHas())}
            locale={locale()}
            missingDollars={fundingMissing()}
            networkLabel={coinNetworkLabel(fundingNetwork(), locale())}
            onAddMoney={() => void handleAddMoney()}
            onBack={() => setScreen("daily-rewards")}
            onSkip={() => void handleSkip("keep-draft")}
            qrSrc={qrSrc()}
            step={railStep("approve")}
          />
        </Match>
        <Match when={screen() === "approve"}>
          <CreateCoinApprovalPage
            approveDisabled={
              props.wallet.ready &&
              approvalCoins() === null &&
              approvalEstimateLoading()
            }
            approving={approving()}
            count={approvalCountText()}
            error={approvalError()}
            feeLabel={formatCoinFee(approvalFee(), locale())}
            locale={locale()}
            name={name().trim()}
            onApprove={() => void handleApprove()}
            onBack={() => setScreen("daily-rewards")}
            putInLabel={formatCoinUsd(approvalDollars())}
            rewardsLabel={
              approvalCoins() !== null
                ? formatCoinEstimateHeadline(
                    approvalCoins()!,
                    symbol().trim().toUpperCase(),
                    locale(),
                  )
                : "…"
            }
            step={railStep("approve")}
            symbol={symbol().trim().toUpperCase()}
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
            onBack={() => setScreen("daily-rewards")}
            onRetry={() => void reconcileAndCheckFunding()}
            onSkip={() => void handleSkip("keep-draft")}
          />
        </Match>
        <Match when={screen() === "settings-live" && liveCoin()}>
          {(live) => {
            const stock = () => refreshData()?.stock ?? null;
            return (
              <CoinSettingsPage
                deliveryPaused={
                  refreshData()?.deliveryPaused ??
                  currentCoinView()?.deliveryPaused
                }
                feeAccountEmpty={refreshData()?.feeAccountEmpty}
                locale={locale()}
                name={live().name}
                networkLabel={coinNetworkLabel(
                  currentCoinView()?.network ?? "test",
                  locale(),
                )}
                onBack={props.onBackToSettings}
                onChainPaused={refreshData()?.onChainPaused}
                onPerDayInput={(value) => {
                  setLivePerDay(value);
                  setRulesError(undefined);
                  setRulesSaved(false);
                }}
                onSaveRules={() => void handleSaveRules()}
                onStreakBonusChange={(checked) => {
                  setLiveStreak(checked);
                  setRulesError(undefined);
                  setRulesSaved(false);
                }}
                ownerAddress={live().owner}
                perDay={livePerDay()}
                pictureSrc={coinPictureUrl(live().pictureHash)}
                rulesError={rulesError()}
                rulesSaved={rulesSaved()}
                savingRules={savingRules()}
                signerAddress={
                  refreshData()?.signerAddress ??
                  currentCoinView()?.signerAddress
                }
                signerMatchesOnChain={refreshData()?.signerMatchesOnChain}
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
