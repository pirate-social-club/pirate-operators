import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as Bloom from "ox/Bloom";
import { decodeEventLog, formatTransactionReceipt, getAddress, keccak256, numberToHex, toEventSelector,
  type Block, type Hex, type RpcLog, type Transaction, type TransactionReceipt } from "viem";
import { canonicalReceiptTransaction, isBlockHash, type CanonicalReceiptReference } from "../community/canonical-transaction.ts";
import type { Verified } from "./operator-policy-read.ts";
import { check, evidence, WriteIssue } from "./operator-write-intent.ts";
import { unsignedCall, type Step } from "./operator-write-plan.ts";
import type { Pin } from "./operator-write-state.ts";
import type { SettingsHistory, SettingsProof, StoredPlan } from "./operator-write-store.ts";
import { sharedNameKeyFor } from "./v4-codec.ts";

export async function canonicalPins(v: Verified, plan: StoredPlan) {
  const safe = v.reader.block;
  for (const pin of [plan.pin, ...plan.confirmed] as const) {
    evidence(pin.number <= safe.number, "checkpoint_unconfirmed");
    const block = await v.reader.client.getBlock({ blockNumber: pin.number }).catch(error => {
      if (plan.intent.gift) throw error;
      throw new WriteIssue(202, "checkpoint_unconfirmed");
    });
    evidence(block.number === pin.number && block.hash === pin.hash, "checkpoint_orphaned");
    if (!plan.intent.gift) {
      evidence((pin.number !== safe.number || pin.hash === safe.hash) &&
        (pin.number + 1n !== safe.number || pin.hash === safe.parentHash), "checkpoint_orphaned");
      if ("hashTx" in pin) evidence(block.transactions?.[pin.transactionIndex] === pin.hashTx, "checkpoint_unconfirmed");
    }
  }
}

function identity(log: RpcLog) {
  return JSON.stringify([log.blockHash, log.blockNumber, log.transactionHash, log.transactionIndex,
    log.logIndex, log.address.toLowerCase(), log.topics, log.data]);
}

// Each log address and topic contributes three 11-bit positions to
// the EVM receipt bloom. Log data does not contribute.
function bloomBits(value: Hex) {
  const digest = keccak256(value, "bytes");
  let bits = 0n;
  for (const i of [0, 2, 4]) {
    bits |= 1n << BigInt(((digest[i] << 8) | digest[i + 1]) & 2047);
  }
  return bits;
}

// At most two walks per pending settings request (ancestry, then history).
// Bound each independently, leaving room for the final canonical and scope checks.
function boundedReads(v: Verified) {
  let remaining = 64;
  const deadline = performance.now() + 2_000;
  return async function read<T>(rpc: () => Promise<T>): Promise<T> {
    const ms = deadline - performance.now();
    evidence(remaining-- > 0 && ms > 0, "read_budget");
    v.checkTime();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([rpc(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new WriteIssue(202, "read_timeout")), ms);
      })]);
    } finally {
      clearTimeout(timer);
    }
  };
}

const directRead = <T>(rpc: () => Promise<T>) => rpc();

// V5 event discovery uses the same checks as the policy index. The index
// itself stores only the current seller set, which loses reversed changes.
async function receiptLogs(v: Verified, block: Block<bigint, false, "safe">, ns: Hex,
                           topics: Hex[], expected: Set<string>, read: typeof directRead, history?: SettingsHistory) {
  evidence(Bloom.validate(block.logsBloom));
  if (!Bloom.contains(block.logsBloom, v.source.registry) || !Bloom.contains(block.logsBloom, ns)) return;
  const { client } = v.reader;
  const number = numberToHex(block.number);
  // Bind fallback progress to the ordered slots as well as the block and bloom.
  const key = history && createHash("sha256").update(JSON.stringify(
    [number, block.hash, block.logsBloom, block.transactions])).digest("hex");
  if (history?.partial && history.partial.block !== key) delete history.partial;
  const saved = history?.partial;
  const batch = saved ? null :
    await read(() => client.request({ method: "eth_getBlockReceipts", params: [number] }).catch(() => null));
  evidence(batch === null || Array.isArray(batch) && batch.length === block.transactions.length);
  let position = saved?.position ?? 0;
  let combinedBloom = saved?.bloom ?? 0n;
  const matches = new Set(saved?.expected);
  for (let i = saved?.next ?? 0; i < block.transactions.length; i++) {
    const hash = block.transactions[i];
    const receipt = batch ? batch[i] :
      await read(() => client.request({ method: "eth_getTransactionReceipt", params: [hash] }));
    const index = numberToHex(i);
    evidence(receipt && receipt.blockHash === block.hash && receipt.blockNumber === number &&
      receipt.transactionHash === hash && receipt.transactionIndex === index && Bloom.validate(receipt.logsBloom));
    let receiptBloom = 0n;
    for (const log of receipt.logs) {
      evidence(!log.removed && log.blockHash === block.hash && log.blockNumber === number &&
        log.transactionHash === hash && log.transactionIndex === index);
      // A repeated log can be omitted without changing the earlier bloom.
      // A contradictory position requires re-reading this block from slot zero.
      const inOrder = log.logIndex === numberToHex(position++);
      if (!inOrder && history) delete history.partial;
      evidence(inOrder);
      receiptBloom |= bloomBits(log.address);
      for (const topic of log.topics) receiptBloom |= bloomBits(topic);
      if (getAddress(log.address) === v.source.registry && log.topics[1] === ns && topics.includes(log.topics[0]!)) {
        matches.add(identity(log));
      }
    }
    evidence(receiptBloom === BigInt(receipt.logsBloom));
    combinedBloom |= receiptBloom;
    if (!batch && history && key) {
      history.partial = { block: key, next: i + 1, position, bloom: combinedBloom, expected: [...matches] };
    }
  }
  if (history) delete history.partial;
  evidence(combinedBloom === BigInt(block.logsBloom));
  for (const match of matches) expected.add(match);
}

// The getters alone cannot detect a handover or seller change that was
// subsequently reversed. Only the plan's own verified seller events may occur.
export async function checkInterveningChanges(v: Verified, plan: StoredPlan, steps: Step[],
                                             confirmed: StoredPlan["confirmed"], proof?: SettingsProof) {
  const sellers = new Set(confirmed.filter((_, i) => steps[i].method === "setSeller").map(pin => pin.hashTx));
  // A lost ready response resumes the same confirmed prefix, without a pending hash.
  const scan = proof ?? (confirmed.length ? { history: plan.confirmedHistory } : undefined);
  if (scan) {
    const prefix = createHash("sha256").update(JSON.stringify([plan.planId,
      confirmed.map(pin => [pin.hashTx, pin.hash, String(pin.number), pin.transactionIndex])])).digest("hex");
    if (scan.history?.prefix !== prefix) {
      scan.history = { ...plan.pin, prefix, remainingSellers: [...sellers], unexpected: false };
    }
  }
  let unexpected;
  try {
    unexpected = await unexpectedEvents(v, plan.scope.namespaceId, plan.pin, sellers, scan);
  } catch (error) {
    if (!scan) throw error;
    throw new SettingsObservation("unknown", undefined, { proof, incompleteLogs: true,
      confirmedHistory: proof ? undefined : scan.history });
  }
  check(!unexpected, "intervening_change");
  return scan?.history;
}

export async function checkLatestHistory(v: Verified, ns: Hex, safe: Pin) {
  try {
    evidence(!await unexpectedEvents(v, ns, safe, new Set()));
  } catch {
    throw new WriteIssue(202, "heads_unsettled");
  }
}

async function unexpectedEvents(v: Verified, ns: Hex, start: Pin, sellers: Set<Hex>, scan?: { history?: SettingsHistory }) {
  const tracked = ["SellerSet", "NamespaceOperatorReplaced", "NamespaceOperatorHandoverAccepted",
    "NamespaceOperatorSet", "NamespacePayeeSet", "PirateFeeBpsChanged", "SuccessorActivated"];
  const topics = v.abi.flatMap(item => item.type === "event" && tracked.includes(item.name)
    ? [toEventSelector(item)] : []);
  const { client, block: head } = v.reader;
  const read = scan ? boundedReads(v) : directRead;
  const chunk = scan ? 16n : 64n;
  let unexpected = false;
  function linked(condition: unknown): asserts condition {
    if (condition) return;
    if (scan) delete scan.history;
    throw new WriteIssue(202, "checkpoint_orphaned");
  }
  try {
    if (scan?.history) {
      const saved = structuredClone(scan.history);
      const last = saved.range ?? saved;
      evidence(last.number <= head.number);
      for (const pin of saved.range ? [saved, saved.range] : [saved]) {
        const block = await read(() => client.getBlock({ blockNumber: pin.number }));
        linked(block.number === pin.number && block.hash === pin.hash);
      }
      scan.history = saved;
      start = saved;
      sellers = new Set(saved.remainingSellers);
      unexpected = saved.unexpected;
    }
    const history = scan?.history;
    let parent = start.hash;
    for (let from = start.number + 1n; from <= head.number;) {
      // Finish a partially read range before starting the next one. Even a
      // single linked block can make progress when the provider is slow.
      const range = history?.range;
      const to = range?.number ?? (from + chunk - 1n < head.number ? from + chunk - 1n : head.number);
      const expected = new Set(range?.expected);
      if (range) parent = range.hash;
      for (let n = from; !range && n <= to; n++) {
        const block = await read(() => client.getBlock({ blockNumber: n }));
        linked(block.number === n && block.parentHash === parent && (!scan || isBlockHash(block.hash)));
        await receiptLogs(v, block, ns, topics, expected, read, history);
        parent = block.hash;
        if (history) history.range = { number: n, hash: parent, expected: [...expected] };
      }
      const logs = await read(() => client.request({ method: "eth_getLogs", params: [{
        address: v.source.registry, topics: [topics, ns], fromBlock: numberToHex(from), toBlock: numberToHex(to),
      }] }));
      // On disagreement re-read both sources for this range, retaining the
      // last fully matched range and any later partial block.
      if (history) delete history.range;
      for (const log of logs) {
        evidence(!log.removed && log.transactionHash && expected.delete(identity(log)));
        if (!sellers.delete(log.transactionHash)) unexpected = true;
      }
      evidence(!expected.size);
      if (history) Object.assign(history, { number: to, hash: parent, remainingSellers: [...sellers], unexpected });
      from = to + 1n;
    }
    linked(parent === head.hash && !sellers.size);
  } catch {
    throw new WriteIssue(202, "incomplete_logs");
  }
  return unexpected;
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

// These observations only add detail to a wait or an existing mismatch.
// The caller must finish the pinned read and check the plan version first.
export class SettingsObservation extends WriteIssue {
  readonly state: "unknown" | "absent" | "unmined" | "included" | "reverted";
  readonly nonce?: bigint;
  readonly nonceSpent?: boolean;
  readonly proof?: SettingsProof | null;
  readonly confirmedHistory?: SettingsHistory;

  constructor(state: SettingsObservation["state"], nonce?: bigint,
              details?: { nonceSpent?: boolean; proof?: SettingsProof | null; incompleteLogs?: boolean;
                confirmedHistory?: SettingsHistory }) {
    super(state === "reverted" ? 409 : 202, state === "reverted" ? "transaction_mismatch" :
      details?.incompleteLogs ? "incomplete_logs" : "receipt_unconfirmed");
    this.state = state;
    this.nonce = nonce;
    this.nonceSpent = details?.nonceSpent;
    this.proof = details?.proof;
    this.confirmedHistory = details?.confirmedHistory;
  }
}

function observed(condition: unknown): asserts condition {
  if (!condition) throw new SettingsObservation("unknown");
}

function quantity(value: unknown) {
  observed(typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i.test(value));
  return BigInt(value);
}

function afterReview(plan: StoredPlan, number: bigint, index: number) {
  const last = plan.confirmed.at(-1);
  return number > plan.pin.number && (!last || number > last.number ||
    (number === last.number && index > last.transactionIndex));
}

function matchesCall(call: ReturnType<typeof unsignedCall>, tx: Transaction) {
  return tx.chainId === call.chainId && tx.to && getAddress(tx.from) === call.from &&
    getAddress(tx.to) === call.to && tx.value === 0n && tx.input === call.data;
}

// The latest head can support an inclusion observation only. Confirmation
// and revert detection below still require the pinned safe head.
async function included(v: Verified, plan: StoredPlan, step: Step, receipt: CanonicalReceiptReference,
                        expectedNonce?: bigint): Promise<never> {
  const { client } = v.reader;
  observed(plan.pending);
  const latest = await client.getBlock({ blockTag: "latest" });
  const { transaction: tx } = await canonicalReceiptTransaction(client, {
    hash: plan.pending, receipt, head: latest.number,
  });
  observed(afterReview(plan, receipt.blockNumber, receipt.transactionIndex) &&
    matchesCall(unsignedCall(plan.scope, step), tx) && Number.isSafeInteger(tx.nonce) && tx.nonce >= 0);
  const nonce = BigInt(tx.nonce);
  observed((expectedNonce === undefined || expectedNonce === nonce) &&
    (plan.pendingNonce === undefined || plan.pendingNonce === nonce));
  throw new SettingsObservation("included", nonce);
}

async function settingsReceipt(v: Verified, plan: StoredPlan, step: Step, hash: Hex) {
  const { client, block: safe } = v.reader;
  const raw = await client.request({ method: "eth_getTransactionReceipt", params: [hash] });
  if (raw !== null) {
    observed(raw.status === "0x0" || raw.status === "0x1");
    quantity(raw.blockNumber);
    quantity(raw.transactionIndex);
    const receipt = formatTransactionReceipt(raw);
    if (receipt.blockNumber > safe.number) {
      observed(receipt.to && getAddress(receipt.to) === plan.scope.registry && getAddress(receipt.from) === plan.scope.operator);
      return included(v, plan, step, receipt);
    }
    return receipt;
  }

  // Only two explicit nulls mean absence at this node. Even a consumed
  // nonce cannot tell us what a replacement did.
  const tx = await client.request({ method: "eth_getTransactionByHash", params: [hash] });
  if (tx === null) {
    const nonce = plan.pendingNonce;
    let spent: boolean | undefined;
    if (nonce !== undefined) {
      try {
        const count = await client.request({ method: "eth_getTransactionCount",
          params: [plan.scope.operator, numberToHex(safe.number)] });
        spent = quantity(count) > nonce;
      } catch { /* The nonce read is independent of the two explicit nulls. */ }
    }
    throw new SettingsObservation("absent", nonce, { nonceSpent: spent });
  }

  const call = unsignedCall(plan.scope, step);
  const nonce = quantity(tx.nonce);
  observed(tx.hash === hash && quantity(tx.chainId) === BigInt(call.chainId) && tx.to &&
    getAddress(tx.from) === call.from && getAddress(tx.to) === call.to && tx.value === "0x0" &&
    tx.input === call.data && (plan.pendingNonce === undefined || plan.pendingNonce === nonce));
  if (tx.blockHash === null && tx.blockNumber === null && tx.transactionIndex === null) {
    throw new SettingsObservation("unmined", nonce);
  }
  const number = quantity(tx.blockNumber);
  const index = Number(quantity(tx.transactionIndex));
  observed(tx.blockHash);
  return included(v, plan, step, {
    transactionHash: hash, blockHash: tx.blockHash, blockNumber: number, transactionIndex: index,
  }, nonce);
}

// Advance a bounded prefix of the parent chain to a fixed safe target. The
// receipt, last verified block and target must still be canonical on every
// visit, including a replay after the final response was lost.
async function verifySettingsChain(v: Verified, plan: StoredPlan, receipt: TransactionReceipt, nonce?: bigint) {
  const { client, block: safe } = v.reader;
  const { blockNumber, blockHash, transactionHash, transactionIndex, status } = receipt;
  const attempt = { planId: plan.planId, stepIndex: plan.confirmed.length,
    blockNumber, blockHash, transactionHash, transactionIndex, status };
  const saved = plan.pendingProof;
  let witness = saved?.witness;
  function consistent(condition: unknown): asserts condition {
    // Discard only the invalid checkpoint. The reported hash remains pending.
    if (!condition) throw new SettingsObservation("unknown", undefined, { proof: null });
  }
  observed(safe.parentHash);
  const target = saved?.target ?? { number: safe.number, hash: safe.hash, parentHash: safe.parentHash };
  let cursor: SettingsProof["cursor"] = saved?.cursor ?? { number: blockNumber, hash: blockHash };
  if (saved) {
    consistent(isDeepStrictEqual(saved.attempt, attempt) && saved.target && saved.cursor &&
      typeof target.number === "bigint" && typeof cursor.number === "bigint" &&
      isBlockHash(target.hash) && isBlockHash(target.parentHash) && isBlockHash(cursor.hash) &&
      blockNumber <= cursor.number && blockNumber <= target.number &&
      (!witness || typeof witness.number === "bigint" && witness.number > target.number &&
        isBlockHash(witness.hash) && isBlockHash(witness.parentHash)) &&
      cursor.number <= (witness ?? target).number);
  }
  // An older view cannot invalidate a target it hasn't reached yet.
  observed((witness ?? target).number <= safe.number);
  const bounded = boundedReads(v);
  let advanced = false;
  async function read(number: bigint) {
    try {
      return await bounded(() => client.getBlock({ blockNumber: number }));
    } catch (error) {
      const included = advanced && nonce !== undefined && error instanceof WriteIssue && error.message === "read_budget";
      throw new SettingsObservation(included ? "included" : "unknown", advanced ? nonce : undefined,
        advanced ? { proof: { ...saved, attempt, target, cursor, witness } } : undefined);
    }
  }
  const numbered = await read(blockNumber);
  consistent(numbered.number === blockNumber && numbered.hash === blockHash &&
    numbered.transactions[transactionIndex] === transactionHash);
  const end = target.number === blockNumber ? numbered : await read(target.number);
  consistent(end.number === target.number && end.hash === target.hash && end.parentHash === target.parentHash &&
    (target.number !== safe.number || target.hash === safe.hash && target.parentHash === safe.parentHash) &&
    (target.number + 1n !== safe.number || target.hash === safe.parentHash));
  const checkpoint = cursor.number === blockNumber ? numbered : cursor.number === target.number ? end :
    await read(cursor.number);
  consistent(checkpoint.number === cursor.number && checkpoint.hash === cursor.hash &&
    (cursor.number === blockNumber || checkpoint.parentHash === cursor.parentHash));

  async function link(to: typeof target, last: typeof end) {
    while (cursor.number < to.number) {
      const number = cursor.number + 1n;
      const block = number === to.number ? last : await read(number);
      consistent(block.number === number && block.parentHash === cursor.hash && isBlockHash(block.hash));
      cursor = { number, hash: block.hash, parentHash: block.parentHash };
      advanced = true;
    }
  }
  await link(target, end);
  // A replica may still serve the original target on a stale fork. Pin
  // exactly one newer safe witness when we reach it, even across polls.
  if (!witness && safe.number > target.number) {
    witness = { number: safe.number, hash: safe.hash, parentHash: safe.parentHash };
    advanced = true;
  }
  if (witness) {
    const last = cursor.number === witness.number ? checkpoint : await read(witness.number);
    consistent(last.number === witness.number && last.hash === witness.hash && last.parentHash === witness.parentHash &&
      (witness.number !== safe.number || witness.hash === safe.hash && witness.parentHash === safe.parentHash) &&
      (witness.number + 1n !== safe.number || witness.hash === safe.parentHash));
    await link(witness, last);
  }
  return { ...saved, attempt, target, cursor, ...(witness && { witness }) };
}

export async function confirm(v: Verified, plan: StoredPlan, step: Step, hash: Hex) {
  const { client, block: head } = v.reader;
  const receipt = plan.intent.gift ? await client.getTransactionReceipt({ hash }) :
    await settingsReceipt(v, plan, step, hash);
  const { block, transaction: tx } = await canonicalReceiptTransaction(client, { hash, receipt, head: head.number });
  const call = unsignedCall(plan.scope, step);
  let proof: SettingsProof | undefined;
  // Missing fields are not proof of a different call. A later resume can
  // still reconcile this hash when the node supplies the complete transaction.
  if (!plan.intent.gift) {
    observed(tx.chainId !== undefined && Number.isSafeInteger(tx.chainId) && tx.chainId > 0 &&
      tx.to && receipt.to && getAddress(tx.to) === getAddress(receipt.to) &&
      getAddress(tx.from) === getAddress(receipt.from) &&
      typeof tx.value === "bigint" && tx.value >= 0n &&
      typeof tx.input === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(tx.input) &&
      Number.isSafeInteger(tx.nonce) && tx.nonce >= 0 &&
      (plan.pendingNonce === undefined || plan.pendingNonce === BigInt(tx.nonce)));
    if (receipt.status === "reverted") {
      observed(receipt.logs.length === 0 && typeof receipt.logsBloom === "string" && /^0x0{512}$/.test(receipt.logsBloom));
    }
    const exact = afterReview(plan, receipt.blockNumber, receipt.transactionIndex) && matchesCall(call, tx);
    proof = await verifySettingsChain(v, plan, receipt, exact ? BigInt(tx.nonce) : undefined);
    check(exact, "transaction_mismatch");
    if (receipt.status === "reverted") {
      throw new SettingsObservation("reverted", BigInt(tx.nonce), { proof });
    }
  } else {
    check(receipt.status === "success" && afterReview(plan, receipt.blockNumber, receipt.transactionIndex) &&
      matchesCall(call, tx), "transaction_mismatch");
  }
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
  const pin = { number: receipt.blockNumber, hash: receipt.blockHash, transactionIndex: receipt.transactionIndex, hashTx: hash };
  return { pin, proof };
}
