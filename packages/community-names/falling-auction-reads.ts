import {
  BlockNotFoundError, decodeEventLog, getAddress, numberToHex, toEventSelector, zeroAddress,
  type Address, type Hex, type RpcLog,
} from "viem";
import {
  LOT_STATUS, readLotOnChain, sharedFallingAuctionV5Abi as abi, verifyFallingAuctionContract,
  type OnChainLot, type VerifiedV5Source,
} from "./falling-auction-evidence.ts";
import { requireV4 } from "./v4-codec.ts";
import type { PinnedV4Reader } from "./v4-source.ts";

export type FallingCursor = { nextId: bigint; number: bigint; hash: Hex; timestamp: bigint };

async function pageReader(safe: PinnedV4Reader, cursor: FallingCursor | null): Promise<PinnedV4Reader> {
  if (!cursor) return safe;
  requireV4(cursor.number <= safe.block.number && cursor.timestamp <= safe.block.timestamp, "auction_pin_changed");
  const header = await safe.client.getBlock({ blockNumber: cursor.number }).catch(error => {
    if (error instanceof BlockNotFoundError) return null;
    throw error;
  });
  requireV4(header && header.hash === cursor.hash && header.number === cursor.number && header.timestamp === cursor.timestamp, "auction_pin_changed");
  // Inherit the verified reader's transport and EIP-1898 methods. Only this
  // page uses the historical block. The original safe reader still runs finish().
  const block = Object.freeze({ tag: "safe", number: header.number, hash: header.hash, timestamp: header.timestamp, parentHash: header.parentHash });
  return Object.create(safe, { block: { value: block } });
}

const events = abi.filter(item => item.type === "event");
const selectors = events.map(event => toEventSelector(event));
const created = toEventSelector(events.find(event => event.name === "LotCreated")!);

async function pageLogs(reader: PinnedV4Reader, auction: Address, deployment: bigint, lots: OnChainLot[]) {
  if (!lots.length) return [];
  const to = reader.block.number, from = to - deployment < 10_000n ? deployment : to - 9_999n;
  const ids = lots.map(lot => numberToHex(lot.lotId, { size: 32 }));
  const logs = await reader.client.request({ method: "eth_getLogs", params: [{
    address: auction, fromBlock: numberToHex(from), toBlock: numberToHex(to), topics: [selectors, ids],
  }] } as never) as RpcLog[];
  requireV4(logs.length <= 2 * lots.length, "auction_history_limit");
  for (const log of logs) {
    requireV4(!log.removed && getAddress(log.address) === auction && log.blockNumber && log.blockHash &&
      log.transactionHash && log.transactionIndex && log.logIndex && selectors.includes(log.topics[0]!) &&
      ids.includes(log.topics[1]!) && BigInt(log.blockNumber) >= from && BigInt(log.blockNumber) <= to, "auction_log_mismatch");
  }
  return logs;
}

// A log search is only a hint. Check its position, payload and successful
// receipt against the canonical block before using a date or buyer.
async function verifiedEvent(reader: PinnedV4Reader, auction: Address, logs: RpcLog[]) {
  if (logs.length !== 1) return null;
  const [log] = logs;
  const blockNumber = BigInt(log.blockNumber!), index = Number(log.transactionIndex);
  const [header, receipt] = await Promise.all([
    reader.client.getBlock({ blockNumber }),
    reader.client.getTransactionReceipt({ hash: log.transactionHash! }),
  ]);
  const pin = reader.block;
  if (blockNumber === pin.number && (header.hash !== pin.hash || header.timestamp !== pin.timestamp ||
      (pin.parentHash && header.parentHash !== pin.parentHash))) return null;
  if (blockNumber + 1n === pin.number && pin.parentHash && header.hash !== pin.parentHash) return null;
  if (header.number !== blockNumber || header.hash !== log.blockHash || header.timestamp > pin.timestamp ||
      header.transactions[index] !== log.transactionHash || receipt.transactionHash !== log.transactionHash ||
      receipt.blockHash !== header.hash || receipt.blockNumber !== blockNumber || receipt.transactionIndex !== index ||
      receipt.status !== "success") return null;
  const matches = receipt.logs.filter(row => row.logIndex === Number(log.logIndex));
  const [row] = matches;
  if (matches.length !== 1 || row.removed || getAddress(row.address) !== auction || row.blockHash !== header.hash ||
      row.blockNumber !== blockNumber || row.transactionHash !== log.transactionHash || row.transactionIndex !== index ||
      row.data !== log.data || row.topics.length !== log.topics.length || row.topics.some((topic, i) => topic !== log.topics[i])) return null;
  const decoded = decodeEventLog({ abi, topics: row.topics, data: row.data, strict: true });
  return { name: decoded.eventName, blockNumber, blockHash: header.hash, parentHash: header.parentHash,
    timestamp: header.timestamp, tx: receipt.transactionHash, transactionIndex: index, logIndex: row.logIndex,
    args: decoded.args as unknown as {
      namespaceId: Hex; labelHash: Hex; lotHash: Hex; buyer: Address; recipient: Address;
      price: bigint; years_: number; annualRenewalPrice: bigint; royaltyBps: number;
    } };
}

type VerifiedEvent = NonNullable<Awaited<ReturnType<typeof verifiedEvent>>>;

// Cancellation may precede the scheduled start, but never the creation event.
function followsCreation(creation: VerifiedEvent, completion: VerifiedEvent) {
  if (completion.timestamp < creation.timestamp || completion.blockNumber < creation.blockNumber) return false;
  if (completion.blockNumber === creation.blockNumber) {
    return completion.blockHash === creation.blockHash && completion.timestamp === creation.timestamp &&
      completion.transactionIndex >= creation.transactionIndex && completion.logIndex > creation.logIndex;
  }
  return completion.blockNumber !== creation.blockNumber + 1n || completion.parentHash === creation.blockHash;
}

function validSale(lot: OnChainLot, event: VerifiedEvent) {
  const { args, timestamp } = event;
  if (event.name !== "LotSettled" || lot.status !== LOT_STATUS.Settled || timestamp < lot.startTime || timestamp > lot.endTime) return false;
  const price = lot.startPrice - (lot.startPrice - lot.floorPrice) * (timestamp - lot.startTime) / (lot.endTime - lot.startTime);
  return args.namespaceId === lot.namespaceId && args.labelHash === lot.labelHash && args.years_ === lot.years &&
    args.buyer !== zeroAddress && args.recipient !== zeroAddress && args.price === price &&
    args.annualRenewalPrice <= lot.maxRenewalPrice && args.royaltyBps <= lot.maxRoyaltyBps;
}

async function lotHistory(reader: PinnedV4Reader, auction: Address, lot: OnChainLot, logs: RpcLog[]) {
  const rows = logs.filter(log => BigInt(log.topics[1]!) === lot.lotId);
  const [creation, completion] = await Promise.all([
    verifiedEvent(reader, auction, rows.filter(log => log.topics[0] === created)).catch(() => null),
    verifiedEvent(reader, auction, rows.filter(log => log.topics[0] !== created)).catch(() => null),
  ]);
  const listed = creation && creation.args.lotHash === lot.lotHash && creation.args.namespaceId === lot.namespaceId &&
    creation.args.labelHash === lot.labelHash;
  const terminal = listed && completion && !followsCreation(creation, completion) ? null : completion;
  const sale = terminal && validSale(lot, terminal);
  const cancelled = lot.status === LOT_STATUS.Cancelled && terminal?.name === "LotCancelled";
  return {
    createdBlockNumber: listed ? creation.blockNumber : null, createdTxHash: listed ? creation.tx : null,
    completedAt: terminal && (sale || cancelled) ? terminal.timestamp : null, actualBuyer: terminal && sale ? getAddress(terminal.args.buyer) : null,
  };
}

export async function fallingAuctionPage(
  source: VerifiedV5Source, address: Address, tlds: ReadonlyMap<Hex, { tld: string; enrollmentEpoch: number }>,
  limit: number, cursor: FallingCursor | null, maxAgeSeconds: number,
) {
  requireV4(Number.isInteger(limit) && limit >= 1 && limit <= 20, "invalid_limit");
  const reader = await pageReader(source.reader, cursor);
  const deployment = BigInt(source.source.deployment.blockNumber);
  const checkAge = () => requireV4(source.checkTime() - reader.block.timestamp <= BigInt(maxAgeSeconds), "auction_pin_changed");
  checkAge();
  requireV4(reader.block.number >= deployment, "auction_pin_changed");
  const contract = await verifyFallingAuctionContract({ ...source, reader }, address);
  const { auction } = contract;
  const newest = tlds.size ? await reader.read(auction, abi, "nextLotId") as bigint : 0n;
  let id = cursor?.nextId ?? newest;
  requireV4(id <= newest, "auction_pin_changed");
  // Bound work by IDs scanned even when the filter matches nothing. Keep
  // the descending order independent of RPC completion order.
  const ids = [];
  while (ids.length < limit && id > 0n) ids.push(id--);
  const readLot = async (id: bigint) => {
    const { lot, currentPrice } = await readLotOnChain(reader, auction, id);
    const enrollment = tlds.get(lot.namespaceId);
    if (lot.status === LOT_STATUS.None || !enrollment) return null;
    requireV4(Object.values(LOT_STATUS).includes(lot.status), "invalid_lot_status");
    const hash = await reader.read(auction, abi, "lotHash", [id]);
    requireV4(hash === lot.lotHash, "lot_mismatch");
    const lotState = lot.status === LOT_STATUS.Settled ? "sold" : lot.status === LOT_STATUS.Cancelled ? "cancelled"
      : reader.block.timestamp > lot.endTime ? "not_sold" : "active";
    return { ...lot, currentPrice, lotState, tld: enrollment.tld, enrollmentEpoch: enrollment.enrollmentEpoch };
  };
  const page = [];
  for (let i = 0; i < ids.length; i += 4) {
    const batch = await Promise.all(ids.slice(i, i + 4).map(readLot));
    for (const lot of batch) if (lot) page.push(lot);
  }
  const logs = await pageLogs(reader, auction, deployment, page).catch(() => []);
  const lots = [];
  for (let i = 0; i < page.length; i += 2) {
    const batch = page.slice(i, i + 2);
    lots.push(...await Promise.all(batch.map(async lot => ({ ...lot, ...await lotHistory(reader, auction, lot, logs) }))));
  }
  if (cursor) await pageReader(source.reader, cursor);
  await source.finish();
  checkAge();
  return { ...contract, checkedBlock: reader.block, lots, nextId: id };
}
