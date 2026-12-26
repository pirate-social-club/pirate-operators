// Stateless host-side controller and site-socket handlers for OneAtATime coin
// sending (SIMPLER.md rules 1 to 17). Keeps no send table, no queue, and no
// periodic timer — only delivery of earned coins (with a short time limit) and
// per-member request rate limits. Only the community's own coin; never ETH, USDm, or Swap.
import { zeroAddress, zeroHash, type Address, type Hex } from "viem";
import {
  CommunityError,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import type { CoinNetworkName } from "../../packages/community-coin/network.ts";
import {
  COIN_SEND_DELIVERY_TIMEOUT_MS,
  COIN_SEND_MAX_PRIOR_WHATS,
  CoinSendError,
  checkCoinSend,
  normalizeCoinSendAddress,
  normalizeCoinSendNonce,
  prepareCoinSend,
  type CoinSendCheckTarget,
  type CoinSendPriorEntry,
} from "../../packages/community-coin/send.ts";
import { resolveOneAtATimeAddress } from "../../packages/community-coin/send-abi.ts";
import type { createCoinDeliveryController } from "./community-coin-delivery.ts";
import {
  createMemberRateLimiter,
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
const DIGITS_RE = /^\d{1,30}$/;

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
  return normalizeCoinSendAddress(value, code);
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

function parseOptionalMinBlock(value: unknown): bigint | undefined {
  if (value === undefined) return undefined;
  insist(
    typeof value === "string" && DIGITS_RE.test(value),
    "invalid_json",
    400,
  );
  return BigInt(value as string);
}

function parsePriorWhats(raw: unknown): CoinSendPriorEntry[] {
  if (raw === undefined) return [];
  insist(Array.isArray(raw), "invalid_json", 400);
  insist(raw.length <= COIN_SEND_MAX_PRIOR_WHATS, "invalid_json", 400);
  return (raw as unknown[]).map((entry) => {
    const rec = object(entry);
    exact(rec, ["what", "to", "amount", "until"]);
    const what = requireBytes32(rec.what, "invalid_json");
    const to = normalizeAddress(rec.to);
    const amount = parseWholeCoinAmount(rec.amount);
    insist(
      typeof rec.until === "number" &&
        Number.isSafeInteger(rec.until) &&
        rec.until >= 1,
      "invalid_json",
      400,
    );
    return { what, to, amount, until: rec.until as number };
  });
}

function parseCheckTarget(raw: unknown): CoinSendCheckTarget {
  const rec = object(raw);
  exact(rec, ["what", "before", "until", "to", "amount"]);
  const what = requireBytes32(rec.what, "invalid_json");
  const before = requireBytes32(rec.before, "invalid_json");
  const to = normalizeAddress(rec.to);
  const amount = parseWholeCoinAmount(rec.amount);
  insist(
    typeof rec.until === "number" &&
      Number.isSafeInteger(rec.until) &&
      rec.until >= 1,
    "invalid_json",
    400,
  );
  return { what, before, until: rec.until as number, to, amount };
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
  readonly isClosed: () => boolean;
  readonly enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly existingSession: () => Promise<CoinSendSession | null>;
  readonly delivery: ReturnType<typeof createCoinDeliveryController>;
  readonly oneAtATimeAddress?: Address;
  readonly deliveryTimeoutMs?: number;
  readonly prunedFinalBlocks?: bigint;
  readonly pressRateLimit?: MemberRateLimit;
  readonly statusRateLimit?: MemberRateLimit;
}

export interface CoinSendController {
  handleSitePost(
    pathname: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
}

/** Stateless site-socket controller for OneAtATime coin sending. */
export function createCoinSendController(
  input: CoinSendControllerInputs,
): CoinSendController {
  const communityId = input.communityId.toLowerCase() as Hex;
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

  async function sendConfigOf(program: CoinProgramPort) {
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
    const pool = (await program.coinPoolAddress?.().catch(() => null)) ?? null;
    const refusedRecipients: Address[] = [
      coin.coin.toLowerCase() as Address,
      coin.rewards.toLowerCase() as Address,
      contract.toLowerCase() as Address,
      ...(pool ? [pool.toLowerCase() as Address] : []),
    ];
    return {
      chainId: input.chainId,
      communityId,
      contract,
      coin: coin.coin.toLowerCase() as Address,
      chain: sendChain,
      refusedRecipients,
      clock: input.clock,
      ...(input.prunedFinalBlocks !== undefined
        ? { prunedFinalBlocks: input.prunedFinalBlocks }
        : {}),
    };
  }

  return {
    async handleSitePost(pathname, body) {
      if (pathname === "/v1/coin-send/press") {
        const allowed = [
          "communityId",
          "member",
          "wallet",
          "to",
          "amount",
          "shown",
          "nonce",
        ];
        if (Object.hasOwn(body, "minBlock")) allowed.push("minBlock");
        if (Object.hasOwn(body, "priorWhats")) allowed.push("priorWhats");
        exact(body, allowed);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        const to = normalizeAddress(body.to);
        if (to === wallet) throw new CommunityError("address_invalid", 400);
        const amount = parseWholeCoinAmount(body.amount);
        const shown = requireBytes32(body.shown, "seen_invalid");
        insist(typeof body.nonce === "string", "nonce_invalid", 400);
        const nonce = normalizeCoinSendNonce(body.nonce as string);
        const minBlock = parseOptionalMinBlock(body.minBlock);
        const priorWhats = parsePriorWhats(body.priorWhats);

        checkPressLimit(member);
        if (input.isClosed()) throw new CommunityError("coin_unavailable", 503);

        const session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const { storage, program } = session;
        const config = await sendConfigOf(program);

        const result = await prepareCoinSend(
          config,
          {
            member,
            wallet,
            to,
            amount,
            shown,
            nonce,
            ...(minBlock !== undefined ? { minBlock } : {}),
            ...(priorWhats.length > 0 ? { priorWhats } : {}),
          },
          async (m, w, coinAmount) => {
            const already = await program.onChainCoinBalance(w);
            if (already >= coinAmount) return false;
            const checked = program.checkedWallet(m);
            if (!checked) throw new CommunityError("palm_scan_needed", 409);
            if (checked.toLowerCase() !== w) {
              throw new CommunityError("wallet_changed", 409);
            }
            const limitMs = Math.max(
              1,
              input.deliveryTimeoutMs ?? COIN_SEND_DELIVERY_TIMEOUT_MS,
            );
            let timer: ReturnType<typeof setTimeout> | undefined;
            let timedOut = false;
            // Rule 11: bound waiting for delivery without aborting an in-flight
            // Ledger transaction; if slow, offer what is already in the wallet.
            const deliveryWork = input
              .enqueue(async () => {
                if (timedOut || input.isClosed()) return;
                await input.delivery.bringOnChain(
                  storage,
                  program,
                  m,
                  w,
                  coinAmount,
                );
              })
              .catch((error) => {
                if (timedOut) return;
                throw error;
              });
            const timeoutWork = new Promise<"slow">((resolve) => {
              timer = setTimeout(() => {
                timedOut = true;
                resolve("slow");
              }, limitMs);
              timer.unref?.();
            });
            try {
              const outcome = await Promise.race([
                deliveryWork.then(() => "done" as const),
                timeoutWork,
              ]);
              if (outcome === "slow") {
                const currentOnChain = await program
                  .onChainCoinBalance(w)
                  .catch(() => already);
                throw new CoinSendError("delivery_slow", 503, {
                  onChainCoins: currentOnChain,
                });
              }
              return true;
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          },
        );
        return result as unknown as Record<string, unknown>;
      }

      if (pathname === "/v1/coin-send/status") {
        const allowed = ["communityId", "member", "wallet"];
        if (Object.hasOwn(body, "shown")) allowed.push("shown");
        if (Object.hasOwn(body, "minBlock")) allowed.push("minBlock");
        if (Object.hasOwn(body, "check")) allowed.push("check");
        if (Object.hasOwn(body, "priorWhats")) allowed.push("priorWhats");
        exact(body, allowed);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        const shown =
          body.shown === undefined
            ? zeroHash
            : requireBytes32(body.shown, "seen_invalid");
        const minBlock = parseOptionalMinBlock(body.minBlock);
        const check =
          body.check === undefined ? undefined : parseCheckTarget(body.check);
        const priorWhats = parsePriorWhats(body.priorWhats);

        checkStatusLimit(member);
        if (input.isClosed()) throw new CommunityError("coin_unavailable", 503);

        const session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const config = await sendConfigOf(session.program);

        const view = await checkCoinSend(config, {
          member,
          wallet,
          shown,
          ...(minBlock !== undefined ? { minBlock } : {}),
          ...(check ? { check } : {}),
          ...(priorWhats.length > 0 ? { priorWhats } : {}),
        });
        return view as unknown as Record<string, unknown>;
      }

      return null;
    },
  };
}
