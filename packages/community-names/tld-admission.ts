// Idempotent SharedNameRegistryV4 TLD admission, 30-day attestation refresh
// (with Handshake holder address + nameserver + DNSSEC continuity verification),
// and safe pre-cutover verification for moving a live TLD that carries `club.<tld>`.
import { createHash } from "node:crypto";
import {
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import {
  applyParentAndZoneObservation,
  createInitialDsLifecycle,
  evaluateDsDelegationState,
  formatDsString,
  recordIssuedKeyset,
  type ApplyObservationOptions,
  type AuthoritativeZoneHealth,
  type DsRecord,
  type ParentChainObservation,
} from "./hns-ds-lifecycle.ts";
import type { HsdResource } from "./hns-custody-verifier.ts";
import { entranceTlsaOwner, parseEntranceHostname } from "./hns-entrance-records.ts";
import {
  DNS_TYPE_CODES,
  queryDnsTcp,
  queryDnsUdp,
  type DnsQueryResult,
  type HsdRpcClient,
  type QueryDnsType,
} from "./hns-regtest-dns.ts";
import {
  buildSignedZonePlan,
  normalizeFqdn,
  probeAuthoritativeZoneHealth,
  publishSignedZone,
  type PowerDnsClient,
  type StaticZonePolicy,
  type ZoneRrset,
} from "./pirate-zone-publisher.ts";
import {
  scopeAuthorizationTypedDataV4,
  type AuthorityStateV4,
  type ScopeAuthorizationV4,
  type ScopeStateV4,
} from "./v4-claims.ts";
import {
  decodeA,
  decodeAAAA,
  decodeTLSA,
  encodeA,
  encodeAAAA,
  encodeTLSA,
  isCanonicalSharedLabel,
  isCanonicalTldLabel,
  requireNonzeroAddress,
  requireNonzeroBytes32,
  sharedNamespaceIdFor,
  V4RegistryError,
} from "./v4-codec.ts";
import {
  sharedRegistryV4Abi,
  verifySharedSourceV4,
  type SharedV4SourceOptions,
} from "./v4-source.ts";

export const NOT_FOR_SALE = (1n << 256n) - 1n;
export const MAX_LENGTH_TIERS = 10;
export const MAX_AUTHORITY_LIFETIME_SECONDS = 730n * 86400n;
export const DEFAULT_ADMISSION_MIN_FREE_LENGTH = 8;
export const DEFAULT_RENEW_BEFORE_EXPIRY_SECONDS = 7n * 86400n;
export const HNS_BLOCK_TARGET_SECONDS = 600n;
const ZERO_DIGEST = `0x${"0".repeat(64)}` as Hex;
const NAMESPACE_UNKNOWN_SELECTOR = keccak256(stringToHex("NamespaceUnknown()")).slice(0, 10).toLowerCase();

export type RegistryCallerRole = "admin" | "operator" | "refresher";

export interface PriceTierV5 {
  readonly primaryPrice: bigint;
  readonly annualRenewalPrice: bigint;
}

/** Open list of per-label special rules that override default length-tier pricing.
 * For now only `reserved` is active; any unknown rule kind fails closed as not available (`NOT_FOR_SALE`). */
export interface SpecialNameRule {
  readonly label: string;
  readonly kind: string;
  /** Deliberate annual renewal price stored alongside `NOT_FOR_SALE` on chain.
   * Defaults to `reservedRenewalPrice ?? annualRenewalPrice` if omitted. */
  readonly annualRenewalPrice?: bigint;
}

export const DEFAULT_SPECIAL_RULES_BATCH_SIZE = 50;

export interface PlannedRegistryAction {
  readonly step: number;
  readonly functionName:
    | "registerNamespace"
    | "setLengthPrices"
    | "setPremiumPrices"
    | "configurePolicy"
    | "attestNamespace"
    | "refreshNamespace"
    | "authorizeScope";
  readonly callerRole: RegistryCallerRole;
  readonly to: Address;
  readonly args: readonly unknown[];
  readonly calldata: Hex;
  readonly reason: string;
}

export interface HnsContinuityVerificationInput {
  network: "main" | "regtest";
  /** Expected Handshake TLD owner address (`hs1...` / `rs1...`). Required for refresh; optional on first admit (recorded if omitted). */
  expectedHolderAddress?: string;
  /** Observed Handshake TLD owner address (`hs1...` / `rs1...`) read from the current owner output. */
  observedHolderAddress: string | null;
  expectedNsTargets: readonly string[];
  expectedGlueAddresses: readonly string[];
  parentObservation: ParentChainObservation;
  zoneHealth: AuthoritativeZoneHealth;
  minRemainingHnsBlocks?: number;
  maxObservationAgeSeconds?: number;
  dsApplyOptions?: ApplyObservationOptions;
}

export interface TldAdmissionInput {
  tld: string;
  operator: Address;
  payee: Address;
  /** Platform fee share in basis points (0..10000). Must be explicit — no default. */
  pirateFeeBps: number;
  /** Max lifetime per attestation/refresh (1..30 days). */
  maxAuthorityLifetimeSeconds: bigint;
  /** Lifetime for this initial attestation (1..maxAuthorityLifetimeSeconds). */
  attestationLifetimeSeconds: bigint;
  /** Default annual renewal price (seeds `registerNamespace` tier 0 and defaults any tier or reserved label
   * without an explicit per-length / per-rule renewal price). */
  annualRenewalPrice: bigint;
  /** Optional explicit renewal price for reserved labels when not overridden per rule (defaults to `annualRenewalPrice`). */
  reservedRenewalPrice?: bigint;
  /** Total namespace free-claim cap. */
  namespaceClaimLimit: bigint;
  /** Minimum free label length (default 8; max 10 tiers). */
  minFreeLabelLength?: number;
  /** Optional explicit per-length `(primaryPrice, annualRenewalPrice)` schedule (1..10 rows).
   * Separate from `minFreeLabelLength`, so lengths 8, 9, and 10+ can each carry distinct renewal prices
   * while their first-year prices stay `NOT_FOR_SALE` so free claims remain open. */
  lengthTiers?: readonly PriceTierV5[];
  /** Optional prices for lengths 1..(minFreeLabelLength-1) when `lengthTiers` is omitted. Must follow contract rules:
   * each finite tier > 0, <= uint128.max, monotonically non-increasing; tiers at `>= minFreeLabelLength` are NOT_FOR_SALE. */
  shorterTierPrices?: readonly bigint[];
  /** Optional per-length renewal prices (length `minFreeLabelLength..10`) when `lengthTiers` is omitted. */
  lengthRenewalPrices?: readonly bigint[];
  /** Entrance hostname if this TLD also carries the community's app (e.g. `club.testtld`).
   * Its label is automatically closed with `setPremiumPrices(..., NOT_FOR_SALE)` BEFORE the TLD opens. */
  entranceHostname?: string;
  /** Additional labels nobody can take (written via `setPremiumPrices(..., NOT_FOR_SALE)` before opening). */
  reservedLabels?: readonly string[];
  /** Open-list per-name rules written in batches before opening (reserved and any unknown kinds fail
   * closed as `NOT_FOR_SALE` so nobody can take them). */
  specialNameRules?: readonly SpecialNameRule[];
  /** Maximum labels per on-chain batch call (default 50). */
  rulesPerBatch?: number;
  /** When true, allows updating price/reserved policy even on an already-opened TLD.
   * When false (default), an already-opened TLD only reports differences in `policyDiffs` without overwriting moderator edits. */
  forceUpdateOpenedPolicy?: boolean;
  /** Live Handshake ownership, NS, glue, and DNSSEC verification (required before opening a TLD). */
  hnsVerification: HnsContinuityVerificationInput;
  /** Namespace authority hash & evidence hash for `attestNamespace`. */
  authorizationHash: Hex;
  evidenceHash: Hex;
  /** Community scope to authorize after attestation. */
  scope: {
    communityId: Hex;
    installationId: Hex;
    controller: Address;
    evidenceHash: Hex;
    submitter: Address;
    grantSigner: Address;
    totalClaimLimit: bigint;
  };
}

export interface AlreadyOwnedReservedLabel {
  readonly label: string;
  readonly tokenId: string;
  readonly status: "active" | "grace";
  readonly owner: Address;
}

export interface TldAdmissionPlan {
  readonly schema: "pirate.v4-tld-admission-plan/1";
  readonly status: "ready" | "already_converged" | "pending_finality" | "blocked" | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly chainId?: number;
  readonly registry?: Address;
  readonly safeBlockNumber?: string;
  readonly safeBlockHash?: Hex;
  readonly observedHolderAddress?: string;
  readonly reservedLabels: string[];
  readonly specialNameRules: Array<{
    label: string;
    kind: string;
    onChainEffect: "NOT_FOR_SALE";
    annualRenewalPrice: string;
  }>;
  readonly alreadyOwnedReservedLabels: AlreadyOwnedReservedLabel[];
  readonly policyDiffs: string[];
  readonly pendingFinalitySteps: string[];
  readonly reasons: string[];
  readonly lengthPrices: string[];
  readonly lengthTiers: Array<{ primaryPrice: string; annualRenewalPrice: string }>;
  readonly annualRenewalPrice: string;
  readonly actions: PlannedRegistryAction[];
  readonly waitingReason?: "stale_state";
}

/** Build paired `(primaryPrice, annualRenewalPrice)` length tiers matching V5 `_setLengthPrices` rules:
 *  - Between `minFreeLabelLength` and `MAX_LENGTH_TIERS` (10) rows, separating schedule length from `minFreeLabelLength`
 *    so lengths 8, 9, and 10+ can carry distinct renewal prices,
 *  - Every `annualRenewalPrice` is validated in `0..uint128.max` (before the `NOT_FOR_SALE` primary skip; no order rule),
 *  - Every finite `primaryPrice` is in `1..uint128.max` and monotonically non-increasing across `NOT_FOR_SALE` gaps,
 *  - Every tier at length `>= minFreeLabelLength` keeps `primaryPrice === NOT_FOR_SALE` so free claims stay open. */
export function buildSafeLengthTiers(options: {
  minFreeLabelLength?: number;
  defaultAnnualRenewalPrice: bigint;
  lengthTiers?: readonly PriceTierV5[];
  shorterTierPrices?: readonly bigint[];
  lengthRenewalPrices?: readonly bigint[];
}): PriceTierV5[] {
  const minFreeLabelLength = options.minFreeLabelLength ?? DEFAULT_ADMISSION_MIN_FREE_LENGTH;
  if (!Number.isInteger(minFreeLabelLength) || minFreeLabelLength < 1 || minFreeLabelLength > MAX_LENGTH_TIERS) {
    throw new Error(
      `invalid_min_free_label_length: must be an integer between 1 and ${MAX_LENGTH_TIERS}, got ${String(minFreeLabelLength)}`,
    );
  }
  const maxPaid = (1n << 128n) - 1n;
  if (options.defaultAnnualRenewalPrice < 0n || options.defaultAnnualRenewalPrice > maxPaid) {
    throw new Error(
      `invalid_annual_renewal_price: must be in 0..uint128.max, got ${options.defaultAnnualRenewalPrice.toString()}`,
    );
  }

  let rawTiers: PriceTierV5[];
  if (options.lengthTiers !== undefined) {
    if (options.lengthTiers.length < minFreeLabelLength || options.lengthTiers.length > MAX_LENGTH_TIERS) {
      throw new Error(
        `invalid_length_tiers: expected between ${minFreeLabelLength} and ${MAX_LENGTH_TIERS} tiers, got ${options.lengthTiers.length}`,
      );
    }
    rawTiers = options.lengthTiers.map((t) => ({
      primaryPrice: t.primaryPrice,
      annualRenewalPrice: t.annualRenewalPrice,
    }));
  } else {
    const basePrimaries = buildSafeLengthPrices(minFreeLabelLength, options.shorterTierPrices);
    const totalTiers = options.lengthRenewalPrices ? options.lengthRenewalPrices.length : basePrimaries.length;
    if (totalTiers < minFreeLabelLength || totalTiers > MAX_LENGTH_TIERS) {
      throw new Error(
        `invalid_length_renewal_prices: expected between ${minFreeLabelLength} and ${MAX_LENGTH_TIERS} entries, got ${totalTiers}`,
      );
    }
    rawTiers = [];
    for (let i = 0; i < totalTiers; i++) {
      rawTiers.push({
        primaryPrice: i < basePrimaries.length ? basePrimaries[i]! : NOT_FOR_SALE,
        annualRenewalPrice: options.lengthRenewalPrices ? options.lengthRenewalPrices[i]! : options.defaultAnnualRenewalPrice,
      });
    }
  }

  let lastFinite = NOT_FOR_SALE;
  for (let i = 0; i < rawTiers.length; i++) {
    const tier = rawTiers[i]!;
    if (tier.annualRenewalPrice < 0n || tier.annualRenewalPrice > maxPaid) {
      throw new Error(
        `invalid_length_renewal_price_value: tier ${i + 1} renewal must be in 0..uint128.max, got ${tier.annualRenewalPrice.toString()}`,
      );
    }
    if (i >= minFreeLabelLength - 1 && tier.primaryPrice !== NOT_FOR_SALE) {
      throw new Error(
        `invalid_free_tier_primary: tier ${i + 1} (>= minFreeLabelLength ${minFreeLabelLength}) must keep primaryPrice=NOT_FOR_SALE`,
      );
    }
    if (tier.primaryPrice === NOT_FOR_SALE) continue;
    if (tier.primaryPrice <= 0n || tier.primaryPrice > maxPaid) {
      throw new Error(
        `invalid_length_price_value: tier ${i + 1} must be NOT_FOR_SALE or in 1..uint128.max, got ${tier.primaryPrice.toString()}`,
      );
    }
    if (tier.primaryPrice > lastFinite) {
      throw new Error(
        `invalid_length_prices_order: tier ${i + 1} (${tier.primaryPrice.toString()}) exceeds shorter tier (${lastFinite.toString()})`,
      );
    }
    lastFinite = tier.primaryPrice;
  }
  return rawTiers;
}

/** Build the length-price schedule matching V4 `_setLengthPrices` rules exactly:
 *  - Between 1 and 10 tiers (`MAX_LENGTH_TIERS`),
 *  - Every finite shorter tier MUST be strictly positive (`> 0`), `<= uint128.max`, and monotonically non-increasing
 *    (`NOT_FOR_SALE` tiers are skipped in the monotonicity check),
 *  - Final tier (length >= `minFreeLabelLength`) is ALWAYS `NOT_FOR_SALE` so free claims stay open. */
export function buildSafeLengthPrices(
  minFreeLabelLength = DEFAULT_ADMISSION_MIN_FREE_LENGTH,
  shorterTierPrices?: readonly bigint[],
): bigint[] {
  if (!Number.isInteger(minFreeLabelLength) || minFreeLabelLength < 1 || minFreeLabelLength > MAX_LENGTH_TIERS) {
    throw new Error(
      `invalid_min_free_label_length: must be an integer between 1 and ${MAX_LENGTH_TIERS}, got ${String(minFreeLabelLength)}`,
    );
  }
  const maxPaid = (1n << 128n) - 1n;
  const tiers: bigint[] = [];
  if (shorterTierPrices !== undefined) {
    if (shorterTierPrices.length !== minFreeLabelLength - 1) {
      throw new Error(
        `invalid_length_prices: expected exactly ${minFreeLabelLength - 1} shorter tiers before NOT_FOR_SALE, got ${shorterTierPrices.length}`,
      );
    }
    let lastFinite = NOT_FOR_SALE;
    for (let i = 0; i < shorterTierPrices.length; i++) {
      const p = shorterTierPrices[i]!;
      if (p === NOT_FOR_SALE) {
        tiers.push(NOT_FOR_SALE);
        continue;
      }
      if (p <= 0n || p > maxPaid) {
        throw new Error(
          `invalid_length_price_value: tier ${i + 1} must be NOT_FOR_SALE or in 1..uint128.max, got ${p.toString()}`,
        );
      }
      if (p > lastFinite) {
        throw new Error(
          `invalid_length_prices_order: tier ${i + 1} (${p.toString()}) exceeds shorter tier (${lastFinite.toString()})`,
        );
      }
      lastFinite = p;
      tiers.push(p);
    }
  } else {
    for (let i = 0; i < minFreeLabelLength - 1; i++) {
      tiers.push(NOT_FOR_SALE);
    }
  }
  tiers.push(NOT_FOR_SALE);
  if (tiers.length > MAX_LENGTH_TIERS) {
    throw new Error(`invalid_length_prices: length exceeds ${MAX_LENGTH_TIERS} tiers`);
  }
  return tiers;
}

function encodeAction(
  step: number,
  functionName: PlannedRegistryAction["functionName"],
  callerRole: RegistryCallerRole,
  to: Address,
  args: readonly unknown[],
  reason: string,
): PlannedRegistryAction {
  const calldata = encodeFunctionData({
    abi: sharedRegistryV4Abi,
    functionName,
    args,
  } as never);
  return { step, functionName, callerRole, to, args, calldata, reason };
}

function isNamespaceUnknownRevert(error: unknown): boolean {
  const visited = new Set<unknown>();
  let cur: unknown = error;
  while (cur !== null && cur !== undefined && !visited.has(cur)) {
    visited.add(cur);
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      for (const field of [rec.message, rec.details, rec.shortMessage, rec.data]) {
        if (typeof field === "string") {
          const lower = field.toLowerCase();
          if (lower.includes("namespaceunknown") || lower.includes(NAMESPACE_UNKNOWN_SELECTOR)) {
            return true;
          }
        }
      }
      cur = rec.cause;
    } else if (typeof cur === "string") {
      const lower = cur.toLowerCase();
      return lower.includes("namespaceunknown") || lower.includes(NAMESPACE_UNKNOWN_SELECTOR);
    } else {
      break;
    }
  }
  return false;
}

/** Shared Handshake ownership (bech32 address), NS, glue, and DNSSEC verification used by BOTH
 * `planTldAdmission` (before opening) and `planTldRefresh` (before 30-day refresh). */
export function verifyHnsContinuity(
  tld: string,
  input: HnsContinuityVerificationInput,
  requireExpectedHolderMatch: boolean,
): { ok: boolean; reasons: string[]; observedHolderAddress: string | null; observedNs: string[] } {
  const reasons: string[] = [];
  const parent = input.parentObservation;

  if (!parent.synced) reasons.push("hns_node_unsynced");
  if (!parent.rootExists || parent.nameState !== "CLOSED") reasons.push("hns_root_not_closed");
  if (parent.tld.toLowerCase() !== tld) reasons.push("hns_tld_mismatch");
  const minHnsBlocks = input.minRemainingHnsBlocks ?? 144;
  if (parent.remainingBlocks !== null && parent.remainingBlocks <= 0) {
    reasons.push("hns_tld_expired");
  } else if (parent.remainingBlocks !== null && parent.remainingBlocks < minHnsBlocks) {
    reasons.push("hns_tld_near_expiry");
  }

  const observedHolder = input.observedHolderAddress?.trim().toLowerCase() || null;
  const expectedHolder = input.expectedHolderAddress?.trim().toLowerCase() || "";
  if (!observedHolder) {
    reasons.push("holder_unverified");
  } else if (requireExpectedHolderMatch) {
    if (!expectedHolder) reasons.push("expected_holder_missing");
    else if (observedHolder !== expectedHolder) reasons.push("holder_changed");
  } else if (expectedHolder && observedHolder !== expectedHolder) {
    reasons.push("holder_changed");
  }

  const expectedNs = Array.from(new Set(input.expectedNsTargets.map(normalizeFqdn))).sort();
  // On Handshake, in-bailiwick nameservers are carried in GLUE4/GLUE6 records (while out-of-bailiwick NS
  // targets are carried in NS records); combine all of them to determine the effective delegated NS set.
  const observedNs = Array.from(
    new Set([
      ...parent.nsTargets.map(normalizeFqdn),
      ...parent.glue4.map((g) => normalizeFqdn(g.ns)),
      ...(parent.glue6 ?? []).map((g) => normalizeFqdn(g.ns)),
    ]),
  ).sort();
  if (
    expectedNs.length === 0 ||
    expectedNs.length !== observedNs.length ||
    expectedNs.some((ns, i) => ns !== observedNs[i])
  ) {
    reasons.push("nameserver_changed");
  }

  const observedGlue = new Set([
    ...parent.glue4.map((g) => g.address.trim().toLowerCase()),
    ...(parent.glue6 ?? []).map((g) => g.address.trim().toLowerCase()),
    ...(parent.synth4 ?? []).map((ip) => ip.trim().toLowerCase()),
    ...(parent.synth6 ?? []).map((ip) => ip.trim().toLowerCase()),
  ]);
  for (const expectedIp of input.expectedGlueAddresses) {
    if (!observedGlue.has(expectedIp.trim().toLowerCase())) {
      reasons.push(`glue_missing:${expectedIp}`);
    }
  }

  const zone = `${tld}.`;
  let lifecycle = createInitialDsLifecycle(tld, input.network);
  if (input.zoneHealth.liveDnskeys.length > 0) {
    lifecycle = recordIssuedKeyset(lifecycle, zone, input.zoneHealth.liveDnskeys, input.zoneHealth.checkedAtSeconds);
  }
  lifecycle = applyParentAndZoneObservation(lifecycle, parent, input.zoneHealth, {
    minCommittedTreeDepth: 0,
    ...(input.dsApplyOptions ?? {}),
  });
  const evalNow = Math.max(parent.observedAtSeconds, input.zoneHealth.checkedAtSeconds);
  const dsEval = evaluateDsDelegationState(lifecycle, evalNow, input.maxObservationAgeSeconds ?? 300);
  if (!input.zoneHealth.dnssecValid) reasons.push("zone_dnssec_invalid");
  if (!dsEval.parentDsMatchesLiveDnskey) reasons.push("parent_ds_mismatch");
  if (dsEval.delegationSecurity !== "secure") {
    reasons.push(`ds_state_${dsEval.delegationSecurity}`);
  }

  return { ok: reasons.length === 0, reasons, observedHolderAddress: observedHolder, observedNs };
}

/** Inspect on-chain SharedNameRegistryV4 state (at both safe and latest blocks) and compute the
 * minimal idempotent action list to admit a TLD, lock renewal price & 8-tier price schedule,
 * write batched reserved/special rules BEFORE opening, attest the namespace, and authorize scope. */
export async function planTldAdmission(
  sourceOptions: SharedV4SourceOptions,
  input: TldAdmissionInput,
): Promise<TldAdmissionPlan> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_tld: ${input.tld}`);
  }
  const namespaceId = sharedNamespaceIdFor(tld);
  const operator = requireNonzeroAddress(input.operator, "invalid_operator");
  const payee = requireNonzeroAddress(input.payee, "invalid_payee");
  const controller = requireNonzeroAddress(input.scope.controller, "invalid_controller");
  const submitter = requireNonzeroAddress(input.scope.submitter, "invalid_submitter");
  const grantSigner = requireNonzeroAddress(input.scope.grantSigner, "invalid_grant_signer");
  if (submitter === grantSigner) {
    throw new Error("invalid_scope_roles: submitter and grantSigner must be distinct");
  }
  requireNonzeroBytes32(input.authorizationHash, "invalid_authorization_hash");
  requireNonzeroBytes32(input.evidenceHash, "invalid_evidence_hash");
  requireNonzeroBytes32(input.scope.communityId, "invalid_community_id");
  requireNonzeroBytes32(input.scope.installationId, "invalid_installation_id");
  requireNonzeroBytes32(input.scope.evidenceHash, "invalid_scope_evidence_hash");

  if (typeof input.pirateFeeBps !== "number" || !Number.isInteger(input.pirateFeeBps) || input.pirateFeeBps < 0 || input.pirateFeeBps > 10_000) {
    throw new Error(`invalid_pirate_fee_bps: ${String(input.pirateFeeBps)}`);
  }
  if (input.maxAuthorityLifetimeSeconds <= 0n || input.maxAuthorityLifetimeSeconds > MAX_AUTHORITY_LIFETIME_SECONDS) {
    throw new Error("invalid_max_authority_lifetime: must be 1..63072000 seconds (max 730 days)");
  }
  if (input.attestationLifetimeSeconds <= 0n || input.attestationLifetimeSeconds > input.maxAuthorityLifetimeSeconds) {
    throw new Error("invalid_attestation_lifetime: must be 1..maxAuthorityLifetimeSeconds");
  }
  if (input.annualRenewalPrice < 0n || input.annualRenewalPrice > (1n << 128n) - 1n) {
    throw new Error("invalid_annual_renewal_price");
  }
  const defaultReservedRenewal = input.reservedRenewalPrice ?? input.annualRenewalPrice;
  if (defaultReservedRenewal < 0n || defaultReservedRenewal > (1n << 128n) - 1n) {
    throw new Error("invalid_reserved_renewal_price");
  }
  if (input.namespaceClaimLimit <= 0n || input.scope.totalClaimLimit <= 0n) {
    throw new Error("invalid_claim_limit: must be > 0");
  }
  const rulesPerBatch = input.rulesPerBatch ?? DEFAULT_SPECIAL_RULES_BATCH_SIZE;
  if (!Number.isSafeInteger(rulesPerBatch) || rulesPerBatch < 1 || rulesPerBatch > 200) {
    throw new Error(`invalid_rules_per_batch: ${String(rulesPerBatch)}`);
  }

  const minFreeLabelLength = input.minFreeLabelLength ?? DEFAULT_ADMISSION_MIN_FREE_LENGTH;
  const desiredLengthTiers = buildSafeLengthTiers({
    minFreeLabelLength,
    defaultAnnualRenewalPrice: input.annualRenewalPrice,
    ...(input.lengthTiers ? { lengthTiers: input.lengthTiers } : {}),
    ...(input.shorterTierPrices ? { shorterTierPrices: input.shorterTierPrices } : {}),
    ...(input.lengthRenewalPrices ? { lengthRenewalPrices: input.lengthRenewalPrices } : {}),
  });
  const desiredLengthPrices = desiredLengthTiers.map((t) => t.primaryPrice);
  const formattedLengthTiers = desiredLengthTiers.map((t) => ({
    primaryPrice: t.primaryPrice.toString(),
    annualRenewalPrice: t.annualRenewalPrice.toString(),
  }));

  // Merge entrance hostname + reservedLabels + open-list specialNameRules.
  const maxPaid = (1n << 128n) - 1n;
  const rulesByLabel = new Map<string, { label: string; kind: string; annualRenewalPrice: bigint }>();
  const putRule = (label: string, kind: string, annualRenewalPrice: bigint) => {
    if (annualRenewalPrice < 0n || annualRenewalPrice > maxPaid) {
      throw new Error(`invalid_special_rule_renewal_price: ${label}`);
    }
    const existing = rulesByLabel.get(label);
    if (existing && (existing.kind !== kind || existing.annualRenewalPrice !== annualRenewalPrice)) {
      throw new Error(`conflicting_special_name_rule: ${label}`);
    }
    rulesByLabel.set(label, { label, kind, annualRenewalPrice });
  };
  if (input.entranceHostname) {
    const parsedEntrance = parseEntranceHostname(input.entranceHostname);
    if (parsedEntrance.tld === tld) {
      putRule(parsedEntrance.label, "reserved", defaultReservedRenewal);
    }
  }
  for (const raw of input.reservedLabels ?? []) {
    const cleaned = raw.trim().toLowerCase();
    if (!isCanonicalSharedLabel(cleaned, 1)) {
      throw new Error(`invalid_reserved_label: ${raw}`);
    }
    putRule(cleaned, "reserved", defaultReservedRenewal);
  }
  for (const rawRule of input.specialNameRules ?? []) {
    const cleaned = String(rawRule.label ?? "").trim().toLowerCase();
    if (!isCanonicalSharedLabel(cleaned, 1)) {
      throw new Error(`invalid_special_rule_label: ${String(rawRule.label)}`);
    }
    const kind = String(rawRule.kind ?? "").trim().toLowerCase();
    if (!kind) throw new Error(`invalid_special_rule_kind: ${cleaned}`);
    putRule(cleaned, kind, rawRule.annualRenewalPrice ?? defaultReservedRenewal);
  }
  const normalizedRules = Array.from(rulesByLabel.values()).sort((a, b) => a.label.localeCompare(b.label));
  const reservedLabels = normalizedRules.map((r) => r.label);
  const specialNameRulesSummary = normalizedRules.map((r) => ({
    label: r.label,
    kind: r.kind,
    onChainEffect: "NOT_FOR_SALE" as const,
    annualRenewalPrice: r.annualRenewalPrice.toString(),
  }));

  // Verify Handshake ownership, NS, glue, and DNSSEC BEFORE opening (required; never skip unchecked).
  if (!input.hnsVerification) {
    throw new Error(
      "hns_verification_required: live Handshake holder, NS, glue, and DNSSEC verification is required before opening a TLD",
    );
  }
  const hnsCheck = verifyHnsContinuity(tld, input.hnsVerification, false);
  const observedHolderAddress = hnsCheck.observedHolderAddress ?? undefined;
  let cappedAttestationLifetime = input.attestationLifetimeSeconds;
  if (!hnsCheck.ok) {
    return {
      schema: "pirate.v4-tld-admission-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      ...(observedHolderAddress ? { observedHolderAddress } : {}),
      reservedLabels,
      specialNameRules: specialNameRulesSummary,
      alreadyOwnedReservedLabels: [],
      policyDiffs: [],
      pendingFinalitySteps: [],
      reasons: hnsCheck.reasons,
      lengthPrices: desiredLengthPrices.map((p) => p.toString()),
      lengthTiers: formattedLengthTiers,
      annualRenewalPrice: input.annualRenewalPrice.toString(),
      actions: [],
    };
  }
  const remBlocks = input.hnsVerification.parentObservation.remainingBlocks;
  if (remBlocks !== null) {
    const hnsRemSec = BigInt(Math.max(0, remBlocks)) * HNS_BLOCK_TARGET_SECONDS;
    if (cappedAttestationLifetime > hnsRemSec) cappedAttestationLifetime = hnsRemSec;
  }

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(sourceOptions);
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return {
        schema: "pirate.v4-tld-admission-plan/1",
        status: "waiting_fresh_source",
        tld,
        namespaceId,
        ...(observedHolderAddress ? { observedHolderAddress } : {}),
        reservedLabels,
        specialNameRules: specialNameRulesSummary,
        alreadyOwnedReservedLabels: [],
        policyDiffs: [],
        pendingFinalitySteps: [],
        reasons: ["stale_state"],
        lengthPrices: desiredLengthPrices.map((p) => p.toString()),
        lengthTiers: formattedLengthTiers,
        annualRenewalPrice: input.annualRenewalPrice.toString(),
        actions: [],
        waitingReason: "stale_state",
      };
    }
    throw error;
  }

  const registry = v.source.registry;
  const now = v.checkTime();
  const actions: PlannedRegistryAction[] = [];
  const policyDiffs: string[] = [];
  const pendingFinalitySteps: string[] = [];
  const alreadyOwnedReservedLabels: AlreadyOwnedReservedLabel[] = [];
  let step = 0;

  // Read helper at "latest" block so back-to-back `--execute` calls within safe-block lag
  // never repeat transactions already mined at latest!
  const readLatest = async <T>(functionName: string, args: readonly unknown[]): Promise<T> =>
    (await v.reader.client.readContract({
      address: registry,
      abi: v.abi,
      functionName,
      args,
      blockTag: "latest",
    } as never)) as T;

  const readAuthoritySafeOrLatest = async (atLatest: boolean): Promise<AuthorityStateV4 | null> => {
    try {
      const rawAuth = atLatest
        ? await readLatest<AuthorityStateV4>("authority", [namespaceId])
        : ((await v.reader.read(registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4);
      return rawAuth.tld && rawAuth.tld.length > 0 ? rawAuth : null;
    } catch (error) {
      // ONLY an explicit contract NamespaceUnknown() revert means unregistered; rethrow all RPC/network errors!
      if (isNamespaceUnknownRevert(error)) return null;
      throw error;
    }
  };

  const safeAuthority = await readAuthoritySafeOrLatest(false);
  const latestAuthority = await readAuthoritySafeOrLatest(true);
  // Effective state uses latest to prevent duplicate execution within safe-block delay.
  const authority = latestAuthority ?? safeAuthority;
  const isRegistered = authority !== null;
  const isAlreadyOpened = Boolean(authority?.opened);

  if (safeAuthority === null && latestAuthority !== null) {
    pendingFinalitySteps.push("registerNamespace");
  }

  const readEffective = async <T>(functionName: string, args: readonly unknown[]): Promise<T> =>
    latestAuthority !== null
      ? readLatest<T>(functionName, args)
      : ((await v.reader.read(registry, v.abi, functionName, args)) as T);

  if (!isRegistered) {
    actions.push(
      encodeAction(
        ++step,
        "registerNamespace",
        "admin",
        registry,
        [
          tld,
          false,
          operator,
          payee,
          input.pirateFeeBps,
          input.maxAuthorityLifetimeSeconds,
          input.annualRenewalPrice,
        ],
        `register namespace .${tld} with initial fallback renewal=${input.annualRenewalPrice.toString()}`,
      ),
    );
  }

  // Length tiers: compare BOTH primaryPrice AND annualRenewalPrice on every row.
  const currentLengthTiers = isRegistered
    ? await readEffective<readonly { primaryPrice: bigint; annualRenewalPrice: bigint }[]>("lengthPrices", [namespaceId])
    : [];
  const lengthTiersMatch =
    currentLengthTiers.length === desiredLengthTiers.length &&
    currentLengthTiers.every(
      (tier, idx) =>
        tier.primaryPrice === desiredLengthTiers[idx]!.primaryPrice &&
        tier.annualRenewalPrice === desiredLengthTiers[idx]!.annualRenewalPrice,
    );
  if (!lengthTiersMatch) {
    if (isAlreadyOpened && !input.forceUpdateOpenedPolicy) {
      const fmt = (rows: readonly { primaryPrice: bigint; annualRenewalPrice: bigint }[]) =>
        rows.map((r) => `${r.primaryPrice.toString()}/${r.annualRenewalPrice.toString()}`).join(",");
      policyDiffs.push(
        `lengthPrices (primary/annualRenewalPrice) differ on opened TLD: on-chain=[${fmt(currentLengthTiers)}], config=[${fmt(desiredLengthTiers)}]`,
      );
    } else {
      actions.push(
        encodeAction(
          ++step,
          "setLengthPrices",
          "operator",
          registry,
          [namespaceId, desiredLengthTiers],
          `set ${desiredLengthTiers.length}-tier length prices and renewals keeping ${minFreeLabelLength}L+ free claims open`,
        ),
      );
    }
  }

  // Reserved names (entrance + reservedLabels + unknown special rules): check ownership AND compare BOTH
  // primaryPrice=NOT_FOR_SALE and deliberate annualRenewalPrice, writing in batches BEFORE opening.
  const pendingNotForSale: Array<{ label: string; annualRenewalPrice: bigint }> = [];
  for (const rule of normalizedRules) {
    if (!isRegistered) {
      pendingNotForSale.push({ label: rule.label, annualRenewalPrice: rule.annualRenewalPrice });
      continue;
    }
    const [[isSet, currentPrice, currentRenewal], [tokenId, generation, tokenStatus]] = await Promise.all([
      readEffective<readonly [boolean, bigint, bigint]>("premiumPriceOf", [namespaceId, rule.label]),
      readEffective<readonly [bigint, bigint, number]>("currentToken", [namespaceId, rule.label]),
    ]);
    if ((tokenStatus === 1 || tokenStatus === 2) && generation > 0n) {
      const owner = getAddress(await readEffective<Address>("effectiveOwner", [tokenId]));
      alreadyOwnedReservedLabels.push({
        label: rule.label,
        tokenId: tokenId.toString(),
        status: tokenStatus === 1 ? "active" : "grace",
        owner,
      });
    }
    if (!isSet || currentPrice !== NOT_FOR_SALE || currentRenewal !== rule.annualRenewalPrice) {
      if (isAlreadyOpened && !input.forceUpdateOpenedPolicy) {
        policyDiffs.push(
          `reserved label "${rule.label}" differs on opened TLD: on-chain=(set=${String(isSet)}, primary=${currentPrice.toString()}, renewal=${currentRenewal.toString()}), config=(NOT_FOR_SALE, ${rule.annualRenewalPrice.toString()})`,
        );
      } else {
        pendingNotForSale.push({ label: rule.label, annualRenewalPrice: rule.annualRenewalPrice });
      }
    }
  }
  for (let i = 0; i < pendingNotForSale.length; i += rulesPerBatch) {
    const batch = pendingNotForSale.slice(i, i + rulesPerBatch);
    actions.push(
      encodeAction(
        ++step,
        "setPremiumPrices",
        "operator",
        registry,
        [
          namespaceId,
          batch.map((r) => ({
            label: r.label,
            primaryPrice: NOT_FOR_SALE,
            annualRenewalPrice: r.annualRenewalPrice,
          })),
        ],
        `close reserved/special labels [${batch.map((r) => r.label).join(", ")}] with NOT_FOR_SALE and deliberate renewal prices before opening .${tld}`,
      ),
    );
  }

  // Configure free-claim policy.
  const currentPolicy = isRegistered
    ? await readEffective<{
        totalClaimLimit: bigint;
        totalClaims: bigint;
        revision: bigint;
        minFreeLabelLength: number;
        configured: boolean;
      }>("policy", [namespaceId])
    : null;
  if (
    !currentPolicy ||
    !currentPolicy.configured ||
    currentPolicy.totalClaimLimit !== input.namespaceClaimLimit ||
    Number(currentPolicy.minFreeLabelLength) !== minFreeLabelLength
  ) {
    actions.push(
      encodeAction(
        ++step,
        "configurePolicy",
        "admin",
        registry,
        [namespaceId, input.namespaceClaimLimit, minFreeLabelLength],
        `configure free-claim policy (limit=${input.namespaceClaimLimit.toString()}, minFreeLabelLength=${minFreeLabelLength})`,
      ),
    );
  }

  // Attest (or refresh) namespace authority AFTER reservations, renewal price, and length prices are set.
  let expectedAuthRevision = authority?.revision ?? 0n;
  if (!authority || authority.revision === 0n || !authority.issuanceEnabled) {
    if (authority && authority.authorizationHash !== ZERO_DIGEST && authority.authorizationHash !== input.authorizationHash) {
      throw new Error("namespace_authorization_hash_mismatch: existing TLD uses a different authorizationHash; explicit rebind required");
    }
    const observedAt = authority && authority.observedAt > now ? authority.observedAt : now;
    const validUntil = observedAt + cappedAttestationLifetime;
    actions.push(
      encodeAction(
        ++step,
        "attestNamespace",
        "admin",
        registry,
        [namespaceId, input.authorizationHash, input.evidenceHash, observedAt, validUntil, true, ZERO_DIGEST],
        `attest and open .${tld} for ${cappedAttestationLifetime.toString()}s`,
      ),
    );
    expectedAuthRevision = (authority?.revision ?? 0n) + 1n;
  } else {
    if (authority.authorizationHash !== input.authorizationHash) {
      throw new Error("namespace_authorization_hash_mismatch: existing TLD uses a different authorizationHash; explicit rebind required");
    }
    if (safeAuthority && latestAuthority && latestAuthority.revision > safeAuthority.revision) {
      pendingFinalitySteps.push("attestNamespace");
    }
    if (authority.validUntil <= now) {
      const observedAt = now > authority.observedAt ? now : authority.observedAt + 1n;
      const validUntil = observedAt + cappedAttestationLifetime;
      actions.push(
        encodeAction(
          ++step,
          "refreshNamespace",
          "refresher",
          registry,
          [
            namespaceId,
            input.authorizationHash,
            input.evidenceHash,
            observedAt,
            validUntil,
            authority.revision,
            authority.freshnessVersion,
          ],
          `refresh lapsed .${tld} attestation for ${cappedAttestationLifetime.toString()}s`,
        ),
      );
    }
  }

  // Authorize community scope against expectedAuthRevision.
  const scopeAuth: ScopeAuthorizationV4 = {
    namespaceId,
    communityId: input.scope.communityId,
    installationId: input.scope.installationId,
    controller,
    namespaceAuthorizationHash: input.authorizationHash,
    namespaceAuthorizationRevision: expectedAuthRevision,
    evidenceHash: input.scope.evidenceHash,
  };
  const expectedScopeHash = hashTypedData(scopeAuthorizationTypedDataV4(v.abi, v.preparationSource, scopeAuth));
  const currentScope = isRegistered
    ? await readEffective<ScopeStateV4>("scope", [namespaceId, input.scope.communityId])
    : null;
  const safeScope =
    safeAuthority !== null
      ? ((await v.reader.read(registry, v.abi, "scope", [namespaceId, input.scope.communityId])) as ScopeStateV4)
      : null;
  const scopeMatches =
    currentScope !== null &&
    currentScope.enabled &&
    currentScope.authorizationHash === expectedScopeHash &&
    currentScope.namespaceAuthorizationHash === input.authorizationHash &&
    currentScope.namespaceAuthorizationRevision === expectedAuthRevision &&
    getAddress(currentScope.submitter) === submitter &&
    getAddress(currentScope.grantSigner) === grantSigner &&
    currentScope.totalClaimLimit === input.scope.totalClaimLimit;
  if (scopeMatches && (!safeScope || safeScope.revision < currentScope.revision)) {
    pendingFinalitySteps.push("authorizeScope");
  }
  if (!scopeMatches) {
    actions.push(
      encodeAction(
        ++step,
        "authorizeScope",
        "admin",
        registry,
        [scopeAuth, submitter, grantSigner, input.scope.totalClaimLimit, currentScope?.revision ?? 0n],
        `authorize community scope on .${tld} (limit=${input.scope.totalClaimLimit.toString()})`,
      ),
    );
  }

  await v.finish();
  const status =
    actions.length > 0
      ? "ready"
      : pendingFinalitySteps.length > 0
        ? "pending_finality"
        : "already_converged";
  return {
    schema: "pirate.v4-tld-admission-plan/1",
    status,
    tld,
    namespaceId,
    chainId: v.source.chainId,
    registry,
    safeBlockNumber: v.reader.block.number.toString(),
    safeBlockHash: v.reader.block.hash,
    ...(observedHolderAddress ? { observedHolderAddress } : {}),
    reservedLabels,
    specialNameRules: specialNameRulesSummary,
    alreadyOwnedReservedLabels,
    policyDiffs,
    pendingFinalitySteps,
    reasons: [],
    lengthPrices: desiredLengthPrices.map((p) => p.toString()),
    lengthTiers: formattedLengthTiers,
    annualRenewalPrice: input.annualRenewalPrice.toString(),
    actions,
  };
}

// --- 30-day Refresh with Handshake Owner Address & Nameserver Continuity Verification ---

export interface ObservedHnsHolder {
  /** Stable Handshake bech32 owner address (unchanged across REGISTER, UPDATE, RENEW, FINALIZE; changes only on transfer). */
  readonly holderAddress: string;
  /** Alias matching `holderAddress`. */
  readonly holderId: string;
  /** Latest UTXO outpoint (`txid:index`) for audit logging only — never compared for continuity. */
  readonly outpoint: string;
}

function extractHsdAddressString(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim().toLowerCase();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const str = (raw as { string?: unknown }).string;
    if (typeof str === "string" && str.trim().length > 0) return str.trim().toLowerCase();
  }
  return undefined;
}

/** Query hsd `getnameinfo` + `gettxout` (with `getrawtransaction` fallback) to read the Handshake
 * TLD owner's bech32 address. Handles real hsd JSON responses where `address` is
 * `{ version, hash, string }` (hsd `lib/node/rpc.js` `addrToJSON`). Using the address rather
 * than `owner.hash:owner.index` avoids false `holder_changed` failures after routine UPDATE or RENEW. */
export async function observeHsdTldHolder(hsd: HsdRpcClient, tld: string): Promise<ObservedHnsHolder | null> {
  const info = (await hsd.node("getnameinfo", [tld.trim().toLowerCase()])) as {
    info?: { state?: string; owner?: { hash?: string; index?: number } };
  } | null;
  const owner = info?.info?.owner;
  if (!owner || typeof owner.hash !== "string" || typeof owner.index !== "number") return null;
  const hash = owner.hash.toLowerCase();
  const index = owner.index;

  let address: string | undefined;
  try {
    const utxo = (await hsd.node("gettxout", [hash, index])) as {
      address?: unknown;
      scriptPubKey?: { address?: unknown; addresses?: unknown[] };
    } | null;
    address =
      extractHsdAddressString(utxo?.address) ??
      extractHsdAddressString(utxo?.scriptPubKey?.address) ??
      extractHsdAddressString(utxo?.scriptPubKey?.addresses?.[0]);
  } catch {
    address = undefined;
  }
  if (!address) {
    try {
      const tx = (await hsd.node("getrawtransaction", [hash, true])) as {
        vout?: Array<{ address?: unknown; scriptPubKey?: { address?: unknown; addresses?: unknown[] } }>;
      } | null;
      const vout = tx?.vout?.[index];
      address =
        extractHsdAddressString(vout?.address) ??
        extractHsdAddressString(vout?.scriptPubKey?.address) ??
        extractHsdAddressString(vout?.scriptPubKey?.addresses?.[0]);
    } catch {
      address = undefined;
    }
  }
  if (!address) return null;
  return {
    holderAddress: address,
    holderId: address,
    outpoint: `${hash}:${index}`,
  };
}

export interface TldRefreshInput {
  tld: string;
  network: "main" | "regtest";
  expectedAuthorizationHash: Hex;
  /** Expected Handshake TLD owner address (`hs1...` / `rs1...`). */
  expectedHolderId: string;
  /** Observed Handshake TLD owner address from `observeHsdTldHolder`. */
  observedHolderId: string | null;
  expectedNsTargets: readonly string[];
  expectedGlueAddresses: readonly string[];
  parentObservation: ParentChainObservation;
  zoneHealth: AuthoritativeZoneHealth;
  minRemainingHnsBlocks?: number;
  renewBeforeExpirySeconds?: bigint;
  refreshLifetimeSeconds?: bigint;
  maxObservationAgeSeconds?: number;
  dsApplyOptions?: ApplyObservationOptions;
}

export interface TldRefreshPlan {
  readonly schema: "pirate.v4-tld-refresh-plan/1";
  readonly status: "refresh_ready" | "fresh" | "blocked" | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly validUntilBefore?: string;
  readonly remainingSeconds?: string;
  readonly validUntilAfter?: string;
  readonly cappedByHnsRegistration?: boolean;
  readonly reasons: string[];
  readonly actions: PlannedRegistryAction[];
}

/** Verify Handshake owner address continuity, authoritative nameserver continuity, DNSSEC DS chain,
 * and remaining Handshake registration window before planning an idempotent `refreshNamespace`. */
export async function planTldRefresh(
  sourceOptions: SharedV4SourceOptions,
  input: TldRefreshInput,
): Promise<TldRefreshPlan> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_tld: ${input.tld}`);
  }
  const namespaceId = sharedNamespaceIdFor(tld);
  requireNonzeroBytes32(input.expectedAuthorizationHash, "invalid_authorization_hash");

  const continuity = verifyHnsContinuity(
    tld,
    {
      network: input.network,
      expectedHolderAddress: input.expectedHolderId,
      observedHolderAddress: input.observedHolderId,
      expectedNsTargets: input.expectedNsTargets,
      expectedGlueAddresses: input.expectedGlueAddresses,
      parentObservation: input.parentObservation,
      zoneHealth: input.zoneHealth,
      minRemainingHnsBlocks: input.minRemainingHnsBlocks,
      maxObservationAgeSeconds: input.maxObservationAgeSeconds,
      dsApplyOptions: input.dsApplyOptions,
    },
    true,
  );
  if (!continuity.ok) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: continuity.reasons,
      actions: [],
    };
  }

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(sourceOptions);
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return {
        schema: "pirate.v4-tld-refresh-plan/1",
        status: "waiting_fresh_source",
        tld,
        namespaceId,
        reasons: ["stale_state"],
        actions: [],
      };
    }
    throw error;
  }

  const registry = v.source.registry;
  const authority = (await v.reader.read(registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
  const now = v.checkTime();
  await v.finish();

  if (!authority.tld || authority.tld !== tld || authority.revision === 0n) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["namespace_not_attested"],
      actions: [],
    };
  }
  if (!authority.issuanceEnabled) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["namespace_issuance_disabled"],
      actions: [],
    };
  }
  if (authority.authorizationHash !== input.expectedAuthorizationHash) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["authorization_hash_mismatch"],
      actions: [],
    };
  }

  const remaining = authority.validUntil > now ? authority.validUntil - now : 0n;
  const renewThreshold = input.renewBeforeExpirySeconds ?? DEFAULT_RENEW_BEFORE_EXPIRY_SECONDS;
  if (remaining > renewThreshold) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "fresh",
      tld,
      namespaceId,
      validUntilBefore: authority.validUntil.toString(),
      remainingSeconds: remaining.toString(),
      reasons: [],
      actions: [],
    };
  }

  const maxLifetime =
    authority.maxAuthorityLifetime < MAX_AUTHORITY_LIFETIME_SECONDS
      ? authority.maxAuthorityLifetime
      : MAX_AUTHORITY_LIFETIME_SECONDS;
  const requestedLifetime = input.refreshLifetimeSeconds ?? maxLifetime;
  let effectiveLifetime = requestedLifetime <= maxLifetime ? requestedLifetime : maxLifetime;

  // Never refresh past the TLD's own Handshake registration window!
  let cappedByHnsRegistration = false;
  if (input.parentObservation.remainingBlocks !== null) {
    const hnsRemainingSeconds = BigInt(Math.max(0, input.parentObservation.remainingBlocks)) * HNS_BLOCK_TARGET_SECONDS;
    if (hnsRemainingSeconds <= 0n) {
      return {
        schema: "pirate.v4-tld-refresh-plan/1",
        status: "blocked",
        tld,
        namespaceId,
        reasons: ["hns_tld_expired"],
        actions: [],
      };
    }
    if (effectiveLifetime > hnsRemainingSeconds) {
      effectiveLifetime = hnsRemainingSeconds;
      cappedByHnsRegistration = true;
    }
  }

  const observedAt = now > authority.observedAt ? now : authority.observedAt + 1n;
  const computedValidUntil = observedAt + effectiveLifetime;
  if (computedValidUntil < authority.validUntil) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["hns_registration_shorter_than_current_valid_until"],
      actions: [],
    };
  }
  const validUntil = computedValidUntil;
  if (validUntil - observedAt > authority.maxAuthorityLifetime) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["refresh_window_exceeds_max_lifetime"],
      actions: [],
    };
  }

  const parent = input.parentObservation;
  const evidenceHash = keccak256(
    stringToHex(
      JSON.stringify({
        schema: "pirate.v4-refresh-evidence/1",
        tld,
        holderAddress: continuity.observedHolderAddress,
        nsTargets: continuity.observedNs,
        parentBlockHash: parent.bestBlockHash,
        parentHeight: parent.chainHeight,
        ds: parent.dsRecords.map(formatDsString).sort(),
        checkedAtSeconds: input.zoneHealth.checkedAtSeconds,
      }),
    ),
  );

  const action = encodeAction(
    1,
    "refreshNamespace",
    "refresher",
    registry,
    [
      namespaceId,
      input.expectedAuthorizationHash,
      evidenceHash,
      observedAt,
      validUntil,
      authority.revision,
      authority.freshnessVersion,
    ],
    `refresh .${tld} attestation until ${validUntil.toString()} after verifying holder address, NS, and DNSSEC`,
  );

  return {
    schema: "pirate.v4-tld-refresh-plan/1",
    status: "refresh_ready",
    tld,
    namespaceId,
    validUntilBefore: authority.validUntil.toString(),
    remainingSeconds: remaining.toString(),
    validUntilAfter: validUntil.toString(),
    ...(cappedByHnsRegistration ? { cappedByHnsRegistration: true } : {}),
    reasons: [],
    actions: [action],
  };
}

// --- Change 5: Safe Live TLD Move (dry-run by default, full record checks, TXT preservation, old-server diff) ---

export interface PrepareLiveTldMoveInput {
  tld: string;
  /** When true (default in CLI without --execute), performs ZERO writes to PowerDNS and prints the dry-run plan. */
  dryRun?: boolean;
  /** Live community entrance hostname on this TLD (e.g. `club.testtld`). */
  entranceHostname: string;
  entranceIpv4: readonly string[];
  entranceIpv6?: readonly string[];
  /** Required DANE-EE TLSA records for `_443._tcp.<entranceHostname>` (e.g. `["3 1 1 <64-hex>"]`). */
  entranceTlsaRecords: readonly string[];
  entranceTtl?: number;
  /** Every existing record copied from the previous authoritative server (retained for rollback). */
  existingZoneRecords: readonly ZoneRrset[];
  /** Previous Handshake TLD resource records (TXT records preserved into new HNS UPDATE; full resource kept for rollback). */
  oldHnsResource: HsdResource;
  /** Target PowerDNS client & static nameserver/glue policy for the new server. */
  pdns: PowerDnsClient;
  nameservers: readonly string[];
  glue: Array<{ name: string; type: "A" | "AAAA"; address: string; ttl?: number }>;
  /** Direct endpoints of the new authoritative server to query before asking the owner for Handshake UPDATE. */
  newServerEndpoints: Array<{ host: string; port: number; delegatedAddress?: string }>;
  /** Optional endpoints of the old authoritative server to compare `existingZoneRecords` against before cutover. */
  oldServerEndpoints?: Array<{ host: string; port: number }>;
  allowLocalForwardingOverride?: boolean;
  /** Optional injectable DNS wire query function for tests. */
  queryDns?: (options: {
    host: string;
    port: number;
    name: string;
    type: QueryDnsType;
    rd: boolean;
    dnssecOk: boolean;
  }) => Promise<DnsQueryResult>;
  /** Optional injectable zone health prober for tests. */
  probeZoneHealth?: (options: {
    zone: string;
    requiredPayloads: Array<{ name: string; type: QueryDnsType }>;
  }) => Promise<AuthoritativeZoneHealth>;
  nowSeconds?: number;
}

export type HnsUpdateRecord =
  | { type: "NS"; ns: string }
  | { type: "GLUE4"; ns: string; address: string }
  | { type: "GLUE6"; ns: string; address: string }
  | { type: "DS"; keyTag: number; algorithm: number; digestType: number; digest: string }
  | { type: "TXT"; txt: string[] };

export interface LiveTldMoveResult {
  readonly schema: "pirate.v4-live-tld-move/1";
  readonly dryRun: boolean;
  readonly tld: string;
  readonly zone: string;
  readonly entranceHostname: string;
  readonly requiredReservedLabels: string[];
  readonly cutoverReady: boolean;
  readonly verifiedRecordCount: number;
  readonly uncheckedRecords: string[];
  readonly oldServerChecked: boolean;
  readonly oldServerDiffs: string[];
  readonly warnings: string[];
  readonly mismatches: string[];
  readonly plannedRrsets: ZoneRrset[];
  readonly newZonePolicy: StaticZonePolicy;
  readonly newDsRecords: DsRecord[];
  /** Non-null ONLY when dryRun is false AND every copied record + entrance A/AAAA/TLSA verified on the new server with zero unchecked types. */
  readonly hnsUpdateInstructions: {
    readonly tld: string;
    readonly records: HnsUpdateRecord[];
  } | null;
  /** Complete rollback package preserving the old Handshake records and copied zone records. */
  readonly rollbackSnapshot: {
    readonly tld: string;
    readonly oldHnsResource: HsdResource;
    readonly copiedZoneRecords: ZoneRrset[];
    readonly sha256: string;
  };
}

function canonicalizeExpectedRecordValues(type: string, values: readonly string[]): string[] {
  const upper = type.toUpperCase();
  return Array.from(
    new Set(
      values.map((raw) => {
        if (upper === "A") return decodeA(encodeA(raw.trim()));
        if (upper === "AAAA") return decodeAAAA(encodeAAAA(raw.trim()));
        if (upper === "TLSA") return decodeTLSA(encodeTLSA(raw));
        if (upper === "CNAME" || upper === "NS") return normalizeFqdn(raw);
        return raw.trim();
      }),
    ),
  ).sort();
}

function extractObservedValues(res: DnsQueryResult, ownerFqdn: string, type: QueryDnsType): string[] {
  const code = DNS_TYPE_CODES[type];
  const out: string[] = [];
  for (const ans of res.answers) {
    if (ans.name.toLowerCase() !== ownerFqdn || ans.type !== code) continue;
    if (type === "TLSA" && ans.decoded && typeof ans.decoded === "object") {
      const t = ans.decoded as { usage: number; selector: number; matchingType: number; certificateAssociationData: string };
      out.push(`${t.usage} ${t.selector} ${t.matchingType} ${t.certificateAssociationData.toLowerCase()}`);
    } else if (type === "TXT" && Array.isArray(ans.decoded)) {
      out.push((ans.decoded as string[]).map((s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(" "));
    } else if (typeof ans.decoded === "string") {
      out.push(type === "CNAME" || type === "NS" ? normalizeFqdn(ans.decoded) : ans.decoded.trim().toLowerCase());
    }
  }
  return Array.from(new Set(out)).sort();
}

function extractPreservedHnsTxtRecords(oldResource: HsdResource): Array<{ type: "TXT"; txt: string[] }> {
  const out: Array<{ type: "TXT"; txt: string[] }> = [];
  for (const rawRec of oldResource.records ?? []) {
    if (!rawRec || typeof rawRec !== "object") continue;
    const rec = rawRec as { type?: unknown; txt?: unknown };
    if (String(rec.type ?? "").toUpperCase() === "TXT" && Array.isArray(rec.txt)) {
      out.push({ type: "TXT", txt: rec.txt.map(String) });
    }
  }
  return out;
}

/** Prepare a safe move of a live TLD carrying `club.<tld>` onto a new PowerDNS server.
 * Defaults to `dryRun: true` (ZERO mutations on PowerDNS) unless `dryRun: false` is explicitly set.
 * When `dryRun: false`, writes the zone to PowerDNS, verifies every copied record + entrance A/AAAA/TLSA
 * directly (blocking cutover if any record type cannot be checked or mismatches, or if `oldServerEndpoints`
 * shows a diff against `existingZoneRecords`), preserves existing HNS TXT records in the UPDATE instructions,
 * explicitly warns when `oldServerEndpoints` was omitted and that unlisted records cannot be enumerated via
 * direct queries, and retains the full rollback snapshot. */
export async function prepareLiveTldMove(input: PrepareLiveTldMoveInput): Promise<LiveTldMoveResult> {
  const dryRun = input.dryRun !== false;
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  const parsedEntrance = parseEntranceHostname(input.entranceHostname);
  if (parsedEntrance.tld !== tld) {
    throw new Error(`entrance_tld_mismatch: ${parsedEntrance.hostname} is not under .${tld}`);
  }
  const zone = `${tld}.`;
  const entranceTtl = input.entranceTtl ?? 300;
  const entranceIpv4 = canonicalizeExpectedRecordValues("A", input.entranceIpv4);
  const entranceIpv6 = canonicalizeExpectedRecordValues("AAAA", input.entranceIpv6 ?? []);
  const entranceTlsa = canonicalizeExpectedRecordValues("TLSA", input.entranceTlsaRecords);
  if ((entranceIpv4.length === 0 && entranceIpv6.length === 0) || entranceTlsa.length === 0) {
    throw new Error("entrance_records_required: entrance A/AAAA and TLSA records are required");
  }

  const entranceTlsaFqdn = entranceTlsaOwner(parsedEntrance.hostname);
  const mergedByKey = new Map<string, ZoneRrset>();
  const putRrset = (rr: ZoneRrset) => {
    const name = normalizeFqdn(rr.name);
    const type = rr.type.toUpperCase();
    const key = `${name}|${type}`;
    mergedByKey.set(key, {
      name,
      type,
      ttl: rr.ttl,
      records: canonicalizeExpectedRecordValues(type, rr.records),
    });
  };

  const copiedZoneRecords = input.existingZoneRecords.map((rr) => ({
    name: normalizeFqdn(rr.name),
    type: rr.type.toUpperCase(),
    ttl: rr.ttl,
    records: [...rr.records],
  }));

  for (const rr of copiedZoneRecords) {
    const upper = rr.type.toUpperCase();
    if (upper === "SOA" || upper === "DNSKEY" || upper === "NSEC3PARAM" || (rr.name === zone && upper === "NS")) {
      continue;
    }
    if (rr.name === parsedEntrance.fqdn && upper === "CNAME") {
      throw new Error(`entrance_conflict: copied zone has CNAME at ${parsedEntrance.fqdn}`);
    }
    putRrset(rr);
  }

  if (entranceIpv4.length > 0) {
    putRrset({ name: parsedEntrance.fqdn, type: "A", ttl: entranceTtl, records: entranceIpv4 });
  }
  if (entranceIpv6.length > 0) {
    putRrset({ name: parsedEntrance.fqdn, type: "AAAA", ttl: entranceTtl, records: entranceIpv6 });
  }
  putRrset({ name: entranceTlsaFqdn, type: "TLSA", ttl: entranceTtl, records: entranceTlsa });

  const extraStaticRrsets = Array.from(mergedByKey.values()).sort((a, b) =>
    a.name === b.name ? a.type.localeCompare(b.type) : a.name.localeCompare(b.name),
  );
  const requiredReservedLabels = Array.from(new Set([parsedEntrance.label])).sort();

  const newZonePolicy: StaticZonePolicy = {
    zone,
    nameservers: input.nameservers.map(normalizeFqdn),
    glue: input.glue.map((g) => ({ ...g, name: normalizeFqdn(g.name) })),
    extraStaticRrsets,
    delegations: [],
    reservedLabels: requiredReservedLabels,
  };

  const compiledPlan = buildSignedZonePlan(newZonePolicy, []);
  const checkableTypes = new Set<QueryDnsType>(["A", "AAAA", "CNAME", "TXT", "NS", "TLSA", "DS"]);
  const toVerify = extraStaticRrsets.filter((rr) => checkableTypes.has(rr.type as QueryDnsType));
  const uncheckedRecords = extraStaticRrsets
    .filter((rr) => !checkableTypes.has(rr.type as QueryDnsType))
    .map((rr) => `${rr.name} ${rr.type}`);

  const rollbackBody = { tld, oldHnsResource: input.oldHnsResource, copiedZoneRecords };
  const rollbackSha256 = createHash("sha256").update(JSON.stringify(rollbackBody)).digest("hex");

  const runDirectQuery = async (ep: { host: string; port: number }, name: string, type: QueryDnsType) => {
    if (input.queryDns) {
      return input.queryDns({ host: ep.host, port: ep.port, name, type, rd: false, dnssecOk: true });
    }
    let res = await queryDnsUdp({ host: ep.host, port: ep.port, name, type, rd: false, dnssecOk: true });
    if (res.tc) {
      res = await queryDnsTcp({ host: ep.host, port: ep.port, name, type, rd: false, dnssecOk: true });
    }
    return res;
  };

  // Optional comparison of the caller-supplied `existingZoneRecords` against live old authoritative server(s).
  const oldServerChecked = Boolean(input.oldServerEndpoints && input.oldServerEndpoints.length > 0);
  const warnings: string[] = [];
  if (!oldServerChecked) {
    warnings.push(
      "old_server_not_checked: oldServerEndpoints was not supplied, so existingZoneRecords was not compared against the live old authoritative server",
    );
  }
  warnings.push(
    "manual_zone_completeness_required: direct DNS queries cannot enumerate unlisted records missing from existingZoneRecords; verify the full old zone export before cutover",
  );
  const oldServerDiffs: string[] = [];
  if (oldServerChecked && input.oldServerEndpoints) {
    for (const rr of copiedZoneRecords) {
      if (!checkableTypes.has(rr.type as QueryDnsType)) continue;
      const qType = rr.type as QueryDnsType;
      const expectedValues = canonicalizeExpectedRecordValues(qType, rr.records).map((v) =>
        qType === "TXT" ? v : v.toLowerCase(),
      );
      for (const ep of input.oldServerEndpoints) {
        const res = await runDirectQuery(ep, rr.name, qType);
        const observed = extractObservedValues(res, rr.name, qType);
        if (res.rcode !== "NOERROR" || observed.length !== expectedValues.length || observed.some((v, i) => v !== expectedValues[i])) {
          oldServerDiffs.push(
            `old ${ep.host}:${ep.port} ${rr.name} ${qType}: supplied=[${expectedValues.join(",")}], live=[${observed.join(",")}] (rcode=${res.rcode})`,
          );
        }
      }
    }
  }

  // Dry-run stops BEFORE making any write requests to PowerDNS!
  if (dryRun) {
    return {
      schema: "pirate.v4-live-tld-move/1",
      dryRun: true,
      tld,
      zone,
      entranceHostname: parsedEntrance.hostname,
      requiredReservedLabels,
      cutoverReady: false,
      verifiedRecordCount: 0,
      uncheckedRecords,
      oldServerChecked,
      oldServerDiffs,
      warnings,
      mismatches: [
        ...uncheckedRecords.map((r) => `unchecked_record_type: ${r}`),
        ...oldServerDiffs,
      ],
      plannedRrsets: compiledPlan.rrsets,
      newZonePolicy,
      newDsRecords: [],
      hnsUpdateInstructions: null,
      rollbackSnapshot: {
        ...rollbackBody,
        sha256: rollbackSha256,
      },
    };
  }

  // Execute: provision / update the new PowerDNS server without touching Handshake yet.
  const publishReceipt = await publishSignedZone(input.pdns, newZonePolicy, [], { deletionPolicy: "managed-only" });

  const mismatches: string[] = [
    ...uncheckedRecords.map((r) => `unchecked_record_type: ${r}`),
    ...oldServerDiffs,
  ];

  const health = input.probeZoneHealth
    ? await input.probeZoneHealth({
        zone,
        requiredPayloads: toVerify.map((rr) => ({ name: rr.name, type: rr.type as QueryDnsType })),
      })
    : await probeAuthoritativeZoneHealth({
        endpoints: input.newServerEndpoints,
        allowLocalForwardingOverride: input.allowLocalForwardingOverride,
        zone,
        requiredPayloads: toVerify.map((rr) => ({ name: rr.name, type: rr.type as QueryDnsType })),
        nowSeconds: input.nowSeconds,
      });

  if (!health.dnssecValid) {
    mismatches.push(`zone_dnssec_unverified: ${health.detail ?? "failed"}`);
  }

  let verifiedRecordCount = 0;
  for (const expected of toVerify) {
    const qType = expected.type as QueryDnsType;
    const expectedValues = expected.records.map((v) => (qType === "TXT" ? v : v.toLowerCase())).sort();
    let allEndpointsMatched = true;
    for (const ep of input.newServerEndpoints) {
      const res = await runDirectQuery(ep, expected.name, qType);
      if (res.rcode !== "NOERROR" || !res.aa || res.ra) {
        allEndpointsMatched = false;
        mismatches.push(`${ep.host}:${ep.port} ${expected.name} ${qType}: bad flags/rcode (${res.rcode}, aa=${res.aa}, ra=${res.ra})`);
        continue;
      }
      const observed = extractObservedValues(res, expected.name, qType);
      if (observed.length !== expectedValues.length || observed.some((v, i) => v !== expectedValues[i])) {
        allEndpointsMatched = false;
        mismatches.push(
          `${ep.host}:${ep.port} ${expected.name} ${qType}: expected [${expectedValues.join(",")}], got [${observed.join(",")}]`,
        );
      }
    }
    if (allEndpointsMatched) verifiedRecordCount += 1;
  }

  const cutoverReady =
    mismatches.length === 0 &&
    uncheckedRecords.length === 0 &&
    oldServerDiffs.length === 0 &&
    verifiedRecordCount === toVerify.length;

  const preservedTxtRecords = extractPreservedHnsTxtRecords(input.oldHnsResource);
  const hnsUpdateInstructions = cutoverReady
    ? {
        tld,
        records: [
          ...newZonePolicy.nameservers.map((ns) => ({ type: "NS" as const, ns })),
          ...newZonePolicy.glue.map((g) =>
            g.type === "A"
              ? { type: "GLUE4" as const, ns: g.name, address: g.address }
              : { type: "GLUE6" as const, ns: g.name, address: g.address },
          ),
          ...publishReceipt.dsRecords.map((ds) => ({
            type: "DS" as const,
            keyTag: ds.keyTag,
            algorithm: ds.algorithm,
            digestType: ds.digestType,
            digest: ds.digest,
          })),
          ...preservedTxtRecords,
        ],
      }
    : null;

  return {
    schema: "pirate.v4-live-tld-move/1",
    dryRun: false,
    tld,
    zone,
    entranceHostname: parsedEntrance.hostname,
    requiredReservedLabels,
    cutoverReady,
    verifiedRecordCount,
    uncheckedRecords,
    oldServerChecked,
    oldServerDiffs,
    warnings,
    mismatches,
    plannedRrsets: compiledPlan.rrsets,
    newZonePolicy,
    newDsRecords: publishReceipt.dsRecords,
    hnsUpdateInstructions,
    rollbackSnapshot: {
      ...rollbackBody,
      sha256: rollbackSha256,
    },
  };
}

/** Execute planned actions sequentially using role-specific submitters (opt-in; dry-run never calls this). */
export async function executePlannedRegistryActions(
  actions: readonly PlannedRegistryAction[],
  submit: (action: PlannedRegistryAction) => Promise<Hex>,
): Promise<Array<{ step: number; functionName: PlannedRegistryAction["functionName"]; transactionHash: Hex }>> {
  const receipts: Array<{ step: number; functionName: PlannedRegistryAction["functionName"]; transactionHash: Hex }> = [];
  for (const action of actions) {
    const transactionHash = await submit(action);
    receipts.push({ step: action.step, functionName: action.functionName, transactionHash });
  }
  return receipts;
}

// --- Prepare First DNS Zone for a Brand-New TLD (Before Handshake Anchor & V4 Admission) ---

export interface PrepareNewTldZoneInput {
  /** Defaults to true (zero PowerDNS writes). Only explicit `dryRun: false` creates/signs the zone. */
  dryRun?: boolean;
  tld: string;
  pdns: PowerDnsClient;
  nameservers: readonly string[];
  glue: ReadonlyArray<{ name: string; type: "A" | "AAAA"; address: string }>;
  /** Optional extra static records (e.g. `club.<tld>` A/TLSA if this TLD also carries an entrance). */
  extraStaticRrsets?: readonly ZoneRrset[];
  reservedLabels?: readonly string[];
  defaultProfileHost?: StaticZonePolicy["defaultProfileHost"];
  nsec3Param?: string;
}

export interface PrepareNewTldZoneResult {
  readonly schema: "pirate.v4-tld-prepare-zone/1";
  readonly dryRun: boolean;
  readonly tld: string;
  readonly zone: string;
  readonly action: "planned" | "created" | "patched" | "unchanged";
  readonly zonePolicy: StaticZonePolicy;
  readonly plannedRrsets: ZoneRrset[];
  readonly dsRecords: DsRecord[];
  /** Complete Handshake resource records (NS, GLUE4/GLUE6, and SHA-256 DS).
   * Always `null` during dry-run because the DNSSEC DS record does not exist until `--execute`. */
  readonly hnsRecords: HnsUpdateRecord[] | null;
  readonly note?: string;
}

/** Create and DNSSEC-sign the first authoritative DNS zone for a new TLD (names-only or with entrance)
 * BEFORE anchoring DS on Handshake and running `admit`. Defaults to `dryRun: true` (zero DNS writes). */
export async function prepareNewTldZone(input: PrepareNewTldZoneInput): Promise<PrepareNewTldZoneResult> {
  const dryRun = input.dryRun !== false;
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_tld: ${input.tld}`);
  }
  const zone = `${tld}.`;
  if (!Array.isArray(input.nameservers) || input.nameservers.length === 0) {
    throw new Error("nameservers_required: at least one authoritative nameserver is required");
  }
  const normalizedNs = Array.from(new Set(input.nameservers.map(normalizeFqdn)));
  const normalizedGlue = (input.glue ?? []).map((g) => ({
    name: normalizeFqdn(g.name),
    type: g.type,
    address: g.type === "A" ? decodeA(encodeA(g.address.trim())) : decodeAAAA(encodeAAAA(g.address.trim())),
  }));

  const isUnderZone = (fqdn: string): boolean => fqdn === zone || fqdn.endsWith(`.${zone}`);
  const nsSet = new Set(normalizedNs);
  for (const g of normalizedGlue) {
    if (!isUnderZone(g.name)) {
      throw new Error(`glue_outside_zone: glue record ${g.name} is outside zone ${zone}`);
    }
    if (!nsSet.has(g.name)) {
      throw new Error(`glue_not_in_nameservers: glue record ${g.name} is not listed in nameservers`);
    }
  }
  const glueNames = new Set(normalizedGlue.map((g) => g.name));
  for (const ns of normalizedNs) {
    if (isUnderZone(ns) && !glueNames.has(ns)) {
      throw new Error(
        `in_bailiwick_nameserver_requires_glue: nameserver ${ns} is under ${zone} and requires an A or AAAA glue record`,
      );
    }
  }

  const zonePolicy: StaticZonePolicy = {
    zone,
    nameservers: normalizedNs,
    glue: normalizedGlue,
    ...(input.extraStaticRrsets && input.extraStaticRrsets.length > 0
      ? {
          extraStaticRrsets: input.extraStaticRrsets.map((rr) => ({
            name: normalizeFqdn(rr.name),
            type: rr.type.toUpperCase(),
            ttl: rr.ttl,
            records: [...rr.records],
          })),
        }
      : {}),
    delegations: [],
    ...(input.reservedLabels && input.reservedLabels.length > 0
      ? { reservedLabels: Array.from(new Set(input.reservedLabels.map((l) => l.trim().toLowerCase()))).sort() }
      : {}),
    ...(input.defaultProfileHost ? { defaultProfileHost: input.defaultProfileHost } : {}),
    ...(input.nsec3Param ? { nsec3Param: input.nsec3Param } : {}),
  };

  const compiled = buildSignedZonePlan(zonePolicy, []);

  // Build Handshake delegation records: in-bailiwick nameservers with glue use GLUE4/GLUE6;
  // out-of-bailiwick nameservers without glue use NS.
  const baseHnsRecords: HnsUpdateRecord[] = [
    ...normalizedNs.filter((ns) => !glueNames.has(ns)).map((ns) => ({ type: "NS" as const, ns })),
    ...normalizedGlue.map((g) =>
      g.type === "A"
        ? { type: "GLUE4" as const, ns: g.name, address: g.address }
        : { type: "GLUE6" as const, ns: g.name, address: g.address },
    ),
  ];

  if (dryRun) {
    return {
      schema: "pirate.v4-tld-prepare-zone/1",
      dryRun: true,
      tld,
      zone,
      action: "planned",
      zonePolicy,
      plannedRrsets: compiled.rrsets,
      dsRecords: [],
      hnsRecords: null,
      note: "Dry run only: the DNSSEC zone has not been created yet, so the DS record is missing. Re-run with --execute to create/sign the zone and print the complete Handshake records including DS.",
    };
  }

  const receipt = await publishSignedZone(input.pdns, zonePolicy, [], { deletionPolicy: "managed-only" });
  const sha256Ds = receipt.dsRecords.filter((d) => d.digestType === 2);
  const dsForHns = sha256Ds.length > 0 ? sha256Ds : receipt.dsRecords;
  if (dsForHns.length === 0) {
    throw new Error(`missing_dnssec_ds_record: PowerDNS returned no active DS record for ${zone}`);
  }
  const hnsRecords: HnsUpdateRecord[] = [
    ...baseHnsRecords,
    ...dsForHns.map((ds) => ({
      type: "DS" as const,
      keyTag: ds.keyTag,
      algorithm: ds.algorithm,
      digestType: ds.digestType,
      digest: ds.digest,
    })),
  ];

  return {
    schema: "pirate.v4-tld-prepare-zone/1",
    dryRun: false,
    tld,
    zone,
    action: receipt.action,
    zonePolicy,
    plannedRrsets: compiled.rrsets,
    dsRecords: receipt.dsRecords,
    hnsRecords,
  };
}
