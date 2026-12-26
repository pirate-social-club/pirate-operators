// Service-side and Anvil proofs for OneAtATime community coin sending
// (LOST-ANSWER.md):
// 1. Answer lost before and after the block; calls stored before handoff.
// 2. "Cancelled" although it went (look decides, never MOSS), and true cancel
//    waiting until `until` passes before "Not sent".
// 3. Same press repeated at every moment and across two devices; competing
//    press refused with `payment_open`.
// 4. Unseen payment on-chain refuses new press with `payment_unseen` even when
//    server books know it, and when books do not know it after a return.
// 5. Five, then seven from another device, then a look at five.
// 6. Older block answer decides nothing.
// 7. Return without books recovers only on matching fingerprint and refuses
//    tampered tuples.
// 8. `take` with no transfer, another coin, wrong amount, wrong receiver,
//    wrong sender, or two transfers stays "checking".
// 9. Reorgs taking back blocks after "Sent" and after "Not sent" are corrected
//    on view and by the periodic recheck until the resting block is finalized.
// 10. Two equal payments in a row; delivery integration; ETH/USDm/Swap refused.
// 11. Real local Anvil 6343 with compiled OneAtATime.sol, Coin.sol, and
//     Whole.sol proving exact fingerprint match, another account in MOSS
//     reverting, bad-transfer batches staying "checking", and real anvil_reorg.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
  http,
  keccak256,
  parseEther,
  toHex,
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
  COIN_SEND_WINDOW_SECONDS,
  CoinSendBook,
  buildCoinSendCalls,
  coinSendLine,
  coinSendWhat,
  createViemCoinSendChain,
  type CoinSendChain,
  type FinalizedBlockInfo,
  type OneAtATimeLook,
  type WentTransferLog,
  type WentTxCheck,
} from "../packages/community-coin/send.ts";
import {
  ONE_AT_A_TIME_TESTNET_ADDRESS,
  oneAtATimeAbi,
} from "../packages/community-coin/send-abi.ts";
import { UPGRADE_JOURNAL } from "../services/upgrade-hold.ts";

const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const COIN_ADDR = "0x0000000000000000000000000000000000000101" as Address;
const REWARDS_ADDR = "0x0000000000000000000000000000000000000102" as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const OWNER_ADDR = "0x0000000000000000000000000000000000000050" as Address;
const MEMBER_1 = "0x00000000000000000000000000000000000000a1" as Address;
const WALLET_1 = "0x00000000000000000000000000000000000000b1" as Address;
const OTHER_WALLET = "0x00000000000000000000000000000000000000b2" as Address;
const RECIPIENT_1 = "0x00000000000000000000000000000000000000c1" as Address;
const RECIPIENT_2 = "0x00000000000000000000000000000000000000c2" as Address;
const DECOY_COIN = "0x0000000000000000000000000000000000000999" as Address;
const SUBJECT_1 = ("0x" + "71".repeat(32)) as Hex;
const E18 = 10n ** 18n;
const dayAt = (d: number) => EPOCH + d * DAY + 120;

interface SimBlock {
  number: bigint;
  hash: Hex;
  time: number;
  entries: {
    txHash: Hex;
    account: Address;
    line: Hex;
    before: Hex;
    what: Hex;
    until: number;
    coinTransfers: WentTransferLog[];
    ok: boolean;
  }[];
}

/** Deterministic chain double for both DailyRewards delivery and OneAtATime
 * sending, supporting lag (older blocks), reorgs, finality, and hostile batches. */
class PretendSendWorld implements CoinSendChain {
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

  blocks: SimBlock[] = [];
  finalizedHeight = 0n;
  /** Optional override simulating a lagging RPC returning a past block snapshot. */
  lagToBlock: bigint | null = null;
  lookCalls = 0;
  txSeq = 1;
  forkSeq = 1;

  constructor(startTime = dayAt(0)) {
    this.blocks.push({
      number: 100n,
      hash: this.#makeHash(100n),
      time: startTime,
      entries: [],
    });
    this.finalizedHeight = 90n;
  }

  #makeHash(num: bigint): Hex {
    return keccak256(
      toHex(`block-${num.toString()}-${this.forkSeq++}`),
    ).toLowerCase() as Hex;
  }

  get head(): SimBlock {
    return this.blocks.at(-1)!;
  }

  get now(): bigint {
    return this.head.number;
  }

  get clock(): number {
    return this.head.time;
  }

  mine(seconds = 1): SimBlock {
    const prev = this.head;
    const next: SimBlock = {
      number: prev.number + 1n,
      hash: this.#makeHash(prev.number + 1n),
      time: prev.time + seconds,
      entries: [],
    };
    this.blocks.push(next);
    return next;
  }

  finalizeUpTo(num: bigint): void {
    this.finalizedHeight = num;
  }

  /** Replaces blocks from `fromNumber` onward with empty blocks (preserving or
   * setting timestamps), simulating a chain reorg. */
  reorgDropFrom(fromNumber: bigint, nextTime?: number): SimBlock {
    const idx = this.blocks.findIndex((b) => b.number === fromNumber);
    assert.ok(idx > 0, `cannot drop block ${fromNumber}`);
    const removed = this.blocks.splice(idx);
    // Roll back coin balances for dropped transfers so balance checks stay honest.
    for (const b of removed) {
      for (const e of b.entries) {
        for (const t of e.coinTransfers) {
          const coins = whole(t.value);
          this.held_.set(t.from, (this.held_.get(t.from) ?? 0) + coins);
          this.held_.set(t.to, Math.max(0, (this.held_.get(t.to) ?? 0) - coins));
        }
      }
    }
    const prev = this.head;
    const replacement: SimBlock = {
      number: prev.number + 1n,
      hash: this.#makeHash(prev.number + 1n),
      time: nextTime ?? prev.time + 1,
      entries: [],
    };
    this.blocks.push(replacement);
    return replacement;
  }

  #stateAt(maxBlock: bigint) {
    const lastByKey = new Map<string, { what: Hex; at: bigint }>();
    const atByKey = new Map<string, bigint>();
    let tip = this.blocks[0]!;
    for (const b of this.blocks) {
      if (b.number > maxBlock) break;
      tip = b;
      for (const e of b.entries) {
        const key = `${e.account}:${e.line}`;
        lastByKey.set(key, { what: e.what, at: b.number });
        atByKey.set(`${key}:${e.what}`, b.number);
      }
    }
    return { lastByKey, atByKey, tip };
  }

  /** Executes a wallet batch atomically, enforcing OneAtATime.take and ERC-20
   * transfer rules just like Whole + OneAtATime + Coin. */
  executeBatch(
    caller: Address,
    calls: readonly Call[],
    options: { blockTime?: number; coinTransfersOverride?: WentTransferLog[]; okOverride?: boolean } = {},
  ): { txHash: Hex; block: SimBlock } {
    const callerLower = caller.toLowerCase() as Address;
    const prev = this.head;
    const blockTime = options.blockTime ?? prev.time + 1;
    const { lastByKey, atByKey } = this.#stateAt(prev.number);

    let went: {
      account: Address;
      line: Hex;
      before: Hex;
      what: Hex;
      until: number;
    } | null = null;
    const coinTransfers: WentTransferLog[] = [];
    const balanceDeltas = new Map<string, number>();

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
        const curLast = lastByKey.get(key)?.what ?? zeroHash;
        if (
          callerLower !== acc ||
          BigInt(blockTime) > until ||
          w === zeroHash ||
          atByKey.has(`${key}:${w}`) ||
          curLast !== bef
        ) {
          throw new Error("NotNow");
        }
        went = { account: acc, line: ln, before: bef, what: w, until: Number(until) };
      } else if (target === COIN_ADDR.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        assert.equal(decoded.functionName, "transfer");
        const [to, value] = decoded.args;
        const toLower = to.toLowerCase() as Address;
        const coins = whole(value);
        const cur = (this.held_.get(callerLower) ?? 0) + (balanceDeltas.get(callerLower) ?? 0);
        if (cur < coins) throw new Error("ERC20InsufficientBalance");
        balanceDeltas.set(callerLower, (balanceDeltas.get(callerLower) ?? 0) - coins);
        balanceDeltas.set(toLower, (balanceDeltas.get(toLower) ?? 0) + coins);
        coinTransfers.push({ from: callerLower, to: toLower, value });
      } else if (target === DECOY_COIN.toLowerCase()) {
        // Another token contract succeeds without touching COIN_ADDR.
      } else {
        throw new Error(`unexpected target ${target}`);
      }
    }

    assert.ok(went, "batch must call OneAtATime.take");
    for (const [addr, delta] of balanceDeltas) {
      this.held_.set(addr, (this.held_.get(addr) ?? 0) + delta);
    }
    const txHash = keccak256(
      toHex(`tx-${this.txSeq++}-${went.what}`),
    ).toLowerCase() as Hex;
    const next: SimBlock = {
      number: prev.number + 1n,
      hash: this.#makeHash(prev.number + 1n),
      time: blockTime,
      entries: [
        {
          txHash,
          account: went.account,
          line: went.line,
          before: went.before,
          what: went.what,
          until: went.until,
          coinTransfers: options.coinTransfersOverride ?? coinTransfers,
          ok: options.okOverride ?? true,
        },
      ],
    };
    this.blocks.push(next);
    return { txHash, block: next };
  }

  // --- CoinSendChain ---
  async look(
    _contract: Address,
    account: Address,
    line: Hex,
    what: Hex,
  ): Promise<OneAtATimeLook> {
    if (this.rpcFails) throw new Error("HTTP request failed");
    this.lookCalls++;
    const viewBlock = this.lagToBlock ?? this.head.number;
    const { lastByKey, atByKey, tip } = this.#stateAt(viewBlock);
    const acc = account.toLowerCase();
    const ln = line.toLowerCase();
    const w = what.toLowerCase();
    const lastEntry = lastByKey.get(`${acc}:${ln}`);
    return {
      last: lastEntry?.what ?? zeroHash,
      lastAt: lastEntry?.at ?? 0n,
      at: w === zeroHash ? 0n : (atByKey.get(`${acc}:${ln}:${w}`) ?? 0n),
      number: tip.number,
      time: tip.time,
    };
  }

  async inspectWent(
    _contract: Address,
    _coin: Address,
    account: Address,
    line: Hex,
    what: Hex,
    blockNumber: bigint,
  ): Promise<WentTxCheck | null> {
    if (this.rpcFails) throw new Error("HTTP request failed");
    const block = this.blocks.find((b) => b.number === blockNumber);
    if (!block) return null;
    const acc = account.toLowerCase();
    const ln = line.toLowerCase();
    const w = what.toLowerCase();
    const entry = block.entries.find(
      (e) => e.account === acc && e.line === ln && e.what === w,
    );
    if (!entry) return null;
    return {
      txHash: entry.txHash,
      blockNumber: block.number,
      blockHash: block.hash,
      blockTime: block.time,
      coinTransfers: entry.coinTransfers,
      ok: entry.ok,
    };
  }

  async blockHash(blockNumber: bigint): Promise<Hex | null> {
    if (this.rpcFails) throw new Error("HTTP request failed");
    return this.blocks.find((b) => b.number === blockNumber)?.hash ?? null;
  }

  async finalizedBlock(): Promise<FinalizedBlockInfo | null> {
    if (this.rpcFails) throw new Error("HTTP request failed");
    const b = [...this.blocks]
      .reverse()
      .find((x) => x.number <= this.finalizedHeight);
    if (!b) return null;
    return { number: b.number, hash: b.hash, time: b.time };
  }

  // --- Minimal Chain methods needed by Community / CoinProgramAdapter ---
  read = {
    getBalance: async () => parseEther("0.1"),
    getGasPrice: async () => 1_000_000n,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (this.rpcFails) throw new Error("HTTP request failed");
      if (functionName === "paused") return this.onChainPausedFlag;
      if (functionName === "signer") return OWNER_ADDR;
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
    return Number(amount) / 1e18 * 2000;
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
  async deliver(_server: unknown, _rewards: Address, s: Send, mayPay: MayPay = () => {}) {
    if (this.paid_.has(s.id)) return;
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

async function createServiceFixture(
  t: TestContext,
  world: PretendSendWorld,
  options: { sendRecheckIntervalMs?: number; existingDir?: string } = {},
) {
  const root =
    options.existingDir ??
    (await realpath(await mkdtemp(join(tmpdir(), "coin-send-svc-"))));
  await chmod(root, 0o700);
  if (!options.existingDir) {
    t.after(() => rm(root, { recursive: true, force: true }));
  }
  const wizard = join(root, "wizard");
  const configDir = join(root, "config");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700, recursive: true });
  await mkdir(configDir, { mode: 0o700, recursive: true });
  await mkdir(secrets, { mode: 0o700, recursive: true });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    configurationRoot: configDir,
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
        ...(hooks.shutdownSignal
          ? { shutdownSignal: hooks.shutdownSignal }
          : {}),
        sendChain: world,
      }),
    ...(options.sendRecheckIntervalMs !== undefined
      ? { sendRecheckIntervalMs: options.sendRecheckIntervalMs }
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

  return { root, wizard, configDir, service, post, close };
}

async function launchLiveCoin(
  host: Awaited<ReturnType<typeof createServiceFixture>>,
  world: PretendSendWorld,
) {
  world.held_.set(REWARDS_ADDR.toLowerCase(), 50_000);
  await host.service.owner.prepareLaunch({
    wish: {
      name: "Harbor",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  const confirmed = await host.service.owner.confirmLaunch();
  assert.equal(confirmed.live, true);
}

test("lost answer before and after the block, cancelled although it went, repeated press, and payment_open across two devices", { timeout: 30_000 }, async (t) => {
  const world = new PretendSendWorld();
  const host = await createServiceFixture(t, world, { sendRecheckIntervalMs: 0 });
  await launchLiveCoin(host, world);
  world.held_.set(WALLET_1, 500);

  // 1. Press P1: calls are stored in SQLite BEFORE handoff. Suppose the HTTP
  //    response gets lost before reaching the page.
  const first = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-1",
    to: RECIPIENT_1,
    amount: 50,
    seen: zeroHash,
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, "checking");
  assert.equal(first.body.before, zeroHash);
  assert.equal(first.body.until, world.clock + COIN_SEND_WINDOW_SECONDS);
  assert.equal(first.body.calls.length, 2);

  // Repeating the same press before any block mines prepares NOTHING new and
  // returns the exact same `before`, `what`, `until`, and stored `calls`.
  world.mine(5);
  const repeatedBefore = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-1",
    to: RECIPIENT_1,
    amount: 50,
    seen: zeroHash,
  });
  assert.equal(repeatedBefore.status, 200);
  assert.equal(repeatedBefore.body.status, "checking");
  assert.equal(repeatedBefore.body.what, first.body.what);
  assert.equal(repeatedBefore.body.before, zeroHash);
  assert.equal(repeatedBefore.body.until, first.body.until);
  assert.deepEqual(repeatedBefore.body.calls, first.body.calls);

  // Another press on the same or second device is refused with payment_open.
  const rival = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-device-2",
    to: RECIPIENT_2,
    amount: 70,
    seen: zeroHash,
  });
  assert.equal(rival.status, 409);
  assert.equal(rival.body.error, "payment_open");
  assert.equal(rival.body.open.press, "press-1");
  assert.equal(rival.body.open.what, first.body.what);

  // Reusing the same press number with a different amount or receiver is refused.
  const altered = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-1",
    to: RECIPIENT_1,
    amount: 51,
    seen: zeroHash,
  });
  assert.equal(altered.status, 409);
  assert.equal(altered.body.error, "press_mismatch");

  // 2. Suppose MOSS reported "cancelled" or lost the answer AFTER the tx went
  //    into a block. `look` is the sole judge -> "sent", calls now empty.
  const { txHash } = world.executeBatch(WALLET_1, first.body.calls as Call[]);
  const afterBlock = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-1",
    to: RECIPIENT_1,
    amount: 50,
    seen: zeroHash,
  });
  assert.equal(afterBlock.status, 200);
  assert.equal(afterBlock.body.status, "sent");
  assert.equal(afterBlock.body.txHash, txHash);
  assert.deepEqual(afterBlock.body.calls, []);
  assert.equal(world.held_.get(RECIPIENT_1), 50);

  // Re-submitting the original batch on-chain is refused by OneAtATime.
  assert.throws(
    () => world.executeBatch(WALLET_1, first.body.calls as Call[]),
    /NotNow/,
  );

  // 3. True cancel: a new press that never goes stays "checking" until `until`
  //    passes, then becomes "not_sent", after which anything may be sent.
  const second = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-2",
    to: RECIPIENT_1,
    amount: 25,
    seen: first.body.what,
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.status, "checking");
  assert.equal(second.body.before, first.body.what);

  // At exact `until` (not passed yet), still "checking" and blocks press-3.
  world.mine(second.body.until - world.clock);
  assert.equal(world.clock, second.body.until);
  const atDeadline = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-2",
    to: RECIPIENT_1,
    amount: 25,
    seen: first.body.what,
  });
  assert.equal(atDeadline.status, 200);
  assert.equal(atDeadline.body.status, "checking");
  const blockedAtDeadline = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-3",
    to: RECIPIENT_2,
    amount: 99,
    seen: first.body.what,
  });
  assert.equal(blockedAtDeadline.status, 409);
  assert.equal(blockedAtDeadline.body.error, "payment_open");

  // One second past `until`: press-2 settles into "not_sent", and press-3 is allowed.
  world.mine(1);
  const third = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-3",
    to: RECIPIENT_2,
    amount: 99,
    seen: first.body.what,
  });
  assert.equal(third.status, 200);
  assert.equal(third.body.status, "checking");
  assert.equal(third.body.before, first.body.what);
  const secondCheck = await host.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-2",
  });
  assert.equal(secondCheck.status, 200);
  assert.equal(secondCheck.body.press.status, "not_sent");
});

test("unseen payment even when books know it, five then seven then look at five, two equal payments in a row, and older look", { timeout: 30_000 }, async (t) => {
  const world = new PretendSendWorld();
  const host = await createServiceFixture(t, world, { sendRecheckIntervalMs: 0 });
  await launchLiveCoin(host, world);
  world.held_.set(WALLET_1, 500);

  // Device 1 prepares press-five (5 coins) and executes it on-chain, but loses
  // the answer so Device 1 has NOT checked press-five yet.
  const five = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-five",
    to: RECIPIENT_1,
    amount: 5,
    seen: zeroHash,
  });
  assert.equal(five.status, 200);
  const fiveMined = world.executeBatch(WALLET_1, five.body.calls as Call[]);

  // Device 2 (having seen nothing yet -> seen = 0x0) tries to send 7 coins.
  // First, rechecking unfinalized press-five settles press-five into "sent" in
  // the books; THEN the books STILL refuse Device 2 with `payment_unseen`!
  const unseenForDevice2 = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-seven",
    to: RECIPIENT_2,
    amount: 7,
    seen: zeroHash,
  });
  assert.equal(unseenForDevice2.status, 409);
  assert.equal(unseenForDevice2.body.error, "payment_unseen");
  assert.equal(unseenForDevice2.body.last, five.body.what);
  assert.equal(unseenForDevice2.body.unseen.to, RECIPIENT_1);
  assert.equal(unseenForDevice2.body.unseen.amount, 5);
  assert.equal(unseenForDevice2.body.unseen.at, fiveMined.block.time);

  // Device 2 shows that text, user presses "New send" (seen = five.what), and
  // sends 7 coins.
  const seven = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-seven",
    to: RECIPIENT_2,
    amount: 7,
    seen: five.body.what,
  });
  assert.equal(seven.status, 200);
  assert.equal(seven.body.before, five.body.what);
  world.mine(2);
  world.executeBatch(WALLET_1, seven.body.calls as Call[]);

  // Now `last` on-chain is seven.what, NOT five.what. Device 1 checks five:
  // `look` returns at = fiveMined.block.number -> five is STILL "sent"!
  const lookAtFive = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-five",
    to: RECIPIENT_1,
    amount: 5,
    seen: zeroHash,
  });
  assert.equal(lookAtFive.status, 200);
  assert.equal(lookAtFive.body.status, "sent");
  assert.equal(lookAtFive.body.txHash, fiveMined.txHash);

  // Check seven so it settles as "sent" at the newer head block.
  const lookAtSeven = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-seven",
    to: RECIPIENT_2,
    amount: 7,
    seen: five.body.what,
  });
  assert.equal(lookAtSeven.status, 200);
  assert.equal(lookAtSeven.body.status, "sent");

  // Older look: a lagging RPC answers from block 100 (before seven went!).
  // Nothing changes: seven stays "sent".
  world.lagToBlock = 100n;
  const laggedSeven = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-seven",
    to: RECIPIENT_2,
    amount: 7,
    seen: five.body.what,
  });
  assert.equal(laggedSeven.status, 200);
  assert.equal(laggedSeven.body.status, "sent");
  assert.equal(laggedSeven.body.txHash, lookAtSeven.body.txHash);
  world.lagToBlock = null;

  // Two equal payments in a row: send 7 to RECIPIENT_2 a SECOND time after
  // acknowledging seven.what!
  const sevenAgainUnseen = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-seven-2",
    to: RECIPIENT_2,
    amount: 7,
    seen: five.body.what,
  });
  assert.equal(sevenAgainUnseen.status, 409);
  assert.equal(sevenAgainUnseen.body.error, "payment_unseen");
  assert.equal(sevenAgainUnseen.body.last, seven.body.what);

  const sevenAgain = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-seven-2",
    to: RECIPIENT_2,
    amount: 7,
    seen: seven.body.what,
  });
  assert.equal(sevenAgain.status, 200);
  assert.equal(sevenAgain.body.before, seven.body.what);
  assert.notEqual(sevenAgain.body.what, seven.body.what);
  world.executeBatch(WALLET_1, sevenAgain.body.calls as Call[]);
  const sevenAgainDone = await host.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-seven-2",
  });
  assert.equal(sevenAgainDone.status, 200);
  assert.equal(sevenAgainDone.body.press.status, "sent");
  assert.equal(world.held_.get(RECIPIENT_2), 14);
});

test("return without books recovers on matching fingerprint, rejects tampering, and catches unseen sends from chain alone", { timeout: 30_000 }, async (t) => {
  const world = new PretendSendWorld();
  const host1 = await createServiceFixture(t, world, { sendRecheckIntervalMs: 0 });
  await launchLiveCoin(host1, world);
  world.held_.set(WALLET_1, 500);

  // Checkpoint WAL so the backup copy contains the live coin before any member_sends row.
  {
    const snapDb = new DatabaseSync(coinDbPath(host1.wizard, "test"));
    try {
      snapDb.exec("pragma wal_checkpoint(truncate)");
    } finally {
      snapDb.close();
    }
  }

  // Snapshot coin.sqlite and signer.hex BEFORE any member_sends row exists.
  const backupDir = await realpath(
    await mkdtemp(join(tmpdir(), "coin-send-backup-")),
  );
  t.after(() => rm(backupDir, { recursive: true, force: true }));
  const backupDb = join(backupDir, "coin.sqlite");
  const backupKey = join(backupDir, "signer.hex");
  await copyFile(coinDbPath(host1.wizard, "test"), backupDb);
  await copyFile(coinKeyPath(host1.wizard, "test"), backupKey);

  // Now prepare press-1 and land it on-chain.
  const prepared = await host1.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-before-return",
    to: RECIPIENT_1,
    amount: 40,
    seen: zeroHash,
  });
  assert.equal(prepared.status, 200);
  const mined = world.executeBatch(WALLET_1, prepared.body.calls as Call[]);
  await host1.close();

  // Restore old backup (books have NO row for press-before-return).
  await rm(`${coinDbPath(host1.wizard, "test")}-wal`, { force: true });
  await rm(`${coinDbPath(host1.wizard, "test")}-shm`, { force: true });
  await copyFile(backupDb, coinDbPath(host1.wizard, "test"));
  await copyFile(backupKey, coinKeyPath(host1.wizard, "test"));
  await chmod(coinDbPath(host1.wizard, "test"), 0o600);
  await chmod(coinKeyPath(host1.wizard, "test"), 0o600);

  const host2 = await createServiceFixture(t, world, {
    sendRecheckIntervalMs: 0,
    existingDir: host1.root,
  });

  // Tampered recovery tuple (wrong amount) is refused with send_fingerprint_mismatch.
  const tampered = await host2.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-before-return",
    to: RECIPIENT_1,
    amount: 41,
    seen: zeroHash,
    recovery: {
      what: prepared.body.what,
      before: prepared.body.before,
      until: prepared.body.until,
    },
  });
  assert.equal(tampered.status, 400);
  assert.equal(tampered.body.error, "send_fingerprint_mismatch");

  // New device without books tries a fresh press with seen = 0x0 -> chain alone
  // tells `payment_unseen` with receiver, amount, and time!
  const unseenNoBooks = await host2.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-new-after-return",
    to: RECIPIENT_2,
    amount: 10,
    seen: zeroHash,
  });
  assert.equal(unseenNoBooks.status, 409);
  assert.equal(unseenNoBooks.body.error, "payment_unseen");
  assert.equal(unseenNoBooks.body.last, prepared.body.what);
  assert.equal(unseenNoBooks.body.unseen.to, RECIPIENT_1);
  assert.equal(unseenNoBooks.body.unseen.amount, 40);
  assert.equal(unseenNoBooks.body.unseen.at, mined.block.time);

  // Original page sends its kept tuple -> fingerprint matches, row restores,
  // and Step 4 confirms "sent"!
  const recovered = await host2.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-before-return",
    to: RECIPIENT_1,
    amount: 40,
    seen: zeroHash,
    recovery: {
      what: prepared.body.what,
      before: prepared.body.before,
      until: prepared.body.until,
    },
  });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.status, "sent");
  assert.equal(recovered.body.txHash, mined.txHash);
});

test("take with no transfer, another coin, wrong amount, wrong receiver, wrong sender, or two transfers stays checking", { timeout: 30_000 }, async (t) => {
  const cases: { name: string; transfers: WentTransferLog[] }[] = [
    { name: "no transfer", transfers: [] },
    {
      name: "wrong amount",
      transfers: [{ from: WALLET_1, to: RECIPIENT_1, value: wei(49) }],
    },
    {
      name: "wrong receiver",
      transfers: [{ from: WALLET_1, to: RECIPIENT_2, value: wei(50) }],
    },
    {
      name: "wrong sender",
      transfers: [{ from: OTHER_WALLET, to: RECIPIENT_1, value: wei(50) }],
    },
    {
      name: "two transfers of the known coin",
      transfers: [
        { from: WALLET_1, to: RECIPIENT_1, value: wei(50) },
        { from: WALLET_1, to: RECIPIENT_2, value: wei(1) },
      ],
    },
    {
      name: "two half transfers totaling amount",
      transfers: [
        { from: WALLET_1, to: RECIPIENT_1, value: wei(25) },
        { from: WALLET_1, to: RECIPIENT_1, value: wei(25) },
      ],
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async (st) => {
      const world = new PretendSendWorld();
      const host = await createServiceFixture(st, world, {
        sendRecheckIntervalMs: 0,
      });
      await launchLiveCoin(host, world);
      world.held_.set(WALLET_1, 500);

      const p = await host.post("/v1/coin-send/press", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: WALLET_1,
        press: "press-bad",
        to: RECIPIENT_1,
        amount: 50,
        seen: zeroHash,
      });
      assert.equal(p.status, 200);
      // Execute `take` alone (or with mismatched transfer logs).
      world.executeBatch(WALLET_1, [p.body.calls[0] as Call], {
        coinTransfersOverride: tc.transfers,
      });

      const checked = await host.post("/v1/coin-send/status", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: WALLET_1,
        press: "press-bad",
      });
      assert.equal(checked.status, 200);
      assert.equal(checked.body.press.status, "checking");
      assert.equal(checked.body.press.finalized, false);

      // Even past `until`, `what` has a block so it stays "checking" (never "not_sent").
      world.mine(COIN_SEND_WINDOW_SECONDS + 10);
      const later = await host.post("/v1/coin-send/status", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: WALLET_1,
        press: "press-bad",
      });
      assert.equal(later.status, 200);
      assert.equal(later.body.press.status, "checking");
    });
  }
});

test("reorg after Sent and after Not sent is corrected on view and by periodic recheck until finalized", { timeout: 30_000 }, async (t) => {
  const world = new PretendSendWorld();
  const host = await createServiceFixture(t, world, {
    sendRecheckIntervalMs: 40,
  });
  await launchLiveCoin(host, world);
  world.held_.set(WALLET_1, 500);

  // --- Case A: Block taken back after "Sent", corrected on /v1/member/view ---
  const p1 = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-reorg-sent",
    to: RECIPIENT_1,
    amount: 20,
    seen: zeroHash,
  });
  const mined1 = world.executeBatch(WALLET_1, p1.body.calls as Call[]);
  const sent1 = await host.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-reorg-sent",
  });
  assert.equal(sent1.body.press.status, "sent");
  assert.equal(sent1.body.press.finalized, false);

  // Reorg drops mined1 while `until` has not passed -> /v1/member/view rechecks
  // and flips press-reorg-sent back from "sent" to "checking"!
  world.reorgDropFrom(mined1.block.number, mined1.block.time);
  const viewAfterReorg = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
  });
  assert.equal(viewAfterReorg.status, 200);
  // Competing press is blocked again because press-reorg-sent is back to "checking".
  const blocked = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-blocked",
    to: RECIPIENT_2,
    amount: 10,
    seen: zeroHash,
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, "payment_open");
  assert.equal(blocked.body.open.changedFrom, "sent");

  // --- Case B: Block taken back after "Not sent", corrected by periodic timer ---
  // Advance past `until` so press-reorg-sent settles to "not_sent" (unfinalized).
  const expiryBlock = world.mine(p1.body.until - world.clock + 1);
  const notSent1 = await host.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-reorg-sent",
  });
  assert.equal(notSent1.body.press.status, "not_sent");
  assert.equal(notSent1.body.press.finalized, false);

  // Reorg replaces the expiry block with a block AT `until` that includes p1!
  world.reorgDropFrom(expiryBlock.number, p1.body.until - 1);
  const revived = world.executeBatch(WALLET_1, p1.body.calls as Call[], {
    blockTime: p1.body.until,
  });

  // Wait for the periodic background recheck timer to run and correct the row
  // directly in SQLite (WITHOUT calling status or press!).
  const readRowFromDb = () => {
    const db = new DatabaseSync(coinDbPath(host.wizard, "test"), {
      readOnly: true,
    });
    try {
      return db
        .prepare(
          "select status, finalized, changed_from, tx_hash from member_sends where press = ?",
        )
        .get("press-reorg-sent") as
        | {
            status: string;
            finalized: number;
            changed_from: string | null;
            tx_hash: string | null;
          }
        | undefined;
    } finally {
      db.close();
    }
  };

  let correctedByTimer = false;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const row = readRowFromDb();
    if (row?.status === "sent") {
      assert.equal(row.changed_from, "not_sent");
      assert.equal(row.tx_hash, revived.txHash);
      assert.equal(row.finalized, 0);
      correctedByTimer = true;
      break;
    }
  }
  assert.equal(
    correctedByTimer,
    true,
    "periodic recheck must flip reorged Not sent to Sent on its own",
  );

  // Finalize the block and verify periodic recheck marks it finalized on its
  // own (still without calling status or press!) and then stops querying RPC.
  world.finalizeUpTo(revived.block.number);
  let finalizedByTimer = false;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 25));
    if (readRowFromDb()?.finalized === 1) {
      finalizedByTimer = true;
      break;
    }
  }
  assert.equal(
    finalizedByTimer,
    true,
    "periodic recheck must mark row finalized once its block is finalized",
  );
  const looksAfterFinal = world.lookCalls;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(
    world.lookCalls,
    looksAfterFinal,
    "periodic recheck must stop querying RPC once every row is finalized",
  );
});

test("delivery integration, pause/upgrade independence for wallet coins, and coin-only validation", { timeout: 30_000 }, async (t) => {
  const world = new PretendSendWorld();
  const host = await createServiceFixture(t, world, { sendRecheckIntervalMs: 0 });

  // Before any coin exists: 409 coin_not_live without creating coin files.
  const beforeLive = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-no-coin",
    to: RECIPIENT_1,
    amount: 10,
    seen: zeroHash,
  });
  assert.equal(beforeLive.status, 409);
  assert.equal(beforeLive.body.error, "coin_not_live");

  await launchLiveCoin(host, world);

  // Rejects ETH/USDm/Swap or extra token fields.
  const withToken = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-eth",
    token: "eth",
    to: RECIPIENT_1,
    amount: 10,
    seen: zeroHash,
  });
  assert.equal(withToken.status, 400);

  // Earn 1000 coins on the server (0 on-chain). Needs palm scan first.
  const earned = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "study:send-1",
    at: dayAt(0),
  });
  assert.equal(earned.status, 200);
  const needsPalm = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-need-palm",
    to: RECIPIENT_1,
    amount: 100,
    seen: zeroHash,
  });
  assert.equal(needsPalm.status, 409);
  assert.equal(needsPalm.body.error, "palm_scan_needed");

  // Scan palm -> press delivers coins on-chain first, then sets `until` from
  // the post-delivery block time and stores calls!
  const palm = await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    subjectHash: SUBJECT_1,
  });
  assert.equal(palm.status, 200);
  const blockBeforeDelivery = world.now;
  const afterPalm = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-delivered",
    to: RECIPIENT_1,
    amount: 100,
    seen: zeroHash,
  });
  assert.equal(afterPalm.status, 200);
  assert.equal(world.deliverCount, 1);
  assert.ok(world.now > blockBeforeDelivery);
  assert.equal(afterPalm.body.until, world.clock + COIN_SEND_WINDOW_SECONDS);
  world.executeBatch(WALLET_1, afterPalm.body.calls as Call[]);
  const settled = await host.post("/v1/coin-send/status", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-delivered",
  });
  assert.equal(settled.body.press.status, "sent");

  // Now wallet holds 900 coins on-chain: sending works even while delivery is
  // paused AND an upgrade hold is active, with zero deliveries!
  await host.service.owner.setDeliveryPaused({ paused: true });
  await writeFile(
    join(host.configDir, UPGRADE_JOURNAL),
    JSON.stringify({ phase: "promoting" }),
  );
  const whileHeld = await host.post("/v1/coin-send/press", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: WALLET_1,
    press: "press-while-held",
    to: RECIPIENT_2,
    amount: 200,
    seen: afterPalm.body.what,
  });
  assert.equal(whileHeld.status, 200);
  assert.equal(world.deliverCount, 1);
});

// --- Real Anvil 6343 proof with compiled OneAtATime.sol, Coin.sol, Whole.sol ---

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

test("real Anvil 6343 with compiled OneAtATime, Coin, and Whole: exact batch, another account in MOSS, bad transfers, five then seven, equal payments, and real anvil_reorg", { timeout: 60_000 }, async (t) => {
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

  // Fund both Whole wallets with coin and decoy token.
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
  // Confirm real Anvil finalizedBlock() works cleanly, while holding finality
  // behind head during the reorg test (Anvil otherwise finalizes immediately).
  const initialFin = await rawSendChain.finalizedBlock();
  assert.ok(initialFin && initialFin.number >= 0n);

  let finalizedHeight: bigint | null = null;
  const sendChain: CoinSendChain = {
    chainId: rawSendChain.chainId,
    look: rawSendChain.look,
    inspectWent: rawSendChain.inspectWent,
    blockHash: rawSendChain.blockHash,
    async finalizedBlock() {
      if (finalizedHeight === null) return null;
      const b = await pub.getBlock({ blockNumber: finalizedHeight });
      if (b.number === null || !b.hash) return null;
      return {
        number: b.number,
        hash: b.hash.toLowerCase() as Hex,
        time: Number(b.timestamp),
      };
    },
  };
  const book = new CoinSendBook(":memory:", {
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    contract: oneAddr,
    coin: coinAddr,
    chain: sendChain,
  });
  t.after(() => book.close());

  // 1. Another account in MOSS: approving memberWallet's calls from otherMossWallet
  //    MUST revert on-chain and move zero coins!
  const pOther = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-other-account",
    to: RECIPIENT_1,
    amount: 5,
    seen: zeroHash,
  });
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
  // Advance past `until` -> settles to "not_sent".
  await anvil.rpc("evm_increaseTime", [COIN_SEND_WINDOW_SECONDS + 5]);
  await anvil.rpc("evm_mine");
  const pOtherSettled = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-other-account",
    to: RECIPIENT_1,
    amount: 5,
    seen: zeroHash,
  });
  assert.equal(pOtherSettled.status, "not_sent");

  // 2. Real atomic batch: five, then seven, then look at five + two equal payments.
  const pFive = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-five",
    to: RECIPIENT_1,
    amount: 5,
    seen: zeroHash,
  });
  const rFive = await runWhole(memberWallet, pFive.calls);
  assert.equal(rFive.status, "success");
  // Same batch replayed reverts on-chain.
  await assert.rejects(() => runWhole(memberWallet, pFive.calls));

  const pFiveCheck = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-five",
    to: RECIPIENT_1,
    amount: 5,
    seen: zeroHash,
  });
  assert.equal(pFiveCheck.status, "sent");
  assert.equal(pFiveCheck.txHash, rFive.transactionHash.toLowerCase());

  // Seven with seen = pFive.what.
  const pSeven = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-seven",
    to: RECIPIENT_1,
    amount: 7,
    seen: pFive.what,
  });
  await runWhole(memberWallet, pSeven.calls);
  const pSevenCheck = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-seven",
    to: RECIPIENT_1,
    amount: 7,
    seen: pFive.what,
  });
  assert.equal(pSevenCheck.status, "sent");

  // Look at five again after seven landed -> still "sent"!
  const pFiveAfterSeven = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-five",
    to: RECIPIENT_1,
    amount: 5,
    seen: zeroHash,
  });
  assert.equal(pFiveAfterSeven.status, "sent");

  // Second equal 7-coin payment in a row after acknowledging pSeven.what.
  const pSeven2 = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-seven-2",
    to: RECIPIENT_1,
    amount: 7,
    seen: pSeven.what,
  });
  await runWhole(memberWallet, pSeven2.calls);
  const pSeven2Check = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-seven-2",
    to: RECIPIENT_1,
    amount: 7,
    seen: pSeven.what,
  });
  assert.equal(pSeven2Check.status, "sent");
  assert.equal(
    await pub.readContract({
      address: coinAddr,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [RECIPIENT_1],
    }),
    wei(19),
  );

  // 3. Real anvil_reorg takes back the latest "sent" block -> status reverts
  //    from "sent" to "checking" (changedFrom = "sent"), then "not_sent" after until.
  await anvil.rpc("anvil_reorg", [1, []]);
  const afterReorg = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-seven-2",
    to: RECIPIENT_1,
    amount: 7,
    seen: pSeven.what,
  });
  assert.equal(afterReorg.status, "checking");
  assert.equal(afterReorg.changedFrom, "sent");

  await anvil.rpc("evm_increaseTime", [COIN_SEND_WINDOW_SECONDS + 5]);
  await anvil.rpc("evm_mine");
  const expiredAfterReorg = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-seven-2",
    to: RECIPIENT_1,
    amount: 7,
    seen: pSeven.what,
  });
  assert.equal(expiredAfterReorg.status, "not_sent");
  assert.equal(expiredAfterReorg.finalized, false);

  // Advance finalizedHeight to current head -> expiredAfterReorg finalizes!
  finalizedHeight = await pub.getBlockNumber({ cacheTime: 0 });
  assert.ok(finalizedHeight >= BigInt(expiredAfterReorg.resultBlock!));
  const finalizedNotSent = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-seven-2",
    to: RECIPIENT_1,
    amount: 7,
    seen: pSeven.what,
  });
  assert.equal(finalizedNotSent.status, "not_sent");
  assert.equal(finalizedNotSent.finalized, true);
  finalizedHeight = null;

  // 4. Real on-chain `take` with decoy coin transfer and with two known coin
  //    transfers: ViemCoinSendChain + CoinSendBook MUST stay "checking", never "sent"!
  const pDecoy = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-decoy",
    to: RECIPIENT_2,
    amount: 10,
    seen: pSeven.what,
  });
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
  const decoyChecked = await book.press({
    member: MEMBER_1,
    wallet: memberWallet,
    press: "anvil-decoy",
    to: RECIPIENT_2,
    amount: 10,
    seen: pSeven.what,
  });
  assert.equal(decoyChecked.status, "checking");

  // Use a second wallet for testing two transfers of the known coin in one tx.
  const book2 = new CoinSendBook(":memory:", {
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    contract: oneAddr,
    coin: coinAddr,
    chain: sendChain,
  });
  t.after(() => book2.close());
  const pTwo = await book2.press({
    member: MEMBER_1,
    wallet: otherMossWallet,
    press: "anvil-two-transfers",
    to: RECIPIENT_2,
    amount: 10,
    seen: zeroHash,
  });
  const extraTransfer: Call = {
    to: coinAddr,
    value: "0",
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [RECIPIENT_1, wei(1)],
    }),
  };
  await runWhole(otherMossWallet, [
    pTwo.calls[0]!,
    pTwo.calls[1]!,
    extraTransfer,
  ]);
  const twoChecked = await book2.press({
    member: MEMBER_1,
    wallet: otherMossWallet,
    press: "anvil-two-transfers",
    to: RECIPIENT_2,
    amount: 10,
    seen: zeroHash,
  });
  assert.equal(twoChecked.status, "checking");

  // Also verify buildCoinSendCalls + coinSendWhat matches the line & tag rules.
  const built = buildCoinSendCalls({
    chainId: TEST_CHAIN_ID,
    contract: oneAddr,
    coin: coinAddr,
    account: otherMossWallet,
    line: coinSendLine(COMMUNITY_ID),
    before: zeroHash,
    until: pTwo.until,
    to: RECIPIENT_2,
    amount: 10,
  });
  assert.equal(built.what, pTwo.what);
  assert.equal(
    coinSendWhat({
      chainId: TEST_CHAIN_ID,
      contract: oneAddr,
      account: otherMossWallet,
      line: coinSendLine(COMMUNITY_ID),
      before: zeroHash,
      until: pTwo.until,
      calls: [built.calls[1]!],
    }),
    pTwo.what,
  );
});
