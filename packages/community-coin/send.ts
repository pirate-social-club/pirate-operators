// Community coin Send with OneAtATime: a lost answer never pays twice.
// Only the community's own coin; ETH, USDm, and Swap stay off here.
import { DatabaseSync } from "node:sqlite";
import {
  BlockNotFoundError,
  TransactionReceiptNotFoundError,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  isAddress,
  keccak256,
  pad,
  stringToHex,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { CommunityError } from "../community/common.ts";
import { onlyTest, wei, whole, type Call, type Chain } from "./chain.ts";
import { oneAtATimeAbi } from "./send-abi.ts";

export const ONE_AT_A_TIME_TAG = "OneAtATime.v1" as const;
export const ONE_AT_A_TIME_TAG_BYTES32: Hex = pad(
  stringToHex(ONE_AT_A_TIME_TAG),
  { dir: "right", size: 32 },
);

/** Window from the answering block's time after which an unmined approval expires. */
export const COIN_SEND_WINDOW_SECONDS = 120;

/** Interval for background re-checking of unfinalized Sent / Not sent results. */
export const COIN_SEND_RECHECK_INTERVAL_MS = 5 * 60 * 1000;

const TRANSFER_TOPIC = keccak256(
  toHex("Transfer(address,address,uint256)"),
).toLowerCase();
const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/i;
const PRESS_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const E18 = 10n ** 18n;

export type CoinSendStatus = "checking" | "sent" | "not_sent";

export interface OneAtATimeLook {
  readonly last: Hex;
  readonly lastAt: bigint;
  readonly at: bigint;
  readonly number: bigint;
  readonly time: number;
}

export interface WentTransferLog {
  readonly from: Address;
  readonly to: Address;
  readonly value: bigint;
}

export interface WentTxCheck {
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly blockTime: number;
  /** Every ERC-20 Transfer log emitted by the known community coin in this tx. */
  readonly coinTransfers: readonly WentTransferLog[];
  /** True iff receipt succeeded and contained the exact matching Went log. */
  readonly ok: boolean;
}

export interface FinalizedBlockInfo {
  readonly number: bigint;
  readonly hash: Hex;
  readonly time: number;
}

export interface CoinSendChain {
  readonly chainId: number;
  look(
    contract: Address,
    account: Address,
    line: Hex,
    what: Hex,
  ): Promise<OneAtATimeLook>;
  /** Inspects the transaction in `blockNumber` that emitted Went(account, line, what).
   * Returns null when the log or receipt is not yet indexed in that block. */
  inspectWent(
    contract: Address,
    coin: Address,
    account: Address,
    line: Hex,
    what: Hex,
    blockNumber: bigint,
  ): Promise<WentTxCheck | null>;
  /** Returns the canonical block hash at `blockNumber`, or null if unavailable. */
  blockHash(blockNumber: bigint): Promise<Hex | null>;
  /** Returns the latest finalized block, or null if unavailable. */
  finalizedBlock(): Promise<FinalizedBlockInfo | null>;
}

export interface CoinSendRecovery {
  readonly what: Hex;
  readonly before: Hex;
  readonly until: number;
}

export interface CoinSendStatusRecovery extends CoinSendRecovery {
  readonly to: Address;
  readonly amount: number;
}

export interface CoinSendPressInput {
  readonly member: Address;
  readonly wallet: Address;
  readonly press: string;
  readonly to: Address;
  readonly amount: number;
  readonly seen: Hex;
  readonly recovery?: CoinSendRecovery;
}

export interface CoinSendUnseenPayment {
  readonly what: Hex;
  readonly to: Address | null;
  readonly amount: number | null;
  readonly at: number;
  readonly txHash: Hex;
  readonly blockNumber: string;
}

export interface CoinSendRecord {
  readonly press: string;
  readonly status: CoinSendStatus;
  readonly chainId: number;
  readonly contract: Address;
  readonly line: Hex;
  readonly wallet: Address;
  readonly to: Address;
  readonly amount: number;
  readonly before: Hex;
  readonly what: Hex;
  readonly until: number;
  /** Exact [take, transfer] calls while status is "checking"; empty once settled. */
  readonly calls: readonly Call[];
  readonly txHash: Hex | null;
  readonly sentAt: number | null;
  readonly resultBlock: string | null;
  readonly finalized: boolean;
  /** Set when a chain reorg changes a previously reported "sent" or "not_sent". */
  readonly changedFrom: "sent" | "not_sent" | null;
}

export interface CoinSendStatusView {
  readonly chainId: number;
  readonly contract: Address;
  readonly line: Hex;
  readonly open: CoinSendRecord | null;
  readonly press: CoinSendRecord | null;
  readonly recent: readonly CoinSendRecord[];
  readonly lastHash: Hex;
  readonly last: CoinSendUnseenPayment | null;
}

export class CoinSendError extends CommunityError {
  readonly detail?: Record<string, unknown>;
  constructor(
    code: string,
    status: number,
    detail?: Record<string, unknown>,
  ) {
    super(code, status);
    this.detail = detail;
  }
}

export function coinSendLine(communityId: string): Hex {
  return keccak256(toHex(communityId)).toLowerCase() as Hex;
}

export function coinTransferCall(
  coin: Address,
  to: Address,
  amount: number,
): Call {
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new CoinSendError("amount_invalid", 400);
  }
  const coinAddr = normalizeAddress(coin, "address_invalid");
  const toAddr = normalizeAddress(to, "address_invalid");
  return {
    to: coinAddr,
    value: "0",
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [toAddr, wei(amount)],
    }),
  };
}

/** Exact fingerprint matching OneAtATime.t.sol:
 * keccak256(abi.encode(bytes32("OneAtATime.v1"), chainId, contract, account, line, before, until, calls))
 * where `calls` is the (address to, uint256 value, bytes data)[] after `take`. */
export function coinSendWhat(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly account: Address;
  readonly line: Hex;
  readonly before: Hex;
  readonly until: number;
  readonly calls: readonly Call[];
}): Hex {
  onlyTest(input.chainId);
  if (!Number.isSafeInteger(input.until) || input.until < 1) {
    throw new CoinSendError("invalid_json", 400);
  }
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        {
          type: "tuple[]",
          components: [
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "data", type: "bytes" },
          ],
        },
      ],
      [
        ONE_AT_A_TIME_TAG_BYTES32,
        BigInt(input.chainId),
        normalizeAddress(input.contract),
        normalizeAddress(input.account),
        normalizeBytes32(input.line, "invalid_json"),
        normalizeBytes32(input.before, "invalid_json"),
        BigInt(input.until),
        input.calls.map((c) => ({
          to: normalizeAddress(c.to),
          value: BigInt(c.value),
          data: c.data,
        })),
      ],
    ),
  ).toLowerCase() as Hex;
}

export function buildCoinSendCalls(input: {
  readonly chainId: number;
  readonly contract: Address;
  readonly coin: Address;
  readonly account: Address;
  readonly line: Hex;
  readonly before: Hex;
  readonly until: number;
  readonly to: Address;
  readonly amount: number;
}): { what: Hex; calls: Call[] } {
  onlyTest(input.chainId);
  const contract = normalizeAddress(input.contract);
  const account = normalizeAddress(input.account);
  const line = normalizeBytes32(input.line, "invalid_json");
  const before = normalizeBytes32(input.before, "invalid_json");
  const behind = [coinTransferCall(input.coin, input.to, input.amount)];
  const what = coinSendWhat({
    chainId: input.chainId,
    contract,
    account,
    line,
    before,
    until: input.until,
    calls: behind,
  });
  const takeCall: Call = {
    to: contract,
    value: "0",
    data: encodeFunctionData({
      abi: oneAtATimeAbi,
      functionName: "take",
      args: [account, line, before, what, BigInt(input.until)],
    }),
  };
  return { what, calls: [takeCall, ...behind] };
}

/** Creates a CoinSendChain backed by viem's public client on MegaETH testnet. */
export function createViemCoinSendChain(
  read: Chain["read"],
  chainId: number,
): CoinSendChain {
  onlyTest(chainId);
  return {
    chainId,
    async look(contract, account, line, what) {
      onlyTest(chainId);
      const [last, lastAt, at, number, time] = await read.readContract({
        address: contract,
        abi: oneAtATimeAbi,
        functionName: "look",
        args: [account, line, what],
      });
      return {
        last: last.toLowerCase() as Hex,
        lastAt,
        at,
        number,
        time: Number(time),
      };
    },
    async inspectWent(contract, coin, account, line, what, blockNumber) {
      onlyTest(chainId);
      const contractLower = contract.toLowerCase();
      const coinLower = coin.toLowerCase();
      const accountLower = account.toLowerCase();
      const lineLower = line.toLowerCase();
      const whatLower = what.toLowerCase();

      const wentLogs = await read.getContractEvents({
        address: contract,
        abi: oneAtATimeAbi,
        eventName: "Went",
        args: { account, line, what },
        fromBlock: blockNumber,
        toBlock: blockNumber,
      });
      if (wentLogs.length !== 1) return null;
      const wentLog = wentLogs[0]!;
      if (!wentLog.transactionHash || wentLog.blockNumber !== blockNumber) {
        return null;
      }

      let receipt: Awaited<ReturnType<Chain["read"]["getTransactionReceipt"]>>;
      try {
        receipt = await read.getTransactionReceipt({
          hash: wentLog.transactionHash,
        });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
      let block: Awaited<ReturnType<Chain["read"]["getBlock"]>>;
      try {
        block = await read.getBlock({ blockNumber });
      } catch (error) {
        if (error instanceof BlockNotFoundError) return null;
        throw error;
      }
      if (
        !block.hash ||
        receipt.blockNumber !== blockNumber ||
        receipt.blockHash.toLowerCase() !== block.hash.toLowerCase()
      ) {
        return null;
      }

      let ok = receipt.status === "success";
      let wentMatches = 0;
      const coinTransfers: WentTransferLog[] = [];

      for (const log of receipt.logs) {
        if (log.topics.length === 0) continue;
        const addr = log.address.toLowerCase();
        if (addr === contractLower) {
          try {
            const decoded = decodeEventLog({
              abi: oneAtATimeAbi,
              data: log.data,
              topics: log.topics as [Hex, ...Hex[]],
              strict: true,
            });
            if (
              decoded.eventName === "Went" &&
              decoded.args.account.toLowerCase() === accountLower &&
              decoded.args.line.toLowerCase() === lineLower &&
              decoded.args.what.toLowerCase() === whatLower
            ) {
              wentMatches++;
            }
          } catch {
            // Ignore non-Went logs if any.
          }
        }
        if (
          addr === coinLower &&
          log.topics[0]?.toLowerCase() === TRANSFER_TOPIC
        ) {
          try {
            const decoded = decodeEventLog({
              abi: erc20Abi,
              data: log.data,
              topics: log.topics as [Hex, ...Hex[]],
              strict: true,
            });
            if (decoded.eventName === "Transfer") {
              coinTransfers.push({
                from: decoded.args.from.toLowerCase() as Address,
                to: decoded.args.to.toLowerCase() as Address,
                value: decoded.args.value,
              });
            }
          } catch {
            ok = false;
          }
        }
      }

      if (wentMatches !== 1) ok = false;

      return {
        txHash: receipt.transactionHash.toLowerCase() as Hex,
        blockNumber,
        blockHash: receipt.blockHash.toLowerCase() as Hex,
        blockTime: Number(block.timestamp),
        coinTransfers,
        ok,
      };
    },
    async blockHash(blockNumber) {
      onlyTest(chainId);
      try {
        const block = await read.getBlock({ blockNumber });
        return block.hash ? (block.hash.toLowerCase() as Hex) : null;
      } catch {
        return null;
      }
    },
    async finalizedBlock() {
      onlyTest(chainId);
      try {
        const block = await read.getBlock({ blockTag: "finalized" });
        if (block.number === null || !block.hash) return null;
        return {
          number: block.number,
          hash: block.hash.toLowerCase() as Hex,
          time: Number(block.timestamp),
        };
      } catch {
        return null;
      }
    },
  };
}

function normalizeMember(value: string): Address {
  if (!LOWER_ADDRESS_RE.test(value) || value === zeroAddress) {
    throw new CoinSendError("member_invalid", 400);
  }
  return value as Address;
}

function normalizeAddress(value: string, code = "address_invalid"): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new CoinSendError(code, 400);
  }
  const lower = value.toLowerCase() as Address;
  if (lower === zeroAddress) throw new CoinSendError(code, 400);
  return lower;
}

function normalizeBytes32(value: string, code: string): Hex {
  if (typeof value !== "string" || !BYTES32_RE.test(value)) {
    throw new CoinSendError(code, 400);
  }
  return value.toLowerCase() as Hex;
}

function normalizePress(value: string): string {
  if (typeof value !== "string" || !PRESS_RE.test(value)) {
    throw new CoinSendError("press_invalid", 400);
  }
  return value;
}

function matchesExactCoinTransfer(
  check: WentTxCheck | null,
  wallet: Address,
  to: Address,
  amount: number,
): boolean {
  if (!check || !check.ok || check.coinTransfers.length !== 1) return false;
  const transfer = check.coinTransfers[0]!;
  return (
    transfer.from.toLowerCase() === wallet.toLowerCase() &&
    transfer.to.toLowerCase() === to.toLowerCase() &&
    transfer.value === wei(amount)
  );
}

function extractUnseenPayment(
  what: Hex,
  check: WentTxCheck,
  wallet: Address,
): CoinSendUnseenPayment {
  if (check.ok && check.coinTransfers.length === 1) {
    const t = check.coinTransfers[0]!;
    if (
      t.from.toLowerCase() === wallet.toLowerCase() &&
      t.value > 0n &&
      t.value % E18 === 0n
    ) {
      return {
        what,
        to: t.to.toLowerCase() as Address,
        amount: whole(t.value),
        at: check.blockTime,
        txHash: check.txHash,
        blockNumber: String(check.blockNumber),
      };
    }
  }
  return {
    what,
    to: null,
    amount: null,
    at: check.blockTime,
    txHash: check.txHash,
    blockNumber: String(check.blockNumber),
  };
}

interface MemberSendRow {
  press: string;
  member: string;
  wallet: string;
  to_address: string;
  amount: number;
  line: string;
  before_hash: string;
  what: string;
  until_time: number;
  calls_json: string;
  status: CoinSendStatus;
  checked_block: string;
  result_block: string | null;
  result_block_hash: string | null;
  tx_hash: string | null;
  sent_at: number | null;
  finalized: number;
  changed_from: "sent" | "not_sent" | null;
  created_at: number;
  updated_at: number;
}

const MEMBER_SENDS_SCHEMA_SQL = `
create table if not exists member_sends (
  press text primary key,
  member text not null,
  wallet text not null,
  to_address text not null,
  amount integer not null check (amount >= 1),
  line text not null,
  before_hash text not null,
  what text not null unique,
  until_time integer not null check (until_time > 0),
  calls_json text not null,
  status text not null check (status in ('checking', 'sent', 'not_sent')),
  checked_block text not null,
  result_block text,
  result_block_hash text,
  tx_hash text,
  sent_at integer,
  finalized integer not null default 0 check (finalized in (0, 1)),
  changed_from text check (changed_from is null or changed_from in ('sent', 'not_sent')),
  created_at integer not null,
  updated_at integer not null
) strict;
create index if not exists idx_member_sends_member_wallet
  on member_sends (member, wallet, created_at);
create index if not exists idx_member_sends_unfinalized
  on member_sends (finalized) where finalized = 0;
`;

export interface CoinSendBookConfig {
  readonly chainId: number;
  readonly communityId: string;
  readonly contract: Address;
  readonly coin: Address;
  readonly chain: CoinSendChain;
  readonly clock?: () => number;
}

/** Service-side book for member coin sends backed by OneAtATime.sol.
 * Every rule follows LOST-ANSWER.md:
 * - Each press has a unique number and keeps its `before`, `what`, and `until`.
 * - Calls are persisted before being handed out.
 * - Unseen on-chain payments refuse new presses with `payment_unseen` (never
 *   answered from server books on behalf of a device).
 * - Open presses refuse any other press with `payment_open`.
 * - `look` is the sole judge; lower blocks than before decide nothing.
 * - `what` counts as "sent" only with a single matching coin Transfer in the
 *   same transaction.
 * - Both "sent" and "not_sent" are re-checked until their block is `finalized`. */
export class CoinSendBook {
  readonly #db: DatabaseSync;
  readonly #ownsDb: boolean;
  readonly #chainId: number;
  readonly #line: Hex;
  readonly #contract: Address;
  readonly #coin: Address;
  readonly #chain: CoinSendChain;
  readonly #clock: () => number;

  constructor(dbOrPath: string | DatabaseSync, config: CoinSendBookConfig) {
    onlyTest(config.chainId);
    onlyTest(config.chain.chainId);
    this.#chainId = config.chainId;
    this.#line = coinSendLine(config.communityId);
    this.#contract = normalizeAddress(config.contract);
    this.#coin = normalizeAddress(config.coin);
    this.#chain = config.chain;
    this.#clock = config.clock ?? (() => Math.floor(Date.now() / 1000));
    if (typeof dbOrPath === "string") {
      this.#db = new DatabaseSync(dbOrPath);
      this.#ownsDb = true;
      this.#db.exec(
        "pragma journal_mode = wal; pragma synchronous = full; pragma busy_timeout = 5000;",
      );
    } else {
      this.#db = dbOrPath;
      this.#ownsDb = false;
    }
    this.#db.exec(MEMBER_SENDS_SCHEMA_SQL);
  }

  get chainId(): number {
    return this.#chainId;
  }

  get line(): Hex {
    return this.#line;
  }

  get contract(): Address {
    return this.#contract;
  }

  close(): void {
    if (this.#ownsDb) this.#db.close();
  }

  #getByPress(press: string): MemberSendRow | null {
    const row = this.#db
      .prepare("select * from member_sends where press = ?")
      .get(press) as unknown as MemberSendRow | undefined;
    return row ?? null;
  }

  #getByWhat(what: Hex): MemberSendRow | null {
    const row = this.#db
      .prepare("select * from member_sends where what = ?")
      .get(what) as unknown as MemberSendRow | undefined;
    return row ?? null;
  }

  #toRecord(row: MemberSendRow): CoinSendRecord {
    const calls =
      row.status === "checking" ? (JSON.parse(row.calls_json) as Call[]) : [];
    return {
      press: row.press,
      status: row.status,
      chainId: this.#chainId,
      contract: this.#contract,
      line: row.line as Hex,
      wallet: row.wallet as Address,
      to: row.to_address as Address,
      amount: row.amount,
      before: row.before_hash as Hex,
      what: row.what as Hex,
      until: row.until_time,
      calls,
      txHash: row.tx_hash as Hex | null,
      sentAt: row.sent_at,
      resultBlock: row.result_block,
      finalized: row.finalized === 1,
      changedFrom: row.changed_from,
    };
  }

  hasUnfinalized(member?: Address, wallet?: Address): boolean {
    if (member && wallet) {
      const m = normalizeMember(member);
      const w = normalizeAddress(wallet);
      const row = this.#db
        .prepare(
          "select 1 as yes from member_sends where (member = ? or wallet = ?) and finalized = 0 limit 1",
        )
        .get(m, w);
      return row !== undefined;
    }
    const row = this.#db
      .prepare("select 1 as yes from member_sends where finalized = 0 limit 1")
      .get();
    return row !== undefined;
  }

  /** Step 4: `look` is the sole judge. Never weakens a result from a lower block
   * and keeps re-checking Sent / Not sent until the resting block is finalized. */
  async #evaluateRow(row: MemberSendRow): Promise<MemberSendRow> {
    if (row.finalized === 1) return row;
    const look = await this.#chain.look(
      this.#contract,
      row.wallet as Address,
      row.line as Hex,
      row.what as Hex,
    );
    const prevBlock = BigInt(row.checked_block);
    // An older block answers than the time before -> nothing changes.
    if (look.number < prevBlock) {
      return row;
    }

    let nextStatus: CoinSendStatus;
    let nextResultBlock: string | null = null;
    let nextResultBlockHash: string | null = null;
    let nextTxHash: string | null = null;
    let nextSentAt: number | null = null;
    let nextFinalized = 0;

    if (look.at > 0n) {
      const check = await this.#chain.inspectWent(
        this.#contract,
        this.#coin,
        row.wallet as Address,
        row.line as Hex,
        row.what as Hex,
        look.at,
      );
      if (
        matchesExactCoinTransfer(
          check,
          row.wallet as Address,
          row.to_address as Address,
          row.amount,
        ) &&
        check
      ) {
        nextStatus = "sent";
        nextResultBlock = String(check.blockNumber);
        nextResultBlockHash = check.blockHash;
        nextTxHash = check.txHash;
        nextSentAt = check.blockTime;

        const fin = await this.#chain.finalizedBlock();
        if (fin && fin.number >= check.blockNumber) {
          const canonicalHash = await this.#chain.blockHash(check.blockNumber);
          if (canonicalHash && canonicalHash === check.blockHash) {
            nextFinalized = 1;
          }
        }
      } else {
        // `what` has a block, but not the exact single transfer of the known coin.
        nextStatus = "checking";
      }
    } else if (look.time <= row.until_time) {
      nextStatus = "checking";
    } else {
      nextStatus = "not_sent";
      // Keep the earliest canonical block proving expiry so it can finalize,
      // replacing it only if that block was reorged out.
      if (
        row.status === "not_sent" &&
        row.result_block !== null &&
        row.result_block_hash !== null
      ) {
        const canonicalHash = await this.#chain.blockHash(
          BigInt(row.result_block),
        );
        if (canonicalHash && canonicalHash === row.result_block_hash) {
          nextResultBlock = row.result_block;
          nextResultBlockHash = row.result_block_hash;
        }
      }
      if (nextResultBlock === null) {
        nextResultBlock = String(look.number);
        nextResultBlockHash = await this.#chain.blockHash(look.number);
      }

      if (nextResultBlock !== null && nextResultBlockHash !== null) {
        const fin = await this.#chain.finalizedBlock();
        const restingBlock = BigInt(nextResultBlock);
        if (
          fin &&
          fin.number >= restingBlock &&
          fin.time > row.until_time
        ) {
          const canonicalHash = await this.#chain.blockHash(restingBlock);
          if (canonicalHash && canonicalHash === nextResultBlockHash) {
            nextFinalized = 1;
          }
        }
      }
    }

    let nextChangedFrom = row.changed_from;
    if (
      (row.status === "sent" || row.status === "not_sent") &&
      nextStatus !== row.status
    ) {
      nextChangedFrom = row.status;
    }

    const updatedAt = this.#clock();
    const nextCheckedBlock = String(look.number);

    this.#db
      .prepare(
        `update member_sends
         set status = ?,
             checked_block = ?,
             result_block = ?,
             result_block_hash = ?,
             tx_hash = ?,
             sent_at = ?,
             finalized = ?,
             changed_from = ?,
             updated_at = ?
         where press = ?`,
      )
      .run(
        nextStatus,
        nextCheckedBlock,
        nextResultBlock,
        nextResultBlockHash,
        nextTxHash,
        nextSentAt,
        nextFinalized,
        nextChangedFrom,
        updatedAt,
        row.press,
      );

    return {
      ...row,
      status: nextStatus,
      checked_block: nextCheckedBlock,
      result_block: nextResultBlock,
      result_block_hash: nextResultBlockHash,
      tx_hash: nextTxHash,
      sent_at: nextSentAt,
      finalized: nextFinalized,
      changed_from: nextChangedFrom,
      updated_at: updatedAt,
    };
  }

  /** Step 2 recovery when a return lost the row: verifies the exact fingerprint
   * before storing the row and evaluating via Step 4. Never prepares anything new. */
  async #recoverPress(input: {
    readonly member: Address;
    readonly wallet: Address;
    readonly press: string;
    readonly to: Address;
    readonly amount: number;
    readonly recovery: CoinSendRecovery;
  }): Promise<MemberSendRow> {
    const before = normalizeBytes32(input.recovery.before, "invalid_json");
    const what = normalizeBytes32(input.recovery.what, "invalid_json");
    if (what === zeroHash) {
      throw new CoinSendError("send_fingerprint_mismatch", 400);
    }
    if (
      !Number.isSafeInteger(input.recovery.until) ||
      input.recovery.until < 1
    ) {
      throw new CoinSendError("invalid_json", 400);
    }
    const { what: expectedWhat, calls } = buildCoinSendCalls({
      chainId: this.#chainId,
      contract: this.#contract,
      coin: this.#coin,
      account: input.wallet,
      line: this.#line,
      before,
      until: input.recovery.until,
      to: input.to,
      amount: input.amount,
    });
    if (what !== expectedWhat) {
      throw new CoinSendError("send_fingerprint_mismatch", 400);
    }
    const existingByWhat = this.#getByWhat(what);
    if (existingByWhat) {
      throw new CoinSendError("press_mismatch", 409);
    }

    const now = this.#clock();
    const initial: MemberSendRow = {
      press: input.press,
      member: input.member,
      wallet: input.wallet,
      to_address: input.to,
      amount: input.amount,
      line: this.#line,
      before_hash: before,
      what,
      until_time: input.recovery.until,
      calls_json: JSON.stringify(calls),
      status: "checking",
      checked_block: "0",
      result_block: null,
      result_block_hash: null,
      tx_hash: null,
      sent_at: null,
      finalized: 0,
      changed_from: null,
      created_at: now,
      updated_at: now,
    };
    this.#db
      .prepare(
        `insert into member_sends(
          press, member, wallet, to_address, amount, line, before_hash, what,
          until_time, calls_json, status, checked_block, result_block,
          result_block_hash, tx_hash, sent_at, finalized, changed_from,
          created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, null, null, 0, null, ?, ?)`,
      )
      .run(
        initial.press,
        initial.member,
        initial.wallet,
        initial.to_address,
        initial.amount,
        initial.line,
        initial.before_hash,
        initial.what,
        initial.until_time,
        initial.calls_json,
        initial.status,
        initial.checked_block,
        initial.created_at,
        initial.updated_at,
      );
    return this.#evaluateRow(initial);
  }

  async #resolveUnseen(
    wallet: Address,
    last: Hex,
    lastAt: bigint,
  ): Promise<CoinSendUnseenPayment | null> {
    if (last === zeroHash) return null;
    if (lastAt <= 0n) {
      throw new CoinSendError("try_again", 503);
    }
    const check = await this.#chain.inspectWent(
      this.#contract,
      this.#coin,
      wallet,
      this.#line,
      last,
      lastAt,
    );
    if (!check) {
      throw new CoinSendError("try_again", 503);
    }
    return extractUnseenPayment(last, check, wallet);
  }

  async recheckUnfinalizedFor(
    member: Address,
    wallet: Address,
  ): Promise<CoinSendRecord[]> {
    const m = normalizeMember(member);
    const w = normalizeAddress(wallet);
    const rows = this.#db
      .prepare(
        "select * from member_sends where (member = ? or wallet = ?) and finalized = 0 order by created_at asc",
      )
      .all(m, w) as unknown as MemberSendRow[];
    const updated: CoinSendRecord[] = [];
    for (const row of rows) {
      updated.push(this.#toRecord(await this.#evaluateRow(row)));
    }
    return updated;
  }

  async recheckAllUnfinalized(): Promise<number> {
    const rows = this.#db
      .prepare(
        "select * from member_sends where finalized = 0 order by created_at asc",
      )
      .all() as unknown as MemberSendRow[];
    let checked = 0;
    for (const row of rows) {
      await this.#evaluateRow(row);
      checked++;
    }
    return checked;
  }

  /** Steps 1 to 4 of LOST-ANSWER.md for a single press. */
  async press(
    input: CoinSendPressInput,
    bringCoins?: (
      member: Address,
      wallet: Address,
      amount: number,
    ) => Promise<boolean>,
  ): Promise<CoinSendRecord> {
    const member = normalizeMember(input.member);
    const wallet = normalizeAddress(input.wallet);
    const pressId = normalizePress(input.press);
    const to = normalizeAddress(input.to);
    if (to === wallet) throw new CoinSendError("address_invalid", 400);
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) {
      throw new CoinSendError("amount_invalid", 400);
    }
    const seen = normalizeBytes32(input.seen, "seen_invalid");

    // Step 2: a known press goes directly to step 4; nothing new is prepared,
    // and its `before` never changes.
    const existing = this.#getByPress(pressId);
    if (existing) {
      if (
        existing.member !== member ||
        existing.wallet !== wallet ||
        existing.to_address !== to ||
        existing.amount !== input.amount
      ) {
        throw new CoinSendError("press_mismatch", 409);
      }
      if (input.recovery) {
        const recWhat = normalizeBytes32(input.recovery.what, "invalid_json");
        const recBefore = normalizeBytes32(
          input.recovery.before,
          "invalid_json",
        );
        if (
          recWhat !== existing.what ||
          recBefore !== existing.before_hash ||
          input.recovery.until !== existing.until_time
        ) {
          throw new CoinSendError("send_fingerprint_mismatch", 400);
        }
      }
      const checked = await this.#evaluateRow(existing);
      return this.#toRecord(checked);
    }

    // Step 2 (after a return without books): page sends back its kept tuple;
    // verify fingerprint, restore the row, and go to step 4.
    if (input.recovery) {
      const recovered = await this.#recoverPress({
        member,
        wallet,
        press: pressId,
        to,
        amount: input.amount,
        recovery: input.recovery,
      });
      return this.#toRecord(recovered);
    }

    // Step 1: re-check all unfinalized rows first so an expired or landed press
    // settles before deciding whether another press is still open.
    await this.recheckUnfinalizedFor(member, wallet);
    const openRow = this.#db
      .prepare(
        "select * from member_sends where (member = ? or wallet = ?) and status = 'checking' order by created_at desc limit 1",
      )
      .get(member, wallet) as unknown as MemberSendRow | undefined;
    if (openRow) {
      throw new CoinSendError("payment_open", 409, {
        open: this.#toRecord(openRow),
      });
    }

    // Step 3: new press. Check chain `last` against this device's `seen`.
    const firstLook = await this.#chain.look(
      this.#contract,
      wallet,
      this.#line,
      zeroHash,
    );
    if (firstLook.last !== seen) {
      const unseen = await this.#resolveUnseen(
        wallet,
        firstLook.last,
        firstLook.lastAt,
      );
      throw new CoinSendError("payment_unseen", 409, {
        last: firstLook.last,
        unseen,
      });
    }

    // Bring coins into the wallet if needed before setting `until` and storing calls.
    const delivered = bringCoins
      ? await bringCoins(member, wallet, input.amount)
      : false;

    let activeLook = firstLook;
    if (delivered) {
      const freshLook = await this.#chain.look(
        this.#contract,
        wallet,
        this.#line,
        zeroHash,
      );
      if (freshLook.last !== seen) {
        const unseen = await this.#resolveUnseen(
          wallet,
          freshLook.last,
          freshLook.lastAt,
        );
        throw new CoinSendError("payment_unseen", 409, {
          last: freshLook.last,
          unseen,
        });
      }
      activeLook = freshLook;
    }

    const before = activeLook.last;
    const until = activeLook.time + COIN_SEND_WINDOW_SECONDS;
    const { what, calls } = buildCoinSendCalls({
      chainId: this.#chainId,
      contract: this.#contract,
      coin: this.#coin,
      account: wallet,
      line: this.#line,
      before,
      until,
      to,
      amount: input.amount,
    });
    if (this.#getByWhat(what)) {
      throw new CoinSendError("try_again", 503);
    }

    const now = this.#clock();
    const row: MemberSendRow = {
      press: pressId,
      member,
      wallet,
      to_address: to,
      amount: input.amount,
      line: this.#line,
      before_hash: before,
      what,
      until_time: until,
      calls_json: JSON.stringify(calls),
      status: "checking",
      checked_block: String(activeLook.number),
      result_block: null,
      result_block_hash: null,
      tx_hash: null,
      sent_at: null,
      finalized: 0,
      changed_from: null,
      created_at: now,
      updated_at: now,
    };

    // Store exact calls BEFORE handing them out.
    this.#db
      .prepare(
        `insert into member_sends(
          press, member, wallet, to_address, amount, line, before_hash, what,
          until_time, calls_json, status, checked_block, result_block,
          result_block_hash, tx_hash, sent_at, finalized, changed_from,
          created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checking', ?, null, null, null, null, 0, null, ?, ?)`,
      )
      .run(
        row.press,
        row.member,
        row.wallet,
        row.to_address,
        row.amount,
        row.line,
        row.before_hash,
        row.what,
        row.until_time,
        row.calls_json,
        row.checked_block,
        row.created_at,
        row.updated_at,
      );

    return this.#toRecord(row);
  }

  /** Re-checks unfinalized sends on view, recovers a missing row if recovery
   * tuple is supplied, and returns the current open/recent send state plus the
   * chain's last payment. */
  async status(input: {
    readonly member: Address;
    readonly wallet: Address;
    readonly press?: string;
    readonly recovery?: CoinSendStatusRecovery;
  }): Promise<CoinSendStatusView> {
    const member = normalizeMember(input.member);
    const wallet = normalizeAddress(input.wallet);
    const pressId =
      input.press === undefined ? undefined : normalizePress(input.press);

    if (input.recovery && !pressId) {
      throw new CoinSendError("press_invalid", 400);
    }

    let recoveredPressId: string | null = null;
    if (pressId) {
      const existing = this.#getByPress(pressId);
      if (!existing && input.recovery) {
        const to = normalizeAddress(input.recovery.to);
        if (to === wallet) throw new CoinSendError("address_invalid", 400);
        if (
          !Number.isSafeInteger(input.recovery.amount) ||
          input.recovery.amount < 1
        ) {
          throw new CoinSendError("amount_invalid", 400);
        }
        await this.#recoverPress({
          member,
          wallet,
          press: pressId,
          to,
          amount: input.recovery.amount,
          recovery: input.recovery,
        });
        recoveredPressId = pressId;
      } else if (existing) {
        if (existing.member !== member || existing.wallet !== wallet) {
          throw new CoinSendError("press_mismatch", 409);
        }
        if (input.recovery) {
          const recTo = normalizeAddress(input.recovery.to);
          const recWhat = normalizeBytes32(input.recovery.what, "invalid_json");
          const recBefore = normalizeBytes32(
            input.recovery.before,
            "invalid_json",
          );
          if (
            recTo !== existing.to_address ||
            input.recovery.amount !== existing.amount ||
            recWhat !== existing.what ||
            recBefore !== existing.before_hash ||
            input.recovery.until !== existing.until_time
          ) {
            throw new CoinSendError("send_fingerprint_mismatch", 400);
          }
        }
      }
    }

    const unfinalized = this.#db
      .prepare(
        "select * from member_sends where (member = ? or wallet = ?) and finalized = 0 order by created_at asc",
      )
      .all(member, wallet) as unknown as MemberSendRow[];
    for (const row of unfinalized) {
      if (row.press === recoveredPressId) continue;
      await this.#evaluateRow(row);
    }

    const requestedRow = pressId ? this.#getByPress(pressId) : null;
    const recentRows = this.#db
      .prepare(
        "select * from member_sends where member = ? and wallet = ? order by created_at desc, rowid desc limit 10",
      )
      .all(member, wallet) as unknown as MemberSendRow[];
    const openRow =
      recentRows.find((r) => r.status === "checking") ??
      (this.#db
        .prepare(
          "select * from member_sends where (member = ? or wallet = ?) and status = 'checking' order by created_at desc limit 1",
        )
        .get(member, wallet) as unknown as MemberSendRow | undefined) ??
      null;

    const headLook = await this.#chain.look(
      this.#contract,
      wallet,
      this.#line,
      zeroHash,
    );
    let last: CoinSendUnseenPayment | null = null;
    if (headLook.last !== zeroHash && headLook.lastAt > 0n) {
      const check = await this.#chain
        .inspectWent(
          this.#contract,
          this.#coin,
          wallet,
          this.#line,
          headLook.last,
          headLook.lastAt,
        )
        .catch(() => null);
      if (check) {
        last = extractUnseenPayment(headLook.last, check, wallet);
      }
    }

    return {
      chainId: this.#chainId,
      contract: this.#contract,
      line: this.#line,
      open: openRow ? this.#toRecord(openRow) : null,
      press: requestedRow ? this.#toRecord(requestedRow) : null,
      recent: recentRows.map((r) => this.#toRecord(r)),
      lastHash: headLook.last,
      last,
    };
  }
}
