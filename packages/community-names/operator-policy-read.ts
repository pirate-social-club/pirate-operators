import { getAddress, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { parseNameLabel } from "./name-label.ts";
import { NOT_FOR_SALE } from "./tld-admission.ts";
import { openReadOnlyClaimsDb, type ReadOnlyClaimsDbHandle, type StoredTldRecord } from "./tld-store.ts";
import type { AuthorityStateV4, ScopeStateV4 } from "./v4-claims.ts";
import { requireV4, sharedNamespaceIdFor, V4RegistryError } from "./v4-codec.ts";
import {
  parseSharedRegistrySourceV4,
  readVerifiedPaymentTokenDecimals,
  verifySharedSourceV4,
  type SharedV4SourceOptions,
} from "./v4-source.ts";

export interface PolicyOptions {
  claimsDbPath: string;
  policyDbPath: string;
  communityId: Hex;
  sourceOptions: SharedV4SourceOptions;
  entranceLabel(tld: string): string | null;
}

export function policyScope(options: PolicyOptions) {
  const source = parseSharedRegistrySourceV4(options.sourceOptions.source);
  requireV4(/^0x[0-9a-f]{64}$/i.test(options.communityId) && source.chainId !== 4326, "invalid_config");
  return {
    communityId: options.communityId.toLowerCase() as Hex, chainId: source.chainId,
    registry: getAddress(source.registry), deploymentBlock: source.deployment.blockNumber,
  };
}

export function withClaims<T>(options: PolicyOptions, read: (claims: ReadOnlyClaimsDbHandle) => T) {
  const claims = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    requireV4(claims.assertScopeMatches(policyScope(options)), "indexer_scope_mismatch");
    return read(claims);
  } finally {
    claims.close();
  }
}

export function enrollment(options: PolicyOptions, tld: string) {
  const row = withClaims(options, db => db.listTlds({ includeRetired: true }).find(row => row.tld === tld));
  if (row) requireV4(row.namespaceId === sharedNamespaceIdFor(tld), "indexer_scope_mismatch");
  return row;
}

export function stillEnrolled(options: PolicyOptions, row: StoredTldRecord) {
  const current = enrollment(options, row.tld);
  return current?.enrollmentEpoch === row.enrollmentEpoch && current.retired === row.retired;
}

export function localPolicy(options: PolicyOptions, row: StoredTldRecord) {
  const { tld, namespaceId, enrollmentEpoch, claimsEnabled, retired } = row;
  const entrance = options.entranceLabel(tld);
  const entranceLabel = entrance === null ? null : parseNameLabel(entrance)?.ascii;
  requireV4(entranceLabel !== undefined, "invalid_config");
  return { tld, displayTld: parseNameLabel(tld)?.display ?? tld, namespaceId, enrollmentEpoch,
    claimsEnabled, retired, entranceLabel };
}

export type Verified = Awaited<ReturnType<typeof verifySharedSourceV4>>;

export async function readAuthority(v: Verified, row: StoredTldRecord) {
  try {
    const state = await v.reader.read(v.source.registry, v.abi, "authority", [row.namespaceId]) as AuthorityStateV4;
    if (!state.tld || state.revision === 0n) return null;
    requireV4(state.tld === row.tld, "identity_mismatch");
    return state;
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "rpc_error" &&
        error.message.includes(toFunctionSelector("NamespaceUnknown()"))) return null;
    throw error;
  }
}

const price = (amount: bigint) => amount === NOT_FOR_SALE ? "not_for_sale" : String(amount);

export async function readOverride(v: Verified, namespaceId: Hex, label: string) {
  const args = [namespaceId, label];
  const [[set, primary, renewal], claimant] = await Promise.all([
    v.reader.read(v.source.registry, v.abi, "premiumPriceOf", args) as Promise<[boolean, bigint, bigint]>,
    v.reader.read(v.source.registry, v.abi, "reservedFor", args) as Promise<Address>,
  ]);
  return {
    primary: set ? price(primary) : null, renewal: set ? String(renewal) : null,
    claimant: claimant === zeroAddress ? null : getAddress(claimant),
  };
}

const unknown = {
  safeBlockNumber: null, safeBlockHash: null, authorityStatus: "unknown", authorityValidUntil: null,
  authorityRevision: null, bindingRevision: null, policyRevision: null, controller: null, operator: null,
  payee: null, paymentToken: null, paymentTokenDecimals: null, issuanceEnabled: null, salesEnabled: null, royaltyBps: null, pirateFeeBps: null,
  totalClaimLimit: null, totalClaims: null, scopeClaimLimit: null, scopeTotalClaims: null, scopeEnabled: null,
  minFreeLabelLength: null, configured: null, successor: null, lengthPrices: null, hasExtraTiers: null,
  distinctLongRenewals: null, entranceProtectionDrift: null,
};

export async function readOperatorPolicy(options: PolicyOptions, row: StoredTldRecord) {
  const local = localPolicy(options, row);
  try {
    const v = await verifySharedSourceV4(options.sourceOptions);
    const a = await readAuthority(v, row);
    const pin = { safeBlockNumber: v.reader.block.number, safeBlockHash: v.reader.block.hash };
    if (!a) {
      await v.finish();
      return { ...local, ...unknown, ...pin, authorityStatus: "unopened" };
    }
    const read = (name: string, ...args: Hex[]) => v.reader.read(v.source.registry, v.abi, name, [row.namespaceId, ...args]);
    const [sale, policy, scope, successor, tiers, paymentToken, entrance] = await Promise.all([
      read("saleConfig") as Promise<{ operator: Address; payee: Address; pirateFeeBps: number; salesEnabled: boolean; royaltyBps: number }>,
      read("policy") as Promise<{ revision: bigint; totalClaimLimit: bigint; totalClaims: bigint; minFreeLabelLength: number; configured: boolean }>,
      read("scope", options.communityId) as Promise<ScopeStateV4>,
      read("successor"),
      read("lengthPrices") as Promise<Array<{ primaryPrice: bigint; annualRenewalPrice: bigint }>>,
      v.reader.read(v.source.registry, v.abi, "paymentToken"),
      local.entranceLabel && readOverride(v, row.namespaceId, local.entranceLabel),
    ]);
    const paymentTokenDecimals = await readVerifiedPaymentTokenDecimals(v.reader, getAddress(paymentToken as Address));
    await v.finish();
    return {
      ...local, ...pin, ...sale, paymentToken, paymentTokenDecimals, successor,
      authorityStatus: a.paused ? "paused" : a.validUntil <= v.checkTime() ? "expired" : "open",
      authorityValidUntil: a.validUntil, authorityRevision: a.revision, bindingRevision: a.bindingRevision,
      controller: a.controller, issuanceEnabled: a.issuanceEnabled, policyRevision: policy.revision,
      totalClaimLimit: policy.totalClaimLimit, totalClaims: policy.totalClaims, configured: policy.configured,
      minFreeLabelLength: policy.minFreeLabelLength, scopeClaimLimit: scope.totalClaimLimit,
      scopeTotalClaims: scope.totalClaims, scopeEnabled: scope.enabled,
      lengthPrices: tiers.map((tier, i) => ({
        length: i + 1, repeats: i === tiers.length - 1,
        primaryPrice: price(tier.primaryPrice), annualRenewalPrice: String(tier.annualRenewalPrice),
      })),
      hasExtraTiers: tiers.length > 8,
      distinctLongRenewals: tiers.slice(8).some(tier => tier.annualRenewalPrice !== tiers[7].annualRenewalPrice),
      entranceProtectionDrift: entrance ? entrance.primary !== "not_for_sale" && !entrance.claimant : null,
    };
  } catch {
    return { ...local, ...unknown };
  }
}
