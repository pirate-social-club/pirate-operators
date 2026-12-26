import {
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  keccak256,
  parseUnits,
  toHex,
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
  type Call,
  type Launched,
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
  TEST_CHAIN_ID,
  type Network,
} from "../../packages/community-coin/network.ts";
import {
  CoinCodedError,
  CoinDeliveryAbortError,
  type CoinProgramPort,
  type CoinReturnedLaunchFound,
  type CoinToken,
  type CoinTransferItem,
} from "./community-coin-port.ts";
import type { CoinStorageHandle } from "./community-coin-storage.ts";

/** Gas reserved for one server-signed delivery (matches packages/community-coin/chain.ts). */
const DELIVERY_GAS = 300_000n;

function assertTestChainId(chainId: number | undefined): void {
  if (chainId !== TEST_CHAIN_ID) {
    throw new CommunityError("coin_mainnet_refused", 503);
  }
}

const DECIMAL_AMOUNT_RE = /^\d+(?:\.\d{1,18})?$/;

/** Converts a positive decimal text (preferred) or finite positive number to
 * exact 18-decimal wei without IEEE-754 `toFixed(18)` distortion. */
export function parseDecimalWei(amount: number | string): bigint {
  let text: string;
  if (typeof amount === "string") {
    text = amount.trim();
    if (!DECIMAL_AMOUNT_RE.test(text)) {
      throw new CommunityError("amount_invalid", 400);
    }
  } else if (typeof amount === "number") {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new CommunityError("amount_invalid", 400);
    }
    const raw = String(amount);
    if (/e/i.test(raw)) {
      const [mantissa = "", expPart = "0"] = raw.toLowerCase().split("e");
      const exp = Number(expPart);
      if (!Number.isSafeInteger(exp)) {
        throw new CommunityError("amount_invalid", 400);
      }
      const [intPart = "", fracPart = ""] = mantissa.split(".");
      const digits = intPart + fracPart;
      const point = intPart.length + exp;
      if (point <= 0) {
        text = `0.${"0".repeat(-point)}${digits}`;
      } else if (point >= digits.length) {
        text = `${digits}${"0".repeat(point - digits.length)}`;
      } else {
        text = `${digits.slice(0, point)}.${digits.slice(point)}`;
      }
    } else {
      text = raw;
    }
    if (!DECIMAL_AMOUNT_RE.test(text)) {
      throw new CommunityError("amount_invalid", 400);
    }
  } else {
    throw new CommunityError("amount_invalid", 400);
  }
  let parsed: bigint;
  try {
    parsed = parseUnits(text, 18);
  } catch {
    throw new CommunityError("amount_invalid", 400);
  }
  if (parsed <= 0n) throw new CommunityError("amount_invalid", 400);
  return parsed;
}

/** Read-only estimator that works before storage or signer key is created. */
export function createCoinEstimator(net: Network, chain = new Chain(net)) {
  assertCoinNetworkAllowed(net.chainId === TEST_CHAIN_ID ? "test" : "main", net);
  assertTestChainId(net.chainId);
  assertTestChainId(chain.net?.chainId);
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
  amount: number | string,
): Promise<{ since: string; calls: Call[] }> {
  assertTestChainId(chain.net?.chainId);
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
    amount: number | string;
    since: bigint;
    priorEthWei?: bigint;
  },
): Promise<{ status: "confirmed" | "not_found"; txHash?: Hex }> {
  assertTestChainId(chain.net?.chainId);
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

function abortError(signal: AbortSignal): CoinDeliveryAbortError {
  if (signal.reason instanceof CoinDeliveryAbortError) return signal.reason;
  return new CoinDeliveryAbortError("coin_stopping", 503);
}

function raceWithShutdown<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function wrapReadWithShutdown(
  rawRead: Chain["read"],
  shutdownSignal?: AbortSignal,
): Chain["read"] {
  if (!shutdownSignal || !rawRead) return rawRead;
  return new Proxy(rawRead, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          if (shutdownSignal.aborted) {
            return Promise.reject(abortError(shutdownSignal));
          }
          const result = (value as (...a: unknown[]) => unknown).apply(
            target,
            args,
          );
          if (
            result &&
            typeof (result as PromiseLike<unknown>).then === "function"
          ) {
            return raceWithShutdown(
              result as Promise<unknown>,
              shutdownSignal,
            );
          }
          return result;
        };
      }
      return value;
    },
  });
}

function wrapChainWithGuard(
  raw: Chain,
  beforeSend?: () => Promise<void>,
  shutdownSignal?: AbortSignal,
): Chain {
  if (!beforeSend && !shutdownSignal) return raw;
  const guardedRead = wrapReadWithShutdown(raw.read, shutdownSignal);
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === "read") {
        return guardedRead;
      }
      if (prop === "deliver") {
        return async (
          server: WalletClient,
          rewards: Address,
          send: Parameters<Chain["deliver"]>[2],
          mayPay?: Parameters<Chain["deliver"]>[3],
        ) => {
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          if (beforeSend) {
            await raceWithShutdown(beforeSend(), shutdownSignal);
          }
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          return raceWithShutdown(
            target.deliver(server, rewards, send, mayPay),
            shutdownSignal,
          );
        };
      }
      if (prop === "collect") {
        return async (
          server: WalletClient,
          launched: Parameters<Chain["collect"]>[1],
          mayPay?: Parameters<Chain["collect"]>[2],
        ) => {
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          if (beforeSend) {
            await raceWithShutdown(beforeSend(), shutdownSignal);
          }
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          return raceWithShutdown(
            target.collect(server, launched, mayPay),
            shutdownSignal,
          );
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        if (!shutdownSignal || prop === "swap") {
          return value.bind(target);
        }
        return (...args: unknown[]) => {
          if (shutdownSignal.aborted) {
            return Promise.reject(abortError(shutdownSignal));
          }
          const result = (value as (...a: unknown[]) => unknown).apply(
            target,
            args,
          );
          if (
            result &&
            typeof (result as PromiseLike<unknown>).then === "function"
          ) {
            return raceWithShutdown(
              result as Promise<unknown>,
              shutdownSignal,
            );
          }
          return result;
        };
      }
      return value;
    },
  });
}

function wrapServerWithGuard(
  raw: WalletClient,
  beforeSend?: () => Promise<void>,
  shutdownSignal?: AbortSignal,
): WalletClient {
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === "signTypedData") {
        return async (...args: unknown[]) => {
          assertTestChainId(target.chain?.id);
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          if (beforeSend) {
            await raceWithShutdown(beforeSend(), shutdownSignal);
          }
          // Recheck shutdown synchronously right before signing so an async
          // guard finishing after beginShutdown() can never sign.
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          return (target.signTypedData as (...a: unknown[]) => Promise<Hex>)(
            ...args,
          );
        };
      }
      if (prop === "writeContract") {
        return async (...args: unknown[]) => {
          assertTestChainId(target.chain?.id);
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          if (beforeSend) {
            await raceWithShutdown(beforeSend(), shutdownSignal);
          }
          // Recheck shutdown synchronously right before submitting on-chain.
          if (shutdownSignal?.aborted) throw abortError(shutdownSignal);
          return raceWithShutdown(
            (target.writeContract as (...a: unknown[]) => Promise<Hex>)(
              ...args,
            ),
            shutdownSignal,
          );
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export interface CoinProgramAdapterOptions {
  net?: Network;
  chain?: Chain;
  server?: WalletClient;
  beforeSend?: () => Promise<void>;
  shutdownSignal?: AbortSignal;
  returnCopy?: string | null;
  expectedOwner?: Address | null;
}

export interface CoinReturnedLaunchProbe {
  found: CoinReturnedLaunchFound;
  onChainSigner: Address;
  raw: Launched;
}

export interface CoinReturnedLaunchProbeResult {
  chainTime: number;
  probe: CoinReturnedLaunchProbe | null;
}

/** Queries chain time first, then checks the chain for an already-launched coin
 * for `(owner, communityId)` without creating any local storage, key, or
 * database. Used after a return when local state is absent or not yet live. */
export async function probeReturnedCoinLaunch(
  rawChain: Chain,
  owner: Address,
  communityId: Hex,
  shutdownSignal?: AbortSignal,
): Promise<CoinReturnedLaunchProbeResult> {
  assertTestChainId(rawChain.net?.chainId);
  const chain = wrapChainWithGuard(rawChain, undefined, shutdownSignal);
  const idHash = keccak256(toHex(communityId.toLowerCase()));
  const chainTime = await chain.time();
  const launched = await chain.launched(
    owner.toLowerCase() as Address,
    idHash,
  );
  if (!launched) return { chainTime, probe: null };
  const signer = (await chain.read.readContract({
    address: launched.rewards,
    abi: rewardsAbi,
    functionName: "signer",
  })) as Address;
  const signerLower = signer.toLowerCase() as Address;
  return {
    chainTime,
    probe: {
      found: {
        address: launched.coin.toLowerCase() as Address,
        rewards: launched.rewards.toLowerCase() as Address,
        starter: launched.starter.toLowerCase() as Address,
        signer: signerLower,
        name: launched.name,
        symbol: launched.symbol,
        launchedAt: launched.at,
      },
      onChainSigner: signerLower,
      raw: launched,
    },
  };
}

/** Real CoinProgramPort backed by packages/community-coin/{coin,chain,ledger,days}.ts. */
export function createCoinProgramAdapter(
  storage: CoinStorageHandle,
  options: CoinProgramAdapterOptions = {},
): CoinProgramPort {
  const net = options.net ?? resolveCoinNetwork(storage.network);
  assertCoinNetworkAllowed(storage.network, net);
  assertTestChainId(net.chainId);
  const rawChain = options.chain ?? new Chain(net);
  assertTestChainId(rawChain.net?.chainId);
  const rawServer =
    options.server ?? serverWallet(rawChain.net, storage.account);
  assertTestChainId(rawServer.chain?.id);

  const chain = wrapChainWithGuard(
    rawChain,
    options.beforeSend,
    options.shutdownSignal,
  );
  const server = wrapServerWithGuard(
    rawServer,
    options.beforeSend,
    options.shutdownSignal,
  );
  const community = new Community(
    storage.dbPath,
    storage.communityId,
    chain,
    server,
  );
  if (options.returnCopy) {
    community.returnCopy = options.returnCopy;
  }
  if (options.expectedOwner) {
    community.expectedOwner = options.expectedOwner.toLowerCase() as Address;
  }
  community.verifySigner = async (rewards: Address, owner: Address) => {
    if (
      options.expectedOwner &&
      owner.toLowerCase() !== options.expectedOwner.toLowerCase()
    ) {
      return false;
    }
    const signer = (await chain.read.readContract({
      address: rewards,
      abi: rewardsAbi,
      functionName: "signer",
    })) as Address;
    return signer.toLowerCase() === storage.signerAddress.toLowerCase();
  };
  if (options.beforeSend || options.shutdownSignal) {
    community.mayPay = async () => {
      if (options.shutdownSignal?.aborted) {
        throw abortError(options.shutdownSignal);
      }
      if (options.beforeSend) {
        await raceWithShutdown(options.beforeSend(), options.shutdownSignal);
      }
      if (options.shutdownSignal?.aborted) {
        throw abortError(options.shutdownSignal);
      }
    };
  }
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
    chainTime: () => chain.time(),
    estimate: estimateFn,
    keep: (wish) => community.keep(wish),
    funds: (owner, dollars, what, mayWrite) =>
      community.funds(owner, dollars, what, mayWrite),
    forget: (what) => community.forget(what),

    async prepareLaunch(owner, wish, mayWrite) {
      const prepared = await community.prepare(owner, wish, mayWrite);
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
        fee: feeInfo ? feeInfo.fee : null,
        calls: prepared.calls,
      };
    },

    async confirmLaunch(mayWrite) {
      const live = await community.confirm(mayWrite);
      const c = community.coin();
      return { live, coin: live && c?.state === "live" ? c : null };
    },

    adoptVerified: (owner, launched, fallback, mayWrite) =>
      community.adoptVerified(owner, launched, fallback, mayWrite),
    conflicts: () => community.ledger.conflicts(),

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

    prepareAddMore: (owner, dollars, mayWrite) =>
      community.prepareMore(owner, dollars, mayWrite),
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

    complete: (done, mayWrite) => community.complete(done, mayWrite),
    memberBalance: (member, wallet) => community.balance(member, wallet),

    async memberChainView(member, wallet) {
      const c = community.live();
      const checked = community.ledger.wallet(member);
      const isWalletChecked =
        checked !== null && checked.toLowerCase() === wallet.toLowerCase();
      const [
        coins,
        onChainCoinWei,
        usdmWei,
        ethWei,
        onChainPaused,
        ready,
        chainTime,
      ] = await Promise.all([
        community.balance(member, wallet),
        chain.held(c.coin, wallet),
        chain.held(chain.net.usdm, wallet),
        chain.read.getBalance({ address: wallet }),
        chain.read.readContract({
          address: c.rewards,
          abi: rewardsAbi,
          functionName: "paused",
        }) as Promise<boolean>,
        isWalletChecked
          ? community.ready(member, wallet)
          : Promise.resolve(null),
        chain.time(),
      ]);
      const [coinWorthUsd, ethWorthUsd] = await Promise.all([
        chain.worth(c.coin, coins),
        chain.ethWorth(ethWei),
      ]);
      return {
        coins,
        onChainCoins: whole(onChainCoinWei),
        coinWorthUsd,
        usdm: formatUnits(usdmWei, 18),
        eth: formatEther(ethWei),
        ethWorthUsd,
        ready,
        onChainPaused,
        chainTime,
      };
    },

    async onChainCoinBalance(wallet) {
      const c = community.live();
      return whole(await chain.held(c.coin, wallet));
    },

    async onChainPaused() {
      const c = community.live();
      return (await chain.read.readContract({
        address: c.rewards,
        abi: rewardsAbi,
        functionName: "paused",
      })) as boolean;
    },

    deliver: (member) => community.deliver(member),

    async deliverAll() {
      const result = await community.deliverAll();
      if (options.shutdownSignal?.aborted) {
        throw abortError(options.shutdownSignal);
      }
      if (options.beforeSend) {
        await raceWithShutdown(options.beforeSend(), options.shutdownSignal);
      }
      if (options.shutdownSignal?.aborted) {
        throw abortError(options.shutdownSignal);
      }
      return result;
    },

    async settle() {
      const c = community.coin();
      if (c?.state !== "live") {
        return { openSends: 0, settledCount: 0, onChainSigner: null };
      }
      const doneBefore = community.ledger.sends("done").length;
      await community.catchUp();
      await community.settle();
      const after = community.ledger.sends("open").length;
      const doneAfter = community.ledger.sends("done").length;
      const onChainSigner = (
        (await chain.read.readContract({
          address: c.rewards,
          abi: rewardsAbi,
          functionName: "signer",
        })) as Address
      ).toLowerCase() as Address;
      return {
        openSends: after,
        settledCount: Math.max(0, doneAfter - doneBefore),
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
      try {
        const [prepared, block] = await Promise.all([
          community.prepareSwap(wallet, coins, shownDollars),
          chain.block(),
        ]);
        return {
          since: String(block),
          calls: prepared.calls,
          quotedDollars: prepared.dollars,
          minDollars: prepared.least,
        };
      } catch (error) {
        if (error instanceof Error && error.message === "price_changed") {
          const currentDollars = await chain
            .worth(c.coin, coins)
            .catch(() => 0);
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
      const wholeCoins =
        typeof amount === "number"
          ? amount
          : typeof amount === "string" && /^[1-9]\d*$/.test(amount.trim())
            ? Number(amount.trim())
            : NaN;
      if (!Number.isSafeInteger(wholeCoins) || wholeCoins < 1) {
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
              args: [to, wei(wholeCoins)],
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
      const wholeCoins =
        typeof input.amount === "number"
          ? input.amount
          : typeof input.amount === "string" &&
              /^[1-9]\d*$/.test(input.amount.trim())
            ? Number(input.amount.trim())
            : NaN;
      if (!Number.isSafeInteger(wholeCoins) || wholeCoins < 1) {
        throw new CommunityError("amount_invalid", 400);
      }
      const targetWei = wei(wholeCoins);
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
