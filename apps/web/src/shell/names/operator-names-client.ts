// Same-origin browser client and pure server-to-screen mappers for operator TLD management (Q2a + Q2b).
// Wire shapes match services/pirate-operator-names-read-api.ts,
// packages/community-names/operator-tld-read.ts, services/pirate-operator-claims-api.ts,
// services/pirate-operator-policy-api.ts, packages/community-names/operator-policy-read.ts,
// and packages/community-names/operator-policy-index.ts.
import { recheckSessionOn401 } from "../../live/session-recheck.ts";
import type { NamePercents, TldRecord } from "./manage-names.tsx";
import {
  priceRange,
  type LengthPrices,
  type NamePrice,
  type PremiumName,
  type TldState,
  type UsernameTld,
} from "./names-model.ts";

export type OperatorRecordType = "TXT" | "NS" | "GLUE4" | "GLUE6" | "DS";
export type OperatorRecordStatus = "ok" | "wrong" | "missing" | "unknown";
export type OperatorAuthorityStatus = "open" | "paused" | "expired" | "unopened" | "unknown";
export type OperatorSalesHeadAgreement = "agreed" | "heads_unsettled" | "unavailable";
export type OperatorClaimsPricingState = "paid" | "free_only" | "unknown";

export interface OperatorRecordCheck {
  readonly type: OperatorRecordType;
  readonly expected: string | null;
  readonly found: readonly string[] | null;
  readonly status: OperatorRecordStatus;
}

export interface OperatorTldSummary {
  readonly tld: string;
  readonly displayTld: string;
  readonly namespaceId: string;
  readonly claimsEnabled: boolean;
  readonly retired: boolean;
  readonly enrollmentEpoch?: number;
  readonly authorityStatus: OperatorAuthorityStatus;
  readonly authorityValidUntil: string | null;
  readonly issuanceEnabled: boolean | null;
  readonly salesEnabled: boolean | null;
  readonly indexUpToDate: boolean;
  readonly indexedBlockNumber: string | null;
  readonly backfilledBlock: string | null;
  readonly countsKnown: boolean;
  readonly activeCount: number | null;
  readonly graceCount: number | null;
  readonly recordsStatus: OperatorRecordStatus;
  readonly needsSwitch: boolean | null;
  readonly confirmations: number | null;
}

export interface OperatorTldsResponse {
  readonly tlds: readonly OperatorTldSummary[];
}

export interface OperatorTldRecordsResponse {
  readonly tld: string;
  readonly displayTld: string;
  readonly records: readonly OperatorRecordCheck[];
  readonly recordsStatus: OperatorRecordStatus;
  readonly needsSwitch: boolean | null;
  readonly confirmations: number | null;
}

export interface OperatorClaimsAuditEntry {
  readonly auditId: string;
  readonly actorId: string;
  readonly actorRole: "community_admin" | "tld_delegate";
  readonly timestampMs: number;
  readonly tld: string;
  readonly namespaceId: string;
  readonly enrollmentEpoch: number;
  readonly beforeClaimsEnabled: boolean;
  readonly afterClaimsEnabled: boolean;
  readonly observedSalesEnabled: boolean | null;
  readonly outcome: string;
}

export interface OperatorClaimsEnabledResponse {
  readonly tld: string;
  readonly namespaceId: string;
  readonly claimsEnabled: boolean;
  readonly salesEnabled: boolean | null;
  readonly salesHeadAgreement: OperatorSalesHeadAgreement;
  readonly pricingState: OperatorClaimsPricingState;
  readonly version: number;
  readonly enrollmentEpoch: number;
  readonly existingClaimsPreserved: true;
  readonly recentAudits: readonly OperatorClaimsAuditEntry[];
}

export interface OperatorSetClaimsEnabledRequest {
  readonly claimsEnabled: boolean;
  readonly reviewedVersion: number;
}

export interface OperatorSetClaimsEnabledResponse {
  readonly claimsEnabled: boolean;
  readonly changed: boolean;
  readonly version: number;
  readonly enrollmentEpoch: number;
  readonly salesEnabled: boolean | null;
  readonly existingClaimsPreserved: true;
  readonly auditId?: string;
}

export interface OperatorLengthPrice {
  readonly length: number;
  readonly repeats: boolean;
  readonly primaryPrice: string;
  readonly annualRenewalPrice: string;
}

export interface OperatorPolicyResponse {
  readonly tld: string;
  readonly displayTld: string;
  readonly retired: boolean;
  readonly enrollmentEpoch?: number;
  readonly operator?: string | null;
  readonly entranceLabel: string | null;
  readonly entranceProtectionDrift?: boolean | null;
  readonly safeBlockNumber: string | null;
  readonly safeBlockHash: string | null;
  readonly authorityStatus: OperatorAuthorityStatus;
  readonly paymentTokenDecimals: number | null;
  readonly salesEnabled: boolean | null;
  readonly royaltyBps: number | null;
  readonly minFreeLabelLength: number | null;
  readonly lengthPrices: readonly OperatorLengthPrice[] | null;
  readonly hasExtraTiers: boolean | null;
  readonly distinctLongRenewals: boolean | null;
}

export interface OperatorWriteReview {
  readonly operator: string;
  readonly enrollmentEpoch: number;
  readonly safeBlockNumber: string;
  readonly safeBlockHash: string;
}

export interface OperatorWritePricePair {
  readonly primary: string;
  readonly renewal: string;
}

export interface OperatorWritePremiumChange {
  readonly label: string;
  readonly price: OperatorWritePricePair | null;
}

export interface OperatorWriteReservationChange {
  readonly label: string;
  readonly claimant: string | null;
}

export interface OperatorWriteChanges {
  readonly tiers?: readonly OperatorWritePricePair[];
  readonly premiums?: readonly OperatorWritePremiumChange[];
  readonly reservations?: readonly OperatorWriteReservationChange[];
  readonly salesEnabled?: boolean;
  readonly royaltyBps?: number;
}

export interface OperatorWritePreviewRequest {
  readonly review: OperatorWriteReview;
  readonly changes: OperatorWriteChanges;
}

export interface OperatorWriteResumeRequest {
  readonly planId: string;
  readonly transactionHash?: string;
}

export interface OperatorWriteCall {
  readonly chainId: number;
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly data: string;
  readonly method?: string;
  readonly args?: readonly unknown[];
}

export interface OperatorWriteBlockedPrice {
  readonly primary: string;
  readonly renewal: string | null;
}

export type OperatorWriteResponse =
  | {
      readonly status: "ready";
      readonly planId: string;
      readonly expectedSigner: string;
      readonly ownerApprovalRequired: boolean;
      readonly paymentTokenDecimals?: number;
      readonly effects: readonly unknown[];
      readonly completed: number;
      readonly confirmed: readonly unknown[];
      readonly call: OperatorWriteCall;
      readonly drift?: boolean | null;
      readonly reason?: string;
      readonly checkedBlock?: { readonly number: string; readonly hash: string };
      readonly expiresAt?: string | number;
      readonly expiresInSeconds?: number;
    }
  | {
      readonly status: "blocked";
      readonly planId: string;
      readonly expectedSigner?: string;
      readonly ownerApprovalRequired: boolean;
      readonly reason?: string;
      readonly effects?: readonly unknown[];
      readonly completed: number;
      readonly confirmed?: readonly unknown[];
    }
  | {
      readonly status: "waiting";
      readonly planId?: string;
      readonly reason?: string;
      readonly error?: string;
      readonly httpStatus: 200 | 202 | 503;
    }
  | {
      readonly status: "complete";
      readonly planId: string;
      readonly completed: number;
      readonly effects?: readonly unknown[];
      readonly confirmed?: readonly unknown[];
      readonly drift?: boolean | null;
      readonly reason?: string;
      readonly httpStatus: 200 | 503;
    }
  | {
      readonly status: "noop";
      readonly planId: string;
      readonly completed: number;
      readonly effects?: readonly unknown[];
      readonly confirmed?: readonly unknown[];
    }
  | {
      readonly status: "conflict";
      readonly planId?: string;
      readonly error: string;
      readonly blockedPrice?: OperatorWriteBlockedPrice;
      readonly paymentTokenDecimals?: number;
    };

export interface OperatorOverrideItem {
  readonly label: string;
  readonly displayLabel: string;
  readonly visibleLength: number | null;
  readonly hasPremiumPrice: boolean;
  readonly primaryPrice: string | null;
  readonly annualRenewalPrice: string | null;
  readonly isBlocked: boolean;
  readonly reservedFor: string | null;
  readonly isCommunityEntrance: boolean;
}

export interface OperatorOverridesResponse {
  readonly tld: string;
  readonly displayTld: string;
  readonly retired: boolean;
  readonly enrollmentEpoch?: number;
  readonly entranceLabel: string | null;
  readonly safeBlockNumber: string | null;
  readonly safeBlockHash: string | null;
  readonly indexedBlockNumber: string | null;
  readonly overrideEpoch: string | null;
  readonly paymentTokenDecimals: number | null;
  readonly indexUpToDate: boolean;
  readonly snapshotReady: boolean;
  readonly countsKnown: boolean;
  readonly pricedCount: number | null;
  readonly reservedCount: number | null;
  readonly sellers: readonly string[] | null;
  readonly overrides: readonly OperatorOverrideItem[];
  readonly nextCursor: string | null;
}

export interface MappedOperatorPolicy {
  readonly prices: LengthPrices;
  readonly percents: NamePercents;
  readonly priceSummary: string;
}

export interface MappedHeldName {
  readonly label: string;
  readonly by: string;
}

export interface MappedOperatorOverrides {
  readonly displayTld: string;
  readonly own?: string;
  readonly premium: readonly PremiumName[] | null;
  readonly reserved: readonly string[];
  readonly held: readonly MappedHeldName[];
  readonly pricedCount: number | undefined;
  readonly reservedCount: number | undefined;
}

export class OperatorNamesError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message?: string) {
    super(message ?? code);
    this.name = "OperatorNamesError";
    this.code = code;
    this.status = status;
  }
}

export interface OperatorNamesClientOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly nowMs?: () => number;
  readonly csrfToken?: string | (() => string | null | undefined);
  readonly timeoutMs?: number;
  readonly onUnauthorized?: () => void | Promise<void>;
}

export interface OperatorNamesClient {
  readonly nowMs: () => number;
  listTlds(signal?: AbortSignal): Promise<OperatorTldsResponse>;
  getTld(tld: string, signal?: AbortSignal): Promise<OperatorTldSummary>;
  getRecords(tld: string, signal?: AbortSignal): Promise<OperatorTldRecordsResponse>;
  getClaimsEnabled(tld: string, signal?: AbortSignal): Promise<OperatorClaimsEnabledResponse>;
  setClaimsEnabled(
    tld: string,
    body: OperatorSetClaimsEnabledRequest,
    signal?: AbortSignal,
  ): Promise<OperatorSetClaimsEnabledResponse>;
  getPolicy(tld: string, signal?: AbortSignal): Promise<OperatorPolicyResponse>;
  getOverrides(
    tld: string,
    options?: { readonly limit?: number; readonly cursor?: string },
    signal?: AbortSignal,
  ): Promise<OperatorOverridesResponse>;
  getAllOverrides(tld: string, signal?: AbortSignal): Promise<OperatorOverridesResponse>;
  writePreview(
    tld: string,
    body: OperatorWritePreviewRequest,
    signal?: AbortSignal,
  ): Promise<OperatorWriteResponse>;
  writeResume(
    tld: string,
    body: OperatorWriteResumeRequest,
    signal?: AbortSignal,
  ): Promise<OperatorWriteResponse>;
}

export const DEFAULT_OPERATOR_TIMEOUT_MS = 10_000;
export const DEFAULT_MIN_CONFIRMATIONS = 6;
const OVERRIDES_PAGE_LIMIT = 100;
const MAX_OVERRIDES_RESTARTS = 3;
const MAX_OVERRIDES_PAGES = 500;
const MAX_TOKEN_DECIMALS = 18;

const RECORD_TYPES = new Set<string>(["TXT", "NS", "GLUE4", "GLUE6", "DS"]);
const RECORD_STATUSES = new Set<string>(["ok", "wrong", "missing", "unknown"]);
const AUTHORITY_STATUSES = new Set<string>(["open", "paused", "expired", "unopened", "unknown"]);
const HEAD_AGREEMENTS = new Set<string>(["agreed", "heads_unsettled", "unavailable"]);
const PRICING_STATES = new Set<string>(["paid", "free_only", "unknown"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isBooleanOrNull(value: unknown): value is boolean | null {
  return value === null || typeof value === "boolean";
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function parseRecordCheck(value: unknown): OperatorRecordCheck | null {
  if (!isRecord(value)) return null;
  if (typeof value.type !== "string" || !RECORD_TYPES.has(value.type)) return null;
  if (!isStringOrNull(value.expected)) return null;
  if (value.found !== null && (!Array.isArray(value.found) || value.found.some((item) => typeof item !== "string"))) {
    return null;
  }
  if (typeof value.status !== "string" || !RECORD_STATUSES.has(value.status)) return null;
  return {
    type: value.type as OperatorRecordType,
    expected: value.expected,
    found: value.found === null ? null : [...value.found],
    status: value.status as OperatorRecordStatus,
  };
}

function parseTldSummary(value: unknown): OperatorTldSummary | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.tld !== "string" ||
    typeof value.displayTld !== "string" ||
    typeof value.namespaceId !== "string" ||
    typeof value.claimsEnabled !== "boolean" ||
    typeof value.retired !== "boolean" ||
    typeof value.authorityStatus !== "string" ||
    !AUTHORITY_STATUSES.has(value.authorityStatus) ||
    !isStringOrNull(value.authorityValidUntil) ||
    !isBooleanOrNull(value.issuanceEnabled) ||
    !isBooleanOrNull(value.salesEnabled) ||
    typeof value.indexUpToDate !== "boolean" ||
    !isStringOrNull(value.indexedBlockNumber) ||
    !isStringOrNull(value.backfilledBlock) ||
    typeof value.countsKnown !== "boolean" ||
    !isNumberOrNull(value.activeCount) ||
    !isNumberOrNull(value.graceCount) ||
    typeof value.recordsStatus !== "string" ||
    !RECORD_STATUSES.has(value.recordsStatus) ||
    !isBooleanOrNull(value.needsSwitch) ||
    !isNumberOrNull(value.confirmations)
  ) {
    return null;
  }
  if (value.enrollmentEpoch !== undefined && typeof value.enrollmentEpoch !== "number") {
    return null;
  }
  return {
    tld: value.tld,
    displayTld: value.displayTld,
    namespaceId: value.namespaceId,
    claimsEnabled: value.claimsEnabled,
    retired: value.retired,
    ...(value.enrollmentEpoch !== undefined ? { enrollmentEpoch: value.enrollmentEpoch } : {}),
    authorityStatus: value.authorityStatus as OperatorAuthorityStatus,
    authorityValidUntil: value.authorityValidUntil,
    issuanceEnabled: value.issuanceEnabled,
    salesEnabled: value.salesEnabled,
    indexUpToDate: value.indexUpToDate,
    indexedBlockNumber: value.indexedBlockNumber,
    backfilledBlock: value.backfilledBlock,
    countsKnown: value.countsKnown,
    activeCount: value.activeCount,
    graceCount: value.graceCount,
    recordsStatus: value.recordsStatus as OperatorRecordStatus,
    needsSwitch: value.needsSwitch,
    confirmations: value.confirmations,
  };
}

function parseTldsResponse(value: unknown): OperatorTldsResponse | null {
  if (!isRecord(value) || !Array.isArray(value.tlds)) return null;
  const tlds: OperatorTldSummary[] = [];
  for (const item of value.tlds) {
    const parsed = parseTldSummary(item);
    if (!parsed) return null;
    tlds.push(parsed);
  }
  return { tlds };
}

function parseRecordsResponse(value: unknown): OperatorTldRecordsResponse | null {
  if (!isRecord(value) || !Array.isArray(value.records)) return null;
  if (
    typeof value.tld !== "string" ||
    typeof value.displayTld !== "string" ||
    typeof value.recordsStatus !== "string" ||
    !RECORD_STATUSES.has(value.recordsStatus) ||
    !isBooleanOrNull(value.needsSwitch) ||
    !isNumberOrNull(value.confirmations)
  ) {
    return null;
  }
  const records: OperatorRecordCheck[] = [];
  for (const item of value.records) {
    const parsed = parseRecordCheck(item);
    if (!parsed) return null;
    records.push(parsed);
  }
  return {
    tld: value.tld,
    displayTld: value.displayTld,
    records,
    recordsStatus: value.recordsStatus as OperatorRecordStatus,
    needsSwitch: value.needsSwitch,
    confirmations: value.confirmations,
  };
}

function parseClaimsEnabledResponse(value: unknown): OperatorClaimsEnabledResponse | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.tld !== "string" ||
    typeof value.namespaceId !== "string" ||
    typeof value.claimsEnabled !== "boolean" ||
    !isBooleanOrNull(value.salesEnabled) ||
    typeof value.salesHeadAgreement !== "string" ||
    !HEAD_AGREEMENTS.has(value.salesHeadAgreement) ||
    typeof value.pricingState !== "string" ||
    !PRICING_STATES.has(value.pricingState) ||
    typeof value.version !== "number" ||
    !Number.isSafeInteger(value.version) ||
    typeof value.enrollmentEpoch !== "number" ||
    !Number.isSafeInteger(value.enrollmentEpoch) ||
    value.existingClaimsPreserved !== true ||
    !Array.isArray(value.recentAudits)
  ) {
    return null;
  }
  return {
    tld: value.tld,
    namespaceId: value.namespaceId,
    claimsEnabled: value.claimsEnabled,
    salesEnabled: value.salesEnabled,
    salesHeadAgreement: value.salesHeadAgreement as OperatorSalesHeadAgreement,
    pricingState: value.pricingState as OperatorClaimsPricingState,
    version: value.version,
    enrollmentEpoch: value.enrollmentEpoch,
    existingClaimsPreserved: true,
    recentAudits: value.recentAudits as readonly OperatorClaimsAuditEntry[],
  };
}

function parseSetClaimsEnabledResponse(value: unknown): OperatorSetClaimsEnabledResponse | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.claimsEnabled !== "boolean" ||
    typeof value.changed !== "boolean" ||
    typeof value.version !== "number" ||
    !Number.isSafeInteger(value.version) ||
    typeof value.enrollmentEpoch !== "number" ||
    !Number.isSafeInteger(value.enrollmentEpoch) ||
    !isBooleanOrNull(value.salesEnabled) ||
    value.existingClaimsPreserved !== true
  ) {
    return null;
  }
  if (value.auditId !== undefined && typeof value.auditId !== "string") return null;
  return {
    claimsEnabled: value.claimsEnabled,
    changed: value.changed,
    version: value.version,
    enrollmentEpoch: value.enrollmentEpoch,
    salesEnabled: value.salesEnabled,
    existingClaimsPreserved: true,
    ...(value.auditId !== undefined ? { auditId: value.auditId } : {}),
  };
}

function parseLengthPrice(value: unknown): OperatorLengthPrice | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.length !== "number" ||
    !Number.isSafeInteger(value.length) ||
    value.length < 1 ||
    typeof value.repeats !== "boolean" ||
    typeof value.primaryPrice !== "string" ||
    typeof value.annualRenewalPrice !== "string"
  ) {
    return null;
  }
  return {
    length: value.length,
    repeats: value.repeats,
    primaryPrice: value.primaryPrice,
    annualRenewalPrice: value.annualRenewalPrice,
  };
}

function parsePolicyResponse(value: unknown): OperatorPolicyResponse | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.tld !== "string" ||
    typeof value.displayTld !== "string" ||
    typeof value.retired !== "boolean" ||
    !isStringOrNull(value.entranceLabel) ||
    !isStringOrNull(value.safeBlockNumber) ||
    !isStringOrNull(value.safeBlockHash) ||
    typeof value.authorityStatus !== "string" ||
    !AUTHORITY_STATUSES.has(value.authorityStatus) ||
    !isNumberOrNull(value.paymentTokenDecimals) ||
    !isBooleanOrNull(value.salesEnabled) ||
    !isNumberOrNull(value.royaltyBps) ||
    !isNumberOrNull(value.minFreeLabelLength) ||
    !isBooleanOrNull(value.hasExtraTiers) ||
    !isBooleanOrNull(value.distinctLongRenewals)
  ) {
    return null;
  }
  let lengthPrices: OperatorLengthPrice[] | null = null;
  if (value.lengthPrices !== null) {
    if (!Array.isArray(value.lengthPrices)) return null;
    lengthPrices = [];
    for (const item of value.lengthPrices) {
      const parsed = parseLengthPrice(item);
      if (!parsed) return null;
      lengthPrices.push(parsed);
    }
  }
  if (
    value.enrollmentEpoch !== undefined &&
    (typeof value.enrollmentEpoch !== "number" || !Number.isSafeInteger(value.enrollmentEpoch))
  ) {
    return null;
  }
  if (value.operator !== undefined && !isStringOrNull(value.operator)) {
    return null;
  }
  if (value.entranceProtectionDrift !== undefined && !isBooleanOrNull(value.entranceProtectionDrift)) {
    return null;
  }
  return {
    tld: value.tld,
    displayTld: value.displayTld,
    retired: value.retired,
    ...(value.enrollmentEpoch !== undefined ? { enrollmentEpoch: value.enrollmentEpoch } : {}),
    ...(value.operator !== undefined ? { operator: value.operator } : {}),
    entranceLabel: value.entranceLabel,
    ...(value.entranceProtectionDrift !== undefined
      ? { entranceProtectionDrift: value.entranceProtectionDrift }
      : {}),
    safeBlockNumber: value.safeBlockNumber,
    safeBlockHash: value.safeBlockHash,
    authorityStatus: value.authorityStatus as OperatorAuthorityStatus,
    paymentTokenDecimals: value.paymentTokenDecimals,
    salesEnabled: value.salesEnabled,
    royaltyBps: value.royaltyBps,
    minFreeLabelLength: value.minFreeLabelLength,
    lengthPrices,
    hasExtraTiers: value.hasExtraTiers,
    distinctLongRenewals: value.distinctLongRenewals,
  };
}

function parseWriteCall(value: unknown): OperatorWriteCall | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.chainId !== "number" ||
    !Number.isSafeInteger(value.chainId) ||
    value.chainId <= 0 ||
    typeof value.from !== "string" ||
    typeof value.to !== "string" ||
    typeof value.value !== "string" ||
    typeof value.data !== "string"
  ) {
    return null;
  }
  return {
    chainId: value.chainId,
    from: value.from,
    to: value.to,
    value: value.value,
    data: value.data,
    ...(typeof value.method === "string" ? { method: value.method } : {}),
    ...(Array.isArray(value.args) ? { args: value.args } : {}),
  };
}

function parseBlockedPrice(value: unknown): OperatorWriteBlockedPrice | null {
  if (!isRecord(value)) return null;
  if (typeof value.primary !== "string" || !isStringOrNull(value.renewal)) return null;
  return { primary: value.primary, renewal: value.renewal };
}

function parseCheckedBlock(value: unknown): { readonly number: string; readonly hash: string } | undefined {
  if (!isRecord(value)) return undefined;
  const rawNumber = value.number;
  const rawHash = value.hash;
  if ((typeof rawNumber !== "string" && typeof rawNumber !== "number") || typeof rawHash !== "string") {
    return undefined;
  }
  const number = String(rawNumber);
  if (!/^\d+$/u.test(number)) return undefined;
  return { number, hash: rawHash };
}

function parseWriteResponse(value: unknown, httpStatus: number): OperatorWriteResponse | null {
  if (!isRecord(value) || typeof value.status !== "string") return null;

  if (value.status === "ready") {
    const call = parseWriteCall(value.call);
    if (
      typeof value.planId !== "string" ||
      typeof value.expectedSigner !== "string" ||
      typeof value.ownerApprovalRequired !== "boolean" ||
      typeof value.completed !== "number" ||
      !Number.isSafeInteger(value.completed) ||
      value.completed < 0 ||
      !Array.isArray(value.effects) ||
      !Array.isArray(value.confirmed) ||
      !call
    ) {
      return null;
    }
    const checkedBlock = parseCheckedBlock(value.checkedBlock);
    return {
      status: "ready",
      planId: value.planId,
      expectedSigner: value.expectedSigner,
      ownerApprovalRequired: value.ownerApprovalRequired,
      ...(typeof value.paymentTokenDecimals === "number"
        ? { paymentTokenDecimals: value.paymentTokenDecimals }
        : {}),
      effects: value.effects,
      completed: value.completed,
      confirmed: value.confirmed,
      call,
      ...(isBooleanOrNull(value.drift) ? { drift: value.drift } : {}),
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(checkedBlock ? { checkedBlock } : {}),
      ...(typeof value.expiresAt === "string" || typeof value.expiresAt === "number"
        ? { expiresAt: value.expiresAt }
        : {}),
      ...(typeof value.expiresInSeconds === "number" && Number.isFinite(value.expiresInSeconds)
        ? { expiresInSeconds: value.expiresInSeconds }
        : {}),
    };
  }

  if (value.status === "blocked") {
    if (
      typeof value.planId !== "string" ||
      typeof value.ownerApprovalRequired !== "boolean" ||
      typeof value.completed !== "number" ||
      !Number.isSafeInteger(value.completed) ||
      value.completed < 0
    ) {
      return null;
    }
    return {
      status: "blocked",
      planId: value.planId,
      ...(typeof value.expectedSigner === "string" ? { expectedSigner: value.expectedSigner } : {}),
      ownerApprovalRequired: value.ownerApprovalRequired,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(Array.isArray(value.effects) ? { effects: value.effects } : {}),
      completed: value.completed,
      ...(Array.isArray(value.confirmed) ? { confirmed: value.confirmed } : {}),
    };
  }

  if (value.status === "waiting") {
    if (value.planId !== undefined && typeof value.planId !== "string") return null;
    const status = httpStatus === 202 || httpStatus === 503 ? httpStatus : 200;
    return {
      status: "waiting",
      ...(typeof value.planId === "string" ? { planId: value.planId } : {}),
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(typeof value.error === "string" ? { error: value.error } : {}),
      httpStatus: status,
    };
  }

  if (value.status === "complete") {
    if (
      typeof value.planId !== "string" ||
      typeof value.completed !== "number" ||
      !Number.isSafeInteger(value.completed) ||
      value.completed < 0
    ) {
      return null;
    }
    return {
      status: "complete",
      planId: value.planId,
      completed: value.completed,
      ...(Array.isArray(value.effects) ? { effects: value.effects } : {}),
      ...(Array.isArray(value.confirmed) ? { confirmed: value.confirmed } : {}),
      ...(isBooleanOrNull(value.drift) ? { drift: value.drift } : {}),
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      httpStatus: httpStatus === 503 ? 503 : 200,
    };
  }

  if (value.status === "noop") {
    if (
      typeof value.planId !== "string" ||
      typeof value.completed !== "number" ||
      !Number.isSafeInteger(value.completed) ||
      value.completed < 0
    ) {
      return null;
    }
    return {
      status: "noop",
      planId: value.planId,
      completed: value.completed,
      ...(Array.isArray(value.effects) ? { effects: value.effects } : {}),
      ...(Array.isArray(value.confirmed) ? { confirmed: value.confirmed } : {}),
    };
  }

  if (value.status === "conflict") {
    if (typeof value.error !== "string") return null;
    const blockedPrice =
      value.blockedPrice !== undefined ? parseBlockedPrice(value.blockedPrice) : undefined;
    if (value.blockedPrice !== undefined && blockedPrice === null) return null;
    return {
      status: "conflict",
      ...(typeof value.planId === "string" ? { planId: value.planId } : {}),
      error: value.error,
      ...(blockedPrice ? { blockedPrice } : {}),
      ...(typeof value.paymentTokenDecimals === "number"
        ? { paymentTokenDecimals: value.paymentTokenDecimals }
        : {}),
    };
  }

  return null;
}

function parseOverrideItem(value: unknown): OperatorOverrideItem | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.label !== "string" ||
    typeof value.displayLabel !== "string" ||
    !isNumberOrNull(value.visibleLength) ||
    typeof value.hasPremiumPrice !== "boolean" ||
    !isStringOrNull(value.primaryPrice) ||
    !isStringOrNull(value.annualRenewalPrice) ||
    typeof value.isBlocked !== "boolean" ||
    !isStringOrNull(value.reservedFor) ||
    typeof value.isCommunityEntrance !== "boolean"
  ) {
    return null;
  }
  return {
    label: value.label,
    displayLabel: value.displayLabel,
    visibleLength: value.visibleLength,
    hasPremiumPrice: value.hasPremiumPrice,
    primaryPrice: value.primaryPrice,
    annualRenewalPrice: value.annualRenewalPrice,
    isBlocked: value.isBlocked,
    reservedFor: value.reservedFor,
    isCommunityEntrance: value.isCommunityEntrance,
  };
}

function parseOverridesResponse(value: unknown): OperatorOverridesResponse | null {
  if (!isRecord(value) || !Array.isArray(value.overrides)) return null;
  if (
    typeof value.tld !== "string" ||
    typeof value.displayTld !== "string" ||
    typeof value.retired !== "boolean" ||
    !isStringOrNull(value.entranceLabel) ||
    !isStringOrNull(value.safeBlockNumber) ||
    !isStringOrNull(value.safeBlockHash) ||
    !isStringOrNull(value.indexedBlockNumber) ||
    !isStringOrNull(value.overrideEpoch) ||
    !isNumberOrNull(value.paymentTokenDecimals) ||
    typeof value.indexUpToDate !== "boolean" ||
    typeof value.snapshotReady !== "boolean" ||
    typeof value.countsKnown !== "boolean" ||
    !isNumberOrNull(value.pricedCount) ||
    !isNumberOrNull(value.reservedCount) ||
    !isStringOrNull(value.nextCursor)
  ) {
    return null;
  }
  let sellers: string[] | null = null;
  if (value.sellers !== null) {
    if (!Array.isArray(value.sellers) || value.sellers.some((item) => typeof item !== "string")) {
      return null;
    }
    sellers = [...value.sellers];
  }
  const overrides: OperatorOverrideItem[] = [];
  for (const item of value.overrides) {
    const parsed = parseOverrideItem(item);
    if (!parsed) return null;
    overrides.push(parsed);
  }
  if (
    value.enrollmentEpoch !== undefined &&
    (typeof value.enrollmentEpoch !== "number" || !Number.isSafeInteger(value.enrollmentEpoch))
  ) {
    return null;
  }
  return {
    tld: value.tld,
    displayTld: value.displayTld,
    retired: value.retired,
    ...(value.enrollmentEpoch !== undefined ? { enrollmentEpoch: value.enrollmentEpoch } : {}),
    entranceLabel: value.entranceLabel,
    safeBlockNumber: value.safeBlockNumber,
    safeBlockHash: value.safeBlockHash,
    indexedBlockNumber: value.indexedBlockNumber,
    overrideEpoch: value.overrideEpoch,
    paymentTokenDecimals: value.paymentTokenDecimals,
    indexUpToDate: value.indexUpToDate,
    snapshotReady: value.snapshotReady,
    countsKnown: value.countsKnown,
    pricedCount: value.pricedCount,
    reservedCount: value.reservedCount,
    sellers,
    overrides,
    nextCursor: value.nextCursor,
  };
}

function readErrorCodeFromText(text: string, status: number): string {
  try {
    const body = JSON.parse(text) as unknown;
    if (isRecord(body) && typeof body.error === "string" && body.error.trim()) {
      return body.error;
    }
  } catch {
    // Fall back to HTTP status code below.
  }
  return `http_${status}`;
}

async function readTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    throw new Error("aborted");
  }
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    response.text().then(
      (text) => {
        signal.removeEventListener("abort", onAbort);
        resolve(text);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createOperatorNamesClient(options: OperatorNamesClientOptions = {}): OperatorNamesClient {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const nowMs = options.nowMs ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPERATOR_TIMEOUT_MS;
  const onUnauthorized = options.onUnauthorized ?? (() => recheckSessionOn401());

  const resolveCsrfToken = (): string | null => {
    const raw = typeof options.csrfToken === "function" ? options.csrfToken() : options.csrfToken;
    return typeof raw === "string" && raw.trim() ? raw : null;
  };

  async function requestJson<T>(
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; signal?: AbortSignal },
    parse: (value: unknown) => T | null,
  ): Promise<T> {
    if (init.signal?.aborted) {
      throw new OperatorNamesError("aborted", 0);
    }

    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    init.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const headers: Record<string, string> = { accept: "application/json" };
    let serializedBody: string | undefined;
    if (init.method === "POST") {
      headers["content-type"] = "application/json";
      const token = resolveCsrfToken();
      if (token) headers["x-csrf-token"] = token;
      serializedBody = JSON.stringify(init.body ?? {});
    }

    let response: Response;
    let bodyText: string;
    try {
      response = await fetchFn(path, {
        method: init.method,
        credentials: "same-origin",
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        signal: controller.signal,
      });
      // Honor HTTP 403 immediately before waiting on the response body so a stalled/broken
      // 403 body never degrades into status 0 or triggers lost-answer recovery.
      if (response.status === 403) {
        throw new OperatorNamesError("forbidden", 403);
      }
      bodyText = await readTextWithAbort(response, controller.signal);
    } catch (error: unknown) {
      if (error instanceof OperatorNamesError) throw error;
      if (timedOut) throw new OperatorNamesError("timeout", 0);
      if (init.signal?.aborted) throw new OperatorNamesError("aborted", 0);
      throw new OperatorNamesError("network_error", 0);
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", onAbort);
    }

    if (response.status === 401) {
      const code = readErrorCodeFromText(bodyText, 401);
      try {
        await onUnauthorized();
      } catch {
        // Session recheck errors must not hide the 401 response.
      }
      throw new OperatorNamesError(code, 401);
    }

    if (!response.ok) {
      const code = readErrorCodeFromText(bodyText, response.status);
      throw new OperatorNamesError(code, response.status);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      throw new OperatorNamesError("invalid_response", response.status);
    }

    const parsed = parse(payload);
    if (!parsed) {
      throw new OperatorNamesError("invalid_response", response.status);
    }
    return parsed;
  }

  async function requestWriteJson(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<OperatorWriteResponse> {
    if (signal?.aborted) {
      throw new OperatorNamesError("aborted", 0);
    }

    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/json",
    };
    const token = resolveCsrfToken();
    if (token) headers["x-csrf-token"] = token;

    let response: Response;
    let bodyText: string;
    try {
      response = await fetchFn(path, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.status === 403) {
        throw new OperatorNamesError("forbidden", 403);
      }
      bodyText = await readTextWithAbort(response, controller.signal);
    } catch (error: unknown) {
      if (error instanceof OperatorNamesError) throw error;
      if (timedOut) throw new OperatorNamesError("timeout", 0);
      if (signal?.aborted) throw new OperatorNamesError("aborted", 0);
      throw new OperatorNamesError("network_error", 0);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    if (response.status === 401) {
      const code = readErrorCodeFromText(bodyText, 401);
      try {
        await onUnauthorized();
      } catch {
        // Session recheck errors must not hide the 401 response.
      }
      throw new OperatorNamesError(code, 401);
    }

    if (
      response.status === 200 ||
      response.status === 202 ||
      response.status === 409 ||
      response.status === 503
    ) {
      let payload: unknown;
      try {
        payload = JSON.parse(bodyText);
      } catch {
        if (response.status === 503) {
          throw new OperatorNamesError("http_503", 503);
        }
        throw new OperatorNamesError("invalid_response", response.status);
      }
      const parsed = parseWriteResponse(payload, response.status);
      if (parsed) {
        return parsed;
      }
      if (response.status === 409 || response.status === 503) {
        throw new OperatorNamesError(readErrorCodeFromText(bodyText, response.status), response.status);
      }
      throw new OperatorNamesError("invalid_response", response.status);
    }

    throw new OperatorNamesError(readErrorCodeFromText(bodyText, response.status), response.status);
  }

  return {
    nowMs,
    listTlds(signal) {
      return requestJson("/api/pirate-names/operator/tlds", { method: "GET", signal }, parseTldsResponse);
    },
    getTld(tld, signal) {
      return requestJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}`,
        { method: "GET", signal },
        parseTldSummary,
      );
    },
    getRecords(tld, signal) {
      return requestJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/records`,
        { method: "GET", signal },
        parseRecordsResponse,
      );
    },
    getClaimsEnabled(tld, signal) {
      return requestJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/claims-enabled`,
        { method: "GET", signal },
        parseClaimsEnabledResponse,
      );
    },
    setClaimsEnabled(tld, body, signal) {
      return requestJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/claims-enabled`,
        { method: "POST", body, signal },
        parseSetClaimsEnabledResponse,
      );
    },
    getPolicy(tld, signal) {
      return requestJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/policy`,
        { method: "GET", signal },
        parsePolicyResponse,
      );
    },
    getOverrides(tld, options, signal) {
      const limit = options?.limit ?? OVERRIDES_PAGE_LIMIT;
      const params = new URLSearchParams({ limit: String(limit) });
      if (options?.cursor !== undefined) {
        params.set("cursor", options.cursor);
      }
      return requestJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/overrides?${params.toString()}`,
        { method: "GET", signal },
        parseOverridesResponse,
      );
    },
    async getAllOverrides(tld, signal) {
      for (let attempt = 0; attempt <= MAX_OVERRIDES_RESTARTS; attempt += 1) {
        try {
          const first = await requestJson(
            `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/overrides?limit=${OVERRIDES_PAGE_LIMIT}`,
            { method: "GET", signal },
            parseOverridesResponse,
          );
          if (first.retired || !first.snapshotReady || first.nextCursor === null) {
            return first;
          }

          const combined: OperatorOverrideItem[] = [...first.overrides];
          const seenCursors = new Set<string>();
          let cursor: string | null = first.nextCursor;
          let snapshotMismatch = false;
          let pages = 1;

          while (cursor !== null) {
            if (seenCursors.has(cursor) || pages >= MAX_OVERRIDES_PAGES) {
              throw new OperatorNamesError("invalid_response", 200);
            }
            seenCursors.add(cursor);
            pages += 1;

            const params: URLSearchParams = new URLSearchParams({
              limit: String(OVERRIDES_PAGE_LIMIT),
              cursor,
            });
            const page: OperatorOverridesResponse = await requestJson(
              `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/overrides?${params.toString()}`,
              { method: "GET", signal },
              parseOverridesResponse,
            );
            if (page.retired) {
              return page;
            }
            if (
              !page.snapshotReady ||
              page.safeBlockHash !== first.safeBlockHash ||
              page.overrideEpoch !== first.overrideEpoch
            ) {
              snapshotMismatch = true;
              break;
            }
            combined.push(...page.overrides);
            cursor = page.nextCursor;
          }

          if (!snapshotMismatch) {
            return { ...first, overrides: combined, nextCursor: null };
          }
          if (attempt === MAX_OVERRIDES_RESTARTS) {
            throw new OperatorNamesError("snapshot_changed", 409);
          }
        } catch (error: unknown) {
          if (
            error instanceof OperatorNamesError &&
            error.status === 409 &&
            error.code === "snapshot_changed" &&
            attempt < MAX_OVERRIDES_RESTARTS
          ) {
            continue;
          }
          throw error;
        }
      }
      throw new OperatorNamesError("snapshot_changed", 409);
    },
    writePreview(tld, body, signal) {
      return requestWriteJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/write-preview`,
        body,
        signal,
      );
    },
    writeResume(tld, body, signal) {
      return requestWriteJson(
        `/api/pirate-names/operator/tlds/${encodeURIComponent(tld)}/write-resume`,
        body,
        signal,
      );
    },
  };
}

/** Derive combined TLD status for the TLD list.
 * Confirmed failures (wrong/missing records or paused/expired authority) take priority over unknown;
 * unknown records or a failed chain read map to "unknown" when no confirmed failure is present. */
export function toListTldStatus(
  summary: Pick<OperatorTldSummary, "recordsStatus" | "authorityStatus" | "confirmations">,
  minConfirmations = DEFAULT_MIN_CONFIRMATIONS,
): TldState {
  if (
    summary.recordsStatus === "wrong" ||
    summary.recordsStatus === "missing" ||
    summary.authorityStatus === "paused" ||
    summary.authorityStatus === "expired"
  ) {
    return "not-working";
  }
  if (summary.recordsStatus === "unknown" || summary.authorityStatus === "unknown") {
    return "unknown";
  }
  if (
    summary.authorityStatus === "unopened" ||
    (summary.confirmations !== null && summary.confirmations < minConfirmations)
  ) {
    return "confirming";
  }
  return "working";
}

/** Derive Handshake records row status from recordsStatus + confirmations only.
 * Never lets authorityStatus override confirmed OK or wrong/missing Handshake records. */
export function toRecordsRowStatus(
  summary: Pick<OperatorTldSummary, "recordsStatus" | "confirmations">,
  minConfirmations = DEFAULT_MIN_CONFIRMATIONS,
): TldState {
  if (summary.recordsStatus === "wrong" || summary.recordsStatus === "missing") {
    return "not-working";
  }
  if (summary.recordsStatus === "unknown") {
    return "unknown";
  }
  if (summary.confirmations !== null && summary.confirmations < minConfirmations) {
    return "confirming";
  }
  return "working";
}

export const deriveOperatorTldState = toRecordsRowStatus;

/** Map a server TLD summary to ManageNames's UsernameTld.
 * Leaves `claimed` undefined when unknown (never 0) and passes `sales` only when explicitly provided. */
export function mapOperatorTldToUsernameTld(
  summary: OperatorTldSummary,
  options: {
    readonly claimsOverride?: boolean;
    readonly salesOverride?: boolean;
    readonly minConfirmations?: number;
    readonly stateMode?: "list" | "records";
  } = {},
): UsernameTld {
  const claimed =
    summary.countsKnown && typeof summary.activeCount === "number" ? summary.activeCount : undefined;
  const state =
    options.stateMode === "records"
      ? toRecordsRowStatus(summary, options.minConfirmations)
      : toListTldStatus(summary, options.minConfirmations);
  return {
    name: summary.displayTld,
    state,
    claims: options.claimsOverride ?? summary.claimsEnabled,
    ...(options.salesOverride !== undefined ? { sales: options.salesOverride } : {}),
    ...(claimed !== undefined ? { claimed } : {}),
  };
}

/** Map server record checks to RecordsPage rows.
 * `value` comes from `expected`, `found` whenever it differs or `expected` is absent;
 * RecordsPage (#880 4b985bc6) shows "Remove this one" strictly when `state === "wrong"`. */
export function mapOperatorRecordsToTldRecords(response: OperatorTldRecordsResponse): readonly TldRecord[] {
  return response.records.map((row): TldRecord => {
    const expected = row.expected ?? undefined;
    const joinedFound = row.found && row.found.length > 0 ? row.found.join(", ") : undefined;
    const found =
      joinedFound !== undefined && (expected === undefined || joinedFound !== expected)
        ? joinedFound
        : undefined;
    return {
      type: row.type,
      ...(expected !== undefined ? { value: expected } : {}),
      ...(found !== undefined ? { found } : {}),
      state: row.status,
    };
  });
}

export function isTldClaimsRefusalError(error: unknown): error is OperatorNamesError {
  if (!(error instanceof OperatorNamesError) || error.status !== 409) return false;
  return (
    error.code.startsWith("authority_") ||
    error.code.startsWith("signer") ||
    error.code === "issuance_disabled" ||
    error.code === "successor_active" ||
    error.code === "scope_not_authorized" ||
    error.code === "tld_retired" ||
    error.code === "identity_mismatch"
  );
}

/** Format an atomic token integer string with `decimals` using BigInt only (never float/Number).
 * Trims trailing fractional zeros. Returns null if `decimals` or `atomic` is invalid. */
export function formatTokenAmount(atomic: string, decimals: number | null): string | null {
  if (
    decimals === null ||
    typeof decimals !== "number" ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > MAX_TOKEN_DECIMALS
  ) {
    return null;
  }
  if (!/^\d+$/u.test(atomic)) {
    return null;
  }
  const value = BigInt(atomic);
  if (decimals === 0) {
    return value.toString();
  }
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = value % scale;
  if (fraction === 0n) {
    return whole.toString();
  }
  const fracStr = fraction.toString().padStart(decimals, "0").replace(/0+$/u, "");
  return `${whole.toString()}.${fracStr}`;
}

/** Format basis points (0..10000) as an exact decimal percent string via integer math (e.g. 250 -> "2.5"). */
export function formatRoyaltyPercent(royaltyBps: number | null): string | null {
  if (
    royaltyBps === null ||
    typeof royaltyBps !== "number" ||
    !Number.isInteger(royaltyBps) ||
    royaltyBps < 0 ||
    royaltyBps > 10_000
  ) {
    return null;
  }
  const whole = Math.trunc(royaltyBps / 100);
  const remainder = royaltyBps % 100;
  if (remainder === 0) {
    return String(whole);
  }
  const frac = String(remainder).padStart(2, "0").replace(/0+$/u, "");
  return `${whole}.${frac}`;
}

/** Shorten an EVM address for read-only display (e.g. 0x1234…abcd). */
export function formatShortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** Map server policy response to PricePage props and TldPage price summary.
 * Returns null if decimals, length prices, minFreeLabelLength, or royalty cannot be formatted reliably. */
export function mapOperatorPolicyToScreen(policy: OperatorPolicyResponse): MappedOperatorPolicy | null {
  if (
    policy.paymentTokenDecimals === null ||
    policy.lengthPrices === null ||
    policy.minFreeLabelLength === null ||
    !Number.isInteger(policy.minFreeLabelLength) ||
    policy.minFreeLabelLength < 1
  ) {
    return null;
  }
  const royalty = formatRoyaltyPercent(policy.royaltyBps);
  if (royalty === null) {
    return null;
  }
  if (formatTokenAmount("0", policy.paymentTokenDecimals) === null) {
    return null;
  }

  const minFree = policy.minFreeLabelLength;
  const byLength = new Map<number, OperatorLengthPrice>();
  for (const tier of policy.lengthPrices) {
    byLength.set(tier.length, tier);
  }
  const finalTier = policy.lengthPrices.at(-1);
  const repeatingTail = finalTier?.repeats ? finalTier : undefined;
  const tierForLength = (len: number): OperatorLengthPrice | undefined =>
    byLength.get(len) ?? (repeatingTail && len > repeatingTail.length ? repeatingTail : undefined);

  const prices: NamePrice[] = [];
  const tier8 = tierForLength(8);
  if (minFree > 8 || policy.distinctLongRenewals === true || !tier8) {
    prices.push({ first: "0", varies: true });
  } else {
    const renewal8 = formatTokenAmount(tier8.annualRenewalPrice, policy.paymentTokenDecimals);
    if (renewal8 === null) return null;
    prices.push(renewal8 === "0" ? { first: "0" } : { first: "0", after: renewal8 });
  }

  for (let len = 7; len >= 1; len -= 1) {
    const tier = tierForLength(len);
    if (!tier) {
      prices.push({ first: "0", varies: true });
      continue;
    }
    if (len >= minFree) {
      const renewal = formatTokenAmount(tier.annualRenewalPrice, policy.paymentTokenDecimals);
      if (renewal === null) return null;
      prices.push(renewal === "0" ? { first: "0" } : { first: "0", after: renewal });
      continue;
    }
    if (tier.primaryPrice === "not_for_sale") {
      prices.push({ first: "0", off: true });
      continue;
    }
    const first = formatTokenAmount(tier.primaryPrice, policy.paymentTokenDecimals);
    const renewal = formatTokenAmount(tier.annualRenewalPrice, policy.paymentTokenDecimals);
    if (first === null || renewal === null) return null;
    prices.push(renewal === first ? { first } : { first, after: renewal });
  }

  return {
    prices,
    percents: { discount: "0", royalty },
    priceSummary: priceRange(prices),
  };
}

/** Map server overrides response to PremiumNamesPage, ReservedNamesPage, and TldPage counts.
 * Returns `premium: null` when priced overrides exist but `paymentTokenDecimals` is null/invalid.
 * When `options.operator` is provided, non-seller reservations held by that operator appear in
 * `reserved` so the operator can release their own holds, while other wallets and sellers stay read-only in `held`. */
export function mapOperatorOverridesToScreen(
  response: OperatorOverridesResponse,
  options: { readonly operator?: string | null } = {},
): MappedOperatorOverrides {
  const sellerSet = new Set((response.sellers ?? []).map((address) => address.toLowerCase()));
  const operatorLower =
    typeof options.operator === "string" && options.operator ? options.operator.toLowerCase() : null;
  const premiumList: PremiumName[] = [];
  const reserved: string[] = [];
  const held: MappedHeldName[] = [];
  let premiumReadable = true;
  let entranceDisplay: string | null = null;

  for (const item of response.overrides) {
    if (item.isCommunityEntrance && (item.isBlocked || item.reservedFor !== null)) {
      entranceDisplay = item.displayLabel;
    }

    const isPriced =
      item.primaryPrice !== null &&
      item.primaryPrice !== "not_for_sale" &&
      item.primaryPrice !== "0";

    if (isPriced) {
      const first = formatTokenAmount(item.primaryPrice!, response.paymentTokenDecimals);
      const renewal =
        item.annualRenewalPrice !== null
          ? formatTokenAmount(item.annualRenewalPrice, response.paymentTokenDecimals)
          : null;
      if (first === null || (item.annualRenewalPrice !== null && renewal === null)) {
        premiumReadable = false;
      } else {
        const price: NamePrice = renewal !== null && renewal !== first ? { first, after: renewal } : { first };
        let by: string | undefined;
        if (options.operator !== undefined && item.reservedFor !== null) {
          const claimantLower = item.reservedFor.toLowerCase();
          const isSeller = sellerSet.has(claimantLower);
          const isOwnOperatorHold =
            operatorLower !== null && claimantLower === operatorLower && !isSeller;
          if (!isOwnOperatorHold) {
            by = isSeller ? "For an auction" : formatShortAddress(item.reservedFor);
          }
        }
        premiumList.push(
          by !== undefined
            ? { label: item.displayLabel, price, by }
            : { label: item.displayLabel, price },
        );
      }
    }

    if (!item.isCommunityEntrance) {
      if (item.reservedFor !== null) {
        const claimantLower = item.reservedFor.toLowerCase();
        const isSeller = sellerSet.has(claimantLower);
        if (operatorLower !== null && claimantLower === operatorLower && !isSeller) {
          reserved.push(item.displayLabel);
        } else {
          const by = isSeller ? "For an auction" : formatShortAddress(item.reservedFor);
          held.push({ label: item.displayLabel, by });
        }
      } else if (item.isBlocked) {
        reserved.push(item.displayLabel);
      }
    }
  }

  const pricedCount =
    response.countsKnown && typeof response.pricedCount === "number" ? response.pricedCount : undefined;
  const reservedCount =
    response.countsKnown && typeof response.reservedCount === "number" ? response.reservedCount : undefined;

  return {
    displayTld: response.displayTld,
    ...(entranceDisplay !== null ? { own: entranceDisplay } : {}),
    premium: premiumReadable ? premiumList : null,
    reserved,
    held,
    pricedCount,
    reservedCount,
  };
}
