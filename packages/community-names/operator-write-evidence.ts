import { isDeepStrictEqual } from "node:util";
import { decodeEventLog, getAddress, type Hex, type TransactionReceipt } from "viem";
import { canonicalReceiptTransaction } from "../community/canonical-transaction.ts";
import type { Verified } from "./operator-policy-read.ts";
import { check, evidence } from "./operator-write-intent.ts";
import { unsignedCall, type Step } from "./operator-write-plan.ts";
import type { StoredPlan } from "./operator-write-store.ts";
import { sharedNameKeyFor } from "./v4-codec.ts";

export async function canonicalPins(v: Verified, plan: StoredPlan) {
  for (const pin of [plan.pin, ...plan.confirmed]) {
    evidence(pin.number <= v.reader.block.number, "checkpoint_unconfirmed");
    const block = await v.reader.client.getBlock({ blockNumber: pin.number });
    evidence(block.number === pin.number && block.hash === pin.hash, "checkpoint_orphaned");
  }
}

function verifyLogs(v: Verified, plan: StoredPlan, step: Step, receipt: TransactionReceipt, timestamp: bigint, year: bigint) {
  const { namespaceId, operator } = plan.scope;
  const policyRevision = step.state.policy.revision;
  const logs = receipt.logs.filter(log => getAddress(log.address) === v.source.registry);
  let previous = -1;
  const events = logs.map(log => {
    evidence(!log.removed && log.transactionHash === receipt.transactionHash &&
      log.transactionIndex === receipt.transactionIndex && log.blockHash === receipt.blockHash &&
      log.blockNumber === receipt.blockNumber && log.logIndex > previous);
    previous = log.logIndex;
    return decodeEventLog({ abi: v.abi, data: log.data, topics: log.topics, strict: true });
  });
  function expect(event: string, args: Record<string, unknown>) {
    const item = events.shift();
    evidence(item?.eventName === event && isDeepStrictEqual(item.args, { namespaceId, ...args }), "incomplete_logs");
  }
  const [, value, extra] = step.args;
  const key = (label: string) => ({ label, nameKey: sharedNameKeyFor(namespaceId, label) });
  switch (step.method) {
    case "setLengthPrices":
      expect("LengthPricesChanged", { prices: value, policyRevision });
      break;
    case "setPremiumPrices":
      for (const row of value as { label: string; primaryPrice: bigint; annualRenewalPrice: bigint }[]) {
        expect("PremiumPriceSet", { ...key(row.label), price: row.primaryPrice,
          annualRenewalPrice: row.annualRenewalPrice, policyRevision });
      }
      break;
    case "clearPremiumPrices":
      for (const label of value as string[]) expect("PremiumPriceCleared", { ...key(label), policyRevision });
      break;
    case "setReservations":
      for (const [i, label] of (value as string[]).entries()) {
        expect("ReservationSet", { ...key(label), claimant: (extra as string[])[i], policyRevision });
      }
      break;
    case "setSeller":
      expect("SellerSet", { seller: value, allowed: extra });
      break;
    case "setSalesEnabled":
      expect("SalesEnabledSet", { enabled: value, policyRevision });
      break;
    case "setRoyaltyBps":
      expect("RoyaltyBpsSet", { royaltyBps: value, policyRevision });
      break;
    case "gift": {
      const label = value as string;
      const { tokenId, generation } = step.state.labels[label];
      const { annualRenewalPrice, royaltyBps } = step.effect.after as { annualRenewalPrice: string; royaltyBps: number };
      const target = { tokenId, recipient: extra };
      const records = events.filter(item => item.eventName === "NameRegistered" || item.eventName === "NameGifted");
      evidence(records.length === 2);
      const registered = records.find(item => item.eventName === "NameRegistered")?.args;
      const gifted = records.find(item => item.eventName === "NameGifted")?.args;
      evidence(isDeepStrictEqual(gifted, { namespaceId, ...target, operator }));
      const expected = { namespaceId, ...target, ...key(label), generation, annualRenewalPrice: BigInt(annualRenewalPrice),
        royaltyBps, cost: 0n, expiry: timestamp + year };
      evidence(registered && Object.entries(expected).every(([k, item]) =>
        (registered as unknown as Record<string, unknown>)[k] === item), "gift_terms_mismatch");
      return;
    }
  }
  evidence(!events.length, "unexpected_logs");
}

export async function confirm(v: Verified, plan: StoredPlan, step: Step, hash: Hex) {
  const { client, block: head } = v.reader;
  const receipt = await client.getTransactionReceipt({ hash });
  const { block, transaction: tx } = await canonicalReceiptTransaction(client, { hash, receipt, head: head.number });
  const last = plan.confirmed.at(-1);
  const call = unsignedCall(plan.scope, step);
  check(receipt.status === "success" && receipt.blockNumber > plan.pin.number &&
    (!last || receipt.blockNumber > last.number ||
      (receipt.blockNumber === last.number && receipt.transactionIndex > last.transactionIndex)) &&
    tx.chainId === call.chainId && tx.to && getAddress(tx.from) === call.from && getAddress(tx.to) === call.to &&
    tx.value === 0n && tx.input === call.data, "transaction_mismatch");
  let year = 0n;
  if (step.method === "gift") {
    const { tokenId, annualRenewalPrice, royaltyBps } = step.effect.after as {
      tokenId: bigint; annualRenewalPrice: string; royaltyBps: number;
    };
    const read = (method: string, ...args: bigint[]) => v.reader.read(v.source.registry, v.abi, method, args);
    const [duration, renewal, royalty] = await Promise.all([
      read("YEAR"), read("lockedRenewalPrice", tokenId), read("lockedRoyaltyBps", tokenId),
    ]);
    year = duration as bigint;
    check(renewal === BigInt(annualRenewalPrice) && royalty === royaltyBps, "gift_terms_mismatch");
  }
  verifyLogs(v, plan, step, receipt, block.timestamp, year);
  return { number: receipt.blockNumber, hash: receipt.blockHash, transactionIndex: receipt.transactionIndex, hashTx: hash };
}
