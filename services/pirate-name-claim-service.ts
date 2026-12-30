// Standalone pirate-operators V5 grant-only free `label.<tld>` claim service.
// Uses the reviewed SharedNameRegistryV5 interface (pirate-registry 0fda099b / 617c63a),
// enforces strict 8+ canonical labels, separates grantSigner and submitter,
// enforces atomic D1 gas-budget + active-slot CAS guards, pins renewal and royalty
// ceilings (defaulting missing royalty consent to 0 on every path and retry), validates signed
// EIP-1559 transaction bytes before persistence and broadcast, resumes saved
// original claims on explicit same-key retry within window, and allows explicit
// re-claim only after confirmed expired-unconsumed or Released generation proof.
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import {
  createPublicClient,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  http,
  keccak256,
  recoverTransactionAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
  type TransactionSerializedEIP1559,
} from "viem";
import { parseWeb2RegistrationTransaction } from "../packages/community/web2-registration-chain.ts";
import { hashJson, jsonBody } from "../packages/community/common.ts";
import {
  applyClaimAttachedPrimaryChoiceV5,
  PrimaryHandleError,
  readCurrentSelectionRevisionV5,
  type MemberHoldingsViewV5,
  type MemberPrimarySelectionViewV5,
  type MemberReceivedViewV5,
} from "../packages/community-names/holdings-indexer.ts";
import { formatShownName, formatShownTld, parseNameLabel } from "../packages/community-names/name-label.ts";
import { NOT_FOR_SALE, type SpecialNameRule } from "../packages/community-names/tld-admission.ts";
import {
  claimTypedDataV4,
  prepareSharedClaimV4,
  quoteScopeClaim,
  reconcileSharedClaimV4,
  type FreeClaimV4,
  type PreparedSharedClaimV4,
  type ScopeAuthorizationV4,
  type SharedV4Timing,
  type V4ScopeProofPort,
} from "../packages/community-names/v4-claims.ts";
import {
  isCanonicalSharedLabel,
  isCanonicalTldLabel,
  requireNonzeroAddress,
  requireNonzeroBytes32,
  sharedNamespaceIdFor,
  V4RegistryError,
} from "../packages/community-names/v4-codec.ts";
import {
  sharedRegistryV4Abi,
  verifySharedSourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

export interface PirateClaimSubject {
  subjectId: string;
  authorId?: Hex;
  recipient: Address;
  /** All EVM wallets proven linked to this account on the community server. */
  wallets?: Address[];
}

export interface PirateClaimGasConfig {
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  budgetBucket: Hex;
  budgetLimitWei: bigint;
}

/**
 * Pre-launch mainnet safety switch: flip to `true` on launch day to permit
 * claims, resumes, and signed recovery rebroadcasts on MegaETH mainnet (chain 4326).
 */
export const ALLOW_MEGAETH_MAINNET_CLAIMS = false;

export const MEGAETH_MAINNET_CHAIN_ID = 4326;

export function isClaimChainPermitted(chainId: number): boolean {
  return ALLOW_MEGAETH_MAINNET_CLAIMS || chainId !== MEGAETH_MAINNET_CHAIN_ID;
}

export interface SuggestRateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export interface PirateClaimServiceConfig {
  db: D1Database;
  tld: string;
  authorization: ScopeAuthorizationV4;
  sourceOptions: () => Promise<SharedV4SourceOptions>;
  proofs: V4ScopeProofPort;
  timing: SharedV4Timing;
  gas: PirateClaimGasConfig;
  signGrant: (typedData: ReturnType<typeof claimTypedDataV4>) => Promise<Hex>;
  submitterAddress: Address;
  signSubmitterTx: (tx: TransactionSerializableEIP1559) => Promise<TransactionSerializedEIP1559>;
  afterBroadcast?: (txHash: Hex) => Promise<void>;
  /** Invoked when a claim first confirms `consumed` or when a claim-attached primary choice is saved. */
  onClaimConfirmedOrChoiceSaved?: () => void;
  /** Invoked strictly outside the submitter lock when a claim hits an active pending submitter nonce reservation. */
  onSubmitterNonceContention?: () => void;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: () => number;
  /** Open-list per-label special rules (e.g. `reserved` or future kinds). Any unknown rule kind fails closed as unavailable. */
  specialNameRules?: readonly SpecialNameRule[];
  suggest?: {
    maxAttempts?: number;
    generateCandidate?: (attempt: number) => string;
    rateLimit?: SuggestRateLimitConfig;
  };
}

export interface PirateTldSummaryView {
  tld: string;
  shownTld: string;
  claimsEnabled: boolean;
  order: number;
}

export interface PirateTldsView {
  schema: "pirate.v4-name-tlds/1";
  tlds: PirateTldSummaryView[];
}

export interface PirateClaimSuggestionView {
  schema: "pirate.v4-name-suggestion/1";
  tld: string;
  label: string;
  name: string;
  shownName: string;
  quote: PirateClaimQuoteView;
}

export interface PirateNameMineView {
  schema: "pirate.v4-name-mine/1";
  tld: string;
  claim: PirateClaimView | null;
  tlds?: Array<{ tld: string; claimsEnabled: boolean; claim: PirateClaimView | null }>;
}

export interface PirateClaimQuoteView {
  schema: "pirate.v4-name-quote/1";
  tld: string;
  label: string;
  name: string;
  shownName: string;
  eligible: boolean;
  reason?: string;
  specialRuleKind?: string;
  generation: string;
  initialPriceAtomic: string;
  renewalToken: Address;
  paymentTokenDecimals: number;
  annualRenewalPriceAtomic: string;
  royaltyBps: number;
  minFreeLabelLength: number;
  namespaceClaimsRemaining: string;
  scopeClaimsRemaining: string;
  blockNumber: string;
  blockHash: Hex;
}

export interface PirateClaimView {
  schema: "pirate.v4-name-claim/1";
  requestId: Hex;
  requestHash: Hex;
  tld: string;
  label: string;
  name: string;
  shownName: string;
  recipient: Address;
  state: "pending" | "consumed" | "expired-unconsumed";
  transactionHash?: Hex;
  receipt?: {
    tokenId: string;
    generation: string;
    expiry: string;
    annualRenewalPriceAtomic: string;
    royaltyBps: number;
    renewalToken: Address;
    blockNumber: string;
    blockHash: Hex;
    transactionHash: Hex;
  };
  automaticReissueAllowed: false;
}

interface StoredClaimRow {
  request_id: Hex;
  namespace_id: Hex;
  community_id: Hex;
  tld: string;
  label: string;
  generation: string;
  recipient: Address;
  subject_id: string;
  author_id?: Hex | null;
  idempotency_key: string;
  source_sha256: string;
  request_hash: Hex;
  prepared_digest: Hex;
  prepared_json: string;
  max_gas_wei: string;
  created_at_ms: number;
}

interface ActiveSlotRow {
  namespace_id: Hex;
  label: string;
  request_id: Hex;
  generation: string;
  revision: number;
}

interface StoredSignedTx {
  route: "direct";
  raw: TransactionSerializedEIP1559;
  hash: Hex;
  sender: Address;
  nonce: number;
  enrollmentEpoch?: number;
}

interface StoredPreparedEnvelope {
  selectionSha256: string;
  prepared: PreparedSharedClaimV4;
  acceptedMaxAnnualRenewalPrice?: bigint;
  acceptedRenewalToken?: Address;
  acceptedMaxRoyaltyBps?: number;
  /** Explicit member choice stored at claim click time (Correction #4). Never defaulted to true. */
  selectAsPrimary?: boolean;
  /** Subject's `selection_revision` at claim creation time so later clears/choices are never overwritten. */
  claimTimeSelectionRevision?: number;
  /** TLD's `enrollment_epoch` at claim creation time so retiring & re-adding a TLD cancels prior wishes. */
  claimTimeTldEpoch?: number;
  /** Highest sponsorship gas wei already reserved for this unsigned claim chain in `reservedBudgetBucket`. */
  reservedBudgetWei?: bigint;
  /** Budget bucket where `reservedBudgetWei` was reserved. */
  reservedBudgetBucket?: Hex;
}

const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_ROYALTY_BPS = 10_000;

function parseAcceptedRenewalTerms(input: {
  maxAnnualRenewalPriceAtomic?: string | bigint;
  renewalToken?: string;
  maxRoyaltyBps?: number | string;
}): { maxAnnualRenewalPrice?: bigint; renewalToken?: Address; maxRoyaltyBps: number; maxRoyaltyBpsExplicit: boolean } {
  let maxAnnualRenewalPrice: bigint | undefined;
  if (input.maxAnnualRenewalPriceAtomic !== undefined) {
    if (typeof input.maxAnnualRenewalPriceAtomic === "bigint") {
      maxAnnualRenewalPrice = input.maxAnnualRenewalPriceAtomic;
    } else if (typeof input.maxAnnualRenewalPriceAtomic === "string" && /^(0|[1-9][0-9]*)$/.test(input.maxAnnualRenewalPriceAtomic)) {
      maxAnnualRenewalPrice = BigInt(input.maxAnnualRenewalPriceAtomic);
    } else {
      throw new PirateClaimServiceError(
        "invalid_renewal_limit",
        400,
        "maxAnnualRenewalPriceAtomic must be a canonical non-negative integer string",
      );
    }
    if (maxAnnualRenewalPrice < 0n || maxAnnualRenewalPrice > MAX_UINT128) {
      throw new PirateClaimServiceError(
        "invalid_renewal_limit",
        400,
        "maxAnnualRenewalPriceAtomic must be between 0 and uint128.max",
      );
    }
  }
  let renewalToken: Address | undefined;
  if (input.renewalToken !== undefined) {
    try {
      renewalToken = requireNonzeroAddress(input.renewalToken, "invalid_renewal_limit");
    } catch {
      throw new PirateClaimServiceError("invalid_renewal_limit", 400, "renewalToken must be a non-zero EVM address");
    }
  }
  let maxRoyaltyBps = 0;
  let maxRoyaltyBpsExplicit = false;
  if (input.maxRoyaltyBps !== undefined) {
    maxRoyaltyBpsExplicit = true;
    if (typeof input.maxRoyaltyBps === "number") {
      if (!Number.isSafeInteger(input.maxRoyaltyBps) || input.maxRoyaltyBps < 0 || input.maxRoyaltyBps > MAX_ROYALTY_BPS) {
        throw new PirateClaimServiceError(
          "invalid_royalty_limit",
          400,
          `maxRoyaltyBps must be an integer between 0 and ${MAX_ROYALTY_BPS}`,
        );
      }
      maxRoyaltyBps = input.maxRoyaltyBps;
    } else if (typeof input.maxRoyaltyBps === "string" && /^(0|[1-9][0-9]*)$/.test(input.maxRoyaltyBps)) {
      const parsed = Number(input.maxRoyaltyBps);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_ROYALTY_BPS) {
        throw new PirateClaimServiceError(
          "invalid_royalty_limit",
          400,
          `maxRoyaltyBps must be an integer between 0 and ${MAX_ROYALTY_BPS}`,
        );
      }
      maxRoyaltyBps = parsed;
    } else {
      throw new PirateClaimServiceError(
        "invalid_royalty_limit",
        400,
        `maxRoyaltyBps must be a canonical integer between 0 and ${MAX_ROYALTY_BPS}`,
      );
    }
  }
  return { maxAnnualRenewalPrice, renewalToken, maxRoyaltyBps, maxRoyaltyBpsExplicit };
}

function envelopeAcceptedTerms(envelope: StoredPreparedEnvelope): {
  acceptedMaxAnnualRenewalPrice: bigint;
  acceptedRenewalToken: Address;
  acceptedMaxRoyaltyBps: number;
} {
  return {
    acceptedMaxAnnualRenewalPrice: envelope.acceptedMaxAnnualRenewalPrice ?? envelope.prepared.annualRenewalPrice,
    acceptedRenewalToken: getAddress(envelope.acceptedRenewalToken ?? envelope.prepared.renewalToken),
    // Missing royalty consent ALWAYS defaults to 0 on every path and retry.
    acceptedMaxRoyaltyBps: envelope.acceptedMaxRoyaltyBps ?? 0,
  };
}

interface SlotSupersedeProof {
  priorSlot: ActiveSlotRow;
  reason: "expired_unconsumed" | "released_generation" | "policy_revision_superseded";
  evidenceDigest: Hex;
}

interface SubjectClaimRow {
  namespace_id: Hex;
  subject_id: string;
  request_id: Hex;
  revision: number;
}

interface RecipientClaimRow {
  namespace_id: Hex;
  recipient: string;
  request_id: Hex;
  revision: number;
}

interface AccountClaimSupersedeProof {
  priorRequestId: Hex;
  priorRevision: number;
  reason: "expired_unconsumed" | "released_generation" | "policy_revision_superseded";
  evidenceDigest: Hex;
}

export class PirateClaimServiceError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSeconds?: number;
  constructor(code: string, status: number, message = code, retryAfterSeconds?: number) {
    super(message);
    this.name = "PirateClaimServiceError";
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function serializeWithBigInt(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { __bigint: v.toString() } : v));
}

function deserializeWithBigInt<T>(text: string): T {
  return JSON.parse(text, (_, v) =>
    v && typeof v === "object" && Object.keys(v).length === 1 && typeof v.__bigint === "string"
      ? BigInt(v.__bigint)
      : v,
  ) as T;
}

interface ActiveNonceRow {
  chain_id: number;
  sender: string;
  nonce: string;
  request_id: Hex;
  transaction_hash: Hex;
  revision: number;
}

interface NonceSupersedeProof {
  priorNonce: ActiveNonceRow;
  reason: "expired_unconsumed" | "policy_revision_superseded";
  evidenceDigest: Hex;
}

const SUGGESTION_ADJECTIVES = Object.freeze([
  "amber", "brisk", "calm", "clear", "cobalt", "coral", "crisp", "dawn",
  "deep", "drift", "eager", "fair", "fresh", "golden", "grand", "harbor",
  "keen", "lively", "lucky", "mellow", "misty", "noble", "north", "open",
  "pacific", "plain", "quiet", "rapid", "redwood", "salty", "silver", "solar",
  "steady", "sunny", "swift", "tidal", "true", "vivid", "warm", "west",
]);

const SUGGESTION_NOUNS = Object.freeze([
  "anchor", "atoll", "beacon", "breeze", "canyon", "cape", "channel", "clipper",
  "compass", "cove", "current", "deck", "dolphin", "dune", "fjord", "galleon",
  "harbor", "horizon", "island", "kelp", "lagoon", "lantern", "mariner", "mast",
  "meadow", "nautilus", "ocean", "otter", "pelican", "pier", "reef", "ridge",
  "sailor", "shoal", "shore", "skiff", "sound", "star", "strait", "voyage",
]);

export function generateDefaultSuggestedLabel(): string {
  const adjective = SUGGESTION_ADJECTIVES[randomInt(0, SUGGESTION_ADJECTIVES.length)]!;
  const noun = SUGGESTION_NOUNS[randomInt(0, SUGGESTION_NOUNS.length)]!;
  const digits = String(randomInt(1000, 10000));
  return `${adjective}-${noun}-${digits}`;
}

function guardId(): string {
  return `g_${randomBytes(16).toString("hex")}`;
}

export function safePublic5xxMessage(code: string): string {
  switch (code) {
    case "stale_state":
      return "chain state is temporarily stale";
    case "authority_stale":
    case "v4_claim_window_insufficient":
      return "namespace authority is temporarily unavailable";
    case "rpc_error":
    case "rpc_unsupported":
      return "upstream chain RPC is temporarily unavailable";
    case "indexer_scope_mismatch":
      return "database scope mismatch";
    case "suggestion_unavailable":
      return "name suggestion is temporarily unavailable";
    case "authority_changed":
      return "namespace policy changed repeatedly during claim";
    default:
      return "service_unavailable";
  }
}

/** Sanitize ANY HTTP error message so RPC URLs (which may contain API keys), JSON-RPC
 * request bodies, and upstream network diagnostics NEVER reach clients on any route. */
export function sanitizePublicErrorMessage(status: number, code: string, message: string): string {
  if (status >= 500) {
    return safePublic5xxMessage(code);
  }
  if (/https?:\/\/|request body|jsonrpc|eth_/i.test(message)) {
    return code;
  }
  return message;
}

function mapError(error: unknown): PirateClaimServiceError {
  if (error instanceof PirateClaimServiceError) {
    return new PirateClaimServiceError(
      error.code,
      error.status,
      sanitizePublicErrorMessage(error.status, error.code, error.message),
      error.retryAfterSeconds,
    );
  }
  if (error instanceof V4RegistryError) {
    switch (error.code) {
      case "label_invalid":
      case "invalid_label":
        return new PirateClaimServiceError("invalid_label", 422, sanitizePublicErrorMessage(422, "invalid_label", error.message));
      case "name_taken":
        return new PirateClaimServiceError("name_taken", 409, sanitizePublicErrorMessage(409, "name_taken", error.message));
      case "name_reserved":
        return new PirateClaimServiceError("name_reserved", 409, sanitizePublicErrorMessage(409, "name_reserved", error.message));
      case "name_unavailable":
        return new PirateClaimServiceError("name_unavailable", 409, sanitizePublicErrorMessage(409, "name_unavailable", error.message));
      case "not_free":
        return new PirateClaimServiceError("not_free", 409, sanitizePublicErrorMessage(409, "not_free", error.message));
      case "budget_exhausted":
        return new PirateClaimServiceError("budget_exhausted", 409, sanitizePublicErrorMessage(409, "budget_exhausted", error.message));
      case "stale_state":
        return new PirateClaimServiceError("stale_state", 503, safePublic5xxMessage("stale_state"), 15);
      case "authority_stale":
      case "v4_claim_window_insufficient":
        return new PirateClaimServiceError("authority_stale", 503, safePublic5xxMessage("authority_stale"));
      case "indexer_scope_mismatch":
        return new PirateClaimServiceError("indexer_scope_mismatch", 500, safePublic5xxMessage("indexer_scope_mismatch"));
      default:
        return new PirateClaimServiceError(error.code, 503, safePublic5xxMessage(error.code));
    }
  }
  return new PirateClaimServiceError("service_unavailable", 503, safePublic5xxMessage("service_unavailable"));
}

const DEFAULT_SUGGEST_RATE_LIMIT: SuggestRateLimitConfig = Object.freeze({
  windowMs: 60_000,
  maxRequests: 10,
});
const MAX_SUGGEST_RATE_BUCKETS = 4096;

// Serialize ONLY submitter nonce acquisition + sendRawTransaction per (chainId, submitterAddress) so concurrent
// claims across multiple TLDs queue cleanly and release immediately once accepted into the mempool.
// Receipt polling happens outside the lock; waiting more than 10s in line returns 503 Retry-After.
const DEFAULT_SUBMITTER_QUEUE_TIMEOUT_MS = 10_000;
const submitterQueues = new Map<string, Promise<void>>();
interface PendingGrantArtifact {
  json: string;
  digest: string;
}
interface EnsuredGrant {
  grantSignature: Hex;
  pendingGrantArtifact?: PendingGrantArtifact;
}
const grantInFlightByRequestId = new Map<string, Promise<EnsuredGrant | null>>();
async function withSubmitterLock<T>(
  chainId: number,
  submitter: Address,
  fn: () => Promise<T>,
  queueTimeoutMs = DEFAULT_SUBMITTER_QUEUE_TIMEOUT_MS,
): Promise<T> {
  const key = `${chainId}:${getAddress(submitter).toLowerCase()}`;
  const prev = submitterQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  submitterQueues.set(key, tail);

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const acquired = await Promise.race([
    prev.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(false);
      }, queueTimeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (!acquired || timedOut) {
    // Release our queue slot once the predecessor completes so subsequent waiters are never stalled.
    void prev.then(() => {
      release();
      if (submitterQueues.get(key) === tail) {
        submitterQueues.delete(key);
      }
    });
    throw new PirateClaimServiceError(
      "service_unavailable",
      503,
      "submitter queue busy; retry shortly",
      5,
    );
  }
  try {
    return await fn();
  } finally {
    release();
    if (submitterQueues.get(key) === tail) {
      submitterQueues.delete(key);
    }
  }
}

const NONCE_CONTENTION_RETRY_DELAYS_MS = [120, 250, 400, 600, 800, 1000, 1200];

export interface RecoverActiveNonceClaimResult {
  outcome: "rebroadcast" | "already_present" | "settled" | "expired" | "superseded" | "skipped" | "uncertain";
  transactionHash?: Hex;
  pendingNonceAfterSend?: number;
}

function isSubmitterNonceReservedError(error: unknown): boolean {
  return (
    error instanceof PirateClaimServiceError &&
    error.status === 503 &&
    error.message.includes("submitter nonce is still reserved")
  );
}

function isRetryableNonceContentionError(error: unknown): boolean {
  if (!(error instanceof PirateClaimServiceError) || error.status !== 503) return false;
  return (
    error.message.includes("submitter nonce is still reserved") ||
    error.message.includes("chain pending nonce lags") ||
    error.message.includes("failed to persist signed transaction artifact")
  );
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  if (timeoutMs <= 0) {
    void promise.catch(() => {});
    return { timedOut: true };
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Measured V5 local EVM claimFreeName gas is 336,748 (plain), 344,724 (1 emoji),
 * and 555,741 (longest 63-byte 19-emoji label). 800,000 leaves >40% local headroom
 * for worst-case emoji names; production MegaETH gas limits are measured on 6343 first. */
export const RECOMMENDED_LOCAL_CLAIM_GAS_LIMIT = 800_000n;

export class PirateNameClaimService {
  readonly config: PirateClaimServiceConfig;
  readonly namespaceId: Hex;
  readonly #suggestRateLimit: SuggestRateLimitConfig;
  readonly #suggestHits = new Map<string, number[]>();
  readonly #specialRules = new Map<string, SpecialNameRule>();

  constructor(config: PirateClaimServiceConfig) {
    this.config = config;
    this.namespaceId = sharedNamespaceIdFor(config.tld);
    if (config.authorization.namespaceId !== this.namespaceId) {
      throw new PirateClaimServiceError("namespace_mismatch", 500, "authorization namespaceId differs from tld");
    }
    if (config.gas.gasLimit <= 0n || config.gas.maxFeePerGas <= 0n ||
        config.gas.maxPriorityFeePerGas < 0n || config.gas.maxPriorityFeePerGas > config.gas.maxFeePerGas) {
      throw new PirateClaimServiceError("invalid_gas_config", 500, "invalid EIP-1559 gas bounds");
    }
    const rl = config.suggest?.rateLimit ?? DEFAULT_SUGGEST_RATE_LIMIT;
    if (
      !Number.isSafeInteger(rl.windowMs) ||
      rl.windowMs < 1_000 ||
      rl.windowMs > 3_600_000 ||
      !Number.isSafeInteger(rl.maxRequests) ||
      rl.maxRequests < 1 ||
      rl.maxRequests > 1_000
    ) {
      throw new PirateClaimServiceError("invalid_suggest_config", 500, "invalid suggest rate limit bounds");
    }
    this.#suggestRateLimit = { windowMs: rl.windowMs, maxRequests: rl.maxRequests };
    for (const rawRule of config.specialNameRules ?? []) {
      const label = String(rawRule.label ?? "").trim().toLowerCase();
      const kind = String(rawRule.kind ?? "").trim().toLowerCase();
      if (!isCanonicalSharedLabel(label, 1) || !kind) {
        throw new PirateClaimServiceError("invalid_special_rule", 500, `invalid specialNameRule for ${label || "<empty>"}`);
      }
      this.#specialRules.set(label, { label, kind });
    }
  }

  #checkSpecialNameRule(label: string): { reason: string; kind: string; message: string } | null {
    const rule = this.#specialRules.get(label.trim().toLowerCase());
    if (!rule) return null;
    if (rule.kind === "reserved") {
      return { reason: "name_reserved", kind: "reserved", message: "label is reserved and unavailable" };
    }
    // Open list: any unknown or future special rule kind fails closed as unavailable.
    return {
      reason: "name_unavailable",
      kind: rule.kind,
      message: `label is unavailable under special rule (${rule.kind})`,
    };
  }

  async #readCurrentTokenAndPolicy(opts: SharedV4SourceOptions, label: string): Promise<{
    tokenId: bigint;
    generation: bigint;
    status: number;
    policyRevision: bigint;
    royaltyBps: number;
    block: { number: bigint; hash: Hex; timestamp: bigint };
  }> {
    const v = await verifySharedSourceV4(opts);
    const [[tokenId, generation, status], policy, saleConfig] = await Promise.all([
      v.reader.read(v.source.registry, v.abi, "currentToken", [this.namespaceId, label]) as Promise<readonly [bigint, bigint, number]>,
      v.reader.read(v.source.registry, v.abi, "policy", [this.namespaceId]) as Promise<{ revision: bigint }>,
      v.reader.read(v.source.registry, v.abi, "saleConfig", [this.namespaceId]) as Promise<{ royaltyBps: number | bigint }>,
    ]);
    await v.finish();
    return {
      tokenId,
      generation,
      status,
      policyRevision: policy.revision,
      royaltyBps: Number(saleConfig.royaltyBps),
      block: { number: v.reader.block.number, hash: v.reader.block.hash, timestamp: v.reader.block.timestamp },
    };
  }

  async #findPolicySupersededChild(requestId: Hex, expectedSubjectId?: string): Promise<StoredClaimRow | null> {
    const rel = await this.config.db
      .prepare(
        `SELECT superseded_by_request_id FROM pirate_v4_slot_releases
         WHERE request_id=? AND reason='policy_revision_superseded' LIMIT 1`,
      )
      .bind(requestId)
      .first<{ superseded_by_request_id: Hex }>();
    if (!rel) return null;
    const child = await this.#findById(rel.superseded_by_request_id);
    if (child && expectedSubjectId !== undefined && child.subject_id !== expectedSubjectId) {
      throw new PirateClaimServiceError(
        "name_taken",
        409,
        "label was claimed by another member after policy revision",
      );
    }
    return child;
  }

  async hasRequest(requestId: Hex): Promise<boolean> {
    const row = await this.config.db
      .prepare("SELECT 1 AS found FROM pirate_v4_claims WHERE request_id=? AND namespace_id=? LIMIT 1")
      .bind(requestId, this.namespaceId)
      .first<{ found: number }>();
    return row !== null;
  }

  #enforceSuggestRateLimit(callerKeys: readonly string[]): void {
    const now = this.#nowMs();
    const cutoff = now - this.#suggestRateLimit.windowMs;
    const uniqueKeys = Array.from(new Set(callerKeys.filter((k) => k.length > 0)));
    for (const key of uniqueKeys) {
      const recent = (this.#suggestHits.get(key) ?? []).filter((ts) => ts > cutoff);
      if (recent.length >= this.#suggestRateLimit.maxRequests) {
        const oldest = recent[0]!;
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.#suggestRateLimit.windowMs - now) / 1000));
        this.#suggestHits.set(key, recent);
        throw new PirateClaimServiceError(
          "rate_limited",
          429,
          "too many handle suggestion requests; retry later",
          retryAfterSeconds,
        );
      }
    }
    if (this.#suggestHits.size >= MAX_SUGGEST_RATE_BUCKETS) {
      for (const [k, hits] of this.#suggestHits) {
        const alive = hits.filter((ts) => ts > cutoff);
        if (alive.length === 0) this.#suggestHits.delete(k);
        else this.#suggestHits.set(k, alive);
      }
      while (this.#suggestHits.size >= MAX_SUGGEST_RATE_BUCKETS) {
        const oldestKey = this.#suggestHits.keys().next().value;
        if (oldestKey === undefined) break;
        this.#suggestHits.delete(oldestKey);
      }
    }
    for (const key of uniqueKeys) {
      const recent = (this.#suggestHits.get(key) ?? []).filter((ts) => ts > cutoff);
      recent.push(now);
      this.#suggestHits.set(key, recent);
    }
  }

  #nowMs(): number {
    return (this.config.nowMs ?? Date.now)();
  }

  #decodeEnvelope(row: StoredClaimRow): StoredPreparedEnvelope {
    const parsed = JSON.parse(row.prepared_json);
    if (hashJson(parsed) !== row.prepared_digest) {
      throw new PirateClaimServiceError("service_unavailable", 503, "corrupt stored prepared claim digest");
    }
    return deserializeWithBigInt<StoredPreparedEnvelope>(row.prepared_json);
  }

  async quoteLabel(label: string, recipient?: Address): Promise<PirateClaimQuoteView> {
    const parsedLabel = parseNameLabel(label);
    if (!parsedLabel || parsedLabel.visualLength < 8) {
      throw new PirateClaimServiceError("invalid_label", 422, "eligible free label requires 8-63 visual chars");
    }
    const canonicalLabel = parsedLabel.ascii;
    try {
      const opts = await this.config.sourceOptions();
      const quoted = await quoteScopeClaim(
        opts,
        { tld: this.config.tld, label: canonicalLabel, authorization: this.config.authorization },
        this.config.proofs,
      );
      const q = quoted.snapshot.quote;
      const specialRule = this.#checkSpecialNameRule(canonicalLabel);
      let reason: string | undefined;
      let specialRuleKind: string | undefined;
      if (parsedLabel.visualLength < q.minFreeLabelLength) reason = "invalid_label";
      else if (q.status !== 0 && q.status !== 3) reason = "name_taken";
      else if (
        q.reservedFor !== "0x0000000000000000000000000000000000000000" &&
        (!recipient || getAddress(q.reservedFor) !== getAddress(recipient))
      ) {
        reason = "name_reserved";
      } else if (q.initialPrice === NOT_FOR_SALE) {
        reason = "name_reserved";
        specialRuleKind = specialRule?.kind ?? "reserved";
      } else if (specialRule) {
        reason = specialRule.reason;
        specialRuleKind = specialRule.kind;
      } else if (!q.issuanceEnabled || q.initialPrice !== 0n) reason = "not_free";
      else if (q.namespaceClaimsRemaining === 0n || q.scopeClaimsRemaining === 0n) reason = "budget_exhausted";
      return {
        schema: "pirate.v4-name-quote/1",
        tld: this.config.tld,
        label: canonicalLabel,
        name: `${canonicalLabel}.${this.config.tld}`,
        shownName: formatShownName(canonicalLabel, this.config.tld),
        eligible: reason === undefined,
        ...(reason ? { reason } : {}),
        ...(specialRuleKind ? { specialRuleKind } : {}),
        generation: q.generation.toString(),
        initialPriceAtomic: q.initialPrice.toString(),
        renewalToken: getAddress(q.renewalToken),
        paymentTokenDecimals: quoted.snapshot.paymentTokenDecimals,
        annualRenewalPriceAtomic: q.annualRenewalPrice.toString(),
        royaltyBps: Number(q.royaltyBps),
        minFreeLabelLength: Number(q.minFreeLabelLength),
        namespaceClaimsRemaining: q.namespaceClaimsRemaining.toString(),
        scopeClaimsRemaining: q.scopeClaimsRemaining.toString(),
        blockNumber: quoted.snapshot.block.number.toString(),
        blockHash: quoted.snapshot.block.hash,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  async suggestAvailableLabel(
    recipient?: Address,
    options?: { maxAttempts?: number; generateCandidate?: (attempt: number) => string; callerKey?: string },
  ): Promise<PirateClaimSuggestionView> {
    const rateKeys: string[] = [];
    if (options?.callerKey) rateKeys.push(`subject:${options.callerKey}`);
    if (recipient) rateKeys.push(`recipient:${getAddress(recipient).toLowerCase()}`);
    if (rateKeys.length > 0) this.#enforceSuggestRateLimit(rateKeys);
    const rawMax = options?.maxAttempts ?? this.config.suggest?.maxAttempts ?? 8;
    if (!Number.isSafeInteger(rawMax) || rawMax < 1 || rawMax > 20) {
      throw new PirateClaimServiceError("invalid_suggest_config", 500, "suggest maxAttempts must be between 1 and 20");
    }
    const generate = options?.generateCandidate ?? this.config.suggest?.generateCandidate ?? generateDefaultSuggestedLabel;
    const tried = new Set<string>();
    for (let attempt = 0; attempt < rawMax; attempt++) {
      const candidate = String(generate(attempt) ?? "").trim().toLowerCase();
      if (!isCanonicalSharedLabel(candidate, 8) || tried.has(candidate)) {
        continue;
      }
      tried.add(candidate);
      if (this.#checkSpecialNameRule(candidate)) continue;
      const activeSlot = await this.#findActiveSlot(candidate);
      if (activeSlot) continue;
      const quote = await this.quoteLabel(candidate, recipient);
      if (quote.eligible) {
        return {
          schema: "pirate.v4-name-suggestion/1",
          tld: this.config.tld,
          label: quote.label,
          name: quote.name,
          shownName: quote.shownName,
          quote,
        };
      }
      if (quote.reason === "budget_exhausted") {
        throw new PirateClaimServiceError(
          "suggestion_unavailable",
          503,
          "free name claim budget is exhausted; no label suggestion available",
        );
      }
    }
    throw new PirateClaimServiceError(
      "suggestion_unavailable",
      503,
      `unable to find an available free .${this.config.tld} label within ${rawMax} attempt(s)`,
    );
  }

  async #findByIdempotency(subjectId: string, idempotencyKey: string): Promise<StoredClaimRow | null> {
    return this.config.db
      .prepare("SELECT * FROM pirate_v4_claims WHERE namespace_id=? AND subject_id=? AND idempotency_key=?")
      .bind(this.namespaceId, subjectId, idempotencyKey)
      .first<StoredClaimRow>();
  }

  async #findActiveSlot(label: string): Promise<ActiveSlotRow | null> {
    return this.config.db
      .prepare("SELECT * FROM pirate_v4_active_slots WHERE namespace_id=? AND label=?")
      .bind(this.namespaceId, label)
      .first<ActiveSlotRow>();
  }

  async #findSubjectClaim(subjectId: string): Promise<SubjectClaimRow | null> {
    return this.config.db
      .prepare("SELECT namespace_id, subject_id, request_id, revision FROM pirate_v4_subject_claims WHERE namespace_id=? AND subject_id=?")
      .bind(this.namespaceId, subjectId)
      .first<SubjectClaimRow>();
  }

  async #findRecipientClaim(recipient: Address): Promise<RecipientClaimRow | null> {
    return this.config.db
      .prepare("SELECT namespace_id, recipient, request_id, revision FROM pirate_v4_recipient_claims WHERE namespace_id=? AND recipient=?")
      .bind(this.namespaceId, recipient.toLowerCase())
      .first<RecipientClaimRow>();
  }

  async #findById(requestId: Hex): Promise<StoredClaimRow | null> {
    return this.config.db
      .prepare("SELECT * FROM pirate_v4_claims WHERE request_id=?")
      .bind(requestId)
      .first<StoredClaimRow>();
  }

  async #loadArtifacts(requestId: Hex): Promise<Record<string, string>> {
    const rows = (
      await this.config.db
        .prepare("SELECT kind, payload_json, payload_digest FROM pirate_v4_claim_artifacts WHERE request_id=?")
        .bind(requestId)
        .all<{ kind: string; payload_json: string; payload_digest: Hex }>()
    ).results;
    const map: Record<string, string> = {};
    for (const row of rows) {
      if (hashJson(JSON.parse(row.payload_json)) !== row.payload_digest) {
        throw new PirateClaimServiceError("service_unavailable", 503, "corrupt durable claim artifact");
      }
      map[row.kind] = row.payload_json;
    }
    return map;
  }

  async #validateSignedTxBytes(
    raw: TransactionSerializedEIP1559,
    prepared: PreparedSharedClaimV4,
    grantSignature: Hex,
    expectedNonce: number,
    maxGasWei: bigint,
  ): Promise<StoredSignedTx> {
    if (typeof raw !== "string" || !raw.startsWith("0x02") || raw.length % 2 !== 0) {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "expected EIP-1559 serialized transaction");
    }
    let tx;
    try {
      tx = parseWeb2RegistrationTransaction(raw);
    } catch {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "invalid signed transaction encoding");
    }
    const expectedSender = getAddress(this.config.submitterAddress);
    if (getAddress(prepared.submitter) !== expectedSender) {
      throw new PirateClaimServiceError("authority_changed", 503, "configured submitter differs from scope submitter");
    }
    if (
      tx.type !== "eip1559" ||
      tx.chainId !== prepared.source.chainId ||
      tx.to == null ||
      getAddress(tx.to) !== getAddress(prepared.source.registry) ||
      (tx.value ?? 0n) !== 0n ||
      tx.nonce !== expectedNonce ||
      tx.data === undefined
    ) {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "signed tx envelope does not match prepared claim");
    }
    if (
      tx.gas === undefined ||
      tx.gas <= 0n ||
      tx.gas > this.config.gas.gasLimit ||
      tx.maxFeePerGas === undefined ||
      tx.maxFeePerGas <= 0n ||
      tx.maxFeePerGas > this.config.gas.maxFeePerGas ||
      tx.maxPriorityFeePerGas === undefined ||
      tx.maxPriorityFeePerGas < 0n ||
      tx.maxPriorityFeePerGas > tx.maxFeePerGas ||
      tx.maxPriorityFeePerGas > this.config.gas.maxPriorityFeePerGas ||
      tx.gas * tx.maxFeePerGas > maxGasWei
    ) {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "signed tx gas or fee exceeds reserved bounds");
    }
    const signer = getAddress(await recoverTransactionAddress({ serializedTransaction: raw }));
    if (signer !== expectedSender) {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "signed tx sender mismatch");
    }
    const expectedCalldata = encodeFunctionData({
      abi: sharedRegistryV4Abi,
      functionName: "claimFreeName",
      args: [prepared.claim, grantSignature],
    });
    if (tx.data !== expectedCalldata) {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "signed tx calldata differs from prepared claim");
    }
    const decoded = decodeFunctionData({ abi: sharedRegistryV4Abi, data: tx.data });
    if (decoded.functionName !== "claimFreeName" || decoded.args?.length !== 2) {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "signed tx does not invoke claimFreeName");
    }
    const [claimArg] = decoded.args as readonly [FreeClaimV4, Hex];
    if (hashTypedData(claimTypedDataV4(sharedRegistryV4Abi, prepared.source, claimArg)) !== prepared.requestHash) {
      throw new PirateClaimServiceError("tx_validation_failed", 503, "signed tx claim hash differs from prepared request");
    }
    return { route: "direct", raw, hash: keccak256(raw), sender: expectedSender, nonce: expectedNonce };
  }

  async #evaluateSlotRelease(
    slot: ActiveSlotRow,
    currentQuote: { status: number; generation: bigint },
  ): Promise<SlotSupersedeProof> {
    const priorRow = await this.#findById(slot.request_id);
    if (!priorRow) throw new PirateClaimServiceError("service_unavailable", 503, "active slot references missing claim");
    const envelope = this.#decodeEnvelope(priorRow);
    const artifacts = await this.#loadArtifacts(priorRow.request_id);
    const signed = artifacts.transaction ? (JSON.parse(artifacts.transaction) as StoredSignedTx) : undefined;
    const opts = await this.config.sourceOptions();
    const rec = await reconcileSharedClaimV4(opts, {
      selectionSha256: envelope.selectionSha256,
      prepared: envelope.prepared,
      ...(signed ? { signed } : {}),
    });
    const evidenceDigest = hashJson(JSON.parse(serializeWithBigInt({
      priorRequestId: priorRow.request_id,
      reconciledState: rec.state,
      observedBlockNumber: rec.observedBlock.number.toString(),
      observedBlockHash: rec.observedBlock.hash,
      quoteStatus: currentQuote.status,
      quoteGeneration: currentQuote.generation.toString(),
    })));
    if (rec.state === "expired-unconsumed") {
      return { priorSlot: slot, reason: "expired_unconsumed", evidenceDigest };
    }
    if (rec.state === "consumed" && currentQuote.status === 3 && currentQuote.generation > envelope.prepared.claim.generation) {
      return { priorSlot: slot, reason: "released_generation", evidenceDigest };
    }
    if (rec.state === "pending") {
      const chainState = await this.#readCurrentTokenAndPolicy(opts, priorRow.label);
      if (chainState.policyRevision > envelope.prepared.claim.policyRevision) {
        if (signed) {
          const client = createPublicClient({ transport: http(opts.rpcUrl, { retryCount: 0 }) });
          const txReceipt = await client.request({ method: "eth_getTransactionReceipt", params: [signed.hash] }).catch(() => "unknown");
          const txMempool = await client.request({ method: "eth_getTransactionByHash", params: [signed.hash] }).catch(() => "unknown");
          const receiptSafe =
            txReceipt === null ||
            (typeof txReceipt === "object" && txReceipt !== null && (txReceipt as { status?: string }).status === "0x0");
          const mempoolSafe = txReceipt !== null || txMempool === null;
          if (!receiptSafe || !mempoolSafe) {
            throw new PirateClaimServiceError("name_taken", 409, "label still has an in-flight claim transaction");
          }
        }
        const policyDigest = hashJson(JSON.parse(serializeWithBigInt({
          priorRequestId: priorRow.request_id,
          priorPolicyRevision: envelope.prepared.claim.policyRevision.toString(),
          currentPolicyRevision: chainState.policyRevision.toString(),
          observedBlockHash: chainState.block.hash,
        })));
        return { priorSlot: slot, reason: "policy_revision_superseded", evidenceDigest: policyDigest };
      }
    }
    throw new PirateClaimServiceError("name_taken", 409, "label still has an active or unconfirmed claim reservation");
  }

  async #evaluateAccountClaimRelease(
    kind: "subject" | "recipient",
    priorRequestId: Hex,
    priorRevision: number,
  ): Promise<AccountClaimSupersedeProof> {
    const priorRow = await this.#findById(priorRequestId);
    if (!priorRow) {
      throw new PirateClaimServiceError("service_unavailable", 503, `active ${kind} claim references missing request`);
    }
    const envelope = this.#decodeEnvelope(priorRow);
    const artifacts = await this.#loadArtifacts(priorRow.request_id);
    const signed = artifacts.transaction ? (JSON.parse(artifacts.transaction) as StoredSignedTx) : undefined;
    const opts = await this.config.sourceOptions();
    const rec = await reconcileSharedClaimV4(opts, {
      selectionSha256: envelope.selectionSha256,
      prepared: envelope.prepared,
      ...(signed ? { signed } : {}),
    });
    if (rec.state === "expired-unconsumed") {
      const evidenceDigest = hashJson(JSON.parse(serializeWithBigInt({
        kind,
        priorRequestId: priorRow.request_id,
        reconciledState: rec.state,
        observedBlockNumber: rec.observedBlock.number.toString(),
        observedBlockHash: rec.observedBlock.hash,
      })));
      return { priorRequestId, priorRevision, reason: "expired_unconsumed", evidenceDigest };
    }
    if (rec.state === "consumed") {
      // Allow reclaiming a free name when the member's prior claimed name canonically lapsed
      // (`Status.Released` after 365d + 30d grace) or was superseded by a newer generation.
      const chainState = await this.#readCurrentTokenAndPolicy(opts, priorRow.label);
      if (chainState.status === 3 || chainState.generation > envelope.prepared.claim.generation) {
        const evidenceDigest = hashJson(JSON.parse(serializeWithBigInt({
          kind,
          priorRequestId: priorRow.request_id,
          priorLabel: priorRow.label,
          priorGeneration: envelope.prepared.claim.generation.toString(),
          currentStatus: chainState.status,
          currentGeneration: chainState.generation.toString(),
          observedBlockNumber: chainState.block.number.toString(),
          observedBlockHash: chainState.block.hash,
        })));
        return { priorRequestId, priorRevision, reason: "released_generation", evidenceDigest };
      }
    }
    if (rec.state === "pending") {
      const chainState = await this.#readCurrentTokenAndPolicy(opts, priorRow.label);
      if (chainState.policyRevision > envelope.prepared.claim.policyRevision) {
        if (signed) {
          const client = createPublicClient({ transport: http(opts.rpcUrl, { retryCount: 0 }) });
          const txReceipt = await client.request({ method: "eth_getTransactionReceipt", params: [signed.hash] }).catch(() => "unknown");
          const txMempool = await client.request({ method: "eth_getTransactionByHash", params: [signed.hash] }).catch(() => "unknown");
          const receiptSafe =
            txReceipt === null ||
            (typeof txReceipt === "object" && txReceipt !== null && (txReceipt as { status?: string }).status === "0x0");
          const mempoolSafe = txReceipt !== null || txMempool === null;
          if (!receiptSafe || !mempoolSafe) {
            throw new PirateClaimServiceError("already_claimed", 409, `${kind} still has an in-flight claim transaction`);
          }
        }
        const evidenceDigest = hashJson(JSON.parse(serializeWithBigInt({
          kind,
          priorRequestId: priorRow.request_id,
          priorPolicyRevision: envelope.prepared.claim.policyRevision.toString(),
          currentPolicyRevision: chainState.policyRevision.toString(),
          observedBlockNumber: chainState.block.number.toString(),
          observedBlockHash: chainState.block.hash,
        })));
        return { priorRequestId, priorRevision, reason: "policy_revision_superseded", evidenceDigest };
      }
    }
    throw new PirateClaimServiceError(
      "already_claimed",
      409,
      `${kind} already has an active or settled free claim`,
    );
  }

  async #persistOriginal(
    subject: PirateClaimSubject,
    idempotencyKey: string,
    selectionSha256: string,
    prepared: PreparedSharedClaimV4,
    supersede?: SlotSupersedeProof,
    subjectSupersede?: AccountClaimSupersedeProof,
    recipientSupersede?: AccountClaimSupersedeProof,
    acceptedTerms?: {
      acceptedMaxAnnualRenewalPrice: bigint;
      acceptedRenewalToken: Address;
      acceptedMaxRoyaltyBps: number;
      explicitMaxAnnualRenewalPrice?: bigint;
      explicitRenewalToken?: Address;
      selectAsPrimary?: boolean;
      claimTimeSelectionRevision?: number;
      claimTimeTldEpoch?: number;
      /** For unsigned policy-revision replacement in the same budget bucket: charge only non-negative delta. */
      priorReservedGasWei?: bigint;
    },
  ): Promise<{ row: StoredClaimRow; created: boolean }> {
    const maxGasWei = this.config.gas.gasLimit * this.config.gas.maxFeePerGas;
    const priorReservedGasWei = acceptedTerms?.priorReservedGasWei ?? 0n;
    const budgetDeltaWei = maxGasWei > priorReservedGasWei ? maxGasWei - priorReservedGasWei : 0n;
    const highWaterReservedWei = maxGasWei > priorReservedGasWei ? maxGasWei : priorReservedGasWei;
    const bucket = this.config.gas.budgetBucket;
    const acceptedMaxRoyaltyBps = acceptedTerms?.acceptedMaxRoyaltyBps ?? 0;
    const selectAsPrimary = acceptedTerms?.selectAsPrimary === true;
    const envelope: StoredPreparedEnvelope = {
      selectionSha256,
      prepared,
      acceptedMaxAnnualRenewalPrice: acceptedTerms?.acceptedMaxAnnualRenewalPrice ?? prepared.annualRenewalPrice,
      acceptedRenewalToken: getAddress(acceptedTerms?.acceptedRenewalToken ?? prepared.renewalToken),
      acceptedMaxRoyaltyBps,
      reservedBudgetWei: highWaterReservedWei,
      reservedBudgetBucket: bucket,
      ...(acceptedTerms?.claimTimeTldEpoch !== undefined
        ? { claimTimeTldEpoch: acceptedTerms.claimTimeTldEpoch }
        : {}),
      ...(selectAsPrimary
        ? {
            selectAsPrimary: true,
            claimTimeSelectionRevision: acceptedTerms?.claimTimeSelectionRevision ?? 0,
          }
        : {}),
    };
    const preparedJson = serializeWithBigInt(envelope);
    const preparedDigest = hashJson(JSON.parse(preparedJson));
    const limitWei = this.config.gas.budgetLimitWei.toString();
    const prev = await this.config.db
      .prepare("SELECT limit_wei, reserved_wei, revision FROM pirate_v4_claim_budgets WHERE bucket=?")
      .bind(bucket)
      .first<{ limit_wei: string; reserved_wei: string; revision: number }>();
    if (prev && prev.limit_wei !== limitWei) {
      throw new PirateClaimServiceError("authority_changed", 409, "budget bucket limit changed");
    }
    const used = BigInt(prev?.reserved_wei ?? "0");
    const next = used + budgetDeltaWei;
    if (next > this.config.gas.budgetLimitWei) {
      throw new PirateClaimServiceError("budget_exhausted", 409, "sponsorship gas budget exhausted");
    }
    const nextBudgetRev = (prev?.revision ?? 0) + 1;
    const nowMs = this.#nowMs();
    const gBudget = guardId();
    const gSlot = guardId();
    const gSubject = guardId();
    const gRecipient = guardId();
    const requestId = prepared.claim.requestId;
    const generation = prepared.claim.generation.toString();
    const canonicalRecipient = getAddress(subject.recipient);
    const recipientLower = canonicalRecipient.toLowerCase();

    const canonicalAuthorId =
      subject.authorId && /^0x[0-9a-f]{64}$/i.test(subject.authorId) ? subject.authorId.toLowerCase() : null;
    const stmts: D1PreparedStatement[] = [
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_claims(request_id, namespace_id, community_id, tld, label, generation, recipient, subject_id, author_id,
            idempotency_key, source_sha256, request_hash, prepared_digest, prepared_json, max_gas_wei, created_at_ms)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          requestId, this.namespaceId, prepared.claim.communityId, this.config.tld, prepared.claim.label, generation,
          canonicalRecipient, subject.subjectId, canonicalAuthorId, idempotencyKey, selectionSha256,
          prepared.requestHash, preparedDigest, preparedJson, maxGasWei.toString(), nowMs,
        ),
    ];

    if (supersede) {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_slot_releases(request_id, namespace_id, label, reason, superseded_by_request_id, evidence_digest, released_at_ms)
             VALUES(?,?,?,?,?,?,?)`,
          )
          .bind(
            supersede.priorSlot.request_id, this.namespaceId, prepared.claim.label,
            supersede.reason, requestId, supersede.evidenceDigest, nowMs,
          ),
        this.config.db
          .prepare(
            `UPDATE pirate_v4_active_slots SET request_id=?, generation=?, revision=revision+1, updated_at_ms=?
             WHERE namespace_id=? AND label=? AND request_id=? AND revision=?`,
          )
          .bind(
            requestId, generation, nowMs,
            this.namespaceId, prepared.claim.label, supersede.priorSlot.request_id, supersede.priorSlot.revision,
          ),
      );
    } else {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_active_slots(namespace_id, label, request_id, generation, revision, updated_at_ms)
             VALUES(?,?,?,?,1,?)`,
          )
          .bind(this.namespaceId, prepared.claim.label, requestId, generation, nowMs),
      );
    }

    // Atomic slot CAS guard: aborts and rolls back entire batch if active slot did not land on requestId.
    const expectedSlotRev = supersede ? supersede.priorSlot.revision + 1 : 1;
    stmts.push(
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE WHEN EXISTS(SELECT 1 FROM pirate_v4_active_slots WHERE namespace_id=? AND label=? AND request_id=? AND revision=?) THEN 1 ELSE 0 END`,
        )
        .bind(gSlot, this.namespaceId, prepared.claim.label, requestId, expectedSlotRev),
    );

    // Atomic one-handle-per-subject allowance guard.
    if (subjectSupersede) {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_account_claim_releases(request_id, namespace_id, kind, account_key, reason, superseded_by_request_id, evidence_digest, released_at_ms)
             VALUES(?,?,'subject',?,?,?,?,?)`,
          )
          .bind(
            subjectSupersede.priorRequestId, this.namespaceId, subject.subjectId,
            subjectSupersede.reason, requestId, subjectSupersede.evidenceDigest, nowMs,
          ),
        this.config.db
          .prepare(
            `UPDATE pirate_v4_subject_claims SET request_id=?, revision=revision+1, updated_at_ms=?
             WHERE namespace_id=? AND subject_id=? AND request_id=? AND revision=?`,
          )
          .bind(
            requestId, nowMs,
            this.namespaceId, subject.subjectId, subjectSupersede.priorRequestId, subjectSupersede.priorRevision,
          ),
      );
    } else {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_subject_claims(namespace_id, subject_id, request_id, revision, updated_at_ms)
             VALUES(?,?,?,1,?)`,
          )
          .bind(this.namespaceId, subject.subjectId, requestId, nowMs),
      );
    }
    const expectedSubjectRev = subjectSupersede ? subjectSupersede.priorRevision + 1 : 1;
    stmts.push(
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE WHEN EXISTS(SELECT 1 FROM pirate_v4_subject_claims WHERE namespace_id=? AND subject_id=? AND request_id=? AND revision=?) THEN 1 ELSE 0 END`,
        )
        .bind(gSubject, this.namespaceId, subject.subjectId, requestId, expectedSubjectRev),
    );

    // Atomic one-handle-per-recipient allowance guard.
    if (recipientSupersede) {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_account_claim_releases(request_id, namespace_id, kind, account_key, reason, superseded_by_request_id, evidence_digest, released_at_ms)
             VALUES(?,?,'recipient',?,?,?,?,?)`,
          )
          .bind(
            recipientSupersede.priorRequestId, this.namespaceId, recipientLower,
            recipientSupersede.reason, requestId, recipientSupersede.evidenceDigest, nowMs,
          ),
        this.config.db
          .prepare(
            `UPDATE pirate_v4_recipient_claims SET request_id=?, revision=revision+1, updated_at_ms=?
             WHERE namespace_id=? AND recipient=? AND request_id=? AND revision=?`,
          )
          .bind(
            requestId, nowMs,
            this.namespaceId, recipientLower, recipientSupersede.priorRequestId, recipientSupersede.priorRevision,
          ),
      );
    } else {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_recipient_claims(namespace_id, recipient, request_id, revision, updated_at_ms)
             VALUES(?,?,?,1,?)`,
          )
          .bind(this.namespaceId, recipientLower, requestId, nowMs),
      );
    }
    const expectedRecipientRev = recipientSupersede ? recipientSupersede.priorRevision + 1 : 1;
    stmts.push(
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE WHEN EXISTS(SELECT 1 FROM pirate_v4_recipient_claims WHERE namespace_id=? AND recipient=? AND request_id=? AND revision=?) THEN 1 ELSE 0 END`,
        )
        .bind(gRecipient, this.namespaceId, recipientLower, requestId, expectedRecipientRev),
    );

    if (prev) {
      stmts.push(
        this.config.db
          .prepare(
            `UPDATE pirate_v4_claim_budgets SET reserved_wei=?, revision=revision+1, last_request_id=?
             WHERE bucket=? AND revision=? AND reserved_wei=? AND limit_wei=?`,
          )
          .bind(next.toString(), requestId, bucket, prev.revision, prev.reserved_wei, limitWei),
      );
    } else {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_claim_budgets(bucket, limit_wei, reserved_wei, revision, last_request_id)
             VALUES(?,?,?,1,?)`,
          )
          .bind(bucket, limitWei, next.toString(), requestId),
      );
    }

    // Atomic budget + live TLD enrollment + unsigned-predecessor CAS guards: if UPDATE affected 0 rows,
    // if the TLD was closed/retired/re-enrolled, OR if a policy-superseded predecessor already has a
    // signed transaction artifact, valid=0 rolls back the ENTIRE batch (including budget)!
    const gTld = guardId();
    const gPriorUnsigned = guardId();
    const nsLower = this.namespaceId.toLowerCase();
    const expectedEpochParam = acceptedTerms?.claimTimeTldEpoch ?? null;
    const priorUnsignedReqId =
      supersede?.reason === "policy_revision_superseded" ? supersede.priorSlot.request_id : null;
    stmts.push(
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE
             WHEN EXISTS(SELECT 1 FROM pirate_v4_tlds WHERE lower(namespace_id)=?) THEN
               CASE WHEN ? IS NOT NULL AND EXISTS(
                 SELECT 1 FROM pirate_v4_tlds
                 WHERE lower(namespace_id)=? AND claims_enabled=1 AND retired=0 AND enrollment_epoch=?
               ) THEN 1 ELSE 0 END
             ELSE 1
           END`,
        )
        .bind(gTld, nsLower, expectedEpochParam, nsLower, expectedEpochParam),
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE
             WHEN ? IS NOT NULL AND EXISTS(
               SELECT 1 FROM pirate_v4_claim_artifacts WHERE request_id=? AND kind='transaction'
             ) THEN 0
             ELSE 1
           END`,
        )
        .bind(gPriorUnsigned, priorUnsignedReqId, priorUnsignedReqId),
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE WHEN EXISTS(SELECT 1 FROM pirate_v4_claim_budgets WHERE bucket=? AND revision=? AND reserved_wei=? AND last_request_id=?) THEN 1 ELSE 0 END`,
        )
        .bind(gBudget, bucket, nextBudgetRev, next.toString(), requestId),
      this.config.db
        .prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id IN (?,?,?,?,?,?)")
        .bind(gSlot, gSubject, gRecipient, gBudget, gTld, gPriorUnsigned),
    );

    try {
      await this.config.db.batch(stmts);
    } catch {
      if (priorUnsignedReqId) {
        const priorArtifacts = await this.#loadArtifacts(priorUnsignedReqId);
        if (priorArtifacts.transaction) {
          throw new PirateClaimServiceError(
            "request_conflict",
            409,
            "cannot replace a claim that already has a signed transaction",
          );
        }
      }
      const existing = await this.#findByIdempotency(subject.subjectId, idempotencyKey);
      if (existing) {
        if (existing.label !== prepared.claim.label || getAddress(existing.recipient) !== canonicalRecipient) {
          throw new PirateClaimServiceError("request_conflict", 409, "idempotency key bound to another claim");
        }
        const storedEnvelope = this.#decodeEnvelope(existing);
        const storedTerms = envelopeAcceptedTerms(storedEnvelope);
        if (
          storedTerms.acceptedMaxRoyaltyBps !== acceptedMaxRoyaltyBps ||
          (selectAsPrimary && storedEnvelope.selectAsPrimary !== true) ||
          (acceptedTerms?.explicitMaxAnnualRenewalPrice !== undefined &&
            acceptedTerms.explicitMaxAnnualRenewalPrice !== storedTerms.acceptedMaxAnnualRenewalPrice) ||
          (acceptedTerms?.explicitRenewalToken !== undefined &&
            acceptedTerms.explicitRenewalToken !== storedTerms.acceptedRenewalToken)
        ) {
          throw new PirateClaimServiceError(
            "request_conflict",
            409,
            "idempotency key already bound to different renewal, royalty, or primary-handle terms",
          );
        }
        return { row: existing, created: false };
      }
      const existingSubject = await this.#findSubjectClaim(subject.subjectId);
      if (existingSubject && (!subjectSupersede || existingSubject.request_id !== subjectSupersede.priorRequestId)) {
        throw new PirateClaimServiceError("already_claimed", 409, "subject already has an active or settled free claim");
      }
      const existingRecipient = await this.#findRecipientClaim(canonicalRecipient);
      if (existingRecipient && (!recipientSupersede || existingRecipient.request_id !== recipientSupersede.priorRequestId)) {
        throw new PirateClaimServiceError("already_claimed", 409, "recipient already has an active or settled free claim");
      }
      const latestBudget = await this.config.db
        .prepare("SELECT limit_wei, reserved_wei FROM pirate_v4_claim_budgets WHERE bucket=?")
        .bind(bucket)
        .first<{ limit_wei: string; reserved_wei: string }>();
      if (latestBudget && BigInt(latestBudget.reserved_wei) + budgetDeltaWei > BigInt(latestBudget.limit_wei)) {
        throw new PirateClaimServiceError("budget_exhausted", 409, "sponsorship gas budget exhausted under contention");
      }
      const active = await this.#findActiveSlot(prepared.claim.label);
      if (active && (!supersede || active.request_id !== supersede.priorSlot.request_id)) {
        throw new PirateClaimServiceError("name_taken", 409, "label already has an active original claim");
      }
      const latestTld = await this.config.db
        .prepare("SELECT claims_enabled, retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=? LIMIT 1")
        .bind(nsLower)
        .first<{ claims_enabled: number; retired: number; enrollment_epoch: number }>();
      if (
        latestTld &&
        (latestTld.claims_enabled !== 1 ||
          latestTld.retired !== 0 ||
          expectedEpochParam === null ||
          Number(latestTld.enrollment_epoch) !== expectedEpochParam)
      ) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${this.config.tld}`);
      }
      throw new PirateClaimServiceError("service_unavailable", 503, "claim and budget CAS contention; retry request");
    }
    const saved = await this.#findById(requestId);
    if (!saved) throw new PirateClaimServiceError("service_unavailable", 503, "persisted claim not found");
    return { row: saved, created: true };
  }

  async #ensureGrant(
    row: StoredClaimRow,
    prepared: PreparedSharedClaimV4,
    options?: { beforeSign?: () => Promise<void>; expectedTldEpoch?: number },
  ): Promise<EnsuredGrant | null> {
    const existingArtifacts = await this.#loadArtifacts(row.request_id);
    if (existingArtifacts.grant) {
      return {
        grantSignature: (JSON.parse(existingArtifacts.grant) as { grantSignature: Hex }).grantSignature,
      };
    }
    const key = row.request_id.toLowerCase();
    const inFlight = grantInFlightByRequestId.get(key);
    if (inFlight) {
      return inFlight;
    }
    const run = (async (): Promise<EnsuredGrant | null> => {
      const recheck = await this.#loadArtifacts(row.request_id);
      if (recheck.grant) {
        return {
          grantSignature: (JSON.parse(recheck.grant) as { grantSignature: Hex }).grantSignature,
        };
      }
      const nsLower = this.namespaceId.toLowerCase();
      const expectedEpochParam = options?.expectedTldEpoch ?? null;
      const preGrantTld = await this.config.db
        .prepare("SELECT claims_enabled, retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=? LIMIT 1")
        .bind(nsLower)
        .first<{ claims_enabled: number; retired: number; enrollment_epoch: number }>();
      if (
        preGrantTld &&
        (preGrantTld.claims_enabled !== 1 ||
          preGrantTld.retired !== 0 ||
          expectedEpochParam === null ||
          Number(preGrantTld.enrollment_epoch) !== expectedEpochParam)
      ) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${this.config.tld}`);
      }
      if (options?.beforeSign) {
        await options.beforeSign();
      }
      const typedData = claimTypedDataV4(sharedRegistryV4Abi, prepared.source, prepared.claim);
      const grantSignature = await this.config.signGrant(typedData);
      const recovered = await recoverTypedDataAddress({ ...typedData, signature: grantSignature });
      if (getAddress(recovered) !== getAddress(prepared.grantSigner)) {
        throw new PirateClaimServiceError("issuer_unavailable", 503, "grant signature did not recover scope grantSigner");
      }
      if (getAddress(prepared.grantSigner) === getAddress(this.config.submitterAddress)) {
        throw new PirateClaimServiceError("v4_roles", 503, "grantSigner and submitter must be distinct");
      }
      // Keep the fresh grant in memory until `#ensureSignedTx` commits it atomically
      // inside the SAME SQLite batch as the signed transaction, active nonce, and TLD guard.
      const payload = { requestHash: prepared.requestHash, grantSigner: prepared.grantSigner, grantSignature };
      const json = JSON.stringify(payload);
      return {
        grantSignature,
        pendingGrantArtifact: { json, digest: hashJson(payload) },
      };
    })();
    grantInFlightByRequestId.set(key, run);
    try {
      return await run;
    } finally {
      if (grantInFlightByRequestId.get(key) === run) {
        grantInFlightByRequestId.delete(key);
      }
    }
  }

  async #currentNowSec(opts: SharedV4SourceOptions): Promise<bigint> {
    const fresh = await this.config.sourceOptions();
    const a = (opts.now ?? (() => BigInt(Math.floor(Date.now() / 1000))))();
    const b = (fresh.now ?? (() => BigInt(Math.floor(Date.now() / 1000))))();
    return a > b ? a : b;
  }

  async #findActiveNonce(chainId: number, sender: Address, nonce: number): Promise<ActiveNonceRow | null> {
    return this.config.db
      .prepare(
        `SELECT chain_id, sender, nonce, request_id, transaction_hash, revision
         FROM pirate_v4_active_nonces WHERE chain_id=? AND sender=? AND nonce=?`,
      )
      .bind(chainId, sender.toLowerCase(), String(nonce))
      .first<ActiveNonceRow>();
  }

  async #ensureSignedTx(
    row: StoredClaimRow,
    prepared: PreparedSharedClaimV4,
    grantSignature: Hex,
    opts: SharedV4SourceOptions,
    options?: {
      beforeSign?: () => Promise<void>;
      beforeCommit?: () => Promise<void>;
      expectedTldEpoch?: number;
      pendingGrantArtifact?: PendingGrantArtifact;
    },
  ): Promise<{ signedTx: StoredSignedTx; created: boolean } | null> {
    const maxGasWei = BigInt(row.max_gas_wei);
    const isPastCutoff = (now: bigint) => now >= prepared.submitBy || now >= prepared.claim.deadline;
    const artifacts = await this.#loadArtifacts(row.request_id);
    if (artifacts.transaction) {
      const saved = JSON.parse(artifacts.transaction) as StoredSignedTx;
      const validated = await this.#validateSignedTxBytes(saved.raw, prepared, grantSignature, saved.nonce, maxGasWei);
      return {
        signedTx: {
          ...validated,
          ...(saved.enrollmentEpoch !== undefined ? { enrollmentEpoch: saved.enrollmentEpoch } : {}),
        },
        created: false,
      };
    }
    const beforeSignNow = await this.#currentNowSec(opts);
    if (isPastCutoff(beforeSignNow)) {
      return null;
    }
    const preSignTldRow = await this.config.db
      .prepare("SELECT claims_enabled, retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=? LIMIT 1")
      .bind(this.namespaceId.toLowerCase())
      .first<{ claims_enabled: number; retired: number; enrollment_epoch: number }>();
    const expectedTldEpoch = options?.expectedTldEpoch ?? null;
    if (preSignTldRow) {
      if (
        preSignTldRow.claims_enabled !== 1 ||
        preSignTldRow.retired !== 0 ||
        expectedTldEpoch === null ||
        Number(preSignTldRow.enrollment_epoch) !== expectedTldEpoch
      ) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed or enrollment changed on .${this.config.tld}`);
      }
    }
    if (getAddress(this.config.submitterAddress) !== getAddress(prepared.submitter)) {
      throw new PirateClaimServiceError("authority_changed", 503, "configured submitter differs from scope submitter");
    }
    const client = createPublicClient({ transport: http(opts.rpcUrl, { retryCount: 0 }) });
    const nonce = await client.getTransactionCount({ address: this.config.submitterAddress, blockTag: "pending" });

    // Check active nonce custody so expired signed-but-never-broadcast claims can safely release
    // their unused nonce after canonical expiry while pending or consumed nonces stay locked.
    let nonceSupersede: NonceSupersedeProof | undefined;
    const priorNonce = await this.#findActiveNonce(prepared.source.chainId, this.config.submitterAddress, nonce);
    if (priorNonce) {
      if (priorNonce.request_id === row.request_id) {
        const savedJson = (await this.#loadArtifacts(row.request_id)).transaction;
        if (savedJson) {
          const saved = JSON.parse(savedJson) as StoredSignedTx;
          const validated = await this.#validateSignedTxBytes(saved.raw, prepared, grantSignature, saved.nonce, maxGasWei);
          return { signedTx: validated, created: false };
        }
      }
      const priorClaim = await this.#findById(priorNonce.request_id);
      const priorArtifacts = await this.#loadArtifacts(priorNonce.request_id);
      if (!priorClaim || !priorArtifacts.transaction) {
        throw new PirateClaimServiceError("service_unavailable", 503, "active nonce custody record is incomplete");
      }
      const priorEnv = this.#decodeEnvelope(priorClaim);
      const priorSigned = JSON.parse(priorArtifacts.transaction) as StoredSignedTx;
      const priorRec = await reconcileSharedClaimV4(opts, {
        selectionSha256: priorEnv.selectionSha256,
        prepared: priorEnv.prepared,
        signed: priorSigned,
      });
      let nonceReleaseReason: "expired_unconsumed" | "policy_revision_superseded" = "expired_unconsumed";
      if (priorRec.state === "pending") {
        const supersededChild = await this.#findPolicySupersededChild(priorNonce.request_id);
        if (!supersededChild) {
          throw new PirateClaimServiceError(
            "service_unavailable",
            503,
            "submitter nonce is still reserved by an active pending claim",
          );
        }
        nonceReleaseReason = "policy_revision_superseded";
      }
      if (priorRec.state === "consumed") {
        throw new PirateClaimServiceError(
          "service_unavailable",
          503,
          "chain pending nonce lags behind a canonically consumed claim",
        );
      }
      // Confirmed expired-unconsumed or policy-revision-superseded: require explicit JSON-RPC `null`
      // on BOTH eth_getTransactionReceipt and eth_getTransactionByHash. Any transport/HTTP/timeout error
      // is unknown and MUST fail closed without releasing the nonce reservation.
      let priorReceipt: unknown;
      let priorMempoolTx: unknown;
      try {
        priorReceipt = await client.request({
          method: "eth_getTransactionReceipt",
          params: [priorSigned.hash],
        });
        priorMempoolTx = await client.request({
          method: "eth_getTransactionByHash",
          params: [priorSigned.hash],
        });
      } catch {
        throw new PirateClaimServiceError(
          "service_unavailable",
          503,
          "unable to verify expired prior nonce transaction absence; preserving nonce reservation",
        );
      }
      if (priorReceipt !== null) {
        throw new PirateClaimServiceError(
          "service_unavailable",
          503,
          "expired prior nonce transaction has an on-chain receipt",
        );
      }
      if (priorMempoolTx !== null) {
        throw new PirateClaimServiceError(
          "service_unavailable",
          503,
          "expired prior nonce transaction is still present in mempool",
        );
      }
      nonceSupersede = {
        priorNonce,
        reason: nonceReleaseReason,
        evidenceDigest: hashJson(JSON.parse(serializeWithBigInt(priorRec))),
      };
    }

    // Recheck live eligibility & time cutoff IMMEDIATELY after pending-nonce/prior-nonce RPCs
    // and right before signing so a close, retire, reservation, pause, or policy bump never signs.
    if (options?.beforeSign) {
      await options.beforeSign();
    }
    const preSignNow = await this.#currentNowSec(opts);
    if (isPastCutoff(preSignNow)) {
      return null;
    }

    const data = encodeFunctionData({
      abi: sharedRegistryV4Abi,
      functionName: "claimFreeName",
      args: [prepared.claim, grantSignature],
    });
    const raw = await this.config.signSubmitterTx({
      type: "eip1559",
      chainId: prepared.source.chainId,
      to: prepared.source.registry,
      nonce,
      gas: this.config.gas.gasLimit,
      maxFeePerGas: this.config.gas.maxFeePerGas,
      maxPriorityFeePerGas: this.config.gas.maxPriorityFeePerGas,
      value: 0n,
      data,
    });
    // Validate EVERY signed tx field & signature strictly BEFORE persisting or broadcasting!
    const verified = await this.#validateSignedTxBytes(raw, prepared, grantSignature, nonce, maxGasWei);
    // Re-check live eligibility and strict submission time bound AFTER potentially slow signing
    // right before committing fresh nonce custody to SQLite!
    if (options?.beforeCommit) {
      await options.beforeCommit();
    }
    const afterSignNow = await this.#currentNowSec(opts);
    if (isPastCutoff(afterSignNow)) {
      return null;
    }
    const persistedTx: StoredSignedTx =
      expectedTldEpoch !== null ? { ...verified, enrollmentEpoch: expectedTldEpoch } : verified;
    const json = JSON.stringify(persistedTx);
    const nowMs = this.#nowMs();
    const senderLower = persistedTx.sender.toLowerCase();
    const nonceStr = String(persistedTx.nonce);
    const gNonce = guardId();
    const expectedNonceRev = nonceSupersede ? nonceSupersede.priorNonce.revision + 1 : 1;

    const stmts: D1PreparedStatement[] = [];
    if (options?.pendingGrantArtifact) {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT OR IGNORE INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, created_at_ms)
             VALUES(?,'grant',?,?,?)`,
          )
          .bind(row.request_id, options.pendingGrantArtifact.json, options.pendingGrantArtifact.digest, nowMs),
      );
    }
    stmts.push(
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, chain_id, sender, nonce, transaction_hash, created_at_ms)
           VALUES(?,'transaction',?,?,?,?,?,?,?)`,
        )
        .bind(
          row.request_id, json, hashJson(persistedTx), prepared.source.chainId,
          senderLower, nonceStr, persistedTx.hash, nowMs,
        ),
    );

    if (nonceSupersede) {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_nonce_releases(request_id, chain_id, sender, nonce, prior_transaction_hash, reason, superseded_by_request_id, evidence_digest, released_at_ms)
             VALUES(?,?,?,?,?,?,?,?,?)`,
          )
          .bind(
            nonceSupersede.priorNonce.request_id,
            prepared.source.chainId,
            senderLower,
            nonceStr,
            nonceSupersede.priorNonce.transaction_hash,
            nonceSupersede.reason,
            row.request_id,
            nonceSupersede.evidenceDigest,
            nowMs,
          ),
        this.config.db
          .prepare(
            `UPDATE pirate_v4_active_nonces SET request_id=?, transaction_hash=?, revision=revision+1, updated_at_ms=?
             WHERE chain_id=? AND sender=? AND nonce=? AND request_id=? AND revision=?`,
          )
          .bind(
            row.request_id,
            verified.hash,
            nowMs,
            prepared.source.chainId,
            senderLower,
            nonceStr,
            nonceSupersede.priorNonce.request_id,
            nonceSupersede.priorNonce.revision,
          ),
      );
    } else {
      stmts.push(
        this.config.db
          .prepare(
            `INSERT INTO pirate_v4_active_nonces(chain_id, sender, nonce, request_id, transaction_hash, revision, updated_at_ms)
             VALUES(?,?,?,?,?,1,?)`,
          )
          .bind(prepared.source.chainId, senderLower, nonceStr, row.request_id, verified.hash, nowMs),
      );
    }

    // Atomic nonce + live TLD commitment-boundary CAS guards inside the SAME SQLite BEGIN IMMEDIATE
    // batch as `writeClaimsEnabledWithAudit`: rolls back artifact + active nonce + release if active
    // nonce did not land on this request/tx OR if the TLD was closed, retired, or re-enrolled!
    const gTld = guardId();
    const nsLower = this.namespaceId.toLowerCase();
    stmts.push(
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE
             WHEN EXISTS(SELECT 1 FROM pirate_v4_tlds WHERE lower(namespace_id)=?) THEN
               CASE WHEN ? IS NOT NULL AND EXISTS(
                 SELECT 1 FROM pirate_v4_tlds
                 WHERE lower(namespace_id)=? AND claims_enabled=1 AND retired=0 AND enrollment_epoch=?
               ) THEN 1 ELSE 0 END
             ELSE 1
           END`,
        )
        .bind(gTld, nsLower, expectedTldEpoch, nsLower, expectedTldEpoch),
      this.config.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE WHEN EXISTS(
             SELECT 1 FROM pirate_v4_active_nonces
             WHERE chain_id=? AND sender=? AND nonce=? AND request_id=? AND transaction_hash=? AND revision=?
           ) THEN 1 ELSE 0 END`,
        )
        .bind(gNonce, prepared.source.chainId, senderLower, nonceStr, row.request_id, verified.hash, expectedNonceRev),
      this.config.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id IN (?,?)").bind(gNonce, gTld),
    );

    try {
      await this.config.db.batch(stmts);
      return { signedTx: persistedTx, created: true };
    } catch {
      const winner = (await this.#loadArtifacts(row.request_id)).transaction;
      if (winner) {
        const saved = JSON.parse(winner) as StoredSignedTx;
        const validated = await this.#validateSignedTxBytes(saved.raw, prepared, grantSignature, saved.nonce, maxGasWei);
        return { signedTx: validated, created: false };
      }
      const latestTld = await this.config.db
        .prepare("SELECT claims_enabled, retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=? LIMIT 1")
        .bind(nsLower)
        .first<{ claims_enabled: number; retired: number; enrollment_epoch: number }>();
      if (
        latestTld &&
        (latestTld.claims_enabled !== 1 ||
          latestTld.retired !== 0 ||
          expectedTldEpoch === null ||
          Number(latestTld.enrollment_epoch) !== expectedTldEpoch)
      ) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${this.config.tld}`);
      }
      throw new PirateClaimServiceError("service_unavailable", 503, "failed to persist signed transaction artifact");
    }
  }

  async #broadcastOnly(
    row: StoredClaimRow,
    signedTx: StoredSignedTx,
    prepared: PreparedSharedClaimV4,
    opts: SharedV4SourceOptions,
  ): Promise<boolean> {
    const beforeSendNow = await this.#currentNowSec(opts);
    if (beforeSendNow >= prepared.submitBy || beforeSendNow >= prepared.claim.deadline) {
      return false;
    }
    const client = createPublicClient({ transport: http(opts.rpcUrl, { retryCount: 0 }) });
    let state: "acknowledged" | "unknown" = "unknown";
    try {
      try {
        const sentHash = await client.sendRawTransaction({ serializedTransaction: signedTx.raw });
        if (sentHash.toLowerCase() !== signedTx.hash.toLowerCase()) {
          throw new PirateClaimServiceError("request_conflict", 503, "broadcast hash differed from signed tx");
        }
        state = "acknowledged";
      } catch (sendError) {
        // On retry or concurrent convergence, an already-known or already-mined exact tx may be rejected
        // by sendRawTransaction; check whether the exact transaction is already known on-chain before failing.
        const existingTx = await client.getTransaction({ hash: signedTx.hash }).catch(() => null);
        const existingReceipt = existingTx
          ? null
          : await client.getTransactionReceipt({ hash: signedTx.hash }).catch(() => null);
        if (!existingTx && !existingReceipt) throw sendError;
        state = "acknowledged";
      }
      return true;
    } finally {
      const payload = { transactionHash: signedTx.hash, state };
      const json = JSON.stringify(payload);
      try {
        await this.config.db
          .prepare(
            `INSERT INTO pirate_v4_claim_artifacts(request_id, kind, payload_json, payload_digest, created_at_ms)
             VALUES(?,'broadcast',?,?,?)`,
          )
          .bind(row.request_id, json, hashJson(payload), this.#nowMs())
          .run();
      } catch {
        const existing = (await this.#loadArtifacts(row.request_id)).broadcast;
        if (!existing) {
          throw new PirateClaimServiceError("service_unavailable", 503, "failed to persist broadcast artifact");
        }
      }
    }
  }

  async #waitForReceipt(
    signedTx: StoredSignedTx,
    opts: SharedV4SourceOptions,
    waitOptions?: { timeoutMs?: number; ignoreTimeout?: boolean },
  ): Promise<void> {
    const client = createPublicClient({ transport: http(opts.rpcUrl, { retryCount: 0 }) });
    const timeoutMs = waitOptions?.timeoutMs ?? 60_000;
    const deadlineMs = Date.now() + timeoutMs;
    let consecutiveAbsent = 0;
    while (true) {
      const receiptRemainingMs = deadlineMs - Date.now();
      if (receiptRemainingMs <= 0) break;
      const receiptRace = await raceWithTimeout(
        client
          .request({ method: "eth_getTransactionReceipt", params: [signedTx.hash] })
          .catch(() => undefined),
        receiptRemainingMs,
      );
      if (receiptRace.timedOut) break;
      const receipt = receiptRace.value;
      if (receipt && typeof receipt === "object") {
        const status = (receipt as { status?: string }).status;
        if (status !== "0x1") {
          throw new PirateClaimServiceError("service_unavailable", 503, "claimFreeName transaction reverted");
        }
        if (this.config.afterBroadcast) await this.config.afterBroadcast(signedTx.hash);
        return;
      }
      if (receipt === null) {
        const memRemainingMs = deadlineMs - Date.now();
        if (memRemainingMs <= 0) break;
        const memRace = await raceWithTimeout(
          client
            .request({ method: "eth_getTransactionByHash", params: [signedTx.hash] })
            .catch(() => undefined),
          memRemainingMs,
        );
        if (memRace.timedOut) break;
        if (memRace.value === null) {
          consecutiveAbsent += 1;
          if (consecutiveAbsent >= 2) {
            // Transaction disappeared from the mempool unmined; stop blocking the request
            // so caller gets an honest pending reconciliation and recovery can rebroadcast.
            return;
          }
        } else {
          consecutiveAbsent = 0;
        }
      }
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(250, remaining)));
    }
    if (waitOptions?.ignoreTimeout) {
      return;
    }
    throw new PirateClaimServiceError("service_unavailable", 503, "timed out waiting for claimFreeName receipt");
  }

  async #resignForPolicyRevision(
    row: StoredClaimRow,
    envelope: StoredPreparedEnvelope,
    currentPolicyRevision: bigint,
    subjectId: string,
    resignDepth: number,
    canSend?: () => Promise<boolean> | boolean,
  ): Promise<PirateClaimView> {
    const prepared = envelope.prepared;
    const accepted = envelopeAcceptedTerms(envelope);
    if (resignDepth >= 3) {
      throw new PirateClaimServiceError("authority_changed", 503, "policy revision changed repeatedly during claim");
    }
    if (!isClaimChainPermitted(prepared.source.chainId)) {
      throw new PirateClaimServiceError("chain_not_permitted", 409, "claims are disabled on chain 4326");
    }
    if (canSend && !(await canSend())) {
      throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${this.config.tld}`);
    }
    const tldRow = await this.config.db
      .prepare("SELECT claims_enabled, retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=? LIMIT 1")
      .bind(this.namespaceId.toLowerCase())
      .first<{ claims_enabled: number; retired: number; enrollment_epoch: number }>();
    if (
      tldRow &&
      (tldRow.claims_enabled !== 1 ||
        tldRow.retired !== 0 ||
        envelope.claimTimeTldEpoch === undefined ||
        Number(tldRow.enrollment_epoch) !== envelope.claimTimeTldEpoch)
    ) {
      throw new PirateClaimServiceError("claims_closed", 409, `claims are closed or enrollment changed on .${this.config.tld}`);
    }
    // Never replace or reuse sponsorship once the predecessor already has ANY signed transaction artifact.
    const priorArtifacts = await this.#loadArtifacts(row.request_id);
    if (priorArtifacts.transaction) {
      throw new PirateClaimServiceError(
        "request_conflict",
        409,
        "cannot replace a claim that already has a signed transaction",
      );
    }
    const alreadySuperseded = await this.#findPolicySupersededChild(row.request_id, subjectId);
    if (alreadySuperseded) {
      return this.#drivePersistedClaim(alreadySuperseded, subjectId, resignDepth + 1, { canSend });
    }
    const specialRefusal = this.#checkSpecialNameRule(row.label);
    if (specialRefusal) {
      throw new PirateClaimServiceError(specialRefusal.reason, 409, specialRefusal.message);
    }
    const opts = await this.config.sourceOptions();
    const beforeQuoteNow = await this.#currentNowSec(opts);
    if (beforeQuoteNow >= prepared.submitBy || beforeQuoteNow >= prepared.claim.deadline) {
      throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
    }
    const quoted = await quoteScopeClaim(
      opts,
      { tld: this.config.tld, label: row.label, authorization: this.config.authorization },
      this.config.proofs,
    );
    const afterQuoteNow = await this.#currentNowSec(opts);
    if (afterQuoteNow >= prepared.submitBy || afterQuoteNow >= prepared.claim.deadline) {
      throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
    }
    if (quoted.snapshot.quote.initialPrice === NOT_FOR_SALE) {
      throw new PirateClaimServiceError("name_reserved", 409, "label is reserved and unavailable");
    }
    if (quoted.snapshot.quote.initialPrice > 0n) {
      throw new PirateClaimServiceError("not_free", 409, "label is no longer free-eligible");
    }
    if (getAddress(quoted.snapshot.quote.renewalToken) !== accepted.acceptedRenewalToken) {
      throw new PirateClaimServiceError(
        "renewal_terms_changed",
        409,
        "renewal payment token changed after claim was requested",
      );
    }
    if (quoted.snapshot.quote.annualRenewalPrice > accepted.acceptedMaxAnnualRenewalPrice) {
      throw new PirateClaimServiceError(
        "renewal_price_changed",
        409,
        `annual renewal price ${quoted.snapshot.quote.annualRenewalPrice.toString()} exceeds accepted limit ${accepted.acceptedMaxAnnualRenewalPrice.toString()}`,
      );
    }
    if (Number(quoted.snapshot.quote.royaltyBps) > accepted.acceptedMaxRoyaltyBps) {
      throw new PirateClaimServiceError(
        "royalty_above_max",
        409,
        `royalty ${Number(quoted.snapshot.quote.royaltyBps)} bps exceeds accepted limit ${accepted.acceptedMaxRoyaltyBps} bps`,
      );
    }
    const recipient = getAddress(row.recipient);
    const [activeSlot, activeSubject, activeRecipient] = await Promise.all([
      this.#findActiveSlot(row.label),
      this.#findSubjectClaim(row.subject_id),
      this.#findRecipientClaim(recipient),
    ]);
    if (!activeSlot || activeSlot.request_id !== row.request_id) {
      const child = await this.#findPolicySupersededChild(row.request_id, subjectId);
      if (child) return this.#drivePersistedClaim(child, subjectId, resignDepth + 1, { canSend });
      throw new PirateClaimServiceError("name_taken", 409, "label reservation moved while re-signing for policy revision");
    }
    const evidenceDigest = hashJson(JSON.parse(serializeWithBigInt({
      priorRequestId: row.request_id,
      priorPolicyRevision: prepared.claim.policyRevision.toString(),
      newPolicyRevision: currentPolicyRevision.toString(),
      observedBlockHash: quoted.snapshot.block.hash,
    })));
    const slotSupersede: SlotSupersedeProof = {
      priorSlot: activeSlot,
      reason: "policy_revision_superseded",
      evidenceDigest,
    };
    const subjectSupersede: AccountClaimSupersedeProof | undefined =
      activeSubject && activeSubject.request_id === row.request_id
        ? { priorRequestId: row.request_id, priorRevision: activeSubject.revision, reason: "policy_revision_superseded", evidenceDigest }
        : undefined;
    const recipientSupersede: AccountClaimSupersedeProof | undefined =
      activeRecipient && activeRecipient.request_id === row.request_id
        ? { priorRequestId: row.request_id, priorRevision: activeRecipient.revision, reason: "policy_revision_superseded", evidenceDigest }
        : undefined;
    const derivedKey = `re_${createHash("sha256")
      .update(`${row.idempotency_key}|pr|${currentPolicyRevision.toString()}`)
      .digest("hex")
      .slice(0, 32)}`;
    const newRequestId = `0x${randomBytes(32).toString("hex")}` as Hex;
    const rawNextPrepared = prepareSharedClaimV4(
      sharedRegistryV4Abi,
      quoted.preparationSource,
      quoted.snapshot,
      quoted.authorization,
      { requestId: newRequestId, label: row.label, recipient },
      quoted.observedAt,
      this.config.timing,
    );
    // Never extend a policy-superseded replacement past the original request's submitBy or deadline.
    const cappedDeadline =
      rawNextPrepared.claim.deadline < prepared.claim.deadline
        ? rawNextPrepared.claim.deadline
        : prepared.claim.deadline;
    const rawCappedSubmitBy =
      rawNextPrepared.submitBy < prepared.submitBy
        ? rawNextPrepared.submitBy
        : prepared.submitBy;
    const cappedSubmitBy = rawCappedSubmitBy < cappedDeadline ? rawCappedSubmitBy : cappedDeadline;
    if (
      afterQuoteNow >= cappedSubmitBy ||
      afterQuoteNow >= cappedDeadline ||
      rawNextPrepared.claim.issuedAt > cappedDeadline
    ) {
      throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
    }
    const cappedClaim = Object.freeze({
      ...rawNextPrepared.claim,
      deadline: cappedDeadline,
    });
    const nextPrepared: PreparedSharedClaimV4 = Object.freeze({
      ...rawNextPrepared,
      claim: cappedClaim,
      requestHash: hashTypedData(claimTypedDataV4(sharedRegistryV4Abi, rawNextPrepared.source, cappedClaim)),
      submitBy: cappedSubmitBy,
    });
    // Compute high-water-mark reserved sponsorship wei in the SAME budget bucket across the unsigned
    // replacement chain (checking both envelope.reservedBudgetWei and ancestor rows as fallback).
    const currentBucketLower = this.config.gas.budgetBucket.toLowerCase();
    let highWaterReservedWei = 0n;
    const absorbRowHighWater = (candidateRow: StoredClaimRow, candidateEnv: StoredPreparedEnvelope): void => {
      if (
        candidateEnv.reservedBudgetBucket !== undefined &&
        candidateEnv.reservedBudgetBucket.toLowerCase() !== currentBucketLower
      ) {
        return;
      }
      const fromEnv = candidateEnv.reservedBudgetWei ?? 0n;
      const fromRow = BigInt(candidateRow.max_gas_wei);
      const best = fromEnv > fromRow ? fromEnv : fromRow;
      if (best > highWaterReservedWei) {
        highWaterReservedWei = best;
      }
    };
    absorbRowHighWater(row, envelope);
    let cursorRequestId = row.request_id;
    for (let hop = 0; hop < 10; hop++) {
      const parentRel = await this.config.db
        .prepare(
          `SELECT request_id FROM pirate_v4_slot_releases
           WHERE superseded_by_request_id=? AND reason='policy_revision_superseded'
           ORDER BY released_at_ms DESC LIMIT 1`,
        )
        .bind(cursorRequestId)
        .first<{ request_id: Hex }>();
      if (!parentRel) break;
      const parentRow = await this.#findById(parentRel.request_id);
      if (!parentRow) break;
      const parentArtifacts = await this.#loadArtifacts(parentRow.request_id);
      if (parentArtifacts.transaction) {
        throw new PirateClaimServiceError(
          "request_conflict",
          409,
          "cannot reuse reservation from a predecessor that already has a signed transaction",
        );
      }
      absorbRowHighWater(parentRow, this.#decodeEnvelope(parentRow));
      cursorRequestId = parentRow.request_id;
    }

    // Carry the member's original accepted renewal limit, royalty ceiling, primary-choice intent,
    // and existing high-water-mark sponsor gas reservation unchanged (charging only non-negative deltaWei).
    const { row: newRow } = await this.#persistOriginal(
      { subjectId: row.subject_id, ...(row.author_id ? { authorId: row.author_id } : {}), recipient },
      derivedKey,
      quoted.selectionSha256,
      nextPrepared,
      slotSupersede,
      subjectSupersede,
      recipientSupersede,
      {
        ...accepted,
        priorReservedGasWei: highWaterReservedWei,
        ...(envelope.claimTimeTldEpoch !== undefined
          ? { claimTimeTldEpoch: envelope.claimTimeTldEpoch }
          : {}),
        ...(envelope.selectAsPrimary === true
          ? {
              selectAsPrimary: true,
              claimTimeSelectionRevision: envelope.claimTimeSelectionRevision ?? 0,
            }
          : {}),
      },
    );
    return this.#drivePersistedClaim(newRow, subjectId, resignDepth + 1, { canSend });
  }

  /** Execute or resume a persisted original claim using ONLY its stored PreparedSharedClaimV4.
   * When `originalRowOnly` is true (authenticated member `POST /claims/:requestId/resume`),
   * NEVER creates a replacement claim, NEVER reserves extra gas, and NEVER extends past `submitBy`;
   * instead revalidates chain!=4326, live TLD state, special rules, on-chain authority/scope,
   * policy revision & terms, and strict `now < submitBy` immediately before grant signing,
   * submitter tx signing, nonce-custody commit, and broadcast. */
  async #drivePersistedClaim(
    row: StoredClaimRow,
    subjectId: string,
    resignDepth = 0,
    driveOptions?: {
      triggerContentionRecovery?: boolean;
      retryDelaysMs?: readonly number[];
      originalRowOnly?: boolean;
      receiptWaitTimeoutMs?: number;
      canSend?: () => Promise<boolean> | boolean;
    },
  ): Promise<PirateClaimView> {
    const originalRowOnly = driveOptions?.originalRowOnly === true;
    let activeRow = row;
    if (!originalRowOnly) {
      for (let hop = 0; hop < 5; hop++) {
        const child = await this.#findPolicySupersededChild(activeRow.request_id, subjectId);
        if (!child) break;
        activeRow = child;
      }
    }

    const envelope = this.#decodeEnvelope(activeRow);
    const prepared = envelope.prepared;
    if (!isClaimChainPermitted(prepared.source.chainId)) {
      throw new PirateClaimServiceError("chain_not_permitted", 409, "claims are disabled on chain 4326");
    }
    const opts = await this.config.sourceOptions();
    const artifacts = await this.#loadArtifacts(activeRow.request_id);
    const existingSigned = artifacts.transaction ? (JSON.parse(artifacts.transaction) as StoredSignedTx) : undefined;

    // Reconcile first so already-consumed or confirmed expired-unconsumed originals never re-sign or re-send.
    const precheck = await reconcileSharedClaimV4(opts, {
      selectionSha256: envelope.selectionSha256,
      prepared,
      ...(existingSigned ? { signed: existingSigned } : {}),
    });
    if (precheck.state === "consumed" || precheck.state === "expired-unconsumed") {
      return this.reconcileClaim(activeRow.request_id, subjectId);
    }

    // Never resend an already-signed row from ANY HTTP retry (ordinary POST or POST .../resume):
    // dropped-tx rebroadcast is owned strictly by the validated signed-only worker.
    if (existingSigned) {
      return this.reconcileClaim(activeRow.request_id, subjectId);
    }

    const accepted = envelopeAcceptedTerms(envelope);
    const assertPreCommitEligible = async (): Promise<void> => {
      if (!isClaimChainPermitted(prepared.source.chainId)) {
        throw new PirateClaimServiceError("chain_not_permitted", 409, "claims are disabled on chain 4326");
      }
      const checkNow = await this.#currentNowSec(opts);
      if (checkNow >= prepared.submitBy || checkNow >= prepared.claim.deadline) {
        throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
      }
      if (driveOptions?.canSend && !(await driveOptions.canSend())) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${this.config.tld}`);
      }
      const specialRefusal = this.#checkSpecialNameRule(activeRow.label);
      if (specialRefusal) {
        throw new PirateClaimServiceError(specialRefusal.reason, 409, specialRefusal.message);
      }
      const freshOpts = await this.config.sourceOptions();
      const quoted = await quoteScopeClaim(
        freshOpts,
        { tld: this.config.tld, label: activeRow.label, authorization: this.config.authorization },
        this.config.proofs,
      );
      const q = quoted.snapshot.quote;
      if (q.initialPrice === NOT_FOR_SALE) {
        throw new PirateClaimServiceError("name_reserved", 409, "label is reserved and unavailable");
      }
      if (q.initialPrice > 0n) {
        throw new PirateClaimServiceError("not_free", 409, "label is no longer free-eligible");
      }
      if (
        q.reservedFor !== "0x0000000000000000000000000000000000000000" &&
        getAddress(q.reservedFor) !== getAddress(activeRow.recipient)
      ) {
        throw new PirateClaimServiceError("name_reserved", 409, "label is reserved for another recipient");
      }
      if ((q.status !== 0 && q.status !== 3) || q.generation !== prepared.claim.generation) {
        throw new PirateClaimServiceError("name_taken", 409, "label is no longer available for this claim");
      }
      if (
        q.policyRevision !== prepared.claim.policyRevision ||
        q.authorityRevision !== prepared.claim.authorityRevision ||
        q.scopeRevision !== prepared.claim.scopeRevision ||
        q.scopeAuthorizationHash.toLowerCase() !== prepared.claim.scopeAuthorizationHash.toLowerCase()
      ) {
        throw new PirateClaimServiceError("policy_changed", 409, "namespace policy or authority changed; cannot resume original claim");
      }
      if (!q.issuanceEnabled) {
        throw new PirateClaimServiceError("claims_closed", 409, "namespace issuance is disabled");
      }
      if (getAddress(q.renewalToken) !== accepted.acceptedRenewalToken) {
        throw new PirateClaimServiceError("renewal_terms_changed", 409, "renewal payment token changed");
      }
      if (q.annualRenewalPrice > accepted.acceptedMaxAnnualRenewalPrice) {
        throw new PirateClaimServiceError("renewal_price_changed", 409, "annual renewal price exceeds accepted limit");
      }
      if (Number(q.royaltyBps) > accepted.acceptedMaxRoyaltyBps || Number(prepared.royaltyBps) > accepted.acceptedMaxRoyaltyBps) {
        throw new PirateClaimServiceError("royalty_above_max", 409, "royalty exceeds accepted limit");
      }
      // Recheck live TLD open state AND strict clock cutoff AFTER the awaited quote finishes
      // so a TLD close or clock tick reaching submitBy during the quote RPC aborts immediately
      // before signGrant, signSubmitterTx, or SQLite nonce commit.
      if (driveOptions?.canSend && !(await driveOptions.canSend())) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${this.config.tld}`);
      }
      const postQuoteNow = await this.#currentNowSec(opts);
      if (postQuoteNow >= prepared.submitBy || postQuoteNow >= prepared.claim.deadline) {
        throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
      }
    };

    const nowSec = await this.#currentNowSec(opts);
    if (originalRowOnly) {
      await assertPreCommitEligible();
    } else {
      if (nowSec >= prepared.submitBy || nowSec >= prepared.claim.deadline) {
        // Never replace, sign, or send an ordinary request at or past its original submitBy/deadline.
        return this.reconcileClaim(activeRow.request_id, subjectId);
      }
      // If an operator batch (e.g. reserved names or royalty update) raised on-chain policy.revision
      // while this grant was pending, the old grant can never verify on chain — re-quote and re-sign
      // automatically ONLY for explicit POST /claims same-key requests (never for original-row-only resume),
      // and ONLY when the TLD is still open, before the original submitBy, and on the exact original enrollment epoch.
      const chainCheck = await this.#readCurrentTokenAndPolicy(opts, activeRow.label);
      if (chainCheck.royaltyBps > accepted.acceptedMaxRoyaltyBps || Number(prepared.royaltyBps) > accepted.acceptedMaxRoyaltyBps) {
        throw new PirateClaimServiceError(
          "royalty_above_max",
          409,
          `royalty ${Math.max(chainCheck.royaltyBps, Number(prepared.royaltyBps))} bps exceeds accepted limit ${accepted.acceptedMaxRoyaltyBps} bps`,
        );
      }
      if (chainCheck.policyRevision > prepared.claim.policyRevision) {
        return this.#resignForPolicyRevision(
          activeRow,
          envelope,
          chainCheck.policyRevision,
          subjectId,
          resignDepth,
          driveOptions?.canSend,
        );
      }
      await assertPreCommitEligible();
    }

    if (nowSec >= prepared.submitBy || nowSec >= prepared.claim.deadline) {
      // At or past submitBy or deadline: do not sign or send late; return honest reconciliation view.
      return this.reconcileClaim(activeRow.request_id, subjectId);
    }

    const ensuredGrant = await this.#ensureGrant(activeRow, prepared, {
      beforeSign: assertPreCommitEligible,
      ...(envelope.claimTimeTldEpoch !== undefined ? { expectedTldEpoch: envelope.claimTimeTldEpoch } : {}),
    });
    if (!ensuredGrant) {
      if (originalRowOnly) {
        throw new PirateClaimServiceError("claims_closed", 409, "claim is no longer eligible to resume");
      }
      return this.reconcileClaim(activeRow.request_id, subjectId);
    }
    const { grantSignature, pendingGrantArtifact } = ensuredGrant;
    if (!existingSigned) {
      const afterGrantNow = await this.#currentNowSec(opts);
      if (afterGrantNow >= prepared.submitBy || afterGrantNow >= prepared.claim.deadline) {
        if (originalRowOnly) {
          throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
        }
        return this.reconcileClaim(activeRow.request_id, subjectId);
      }
    }

    // Hold the submitter lock ONLY for nonce acquisition + sendRawTransaction so mempool-accepted
    // transactions release the queue immediately; contention backoff, recovery triggers, and receipt
    // confirmation run strictly outside the lock.
    const retryDelays = driveOptions?.retryDelaysMs ?? NONCE_CONTENTION_RETRY_DELAYS_MS;
    const triggerContentionRecovery = driveOptions?.triggerContentionRecovery ?? true;
    let contentionRecoveryTriggered = false;
    const broadcastResult = await (async (): Promise<StoredSignedTx | { resigned: PirateClaimView } | null> => {
      try {
        let acceptedTx: StoredSignedTx | null = null;
        for (let attempt = 0; ; attempt++) {
          try {
            acceptedTx = await withSubmitterLock(prepared.source.chainId, this.config.submitterAddress, async () => {
              const ensured = await this.#ensureSignedTx(activeRow, prepared, grantSignature, opts, {
                beforeSign: assertPreCommitEligible,
                beforeCommit: assertPreCommitEligible,
                ...(pendingGrantArtifact ? { pendingGrantArtifact } : {}),
                ...(envelope.claimTimeTldEpoch !== undefined
                  ? { expectedTldEpoch: envelope.claimTimeTldEpoch }
                  : {}),
              });
              if (!ensured) {
                if (originalRowOnly) {
                  const lockNow = await this.#currentNowSec(opts);
                  if (lockNow >= prepared.submitBy || lockNow >= prepared.claim.deadline) {
                    throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
                  }
                  throw new PirateClaimServiceError("claims_closed", 409, "claim is no longer eligible to resume");
                }
                return null;
              }
              const { signedTx, created } = ensured;
              if (!created) {
                // Another caller already won the atomic SQLite signed-tx + nonce commit:
                // converge immediately without resending or blocking in #waitForReceipt.
                return null;
              }
              // Commitment boundary already won inside #ensureSignedTx's atomic SQLite batch:
              // send immediately before strict now < submitBy WITHOUT another quote or claimsEnabled check.
              const sent = await this.#broadcastOnly(activeRow, signedTx, prepared, opts);
              if (!sent && originalRowOnly) {
                throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
              }
              return sent ? signedTx : null;
            });
            break;
          } catch (nonceErr) {
            if (triggerContentionRecovery && !contentionRecoveryTriggered && isSubmitterNonceReservedError(nonceErr)) {
              contentionRecoveryTriggered = true;
              this.config.onSubmitterNonceContention?.();
            }
            if (!isRetryableNonceContentionError(nonceErr) || attempt >= retryDelays.length) {
              throw nonceErr;
            }
            const checkNow = await this.#currentNowSec(opts);
            if (checkNow >= prepared.submitBy || checkNow >= prepared.claim.deadline) {
              if (originalRowOnly) {
                throw new PirateClaimServiceError("claim_expired", 409, "claim submission window elapsed");
              }
              acceptedTx = null;
              break;
            }
            await new Promise((r) => setTimeout(r, retryDelays[attempt]!));
          }
        }
        if (acceptedTx) {
          await this.#waitForReceipt(acceptedTx, opts, {
            timeoutMs: driveOptions?.receiptWaitTimeoutMs ?? 60_000,
          });
        }
        return acceptedTx;
      } catch (broadcastErr: unknown) {
        if (!originalRowOnly) {
          // Reload predecessor artifacts: if a signed transaction already exists (including after a
          // mined 0x0 revert), NEVER replace or reuse its spent sponsorship allowance.
          const latestArtifacts = await this.#loadArtifacts(activeRow.request_id);
          if (!latestArtifacts.transaction) {
            const afterFailOpts = await this.config.sourceOptions();
            const failNow = await this.#currentNowSec(afterFailOpts);
            const postFailState =
              failNow < prepared.submitBy && failNow < prepared.claim.deadline
                ? await this.#readCurrentTokenAndPolicy(afterFailOpts, activeRow.label).catch(() => null)
                : null;
            if (postFailState && postFailState.policyRevision > prepared.claim.policyRevision) {
              return {
                resigned: await this.#resignForPolicyRevision(
                  activeRow,
                  envelope,
                  postFailState.policyRevision,
                  subjectId,
                  resignDepth,
                  driveOptions?.canSend,
                ),
              };
            }
          }
        }
        throw broadcastErr;
      }
    })();
    if (broadcastResult && typeof broadcastResult === "object" && "resigned" in broadcastResult) {
      return broadcastResult.resigned;
    }
    return this.reconcileClaim(activeRow.request_id, subjectId);
  }

  /** Inspect one blocking active-nonce claim owned by THIS TLD service under the submitter lock.
   * If and only if the active nonce is still owned by this claim, the claim is not superseded or past
   * submitBy, stored signed bytes & terms & gas bounds validate, chain 4326 is refused, live TLD state
   * permits sends, and BOTH receipt and mempool tx are explicitly null on RPC, rebroadcasts the identical
   * stored signed bytes and rereads pending nonce.
   * Never releases or replaces the nonce on uncertainty, never waits for receipts under the lock, and
   * never nests the claim driver inside the lock. */
  async recoverActiveNonceClaim(
    requestId: Hex,
    expectedNonce: number,
    expectedTxHash: Hex,
    options?: { canSend?: (expectedEnrollmentEpoch?: number) => Promise<boolean> | boolean },
  ): Promise<RecoverActiveNonceClaimResult> {
    const row = await this.#findById(requestId);
    if (!row || row.namespace_id.toLowerCase() !== this.namespaceId.toLowerCase()) {
      return { outcome: "skipped" };
    }
    let envelope: StoredPreparedEnvelope;
    try {
      envelope = this.#decodeEnvelope(row);
    } catch {
      return { outcome: "skipped" };
    }
    const prepared = envelope.prepared;
    if (getAddress(prepared.submitter) !== getAddress(this.config.submitterAddress)) {
      return { outcome: "skipped" };
    }
    const normalizedExpectedHash = expectedTxHash.toLowerCase();

    return withSubmitterLock(prepared.source.chainId, this.config.submitterAddress, async () => {
      const activeNonce = await this.#findActiveNonce(
        prepared.source.chainId,
        this.config.submitterAddress,
        expectedNonce,
      );
      if (
        !activeNonce ||
        activeNonce.request_id !== row.request_id ||
        activeNonce.transaction_hash.toLowerCase() !== normalizedExpectedHash
      ) {
        return { outcome: "skipped" };
      }

      const [slotRelease, nonceRelease, activeSlot] = await Promise.all([
        this.config.db
          .prepare("SELECT 1 AS found FROM pirate_v4_slot_releases WHERE request_id=? LIMIT 1")
          .bind(row.request_id)
          .first<{ found: number }>(),
        this.config.db
          .prepare("SELECT 1 AS found FROM pirate_v4_nonce_releases WHERE request_id=? LIMIT 1")
          .bind(row.request_id)
          .first<{ found: number }>(),
        this.#findActiveSlot(row.label),
      ]);
      if (slotRelease || nonceRelease || !activeSlot || activeSlot.request_id !== row.request_id) {
        return { outcome: "superseded", transactionHash: expectedTxHash };
      }

      let artifacts: Record<string, string>;
      try {
        artifacts = await this.#loadArtifacts(row.request_id);
      } catch {
        return { outcome: "skipped" };
      }
      if (!artifacts.grant || !artifacts.transaction) {
        return { outcome: "skipped" };
      }

      let grantSignature: Hex;
      let savedTx: StoredSignedTx;
      let validatedTx: StoredSignedTx;
      try {
        grantSignature = (JSON.parse(artifacts.grant) as { grantSignature: Hex }).grantSignature;
        const typedData = claimTypedDataV4(sharedRegistryV4Abi, prepared.source, prepared.claim);
        const recoveredGrantSigner = await recoverTypedDataAddress({ ...typedData, signature: grantSignature });
        if (
          getAddress(recoveredGrantSigner) !== getAddress(prepared.grantSigner) ||
          getAddress(prepared.grantSigner) === getAddress(this.config.submitterAddress)
        ) {
          return { outcome: "skipped" };
        }
        savedTx = JSON.parse(artifacts.transaction) as StoredSignedTx;
        if (
          savedTx.nonce !== expectedNonce ||
          savedTx.hash.toLowerCase() !== normalizedExpectedHash ||
          keccak256(savedTx.raw).toLowerCase() !== normalizedExpectedHash
        ) {
          return { outcome: "skipped" };
        }
        validatedTx = await this.#validateSignedTxBytes(
          savedTx.raw,
          prepared,
          grantSignature,
          savedTx.nonce,
          BigInt(row.max_gas_wei),
        );
        if (validatedTx.hash.toLowerCase() !== normalizedExpectedHash) {
          return { outcome: "skipped" };
        }
      } catch {
        return { outcome: "skipped" };
      }

      let opts: SharedV4SourceOptions;
      try {
        opts = await this.config.sourceOptions();
      } catch (err) {
        if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") throw err;
        return { outcome: "uncertain", transactionHash: validatedTx.hash };
      }

      let rec: Awaited<ReturnType<typeof reconcileSharedClaimV4>>;
      try {
        rec = await reconcileSharedClaimV4(opts, {
          selectionSha256: envelope.selectionSha256,
          prepared,
          signed: validatedTx,
        });
      } catch (err) {
        if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") throw err;
        return { outcome: "uncertain", transactionHash: validatedTx.hash };
      }
      if (rec.state === "consumed") {
        return { outcome: "settled", transactionHash: validatedTx.hash };
      }
      if (rec.state === "expired-unconsumed") {
        return { outcome: "expired", transactionHash: validatedTx.hash };
      }

      // Never rebroadcast on a disallowed chain, on a retired/re-enrolled TLD, or when canSend refuses
      // (local claims_enabled = 0 closure is allowed for already-committed bytes so other open TLDs
      // sharing this submitter are never jammed by a lost tx from a closed TLD).
      if (!isClaimChainPermitted(prepared.source.chainId)) {
        return { outcome: "skipped", transactionHash: validatedTx.hash };
      }
      const expectedEnrollmentEpoch = savedTx.enrollmentEpoch ?? envelope.claimTimeTldEpoch;
      const checkEnrollmentEpochUnchanged = async (): Promise<boolean> => {
        const tldEpochRow = await this.config.db
          .prepare("SELECT retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=? LIMIT 1")
          .bind(this.namespaceId.toLowerCase())
          .first<{ retired: number; enrollment_epoch: number }>();
        if (!tldEpochRow) return true;
        if (tldEpochRow.retired !== 0) return false;
        if (expectedEnrollmentEpoch === undefined) return false;
        return Number(tldEpochRow.enrollment_epoch) === expectedEnrollmentEpoch;
      };
      if (!(await checkEnrollmentEpochUnchanged())) {
        return { outcome: "skipped", transactionHash: validatedTx.hash };
      }
      if (options?.canSend && !(await options.canSend(expectedEnrollmentEpoch))) {
        return { outcome: "skipped", transactionHash: validatedTx.hash };
      }

      const nowSec = await this.#currentNowSec(opts);
      if (nowSec >= prepared.submitBy || nowSec >= prepared.claim.deadline) {
        return { outcome: "expired", transactionHash: validatedTx.hash };
      }

      if (this.#checkSpecialNameRule(row.label)) {
        return { outcome: "skipped", transactionHash: validatedTx.hash };
      }

      const accepted = envelopeAcceptedTerms(envelope);
      let quoted: Awaited<ReturnType<typeof quoteScopeClaim>>;
      try {
        quoted = await quoteScopeClaim(
          opts,
          { tld: this.config.tld, label: row.label, authorization: this.config.authorization },
          this.config.proofs,
        );
      } catch (err) {
        if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") throw err;
        return { outcome: "uncertain", transactionHash: validatedTx.hash };
      }
      const q = quoted.snapshot.quote;
      if (
        (q.status !== 0 && q.status !== 3) ||
        q.generation !== prepared.claim.generation ||
        q.policyRevision !== prepared.claim.policyRevision ||
        q.authorityRevision !== prepared.claim.authorityRevision ||
        q.scopeRevision !== prepared.claim.scopeRevision ||
        q.scopeAuthorizationHash.toLowerCase() !== prepared.claim.scopeAuthorizationHash.toLowerCase() ||
        !q.issuanceEnabled ||
        q.initialPrice !== 0n ||
        (q.reservedFor !== "0x0000000000000000000000000000000000000000" &&
          getAddress(q.reservedFor) !== getAddress(row.recipient)) ||
        getAddress(q.renewalToken) !== accepted.acceptedRenewalToken ||
        q.annualRenewalPrice > accepted.acceptedMaxAnnualRenewalPrice ||
        Number(q.royaltyBps) > accepted.acceptedMaxRoyaltyBps ||
        Number(prepared.royaltyBps) > accepted.acceptedMaxRoyaltyBps
      ) {
        return { outcome: "skipped", transactionHash: validatedTx.hash };
      }

      const client = createPublicClient({ transport: http(opts.rpcUrl, { retryCount: 0 }) });
      let txReceipt: unknown;
      let txMempool: unknown;
      try {
        txReceipt = await client.request({
          method: "eth_getTransactionReceipt",
          params: [validatedTx.hash],
        });
        txMempool = await client.request({
          method: "eth_getTransactionByHash",
          params: [validatedTx.hash],
        });
      } catch {
        // Never release or replace the nonce on RPC or state uncertainty.
        return { outcome: "uncertain", transactionHash: validatedTx.hash };
      }
      if (txReceipt !== null || txMempool !== null) {
        return { outcome: "already_present", transactionHash: validatedTx.hash };
      }

      if (!(await checkEnrollmentEpochUnchanged())) {
        return { outcome: "skipped", transactionHash: validatedTx.hash };
      }
      if (options?.canSend && !(await options.canSend(expectedEnrollmentEpoch))) {
        return { outcome: "skipped", transactionHash: validatedTx.hash };
      }
      // Recheck strict cutoff AFTER awaiting SQLite enrollment reads, immediately before dispatch!
      const beforeSendNow = await this.#currentNowSec(opts);
      if (beforeSendNow >= prepared.submitBy || beforeSendNow >= prepared.claim.deadline) {
        return { outcome: "expired", transactionHash: validatedTx.hash };
      }

      let sentHash: Hex;
      try {
        sentHash = await client.sendRawTransaction({ serializedTransaction: validatedTx.raw });
      } catch {
        return { outcome: "uncertain", transactionHash: validatedTx.hash };
      }
      if (sentHash.toLowerCase() !== validatedTx.hash.toLowerCase()) {
        return { outcome: "uncertain", transactionHash: validatedTx.hash };
      }
      const pendingNonceAfterSend = await client
        .getTransactionCount({ address: this.config.submitterAddress, blockTag: "pending" })
        .catch(() => undefined);
      return {
        outcome: "rebroadcast",
        transactionHash: validatedTx.hash,
        ...(pendingNonceAfterSend !== undefined ? { pendingNonceAfterSend } : {}),
      };
    });
  }

  /** Wait for a rebroadcasted transaction's receipt and reconcile strictly OUTSIDE the submitter lock. */
  async waitAndReconcileRecoveredClaim(
    requestId: Hex,
    txHash: Hex,
    timeoutMs = 1_500,
  ): Promise<PirateClaimView | null> {
    const row = await this.#findById(requestId);
    if (!row || row.namespace_id.toLowerCase() !== this.namespaceId.toLowerCase()) {
      return null;
    }
    const opts = await this.config.sourceOptions();
    const client = createPublicClient({ transport: http(opts.rpcUrl, { retryCount: 0 }) });
    const deadlineMs = Date.now() + timeoutMs;
    while (true) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) break;
      const receiptRace = await raceWithTimeout(
        client
          .request({ method: "eth_getTransactionReceipt", params: [txHash] })
          .catch(() => undefined),
        remainingMs,
      );
      if (receiptRace.timedOut) break;
      const receipt = receiptRace.value;
      if (receipt && typeof receipt === "object") {
        if ((receipt as { status?: string }).status === "0x1" && this.config.afterBroadcast) {
          await this.config.afterBroadcast(txHash);
        }
        break;
      }
      const sleepMs = deadlineMs - Date.now();
      if (sleepMs <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(250, sleepMs)));
    }
    return this.reconcileClaim(requestId);
  }

  /** Authenticated member resume for an existing pending claim (`POST /api/pirate-names/claims/:requestId/resume`).
   * Strictly requires BOTH `subjectId` AND `recipient` to match the original claim row in this exact
   * community and TLD namespace, and runs in original-row-only mode (zero policy replacement, zero
   * new request ID, zero extra gas-budget reservation, zero extended deadline). */
  async resumeMemberClaim(
    requestId: Hex,
    subject: PirateClaimSubject,
    options?: { canSend?: () => Promise<boolean> | boolean },
  ): Promise<PirateClaimView> {
    requireNonzeroBytes32(requestId, "request_conflict");
    const row = await this.#findById(requestId);
    const authorized =
      row !== null &&
      row.namespace_id.toLowerCase() === this.namespaceId.toLowerCase() &&
      row.community_id.toLowerCase() === this.config.authorization.communityId.toLowerCase() &&
      row.subject_id === subject.subjectId &&
      getAddress(row.recipient) === getAddress(subject.recipient);
    if (!authorized) {
      throw new PirateClaimServiceError("not_found", 404, "claim request not found");
    }
    try {
      const [slotRelease, activeSlot] = await Promise.all([
        this.config.db
          .prepare("SELECT 1 AS found FROM pirate_v4_slot_releases WHERE request_id=? LIMIT 1")
          .bind(row.request_id)
          .first<{ found: number }>(),
        this.#findActiveSlot(row.label),
      ]);
      if (slotRelease || !activeSlot || activeSlot.request_id !== row.request_id) {
        return this.reconcileClaim(row.request_id, subject);
      }
      return await this.#drivePersistedClaim(row, subject.subjectId, 0, {
        triggerContentionRecovery: true,
        originalRowOnly: true,
        canSend: options?.canSend,
      });
    } catch (error) {
      throw mapError(error);
    }
  }

  async claimFreeName(
    subject: PirateClaimSubject,
    input: {
      idempotencyKey: string;
      label: string;
      maxAnnualRenewalPriceAtomic?: string | bigint;
      renewalToken?: string;
      maxRoyaltyBps?: number | string;
      selectAsPrimary?: boolean;
    },
    options?: { canSend?: () => Promise<boolean> | boolean },
  ): Promise<PirateClaimView> {
    if (
      typeof input.idempotencyKey !== "string" ||
      input.idempotencyKey.length < 16 ||
      input.idempotencyKey.length > 128 ||
      /[^a-zA-Z0-9_-]/.test(input.idempotencyKey)
    ) {
      throw new PirateClaimServiceError("request_conflict", 400, "invalid idempotencyKey");
    }
    if (input.selectAsPrimary !== undefined && typeof input.selectAsPrimary !== "boolean") {
      throw new PirateClaimServiceError("request_conflict", 400, "selectAsPrimary must be a boolean");
    }
    const parsedInputLabel = parseNameLabel(input.label);
    if (!parsedInputLabel || parsedInputLabel.visualLength < 8) {
      throw new PirateClaimServiceError("invalid_label", 422, "eligible free label requires 8-63 visual chars");
    }
    const requestedTerms = parseAcceptedRenewalTerms(input);
    const requestedSelectAsPrimary = input.selectAsPrimary === true;
    const canonicalInputLabel = parsedInputLabel.ascii;
    input = { ...input, label: canonicalInputLabel };
    const recipient = requireNonzeroAddress(subject.recipient, "invalid_address");
    const assertSameKeyCompatible = (winner: StoredClaimRow): void => {
      if (winner.label !== input.label || getAddress(winner.recipient) !== recipient) {
        throw new PirateClaimServiceError("request_conflict", 409, "idempotencyKey already bound to another claim");
      }
      const winnerEnvelope = this.#decodeEnvelope(winner);
      const stored = envelopeAcceptedTerms(winnerEnvelope);
      if (requestedTerms.maxRoyaltyBps !== stored.acceptedMaxRoyaltyBps) {
        throw new PirateClaimServiceError(
          "request_conflict",
          409,
          "idempotencyKey already bound to different royalty limit",
        );
      }
      if (requestedSelectAsPrimary && winnerEnvelope.selectAsPrimary !== true) {
        throw new PirateClaimServiceError(
          "request_conflict",
          409,
          "retry cannot enable selectAsPrimary on a claim originally submitted without it",
        );
      }
      if (requestedTerms.maxAnnualRenewalPrice !== undefined || requestedTerms.renewalToken !== undefined) {
        if (
          (requestedTerms.maxAnnualRenewalPrice !== undefined &&
            requestedTerms.maxAnnualRenewalPrice !== stored.acceptedMaxAnnualRenewalPrice) ||
          (requestedTerms.renewalToken !== undefined &&
            requestedTerms.renewalToken !== stored.acceptedRenewalToken)
        ) {
          throw new PirateClaimServiceError(
            "request_conflict",
            409,
            "idempotencyKey already bound to different renewal terms",
          );
        }
      }
    };
    try {
      const existing = await this.#findByIdempotency(subject.subjectId, input.idempotencyKey);
      if (existing) {
        assertSameKeyCompatible(existing);
        return await this.#drivePersistedClaim(existing, subject.subjectId, 0, { canSend: options?.canSend });
      }

      const initialOpts = await this.config.sourceOptions();
      const rawInitialSource = initialOpts.source as { chainId?: unknown } | null | undefined;
      if (rawInitialSource && !isClaimChainPermitted(Number(rawInitialSource.chainId))) {
        throw new PirateClaimServiceError("chain_not_permitted", 409, "claims are disabled on chain 4326");
      }

      // Always bind EVERY claim (primary or non-primary) to the TLD's current enrollment_epoch
      // at request start so retiring and re-adding a TLD cancels both primary wishes and signed rebroadcasts.
      let claimTimeSelectionRevision: number | undefined;
      let claimTimeTldEpoch: number | undefined;
      const tldEpochRow = await this.config.db
        .prepare("SELECT enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=? AND retired=0")
        .bind(this.namespaceId.toLowerCase())
        .first<{ enrollment_epoch: number }>();
      if (tldEpochRow && typeof tldEpochRow.enrollment_epoch === "number") {
        claimTimeTldEpoch = Number(tldEpochRow.enrollment_epoch);
      }
      if (requestedSelectAsPrimary) {
        claimTimeSelectionRevision = await readCurrentSelectionRevisionV5(
          this.config.db,
          this.config.authorization.communityId,
          subject.subjectId,
        );
      }

      const recheckSameKey = async (): Promise<StoredClaimRow | null> => {
        const winner = await this.#findByIdempotency(subject.subjectId, input.idempotencyKey);
        if (winner) assertSameKeyCompatible(winner);
        return winner;
      };

      let subjectSupersede: AccountClaimSupersedeProof | undefined;
      const existingSubject = await this.#findSubjectClaim(subject.subjectId);
      if (existingSubject) {
        const sameKeyWinner = await recheckSameKey();
        if (sameKeyWinner) return await this.#drivePersistedClaim(sameKeyWinner, subject.subjectId, 0, { canSend: options?.canSend });
        try {
          subjectSupersede = await this.#evaluateAccountClaimRelease(
            "subject",
            existingSubject.request_id,
            existingSubject.revision,
          );
        } catch (err) {
          const raced = await recheckSameKey();
          if (raced) return await this.#drivePersistedClaim(raced, subject.subjectId, 0, { canSend: options?.canSend });
          throw err;
        }
      }

      let recipientSupersede: AccountClaimSupersedeProof | undefined;
      const existingRecipient = await this.#findRecipientClaim(recipient);
      if (existingRecipient) {
        const sameKeyWinner = await recheckSameKey();
        if (sameKeyWinner) return await this.#drivePersistedClaim(sameKeyWinner, subject.subjectId, 0, { canSend: options?.canSend });
        try {
          recipientSupersede = await this.#evaluateAccountClaimRelease(
            "recipient",
            existingRecipient.request_id,
            existingRecipient.revision,
          );
        } catch (err) {
          const raced = await recheckSameKey();
          if (raced) return await this.#drivePersistedClaim(raced, subject.subjectId, 0, { canSend: options?.canSend });
          throw err;
        }
      }

      const specialRefusal = this.#checkSpecialNameRule(input.label);
      if (specialRefusal) {
        throw new PirateClaimServiceError(specialRefusal.reason, 409, specialRefusal.message);
      }

      const opts = await this.config.sourceOptions();
      const quoted = await quoteScopeClaim(
        opts,
        { tld: this.config.tld, label: input.label, authorization: this.config.authorization },
        this.config.proofs,
      );
      if (quoted.snapshot.quote.initialPrice === NOT_FOR_SALE) {
        throw new PirateClaimServiceError("name_reserved", 409, "label is reserved and unavailable");
      }
      if (quoted.snapshot.quote.initialPrice > 0n) {
        throw new PirateClaimServiceError("not_free", 409, "label is not free-eligible");
      }
      const quotedRenewalToken = getAddress(quoted.snapshot.quote.renewalToken);
      const acceptedRenewalToken = requestedTerms.renewalToken ?? quotedRenewalToken;
      const acceptedMaxAnnualRenewalPrice =
        requestedTerms.maxAnnualRenewalPrice ?? quoted.snapshot.quote.annualRenewalPrice;
      if (quotedRenewalToken !== acceptedRenewalToken) {
        throw new PirateClaimServiceError(
          "renewal_terms_changed",
          409,
          "renewal payment token differs from accepted token",
        );
      }
      if (quoted.snapshot.quote.annualRenewalPrice > acceptedMaxAnnualRenewalPrice) {
        throw new PirateClaimServiceError(
          "renewal_price_changed",
          409,
          `annual renewal price ${quoted.snapshot.quote.annualRenewalPrice.toString()} exceeds accepted limit ${acceptedMaxAnnualRenewalPrice.toString()}`,
        );
      }
      const acceptedMaxRoyaltyBps = requestedTerms.maxRoyaltyBps;
      if (Number(quoted.snapshot.quote.royaltyBps) > acceptedMaxRoyaltyBps) {
        throw new PirateClaimServiceError(
          "royalty_above_max",
          409,
          `royalty ${Number(quoted.snapshot.quote.royaltyBps)} bps exceeds accepted limit ${acceptedMaxRoyaltyBps} bps`,
        );
      }

      let supersede: SlotSupersedeProof | undefined;
      const activeSlot = await this.#findActiveSlot(input.label);
      if (activeSlot) {
        // Recheck idempotencyKey before evaluating slot release so a staggered same-key retry
        // that missed the initial lookup converges on the winning original instead of failing name_taken.
        const sameKeyWinner = await this.#findByIdempotency(subject.subjectId, input.idempotencyKey);
        if (sameKeyWinner) {
          assertSameKeyCompatible(sameKeyWinner);
          return await this.#drivePersistedClaim(sameKeyWinner, subject.subjectId, 0, { canSend: options?.canSend });
        }
        try {
          supersede = await this.#evaluateSlotRelease(activeSlot, quoted.snapshot.quote);
        } catch (slotErr) {
          const racedSameKey = await this.#findByIdempotency(subject.subjectId, input.idempotencyKey);
          if (racedSameKey) {
            assertSameKeyCompatible(racedSameKey);
            return await this.#drivePersistedClaim(racedSameKey, subject.subjectId, 0, { canSend: options?.canSend });
          }
          throw slotErr;
        }
      }

      const requestId = `0x${randomBytes(32).toString("hex")}` as Hex;
      const localPrepared = prepareSharedClaimV4(
        sharedRegistryV4Abi,
        quoted.preparationSource,
        quoted.snapshot,
        quoted.authorization,
        { requestId, label: input.label, recipient },
        quoted.observedAt,
        this.config.timing,
      );
      const { row } = await this.#persistOriginal(
        { subjectId: subject.subjectId, ...(subject.authorId ? { authorId: subject.authorId } : {}), recipient },
        input.idempotencyKey,
        quoted.selectionSha256,
        localPrepared,
        supersede,
        subjectSupersede,
        recipientSupersede,
        {
          acceptedMaxAnnualRenewalPrice,
          acceptedRenewalToken,
          acceptedMaxRoyaltyBps,
          ...(requestedTerms.maxAnnualRenewalPrice !== undefined
            ? { explicitMaxAnnualRenewalPrice: requestedTerms.maxAnnualRenewalPrice }
            : {}),
          ...(requestedTerms.renewalToken !== undefined
            ? { explicitRenewalToken: requestedTerms.renewalToken }
            : {}),
          ...(claimTimeTldEpoch !== undefined ? { claimTimeTldEpoch } : {}),
          ...(requestedSelectAsPrimary
            ? {
                selectAsPrimary: true,
                claimTimeSelectionRevision,
              }
            : {}),
        },
      );
      // Always drive from the persisted winning row (never localPrepared) so concurrent
      // same-key callers converge on one exact requestId, claim, grant, and transaction.
      return await this.#drivePersistedClaim(row, subject.subjectId, 0, { canSend: options?.canSend });
    } catch (error) {
      throw mapError(error);
    }
  }

  async #isConsumedClaimLapsed(view: PirateClaimView): Promise<boolean> {
    if (view.state !== "consumed" || !view.receipt) return false;
    const opts = await this.config.sourceOptions();
    const chainState = await this.#readCurrentTokenAndPolicy(opts, view.label);
    return chainState.status === 3 || chainState.generation > BigInt(view.receipt.generation);
  }

  async getMyClaim(subject: PirateClaimSubject): Promise<PirateNameMineView> {
    if (typeof subject.subjectId !== "string" || subject.subjectId.length < 1 || subject.subjectId.length > 128) {
      throw new PirateClaimServiceError("unauthorized", 401, "invalid authenticated subjectId");
    }
    const recipient = requireNonzeroAddress(subject.recipient, "invalid_address");
    try {
      const [subjectClaim, recipientClaim] = await Promise.all([
        this.#findSubjectClaim(subject.subjectId),
        this.#findRecipientClaim(recipient),
      ]);
      if (!subjectClaim && !recipientClaim) {
        return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: null };
      }
      if (subjectClaim && (!recipientClaim || subjectClaim.request_id === recipientClaim.request_id)) {
        const view = await this.reconcileClaim(subjectClaim.request_id, subject);
        if (await this.#isConsumedClaimLapsed(view)) {
          return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: null };
        }
        return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: view };
      }
      if (!subjectClaim && recipientClaim) {
        const view = await this.reconcileClaim(recipientClaim.request_id, subject);
        if (view.state === "expired-unconsumed" || (await this.#isConsumedClaimLapsed(view))) {
          return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: null };
        }
        return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: view };
      }
      // Both subjectClaim and recipientClaim exist and point to DIFFERENT request_ids.
      const [subjectView, recipientView] = await Promise.all([
        this.reconcileClaim(subjectClaim!.request_id, subject),
        this.reconcileClaim(recipientClaim!.request_id, subject),
      ]);
      const subjectLapsed = await this.#isConsumedClaimLapsed(subjectView);
      const recipientLapsed = await this.#isConsumedClaimLapsed(recipientView);
      const subjectBlocking =
        subjectView.state === "pending" || (subjectView.state === "consumed" && !subjectLapsed);
      const recipientBlocking =
        recipientView.state === "pending" || (recipientView.state === "consumed" && !recipientLapsed);
      if (subjectBlocking && recipientBlocking) {
        throw new PirateClaimServiceError(
          "account_claim_conflict",
          409,
          "authenticated subject and recipient are linked to different active or settled claims",
        );
      }
      if (subjectBlocking) {
        return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: subjectView };
      }
      if (recipientBlocking) {
        return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: recipientView };
      }
      if (subjectLapsed && recipientLapsed) {
        return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: null };
      }
      return { schema: "pirate.v4-name-mine/1", tld: this.config.tld, claim: subjectLapsed ? null : subjectView };
    } catch (error) {
      throw mapError(error);
    }
  }

  async reconcileClaim(requestId: Hex, caller?: string | PirateClaimSubject): Promise<PirateClaimView> {
    requireNonzeroBytes32(requestId, "request_conflict");
    const row = await this.#findById(requestId);
    const authorized =
      row !== null &&
      (caller === undefined ||
        (typeof caller === "string"
          ? row.subject_id === caller
          : row.subject_id === caller.subjectId ||
            getAddress(row.recipient) === getAddress(caller.recipient)));
    if (!authorized) {
      throw new PirateClaimServiceError("not_found", 404, "claim request not found");
    }
    try {
      const envelope = this.#decodeEnvelope(row);
      const artifacts = await this.#loadArtifacts(row.request_id);
      const signed = artifacts.transaction ? (JSON.parse(artifacts.transaction) as StoredSignedTx) : undefined;
      const opts = await this.config.sourceOptions();
      const result = await reconcileSharedClaimV4(opts, {
        selectionSha256: envelope.selectionSha256,
        prepared: envelope.prepared,
        ...(signed ? { signed } : {}),
      });
      const obsJson = serializeWithBigInt(result);
      const obsDigest = hashJson(JSON.parse(obsJson));
      const alreadyConsumed =
        result.state === "consumed"
          ? (
              await this.config.db
                .prepare(
                  "SELECT 1 AS ok FROM pirate_v4_claim_observations WHERE request_id = ? AND state = 'consumed' LIMIT 1",
                )
                .bind(row.request_id)
                .first<{ ok: number }>()
            )?.ok === 1
          : false;
      await this.config.db
        .prepare(
          `INSERT OR IGNORE INTO pirate_v4_claim_observations(request_id, observation_digest, state, observation_json, created_at_ms)
           VALUES(?,?,?,?,?)`,
        )
        .bind(row.request_id, obsDigest, result.state, obsJson, this.#nowMs())
        .run();
      // Correction #4 + Review-13 Point 1: decide `selectAsPrimary: true` STRICTLY ONCE on the first
      // confirmed consumption, storing `"applied"` or `"skipped"` durably so later reads never reconsider it.
      // If chain checks are transiently unreadable, decide nothing so later reconciliation / background loop retries.
      let choiceApplied = false;
      if (
        result.state === "consumed" &&
        envelope.selectAsPrimary === true &&
        typeof envelope.claimTimeSelectionRevision === "number" &&
        typeof row.author_id === "string" &&
        /^0x[0-9a-f]{64}$/i.test(row.author_id)
      ) {
        const outcome = await applyClaimAttachedPrimaryChoiceV5({
          db: this.config.db,
          communityId: row.community_id,
          subjectId: row.subject_id,
          authorId: row.author_id.toLowerCase() as Hex,
          requestId: row.request_id,
          tld: row.tld,
          label: row.label,
          recipient: getAddress(row.recipient),
          tokenId: result.original.tokenId,
          generation: result.original.generation,
          claimTimeSelectionRevision: envelope.claimTimeSelectionRevision,
          ...(envelope.claimTimeTldEpoch !== undefined
            ? { claimTimeTldEpoch: envelope.claimTimeTldEpoch }
            : {}),
          sourceOptions: this.config.sourceOptions,
          isWalletLinked: this.config.isWalletLinked,
          nowMs: () => this.#nowMs(),
        }).catch((err) => {
          if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") throw err;
          // Never fail claim confirmation because of an optional post-confirm selection error.
          return undefined;
        });
        if (outcome?.outcome === "applied") choiceApplied = true;
      }
      if (result.state === "consumed" && (!alreadyConsumed || choiceApplied)) {
        this.config.onClaimConfirmedOrChoiceSaved?.();
      }
      return {
        schema: "pirate.v4-name-claim/1",
        requestId: row.request_id,
        requestHash: row.request_hash,
        tld: row.tld,
        label: row.label,
        name: `${row.label}.${row.tld}`,
        shownName: formatShownName(row.label, row.tld),
        recipient: getAddress(row.recipient),
        state: result.state,
        ...(signed ? { transactionHash: signed.hash } : {}),
        ...(result.state === "consumed"
          ? {
              receipt: {
                tokenId: result.original.tokenId.toString(),
                generation: result.original.generation.toString(),
                expiry: result.original.expiry.toString(),
                annualRenewalPriceAtomic: result.original.annualRenewalPrice.toString(),
                royaltyBps: result.original.royaltyBps,
                renewalToken: result.original.renewalToken,
                blockNumber: result.claimBlock.number.toString(),
                blockHash: result.claimBlock.hash,
                transactionHash: result.transactionHash,
              },
            }
          : {}),
        automaticReissueAllowed: false,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  /** Finish any pending or undecided claims with `selectAsPrimary: true` on this TLD
   * automatically in the background once the safe block catches up, without requiring the
   * member to keep the page open. Selects ONLY undecided requests directly in SQL. */
  async reconcilePendingPrimaryChoiceClaims(): Promise<number> {
    const namespaceId = sharedNamespaceIdFor(this.config.tld);
    const candidates = (
      await this.config.db
        .prepare(
          `SELECT c.request_id, c.prepared_json
           FROM pirate_v4_claims c
           WHERE c.namespace_id = ?
             AND c.prepared_json LIKE '%"selectAsPrimary":true%'
             AND NOT EXISTS (
               SELECT 1 FROM pirate_v4_claim_observations o
               WHERE o.request_id = c.request_id
                 AND (
                   o.state = 'expired-unconsumed'
                   OR json_extract(o.observation_json, '$.kind') = 'pirate.v5-primary-choice-decision/1'
                 )
             )
           ORDER BY c.created_at_ms ASC`,
        )
        .bind(namespaceId)
        .all<{ request_id: Hex; prepared_json: string }>()
    ).results;

    let reconciled = 0;
    for (const row of candidates) {
      let envelope: StoredPreparedEnvelope;
      try {
        envelope = deserializeWithBigInt<StoredPreparedEnvelope>(row.prepared_json);
      } catch {
        continue;
      }
      if (envelope.selectAsPrimary !== true) continue;
      try {
        await this.reconcileClaim(row.request_id);
        reconciled += 1;
      } catch (err) {
        if (err instanceof PirateClaimServiceError && err.code === "indexer_scope_mismatch") throw err;
        if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") throw err;
        // Transient RPC/stale errors retry on the next background tick.
      }
    }
    return reconciled;
  }
}

export interface PirateTldRouteEntry {
  readonly tld: string;
  readonly service: PirateNameClaimService;
  claimsEnabled: boolean;
  readonly order: number;
}

export interface PirateHandlesApiPort {
  listHoldings(subject: PirateClaimSubject): Promise<MemberHoldingsViewV5>;
  listReceived(subject: PirateClaimSubject): Promise<MemberReceivedViewV5>;
  getPrimary(subject: PirateClaimSubject): Promise<{
    schema: "pirate.v5-primary-handle/1";
    indexUpToDate: boolean;
    indexedBlockNumber: string | null;
    selectionRevision: number;
    primary: MemberPrimarySelectionViewV5 | null;
  }>;
  selectPrimary(
    subject: PirateClaimSubject,
    input: { tld: string; label: string; expectedSelectionRevision?: number },
  ): Promise<{
    schema: "pirate.v5-primary-handle/1";
    selectionRevision: number;
    primary: MemberPrimarySelectionViewV5;
  }>;
  clearPrimary(
    subject: PirateClaimSubject,
    input: { expectedSelectionRevision?: number },
  ): Promise<{
    schema: "pirate.v5-primary-handle/1";
    selectionRevision: number;
    primary: null;
  }>;
}

export interface PirateClaimHttpPorts {
  /** Single-TLD convenience port (backward compatible). */
  service?: PirateNameClaimService;
  /** Ordered multi-TLD entries or map. */
  tlds?: readonly PirateTldRouteEntry[] | ReadonlyMap<string, PirateTldRouteEntry>;
  /** Dynamic multi-TLD accessor so settings updates (add TLD / close claims) apply immediately. */
  getTlds?: () => readonly PirateTldRouteEntry[];
  /** Delivery 2 holdings, received-names, and primary-handle selection port. */
  handles?: PirateHandlesApiPort;
  /** Live TLD open check (mounted, claimsEnabled, !retired, chain!=4326) for member resume. */
  isTldOpenForSend?: (tld: string) => Promise<boolean> | boolean;
  authenticate: (request: Request) => Promise<PirateClaimSubject | null>;
}

function resolveTldEntries(ports: PirateClaimHttpPorts): readonly PirateTldRouteEntry[] {
  if (ports.getTlds) return ports.getTlds();
  if (ports.tlds) {
    return Array.isArray(ports.tlds) ? ports.tlds : Array.from(ports.tlds.values());
  }
  if (ports.service) {
    return [{ tld: ports.service.config.tld, service: ports.service, claimsEnabled: true, order: 0 }];
  }
  throw new PirateClaimServiceError("service_unavailable", 503, "no TLD claim services configured");
}

function selectTldEntry(entries: readonly PirateTldRouteEntry[], requestedTld: string | null | undefined): PirateTldRouteEntry {
  if (entries.length === 0) {
    throw new PirateClaimServiceError("service_unavailable", 503, "no TLD claim services configured");
  }
  if (requestedTld === null || requestedTld === undefined || requestedTld === "") {
    return entries[0]!;
  }
  const normalized = requestedTld.trim().toLowerCase();
  if (!isCanonicalTldLabel(normalized)) {
    throw new PirateClaimServiceError("invalid_tld", 400, "invalid tld parameter");
  }
  const match = entries.find((e) => e.tld === normalized);
  if (!match) {
    throw new PirateClaimServiceError("unknown_tld", 404, `tld .${normalized} is not configured`);
  }
  return match;
}

/** HTTP handler for the standalone V5 multi-TLD claim service. */
export async function pirateNameClaimApi(request: Request, ports: PirateClaimHttpPorts): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (
    path !== "/api/pirate-names/tlds" &&
    path !== "/api/pirate-names/mine" &&
    path !== "/api/pirate-names/holdings" &&
    path !== "/api/pirate-names/received" &&
    path !== "/api/pirate-names/primary" &&
    path !== "/api/pirate-names/quote" &&
    path !== "/api/pirate-names/suggest" &&
    path !== "/api/pirate-names/claims" &&
    !path.startsWith("/api/pirate-names/claims/")
  ) {
    return null;
  }
  const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const reply = (body: unknown, status = 200, extraHeaders?: Record<string, string>) => {
    const h = new Headers(headers);
    for (const [k, v] of Object.entries(extraHeaders ?? {})) h.set(k, v);
    return Response.json(body, { status, headers: h });
  };
  try {
    const entries = resolveTldEntries(ports);
    if (path === "/api/pirate-names/tlds") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      const subject = await ports.authenticate(request);
      if (!subject) return reply({ error: "unauthorized" }, 401);
      const view: PirateTldsView = {
        schema: "pirate.v4-name-tlds/1",
        tlds: entries.map((e) => ({
          tld: e.tld,
          shownTld: formatShownTld(e.tld),
          claimsEnabled: e.claimsEnabled,
          order: e.order,
        })),
      };
      return reply(view, 200);
    }
    if (path === "/api/pirate-names/quote") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      const subject = await ports.authenticate(request);
      if (!subject) return reply({ error: "unauthorized" }, 401);
      const entry = selectTldEntry(entries, url.searchParams.get("tld"));
      const label = url.searchParams.get("label") ?? "";
      const quote = await entry.service.quoteLabel(label, subject.recipient);
      if (!entry.claimsEnabled && quote.eligible) {
        return reply({ ...quote, eligible: false, reason: "claims_closed" }, 200);
      }
      return reply(quote, 200);
    }
    if (path === "/api/pirate-names/suggest") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      const subject = await ports.authenticate(request);
      if (!subject) return reply({ error: "unauthorized" }, 401);
      const entry = selectTldEntry(entries, url.searchParams.get("tld"));
      if (!entry.claimsEnabled) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${entry.tld}`);
      }
      const suggestion = await entry.service.suggestAvailableLabel(subject.recipient, {
        callerKey: subject.subjectId,
      });
      return reply(suggestion, 200);
    }
    const subject = await ports.authenticate(request);
    if (!subject) return reply({ error: "unauthorized" }, 401);
    if (path === "/api/pirate-names/holdings") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      if (!ports.handles) return reply({ error: "not_found" }, 404);
      // Reject any user-typed wallet/address query params explicitly: only server-proven wallets count.
      if (url.searchParams.has("wallet") || url.searchParams.has("address") || url.searchParams.has("wallets")) {
        throw new PirateClaimServiceError(
          "wallet_parameter_forbidden",
          400,
          "wallet addresses cannot be supplied by clients; only server-linked wallets count",
        );
      }
      return reply(await ports.handles.listHoldings(subject), 200);
    }
    if (path === "/api/pirate-names/received") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      if (!ports.handles) return reply({ error: "not_found" }, 404);
      if (url.searchParams.has("wallet") || url.searchParams.has("address") || url.searchParams.has("wallets")) {
        throw new PirateClaimServiceError(
          "wallet_parameter_forbidden",
          400,
          "wallet addresses cannot be supplied by clients; only server-linked wallets count",
        );
      }
      return reply(await ports.handles.listReceived(subject), 200);
    }
    if (path === "/api/pirate-names/primary") {
      if (!ports.handles) return reply({ error: "not_found" }, 404);
      if (request.method === "GET") {
        return reply(await ports.handles.getPrimary(subject), 200);
      }
      if (request.method === "PUT") {
        const body = (await jsonBody(request, 4096)) as Record<string, unknown>;
        const keys = Object.keys(body);
        const allowedKeys = new Set(["tld", "label", "expectedSelectionRevision"]);
        if (!keys.includes("tld") || !keys.includes("label") || keys.some((k) => !allowedKeys.has(k))) {
          throw new PirateClaimServiceError(
            "request_conflict",
            400,
            "expected tld, label, and optional expectedSelectionRevision",
          );
        }
        if (typeof body.tld !== "string" || typeof body.label !== "string") {
          throw new PirateClaimServiceError("request_conflict", 400, "tld and label must be strings");
        }
        let expectedSelectionRevision: number | undefined;
        if (body.expectedSelectionRevision !== undefined) {
          if (
            typeof body.expectedSelectionRevision !== "number" ||
            !Number.isSafeInteger(body.expectedSelectionRevision) ||
            body.expectedSelectionRevision < 0
          ) {
            throw new PirateClaimServiceError(
              "request_conflict",
              400,
              "expectedSelectionRevision must be a non-negative integer",
            );
          }
          expectedSelectionRevision = body.expectedSelectionRevision;
        }
        try {
          return reply(
            await ports.handles.selectPrimary(subject, {
              tld: body.tld,
              label: body.label,
              ...(expectedSelectionRevision !== undefined ? { expectedSelectionRevision } : {}),
            }),
            200,
          );
        } catch (err) {
          if (err instanceof PrimaryHandleError) {
            throw new PirateClaimServiceError(err.code, err.status, err.message);
          }
          throw err;
        }
      }
      if (request.method === "DELETE") {
        let expectedSelectionRevision: number | undefined;
        const revParam = url.searchParams.get("expectedSelectionRevision");
        if (revParam !== null && revParam !== "") {
          if (!/^(0|[1-9][0-9]*)$/.test(revParam)) {
            throw new PirateClaimServiceError("request_conflict", 400, "invalid expectedSelectionRevision");
          }
          expectedSelectionRevision = Number(revParam);
        } else {
          const text = await request.text();
          if (text.trim().length > 0) {
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              throw new PirateClaimServiceError("request_conflict", 400, "invalid JSON body");
            }
            const keys = Object.keys(parsed);
            if (keys.some((k) => k !== "expectedSelectionRevision")) {
              throw new PirateClaimServiceError("request_conflict", 400, "unexpected field in DELETE /primary");
            }
            if (parsed.expectedSelectionRevision !== undefined) {
              if (
                typeof parsed.expectedSelectionRevision !== "number" ||
                !Number.isSafeInteger(parsed.expectedSelectionRevision) ||
                parsed.expectedSelectionRevision < 0
              ) {
                throw new PirateClaimServiceError("request_conflict", 400, "invalid expectedSelectionRevision");
              }
              expectedSelectionRevision = parsed.expectedSelectionRevision;
            }
          }
        }
        try {
          return reply(
            await ports.handles.clearPrimary(subject, {
              ...(expectedSelectionRevision !== undefined ? { expectedSelectionRevision } : {}),
            }),
            200,
          );
        } catch (err) {
          if (err instanceof PrimaryHandleError) {
            throw new PirateClaimServiceError(err.code, err.status, err.message);
          }
          throw err;
        }
      }
      return reply({ error: "method_not_allowed" }, 405);
    }
    if (path === "/api/pirate-names/mine") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      const tldParam = url.searchParams.get("tld");
      if (tldParam !== null && tldParam !== "") {
        const entry = selectTldEntry(entries, tldParam);
        const mine = await entry.service.getMyClaim(subject);
        return reply(mine, 200);
      }
      if (entries.length === 0) {
        const view: PirateNameMineView = {
          schema: "pirate.v4-name-mine/1",
          tld: "",
          claim: null,
          tlds: [],
        };
        return reply(view, 200);
      }
      if (entries.length === 1) {
        const mine = await entries[0]!.service.getMyClaim(subject);
        return reply(mine, 200);
      }
      const perTld = await Promise.all(
        entries.map(async (entry) => ({
          tld: entry.tld,
          claimsEnabled: entry.claimsEnabled,
          claim: (await entry.service.getMyClaim(subject)).claim,
        })),
      );
      const primary = perTld[0]!;
      const view: PirateNameMineView = {
        schema: "pirate.v4-name-mine/1",
        tld: primary.tld,
        claim: primary.claim,
        tlds: perTld,
      };
      return reply(view, 200);
    }
    if (path === "/api/pirate-names/claims") {
      if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
      const body = (await jsonBody(request, 4096)) as Record<string, unknown>;
      const keys = Object.keys(body);
      const allowedKeys = new Set([
        "idempotencyKey",
        "label",
        "tld",
        "maxAnnualRenewalPriceAtomic",
        "renewalToken",
        "maxRoyaltyBps",
        "selectAsPrimary",
      ]);
      if (
        !keys.includes("idempotencyKey") ||
        !keys.includes("label") ||
        keys.some((k) => !allowedKeys.has(k))
      ) {
        throw new PirateClaimServiceError(
          "request_conflict",
          400,
          "expected idempotencyKey, label, and optional tld, maxAnnualRenewalPriceAtomic, renewalToken, maxRoyaltyBps, selectAsPrimary",
        );
      }
      if (body.tld !== undefined && typeof body.tld !== "string") {
        throw new PirateClaimServiceError("request_conflict", 400, "tld must be a string");
      }
      if (body.selectAsPrimary !== undefined && typeof body.selectAsPrimary !== "boolean") {
        throw new PirateClaimServiceError("request_conflict", 400, "selectAsPrimary must be a boolean");
      }
      if (body.maxAnnualRenewalPriceAtomic !== undefined && typeof body.maxAnnualRenewalPriceAtomic !== "string") {
        throw new PirateClaimServiceError("invalid_renewal_limit", 400, "maxAnnualRenewalPriceAtomic must be a string");
      }
      if (body.renewalToken !== undefined && typeof body.renewalToken !== "string") {
        throw new PirateClaimServiceError("invalid_renewal_limit", 400, "renewalToken must be a string");
      }
      if (body.maxRoyaltyBps !== undefined && typeof body.maxRoyaltyBps !== "number" && typeof body.maxRoyaltyBps !== "string") {
        throw new PirateClaimServiceError("invalid_royalty_limit", 400, "maxRoyaltyBps must be a number or canonical integer string");
      }
      const entry = selectTldEntry(entries, typeof body.tld === "string" ? body.tld : undefined);
      if (!entry.claimsEnabled) {
        throw new PirateClaimServiceError("claims_closed", 409, `claims are closed on .${entry.tld}`);
      }
      const canSend = () =>
        ports.isTldOpenForSend ? ports.isTldOpenForSend(entry.tld) : entry.claimsEnabled;
      const view = await entry.service.claimFreeName(
        subject,
        {
          idempotencyKey: String(body.idempotencyKey ?? ""),
          label: String(body.label ?? ""),
          ...(body.maxAnnualRenewalPriceAtomic !== undefined
            ? { maxAnnualRenewalPriceAtomic: body.maxAnnualRenewalPriceAtomic }
            : {}),
          ...(body.renewalToken !== undefined ? { renewalToken: body.renewalToken } : {}),
          ...(body.maxRoyaltyBps !== undefined ? { maxRoyaltyBps: body.maxRoyaltyBps } : {}),
          ...(body.selectAsPrimary !== undefined ? { selectAsPrimary: body.selectAsPrimary } : {}),
        },
        { canSend },
      );
      return reply(view, 200);
    }
    const match = /^\/api\/pirate-names\/claims\/(0x[0-9a-f]{64})(?:\/(reconcile|resume))?$/.exec(path);
    if (!match) return reply({ error: "not_found" }, 404);
    const requestId = match[1] as Hex;
    const action = match[2];
    const isPostAction = action === "reconcile" || action === "resume";
    if ((isPostAction && request.method !== "POST") || (!isPostAction && request.method !== "GET")) {
      return reply({ error: "method_not_allowed" }, 405, { allow: isPostAction ? "POST" : "GET" });
    }
    const tldParam = url.searchParams.get("tld");
    let targetEntry: PirateTldRouteEntry | undefined;
    if (tldParam !== null && tldParam !== "") {
      targetEntry = selectTldEntry(entries, tldParam);
    } else if (entries.length === 1) {
      targetEntry = entries[0]!;
    } else {
      for (const candidate of entries) {
        if (await candidate.service.hasRequest(requestId)) {
          targetEntry = candidate;
          break;
        }
      }
      if (!targetEntry) {
        throw new PirateClaimServiceError("not_found", 404, "claim request not found");
      }
    }
    if (action === "resume") {
      const canSend = () =>
        ports.isTldOpenForSend
          ? ports.isTldOpenForSend(targetEntry!.tld)
          : targetEntry!.claimsEnabled;
      const view = await targetEntry.service.resumeMemberClaim(requestId, subject, { canSend });
      return reply(view, 200);
    }
    const view = await targetEntry.service.reconcileClaim(requestId, subject);
    return reply(view, 200);
  } catch (error) {
    const mapped = mapError(error);
    return reply(
      { error: mapped.code, message: sanitizePublicErrorMessage(mapped.status, mapped.code, mapped.message) },
      mapped.status,
      mapped.retryAfterSeconds !== undefined ? { "retry-after": String(mapped.retryAfterSeconds) } : undefined,
    );
  }
}
