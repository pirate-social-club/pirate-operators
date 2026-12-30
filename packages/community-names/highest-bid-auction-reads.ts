import {
  decodeEventLog, decodeFunctionResult, encodeFunctionData, getAddress, numberToHex, pad, toEventSelector,
  type Abi, type Address, type Hex, type RpcLog,
} from "viem";
import {
  displayHighestBidLot, LOT_STATUS, readHighestBidLot, sharedHighestBidAuctionV5Abi as abi, verifyHighestBidAuctionContract,
  type OnChainHighestBidLot, type VerifiedV5Source,
} from "./highest-bid-auction-evidence.ts";
import { requireV4 } from "./v4-codec.ts";
import type { PinnedV4Reader } from "./v4-source.ts";

type Reader = Pick<PinnedV4Reader, "block" | "client" | "read" | "getCode">;
export type AuctionCursor = { nextId: bigint; number: bigint; hash: Hex };

// A continuation may be older than today's safe head. Verify the old header
// against that head and address every contract read by its canonical hash.
async function pageReader(safe: PinnedV4Reader, cursor: AuctionCursor | null): Promise<Reader> {
  if (!cursor) return safe;
  requireV4(cursor.number <= safe.block.number, "auction_pin_changed");
  const header = await safe.client.getBlock({ blockNumber: cursor.number });
  requireV4(header.hash === cursor.hash && header.number === cursor.number && header.timestamp <= safe.block.timestamp, "auction_pin_changed");
  const pin = { blockHash: cursor.hash, requireCanonical: true };
  return {
    client: safe.client,
    block: { tag: "safe", number: cursor.number, hash: cursor.hash, timestamp: header.timestamp, parentHash: header.parentHash },
    getCode: (address) => safe.client.request({ method: "eth_getCode", params: [address, pin] } as never) as Promise<Hex>,
    async read(to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) {
      const data = encodeFunctionData({ abi, functionName, args });
      const result = await safe.client.request({ method: "eth_call", params: [{ to, data }, pin] } as never) as Hex;
      return decodeFunctionResult({ abi, functionName, data: result });
    },
  };
}

const selectors = new Map(abi.filter((item) => item.type === "event").map((event) => [event.name, toEventSelector(event)]));
type Event = {
  name: string; timestamp: bigint; tx: Hex; args: {
    lotId: bigint; bidder: Address; amount: bigint; price: bigint; tokenId: bigint;
  };
};

async function pageEvents(reader: Reader, auction: Address, deployment: bigint, lots: OnChainHighestBidLot[], wallet: Address | null) {
  const to = reader.block.number, from = to - deployment < 10_000n ? deployment : to - 9_999n;
  const ids = lots.map((lot) => numberToHex(lot.lotId, { size: 32 }));
  const logs = async (names: string[], ...topics: (Hex | Hex[] | null)[]) => {
    const filter = [names.map((name) => selectors.get(name)!), ...topics];
    const result = await reader.client.request({ method: "eth_getLogs", params: [{
      address: auction, fromBlock: numberToHex(from), toBlock: numberToHex(to), topics: filter,
    }] } as never) as RpcLog[];
    requireV4(result.length <= 128, "auction_history_limit");
    for (const log of result) {
      requireV4(!log.removed && getAddress(log.address) === auction && log.blockNumber && log.blockHash && log.logIndex && log.transactionHash && log.transactionIndex &&
        BigInt(log.blockNumber) >= from && BigInt(log.blockNumber) <= to &&
        filter.every((topic, i) => topic === null || (Array.isArray(topic) ? topic.includes(log.topics[i]) : topic === log.topics[i])),
      "auction_log_mismatch");
    }
    return result;
  };
  const bidder = wallet && pad(wallet.toLowerCase() as Hex, { size: 32 });
  // An outbid on another page can replace a swept credit with the same amount.
  // Include those lots in the bounded evidence query, never in the returned page.
  const [activity, claims] = await Promise.all([
    bidder ? logs(["BidPlaced", "LotRefunded", "RefundPaid", "RefundCredited"], null, bidder) : [],
    bidder ? logs(["RefundClaimed"], bidder) : [],
  ]);
  const tracked = new Set(ids);
  for (const log of activity) tracked.add(log.topics[1]!);
  const history = await logs(["LotCancelled", "LotSettled", "LotRefunded", "BidPlaced"], [...tracked]);
  // Both queries must report the same wallet bids and expiries, including on
  // filtered-out lots. Compare the raw events before discarding duplicate copies.
  if (bidder) {
    const overlap = (rows: RpcLog[]) => rows
      .filter((log) => log.topics[2] === bidder &&
        (log.topics[0] === selectors.get("BidPlaced") || log.topics[0] === selectors.get("LotRefunded")))
      .map((log) => JSON.stringify([log.blockHash, log.blockNumber, log.transactionHash, log.transactionIndex,
        log.logIndex, log.topics, log.data]))
      .sort();
    const walletLogs = overlap(activity), lotLogs = overlap(history);
    requireV4(walletLogs.length === lotLogs.length && walletLogs.every((log, i) => log === lotLogs[i]), "auction_log_mismatch");
  }
  const payments = activity.filter((log) => log.topics[0] === selectors.get("RefundPaid") || log.topics[0] === selectors.get("RefundCredited"));
  const rows = [...history, ...payments, ...claims];
  const heights = [...new Set(rows.map((r) => BigInt(r.blockNumber!)))];
  requireV4(heights.length <= 64, "auction_history_limit");
  const headers = new Map<bigint, { hash: Hex; timestamp: bigint; transactions: readonly Hex[] }>();
  for (let i = 0; i < heights.length; i += 8) {
    await Promise.all(heights.slice(i, i + 8).map(async (blockNumber) => {
      const header = await reader.client.getBlock({ blockNumber });
      requireV4(header.number === blockNumber && header.timestamp <= reader.block.timestamp, "auction_log_mismatch");
      headers.set(blockNumber, header);
    }));
  }
  rows.sort((a, b) => Number(BigInt(a.blockNumber!) - BigInt(b.blockNumber!) || BigInt(a.logIndex!) - BigInt(b.logIndex!)));
  return rows.map((log, i): Event => {
    const header = headers.get(BigInt(log.blockNumber!))!;
    requireV4(header.hash === log.blockHash && header.transactions[Number(log.transactionIndex)] === log.transactionHash &&
      !(i && rows[i - 1].blockHash === log.blockHash && rows[i - 1].logIndex === log.logIndex),
      "auction_log_mismatch");
    const decoded = decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
    return { name: decoded.eventName!, tx: log.transactionHash!, timestamp: header.timestamp, args: decoded.args as unknown as Event["args"] };
  });
}

const unknown = { status: "unknown" } as const;
type Refund = { pendingAmount: bigint; collectedAmount: bigint; lastPaidAmount: bigint | null; expiredBidAmount?: bigint };
function walletRefunds(lots: OnChainHighestBidLot[], wallet: Address, pending: bigint, events: Event[]) {
  const refunds = new Map<bigint, Refund>();
  const bids = new Map<bigint, Event[]>();
  const payments = events.filter((e) => e.name === "RefundPaid" || e.name === "RefundCredited");
  const expiries = events.filter((e) => e.name === "LotRefunded" && getAddress(e.args.bidder) === wallet);
  const matches = (payment: Event, event: Event) => payment.tx === event.tx && payment.args.lotId === event.args.lotId;
  const refundFor = (id: bigint) => {
    if (!refunds.has(id)) refunds.set(id, { pendingAmount: 0n, collectedAmount: 0n, lastPaidAmount: null });
    return refunds.get(id)!;
  };

  let outstanding = 0n;
  for (const event of events) {
    const { name, args } = event;
    if (name === "BidPlaced") {
      const history = bids.get(args.lotId) ?? [];
      const prior = history.at(-1);
      if (prior && getAddress(prior.args.bidder) === wallet) {
        const outbid = payments.filter((p) => matches(p, event));
        if (outbid.length !== 1 || outbid[0].args.amount !== prior.args.amount) return null;
      }
      history.push(event);
      bids.set(args.lotId, history);
    } else if (name === "RefundPaid" || name === "RefundCredited") {
      if (getAddress(args.bidder) !== wallet || args.amount <= 0n) return null;
      const refund = refundFor(args.lotId);
      if (name === "RefundCredited") {
        outstanding += args.amount;
        refund.pendingAmount += args.amount;
      } else refund.lastPaidAmount = args.amount;
    } else if (name === "RefundClaimed") {
      // refundExpiredTo sweeps the winning bid alongside all older wallet credits.
      const expired = expiries.filter((e) => e.tx === event.tx && !payments.some((p) => matches(p, e)));
      if (expired.length > 1 || args.amount !== outstanding + (expired[0]?.args.amount ?? 0n)) return null;
      if (expired.length) refundFor(expired[0].args.lotId).expiredBidAmount = expired[0].args.amount;
      outstanding = 0n;
      for (const refund of refunds.values()) {
        refund.collectedAmount += refund.pendingAmount;
        refund.pendingAmount = 0n;
      }
    }
  }
  if (outstanding !== pending) return null;
  for (const expiry of expiries) {
    const paid = payments.filter((p) => matches(p, expiry));
    const amount = paid.length ? paid[0].args.amount : refunds.get(expiry.args.lotId)?.expiredBidAmount;
    if (paid.length > 1 || amount !== expiry.args.amount) return null;
  }
  for (const lot of lots) {
    const history = bids.get(lot.lotId) ?? [];
    if (BigInt(history.length) !== lot.bidCount) return null;
    const expected = history.filter((e, i) => getAddress(e.args.bidder) === wallet &&
      (i < history.length - 1 || lot.status === LOT_STATUS.Refunded));
    const refund = refundFor(lot.lotId);
    const amounts = payments.filter((p) => p.args.lotId === lot.lotId).map((p) => p.args.amount);
    if (refund.expiredBidAmount !== undefined) amounts.push(refund.expiredBidAmount);
    if (expected.length !== amounts.length || expected.some((e, i) => e.args.amount !== amounts[i])) return null;
  }
  return refunds;
}

export async function highestBidPage(
  source: VerifiedV5Source, address: Address, wallet: Address | null, tlds: ReadonlyMap<Hex, { tld: string; enrollmentEpoch: number }>,
  limit: number, cursor: AuctionCursor | null, maxAgeSeconds: number,
) {
  const reader = await pageReader(source.reader, cursor);
  requireV4(source.checkTime() - reader.block.timestamp <= BigInt(maxAgeSeconds), "auction_pin_changed");
  const deployment = BigInt(source.source.deployment.blockNumber);
  requireV4(reader.block.number >= deployment, "auction_pin_changed");
  const { auction, paymentToken, paymentTokenDecimals, minBidIncrement } =
    await verifyHighestBidAuctionContract({ reader, source: source.source }, address);
  const pendingRefund = wallet ? await reader.read(auction, abi, "pendingRefunds", [wallet]) as bigint : null;
  const newest = tlds.size ? await reader.read(auction, abi, "nextLotId") as bigint : 0n;
  let id = cursor?.nextId ?? newest;
  requireV4(id <= newest, "auction_pin_changed");
  const raw: OnChainHighestBidLot[] = [];
  for (let scanned = 0; scanned < limit && id > 0n; scanned++, id--) {
    const lot = await readHighestBidLot(reader, auction, id);
    if (lot.status !== LOT_STATUS.None && tlds.has(lot.namespaceId)) raw.push(lot);
  }
  const events = raw.length ? await pageEvents(reader, auction, deployment, raw, wallet).catch(() => null) : [];
  const refunds = wallet && events && pendingRefund !== null ? walletRefunds(raw, wallet, pendingRefund, events) : null;
  const lots = raw.map((lot) => {
    const refund = refunds?.get(lot.lotId);
    const status = refund?.pendingAmount ? "credited" : refund?.collectedAmount ? "collected" : refund?.lastPaidAmount ? "paid" : "none";
    const { tld, enrollmentEpoch } = tlds.get(lot.namespaceId)!;
    const terminal = events?.filter((e) => e.args.lotId === lot.lotId && e.name.startsWith("Lot"));
    const event = terminal?.length === 1 ? terminal[0] : null;
    const sold = lot.status === LOT_STATUS.Settled && event?.name === "LotSettled" && event.args.price === lot.highestBid;
    const completed = sold || (lot.status === LOT_STATUS.Cancelled && event?.name === "LotCancelled") ||
      (lot.status === LOT_STATUS.Refunded && event?.name === "LotRefunded" &&
        getAddress(event.args.bidder) === lot.highestBidder && event.args.amount === lot.highestBid);
    return {
      ...displayHighestBidLot(lot, tld, reader.block.timestamp, minBidIncrement),
      enrollmentEpoch,
      completedAt: completed ? event!.timestamp : null,
      ...(sold ? { settledPrice: event.args.price, settledTokenId: event.args.tokenId } : {}),
      refund: refund ? { status, ...refund } : unknown,
    };
  });
  if (cursor) {
    const header = await reader.client.getBlock({ blockNumber: cursor.number });
    requireV4(header.hash === cursor.hash && header.number === cursor.number && header.timestamp === reader.block.timestamp, "auction_pin_changed");
  }
  await source.finish();
  requireV4(source.checkTime() - reader.block.timestamp <= BigInt(maxAgeSeconds), "auction_pin_changed");
  return { checkedBlock: reader.block, auction, paymentToken, paymentTokenDecimals, minBidIncrement, pendingRefund, lots, nextId: id };
}
