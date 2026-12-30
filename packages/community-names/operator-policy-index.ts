import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as Bloom from "ox/Bloom";
import { decodeEventLog, getAddress, numberToHex, toEventSelector, type AbiEvent, type Address, type Block, type Hex, type RpcLog } from "viem";
import { parseNameLabel } from "./name-label.ts";
import {
  enrollment, localPolicy, policyScope, readAuthority, readOverride, stillEnrolled,
  type PolicyOptions, type Verified,
} from "./operator-policy-read.ts";
import type { StoredTldRecord } from "./tld-store.ts";
import { requireV4, sharedNameKeyFor, V4RegistryError } from "./v4-codec.ts";
import { readVerifiedPaymentTokenDecimals, verifySharedSourceV4 } from "./v4-source.ts";

const tracked = new Set([
  "NamespaceOpened", "NamespaceRebound", "NamespaceOperatorReplaced", "NamespaceOperatorHandoverAccepted",
  "NamespaceOperatorSet", "NamespacePayeeSet", "PirateFeeBpsChanged", "RoyaltyBpsSet", "SalesEnabledSet",
  "SellerSet", "LengthPricesChanged", "PremiumPriceSet", "PremiumPriceCleared", "ReservationSet", "PolicyConfigured",
]);

function transaction<T>(db: DatabaseSync, work: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function openIndex(options: PolicyOptions, readOnly: boolean) {
  const scope = policyScope(options);
  const db = new DatabaseSync(options.policyDbPath, { readOnly, enableForeignKeyConstraints: true });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    if (readOnly) db.exec("BEGIN");
    if (!readOnly && !db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()) {
      transaction(db, () => {
        db.exec(readFileSync(new URL("../../schema/pirate-operator-policy.sql", import.meta.url), "utf8"));
        db.prepare("INSERT INTO policy_scope VALUES (1, ?, ?, ?, ?)")
          .run(scope.communityId, scope.chainId, scope.registry.toLowerCase(), scope.deploymentBlock);
      });
    }
    requireV4(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_scope'").get() &&
      db.prepare(`SELECT 1 FROM policy_scope WHERE id=1 AND community_id=? AND chain_id=?
                  AND registry=? AND deployment_block=?`)
        .get(scope.communityId, scope.chainId, scope.registry.toLowerCase(), scope.deploymentBlock), "indexer_scope_mismatch");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

interface Tip {
  enrollment_epoch: number;
  block_number: string;
  block_hash: Hex;
  override_epoch: string;
  opened: number;
  ready: number;
}

function tipFor(db: DatabaseSync, ns: Hex) {
  return db.prepare("SELECT * FROM policy_tip WHERE namespace_id=?").get(ns) as unknown as Tip | undefined;
}

function sellersFor(db: DatabaseSync, ns: Hex) {
  return db.prepare("SELECT seller FROM policy_seller WHERE namespace_id=? ORDER BY seller").all(ns)
    .map(row => getAddress(String(row.seller)));
}

function logIdentity(log: RpcLog) {
  return JSON.stringify([log.blockHash, log.blockNumber, log.transactionHash, log.transactionIndex,
    log.logIndex, log.address.toLowerCase(), log.topics, log.data]);
}

// A successful range query may silently omit a sibling log. Check every
// possible matching block independently before committing even a partial range.
async function receiptEvents(v: Verified, ns: Hex, block: Block<bigint, false, "safe">,
                             topics: Hex[], expected: Set<string>) {
  const { client } = v.reader;
  requireV4(Bloom.validate(block.logsBloom), "incomplete_history");
  if (!Bloom.contains(block.logsBloom, v.source.registry) || !Bloom.contains(block.logsBloom, ns)) return;
  const number = numberToHex(block.number);
  try {
    const batch = await client.request({ method: "eth_getBlockReceipts", params: [number] }).catch(() => null);
    const transactions = block.transactions;
    requireV4(transactions.length > 0 && (!batch || batch.length === transactions.length), "incomplete_history");
    let position = 0;
    let combinedBloom = 0n;
    for (const [i, hash] of transactions.entries()) {
      const receipt = batch ? batch[i] : await client.request({ method: "eth_getTransactionReceipt", params: [hash] });
      const index = numberToHex(i);
      requireV4(receipt && receipt.transactionHash === hash && receipt.transactionIndex === index &&
        receipt.blockHash === block.hash && receipt.blockNumber === number && Bloom.validate(receipt.logsBloom),
        "incomplete_history");
      combinedBloom |= BigInt(receipt.logsBloom);
      for (const log of receipt.logs) {
        requireV4(!log.removed && log.blockHash === block.hash && log.blockNumber === number &&
          log.transactionHash === hash && log.transactionIndex === index && log.logIndex === numberToHex(position++),
          "incomplete_history");
        if (getAddress(log.address) === v.source.registry && log.topics[1] === ns && topics.includes(log.topics[0]!)) {
          expected.add(logIdentity(log));
        }
      }
    }
    requireV4(combinedBloom === BigInt(block.logsBloom), "incomplete_history");
  } catch {
    throw new V4RegistryError("incomplete_history", "unverified block receipts");
  }
}

// Scalar events do not carry a complete policy. Read those fields directly at
// the safe pin. Only labels and sellers require durable discovery across ranges.
async function discover(v: Verified, row: StoredTldRecord, from: bigint, to: bigint, prior: Tip | undefined,
                        labels: Set<string>, sellers: Set<Address>) {
  const { client } = v.reader;
  const events = v.abi.filter((item): item is AbiEvent => item.type === "event" && tracked.has(item.name));
  const topics = events.map(event => toEventSelector(event));
  const expected = new Set<string>();
  const hashes = new Map<bigint, Hex>();
  let parent = prior?.block_hash;
  for (let n = from; n <= to; n++) {
    const block = await client.getBlock({ blockNumber: n });
    requireV4(block.number === n && (parent ? block.parentHash === parent : block.hash === v.source.deployment.blockHash),
      "reorg_detected");
    await receiptEvents(v, row.namespaceId, block, topics, expected);
    hashes.set(n, block.hash);
    parent = block.hash;
  }
  if (from > to && prior) return { hash: prior.block_hash, epoch: BigInt(prior.override_epoch), opened: !!prior.opened };
  const logs = await client.request({ method: "eth_getLogs", params: [{
    address: v.source.registry, fromBlock: numberToHex(from), toBlock: numberToHex(to),
    topics: [topics, row.namespaceId],
  }] });
  logs.sort((a, b) => Number(BigInt(a.blockNumber!) - BigInt(b.blockNumber!)) ||
    Number(a.transactionIndex) - Number(b.transactionIndex) || Number(a.logIndex) - Number(b.logIndex));
  const seen = new Map<string, string>();
  let epoch = BigInt(prior?.override_epoch ?? 0);
  let opened = !!prior?.opened;
  for (const log of logs) {
    requireV4(!log.removed && log.blockNumber && log.transactionIndex && log.logIndex && log.transactionHash &&
      log.blockHash && hashes.get(BigInt(log.blockNumber)) === log.blockHash &&
      getAddress(log.address) === v.source.registry, "reorg_detected");
    const key = log.blockHash + ":" + log.logIndex;
    const identity = logIdentity(log);
    if (seen.has(key)) {
      requireV4(seen.get(key) === identity, "conflicting_log");
      continue;
    }
    requireV4(expected.delete(identity), "incomplete_history");
    seen.set(key, identity);
    const { eventName, args } = decodeEventLog({ abi: events, topics: log.topics, data: log.data, strict: true });
    const fields = args as unknown as { namespaceId: Hex; label: string; nameKey: Hex; seller: Address;
      retiredOperatorPolicy: boolean; overrideEpoch: bigint; tld: string };
    requireV4(fields.namespaceId === row.namespaceId, "identity_mismatch");
    if (eventName === "NamespaceOpened") {
      requireV4(!opened && fields.tld === row.tld, "identity_mismatch");
      opened = true;
    }
    if (eventName === "NamespaceRebound" || eventName === "NamespaceOperatorReplaced" && fields.retiredOperatorPolicy) {
      labels.clear();
      sellers.clear();
      epoch++;
    }
    if (eventName === "NamespaceOperatorReplaced") epoch = fields.overrideEpoch;
    if (eventName === "SellerSet") sellers.add(getAddress(fields.seller));
    if (eventName === "PremiumPriceSet" || eventName === "PremiumPriceCleared" || eventName === "ReservationSet") {
      requireV4(sharedNameKeyFor(row.namespaceId, fields.label) === fields.nameKey, "identity_mismatch");
      labels.add(fields.label);
    }
  }
  requireV4(expected.size === 0, "incomplete_history");
  const end = await client.getBlock({ blockNumber: to });
  requireV4(end.number === to && end.hash === parent && (to !== v.reader.block.number || parent === v.reader.block.hash),
    "reorg_detected");
  return { hash: end.hash, epoch, opened };
}

/** One writer, one enrolled TLD and one bounded range per invocation. Repeat until snapshotReady. */
export async function syncOperatorPolicyIndex(options: PolicyOptions, tld: string, maxBlocks = 128) {
  requireV4(Number.isInteger(maxBlocks) && maxBlocks > 0 && maxBlocks <= 512, "invalid_range");
  const row = enrollment(options, tld);
  requireV4(row, "tld_not_found");
  const ns = row.namespaceId;
  const db = openIndex(options, false);
  try {
    const v = await verifySharedSourceV4(options.sourceOptions);
    const safe = v.reader.block;
    let prior = tipFor(db, ns);
    if (prior && (prior.enrollment_epoch !== row.enrollmentEpoch || BigInt(prior.block_number) > safe.number ||
        (await v.reader.client.getBlock({ blockNumber: BigInt(prior.block_number) })).hash !== prior.block_hash)) {
      db.prepare("DELETE FROM policy_tip WHERE namespace_id=?").run(ns);
      prior = undefined;
    }
    const from = prior ? BigInt(prior.block_number) + 1n : BigInt(v.source.deployment.blockNumber);
    const to = from + BigInt(maxBlocks - 1) < safe.number ? from + BigInt(maxBlocks - 1) : safe.number;
    const labels = new Set(db.prepare("SELECT label FROM policy_override WHERE namespace_id=?").all(ns).map(r => String(r.label)));
    const sellers = new Set(sellersFor(db, ns));
    const { hash, epoch, opened } = await discover(v, row, from, to, prior, labels, sellers);
    const ready = to === safe.number;
    const values = new Map<string, Awaited<ReturnType<typeof readOverride>>>();
    if (ready) {
      requireV4(!!await readAuthority(v, row) === opened, "incomplete_history");
      for (const label of labels) {
        const value = await readOverride(v, ns, label);
        if (value.primary !== null || value.claimant) values.set(label, value);
        else labels.delete(label);
      }
      for (const seller of sellers) {
        if (!await v.reader.read(v.source.registry, v.abi, "isSeller", [ns, seller])) sellers.delete(seller);
      }
    }
    await v.finish();
    requireV4(stillEnrolled(options, row), "enrollment_changed");
    transaction(db, () => {
      db.prepare("DELETE FROM policy_tip WHERE namespace_id=?").run(ns);
      db.prepare("INSERT INTO policy_tip VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(ns, row.enrollmentEpoch, String(to), hash, String(epoch), Number(opened), Number(ready));
      const put = db.prepare("INSERT INTO policy_override VALUES (?, ?, ?, ?, ?)");
      for (const label of labels) {
        const value = values.get(label);
        put.run(ns, label, value?.primary ?? null, value?.renewal ?? null, value?.claimant ?? null);
      }
      const allow = db.prepare("INSERT INTO policy_seller VALUES (?, ?)");
      for (const seller of sellers) allow.run(ns, seller);
    });
    return { indexedBlockNumber: to, snapshotReady: ready };
  } finally {
    db.close();
  }
}

function cursorFor(tip: Tip, row: StoredTldRecord, label: string) {
  return Buffer.from(JSON.stringify([row.namespaceId, row.enrollmentEpoch, tip.block_number, tip.block_hash,
    tip.override_epoch, label])).toString("base64url");
}

function parseCursor(cursor: string) {
  try {
    if (cursor.length > 512) throw Error();
    const fields = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(fields) && fields.length === 6 && /^0x[\da-f]{64}$/.test(fields[0]) &&
        Number.isSafeInteger(fields[1]) && fields[1] > 0 && typeof fields[2] === "string" && /^\d+$/.test(fields[2]) &&
        /^0x[\da-f]{64}$/.test(fields[3]) && typeof fields[4] === "string" && /^\d+$/.test(fields[4]) &&
        typeof fields[5] === "string" && /^[a-z0-9-]{1,63}$/.test(fields[5]) &&
        Buffer.from(JSON.stringify(fields)).toString("base64url") === cursor) return fields;
  } catch {}
  throw new V4RegistryError("invalid_cursor", "invalid cursor");
}

const unavailable = {
  safeBlockNumber: null, safeBlockHash: null, indexedBlockNumber: null, overrideEpoch: null,
  paymentTokenDecimals: null,
  indexUpToDate: false, snapshotReady: false, countsKnown: false, totalOverrides: null, pricedCount: null,
  blockedCount: null, claimantReservedCount: null, reservedCount: null, sellers: null, overrides: [], nextCursor: null,
};

export async function readOperatorOverrides(options: PolicyOptions, row: StoredTldRecord, params: URLSearchParams) {
  const raw = params.get("limit") ?? "50";
  requireV4(/^(?:[1-9]\d?|100)$/.test(raw) && params.getAll("limit").length <= 1, "invalid_limit");
  const limit = Number(raw);
  const cursor = params.get("cursor");
  requireV4(params.getAll("cursor").length <= 1, "invalid_cursor");
  const fields = cursor === null ? null : parseCursor(cursor);
  const local = localPolicy(options, row);
  const ns = row.namespaceId;
  let v: Verified | undefined;
  let paymentTokenDecimals: number | null = null;
  try {
    const verified = await verifySharedSourceV4(options.sourceOptions);
    [, paymentTokenDecimals] = await Promise.all([
      readAuthority(verified, row),
      readVerifiedPaymentTokenDecimals(verified.reader, verified.source.constructor.paymentToken),
    ]);
    await verified.finish();
    v = verified;
  } catch {
    // A stored snapshot alone cannot prove freshness, even on a per-TLD outage.
  }
  const safe = v?.reader.block;
  if (fields && safe) requireV4(fields[0] === ns && fields[1] === row.enrollmentEpoch &&
    fields[2] === String(safe.number) && fields[3] === safe.hash, "snapshot_changed");
  const empty = { ...local, ...unavailable, safeBlockNumber: safe?.number ?? null, safeBlockHash: safe?.hash ?? null, paymentTokenDecimals };
  if (!existsSync(options.policyDbPath)) return empty;
  const db = openIndex(options, true);
  try {
    const tip = tipFor(db, ns);
    if (!tip?.ready || !safe || tip.enrollment_epoch !== row.enrollmentEpoch ||
        tip.block_number !== String(safe.number) || tip.block_hash !== safe.hash) {
      return { ...empty, indexedBlockNumber: tip?.block_number ?? null };
    }
    if (fields) {
      requireV4(cursor === cursorFor(tip, row, fields[5]), "snapshot_changed");
      requireV4(db.prepare("SELECT 1 FROM policy_override WHERE namespace_id=? AND label=?").get(ns, fields[5]), "invalid_cursor");
    }
    // The reserved total is a union. A claimant hold can coexist with either
    // a blocked or a paid price. A zero override is explicit but never paid.
    const counts = db.prepare(`SELECT count(*) AS totalOverrides,
      count(*) FILTER (WHERE primary_price NOT IN ('not_for_sale','0')) AS pricedCount,
      count(*) FILTER (WHERE primary_price='not_for_sale') AS blockedCount,
      count(*) FILTER (WHERE reserved_for IS NOT NULL) AS claimantReservedCount,
      count(*) FILTER (WHERE primary_price='not_for_sale' OR reserved_for IS NOT NULL) AS reservedCount
      FROM policy_override WHERE namespace_id=?`).get(ns);
    const page = db.prepare(`SELECT * FROM policy_override WHERE namespace_id=? AND label>? ORDER BY label LIMIT ?`)
      .all(ns, fields?.[5] ?? "", limit + 1);
    const overrides = page.slice(0, limit).map(item => {
      const label = String(item.label);
      const parsed = parseNameLabel(label);
      return {
        label, displayLabel: parsed?.display ?? label, visibleLength: parsed?.visualLength ?? null,
        hasPremiumPrice: item.primary_price !== null, primaryPrice: item.primary_price,
        annualRenewalPrice: item.renewal_price, isBlocked: item.primary_price === "not_for_sale",
        reservedFor: item.reserved_for, isCommunityEntrance: label === local.entranceLabel,
      };
    });
    return {
      ...local, ...counts, safeBlockNumber: safe.number, safeBlockHash: safe.hash, overrideEpoch: tip.override_epoch,
      paymentTokenDecimals,
      indexUpToDate: true, indexedBlockNumber: tip.block_number, countsKnown: true, snapshotReady: true,
      sellers: sellersFor(db, ns), overrides,
      nextCursor: page.length > limit ? cursorFor(tip, row, overrides[limit - 1].label) : null,
    };
  } finally {
    db.close();
  }
}

/** Internal discovery keys only. Even a ready index cannot establish availability. */
export function readStoreCandidates(options: PolicyOptions, row: StoredTldRecord, after: string, limit: number) {
  requireV4(Number.isInteger(limit) && limit >= 1 && limit <= 20, "invalid_limit");
  if (!existsSync(options.policyDbPath)) return null;
  const db = openIndex(options, true);
  try {
    const tip = tipFor(db, row.namespaceId);
    if (!tip) return null;
    const keys = db.prepare(`SELECT label FROM policy_override
      WHERE namespace_id=? AND label>? ORDER BY label LIMIT ?`).all(row.namespaceId, after, limit + 1);
    return { tip, labels: keys.slice(0, limit).map(key => String(key.label)), more: keys.length > limit };
  } finally {
    db.close();
  }
}
