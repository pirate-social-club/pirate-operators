import { isDeepStrictEqual } from "node:util";
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, erc20Abi, getAddress, zeroAddress,
  type Hex, type TransactionReceipt } from "viem";
import { canonicalReceiptTransaction } from "../community/canonical-transaction.ts";
import type { Verified } from "./operator-policy-read.ts";
import { check, evidence, WriteIssue } from "./operator-write-intent.ts";
import { sharedRegistryV4Abi as abi, type PinnedV4Reader } from "./v4-source.ts";
import { requireV4 } from "./v4-codec.ts";
import type { Pin, Plan, Proof, Step } from "./member-payment-store.ts";
import { agreed, tokenState, YEAR } from "./member-payment-terms.ts";

export function nextStep(plan: Plan, allowance: bigint, latest: PinnedV4Reader): Step {
  const { number, hash } = latest.block;
  const method = allowance < plan.terms.totalCost ? (allowance === 0n ? "approve" : "reset")
    : plan.order.action === "buy" ? "register" : "renew";
  return { method, allowance, baseline: { number, hash } };
}

function unsigned(plan: Plan, step: Step) {
  const { scope, order: { signer: from, years }, terms: t, deadline } = plan;
  const { chainId, registry } = scope;
  const base = { chainId, from, value: "0" };
  if (step.method === "approve" || step.method === "reset") {
    const args = [registry, step.method === "reset" ? 0n : t.totalCost] as const;
    return { ...base, to: scope.asset.address, method: "approve", args,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args }) };
  }
  const args = t.action === "buy"
    ? [scope.namespaceId, t.label, years, from, t.totalCost, t.annualRenewalPrice, plan.consent!.maxRoyaltyBps, deadline]
    : [t.tokenId, years, t.totalCost, deadline];
  return { ...base, to: registry, method: step.method, args,
    data: encodeFunctionData({ abi, functionName: step.method, args }) };
}

export async function simulate(latest: PinnedV4Reader, plan: Plan, step: Step) {
  const call = unsigned(plan, step);
  const result = await latest.client.request({ method: "eth_call", params: [
    { from: call.from, to: call.to, data: call.data, value: "0x0" },
    { blockHash: latest.block.hash, requireCanonical: true },
  ] } as never) as Hex;
  if (call.method === "approve") {
    requireV4(decodeFunctionResult({ abi: erc20Abi, functionName: "approve", data: result }) === true, "approval_failed");
  } else if (call.method === "register") {
    check(decodeFunctionResult({ abi, functionName: "register", data: result }) === plan.terms.tokenId);
  } else requireV4(result === "0x", "simulation_failed");
  return call;
}

function logsFor(plan: Plan, receipt: TransactionReceipt) {
  const events: { address: Hex; event: { eventName?: string; args?: unknown } }[] = [];
  let previous = -1;
  for (const log of receipt.logs) {
    evidence(!log.removed && log.transactionHash === receipt.transactionHash && log.blockHash === receipt.blockHash &&
      log.blockNumber === receipt.blockNumber && log.transactionIndex === receipt.transactionIndex &&
      log.logIndex > previous, "invalid_log_position");
    previous = log.logIndex;
    const address = getAddress(log.address);
    if (address !== plan.scope.registry && address !== plan.scope.asset.address) continue;
    const event = decodeEventLog({ abi: address === plan.scope.registry ? abi : erc20Abi,
      data: log.data, topics: log.topics, strict: true });
    events.push({ address, event });
  }
  return (address: Hex, name: string, args: unknown) => {
    const matches = events.filter(item => item.address === address && item.event.eventName === name);
    evidence(matches.length === 1 && isDeepStrictEqual(matches[0].event.args, args), "effects_unconfirmed");
  };
}

async function verifyEffects(v: Verified, plan: Plan, step: Step, receipt: TransactionReceipt, timestamp: bigint) {
  const { scope: { registry, namespaceId, asset }, order: { signer: payer, years }, terms: t } = plan;
  const expect = logsFor(plan, receipt);
  if (step.method === "approve" || step.method === "reset") {
    expect(asset.address, "Approval", { owner: payer, spender: registry, value: step.method === "reset" ? 0n : t.totalCost });
    return;
  }
  const { tokenId, totalCost: cost, annualRenewalPrice, royaltyBps } = t;
  const expiry = t.action === "buy" ? timestamp + BigInt(years) * YEAR : t.proposedExpiry;
  evidence(timestamp <= plan.deadline, "effects_unconfirmed");
  if (cost > 0n) expect(asset.address, "Transfer", { from: payer, to: registry, value: cost });
  if (t.action === "buy") {
    expect(registry, "Transfer", { from: zeroAddress, to: payer, tokenId });
    expect(registry, "NameRegistered", { namespaceId, nameKey: t.nameKey, label: t.label, generation: t.generation,
      recipient: payer, tokenId, payer, expiry, primaryPrice: t.primaryPrice, annualRenewalPrice, royaltyBps, cost });
  } else {
    expect(registry, "Renewed", { tokenId, expiry, payer, cost });
  }
  const [price, royalty] = await Promise.all(["lockedRenewalPrice", "lockedRoyaltyBps"].map(method =>
    v.reader.read(registry, v.abi, method, [tokenId])));
  evidence(price === annualRenewalPrice && royalty === royaltyBps, "lock_mismatch");
  return expiry;
}

// An unavailable block is inconclusive. A shorter chain or a different
// canonical hash rules out the original location of the receipt.
export async function blockPlausible(reader: PinnedV4Reader, pin: Pin) {
  if (pin.number > reader.block.number) return false;
  const block = await reader.client.getBlock({ blockNumber: pin.number }).catch(() => null);
  return block === null || (block.number === pin.number && block.hash === pin.hash);
}

export async function canonical(reader: PinnedV4Reader, pin: Pin) {
  evidence(pin.number <= reader.block.number, "checkpoint_orphaned");
  const block = await reader.client.getBlock({ blockNumber: pin.number }).catch(() => null);
  evidence(block?.hash === pin.hash && block.number === pin.number, "checkpoint_orphaned");
}

export class UnreportedEffect extends WriteIssue {
  readonly expiry?: bigint;
  constructor(reason: string, expiry?: bigint) {
    super(202, reason);
    this.expiry = expiry;
  }
}

export async function exactEffect(v: Verified, latest: PinnedV4Reader, owner: Plan, candidate: Plan, proof: Proof) {
  if (proof.reverted || proof.expiry === undefined) return false;
  const { scope, terms } = candidate;
  try {
    return await agreed(v, latest, async reader => {
      if (proof.method === "renew") {
        return await reader.read(scope.registry, v.abi, "expiresAt", [terms.tokenId]) === proof.expiry;
      }
      if (proof.method !== "register" || owner.terms.action !== "buy" || terms.action !== "buy") return false;
      const [, generation] = await reader.read(scope.registry, v.abi, "currentToken",
        [scope.namespaceId, terms.label]) as [bigint, bigint, number];
      return generation === owner.terms.generation;
    });
  } catch (error) {
    if (error instanceof WriteIssue && error.status === 202) return false;
    throw error;
  }
}

export async function renewalEffect(v: Verified, latest: PinnedV4Reader, plan: Plan) {
  const [safe, tip] = await Promise.all([v.reader, latest].map(reader =>
    reader.read(plan.scope.registry, v.abi, "expiresAt", [plan.terms.tokenId]) as Promise<bigint>));
  return { safe, tip, reason: safe === tip ? "missing_transaction_hash" : "heads_unsettled", expiry: safe > tip ? safe : tip };
}

// A receipt above safe can justify waiting, never settlement. The tip must
// match it exactly and any earlier effect at safe needs independent proof.
export async function pendingEffect(v: Verified, latest: PinnedV4Reader, owner: Plan, candidate: Plan,
                                    proof: Proof, safeExpiries: Set<bigint>) {
  if (proof.method === "renew" && candidate.terms.action === "renew") {
    const { safe, tip } = await renewalEffect(v, latest, candidate);
    return tip === proof.expiry && (safe < candidate.terms.proposedExpiry || safeExpiries.has(safe));
  }
  if (proof.method !== "register" || owner.terms.action !== "buy" || candidate.terms.action !== "buy") return false;
  const { scope, terms } = candidate;
  const [safe, tip] = await Promise.all([v.reader, latest].map(reader =>
    reader.read(scope.registry, v.abi, "currentToken", [scope.namespaceId, terms.label]) as Promise<[bigint, bigint, number]>));
  return tip[1] === owner.terms.generation && safe[1] < terms.generation;
}

// Check for an already executed handoff before evaluating fresh eligibility.
// A matching effect only justifies a hold. It can never substitute for proof.
export async function checkUnreported(v: Verified, latest: PinnedV4Reader, plan: Plan, step: Step, allowance: bigint) {
  await canonical(latest, step.baseline);
  const { terms, scope, order } = plan;
  if (step.method === "approve" || step.method === "reset") {
    evidence(allowance === step.allowance, "missing_transaction_hash");
    return;
  }
  if (terms.action === "renew") {
    const { reason, expiry } = await renewalEffect(v, latest, plan);
    if (expiry >= terms.proposedExpiry) throw new UnreportedEffect(reason, expiry);
    return;
  }
  const observed = await agreed(v, latest, async reader => {
    const read = <T>(name: string, ...args: unknown[]) =>
      reader.read(scope.registry, v.abi, name, args) as Promise<T>;
    const [, generation] = await read<[bigint, bigint, number]>("currentToken", scope.namespaceId, terms.label);
    return generation >= terms.generation && await read<Hex>("registrant", terms.tokenId) === order.signer;
  });
  evidence(!observed, "missing_transaction_hash");
}

export async function confirm(v: Verified, plan: Plan, step: Step, hash: Hex, last?: Proof): Promise<Proof> {
  try {
    const { client, block: head } = v.reader;
    await canonical(v.reader, step.baseline);
    const receipt = await client.getTransactionReceipt({ hash });
    const { block, transaction: tx } = await canonicalReceiptTransaction(client, { hash, receipt, head: head.number });
    const call = unsigned(plan, step);
    check(receipt.blockNumber > step.baseline.number && receipt.blockNumber > plan.pin.number &&
      (!last || receipt.blockNumber > last.number || (receipt.blockNumber === last.number &&
        receipt.transactionIndex > last.transactionIndex)) &&
      tx.chainId === call.chainId && tx.to && getAddress(tx.from) === call.from && getAddress(tx.to) === call.to &&
      tx.value === 0n && tx.input === call.data, "transaction_mismatch");
    evidence(receipt.status === "success" || receipt.status === "reverted", "receipt_unconfirmed");
    const reverted = receipt.status === "reverted";
    const expiry = reverted ? undefined : await verifyEffects(v, plan, step, receipt, block.timestamp);
    return { method: step.method, baseline: step.baseline, allowance: step.allowance, reverted,
      number: block.number, hash: block.hash, hashTx: hash, transactionIndex: receipt.transactionIndex,
      ...(expiry === undefined ? {} : { expiry }) };
  } catch (error) {
    if (error instanceof WriteIssue) throw error;
    throw new WriteIssue(202, "receipt_unconfirmed");
  }
}

export async function verifyHistory(v: Verified, plan: Plan, latest = v.reader) {
  // Reviews can be pinned above safe. Confirmed receipts and their baselines
  // always require safe inclusion, even when the tip is further ahead.
  await canonical(plan.progress.confirmed.length ? v.reader : latest, plan.pin);
  const confirmed: Proof[] = [];
  for (const proof of plan.progress.confirmed) {
    const current = await confirm(v, plan, proof, proof.hashTx, confirmed.at(-1));
    // Only a successful registration derives expiry from the new block's
    // timestamp. confirm verified its deadline and exact NameRegistered event.
    const { number, hash, transactionIndex, expiry } = current;
    const expected = { ...proof, number, hash, transactionIndex };
    if (proof.method === "register" && !proof.reverted && expiry !== undefined) expected.expiry = expiry;
    evidence(isDeepStrictEqual(current, expected), "checkpoint_orphaned");
    confirmed.push(current);
  }
  return confirmed;
}

export async function drift(v: Verified, latest: PinnedV4Reader, plan: Plan, expiry: bigint) {
  const t = plan.terms;
  const changed = async (reader: PinnedV4Reader) => {
    const token = await tokenState(v, reader, t.tokenId);
    return !token || token.registrant !== plan.order.signer || token.expiry !== expiry ||
      token.recordVersion !== (t.action === "buy" ? 0n : t.recordVersion) || token.status !== 1 ||
      token.annualRenewalPrice !== t.annualRenewalPrice || token.royaltyBps !== t.royaltyBps;
  };
  return await changed(v.reader) || await changed(latest);
}
