import { getAddress, zeroAddress, type Address, type Hex } from "viem";
import { ERC20_PAYMENT_ABI } from "./member-payment-evidence.ts";
import { formatShownName } from "./name-label.ts";
import { readAuthority, readOverride, type Verified } from "./operator-policy-read.ts";
import { NOT_FOR_SALE } from "./tld-admission.ts";
import type { StoredTldRecord } from "./tld-store.ts";
import { NameStatusV5, requireV4 } from "./v4-codec.ts";

interface PaidQuote {
  status: number;
  reservedFor: Address;
  paymentToken: Address;
  primaryPrice: bigint;
  annualRenewalPrice: bigint;
  totalCost: bigint;
  authorityValidUntil: bigint;
  purchasable: boolean;
}

export async function storeAuthority(v: Verified, row: StoredTldRecord) {
  const authority = await readAuthority(v, row);
  if (!authority?.opened || authority.paused || !authority.issuanceEnabled || authority.validUntil <= v.checkTime()) return null;
  const read = (fn: string) => v.reader.read(v.source.registry, v.abi, fn, [row.namespaceId]);
  const [sale, successor] = await Promise.all([
    read("saleConfig") as Promise<{ salesEnabled: boolean }>,
    read("successor") as Promise<{ active: Address }>,
  ]);
  return sale.salesEnabled && successor.active === zeroAddress ? authority : null;
}

export interface TermsQuery {
  label: string;
  signerWallet: Address;
  years: number;
}

/** Reservations are independent of purchasability. Never return a raw registry tuple. */
async function offer(v: Verified, ns: Hex, label: string, validUntil: bigint, terms?: TermsQuery) {
  const override = await readOverride(v, ns, label);
  if (override.claimant && override.claimant !== terms?.signerWallet) return { status: "reserved" } as const;
  if (!terms && (!override.primary || override.primary === "0" || override.primary === "not_for_sale")) {
    return { status: "not_for_sale" } as const;
  }
  const years = terms?.years ?? 1;
  const q = await v.reader.read(v.source.registry, v.abi, "quotePaid", [ns, label, years]) as PaidQuote;
  requireV4((q.reservedFor === zeroAddress || getAddress(q.reservedFor) === override.claimant) &&
    getAddress(q.paymentToken) === getAddress(v.source.constructor.paymentToken) &&
    q.authorityValidUntil === validUntil, "inconsistent_quote");
  if (q.status !== NameStatusV5.Unknown && q.status !== NameStatusV5.Released) return { status: "taken" } as const;
  if (!q.purchasable || q.primaryPrice === 0n || q.primaryPrice === NOT_FOR_SALE) {
    return { status: "not_for_sale" } as const;
  }
  requireV4(q.totalCost === q.primaryPrice + BigInt(years - 1) * q.annualRenewalPrice &&
    (override.primary === null || (override.primary === String(q.primaryPrice) &&
      override.renewal === String(q.annualRenewalPrice))), "inconsistent_quote");
  return { status: "for_sale", firstYearPrice: q.primaryPrice, annualRenewalPrice: q.annualRenewalPrice,
    totalCost: q.totalCost } as const;
}

export async function storeListing(v: Verified, row: StoredTldRecord, label: string, validUntil: bigint) {
  const result = await offer(v, row.namespaceId, label, validUntil);
  if (result.status !== "for_sale") return null;
  return { label, shownName: formatShownName(label, row.tld), firstYearPrice: result.firstYearPrice };
}

export async function storeTerms(v: Verified, row: StoredTldRecord, query: TermsQuery, validUntil: bigint) {
  const result = await offer(v, row.namespaceId, query.label, validUntil, query);
  if (result.status !== "for_sale") return result;
  const [balance, year] = await Promise.all([
    v.reader.read(v.source.constructor.paymentToken, ERC20_PAYMENT_ABI, "balanceOf", [query.signerWallet]) as Promise<bigint>,
    v.reader.read(v.source.registry, v.abi, "YEAR", []) as Promise<bigint>,
  ]);
  const now = v.reader.block.timestamp;
  const deadline = now + 600n < validUntil ? now + 600n : validUntil;
  requireV4(deadline > v.checkTime(), "stale_state");
  return { ...result, years: query.years, balance, authorityValidUntil: validUntil, deadline,
    proposedExpiry: now + BigInt(query.years) * year };
}
