import { isDeepStrictEqual } from "node:util";
import { erc20Abi, getAddress, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { check, evidence, WriteIssue } from "./operator-write-intent.ts";
import type { Verified } from "./operator-policy-read.ts";
import { NOT_FOR_SALE } from "./tld-admission.ts";
import type { AuthorityStateV4 } from "./v4-claims.ts";
import { NameStatusV5, requireV4, sharedNameKeyFor, sharedTokenIdFor, V4RegistryError } from "./v4-codec.ts";
import { PinnedV4Reader, type SharedV4SourceOptions } from "./v4-source.ts";

export const YEAR = 31_536_000n;
export const GRACE = 2_592_000n;
export type Asset = { chainId: 31337 | 6343; address: Address; decimals: number };
export type Enrollment = { tld: string; namespaceId: Hex; enrollmentEpoch: number; entrance: string | null };
export type Order = { signer: Address; years: number } & (
  { action: "buy"; label: string } | { action: "renew"; tokenId: bigint }
);
type Paid = {
  generation: bigint; status: number; reservedFor: Address; paymentToken: Address; primaryPrice: bigint;
  annualRenewalPrice: bigint; totalCost: bigint; pirateFeeBps: number; royaltyBps: number; payee: Address;
  authorityValidUntil: bigint; purchasable: boolean;
};

export async function latestReader(v: Verified, options: SharedV4SourceOptions) {
  const latest = await PinnedV4Reader.open(options.rpcUrl, "latest", BigInt(v.source.chainId), options.rpcRetry);
  const safe = v.reader.block;
  evidence(latest.block.number >= safe.number && latest.block.timestamp >= safe.timestamp &&
    (latest.block.number !== safe.number || latest.block.hash === safe.hash), "heads_unsettled");
  return latest;
}

export async function agreed<T>(v: Verified, latest: PinnedV4Reader, read: (reader: PinnedV4Reader) => Promise<T>) {
  const [safe, tip] = await Promise.all([read(v.reader), read(latest)]);
  evidence(isDeepStrictEqual(safe, tip), "heads_unsettled");
  return safe;
}

export async function verifyAsset(v: Verified, reader: PinnedV4Reader, asset: Asset) {
  const { registry, chainId } = v.source;
  requireV4(asset.chainId === chainId && asset.address !== zeroAddress &&
    getAddress(asset.address) === getAddress(v.source.constructor.paymentToken), "asset_mismatch");
  const [token, decimals] = await Promise.all([
    reader.read(registry, v.abi, "paymentToken"), reader.read(asset.address, erc20Abi, "decimals"),
  ]);
  requireV4(token === getAddress(asset.address) && decimals === asset.decimals, "asset_mismatch");
}

export async function funds(v: Verified, reader: PinnedV4Reader, asset: Asset, signer: Address) {
  const [balance, allowance] = await Promise.all([
    reader.read(asset.address, erc20Abi, "balanceOf", [signer]) as Promise<bigint>,
    reader.read(asset.address, erc20Abi, "allowance", [signer, v.source.registry]) as Promise<bigint>,
  ]);
  return { balance, allowance };
}

function registryRead(v: Verified, reader: PinnedV4Reader) {
  return <T>(method: string, ...args: unknown[]) =>
    reader.read(v.source.registry, v.abi, method, args) as Promise<T>;
}

export async function tokenState(v: Verified, reader: PinnedV4Reader, tokenId: bigint) {
  const read = registryRead(v, reader);
  const status = await read<number>("status", tokenId);
  if (status === NameStatusV5.Unknown) return null;
  const [namespaceId, nameKey, label, generation, recordVersion, registrant, expiry, annualRenewalPrice, royaltyBps] =
    await Promise.all([
      read<Hex>("namespaceOf", tokenId), read<Hex>("nameKeyOf", tokenId), read<string>("labelOf", tokenId),
      read<bigint>("generationOf", tokenId), read<bigint>("recordVersion", tokenId),
      read<Address>("registrant", tokenId), read<bigint>("expiresAt", tokenId),
      read<bigint>("lockedRenewalPrice", tokenId), read<number>("lockedRoyaltyBps", tokenId),
    ]);
  requireV4(nameKey === sharedNameKeyFor(namespaceId, label) && tokenId === sharedTokenIdFor(nameKey, generation),
    "identity_mismatch");
  const now = reader.block.timestamp;
  const graceEnd = expiry + GRACE;
  const eligible = (status === NameStatusV5.Active && now < expiry) ||
    (status === NameStatusV5.Grace && expiry <= now && now < graceEnd);
  const availableYears = [1, 2, 3, 4, 5].filter(n => eligible && expiry + BigInt(n) * YEAR <= now + 10n * YEAR);
  return { tokenId, namespaceId, nameKey, label, generation, recordVersion, status, registrant, expiry, graceEnd,
    annualRenewalPrice, royaltyBps, availableYears };
}

async function facts(v: Verified, reader: PinnedV4Reader, row: Enrollment, order: Order) {
  const { namespaceId: ns } = row;
  const read = registryRead(v, reader);
  const authority = await read<AuthorityStateV4>("authority", ns).catch(error => {
    if (error instanceof V4RegistryError && error.code === "rpc_error" &&
        error.message.includes(toFunctionSelector("NamespaceUnknown()"))) return null;
    throw error;
  });
  if (!authority?.tld || authority.revision === 0n) return null;
  requireV4(authority.tld === row.tld, "identity_mismatch");
  if (order.action === "renew") {
    const state = await tokenState(v, reader, order.tokenId);
    if (!state) return { action: "renew", token: null } as const;
    // Other durations may become available as chain time advances.
    const { availableYears, ...token } = state;
    return { action: "renew", token, eligible: authority.opened && availableYears.includes(order.years) } as const;
  }
  const { label, years } = order;
  const [paid, sale, policy, successor, current, reserved, prices] = await Promise.all([
    read<Paid>("quotePaid", ns, label, years),
    read<{ salesEnabled: boolean; payee: Address; royaltyBps: number; pirateFeeBps: number }>("saleConfig", ns),
    read<{ revision: bigint }>("policy", ns), read<{ active: Address }>("successor", ns),
    read<[bigint, bigint, number]>("currentToken", ns, label), read<Address>("reservedFor", ns, label),
    read<[bigint, bigint]>("priceOf", ns, label),
  ]);
  requireV4(paid.paymentToken === getAddress(v.source.constructor.paymentToken), "asset_mismatch");
  return { action: "buy", authority, unexpired: reader.block.timestamp < authority.validUntil,
    paid, sale, policyRevision: policy.revision, successor: successor.active, current, reserved, prices, label } as const;
}

export async function terms(v: Verified, latest: PinnedV4Reader, row: Enrollment, order: Order, reviewed = false) {
  const f = await agreed(v, latest, reader => facts(v, reader, row, order));
  const { signer, years } = order;
  check(f, order.action === "buy" ? "not_purchasable" : "not_renewable");
  if (f.action === "renew") {
    const { token } = f;
    if (!token || token.namespaceId !== row.namespaceId) throw new WriteIssue(404, "token_not_found");
    check(f.eligible, "not_renewable");
    if (token.registrant !== signer) {
      if (reviewed) throw new WriteIssue(409, "terms_changed");
      throw new WriteIssue(403, "not_registrant");
    }
    return { action: f.action, ...token, proposedExpiry: token.expiry + BigInt(years) * YEAR,
      totalCost: BigInt(years) * token.annualRenewalPrice };
  }
  const { authority: a, sale, paid: q, current: [previous, generation, status], prices, label } = f;
  if (label === row.entrance || (f.reserved !== zeroAddress && getAddress(f.reserved) !== signer)) {
    throw new WriteIssue(403, "protected_name");
  }
  check(a.opened && a.issuanceEnabled && !a.paused && f.unexpired && f.successor === zeroAddress &&
    sale.salesEnabled && q.purchasable && q.primaryPrice > 0n && q.primaryPrice !== NOT_FOR_SALE &&
    generation < (1n << 64n) - 1n && (status === NameStatusV5.Unknown || status === NameStatusV5.Released),
    "not_purchasable");
  const nameKey = sharedNameKeyFor(row.namespaceId, label);
  requireV4((generation === 0n ? previous === 0n : previous === sharedTokenIdFor(nameKey, generation)) &&
    q.generation === generation + 1n && q.status === status && q.reservedFor === f.reserved &&
    q.payee === sale.payee && q.royaltyBps === sale.royaltyBps && q.pirateFeeBps === sale.pirateFeeBps &&
    q.authorityValidUntil === a.validUntil && q.primaryPrice === prices[0] && q.annualRenewalPrice === prices[1] &&
    q.totalCost === q.primaryPrice + BigInt(years - 1) * q.annualRenewalPrice, "quote_mismatch");
  return { action: f.action, ...q, nameKey, label, recipient: signer, tokenId: sharedTokenIdFor(nameKey, q.generation),
    bindingRevision: a.bindingRevision, policyRevision: f.policyRevision };
}
export type Terms = Awaited<ReturnType<typeof terms>>;
