// Realistic identity-aware, delayed, single-launch 6343 test chain double for
// community coin setup tests. Encodes and decodes actual CoinStarter.start
// calldata, debits payer balances, enforces single launch per (owner,
// community), supports RPC latency and Started-event indexing lag, and never
// touches a real network or money.
import {
  decodeFunctionData,
  encodeFunctionData,
  type Address,
  type Hex,
} from "viem";
import { starterAbi } from "../../packages/community-coin/abi.ts";
import type { Call, Chain, Launched, Paid } from "../../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../../packages/community-coin/days.ts";
import { networks, type Network } from "../../packages/community-coin/network.ts";

const E18 = 10n ** 18n;
export const TEST_COIN_ADDR = ("0x" + "c1".repeat(20)) as Address;
export const TEST_REWARDS_ADDR = ("0x" + "c2".repeat(20)) as Address;
export const TEST_STARTER_ADDR = networks.test.starters[0]!;
export const testCoinDayAt = (day: number, offset = 100) =>
  EPOCH + day * DAY + offset;

function pairKey(owner: Address, community: Hex): string {
  return `${owner.toLowerCase()}:${community.toLowerCase()}`;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TestCoinChain {
  readonly net: Network = networks.test;
  now = 100n;
  clock = testCoinDayAt(0);
  coinsPerDollar = 1_000_000;
  feeDollars = 0.6;
  feeRoomDollars = 1;
  delayMs = 0;
  rpcFails = false;
  estimateFails = false;
  feeLookupFails = false;
  launchTimeMissingRemaining = 0;
  onChainSigner: Address = ("0x" + "01".repeat(20)) as Address;
  onChainPaused = false;
  signerWei = 10n ** 16n;
  executedLaunchCount = 0;
  rejectedDuplicateCount = 0;

  readonly #balances = new Map<string, number>();
  readonly #launches = new Map<string, Launched>();
  readonly #heldCoins = new Map<string, number>();
  readonly #attemptMeta = new Map<
    string,
    { dollars: number; coins: number }
  >();

  setOwnerDollars(owner: Address, dollars: number): void {
    this.#balances.set(owner.toLowerCase(), dollars);
  }

  getOwnerDollars(owner: Address): number {
    return this.#balances.get(owner.toLowerCase()) ?? 0;
  }

  readonly read = {
    getBalance: async ({ address }: { address: Address }) => {
      await this.#beforeRpc();
      return address.toLowerCase() === this.onChainSigner.toLowerCase()
        ? this.signerWei
        : 0n;
    },
    getGasPrice: async () => {
      await this.#beforeRpc();
      return 1_000_000n;
    },
    readContract: async ({ functionName }: { functionName: string }) => {
      await this.#beforeRpc();
      if (functionName === "paused") return this.onChainPaused;
      if (functionName === "signer") return this.onChainSigner;
      throw new Error(`unexpected readContract ${functionName}`);
    },
    getContractEvents: async () => {
      await this.#beforeRpc();
      return [];
    },
  };

  async #beforeRpc(): Promise<void> {
    if (this.delayMs > 0) await pause(this.delayMs);
    if (this.rpcFails) throw new Error("HTTP request failed: timed out");
  }

  async block() {
    await this.#beforeRpc();
    return this.now;
  }

  async nextBlock() {
    await this.#beforeRpc();
    this.now++;
  }

  async time() {
    await this.#beforeRpc();
    return this.clock;
  }

  async held(token: Address, of: Address) {
    await this.#beforeRpc();
    if (token.toLowerCase() === this.net.usdm.toLowerCase()) {
      const bal = this.getOwnerDollars(of);
      return (BigInt(Math.round(bal * 100)) * E18) / 100n;
    }
    return BigInt(this.#heldCoins.get(of.toLowerCase()) ?? 0) * E18;
  }

  async ethWorth(amount: bigint) {
    await this.#beforeRpc();
    return (Number(amount) / 1e18) * 1500;
  }

  async funds(payer: Address, dollars: number) {
    await this.#beforeRpc();
    if (this.feeLookupFails) throw new Error("HTTP request failed: fee unavailable");
    const bal = this.getOwnerDollars(payer);
    const missing = Math.max(
      0,
      Math.ceil(dollars + this.feeRoomDollars - bal),
    );
    return {
      pay: missing === 0 ? { part: BigInt(Math.round(dollars * 100)) * 10n ** 16n, own: 0n } : null,
      usdm: (BigInt(Math.round(bal * 100)) * E18) / 100n,
      eth: 0n,
      has: Math.floor(bal * 100 + 1e-6) / 100,
      fee: this.feeDollars,
      missing,
      most: Math.max(0, Math.floor(bal - this.feeRoomDollars)),
    };
  }

  async estimate(dollars: number) {
    await this.#beforeRpc();
    if (this.estimateFails) throw new Error("HTTP request failed: quote failed");
    return Math.round(dollars * this.coinsPerDollar);
  }

  async launch(s: {
    community: Hex;
    attempt: Hex;
    owner: Address;
    name: string;
    symbol: string;
    signer: Address;
    dollars: number;
    starters?: Address[];
  }) {
    await this.#beforeRpc();
    const key = pairKey(s.owner, s.community);
    if (this.#launches.has(key)) throw new Error("AlreadyStarted");
    const bal = this.getOwnerDollars(s.owner);
    if (bal < s.dollars + this.feeRoomDollars) throw new Error("not_enough");
    const starter =
      s.starters?.find((x) => this.net.starters.includes(x)) ??
      TEST_STARTER_ADDR;
    const coins = Math.round(s.dollars * this.coinsPerDollar);
    const data = encodeFunctionData({
      abi: starterAbi,
      functionName: "start",
      args: [
        {
          owner: s.owner,
          community: s.community,
          attempt: s.attempt,
          name: s.name,
          symbol: s.symbol,
          signer: s.signer,
        },
      ],
    });
    this.#attemptMeta.set(s.attempt.toLowerCase(), {
      dollars: s.dollars,
      coins,
    });
    return {
      starter,
      coins,
      calls: [
        {
          to: starter,
          value: String(BigInt(Math.round(s.dollars * 100)) * 10n ** 14n),
          data,
        },
      ],
    };
  }

  /** Executes a prepared launch batch from `payer`, enforcing owner match,
   * balance debit, and single launch per (owner, community). */
  async executeLaunchCalls(
    calls: readonly Call[],
    payer: Address,
  ): Promise<Launched> {
    await this.#beforeRpc();
    let startArg:
      | {
          owner: Address;
          community: Hex;
          attempt: Hex;
          name: string;
          symbol: string;
          signer: Address;
        }
      | undefined;
    let starterAddr: Address = TEST_STARTER_ADDR;
    for (const call of calls) {
      try {
        const decoded = decodeFunctionData({
          abi: starterAbi,
          data: call.data,
        });
        if (decoded.functionName === "start") {
          startArg = (decoded.args as readonly unknown[])[0] as typeof startArg;
          starterAddr = call.to;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!startArg) throw new Error("missing_start_call");
    if (startArg.owner.toLowerCase() !== payer.toLowerCase()) {
      throw new Error("WrongWallet");
    }
    const key = pairKey(startArg.owner, startArg.community);
    if (this.#launches.has(key)) {
      this.rejectedDuplicateCount++;
      throw new Error("AlreadyStarted");
    }
    const meta = this.#attemptMeta.get(startArg.attempt.toLowerCase()) ?? {
      dollars: 50,
      coins: 50 * this.coinsPerDollar,
    };
    const bal = this.getOwnerDollars(payer);
    const totalCost = meta.dollars + this.feeDollars;
    if (bal < totalCost) throw new Error("InsufficientBalance");
    this.setOwnerDollars(payer, Math.max(0, Math.round((bal - totalCost) * 100) / 100));
    this.#heldCoins.set(TEST_REWARDS_ADDR.toLowerCase(), meta.coins);
    const launched: Launched = {
      starter: starterAddr,
      attempt: startArg.attempt,
      coin: TEST_COIN_ADDR,
      rewards: TEST_REWARDS_ADDR,
      name: startArg.name,
      symbol: startArg.symbol,
      at: this.clock,
    };
    this.#launches.set(key, launched);
    this.executedLaunchCount++;
    return launched;
  }

  async launched(owner: Address, community: Hex): Promise<Launched | null> {
    await this.#beforeRpc();
    const record = this.#launches.get(pairKey(owner, community)) ?? null;
    if (!record) return null;
    if (this.launchTimeMissingRemaining > 0) {
      this.launchTimeMissingRemaining--;
      throw new Error("launch_time_missing");
    }
    return record;
  }

  async look(
    _rewards: Address,
    of: Address,
    ids: readonly Hex[],
  ): Promise<{ there: number; was: (Paid | null)[] }> {
    await this.#beforeRpc();
    return {
      there: this.#heldCoins.get(of.toLowerCase()) ?? 0,
      was: ids.map(() => null),
    };
  }

  async dailyCeiling() {
    await this.#beforeRpc();
    return 1_000_000n * E18;
  }

  async leftToday() {
    await this.#beforeRpc();
    return 1_000_000;
  }

  asChain(): Chain {
    return this as unknown as Chain;
  }
}
