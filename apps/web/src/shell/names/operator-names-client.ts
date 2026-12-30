// Same-origin browser client and pure server-to-screen mappers for operator TLD management (Q2a).
// Wire shapes match services/pirate-operator-names-read-api.ts,
// packages/community-names/operator-tld-read.ts, and services/pirate-operator-claims-api.ts.
import { recheckSessionOn401 } from "../../live/session-recheck.ts";
import type { TldRecord } from "./manage-names.tsx";
import type { TldState, UsernameTld } from "./names-model.ts";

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
}

export const DEFAULT_OPERATOR_TIMEOUT_MS = 10_000;
export const DEFAULT_MIN_CONFIRMATIONS = 6;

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
  };
}

/** Derive combined TLD status for the TLD list.
 * Unknown records or a failed chain read map to "unknown" (never "not-working");
 * paused or expired authority maps to "not-working" so a paused TLD never shows a green check. */
export function toListTldStatus(
  summary: Pick<OperatorTldSummary, "recordsStatus" | "authorityStatus" | "confirmations">,
  minConfirmations = DEFAULT_MIN_CONFIRMATIONS,
): TldState {
  if (summary.recordsStatus === "unknown" || summary.authorityStatus === "unknown") {
    return "unknown";
  }
  if (
    summary.recordsStatus === "wrong" ||
    summary.recordsStatus === "missing" ||
    summary.authorityStatus === "paused" ||
    summary.authorityStatus === "expired"
  ) {
    return "not-working";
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
 * Unknown records or a failed chain read map to "unknown" (never "not-working");
 * valid OK Handshake records stay "working" even when claiming authority is paused or expired. */
export function toRecordsRowStatus(
  summary: Pick<OperatorTldSummary, "recordsStatus" | "authorityStatus" | "confirmations">,
  minConfirmations = DEFAULT_MIN_CONFIRMATIONS,
): TldState {
  if (summary.recordsStatus === "unknown" || summary.authorityStatus === "unknown") {
    return "unknown";
  }
  if (summary.recordsStatus === "wrong" || summary.recordsStatus === "missing") {
    return "not-working";
  }
  if (summary.confirmations !== null && summary.confirmations < minConfirmations) {
    return "confirming";
  }
  return "working";
}

export const deriveOperatorTldState = toRecordsRowStatus;

/** Map a server TLD summary to ManageNames's UsernameTld.
 * Omits `sales` in Q2a (needs wallet in Q2c) and leaves `claimed` undefined when unknown (never 0). */
export function mapOperatorTldToUsernameTld(
  summary: OperatorTldSummary,
  options: {
    readonly claimsOverride?: boolean;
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
