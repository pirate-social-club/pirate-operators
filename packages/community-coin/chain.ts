// Everything the community's server reads from and prepares for MegaETH. What
// costs the owner or a member something is only prepared here, as a list of
// calls their own wallet approves once.
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, createPublicClient, createWalletClient, encodeFunctionData, encodePacked, erc20Abi, formatUnits, http, parseAbi, parseEther, toHex, zeroAddress, type Address, type Hex, type PrivateKeyAccount, type WalletClient } from "viem";
import { rewardsAbi, starterAbi, type Network } from "./network.ts";
import type { Send } from "./ledger.ts";

export interface Call { to: Address; data: Hex; value: string }
export interface Paid { to: Address; coins: number }
export interface Launched { starter: Address; attempt: Hex; coin: Address; rewards: Address; name: string; symbol: string; /** When it was launched, in seconds, by the clock of the chain. */ at: number }
/** The contract said no, as opposed to a network that did not answer. */
const refused = (e: unknown) => e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError);
const routerAbi = parseAbi([
  "struct Out { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountOut; uint256 amountInMaximum; uint160 sqrtPriceLimitX96; }",
  "struct Path { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }",
  "function exactOutputSingle(Out) payable returns (uint256)", "function exactInput(Path) payable returns (uint256)",
  "function unwrapWETH9(uint256,address) payable", "function multicall(bytes[]) payable returns (bytes[])",
]);
const quoterAbi = parseAbi(["function quoteExactInput(bytes,uint256) returns (uint256,uint160[],uint32[],uint256)"]);
/** The router's own sign for "keep it here for the next step". */
const ROUTER_ITSELF = "0x0000000000000000000000000000000000000002" as const;
/** About a cent and a half; collecting costs a thirtieth of that. */
const FEES_WORTH_IT = 10n ** 13n;
const COIN_FEE = 10_000, DOLLAR_FEE = 3_000, CENT = 10n ** 16n;
/** A day lets out at most a twentieth of the coins that were bought. */
export const CEILING_PART = 20n;
/** Gas of each approval, a little above what was measured. */
export const GAS = { launch: 320_000_000n, add: 4_000_000n };
/** The same for one delivery, which the server's account pays. */
const DELIVERY_GAS = 300_000n;
/** Sends looked up in one request. On 25 December the test network answered for
 * 6,000 in a second and for 300 as fast as for one. */
const AT_ONCE = 2000;
/** Throws when nothing more may go out: paused, held for an update, stopped. */
export type MayPay = () => unknown;
export const wei = (coins: number) => BigInt(coins) * 10n ** 18n;
export const whole = (amount: bigint) => Number(amount / 10n ** 18n);

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** An answer that gets lost costs a member this long, then it is asked again.
 * The slowest request takes well under a second. */
const line = (net: Network) => http(net.rpc, { timeout: 5_000, retryCount: 3 });
/** The test network is the only one this works on until the owner has said yes
 * to real money, whoever made the client. */
export function onlyTest(chainId: number | undefined) { if (chainId !== 6343) throw new Error("coin_mainnet_refused"); }
const accountOf = (server: WalletClient) => { onlyTest(server.chain?.id); return server.account!; };
/** The server's own account. It signs what members get and pays the fee. */
export function serverWallet(net: Network, account: PrivateKeyAccount) {
  onlyTest(net.chainId);
  return createWalletClient({ account, chain: { id: net.chainId, name: "MegaETH", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [net.rpc] } } }, transport: line(net) });
}

export class Chain {
  readonly net: Network;
  readonly read;
  constructor(net: Network) { onlyTest(net.chainId); this.net = net; this.read = createPublicClient({ transport: line(net), pollingInterval: 300 }); }

  held(token: Address, of: Address, blockNumber?: bigint) { return this.read.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [of], blockNumber }); }
  async #quote(path: Hex, amount: bigint) { return (await this.read.simulateContract({ address: this.net.quoter, abi: quoterAbi, functionName: "quoteExactInput", args: [path, amount] })).result[0]; }
  /** What these coins would bring in dollars now, after all fees. Nothing when
   * nobody has put money into the coin's pool. */
  async worth(coin: Address, coins: number) {
    if (!(coins > 0)) return 0;
    return Number(formatUnits(await this.#quote(this.#toDollars(coin), wei(coins)).catch((e) => { if (refused(e)) return 0n; throw e; }), 18));
  }
  async ethWorth(amount: bigint) { return amount > 0n ? Number(formatUnits(await this.#quote(encodePacked(["address", "uint24", "address"], [this.net.weth, DOLLAR_FEE, this.net.usdm]), amount), 18)) : 0; }
  #toDollars(coin: Address) { return encodePacked(["address", "uint24", "address", "uint24", "address"], [coin, COIN_FEE, this.net.weth, DOLLAR_FEE, this.net.usdm]); }

  /** ETH that surely comes out of this many dollars, 1% kept as room. */
  async #ethFor(dollars: bigint) { return (await this.#quote(encodePacked(["address", "uint24", "address"], [this.net.usdm, DOLLAR_FEE, this.net.weth]), dollars)) * 99n / 100n; }
  /** Whether a wallet can pay this and the network's fee, and out of what: its
   * dollars go first and its ETH covers the rest. If it cannot, `missing` says
   * how many whole dollars to add, and `most` what it could pay as it is. */
  async funds(payer: Address, dollars: number, gas: bigint) {
    const [usdm, eth, price] = await Promise.all([this.held(this.net.usdm, payer), this.read.getBalance({ address: payer }), this.read.getGasPrice()]);
    // Half as much again, because the price may rise before the approval.
    const fee = gas * price, room = fee * 3n / 2n;
    const [ethWorth, feeWorth] = await Promise.all([this.ethWorth(eth), this.ethWorth(room)]);
    const want = parseEther(String(dollars));
    const from = async (free: bigint, kept: bigint) => {
      const part = free < CENT ? 0n : free < want ? free : want;
      const own = part < want ? await this.#ethFor(want - part) : 0n;
      return eth >= own + kept ? { part, own } : null;
    };
    // The wallet may take the fee out of either, but out of one of them alone.
    const inDollars = parseEther(feeWorth.toFixed(6));
    const pay = (await from(usdm, room)) ?? (usdm >= inDollars ? await from(usdm - inDollars, 0n) : null);
    const has = Number(formatUnits(usdm, 18)) + ethWorth;
    return { pay, usdm, eth, has: Math.floor(has * 100 + 1e-6) / 100, fee: feeWorth / 1.5, missing: pay ? 0 : Math.max(1, Math.ceil(dollars + feeWorth - has)), most: Math.max(0, Math.floor(has - feeWorth)) };
  }
  /** The calls that bring the ETH for a purchase together, and how much it is. */
  async #pay(payer: Address, dollars: number, gas: bigint) {
    const { pay } = await this.funds(payer, dollars, gas);
    if (!pay) throw new Error("not_enough");
    const bought = pay.part ? await this.#ethFor(pay.part) : 0n;
    return { eth: bought + pay.own, calls: bought ? this.#payWithDollars(payer, pay.part, bought) : [] };
  }
  /** Dollars to ETH in the payer's own wallet; never more dollars than said. */
  #payWithDollars(payer: Address, most: bigint, eth: bigint): Call[] {
    const n = this.net;
    return [
      { to: n.usdm, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [n.router, most] }) },
      { to: n.router, value: "0", data: encodeFunctionData({ abi: routerAbi, functionName: "multicall", args: [[
        encodeFunctionData({ abi: routerAbi, functionName: "exactOutputSingle", args: [{ tokenIn: n.usdm, tokenOut: n.weth, fee: DOLLAR_FEE, recipient: ROUTER_ITSELF, amountOut: eth, amountInMaximum: most, sqrtPriceLimitX96: 0n }] }),
        encodeFunctionData({ abi: routerAbi, functionName: "unwrapWETH9", args: [eth, payer] }),
      ]] }) },
    ];
  }

  /** Prepares the owner's calls. `attempt` is how `launched` tells later which
   * approval went through. Nobody can trade before the owner, so the number of
   * coins the read call finds is the number that arrives. It goes through
   * the first of `starters` that is still listed, because a launch through any
   * other contract would be paid and never found. Without one it goes through
   * the newest launch contract. */
  async launch(s: { community: Hex; attempt: Hex; owner: Address; name: string; symbol: string; signer: Address; dollars: number; starters?: Address[] }, isEstimate = false) {
    const starter = s.starters?.find((x) => this.net.starters.includes(x)) ?? this.net.starters[0]; if (!starter) throw new Error("starter_missing");
    const { eth, calls } = isEstimate ? { eth: await this.#ethFor(parseEther(String(s.dollars))), calls: [] } : await this.#pay(s.owner, s.dollars, GAS.launch);
    const start = { account: s.owner, address: starter, abi: starterAbi, functionName: "start", value: eth, args: [{ owner: s.owner, community: s.community, attempt: s.attempt, name: s.name, symbol: s.symbol, signer: s.signer }] } as const;
    // The owner gets the ETH only on approval, so this read call pretends.
    const { result } = await this.read.simulateContract({ ...start, stateOverride: [{ address: s.owner, balance: parseEther("1000") }] } as any);
    return { starter, coins: whole((result as unknown as [Address, Address, bigint])[2]), calls: [...calls, { to: start.address, value: String(eth), data: encodeFunctionData(start as any) }] };
  }
  /** For the setup page, before there is an owner's wallet. */
  async estimate(dollars: number) {
    const nobody = "0x000000000000000000000000000000000000a11c" as const;
    return (await this.launch({ community: toHex(0, { size: 32 }), attempt: toHex(0, { size: 32 }), owner: nobody, name: "Estimate", symbol: "EST", signer: nobody, dollars }, true)).coins;
  }
  /** The coin this owner launched for this community, whichever attempt it was
   * and whichever of the launch contracts it went through. */
  async launched(owner: Address, community: Hex): Promise<Launched | null> {
    const all = await Promise.all(this.net.starters.map(async (starter) => {
      const [rewards, attempt] = await this.read.readContract({ address: starter, abi: starterAbi, functionName: "started", args: [owner, community] }) as [Address, Hex];
      return { starter, rewards, attempt };
    }));
    const l = all.find((l) => l.rewards !== zeroAddress);
    if (!l) return null;
    // The network finds an event only some seconds after its block. Without it
    // nobody knows from when on activities count, so this waits for it.
    const find = async () => (await this.read.getContractEvents({ address: l.starter, abi: starterAbi, eventName: "Started", args: { rewards: l.rewards }, fromBlock: 0n }))[0];
    let [coin, event] = await Promise.all([this.read.readContract({ address: l.rewards, abi: rewardsAbi, functionName: "coin" }) as Promise<Address>, find()]);
    for (let i = 0; !event && i < 20; i++) { await pause(500); event = await find(); }
    if (!event) throw new Error("launch_time_missing");
    const [name, symbol] = await Promise.all((["name", "symbol"] as const).map((functionName) => this.read.readContract({ address: coin, abi: erc20Abi, functionName })));
    return { ...l, coin, name: name!, symbol: symbol!, at: Number((await this.read.getBlock({ blockNumber: event.blockNumber! })).timestamp) };
  }

  /** More coins into the rewards. For the owner the daily ceiling grows along. */
  async addMore(payer: Address, { starter, rewards }: Pick<Launched, "starter" | "rewards">, dollars: number) {
    const { eth, calls } = await this.#pay(payer, dollars, GAS.add), call = { address: starter, abi: starterAbi, functionName: "add", args: [rewards, 0n], value: eth, account: payer } as const;
    const [{ result }, owner] = await Promise.all([this.read.simulateContract({ ...call, stateOverride: [{ address: payer, balance: parseEther("1000") }] } as any), this.read.readContract({ address: rewards, abi: rewardsAbi, functionName: "owner" })]);
    const coins = result as unknown as bigint;
    calls.push({ to: call.address, value: String(eth), data: encodeFunctionData({ ...call, args: [rewards, coins * 97n / 100n] } as any) });
    if ((owner as Address).toLowerCase() === payer.toLowerCase()) calls.push({ to: rewards, value: "0", data: encodeFunctionData({ abi: rewardsAbi, functionName: "raiseDailyCeiling", args: [coins / CEILING_PART] }) });
    return { coins: whole(coins), calls };
  }

  /** Allow exactly this amount and swap it, in one approval. */
  swap(member: Address, coin: Address, coins: number, leastDollars: number): Call[] {
    return [
      { to: coin, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [this.net.router, wei(coins)] }) },
      { to: this.net.router, value: "0", data: encodeFunctionData({ abi: routerAbi, functionName: "exactInput", args: [{ path: this.#toDollars(coin), recipient: member, amountIn: wei(coins), amountOutMinimum: parseEther(leastDollars.toFixed(18)) }] }) },
    ];
  }

  /** Pays one send from the rewards. Safe to repeat: the contract knows its id.
   * `mayPay` is asked before the signature and before the sending. */
  async deliver(server: WalletClient, rewards: Address, s: Send, mayPay: MayPay = () => {}): Promise<void> {
    const amount = wei(s.coins), account = accountOf(server);
    if (await this.paid(rewards, s.id)) return;
    await mayPay(); const signature = await server.signTypedData({ account, domain: { name: "DailyRewards", version: "1", chainId: this.net.chainId, verifyingContract: rewards }, types: { Send: [{ name: "id", type: "bytes32" }, { name: "to", type: "address" }, { name: "amount", type: "uint256" }] }, primaryType: "Send", message: { id: s.id, to: s.to, amount } });
    const call = { address: rewards, abi: rewardsAbi, functionName: "send", args: [s.id, s.to, amount, signature], account } as const;
    try {
      await this.read.simulateContract(call as any); await mayPay();
      const receipt = await this.#mined(await server.writeContract({ ...call, chain: server.chain } as any), mayPay);
      if (receipt.status !== "success") throw new Error("send_reverted");
    } catch (e) {
      // It may have arrived all the same. Somebody else was faster, or this
      // server before a restart. Or only the answer got lost: then the second
      // try is refused, while the first one is still on its way.
      const isFinal = refused(e) || (e as Error).message === "send_reverted";
      for (let i = 0; i < (isFinal ? 1 : 10); i++) {
        // Whoever stops does not wait for it. The next start looks again.
        await mayPay(); if (i) await pause(300);
        if (await this.paid(rewards, s.id)) return;
      }
      // Without money the network only says that the gas is too low.
      const [has, price] = isFinal ? [1n, 0n] : await Promise.all([this.read.getBalance({ address: account.address }), this.read.getGasPrice()]);
      throw has < DELIVERY_GAS * price ? new Error("fee_account_empty") : e;
    }
  }
  /** Until a transaction is in a block. A stop ends the waiting at once, with
   * its own error; what was sent stays open, and the next start looks again. */
  async #mined(hash: Hex, mayPay: MayPay) {
    let isOver = false;
    const stopped = (async () => { while (!isOver) { await pause(300); if (!isOver) await mayPay(); } return new Promise<never>(() => {}); })();
    try { return await Promise.race([this.read.waitForTransactionReceipt({ hash, timeout: 30_000 }), stopped]); } finally { isOver = true; }
  }
  /** Brings the market's trading fees into the rewards: the coins can be given
   * out, the ETH waits there for the owner. Skipped while it is not worth the
   * trip. */
  async collect(server: WalletClient, { starter, rewards }: Pick<Launched, "starter" | "rewards">, mayPay: MayPay = () => {}): Promise<boolean> {
    const account = accountOf(server), call = { address: starter, abi: starterAbi, functionName: "collect", args: [rewards], account } as const;
    const [coins, eth] = (await this.read.simulateContract(call as any)).result as unknown as [bigint, bigint];
    if (coins < wei(1000) && eth < FEES_WORTH_IT) return false; await mayPay();
    const receipt = await this.#mined(await server.writeContract({ ...call, chain: server.chain } as any), mayPay);
    if (receipt.status !== "success") throw new Error("collect_reverted");
    return true;
  }
  /** Whom the contract paid for this id, and how much. */
  async paid(rewards: Address, id: Hex, blockNumber?: bigint): Promise<Paid | null> {
    return (await this.look(rewards, rewards, [id], blockNumber)).was[0]!;
  }
  /** What `of` holds and whom these sends were paid to, from one moment. */
  async look(rewards: Address, of: Address, ids: readonly Hex[], blockNumber?: bigint): Promise<{ there: number; was: (Paid | null)[] }> {
    if (ids.length > AT_ONCE) {
      const at = blockNumber ?? await this.block(), parts = await Promise.all(Array.from({ length: Math.ceil(ids.length / AT_ONCE) }, (_, i) => this.look(rewards, of, ids.slice(i * AT_ONCE, (i + 1) * AT_ONCE), at)));
      return { there: parts[0]!.there, was: parts.flatMap((p) => p.was) };
    }
    // Shortly after a launch an older block is from before the contract. Without
    // a block it is only a computer that lags behind, and no empty purse.
    const [there, was] = await this.read.readContract({ address: rewards, abi: rewardsAbi, functionName: "look", args: [of, ids], blockNumber }).catch((e) => { if (blockNumber !== undefined && e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionZeroDataError)) return [0n, ids.map(() => ({ to: zeroAddress, amount: 0n }))]; throw e; }) as [bigint, { to: Address; amount: bigint }[]];
    return { there: whole(there), was: was.map((p) => (p.to === zeroAddress ? null : { to: p.to, coins: whole(p.amount) })) };
  }
  async dailyCeiling(rewards: Address) { return await this.read.readContract({ address: rewards, abi: rewardsAbi, functionName: "dailyCeiling" }) as bigint; }
  /** Coins the contract still lets out today. */
  async leftToday(rewards: Address) { return whole(await this.read.readContract({ address: rewards, abi: rewardsAbi, functionName: "leftToday" }) as bigint); }
  block() { return this.read.getBlockNumber({ cacheTime: 0 }); }
  /** Until there is another block, about a second. */
  nextBlock() { return pause(1000); }
  /** The time of the latest block, in seconds. */
  async time() { return Number((await this.read.getBlock()).timestamp); }
}
