// Unmounted Small C3 HTTP handler for direct $USDm Buy, 5-argument Renew,
// and read-only Expiry Reminders.
//
// Security and simplicity invariants:
// - Single renewal execution is enforced on-chain by SharedNameRegistryV5.renew's
//   `expectedExpiry` argument (`ExpiryMismatch`). No cross-quote holds, inferred
//   holds, observedExpiry, watermarks, or sibling scans exist here.
// - Never silently advances `expectedExpiry` on resume/retry.
// - One durable SQLite record per accepted intent with atomic versioned updates
//   and a unique `(chainId, txHash)` settlement claim table.
// - Strict read-only access to claimsDbPath; never mutates claims, policy, or
//   operator write databases.
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  BUY_PUBLICATION_DISCLOSURE,
  ERC20_PAYMENT_ABI,
  HOLDER_BINDING_DISCLOSURE,
  MEMBER_PAYMENT_V5_ABI,
  encodeApproveStep,
  encodeRegisterStep,
  encodeRenewStep,
  encodeResetStep,
  isPinCanonicalAtSafe,
  simulateUnsignedStep,
  verifyCanonicalStepReceipt,
  type BuyChoiceMetadata,
  type ConfirmedPaymentStepProof,
  type DecodedSimulationFailure,
  type MemberPaymentIntentRecord,
  type UnsignedPaymentStep,
} from "../packages/community-names/member-payment-evidence.ts";
import type {
  MemberPaymentStore,
  StoredMemberPaymentIntent,
} from "../packages/community-names/member-payment-store.ts";
import { formatShownName, parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { openReadOnlyClaimsDb, type StoredTldRecord } from "../packages/community-names/tld-store.ts";
import type { AuthorityStateV4 } from "../packages/community-names/v4-claims.ts";
import {
  NameStatusV5,
  V4RegistryError,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
} from "../packages/community-names/v4-codec.ts";
import {
  PinnedV4Reader,
  parseSharedRegistrySourceV4,
  verifySharedSourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

export type MemberAuthResult =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | {
      status: "authenticated";
      subject: string;
      linkedWallets: readonly Address[];
      csrfVerified?: boolean;
    };

export interface MemberPaymentApiOptions {
  claimsDbPath: string;
  communityId: Hex;
  sourceOptions: SharedV4SourceOptions;
  store: MemberPaymentStore;
  entranceLabel(tld: string): string | null;
  authenticate(request: Request): Promise<MemberAuthResult>;
  verifyCsrf?(request: Request): Promise<boolean>;
  expectedOrigin?: string;
  defaultDeadlineSeconds?: number;
}

class PaymentApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: string, details?: Record<string, unknown>) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const DEFAULT_DEADLINE_SECONDS = 600;
const MIN_DEADLINE_SECONDS = 60;
const MAX_DEADLINE_SECONDS = 3600;
const DAYS_7_SEC = 7n * 86_400n;
const DAYS_30_SEC = 30n * 86_400n;

function stringifyJson(value: unknown): string {
  return JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item));
}

function json(value: unknown, status = 200, allow?: string): Response {
  return new Response(stringifyJson(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      vary: "Cookie",
      "x-content-type-options": "nosniff",
      ...(allow ? { allow } : {}),
    },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const limit = 16_384;
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const contentLength = request.headers.get("content-length");
  if (contentType !== "application/json" || !request.body) {
    throw new PaymentApiError(400, "invalid_request");
  }
  if (contentLength !== null && Number(contentLength) > limit) {
    throw new PaymentApiError(400, "invalid_request");
  }
  const reader = request.body.getReader();
  try {
    const bytes = new Uint8Array(limit);
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > limit) {
        void reader.cancel().catch(() => {});
        throw new PaymentApiError(400, "invalid_request");
      }
      bytes.set(value, length);
      length += value.length;
    }
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PaymentApiError(400, "invalid_request");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof PaymentApiError) throw error;
    throw new PaymentApiError(400, "invalid_request");
  } finally {
    reader.releaseLock();
  }
}

function parseBytes32Hex(value: unknown, code = "invalid_request"): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value) || BigInt(value) === 0n) {
    throw new PaymentApiError(400, code);
  }
  return value.toLowerCase() as Hex;
}

function parseWallet(value: unknown): Address {
  if (typeof value !== "string" || !isAddress(value) || getAddress(value) === zeroAddress) {
    throw new PaymentApiError(400, "invalid_wallet");
  }
  return getAddress(value);
}

function parseYears(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 5) {
    throw new PaymentApiError(400, "invalid_years");
  }
  return value;
}

function parseDeadlineSeconds(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_DEADLINE_SECONDS ||
    value > MAX_DEADLINE_SECONDS
  ) {
    throw new PaymentApiError(400, "invalid_deadline");
  }
  return value;
}

function parseChoice(value: unknown): BuyChoiceMetadata {
  if (value === undefined || value === null) {
    return { mode: "keep_current", selectionRevision: 0 };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PaymentApiError(400, "invalid_choice");
  }
  const obj = value as Record<string, unknown>;
  if (obj.mode !== "keep_current" && obj.mode !== "select_after_confirm") {
    throw new PaymentApiError(400, "invalid_choice");
  }
  if (
    typeof obj.selectionRevision !== "number" ||
    !Number.isSafeInteger(obj.selectionRevision) ||
    obj.selectionRevision < 0
  ) {
    throw new PaymentApiError(400, "invalid_choice");
  }
  return { mode: obj.mode, selectionRevision: obj.selectionRevision };
}

function assertLinkedWallet(linkedWallets: readonly Address[], wallet: Address): void {
  const target = getAddress(wallet);
  const ok = linkedWallets.some((item) => isAddress(item) && getAddress(item) === target);
  if (!ok) {
    throw new PaymentApiError(403, "wallet_not_linked");
  }
}

async function checkPostOriginAndCsrf(
  request: Request,
  url: URL,
  options: MemberPaymentApiOptions,
  auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<void> {
  const expectedOrigin = options.expectedOrigin ?? url.origin;
  if (url.origin !== expectedOrigin) {
    throw new PaymentApiError(403, "origin_mismatch");
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new PaymentApiError(403, "cross_site_request");
  }
  const origin = request.headers.get("origin");
  if (origin !== expectedOrigin) {
    throw new PaymentApiError(403, "origin_mismatch");
  }
  if (auth.csrfVerified === false) {
    throw new PaymentApiError(403, "csrf_failed");
  }
  if (options.verifyCsrf) {
    const ok = await options.verifyCsrf(request);
    if (!ok) throw new PaymentApiError(403, "csrf_failed");
  }
}

function expectedClaimsScope(options: MemberPaymentApiOptions) {
  const source = parseSharedRegistrySourceV4(options.sourceOptions.source);
  if (!/^0x[0-9a-f]{64}$/i.test(options.communityId) || source.chainId === 4326) {
    throw new PaymentApiError(503, "invalid_config");
  }
  return {
    communityId: options.communityId.toLowerCase() as Hex,
    chainId: source.chainId,
    registry: getAddress(source.registry),
    deploymentBlock: source.deployment.blockNumber,
  };
}

function readEnrolledTld(options: MemberPaymentApiOptions, tld: string): StoredTldRecord {
  const scope = expectedClaimsScope(options);
  const claims = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    if (!claims.assertScopeMatches(scope)) {
      throw new V4RegistryError("indexer_scope_mismatch", "claims db scope mismatch");
    }
    const row = claims.listTlds({ includeRetired: true }).find((item) => item.tld === tld);
    if (!row) throw new PaymentApiError(404, "tld_not_found");
    if (row.namespaceId.toLowerCase() !== sharedNamespaceIdFor(tld).toLowerCase()) {
      throw new V4RegistryError("indexer_scope_mismatch", "namespace id mismatch");
    }
    if (row.retired) throw new PaymentApiError(409, "tld_retired");
    return row;
  } finally {
    claims.close();
  }
}

function normalizedEntranceLabel(options: MemberPaymentApiOptions, tld: string): string | null {
  const raw = options.entranceLabel(tld);
  if (raw === null) return null;
  const parsed = parseNameLabel(raw);
  if (!parsed) throw new PaymentApiError(503, "invalid_config");
  return parsed.ascii;
}

interface PaidQuoteResult {
  generation: bigint;
  status: number;
  reservedFor: Address;
  paymentToken: Address;
  primaryPrice: bigint;
  annualRenewalPrice: bigint;
  totalCost: bigint;
  pirateFeeBps: number;
  royaltyBps: number;
  payee: Address;
  authorityValidUntil: bigint;
  purchasable: boolean;
}

interface SaleConfigResult {
  operator: Address;
  payee: Address;
  pirateFeeBps: number;
  salesEnabled: boolean;
  royaltyBps: number;
}

interface SuccessorResult {
  active: Address;
  pending: Address;
  activateAfter: bigint;
}

interface BuySnapshot {
  authorityPaused: boolean;
  authorityOpened: boolean;
  authorityValidUntil: bigint;
  salesEnabled: boolean;
  successorActive: Address;
  tokenId: bigint;
  generation: bigint;
  status: number;
  reservedFor: Address;
  quote: PaidQuoteResult;
  usdmAsset: Address;
  yearSeconds: bigint;
  allowance: bigint;
  balance: bigint;
}

async function readBuySnapshot(
  reader: PinnedV4Reader,
  registry: Address,
  namespaceId: Hex,
  label: string,
  years: number,
  signerWallet: Address,
  v5Abi: readonly unknown[],
): Promise<BuySnapshot> {
  const [authority, sale, successor, tokenTuple, reservedFor, quote, usdmAsset, yearSeconds] =
    (await Promise.all([
      reader.read(registry, v5Abi as never, "authority", [namespaceId]),
      reader.read(registry, MEMBER_PAYMENT_V5_ABI, "saleConfig", [namespaceId]),
      reader.read(registry, MEMBER_PAYMENT_V5_ABI, "successor", [namespaceId]),
      reader.read(registry, MEMBER_PAYMENT_V5_ABI, "currentToken", [namespaceId, label]),
      reader.read(registry, MEMBER_PAYMENT_V5_ABI, "reservedFor", [namespaceId, label]),
      reader.read(registry, MEMBER_PAYMENT_V5_ABI, "quotePaid", [namespaceId, label, years]),
      reader.read(registry, MEMBER_PAYMENT_V5_ABI, "paymentToken", []),
      reader.read(registry, MEMBER_PAYMENT_V5_ABI, "YEAR", []),
    ])) as [
      AuthorityStateV4,
      SaleConfigResult,
      SuccessorResult,
      readonly [bigint, bigint, number],
      Address,
      PaidQuoteResult,
      Address,
      bigint,
    ];
  const asset = getAddress(usdmAsset);
  const [allowance, balance] = (await Promise.all([
    reader.read(asset, ERC20_PAYMENT_ABI, "allowance", [signerWallet, registry]),
    reader.read(asset, ERC20_PAYMENT_ABI, "balanceOf", [signerWallet]),
  ])) as [bigint, bigint];

  return {
    authorityPaused: authority.paused,
    authorityOpened: authority.opened,
    authorityValidUntil: authority.validUntil,
    salesEnabled: sale.salesEnabled,
    successorActive: getAddress(successor.active),
    tokenId: tokenTuple[0],
    generation: tokenTuple[1],
    status: Number(tokenTuple[2]),
    reservedFor: getAddress(reservedFor),
    quote: {
      ...quote,
      status: Number(quote.status),
      reservedFor: getAddress(quote.reservedFor),
      paymentToken: getAddress(quote.paymentToken),
      payee: getAddress(quote.payee),
      pirateFeeBps: Number(quote.pirateFeeBps),
      royaltyBps: Number(quote.royaltyBps),
    },
    usdmAsset: asset,
    yearSeconds,
    allowance,
    balance,
  };
}

function buySnapshotsAgree(a: BuySnapshot, b: BuySnapshot): boolean {
  return (
    a.authorityPaused === b.authorityPaused &&
    a.authorityOpened === b.authorityOpened &&
    a.salesEnabled === b.salesEnabled &&
    a.successorActive === b.successorActive &&
    a.tokenId === b.tokenId &&
    a.generation === b.generation &&
    a.status === b.status &&
    a.reservedFor === b.reservedFor &&
    a.quote.purchasable === b.quote.purchasable &&
    a.quote.generation === b.quote.generation &&
    a.quote.primaryPrice === b.quote.primaryPrice &&
    a.quote.annualRenewalPrice === b.quote.annualRenewalPrice &&
    a.quote.totalCost === b.quote.totalCost &&
    a.quote.royaltyBps === b.quote.royaltyBps &&
    a.usdmAsset === b.usdmAsset &&
    a.allowance === b.allowance &&
    a.balance === b.balance
  );
}

interface RenewSnapshot {
  tokenId: bigint;
  generation: bigint;
  status: number;
  holder: Address;
  currentExpiry: bigint;
  recordVersion: bigint;
  annualRenewalPrice: bigint;
  royaltyBps: number;
  usdmAsset: Address;
  yearSeconds: bigint;
  graceSeconds: bigint;
  maxRemaining: bigint;
  allowance: bigint;
  balance: bigint;
}

async function readRenewSnapshot(
  reader: PinnedV4Reader,
  registry: Address,
  namespaceId: Hex,
  label: string,
  signerWallet: Address,
): Promise<RenewSnapshot> {
  const [tokenTuple, usdmAsset, yearSeconds, graceSeconds, maxRemaining] = (await Promise.all([
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "currentToken", [namespaceId, label]),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "paymentToken", []),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "YEAR", []),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "GRACE", []),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "MAX_REMAINING", []),
  ])) as [readonly [bigint, bigint, number], Address, bigint, bigint, bigint];

  const [tokenId, generation, rawStatus] = tokenTuple;
  const status = Number(rawStatus);
  const asset = getAddress(usdmAsset);
  const [allowance, balance] = (await Promise.all([
    reader.read(asset, ERC20_PAYMENT_ABI, "allowance", [signerWallet, registry]),
    reader.read(asset, ERC20_PAYMENT_ABI, "balanceOf", [signerWallet]),
  ])) as [bigint, bigint];

  if (generation === 0n || tokenId === 0n) {
    return {
      tokenId,
      generation,
      status,
      holder: zeroAddress,
      currentExpiry: 0n,
      recordVersion: 0n,
      annualRenewalPrice: 0n,
      royaltyBps: 0,
      usdmAsset: asset,
      yearSeconds,
      graceSeconds,
      maxRemaining,
      allowance,
      balance,
    };
  }

  const [holder, currentExpiry, recordVersion, annualRenewalPrice, royaltyBps] = (await Promise.all([
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "registrant", [tokenId]),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "expiresAt", [tokenId]),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "recordVersion", [tokenId]),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "lockedRenewalPrice", [tokenId]),
    reader.read(registry, MEMBER_PAYMENT_V5_ABI, "lockedRoyaltyBps", [tokenId]),
  ])) as [Address, bigint, bigint, bigint, number];

  return {
    tokenId,
    generation,
    status,
    holder: getAddress(holder),
    currentExpiry,
    recordVersion,
    annualRenewalPrice,
    royaltyBps: Number(royaltyBps),
    usdmAsset: asset,
    yearSeconds,
    graceSeconds,
    maxRemaining,
    allowance,
    balance,
  };
}

function renewSnapshotsAgree(a: RenewSnapshot, b: RenewSnapshot): boolean {
  return (
    a.tokenId === b.tokenId &&
    a.generation === b.generation &&
    a.status === b.status &&
    a.holder === b.holder &&
    a.currentExpiry === b.currentExpiry &&
    a.recordVersion === b.recordVersion &&
    a.annualRenewalPrice === b.annualRenewalPrice &&
    a.royaltyBps === b.royaltyBps &&
    a.usdmAsset === b.usdmAsset &&
    a.allowance === b.allowance &&
    a.balance === b.balance
  );
}

function selectNextStep(
  intent: MemberPaymentIntentRecord,
  allowance: bigint,
): UnsignedPaymentStep {
  if (intent.totalCost > 0n && allowance < intent.totalCost) {
    if (allowance > 0n) {
      return encodeResetStep(
        intent.chainId,
        intent.signerWallet,
        intent.usdmAsset,
        intent.registry,
        allowance,
      );
    }
    return encodeApproveStep(
      intent.chainId,
      intent.signerWallet,
      intent.usdmAsset,
      intent.registry,
      intent.totalCost,
      allowance,
    );
  }
  return intent.action === "buy" ? encodeRegisterStep(intent) : encodeRenewStep(intent);
}

function approvalExposure(intent: MemberPaymentIntentRecord, allowance: bigint) {
  const approvalWarning =
    intent.totalCost > 0n
      ? "ERC-20 approvals have no on-chain expiry guard; only exact required allowance is requested."
      : null;
  return {
    approvalWarning,
    residualAllowance: allowance,
    hasResidualAllowance: allowance > 0n,
  };
}

function simulationFailureToError(
  failure: DecodedSimulationFailure,
  intent: MemberPaymentIntentRecord,
  allowance: bigint,
): PaymentApiError {
  const exposure = approvalExposure(intent, allowance);
  switch (failure.kind) {
    case "expiry_mismatch":
      return new PaymentApiError(409, "terms_changed", {
        quoteId: intent.quoteId,
        expectedExpiry: failure.expectedExpiry,
        currentExpiry: failure.currentExpiry,
        ...exposure,
      });
    case "unavailable":
      return new PaymentApiError(409, "name_unavailable", { quoteId: intent.quoteId, ...exposure });
    case "reserved":
      return new PaymentApiError(409, "name_reserved", {
        quoteId: intent.quoteId,
        reservedFor: failure.reservedFor,
        ...exposure,
      });
    case "deadline_expired":
      return new PaymentApiError(409, "deadline_expired", {
        quoteId: intent.quoteId,
        deadline: intent.deadline,
        ...exposure,
      });
    case "terms_changed":
      return new PaymentApiError(409, "terms_changed", {
        quoteId: intent.quoteId,
        reason: failure.errorName,
        ...exposure,
      });
    case "not_renewable":
      return new PaymentApiError(409, "not_renewable", {
        quoteId: intent.quoteId,
        statusCode: failure.status,
        ...exposure,
      });
    case "term_too_long":
      return new PaymentApiError(409, "term_too_long", { quoteId: intent.quoteId, ...exposure });
    case "namespace_moved":
      return new PaymentApiError(409, "namespace_moved", {
        quoteId: intent.quoteId,
        successor: failure.successor,
        ...exposure,
      });
    default:
      return new PaymentApiError(409, "simulation_reverted", {
        quoteId: intent.quoteId,
        reason: failure.errorName,
        ...exposure,
      });
  }
}

function appendConfirmedStep(
  existing: readonly ConfirmedPaymentStepProof[],
  proof: ConfirmedPaymentStepProof,
): ConfirmedPaymentStepProof[] {
  const key = proof.txHash.toLowerCase();
  if (existing.some((item) => item.txHash.toLowerCase() === key)) {
    return [...existing];
  }
  return [...existing, proof];
}

function headsOrdered(
  safe: { number: bigint; hash: Hex; timestamp: bigint },
  latest: { number: bigint; hash: Hex; timestamp: bigint },
): boolean {
  return (
    latest.number >= safe.number &&
    latest.timestamp >= safe.timestamp &&
    (latest.number !== safe.number || latest.hash.toLowerCase() === safe.hash.toLowerCase())
  );
}

function formatQuoteSummary(
  record: StoredMemberPaymentIntent,
  allowance: bigint,
  extra: Record<string, unknown> = {},
) {
  const { intent, progress } = record;
  return {
    quoteId: intent.quoteId,
    action: intent.action,
    tld: intent.tld,
    namespaceId: intent.namespaceId,
    label: intent.label,
    name: `${intent.label}.${intent.tld}`,
    shownName: formatShownName(intent.label, intent.tld),
    signerWallet: intent.signerWallet,
    chainId: intent.chainId,
    registry: intent.registry,
    usdmAsset: intent.usdmAsset,
    tokenId: intent.tokenId,
    generation: intent.generation,
    years: intent.years,
    expectedExpiry: intent.expectedExpiry,
    proposedExpiry: intent.proposedExpiry,
    firstYearPrice: intent.firstYearPrice,
    annualRenewalPrice: intent.annualRenewalPrice,
    totalCost: intent.totalCost,
    maxCost: intent.maxCost,
    maxRenewalPrice: intent.maxRenewalPrice,
    royaltyBps: intent.royaltyBps,
    maxRoyaltyBps: intent.maxRoyaltyBps,
    deadline: intent.deadline,
    holder: intent.holder,
    recordVersion: intent.recordVersion,
    holderBindingDisclosure: intent.holderBindingDisclosure,
    ...(intent.action === "buy"
      ? {
          choice: intent.choice,
          published: false,
          publicationDisclosure: BUY_PUBLICATION_DISCLOSURE,
        }
      : {}),
    confirmedSteps: progress.confirmedSteps,
    pendingTxHash: progress.pendingTxHash,
    ...approvalExposure(intent, allowance),
    ...extra,
  };
}

async function handleQuote(
  request: Request,
  url: URL,
  options: MemberPaymentApiOptions,
  auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<Response> {
  await checkPostOriginAndCsrf(request, url, options, auth);
  const body = await readJsonBody(request);
  const action = body.action;
  if (action !== "buy" && action !== "renew") {
    throw new PaymentApiError(400, "invalid_action");
  }
  const tld = typeof body.tld === "string" ? parseTldLabel(body.tld) : null;
  if (!tld) throw new PaymentApiError(400, "invalid_tld");
  const parsedLabel = typeof body.label === "string" ? parseNameLabel(body.label) : null;
  if (!parsedLabel) throw new PaymentApiError(400, "invalid_label");
  const label = parsedLabel.ascii;
  const years = parseYears(body.years);
  const signerWallet = parseWallet(body.signerWallet);
  assertLinkedWallet(auth.linkedWallets, signerWallet);

  const row = readEnrolledTld(options, tld);
  const entrance = normalizedEntranceLabel(options, tld);
  if (entrance !== null && label === entrance) {
    throw new PaymentApiError(403, "entrance_label_forbidden");
  }

  const deadlineSec = parseDeadlineSeconds(
    body.deadlineSeconds,
    options.defaultDeadlineSeconds ?? DEFAULT_DEADLINE_SECONDS,
  );
  const choice = action === "buy" ? parseChoice(body.choice) : null;

  const v = await verifySharedSourceV4(options.sourceOptions);
  let finished = false;
  try {
    const latest = await PinnedV4Reader.open(
      options.sourceOptions.rpcUrl,
      "latest",
      BigInt(v.source.chainId),
      options.sourceOptions.rpcRetry,
    );
    if (!headsOrdered(v.reader.block, latest.block)) {
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      return json({ status: "waiting", reason: "heads_unsettled" });
    }

    const now = latest.block.timestamp;
    const quoteId = `0x${randomBytes(32).toString("hex")}` as Hex;

    if (action === "buy") {
      const [safeSnap, latestSnap] = await Promise.all([
        readBuySnapshot(v.reader, v.source.registry, row.namespaceId, label, years, signerWallet, v.abi),
        readBuySnapshot(latest, v.source.registry, row.namespaceId, label, years, signerWallet, v.abi),
      ]);
      if (!buySnapshotsAgree(safeSnap, latestSnap)) {
        await Promise.all([latest.verifyCanonical(), v.finish()]);
        finished = true;
        return json({
          status: "waiting",
          reason: "heads_unsettled",
          residualAllowance: latestSnap.allowance,
        });
      }

      if (
        !safeSnap.authorityOpened ||
        safeSnap.authorityPaused ||
        safeSnap.authorityValidUntil <= now ||
        safeSnap.successorActive !== zeroAddress ||
        !safeSnap.salesEnabled
      ) {
        throw new PaymentApiError(409, "sales_unavailable");
      }

      // Check reservedFor separately from quotePaid (V5 quotePaid omits reservation eligibility).
      if (safeSnap.reservedFor !== zeroAddress && safeSnap.reservedFor !== signerWallet) {
        throw new PaymentApiError(409, "name_reserved", { reservedFor: safeSnap.reservedFor });
      }

      if (
        !safeSnap.quote.purchasable ||
        (safeSnap.status !== NameStatusV5.Unknown && safeSnap.status !== NameStatusV5.Released)
      ) {
        throw new PaymentApiError(409, "name_unavailable");
      }

      if (safeSnap.quote.paymentToken !== safeSnap.usdmAsset) {
        throw new PaymentApiError(409, "terms_changed");
      }

      if (safeSnap.balance < safeSnap.quote.totalCost) {
        throw new PaymentApiError(409, "insufficient_funds", {
          required: safeSnap.quote.totalCost,
          balance: safeSnap.balance,
          residualAllowance: safeSnap.allowance,
        });
      }

      const nextGeneration = safeSnap.generation + 1n;
      const expectedTokenId = sharedTokenIdFor(sharedNameKeyFor(row.namespaceId, label), nextGeneration);
      const intent: MemberPaymentIntentRecord = {
        quoteId,
        subject: auth.subject,
        signerWallet,
        chainId: v.source.chainId,
        registry: getAddress(v.source.registry),
        usdmAsset: safeSnap.usdmAsset,
        communityId: options.communityId.toLowerCase() as Hex,
        tld,
        namespaceId: row.namespaceId,
        enrollmentEpoch: row.enrollmentEpoch,
        entranceLabel: entrance,
        label,
        action: "buy",
        tokenId: expectedTokenId,
        generation: nextGeneration,
        holder: null,
        recordVersion: null,
        holderBindingDisclosure: null,
        pinnedBlockNumber: v.reader.block.number,
        pinnedBlockHash: v.reader.block.hash,
        expectedExpiry: null,
        years,
        proposedExpiry: now + BigInt(years) * safeSnap.yearSeconds,
        yearSeconds: safeSnap.yearSeconds,
        firstYearPrice: safeSnap.quote.primaryPrice,
        annualRenewalPrice: safeSnap.quote.annualRenewalPrice,
        totalCost: safeSnap.quote.totalCost,
        maxCost: safeSnap.quote.totalCost,
        maxRenewalPrice: safeSnap.quote.annualRenewalPrice,
        royaltyBps: safeSnap.quote.royaltyBps,
        maxRoyaltyBps: safeSnap.quote.royaltyBps,
        deadline: now + BigInt(deadlineSec),
        choice,
      };

      const step = selectNextStep(intent, safeSnap.allowance);
      const sim = await simulateUnsignedStep(latest.client, latest.block.hash, intent, step);
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      if (!sim.ok) {
        throw simulationFailureToError(sim.failure, intent, safeSnap.allowance);
      }

      const record = options.store.create(intent, {
        handedOutStep: step,
        pendingTxHash: null,
        confirmedSteps: [],
        status: "open",
        conflictReason: null,
      });

      return json(
        formatQuoteSummary(record, safeSnap.allowance, {
          status: "ready",
          call: step,
          checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash },
          latestBlock: { number: latest.block.number, hash: latest.block.hash },
        }),
      );
    }

    // Renew flow
    const [safeSnap, latestSnap] = await Promise.all([
      readRenewSnapshot(v.reader, v.source.registry, row.namespaceId, label, signerWallet),
      readRenewSnapshot(latest, v.source.registry, row.namespaceId, label, signerWallet),
    ]);
    if (!renewSnapshotsAgree(safeSnap, latestSnap)) {
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      return json({
        status: "waiting",
        reason: "heads_unsettled",
        residualAllowance: latestSnap.allowance,
      });
    }

    if (
      (safeSnap.status !== NameStatusV5.Active && safeSnap.status !== NameStatusV5.Grace) ||
      safeSnap.generation === 0n
    ) {
      throw new PaymentApiError(409, "not_renewable", { statusCode: safeSnap.status });
    }
    if (safeSnap.holder !== signerWallet) {
      throw new PaymentApiError(403, "not_holder", { currentHolder: safeSnap.holder });
    }
    if (safeSnap.status === NameStatusV5.Grace && now > safeSnap.currentExpiry + safeSnap.graceSeconds) {
      throw new PaymentApiError(409, "not_renewable", { statusCode: safeSnap.status });
    }

    const proposedExpiry = safeSnap.currentExpiry + BigInt(years) * safeSnap.yearSeconds;
    if (proposedExpiry > now + safeSnap.maxRemaining) {
      throw new PaymentApiError(409, "term_too_long", {
        currentExpiry: safeSnap.currentExpiry,
        proposedExpiry,
        maxExpiry: now + safeSnap.maxRemaining,
      });
    }

    const totalCost = safeSnap.annualRenewalPrice * BigInt(years);
    if (safeSnap.balance < totalCost) {
      throw new PaymentApiError(409, "insufficient_funds", {
        required: totalCost,
        balance: safeSnap.balance,
        residualAllowance: safeSnap.allowance,
      });
    }

    const intent: MemberPaymentIntentRecord = {
      quoteId,
      subject: auth.subject,
      signerWallet,
      chainId: v.source.chainId,
      registry: getAddress(v.source.registry),
      usdmAsset: safeSnap.usdmAsset,
      communityId: options.communityId.toLowerCase() as Hex,
      tld,
      namespaceId: row.namespaceId,
      enrollmentEpoch: row.enrollmentEpoch,
      entranceLabel: entrance,
      label,
      action: "renew",
      tokenId: safeSnap.tokenId,
      generation: safeSnap.generation,
      holder: safeSnap.holder,
      recordVersion: safeSnap.recordVersion,
      holderBindingDisclosure: HOLDER_BINDING_DISCLOSURE,
      pinnedBlockNumber: v.reader.block.number,
      pinnedBlockHash: v.reader.block.hash,
      expectedExpiry: safeSnap.currentExpiry,
      years,
      proposedExpiry,
      yearSeconds: safeSnap.yearSeconds,
      firstYearPrice: null,
      annualRenewalPrice: safeSnap.annualRenewalPrice,
      totalCost,
      maxCost: totalCost,
      maxRenewalPrice: null,
      royaltyBps: safeSnap.royaltyBps,
      maxRoyaltyBps: null,
      deadline: now + BigInt(deadlineSec),
      choice: null,
    };

    const step = selectNextStep(intent, safeSnap.allowance);
    const sim = await simulateUnsignedStep(latest.client, latest.block.hash, intent, step);
    await Promise.all([latest.verifyCanonical(), v.finish()]);
    finished = true;
    if (!sim.ok) {
      throw simulationFailureToError(sim.failure, intent, safeSnap.allowance);
    }

    const record = options.store.create(intent, {
      handedOutStep: step,
      pendingTxHash: null,
      confirmedSteps: [],
      status: "open",
      conflictReason: null,
    });

    return json(
      formatQuoteSummary(record, safeSnap.allowance, {
        status: "ready",
        call: step,
        checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash },
        latestBlock: { number: latest.block.number, hash: latest.block.hash },
      }),
    );
  } finally {
    if (!finished) await v.finish();
  }
}

async function handleResume(
  request: Request,
  url: URL,
  options: MemberPaymentApiOptions,
  auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<Response> {
  await checkPostOriginAndCsrf(request, url, options, auth);
  const body = await readJsonBody(request);
  const quoteId = parseBytes32Hex(body.quoteId);
  const submittedTxHash =
    body.transactionHash === undefined || body.transactionHash === null
      ? null
      : parseBytes32Hex(body.transactionHash);

  let record = options.store.get(quoteId);
  if (!record || record.intent.subject !== auth.subject) {
    throw new PaymentApiError(404, "quote_not_found");
  }
  assertLinkedWallet(auth.linkedWallets, record.intent.signerWallet);

  const row = readEnrolledTld(options, record.intent.tld);
  if (row.enrollmentEpoch !== record.intent.enrollmentEpoch) {
    throw new PaymentApiError(409, "enrollment_changed");
  }
  const entrance = normalizedEntranceLabel(options, record.intent.tld);
  if (entrance !== null && record.intent.label === entrance) {
    throw new PaymentApiError(403, "entrance_label_forbidden");
  }

  const v = await verifySharedSourceV4(options.sourceOptions);
  let finished = false;
  try {
    const latest = await PinnedV4Reader.open(
      options.sourceOptions.rpcUrl,
      "latest",
      BigInt(v.source.chainId),
      options.sourceOptions.rpcRetry,
    );

    const { intent } = record;
    const readAllowance = async () =>
      (await v.reader.read(intent.usdmAsset, ERC20_PAYMENT_ABI, "allowance", [
        intent.signerWallet,
        intent.registry,
      ])) as bigint;

    // Step 1: Reconcile any previously confirmed step proofs against canonical `safe`
    // (handles reorg rollbacks cleanly without inventing a new charge or advancing expectedExpiry).
    if (record.progress.confirmedSteps.length > 0) {
      const kept: ConfirmedPaymentStepProof[] = [];
      const orphanedHashes: Hex[] = [];
      for (const proof of record.progress.confirmedSteps) {
        const canonical = await isPinCanonicalAtSafe(
          v.reader.client,
          v.reader.block.number,
          proof.blockNumber,
          proof.blockHash,
        );
        if (canonical) {
          kept.push(proof);
        } else {
          orphanedHashes.push(proof.txHash);
        }
      }
      if (orphanedHashes.length > 0) {
        const reopened = options.store.advance(
          record,
          {
            handedOutStep: record.progress.handedOutStep,
            pendingTxHash: null,
            confirmedSteps: kept,
            status: "open",
            conflictReason: null,
          },
          { releaseTxHashes: orphanedHashes },
        );
        if (!reopened.ok) {
          throw new PaymentApiError(409, "progress_changed");
        }
        record = reopened.record;
      }
    }

    // Step 2: If already canonically settled, return settled summary with current on-chain state separately.
    if (record.progress.status === "settled") {
      const finalProof = record.progress.confirmedSteps.find(
        (step) => !step.reverted && (step.stepKind === "register" || step.stepKind === "renew"),
      );
      const allowance = await readAllowance();
      const currentState =
        intent.action === "renew"
          ? await readRenewSnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.signerWallet)
          : null;
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      return json(
        formatQuoteSummary(record, allowance, {
          status: "settled",
          executedExpiry: finalProof?.newExpiry ?? intent.proposedExpiry,
          executedTokenId: finalProof?.tokenId ?? intent.tokenId,
          currentOnChainState: currentState
            ? {
                status: currentState.status,
                holder: currentState.holder,
                currentExpiry: currentState.currentExpiry,
                recordVersion: currentState.recordVersion,
              }
            : undefined,
        }),
      );
    }

    // Step 3: Check submitted or stored transactionHash BEFORE deadline / expiry checks,
    // so an already-mined valid transaction settles historically even after deadline or later expiry moves.
    const candidateHash = submittedTxHash ?? record.progress.pendingTxHash;
    const expectedStep =
      record.progress.handedOutStep ??
      (intent.action === "buy" ? encodeRegisterStep(intent) : encodeRenewStep(intent));

    if (candidateHash) {
      const outcome = await verifyCanonicalStepReceipt(
        v.reader.client,
        v.reader.block.number,
        intent,
        expectedStep,
        candidateHash,
      );

      if (outcome.state === "waiting") {
        if (submittedTxHash && submittedTxHash !== record.progress.pendingTxHash) {
          const saved = options.store.advance(record, {
            ...record.progress,
            handedOutStep: expectedStep,
            pendingTxHash: submittedTxHash,
          });
          if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
          record = saved.record;
        }
        const allowance = await readAllowance();
        await Promise.all([latest.verifyCanonical(), v.finish()]);
        finished = true;
        return json(
          formatQuoteSummary(record, allowance, {
            status: "waiting",
            reason: outcome.reason,
          }),
        );
      }

      if (outcome.state === "mismatch") {
        // Clear pendingTxHash only if the mismatched hash is the stored pendingTxHash;
        // never wipe a different existing valid waiting pendingTxHash.
        if (
          record.progress.pendingTxHash !== null &&
          candidateHash.toLowerCase() === record.progress.pendingTxHash.toLowerCase()
        ) {
          const dropped = options.store.advance(record, {
            ...record.progress,
            pendingTxHash: null,
          });
          if (!dropped.ok) throw new PaymentApiError(409, "progress_changed");
        }
        const allowance = await readAllowance();
        await Promise.all([latest.verifyCanonical(), v.finish()]);
        finished = true;
        return json(
          {
            status: "conflict",
            error: "transaction_mismatch",
            quoteId: intent.quoteId,
            ...approvalExposure(intent, allowance),
          },
          409,
        );
      }

      if (outcome.state === "reverted") {
        const nextSteps = appendConfirmedStep(record.progress.confirmedSteps, outcome.proof);
        const saved = options.store.advance(record, {
          handedOutStep: expectedStep,
          pendingTxHash: null,
          confirmedSteps: nextSteps,
          status: "reverted",
          conflictReason: "transaction_reverted",
        });
        if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
        const allowance = await readAllowance();
        const currentRenew =
          intent.action === "renew"
            ? await readRenewSnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.signerWallet)
            : null;
        await Promise.all([latest.verifyCanonical(), v.finish()]);
        finished = true;
        return json(
          {
            status: "reverted",
            error: "transaction_reverted",
            quoteId: intent.quoteId,
            proof: outcome.proof,
            ...(currentRenew
              ? {
                  expectedExpiry: intent.expectedExpiry,
                  currentExpiry: currentRenew.currentExpiry,
                }
              : {}),
            ...approvalExposure(intent, allowance),
          },
          409,
        );
      }

      // Confirmed success at safe!
      const isFinal = expectedStep.kind === "register" || expectedStep.kind === "renew";
      const nextSteps = appendConfirmedStep(record.progress.confirmedSteps, outcome.proof);
      const advanced = options.store.advance(
        record,
        {
          handedOutStep: isFinal ? null : expectedStep,
          pendingTxHash: null,
          confirmedSteps: nextSteps,
          status: isFinal ? "settled" : "open",
          conflictReason: null,
        },
        {
          claimTx: {
            chainId: intent.chainId,
            txHash: candidateHash,
            stepKind: expectedStep.kind,
          },
        },
      );
      if (!advanced.ok) {
        if (advanced.reason === "settlement_tx_already_claimed") {
          if (
            record.progress.pendingTxHash !== null &&
            candidateHash.toLowerCase() === record.progress.pendingTxHash.toLowerCase()
          ) {
            options.store.advance(record, { ...record.progress, pendingTxHash: null });
          }
          const allowance = await readAllowance();
          await Promise.all([latest.verifyCanonical(), v.finish()]);
          finished = true;
          return json(
            {
              status: "conflict",
              error: "settlement_tx_already_claimed",
              quoteId: intent.quoteId,
              ...approvalExposure(intent, allowance),
            },
            409,
          );
        }
        throw new PaymentApiError(409, "progress_changed");
      }
      record = advanced.record;

      if (isFinal) {
        const allowance = await readAllowance();
        const currentState =
          intent.action === "renew"
            ? await readRenewSnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.signerWallet)
            : null;
        await Promise.all([latest.verifyCanonical(), v.finish()]);
        finished = true;
        return json(
          formatQuoteSummary(record, allowance, {
            status: "settled",
            executedExpiry: outcome.proof.newExpiry ?? intent.proposedExpiry,
            executedTokenId: outcome.proof.tokenId ?? intent.tokenId,
            currentOnChainState: currentState
              ? {
                  status: currentState.status,
                  holder: currentState.holder,
                  currentExpiry: currentState.currentExpiry,
                  recordVersion: currentState.recordVersion,
                }
              : undefined,
          }),
        );
      }
    }

    // Step 4: No final settlement yet. Check deadline, freshness, drift, and hand out next step.
    const now = latest.block.timestamp;
    if (now > intent.deadline) {
      const allowance = await readAllowance();
      if (record.progress.status !== "expired") {
        options.store.advance(record, {
          ...record.progress,
          handedOutStep: null,
          pendingTxHash: null,
          status: "expired",
          conflictReason: "deadline_expired",
        });
      }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      return json(
        {
          status: "expired",
          error: "deadline_expired",
          quoteId: intent.quoteId,
          deadline: intent.deadline,
          ...approvalExposure(intent, allowance),
        },
        409,
      );
    }

    if (!headsOrdered(v.reader.block, latest.block)) {
      const allowance = await readAllowance();
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      return json(
        formatQuoteSummary(record, allowance, {
          status: "waiting",
          reason: "heads_unsettled",
        }),
      );
    }

    if (intent.action === "buy") {
      const [safeSnap, latestSnap] = await Promise.all([
        readBuySnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.years, intent.signerWallet, v.abi),
        readBuySnapshot(latest, intent.registry, intent.namespaceId, intent.label, intent.years, intent.signerWallet, v.abi),
      ]);
      if (!buySnapshotsAgree(safeSnap, latestSnap)) {
        await Promise.all([latest.verifyCanonical(), v.finish()]);
        finished = true;
        return json(
          formatQuoteSummary(record, latestSnap.allowance, {
            status: "waiting",
            reason: "heads_unsettled",
          }),
        );
      }
      if (safeSnap.reservedFor !== zeroAddress && safeSnap.reservedFor !== intent.signerWallet) {
        throw new PaymentApiError(409, "name_reserved", {
          quoteId: intent.quoteId,
          reservedFor: safeSnap.reservedFor,
          ...approvalExposure(intent, safeSnap.allowance),
        });
      }
      if (
        !safeSnap.quote.purchasable ||
        (safeSnap.status !== NameStatusV5.Unknown && safeSnap.status !== NameStatusV5.Released) ||
        safeSnap.generation + 1n !== intent.generation
      ) {
        throw new PaymentApiError(409, "name_unavailable", {
          quoteId: intent.quoteId,
          ...approvalExposure(intent, safeSnap.allowance),
        });
      }
      if (
        safeSnap.quote.paymentToken !== safeSnap.usdmAsset ||
        safeSnap.quote.totalCost !== intent.totalCost ||
        safeSnap.quote.annualRenewalPrice !== intent.annualRenewalPrice ||
        safeSnap.quote.royaltyBps !== intent.royaltyBps
      ) {
        throw new PaymentApiError(409, "terms_changed", {
          quoteId: intent.quoteId,
          ...approvalExposure(intent, safeSnap.allowance),
        });
      }
      if (safeSnap.balance < intent.totalCost) {
        throw new PaymentApiError(409, "insufficient_funds", {
          quoteId: intent.quoteId,
          required: intent.totalCost,
          balance: safeSnap.balance,
          ...approvalExposure(intent, safeSnap.allowance),
        });
      }

      const nextStep = selectNextStep(intent, safeSnap.allowance);
      const sim = await simulateUnsignedStep(latest.client, latest.block.hash, intent, nextStep);
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      if (!sim.ok) {
        throw simulationFailureToError(sim.failure, intent, safeSnap.allowance);
      }
      const saved = options.store.advance(record, {
        ...record.progress,
        handedOutStep: nextStep,
        pendingTxHash: null,
        status: "open",
        conflictReason: null,
      });
      if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
      return json(
        formatQuoteSummary(saved.record, safeSnap.allowance, {
          status: "ready",
          call: nextStep,
          checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash },
          latestBlock: { number: latest.block.number, hash: latest.block.hash },
        }),
      );
    }

    // Renew resume preflight
    const [safeSnap, latestSnap] = await Promise.all([
      readRenewSnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.signerWallet),
      readRenewSnapshot(latest, intent.registry, intent.namespaceId, intent.label, intent.signerWallet),
    ]);
    if (!renewSnapshotsAgree(safeSnap, latestSnap)) {
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      finished = true;
      return json(
        formatQuoteSummary(record, latestSnap.allowance, {
          status: "waiting",
          reason: "heads_unsettled",
        }),
      );
    }

    if (
      (safeSnap.status !== NameStatusV5.Active && safeSnap.status !== NameStatusV5.Grace) ||
      safeSnap.tokenId !== intent.tokenId
    ) {
      throw new PaymentApiError(409, "not_renewable", {
        quoteId: intent.quoteId,
        statusCode: safeSnap.status,
        ...approvalExposure(intent, safeSnap.allowance),
      });
    }

    // NEVER silently advance expectedExpiry on resume/retry.
    if (safeSnap.currentExpiry !== intent.expectedExpiry) {
      throw new PaymentApiError(409, "terms_changed", {
        quoteId: intent.quoteId,
        expectedExpiry: intent.expectedExpiry,
        currentExpiry: safeSnap.currentExpiry,
        ...approvalExposure(intent, safeSnap.allowance),
      });
    }

    if (safeSnap.holder !== intent.holder) {
      throw new PaymentApiError(409, "holder_changed", {
        quoteId: intent.quoteId,
        holderChanged: true,
        reviewedHolder: intent.holder,
        currentHolder: safeSnap.holder,
        holderBindingDisclosure: HOLDER_BINDING_DISCLOSURE,
        ...approvalExposure(intent, safeSnap.allowance),
      });
    }

    if (safeSnap.recordVersion !== intent.recordVersion) {
      throw new PaymentApiError(409, "record_version_changed", {
        quoteId: intent.quoteId,
        recordVersionChanged: true,
        reviewedRecordVersion: intent.recordVersion,
        currentRecordVersion: safeSnap.recordVersion,
        holderBindingDisclosure: HOLDER_BINDING_DISCLOSURE,
        ...approvalExposure(intent, safeSnap.allowance),
      });
    }

    if (safeSnap.balance < intent.totalCost) {
      throw new PaymentApiError(409, "insufficient_funds", {
        quoteId: intent.quoteId,
        required: intent.totalCost,
        balance: safeSnap.balance,
        ...approvalExposure(intent, safeSnap.allowance),
      });
    }

    const nextStep = selectNextStep(intent, safeSnap.allowance);
    const sim = await simulateUnsignedStep(latest.client, latest.block.hash, intent, nextStep);
    await Promise.all([latest.verifyCanonical(), v.finish()]);
    finished = true;
    if (!sim.ok) {
      throw simulationFailureToError(sim.failure, intent, safeSnap.allowance);
    }

    const saved = options.store.advance(record, {
      ...record.progress,
      handedOutStep: nextStep,
      pendingTxHash: null,
      status: "open",
      conflictReason: null,
    });
    if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
    return json(
      formatQuoteSummary(saved.record, safeSnap.allowance, {
        status: "ready",
        call: nextStep,
        checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash },
        latestBlock: { number: latest.block.number, hash: latest.block.hash },
      }),
    );
  } finally {
    if (!finished) await v.finish();
  }
}

export type ExpiryReminderBucket = "grace" | "7d" | "30d";

export interface MemberExpiryReminderItem {
  readonly bucket: ExpiryReminderBucket;
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly tokenId: string;
  readonly owner: Address;
  readonly currentExpiry: string;
  readonly graceEndsAt: string;
  readonly secondsRemaining: string;
  readonly annualRenewalPrice: string;
  readonly availableYears: number;
}

const BUCKET_ORDER: Record<ExpiryReminderBucket, number> = {
  grace: 0,
  "7d": 1,
  "30d": 2,
};

async function handleReminders(
  options: MemberPaymentApiOptions,
  auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<Response> {
  const scope = expectedClaimsScope(options);
  const wallets = Array.from(
    new Set(
      auth.linkedWallets
        .filter((wallet) => isAddress(wallet) && getAddress(wallet) !== zeroAddress)
        .map((wallet) => getAddress(wallet).toLowerCase()),
    ),
  );

  // Validate claims DB scope strictly read-only.
  const claimsHandle = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    if (!claimsHandle.assertScopeMatches(scope)) {
      throw new V4RegistryError("indexer_scope_mismatch", "claims db scope mismatch");
    }
  } finally {
    claimsHandle.close();
  }

  interface TokenRow {
    tld: string;
    namespace_id: string;
    label: string;
    token_id: string;
    owner: string;
  }

  let candidateRows: TokenRow[] = [];
  if (wallets.length > 0) {
    const db = new DatabaseSync(options.claimsDbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      const placeholders = wallets.map(() => "?").join(", ");
      candidateRows = db
        .prepare(
          `SELECT tok.tld, tok.namespace_id, tok.label, tok.token_id, tok.owner
           FROM pirate_v5_tokens tok
           JOIN pirate_v4_tlds t ON lower(t.namespace_id) = lower(tok.namespace_id)
           WHERE t.retired = 0
             AND tok.exported = 0
             AND tok.superseded = 0
             AND lower(tok.owner) IN (${placeholders})`,
        )
        .all(...wallets) as unknown as TokenRow[];
    } finally {
      db.close();
    }
  }

  const v = await verifySharedSourceV4(options.sourceOptions);
  try {
    const now = v.reader.block.timestamp;
    const [yearSeconds, graceSeconds, maxRemaining] = (await Promise.all([
      v.reader.read(v.source.registry, MEMBER_PAYMENT_V5_ABI, "YEAR", []),
      v.reader.read(v.source.registry, MEMBER_PAYMENT_V5_ABI, "GRACE", []),
      v.reader.read(v.source.registry, MEMBER_PAYMENT_V5_ABI, "MAX_REMAINING", []),
    ])) as [bigint, bigint, bigint];

    const walletSet = new Set(wallets);
    const reminders: MemberExpiryReminderItem[] = [];

    for (const row of candidateRows) {
      const tld = parseTldLabel(row.tld);
      const parsedLabel = parseNameLabel(row.label);
      if (!tld || !parsedLabel) continue;
      const entrance = normalizedEntranceLabel(options, tld);
      if (entrance !== null && parsedLabel.ascii === entrance) continue;

      const namespaceId = sharedNamespaceIdFor(tld);
      const [tokenId, generation, rawStatus] = (await v.reader.read(
        v.source.registry,
        MEMBER_PAYMENT_V5_ABI,
        "currentToken",
        [namespaceId, parsedLabel.ascii],
      )) as readonly [bigint, bigint, number];
      const status = Number(rawStatus);
      if (
        generation === 0n ||
        BigInt(row.token_id) !== tokenId ||
        (status !== NameStatusV5.Active && status !== NameStatusV5.Grace)
      ) {
        continue;
      }

      const [holder, currentExpiry, annualRenewalPrice] = (await Promise.all([
        v.reader.read(v.source.registry, MEMBER_PAYMENT_V5_ABI, "registrant", [tokenId]),
        v.reader.read(v.source.registry, MEMBER_PAYMENT_V5_ABI, "expiresAt", [tokenId]),
        v.reader.read(v.source.registry, MEMBER_PAYMENT_V5_ABI, "lockedRenewalPrice", [tokenId]),
      ])) as [Address, bigint, bigint];

      const checksumHolder = getAddress(holder);
      if (!walletSet.has(checksumHolder.toLowerCase())) continue;

      const graceEndsAt = currentExpiry + graceSeconds;
      if (now >= graceEndsAt) continue;

      const remaining = currentExpiry - now;
      let bucket: ExpiryReminderBucket | null = null;
      if (now >= currentExpiry) {
        bucket = "grace";
      } else if (remaining <= DAYS_7_SEC) {
        bucket = "7d";
      } else if (remaining <= DAYS_30_SEC) {
        bucket = "30d";
      }
      if (!bucket) continue;

      const headroom = now + maxRemaining - currentExpiry;
      const rawYears = headroom > 0n && yearSeconds > 0n ? Number(headroom / yearSeconds) : 0;
      const availableYears = Math.max(0, Math.min(5, rawYears));

      reminders.push({
        bucket,
        tld,
        label: parsedLabel.ascii,
        name: `${parsedLabel.ascii}.${tld}`,
        shownName: formatShownName(parsedLabel.ascii, tld),
        tokenId: tokenId.toString(),
        owner: checksumHolder,
        currentExpiry: currentExpiry.toString(),
        graceEndsAt: graceEndsAt.toString(),
        secondsRemaining: remaining.toString(),
        annualRenewalPrice: annualRenewalPrice.toString(),
        availableYears,
      });
    }

    reminders.sort((a, b) => {
      const byBucket = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
      if (byBucket !== 0) return byBucket;
      const aExp = BigInt(a.currentExpiry);
      const bExp = BigInt(b.currentExpiry);
      if (aExp !== bExp) return aExp < bExp ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });

    await v.finish();
    return json({
      schema: "pirate.v5-member-expiry-reminders/1",
      checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash },
      checkedAt: now,
      reminders,
    });
  } catch (error) {
    await v.finish().catch(() => {});
    throw error;
  }
}

/** Intentionally unmounted. Host injects authenticated member session, verified source, and dedicated payment store. */
export async function memberPaymentApi(
  request: Request,
  options: MemberPaymentApiOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const isQuote = path === "/api/pirate-names/member/payments/quote";
  const isResume = path === "/api/pirate-names/member/payments/resume";
  const isReminders = path === "/api/pirate-names/member/reminders";
  if (!isQuote && !isResume && !isReminders) return null;

  try {
    const auth = await options.authenticate(request);
    if (auth.status === "unauthenticated") return json({ error: "unauthenticated" }, 401);
    if (auth.status !== "authenticated") return json({ error: "forbidden" }, 403);

    if (isReminders) {
      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, "GET");
      if (url.search) return json({ error: "invalid_request" }, 400);
      return await handleReminders(options, auth);
    }

    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, "POST");
    if (url.search) return json({ error: "invalid_request" }, 400);

    if (isQuote) return await handleQuote(request, url, options, auth);
    return await handleResume(request, url, options, auth);
  } catch (error) {
    if (error instanceof PaymentApiError) {
      return json(
        {
          status: error.status === 409 ? "conflict" : "error",
          error: error.code,
          ...(error.details ?? {}),
        },
        error.status,
      );
    }
    if (error instanceof V4RegistryError && error.code === "indexer_scope_mismatch") {
      return json({ status: "error", error: error.code }, 503);
    }
    return json({ status: "error", error: "source_unavailable" }, 503);
  }
}
