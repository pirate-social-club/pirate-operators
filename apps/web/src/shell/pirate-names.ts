import {
  csrfRefusalMessage,
  readCsrfRefusal,
  recheckSessionOn401,
  recoverSessionCsrf,
} from "../live/session-recheck.ts";

/** Browser port for the `.pirate` handle claim service.
 *
 * The views below copy `services/pirate-name-claim-service.ts` field for field
 * (`PirateClaimSuggestionView`, `PirateClaimQuoteView`, `PirateClaimView`).
 * `PirateNameMineView` is the one shape that service does not serve yet; it is
 * the contract for the backend lane `pirate-hns-claim-auth-and-one-per-account`.
 *
 * Transport, all same-origin on the community app with the signed-in cookie
 * session (the community proxy turns that session into the claim service's
 * bearer token):
 *
 * - `GET /api/pirate-names/mine` -> 200 `PirateNameMineView`; 401 when signed out.
 *   Any other answer, including 404 while the route is not mounted, keeps the
 *   handle step switched off.
 * - `GET /api/pirate-names/suggest` -> 200 `PirateNameSuggestionView`;
 *   503 `{ error: "suggestion_unavailable" }`.
 * - `GET /api/pirate-names/quote?label=` -> 200 `PirateNameQuoteView`;
 *   422 `{ error: "invalid_label" }`.
 * - `POST /api/pirate-names/claims` with `X-CSRF-Token` and exactly
 *   `{ idempotencyKey, label }` -> 200 `PirateNameClaimView`; 409 `name_taken`,
 *   `name_reserved`, `not_free` or `budget_exhausted`; 422 `invalid_label`.
 * - `GET /api/pirate-names/claims/:requestId` -> 200 `PirateNameClaimView`.
 *
 * Error bodies are `{ error: code, message }`. There is no consent step and no
 * wallet signature: the service signs a grant and submits the claim itself. */

export type PirateNameClaimState = "pending" | "consumed" | "expired-unconsumed";

export interface PirateNameQuoteView {
  readonly schema: "pirate.v4-name-quote/1";
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly eligible: boolean;
  /** invalid_label | name_taken | name_reserved | not_free | budget_exhausted */
  readonly reason?: string;
  readonly generation: string;
  readonly initialPriceAtomic: string;
  readonly renewalToken: string;
  readonly annualRenewalPriceAtomic: string;
  readonly minFreeLabelLength: number;
  readonly namespaceClaimsRemaining: string;
  readonly scopeClaimsRemaining: string;
  readonly blockNumber: string;
  readonly blockHash: string;
}

export interface PirateNameSuggestionView {
  readonly schema: "pirate.v4-name-suggestion/1";
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly quote: PirateNameQuoteView;
}

export interface PirateNameClaimView {
  readonly schema: "pirate.v4-name-claim/1";
  readonly requestId: string;
  readonly requestHash: string;
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly recipient: string;
  readonly state: PirateNameClaimState;
  readonly transactionHash?: string;
  readonly receipt?: {
    readonly tokenId: string;
    readonly generation: string;
    readonly expiry: string;
    readonly annualRenewalPriceAtomic: string;
    readonly renewalToken: string;
    readonly blockNumber: string;
    readonly blockHash: string;
    readonly transactionHash: string;
  };
  readonly automaticReissueAllowed: false;
}

/** `GET /api/pirate-names/mine`: the signed-in account's latest original claim.
 *
 * `claim` is `null` when the account has never claimed. A `consumed` claim is
 * the account's handle; `pending` is still settling; `expired-unconsumed`
 * means no handle, so the account may claim again with a new idempotency key.
 * The claim object is exactly what `GET /api/pirate-names/claims/:requestId`
 * returns for that request. */
export interface PirateNameMineView {
  readonly schema: "pirate.v4-name-mine/1";
  readonly tld: string;
  readonly claim: PirateNameClaimView | null;
}

export class PirateNamesError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message = code) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** The service's free-label rule: 8 to 63 lowercase ASCII letters, digits and
 * hyphens, no hyphen first or last, and not hyphens in both places 3 and 4. */
export const canonicalHandleLabel = (value: string): boolean =>
  value.length >= 8 && value.length <= 63 && !/[^a-z0-9-]/.test(value) &&
  !value.startsWith("-") && !value.endsWith("-") && !(value[2] === "-" && value[3] === "-");

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const bytes32 = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
const tld = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9-]+$/.test(value);
const named = (value: Record<string, unknown>): boolean =>
  tld(value.tld) && typeof value.label === "string" && canonicalHandleLabel(value.label) &&
  value.name === value.label + "." + value.tld;
const invalid = () => new PirateNamesError("invalid_response", 502, "The handle response could not be verified.");

export function decodeQuote(value: unknown): PirateNameQuoteView {
  if (!record(value) || value.schema !== "pirate.v4-name-quote/1" || !named(value) ||
    typeof value.eligible !== "boolean" ||
    (value.reason !== undefined && !text(value.reason)) || (value.eligible && value.reason !== undefined))
    throw invalid();
  return value as unknown as PirateNameQuoteView;
}

export function decodeSuggestion(value: unknown): PirateNameSuggestionView {
  if (!record(value) || value.schema !== "pirate.v4-name-suggestion/1" || !named(value)) throw invalid();
  const quote = decodeQuote(value.quote);
  if (!quote.eligible || quote.label !== value.label || quote.tld !== value.tld) throw invalid();
  return value as unknown as PirateNameSuggestionView;
}

export function decodeClaim(value: unknown): PirateNameClaimView {
  if (!record(value) || value.schema !== "pirate.v4-name-claim/1" || !named(value) ||
    !bytes32(value.requestId) || !bytes32(value.requestHash) || !text(value.recipient) ||
    !["pending", "consumed", "expired-unconsumed"].includes(String(value.state)) ||
    value.automaticReissueAllowed !== false ||
    (value.state === "consumed" && (!record(value.receipt) || !bytes32(value.receipt.transactionHash))))
    throw invalid();
  return value as unknown as PirateNameClaimView;
}

export function decodeMine(value: unknown): PirateNameMineView {
  if (!record(value) || value.schema !== "pirate.v4-name-mine/1" || !tld(value.tld)) throw invalid();
  if (value.claim !== null && decodeClaim(value.claim).tld !== value.tld) throw invalid();
  return value as unknown as PirateNameMineView;
}

export interface PirateNamesPort {
  /** Rejects with `PirateNamesError` code `not_mounted` while the route is absent. */
  mine(): Promise<PirateNameMineView>;
  suggest(): Promise<PirateNameSuggestionView>;
  quote(label: string): Promise<PirateNameQuoteView>;
  claim(label: string, idempotencyKey: string): Promise<PirateNameClaimView>;
  claimStatus(requestId: string): Promise<PirateNameClaimView>;
}

/** Same-origin HTTP adapter for the paths documented above. */
export function createPirateNamesHttp(options: {
  fetch: typeof fetch;
  csrf: () => string | null;
  timeoutMs?: number;
}): PirateNamesPort {
  async function call<T>(path: string, decode: (value: unknown) => T, body?: unknown): Promise<T> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 10000);
    try {
      const csrf = options.csrf();
      if (body !== undefined && !csrf) throw new PirateNamesError("sign_in", 401);
      const send = async (token: string | null) => {
        try {
          return await options.fetch(path, {
            method: body === undefined ? "GET" : "POST",
            credentials: "same-origin", cache: "no-store", redirect: "error", signal: abort.signal,
            headers: body === undefined ? { Accept: "application/json" } :
              { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": token! },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        } catch {
          throw new PirateNamesError("unavailable", 0);
        }
      };
      let response = await send(csrf);
      let parsed403 = false;
      let refusedBody: Record<string, unknown> | null = null;
      if (body !== undefined && csrf && response.status === 403) {
        const refused = await readCsrfRefusal(response);
        if (refused.csrfRequired) {
          const recovered = await recoverSessionCsrf(csrf);
          if (recovered.kind === "same-account") {
            response = await send(recovered.csrf);
            if (response.status === 403) {
              const again = await readCsrfRefusal(response);
              if (again.csrfRequired) {
                throw new PirateNamesError("csrf_required", 403, csrfRefusalMessage("unavailable"));
              }
              parsed403 = true;
              refusedBody = again.body;
            }
          } else {
            throw new PirateNamesError("csrf_required", 403, csrfRefusalMessage(recovered.kind));
          }
        } else {
          parsed403 = true;
          refusedBody = refused.body;
        }
      }
      const result: unknown = parsed403 ? refusedBody : await response.json().catch(() => undefined);
      if (!response.ok) {
        if (response.status === 401) void recheckSessionOn401();
        throw new PirateNamesError(record(result) && text(result.error) ? result.error : "unavailable",
          response.status);
      }
      return decode(result);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    mine: () => call("/api/pirate-names/mine", decodeMine).catch((error: unknown) => {
      // Until the backend lane mounts the route, the step stays off.
      if (error instanceof PirateNamesError && error.status === 404)
        throw new PirateNamesError("not_mounted", 404);
      throw error;
    }),
    suggest: () => call("/api/pirate-names/suggest", decodeSuggestion),
    quote: (label) => call("/api/pirate-names/quote?label=" + encodeURIComponent(label), decodeQuote),
    claim: (label, idempotencyKey) =>
      call("/api/pirate-names/claims", decodeClaim, { idempotencyKey, label }),
    claimStatus: (requestId) =>
      call("/api/pirate-names/claims/" + encodeURIComponent(requestId), decodeClaim),
  };
}
