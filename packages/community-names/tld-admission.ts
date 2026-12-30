// Idempotent SharedNameRegistryV5 TLD opening (1-tx openNamespace with durable restart
// recovery), 30-day checker-quorum refresh & pause, explicit rebind, operator-only gift,
// and safe pre-cutover verification for moving a live TLD that carries `club.<tld>`.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  encodeFunctionData,
  getAddress,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import {
  applyParentAndZoneObservation,
  createInitialDsLifecycle,
  evaluateDsDelegationState,
  recordIssuedKeyset,
  type ApplyObservationOptions,
  type AuthoritativeZoneHealth,
  type DsRecord,
  type ParentChainObservation,
} from "./hns-ds-lifecycle.ts";
import {
  computeHnsAuthorizationHashV5,
  estimateHnsResourceWireBytes,
  formatHnsBindingRecordV5,
  HNS_MAX_RESOURCE_BYTES,
  normalizeHnsNonce16,
  parseHnsBindingRecordsV5,
  validateHnsHolderBech32,
  type CheckerQuorumResult,
  type HnsLossReasonV5,
  type HnsResourceRecordForSize,
} from "./hns-binding.ts";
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
  type AuthorityStateV4,
  type NamespaceAttestationV5,
  type ScopeAuthorizationV4,
} from "./v4-claims.ts";
import {
  AttestationActionV5,
  decodeA,
  decodeAAAA,
  decodeTLSA,
  encodeA,
  encodeAAAA,
  encodeTLSA,
  isCanonicalSharedLabel,
  isCanonicalTldLabel,
  MAX_AUTHORITY_LIFETIME_V5,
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
export const MAX_AUTHORITY_LIFETIME_SECONDS = MAX_AUTHORITY_LIFETIME_V5;
export const DEFAULT_ADMISSION_MIN_FREE_LENGTH = 8;
export const DEFAULT_RENEW_BEFORE_EXPIRY_SECONDS = 7n * 86400n;
export const HNS_BLOCK_TARGET_SECONDS = 600n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const ZERO_DIGEST = `0x${"0".repeat(64)}` as Hex;
const NAMESPACE_UNKNOWN_SELECTOR = keccak256(stringToHex("NamespaceUnknown()")).slice(0, 10).toLowerCase();

export type RegistryCallerRole = "controller" | "operator" | "anyone" | "admin" | "refresher";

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

export const DEFAULT_SPECIAL_RULES_BATCH_SIZE = 200;

export interface PlannedRegistryAction {
  readonly step: number;
  readonly functionName:
    | "openNamespace"
    | "refreshNamespace"
    | "pauseNamespace"
    | "rebindNamespace"
    | "setLengthPrices"
    | "setPremiumPrices"
    | "setReservations"
    | "setRoyaltyBps"
    | "configurePolicy"
    | "setNamespaceIssuance"
    | "authorizeScope"
    | "gift";
  readonly callerRole: RegistryCallerRole;
  readonly to: Address;
  readonly args: readonly unknown[];
  readonly calldata: Hex;
  readonly reason: string;
}

export interface HnsContinuityVerificationInput {
  network: "main" | "regtest";
  /** Expected Handshake TLD owner address (`hs1...` / `rs1...`). Required for refresh; optional on first open. */
  expectedHolderAddress?: string;
  /** Observed Handshake TLD owner address (`hs1...` / `rs1...`) read from the current live UTXO. */
  observedHolderAddress: string | null;
  expectedNsTargets: readonly string[];
  expectedGlueAddresses: readonly string[];
  parentObservation: ParentChainObservation;
  zoneHealth: AuthoritativeZoneHealth;
  minRemainingHnsBlocks?: number;
  maxObservationAgeSeconds?: number;
  dsApplyOptions?: ApplyObservationOptions;
}

export interface TldOpenInputV5 {
  tld: string;
  controller: Address;
  operator: Address;
  payee: Address;
  /** Maximum accepted platform fee share in basis points (0..10000). Must be explicit — no default. */
  maxPirateFeeBps: number;
  /** Secondary royalty in basis points (0..10000, default 0). */
  royaltyBps?: number;
  /** Default annual renewal price for tiers / reserved labels without an explicit per-tier/per-rule price. */
  annualRenewalPrice: bigint;
  /** Optional explicit renewal price for reserved labels when not overridden per rule (defaults to `annualRenewalPrice`). */
  reservedRenewalPrice?: bigint;
  /** Total namespace free-claim cap. */
  namespaceClaimLimit: bigint;
  /** Minimum free label length (default 8; max 10 tiers). */
  minFreeLabelLength?: number;
  /** Optional explicit per-length `(primaryPrice, annualRenewalPrice)` schedule (1..10 rows). */
  lengthTiers?: readonly PriceTierV5[];
  /** Optional prices for lengths 1..(minFreeLabelLength-1) when `lengthTiers` is omitted. */
  shorterTierPrices?: readonly bigint[];
  /** Optional per-length renewal prices when `lengthTiers` is omitted. */
  lengthRenewalPrices?: readonly bigint[];
  /** Entrance hostname if this TLD also carries the community's app (e.g. `club.testtld`). */
  entranceHostname?: string;
  /** Additional labels nobody can take (written via `premiumPrices` as `NOT_FOR_SALE` before issuance enables). */
  reservedLabels?: readonly string[];
  /** Open-list per-name rules written before issuance enables (reserved and any unknown kinds fail closed as `NOT_FOR_SALE`). */
  specialNameRules?: readonly SpecialNameRule[];
  /** Optional claimant reservations (`InitialReservation[]`). */
  reservations?: ReadonlyArray<{ label: string; claimant: Address }>;
  /** Maximum premium-price rules embedded in a single `openNamespace` tx (default 200).
   * An opening is ALWAYS one transaction: if more rules are provided, `planTldOpenV5` refuses
   * before sending and states how many fit so the owner can open with `issuanceEnabled: false`,
   * add the remaining reserved names separately, and then enable issuance. */
  rulesPerBatch?: number;
  /** Enable issuance immediately on open (default true; set false to add extra reserved names before opening). */
  issuanceEnabled?: boolean;
  /** Enable paid sales on open (default false). */
  salesEnabled?: boolean;
  /** Optional initial community scope authorized atomically inside `openNamespace`. */
  scope?: {
    communityId: Hex;
    installationId: Hex;
    evidenceHash: Hex;
    submitter: Address;
    grantSigner: Address;
    totalClaimLimit: bigint;
  };
  /** Checker-signed `Open` attestation + strictly ascending checker signatures. */
  attestation: NamespaceAttestationV5;
  checkerSignatures: readonly Hex[];
  /** Optional NS/glue/DNSSEC continuity check before opening. */
  hnsVerification?: HnsContinuityVerificationInput;
}

export interface TldOpenPlanV5 {
  readonly schema: "pirate.v5-tld-open-plan/1";
  readonly status: "ready" | "already_open_matching" | "pending_finality" | "conflict" | "blocked" | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly chainId?: number;
  readonly registry?: Address;
  readonly safeBlockNumber?: string;
  readonly safeBlockHash?: Hex;
  readonly controller: Address;
  readonly authorizationHash: Hex;
  readonly observedHolderAddress?: string;
  readonly reservedLabels: string[];
  readonly specialNameRules: Array<{
    label: string;
    kind: string;
    onChainEffect: "NOT_FOR_SALE";
    annualRenewalPrice: string;
  }>;
  readonly reasons: string[];
  readonly lengthPrices: string[];
  readonly lengthTiers: Array<{ primaryPrice: string; annualRenewalPrice: string }>;
  readonly annualRenewalPrice: string;
  readonly royaltyBps: number;
  readonly actions: PlannedRegistryAction[];
  readonly waitingReason?: "stale_state";
}

export interface TldOpeningJournalV5 {
  readonly schema: "pirate.v5-tld-opening-journal/1";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly chainId: number;
  readonly registry: Address;
  readonly controller: Address;
  readonly authorizationHash: Hex;
  readonly expectedHolderAddress?: string;
  readonly status: "intent_saved" | "submitted" | "confirmed_on_chain" | "local_setup_complete" | "conflict";
  readonly txHash?: Hex;
  readonly submittedAtIso?: string;
  readonly confirmedBlockNumber?: string;
  readonly localSetupCompletedAtIso?: string;
  readonly conflictReason?: string;
}

export interface OpenTldWithRecoveryResultV5 {
  readonly schema: "pirate.v5-tld-open-recovery/1";
  readonly status:
    | "opened"
    | "completed_after_recovery"
    | "already_complete"
    | "pending_transaction"
    | "waiting_finality"
    | "dry_run"
    | "no_quorum"
    | "conflict"
    | "blocked"
    | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly txHash?: Hex;
  readonly journal?: TldOpeningJournalV5;
  readonly plan?: TldOpenPlanV5;
  readonly quorum?: CheckerQuorumResult;
  /** Differences found between safe on-chain settings and the requested opening config (reported without mutating chain). */
  readonly settingsDifferences?: string[];
  readonly reasons: string[];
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

function writeJournalAtomic(path: string, journal: TldOpeningJournalV5): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readOpeningJournalV5(path: string): TldOpeningJournalV5 | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as TldOpeningJournalV5;
  if (!raw || raw.schema !== "pirate.v5-tld-opening-journal/1") {
    throw new Error(`invalid_opening_journal: ${path}`);
  }
  return raw;
}

function emptyInitialScope() {
  return {
    authorization: {
      namespaceId: ZERO_DIGEST,
      communityId: ZERO_DIGEST,
      installationId: ZERO_DIGEST,
      controller: ZERO_ADDRESS,
      namespaceAuthorizationHash: ZERO_DIGEST,
      namespaceAuthorizationRevision: 0n,
      evidenceHash: ZERO_DIGEST,
    },
    submitter: ZERO_ADDRESS,
    grantSigner: ZERO_ADDRESS,
    totalClaimLimit: 0n,
  };
}

/** Plan a permissionless 1-transaction V5 TLD opening (`openNamespace`) using checker-signed
 * `Open` attestation signatures. Writes length tiers, reserved/special names (`NOT_FOR_SALE`),
 * claimant reservations, and initial community scope atomically BEFORE enabling issuance.
 * When `specialNameRules`/`reservedLabels` exceed `rulesPerBatch` (default 200), falls back to
 * opening with `issuanceEnabled: false`, writing batches, then enabling issuance and scope. */
export async function planTldOpenV5(
  sourceOptions: SharedV4SourceOptions,
  input: TldOpenInputV5,
): Promise<TldOpenPlanV5> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_tld: ${input.tld}`);
  }
  const namespaceId = sharedNamespaceIdFor(tld);
  const controller = requireNonzeroAddress(input.controller, "invalid_controller");
  const operator =
    getAddress(input.operator) === ZERO_ADDRESS
      ? ZERO_ADDRESS
      : requireNonzeroAddress(input.operator, "invalid_operator");
  const payee = requireNonzeroAddress(input.payee, "invalid_payee");

  if (
    typeof input.maxPirateFeeBps !== "number" ||
    !Number.isInteger(input.maxPirateFeeBps) ||
    input.maxPirateFeeBps < 0 ||
    input.maxPirateFeeBps > 10_000
  ) {
    throw new Error(`invalid_max_pirate_fee_bps: ${String(input.maxPirateFeeBps)}`);
  }
  const royaltyBps = input.royaltyBps ?? 0;
  if (!Number.isInteger(royaltyBps) || royaltyBps < 0 || royaltyBps > 10_000) {
    throw new Error(`invalid_royalty_bps: ${String(royaltyBps)}`);
  }
  if (input.annualRenewalPrice < 0n || input.annualRenewalPrice > (1n << 128n) - 1n) {
    throw new Error("invalid_annual_renewal_price");
  }
  const defaultReservedRenewal = input.reservedRenewalPrice ?? input.annualRenewalPrice;
  if (defaultReservedRenewal < 0n || defaultReservedRenewal > (1n << 128n) - 1n) {
    throw new Error("invalid_reserved_renewal_price");
  }
  if (input.namespaceClaimLimit <= 0n) {
    throw new Error("invalid_claim_limit: namespaceClaimLimit must be > 0");
  }
  const rulesPerBatch = input.rulesPerBatch ?? DEFAULT_SPECIAL_RULES_BATCH_SIZE;
  if (!Number.isSafeInteger(rulesPerBatch) || rulesPerBatch < 1 || rulesPerBatch > 500) {
    throw new Error(`invalid_rules_per_batch: ${String(rulesPerBatch)}`);
  }

  const att = input.attestation;
  if (
    att.action !== AttestationActionV5.Open ||
    att.namespaceId !== namespaceId ||
    getAddress(att.controller) !== controller ||
    att.expectedRevision !== 0n
  ) {
    throw new Error("invalid_open_attestation: attestation does not match Open for (tld, controller)");
  }
  requireNonzeroBytes32(att.authorizationHash, "invalid_authorization_hash");
  requireNonzeroBytes32(att.evidenceHash, "invalid_evidence_hash");
  if (!Array.isArray(input.checkerSignatures) || input.checkerSignatures.length === 0) {
    throw new Error("invalid_checker_signatures: at least one checker signature is required");
  }

  let scopeValidated:
    | {
        authorization: ScopeAuthorizationV4;
        submitter: Address;
        grantSigner: Address;
        totalClaimLimit: bigint;
      }
    | undefined;
  if (input.scope) {
    requireNonzeroBytes32(input.scope.communityId, "invalid_community_id");
    requireNonzeroBytes32(input.scope.installationId, "invalid_installation_id");
    requireNonzeroBytes32(input.scope.evidenceHash, "invalid_scope_evidence_hash");
    const submitter = requireNonzeroAddress(input.scope.submitter, "invalid_submitter");
    const grantSigner = requireNonzeroAddress(input.scope.grantSigner, "invalid_grant_signer");
    if (submitter === grantSigner) {
      throw new Error("invalid_scope_roles: submitter and grantSigner must be distinct");
    }
    if (input.scope.totalClaimLimit <= 0n) {
      throw new Error("invalid_claim_limit: scope totalClaimLimit must be > 0");
    }
    scopeValidated = {
      authorization: {
        namespaceId,
        communityId: input.scope.communityId,
        installationId: input.scope.installationId,
        controller,
        namespaceAuthorizationHash: att.authorizationHash,
        namespaceAuthorizationRevision: 1n,
        evidenceHash: input.scope.evidenceHash,
      },
      submitter,
      grantSigner,
      totalClaimLimit: input.scope.totalClaimLimit,
    };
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
    if (!isCanonicalSharedLabel(cleaned, 1)) throw new Error(`invalid_reserved_label: ${raw}`);
    putRule(cleaned, "reserved", defaultReservedRenewal);
  }
  for (const rawRule of input.specialNameRules ?? []) {
    const cleaned = String(rawRule.label ?? "").trim().toLowerCase();
    if (!isCanonicalSharedLabel(cleaned, 1)) throw new Error(`invalid_special_rule_label: ${String(rawRule.label)}`);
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

  const normalizedReservations = (input.reservations ?? []).map((r) => {
    const cleaned = r.label.trim().toLowerCase();
    if (!isCanonicalSharedLabel(cleaned, 1)) throw new Error(`invalid_reservation_label: ${r.label}`);
    return { label: cleaned, claimant: requireNonzeroAddress(r.claimant, "invalid_reservation_claimant") };
  });

  let observedHolderAddress: string | undefined;
  if (input.hnsVerification) {
    const hnsCheck = verifyHnsContinuity(tld, input.hnsVerification, false);
    observedHolderAddress = hnsCheck.observedHolderAddress ?? undefined;
    if (!hnsCheck.ok) {
      return {
        schema: "pirate.v5-tld-open-plan/1",
        status: "blocked",
        tld,
        namespaceId,
        controller,
        authorizationHash: att.authorizationHash,
        ...(observedHolderAddress ? { observedHolderAddress } : {}),
        reservedLabels,
        specialNameRules: specialNameRulesSummary,
        reasons: hnsCheck.reasons,
        lengthPrices: desiredLengthPrices.map((p) => p.toString()),
        lengthTiers: formattedLengthTiers,
        annualRenewalPrice: input.annualRenewalPrice.toString(),
        royaltyBps,
        actions: [],
      };
    }
  }

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(sourceOptions);
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return {
        schema: "pirate.v5-tld-open-plan/1",
        status: "waiting_fresh_source",
        tld,
        namespaceId,
        controller,
        authorizationHash: att.authorizationHash,
        ...(observedHolderAddress ? { observedHolderAddress } : {}),
        reservedLabels,
        specialNameRules: specialNameRulesSummary,
        reasons: ["stale_state"],
        lengthPrices: desiredLengthPrices.map((p) => p.toString()),
        lengthTiers: formattedLengthTiers,
        annualRenewalPrice: input.annualRenewalPrice.toString(),
        royaltyBps,
        actions: [],
        waitingReason: "stale_state",
      };
    }
    throw error;
  }

  const registry = v.source.registry;
  const readAuthorityAt = async (latest: boolean): Promise<AuthorityStateV4 | null> => {
    try {
      const rawAuth = latest
        ? ((await v.reader.client.readContract({
            address: registry,
            abi: v.abi,
            functionName: "authority",
            args: [namespaceId],
            blockTag: "latest",
          } as never)) as AuthorityStateV4)
        : ((await v.reader.read(registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4);
      return rawAuth.tld && rawAuth.tld.length > 0 ? rawAuth : null;
    } catch (error) {
      if (isNamespaceUnknownRevert(error)) return null;
      throw error;
    }
  };

  const [safeAuthority, latestAuthority] = await Promise.all([readAuthorityAt(false), readAuthorityAt(true)]);
  await v.finish();

  const safeMatches =
    safeAuthority !== null &&
    getAddress(safeAuthority.controller) === controller &&
    safeAuthority.authorizationHash === att.authorizationHash;
  const latestMatches =
    latestAuthority !== null &&
    getAddress(latestAuthority.controller) === controller &&
    latestAuthority.authorizationHash === att.authorizationHash;
  if (safeAuthority !== null || latestAuthority !== null) {
    const anyMatches = safeMatches || latestMatches;
    const bothAgree = safeMatches && latestMatches;
    if (!anyMatches) {
      const existingAuthority = latestAuthority ?? safeAuthority!;
      return {
        schema: "pirate.v5-tld-open-plan/1",
        status: "conflict",
        tld,
        namespaceId,
        chainId: v.source.chainId,
        registry,
        safeBlockNumber: v.reader.block.number.toString(),
        safeBlockHash: v.reader.block.hash,
        controller,
        authorizationHash: att.authorizationHash,
        ...(observedHolderAddress ? { observedHolderAddress } : {}),
        reservedLabels,
        specialNameRules: specialNameRulesSummary,
        reasons: [
          `namespace .${tld} is already open under controller=${existingAuthority.controller} authHash=${existingAuthority.authorizationHash}`,
        ],
        lengthPrices: desiredLengthPrices.map((p) => p.toString()),
        lengthTiers: formattedLengthTiers,
        annualRenewalPrice: input.annualRenewalPrice.toString(),
        royaltyBps,
        actions: [],
      };
    }
    return {
      schema: "pirate.v5-tld-open-plan/1",
      status: bothAgree ? "already_open_matching" : "pending_finality",
      tld,
      namespaceId,
      chainId: v.source.chainId,
      registry,
      safeBlockNumber: v.reader.block.number.toString(),
      safeBlockHash: v.reader.block.hash,
      controller,
      authorizationHash: att.authorizationHash,
      ...(observedHolderAddress ? { observedHolderAddress } : {}),
      reservedLabels,
      specialNameRules: specialNameRulesSummary,
      reasons: [],
      lengthPrices: desiredLengthPrices.map((p) => p.toString()),
      lengthTiers: formattedLengthTiers,
      annualRenewalPrice: input.annualRenewalPrice.toString(),
      royaltyBps,
      actions: [],
    };
  }

  const issuanceEnabled = input.issuanceEnabled !== false;
  const salesEnabled = Boolean(input.salesEnabled);

  // V5 (`SharedNameRegistryV5.sol:461`) forbids opening with issuanceEnabled=false when either
  // a community scope or paid sales is enabled: refuse before sending with clear step-by-step guidance.
  if (!issuanceEnabled && (salesEnabled || Boolean(scopeValidated))) {
    return {
      schema: "pirate.v5-tld-open-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      chainId: v.source.chainId,
      registry,
      safeBlockNumber: v.reader.block.number.toString(),
      safeBlockHash: v.reader.block.hash,
      controller,
      authorizationHash: att.authorizationHash,
      ...(observedHolderAddress ? { observedHolderAddress } : {}),
      reservedLabels,
      specialNameRules: specialNameRulesSummary,
      reasons: [
        "issuance_off_forbids_scope_or_sales: SharedNameRegistryV5 refuses openNamespace with issuanceEnabled=false while a community scope or salesEnabled=true is configured — first open with issuanceEnabled=false, salesEnabled=false, and no community scope, add any remaining reserved names, enable issuance, then add the community scope and enable sales",
      ],
      lengthPrices: desiredLengthPrices.map((p) => p.toString()),
      lengthTiers: formattedLengthTiers,
      annualRenewalPrice: input.annualRenewalPrice.toString(),
      royaltyBps,
      actions: [],
    };
  }

  // An opening is ALWAYS a single transaction: refuse oversized reserved/claimant entry lists before
  // sending and tell the caller how many fit so they can open with issuance off (and without scope/sales),
  // add the rest separately, switch issuance on, then authorize the community scope and enable sales.
  const totalNameEntries = normalizedRules.length + normalizedReservations.length;
  if (totalNameEntries > rulesPerBatch) {
    return {
      schema: "pirate.v5-tld-open-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      chainId: v.source.chainId,
      registry,
      safeBlockNumber: v.reader.block.number.toString(),
      safeBlockHash: v.reader.block.hash,
      controller,
      authorizationHash: att.authorizationHash,
      ...(observedHolderAddress ? { observedHolderAddress } : {}),
      reservedLabels,
      specialNameRules: specialNameRulesSummary,
      reasons: [
        `too_many_reserved_names: ${totalNameEntries} reserved/reservation entries (${normalizedRules.length} reserved rules, ${normalizedReservations.length} reservations) exceed the single-transaction limit of ${rulesPerBatch}; at most ${rulesPerBatch} fit in openNamespace — first open with issuanceEnabled=false, salesEnabled=false, and no community scope, add the remaining names separately, switch issuance on, then add the community scope and enable sales`,
      ],
      lengthPrices: desiredLengthPrices.map((p) => p.toString()),
      lengthTiers: formattedLengthTiers,
      annualRenewalPrice: input.annualRenewalPrice.toString(),
      royaltyBps,
      actions: [],
    };
  }

  const openConfig = {
    operator,
    payee,
    maxPirateFeeBps: input.maxPirateFeeBps,
    royaltyBps,
    totalClaimLimit: input.namespaceClaimLimit,
    minFreeLabelLength,
    lengthPrices: desiredLengthTiers,
    premiumPrices: normalizedRules.map((r) => ({
      label: r.label,
      primaryPrice: NOT_FOR_SALE,
      annualRenewalPrice: r.annualRenewalPrice,
    })),
    reservations: normalizedReservations,
    enableScope: Boolean(scopeValidated),
    initialScope: scopeValidated ?? emptyInitialScope(),
    issuanceEnabled,
    salesEnabled,
  };
  const actions: PlannedRegistryAction[] = [
    encodeAction(
      1,
      "openNamespace",
      "controller",
      registry,
      [tld, att, input.checkerSignatures, openConfig],
      `open .${tld} in one transaction with ${desiredLengthTiers.length} tiers, ${normalizedRules.length} reserved rules, issuance=${issuanceEnabled ? "on" : "off"}, and ${scopeValidated ? "initial scope" : "no initial scope"}`,
    ),
  ];

  return {
    schema: "pirate.v5-tld-open-plan/1",
    status: "ready",
    tld,
    namespaceId,
    chainId: v.source.chainId,
    registry,
    safeBlockNumber: v.reader.block.number.toString(),
    safeBlockHash: v.reader.block.hash,
    controller,
    authorizationHash: att.authorizationHash,
    ...(observedHolderAddress ? { observedHolderAddress } : {}),
    reservedLabels,
    specialNameRules: specialNameRulesSummary,
    reasons: [],
    lengthPrices: desiredLengthPrices.map((p) => p.toString()),
    lengthTiers: formattedLengthTiers,
    annualRenewalPrice: input.annualRenewalPrice.toString(),
    royaltyBps,
    actions,
  };
}

/** Compare safe on-chain namespace settings against the requested opening config without mutating chain state. */
async function compareSafeOnChainOpenSettings(
  v: Awaited<ReturnType<typeof verifySharedSourceV4>>,
  namespaceId: Hex,
  openConfig: Omit<TldOpenInputV5, "attestation" | "checkerSignatures">,
  safeAuthority: AuthorityStateV4,
): Promise<string[]> {
  const diffs: string[] = [];
  const registry = v.source.registry;
  const expectedOperator = openConfig.operator === ZERO_ADDRESS ? ZERO_ADDRESS : getAddress(openConfig.operator);
  const expectedPayee = getAddress(openConfig.payee);
  const expectedRoyaltyBps = openConfig.royaltyBps ?? 0;
  const expectedMinFree = openConfig.minFreeLabelLength ?? 8;
  const expectedIssuance = openConfig.issuanceEnabled !== false;
  const expectedSales = Boolean(openConfig.salesEnabled);

  const [saleCfg, polCfg, chainLengthPrices] = (await Promise.all([
    v.reader.read(registry, v.abi, "saleConfig", [namespaceId]),
    v.reader.read(registry, v.abi, "policy", [namespaceId]),
    v.reader.read(registry, v.abi, "lengthPrices", [namespaceId]),
  ])) as [
    { operator: Address; payee: Address; pirateFeeBps: number; salesEnabled: boolean; royaltyBps: number },
    { totalClaimLimit: bigint; totalClaims: bigint; revision: bigint; minFreeLabelLength: number; configured: boolean },
    Array<{ primaryPrice: bigint; annualRenewalPrice: bigint }>,
  ];

  if (getAddress(saleCfg.operator) !== expectedOperator) {
    diffs.push(`operator_mismatch: onChain=${getAddress(saleCfg.operator)} requested=${expectedOperator}`);
  }
  if (getAddress(saleCfg.payee) !== expectedPayee) {
    diffs.push(`payee_mismatch: onChain=${getAddress(saleCfg.payee)} requested=${expectedPayee}`);
  }
  if (Number(saleCfg.royaltyBps) !== expectedRoyaltyBps) {
    diffs.push(`royaltyBps_mismatch: onChain=${Number(saleCfg.royaltyBps)} requested=${expectedRoyaltyBps}`);
  }
  if (Number(saleCfg.pirateFeeBps) > openConfig.maxPirateFeeBps) {
    diffs.push(`pirateFeeBps_above_max: onChain=${Number(saleCfg.pirateFeeBps)} max=${openConfig.maxPirateFeeBps}`);
  }
  if (Boolean(saleCfg.salesEnabled) !== expectedSales) {
    diffs.push(`salesEnabled_mismatch: onChain=${String(saleCfg.salesEnabled)} requested=${String(expectedSales)}`);
  }
  if (BigInt(polCfg.totalClaimLimit) !== openConfig.namespaceClaimLimit) {
    diffs.push(
      `totalClaimLimit_mismatch: onChain=${BigInt(polCfg.totalClaimLimit).toString()} requested=${openConfig.namespaceClaimLimit.toString()}`,
    );
  }
  if (Number(polCfg.minFreeLabelLength) !== expectedMinFree) {
    diffs.push(`minFreeLabelLength_mismatch: onChain=${Number(polCfg.minFreeLabelLength)} requested=${expectedMinFree}`);
  }
  if (Boolean(safeAuthority.issuanceEnabled) !== expectedIssuance) {
    diffs.push(
      `issuanceEnabled_mismatch: onChain=${String(safeAuthority.issuanceEnabled)} requested=${String(expectedIssuance)}`,
    );
  }

  // Compare requested length tiers.
  const desiredTiers = buildSafeLengthTiers({
    minFreeLabelLength: expectedMinFree,
    defaultAnnualRenewalPrice: openConfig.annualRenewalPrice,
    ...(openConfig.lengthTiers ? { lengthTiers: openConfig.lengthTiers } : {}),
    ...(openConfig.shorterTierPrices ? { shorterTierPrices: openConfig.shorterTierPrices } : {}),
    ...(openConfig.lengthRenewalPrices ? { lengthRenewalPrices: openConfig.lengthRenewalPrices } : {}),
  });
  if (chainLengthPrices.length !== desiredTiers.length) {
    diffs.push(`lengthPrices_count_mismatch: onChain=${chainLengthPrices.length} requested=${desiredTiers.length}`);
  } else {
    for (let i = 0; i < desiredTiers.length; i++) {
      const oc = chainLengthPrices[i]!;
      const req = desiredTiers[i]!;
      if (BigInt(oc.primaryPrice) !== req.primaryPrice || BigInt(oc.annualRenewalPrice) !== req.annualRenewalPrice) {
        diffs.push(`lengthPrice_tier_${i}_mismatch`);
      }
    }
  }

  // Compare requested reserved labels / special rules (all must be NOT_FOR_SALE on chain).
  const expectedReserved = new Map<string, bigint>();
  const defaultReservedRenewal = openConfig.reservedRenewalPrice ?? openConfig.annualRenewalPrice;
  if (openConfig.entranceHostname) {
    const parsedEntrance = parseEntranceHostname(openConfig.entranceHostname);
    if (parsedEntrance && parsedEntrance.tld === openConfig.tld.trim().toLowerCase().replace(/\.$/, "")) {
      expectedReserved.set(parsedEntrance.label, defaultReservedRenewal);
    }
  }
  for (const lbl of openConfig.reservedLabels ?? []) {
    expectedReserved.set(lbl.trim().toLowerCase(), defaultReservedRenewal);
  }
  for (const rule of openConfig.specialNameRules ?? []) {
    expectedReserved.set(rule.label.trim().toLowerCase(), rule.annualRenewalPrice ?? defaultReservedRenewal);
  }
  for (const [label, expectedRenewal] of expectedReserved) {
    const [isSet, primaryPrice, annualRenewal] = (await v.reader.read(registry, v.abi, "premiumPriceOf", [
      namespaceId,
      label,
    ])) as readonly [boolean, bigint, bigint];
    if (!isSet || primaryPrice !== NOT_FOR_SALE || annualRenewal !== expectedRenewal) {
      diffs.push(
        `reserved_rule_mismatch(${label}): set=${String(isSet)} primary=${primaryPrice.toString()} renewal=${annualRenewal.toString()}`,
      );
    }
  }

  // Compare requested reservations.
  for (const res of openConfig.reservations ?? []) {
    const lbl = res.label.trim().toLowerCase();
    const expectedClaimant = getAddress(res.claimant);
    const onChainClaimant = (await v.reader.read(registry, v.abi, "reservedFor", [namespaceId, lbl])) as Address;
    if (getAddress(onChainClaimant) !== expectedClaimant) {
      diffs.push(`reservation_mismatch(${lbl}): onChain=${getAddress(onChainClaimant)} requested=${expectedClaimant}`);
    }
  }

  // Compare requested initial scope (including full authorization: installationId, evidenceHash,
  // namespaceAuthorizationHash, and namespaceAuthorizationRevision against safeAuthority).
  if (openConfig.scope) {
    const expectedScopeAuth = {
      namespaceId,
      communityId: openConfig.scope.communityId,
      installationId: openConfig.scope.installationId,
      controller: getAddress(openConfig.controller),
      namespaceAuthorizationHash: safeAuthority.authorizationHash,
      namespaceAuthorizationRevision: safeAuthority.revision,
      evidenceHash: openConfig.scope.evidenceHash,
    };
    const [ocScope, expectedScopeAuthHash] = (await Promise.all([
      v.reader.read(registry, v.abi, "scope", [namespaceId, openConfig.scope.communityId]),
      v.reader.read(registry, v.abi, "scopeAuthorizationHash", [expectedScopeAuth]),
    ])) as [
      {
        submitter: Address;
        grantSigner: Address;
        totalClaimLimit: bigint;
        totalClaims: bigint;
        revision: bigint;
        enabled: boolean;
        authorizationHash: Hex;
        namespaceAuthorizationHash: Hex;
        namespaceAuthorizationRevision: bigint;
      },
      Hex,
    ];
    if (
      !ocScope.enabled ||
      getAddress(ocScope.submitter) !== getAddress(openConfig.scope.submitter) ||
      getAddress(ocScope.grantSigner) !== getAddress(openConfig.scope.grantSigner) ||
      BigInt(ocScope.totalClaimLimit) !== openConfig.scope.totalClaimLimit
    ) {
      diffs.push(
        `scope_mismatch: enabled=${String(ocScope.enabled)} submitter=${getAddress(ocScope.submitter)} grantSigner=${getAddress(ocScope.grantSigner)} limit=${BigInt(ocScope.totalClaimLimit).toString()}`,
      );
    }
    if (ocScope.namespaceAuthorizationHash !== safeAuthority.authorizationHash) {
      diffs.push(
        `scope_namespace_hash_mismatch: onChain=${ocScope.namespaceAuthorizationHash} expected=${safeAuthority.authorizationHash}`,
      );
    }
    if (BigInt(ocScope.namespaceAuthorizationRevision) !== safeAuthority.revision) {
      diffs.push(
        `scope_namespace_revision_mismatch: onChain=${BigInt(ocScope.namespaceAuthorizationRevision).toString()} safeAuthorityRevision=${safeAuthority.revision.toString()}`,
      );
    }
    if (ocScope.authorizationHash !== expectedScopeAuthHash) {
      diffs.push(
        `scope_authorization_hash_mismatch: onChain=${ocScope.authorizationHash} expected=${expectedScopeAuthHash}`,
      );
    }
  }
  return diffs;
}

export interface OpenTldWithRecoveryOptions {
  sourceOptions: SharedV4SourceOptions | (() => Promise<SharedV4SourceOptions>);
  openConfig: Omit<TldOpenInputV5, "attestation" | "checkerSignatures">;
  expectedAuthorizationHash?: Hex;
  expectedHolderAddress?: string;
  journalPath?: string;
  dryRun?: boolean;
  collectOpenQuorum: () => Promise<CheckerQuorumResult>;
  submitTransaction: (action: PlannedRegistryAction) => Promise<Hex>;
  waitForConfirmation?: (txHash: Hex) => Promise<void>;
  completeLocalSetup?: (info: {
    tld: string;
    namespaceId: Hex;
    controller: Address;
    authorizationHash: Hex;
    holderAddress: string;
    txHash?: Hex;
  }) => Promise<void>;
}

/** Durable restart-safe 1-tx TLD opening orchestrator.
 * Golden rule: the journal holds ONLY what we intended from our own steps — NEVER what was
 * observed on chain. Conflicts are reported without writing the journal, and a finished opening
 * (`local_setup_complete`) never changes again.
 * - Requires `journalPath` whenever `dryRun === false` so intent is persisted BEFORE sending.
 * - Waits when latest and safe disagree or safe has not finalized our opening yet.
 * - Completes recovery when the safe block has our exact controller and intended binding;
 *   any settings differences on chain are reported without blocking local setup or mutating chain. */
export async function openTldWithRecoveryV5(
  options: OpenTldWithRecoveryOptions,
): Promise<OpenTldWithRecoveryResultV5> {
  const tld = options.openConfig.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_tld: ${options.openConfig.tld}`);
  }
  const namespaceId = sharedNamespaceIdFor(tld);
  const controller = requireNonzeroAddress(options.openConfig.controller, "invalid_controller");
  const dryRun = options.dryRun !== false;
  if (!dryRun && (!options.journalPath || options.journalPath.trim().length === 0)) {
    throw new Error("opening_journal_required: journalPath is required when dryRun is false");
  }

  let journal: TldOpeningJournalV5 | undefined = options.journalPath
    ? (readOpeningJournalV5(options.journalPath) ?? undefined)
    : undefined;
  const saveJournal = (next: TldOpeningJournalV5) => {
    journal = next;
    if (options.journalPath) writeJournalAtomic(options.journalPath, next);
  };

  const getSourceOptions = async (): Promise<SharedV4SourceOptions> =>
    typeof options.sourceOptions === "function" ? options.sourceOptions() : options.sourceOptions;

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(await getSourceOptions());
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "waiting_fresh_source",
        tld,
        namespaceId,
        ...(journal ? { journal } : {}),
        reasons: ["stale_state"],
      };
    }
    throw error;
  }

  const registry = v.source.registry;
  const rawCallerHolder = options.expectedHolderAddress?.trim();
  const normalizedCallerHolder =
    rawCallerHolder && rawCallerHolder.length > 0 ? validateHnsHolderBech32(rawCallerHolder) : undefined;
  const rawJournalHolder = journal?.expectedHolderAddress?.trim();
  const normalizedJournalHolder =
    rawJournalHolder && rawJournalHolder.length > 0 ? rawJournalHolder.toLowerCase() : undefined;
  if (journal) {
    if (
      journal.tld !== tld ||
      journal.namespaceId !== namespaceId ||
      journal.chainId !== v.source.chainId ||
      getAddress(journal.registry) !== getAddress(registry)
    ) {
      await v.finish();
      throw new Error(`opening_journal_mismatch: journal belongs to ${journal.tld} on chain ${journal.chainId}`);
    }
    // Never trust a legacy/corrupted conflict journal entry as opening intent.
    if (journal.status === "conflict") {
      await v.finish();
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "conflict",
        tld,
        namespaceId,
        ...(journal.txHash ? { txHash: journal.txHash } : {}),
        journal,
        reasons: [journal.conflictReason ?? "opening_journal_marked_conflict"],
      };
    }
    // Any caller-supplied expectation MUST agree with the recorded opening intent.
    if (getAddress(journal.controller) !== controller) {
      await v.finish();
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "conflict",
        tld,
        namespaceId,
        ...(journal.txHash ? { txHash: journal.txHash } : {}),
        journal,
        reasons: [
          `opening_intent_mismatch: requested controller=${controller} differs from journal controller=${journal.controller}`,
        ],
      };
    }
    if (
      options.expectedAuthorizationHash !== undefined &&
      options.expectedAuthorizationHash !== journal.authorizationHash
    ) {
      await v.finish();
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "conflict",
        tld,
        namespaceId,
        ...(journal.txHash ? { txHash: journal.txHash } : {}),
        journal,
        reasons: [
          `opening_intent_mismatch: expectedAuthorizationHash=${options.expectedAuthorizationHash} differs from journal authorizationHash=${journal.authorizationHash}`,
        ],
      };
    }
    if (
      normalizedCallerHolder !== undefined &&
      normalizedJournalHolder !== undefined &&
      normalizedCallerHolder !== normalizedJournalHolder
    ) {
      await v.finish();
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "conflict",
        tld,
        namespaceId,
        ...(journal.txHash ? { txHash: journal.txHash } : {}),
        journal,
        reasons: [
          `opening_intent_mismatch: expectedHolderAddress=${normalizedCallerHolder} differs from journal expectedHolderAddress=${normalizedJournalHolder}`,
        ],
      };
    }
    // A finished opening stays finished — never overwrite or turn later owner setting changes into conflict.
    if (journal.status === "local_setup_complete") {
      await v.finish();
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "already_complete",
        tld,
        namespaceId,
        ...(journal.txHash ? { txHash: journal.txHash } : {}),
        journal,
        settingsDifferences: [],
        reasons: [],
      };
    }
  }

  const readAuthorityAt = async (latest: boolean): Promise<AuthorityStateV4 | null> => {
    try {
      const rawAuth = latest
        ? ((await v.reader.client.readContract({
            address: registry,
            abi: v.abi,
            functionName: "authority",
            args: [namespaceId],
            blockTag: "latest",
          } as never)) as AuthorityStateV4)
        : ((await v.reader.read(registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4);
      return rawAuth.tld && rawAuth.tld.length > 0 ? rawAuth : null;
    } catch (error) {
      if (isNamespaceUnknownRevert(error)) return null;
      throw error;
    }
  };

  const [safeAuthority, latestAuthority] = await Promise.all([readAuthorityAt(false), readAuthorityAt(true)]);
  const intendedAuthHash = journal?.authorizationHash ?? options.expectedAuthorizationHash;
  const intendedHolder = normalizedJournalHolder ?? normalizedCallerHolder;

  // 1. Reconcile if the namespace already exists on chain (at latest or safe).
  //    NEVER store observed chain hashes or conflicts into the journal!
  if (safeAuthority !== null || latestAuthority !== null) {
    // Wait on safe/latest disagreement or while safe has not yet finalized our intended opening.
    if (
      safeAuthority === null ||
      latestAuthority === null ||
      getAddress(safeAuthority.controller) !== getAddress(latestAuthority.controller) ||
      safeAuthority.authorizationHash !== latestAuthority.authorizationHash
    ) {
      await v.finish();
      const observed = latestAuthority ?? safeAuthority!;
      const controllerMatches = getAddress(observed.controller) === controller;
      const authHashKnownAndMatches =
        intendedAuthHash !== undefined && observed.authorizationHash === intendedAuthHash;
      if (!controllerMatches || !authHashKnownAndMatches) {
        const conflictReason =
          intendedAuthHash === undefined
            ? `existing namespace .${tld} has authHash=${observed.authorizationHash} but no intended authorizationHash was recorded in journal or options`
            : `existing namespace controller=${observed.controller} authHash=${observed.authorizationHash} conflicts with intended controller=${controller} authHash=${intendedAuthHash}`;
        return {
          schema: "pirate.v5-tld-open-recovery/1",
          status: "conflict",
          tld,
          namespaceId,
          ...(journal?.txHash ? { txHash: journal.txHash } : {}),
          ...(journal ? { journal } : {}),
          reasons: [conflictReason],
        };
      }
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "waiting_finality",
        tld,
        namespaceId,
        ...(journal?.txHash ? { txHash: journal.txHash } : {}),
        ...(journal ? { journal } : {}),
        reasons: ["waiting_safe_finality_or_safe_latest_agreement"],
      };
    }

    // Both safe and latest agree on (controller, authorizationHash). Require matching controller AND intended binding!
    const controllerMatches = getAddress(safeAuthority.controller) === controller;
    const authHashKnownAndMatches =
      intendedAuthHash !== undefined && safeAuthority.authorizationHash === intendedAuthHash;
    if (!controllerMatches || !authHashKnownAndMatches) {
      await v.finish();
      const conflictReason =
        intendedAuthHash === undefined
          ? `existing safe namespace .${tld} has authHash=${safeAuthority.authorizationHash} but no intended authorizationHash was recorded in journal or options`
          : `existing safe namespace controller=${safeAuthority.controller} authHash=${safeAuthority.authorizationHash} conflicts with intended controller=${controller} authHash=${intendedAuthHash}`;
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "conflict",
        tld,
        namespaceId,
        ...(journal?.txHash ? { txHash: journal.txHash } : {}),
        ...(journal ? { journal } : {}),
        reasons: [conflictReason],
      };
    }

    // Our intended binding IS on the safe block: compare settings and report any differences,
    // without blocking local setup (the owner may have adjusted settings in the meantime).
    const settingsDifferences = await compareSafeOnChainOpenSettings(v, namespaceId, options.openConfig, safeAuthority);
    await v.finish();

    const confirmedJournal: TldOpeningJournalV5 = {
      schema: "pirate.v5-tld-opening-journal/1",
      tld,
      namespaceId,
      chainId: v.source.chainId,
      registry,
      controller,
      authorizationHash: intendedAuthHash,
      ...(intendedHolder ? { expectedHolderAddress: intendedHolder } : {}),
      ...(journal?.txHash ? { txHash: journal.txHash } : {}),
      ...(journal?.submittedAtIso ? { submittedAtIso: journal.submittedAtIso } : {}),
      confirmedBlockNumber: v.reader.block.number.toString(),
      status: "confirmed_on_chain",
    };
    if (!intendedHolder) {
      if (!dryRun) {
        saveJournal(confirmedJournal);
      }
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: dryRun ? "dry_run" : "blocked",
        tld,
        namespaceId,
        ...(confirmedJournal.txHash ? { txHash: confirmedJournal.txHash } : {}),
        journal: confirmedJournal,
        settingsDifferences,
        reasons: [
          "missing_holder_address: opening is confirmed on the safe block, but no expectedHolderAddress was recorded in the journal or supplied; local setup was left open — re-run with expectedHolderAddress to finish local setup",
        ],
      };
    }
    if (!dryRun) {
      saveJournal(confirmedJournal);
      if (options.completeLocalSetup) {
        await options.completeLocalSetup({
          tld,
          namespaceId,
          controller,
          authorizationHash: intendedAuthHash,
          holderAddress: intendedHolder,
          txHash: confirmedJournal.txHash,
        });
      }
      const doneJournal: TldOpeningJournalV5 = {
        ...confirmedJournal,
        status: "local_setup_complete",
        localSetupCompletedAtIso: new Date().toISOString(),
      };
      saveJournal(doneJournal);
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "completed_after_recovery",
        tld,
        namespaceId,
        ...(doneJournal.txHash ? { txHash: doneJournal.txHash } : {}),
        journal: doneJournal,
        settingsDifferences,
        reasons: [],
      };
    }
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status: "dry_run",
      tld,
      namespaceId,
      ...(confirmedJournal.txHash ? { txHash: confirmedJournal.txHash } : {}),
      journal: confirmedJournal,
      settingsDifferences,
      reasons: [],
    };
  }

  // 2. Namespace is not on chain yet: reconcile any previously broadcast txHash BEFORE collecting/re-submitting.
  if (journal?.txHash) {
    type RawTxReceipt = { status?: string; blockNumber?: Hex } | null;
    let rawReceipt: RawTxReceipt | "unknown" = "unknown";
    let rawTx: unknown = "unknown";
    try {
      rawReceipt = (await v.reader.client.request({
        method: "eth_getTransactionReceipt",
        params: [journal.txHash],
      } as never)) as RawTxReceipt;
      if (rawReceipt === null) {
        rawTx = await v.reader.client.request({
          method: "eth_getTransactionByHash",
          params: [journal.txHash],
        } as never);
      }
    } catch {
      rawReceipt = "unknown";
    }
    await v.finish();
    if (rawReceipt === "unknown" || (rawReceipt === null && rawTx !== null)) {
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "pending_transaction",
        tld,
        namespaceId,
        txHash: journal.txHash,
        journal,
        reasons: ["prior_open_transaction_pending_or_uncertain"],
      };
    }
    const receiptObj = rawReceipt as { status?: string } | null;
    if (receiptObj !== null && receiptObj.status === "0x1") {
      return {
        schema: "pirate.v5-tld-open-recovery/1",
        status: "waiting_finality",
        tld,
        namespaceId,
        txHash: journal.txHash,
        journal,
        reasons: [],
      };
    }
    // Otherwise prior tx explicitly reverted (status === "0x0") or was dropped (both receipt and tx are null):
    // fall through and collect a fresh checker quorum for the SAME intended binding.
  } else {
    await v.finish();
  }

  // 3. Collect fresh checker quorum for Open and verify it matches any saved/supplied intended binding!
  const quorum = await options.collectOpenQuorum();
  if (quorum.status !== "quorum_met") {
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status: "no_quorum",
      tld,
      namespaceId,
      ...(journal ? { journal } : {}),
      quorum,
      reasons: quorum.refusals.map((r) => `${r.code}: ${r.message}`),
    };
  }

  const rawQuorumHolder = quorum.holderAddress?.trim();
  let quorumHolder: string | undefined;
  if (rawQuorumHolder && rawQuorumHolder.length > 0) {
    try {
      quorumHolder = validateHnsHolderBech32(rawQuorumHolder);
    } catch {
      quorumHolder = undefined;
    }
  }
  if (!quorumHolder) {
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status: "blocked",
      tld,
      namespaceId,
      ...(journal ? { journal } : {}),
      quorum,
      reasons: ["missing_checker_holder: open quorum did not provide a valid Handshake holder address"],
    };
  }
  if (
    getAddress(quorum.attestation.controller) !== controller ||
    (intendedAuthHash !== undefined && quorum.attestation.authorizationHash !== intendedAuthHash) ||
    (intendedHolder !== undefined && quorumHolder !== intendedHolder)
  ) {
    const conflictReason = `fresh checker quorum (controller=${quorum.attestation.controller}, authHash=${quorum.attestation.authorizationHash}, holder=${quorumHolder}) disagrees with intended opening (controller=${controller}, authHash=${intendedAuthHash ?? "unset"}, holder=${intendedHolder ?? "unset"})`;
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status: "conflict",
      tld,
      namespaceId,
      ...(journal ? { journal } : {}),
      quorum,
      reasons: [conflictReason],
    };
  }

  const plan = await planTldOpenV5(await getSourceOptions(), {
    ...options.openConfig,
    attestation: quorum.attestation,
    checkerSignatures: quorum.signatures,
  });
  if (plan.status !== "ready" || plan.actions.length !== 1) {
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status:
        plan.status === "conflict"
          ? "conflict"
          : plan.status === "waiting_fresh_source"
            ? "waiting_fresh_source"
            : plan.status === "pending_finality"
              ? "waiting_finality"
              : "blocked",
      tld,
      namespaceId,
      ...(journal ? { journal } : {}),
      plan,
      quorum,
      reasons: plan.reasons,
    };
  }

  const resolvedHolder = intendedHolder ?? quorumHolder;
  const intentJournal: TldOpeningJournalV5 = {
    schema: "pirate.v5-tld-opening-journal/1",
    tld,
    namespaceId,
    chainId: v.source.chainId,
    registry,
    controller,
    authorizationHash: quorum.attestation.authorizationHash,
    expectedHolderAddress: resolvedHolder,
    status: "intent_saved",
  };
  if (dryRun) {
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status: "dry_run",
      tld,
      namespaceId,
      journal: intentJournal,
      plan,
      quorum,
      reasons: [],
    };
  }

  // Persist opening intent BEFORE broadcasting.
  saveJournal(intentJournal);

  // Broadcast the single openNamespace transaction and persist txHash IMMEDIATELY before waiting.
  const openAction = plan.actions[0]!;
  const txHash = await options.submitTransaction(openAction);
  const submittedJournal: TldOpeningJournalV5 = {
    ...intentJournal,
    status: "submitted",
    txHash,
    submittedAtIso: new Date().toISOString(),
  };
  saveJournal(submittedJournal);

  if (options.waitForConfirmation) {
    await options.waitForConfirmation(txHash);
  }

  // Re-check safe+latest agreement with our exact controller and intended binding before running completeLocalSetup.
  const vAfter = await verifySharedSourceV4(await getSourceOptions());
  const readAfter = async (latest: boolean): Promise<AuthorityStateV4 | null> => {
    try {
      const raw = latest
        ? ((await vAfter.reader.client.readContract({
            address: vAfter.source.registry,
            abi: vAfter.abi,
            functionName: "authority",
            args: [namespaceId],
            blockTag: "latest",
          } as never)) as AuthorityStateV4)
        : ((await vAfter.reader.read(vAfter.source.registry, vAfter.abi, "authority", [namespaceId])) as AuthorityStateV4);
      return raw.tld && raw.tld.length > 0 ? raw : null;
    } catch (err) {
      if (isNamespaceUnknownRevert(err)) return null;
      throw err;
    }
  };
  const [safeAfter, latestAfter] = await Promise.all([readAfter(false), readAfter(true)]);

  if (
    !safeAfter ||
    !latestAfter ||
    getAddress(safeAfter.controller) !== getAddress(latestAfter.controller) ||
    safeAfter.authorizationHash !== latestAfter.authorizationHash
  ) {
    await vAfter.finish();
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status: "waiting_finality",
      tld,
      namespaceId,
      txHash,
      journal: submittedJournal,
      plan,
      quorum,
      reasons: ["waiting_safe_finality_or_safe_latest_agreement"],
    };
  }
  if (
    getAddress(safeAfter.controller) !== controller ||
    safeAfter.authorizationHash !== quorum.attestation.authorizationHash
  ) {
    await vAfter.finish();
    const conflictReason = `post-submit safe authority mismatch: controller=${safeAfter.controller} authHash=${safeAfter.authorizationHash}`;
    // Report conflict without overwriting our intended journal!
    return {
      schema: "pirate.v5-tld-open-recovery/1",
      status: "conflict",
      tld,
      namespaceId,
      txHash,
      journal: submittedJournal,
      plan,
      quorum,
      reasons: [conflictReason],
    };
  }

  const settingsDifferences = await compareSafeOnChainOpenSettings(vAfter, namespaceId, options.openConfig, safeAfter);
  await vAfter.finish();

  const confirmedJournal: TldOpeningJournalV5 = {
    ...submittedJournal,
    status: "confirmed_on_chain",
    confirmedBlockNumber: vAfter.reader.block.number.toString(),
  };
  saveJournal(confirmedJournal);

  if (options.completeLocalSetup) {
    await options.completeLocalSetup({
      tld,
      namespaceId,
      controller,
      authorizationHash: quorum.attestation.authorizationHash,
      holderAddress: resolvedHolder,
      txHash,
    });
  }
  const doneJournal: TldOpeningJournalV5 = {
    ...confirmedJournal,
    status: "local_setup_complete",
    localSetupCompletedAtIso: new Date().toISOString(),
  };
  saveJournal(doneJournal);
  return {
    schema: "pirate.v5-tld-open-recovery/1",
    status: "opened",
    tld,
    namespaceId,
    txHash,
    journal: doneJournal,
    plan,
    quorum,
    settingsDifferences,
    reasons: [],
  };
}

// --- V5 Live Holder Helper (tip-bracketed, fails closed on null UTXO) ---

export interface ObservedHnsHolder {
  /** Stable Handshake bech32 owner address (unchanged across REGISTER, UPDATE, RENEW; changes on transfer). */
  readonly holderAddress: string;
  /** Alias matching `holderAddress`. */
  readonly holderId: string;
  /** Latest confirmed UTXO outpoint (`txid:index`) for audit logging only — never compared for continuity. */
  readonly outpoint: string;
  readonly confirmations: number;
  readonly covenant: string;
}

/** Query hsd using tip-bracketed `observeNameBinding` to read the Handshake TLD owner's
 * live confirmed bech32 address. Never falls back to `getrawtransaction` when `gettxout` returns null. */
export async function observeHsdTldHolder(hsd: HsdRpcClient, tld: string): Promise<ObservedHnsHolder | null> {
  try {
    const obs = await hsd.observeNameBinding(tld);
    if (obs.nameState !== "CLOSED" || !obs.holderAddress || !obs.outpoint || obs.confirmations === null || !obs.covenant) {
      return null;
    }
    return {
      holderAddress: obs.holderAddress,
      holderId: obs.holderAddress,
      outpoint: obs.outpoint,
      confirmations: obs.confirmations,
      covenant: obs.covenant,
    };
  } catch {
    return null;
  }
}

// --- V5 Checker-Quorum Refresh, Pause, Rebind, and Operator-Only Gift Planners ---

export interface TldRefreshPlanV5 {
  readonly schema: "pirate.v5-tld-refresh-plan/1";
  readonly status: "refresh_ready" | "fresh" | "paused" | "no_quorum" | "blocked" | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly validUntilBefore?: string;
  readonly remainingSeconds?: string;
  readonly validUntilAfter?: string;
  readonly issuanceEnabled?: boolean;
  readonly reasons: string[];
  readonly actions: PlannedRegistryAction[];
}

/** Plan a permissionless V5 `refreshNamespace(att, checkerSigs)` using independent checker quorum.
 * Refreshes well before the 30-day authority window ends — including while `issuanceEnabled` is false.
 * Only a checker pause blocks refresh. */
export async function planTldRefreshV5(
  sourceOptions: SharedV4SourceOptions,
  input: {
    tld: string;
    renewBeforeExpirySeconds?: bigint;
    collectRefreshQuorum: () => Promise<CheckerQuorumResult>;
  },
): Promise<TldRefreshPlanV5> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) throw new Error(`invalid_tld: ${input.tld}`);
  const namespaceId = sharedNamespaceIdFor(tld);

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(sourceOptions);
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return { schema: "pirate.v5-tld-refresh-plan/1", status: "waiting_fresh_source", tld, namespaceId, reasons: ["stale_state"], actions: [] };
    }
    throw error;
  }

  let authority: AuthorityStateV4 | null = null;
  try {
    const rawAuth = (await v.reader.read(v.source.registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
    if (rawAuth.tld && rawAuth.tld.length > 0) authority = rawAuth;
  } catch (error) {
    if (!isNamespaceUnknownRevert(error)) throw error;
  }
  const now = v.checkTime();
  await v.finish();

  if (!authority || authority.tld !== tld || authority.bindingRevision === 0n) {
    return {
      schema: "pirate.v5-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["namespace_not_open"],
      actions: [],
    };
  }
  if (authority.paused) {
    return {
      schema: "pirate.v5-tld-refresh-plan/1",
      status: "paused",
      tld,
      namespaceId,
      issuanceEnabled: authority.issuanceEnabled,
      reasons: ["namespace_paused"],
      actions: [],
    };
  }

  const remaining = authority.validUntil > now ? authority.validUntil - now : 0n;
  const renewThreshold = input.renewBeforeExpirySeconds ?? DEFAULT_RENEW_BEFORE_EXPIRY_SECONDS;
  if (remaining > renewThreshold) {
    return {
      schema: "pirate.v5-tld-refresh-plan/1",
      status: "fresh",
      tld,
      namespaceId,
      validUntilBefore: authority.validUntil.toString(),
      remainingSeconds: remaining.toString(),
      issuanceEnabled: authority.issuanceEnabled,
      reasons: [],
      actions: [],
    };
  }

  const quorum = await input.collectRefreshQuorum();
  if (quorum.status !== "quorum_met") {
    return {
      schema: "pirate.v5-tld-refresh-plan/1",
      status: "no_quorum",
      tld,
      namespaceId,
      validUntilBefore: authority.validUntil.toString(),
      remainingSeconds: remaining.toString(),
      issuanceEnabled: authority.issuanceEnabled,
      reasons: quorum.refusals.map((r) => `${r.code}: ${r.message}`),
      actions: [],
    };
  }

  if (
    quorum.attestation.action !== AttestationActionV5.Refresh ||
    quorum.attestation.expectedRevision !== authority.bindingRevision ||
    quorum.attestation.authorizationHash !== authority.authorizationHash
  ) {
    return {
      schema: "pirate.v5-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["refresh_attestation_mismatch"],
      actions: [],
    };
  }

  const action = encodeAction(
    1,
    "refreshNamespace",
    "anyone",
    v.source.registry,
    [quorum.attestation, quorum.signatures],
    `refresh .${tld} until ${quorum.attestation.validUntil.toString()} (bindingRevision=${authority.bindingRevision.toString()}, issuanceEnabled=${String(authority.issuanceEnabled)})`,
  );

  return {
    schema: "pirate.v5-tld-refresh-plan/1",
    status: "refresh_ready",
    tld,
    namespaceId,
    validUntilBefore: authority.validUntil.toString(),
    remainingSeconds: remaining.toString(),
    validUntilAfter: quorum.attestation.validUntil.toString(),
    issuanceEnabled: authority.issuanceEnabled,
    reasons: [],
    actions: [action],
  };
}

export interface TldPausePlanV5 {
  readonly schema: "pirate.v5-tld-pause-plan/1";
  readonly status:
    | "pause_ready"
    | "already_paused"
    | "binding_intact"
    | "owner_warning"
    | "waiting"
    | "blocked"
    | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly lossReason?: HnsLossReasonV5;
  readonly ownerWarning?: {
    readonly code: "binding_record_missing_waiting_144_confirmations";
    readonly message: string;
    readonly confirmations?: number;
    readonly requiredConfirmations: number;
  };
  readonly reasons: string[];
  readonly actions: PlannedRegistryAction[];
}

/** Plan a permissionless V5 `pauseNamespace(att, checkerSigs)` after confirmed Handshake loss.
 * Skips already-paused namespaces, surfaces an owner warning instead of pausing when the
 * `names-v5=` TXT record is missing with < 144 confirmations, and never pauses on node outage. */
export async function planTldPauseV5(
  sourceOptions: SharedV4SourceOptions,
  input: {
    tld: string;
    collectPauseQuorum: () => Promise<CheckerQuorumResult>;
  },
): Promise<TldPausePlanV5> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) throw new Error(`invalid_tld: ${input.tld}`);
  const namespaceId = sharedNamespaceIdFor(tld);

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(sourceOptions);
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return { schema: "pirate.v5-tld-pause-plan/1", status: "waiting_fresh_source", tld, namespaceId, reasons: ["stale_state"], actions: [] };
    }
    throw error;
  }

  let authority: AuthorityStateV4 | null = null;
  try {
    const rawAuth = (await v.reader.read(v.source.registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
    if (rawAuth.tld && rawAuth.tld.length > 0) authority = rawAuth;
  } catch (error) {
    if (!isNamespaceUnknownRevert(error)) throw error;
  }
  await v.finish();

  if (!authority || authority.tld !== tld || authority.bindingRevision === 0n) {
    return {
      schema: "pirate.v5-tld-pause-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons: ["namespace_not_open"],
      actions: [],
    };
  }
  if (authority.paused) {
    return {
      schema: "pirate.v5-tld-pause-plan/1",
      status: "already_paused",
      tld,
      namespaceId,
      reasons: [],
      actions: [],
    };
  }

  const quorum = await input.collectPauseQuorum();
  if (quorum.status === "quorum_met") {
    if (
      quorum.attestation.action !== AttestationActionV5.Pause ||
      quorum.attestation.expectedRevision !== authority.bindingRevision ||
      quorum.attestation.authorizationHash !== authority.authorizationHash ||
      getAddress(quorum.attestation.controller) !== ZERO_ADDRESS ||
      quorum.attestation.validUntil !== 0n
    ) {
      return {
        schema: "pirate.v5-tld-pause-plan/1",
        status: "blocked",
        tld,
        namespaceId,
        reasons: ["pause_attestation_mismatch"],
        actions: [],
      };
    }
    const action = encodeAction(
      1,
      "pauseNamespace",
      "anyone",
      v.source.registry,
      [quorum.attestation, quorum.signatures],
      `pause .${tld} after confirmed Handshake loss (${quorum.lossReason ?? "confirmed_loss"}, bindingRevision=${authority.bindingRevision.toString()})`,
    );
    return {
      schema: "pirate.v5-tld-pause-plan/1",
      status: "pause_ready",
      tld,
      namespaceId,
      ...(quorum.lossReason ? { lossReason: quorum.lossReason } : {}),
      reasons: [],
      actions: [action],
    };
  }

  const missingWait = quorum.refusals.find((r) => r.code === "waiting_missing_record_confirmations");
  if (missingWait) {
    const confirmations =
      typeof missingWait.details?.confirmations === "number" ? missingWait.details.confirmations : undefined;
    return {
      schema: "pirate.v5-tld-pause-plan/1",
      status: "owner_warning",
      tld,
      namespaceId,
      ownerWarning: {
        code: "binding_record_missing_waiting_144_confirmations",
        message: `Handshake names-v5 TXT record is missing, unreadable, or changed on .${tld}; restore the active binding before 144 confirmations so checkers do not authorize a pause (on mainnet a pause transaction is prepared for operator broadcast, never sent automatically).`,
        ...(confirmations !== undefined ? { confirmations } : {}),
        requiredConfirmations: 144,
      },
      reasons: quorum.refusals.map((r) => `${r.code}: ${r.message}`),
      actions: [],
    };
  }

  const hasLossWait = quorum.refusals.some((r) => r.code === "waiting_pause_confirmations");
  const intactCount = quorum.refusals.filter((r) => r.code === "binding_intact").length;
  if (!hasLossWait && intactCount >= quorum.threshold && quorum.matchingCounts.length === 0) {
    return {
      schema: "pirate.v5-tld-pause-plan/1",
      status: "binding_intact",
      tld,
      namespaceId,
      reasons: [],
      actions: [],
    };
  }

  return {
    schema: "pirate.v5-tld-pause-plan/1",
    status: "waiting",
    tld,
    namespaceId,
    reasons: quorum.refusals.map((r) => `${r.code}: ${r.message}`),
    actions: [],
  };
}

export interface TldRebindPlanV5 {
  readonly schema: "pirate.v5-tld-rebind-plan/1";
  readonly status: "rebind_ready" | "no_quorum" | "blocked" | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly controller: Address;
  readonly reasons: string[];
  readonly actions: PlannedRegistryAction[];
}

/** Plan an explicit V5 `rebindNamespace` (12+ confirmations) for recovery from pause or controller handover. */
export async function planTldRebindV5(
  sourceOptions: SharedV4SourceOptions,
  input: {
    tld: string;
    controller: Address;
    newOperator: Address;
    newPayee: Address;
    resetAnnualRenewalPrice: bigint;
    collectRebindQuorum: () => Promise<CheckerQuorumResult>;
  },
): Promise<TldRebindPlanV5> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) throw new Error(`invalid_tld: ${input.tld}`);
  const namespaceId = sharedNamespaceIdFor(tld);
  const controller = requireNonzeroAddress(input.controller, "invalid_controller");
  const newOperator =
    getAddress(input.newOperator) === ZERO_ADDRESS
      ? ZERO_ADDRESS
      : requireNonzeroAddress(input.newOperator, "invalid_operator");
  const newPayee = requireNonzeroAddress(input.newPayee, "invalid_payee");
  if (input.resetAnnualRenewalPrice < 0n || input.resetAnnualRenewalPrice > (1n << 128n) - 1n) {
    throw new Error("invalid_annual_renewal_price");
  }

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(sourceOptions);
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return { schema: "pirate.v5-tld-rebind-plan/1", status: "waiting_fresh_source", tld, namespaceId, controller, reasons: ["stale_state"], actions: [] };
    }
    throw error;
  }

  let authority: AuthorityStateV4 | null = null;
  try {
    const rawAuth = (await v.reader.read(v.source.registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
    if (rawAuth.tld && rawAuth.tld.length > 0) authority = rawAuth;
  } catch (error) {
    if (!isNamespaceUnknownRevert(error)) throw error;
  }
  await v.finish();

  if (!authority || authority.tld !== tld || authority.bindingRevision === 0n) {
    return {
      schema: "pirate.v5-tld-rebind-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      controller,
      reasons: ["namespace_not_open"],
      actions: [],
    };
  }

  const quorum = await input.collectRebindQuorum();
  if (quorum.status !== "quorum_met") {
    return {
      schema: "pirate.v5-tld-rebind-plan/1",
      status: "no_quorum",
      tld,
      namespaceId,
      controller,
      reasons: quorum.refusals.map((r) => `${r.code}: ${r.message}`),
      actions: [],
    };
  }
  if (
    quorum.attestation.action !== AttestationActionV5.Rebind ||
    quorum.attestation.expectedRevision !== authority.bindingRevision ||
    getAddress(quorum.attestation.controller) !== controller
  ) {
    return {
      schema: "pirate.v5-tld-rebind-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      controller,
      reasons: ["rebind_attestation_mismatch"],
      actions: [],
    };
  }

  const action = encodeAction(
    1,
    "rebindNamespace",
    "controller",
    v.source.registry,
    [quorum.attestation, quorum.signatures, newOperator, newPayee, input.resetAnnualRenewalPrice],
    `rebind .${tld} to controller=${controller} (bindingRevision=${authority.bindingRevision.toString()})`,
  );
  return {
    schema: "pirate.v5-tld-rebind-plan/1",
    status: "rebind_ready",
    tld,
    namespaceId,
    controller,
    reasons: [],
    actions: [action],
  };
}

export interface OperatorGiftPlanV5 {
  readonly schema: "pirate.v5-operator-gift-plan/1";
  readonly status: "gift_ready" | "blocked" | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly label: string;
  readonly recipient: Address;
  readonly operator?: Address;
  readonly reasons: string[];
  readonly actions: PlannedRegistryAction[];
}

/** Operator-only planner for `SharedNameRegistryV5.gift(namespaceId, label, recipient)`.
 * Never exposed on member routes; validates namespace authority, active operator, and label availability. */
export async function planOperatorGiftV5(
  sourceOptions: SharedV4SourceOptions,
  input: { tld: string; label: string; recipient: Address },
): Promise<OperatorGiftPlanV5> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) throw new Error(`invalid_tld: ${input.tld}`);
  const label = input.label.trim().toLowerCase();
  if (!isCanonicalSharedLabel(label, 1)) throw new Error(`invalid_label: ${input.label}`);
  const recipient = requireNonzeroAddress(input.recipient, "invalid_recipient");
  const namespaceId = sharedNamespaceIdFor(tld);

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(sourceOptions);
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "stale_state") {
      return { schema: "pirate.v5-operator-gift-plan/1", status: "waiting_fresh_source", tld, namespaceId, label, recipient, reasons: ["stale_state"], actions: [] };
    }
    throw error;
  }

  let authority: AuthorityStateV4 | null = null;
  try {
    const rawAuth = (await v.reader.read(v.source.registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
    if (rawAuth.tld && rawAuth.tld.length > 0) authority = rawAuth;
  } catch (error) {
    if (!isNamespaceUnknownRevert(error)) throw error;
  }
  if (!authority || authority.tld !== tld || authority.bindingRevision === 0n) {
    await v.finish();
    return { schema: "pirate.v5-operator-gift-plan/1", status: "blocked", tld, namespaceId, label, recipient, reasons: ["namespace_not_open"], actions: [] };
  }

  const [saleConfig, currentToken, reservedFor] = await Promise.all([
    v.reader.read(v.source.registry, v.abi, "saleConfig", [namespaceId]) as Promise<{ operator: Address }>,
    v.reader.read(v.source.registry, v.abi, "currentToken", [namespaceId, label]) as Promise<readonly [bigint, bigint, number]>,
    v.reader.read(v.source.registry, v.abi, "reservedFor", [namespaceId, label]) as Promise<Address>,
  ]);
  const now = v.checkTime();
  await v.finish();

  const reasons: string[] = [];
  if (authority.paused) reasons.push("namespace_paused");
  if (!authority.issuanceEnabled) reasons.push("namespace_issuance_disabled");
  if (authority.validUntil <= now) reasons.push("authority_expired");
  const operator = getAddress(saleConfig.operator);
  if (operator === ZERO_ADDRESS) reasons.push("operator_not_set");
  const status = currentToken[2];
  if (status !== 0 && status !== 3) reasons.push("name_already_active_or_grace");
  if (getAddress(reservedFor) !== ZERO_ADDRESS && getAddress(reservedFor) !== recipient) {
    reasons.push(`reserved_for_other:${getAddress(reservedFor)}`);
  }

  if (reasons.length > 0) {
    return {
      schema: "pirate.v5-operator-gift-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      label,
      recipient,
      ...(operator !== ZERO_ADDRESS ? { operator } : {}),
      reasons,
      actions: [],
    };
  }

  const action = encodeAction(
    1,
    "gift",
    "operator",
    v.source.registry,
    [namespaceId, label, recipient],
    `operator gift ${label}.${tld} to ${recipient}`,
  );
  return {
    schema: "pirate.v5-operator-gift-plan/1",
    status: "gift_ready",
    tld,
    namespaceId,
    label,
    recipient,
    operator,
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

export interface PrepareNewTldZoneBindingInput {
  chainId: number;
  registry: Address;
  controller: Address;
  /** Optional cross-check against the live Handshake holder read from `hsd` (if supplied, MUST equal the live holder). */
  holder?: string;
  /** Optional 16-byte hex nonce. If the live Handshake name already has a `valid` or `other_target` `names-v5=` record
   * for the same holder and controller, its existing nonce is kept automatically; passing a different nonce refuses. */
  nonce?: string;
  expectedNetwork?: "main" | "regtest";
}

export interface PrepareNewTldZoneInput {
  /** Defaults to true (zero PowerDNS writes). Only explicit `dryRun: false` creates/signs the zone. */
  dryRun?: boolean;
  tld: string;
  pdns: PowerDnsClient;
  /** Live Handshake node client: REQUIRED whenever `binding` is set so the live holder is always read from the node,
   * any supplied `binding.holder` is verified against it, and any existing nonce for the same holder and controller
   * (including `other_target` records fixing a chain or registry typo) is preserved. */
  hsd?: HsdRpcClient;
  nameservers: readonly string[];
  glue: ReadonlyArray<{ name: string; type: "A" | "AAAA"; address: string }>;
  /** Optional extra static records (e.g. `club.<tld>` A/TLSA if this TLD also carries an entrance). */
  extraStaticRrsets?: readonly ZoneRrset[];
  reservedLabels?: readonly string[];
  defaultProfileHost?: StaticZonePolicy["defaultProfileHost"];
  nsec3Param?: string;
  /** Optional V5 Handshake binding inputs: prints the complete `names-v5=` TXT record alongside
   * NS/GLUE/DS and refuses if the combined Handshake resource exceeds 512 wire bytes. */
  binding?: PrepareNewTldZoneBindingInput;
}

export interface PrepareNewTldZoneResult {
  readonly schema: "pirate.v4-tld-prepare-zone/1";
  /** Distinguishes full V5 zone+binding preparation from DNS-only zone preparation without a `names-v5=` record. */
  readonly mode: "v5_full" | "dns_only";
  readonly dryRun: boolean;
  readonly tld: string;
  readonly zone: string;
  readonly action: "planned" | "created" | "patched" | "unchanged";
  readonly zonePolicy: StaticZonePolicy;
  readonly plannedRrsets: ZoneRrset[];
  readonly dsRecords: DsRecord[];
  /** Complete Handshake resource records (NS, GLUE4/GLUE6, SHA-256 DS, and `names-v5=` TXT in `v5_full` mode).
   * Always `null` during dry-run because the DNSSEC DS record does not exist until `--execute`. */
  readonly hnsRecords: HnsUpdateRecord[] | null;
  readonly observedHolderAddress?: string;
  readonly bindingRecord?: string;
  readonly bindingNonce?: Hex;
  readonly reusedExistingNonce?: boolean;
  readonly authorizationHash?: Hex;
  readonly estimatedHnsResourceBytes?: number;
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

  let observedHolderAddress: string | undefined;
  let bindingRecord: string | undefined;
  let bindingNonce: Hex | undefined;
  let reusedExistingNonce = false;
  let authorizationHash: Hex | undefined;
  if (input.binding) {
    if (!input.hsd) {
      throw new Error(
        "hsd_required: prepareNewTldZone with binding requires a live hsd client to read the current holder and preserve any existing nonce",
      );
    }
    const targetRegistry = requireNonzeroAddress(input.binding.registry, "invalid_registry");
    const targetController = requireNonzeroAddress(input.binding.controller, "invalid_controller");
    let existingValidNonce: Hex | undefined;

    const obs = await input.hsd.observeNameBinding(tld);
    if (obs.nameState !== "CLOSED" || !obs.holderAddress) {
      throw new Error(
        `holder_unavailable: unable to observe live Handshake holder for .${tld} (state=${obs.nameState})`,
      );
    }
    const network: "main" | "regtest" = input.binding.expectedNetwork ?? obs.network;
    if (input.binding.expectedNetwork && input.binding.expectedNetwork !== obs.network) {
      throw new Error(
        `network_mismatch: binding.expectedNetwork=${input.binding.expectedNetwork} differs from hsd network=${obs.network}`,
      );
    }
    const effectiveHolder = validateHnsHolderBech32(obs.holderAddress, network);
    observedHolderAddress = effectiveHolder;
    if (input.binding.holder !== undefined && input.binding.holder.trim().length > 0) {
      const suppliedHolder = validateHnsHolderBech32(input.binding.holder, network);
      if (suppliedHolder !== effectiveHolder) {
        throw new Error(
          `holder_mismatch: supplied binding.holder (${suppliedHolder}) differs from live Handshake holder (${effectiveHolder})`,
        );
      }
    }
    // Keep an existing `names-v5=` nonce if the name already carries a `valid` or `other_target` record
    // for the same holder and controller (chainId and registry are outside the binding hash, so correcting
    // a target typo restores the original binding without triggering a 144-block warning/pause).
    const parsedExisting = parseHnsBindingRecordsV5(obs.txtRecords, network, {
      chainId: input.binding.chainId,
      registry: targetRegistry,
    });
    if (
      (parsedExisting.status === "valid" || parsedExisting.status === "other_target") &&
      parsedExisting.record.holder === effectiveHolder &&
      getAddress(parsedExisting.record.controller) === targetController
    ) {
      existingValidNonce = parsedExisting.record.nonce;
    }

    if (existingValidNonce) {
      if (input.binding.nonce !== undefined) {
        const suppliedNonce = normalizeHnsNonce16(input.binding.nonce);
        if (suppliedNonce !== existingValidNonce) {
          throw new Error(
            `binding_nonce_conflict: .${tld} already carries a valid names-v5 record for holder=${effectiveHolder} and controller=${targetController} with nonce=${existingValidNonce}; omit nonce or keep the existing nonce to avoid triggering a 144-block warning and pause`,
          );
        }
      }
      bindingNonce = existingValidNonce;
      reusedExistingNonce = true;
    } else {
      const rawNonce = input.binding.nonce ?? randomBytes(16).toString("hex");
      bindingNonce = normalizeHnsNonce16(rawNonce);
    }

    bindingRecord = formatHnsBindingRecordV5({
      chainId: input.binding.chainId,
      registry: targetRegistry,
      controller: targetController,
      holder: effectiveHolder,
      nonce: bindingNonce,
      expectedNetwork: network,
    });
    authorizationHash = computeHnsAuthorizationHashV5({
      network,
      tld,
      holder: effectiveHolder,
      nonce: bindingNonce,
      controller: targetController,
    });
    baseHnsRecords.push({ type: "TXT", txt: [bindingRecord] });
  }
  const mode: "v5_full" | "dns_only" = input.binding ? "v5_full" : "dns_only";

  // Check combined Handshake resource wire size BEFORE mutating PowerDNS (using a 32-byte SHA-256 DS
  // placeholder on dry-run so oversized delegation+binding sets fail fast even on dry-run).
  const checkHnsResourceSize = (records: readonly HnsUpdateRecord[]): number => {
    const wireBytes = estimateHnsResourceWireBytes(records as readonly HnsResourceRecordForSize[]);
    if (wireBytes > HNS_MAX_RESOURCE_BYTES) {
      throw new Error(
        `hns_resource_too_large: combined Handshake resource for .${tld} is ${wireBytes} bytes, exceeding Handshake's ${HNS_MAX_RESOURCE_BYTES}-byte limit`,
      );
    }
    return wireBytes;
  };

  if (dryRun) {
    const dryRunEstimateRecords: HnsUpdateRecord[] = [
      ...baseHnsRecords,
      { type: "DS", keyTag: 65535, algorithm: 13, digestType: 2, digest: "0".repeat(64) },
    ];
    const estimatedHnsResourceBytes = checkHnsResourceSize(dryRunEstimateRecords);
    return {
      schema: "pirate.v4-tld-prepare-zone/1",
      mode,
      dryRun: true,
      tld,
      zone,
      action: "planned",
      zonePolicy,
      plannedRrsets: compiled.rrsets,
      dsRecords: [],
      hnsRecords: null,
      ...(observedHolderAddress ? { observedHolderAddress } : {}),
      ...(bindingRecord ? { bindingRecord, bindingNonce, reusedExistingNonce, authorizationHash } : {}),
      estimatedHnsResourceBytes,
      note:
        mode === "dns_only"
          ? "DNS-only dry run (no names-v5 binding record included): the DNSSEC zone has not been created yet, so the DS record is missing. Re-run with --execute to create/sign the zone."
          : "Dry run only: the DNSSEC zone has not been created yet, so the DS record is missing. Re-run with --execute to create/sign the zone and print the complete Handshake records including DS and names-v5 TXT.",
    };
  }

  // Pre-check estimated size before creating the zone so oversized resources refuse cleanly.
  checkHnsResourceSize([
    ...baseHnsRecords,
    { type: "DS", keyTag: 65535, algorithm: 13, digestType: 2, digest: "0".repeat(64) },
  ]);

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
  const estimatedHnsResourceBytes = checkHnsResourceSize(hnsRecords);

  return {
    schema: "pirate.v4-tld-prepare-zone/1",
    mode,
    dryRun: false,
    tld,
    zone,
    action: receipt.action,
    zonePolicy,
    plannedRrsets: compiled.rrsets,
    dsRecords: receipt.dsRecords,
    hnsRecords,
    ...(observedHolderAddress ? { observedHolderAddress } : {}),
    ...(bindingRecord ? { bindingRecord, bindingNonce, reusedExistingNonce, authorizationHash } : {}),
    estimatedHnsResourceBytes,
    ...(mode === "dns_only" ? { note: "DNS-only output: names-v5 binding TXT record was omitted (--dns-only)." } : {}),
  };
}
