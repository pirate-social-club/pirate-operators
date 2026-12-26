import type { Address, Hex } from "viem";
import { CommunityError } from "../../packages/community/common.ts";
import type { Call } from "../../packages/community-coin/chain.ts";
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
import type { CoinSendChain } from "../../packages/community-coin/send.ts";
import type {
  CoinDeliverySummary,
  CoinSkippedInput,
} from "./community-coin-storage.ts";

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
  readonly sendChain?: CoinSendChain;
  readonly oneAtATimeAddress?: Address;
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
  ): Promise<CoinFundsResult>;
  forget(what: "launch" | "add"): void;
  prepareLaunch(
    owner: Address,
    wish: Setup,
  ): Promise<{
    starter: Address;
    attempt: Hex;
    coins: number;
    days: number;
    fee: number;
    calls: Call[];
  }>;
  confirmLaunch(): Promise<{ live: boolean; coin: Coin | null }>;
  setRules(
    perDay: number,
    streak: boolean,
    now: number,
  ): { effectiveFromDay: number; perDay: number; streak: boolean };
  prepareAddMore(
    owner: Address,
    dollars: number,
  ): Promise<{ coins: number; calls: Call[]; note: string | null }>;
  acknowledgeAdded(note: string): void;
  came(): Promise<{ came: number; note: string | null }>;
  stock(members?: number): Promise<{ left: number; days: number; of: number }>;
  ownerChainView(owner: Address): Promise<CoinOwnerChainView>;
  complete(input: {
    member: string;
    activity: Activity;
    source: string;
    at: number;
  }): Promise<Shown>;
  memberBalance(member: string, wallet: Address): Promise<number>;
  memberChainView(member: string, wallet: Address): Promise<CoinMemberChainView>;
  onChainCoinBalance(wallet: Address): Promise<number>;
  onChainPaused(): Promise<boolean>;
  /** Returns the coin's Uniswap V3 pool address from CoinStarter.market(rewards), cached per launch. */
  coinPoolAddress?(): Promise<Address | null>;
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
  status: "not-set-up" | "not-finished" | "live";
  stepSkipped: boolean;
  signerAddress: Address | null;
  ownerAddress: Address | null;
  draft: Setup | null;
  skippedInput: CoinSkippedInput | null;
  coin: LiveCoinSummary | null;
  deliveryPaused: boolean;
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
  keep(input: { draft: Setup }): Promise<{
    draft: Setup;
    owner: Address;
    signerAddress: Address;
    network: CoinNetworkName;
    chainId: number;
    funds: CoinFundsResult | null;
  }>;
  skip(input?: { input?: CoinSkippedInput }): Promise<{
    status: "not-set-up" | "not-finished" | "live";
    stepSkipped: boolean;
  }>;
  funds(input: {
    dollars: number;
    what: "launch" | "add";
  }): Promise<
    CoinFundsResult & {
      address: Address;
      network: CoinNetworkName;
      chainId: number;
    }
  >;
  forget(input: { what: "launch" | "add" }): Promise<{ ok: true }>;
  prepareLaunch(input: { wish: Setup }): Promise<{
    network: CoinNetworkName;
    chainId: number;
    starter: Address;
    attempt: Hex;
    coins: number;
    days: number;
    dollars: number;
    fee: number;
    calls: Call[];
  }>;
  confirmLaunch(): Promise<{ live: boolean; coin: LiveCoinSummary | null }>;
  setRules(input: {
    perDay: number;
    streak: boolean;
  }): Promise<{ effectiveFromDay: number; perDay: number; streak: boolean }>;
  prepareAddMore(input: { dollars: number }): Promise<{
    came: boolean;
    network: CoinNetworkName;
    chainId: number;
    coins: number;
    calls: Call[];
    note: string | null;
  }>;
  acknowledgeAdded(input: { note: string }): Promise<{ ok: true }>;
  setDeliveryPaused(input: {
    paused: boolean;
  }): Promise<{ deliveryPaused: boolean }>;
  deliverNow(): Promise<{
    started: boolean;
    running: boolean;
    lastDelivery: CoinDeliverySummary | null;
  }>;
  reconcile(): Promise<{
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
  "press_invalid",
  "nonce_invalid",
  "seen_invalid",
  "send_fingerprint_mismatch",
]);

const STATUS_409 = new Set([
  "coin_not_live",
  "coin_already_live",
  "coin_not_started",
  "coin_community_required",
  "coin_owner_required",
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
  "payment_open",
  "payment_unseen",
  "press_mismatch",
  "presses_full",
]);

const STATUS_503 = new Set([
  "coin_unavailable",
  "coin_stopping",
  "coin_mainnet_refused",
  "coin_key_missing",
  "coin_key_invalid",
  "coin_key_mismatch",
  "coin_db_missing",
  "coin_db_corrupt",
  "coin_delivery_paused",
  "coin_delivery_held",
  "fee_account_empty",
  "launch_time_missing",
  "starter_missing",
  "no_connection",
  "send_missing",
  "send_reverted",
  "delivery_slow",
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

export interface MemberRateLimit {
  readonly maxRequests: number;
  readonly windowSeconds: number;
}

/** Deterministic per-member sliding-window rate limiter keyed by lowercase
 * member address and backed by the service clock (seconds). */
export function createMemberRateLimiter(
  limit: MemberRateLimit,
  clock: () => number,
  errorCode: string,
): (member: string) => void {
  const hits = new Map<string, number[]>();
  return function check(member: string): void {
    if (limit.maxRequests <= 0 || limit.windowSeconds <= 0) return;
    const now = clock();
    const cutoff = now - limit.windowSeconds;
    const key = member.toLowerCase();
    const prev = hits.get(key) ?? [];
    let firstValid = 0;
    while (firstValid < prev.length && prev[firstValid]! <= cutoff) {
      firstValid++;
    }
    const active = firstValid > 0 ? prev.slice(firstValid) : prev;
    if (active.length >= limit.maxRequests) {
      hits.set(key, active);
      const oldest = active[0]!;
      const retryAfterSeconds = Math.max(
        1,
        oldest + limit.windowSeconds - now,
      );
      throw new CoinCodedError(errorCode, 429, { retryAfterSeconds });
    }
    active.push(now);
    hits.set(key, active);
    if (hits.size > 1024) {
      for (const [k, entries] of hits) {
        if (entries.length === 0 || entries[entries.length - 1]! <= cutoff) {
          hits.delete(k);
        }
      }
    }
  };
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
    const detail =
      "detail" in error &&
      error.detail &&
      typeof error.detail === "object" &&
      !Array.isArray(error.detail)
        ? (error.detail as Record<string, unknown>)
        : undefined;
    return {
      status: error.status,
      body: { error: error.code, ...(detail ?? {}) },
    };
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
