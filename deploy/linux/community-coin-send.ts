// Host-side controller and site-socket handlers for OneAtATime coin sending.
// Kept separate from community-coin-site-handlers.ts so sending evolves cleanly
// beside the base coin service. Only the community's own coin; never ETH, USDm, or Swap.
import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  CommunityError,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import type { CoinNetworkName } from "../../packages/community-coin/network.ts";
import {
  COIN_SEND_RECHECK_INTERVAL_MS,
  CoinSendBook,
  type CoinSendRecovery,
  type CoinSendStatusRecovery,
} from "../../packages/community-coin/send.ts";
import { resolveOneAtATimeAddress } from "../../packages/community-coin/send-abi.ts";
import type { createCoinDeliveryController } from "./community-coin-delivery.ts";
import {
  createMemberRateLimiter,
  isCoinNetworkUnavailable,
  type CoinProgramPort,
  type MemberRateLimit,
} from "./community-coin-port.ts";
import type { CoinStorageHandle } from "./community-coin-storage.ts";

export const COIN_SEND_PRESS_RATE_LIMIT: MemberRateLimit = {
  maxRequests: 12,
  windowSeconds: 60,
};

export const COIN_SEND_STATUS_RATE_LIMIT: MemberRateLimit = {
  maxRequests: 60,
  windowSeconds: 60,
};

const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/i;
const PRESS_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function requireMember(value: unknown): Address {
  if (
    typeof value !== "string" ||
    !LOWER_ADDRESS_RE.test(value) ||
    value === zeroAddress
  ) {
    throw new CommunityError("member_invalid", 400);
  }
  return value as Address;
}

function normalizeAddress(value: unknown, code = "address_invalid"): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new CommunityError(code, 400);
  }
  const lower = value.toLowerCase() as Address;
  if (lower === zeroAddress) throw new CommunityError(code, 400);
  return lower;
}

function requirePress(value: unknown): string {
  if (typeof value !== "string" || !PRESS_RE.test(value)) {
    throw new CommunityError("press_invalid", 400);
  }
  return value;
}

function requireBytes32(value: unknown, code: string): Hex {
  if (typeof value !== "string" || !BYTES32_RE.test(value)) {
    throw new CommunityError(code, 400);
  }
  return value.toLowerCase() as Hex;
}

function parseWholeCoinAmount(value: unknown): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^[1-9]\d*$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new CommunityError("amount_invalid", 400);
  }
  return n;
}

function parsePressRecovery(raw: unknown): CoinSendRecovery {
  const rec = object(raw);
  exact(rec, ["what", "before", "until"]);
  const what = requireBytes32(rec.what, "invalid_json");
  const before = requireBytes32(rec.before, "invalid_json");
  insist(
    typeof rec.until === "number" &&
      Number.isSafeInteger(rec.until) &&
      rec.until >= 1,
    "invalid_json",
    400,
  );
  return { what, before, until: rec.until as number };
}

function parseStatusRecovery(raw: unknown): CoinSendStatusRecovery {
  const rec = object(raw);
  exact(rec, ["to", "amount", "what", "before", "until"]);
  const to = normalizeAddress(rec.to);
  const amount = parseWholeCoinAmount(rec.amount);
  const what = requireBytes32(rec.what, "invalid_json");
  const before = requireBytes32(rec.before, "invalid_json");
  insist(
    typeof rec.until === "number" &&
      Number.isSafeInteger(rec.until) &&
      rec.until >= 1,
    "invalid_json",
    400,
  );
  return { to, amount, what, before, until: rec.until as number };
}

export interface CoinSendSession {
  storage: CoinStorageHandle;
  program: CoinProgramPort;
}

export interface CoinSendControllerInputs {
  readonly network: CoinNetworkName;
  readonly chainId: number;
  readonly communityId: Hex;
  readonly clock: () => number;
  readonly nowMs?: () => number;
  readonly isClosed: () => boolean;
  readonly enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly existingSession: () => Promise<CoinSendSession | null>;
  readonly delivery: ReturnType<typeof createCoinDeliveryController>;
  readonly oneAtATimeAddress?: Address;
  readonly recheckIntervalMs?: number;
  readonly recheckMaxRows?: number;
  readonly recheckMaxMs?: number;
  readonly pressRateLimit?: MemberRateLimit;
  readonly statusRateLimit?: MemberRateLimit;
}

export interface CoinSendController {
  handleSitePost(
    pathname: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  recheckOnView(
    storage: CoinStorageHandle,
    program: CoinProgramPort,
    member: Address,
    wallet: Address,
  ): Promise<void>;
  recheckAllNow(): Promise<number>;
  startPeriodicRecheck(): void;
  stop(): void;
  waitForIdle(): Promise<void>;
}

/** Coordinates OneAtATime member coin sends, on-view re-checking, and the
 * five-minute background re-check loop until results rest on a finalized block.
 * Chain RPC calls run outside the shared enqueue lock, periodic rechecks yield
 * immediately to member requests, and per-member press/status calls are rate-limited. */
export function createCoinSendController(
  input: CoinSendControllerInputs,
): CoinSendController {
  const communityId = input.communityId.toLowerCase() as Hex;
  const intervalMs = input.recheckIntervalMs ?? COIN_SEND_RECHECK_INTERVAL_MS;
  const checkPressLimit = createMemberRateLimiter(
    input.pressRateLimit ?? COIN_SEND_PRESS_RATE_LIMIT,
    input.clock,
    "coin_send_rate_limited",
  );
  const checkStatusLimit = createMemberRateLimiter(
    input.statusRateLimit ?? COIN_SEND_STATUS_RATE_LIMIT,
    input.clock,
    "coin_send_rate_limited",
  );

  let cachedBook: {
    db: CoinStorageHandle["db"];
    coin: Address;
    contract: Address;
    book: CoinSendBook;
  } | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let activeRecheck: Promise<unknown> | null = null;
  let memberRequestsInFlight = 0;

  function openBook(
    storage: CoinStorageHandle,
    program: CoinProgramPort,
  ): CoinSendBook {
    const coin = program.coin();
    if (coin?.state !== "live") {
      throw new CommunityError("coin_not_live", 409);
    }
    const sendChain = program.sendChain;
    if (!sendChain) {
      throw new CommunityError("coin_unavailable", 503);
    }
    const contract = resolveOneAtATimeAddress(
      input.network,
      input.chainId,
      input.oneAtATimeAddress ?? program.oneAtATimeAddress,
    );
    const coinAddr = coin.coin.toLowerCase() as Address;
    if (
      cachedBook &&
      cachedBook.db === storage.db &&
      cachedBook.coin === coinAddr &&
      cachedBook.contract === contract
    ) {
      return cachedBook.book;
    }
    const book = new CoinSendBook(storage.db, {
      chainId: input.chainId,
      communityId,
      contract,
      coin: coinAddr,
      chain: sendChain,
      clock: input.clock,
      serialize: (fn) => input.enqueue(() => Promise.resolve(fn())),
    });
    cachedBook = { db: storage.db, coin: coinAddr, contract, book };
    return book;
  }

  function hasMemberSendsTable(db: CoinStorageHandle["db"]): boolean {
    const row = db
      .prepare(
        "select 1 as yes from sqlite_schema where type = 'table' and name = 'member_sends'",
      )
      .get();
    return row !== undefined;
  }

  async function runPeriodicTick(): Promise<number> {
    if (input.isClosed() || memberRequestsInFlight > 0) return 0;
    const session = await input.existingSession().catch(() => null);
    if (!session || session.program.coin()?.state !== "live") return 0;
    if (!session.program.sendChain) return 0;
    if (!hasMemberSendsTable(session.storage.db)) return 0;
    const book = openBook(session.storage, session.program);
    // Avoid entering the queue or making any RPC call when nothing waits on finality.
    if (!book.hasUnfinalized()) return 0;
    const res = await book.recheckAllUnfinalized({
      ...(input.recheckMaxRows !== undefined
        ? { maxRows: input.recheckMaxRows }
        : {}),
      ...(input.recheckMaxMs !== undefined
        ? { maxMs: input.recheckMaxMs }
        : {}),
      ...(input.nowMs ? { nowMs: input.nowMs } : {}),
      shouldYield: () => input.isClosed() || memberRequestsInFlight > 0,
    });
    return res.checked;
  }

  function startPeriodicRecheck(): void {
    if (timer !== null || input.isClosed() || intervalMs <= 0) return;
    timer = setInterval(() => {
      if (input.isClosed() || activeRecheck || memberRequestsInFlight > 0) {
        return;
      }
      activeRecheck = runPeriodicTick()
        .catch(() => 0)
        .finally(() => {
          activeRecheck = null;
        });
    }, intervalMs);
    timer.unref?.();
  }

  function stop(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    cachedBook = null;
  }

  return {
    async handleSitePost(pathname, body) {
      if (pathname === "/v1/coin-send/press") {
        const allowed = [
          "communityId",
          "member",
          "wallet",
          "press",
          "to",
          "amount",
          "seen",
        ];
        if (Object.hasOwn(body, "recovery")) allowed.push("recovery");
        exact(body, allowed);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        const press = requirePress(body.press);
        const to = normalizeAddress(body.to);
        if (to === wallet) throw new CommunityError("address_invalid", 400);
        const amount = parseWholeCoinAmount(body.amount);
        const seen = requireBytes32(body.seen, "seen_invalid");
        const recovery =
          body.recovery === undefined
            ? undefined
            : parsePressRecovery(body.recovery);

        checkPressLimit(member);

        memberRequestsInFlight++;
        try {
          const session = await input.existingSession();
          if (!session || session.program.coin()?.state !== "live") {
            throw new CommunityError("coin_not_live", 409);
          }
          const { storage, program } = session;
          const book = openBook(storage, program);
          const record = await book.press(
            {
              member,
              wallet,
              press,
              to,
              amount,
              seen,
              ...(recovery ? { recovery } : {}),
            },
            async (m, w, coinAmount) => {
              const already = await program.onChainCoinBalance(w);
              if (already >= coinAmount) return false;
              return await input.enqueue(async () => {
                const checked = program.checkedWallet(m);
                if (!checked) throw new CommunityError("palm_scan_needed", 409);
                if (checked.toLowerCase() !== w) {
                  throw new CommunityError("wallet_changed", 409);
                }
                await input.delivery.bringOnChain(
                  storage,
                  program,
                  m,
                  w,
                  coinAmount,
                );
                return true;
              });
            },
          );
          return record as unknown as Record<string, unknown>;
        } finally {
          memberRequestsInFlight--;
        }
      }

      if (pathname === "/v1/coin-send/status") {
        const allowed = ["communityId", "member", "wallet"];
        if (Object.hasOwn(body, "press")) allowed.push("press");
        if (Object.hasOwn(body, "recovery")) allowed.push("recovery");
        exact(body, allowed);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        const press =
          body.press === undefined ? undefined : requirePress(body.press);
        const recovery =
          body.recovery === undefined
            ? undefined
            : parseStatusRecovery(body.recovery);
        if (recovery && !press) {
          throw new CommunityError("press_invalid", 400);
        }

        checkStatusLimit(member);

        memberRequestsInFlight++;
        try {
          const session = await input.existingSession();
          if (!session || session.program.coin()?.state !== "live") {
            throw new CommunityError("coin_not_live", 409);
          }
          const book = openBook(session.storage, session.program);
          const view = await book.status({
            member,
            wallet,
            ...(press ? { press } : {}),
            ...(recovery ? { recovery } : {}),
          });
          return view as unknown as Record<string, unknown>;
        } finally {
          memberRequestsInFlight--;
        }
      }

      return null;
    },

    async recheckOnView(storage, program, member, wallet) {
      if (input.isClosed() || !program.sendChain) return;
      if (program.coin()?.state !== "live") return;
      if (!hasMemberSendsTable(storage.db)) return;
      const book = openBook(storage, program);
      if (!book.hasUnfinalized(member, wallet)) return;
      memberRequestsInFlight++;
      try {
        await book.recheckUnfinalizedFor(member, wallet);
      } catch (error) {
        if (!isCoinNetworkUnavailable(error)) {
          // Never degrade member/view when shutdown is starting either.
          if (input.isClosed()) return;
          throw error;
        }
      } finally {
        memberRequestsInFlight--;
      }
    },

    async recheckAllNow() {
      return await runPeriodicTick();
    },

    startPeriodicRecheck,
    stop,
    async waitForIdle() {
      await activeRecheck?.catch(() => {});
    },
  };
}
