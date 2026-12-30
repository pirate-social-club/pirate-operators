import { isDeepStrictEqual } from "node:util";
import { concatHex, encodeAbiParameters, keccak256, parseAbiParameters, stringToHex,
  zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { readLotOnChain, sharedFallingAuctionV5Abi, verifyFallingAuctionContract, type OnChainLot } from "./falling-auction-evidence.ts";
import { EXTENSION_WINDOW, LOT_STATUS, MAX_EXTENSION, readHighestBidLot, SETTLE_WINDOW, sharedHighestBidAuctionV5Abi,
  verifyHighestBidAuctionContract, type OnChainHighestBidLot } from "./highest-bid-auction-evidence.ts";
import { visualLabelLength } from "./name-label.ts";
import { readOverride, type Verified } from "./operator-policy-read.ts";
import { WriteIssue } from "./operator-write-intent.ts";
import type { Step } from "./operator-write-plan.ts";
import type { State } from "./operator-write-state.ts";
import { NOT_FOR_SALE } from "./tld-admission.ts";
import type { PinnedV4Reader } from "./v4-source.ts";

export type OperatorAuctions = Readonly<
  { falling: Address; highestBid?: Address } | { falling?: Address; highestBid: Address }
>;

const maxLots = 128n;
const batchSize = 8;
const budgetMs = 5_000;

function requireCoverage(ok: unknown): asserts ok {
  if (!ok) throw new WriteIssue(503, "auction_coverage_incomplete");
}

type Lot = OnChainLot | OnChainHighestBidLot;

// V5 getLot returns no ID. Recreate the contract's immutable commitment
// using the requested slot. Both Solidity abi.encode parts are static.
function slotHash(auction: Address, chainId: number, id: bigint, lot: Lot, increment?: bigint) {
  const bid = "originalEndTime" in lot;
  const priceTerm = bid ? increment : lot.floorPrice;
  requireCoverage(priceTerm !== undefined);
  const terms = encodeAbiParameters(
    parseAbiParameters("address, uint256, uint256, bytes32, bytes32, uint8, uint256, uint256, uint64, uint64"),
    [auction, BigInt(chainId), id, lot.namespaceId, lot.labelHash, lot.years, lot.startPrice,
      priceTerm, lot.startTime, bid ? lot.originalEndTime : lot.endTime],
  );
  const windows = bid ? encodeAbiParameters(parseAbiParameters("uint64, uint64, uint64"),
    [EXTENSION_WINDOW, lot.hardEndTime, SETTLE_WINDOW]) : "0x";
  const limits = encodeAbiParameters(parseAbiParameters("uint256, uint16, uint64, bytes32, uint64"),
    [lot.maxRenewalPrice, lot.maxRoyaltyBps, lot.bindingRevision, lot.authorizationHash, lot.expectedGeneration]);
  return keccak256(concatHex([terms, windows, limits]));
}

// Both V5 counters include the last issued ID. Read every slot, even for a
// disabled seller or a broken hold. Neither the display list nor logs prove absence.
async function snapshot(v: Verified, config: OperatorAuctions, ns: Hex, tiers: boolean, deadline: number) {
  const { reader } = v;
  const contracts = [];
  const open = [];
  for (const kind of ["falling", "highestBid"] as const) {
    if (performance.now() > deadline) throw new WriteIssue(503, "auction_read_limit");
    const address = config[kind];
    if (address === undefined) continue;
    const falling = kind === "falling";
    const contract = falling ? await verifyFallingAuctionContract(v, address)
      : await verifyHighestBidAuctionContract(v, address);
    const { auction } = contract;
    const abi = falling ? sharedFallingAuctionV5Abi : sharedHighestBidAuctionV5Abi;
    const count = await reader.read(auction, abi, "nextLotId") as bigint;
    if (count > maxLots) throw new WriteIssue(503, "auction_read_limit");
    const increment = "minBidIncrement" in contract && typeof contract.minBidIncrement === "bigint"
      ? contract.minBidIncrement : undefined;
    const hashes = new Set<Hex>();
    const active = new Map<string, bigint>();
    const slots = [];
    for (let start = 1n; start <= count; start += BigInt(batchSize)) {
      if (performance.now() > deadline) throw new WriteIssue(503, "auction_read_limit");
      const ids = Array.from({ length: Math.min(batchSize, Number(count - start + 1n)) }, (_, i) => start + BigInt(i));
      const batch = await Promise.all(ids.map(async lotId => {
        const lot = falling ? (await readLotOnChain(reader, auction, lotId)).lot
          : await readHighestBidLot(reader, auction, lotId);
        requireCoverage(lot.status >= LOT_STATUS.Active && lot.status <= (falling ? LOT_STATUS.Cancelled : LOT_STATUS.Refunded)
          && lot.lotHash !== zeroHash && lot.namespaceId !== zeroHash && lot.labelHash === keccak256(stringToHex(lot.label)));
        requireCoverage(!hashes.has(lot.lotHash) && lot.lotHash === slotHash(auction, v.source.chainId, lotId, lot, increment));
        hashes.add(lot.lotHash);
        if ("bidCount" in lot) {
          requireCoverage((lot.bidCount > 0n) === (lot.highestBidder !== zeroAddress) &&
            lot.hardEndTime === lot.originalEndTime + MAX_EXTENSION &&
            lot.endTime >= lot.originalEndTime && lot.endTime <= lot.hardEndTime);
        }
        const key = `${lot.namespaceId}:${lot.labelHash}`;
        if (lot.status === LOT_STATUS.Active) {
          requireCoverage(!active.has(key));
          active.set(key, lotId);
        }
        const activeId = await reader.read(auction, abi, "activeLotId", [lot.namespaceId, lot.labelHash]);
        const override = tiers && lot.namespaceId === ns && lot.status === LOT_STATUS.Active
          ? await readOverride(v, ns, lot.label) : undefined;
        return { lot, key, activeId, override };
      }));
      slots.push(...batch);
    }
    // A closed slot may point to a later relisting, including one in another
    // batch. Check the entire mapping and retain all rows for pin agreement.
    for (const { key, activeId } of slots) requireCoverage(activeId === (active.get(key) ?? 0n));
    contracts.push({ contract, slots });
    for (const { lot, override } of slots) {
      if (lot.namespaceId !== ns || lot.status !== LOT_STATUS.Active) continue;
      const winner = "bidCount" in lot && lot.bidCount > 0n ? lot : undefined;
      if (reader.block.timestamp > lot.endTime + (winner ? SETTLE_WINDOW : 0n)) continue;
      const maxRoyaltyBps = winner ? Math.min(lot.maxRoyaltyBps, winner.winnerMaxRoyaltyBps) : lot.maxRoyaltyBps;
      const maxRenewalPrice = winner && winner.winnerMaxRenewalPrice < lot.maxRenewalPrice
        ? winner.winnerMaxRenewalPrice : lot.maxRenewalPrice;
      open.push({ auction, override, limits: { kind, lotId: lot.lotId, label: lot.label, maxRoyaltyBps, maxRenewalPrice } });
    }
  }
  requireCoverage(contracts.length);
  return { contracts, open };
}

type OpenLot = Awaited<ReturnType<typeof snapshot>>["open"][number];

function price(state: State, label: string) {
  const row = state.labels[label];
  if (row?.primary != null) return { locked: row.primary === "not_for_sale", renewal: BigInt(row.renewal!) };
  const index = Math.min(visualLabelLength(label), state.tiers.length) - 1;
  const tier = state.tiers[index];
  return { locked: tier.primaryPrice === NOT_FOR_SALE, renewal: tier.annualRenewalPrice };
}

function incompatible({ auction, limits, override }: OpenLot, before: State, step: Step) {
  const { label, maxRoyaltyBps, maxRenewalPrice } = limits;
  const after = step.state;
  const old = before.labels[label], next = after.labels[label];
  switch (step.method) {
    case "setSalesEnabled":
      if (!after.sale.salesEnabled) return "auction_sales_required";
      break;
    case "setSeller":
      if (before.sellers.includes(auction) && !after.sellers.includes(auction)) return "auction_seller_required";
      break;
    case "setRoyaltyBps":
      if (after.sale.royaltyBps > before.sale.royaltyBps && after.sale.royaltyBps > maxRoyaltyBps) {
        return "auction_royalty_limit";
      }
      break;
    case "gift":
      if (next?.generation !== old?.generation) return "auction_hold_required";
      break;
    case "setReservations":
      if (next?.claimant !== old?.claimant && next.claimant !== auction) return "auction_hold_required";
      break;
    case "setLengthPrices":
    case "setPremiumPrices":
    case "clearPremiumPrices": {
      if (step.method === "setLengthPrices") {
        // Lots outside the edited labels aren't loaded by the Settings planner.
        if (Object.hasOwn(before.labels, label) ? old.primary !== null : override?.primary !== null) break;
      } else if (next?.primary === old?.primary && next?.renewal === old?.renewal) break;
      if (step.method === "clearPremiumPrices") return "auction_price_required";
      const prior = price(before, label), proposed = price(after, label);
      if (!proposed.locked && (prior.locked || step.method === "setPremiumPrices")) return "auction_price_required";
      if (proposed.renewal > maxRenewalPrice && proposed.renewal > prior.renewal) return "auction_renewal_limit";
      break;
    }
  }
}

// Return a temporary refusal so the caller can finish the canonical checks and
// persist an earlier receipt without permanently poisoning a resumable plan.
export async function auctionGuard(config: OperatorAuctions, v: Verified, latest: PinnedV4Reader,
                                   ns: Hex, state: State, remaining: Step[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tiers = remaining.some(step => step.method === "setLengthPrices");
    const deadline = performance.now() + budgetMs;
    const [safe, tip] = await Promise.race([
      Promise.all([
        snapshot(v, config, ns, tiers, deadline),
        snapshot({ ...v, reader: latest }, config, ns, tiers, deadline),
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new WriteIssue(503, "auction_read_limit")), budgetMs);
      }),
    ]);
    if (!isDeepStrictEqual(safe, tip)) return { issue: new WriteIssue(202, "auction_heads_unsettled") };
    const lots = safe.open.sort((a, b) => a.limits.maxRoyaltyBps - b.limits.maxRoyaltyBps);
    let before = state;
    for (const step of remaining) {
      for (const lot of lots) {
        const reason = incompatible(lot, before, step);
        if (reason) return { issue: new WriteIssue(409, reason), auction: lot.limits };
      }
      before = step.state;
    }
  } catch (error) {
    return { issue: error instanceof WriteIssue ? error : new WriteIssue(503, "auction_coverage_incomplete") };
  } finally {
    clearTimeout(timer);
  }
}
