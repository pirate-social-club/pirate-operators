import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  CommunityError,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import {
  assertCoinNetworkAllowed,
  type CoinNetworkName,
} from "../../packages/community-coin/network.ts";
import {
  DAY as COIN_DAY_SECONDS,
  dayOf as coinDayOf,
  EPOCH as COIN_EPOCH_SECONDS,
} from "../../packages/community-coin/days.ts";
import { LEAST_SWAP as COIN_LEAST_SWAP } from "../../packages/community-coin/coin.ts";
import {
  isUpgradeHeldOnDisk,
  type CoinDeliverySummary,
  type CoinSkippedInput,
  type CoinStorageHandle,
} from "./community-coin-storage.ts";

export { COIN_DAY_SECONDS, COIN_EPOCH_SECONDS, COIN_LEAST_SWAP, coinDayOf };
export const COIN_WEEK_SECONDS = 7 * COIN_DAY_SECONDS;
export const COIN_MAX_FUTURE_SKEW_SECONDS = 600;

export type CoinActivity = "study" | "karaoke" | "dance";
export type CoinToken = "coin" | "usdm" | "eth";

export interface CoinSetup {
  name: string;
  symbol: string;
  picture: string;
  dollars: number;
  perDay: number;
  streak: boolean;
}

export interface CoinAttempt extends CoinSetup {
  state: "prepared";
  attempt: Hex;
  starter: Address;
  owner: Address;
}

export interface CoinLive extends CoinSetup {
  state: "live";
  starter: Address;
  attempt: Hex;
  coin: Address;
  rewards: Address;
  owner: Address;
  coins: number;
  /** Launch block timestamp in seconds from on-chain Started event. */
  at: number;
}

export interface CoinCall {
  to: Address;
  data: Hex;
  value: string;
}

export interface CoinShown {
  day: number;
  first: boolean;
  coins: number;
  bonus: number;
  streak: number;
  tomorrow: number;
  nextBonus: { day: number; coins: number } | null;
  empty: boolean;
}

export interface CoinFundsResult {
  came: number;
  note: string | null;
  has: number;
  fee: number;
  missing: number;
  pays: number;
}

export interface CoinReadyResult {
  coins: number;
  moreTomorrow: boolean;
}

export interface CoinHistoryItem {
  day: number;
  activity: CoinActivity;
  coins: number;
  bonus: number;
}

export interface CoinTransferItem {
  txHash: Hex;
  blockNumber: string;
  to: Address;
  coins: number;
}

export interface CoinRule {
  from: number;
  perDay: number;
  streak: boolean;
}

export interface CoinProgramPort {
  coin(): CoinAttempt | CoinLive | null;
  draft(): CoinSetup | null;
  rules(): readonly CoinRule[];
  checkedWallet(member: string): Address | null;
  scanned(member: string, wallet: Address, subjectHash: string, at: number): void;
  streak(
    member: string,
    now: number,
  ): {
    days: number;
    doneToday: boolean;
    nextBonus: { day: number; coins: number } | null;
  };
  week(member: string, now: number): boolean[];
  history(member: string): CoinHistoryItem[];
  catchUp(): Promise<void>;
  estimate(
    dollars: number,
    perDay: number,
    streak: boolean,
  ): Promise<{ coins: number; days: number }>;
  keep(wish: CoinSetup): CoinSetup;
  funds(
    owner: Address,
    dollars: number,
    what: "launch" | "add",
  ): Promise<CoinFundsResult>;
  forget(what: "launch" | "add"): void;
  prepareLaunch(
    owner: Address,
    wish: CoinSetup,
  ): Promise<{
    starter: Address;
    attempt: Hex;
    coins: number;
    days: number;
    fee: number;
    calls: CoinCall[];
  }>;
  confirmLaunch(): Promise<{ live: boolean; coin: CoinLive | null }>;
  setRules(
    perDay: number,
    streak: boolean,
    now: number,
  ): { effectiveFromDay: number; perDay: number; streak: boolean };
  prepareAddMore(
    owner: Address,
    dollars: number,
  ): Promise<{ coins: number; calls: CoinCall[]; note: string | null }>;
  acknowledgeAdded(note: string): void;
  came(): Promise<{ came: number; note: string | null }>;
  stock(members?: number): Promise<{ left: number; days: number; of: number }>;
  ownerChainView(owner: Address): Promise<{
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
  }>;
  complete(input: {
    member: string;
    activity: CoinActivity;
    source: string;
    at: number;
  }): Promise<CoinShown>;
  memberBalance(member: string, wallet: Address): Promise<number>;
  memberChainView(
    member: string,
    wallet: Address,
  ): Promise<{
    coins: number;
    coinWorthUsd: number;
    usdm: string;
    eth: string;
    ethWorthUsd: number;
    ready: CoinReadyResult | null;
    onChainPaused: boolean;
  }>;
  onChainCoinBalance(wallet: Address): Promise<number>;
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
    calls: CoinCall[];
    quotedDollars: number;
    minDollars: number;
  }>;
  prepareSend(
    wallet: Address,
    token: CoinToken,
    to: Address,
    amount: number,
  ): Promise<{ since: string; calls: CoinCall[] }>;
  transfers(wallet: Address, fromBlock?: bigint): Promise<CoinTransferItem[]>;
  outcome(input: {
    wallet: Address;
    token: CoinToken;
    to?: Address;
    amount: number;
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
  draft: CoinSetup | null;
  skippedInput: CoinSkippedInput | null;
  coin: LiveCoinSummary | null;
  deliveryPaused: boolean;
  lastDelivery: CoinDeliverySummary | null;
}

export interface CommunityCoinOwnerPort {
  read(): Promise<Web2CoinView>;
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
      ownerFunds: {
        usdm: string;
        eth: string;
        has: number;
        ethWorth: number;
      } | null;
    }
  >;
  estimate(input: {
    dollars: number;
    perDay: number;
    streak: boolean;
  }): Promise<{ coins: number; days: number }>;
  keep(input: { draft: CoinSetup }): Promise<{
    draft: CoinSetup;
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
  prepareLaunch(input: { wish: CoinSetup }): Promise<{
    network: CoinNetworkName;
    chainId: number;
    starter: Address;
    attempt: Hex;
    coins: number;
    days: number;
    dollars: number;
    fee: number;
    calls: CoinCall[];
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
    calls: CoinCall[];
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

export interface CommunityCoinServiceInputs {
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
  configurationRoot?: string;
  clock?: () => number;
  /** Host-resolved community owner (`controller` from setup's record). */
  resolveOwner?: () => Promise<Address | null> | Address | null;
  /** Lazily opens existing storage (or returns null when no coin has ever been initialized). */
  getExistingStorage(): Promise<CoinStorageHandle | null>;
  /** Atomically initializes storage + key when the owner first writes state. */
  ensureStorage(): Promise<CoinStorageHandle>;
  /** Creates the domain program adapter bound to an opened storage handle. */
  openProgram(storage: CoinStorageHandle): CoinProgramPort;
  /** Optional read-only estimator available even before storage is initialized. */
  estimateWithoutStorage?: (
    dollars: number,
    perDay: number,
    streak: boolean,
  ) => Promise<{ coins: number; days: number }>;
  /** Optional USDm/ETH send preparation when storage has not been created yet. */
  prepareStandaloneSend?: (
    token: "usdm" | "eth",
    to: Address,
    amount: number,
  ) => Promise<{ since: string; calls: CoinCall[] }>;
  /** Optional USDm/ETH outcome check when storage has not been created yet. */
  checkStandaloneOutcome?: (input: {
    wallet: Address;
    token: "usdm" | "eth";
    to?: Address;
    amount: number;
    since: bigint;
    priorEthWei?: bigint;
  }) => Promise<{ status: "confirmed" | "not_found"; txHash?: Hex }>;
  /** Optional lease guard checked before mutating/signing operations. */
  assertHeld?: () => Promise<void> | void;
}

const VALID_ACTIVITIES = new Set<CoinActivity>(["study", "karaoke", "dance"]);
const VALID_TOKENS = new Set<CoinToken>(["coin", "usdm", "eth"]);
const PICTURE_PATH_RE = /^\/v1\/picture\/([0-9a-f]{64})$/;
const SUBJECT_HASH_RE = /^0x[0-9a-f]{64}$/i;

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

function classifyError(error: unknown): {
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

function isNetworkUnavailable(error: unknown): boolean {
  const { body } = classifyError(error);
  return body.error === "no_connection" || body.error === "failed";
}

function liveSummaryOf(
  coin: CoinLive,
  rules: readonly CoinRule[],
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

function normalizeAddress(value: unknown, code = "address_invalid"): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new CommunityError(code, 400);
  }
  const lower = value.toLowerCase() as Address;
  if (lower === zeroAddress) throw new CommunityError(code, 400);
  return lower;
}

function validateCompletionAt(value: unknown, nowSeconds: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > nowSeconds + COIN_MAX_FUTURE_SKEW_SECONDS
  ) {
    throw new CommunityError("timestamp_invalid", 400);
  }
  return value;
}

function nextDeliveryDueAt(last: CoinDeliverySummary | null): number {
  if (!last) return 0;
  const interval =
    last.waitingCount > 0 || last.failedCount > 0
      ? COIN_DAY_SECONDS
      : COIN_WEEK_SECONDS;
  return last.at + interval;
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

/** Host-side community coin service: serves the narrow site socket
 * (`COMMUNITY_COIN_SERVICE`) and the in-process paired Wizard owner port over
 * one writer, one SQLite database, and one private signer key. */
export function createCommunityCoinService(input: CommunityCoinServiceInputs) {
  assertCoinNetworkAllowed(input.network, { chainId: input.chainId });
  const clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  const communityId = input.communityId.toLowerCase() as Hex;

  let openedStorage: CoinStorageHandle | null = null;
  let openedProgram: CoinProgramPort | null = null;
  let startedCatchUp = false;
  let activeSweep: Promise<void> | null = null;
  let closed = false;

  // Internal waiting queue: serializes coin actions and funds polls in order
  // without holding setup's global busy lock or refusing overlapping polls.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => {}).then(async () => {
      if (closed) throw new CommunityError("coin_unavailable", 503);
      if (input.assertHeld) await input.assertHeld();
      return fn();
    });
    queue = next;
    return next;
  };

  function maybeStartCatchUp(program: CoinProgramPort) {
    if (startedCatchUp || closed) return;
    if (program.coin()?.state !== "live") return;
    startedCatchUp = true;
    // Call catchUp() once at start and let it fail quietly; any later payment
    // or balance read awaits it and retries automatically if it failed.
    void program.catchUp().catch(() => {});
  }

  async function existingSession(): Promise<{
    storage: CoinStorageHandle;
    program: CoinProgramPort;
  } | null> {
    if (openedStorage && openedProgram) {
      return { storage: openedStorage, program: openedProgram };
    }
    const storage = await input.getExistingStorage();
    if (!storage) return null;
    openedStorage = storage;
    openedProgram = input.openProgram(storage);
    maybeStartCatchUp(openedProgram);
    return { storage: openedStorage, program: openedProgram };
  }

  async function ensureSession(): Promise<{
    storage: CoinStorageHandle;
    program: CoinProgramPort;
  }> {
    if (openedStorage && openedProgram) {
      return { storage: openedStorage, program: openedProgram };
    }
    const storage = await input.ensureStorage();
    openedStorage = storage;
    openedProgram = input.openProgram(storage);
    maybeStartCatchUp(openedProgram);
    return { storage: openedStorage, program: openedProgram };
  }

  async function resolveOwnerRequired(): Promise<Address> {
    const resolved = input.resolveOwner ? await input.resolveOwner() : null;
    if (
      !resolved ||
      !isAddress(resolved) ||
      resolved.toLowerCase() === zeroAddress
    ) {
      throw new CommunityError("coin_owner_required", 409);
    }
    return resolved.toLowerCase() as Address;
  }

  /** Local delivery pause and upgrade hold only. Returns are reconciled
   * natively by Community.catchUp(), never via web2-return-hold.json. */
  async function deliveryBlockReason(
    storage: CoinStorageHandle,
  ): Promise<"coin_delivery_paused" | "coin_delivery_held" | null> {
    const meta = storage.readMeta();
    if (meta.deliveryPaused) return "coin_delivery_paused";
    if (await isUpgradeHeldOnDisk(input.configurationRoot)) {
      return "coin_delivery_held";
    }
    return null;
  }

  async function assertDeliveryAllowed(storage: CoinStorageHandle) {
    const reason = await deliveryBlockReason(storage);
    if (reason) throw new CommunityError(reason, 503);
  }

  async function bringOnChain(
    storage: CoinStorageHandle,
    program: CoinProgramPort,
    member: string,
    wallet: Address,
    minCoins: number,
  ): Promise<number> {
    // Pause, upgrade holds, and daily ceilings stop deliveries only. Look at
    // the member's on-chain wallet first: if it already holds enough, no
    // delivery and no wait.
    const already = await program.onChainCoinBalance(wallet);
    if (already >= minCoins) return already;
    await assertDeliveryAllowed(storage);
    const total = await program.memberBalance(member, wallet);
    if (total < minCoins) throw new CommunityError("not_enough", 409);
    await program.deliver(member);
    let after = await program.onChainCoinBalance(wallet);
    for (let i = 0; i < 4 && after < minCoins; i++) {
      await new Promise((ok) => setTimeout(ok, 250));
      after = await program.onChainCoinBalance(wallet);
    }
    if (after < minCoins) {
      const chainView = await program
        .memberChainView(member, wallet)
        .catch(() => null);
      throw new CoinCodedError("rest_later", 409, {
        onChainCoins: after,
        ready: chainView?.ready ?? null,
      });
    }
    return after;
  }

  function startSweepIfEligible(
    storage: CoinStorageHandle,
    program: CoinProgramPort,
    manual: boolean,
  ): {
    started: boolean;
    running: boolean;
    lastDelivery: CoinDeliverySummary | null;
    nextDueAt: number;
  } {
    const meta = storage.readMeta();
    const lastDelivery = meta.lastDeliveryResult;
    const nextDueAt = nextDeliveryDueAt(lastDelivery);
    if (activeSweep) {
      return { started: false, running: true, lastDelivery, nextDueAt };
    }
    const coin = program.coin();
    if (coin?.state !== "live") {
      return { started: false, running: false, lastDelivery, nextDueAt };
    }
    if (!manual && clock() < nextDueAt) {
      return { started: false, running: false, lastDelivery, nextDueAt };
    }
    activeSweep = (async () => {
      try {
        if ((await deliveryBlockReason(storage)) !== null) return;
        // deliverAll() runs catchUp() (which also settles open sends) and
        // throws if books cannot be compared; when it throws, the run is not
        // recorded as done so the next scheduled tick retries.
        const result = await program.deliverAll();
        if (closed) return;
        storage.recordDelivery({
          at: clock(),
          waitingCount: result.waiting.length,
          failedCount: result.failed.length,
        });
      } catch {
        // Delivery failures are isolated; next scheduled tick retries.
      }
    })().finally(() => {
      activeSweep = null;
    });
    return { started: true, running: true, lastDelivery, nextDueAt };
  }

  async function readViewInternal(): Promise<Web2CoinView> {
    const session = await existingSession();
    if (!session) {
      return {
        available: true,
        network: input.network,
        chainId: input.chainId,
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
    }
    const { storage, program } = session;
    const meta = storage.readMeta();
    const coin = program.coin();
    const draft = program.draft();
    const skippedInput = storage.readSkippedInput();
    const status: Web2CoinView["status"] =
      coin?.state === "live"
        ? "live"
        : draft !== null || skippedInput !== null || coin !== null
          ? "not-finished"
          : "not-set-up";
    return {
      available: true,
      network: input.network,
      chainId: input.chainId,
      status,
      stepSkipped: meta.stepSkipped,
      signerAddress: storage.signerAddress,
      ownerAddress: coin ? (coin.owner.toLowerCase() as Address) : null,
      draft,
      skippedInput,
      coin:
        coin?.state === "live" ? liveSummaryOf(coin, program.rules()) : null,
      deliveryPaused: meta.deliveryPaused,
      lastDelivery: meta.lastDeliveryResult,
    };
  }

  function assertMatchingCommunity(body: Record<string, unknown>) {
    if (
      typeof body.communityId !== "string" ||
      body.communityId.toLowerCase() !== communityId
    ) {
      throw new CommunityError("community_mismatch", 400);
    }
  }

  // ---- Site socket dispatcher (narrow, authenticated-by-Worker-only) ----
  async function dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const noStore = {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };

    try {
      if (request.method === "GET" && url.pathname === "/v1/status") {
        const session = await existingSession();
        if (!session) {
          return Response.json(
            { live: false, network: input.network, chainId: input.chainId },
            { status: 200, headers: noStore },
          );
        }
        const { storage, program } = session;
        const meta = storage.readMeta();
        const coin = program.coin();
        if (coin?.state !== "live") {
          return Response.json(
            { live: false, network: input.network, chainId: input.chainId },
            { status: 200, headers: noStore },
          );
        }
        const summary = liveSummaryOf(coin, program.rules());
        return Response.json(
          {
            live: true,
            network: input.network,
            chainId: input.chainId,
            communityId,
            coin: {
              ...summary,
              paused: false,
              deliveryPaused: meta.deliveryPaused,
            },
          },
          { status: 200, headers: noStore },
        );
      }

      const picMatch =
        request.method === "GET" ? PICTURE_PATH_RE.exec(url.pathname) : null;
      if (picMatch) {
        const session = await existingSession();
        const bytes = session?.storage.readPicture(picMatch[1]!) ?? null;
        if (!bytes) {
          return Response.json(
            { error: "not_found" },
            { status: 404, headers: noStore },
          );
        }
        return new Response(Buffer.from(bytes), {
          status: 200,
          headers: {
            "content-type": "image/jpeg",
            "cache-control": "public, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
          },
        });
      }

      if (request.method !== "POST") {
        return Response.json(
          { error: "not_found" },
          { status: 404, headers: noStore },
        );
      }

      let rawBody: unknown;
      try {
        const text = await request.text();
        rawBody = text.length > 0 ? JSON.parse(text) : {};
      } catch {
        throw new CommunityError("invalid_json", 400);
      }
      const body = object(rawBody);
      assertMatchingCommunity(body);

      if (url.pathname === "/v1/completions") {
        exact(body, ["communityId", "member", "activity", "source", "at"]);
        const member = String(body.member ?? "");
        insist(member.length > 0 && member.length <= 128, "invalid_json", 400);
        insist(
          typeof body.activity === "string" &&
            VALID_ACTIVITIES.has(body.activity as CoinActivity),
          "activity_invalid",
          400,
        );
        const activity = body.activity as CoinActivity;
        insist(
          typeof body.source === "string" &&
            body.source.length > 0 &&
            body.source.length <= 128,
          "source_invalid",
          400,
        );
        const now = clock();
        const at = validateCompletionAt(body.at, now);

        const result = await enqueue(async () => {
          const session = await existingSession();
          if (!session) throw new CommunityError("coin_not_live", 409);
          const { program } = session;
          const shown = await program.complete({
            member,
            activity,
            source: body.source as string,
            at,
          });
          const live = program.coin();
          if (live?.state !== "live") {
            throw new CommunityError("coin_not_live", 409);
          }
          const week = program.week(member, now);
          return {
            ...shown,
            total: shown.coins + shown.bonus,
            week,
            coin: {
              name: live.name,
              symbol: live.symbol,
              pictureHash: live.picture,
            },
          };
        });
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/member/view") {
        exact(body, ["communityId", "member", "wallet"]);
        const member = String(body.member ?? "");
        insist(member.length > 0 && member.length <= 128, "invalid_json", 400);
        const wallet = normalizeAddress(body.wallet);
        const now = clock();

        const session = await existingSession();
        if (!session) {
          return Response.json(
            { live: false },
            { status: 200, headers: noStore },
          );
        }
        const { storage, program } = session;
        const coin = program.coin();
        if (coin?.state !== "live") {
          return Response.json(
            { live: false },
            { status: 200, headers: noStore },
          );
        }
        const meta = storage.readMeta();
        const summary = liveSummaryOf(coin, program.rules());
        const checkedWallet = program.checkedWallet(member);
        const scanned = checkedWallet !== null;
        const history = program.history(member);
        const today = coinDayOf(now);
        const streakBase = program.streak(member, now);
        const week = program.week(member, now);

        // Always answer what is stored locally; degrade chain fields to null
        // when the network does not answer in time or catchUp() cannot compare.
        // localBalance is intentionally omitted so an old copy never shows a
        // balance missing wallet coins or payments already made on chain.
        let chainData: Awaited<
          ReturnType<CoinProgramPort["memberChainView"]>
        > | null = null;
        try {
          chainData = await program.memberChainView(member, wallet);
        } catch (error) {
          if (!isNetworkUnavailable(error)) throw error;
          chainData = null;
        }
        const paused =
          meta.deliveryPaused ||
          Boolean(chainData?.onChainPaused) ||
          (await deliveryBlockReason(storage)) !== null;
        let ready:
          | {
              coins: number;
              moreTomorrow: boolean;
              reason: "ok" | "daily_cap" | "empty" | "paused";
            }
          | null = null;
        if (scanned && chainData?.ready) {
          const reason: "ok" | "daily_cap" | "empty" | "paused" = paused
            ? "paused"
            : chainData.ready.coins >= chainData.coins
              ? "ok"
              : chainData.ready.moreTomorrow
                ? "daily_cap"
                : "empty";
          ready = {
            coins: chainData.ready.coins,
            moreTomorrow: chainData.ready.moreTomorrow,
            reason,
          };
        }

        return Response.json(
          {
            live: true,
            network: input.network,
            chainId: input.chainId,
            coin: {
              ...summary,
              paused: chainData?.onChainPaused ?? false,
              deliveryPaused: meta.deliveryPaused,
            },
            wallet,
            checkedWallet,
            scanned,
            hasEarned: history.length > 0,
            streak: { ...streakBase, week },
            history: history.map((h) => ({ ...h, ago: today - h.day })),
            coins: chainData ? chainData.coins : null,
            coinWorthUsd: chainData ? chainData.coinWorthUsd : null,
            usdm: chainData ? chainData.usdm : null,
            eth: chainData ? chainData.eth : null,
            ethWorthUsd: chainData ? chainData.ethWorthUsd : null,
            ready,
          },
          { status: 200, headers: noStore },
        );
      }

      if (url.pathname === "/v1/member/transfers") {
        exact(
          body,
          Object.hasOwn(body, "fromBlock")
            ? ["communityId", "wallet", "fromBlock"]
            : ["communityId", "wallet"],
        );
        const wallet = normalizeAddress(body.wallet);
        let fromBlock: bigint | undefined;
        if (body.fromBlock !== undefined) {
          insist(
            typeof body.fromBlock === "string" && /^\d+$/.test(body.fromBlock),
            "invalid_json",
            400,
          );
          fromBlock = BigInt(body.fromBlock);
        }
        const session = await existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const transfers = await session.program.transfers(wallet, fromBlock);
        return Response.json({ transfers }, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/member/palm") {
        exact(body, ["communityId", "member", "wallet", "subjectHash"]);
        const member = String(body.member ?? "");
        insist(member.length > 0 && member.length <= 128, "invalid_json", 400);
        const wallet = normalizeAddress(body.wallet);
        insist(
          typeof body.subjectHash === "string" &&
            SUBJECT_HASH_RE.test(body.subjectHash),
          "subject_hash_invalid",
          400,
        );
        const subjectHash = body.subjectHash.toLowerCase();
        const result = await enqueue(async () => {
          const session = await existingSession();
          if (!session || session.program.coin()?.state !== "live") {
            throw new CommunityError("coin_not_live", 409);
          }
          session.program.scanned(member, wallet, subjectHash, clock());
          return { scanned: true, wallet };
        });
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/member/deliver") {
        exact(
          body,
          Object.hasOwn(body, "minCoins")
            ? ["communityId", "member", "wallet", "minCoins"]
            : ["communityId", "member", "wallet"],
        );
        const member = String(body.member ?? "");
        insist(member.length > 0 && member.length <= 128, "invalid_json", 400);
        const wallet = normalizeAddress(body.wallet);
        const minCoins =
          body.minCoins === undefined ? undefined : Number(body.minCoins);
        if (
          minCoins !== undefined &&
          (!Number.isSafeInteger(minCoins) || minCoins < 1)
        ) {
          throw new CommunityError("amount_invalid", 400);
        }
        const result = await enqueue(async () => {
          const session = await existingSession();
          if (!session || session.program.coin()?.state !== "live") {
            throw new CommunityError("coin_not_live", 409);
          }
          const { storage, program } = session;
          const checked = program.checkedWallet(member);
          if (!checked) throw new CommunityError("palm_scan_needed", 409);
          if (checked.toLowerCase() !== wallet) {
            throw new CommunityError("wallet_changed", 409);
          }
          if (minCoins !== undefined) {
            const onChainCoins = await bringOnChain(
              storage,
              program,
              member,
              wallet,
              minCoins,
            );
            const view = await program
              .memberChainView(member, wallet)
              .catch((error) => {
                if (!isNetworkUnavailable(error)) throw error;
                return null;
              });
            return {
              allDelivered: view ? view.coins <= onChainCoins : false,
              onChainCoins,
              balance: view ? view.coins : null,
              ready: view ? view.ready : null,
            };
          }
          await assertDeliveryAllowed(storage);
          const allDelivered = await program.deliver(member);
          const onChainCoins = await program.onChainCoinBalance(wallet);
          const view = await program.memberChainView(member, wallet);
          return {
            allDelivered,
            onChainCoins,
            balance: view.coins,
            ready: view.ready,
          };
        });
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/swap/quote") {
        exact(body, ["communityId", "coins"]);
        const coins = Number(body.coins);
        insist(Number.isSafeInteger(coins) && coins > 0, "amount_invalid", 400);
        const session = await existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const quote = await session.program.quoteSwap(coins);
        return Response.json(
          { coins, dollars: quote.dollars, leastSwap: quote.leastSwap },
          { status: 200, headers: noStore },
        );
      }

      if (url.pathname === "/v1/swap/prepare") {
        exact(body, [
          "communityId",
          "member",
          "wallet",
          "coins",
          "shownDollars",
        ]);
        const member = String(body.member ?? "");
        insist(member.length > 0 && member.length <= 128, "invalid_json", 400);
        const wallet = normalizeAddress(body.wallet);
        const coins = Number(body.coins);
        const shownDollars = Number(body.shownDollars);
        if (!Number.isSafeInteger(coins) || coins < COIN_LEAST_SWAP) {
          throw new CommunityError("swap_too_small", 400);
        }
        if (!Number.isFinite(shownDollars) || shownDollars <= 0) {
          throw new CommunityError("amount_invalid", 400);
        }
        const result = await enqueue(async () => {
          const session = await existingSession();
          if (!session || session.program.coin()?.state !== "live") {
            throw new CommunityError("coin_not_live", 409);
          }
          const { storage, program } = session;
          const checked = program.checkedWallet(member);
          if (!checked) throw new CommunityError("palm_scan_needed", 409);
          if (checked.toLowerCase() !== wallet) {
            throw new CommunityError("wallet_changed", 409);
          }
          const prepared = await program.prepareSwap(
            wallet,
            coins,
            shownDollars,
          );
          await bringOnChain(storage, program, member, wallet, coins);
          return {
            chainId: input.chainId,
            since: prepared.since,
            calls: prepared.calls,
            coins,
            quotedDollars: prepared.quotedDollars,
            minDollars: prepared.minDollars,
          };
        });
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/send/prepare") {
        exact(body, ["communityId", "member", "wallet", "token", "to", "amount"]);
        const member = String(body.member ?? "");
        insist(member.length > 0 && member.length <= 128, "invalid_json", 400);
        const wallet = normalizeAddress(body.wallet);
        const to = normalizeAddress(body.to);
        if (to === wallet) throw new CommunityError("address_invalid", 400);
        insist(
          typeof body.token === "string" &&
            VALID_TOKENS.has(body.token as CoinToken),
          "invalid_json",
          400,
        );
        const token = body.token as CoinToken;
        const amount = Number(body.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          throw new CommunityError("amount_invalid", 400);
        }
        const result = await enqueue(async () => {
          const session = await existingSession();
          if (token === "usdm" || token === "eth") {
            const prepared = session
              ? await session.program.prepareSend(wallet, token, to, amount)
              : input.prepareStandaloneSend
                ? await input.prepareStandaloneSend(token, to, amount)
                : (() => {
                    throw new CommunityError("coin_unavailable", 503);
                  })();
            return {
              chainId: input.chainId,
              since: prepared.since,
              calls: prepared.calls,
            };
          }
          if (!session || session.program.coin()?.state !== "live") {
            throw new CommunityError("coin_not_live", 409);
          }
          const { storage, program } = session;
          if (!Number.isSafeInteger(amount)) {
            throw new CommunityError("amount_invalid", 400);
          }
          const checked = program.checkedWallet(member);
          if (!checked) throw new CommunityError("palm_scan_needed", 409);
          if (checked.toLowerCase() !== wallet) {
            throw new CommunityError("wallet_changed", 409);
          }
          await bringOnChain(storage, program, member, wallet, amount);
          const prepared = await program.prepareSend(wallet, token, to, amount);
          return {
            chainId: input.chainId,
            since: prepared.since,
            calls: prepared.calls,
          };
        });
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/member/outcome") {
        const allowed = ["communityId", "wallet", "token", "amount", "since"];
        if (Object.hasOwn(body, "to")) allowed.push("to");
        if (Object.hasOwn(body, "priorEthWei")) allowed.push("priorEthWei");
        exact(body, allowed);
        const wallet = normalizeAddress(body.wallet);
        insist(
          typeof body.token === "string" &&
            VALID_TOKENS.has(body.token as CoinToken),
          "invalid_json",
          400,
        );
        const token = body.token as CoinToken;
        const to =
          body.to === undefined ? undefined : normalizeAddress(body.to);
        const amount = Number(body.amount);
        insist(Number.isFinite(amount) && amount > 0, "amount_invalid", 400);
        insist(
          typeof body.since === "string" && /^\d+$/.test(body.since),
          "invalid_json",
          400,
        );
        let priorEthWei: bigint | undefined;
        if (body.priorEthWei !== undefined) {
          insist(
            typeof body.priorEthWei === "string" &&
              /^\d+$/.test(body.priorEthWei),
            "invalid_json",
            400,
          );
          priorEthWei = BigInt(body.priorEthWei);
        }
        const session = await existingSession();
        const query = {
          wallet,
          token,
          ...(to ? { to } : {}),
          amount,
          since: BigInt(body.since),
          ...(priorEthWei !== undefined ? { priorEthWei } : {}),
        };
        if (token === "usdm" || token === "eth") {
          const outcome = session
            ? await session.program.outcome(query)
            : input.checkStandaloneOutcome
              ? await input.checkStandaloneOutcome({
                  ...query,
                  token,
                })
              : (() => {
                  throw new CommunityError("coin_unavailable", 503);
                })();
          return Response.json(outcome, { status: 200, headers: noStore });
        }
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const outcome = await session.program.outcome(query);
        return Response.json(outcome, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/delivery/run") {
        // No `force` parameter on the site socket ("send now" is owner-only).
        exact(body, ["communityId"]);
        const session = await existingSession();
        if (!session) {
          return Response.json(
            { started: false, running: false, lastDelivery: null, nextDueAt: 0 },
            { status: 200, headers: noStore },
          );
        }
        const { storage, program } = session;
        if ((await deliveryBlockReason(storage)) !== null) {
          const meta = storage.readMeta();
          return Response.json(
            {
              started: false,
              running: Boolean(activeSweep),
              lastDelivery: meta.lastDeliveryResult,
              nextDueAt: nextDeliveryDueAt(meta.lastDeliveryResult),
            },
            { status: 200, headers: noStore },
          );
        }
        const started = startSweepIfEligible(storage, program, false);
        return Response.json(started, { status: 200, headers: noStore });
      }

      return Response.json(
        { error: "not_found" },
        { status: 404, headers: noStore },
      );
    } catch (error) {
      const { status, body } = classifyError(error);
      return Response.json(body, { status, headers: noStore });
    }
  }

  // ---- In-process owner port (paired Wizard only) ----
  const owner: CommunityCoinOwnerPort = {
    read: () => readViewInternal(),

    refresh: () =>
      enqueue(async () => {
        const session = await existingSession();
        if (!session) {
          const base = await readViewInternal();
          return {
            ...base,
            stock: null,
            came: 0,
            note: null,
            onChainPaused: null,
            onChainSigner: null,
            signerMatchesOnChain: null,
            signerEth: null,
            feeAccountEmpty: null,
            ownerFunds: null,
          };
        }
        const { storage, program } = session;
        const resolvedOwner = input.resolveOwner
          ? await input.resolveOwner()
          : null;
        const ownerAddr =
          resolvedOwner && isAddress(resolvedOwner)
            ? (resolvedOwner.toLowerCase() as Address)
            : null;
        try {
          await program.confirmLaunch();
        } catch (error) {
          const { body } = classifyError(error);
          if (
            !isNetworkUnavailable(error) &&
            body.error !== "launch_time_missing"
          ) {
            throw error;
          }
        }
        const base = await readViewInternal();
        let stock: { left: number; days: number; of: number } | null = null;
        let came = 0;
        let note: string | null = null;
        let chainInfo: Awaited<
          ReturnType<CoinProgramPort["ownerChainView"]>
        > | null = null;
        try {
          if (base.status === "live") {
            const [s, c] = await Promise.all([program.stock(), program.came()]);
            stock = s;
            came = c.came;
            note = c.note;
          }
          if (ownerAddr) {
            chainInfo = await program.ownerChainView(ownerAddr);
          }
        } catch (error) {
          if (!isNetworkUnavailable(error)) throw error;
        }
        const onChainSigner = chainInfo?.onChainSigner
          ? (chainInfo.onChainSigner.toLowerCase() as Address)
          : null;
        return {
          ...base,
          stock,
          came,
          note,
          onChainPaused: chainInfo?.onChainPaused ?? null,
          onChainSigner,
          signerMatchesOnChain:
            onChainSigner === null
              ? null
              : onChainSigner === storage.signerAddress,
          signerEth: chainInfo?.signerEth ?? null,
          feeAccountEmpty: chainInfo?.feeAccountEmpty ?? null,
          ownerFunds: chainInfo?.ownerFunds ?? null,
        };
      }),

    estimate: async ({ dollars, perDay, streak }) => {
      const session = await existingSession();
      if (session) return session.program.estimate(dollars, perDay, streak);
      if (input.estimateWithoutStorage) {
        return input.estimateWithoutStorage(dollars, perDay, streak);
      }
      throw new CommunityError("coin_unavailable", 503);
    },

    keep: ({ draft }) =>
      enqueue(async () => {
        const ownerAddress = await resolveOwnerRequired();
        const { storage, program } = await ensureSession();
        const pictureHash = storage.storePicture(draft.picture ?? "");
        const saved = program.keep({ ...draft, picture: pictureHash });
        storage.setStepSkipped(false);
        storage.clearSkippedInput();
        let funds: CoinFundsResult | null = null;
        try {
          funds = await program.funds(ownerAddress, saved.dollars, "launch");
        } catch (error) {
          if (!isNetworkUnavailable(error)) throw error;
          funds = null;
        }
        return {
          draft: saved,
          owner: ownerAddress,
          signerAddress: storage.signerAddress,
          network: input.network,
          chainId: input.chainId,
          funds,
        };
      }),

    skip: (args) =>
      enqueue(async () => {
        const { storage } = await ensureSession();
        if (args?.input) {
          const next: CoinSkippedInput = { ...args.input };
          if (typeof next.pictureHash === "string" && next.pictureHash !== "") {
            next.pictureHash = storage.storePicture(next.pictureHash);
          }
          storage.saveSkippedInput(next);
        }
        storage.setStepSkipped(true);
        const view = await readViewInternal();
        return { status: view.status, stepSkipped: true };
      }),

    funds: ({ dollars, what }) =>
      enqueue(async () => {
        const ownerAddress = await resolveOwnerRequired();
        const { program } = await ensureSession();
        const result = await program.funds(ownerAddress, dollars, what);
        return {
          ...result,
          address: ownerAddress,
          network: input.network,
          chainId: input.chainId,
        };
      }),

    forget: ({ what }) =>
      enqueue(async () => {
        const session = await existingSession();
        session?.program.forget(what);
        return { ok: true as const };
      }),

    prepareLaunch: ({ wish }) =>
      enqueue(async () => {
        const ownerAddress = await resolveOwnerRequired();
        const { storage, program } = await ensureSession();
        const pictureHash = storage.storePicture(wish.picture ?? "");
        const cleanWish: CoinSetup = { ...wish, picture: pictureHash };
        const prepared = await program.prepareLaunch(ownerAddress, cleanWish);
        return {
          network: input.network,
          chainId: input.chainId,
          starter: prepared.starter,
          attempt: prepared.attempt,
          coins: prepared.coins,
          days: prepared.days,
          dollars: cleanWish.dollars,
          fee: prepared.fee,
          calls: prepared.calls,
        };
      }),

    confirmLaunch: () =>
      enqueue(async () => {
        await resolveOwnerRequired();
        const session = await existingSession();
        if (!session) return { live: false, coin: null };
        const { program } = session;
        const confirmed = await program.confirmLaunch();
        return {
          live: confirmed.live,
          coin:
            confirmed.live && confirmed.coin
              ? liveSummaryOf(confirmed.coin, program.rules())
              : null,
        };
      }),

    setRules: ({ perDay, streak }) =>
      enqueue(async () => {
        const session = await existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        return session.program.setRules(perDay, streak, clock());
      }),

    prepareAddMore: ({ dollars }) =>
      enqueue(async () => {
        const ownerAddress = await resolveOwnerRequired();
        const session = await existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const prepared = await session.program.prepareAddMore(
          ownerAddress,
          dollars,
        );
        return {
          came: prepared.calls.length === 0,
          network: input.network,
          chainId: input.chainId,
          coins: prepared.coins,
          calls: prepared.calls,
          note: prepared.note,
        };
      }),

    acknowledgeAdded: ({ note }) =>
      enqueue(async () => {
        const session = await existingSession();
        session?.program.acknowledgeAdded(note);
        return { ok: true as const };
      }),

    setDeliveryPaused: ({ paused }) =>
      enqueue(async () => {
        const { storage } = await ensureSession();
        storage.setDeliveryPaused(Boolean(paused));
        return { deliveryPaused: storage.readMeta().deliveryPaused };
      }),

    deliverNow: () =>
      enqueue(async () => {
        const session = await existingSession();
        if (!session) {
          return { started: false, running: false, lastDelivery: null };
        }
        const { storage, program } = session;
        await assertDeliveryAllowed(storage);
        const { started, running, lastDelivery } = startSweepIfEligible(
          storage,
          program,
          true,
        );
        return { started, running, lastDelivery };
      }),

    reconcile: () =>
      enqueue(async () => {
        const session = await existingSession();
        if (!session) {
          return {
            signerAddress: null,
            onChainSigner: null,
            signerMatchesOnChain: null,
            openSends: 0,
            settledCount: 0,
          };
        }
        const { storage, program } = session;
        const settled = await program.settle();
        const onChainSigner = settled.onChainSigner
          ? (settled.onChainSigner.toLowerCase() as Address)
          : null;
        return {
          signerAddress: storage.signerAddress,
          onChainSigner,
          signerMatchesOnChain:
            onChainSigner === null
              ? null
              : onChainSigner === storage.signerAddress,
          openSends: settled.openSends,
          settledCount: settled.settledCount,
        };
      }),
  };

  return {
    dispatch,
    owner,
    /** Opens existing storage (if any) and starts catchUp() once quietly
     * without creating any files or blocking startup. */
    async warmup(): Promise<void> {
      if (closed) return;
      await existingSession().catch(() => null);
    },
    async close() {
      closed = true;
      await activeSweep?.catch(() => {});
      await queue.catch(() => {});
      openedProgram?.close();
      openedStorage?.close();
      openedProgram = null;
      openedStorage = null;
    },
  };
}
