import {
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  parseUnits,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { CommunityError } from "../../packages/community/common.ts";
import {
  Chain,
  GAS,
  serverWallet,
  wei,
  whole,
} from "../../packages/community-coin/chain.ts";
import {
  Community,
  isAmount,
  LEAST_SWAP,
} from "../../packages/community-coin/coin.ts";
import { lasts } from "../../packages/community-coin/days.ts";
import {
  assertCoinNetworkAllowed,
  resolveCoinNetwork,
  rewardsAbi,
  type Network,
} from "../../packages/community-coin/network.ts";
import {
  CoinCodedError,
  type CoinCall,
  type CoinProgramPort,
  type CoinToken,
  type CoinTransferItem,
} from "./community-coin-service.ts";
import type { CoinStorageHandle } from "./community-coin-storage.ts";

/** Gas reserved for one server-signed delivery (matches packages/community-coin/chain.ts). */
const DELIVERY_GAS = 300_000n;

function parseDecimalWei(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new CommunityError("amount_invalid", 400);
  }
  const fixed = amount.toFixed(18).replace(/\.?0+$/, "");
  if (!fixed || fixed === "0") {
    throw new CommunityError("amount_invalid", 400);
  }
  let parsed: bigint;
  try {
    parsed = parseUnits(fixed, 18);
  } catch {
    throw new CommunityError("amount_invalid", 400);
  }
  if (parsed <= 0n) throw new CommunityError("amount_invalid", 400);
  return parsed;
}

/** Read-only estimator that works before storage or signer key is created. */
export function createCoinEstimator(net: Network, chain = new Chain(net)) {
  assertCoinNetworkAllowed(net.chainId === 4326 ? "main" : "test", net);
  return async (
    dollars: number,
    perDay: number,
    streak: boolean,
  ): Promise<{ coins: number; days: number }> => {
    if (!isAmount(dollars)) throw new CommunityError("amount_invalid", 400);
    if (!Number.isSafeInteger(perDay) || perDay < 1 || perDay > 1_000_000) {
      throw new CommunityError("per_day_invalid", 400);
    }
    const coins = await chain.estimate(dollars);
    return { coins, days: lasts(coins, 100, { perDay, streak: Boolean(streak) }) };
  };
}

/** Prepares USDm or ETH sends without depending on a live community coin,
 * palm scan, pause, or upgrade hold. */
export async function prepareStandaloneSend(
  chain: Chain,
  token: "usdm" | "eth",
  to: Address,
  amount: number,
): Promise<{ since: string; calls: CoinCall[] }> {
  const valueWei = parseDecimalWei(amount);
  const block = await chain.block();
  if (token === "eth") {
    return {
      since: String(block),
      calls: [{ to, value: String(valueWei), data: "0x" }],
    };
  }
  return {
    since: String(block),
    calls: [
      {
        to: chain.net.usdm,
        value: "0",
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [to, valueWei],
        }),
      },
    ],
  };
}

/** Checks on-chain arrival for USDm or ETH sends from block `since`. */
export async function checkStandaloneOutcome(
  chain: Chain,
  input: {
    wallet: Address;
    token: "usdm" | "eth";
    to?: Address;
    amount: number;
    since: bigint;
    priorEthWei?: bigint;
  },
): Promise<{ status: "confirmed" | "not_found"; txHash?: Hex }> {
  const targetWei = parseDecimalWei(input.amount);
  if (input.token === "eth") {
    if (input.priorEthWei === undefined) {
      throw new CommunityError("invalid_json", 400);
    }
    const current = await chain.read.getBalance({ address: input.wallet });
    return {
      status:
        input.priorEthWei - current >= targetWei ? "confirmed" : "not_found",
    };
  }
  const logs = await chain.read.getContractEvents({
    address: chain.net.usdm,
    abi: erc20Abi,
    eventName: "Transfer",
    args: input.to
      ? { from: input.wallet, to: input.to }
      : { from: input.wallet },
    fromBlock: input.since,
  });
  const match = logs.find(
    (log) =>
      log.transactionHash &&
      log.args.value === targetWei &&
      (!input.to ||
        (log.args.to &&
          log.args.to.toLowerCase() === input.to.toLowerCase())),
  );
  return match?.transactionHash
    ? { status: "confirmed", txHash: match.transactionHash }
    : { status: "not_found" };
}

export interface CoinProgramAdapterOptions {
  net?: Network;
  chain?: Chain;
  server?: WalletClient;
}

/** Real CoinProgramPort backed by packages/community-coin/{coin,chain,ledger,days}.ts. */
export function createCoinProgramAdapter(
  storage: CoinStorageHandle,
  options: CoinProgramAdapterOptions = {},
): CoinProgramPort {
  const net = options.net ?? resolveCoinNetwork(storage.network);
  assertCoinNetworkAllowed(storage.network, net);
  const chain = options.chain ?? new Chain(net);
  const server = options.server ?? serverWallet(net, storage.account);
  const community = new Community(
    storage.dbPath,
    storage.communityId,
    chain,
    server,
  );
  const estimateFn = createCoinEstimator(net, chain);

  return {
    coin: () => community.coin(),
    draft: () => community.draft(),
    rules: () => community.ledger.rules(),
    checkedWallet: (member) => community.ledger.wallet(member),
    scanned: (member, wallet, subjectHash, at) =>
      community.scanned(member, wallet, subjectHash, at),
    streak: (member, now) => community.ledger.streak(member, now),
    week: (member, now) => community.ledger.week(member, now),
    history: (member) => community.ledger.history(member),
    catchUp: () => community.catchUp(),
    estimate: estimateFn,
    keep: (wish) => community.keep(wish),
    funds: (owner, dollars, what) => community.funds(owner, dollars, what),
    forget: (what) => community.forget(what),

    async prepareLaunch(owner, wish) {
      const prepared = await community.prepare(owner, wish);
      const latest = community.coin();
      if (!latest) throw new CommunityError("failed", 503);
      const feeInfo = await chain
        .funds(owner, wish.dollars, GAS.launch)
        .catch(() => null);
      return {
        starter: latest.starter,
        attempt: latest.attempt,
        coins: prepared.coins,
        days: prepared.days,
        fee: feeInfo?.fee ?? 0,
        calls: prepared.calls,
      };
    },

    async confirmLaunch() {
      const live = await community.confirm();
      const c = community.coin();
      return { live, coin: live && c?.state === "live" ? c : null };
    },

    setRules(perDay, streak, now) {
      community.live();
      community.ledger.setRules(perDay, streak, now);
      const latest = community.ledger.rules().at(-1);
      if (!latest) throw new CommunityError("coin_not_started", 409);
      return {
        effectiveFromDay: latest.from,
        perDay: latest.perDay,
        streak: latest.streak,
      };
    },

    prepareAddMore: (owner, dollars) => community.prepareMore(owner, dollars),
    acknowledgeAdded: (note) => community.added(note),
    came: () => community.came(),
    stock: (members) => community.stock(members),

    async ownerChainView(owner) {
      const c = community.coin();
      const live = c?.state === "live" ? c : null;
      const [
        signerEthWei,
        gasPrice,
        onChainPaused,
        onChainSigner,
        ownerUsdmWei,
        ownerEthWei,
      ] = await Promise.all([
        chain.read.getBalance({ address: storage.signerAddress }),
        chain.read.getGasPrice(),
        live
          ? (chain.read.readContract({
              address: live.rewards,
              abi: rewardsAbi,
              functionName: "paused",
            }) as Promise<boolean>)
          : Promise.resolve(null),
        live
          ? (chain.read.readContract({
              address: live.rewards,
              abi: rewardsAbi,
              functionName: "signer",
            }) as Promise<Address>)
          : Promise.resolve(null),
        chain.held(chain.net.usdm, owner),
        chain.read.getBalance({ address: owner }),
      ]);
      const ethWorth = await chain.ethWorth(ownerEthWei);
      const usdmFormatted = formatUnits(ownerUsdmWei, 18);
      const has =
        Math.floor((Number(usdmFormatted) + ethWorth) * 100 + 1e-6) / 100;
      return {
        onChainPaused,
        onChainSigner: onChainSigner
          ? (onChainSigner.toLowerCase() as Address)
          : null,
        signerEth: formatEther(signerEthWei),
        feeAccountEmpty: signerEthWei < DELIVERY_GAS * gasPrice,
        ownerFunds: {
          usdm: usdmFormatted,
          eth: formatEther(ownerEthWei),
          has,
          ethWorth,
        },
      };
    },

    complete: (done) => community.complete(done),
    memberBalance: (member, wallet) => community.balance(member, wallet),

    async memberChainView(member, wallet) {
      const c = community.live();
      const checked = community.ledger.wallet(member);
      const isWalletChecked =
        checked !== null && checked.toLowerCase() === wallet.toLowerCase();
      const [coins, usdmWei, ethWei, onChainPaused, ready] = await Promise.all([
        community.balance(member, wallet),
        chain.held(chain.net.usdm, wallet),
        chain.read.getBalance({ address: wallet }),
        chain.read.readContract({
          address: c.rewards,
          abi: rewardsAbi,
          functionName: "paused",
        }) as Promise<boolean>,
        isWalletChecked ? community.ready(member, wallet) : Promise.resolve(null),
      ]);
      const [coinWorthUsd, ethWorthUsd] = await Promise.all([
        chain.worth(c.coin, coins),
        chain.ethWorth(ethWei),
      ]);
      return {
        coins,
        coinWorthUsd,
        usdm: formatUnits(usdmWei, 18),
        eth: formatEther(ethWei),
        ethWorthUsd,
        ready,
        onChainPaused,
      };
    },

    async onChainCoinBalance(wallet) {
      const c = community.live();
      return whole(await chain.held(c.coin, wallet));
    },

    deliver: (member) => community.deliver(member),
    deliverAll: () => community.deliverAll(),

    async settle() {
      const c = community.coin();
      if (c?.state !== "live") {
        return { openSends: 0, settledCount: 0, onChainSigner: null };
      }
      const before = community.ledger.sends("open").length;
      await community.catchUp();
      await community.settle();
      const after = community.ledger.sends("open").length;
      const onChainSigner = (
        (await chain.read.readContract({
          address: c.rewards,
          abi: rewardsAbi,
          functionName: "signer",
        })) as Address
      ).toLowerCase() as Address;
      return {
        openSends: after,
        settledCount: Math.max(0, before - after),
        onChainSigner,
      };
    },

    async quoteSwap(coins) {
      const c = community.live();
      const dollars = await chain.worth(c.coin, coins);
      return { dollars, leastSwap: LEAST_SWAP };
    },

    async prepareSwap(wallet, coins, shownDollars) {
      const c = community.live();
      if (!Number.isSafeInteger(coins) || coins < LEAST_SWAP) {
        throw new CommunityError("swap_too_small", 400);
      }
      if (!Number.isFinite(shownDollars) || shownDollars <= 0) {
        throw new CommunityError("amount_invalid", 400);
      }
      const [quotedDollars, block] = await Promise.all([
        chain.worth(c.coin, coins),
        chain.block(),
      ]);
      if (quotedDollars < shownDollars * 0.995) {
        throw new CoinCodedError("price_changed", 409, {
          currentDollars: quotedDollars,
        });
      }
      try {
        const calls = await community.prepareSwap(wallet, coins, shownDollars);
        return {
          since: String(block),
          calls,
          quotedDollars,
          minDollars: Math.max(quotedDollars, shownDollars) * 0.995,
        };
      } catch (error) {
        if (error instanceof Error && error.message === "price_changed") {
          const currentDollars = await chain
            .worth(c.coin, coins)
            .catch(() => quotedDollars);
          throw new CoinCodedError("price_changed", 409, { currentDollars });
        }
        throw error;
      }
    },

    async prepareSend(_wallet, token: CoinToken, to, amount) {
      if (token === "usdm" || token === "eth") {
        return prepareStandaloneSend(chain, token, to, amount);
      }
      const c = community.live();
      if (!Number.isSafeInteger(amount) || amount < 1) {
        throw new CommunityError("amount_invalid", 400);
      }
      const block = await chain.block();
      return {
        since: String(block),
        calls: [
          {
            to: c.coin,
            value: "0",
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: "transfer",
              args: [to, wei(amount)],
            }),
          },
        ],
      };
    },

    async transfers(wallet, fromBlock) {
      const c = community.live();
      const logs = await chain.read.getContractEvents({
        address: c.coin,
        abi: erc20Abi,
        eventName: "Transfer",
        args: { from: wallet },
        fromBlock: fromBlock ?? 0n,
      });
      const items: CoinTransferItem[] = [];
      for (const log of logs) {
        if (
          !log.transactionHash ||
          log.blockNumber === null ||
          !log.args.to ||
          log.args.value === undefined
        ) {
          continue;
        }
        items.push({
          txHash: log.transactionHash,
          blockNumber: String(log.blockNumber),
          to: log.args.to.toLowerCase() as Address,
          coins: whole(log.args.value),
        });
      }
      return items.reverse();
    },

    async outcome(input) {
      if (input.token === "usdm" || input.token === "eth") {
        return checkStandaloneOutcome(chain, {
          wallet: input.wallet,
          token: input.token,
          ...(input.to ? { to: input.to } : {}),
          amount: input.amount,
          since: input.since,
          ...(input.priorEthWei !== undefined
            ? { priorEthWei: input.priorEthWei }
            : {}),
        });
      }
      const c = community.live();
      if (!Number.isSafeInteger(input.amount) || input.amount < 1) {
        throw new CommunityError("amount_invalid", 400);
      }
      const targetWei = wei(input.amount);
      const logs = await chain.read.getContractEvents({
        address: c.coin,
        abi: erc20Abi,
        eventName: "Transfer",
        args: input.to
          ? { from: input.wallet, to: input.to }
          : { from: input.wallet },
        fromBlock: input.since,
      });
      const match = logs.find(
        (log) =>
          log.transactionHash &&
          log.args.value === targetWei &&
          (!input.to ||
            (log.args.to &&
              log.args.to.toLowerCase() === input.to.toLowerCase())),
      );
      return match?.transactionHash
        ? { status: "confirmed", txHash: match.transactionHash }
        : { status: "not_found" };
    },

    close: () => community.close(),
  };
}
