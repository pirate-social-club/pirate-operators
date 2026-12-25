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
  type Call,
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
  amount: number,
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
    amount: number;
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

function sleepWithShutdown(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isReceiptNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  if (
    name === "TransactionReceiptNotFoundError" ||
    name === "TransactionNotFoundError"
  ) {
    return true;
  }
  if (
    "walk" in error &&
    typeof (error as { walk?: unknown }).walk === "function"
  ) {
    const walked = (
      error as { walk: (fn: (e: unknown) => boolean) => unknown }
    ).walk(
      (e) =>
        e !== null &&
        typeof e === "object" &&
        ((e as { name?: unknown }).name === "TransactionReceiptNotFoundError" ||
          (e as { name?: unknown }).name === "TransactionNotFoundError"),
    );
    if (walked) return true;
  }
  return false;
}

function wrapReadForShutdown(
  rawRead: Chain["read"],
  shutdownSignal?: AbortSignal,
): Chain["read"] {
  if (!shutdownSignal) return rawRead;
  return new Proxy(rawRead, {
    get(target, prop) {
      if (prop === "waitForTransactionReceipt") {
        return async (
          params: Parameters<Chain["read"]["waitForTransactionReceipt"]>[0],
        ) => {
          if (shutdownSignal.aborted) throw abortError(shutdownSignal);
          if (typeof target.getTransactionReceipt === "function") {
            const timeoutMs =
              typeof params?.timeout === "number" && params.timeout > 0
                ? params.timeout
                : 30_000;
            const pollingMs =
              typeof params?.pollingInterval === "number" &&
              params.pollingInterval > 0
                ? params.pollingInterval
                : typeof target.pollingInterval === "number" &&
                    target.pollingInterval > 0
                  ? target.pollingInterval
                  : 300;
            const deadline = Date.now() + timeoutMs;
            while (true) {
              if (shutdownSignal.aborted) throw abortError(shutdownSignal);
              try {
                const receipt = await raceWithShutdown(
                  target.getTransactionReceipt({ hash: params.hash }),
                  shutdownSignal,
                );
                if (receipt) return receipt;
              } catch (error) {
                if (error instanceof CoinDeliveryAbortError) throw error;
                if (!isReceiptNotFoundError(error)) throw error;
              }
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                throw new Error("wait_for_receipt_timeout");
              }
              await sleepWithShutdown(
                Math.min(pollingMs, remaining),
                shutdownSignal,
              );
            }
          }
          return raceWithShutdown(
            target.waitForTransactionReceipt(params),
            shutdownSignal,
          );
        };
      }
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
  const guardedRead =
    shutdownSignal && raw.read
      ? wrapReadForShutdown(raw.read, shutdownSignal)
      : raw.read;
  const isRealChain = raw instanceof Chain;
  return new Proxy(raw, {
    get(target, prop, receiver) {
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
          if (beforeSend) await beforeSend();
          const call = isRealChain
            ? target.deliver.call(receiver, server, rewards, send, mayPay)
            : target.deliver(server, rewards, send, mayPay);
          return raceWithShutdown(call, shutdownSignal);
        };
      }
      if (prop === "collect") {
        return async (
          server: WalletClient,
          launched: Parameters<Chain["collect"]>[1],
          mayPay?: Parameters<Chain["collect"]>[2],
        ) => {
          if (beforeSend) await beforeSend();
          const call = isRealChain
            ? target.collect.call(receiver, server, launched, mayPay)
            : target.collect(server, launched, mayPay);
          return raceWithShutdown(call, shutdownSignal);
        };
      }
      if (
        isRealChain &&
        (prop === "paid" ||
          prop === "look" ||
          prop === "block" ||
          prop === "leftToday")
      ) {
        return (...args: unknown[]) => {
          const fn = Reflect.get(target, prop, target) as (
            ...a: unknown[]
          ) => Promise<unknown>;
          return raceWithShutdown(fn.apply(receiver, args), shutdownSignal);
        };
      }
      if (prop === "nextBlock" && shutdownSignal) {
        return () => raceWithShutdown(target.nextBlock(), shutdownSignal);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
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
          if (beforeSend) await beforeSend();
          return (target.signTypedData as (...a: unknown[]) => Promise<Hex>)(
            ...args,
          );
        };
      }
      if (prop === "writeContract") {
        return async (...args: unknown[]) => {
          assertTestChainId(target.chain?.id);
          if (beforeSend) await beforeSend();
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
  if (options.beforeSend) {
    community.mayPay = () => options.beforeSend!();
  }
  const estimateFn = createCoinEstimator(net, rawChain);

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
    chainTime: () => raceWithShutdown(rawChain.time(), options.shutdownSignal),
    estimate: estimateFn,
    keep: (wish) => community.keep(wish),
    funds: (owner, dollars, what) => community.funds(owner, dollars, what),
    forget: (what) => community.forget(what),

    async prepareLaunch(owner, wish) {
      const prepared = await community.prepare(owner, wish);
      const latest = community.coin();
      if (!latest) throw new CommunityError("failed", 503);
      const feeInfo = await rawChain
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
        rawChain.read.getBalance({ address: storage.signerAddress }),
        rawChain.read.getGasPrice(),
        live
          ? (rawChain.read.readContract({
              address: live.rewards,
              abi: rewardsAbi,
              functionName: "paused",
            }) as Promise<boolean>)
          : Promise.resolve(null),
        live
          ? (rawChain.read.readContract({
              address: live.rewards,
              abi: rewardsAbi,
              functionName: "signer",
            }) as Promise<Address>)
          : Promise.resolve(null),
        rawChain.held(rawChain.net.usdm, owner),
        rawChain.read.getBalance({ address: owner }),
      ]);
      const ethWorth = await rawChain.ethWorth(ownerEthWei);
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
        rawChain.held(c.coin, wallet),
        rawChain.held(rawChain.net.usdm, wallet),
        rawChain.read.getBalance({ address: wallet }),
        rawChain.read.readContract({
          address: c.rewards,
          abi: rewardsAbi,
          functionName: "paused",
        }) as Promise<boolean>,
        isWalletChecked
          ? community.ready(member, wallet)
          : Promise.resolve(null),
        rawChain.time(),
      ]);
      const [coinWorthUsd, ethWorthUsd] = await Promise.all([
        rawChain.worth(c.coin, coins),
        rawChain.ethWorth(ethWei),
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
      return whole(await rawChain.held(c.coin, wallet));
    },

    deliver: (member) => community.deliver(member),

    async deliverAll() {
      const result = await community.deliverAll();
      if (options.beforeSend) await options.beforeSend();
      return result;
    },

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
        (await rawChain.read.readContract({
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
      const dollars = await rawChain.worth(c.coin, coins);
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
        rawChain.worth(c.coin, coins),
        rawChain.block(),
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
          const currentDollars = await rawChain
            .worth(c.coin, coins)
            .catch(() => quotedDollars);
          throw new CoinCodedError("price_changed", 409, { currentDollars });
        }
        throw error;
      }
    },

    async prepareSend(_wallet, token: CoinToken, to, amount) {
      if (token === "usdm" || token === "eth") {
        return prepareStandaloneSend(rawChain, token, to, amount);
      }
      const c = community.live();
      if (!Number.isSafeInteger(amount) || amount < 1) {
        throw new CommunityError("amount_invalid", 400);
      }
      const block = await rawChain.block();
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
      const logs = await rawChain.read.getContractEvents({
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
        return checkStandaloneOutcome(rawChain, {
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
      const logs = await rawChain.read.getContractEvents({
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
