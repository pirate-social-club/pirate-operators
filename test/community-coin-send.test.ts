// Proofs for stateless OneAtATime community coin sending (SIMPLER.md rules 1 to 17):
// - Zero stored send rows or send tables in SQLite (Rule 1).
// - Rule 16 26+6 byte `what` and Rule 12 independent on-chain recomputation.
// - Every named history from THIRD.md and SIMPLER-CHECK.md (losing-fork retry
//   with intervening payment G, chain of 2 retries, two tabs with equal bills,
//   reorg after Done on unfinalized Sent, explicit none reset, two devices
//   racing -> replaced, older-block/clock/split-view/pruned-history guards).
// - Host service end-to-end (Rule 11 non-aborting delivery timeout + onChainCoins
//   offer, concurrent zero-lock-contention sends, per-member rate limits,
//   backup return with zero send state).
// - Deterministic randomized multi-history property test (80 histories across
//   2 tabs, 2 devices, lost storage, RPC lag, splits, reorgs, and 1-hour stale
//   approvals) comparing canonical on-chain transfers against member intent and
//   what each page showed.
// - Real Anvil 6343 proof with compiled OneAtATime.sol, Coin.sol, Whole.sol,
//   EIP-1898 blockHash pinning + fallback, anvil_reorg, and unclear finality.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  keccak256,
  parseEther,
  toHex,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createCoinProgramAdapter } from "../deploy/linux/community-coin-program-adapter.ts";
import { createCommunityCoinService } from "../deploy/linux/community-coin-service.ts";
import {
  fetchCommunityCoinSocket,
  listenCommunityCoin,
} from "../deploy/linux/community-coin-socket.ts";
import {
  coinDbPath,
  coinKeyPath,
  ensureCoinStorage,
  openExistingCoinStorage,
} from "../deploy/linux/community-coin-storage.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  Chain,
  wei,
  whole,
  type Call,
  type Launched,
  type MayPay,
  type Paid,
} from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";
import { networks, TEST_CHAIN_ID } from "../packages/community-coin/network.ts";
import {
  COIN_SEND_MAX_PRIOR_WHATS,
  COIN_SEND_WINDOW_SECONDS,
  CoinSendError,
  buildCoinSendCalls,
  checkCoinSend,
  coinSendLine,
  coinSendWhat,
  coinTransferCall,
  createViemCoinSendChain,
  extractCoinSendNonce,
  prepareCoinSend,
  verifyWentReceipt,
  type ChainBlockRef,
  type CoinSendChain,
  type CoinSendConfig,
  type CoinSendPriorEntry,
  type InspectWentResult,
  type OneAtATimeLook,
  type WentTransferLog,
} from "../packages/community-coin/send.ts";
import {
  ONE_AT_A_TIME_TESTNET_ADDRESS,
  oneAtATimeAbi,
} from "../packages/community-coin/send-abi.ts";
import { UPGRADE_JOURNAL } from "../services/upgrade-hold.ts";

const COMMUNITY_KEY = ("0x" + "44".repeat(32)) as Hex;
const COMMUNITY_ID = directoryInstanceId(TEST_CHAIN_ID, COMMUNITY_KEY);
const LINE = coinSendLine(COMMUNITY_ID);
const COIN_ADDR = "0x0000000000000000000000000000000000000101" as Address;
const REWARDS_ADDR = "0x0000000000000000000000000000000000000102" as Address;
const POOL_ADDR = "0x0000000000000000000000000000000000000103" as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const OWNER_ADDR = "0x0000000000000000000000000000000000000050" as Address;
const MEMBER_1 = "0x00000000000000000000000000000000000000a1" as Address;
const MEMBER_2 = "0x00000000000000000000000000000000000000a2" as Address;
const WALLET_1 = "0x00000000000000000000000000000000000000b1" as Address;
const WALLET_2 = "0x00000000000000000000000000000000000000b2" as Address;
const RECIPIENT_1 = "0x00000000000000000000000000000000000000c1" as Address;
const RECIPIENT_2 = "0x00000000000000000000000000000000000000c2" as Address;
const RECIPIENT_3 = "0x00000000000000000000000000000000000000c3" as Address;
const E18 = 10n ** 18n;
const dayAt = (d: number, offset = 120) => EPOCH + d * DAY + offset;

interface SimBlockEntry {
  txHash: Hex;
  account: Address;
  line: Hex;
  before: Hex;
  what: Hex;
  until: number;
  coinTransfers: WentTransferLog[];
  ok: boolean;
}

interface SimBlock {
  number: bigint;
  hash: Hex;
  time: number;
  entries: SimBlockEntry[];
}

/** Deterministic simulated chain supporting real OneAtATime execution, forks,
 * reorgs, finality, lagging/split-view providers, pruned old blocks, and
 * slow earned-coin deliveries. */
class PretendSendWorld {
  readonly net = { ...networks.test, starters: [STARTER_ADDR] };
  readonly chainId = TEST_CHAIN_ID;
  ceiling = 1_000_000;
  used = 0;
  dollars = 200;
  tried: Hex[] = [];
  held_ = new Map<string, number>();
  paid_ = new Map<string, Paid & { block: bigint }>();
  deliverCount = 0;
  onChainPausedFlag = false;
  rpcFails = false;
  /** Optional hook to delay a Ledger delivery in flight (Rule 11). */
  beforeDeliverDelay: ((s: Send) => Promise<void>) | null = null;

  blocks: SimBlock[] = [];
  /** Optional temporary alternate view of blocks (for simulating forks/lag). */
  viewBlocks: SimBlock[] | null = null;
  /** Optional finalized height; defaults to null (unfinalized). */
  finalizedHeight: bigint | null = null;
  /** Optional separate finalized snapshot for split-view contradiction tests. */
  finalizedOverrideBlocks: SimBlock[] | null = null;
  /** Block numbers whose logs/receipts are pruned (`{ kind: "pruned" }`). */
  prunedBlocks = new Set<bigint>();
  /** Block numbers whose logs/receipts temporarily return `{ kind: "missing" }`. */
  missingBlocks = new Set<bigint>();
  /** If true, `lookAtBlock` simulates hash mismatch returning `null`. */
  failLookHashPin = false;
  /** Optional offset added to reported block time (for Rule 9 clock drift test). */
  reportedTimeOffset = 0;

  private txSeq = 1;
  private forkSeq = 1;

  constructor(startTime = dayAt(0)) {
    this.blocks.push({
      number: 100n,
      hash: keccak256(toHex("block-100")).toLowerCase() as Hex,
      time: startTime,
      entries: [],
    });
  }

  get activeBlocks(): SimBlock[] {
    return this.viewBlocks ?? this.blocks;
  }

  get head(): SimBlock {
    return this.blocks.at(-1)!;
  }

  get clock(): number {
    return this.head.time;
  }

  mine(seconds = 1, targetBlocks: SimBlock[] = this.blocks): SimBlock {
    const prev = targetBlocks.at(-1)!;
    const next: SimBlock = {
      number: prev.number + 1n,
      hash: keccak256(
        toHex(`block-${(prev.number + 1n).toString()}-${this.forkSeq++}`),
      ).toLowerCase() as Hex,
      time: prev.time + seconds,
      entries: [],
    };
    targetBlocks.push(next);
    return next;
  }

  finalizeHead(): void {
    this.finalizedHeight = this.head.number;
  }

  /** Reverts the last `depth` unfinalized blocks and restores balances cleanly. */
  reorgBack(depth: number, newEmptyBlocks = depth): boolean {
    if (depth <= 0 || this.blocks.length <= depth) return false;
    const cutStart = this.blocks.length - depth;
    const firstCut = this.blocks[cutStart]!;
    if (this.finalizedHeight !== null && firstCut.number <= this.finalizedHeight) {
      return false;
    }
    const removed = this.blocks.splice(cutStart, depth);
    // Undo coin transfers from removed blocks so wallet balances remain exact.
    for (let i = removed.length - 1; i >= 0; i--) {
      for (const e of removed[i]!.entries) {
        if (!e.ok) continue;
        for (const tr of e.coinTransfers) {
          const coins = whole(tr.value);
          this.held_.set(tr.to, Math.max(0, (this.held_.get(tr.to) ?? 0) - coins));
          this.held_.set(tr.from, (this.held_.get(tr.from) ?? 0) + coins);
        }
      }
    }
    for (let i = 0; i < newEmptyBlocks; i++) {
      this.mine(1);
    }
    return true;
  }

  /** Executes a `[take, transfer]` batch with exact OneAtATime rules. */
  executeBatch(
    caller: Address,
    calls: readonly Call[],
    options: {
      overrideTransfers?: WentTransferLog[];
      overrideOk?: boolean;
    } = {},
  ): { txHash: Hex; block: SimBlock } {
    const callerLower = caller.toLowerCase() as Address;
    const prev = this.head;
    const blockTime = prev.time + 1;

    const lastByKey = new Map<string, Hex>();
    const atByKey = new Map<string, bigint>();
    for (const b of this.blocks) {
      for (const e of b.entries) {
        if (!e.ok) continue;
        const key = `${e.account}:${e.line}`;
        lastByKey.set(key, e.what);
        atByKey.set(`${key}:${e.what}`, b.number);
      }
    }

    let went: {
      account: Address;
      line: Hex;
      before: Hex;
      what: Hex;
      until: number;
    } | null = null;
    const coinTransfers: WentTransferLog[] = [];

    for (const call of calls) {
      const target = call.to.toLowerCase();
      if (target === ONE_AT_A_TIME_TESTNET_ADDRESS.toLowerCase()) {
        const decoded = decodeFunctionData({
          abi: oneAtATimeAbi,
          data: call.data,
        });
        assert.equal(decoded.functionName, "take");
        const [account, line, before, what, until] = decoded.args;
        const acc = account.toLowerCase() as Address;
        const ln = line.toLowerCase() as Hex;
        const bef = before.toLowerCase() as Hex;
        const w = what.toLowerCase() as Hex;
        const key = `${acc}:${ln}`;
        const curLast = lastByKey.get(key) ?? zeroHash;
        if (
          callerLower !== acc ||
          BigInt(blockTime) > until ||
          w === zeroHash ||
          atByKey.has(`${key}:${w}`) ||
          curLast !== bef
        ) {
          throw new Error("NotNow");
        }
        went = {
          account: acc,
          line: ln,
          before: bef,
          what: w,
          until: Number(until),
        };
      } else if (target === COIN_ADDR.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        assert.equal(decoded.functionName, "transfer");
        const [to, value] = decoded.args;
        const toLower = to.toLowerCase() as Address;
        const coins = whole(value);
        const cur = this.held_.get(callerLower) ?? 0;
        if (cur < coins) throw new Error("ERC20InsufficientBalance");
        this.held_.set(callerLower, cur - coins);
        this.held_.set(toLower, (this.held_.get(toLower) ?? 0) + coins);
        coinTransfers.push({ from: callerLower, to: toLower, value });
      } else {
        throw new Error(`unexpected target ${target}`);
      }
    }
    assert.ok(went, "batch must include OneAtATime.take");

    const txHash = keccak256(
      toHex(`tx-${this.txSeq++}-${went.what}`),
    ).toLowerCase() as Hex;
    const next: SimBlock = {
      number: prev.number + 1n,
      hash: keccak256(
        toHex(`block-${(prev.number + 1n).toString()}-${this.forkSeq++}`),
      ).toLowerCase() as Hex,
      time: blockTime,
      entries: [
        {
          txHash,
          account: went.account,
          line: went.line,
          before: went.before,
          what: went.what,
          until: went.until,
          coinTransfers: options.overrideTransfers ?? coinTransfers,
          ok: options.overrideOk ?? true,
        },
      ],
    };
    this.blocks.push(next);
    return { txHash, block: next };
  }

  /** Returns all canonical on-chain coin transfers from `wallet`. */
  canonicalTransfersFrom(wallet: Address): { what: Hex; to: Address; amount: number }[] {
    const w = wallet.toLowerCase();
    const out: { what: Hex; to: Address; amount: number }[] = [];
    for (const b of this.blocks) {
      for (const e of b.entries) {
        if (!e.ok || e.account !== w) continue;
        for (const tr of e.coinTransfers) {
          out.push({ what: e.what, to: tr.to, amount: whole(tr.value) });
        }
      }
    }
    return out;
  }

  toSendChain(): CoinSendChain {
    const self = this;
    const lookupIn = (
      chainBlocks: SimBlock[],
      account: Address,
      line: Hex,
      what: Hex,
      blockRef: ChainBlockRef,
    ): OneAtATimeLook | null => {
      const target = chainBlocks.find(
        (b) =>
          b.number === blockRef.number &&
          b.hash.toLowerCase() === blockRef.hash.toLowerCase(),
      );
      if (!target) return null;
      const acc = account.toLowerCase();
      const ln = line.toLowerCase();
      const w = what.toLowerCase();
      let last: Hex = zeroHash;
      let lastAt = 0n;
      let at = 0n;
      for (const b of chainBlocks) {
        if (b.number > target.number) break;
        for (const e of b.entries) {
          if (e.account === acc && e.line === ln) {
            last = e.what;
            lastAt = b.number;
            if (w !== zeroHash && e.what === w) at = b.number;
          }
        }
      }
      return {
        last,
        lastAt,
        at,
        number: target.number,
        time: target.time + self.reportedTimeOffset,
      };
    };

    return {
      chainId: self.chainId,
      async block(ref): Promise<ChainBlockRef | null> {
        if (self.rpcFails) throw new Error("HTTP request failed");
        if (ref === "finalized") {
          if (self.finalizedHeight === null) return null;
          const src = self.finalizedOverrideBlocks ?? self.activeBlocks;
          const b = src.find((x) => x.number === self.finalizedHeight);
          return b
            ? {
                number: b.number,
                hash: b.hash,
                time: b.time + self.reportedTimeOffset,
              }
            : null;
        }
        const src = self.activeBlocks;
        if (ref === "latest") {
          const b = src.at(-1)!;
          return {
            number: b.number,
            hash: b.hash,
            time: b.time + self.reportedTimeOffset,
          };
        }
        const b = src.find((x) => x.number === ref);
        return b
          ? {
              number: b.number,
              hash: b.hash,
              time: b.time + self.reportedTimeOffset,
            }
          : null;
      },
      async lookAtBlock(
        _contract: Address,
        account: Address,
        line: Hex,
        what: Hex,
        blockRef: ChainBlockRef,
      ): Promise<OneAtATimeLook | null> {
        if (self.rpcFails) throw new Error("HTTP request failed");
        if (self.failLookHashPin) return null;
        const fromActive = lookupIn(self.activeBlocks, account, line, what, blockRef);
        if (fromActive) return fromActive;
        if (self.finalizedOverrideBlocks) {
          return lookupIn(self.finalizedOverrideBlocks, account, line, what, blockRef);
        }
        return null;
      },
      async inspectWent(
        _contract: Address,
        _coin: Address,
        account: Address,
        line: Hex,
        what: Hex,
        blockNumber: bigint,
      ): Promise<InspectWentResult> {
        if (self.rpcFails) throw new Error("HTTP request failed");
        if (self.prunedBlocks.has(blockNumber)) return { kind: "pruned" };
        if (self.missingBlocks.has(blockNumber)) return { kind: "missing" };
        const findIn = (blocks: SimBlock[]) => {
          const block = blocks.find((b) => b.number === blockNumber);
          if (!block) return null;
          const entry = block.entries.find(
            (e) =>
              e.account === account.toLowerCase() &&
              e.line === line.toLowerCase() &&
              e.what === what.toLowerCase(),
          );
          if (!entry) return null;
          return { block, entry };
        };
        const hit =
          findIn(self.activeBlocks) ??
          (self.finalizedOverrideBlocks
            ? findIn(self.finalizedOverrideBlocks)
            : null);
        if (!hit) return { kind: "missing" };
        return {
          kind: "found",
          check: {
            txHash: hit.entry.txHash,
            blockNumber: hit.block.number,
            blockHash: hit.block.hash,
            blockTime: hit.block.time,
            before: hit.entry.before,
            until: hit.entry.until,
            coinTransfers: hit.entry.coinTransfers,
            ok: hit.entry.ok,
          },
        };
      },
    };
  }

  // Chain adapter surface for createCommunityCoinService tests.
  read = {
    getBalance: async () => parseEther("0.1"),
    getGasPrice: async () => 1_000_000n,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (this.rpcFails) throw new Error("HTTP request failed");
      if (functionName === "paused") return this.onChainPausedFlag;
      if (functionName === "signer") return OWNER_ADDR;
      if (functionName === "market") return POOL_ADDR;
      return 0n;
    },
    getContractEvents: async () => [],
  };
  async block() {
    if (this.rpcFails) throw new Error("HTTP request failed");
    return this.head.number;
  }
  async nextBlock() {
    this.mine(1);
  }
  async time() {
    if (this.rpcFails) throw new Error("HTTP request failed");
    return this.head.time;
  }
  async held(_: Address, of: Address) {
    if (this.rpcFails) throw new Error("HTTP request failed");
    return BigInt(this.held_.get(of.toLowerCase()) ?? 0) * E18;
  }
  async worth(_: Address, coins: number) {
    return coins * 0.001;
  }
  async ethWorth(amount: bigint) {
    return (Number(amount) / 1e18) * 2000;
  }
  async estimate(dollars: number) {
    return dollars * 1000;
  }
  async funds(_: Address, dollars: number) {
    const missing = Math.max(0, Math.ceil(dollars + 1 - this.dollars));
    return {
      pay: null,
      usdm: BigInt(Math.round(this.dollars * 100)) * (E18 / 100n),
      eth: parseEther("0.1"),
      has: this.dollars,
      fee: 0.5,
      missing,
      most: Math.max(0, Math.floor(this.dollars - 1)),
    };
  }
  async launch(s: { attempt: Hex; starters?: Address[] }) {
    this.tried.push(s.attempt);
    return { starter: s.starters?.[0] ?? STARTER_ADDR, coins: 50_000, calls: [] };
  }
  async launched(owner: Address): Promise<Launched | null> {
    if (owner.toLowerCase() !== OWNER_ADDR.toLowerCase() || !this.tried.length) {
      return null;
    }
    return {
      starter: STARTER_ADDR,
      attempt: this.tried[0]!,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: "Harbor",
      symbol: "HARBOR",
      at: EPOCH,
    };
  }
  async dailyCeiling() {
    return BigInt(this.ceiling) * E18;
  }
  async leftToday() {
    return Math.max(0, this.ceiling - this.used);
  }
  async lookRewards(
    _rewards: Address,
    of: Address,
    ids: readonly Hex[],
    block?: bigint,
  ) {
    const max = block ?? this.head.number;
    return {
      there: this.held_.get(of.toLowerCase()) ?? 0,
      was: ids.map((id) => {
        const p = this.paid_.get(id);
        return p && p.block <= max ? { to: p.to, coins: p.coins } : null;
      }),
    };
  }
  async paid(_rewards: Address, id: Hex, block?: bigint) {
    const p = this.paid_.get(id);
    return p && p.block <= (block ?? this.head.number)
      ? { to: p.to, coins: p.coins }
      : null;
  }
  async deliver(
    _server: unknown,
    _rewards: Address,
    s: Send,
    mayPay: MayPay = () => {},
  ) {
    if (this.paid_.has(s.id)) return;
    if (this.beforeDeliverDelay) await this.beforeDeliverDelay(s);
    await mayPay();
    this.deliverCount++;
    const purse = this.held_.get(REWARDS_ADDR.toLowerCase()) ?? 0;
    if (s.coins > purse || this.used + s.coins > this.ceiling) {
      throw new Error("refused");
    }
    this.held_.set(REWARDS_ADDR.toLowerCase(), purse - s.coins);
    const to = s.to.toLowerCase();
    this.held_.set(to, (this.held_.get(to) ?? 0) + s.coins);
    this.used += s.coins;
    const b = this.mine(1);
    this.paid_.set(s.id, { to: s.to, coins: s.coins, block: b.number });
  }
  async collect() {
    return false;
  }
}

function makeChainAdapter(world: PretendSendWorld): Chain {
  return new Proxy(world as unknown as Chain, {
    get(target, prop) {
      if (prop === "look") return world.lookRewards.bind(world);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function makeConfig(
  world: PretendSendWorld,
  overrides: Partial<CoinSendConfig> = {},
): CoinSendConfig {
  return {
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
    coin: COIN_ADDR,
    chain: world.toSendChain(),
    clock: () => world.clock,
    ...overrides,
  };
}

async function createServiceFixture(
  t: TestContext,
  world: PretendSendWorld,
  options: {
    existingDir?: string;
    sendDeliveryTimeoutMs?: number;
    sendPressRateLimit?: { maxRequests: number; windowSeconds: number };
    sendStatusRateLimit?: { maxRequests: number; windowSeconds: number };
  } = {},
) {
  const root =
    options.existingDir ??
    (await realpath(await mkdtemp(join(tmpdir(), "coin-send-stateless-"))));
  await chmod(root, 0o700);
  if (!options.existingDir) {
    t.after(() => rm(root, { recursive: true, force: true }));
  }
  const wizard = join(root, "wizard");
  const configDir = join(root, "config");
  const maintenanceDir = join(root, "maintenance");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700, recursive: true });
  await mkdir(configDir, { mode: 0o700, recursive: true });
  await mkdir(maintenanceDir, { mode: 0o700, recursive: true });
  await mkdir(secrets, { mode: 0o700, recursive: true });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    configurationRoot: configDir,
    maintenanceRoot: maintenanceDir,
    clock: () => world.clock,
    resolveOwner: () => OWNER_ADDR,
    getExistingStorage: () =>
      openExistingCoinStorage({
        wizardDirectory: wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    ensureStorage: () =>
      ensureCoinStorage({
        wizardDirectory: wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    openProgram: (storage, hooks) =>
      createCoinProgramAdapter(storage, {
        net: world.net,
        chain: makeChainAdapter(world),
        beforeSend: hooks.beforeSend,
        ...(hooks.shutdownSignal ? { shutdownSignal: hooks.shutdownSignal } : {}),
        sendChain: world.toSendChain(),
      }),
    ...(options.sendDeliveryTimeoutMs !== undefined
      ? { sendDeliveryTimeoutMs: options.sendDeliveryTimeoutMs }
      : {}),
    ...(options.sendPressRateLimit
      ? { sendPressRateLimit: options.sendPressRateLimit }
      : {}),
    ...(options.sendStatusRateLimit
      ? { sendStatusRateLimit: options.sendStatusRateLimit }
      : {}),
  });
  const listener = await listenCommunityCoin(readbackKey, service.dispatch);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await listener.close();
    await service.close();
  };
  t.after(close);

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetchCommunityCoinSocket(
      listener.socketPath,
      new Request(`https://coin.internal${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, any>,
    };
  };

  const launchLive = async (purseCoins = 50_000) => {
    world.held_.set(REWARDS_ADDR.toLowerCase(), purseCoins);
    await service.owner.prepareLaunch({
      wish: {
        name: "Harbor",
        symbol: "HARBOR",
        picture: "",
        dollars: 50,
        perDay: 1000,
        streak: true,
      },
    });
    const confirmed = await service.owner.confirmLaunch();
    assert.equal(confirmed.live, true);
  };

  const markPalmChecked = async (member: Address, wallet: Address) => {
    const res = await post("/v1/member/palm", {
      communityId: COMMUNITY_ID,
      member,
      wallet,
      subjectHash: keccak256(toHex(member)),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.scanned, true);
  };

  const earnDay = async (member: Address, day: number) => {
    const res = await post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member,
      activity: "study",
      source: `study:${member}:d${day}`,
      at: dayAt(day),
    });
    assert.equal(res.status, 200);
  };

  return {
    root,
    wizard,
    configDir,
    maintenanceDir,
    service,
    post,
    launchLive,
    markPalmChecked,
    earnDay,
    close,
  };
}

// ============================================================================
// 1. Rule 16 & Rule 12: 26+6 byte `what` and chain-only receipt recomputation
// ============================================================================

test("Rule 16 & Rule 12: 26+6 byte what separates equal presses and verifies independently from chain alone", () => {
  const nonceA = "0x112233445566" as Hex;
  const nonceB = "0xabcdef012345" as Hex;
  const builtA = buildCoinSendCalls({
    chainId: TEST_CHAIN_ID,
    contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
    coin: COIN_ADDR,
    account: WALLET_1,
    line: LINE,
    before: zeroHash,
    until: 1_794_000_120,
    nonce: nonceA,
    to: RECIPIENT_1,
    amount: 5,
  });
  const builtB = buildCoinSendCalls({
    chainId: TEST_CHAIN_ID,
    contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
    coin: COIN_ADDR,
    account: WALLET_1,
    line: LINE,
    before: zeroHash,
    until: 1_794_000_120,
    nonce: nonceB,
    to: RECIPIENT_1,
    amount: 5,
  });

  // Distinct nonces produce distinct `what`s whose last 6 bytes are the exact nonce.
  assert.notEqual(builtA.what, builtB.what);
  assert.equal(extractCoinSendNonce(builtA.what), nonceA);
  assert.equal(extractCoinSendNonce(builtB.what), nonceB);
  assert.equal(
    coinSendWhat({
      chainId: TEST_CHAIN_ID,
      contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
      account: WALLET_1,
      line: LINE,
      before: zeroHash,
      until: 1_794_000_120,
      nonce: nonceA,
      calls: [coinTransferCall(COIN_ADDR, RECIPIENT_1, 5)],
    }),
    builtA.what,
  );

  const txHash = ("0x" + "ee".repeat(32)) as Hex;
  const blockHash = ("0x" + "77".repeat(32)) as Hex;

  // Forgotten device verifies A from chain alone without expectedTo/expectedAmount.
  const okForgotten = verifyWentReceipt({
    chainId: TEST_CHAIN_ID,
    contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
    coin: COIN_ADDR,
    account: WALLET_1,
    line: LINE,
    what: builtA.what,
    check: {
      txHash,
      blockNumber: 101n,
      blockHash,
      blockTime: 1_794_000_050,
      before: zeroHash,
      until: 1_794_000_120,
      coinTransfers: [{ from: WALLET_1, to: RECIPIENT_1, value: wei(5) }],
      ok: true,
    },
  });
  assert.equal(okForgotten.kind, "matched");
  assert.equal(okForgotten.to, RECIPIENT_1);
  assert.equal(okForgotten.amount, 5);

  // Tampered transfer receiver, amount, 0 transfers, 2 transfers, or wrong `before` -> mismatched!
  for (const badCheck of [
    // Wrong receiver (even without expectedTo, recomputed `what` fails!)
    {
      coinTransfers: [{ from: WALLET_1, to: RECIPIENT_2, value: wei(5) }],
      before: zeroHash,
      ok: true,
    },
    // Wrong amount (recomputed `what` fails!)
    {
      coinTransfers: [{ from: WALLET_1, to: RECIPIENT_1, value: wei(6) }],
      before: zeroHash,
      ok: true,
    },
    // Zero coin transfers (decoy token)
    { coinTransfers: [], before: zeroHash, ok: true },
    // Two coin transfers
    {
      coinTransfers: [
        { from: WALLET_1, to: RECIPIENT_1, value: wei(5) },
        { from: WALLET_1, to: RECIPIENT_2, value: wei(1) },
      ],
      before: zeroHash,
      ok: true,
    },
    // Failed receipt
    {
      coinTransfers: [{ from: WALLET_1, to: RECIPIENT_1, value: wei(5) }],
      before: zeroHash,
      ok: false,
    },
  ]) {
    const res = verifyWentReceipt({
      chainId: TEST_CHAIN_ID,
      contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
      coin: COIN_ADDR,
      account: WALLET_1,
      line: LINE,
      what: builtA.what,
      check: {
        txHash,
        blockNumber: 101n,
        blockHash,
        blockTime: 1_794_000_050,
        until: 1_794_000_120,
        ...badCheck,
      },
    });
    assert.equal(res.kind, "mismatched");
  }
});

// ============================================================================
// 2. Named histories from THIRD.md and SIMPLER-CHECK.md
// ============================================================================

test("THIRD.md History 1 + SIMPLER-CHECK.md #1 (Rules 7 & 17): losing fork + intervening payment G + chain of 2 retries never double-pays", async () => {
  const world = new PretendSendWorld(dayAt(0));
  world.held_.set(WALLET_1, 1_000);
  const cfg = makeConfig(world);

  // Step 1: Device A prepares F1 (5 coins from zero) and submits; F1 lands on canonical chain.
  const prepF1 = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000001",
  });
  assert.equal(prepF1.kind, "prepared");
  world.executeBatch(WALLET_1, prepF1.calls);

  // Step 2: Device B sees F1, acknowledges it, and sends G (7 coins to RECIPIENT_2).
  const headB = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
  });
  assert.equal(headB.head?.kind, "unseen");
  assert.equal(headB.head.payment.status, "sent");
  assert.equal(headB.head.payment.what, prepF1.what);

  const prepG = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_2,
    amount: 7,
    shown: prepF1.what,
    nonce: "0x000000000002",
  });
  assert.equal(prepG.kind, "prepared");
  world.executeBatch(WALLET_1, prepG.calls);

  // Step 3: Temporary fork containing neither F1 nor G past F1.until gives A a false Not sent!
  const forkBlocks: SimBlock[] = [
    { ...world.blocks[0]!, entries: [] },
    {
      number: 103n,
      hash: keccak256(toHex("losing-fork-103")).toLowerCase() as Hex,
      time: prepF1.until + 5,
      entries: [],
    },
  ];
  world.viewBlocks = forkBlocks;
  const falseNotSent = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
    check: {
      what: prepF1.what,
      before: zeroHash,
      until: prepF1.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(falseNotSent.check?.status, "not_sent");
  assert.equal(falseNotSent.check?.finalized, false);

  // Step 4: Canonical branch wins at a higher block; A retries carrying priorWhats = [F1]!
  world.viewBlocks = null;
  world.mine(200);
  const retryA = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000003",
    priorWhats: [
      { what: prepF1.what, to: RECIPIENT_1, amount: 5, until: prepF1.until },
    ],
  });
  // Server checks F1 FIRST -> answers prior_went ("sent" for F1), NEVER preparing a second 5!
  assert.equal(retryA.kind, "prior_went");
  assert.equal(retryA.payment.status, "sent");
  assert.equal(retryA.payment.what, prepF1.what);
  assert.equal(world.held_.get(RECIPIENT_1), 5);

  // Part B (SIMPLER-CHECK.md #1 / Rule 17): Chain of TWO retries (F1 genuine Not sent ->
  // retry F2 lands -> G2 lands -> second fork gives F2 false Not sent -> retry F3 carries [F1, F2]).
  const world2 = new PretendSendWorld(dayAt(1));
  world2.held_.set(WALLET_1, 1_000);
  const cfg2 = makeConfig(world2);

  const f1 = await prepareCoinSend(cfg2, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000011",
  });
  assert.equal(f1.kind, "prepared");
  world2.mine(COIN_SEND_WINDOW_SECONDS + 5); // f1 genuinely expired without mining

  const f2 = await prepareCoinSend(cfg2, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000012",
    priorWhats: [{ what: f1.what, to: RECIPIENT_1, amount: 5, until: f1.until }],
  });
  assert.equal(f2.kind, "prepared");
  world2.executeBatch(WALLET_1, f2.calls); // f2 lands!

  const g2 = await prepareCoinSend(cfg2, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_2,
    amount: 7,
    shown: f2.what,
    nonce: "0x000000000013",
  });
  assert.equal(g2.kind, "prepared");
  world2.executeBatch(WALLET_1, g2.calls); // G2 lands after f2!

  // Retry F3 carries BOTH [f1, f2]: checking f1 alone would have missed f2 and shown G2!
  const f3 = await prepareCoinSend(cfg2, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000014",
    priorWhats: [
      { what: f1.what, to: RECIPIENT_1, amount: 5, until: f1.until },
      { what: f2.what, to: RECIPIENT_1, amount: 5, until: f2.until },
    ],
  });
  assert.equal(f3.kind, "prior_went");
  assert.equal(f3.payment.status, "sent");
  assert.equal(f3.payment.what, f2.what);

  // Rule 17: priorWhats > 10 is refused, and finalized Not sent priors are reported in finalizedNotSent.
  const eleven: CoinSendPriorEntry[] = Array.from(
    { length: COIN_SEND_MAX_PRIOR_WHATS + 1 },
    (_, i) => ({
      what: `0x${(i + 1).toString(16).padStart(64, "0")}` as Hex,
      to: RECIPIENT_1,
      amount: 1,
      until: f1.until,
    }),
  );
  await assert.rejects(
    () =>
      prepareCoinSend(cfg2, {
        member: MEMBER_1,
        wallet: WALLET_1,
        to: RECIPIENT_1,
        amount: 5,
        shown: zeroHash,
        nonce: "0x000000000015",
        priorWhats: eleven,
      }),
    (err: unknown) => err instanceof CoinSendError && err.code === "invalid_json",
  );

  // Finalize past f1.until -> checkCoinSend reports f1 in finalizedNotSent when checking only f1!
  world2.finalizeHead();
  const pruned = await checkCoinSend(cfg2, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: g2.what,
    priorWhats: [{ what: f1.what, to: RECIPIENT_1, amount: 5, until: f1.until }],
  });
  assert.deepEqual(pruned.finalizedNotSent, [f1.what]);

  // Rule 17 + Rule 12: if a prior press landed with a non-matching receipt, return checking/unclear, NEVER fall through to G!
  const world3 = new PretendSendWorld(dayAt(2));
  world3.held_.set(WALLET_1, 1_000);
  const cfg3 = makeConfig(world3);
  const badPrior = await prepareCoinSend(cfg3, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000021",
  });
  assert.equal(badPrior.kind, "prepared");
  world3.executeBatch(WALLET_1, badPrior.calls, { overrideTransfers: [] });
  const afterBad = await prepareCoinSend(cfg3, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_2,
    amount: 7,
    shown: badPrior.what,
    nonce: "0x000000000022",
  });
  assert.equal(afterBad.kind, "prepared");
  world3.executeBatch(WALLET_1, afterBad.calls);

  const retryBadUnfinal = await prepareCoinSend(cfg3, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000023",
    priorWhats: [
      { what: badPrior.what, to: RECIPIENT_1, amount: 5, until: badPrior.until },
    ],
  });
  assert.equal(retryBadUnfinal.kind, "prior_went");
  assert.equal(retryBadUnfinal.payment.status, "checking");

  world3.finalizeHead();
  const retryBadFinal = await prepareCoinSend(cfg3, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x000000000023",
    priorWhats: [
      { what: badPrior.what, to: RECIPIENT_1, amount: 5, until: badPrior.until },
    ],
  });
  assert.equal(retryBadFinal.kind, "prior_went");
  assert.equal(retryBadFinal.payment.status, "unclear");
});

test("THIRD.md History 2 & SIMPLER-CHECK.md #4 (Rules 8 & 14): two tabs or two devices racing on equal bills at the same block produce distinct whats and losing tab gets replaced", async () => {
  const world = new PretendSendWorld(dayAt(0));
  world.held_.set(WALLET_1, 1_000);
  const cfg = makeConfig(world);

  // Two tabs prepare identical 5-coin bills at the exact same block with distinct 6-byte nonces.
  const tab1 = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0xaaaaaaaa0001",
  });
  const tab2 = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0xbbbbbbbb0002",
  });
  assert.equal(tab1.kind, "prepared");
  assert.equal(tab2.kind, "prepared");
  assert.equal(tab1.until, tab2.until);
  assert.notEqual(tab1.what, tab2.what);

  // Tab 1 executes; Tab 2 reverts NotNow.
  world.executeBatch(WALLET_1, tab1.calls);
  assert.throws(() => world.executeBatch(WALLET_1, tab2.calls), /NotNow/);

  // Tab 1 sees Sent; while unfinalized and inside until, Tab 2 stays Checking!
  const check1 = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
    check: {
      what: tab1.what,
      before: zeroHash,
      until: tab1.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(check1.check?.status, "sent");

  const check2Early = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
    check: {
      what: tab2.what,
      before: zeroHash,
      until: tab2.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(check2Early.check?.status, "checking");

  // Once Tab 1's block finalizes (or after until), Tab 2 gets `replaced` showing Tab 1's payment!
  world.finalizeHead();
  const check2Final = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
    check: {
      what: tab2.what,
      before: zeroHash,
      until: tab2.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(check2Final.check?.status, "replaced");
  assert.equal(check2Final.check.replacedBy.status, "sent");
  assert.equal(check2Final.check.replacedBy.what, tab1.what);
  assert.equal(check2Final.check.replacedBy.amount, 5);
});

test("SIMPLER-CHECK.md #3 (Rules 2 & 13): reorg after Done on unfinalized Sent behind W0 catches reversal; reversal to zero answers explicit none", async () => {
  const world = new PretendSendWorld(dayAt(0));
  world.held_.set(WALLET_1, 1_000);
  const cfg = makeConfig(world);

  // Yesterday W0 finalized.
  const w0 = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_2,
    amount: 10,
    shown: zeroHash,
    nonce: "0x0000000000a0",
  });
  assert.equal(w0.kind, "prepared");
  world.executeBatch(WALLET_1, w0.calls);
  world.finalizeHead();

  // Today W1 mines unfinalized behind W0.
  world.mine(DAY);
  const w1 = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: w0.what,
    nonce: "0x0000000000a1",
  });
  assert.equal(w1.kind, "prepared");
  world.executeBatch(WALLET_1, w1.calls);

  const w1Sent = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: w0.what,
    check: {
      what: w1.what,
      before: w0.what,
      until: w1.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(w1Sent.check?.status, "sent");
  assert.equal(w1Sent.check?.finalized, false);

  // Reorg takes back W1! Re-checking W1 returns Checking before until, then Not sent after until.
  assert.equal(world.reorgBack(1, 1), true);
  const w1AfterReorg = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: w1.what,
    check: {
      what: w1.what,
      before: w0.what,
      until: w1.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(w1AfterReorg.check?.status, "checking");

  world.mine(COIN_SEND_WINDOW_SECONDS + 5);
  const w1Expired = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: w1.what,
    check: {
      what: w1.what,
      before: w0.what,
      until: w1.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(w1Expired.check?.status, "not_sent");
  assert.equal(w1Expired.lastHash, w0.what);

  // Reversal to zero (`shown != 0x0`, chain `last == 0x0`): Rule 2 explicit `none` unlocks sending!
  const zeroWorld = new PretendSendWorld(dayAt(0));
  zeroWorld.held_.set(WALLET_1, 1_000);
  const zeroCfg = makeConfig(zeroWorld);
  const headNone = await checkCoinSend(zeroCfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: w1.what,
  });
  assert.equal(headNone.head?.kind, "none");
  const prepNone = await prepareCoinSend(zeroCfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: w1.what,
    nonce: "0x0000000000a2",
  });
  assert.equal(prepNone.kind, "none");
});

test("Rules 9, 10, 15: older-block refusal, distant clock refusal, split-view finality guard, unreadable receipt, and pruned finalized fallback", async () => {
  const world = new PretendSendWorld(dayAt(0));
  world.held_.set(WALLET_1, 1_000);
  const cfg = makeConfig(world, { prunedFinalBlocks: 5n });

  // Rule 9: minBlock newer than head is refused on BOTH check and prepare!
  await assert.rejects(
    () =>
      checkCoinSend(cfg, {
        member: MEMBER_1,
        wallet: WALLET_1,
        shown: zeroHash,
        minBlock: world.head.number + 1n,
      }),
    (err: unknown) => err instanceof CoinSendError && err.code === "try_again",
  );
  await assert.rejects(
    () =>
      prepareCoinSend(cfg, {
        member: MEMBER_1,
        wallet: WALLET_1,
        to: RECIPIENT_1,
        amount: 5,
        shown: zeroHash,
        nonce: "0x0000000000b1",
        minBlock: world.head.number + 1n,
      }),
    (err: unknown) => err instanceof CoinSendError && err.code === "try_again",
  );

  // Rule 9: provider clock > 10 minutes away from server clock is refused!
  world.reportedTimeOffset = 500; // until = serverNow + 620 > 600
  await assert.rejects(
    () =>
      prepareCoinSend(cfg, {
        member: MEMBER_1,
        wallet: WALLET_1,
        to: RECIPIENT_1,
        amount: 5,
        shown: zeroHash,
        nonce: "0x0000000000b2",
      }),
    (err: unknown) => err instanceof CoinSendError && err.code === "try_again",
  );
  world.reportedTimeOffset = -800; // until = serverNow - 680 < -600
  await assert.rejects(
    () =>
      prepareCoinSend(cfg, {
        member: MEMBER_1,
        wallet: WALLET_1,
        to: RECIPIENT_1,
        amount: 5,
        shown: zeroHash,
        nonce: "0x0000000000b3",
      }),
    (err: unknown) => err instanceof CoinSendError && err.code === "try_again",
  );
  world.reportedTimeOffset = 0;

  // Prepare and mine a real payment, plus check 1-hour stale approval refuses on-chain.
  const stale = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x0000000000b4",
  });
  assert.equal(stale.kind, "prepared");
  world.mine(3600);
  assert.throws(() => world.executeBatch(WALLET_1, stale.calls), /NotNow/);

  const live = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x0000000000b5",
  });
  assert.equal(live.kind, "prepared");
  const { block: liveBlock } = world.executeBatch(WALLET_1, live.calls);

  // Rule 4: hash-pinned look failure keeps Checking (never false Not sent).
  world.failLookHashPin = true;
  const hashFail = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
    check: {
      what: live.what,
      before: zeroHash,
      until: live.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(hashFail.check?.status, "checking");
  world.failLookHashPin = false;

  // Split-view finality contradiction: head lacks `live.what` past `until`, while `fin` HAS `live.what`!
  world.mine(COIN_SEND_WINDOW_SECONDS + 5);
  world.finalizeHead();
  world.finalizedOverrideBlocks = [...world.blocks];
  world.viewBlocks = [
    { ...world.blocks[0]!, entries: [] },
    {
      number: world.head.number,
      hash: keccak256(toHex("split-head-empty")).toLowerCase() as Hex,
      time: world.head.time,
      entries: [],
    },
  ];
  const splitContradiction = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
    check: {
      what: live.what,
      before: zeroHash,
      until: live.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  // MUST recover `sent` (or `checking`), NEVER certify `not_sent`!
  assert.notEqual(splitContradiction.check?.status, "not_sent");
  world.viewBlocks = null;
  world.finalizedOverrideBlocks = null;

  // Rule 10 & Rule 15: missing receipt on a recent block stays Checking on a forgotten device;
  // pruned or ancient finalized missing block settles to `unclear` with blockNumber so nobody locks out!
  world.missingBlocks.add(liveBlock.number);
  const recentMissing = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
  });
  assert.equal(recentMissing.head?.kind, "unseen");
  assert.equal(recentMissing.head.payment.status, "checking");

  // Explicitly pruned finalized block -> `unclear` with `txHash: null` and `blockNumber`.
  world.missingBlocks.delete(liveBlock.number);
  world.prunedBlocks.add(liveBlock.number);
  const prunedUnclear = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
  });
  assert.equal(prunedUnclear.head?.kind, "unseen");
  assert.equal(prunedUnclear.head.payment.status, "unclear");
  assert.equal(prunedUnclear.head.payment.txHash, null);
  assert.equal(prunedUnclear.head.payment.blockNumber, String(liveBlock.number));

  // Ancient missing block (>= prunedFinalBlocks behind finalized) also settles to `unclear`.
  world.prunedBlocks.delete(liveBlock.number);
  world.missingBlocks.add(liveBlock.number);
  for (let i = 0; i < 6; i++) world.mine(1);
  world.finalizeHead();
  const ancientMissing = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: zeroHash,
  });
  assert.equal(ancientMissing.head?.kind, "unseen");
  assert.equal(ancientMissing.head.payment.status, "unclear");
  assert.equal(ancientMissing.head.payment.txHash, null);
});

// ============================================================================
// 3. Host service end-to-end: Rule 1 (zero send tables), Rule 11 (non-aborting
//    delivery timeout + onChainCoins), concurrent zero-lock contention,
//    rate limits, and backup return
// ============================================================================

test("Host service: zero send tables in SQLite, Rule 11 slow delivery returns 503 delivery_slow with onChainCoins without aborting delivery, concurrent sends unblocked, rate limits, and backup return", { timeout: 30_000 }, async (t) => {
  const world = new PretendSendWorld(dayAt(2));
  const host = await createServiceFixture(t, world, {
    sendDeliveryTimeoutMs: 60,
    sendPressRateLimit: { maxRequests: 20, windowSeconds: 60 },
    sendStatusRateLimit: { maxRequests: 3, windowSeconds: 60 },
  });
  await host.launchLive(50_000);

  // Member 1 earns 2 days (1000 + 1100 = 2100) and starts with 500 already in wallet.
  await host.earnDay(MEMBER_1, 0);
  await host.earnDay(MEMBER_1, 1);
  world.held_.set(WALLET_1, 500);
  world.held_.set(WALLET_2, 1_000);

  // Before palm scan: delivery-requiring send returns 409 palm_scan_needed.
  const beforePalm = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 1_500,
    shown: zeroHash,
    nonce: "0x0000000000c1",
  });
  assert.equal(beforePalm.status, 409);
  assert.equal(beforePalm.body.error, "palm_scan_needed");

  // Mark both wallets palm-checked.
  await host.markPalmChecked(MEMBER_1, WALLET_1);
  await host.markPalmChecked(MEMBER_2, WALLET_2);

  // DECISION.md (04:28 UTC) #1: /v1/member/view returns oneAtATime + pool, and
  // /v1/coin-send/press refuses coin, OneAtATime, pool, rewards, self, zero,
  // and wrong mixed-case EIP-55 checksum while accepting all-lower, all-upper,
  // and valid EIP-55 mixed-case addresses!
  const memberView = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
  });
  assert.equal(memberView.status, 200);
  assert.equal(memberView.body.coin.oneAtATime, ONE_AT_A_TIME_TESTNET_ADDRESS);
  assert.equal(memberView.body.coin.pool, POOL_ADDR);

  const sampleRecipient = "0xabcdef0123456789abcdef0123456789abcdef01" as Address;
  const validChecksum = getAddress(sampleRecipient);
  const badChecksum =
    validChecksum.slice(0, 2) +
    validChecksum.slice(2).replace(/[a-fA-F]/, (ch) =>
      ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
    );
  assert.ok(
    /[a-f]/.test(badChecksum.slice(2)) && /[A-F]/.test(badChecksum.slice(2)),
  );
  for (const forbidden of [
    COIN_ADDR,
    ONE_AT_A_TIME_TESTNET_ADDRESS,
    POOL_ADDR,
    REWARDS_ADDR,
    WALLET_1,
    MEMBER_1,
    zeroAddress,
    badChecksum,
  ]) {
    const refused = await host.post("/v1/coin-send/press", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: WALLET_1,
      to: forbidden,
      amount: 100,
      shown: zeroHash,
      nonce: "0x0000000000cf",
    });
    assert.equal(
      refused.status,
      400,
      `receiver ${forbidden} must be refused with 400`,
    );
    assert.equal(refused.body.error, "address_invalid");
  }
  // All-uppercase and valid EIP-55 mixed-case are accepted as-is!
  for (const allowedTo of [
    `0x${sampleRecipient.slice(2).toUpperCase()}`,
    validChecksum,
  ]) {
    const okCase = await host.post("/v1/coin-send/press", {
      communityId: COMMUNITY_ID,
      member: MEMBER_2,
      wallet: WALLET_2,
      to: allowedTo,
      amount: 10,
      shown: zeroHash,
      nonce: "0x0000000000ce",
    });
    assert.equal(okCase.status, 200, `receiver ${allowedTo} should succeed`);
    assert.equal(okCase.body.kind, "prepared");
    assert.equal(okCase.body.to, sampleRecipient);
  }

  // Rule 11: hold Member 1's delivery past sendDeliveryTimeoutMs (60 ms).
  let releaseDelivery = () => {};
  const deliveryGate = new Promise<void>((resolve) => {
    releaseDelivery = resolve;
  });
  world.beforeDeliverDelay = async () => {
    await deliveryGate;
  };

  const slowReq = host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 1_500,
    shown: zeroHash,
    nonce: "0x0000000000c2",
  });

  // While Member 1's delivery is slow, Member 2 (with coins already on-chain) prepares immediately!
  const concurrentM2 = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    wallet: WALLET_2,
    to: RECIPIENT_2,
    amount: 400,
    shown: zeroHash,
    nonce: "0x0000000000c3",
  });
  assert.equal(concurrentM2.status, 200);
  assert.equal(concurrentM2.body.kind, "prepared");

  // Member 1 times out cleanly with 503 delivery_slow and onChainCoins = 500!
  const slowRes = await slowReq;
  assert.equal(slowRes.status, 503);
  assert.equal(slowRes.body.error, "delivery_slow");
  assert.equal(slowRes.body.onChainCoins, 500);

  // Release in-flight delivery: it MUST complete without being aborted!
  world.beforeDeliverDelay = null;
  releaseDelivery();
  for (let i = 0; i < 40 && (world.held_.get(WALLET_1) ?? 0) < 2_600; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(world.held_.get(WALLET_1), 2_600);

  // Now Member 1 prepares 1_500 immediately using the delivered coins and executes on-chain.
  const preparedM1 = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_1,
    amount: 1_500,
    shown: zeroHash,
    nonce: "0x0000000000c4",
  });
  assert.equal(preparedM1.status, 200);
  assert.equal(preparedM1.body.kind, "prepared");
  world.executeBatch(WALLET_1, preparedM1.body.calls as Call[]);

  // Rule 1: prove coin.sqlite has ZERO member_sends / member_send_heights tables!
  const db = new DatabaseSync(coinDbPath(host.wizard, "test"), { readOnly: true });
  try {
    const tables = db
      .prepare(
        "select name from sqlite_schema where type = 'table' and name like 'member_send%'",
      )
      .all() as { name: string }[];
    assert.deepEqual(tables, []);
  } finally {
    db.close();
  }

  // Coins already on-chain remain spendable even during upgrade hold!
  await writeFile(
    join(host.configDir, UPGRADE_JOURNAL),
    JSON.stringify({ phase: "promoting" }),
  );
  const duringHold = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    to: RECIPIENT_2,
    amount: 200,
    shown: preparedM1.body.what,
    nonce: "0x0000000000c5",
  });
  assert.equal(duringHold.status, 200);
  assert.equal(duringHold.body.kind, "prepared");
  await rm(join(host.configDir, UPGRADE_JOURNAL), { force: true });

  // Per-member status rate limit: 4th call within window returns 429; Member 2 stays unaffected.
  for (let i = 0; i < 3; i++) {
    const ok = await host.post("/v1/coin-send/status", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: WALLET_1,
      shown: preparedM1.body.what,
    });
    assert.equal(ok.status, 200);
  }
  const limited = await host.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: preparedM1.body.what,
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, "coin_send_rate_limited");
  assert.ok(limited.body.retryAfterSeconds >= 1);

  const member2Status = await host.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    wallet: WALLET_2,
    shown: zeroHash,
  });
  assert.equal(member2Status.status, 200);

  // Backup return: snapshot DB, execute another send, restore old snapshot -> server
  // keeps zero send rows so status still reflects canonical chain seamlessly!
  {
    const snap = new DatabaseSync(coinDbPath(host.wizard, "test"));
    try {
      snap.exec("pragma wal_checkpoint(truncate)");
    } finally {
      snap.close();
    }
  }
  const backupDir = await realpath(await mkdtemp(join(tmpdir(), "send-backup-")));
  t.after(() => rm(backupDir, { recursive: true, force: true }));
  await copyFile(coinDbPath(host.wizard, "test"), join(backupDir, "coin.sqlite"));
  await copyFile(coinKeyPath(host.wizard, "test"), join(backupDir, "signer.hex"));

  world.executeBatch(WALLET_1, duringHold.body.calls as Call[]);

  await host.close();
  await rm(`${coinDbPath(host.wizard, "test")}-wal`, { force: true });
  await rm(`${coinDbPath(host.wizard, "test")}-shm`, { force: true });
  await copyFile(join(backupDir, "coin.sqlite"), coinDbPath(host.wizard, "test"));
  await copyFile(join(backupDir, "signer.hex"), coinKeyPath(host.wizard, "test"));
  await chmod(coinDbPath(host.wizard, "test"), 0o600);
  await chmod(coinKeyPath(host.wizard, "test"), 0o600);

  const hostAfterReturn = await createServiceFixture(t, world, {
    existingDir: host.root,
  });
  const afterReturn = await hostAfterReturn.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    shown: preparedM1.body.what,
  });
  assert.equal(afterReturn.status, 200);
  assert.equal(afterReturn.body.head.kind, "unseen");
  assert.equal(afterReturn.body.head.payment.status, "sent");
  assert.equal(afterReturn.body.head.payment.what, duringHold.body.what);
});

// ============================================================================
// 4. Regression tests for DECISION-STATELESS.md (RED on 2be67b720 before repair)
// ============================================================================

test("DECISION-STATELESS #1, #7 (SECOND 1, 3, 4; REVIEW 1, 2, 4): retry check sees F despite G, older finalized W0 never terminates W2 inside until, fin.time <= until still catches finalized F, and past until at -200/-500 is refused", async () => {
  // (a) SECOND 1 / REVIEW 1: F lands -> Device B sends G -> losing fork gives F false Not sent ->
  //     Device A prepares retry R -> canonical branch (F -> G) returns while R is still Checking ->
  //     polling R while carrying prior F MUST report F (never hide F behind replaced(G))!
  {
    const world = new PretendSendWorld(dayAt(0));
    world.held_.set(WALLET_1, 1_000);
    const cfg = makeConfig(world);

    const prepF = await prepareCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      to: RECIPIENT_1,
      amount: 5,
      shown: zeroHash,
      nonce: "0x000000000101",
    });
    assert.equal(prepF.kind, "prepared");
    world.executeBatch(WALLET_1, prepF.calls);

    const prepG = await prepareCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      to: RECIPIENT_2,
      amount: 7,
      shown: prepF.what,
      nonce: "0x000000000102",
    });
    assert.equal(prepG.kind, "prepared");
    world.executeBatch(WALLET_1, prepG.calls);

    // Non-empty losing fork hides F and G past F.until, so Device A prepares retry R on that fork.
    const forkTip: SimBlock = {
      number: world.head.number + 1n,
      hash: keccak256(toHex("non-empty-losing-fork-1")).toLowerCase() as Hex,
      time: prepF.until + 10,
      entries: [
        {
          txHash: keccak256(toHex("fork-unrelated-tx")).toLowerCase() as Hex,
          account: WALLET_2,
          line: LINE,
          before: zeroHash,
          what: keccak256(toHex("fork-unrelated-what")).toLowerCase() as Hex,
          until: prepF.until + 100,
          coinTransfers: [{ from: WALLET_2, to: RECIPIENT_3, value: wei(1) }],
          ok: true,
        },
      ],
    };
    world.viewBlocks = [world.blocks[0]!, forkTip];
    const prepR = await prepareCoinSend(
      makeConfig(world, { clock: () => forkTip.time }),
      {
        member: MEMBER_1,
        wallet: WALLET_1,
        to: RECIPIENT_1,
        amount: 5,
        shown: zeroHash,
        nonce: "0x000000000103",
        priorWhats: [
          { what: prepF.what, to: RECIPIENT_1, amount: 5, until: prepF.until },
        ],
      },
    );
    assert.equal(prepR.kind, "prepared");

    // Canonical branch (F -> G) returns while Device A is polling R!
    world.viewBlocks = null;
    world.mine(200);
    world.finalizeHead();
    const pollDuringR = await checkCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      shown: zeroHash,
      check: {
        what: prepR.what,
        before: zeroHash,
        until: prepR.until,
        to: RECIPIENT_1,
        amount: 5,
      },
      priorWhats: [
        { what: prepF.what, to: RECIPIENT_1, amount: 5, until: prepF.until },
      ],
    });
    // Server MUST surface F (not hide F behind replaced(G)!)
    const sawF =
      (pollDuringR.check?.status === "sent" && pollDuringR.check.what === prepF.what) ||
      (pollDuringR.head?.kind === "prior_went" && pollDuringR.head.payment.what === prepF.what);
    assert.equal(sawF, true, "checking R alongside prior F must surface F instead of hiding it behind G");
  }

  // (b) SECOND 3 / REVIEW 2: older finalized ancestor W0 must NOT finalize-replace W2 behind unfinalized W1 inside W2.until!
  {
    const world = new PretendSendWorld(dayAt(1));
    world.held_.set(WALLET_1, 1_000);
    const cfg = makeConfig(world);

    const w0 = await prepareCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      to: RECIPIENT_3,
      amount: 10,
      shown: zeroHash,
      nonce: "0x000000000201",
    });
    assert.equal(w0.kind, "prepared");
    world.executeBatch(WALLET_1, w0.calls);
    world.finalizeHead();

    world.mine(10);
    const w1 = await prepareCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      to: RECIPIENT_2,
      amount: 4,
      shown: w0.what,
      nonce: "0x000000000202",
    });
    assert.equal(w1.kind, "prepared");
    world.executeBatch(WALLET_1, w1.calls);

    const w2 = await prepareCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      to: RECIPIENT_1,
      amount: 5,
      shown: w1.what,
      nonce: "0x000000000203",
    });
    assert.equal(w2.kind, "prepared");

    // 1-block reorg drops W1 while W2 is still well inside W2.until!
    assert.equal(world.reorgBack(1, 1), true);
    assert.ok(world.head.time < w2.until);
    const w2Check = await checkCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      shown: w1.what,
      check: {
        what: w2.what,
        before: w1.what,
        until: w2.until,
        to: RECIPIENT_1,
        amount: 5,
      },
    });
    assert.equal(w2Check.check?.status, "checking");
    assert.equal(w2Check.check?.finalized, false);
  }

  // (c) SECOND 4 / REVIEW note 5: finalized F with fin.time <= F.until MUST be found even if latest is a losing fork past F.until!
  {
    const world = new PretendSendWorld(dayAt(2));
    world.held_.set(WALLET_1, 1_000);
    const cfg = makeConfig(world);

    const f = await prepareCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      to: RECIPIENT_1,
      amount: 5,
      shown: zeroHash,
      nonce: "0x000000000301",
    });
    assert.equal(f.kind, "prepared");
    world.executeBatch(WALLET_1, f.calls);
    world.finalizeHead();
    assert.ok(world.head.time <= f.until);

    // Split/losing latest branch past f.until without F, while finalized still has F (at fin.time <= f.until)!
    world.finalizedOverrideBlocks = [...world.blocks];
    world.viewBlocks = [
      world.blocks[0]!,
      {
        number: world.head.number + 2n,
        hash: keccak256(toHex("split-past-until")).toLowerCase() as Hex,
        time: f.until + 20,
        entries: [],
      },
    ];
    const checked = await checkCoinSend(cfg, {
      member: MEMBER_1,
      wallet: WALLET_1,
      shown: zeroHash,
      check: {
        what: f.what,
        before: zeroHash,
        until: f.until,
        to: RECIPIENT_1,
        amount: 5,
      },
    });
    assert.equal(checked.check?.status, "sent");
    assert.equal(checked.check?.finalized, true);
  }

  // (d) REVIEW 4 / DECISION-STATELESS #7: refuse until <= serverNow (test -200 and -500)!
  {
    const world = new PretendSendWorld(dayAt(3));
    world.held_.set(WALLET_1, 1_000);
    const cfg = makeConfig(world);
    for (const offset of [-200, -500]) {
      world.reportedTimeOffset = offset;
      await assert.rejects(
        () =>
          prepareCoinSend(cfg, {
            member: MEMBER_1,
            wallet: WALLET_1,
            to: RECIPIENT_1,
            amount: 5,
            shown: zeroHash,
            nonce: "0x000000000401",
          }),
        (err: unknown) => err instanceof CoinSendError && err.code === "try_again",
        `reportedTimeOffset=${offset} must be refused`,
      );
    }
    world.reportedTimeOffset = 0;
  }
});

// ============================================================================
// 5. Randomized multi-history property test (SIMPLER.md + DECISION-STATELESS.md)
//    Two tabs sharing storage on Device A, Device B paying in between,
//    non-empty losing forks, lost storage (per-intent exemption only), RPC lag,
//    splits, reorgs, and 1-hour stale approvals — checking canonical transfers
//    against member intent AND checking both finalized Sent and finalized Absent.
// ============================================================================

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimPendingApproval {
  calls: readonly Call[];
  what: Hex;
  before: Hex;
  until: number;
  to: Address;
  amount: number;
  intentId: number;
}

interface SimStoredPress {
  what: Hex;
  before: Hex;
  until: number;
  to: Address;
  amount: number;
  reported: "checking" | "sent" | "not_sent";
  intentId: number;
}

interface SimDeviceStorage {
  seen: Hex;
  maxBlock: bigint;
  presses: Map<Hex, SimStoredPress>;
}

interface SimClientTab {
  name: string;
  storage: SimDeviceStorage;
  /** Currently active intent the member is trying to get paid (null if idle). */
  activeIntent: { id: number; to: Address; amount: number } | null;
  /** Finalized `sent` payments this tab told the member about. */
  toldFinalizedSent: { what: Hex; to: Address; amount: number }[];
  /** Finalized `not_sent` or `replaced` presses this tab told the member did NOT go. */
  toldFinalizedAbsent: Hex[];
}

test("Property test (80 randomized histories): Rule-1 client with shared tab storage, Device B paying in between, non-empty forks, reorgs, and stale approvals never double-pay, never misreport finalized Sent or Absent, and never lock out", { timeout: 30_000 }, async () => {
  const rand = mulberry32(0x20261226);
  const recipients = [RECIPIENT_1, RECIPIENT_2, RECIPIENT_3];
  let nonceCounter = 1;
  const nextNonce = (): Hex =>
    `0x${(nonceCounter++).toString(16).padStart(12, "0")}` as Hex;

  for (let trial = 0; trial < 80; trial++) {
    const world = new PretendSendWorld(dayAt(trial));
    world.held_.set(WALLET_1, 100_000);
    const cfg = makeConfig(world, { prunedFinalBlocks: 40n });

    // Tab A1 and Tab A2 share ONE storage on Device A; Device B has its own storage!
    const deviceAStorage: SimDeviceStorage = {
      seen: zeroHash,
      maxBlock: 0n,
      presses: new Map(),
    };
    const deviceBStorage: SimDeviceStorage = {
      seen: zeroHash,
      maxBlock: 0n,
      presses: new Map(),
    };
    const tabs: SimClientTab[] = [
      {
        name: "tabA1",
        storage: deviceAStorage,
        activeIntent: null,
        toldFinalizedSent: [],
        toldFinalizedAbsent: [],
      },
      {
        name: "tabA2",
        storage: deviceAStorage,
        activeIntent: null,
        toldFinalizedSent: [],
        toldFinalizedAbsent: [],
      },
      {
        name: "deviceB",
        storage: deviceBStorage,
        activeIntent: null,
        toldFinalizedSent: [],
        toldFinalizedAbsent: [],
      },
    ];

    const approvals: SimPendingApproval[] = [];
    const whatToIntent = new Map<Hex, number>();
    let nextIntentId = 1;
    // Exact per-intent exemption ONLY for intents whose device storage was wiped mid-flight.
    const wipedIntents = new Set<number>();

    const makeNonEmptyFork = (): SimBlock[] => {
      const baseIdx = Math.max(
        0,
        world.blocks.findIndex(
          (b) => world.finalizedHeight !== null && b.number === world.finalizedHeight,
        ),
      );
      const prefix = world.blocks.slice(0, baseIdx + 1);
      const baseBlock = prefix.at(-1)!;
      // Pick a rival payment (possibly from approvals or a synthetic rival on a non-empty fork!).
      let baseLast: Hex = zeroHash;
      for (const b of prefix) {
        for (const e of b.entries) {
          if (e.account === WALLET_1 && e.line === LINE && e.ok) {
            baseLast = e.what;
          }
        }
      }
      const rivalNonce = nextNonce();
      const rivalUntil = baseBlock.time + COIN_SEND_WINDOW_SECONDS;
      const rivalBuilt = buildCoinSendCalls({
        chainId: TEST_CHAIN_ID,
        contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
        coin: COIN_ADDR,
        account: WALLET_1,
        line: LINE,
        before: baseLast,
        until: rivalUntil,
        nonce: rivalNonce,
        to: RECIPIENT_3,
        amount: 3,
      });
      const forkTime = Math.max(world.head.time, baseBlock.time + 5);
      const forkNumber =
        world.head.number > baseBlock.number + 1n
          ? world.head.number
          : baseBlock.number + 1n;
      const forkBlock: SimBlock = {
        number: forkNumber,
        hash: keccak256(
          toHex(`non-empty-fork-${trial}-${nonceCounter++}`),
        ).toLowerCase() as Hex,
        time: forkTime,
        entries:
          rand() < 0.7
            ? [
                {
                  txHash: keccak256(
                    toHex(`fork-tx-${trial}-${nonceCounter++}`),
                  ).toLowerCase() as Hex,
                  account: WALLET_1,
                  line: LINE,
                  before: baseLast,
                  what: rivalBuilt.what,
                  until: rivalUntil,
                  coinTransfers: [
                    { from: WALLET_1, to: RECIPIENT_3, value: wei(3) },
                  ],
                  ok: true,
                },
              ]
            : [],
      };
      return [...prefix, forkBlock];
    };

    const stepTab = async (tab: SimClientTab) => {
      const store = tab.storage;
      const prevView = world.viewBlocks;
      const prevFailPin = world.failLookHashPin;
      const rFault = rand();
      if (rFault < 0.08 && world.blocks.length > 2) {
        const cut = 1 + Math.floor(rand() * (world.blocks.length - 1));
        world.viewBlocks = world.blocks.slice(0, cut);
      } else if (rFault < 0.22) {
        world.viewBlocks = makeNonEmptyFork();
      } else if (rFault < 0.26) {
        world.failLookHashPin = true;
      }

      try {
        // 1. Rule-1 client checks its unresolved presses (keeping every press under its `what` until finalized for itself).
        const unresolved = [...store.presses.values()];
        const activePress =
          unresolved.find((p) => p.reported !== "not_sent") ?? null;
        if (activePress) {
          const priors = unresolved
            .filter((p) => p.what !== activePress.what)
            .map((p) => ({
              what: p.what,
              to: p.to,
              amount: p.amount,
              until: p.until,
            }));
          const res = await checkCoinSend(cfg, {
            member: MEMBER_1,
            wallet: WALLET_1,
            shown: store.seen,
            minBlock: store.maxBlock > 0n ? store.maxBlock : undefined,
            check: {
              what: activePress.what,
              before: activePress.before,
              until: activePress.until,
              to: activePress.to,
              amount: activePress.amount,
            },
            priorWhats: priors,
          });
          const bn = BigInt(res.blockNumber);
          if (bn < store.maxBlock) return;
          store.maxBlock = bn;
          const out = res.check!;
          if (out.status === "sent") {
            store.seen = out.what;
            if (out.finalized) {
              store.presses.delete(out.what);
              tab.toldFinalizedSent.push({
                what: out.what,
                to: out.to,
                amount: out.amount,
              });
            } else {
              store.presses.set(out.what, { ...activePress, reported: "sent" });
            }
            if (tab.activeIntent?.id === activePress.intentId) {
              tab.activeIntent = null;
            }
          } else if (out.status === "unclear") {
            store.seen = out.what;
            store.presses.delete(out.what);
            if (tab.activeIntent?.id === activePress.intentId) {
              tab.activeIntent = null;
            }
          } else if (out.status === "replaced") {
            if (out.finalized) {
              store.presses.delete(activePress.what);
              tab.toldFinalizedAbsent.push(activePress.what);
            } else {
              store.presses.set(activePress.what, {
                ...activePress,
                reported: "not_sent",
              });
            }
            if (out.replacedBy.status === "none") {
              store.seen = zeroHash;
            } else {
              store.seen = out.replacedBy.what;
              const winnerIntent = whatToIntent.get(out.replacedBy.what);
              if (
                tab.activeIntent &&
                out.replacedBy.status === "sent" &&
                (winnerIntent === tab.activeIntent.id ||
                  (out.replacedBy.to === tab.activeIntent.to &&
                    out.replacedBy.amount === tab.activeIntent.amount))
              ) {
                tab.activeIntent = null;
              }
            }
          } else if (out.status === "not_sent") {
            if (activePress.reported === "sent") {
              store.seen = activePress.before;
              tab.activeIntent = {
                id: activePress.intentId,
                to: activePress.to,
                amount: activePress.amount,
              };
            }
            if (out.finalized) {
              store.presses.delete(activePress.what);
              tab.toldFinalizedAbsent.push(activePress.what);
            } else {
              store.presses.set(activePress.what, {
                ...activePress,
                reported: "not_sent",
              });
            }
          } else if (out.status === "checking") {
            if (activePress.reported === "sent") {
              store.seen = activePress.before;
              store.presses.set(activePress.what, {
                ...activePress,
                reported: "checking",
              });
            }
          }
          return;
        }

        // 2. If idle, start a new member intent with probability 0.65.
        if (!tab.activeIntent && rand() < 0.65) {
          const to = recipients[Math.floor(rand() * recipients.length)]!;
          const amount = 1 + Math.floor(rand() * 20);
          tab.activeIntent = { id: nextIntentId++, to, amount };
        }
        if (!tab.activeIntent) return;

        const allPrior = [...store.presses.values()].map((p) => ({
          what: p.what,
          to: p.to,
          amount: p.amount,
          until: p.until,
        }));

        // Cap of 10 unresolved presses: poll to prune finalized ones before preparing!
        if (allPrior.length >= COIN_SEND_MAX_PRIOR_WHATS) {
          const st = await checkCoinSend(cfg, {
            member: MEMBER_1,
            wallet: WALLET_1,
            shown: store.seen,
            minBlock: store.maxBlock > 0n ? store.maxBlock : undefined,
            priorWhats: allPrior,
          });
          const bn = BigInt(st.blockNumber);
          if (bn < store.maxBlock) return;
          store.maxBlock = bn;
          for (const doneWhat of st.finalizedNotSent ?? []) {
            store.presses.delete(doneWhat);
            tab.toldFinalizedAbsent.push(doneWhat);
          }
          if (st.head?.kind === "prior_went" && st.head.payment.status === "sent") {
            store.seen = st.head.payment.what;
            if (st.head.payment.finalized) {
              store.presses.delete(st.head.payment.what);
              tab.toldFinalizedSent.push({
                what: st.head.payment.what,
                to: st.head.payment.to,
                amount: st.head.payment.amount,
              });
            }
            tab.activeIntent = null;
          }
          return;
        }

        // 3. Prepare send for activeIntent carrying ALL unresolved presses.
        const intent = tab.activeIntent;
        const prep = await prepareCoinSend(cfg, {
          member: MEMBER_1,
          wallet: WALLET_1,
          to: intent.to,
          amount: intent.amount,
          shown: store.seen,
          nonce: nextNonce(),
          minBlock: store.maxBlock > 0n ? store.maxBlock : undefined,
          priorWhats: allPrior,
        });
        const bn = BigInt(prep.blockNumber);
        if (bn < store.maxBlock) return;
        store.maxBlock = bn;

        if (prep.kind === "prior_went") {
          if (prep.payment.status === "sent") {
            store.seen = prep.payment.what;
            if (prep.payment.finalized) {
              store.presses.delete(prep.payment.what);
              tab.toldFinalizedSent.push({
                what: prep.payment.what,
                to: prep.payment.to,
                amount: prep.payment.amount,
              });
            } else {
              const prev = store.presses.get(prep.payment.what);
              store.presses.set(prep.payment.what, {
                what: prep.payment.what,
                before: prep.payment.before ?? prev?.before ?? store.seen,
                until: prep.payment.until ?? prev?.until ?? prep.payment.at + 120,
                to: prep.payment.to,
                amount: prep.payment.amount,
                reported: "sent",
                intentId: prev?.intentId ?? intent.id,
              });
            }
            tab.activeIntent = null;
          } else if (prep.payment.status === "unclear") {
            store.seen = prep.payment.what;
            store.presses.delete(prep.payment.what);
            tab.activeIntent = null;
          }
          return;
        }
        if (prep.kind === "none") {
          store.seen = zeroHash;
          return;
        }
        if (prep.kind === "unseen") {
          if (prep.payment.status === "sent" || prep.payment.status === "unclear") {
            store.seen = prep.payment.what;
          }
          return;
        }

        whatToIntent.set(prep.what, intent.id);
        store.presses.set(prep.what, {
          what: prep.what,
          before: prep.before,
          until: prep.until,
          to: prep.to,
          amount: prep.amount,
          reported: "checking",
          intentId: intent.id,
        });
        approvals.push({
          calls: prep.calls,
          what: prep.what,
          before: prep.before,
          until: prep.until,
          to: prep.to,
          amount: prep.amount,
          intentId: intent.id,
        });
      } catch (err) {
        if (!(err instanceof CoinSendError && err.code === "try_again")) {
          throw err;
        }
      } finally {
        world.viewBlocks = prevView;
        world.failLookHashPin = prevFailPin;
      }
    };

    for (let step = 0; step < 45; step++) {
      const action = rand();
      if (action < 0.45) {
        const tab = tabs[Math.floor(rand() * tabs.length)]!;
        await stepTab(tab);
      } else if (action < 0.70 && approvals.length > 0) {
        const idx = Math.floor(rand() * approvals.length);
        const approval = approvals.splice(idx, 1)[0]!;
        if (rand() < 0.08) world.mine(3600);
        try {
          world.executeBatch(WALLET_1, approval.calls);
        } catch (e) {
          assert.match(String(e), /NotNow/);
        }
      } else if (action < 0.78) {
        world.mine(rand() < 0.4 ? COIN_SEND_WINDOW_SECONDS + 5 : 15);
      } else if (action < 0.87) {
        // Reorg back 1 or 2 unfinalized blocks!
        world.reorgBack(1 + Math.floor(rand() * 2), 1);
      } else if (action < 0.95) {
        world.finalizeHead();
      } else {
        // Storage wipe on one device: exempt ONLY the exact intents currently open/unresolved on that device!
        const wipeA = rand() < 0.5;
        const targetStorage = wipeA ? deviceAStorage : deviceBStorage;
        for (const p of targetStorage.presses.values()) {
          wipedIntents.add(p.intentId);
        }
        for (const t of tabs) {
          if (t.storage === targetStorage && t.activeIntent) {
            wipedIntents.add(t.activeIntent.id);
            t.activeIntent = null;
          }
        }
        targetStorage.seen = zeroHash;
        targetStorage.maxBlock = 0n;
        targetStorage.presses.clear();
      }
    }

    // Stabilize chain and finalize!
    world.viewBlocks = null;
    world.failLookHashPin = false;
    world.mine(COIN_SEND_WINDOW_SECONDS + 10);
    world.finalizeHead();

    const canonical = world.canonicalTransfersFrom(WALLET_1);
    const canonicalByWhat = new Map(canonical.map((c) => [c.what, c]));

    // Invariant 1: ZERO unintended double-pay on ANY non-wiped intent!
    const countsByIntent = new Map<number, number>();
    for (const c of canonical) {
      const intentId = whatToIntent.get(c.what);
      assert.ok(intentId !== undefined);
      countsByIntent.set(intentId, (countsByIntent.get(intentId) ?? 0) + 1);
    }
    for (const [intentId, count] of countsByIntent) {
      if (wipedIntents.has(intentId)) continue;
      assert.equal(
        count,
        1,
        `trial ${trial}: non-wiped intent ${intentId} paid ${count} times on canonical chain!`,
      );
    }

    // Invariant 2: Every finalized Sent MUST exist identically on canonical chain!
    // Invariant 3: Every finalized Not sent / replaced MUST NOT exist on canonical chain!
    for (const tab of tabs) {
      for (const told of tab.toldFinalizedSent) {
        const onChain = canonicalByWhat.get(told.what);
        assert.ok(
          onChain,
          `trial ${trial} ${tab.name}: reported finalized Sent ${told.what} missing on chain!`,
        );
        assert.equal(onChain.to, told.to);
        assert.equal(onChain.amount, told.amount);
      }
      for (const absentWhat of tab.toldFinalizedAbsent) {
        assert.equal(
          canonicalByWhat.has(absentWhat),
          false,
          `trial ${trial} ${tab.name}: reported finalized Absent ${absentWhat} actually landed on canonical chain!`,
        );
      }
    }

    // Invariant 4: Zero permanent lockout on either device!
    for (const store of [deviceAStorage, deviceBStorage]) {
      for (let settle = 0; settle < 15; settle++) {
        const allPrior = [...store.presses.values()].map((p) => ({
          what: p.what,
          to: p.to,
          amount: p.amount,
          until: p.until,
        }));
        const st = await checkCoinSend(cfg, {
          member: MEMBER_1,
          wallet: WALLET_1,
          shown: store.seen,
          minBlock: store.maxBlock > 0n ? store.maxBlock : undefined,
          priorWhats: allPrior,
        });
        store.maxBlock = BigInt(st.blockNumber);
        for (const doneWhat of st.finalizedNotSent ?? []) {
          store.presses.delete(doneWhat);
        }
        if (st.head?.kind === "ready" && store.presses.size === 0) break;
        if (st.head?.kind === "none") {
          store.seen = zeroHash;
        } else if (
          st.head?.kind === "unseen" ||
          st.head?.kind === "prior_went"
        ) {
          assert.notEqual(st.head.payment.status, "checking");
          store.seen = st.head.payment.what;
          store.presses.delete(st.head.payment.what);
        }
      }
      const verifyPrep = await prepareCoinSend(cfg, {
        member: MEMBER_1,
        wallet: WALLET_1,
        to: RECIPIENT_1,
        amount: 1,
        shown: store.seen,
        nonce: nextNonce(),
        minBlock: store.maxBlock > 0n ? store.maxBlock : undefined,
        priorWhats: [...store.presses.values()].map((p) => ({
          what: p.what,
          to: p.to,
          amount: p.amount,
          until: p.until,
        })),
      });
      assert.equal(
        verifyPrep.kind,
        "prepared",
        `trial ${trial}: device permanently locked out (got ${verifyPrep.kind})`,
      );
      world.executeBatch(WALLET_1, verifyPrep.calls);
      world.finalizeHead();
      store.seen = verifyPrep.what;
      store.maxBlock = world.head.number;
    }
  }
});

// ============================================================================
// 5. Real Anvil 6343 proof with compiled OneAtATime.sol, Coin.sol, Whole.sol,
//    block-hash-pinned createViemCoinSendChain (+ fallback), and anvil_reorg
// ============================================================================

async function pickFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() =>
        resolve(typeof addr === "object" && addr ? addr.port : 0),
      );
    });
  });
}

async function startAnvil(chainId: number) {
  const port = await pickFreePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    "anvil",
    ["--port", String(port), "--chain-id", String(chainId), "--silent"],
    { stdio: "ignore" },
  );
  const rpc = async (method: string, params: unknown[] = []) => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = (await res.json()) as {
      result?: unknown;
      error?: { message: string };
    };
    if (json.error) throw new Error(json.error.message);
    return json.result;
  };
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      if (await rpc("eth_chainId")) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error("anvil_start_timeout");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    rpcUrl,
    rpc,
    async close() {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2000);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function loadArtifact(rel: string) {
  const parsed = JSON.parse(
    await readFile(new URL(`../${rel}`, import.meta.url), "utf8"),
  ) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: parsed.abi, bytecode: parsed.bytecode.object };
}

test("real Anvil 6343 with compiled OneAtATime, Coin, and Whole: EIP-1898 blockHash pinning + fallback, equal bills, another account in MOSS, anvil_reorg, and Rule 12/16 unclear finality", { timeout: 60_000 }, async (t) => {
  const anvil = await startAnvil(TEST_CHAIN_ID);
  t.after(() => anvil.close());

  const deployer = privateKeyToAccount(
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  );
  const chainDef = {
    id: TEST_CHAIN_ID,
    name: "megaeth-test-anvil",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [anvil.rpcUrl] } },
  } as const;
  const pub = createPublicClient({
    chain: chainDef,
    transport: http(anvil.rpcUrl),
  });
  const wal = createWalletClient({
    account: deployer,
    chain: chainDef,
    transport: http(anvil.rpcUrl),
  });

  const [oneArt, coinArt, wholeArt] = await Promise.all([
    loadArtifact("out/OneAtATime.sol/OneAtATime.json"),
    loadArtifact("out/Coin.sol/Coin.json"),
    loadArtifact("out/Whole.sol/Whole.json"),
  ]);

  const deploy = async (
    art: { abi: Abi; bytecode: Hex },
    args: unknown[] = [],
  ) => {
    const hash = await wal.deployContract({
      abi: art.abi,
      bytecode: art.bytecode,
      args,
    });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.ok(receipt.contractAddress);
    return receipt.contractAddress.toLowerCase() as Address;
  };

  const oneAddr = await deploy(oneArt);
  const coinAddr = await deploy(coinArt, ["Harbor", "HARBOR"]);
  const decoyAddr = await deploy(coinArt, ["Decoy", "DEC"]);
  const memberWallet = await deploy(wholeArt);
  const otherMossWallet = await deploy(wholeArt);

  for (const w of [memberWallet, otherMossWallet]) {
    await pub.waitForTransactionReceipt({
      hash: await wal.writeContract({
        address: coinAddr,
        abi: erc20Abi,
        functionName: "transfer",
        args: [w, wei(1000)],
      }),
    });
    await pub.waitForTransactionReceipt({
      hash: await wal.writeContract({
        address: decoyAddr,
        abi: erc20Abi,
        functionName: "transfer",
        args: [w, wei(1000)],
      }),
    });
  }

  const runWhole = async (walletAddr: Address, calls: readonly Call[]) => {
    const hash = await wal.writeContract({
      address: walletAddr,
      abi: wholeArt.abi,
      functionName: "run",
      args: [
        calls.map((c) => ({
          to: c.to,
          value: BigInt(c.value),
          data: c.data,
        })),
      ],
    });
    return await pub.waitForTransactionReceipt({ hash });
  };

  const rawSendChain = createViemCoinSendChain(
    pub as unknown as Chain["read"],
    TEST_CHAIN_ID,
  );
  // Confirm real Anvil finalized block read works cleanly, while allowing the
  // test to step finality explicitly during reorg & unclear checks.
  const initialFin = await rawSendChain.block("finalized");
  assert.ok(initialFin && initialFin.number >= 0n);

  let finalizedHeight: bigint | null = null;
  let anvilClock = async () => Number((await pub.getBlock()).timestamp);
  let lastClock = await anvilClock();
  const syncClock = async () => {
    lastClock = await anvilClock();
  };

  const sendChain: CoinSendChain = {
    chainId: rawSendChain.chainId,
    async block(ref) {
      if (ref === "finalized") {
        if (finalizedHeight === null) return null;
        return await rawSendChain.block(finalizedHeight);
      }
      return await rawSendChain.block(ref);
    },
    lookAtBlock: rawSendChain.lookAtBlock,
    inspectWent: rawSendChain.inspectWent,
  };

  const cfg: CoinSendConfig = {
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    contract: oneAddr,
    coin: coinAddr,
    chain: sendChain,
    clock: () => lastClock,
  };

  // 1. Another account in MOSS MUST revert on-chain and move zero coins!
  await syncClock();
  const pOther = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x010203040501",
  });
  assert.equal(pOther.kind, "prepared");
  await assert.rejects(() => runWhole(otherMossWallet, pOther.calls));
  assert.equal(
    await pub.readContract({
      address: coinAddr,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [RECIPIENT_1],
    }),
    0n,
  );

  // 2. Two equal 5-coin bills at the same block (Rule 8 & 16): distinct `what`,
  //    one goes, second reverts and settles to `replaced` showing the first!
  await syncClock();
  const bill1 = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x010203040502",
  });
  const bill2 = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    to: RECIPIENT_1,
    amount: 5,
    shown: zeroHash,
    nonce: "0x010203040503",
  });
  assert.equal(bill1.kind, "prepared");
  assert.equal(bill2.kind, "prepared");
  assert.notEqual(bill1.what, bill2.what);

  const r1 = await runWhole(memberWallet, bill1.calls);
  assert.equal(r1.status, "success");
  await assert.rejects(() => runWhole(memberWallet, bill1.calls));
  await assert.rejects(() => runWhole(memberWallet, bill2.calls));

  const bill1Check = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: zeroHash,
    check: {
      what: bill1.what,
      before: zeroHash,
      until: bill1.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(bill1Check.check?.status, "sent");
  assert.equal(bill1Check.check.txHash, r1.transactionHash.toLowerCase());

  // Forgotten device checks head from zero -> independently verifies bill1 via Rule 12 + 16!
  const forgottenHead = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: zeroHash,
  });
  assert.equal(forgottenHead.head?.kind, "unseen");
  assert.equal(forgottenHead.head.payment.status, "sent");
  assert.equal(forgottenHead.head.payment.what, bill1.what);
  assert.equal(forgottenHead.head.payment.amount, 5);

  // Also prove createViemCoinSendChain fallback when a provider rejects `{ blockHash }`!
  let rejectedCallWithHash = 0;
  let rejectedLogsWithHash = 0;
  const fallbackPub = {
    getBlock: pub.getBlock.bind(pub),
    getTransactionReceipt: pub.getTransactionReceipt.bind(pub),
    readContract: pub.readContract.bind(pub),
    request: async (args: { method: string; params?: readonly unknown[] }) => {
      if (
        args.method === "eth_call" &&
        Array.isArray(args.params) &&
        args.params[1] &&
        typeof args.params[1] === "object" &&
        "blockHash" in (args.params[1] as Record<string, unknown>)
      ) {
        rejectedCallWithHash++;
        throw new Error("blockHash parameter is not supported");
      }
      return await pub.request(args as Parameters<typeof pub.request>[0]);
    },
    getContractEvents: async (args: Record<string, unknown>) => {
      if ("blockHash" in args) {
        rejectedLogsWithHash++;
        throw new Error("blockHash parameter is not supported");
      }
      return await pub.getContractEvents(
        args as Parameters<typeof pub.getContractEvents>[0],
      );
    },
  };
  const fallbackChain = createViemCoinSendChain(
    fallbackPub as unknown as Chain["read"],
    TEST_CHAIN_ID,
  );
  const headRef = await fallbackChain.block("latest");
  assert.ok(headRef);
  const fbLook = await fallbackChain.lookAtBlock(
    oneAddr,
    memberWallet,
    LINE,
    bill1.what,
    headRef,
  );
  assert.ok(fbLook && fbLook.at === r1.blockNumber);
  const fbWent = await fallbackChain.inspectWent(
    oneAddr,
    coinAddr,
    memberWallet,
    LINE,
    bill1.what,
    r1.blockNumber,
  );
  assert.equal(fbWent.kind, "found");
  assert.equal(fbWent.check.txHash, r1.transactionHash.toLowerCase());
  assert.ok(rejectedCallWithHash >= 1);
  assert.ok(rejectedLogsWithHash >= 1);

  // Finalize bill1 -> bill2 settles to `replaced` showing bill1!
  finalizedHeight = r1.blockNumber;
  const bill2Replaced = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: zeroHash,
    check: {
      what: bill2.what,
      before: zeroHash,
      until: bill2.until,
      to: RECIPIENT_1,
      amount: 5,
    },
  });
  assert.equal(bill2Replaced.check?.status, "replaced");
  assert.equal(bill2Replaced.check.replacedBy.status, "sent");
  assert.equal(bill2Replaced.check.replacedBy.what, bill1.what);

  // 3. Real anvil_reorg takes back an unfinalized Sent block -> checking -> not_sent -> finalized!
  await syncClock();
  const pSeven = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    to: RECIPIENT_1,
    amount: 7,
    shown: bill1.what,
    nonce: "0x010203040504",
  });
  assert.equal(pSeven.kind, "prepared");
  await runWhole(memberWallet, pSeven.calls);

  const pSevenSent = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: bill1.what,
    check: {
      what: pSeven.what,
      before: bill1.what,
      until: pSeven.until,
      to: RECIPIENT_1,
      amount: 7,
    },
  });
  assert.equal(pSevenSent.check?.status, "sent");
  assert.equal(pSevenSent.check?.finalized, false);

  await anvil.rpc("anvil_reorg", [1, []]);
  const pSevenReorged = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: pSeven.what,
    check: {
      what: pSeven.what,
      before: bill1.what,
      until: pSeven.until,
      to: RECIPIENT_1,
      amount: 7,
    },
  });
  assert.equal(pSevenReorged.check?.status, "checking");

  await anvil.rpc("evm_increaseTime", [COIN_SEND_WINDOW_SECONDS + 5]);
  await anvil.rpc("evm_mine");
  finalizedHeight = await pub.getBlockNumber({ cacheTime: 0 });
  const pSevenFinalNotSent = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: pSeven.what,
    check: {
      what: pSeven.what,
      before: bill1.what,
      until: pSeven.until,
      to: RECIPIENT_1,
      amount: 7,
    },
  });
  assert.equal(pSevenFinalNotSent.check?.status, "not_sent");
  assert.equal(pSevenFinalNotSent.check?.finalized, true);
  assert.equal(pSevenFinalNotSent.lastHash, bill1.what);

  // 4. Real on-chain decoy transfer and two-transfer receipts: Checking before finality,
  //    Unclear after finality (Rule 12), and acknowledging unlocks the next send!
  finalizedHeight = null;
  await syncClock();
  const pDecoy = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    to: RECIPIENT_2,
    amount: 10,
    shown: bill1.what,
    nonce: "0x010203040505",
  });
  assert.equal(pDecoy.kind, "prepared");
  const decoyTransfer: Call = {
    to: decoyAddr,
    value: "0",
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [RECIPIENT_2, wei(10)],
    }),
  };
  await runWhole(memberWallet, [pDecoy.calls[0]!, decoyTransfer]);

  const decoyBeforeFin = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: bill1.what,
    check: {
      what: pDecoy.what,
      before: bill1.what,
      until: pDecoy.until,
      to: RECIPIENT_2,
      amount: 10,
    },
  });
  assert.equal(decoyBeforeFin.check?.status, "checking");
  assert.equal(decoyBeforeFin.check.waitingForFinality, true);

  finalizedHeight = await pub.getBlockNumber({ cacheTime: 0 });
  const decoyUnclear = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: bill1.what,
    check: {
      what: pDecoy.what,
      before: bill1.what,
      until: pDecoy.until,
      to: RECIPIENT_2,
      amount: 10,
    },
  });
  assert.equal(decoyUnclear.check?.status, "unclear");
  assert.equal(decoyUnclear.check.finalized, true);
  assert.ok(decoyUnclear.check.txHash);

  // Forgotten device also sees `unclear` (never locked in Checking!) and confirming unlocks sending!
  const forgottenUnclear = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: zeroHash,
  });
  assert.equal(forgottenUnclear.head?.kind, "unseen");
  assert.equal(forgottenUnclear.head.payment.status, "unclear");

  await syncClock();
  const afterUnclear = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    to: RECIPIENT_2,
    amount: 3,
    shown: pDecoy.what,
    nonce: "0x010203040506",
  });
  assert.equal(afterUnclear.kind, "prepared");
  await runWhole(memberWallet, afterUnclear.calls);
  const afterUnclearSent = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: memberWallet,
    shown: pDecoy.what,
    check: {
      what: afterUnclear.what,
      before: pDecoy.what,
      until: afterUnclear.until,
      to: RECIPIENT_2,
      amount: 3,
    },
  });
  assert.equal(afterUnclearSent.check?.status, "sent");

  // Two transfers of the known coin in one tx -> Checking before finality, Unclear after!
  finalizedHeight = null;
  await syncClock();
  const pTwo = await prepareCoinSend(cfg, {
    member: MEMBER_1,
    wallet: otherMossWallet,
    to: RECIPIENT_2,
    amount: 10,
    shown: zeroHash,
    nonce: "0x010203040507",
  });
  assert.equal(pTwo.kind, "prepared");
  await runWhole(otherMossWallet, [
    pTwo.calls[0]!,
    pTwo.calls[1]!,
    coinTransferCall(coinAddr, RECIPIENT_1, 1),
  ]);
  const twoBeforeFin = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: otherMossWallet,
    shown: zeroHash,
    check: {
      what: pTwo.what,
      before: zeroHash,
      until: pTwo.until,
      to: RECIPIENT_2,
      amount: 10,
    },
  });
  assert.equal(twoBeforeFin.check?.status, "checking");
  finalizedHeight = await pub.getBlockNumber({ cacheTime: 0 });
  const twoAfterFin = await checkCoinSend(cfg, {
    member: MEMBER_1,
    wallet: otherMossWallet,
    shown: zeroHash,
    check: {
      what: pTwo.what,
      before: zeroHash,
      until: pTwo.until,
      to: RECIPIENT_2,
      amount: 10,
    },
  });
  assert.equal(twoAfterFin.check?.status, "unclear");
});
