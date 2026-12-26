import type { Address, Hex } from "viem";
import { CommunityError } from "../../packages/community/common.ts";
import type { Call, Launched } from "../../packages/community-coin/chain.ts";
import {
  LEAST_SWAP as COIN_LEAST_SWAP,
  type Attempt,
  type Coin,
  type Community,
  type Setup,
} from "../../packages/community-coin/coin.ts";
import type { Rules } from "../../packages/community-coin/days.ts";
import type {
  Activity,
  Ledger,
  Shown,
} from "../../packages/community-coin/ledger.ts";
import type { CoinNetworkName } from "../../packages/community-coin/network.ts";
import type {
  CoinDeliveryHoldReason,
  CoinDeliverySummary,
  CoinReturnMarkerState,
  CoinSkippedInput,
} from "./community-coin-storage.ts";

export type { CoinDeliveryHoldReason, CoinReturnMarkerState };

export interface CoinReturnedLaunchFound {
  address: Address;
  rewards: Address;
  starter: Address;
  signer: Address;
  name: string;
  symbol: string;
  launchedAt: number;
}

export interface CoinOrderWaitOptions {
  /** Aborted if the caller stopped waiting; never applied once aborted. */
  signal?: AbortSignal;
  /** Wall-clock epoch deadline in ms (`Date.now()`); never applied once reached. */
  deadlineMs?: number;
  /** Maximum queue wait budget in ms before writing (defaults to 3 000 ms). */
  maxWaitMs?: number;
}

export type CoinToken = "coin" | "usdm" | "eth";
export type CoinFundsResult = Awaited<ReturnType<Community["funds"]>>;
export type CoinReadyResult = Awaited<ReturnType<Community["ready"]>>;
export type CoinHistoryItem = ReturnType<Ledger["history"]>[number];
export type CoinStreakResult = ReturnType<Ledger["streak"]>;

export interface CoinTransferItem {
  txHash: Hex;
  blockNumber: string;
  to: Address;
  coins: number;
}

export interface CoinOwnerChainView {
  onChainPaused: boolean | null;
  onChainSigner: Address | null;
  signerEth: string | null;
  feeAccountEmpty: boolean | null;
  ownerFunds: {
    usdm: string;
    eth: string;
    has: number;
    ethWorth: number;
  } | null;
}

export interface CoinMemberChainView {
  coins: number;
  onChainCoins: number;
  coinWorthUsd: number;
  usdm: string;
  eth: string;
  ethWorthUsd: number;
  ready: CoinReadyResult | null;
  onChainPaused: boolean;
  chainTime: number;
}

export interface CoinProgramPort {
  coin(): Attempt | Coin | null;
  draft(): Setup | null;
  rules(): readonly Rules[];
  checkedWallet(member: string): Address | null;
  scanned(member: string, wallet: Address, subjectHash: string, at: number): void;
  streak(member: string, now: number): CoinStreakResult;
  week(member: string, now: number): boolean[];
  history(member: string): CoinHistoryItem[];
  catchUp(): Promise<void>;
  chainTime(): Promise<number>;
  estimate(
    dollars: number,
    perDay: number,
    streak: boolean,
  ): Promise<{ coins: number; days: number }>;
  keep(wish: Setup): Setup;
  funds(
    owner: Address,
    dollars: number,
    what: "launch" | "add",
    mayWrite?: () => void,
  ): Promise<CoinFundsResult>;
  forget(what: "launch" | "add"): void;
  prepareLaunch(
    owner: Address,
    wish: Setup,
    mayWrite?: () => void,
  ): Promise<{
    starter: Address;
    attempt: Hex;
    coins: number;
    days: number;
    fee: number | null;
    calls: Call[];
  }>;
  confirmLaunch(): Promise<{ live: boolean; coin: Coin | null }>;
  adoptVerified(owner: Address, launched: Launched, fallback: Setup): Promise<Coin>;
  recovered(): { returnId: string; member: string; day: number; coins: number }[];
  conflicts(): { id: Hex; member: string; paidTo: Address; coins: number }[];
  overpaid(): { member: string; excess: number }[];
  setRules(
    perDay: number,
    streak: boolean,
    now: number,
  ): { effectiveFromDay: number; perDay: number; streak: boolean };
  prepareAddMore(
    owner: Address,
    dollars: number,
    mayWrite?: () => void,
  ): Promise<{ coins: number; calls: Call[]; note: string | null }>;
  acknowledgeAdded(note: string): void;
  came(): Promise<{ came: number; note: string | null }>;
  stock(members?: number): Promise<{ left: number; days: number; of: number }>;
  ownerChainView(owner: Address): Promise<CoinOwnerChainView>;
  complete(
    input: {
      member: string;
      activity: Activity;
      source: string;
      at: number;
    },
    mayWrite?: () => void,
  ): Promise<Shown>;
  memberBalance(member: string, wallet: Address): Promise<number>;
  memberChainView(member: string, wallet: Address): Promise<CoinMemberChainView>;
  onChainCoinBalance(wallet: Address): Promise<number>;
  onChainPaused(): Promise<boolean>;
  deliver(member: string): Promise<boolean>;
  deliverAll(): Promise<{ failed: string[]; waiting: string[] }>;
  settle(): Promise<{
    openSends: number;
    settledCount: number;
    onChainSigner: Address | null;
  }>;
  quoteSwap(coins: number): Promise<{ dollars: number; leastSwap: number }>;
  prepareSwap(
    wallet: Address,
    coins: number,
    shownDollars: number,
  ): Promise<{
    since: string;
    calls: Call[];
    quotedDollars: number;
    minDollars: number;
  }>;
  prepareSend(
    wallet: Address,
    token: CoinToken,
    to: Address,
    amount: number | string,
  ): Promise<{ since: string; calls: Call[] }>;
  transfers(wallet: Address, fromBlock?: bigint): Promise<CoinTransferItem[]>;
  outcome(input: {
    wallet: Address;
    token: CoinToken;
    to?: Address;
    amount: number | string;
    since: bigint;
    priorEthWei?: bigint;
  }): Promise<{ status: "confirmed" | "not_found"; txHash?: Hex }>;
  close(): void;
}

export interface LiveCoinSummary {
  address: Address;
  rewards: Address;
  starter: Address;
  owner: Address;
  name: string;
  symbol: string;
  pictureHash: string;
  dollars: number;
  perDay: number;
  streakEnabled: boolean;
  dailyMin: number;
  dailyMax: number;
  leastSwap: number;
  coins: number;
  launchedAt: number;
}

export interface Web2CoinView {
  available: boolean;
  error?: string;
  network: CoinNetworkName;
  chainId: number;
  communityId?: Hex;
  status: "not-set-up" | "not-finished" | "live" | "key-missing";
  stepSkipped: boolean;
  signerAddress: Address | null;
  ownerAddress: Address | null;
  draft: Setup | null;
  skippedInput: CoinSkippedInput | null;
  coin: LiveCoinSummary | null;
  foundOnChain?: CoinReturnedLaunchFound | null;
  returnCheckNeeded?: boolean;
  conflictingSends?: { id: Hex; member: string; paidTo: Address; coins: number }[];
  deliveryPaused: boolean;
  deliveryHeld?: boolean;
  deliveryHoldReason?: CoinDeliveryHoldReason | null;
  lastDelivery: CoinDeliverySummary | null;
}

export interface CommunityCoinOwnerPort {
  read(): Promise<Web2CoinView>;
  readPicture(hash: string): Promise<Uint8Array | null>;
  refresh(): Promise<
    Web2CoinView & {
      stock: { left: number; days: number; of: number } | null;
      came: number;
      note: string | null;
      onChainPaused: boolean | null;
      onChainSigner: Address | null;
      signerMatchesOnChain: boolean | null;
      signerEth: string | null;
      feeAccountEmpty: boolean | null;
      ownerFunds: CoinOwnerChainView["ownerFunds"];
    }
  >;
  estimate(input: {
    dollars: number;
    perDay: number;
    streak: boolean;
  }): Promise<{ coins: number; days: number }>;
  keep(input: { draft: Setup } & CoinOrderWaitOptions): Promise<{
    draft: Setup;
    owner: Address;
    communityId: Hex;
    signerAddress: Address;
    network: CoinNetworkName;
    chainId: number;
    funds: CoinFundsResult | null;
  }>;
  skip(
    input?: { input?: CoinSkippedInput } & CoinOrderWaitOptions,
  ): Promise<{
    status: Web2CoinView["status"];
    stepSkipped: boolean;
  }>;
  funds(
    input: {
      dollars: number;
      what: "launch" | "add";
    } & CoinOrderWaitOptions,
  ): Promise<
    CoinFundsResult & {
      address: Address;
      communityId: Hex;
      network: CoinNetworkName;
      chainId: number;
    }
  >;
  forget(
    input: { what: "launch" | "add" } & CoinOrderWaitOptions,
  ): Promise<{ ok: true }>;
  prepareLaunch(
    input: {
      wish: Setup;
      expected?: {
        owner: Address;
        communityId: Hex;
      };
    } & CoinOrderWaitOptions,
  ): Promise<{
    network: CoinNetworkName;
    chainId: number;
    owner: Address;
    communityId: Hex;
    starter: Address;
    attempt: Hex;
    coins: number;
    days: number;
    dollars: number;
    fee: number | null;
    calls: Call[];
  }>;
  confirmLaunch(
    input?: CoinOrderWaitOptions,
  ): Promise<{ live: boolean; coin: LiveCoinSummary | null }>;
  setRules(
    input: {
      perDay: number;
      streak: boolean;
    } & CoinOrderWaitOptions,
  ): Promise<{ effectiveFromDay: number; perDay: number; streak: boolean }>;
  prepareAddMore(input: { dollars: number } & CoinOrderWaitOptions): Promise<{
    came: boolean;
    network: CoinNetworkName;
    chainId: number;
    coins: number;
    calls: Call[];
    note: string | null;
  }>;
  acknowledgeAdded(
    input: { note: string } & CoinOrderWaitOptions,
  ): Promise<{ ok: true }>;
  setDeliveryPaused(
    input: { paused: boolean } & CoinOrderWaitOptions,
  ): Promise<{ deliveryPaused: boolean }>;
  deliverNow(input?: CoinOrderWaitOptions): Promise<{
    started: boolean;
    running: boolean;
    lastDelivery: CoinDeliverySummary | null;
  }>;
  reconcile(input?: CoinOrderWaitOptions): Promise<{
    signerAddress: Address | null;
    onChainSigner: Address | null;
    signerMatchesOnChain: boolean | null;
    openSends: number;
    settledCount: number;
  }>;
}

const STATUS_400 = new Set([
  "invalid_json",
  "community_mismatch",
  "name_invalid",
  "symbol_invalid",
  "picture_invalid",
  "amount_invalid",
  "per_day_invalid",
  "activity_invalid",
  "source_invalid",
  "timestamp_invalid",
  "member_invalid",
  "address_invalid",
  "subject_hash_invalid",
  "swap_too_small",
]);

const STATUS_409 = new Set([
  "coin_not_live",
  "coin_already_live",
  "coin_not_started",
  "coin_community_required",
  "coin_owner_required",
  "coin_key_missing_on_return",
  "wrong_wallet",
  "source_reused",
  "palm_scan_needed",
  "wallet_changed",
  "wallet_taken",
  "palm_taken",
  "not_enough",
  "price_changed",
  "rest_later",
  "send_taken",
]);

const STATUS_503 = new Set([
  "coin_unavailable",
  "coin_order_expired",
  "coin_stopping",
  "coin_mainnet_refused",
  "coin_key_missing",
  "coin_key_invalid",
  "coin_key_mismatch",
  "coin_db_missing",
  "coin_db_corrupt",
  "coin_delivery_paused",
  "coin_delivery_held",
  "coin_return_marker_unreadable",
  "paid_more_than_earned",
  "fee_account_empty",
  "launch_time_missing",
  "starter_missing",
  "no_connection",
  "send_missing",
  "send_reverted",
  "try_again",
  "failed",
]);

export class CoinCodedError extends CommunityError {
  readonly detail?: Record<string, unknown>;
  constructor(
    code: string,
    status: number,
    detail?: Record<string, unknown>,
  ) {
    super(code, status);
    this.detail = detail;
  }
}

/** Raised by the pre-sign / pre-send guard when delivery must abort immediately
 * (shutdown, lease loss, local pause, or upgrade hold). */
export class CoinDeliveryAbortError extends CommunityError {
  constructor(code: string, status = 503) {
    super(code, status);
  }
}

export function classifyCoinError(error: unknown): {
  status: number;
  body: Record<string, unknown>;
} {
  if (error instanceof CoinCodedError) {
    return {
      status: error.status,
      body: { error: error.code, ...(error.detail ?? {}) },
    };
  }
  if (error instanceof CommunityError) {
    return { status: error.status, body: { error: error.code } };
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (STATUS_400.has(message)) {
    return { status: 400, body: { error: message } };
  }
  if (STATUS_409.has(message)) {
    return { status: 409, body: { error: message } };
  }
  if (STATUS_503.has(message)) {
    return { status: 503, body: { error: message } };
  }
  const short =
    error && typeof error === "object" && "shortMessage" in error
      ? String((error as { shortMessage?: unknown }).shortMessage)
      : message;
  if (
    /HTTP request failed|fetch failed|took too long|timed out|ECONN|ENOTFOUND/i.test(
      short,
    )
  ) {
    return { status: 503, body: { error: "no_connection" } };
  }
  return { status: 503, body: { error: "failed" } };
}

export function isCoinNetworkUnavailable(error: unknown): boolean {
  const { body } = classifyCoinError(error);
  return body.error === "no_connection" || body.error === "failed";
}

export function liveCoinSummaryOf(
  coin: Coin,
  rules: readonly Rules[],
): LiveCoinSummary {
  const current = rules.at(-1);
  const perDay = current?.perDay ?? coin.perDay;
  const streakEnabled = current?.streak ?? coin.streak;
  return {
    address: coin.coin.toLowerCase() as Address,
    rewards: coin.rewards.toLowerCase() as Address,
    starter: coin.starter.toLowerCase() as Address,
    owner: coin.owner.toLowerCase() as Address,
    name: coin.name,
    symbol: coin.symbol,
    pictureHash: coin.picture,
    dollars: coin.dollars,
    perDay,
    streakEnabled,
    dailyMin: perDay,
    dailyMax: streakEnabled ? perDay * 2 : perDay,
    leastSwap: COIN_LEAST_SWAP,
    coins: coin.coins,
    launchedAt: coin.at,
  };
}

/** Degraded owner port returned when the coin service fails to open on startup
 * (for example `coin_key_missing` or `coin_mainnet_refused`), keeping setup
 * and the site fully usable while surfacing the exact non-secret error code. */
export function degradedCoinOwnerPort(
  errorCode: string,
  network: CoinNetworkName,
  chainId: number,
): CommunityCoinOwnerPort {
  const fail = async (): Promise<never> => {
    throw new CommunityError(errorCode, 503);
  };
  const view: Web2CoinView = {
    available: false,
    error: errorCode,
    network,
    chainId,
    status: "not-set-up",
    stepSkipped: false,
    signerAddress: null,
    ownerAddress: null,
    draft: null,
    skippedInput: null,
    coin: null,
    deliveryPaused: false,
    deliveryHeld: false,
    deliveryHoldReason: null,
    lastDelivery: null,
  };
  return {
    read: async () => view,
    readPicture: async () => null,
    refresh: async () => ({
      ...view,
      stock: null,
      came: 0,
      note: null,
      onChainPaused: null,
      onChainSigner: null,
      signerMatchesOnChain: null,
      signerEth: null,
      feeAccountEmpty: null,
      ownerFunds: null,
    }),
    estimate: fail,
    keep: fail,
    skip: fail,
    funds: fail,
    forget: fail,
    prepareLaunch: fail,
    confirmLaunch: fail,
    setRules: fail,
    prepareAddMore: fail,
    acknowledgeAdded: fail,
    setDeliveryPaused: fail,
    deliverNow: fail,
    reconcile: fail,
  };
}
