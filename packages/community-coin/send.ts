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

/** Default per-pass row cap for background finality re-checks. */
export const COIN_SEND_RECHECK_MAX_ROWS = 25;

/** Default per-pass time budget (ms) for background finality re-checks. */
export const COIN_SEND_RECHECK_MAX_MS = 15_000;

/** Maximum concurrent unfinalized send rows permitted per (member, wallet). */
export const COIN_SEND_MAX_UNFINALIZED_PER_WALLET = 20;

const TRANSFER_TOPIC = keccak256(
  toHex("Transfer(address,address,uint256)"),
).toLowerCase();
const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/i;
const PRESS_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const E18 = 10n ** 18n;

export type CoinSendSettledStatus = "sent" | "not_sent" | "unclear";
export type CoinSendStatus = "checking" | CoinSendSettledStatus;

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
    blockNumber?: bigint,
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
  /** True when the transaction took `what` without a single exact coin transfer. */
  readonly unclear?: boolean;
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
  readonly changedFrom: CoinSendSettledStatus | null;
}

export interface CoinSendRecheckOptions {
  readonly maxRows?: number;
  readonly maxMs?: number;
  readonly shouldYield?: () => boolean;
  readonly nowMs?: () => number;
}

export interface CoinSendRecheckResult {
  readonly checked: number;
  readonly failed: number;
  readonly yielded: boolean;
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
    async look(contract, account, line, what, blockNumber) {
      onlyTest(chainId);
      const [last, lastAt, at, number, time] = await read.readContract({
        address: contract,
        abi: oneAtATimeAbi,
        functionName: "look",
        args: [account, line, what],
        ...(blockNumber !== undefined ? { blockNumber } : {}),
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
  forceUnclear = false,
): CoinSendUnseenPayment {
  if (!forceUnclear && check.ok && check.coinTransfers.length === 1) {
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
    unclear: true,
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
  changed_from: CoinSendSettledStatus | null;
  created_at: number;
  updated_at: number;
}

interface ComputedRowState {
  readonly unchanged: boolean;
  readonly observedBlock: bigint | null;
  readonly status: CoinSendStatus;
  readonly checkedBlock: bigint;
  readonly resultBlock: string | null;
  readonly resultBlockHash: string | null;
  readonly txHash: Hex | null;
  readonly sentAt: number | null;
  readonly finalized: 0 | 1;
}

interface RecheckCursor {
  readonly createdAt: number;
  readonly member: string;
  readonly wallet: string;
  readonly press: string;
}

const MEMBER_SENDS_SCHEMA_SQL = `
create table if not exists member_sends (
  member text not null,
  wallet text not null,
  press text not null,
  to_address text not null,
  amount integer not null check (amount >= 1),
  line text not null,
  before_hash text not null,
  what text not null,
  until_time integer not null check (until_time > 0),
  calls_json text not null,
  status text not null check (status in ('checking', 'sent', 'not_sent', 'unclear')),
  checked_block text not null,
  result_block text,
  result_block_hash text,
  tx_hash text,
  sent_at integer,
  finalized integer not null default 0 check (finalized in (0, 1)),
  changed_from text check (changed_from is null or changed_from in ('sent', 'not_sent', 'unclear')),
  created_at integer not null,
  updated_at integer not null,
  primary key (member, wallet, press),
  unique (member, wallet, what)
) strict;
create index if not exists idx_member_sends_member_wallet
  on member_sends (member, wallet, created_at);
create index if not exists idx_member_sends_unfinalized
  on member_sends (finalized, created_at, member, wallet, press) where finalized = 0;
create table if not exists member_send_heights (
  member text not null,
  wallet text not null,
  max_block text not null,
  updated_at integer not null,
  primary key (member, wallet)
) strict;
`;

const MIGRATE_MEMBER_SENDS_V2_SQL = `
begin immediate;
create table member_sends_v2 (
  member text not null,
  wallet text not null,
  press text not null,
  to_address text not null,
  amount integer not null check (amount >= 1),
  line text not null,
  before_hash text not null,
  what text not null,
  until_time integer not null check (until_time > 0),
  calls_json text not null,
  status text not null check (status in ('checking', 'sent', 'not_sent', 'unclear')),
  checked_block text not null,
  result_block text,
  result_block_hash text,
  tx_hash text,
  sent_at integer,
  finalized integer not null default 0 check (finalized in (0, 1)),
  changed_from text check (changed_from is null or changed_from in ('sent', 'not_sent', 'unclear')),
  created_at integer not null,
  updated_at integer not null,
  primary key (member, wallet, press),
  unique (member, wallet, what)
) strict;
insert into member_sends_v2 (
  member, wallet, press, to_address, amount, line, before_hash, what,
  until_time, calls_json, status, checked_block, result_block,
  result_block_hash, tx_hash, sent_at, finalized, changed_from,
  created_at, updated_at
)
select
  member, wallet, press, to_address, amount, line, before_hash, what,
  until_time, calls_json, status, checked_block, result_block,
  result_block_hash, tx_hash, sent_at, finalized, changed_from,
  created_at, updated_at
from member_sends;
drop table member_sends;
alter table member_sends_v2 rename to member_sends;
commit;
`;

export interface CoinSendBookConfig {
  readonly chainId: number;
  readonly communityId: string;
  readonly contract: Address;
  readonly coin: Address;
  readonly chain: CoinSendChain;
  readonly clock?: () => number;
  /** Optional serializer for short SQLite reads/writes so chain RPC calls run
   * outside the host's common writer queue without racing DB mutations. */
  readonly serialize?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

/** Service-side book for member coin sends backed by OneAtATime.sol.
 * Every rule follows LOST-ANSWER.md (with the 26 December 2026 amendment):
 * - Press keys and every read/write are scoped to (member, wallet, press).
 * - Calls are persisted before being handed out.
 * - Unseen on-chain payments refuse new presses with `payment_unseen` (never
 *   answered from server books on behalf of a device).
 * - Open presses refuse any other press with `payment_open`.
 * - `look` is the sole judge; highest observed block per (member, wallet) is
 *   persisted so press, status, recovery, and post-delivery checks refuse older
 *   answers with `try_again`.
 * - `what` counts as "sent" only with a single matching coin Transfer in the
 *   same transaction; once a non-matching `take` block is finalized it settles
 *   into "unclear" (with its tx kept) so the member confirms it and can send again.
 * - Finality is certified only after asking `look` at the identified finalized
 *   block and judging the receipt there.
 * - Chain RPC calls run outside the common serializer lock. */
export class CoinSendBook {
  readonly #db: DatabaseSync;
  readonly #ownsDb: boolean;
  readonly #chainId: number;
  readonly #line: Hex;
  readonly #contract: Address;
  readonly #coin: Address;
  readonly #chain: CoinSendChain;
  readonly #clock: () => number;
  readonly #serialize: <T>(fn: () => Promise<T> | T) => Promise<T>;
  #recheckCursor: RecheckCursor | null = null;

  constructor(dbOrPath: string | DatabaseSync, config: CoinSendBookConfig) {
    onlyTest(config.chainId);
    onlyTest(config.chain.chainId);
    this.#chainId = config.chainId;
    this.#line = coinSendLine(config.communityId);
    this.#contract = normalizeAddress(config.contract);
    this.#coin = normalizeAddress(config.coin);
    this.#chain = config.chain;
    this.#clock = config.clock ?? (() => Math.floor(Date.now() / 1000));
    this.#serialize =
      config.serialize ?? ((fn) => Promise.resolve().then(fn));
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
    this.#ensureSchema();
  }

  #ensureSchema(): void {
    const existing = this.#db
      .prepare(
        "select sql from sqlite_schema where type = 'table' and name = 'member_sends'",
      )
      .get() as { sql?: string } | undefined;
    if (
      existing?.sql &&
      (!existing.sql.toLowerCase().includes("primary key (member, wallet, press)") ||
        !existing.sql.toLowerCase().includes("'unclear'"))
    ) {
      try {
        this.#db.exec(MIGRATE_MEMBER_SENDS_V2_SQL);
      } catch (error) {
        try {
          this.#db.exec("rollback;");
        } catch {
          // Ignore rollback error if no transaction is active.
        }
        throw error;
      }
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

  #getByPressSync(
    member: Address,
    wallet: Address,
    press: string,
  ): MemberSendRow | null {
    const row = this.#db
      .prepare(
        "select * from member_sends where member = ? and wallet = ? and press = ?",
      )
      .get(member, wallet, press) as unknown as MemberSendRow | undefined;
    return row ?? null;
  }

  #getByWhatSync(
    member: Address,
    wallet: Address,
    what: Hex,
  ): MemberSendRow | null {
    const row = this.#db
      .prepare(
        "select * from member_sends where member = ? and wallet = ? and what = ?",
      )
      .get(member, wallet, what) as unknown as MemberSendRow | undefined;
    return row ?? null;
  }

  #findOpenSync(member: Address, wallet: Address): MemberSendRow | null {
    const row = this.#db
      .prepare(
        "select * from member_sends where (member = ? or wallet = ?) and status = 'checking' order by created_at desc limit 1",
      )
      .get(member, wallet) as unknown as MemberSendRow | undefined;
    return row ?? null;
  }

  #countUnfinalizedSync(member: Address, wallet: Address): number {
    const row = this.#db
      .prepare(
        "select count(*) as n from member_sends where (member = ? or wallet = ?) and finalized = 0",
      )
      .get(member, wallet) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  #maxKnownBlockSync(member: Address, wallet: Address): bigint {
    let best = 0n;
    const heightRows = this.#db
      .prepare(
        "select max_block from member_send_heights where member = ? or wallet = ?",
      )
      .all(member, wallet) as unknown as { max_block: string }[];
    for (const r of heightRows) {
      const n = BigInt(r.max_block);
      if (n > best) best = n;
    }
    const row = this.#db
      .prepare(
        "select checked_block from member_sends where member = ? or wallet = ? order by length(checked_block) desc, checked_block desc limit 1",
      )
      .get(member, wallet) as { checked_block?: string } | undefined;
    if (row?.checked_block) {
      const n = BigInt(row.checked_block);
      if (n > best) best = n;
    }
    return best;
  }

  #recordBlockHeightSync(
    member: Address,
    wallet: Address,
    blockNumber: bigint,
  ): void {
    if (blockNumber <= 0n) return;
    const existing = this.#db
      .prepare(
        "select max_block from member_send_heights where member = ? and wallet = ?",
      )
      .get(member, wallet) as { max_block?: string } | undefined;
    if (existing?.max_block && BigInt(existing.max_block) >= blockNumber) {
      return;
    }
    const now = this.#clock();
    this.#db
      .prepare(
        `insert into member_send_heights (member, wallet, max_block, updated_at)
         values (?, ?, ?, ?)
         on conflict (member, wallet) do update
         set max_block = excluded.max_block, updated_at = excluded.updated_at`,
      )
      .run(member, wallet, String(blockNumber), now);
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

  /** Evaluates a row against a fresh `look` result purely via RPC (outside the
   * SQLite serializer lock):
   * - Never weakens a result from an older block.
   * - Keeps an already-seen "sent" row intact while its block hash is unchanged
   *   or when `blockHash` / `inspectWent` misses transiently.
   * - Certifies finality ONLY after repeating `look` at the identified finalized
   *   block and judging the receipt there.
   * - Settles a finalized non-matching `take` into "unclear" with its tx kept. */
  async #computeRowState(
    row: MemberSendRow,
    look: OneAtATimeLook,
    floorBlock: bigint,
  ): Promise<ComputedRowState> {
    const unchanged = (observedBlock: bigint | null): ComputedRowState => ({
      unchanged: true,
      observedBlock,
      status: row.status,
      checkedBlock: BigInt(row.checked_block),
      resultBlock: row.result_block,
      resultBlockHash: row.result_block_hash,
      txHash: row.tx_hash as Hex | null,
      sentAt: row.sent_at,
      finalized: row.finalized === 1 ? 1 : 0,
    });

    if (look.number < floorBlock) {
      return unchanged(null);
    }

    const wallet = row.wallet as Address;
    const line = row.line as Hex;
    const what = row.what as Hex;
    const to = row.to_address as Address;
    const amount = row.amount;

    let candidateStatus: CoinSendStatus | null = null;
    let resultBlock: string | null = null;
    let resultBlockHash: string | null = null;
    let txHash: Hex | null = null;
    let sentAt: number | null = null;
    let finalized: 0 | 1 = 0;
    let checkedAtBlock: { block: bigint; check: WentTxCheck } | null = null;
    let finalizeMode: "none" | "at" | "not_sent" = "none";
    let candidateAtBlock: bigint | null = null;

    if (look.at > 0n) {
      // Repair 4: if already seen as "sent" at this exact block, check blockHash
      // first; while unchanged, skip inspectWent and never downgrade on transient miss.
      if (
        row.status === "sent" &&
        row.result_block === String(look.at) &&
        row.result_block_hash !== null
      ) {
        const currentHash = await this.#chain.blockHash(look.at);
        if (currentHash === null) {
          return unchanged(look.number);
        }
        if (currentHash === row.result_block_hash) {
          candidateStatus = "sent";
          resultBlock = row.result_block;
          resultBlockHash = row.result_block_hash;
          txHash = row.tx_hash as Hex | null;
          sentAt = row.sent_at;
          finalizeMode = "at";
          candidateAtBlock = look.at;
        }
      }

      if (candidateStatus === null) {
        const check = await this.#chain.inspectWent(
          this.#contract,
          this.#coin,
          wallet,
          line,
          what,
          look.at,
        );
        if (!check) {
          if (row.status === "sent") {
            // Transient event/receipt miss: keep existing "sent" row unchanged.
            return unchanged(look.number);
          }
          candidateStatus = "checking";
        } else {
          checkedAtBlock = { block: look.at, check };
          if (
            check.blockNumber === look.at &&
            matchesExactCoinTransfer(check, wallet, to, amount)
          ) {
            candidateStatus = "sent";
            resultBlock = String(check.blockNumber);
            resultBlockHash = check.blockHash;
            txHash = check.txHash;
            sentAt = check.blockTime;
            finalizeMode = "at";
            candidateAtBlock = check.blockNumber;
          } else {
            // `take` landed without the exact single expected coin transfer.
            // Stay "checking" until the block is final; once final, settle to "unclear".
            candidateStatus = "checking";
            finalizeMode = "at";
            candidateAtBlock = look.at;
          }
        }
      }
    } else if (look.time <= row.until_time) {
      candidateStatus = "checking";
    } else {
      candidateStatus = "not_sent";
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
          resultBlock = row.result_block;
          resultBlockHash = row.result_block_hash;
        }
      }
      if (resultBlock === null) {
        resultBlock = String(look.number);
        resultBlockHash = await this.#chain.blockHash(look.number);
      }
      finalizeMode = "not_sent";
    }

    // Repair 3 & Repair 2: before freezing any row to final, ask `look` at the
    // identified finalized block and judge the receipt there.
    let finalCheckedBlock = look.number;
    if (finalizeMode !== "none") {
      const fin = await this.#chain.finalizedBlock();
      const finEligible =
        fin !== null &&
        (finalizeMode === "at"
          ? candidateAtBlock !== null && fin.number >= candidateAtBlock
          : fin.time > row.until_time);

      if (finEligible && fin) {
        const finCanonicalHash = await this.#chain.blockHash(fin.number);
        if (finCanonicalHash && finCanonicalHash === fin.hash) {
          const finLook = await this.#chain.look(
            this.#contract,
            wallet,
            line,
            what,
            fin.number,
          );
          if (finLook.number === fin.number) {
            if (finLook.number > finalCheckedBlock) {
              finalCheckedBlock = finLook.number;
            }
            if (finLook.at > 0n && finLook.at <= fin.number) {
              const atHash = await this.#chain.blockHash(finLook.at);
              if (atHash) {
                const finCheck =
                  checkedAtBlock &&
                  checkedAtBlock.block === finLook.at &&
                  checkedAtBlock.check.blockHash === atHash
                    ? checkedAtBlock.check
                    : await this.#chain.inspectWent(
                        this.#contract,
                        this.#coin,
                        wallet,
                        line,
                        what,
                        finLook.at,
                      );
                if (
                  finCheck &&
                  finCheck.blockNumber === finLook.at &&
                  finCheck.blockHash === atHash
                ) {
                  if (matchesExactCoinTransfer(finCheck, wallet, to, amount)) {
                    candidateStatus = "sent";
                    resultBlock = String(finCheck.blockNumber);
                    resultBlockHash = finCheck.blockHash;
                    txHash = finCheck.txHash;
                    sentAt = finCheck.blockTime;
                    finalized = 1;
                  } else {
                    // Finalized non-matching `take` -> "unclear" with tx kept.
                    candidateStatus = "unclear";
                    resultBlock = String(finCheck.blockNumber);
                    resultBlockHash = finCheck.blockHash;
                    txHash = finCheck.txHash;
                    sentAt = finCheck.blockTime;
                    finalized = 1;
                  }
                } else if (
                  candidateStatus === "sent" &&
                  resultBlock === String(finLook.at) &&
                  resultBlockHash === atHash
                ) {
                  // Repair 4: already verified at this exact block hash; if
                  // inspectWent missed transiently on finality check, stay
                  // "sent" unfinalized rather than downgrading.
                  finalized = 0;
                }
              }
            } else if (
              finLook.at === 0n &&
              finLook.time > row.until_time &&
              fin.time > row.until_time
            ) {
              candidateStatus = "not_sent";
              resultBlock = String(fin.number);
              resultBlockHash = fin.hash;
              txHash = null;
              sentAt = null;
              finalized = 1;
            }
          }
        }
      }
    }

    return {
      unchanged: false,
      observedBlock: finalCheckedBlock,
      status: candidateStatus,
      checkedBlock: finalCheckedBlock,
      resultBlock,
      resultBlockHash,
      txHash,
      sentAt,
      finalized,
    };
  }

  /** Step 4: `look` is the sole judge. Runs chain RPC outside the common lock,
   * then commits atomically inside the lock with optimistic re-read. */
  async #evaluateRow(row: MemberSendRow): Promise<MemberSendRow> {
    if (row.finalized === 1) return row;
    const snapshot = await this.#serialize(() => {
      const current = this.#getByPressSync(
        row.member as Address,
        row.wallet as Address,
        row.press,
      );
      if (!current) return null;
      const maxKnown = this.#maxKnownBlockSync(
        current.member as Address,
        current.wallet as Address,
      );
      const rowBlock = BigInt(current.checked_block);
      return {
        current,
        floorBlock: maxKnown > rowBlock ? maxKnown : rowBlock,
      };
    });
    if (!snapshot) return row;
    if (snapshot.current.finalized === 1) return snapshot.current;

    const look = await this.#chain.look(
      this.#contract,
      snapshot.current.wallet as Address,
      snapshot.current.line as Hex,
      snapshot.current.what as Hex,
    );
    const computed = await this.#computeRowState(
      snapshot.current,
      look,
      snapshot.floorBlock,
    );

    return await this.#serialize(() => {
      const member = snapshot.current.member as Address;
      const wallet = snapshot.current.wallet as Address;
      if (computed.observedBlock !== null) {
        this.#recordBlockHeightSync(member, wallet, computed.observedBlock);
      }
      const current = this.#getByPressSync(
        member,
        wallet,
        snapshot.current.press,
      );
      if (!current || current.finalized === 1) {
        return current ?? snapshot.current;
      }
      if (computed.unchanged) {
        return current;
      }
      if (BigInt(current.checked_block) > computed.checkedBlock) {
        return current;
      }

      let nextChangedFrom = current.changed_from;
      if (
        (current.status === "sent" || current.status === "not_sent") &&
        computed.status !== current.status
      ) {
        nextChangedFrom = current.status;
      }

      const updatedAt = this.#clock();
      const nextCheckedBlock = String(computed.checkedBlock);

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
           where member = ? and wallet = ? and press = ?`,
        )
        .run(
          computed.status,
          nextCheckedBlock,
          computed.resultBlock,
          computed.resultBlockHash,
          computed.txHash,
          computed.sentAt,
          computed.finalized,
          nextChangedFrom,
          updatedAt,
          current.member,
          current.wallet,
          current.press,
        );

      return {
        ...current,
        status: computed.status,
        checked_block: nextCheckedBlock,
        result_block: computed.resultBlock,
        result_block_hash: computed.resultBlockHash,
        tx_hash: computed.txHash,
        sent_at: computed.sentAt,
        finalized: computed.finalized,
        changed_from: nextChangedFrom,
        updated_at: updatedAt,
      };
    });
  }

  /** Step 2 recovery when a return lost the row: verifies the exact fingerprint,
   * inspects the chain BEFORE writing any SQLite row, refuses far-future `until`,
   * answers finalized `not_sent` without inserting a row, and enforces the single
   * open-press rule when the recovered row would be "checking". */
  async #recoverPress(input: {
    readonly member: Address;
    readonly wallet: Address;
    readonly press: string;
    readonly to: Address;
    readonly amount: number;
    readonly recovery: CoinSendRecovery;
  }): Promise<CoinSendRecord> {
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

    const pre = await this.#serialize(() => {
      const existingByPress = this.#getByPressSync(
        input.member,
        input.wallet,
        input.press,
      );
      if (existingByPress) {
        if (
          existingByPress.to_address !== input.to ||
          existingByPress.amount !== input.amount ||
          existingByPress.what !== what ||
          existingByPress.before_hash !== before ||
          existingByPress.until_time !== input.recovery.until
        ) {
          throw new CoinSendError("send_fingerprint_mismatch", 400);
        }
        return { existingByPress, minBlock: 0n };
      }
      const existingByWhat = this.#getByWhatSync(
        input.member,
        input.wallet,
        what,
      );
      if (existingByWhat) {
        throw new CoinSendError("press_mismatch", 409);
      }
      return {
        existingByPress: null,
        minBlock: this.#maxKnownBlockSync(input.member, input.wallet),
      };
    });

    if (pre.existingByPress) {
      const checked = await this.#evaluateRow(pre.existingByPress);
      return this.#toRecord(checked);
    }

    // Look at the chain BEFORE writing any row into SQLite.
    const look = await this.#chain.look(
      this.#contract,
      input.wallet,
      this.#line,
      what,
    );
    if (look.number < pre.minBlock) {
      throw new CoinSendError("try_again", 503);
    }
    if (
      look.at === 0n &&
      input.recovery.until > look.time + COIN_SEND_WINDOW_SECONDS
    ) {
      throw new CoinSendError("invalid_json", 400);
    }

    const now = this.#clock();
    const probeRow: MemberSendRow = {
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
    const computed = await this.#computeRowState(probeRow, look, pre.minBlock);
    const settledRow: MemberSendRow = {
      ...probeRow,
      status: computed.status,
      checked_block: String(computed.checkedBlock),
      result_block: computed.resultBlock,
      result_block_hash: computed.resultBlockHash,
      tx_hash: computed.txHash,
      sent_at: computed.sentAt,
      finalized: computed.finalized,
      changed_from: null,
    };

    // Finalized "not_sent" is answered directly without writing a row.
    if (settledRow.status === "not_sent" && settledRow.finalized === 1) {
      await this.#serialize(() => {
        if (computed.observedBlock !== null) {
          this.#recordBlockHeightSync(
            input.member,
            input.wallet,
            computed.observedBlock,
          );
        }
      });
      return this.#toRecord(settledRow);
    }

    const stored = await this.#serialize(() => {
      if (computed.observedBlock !== null) {
        this.#recordBlockHeightSync(
          input.member,
          input.wallet,
          computed.observedBlock,
        );
      }
      const existingNow = this.#getByPressSync(
        input.member,
        input.wallet,
        input.press,
      );
      if (existingNow) {
        if (
          existingNow.to_address !== input.to ||
          existingNow.amount !== input.amount ||
          existingNow.what !== what ||
          existingNow.before_hash !== before ||
          existingNow.until_time !== input.recovery.until
        ) {
          throw new CoinSendError("send_fingerprint_mismatch", 400);
        }
        return existingNow;
      }
      if (this.#getByWhatSync(input.member, input.wallet, what)) {
        throw new CoinSendError("press_mismatch", 409);
      }
      if (settledRow.status === "checking") {
        const openRow = this.#findOpenSync(input.member, input.wallet);
        if (openRow) {
          throw new CoinSendError("payment_open", 409, {
            open: this.#toRecord(openRow),
          });
        }
      }
      if (
        settledRow.finalized === 0 &&
        this.#countUnfinalizedSync(input.member, input.wallet) >=
          COIN_SEND_MAX_UNFINALIZED_PER_WALLET
      ) {
        throw new CoinSendError("try_again", 503);
      }

      const ts = this.#clock();
      const toInsert: MemberSendRow = {
        ...settledRow,
        created_at: ts,
        updated_at: ts,
      };
      this.#db
        .prepare(
          `insert into member_sends(
            member, wallet, press, to_address, amount, line, before_hash, what,
            until_time, calls_json, status, checked_block, result_block,
            result_block_hash, tx_hash, sent_at, finalized, changed_from,
            created_at, updated_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?)`,
        )
        .run(
          toInsert.member,
          toInsert.wallet,
          toInsert.press,
          toInsert.to_address,
          toInsert.amount,
          toInsert.line,
          toInsert.before_hash,
          toInsert.what,
          toInsert.until_time,
          toInsert.calls_json,
          toInsert.status,
          toInsert.checked_block,
          toInsert.result_block,
          toInsert.result_block_hash,
          toInsert.tx_hash,
          toInsert.sent_at,
          toInsert.finalized,
          toInsert.created_at,
          toInsert.updated_at,
        );
      return toInsert;
    });

    return this.#toRecord(stored);
  }

  async #resolveUnseen(
    member: Address,
    wallet: Address,
    last: Hex,
    lastAt: bigint,
  ): Promise<CoinSendUnseenPayment | null> {
    if (last === zeroHash) return null;
    if (lastAt <= 0n) {
      throw new CoinSendError("try_again", 503);
    }
    const knownRow = await this.#serialize(() =>
      this.#getByWhatSync(member, wallet, last),
    );
    const check = await this.#chain.inspectWent(
      this.#contract,
      this.#coin,
      wallet,
      this.#line,
      last,
      lastAt,
    );
    if (!check) {
      if (knownRow?.status === "unclear" && knownRow.tx_hash) {
        return {
          what: last,
          to: null,
          amount: null,
          at: knownRow.sent_at ?? knownRow.updated_at,
          txHash: knownRow.tx_hash as Hex,
          blockNumber: knownRow.result_block ?? String(lastAt),
          unclear: true,
        };
      }
      throw new CoinSendError("try_again", 503);
    }
    return extractUnseenPayment(
      last,
      check,
      wallet,
      knownRow?.status === "unclear",
    );
  }

  async recheckUnfinalizedFor(
    member: Address,
    wallet: Address,
  ): Promise<CoinSendRecord[]> {
    const m = normalizeMember(member);
    const w = normalizeAddress(wallet);
    const rows = await this.#serialize(
      () =>
        this.#db
          .prepare(
            "select * from member_sends where (member = ? or wallet = ?) and finalized = 0 order by created_at asc, member asc, wallet asc, press asc",
          )
          .all(m, w) as unknown as MemberSendRow[],
    );
    const updated: CoinSendRecord[] = [];
    for (const row of rows) {
      updated.push(this.#toRecord(await this.#evaluateRow(row)));
    }
    return updated;
  }

  /** Bounded periodic finality pass:
   * - Fetches one page after the saved cursor inside the lock, then evaluates
   *   each row with RPC outside the lock.
   * - Isolates each row so one provider failure never aborts the pass.
   * - Stops on row cap, time budget, or `shouldYield` (member request or close)
   *   and resumes on the next pass where it stopped. */
  async recheckAllUnfinalized(
    options: CoinSendRecheckOptions = {},
  ): Promise<CoinSendRecheckResult> {
    const maxRows = Math.max(
      1,
      options.maxRows ?? COIN_SEND_RECHECK_MAX_ROWS,
    );
    const maxMs = Math.max(1, options.maxMs ?? COIN_SEND_RECHECK_MAX_MS);
    const nowMs = options.nowMs ?? Date.now;
    const shouldYield = options.shouldYield;

    if (shouldYield?.()) {
      return { checked: 0, failed: 0, yielded: true };
    }

    const page = await this.#serialize(() => {
      const fetchFromStart = () =>
        this.#db
          .prepare(
            `select * from member_sends
             where finalized = 0
             order by created_at asc, member asc, wallet asc, press asc
             limit ?`,
          )
          .all(maxRows + 1) as unknown as MemberSendRow[];

      let rows: MemberSendRow[];
      if (this.#recheckCursor) {
        const c = this.#recheckCursor;
        rows = this.#db
          .prepare(
            `select * from member_sends
             where finalized = 0
               and (created_at, member, wallet, press) > (?, ?, ?, ?)
             order by created_at asc, member asc, wallet asc, press asc
             limit ?`,
          )
          .all(c.createdAt, c.member, c.wallet, c.press, maxRows + 1) as unknown as MemberSendRow[];
        if (rows.length === 0) {
          this.#recheckCursor = null;
          rows = fetchFromStart();
        }
      } else {
        rows = fetchFromStart();
      }
      return {
        batch: rows.slice(0, maxRows),
        hasMoreAfterSlice: rows.length > maxRows,
      };
    });

    if (page.batch.length === 0) {
      this.#recheckCursor = null;
      return { checked: 0, failed: 0, yielded: false };
    }

    const startedAt = nowMs();
    let checked = 0;
    let failed = 0;
    let yielded = false;
    let processed = 0;

    for (const row of page.batch) {
      if (shouldYield?.()) {
        yielded = true;
        break;
      }
      if (processed > 0 && nowMs() - startedAt >= maxMs) {
        yielded = true;
        break;
      }
      try {
        await this.#evaluateRow(row);
        checked++;
      } catch {
        failed++;
      }
      processed++;
      this.#recheckCursor = {
        createdAt: row.created_at,
        member: row.member,
        wallet: row.wallet,
        press: row.press,
      };
    }

    if (!yielded && !page.hasMoreAfterSlice) {
      this.#recheckCursor = null;
    }

    return { checked, failed, yielded };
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
    const existing = await this.#serialize(() =>
      this.#getByPressSync(member, wallet, pressId),
    );
    if (existing) {
      if (existing.to_address !== to || existing.amount !== input.amount) {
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
    // verify fingerprint, check the chain BEFORE storing, and go to step 4.
    if (input.recovery) {
      return await this.#recoverPress({
        member,
        wallet,
        press: pressId,
        to,
        amount: input.amount,
        recovery: input.recovery,
      });
    }

    // Step 1: re-check all unfinalized rows first so an expired or landed press
    // settles before deciding whether another press is still open.
    await this.recheckUnfinalizedFor(member, wallet);
    const preCheck = await this.#serialize(() => {
      const openRow = this.#findOpenSync(member, wallet);
      if (openRow) {
        throw new CoinSendError("payment_open", 409, {
          open: this.#toRecord(openRow),
        });
      }
      if (
        this.#countUnfinalizedSync(member, wallet) >=
        COIN_SEND_MAX_UNFINALIZED_PER_WALLET
      ) {
        throw new CoinSendError("try_again", 503);
      }
      return { minBlock: this.#maxKnownBlockSync(member, wallet) };
    });

    // Step 3: new press. Check chain `last` against this device's `seen`,
    // refusing any answer older than the highest block seen for (member, wallet).
    const firstLook = await this.#chain.look(
      this.#contract,
      wallet,
      this.#line,
      zeroHash,
    );
    if (firstLook.number < preCheck.minBlock) {
      throw new CoinSendError("try_again", 503);
    }
    await this.#serialize(() => {
      this.#recordBlockHeightSync(member, wallet, firstLook.number);
    });
    if (firstLook.last !== seen) {
      const unseen = await this.#resolveUnseen(
        member,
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
      const minAfterDelivery = await this.#serialize(() => {
        const known = this.#maxKnownBlockSync(member, wallet);
        return known > firstLook.number ? known : firstLook.number;
      });
      const freshLook = await this.#chain.look(
        this.#contract,
        wallet,
        this.#line,
        zeroHash,
      );
      if (freshLook.number < minAfterDelivery) {
        throw new CoinSendError("try_again", 503);
      }
      await this.#serialize(() => {
        this.#recordBlockHeightSync(member, wallet, freshLook.number);
      });
      if (freshLook.last !== seen) {
        const unseen = await this.#resolveUnseen(
          member,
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

    // Store exact calls atomically BEFORE handing them out, re-checking
    // single-open-press and monotonic block invariants inside the lock.
    const persisted = await this.#serialize(() => {
      const existingNow = this.#getByPressSync(member, wallet, pressId);
      if (existingNow) {
        if (existingNow.to_address !== to || existingNow.amount !== input.amount) {
          throw new CoinSendError("press_mismatch", 409);
        }
        return existingNow;
      }
      const openNow = this.#findOpenSync(member, wallet);
      if (openNow) {
        throw new CoinSendError("payment_open", 409, {
          open: this.#toRecord(openNow),
        });
      }
      if (this.#maxKnownBlockSync(member, wallet) > activeLook.number) {
        throw new CoinSendError("try_again", 503);
      }
      if (this.#getByWhatSync(member, wallet, what)) {
        throw new CoinSendError("try_again", 503);
      }
      if (
        this.#countUnfinalizedSync(member, wallet) >=
        COIN_SEND_MAX_UNFINALIZED_PER_WALLET
      ) {
        throw new CoinSendError("try_again", 503);
      }

      this.#recordBlockHeightSync(member, wallet, activeLook.number);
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
      this.#db
        .prepare(
          `insert into member_sends(
            member, wallet, press, to_address, amount, line, before_hash, what,
            until_time, calls_json, status, checked_block, result_block,
            result_block_hash, tx_hash, sent_at, finalized, changed_from,
            created_at, updated_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checking', ?, null, null, null, null, 0, null, ?, ?)`,
        )
        .run(
          row.member,
          row.wallet,
          row.press,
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
      return row;
    });

    return this.#toRecord(persisted);
  }

  /** Re-checks unfinalized sends on view, recovers a missing row if recovery
   * tuple is supplied, and returns the current open/recent send state plus the
   * chain's last payment (refusing an older block with `try_again`). */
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
    let recoveredRecord: CoinSendRecord | null = null;
    if (pressId) {
      const existing = await this.#serialize(() =>
        this.#getByPressSync(member, wallet, pressId),
      );
      if (!existing && input.recovery) {
        const to = normalizeAddress(input.recovery.to);
        if (to === wallet) throw new CoinSendError("address_invalid", 400);
        if (
          !Number.isSafeInteger(input.recovery.amount) ||
          input.recovery.amount < 1
        ) {
          throw new CoinSendError("amount_invalid", 400);
        }
        recoveredRecord = await this.#recoverPress({
          member,
          wallet,
          press: pressId,
          to,
          amount: input.recovery.amount,
          recovery: input.recovery,
        });
        recoveredPressId = pressId;
      } else if (existing && input.recovery) {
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

    const unfinalized = await this.#serialize(
      () =>
        this.#db
          .prepare(
            "select * from member_sends where (member = ? or wallet = ?) and finalized = 0 order by created_at asc, member asc, wallet asc, press asc",
          )
          .all(member, wallet) as unknown as MemberSendRow[],
    );
    for (const row of unfinalized) {
      if (
        recoveredPressId !== null &&
        row.member === member &&
        row.wallet === wallet &&
        row.press === recoveredPressId
      ) {
        continue;
      }
      await this.#evaluateRow(row);
    }

    const stateSnapshot = await this.#serialize(() => {
      const requestedRow = pressId
        ? this.#getByPressSync(member, wallet, pressId)
        : null;
      const recentRows = this.#db
        .prepare(
          "select * from member_sends where member = ? and wallet = ? order by created_at desc, rowid desc limit 10",
        )
        .all(member, wallet) as unknown as MemberSendRow[];
      const openRow =
        recentRows.find((r) => r.status === "checking") ??
        this.#findOpenSync(member, wallet);
      const minBlock = this.#maxKnownBlockSync(member, wallet);
      return { requestedRow, recentRows, openRow, minBlock };
    });

    const headLook = await this.#chain.look(
      this.#contract,
      wallet,
      this.#line,
      zeroHash,
    );
    if (headLook.number < stateSnapshot.minBlock) {
      throw new CoinSendError("try_again", 503);
    }
    await this.#serialize(() => {
      this.#recordBlockHeightSync(member, wallet, headLook.number);
    });

    let last: CoinSendUnseenPayment | null = null;
    if (headLook.last !== zeroHash && headLook.lastAt > 0n) {
      const knownLastRow = await this.#serialize(() =>
        this.#getByWhatSync(member, wallet, headLook.last),
      );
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
        last = extractUnseenPayment(
          headLook.last,
          check,
          wallet,
          knownLastRow?.status === "unclear",
        );
      } else if (knownLastRow?.status === "unclear" && knownLastRow.tx_hash) {
        last = {
          what: headLook.last,
          to: null,
          amount: null,
          at: knownLastRow.sent_at ?? knownLastRow.updated_at,
          txHash: knownLastRow.tx_hash as Hex,
          blockNumber: knownLastRow.result_block ?? String(headLook.lastAt),
          unclear: true,
        };
      }
    }

    return {
      chainId: this.#chainId,
      contract: this.#contract,
      line: this.#line,
      open: stateSnapshot.openRow
        ? this.#toRecord(stateSnapshot.openRow)
        : null,
      press: stateSnapshot.requestedRow
        ? this.#toRecord(stateSnapshot.requestedRow)
        : recoveredRecord,
      recent: stateSnapshot.recentRows.map((r) => this.#toRecord(r)),
      lastHash: headLook.last,
      last,
    };
  }
}
