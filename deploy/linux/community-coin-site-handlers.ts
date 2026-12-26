import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  CommunityError,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import type { Call } from "../../packages/community-coin/chain.ts";
import { LEAST_SWAP as COIN_LEAST_SWAP } from "../../packages/community-coin/coin.ts";
import { dayOf as coinDayOf } from "../../packages/community-coin/days.ts";
import type { Activity } from "../../packages/community-coin/ledger.ts";
import type { CoinNetworkName } from "../../packages/community-coin/network.ts";
import {
  nextDeliveryDueAt,
  type createCoinDeliveryController,
} from "./community-coin-delivery.ts";
import {
  classifyCoinError,
  isCoinNetworkUnavailable,
  liveCoinSummaryOf,
  type CoinProgramPort,
  type CoinToken,
} from "./community-coin-port.ts";
import { parseDecimalWei } from "./community-coin-program-adapter.ts";
import type {
  CoinEnqueueOptions,
  CoinQueueAssertFresh,
} from "./community-coin-service.ts";
import type { CoinStorageHandle } from "./community-coin-storage.ts";

export const COIN_MAX_FUTURE_SKEW_SECONDS = 600;

const VALID_ACTIVITIES = new Set<Activity>(["study", "karaoke", "dance"]);
const VALID_TOKENS = new Set<CoinToken>(["coin", "usdm", "eth"]);
const PICTURE_PATH_RE = /^\/v1\/picture\/([0-9a-f]{64})$/;
const SUBJECT_HASH_RE = /^0x[0-9a-f]{64}$/i;
const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;

/** Member identity is the lowercase sign-in address (`credential_bindings.subject`),
 * never an account_id or mixed-case address, so payment IDs survive backup return. */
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

/** Resolves effective completion time and "now" against chain time:
 * - When the server's clock differs from chain time by more than the 10-minute
 *   allowance, chain time governs the learning day for current completions and
 *   for today's week/streak boundary.
 * - Even within the 10-minute allowance, an activity may never claim a learning
 *   day ahead of the chain's current learning day (e.g. a shared clock jumping
 *   across 17:00 UTC).
 * - Historical late-judged completions (more than 10 minutes older than the
 *   server clock and not ahead of chain time) keep their original timestamp. */
export function resolveLearningTime(
  at: number,
  serverNow: number,
  chainTime: number,
): { effectiveAt: number; effectiveNow: number } {
  const clockSkewed =
    Math.abs(serverNow - chainTime) > COIN_MAX_FUTURE_SKEW_SECONDS;
  let effectiveNow = clockSkewed ? chainTime : serverNow;
  let effectiveAt = at;
  if (coinDayOf(effectiveAt) > coinDayOf(chainTime)) {
    effectiveAt = chainTime;
    effectiveNow = chainTime;
  } else if (
    clockSkewed &&
    Math.abs(at - serverNow) <= COIN_MAX_FUTURE_SKEW_SECONDS
  ) {
    effectiveAt = chainTime;
  }
  return { effectiveAt, effectiveNow };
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

function parseTokenAmount(
  token: CoinToken,
  value: unknown,
): number | string {
  if (token === "coin") {
    return parseWholeCoinAmount(value);
  }
  if (typeof value !== "string" && typeof value !== "number") {
    throw new CommunityError("amount_invalid", 400);
  }
  parseDecimalWei(value);
  return typeof value === "string" ? value.trim() : value;
}

export interface CoinSiteSession {
  storage: CoinStorageHandle;
  program: CoinProgramPort;
}

export interface CoinSiteHandlersInputs {
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
  clock: () => number;
  assertHeld?: () => Promise<void> | void;
  enqueue: <T>(
    fn: (assertFresh: CoinQueueAssertFresh) => Promise<T>,
    options?: CoinEnqueueOptions,
  ) => Promise<T>;
  existingSession: () => Promise<CoinSiteSession | null>;
  delivery: ReturnType<typeof createCoinDeliveryController>;
  assertReturnNotLiveSafe?: (at?: number) => Promise<void>;
  prepareStandaloneSend?: (
    token: "usdm" | "eth",
    to: Address,
    amount: number | string,
  ) => Promise<{ since: string; calls: Call[] }>;
  checkStandaloneOutcome?: (input: {
    wallet: Address;
    token: "usdm" | "eth";
    to?: Address;
    amount: number | string;
    since: bigint;
    priorEthWei?: bigint;
  }) => Promise<{ status: "confirmed" | "not_found"; txHash?: Hex }>;
}

/** Narrow Worker-only HTTP-over-Unix-socket dispatcher (`COMMUNITY_COIN_SERVICE`). */
export function createCommunityCoinSiteDispatcher(
  input: CoinSiteHandlersInputs,
) {
  const communityId = input.communityId.toLowerCase() as Hex;

  function assertMatchingCommunity(body: Record<string, unknown>) {
    if (
      typeof body.communityId !== "string" ||
      body.communityId.toLowerCase() !== communityId
    ) {
      throw new CommunityError("community_mismatch", 400);
    }
  }

  return async function dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const noStore = {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };

    try {
      if (request.method === "GET" && url.pathname === "/v1/status") {
        let session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          await input.assertReturnNotLiveSafe?.();
          session = await input.existingSession();
        }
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
        const summary = liveCoinSummaryOf(coin, program.rules());
        let onChainPaused: boolean | null = null;
        try {
          onChainPaused = await program.onChainPaused();
        } catch (error) {
          if (!isCoinNetworkUnavailable(error)) throw error;
          onChainPaused = null;
        }
        const deliveryHeld = (await input.delivery.holdReason()) !== null;
        return Response.json(
          {
            live: true,
            network: input.network,
            chainId: input.chainId,
            communityId,
            coin: {
              ...summary,
              paused: onChainPaused,
              deliveryPaused: meta.deliveryPaused,
              deliveryHeld,
            },
          },
          { status: 200, headers: noStore },
        );
      }

      const picMatch =
        request.method === "GET" ? PICTURE_PATH_RE.exec(url.pathname) : null;
      if (picMatch) {
        const session = await input.existingSession();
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
        const member = requireMember(body.member);
        insist(
          typeof body.activity === "string" &&
            VALID_ACTIVITIES.has(body.activity as Activity),
          "activity_invalid",
          400,
        );
        const activity = body.activity as Activity;
        insist(
          typeof body.source === "string" &&
            body.source.length > 0 &&
            body.source.length <= 128,
          "source_invalid",
          400,
        );
        const now = input.clock();
        const at = validateCompletionAt(body.at, now);

        const result = await input.enqueue(
          async (assertFresh) => {
            let session = await input.existingSession();
            if (!session || session.program.coin()?.state !== "live") {
              await input.assertReturnNotLiveSafe?.(at);
              session = await input.existingSession();
            }
            if (!session) throw new CommunityError("coin_not_live", 409);
            const { program } = session;
            // Without any attempt or live coin, fail final without asking the chain.
            if (!program.coin()) throw new CommunityError("coin_not_live", 409);
            const chainTime = await program.chainTime();
            const { effectiveAt, effectiveNow } = resolveLearningTime(
              at,
              now,
              chainTime,
            );
            assertFresh();
            const shown = await program.complete(
              {
                member,
                activity,
                source: body.source as string,
                at: effectiveAt,
              },
              assertFresh,
            );
            const live = program.coin();
            if (live?.state !== "live") {
              throw new CommunityError("coin_not_live", 409);
            }
            const week = program.week(member, effectiveNow);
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
          },
          { signal: request.signal },
        );
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/member/view") {
        exact(body, ["communityId", "member", "wallet"]);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        const now = input.clock();

        const session = await input.existingSession();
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
        const summary = liveCoinSummaryOf(coin, program.rules());
        const checkedWallet = program.checkedWallet(member);
        const scanned = checkedWallet !== null;
        const history = program.history(member);

        // Always answer what is stored locally; degrade chain fields to null
        // when the network does not answer in time or comparison fails.
        // localBalance is omitted so an old copy never shows a stale balance.
        let chainData: Awaited<
          ReturnType<CoinProgramPort["memberChainView"]>
        > | null = null;
        try {
          chainData = await program.memberChainView(member, wallet);
        } catch (error) {
          if (!isCoinNetworkUnavailable(error)) throw error;
          chainData = null;
        }
        const effectiveNow =
          chainData &&
          (Math.abs(now - chainData.chainTime) > COIN_MAX_FUTURE_SKEW_SECONDS ||
            coinDayOf(now) > coinDayOf(chainData.chainTime))
            ? chainData.chainTime
            : now;
        const today = coinDayOf(effectiveNow);
        const streakBase = program.streak(member, effectiveNow);
        const week = program.week(member, effectiveNow);

        const paused =
          meta.deliveryPaused ||
          Boolean(chainData?.onChainPaused) ||
          (await input.delivery.blockReason(storage)) !== null;
        let ready:
          | {
              coins: number;
              moreTomorrow: boolean;
              reason: "ok" | "daily_cap" | "empty" | "paused";
            }
          | null = null;
        if (scanned && chainData?.ready) {
          const readyCoins = paused
            ? Math.min(chainData.ready.coins, chainData.onChainCoins)
            : chainData.ready.coins;
          const reason: "ok" | "daily_cap" | "empty" | "paused" =
            readyCoins >= chainData.coins
              ? "ok"
              : paused
                ? "paused"
                : chainData.ready.moreTomorrow
                  ? "daily_cap"
                  : "empty";
          ready = {
            coins: readyCoins,
            moreTomorrow:
              reason === "daily_cap" ? chainData.ready.moreTomorrow : false,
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
              paused: chainData ? chainData.onChainPaused : null,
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
        const session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const transfers = await session.program.transfers(wallet, fromBlock);
        return Response.json({ transfers }, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/member/palm") {
        exact(body, ["communityId", "member", "wallet", "subjectHash"]);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        insist(
          typeof body.subjectHash === "string" &&
            SUBJECT_HASH_RE.test(body.subjectHash),
          "subject_hash_invalid",
          400,
        );
        const subjectHash = body.subjectHash.toLowerCase();
        const result = await input.enqueue(
          async (assertFresh) => {
            const session = await input.existingSession();
            if (!session || session.program.coin()?.state !== "live") {
              throw new CommunityError("coin_not_live", 409);
            }
            assertFresh();
            session.program.scanned(member, wallet, subjectHash, input.clock());
            return { scanned: true, wallet };
          },
          { signal: request.signal },
        );
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/member/deliver") {
        exact(
          body,
          Object.hasOwn(body, "minCoins")
            ? ["communityId", "member", "wallet", "minCoins"]
            : ["communityId", "member", "wallet"],
        );
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        const minCoins =
          body.minCoins === undefined ? undefined : Number(body.minCoins);
        if (
          minCoins !== undefined &&
          (!Number.isSafeInteger(minCoins) || minCoins < 1)
        ) {
          throw new CommunityError("amount_invalid", 400);
        }
        const result = await input.enqueue(
          async (assertFresh) => {
            const session = await input.existingSession();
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
              assertFresh();
              const onChainCoins = await input.delivery.bringOnChain(
                storage,
                program,
                member,
                wallet,
                minCoins,
              );
              const view = await program
                .memberChainView(member, wallet)
                .catch((error) => {
                  if (!isCoinNetworkUnavailable(error)) throw error;
                  return null;
                });
              const paused =
                storage.readMeta().deliveryPaused ||
                Boolean(view?.onChainPaused) ||
                (await input.delivery.blockReason(storage)) !== null;
              const ready = view?.ready
                ? paused
                  ? {
                      coins: Math.min(view.ready.coins, view.onChainCoins),
                      moreTomorrow: false,
                    }
                  : view.ready
                : null;
              return {
                allDelivered: view ? view.coins <= onChainCoins : false,
                onChainCoins,
                balance: view ? view.coins : null,
                ready,
              };
            }
            await input.delivery.assertDeliveryAllowed(storage);
            assertFresh();
            const allDelivered = await program.deliver(member);
            const onChainCoins = await program.onChainCoinBalance(wallet);
            const view = await program.memberChainView(member, wallet);
            return {
              allDelivered,
              onChainCoins,
              balance: view.coins,
              ready: view.ready,
            };
          },
          { signal: request.signal },
        );
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/swap/quote") {
        exact(body, ["communityId", "coins"]);
        const coins = Number(body.coins);
        insist(Number.isSafeInteger(coins) && coins > 0, "amount_invalid", 400);
        const session = await input.existingSession();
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
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        const coins = Number(body.coins);
        const shownDollars = Number(body.shownDollars);
        if (!Number.isSafeInteger(coins) || coins < COIN_LEAST_SWAP) {
          throw new CommunityError("swap_too_small", 400);
        }
        if (!Number.isFinite(shownDollars) || shownDollars <= 0) {
          throw new CommunityError("amount_invalid", 400);
        }
        const result = await input.enqueue(
          async (assertFresh) => {
            const session = await input.existingSession();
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
            assertFresh();
            await input.delivery.bringOnChain(
              storage,
              program,
              member,
              wallet,
              coins,
            );
            return {
              chainId: input.chainId,
              since: prepared.since,
              calls: prepared.calls,
              coins,
              quotedDollars: prepared.quotedDollars,
              minDollars: prepared.minDollars,
            };
          },
          { signal: request.signal },
        );
        return Response.json(result, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/send/prepare") {
        exact(body, ["communityId", "member", "wallet", "token", "to", "amount"]);
        const member = requireMember(body.member);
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
        const amount = parseTokenAmount(token, body.amount);
        const result = await input.enqueue(
          async (assertFresh) => {
            const session = await input.existingSession();
            if (!session || session.program.coin()?.state !== "live") {
              throw new CommunityError("coin_not_live", 409);
            }
            const { storage, program } = session;
            if (token === "usdm" || token === "eth") {
              const prepared = await program.prepareSend(
                wallet,
                token,
                to,
                amount,
              );
              return {
                chainId: input.chainId,
                since: prepared.since,
                calls: prepared.calls,
              };
            }
            const coinAmount = amount as number;
            const already = await program.onChainCoinBalance(wallet);
            if (already < coinAmount) {
              const checked = program.checkedWallet(member);
              if (!checked) throw new CommunityError("palm_scan_needed", 409);
              if (checked.toLowerCase() !== wallet) {
                throw new CommunityError("wallet_changed", 409);
              }
              assertFresh();
              await input.delivery.bringOnChain(
                storage,
                program,
                member,
                wallet,
                coinAmount,
              );
            }
            const prepared = await program.prepareSend(
              wallet,
              token,
              to,
              coinAmount,
            );
            return {
              chainId: input.chainId,
              since: prepared.since,
              calls: prepared.calls,
            };
          },
          { signal: request.signal },
        );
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
        const amount = parseTokenAmount(token, body.amount);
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
        const session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const outcome = await session.program.outcome({
          wallet,
          token,
          ...(to ? { to } : {}),
          amount,
          since: BigInt(body.since),
          ...(priorEthWei !== undefined ? { priorEthWei } : {}),
        });
        return Response.json(outcome, { status: 200, headers: noStore });
      }

      if (url.pathname === "/v1/delivery/run") {
        // No `force` parameter on the site socket ("send now" is owner-only).
        exact(body, ["communityId"]);
        if (input.assertHeld) await input.assertHeld();
        const session = await input.existingSession();
        if (!session) {
          return Response.json(
            { started: false, running: false, lastDelivery: null, nextDueAt: 0 },
            { status: 200, headers: noStore },
          );
        }
        const { storage, program } = session;
        const meta = storage.readMeta();
        const lastDelivery = meta.lastDeliveryResult;
        const now = input.clock();
        if ((await input.delivery.blockReason(storage)) !== null) {
          return Response.json(
            {
              started: false,
              running: input.delivery.isRunning(),
              lastDelivery,
              nextDueAt: nextDeliveryDueAt(lastDelivery, now),
            },
            { status: 200, headers: noStore },
          );
        }
        const started = input.delivery.startSweepIfEligible(
          storage,
          program,
          false,
        );
        return Response.json(started, { status: 200, headers: noStore });
      }

      return Response.json(
        { error: "not_found" },
        { status: 404, headers: noStore },
      );
    } catch (error) {
      const { status, body } = classifyCoinError(error);
      return Response.json(body, { status, headers: noStore });
    }
  };
}
