// Idempotent SharedNameRegistryV4 TLD admission, 30-day attestation refresh
// (with Handshake holder + nameserver + DNSSEC continuity verification), and
// safe pre-cutover verification for moving a live TLD that carries `club.<tld>`.
import { createHash } from "node:crypto";
import { encodeFunctionData, getAddress, hashTypedData, keccak256, stringToHex, type Address, type Hex } from "viem";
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
export const MAX_AUTHORITY_LIFETIME_SECONDS = 30n * 86400n;
export const DEFAULT_ADMISSION_MIN_FREE_LENGTH = 8;
export const DEFAULT_RENEW_BEFORE_EXPIRY_SECONDS = 7n * 86400n;
const ZERO_DIGEST = `0x${"0".repeat(64)}` as Hex;

export type RegistryCallerRole = "admin" | "operator" | "refresher";

/** Open list of per-label special rules that override default length-tier pricing.
 * For now only `reserved` is active; any unknown rule kind fails closed as not available (`NOT_FOR_SALE`). */
export interface SpecialNameRule {
  readonly label: string;
  readonly kind: string;
}

export const DEFAULT_SPECIAL_RULES_BATCH_SIZE = 50;

export interface PlannedRegistryAction {
  readonly step: number;
  readonly functionName:
    | "registerNamespace"
    | "setAnnualRenewalPrice"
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

export interface TldAdmissionInput {
  tld: string;
  operator: Address;
  payee: Address;
  pirateFeeBps: number;
  /** Max lifetime per attestation/refresh (1..30 days). */
  maxAuthorityLifetimeSeconds: bigint;
  /** Lifetime for this initial attestation (1..maxAuthorityLifetimeSeconds). */
  attestationLifetimeSeconds: bigint;
  /** Annual renewal price locked into names when claimed (MUST be set before first claim). */
  annualRenewalPrice: bigint;
  /** Total namespace free-claim cap. */
  namespaceClaimLimit: bigint;
  /** Minimum free label length (default 8). */
  minFreeLabelLength?: number;
  /** Optional prices for lengths 1..(minFreeLabelLength-1). The final tier (length >= minFreeLabelLength)
   * is ALWAYS written as NOT_FOR_SALE so free claims stay open. */
  shorterTierPrices?: readonly bigint[];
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

export interface TldAdmissionPlan {
  readonly schema: "pirate.v4-tld-admission-plan/1";
  readonly status: "ready" | "already_converged" | "waiting_fresh_source";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly chainId?: number;
  readonly registry?: Address;
  readonly safeBlockNumber?: string;
  readonly safeBlockHash?: Hex;
  readonly reservedLabels: string[];
  readonly specialNameRules: Array<{
    label: string;
    kind: string;
    onChainEffect: "NOT_FOR_SALE";
  }>;
  readonly lengthPrices: string[];
  readonly annualRenewalPrice: string;
  readonly actions: PlannedRegistryAction[];
  readonly waitingReason?: "stale_state";
}

/** Build the 8-tier (or minFreeLabelLength-tier) length-price schedule with the final tier
 * strictly equal to NOT_FOR_SALE so free claims on longer labels are never accidentally closed. */
export function buildSafeLengthPrices(
  minFreeLabelLength = DEFAULT_ADMISSION_MIN_FREE_LENGTH,
  shorterTierPrices?: readonly bigint[],
): bigint[] {
  if (!Number.isInteger(minFreeLabelLength) || minFreeLabelLength < 1 || minFreeLabelLength > 63) {
    throw new Error(`invalid_min_free_label_length: ${String(minFreeLabelLength)}`);
  }
  const maxPaid = (1n << 128n) - 1n;
  const tiers: bigint[] = [];
  if (shorterTierPrices !== undefined) {
    if (shorterTierPrices.length !== minFreeLabelLength - 1) {
      throw new Error(
        `invalid_length_prices: expected exactly ${minFreeLabelLength - 1} shorter tiers before NOT_FOR_SALE, got ${shorterTierPrices.length}`,
      );
    }
    for (const p of shorterTierPrices) {
      if (p !== NOT_FOR_SALE && (p < 0n || p > maxPaid)) {
        throw new Error(`invalid_length_price_value: ${p.toString()}`);
      }
      tiers.push(p);
    }
  } else {
    for (let i = 0; i < minFreeLabelLength - 1; i++) {
      tiers.push(NOT_FOR_SALE);
    }
  }
  tiers.push(NOT_FOR_SALE);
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

/** Inspect on-chain SharedNameRegistryV4 state and compute the minimal idempotent
 * action list to admit a TLD, reserve its entrance label, lock its renewal price &
 * 8-tier price schedule, attest the namespace, and authorize the community scope. */
export async function planTldAdmission(
  sourceOptions: SharedV4SourceOptions,
  input: TldAdmissionInput,
): Promise<TldAdmissionPlan> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalSharedLabel(tld, 1)) {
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

  if (!Number.isInteger(input.pirateFeeBps) || input.pirateFeeBps < 0 || input.pirateFeeBps > 10_000) {
    throw new Error(`invalid_pirate_fee_bps: ${String(input.pirateFeeBps)}`);
  }
  if (input.maxAuthorityLifetimeSeconds <= 0n || input.maxAuthorityLifetimeSeconds > MAX_AUTHORITY_LIFETIME_SECONDS) {
    throw new Error("invalid_max_authority_lifetime: must be 1..2592000 seconds (max 30 days)");
  }
  if (input.attestationLifetimeSeconds <= 0n || input.attestationLifetimeSeconds > input.maxAuthorityLifetimeSeconds) {
    throw new Error("invalid_attestation_lifetime: must be 1..maxAuthorityLifetimeSeconds");
  }
  if (input.annualRenewalPrice < 0n || input.annualRenewalPrice > (1n << 128n) - 1n) {
    throw new Error("invalid_annual_renewal_price");
  }
  if (input.namespaceClaimLimit <= 0n || input.scope.totalClaimLimit <= 0n) {
    throw new Error("invalid_claim_limit: must be > 0");
  }
  const rulesPerBatch = input.rulesPerBatch ?? DEFAULT_SPECIAL_RULES_BATCH_SIZE;
  if (!Number.isSafeInteger(rulesPerBatch) || rulesPerBatch < 1 || rulesPerBatch > 200) {
    throw new Error(`invalid_rules_per_batch: ${String(rulesPerBatch)}`);
  }

  const minFreeLabelLength = input.minFreeLabelLength ?? DEFAULT_ADMISSION_MIN_FREE_LENGTH;
  const desiredLengthPrices = buildSafeLengthPrices(minFreeLabelLength, input.shorterTierPrices);

  // Merge entrance hostname + reservedLabels + open-list specialNameRules into one canonical per-label map.
  // Reserved names (nobody can take) and any unknown rule kinds fail closed via `setPremiumPrices(..., NOT_FOR_SALE)`.
  // No pricing or auction write paths exist yet.
  const rulesByLabel = new Map<string, { label: string; kind: string }>();
  const putRule = (label: string, kind: string) => {
    const existing = rulesByLabel.get(label);
    if (existing && existing.kind !== kind) {
      throw new Error(`conflicting_special_name_rule: ${label}`);
    }
    rulesByLabel.set(label, { label, kind });
  };

  if (input.entranceHostname) {
    const parsedEntrance = parseEntranceHostname(input.entranceHostname);
    if (parsedEntrance.tld === tld) {
      putRule(parsedEntrance.label, "reserved");
    }
  }
  for (const raw of input.reservedLabels ?? []) {
    const cleaned = raw.trim().toLowerCase();
    if (!isCanonicalSharedLabel(cleaned, 1)) {
      throw new Error(`invalid_reserved_label: ${raw}`);
    }
    putRule(cleaned, "reserved");
  }
  for (const rawRule of input.specialNameRules ?? []) {
    const cleaned = String(rawRule.label ?? "").trim().toLowerCase();
    if (!isCanonicalSharedLabel(cleaned, 1)) {
      throw new Error(`invalid_special_rule_label: ${String(rawRule.label)}`);
    }
    const kind = String(rawRule.kind ?? "").trim().toLowerCase();
    if (!kind) {
      throw new Error(`invalid_special_rule_kind: ${cleaned}`);
    }
    putRule(cleaned, kind);
  }
  const normalizedRules = Array.from(rulesByLabel.values()).sort((a, b) => a.label.localeCompare(b.label));
  const reservedLabels = normalizedRules.map((r) => r.label);
  const specialNameRulesSummary = normalizedRules.map((r) => ({
    label: r.label,
    kind: r.kind,
    onChainEffect: "NOT_FOR_SALE" as const,
  }));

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
        reservedLabels,
        specialNameRules: specialNameRulesSummary,
        lengthPrices: desiredLengthPrices.map((p) => p.toString()),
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
  let step = 0;

  let authority: AuthorityStateV4 | null = null;
  try {
    const rawAuth = (await v.reader.read(registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
    if (rawAuth.tld && rawAuth.tld.length > 0) authority = rawAuth;
  } catch {
    authority = null;
  }

  const isRegistered = authority !== null;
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
        `register namespace .${tld} with initial annualRenewalPrice=${input.annualRenewalPrice.toString()}`,
      ),
    );
  } else {
    const saleCfg = (await v.reader.read(registry, v.abi, "saleConfig", [namespaceId])) as {
      operator: Address;
      payee: Address;
      annualRenewalPrice: bigint;
      pirateFeeBps: number;
      salesEnabled: boolean;
    };
    if (saleCfg.annualRenewalPrice !== input.annualRenewalPrice) {
      actions.push(
        encodeAction(
          ++step,
          "setAnnualRenewalPrice",
          "operator",
          registry,
          [namespaceId, input.annualRenewalPrice],
          `lock annualRenewalPrice=${input.annualRenewalPrice.toString()} before claims`,
        ),
      );
    }
  }

  // Always check & write the full 8-tier length-price array ending in NOT_FOR_SALE.
  const currentLengthPrices = isRegistered
    ? ((await v.reader.read(registry, v.abi, "lengthPrices", [namespaceId])) as readonly bigint[])
    : [];
  const lengthPricesMatch =
    currentLengthPrices.length === desiredLengthPrices.length &&
    currentLengthPrices.every((p, idx) => p === desiredLengthPrices[idx]);
  if (!lengthPricesMatch) {
    actions.push(
      encodeAction(
        ++step,
        "setLengthPrices",
        "operator",
        registry,
        [namespaceId, desiredLengthPrices],
        `set ${desiredLengthPrices.length}-tier length prices ending with NOT_FOR_SALE so ${minFreeLabelLength}L+ free claims stay open`,
      ),
    );
  }

  // Apply reserved names (entrance label + reservedLabels + unknown special rule kinds) in batches
  // via `setPremiumPrices(..., NOT_FOR_SALE)` BEFORE opening the TLD!
  const pendingNotForSale: string[] = [];
  for (const rule of normalizedRules) {
    if (!isRegistered) {
      pendingNotForSale.push(rule.label);
    } else {
      const [isSet, currentPrice] = (await v.reader.read(registry, v.abi, "premiumPriceOf", [
        namespaceId,
        rule.label,
      ])) as readonly [boolean, bigint];
      if (!isSet || currentPrice !== NOT_FOR_SALE) {
        pendingNotForSale.push(rule.label);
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
        [namespaceId, batch, batch.map(() => NOT_FOR_SALE)],
        `close reserved/special labels [${batch.join(", ")}] with NOT_FOR_SALE before opening .${tld}`,
      ),
    );
  }

  // Configure free-claim policy.
  const currentPolicy = isRegistered
    ? ((await v.reader.read(registry, v.abi, "policy", [namespaceId])) as {
        totalClaimLimit: bigint;
        totalClaims: bigint;
        revision: bigint;
        minFreeLabelLength: number;
        configured: boolean;
      })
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

  // Attest (or refresh) namespace authority AFTER reservations, renewal price, and 8-tier prices are set.
  let expectedAuthRevision = authority?.revision ?? 0n;
  if (!authority || authority.revision === 0n || !authority.issuanceEnabled) {
    if (authority && authority.authorizationHash !== ZERO_DIGEST && authority.authorizationHash !== input.authorizationHash) {
      throw new Error("namespace_authorization_hash_mismatch: existing TLD uses a different authorizationHash; explicit rebind required");
    }
    const observedAt = authority && authority.observedAt > now ? authority.observedAt : now;
    const validUntil = observedAt + input.attestationLifetimeSeconds;
    actions.push(
      encodeAction(
        ++step,
        "attestNamespace",
        "admin",
        registry,
        [namespaceId, input.authorizationHash, input.evidenceHash, observedAt, validUntil, true, ZERO_DIGEST],
        `attest and open .${tld} for ${input.attestationLifetimeSeconds.toString()}s`,
      ),
    );
    expectedAuthRevision = (authority?.revision ?? 0n) + 1n;
  } else {
    if (authority.authorizationHash !== input.authorizationHash) {
      throw new Error("namespace_authorization_hash_mismatch: existing TLD uses a different authorizationHash; explicit rebind required");
    }
    if (authority.validUntil <= now) {
      const observedAt = now > authority.observedAt ? now : authority.observedAt + 1n;
      const validUntil = observedAt + input.attestationLifetimeSeconds;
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
          `refresh lapsed .${tld} attestation for ${input.attestationLifetimeSeconds.toString()}s`,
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
  return {
    schema: "pirate.v4-tld-admission-plan/1",
    status: actions.length === 0 ? "already_converged" : "ready",
    tld,
    namespaceId,
    chainId: v.source.chainId,
    registry,
    safeBlockNumber: v.reader.block.number.toString(),
    safeBlockHash: v.reader.block.hash,
    reservedLabels,
    specialNameRules: specialNameRulesSummary,
    lengthPrices: desiredLengthPrices.map((p) => p.toString()),
    annualRenewalPrice: input.annualRenewalPrice.toString(),
    actions,
  };
}

// --- 30-day Refresh with Holder & Nameserver Continuity Verification ---

export interface ObservedHnsHolder {
  /** Stable identifier of the Handshake TLD owner (e.g. `owner.hash:owner.index` or custody key/covenant identity). */
  holderId: string;
}

/** Query hsd `getnameinfo` to extract the current Handshake TLD owner UTXO/identity. */
export async function observeHsdTldHolder(hsd: HsdRpcClient, tld: string): Promise<ObservedHnsHolder | null> {
  const info = (await hsd.node("getnameinfo", [tld.trim().toLowerCase()])) as {
    info?: { state?: string; owner?: { hash?: string; index?: number } };
  } | null;
  const owner = info?.info?.owner;
  if (!owner || typeof owner.hash !== "string" || typeof owner.index !== "number") return null;
  return { holderId: `${owner.hash.toLowerCase()}:${owner.index}` };
}

export interface TldRefreshInput {
  tld: string;
  network: "main" | "regtest";
  expectedAuthorizationHash: Hex;
  /** Expected Handshake TLD holder identity (must still match observed holder before refreshing). */
  expectedHolderId: string;
  /** Observed Handshake TLD holder identity from hsd. */
  observedHolderId: string | null;
  /** Expected authoritative NS targets on the Handshake parent (normalized FQDNs). */
  expectedNsTargets: readonly string[];
  /** Expected IPv4/IPv6 glue addresses on the Handshake parent. */
  expectedGlueAddresses: readonly string[];
  /** Live parent chain observation from hsd. */
  parentObservation: ParentChainObservation;
  /** Live cryptographic DNSSEC health probe of the authoritative zone. */
  zoneHealth: AuthoritativeZoneHealth;
  /** Minimum remaining HNS renewal blocks required before refreshing (default 144 ~= 1 day). */
  minRemainingHnsBlocks?: number;
  /** Refresh when fewer than this many seconds remain on `authority.validUntil` (default 7 days). */
  renewBeforeExpirySeconds?: bigint;
  /** Requested new validity window in seconds (capped by `authority.maxAuthorityLifetime` <= 30 days). */
  refreshLifetimeSeconds?: bigint;
  /** Max allowed age for parent and zone observations (default 300s). */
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
  readonly reasons: string[];
  readonly actions: PlannedRegistryAction[];
}

/** Verify TLD holder continuity, authoritative nameserver continuity, and DNSSEC DS chain
 * before planning an idempotent 30-day `refreshNamespace` transaction. */
export async function planTldRefresh(
  sourceOptions: SharedV4SourceOptions,
  input: TldRefreshInput,
): Promise<TldRefreshPlan> {
  const tld = input.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalSharedLabel(tld, 1)) {
    throw new Error(`invalid_tld: ${input.tld}`);
  }
  const namespaceId = sharedNamespaceIdFor(tld);
  requireNonzeroBytes32(input.expectedAuthorizationHash, "invalid_authorization_hash");

  const reasons: string[] = [];
  const parent = input.parentObservation;

  // 1. Verify parent HNS node sync & closed root state.
  if (!parent.synced) reasons.push("hns_node_unsynced");
  if (!parent.rootExists || parent.nameState !== "CLOSED") reasons.push("hns_root_not_closed");
  if (parent.tld.toLowerCase() !== tld) reasons.push("hns_tld_mismatch");
  const minHnsBlocks = input.minRemainingHnsBlocks ?? 144;
  if (parent.remainingBlocks !== null && parent.remainingBlocks < minHnsBlocks) {
    reasons.push("hns_tld_near_expiry");
  }

  // 2. Verify same TLD holder!
  const expectedHolder = input.expectedHolderId.trim().toLowerCase();
  const observedHolder = input.observedHolderId?.trim().toLowerCase() ?? null;
  if (!expectedHolder) {
    reasons.push("expected_holder_missing");
  } else if (!observedHolder) {
    reasons.push("holder_unverified");
  } else if (observedHolder !== expectedHolder) {
    reasons.push("holder_changed");
  }

  // 3. Verify TLD still points at the exact same authoritative nameservers and glue!
  const expectedNs = Array.from(new Set(input.expectedNsTargets.map(normalizeFqdn))).sort();
  const observedNs = Array.from(new Set(parent.nsTargets.map(normalizeFqdn))).sort();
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

  // 4. Verify live authoritative DNSSEC health and parent DS match!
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

  if (reasons.length > 0) {
    return {
      schema: "pirate.v4-tld-refresh-plan/1",
      status: "blocked",
      tld,
      namespaceId,
      reasons,
      actions: [],
    };
  }

  // 5. Inspect SharedNameRegistryV4 authority at safe block.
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
  const effectiveLifetime = requestedLifetime <= maxLifetime ? requestedLifetime : maxLifetime;
  const observedAt = now > authority.observedAt ? now : authority.observedAt + 1n;
  const computedValidUntil = observedAt + effectiveLifetime;
  const validUntil = computedValidUntil >= authority.validUntil ? computedValidUntil : authority.validUntil;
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

  const evidenceHash = keccak256(
    stringToHex(
      JSON.stringify({
        schema: "pirate.v4-refresh-evidence/1",
        tld,
        holderId: observedHolder,
        nsTargets: observedNs,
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
    `refresh .${tld} attestation until ${validUntil.toString()} after verifying holder, NS, and DNSSEC`,
  );

  return {
    schema: "pirate.v4-tld-refresh-plan/1",
    status: "refresh_ready",
    tld,
    namespaceId,
    validUntilBefore: authority.validUntil.toString(),
    remainingSeconds: remaining.toString(),
    validUntilAfter: validUntil.toString(),
    reasons: [],
    actions: [action],
  };
}

// --- Change 5: Safe Live TLD Move (preserving club.<tld> and all existing records) ---

export interface PrepareLiveTldMoveInput {
  tld: string;
  /** Live community entrance hostname on this TLD (e.g. `club.testtld`). */
  entranceHostname: string;
  entranceIpv4: readonly string[];
  entranceIpv6?: readonly string[];
  /** Required DANE-EE TLSA records for `_443._tcp.<entranceHostname>` (e.g. `["3 1 1 <64-hex>"]`). */
  entranceTlsaRecords: readonly string[];
  entranceTtl?: number;
  /** Every existing record copied from the previous authoritative server (retained for rollback). */
  existingZoneRecords: readonly ZoneRrset[];
  /** Previous Handshake TLD resource records (retained verbatim so cutover can be undone). */
  oldHnsResource: HsdResource;
  /** Target PowerDNS client & static nameserver/glue policy for the new server. */
  pdns: PowerDnsClient;
  nameservers: readonly string[];
  glue: Array<{ name: string; type: "A" | "AAAA"; address: string; ttl?: number }>;
  /** Direct endpoints of the new authoritative server to query before asking the owner for Handshake UPDATE. */
  newServerEndpoints: Array<{ host: string; port: number; delegatedAddress?: string }>;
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

export interface LiveTldMoveResult {
  readonly schema: "pirate.v4-live-tld-move/1";
  readonly tld: string;
  readonly zone: string;
  readonly entranceHostname: string;
  readonly requiredReservedLabels: string[];
  readonly cutoverReady: boolean;
  readonly verifiedRecordCount: number;
  readonly mismatches: string[];
  readonly newZonePolicy: StaticZonePolicy;
  readonly newDsRecords: DsRecord[];
  /** Non-null ONLY when every copied record AND entrance A/AAAA/TLSA verified on the new server. */
  readonly hnsUpdateInstructions: {
    readonly tld: string;
    readonly records: Array<
      | { type: "NS"; ns: string }
      | { type: "GLUE4"; ns: string; address: string }
      | { type: "GLUE6"; ns: string; address: string }
      | { type: "DS"; keyTag: number; algorithm: number; digestType: number; digest: string }
    >;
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

/** Prepare a safe move of a live TLD carrying `club.<tld>` onto a new PowerDNS server:
 * 1. Copies every existing zone record PLUS the entrance's A/AAAA and TLSA.
 * 2. Reserves the entrance label in the new zone policy (and lists it for on-chain reservation before opening).
 * 3. Queries the new authoritative server directly until every answer matches with DNSSEC.
 * 4. Only then emits the Handshake UPDATE instructions while retaining the full rollback snapshot. */
export async function prepareLiveTldMove(input: PrepareLiveTldMoveInput): Promise<LiveTldMoveResult> {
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

  // Provision / update the new PowerDNS server without touching Handshake yet.
  const publishReceipt = await publishSignedZone(input.pdns, newZonePolicy, [], { deletionPolicy: "managed-only" });

  // Query every copied record AND entrance A/AAAA/TLSA directly on every new server endpoint!
  const checkableTypes = new Set<QueryDnsType>(["A", "AAAA", "CNAME", "TXT", "NS", "TLSA", "DS"]);
  const toVerify = extraStaticRrsets.filter((rr) => checkableTypes.has(rr.type as QueryDnsType));
  const mismatches: string[] = [];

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
    const expectedValues = expected.records.map((v) =>
      qType === "TXT" ? v : v.toLowerCase(),
    ).sort();
    let allEndpointsMatched = true;
    for (const ep of input.newServerEndpoints) {
      let res: DnsQueryResult;
      if (input.queryDns) {
        res = await input.queryDns({ host: ep.host, port: ep.port, name: expected.name, type: qType, rd: false, dnssecOk: true });
      } else {
        res = await queryDnsUdp({ host: ep.host, port: ep.port, name: expected.name, type: qType, rd: false, dnssecOk: true });
        if (res.tc) {
          res = await queryDnsTcp({ host: ep.host, port: ep.port, name: expected.name, type: qType, rd: false, dnssecOk: true });
        }
      }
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

  const cutoverReady = mismatches.length === 0 && verifiedRecordCount === toVerify.length;
  const rollbackBody = { tld, oldHnsResource: input.oldHnsResource, copiedZoneRecords };
  const rollbackSha256 = createHash("sha256").update(JSON.stringify(rollbackBody)).digest("hex");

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
        ],
      }
    : null;

  return {
    schema: "pirate.v4-live-tld-move/1",
    tld,
    zone,
    entranceHostname: parsedEntrance.hostname,
    requiredReservedLabels,
    cutoverReady,
    verifiedRecordCount,
    mismatches,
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
