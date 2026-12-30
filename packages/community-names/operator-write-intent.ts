import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { parseNameLabel, parseTldLabel } from "./name-label.ts";
import { NOT_FOR_SALE } from "./tld-admission.ts";

export class WriteIssue extends Error {
  readonly status: number;
  blockedPrice?: { primary: string; renewal: string | null };
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
  }
}

export function valid(test: unknown): asserts test {
  if (!test) throw new WriteIssue(400, "invalid_request");
}

export function check(test: unknown, reason = "snapshot_changed"): asserts test {
  if (!test) throw new WriteIssue(409, reason);
}

export function evidence(test: unknown, reason = "reconcile_submission"): asserts test {
  if (!test) throw new WriteIssue(202, reason);
}

export async function readBody(request: Request) {
  const limit = 16_384;
  valid(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json" &&
    Number(request.headers.get("content-length")) <= limit && request.body);
  const reader = request.body.getReader();
  try {
    const bytes = new Uint8Array(limit);
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > limit) {
        void reader.cancel().catch(() => {});
        throw new Error();
      }
      bytes.set(value, length);
      length += value.length;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))) as unknown;
  } catch {
    throw new WriteIssue(400, "invalid_request");
  } finally {
    reader.releaseLock();
  }
}

function fields(input: unknown, ...keys: string[]) {
  valid(input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).every(key => keys.includes(key)));
  return input as Record<string, unknown>;
}

function hash(value: unknown) {
  valid(typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value) && BigInt(value) !== 0n);
  return value.toLowerCase() as Hex;
}

function address(value: unknown) {
  valid(typeof value === "string" && isAddress(value) && value !== zeroAddress);
  return getAddress(value);
}

function label(value: unknown) {
  const parsed = typeof value === "string" && parseNameLabel(value);
  valid(parsed);
  return parsed.ascii;
}

function amount(value: unknown) {
  valid(typeof value === "string" && /^(0|[1-9][0-9]{0,38})$/.test(value) && BigInt(value) < 1n << 128n);
  return BigInt(value);
}

function pair(input: unknown) {
  const row = fields(input, "primary", "renewal");
  const primaryPrice = row.primary === "not_for_sale" ? NOT_FOR_SALE : amount(row.primary);
  valid(primaryPrice > 0n);
  return { primaryPrice, annualRenewalPrice: amount(row.renewal) };
}

function list<T>(value: unknown, parse: (item: unknown) => T, limit = 16): T[] {
  valid(Array.isArray(value) && value.length > 0 && value.length <= limit);
  return value.map(parse);
}

function keyed<T>(rows: T[], key: (row: T) => string) {
  valid(new Set(rows.map(key)).size === rows.length);
  return rows.sort((a, b) => key(a) < key(b) ? -1 : 1);
}

function destination(value: unknown): Address | { tld: string; label: string } {
  valid(typeof value === "string");
  if (isAddress(value)) return address(value);
  const parts = value.split(".");
  const tld = parts.length === 2 && parseTldLabel(parts[1]);
  valid(tld);
  return { tld, label: label(parts[0]) };
}

export function previewIntent(body: unknown) {
  const request = fields(body, "review", "changes");
  const r = fields(request.review, "operator", "enrollmentEpoch", "safeBlockHash", "safeBlockNumber");
  valid(typeof r.enrollmentEpoch === "number" && Number.isSafeInteger(r.enrollmentEpoch) && r.enrollmentEpoch >= 0);
  const review = { operator: address(r.operator), enrollmentEpoch: r.enrollmentEpoch,
    safeBlockHash: hash(r.safeBlockHash), safeBlockNumber: amount(r.safeBlockNumber) };
  const c = fields(request.changes, "tiers", "premiums", "reservations", "sellers", "salesEnabled", "royaltyBps", "gift");
  valid(Object.keys(c).length && (c.gift === undefined || Object.keys(c).length === 1));
  const { salesEnabled, royaltyBps } = c;
  valid(salesEnabled === undefined || typeof salesEnabled === "boolean");
  valid(royaltyBps === undefined || typeof royaltyBps === "number" && Number.isInteger(royaltyBps) &&
    royaltyBps >= 0 && royaltyBps <= 10_000);
  const tiers = c.tiers === undefined ? null : list(c.tiers, pair, 10);
  let last = NOT_FOR_SALE;
  for (const tier of tiers ?? []) {
    if (tier.primaryPrice === NOT_FOR_SALE) continue;
    valid(tier.primaryPrice <= last);
    last = tier.primaryPrice;
  }
  const premiums = c.premiums === undefined ? [] : keyed(list(c.premiums, item => {
    const p = fields(item, "label", "price");
    return { label: label(p.label), price: p.price === null ? null : pair(p.price) };
  }), p => p.label);
  const reservations = c.reservations === undefined ? [] : keyed(list(c.reservations, item => {
    const p = fields(item, "label", "claimant");
    return { label: label(p.label), claimant: p.claimant === null ? null : address(p.claimant) };
  }), p => p.label);
  const sellers = c.sellers === undefined ? [] : keyed(list(c.sellers, item => {
    const p = fields(item, "address", "allowed");
    valid(typeof p.allowed === "boolean");
    return { address: address(p.address), allowed: p.allowed };
  }), p => p.address);
  const raw = c.gift === undefined ? null : fields(c.gift, "label", "recipient");
  const gift = raw && { label: label(raw.label), recipient: destination(raw.recipient) };
  return { review, tiers, premiums, reservations, sellers, salesEnabled: salesEnabled ?? null,
    royaltyBps: royaltyBps ?? null, gift };
}

export type Intent = ReturnType<typeof previewIntent>;
export type Pair = ReturnType<typeof pair>;

export function resumeHint(body: unknown) {
  const r = fields(body, "planId", "transactionHash");
  return { planId: hash(r.planId), transactionHash: r.transactionHash === undefined ? null : hash(r.transactionHash) };
}

export function checkSurface(intent: Intent, surface: "setup" | "manage") {
  if (surface !== "manage" && (surface !== "setup" || intent.gift ||
      intent.premiums.some(p => p.price && p.price.primaryPrice !== NOT_FOR_SALE))) {
    throw new WriteIssue(403, "forbidden");
  }
}
