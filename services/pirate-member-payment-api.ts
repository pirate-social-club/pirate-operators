// Unmounted Small C3 HTTP handler for direct $USDm Buy, 5-argument Renew,
// and read-only Expiry Reminders. Single renewal execution is enforced on-chain
// via SharedNameRegistryV5.renew's `expectedExpiry` (`ExpiryMismatch`).
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  BUY_PUBLICATION_DISCLOSURE, ERC20_PAYMENT_ABI, HOLDER_BINDING_DISCLOSURE, MEMBER_PAYMENT_V5_ABI,
  encodeApproveStep, encodeRegisterStep, encodeRenewStep, encodeResetStep, simulateUnsignedStep, verifyCanonicalStepReceipt, verifyIssuedStepReceipt,
  type BuyChoiceMetadata, type ConfirmedPaymentStepProof, type DecodedSimulationFailure,
  type MemberPaymentIntentRecord, type UnsignedPaymentStep,
} from "../packages/community-names/member-payment-evidence.ts";
import { isBlockHash } from "../packages/community/canonical-transaction.ts";
import { MAX_PENDING_TX_HASHES, type ApprovalAttempt, type MemberPaymentStore, type StoredMemberPaymentIntent } from "../packages/community-names/member-payment-store.ts";
import { formatShownName, parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { openReadOnlyClaimsDb, type StoredTldRecord } from "../packages/community-names/tld-store.ts";
import type { AuthorityStateV4 } from "../packages/community-names/v4-claims.ts";
import { NameStatusV5, V4RegistryError, sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { PinnedV4Reader, parseSharedRegistrySourceV4, readVerifiedPaymentTokenDecimals, verifySharedSourceV4, type SharedV4SourceOptions } from "../packages/community-names/v4-source.ts";

export type MemberAuthResult =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | { status: "authenticated"; subject: string; linkedWallets: readonly Address[]; csrfVerified?: boolean };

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
const DAYS_7_SEC = 7n * 86_400n;
const DAYS_30_SEC = 30n * 86_400n;

function json(value: unknown, status = 200, allow?: string): Response {
  const body = JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item));
  return new Response(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "Cookie", "x-content-type-options": "nosniff", ...(allow ? { allow } : {}) },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const limit = 16_384;
  const ct = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const cl = request.headers.get("content-length");
  if (ct !== "application/json" || !request.body || (cl !== null && Number(cl) > limit)) throw new PaymentApiError(400, "invalid_request");
  const reader = request.body.getReader();
  try {
    const bytes = new Uint8Array(limit);
    let len = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (len + value.length > limit) { void reader.cancel().catch(() => {}); throw new PaymentApiError(400, "invalid_request"); }
      bytes.set(value, len);
      len += value.length;
    }
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, len)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new PaymentApiError(400, "invalid_request");
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof PaymentApiError) throw err;
    throw new PaymentApiError(400, "invalid_request");
  } finally {
    reader.releaseLock();
  }
}

const parseBytes32Hex = (v: unknown): Hex => {
  if (typeof v !== "string" || !/^0x[0-9a-f]{64}$/i.test(v) || BigInt(v) === 0n) throw new PaymentApiError(400, "invalid_request");
  return v.toLowerCase() as Hex;
};
const parseWallet = (v: unknown): Address => {
  if (typeof v !== "string" || !isAddress(v) || getAddress(v) === zeroAddress) throw new PaymentApiError(400, "invalid_wallet");
  return getAddress(v);
};
const parseYears = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 5) throw new PaymentApiError(400, "invalid_years");
  return v;
};
const parseDeadlineSeconds = (v: unknown, fallback: number): number => {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 60 || v > 3600) throw new PaymentApiError(400, "invalid_deadline");
  return v;
};
function parseChoice(v: unknown): BuyChoiceMetadata {
  if (v === undefined || v === null) return { mode: "keep_current", selectionRevision: 0 };
  if (typeof v !== "object" || Array.isArray(v)) throw new PaymentApiError(400, "invalid_choice");
  const o = v as Record<string, unknown>;
  if ((o.mode !== "keep_current" && o.mode !== "select_after_confirm") ||
      typeof o.selectionRevision !== "number" || !Number.isSafeInteger(o.selectionRevision) || o.selectionRevision < 0) {
    throw new PaymentApiError(400, "invalid_choice");
  }
  return { mode: o.mode, selectionRevision: o.selectionRevision };
}

function assertLinkedWallet(linkedWallets: readonly Address[], wallet: Address): void {
  const target = getAddress(wallet);
  if (!linkedWallets.some((w) => isAddress(w) && getAddress(w) === target)) throw new PaymentApiError(403, "wallet_not_linked");
}

async function checkPostOriginAndCsrf(
  request: Request, url: URL, options: MemberPaymentApiOptions,
  auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<void> {
  const expectedOrigin = options.expectedOrigin ?? url.origin;
  if (request.headers.get("origin") !== expectedOrigin) throw new PaymentApiError(403, "origin_mismatch");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") throw new PaymentApiError(403, "cross_site_request");
  if (auth.csrfVerified === false) throw new PaymentApiError(403, "csrf_failed");
  if (options.verifyCsrf) {
    if (!(await options.verifyCsrf(request))) throw new PaymentApiError(403, "csrf_failed");
  } else if (auth.csrfVerified !== true) {
    throw new PaymentApiError(403, "csrf_failed");
  }
}

function expectedClaimsScope(options: MemberPaymentApiOptions) {
  const source = parseSharedRegistrySourceV4(options.sourceOptions.source);
  if (!/^0x[0-9a-f]{64}$/i.test(options.communityId) || source.chainId === 4326) throw new PaymentApiError(503, "invalid_config");
  return {
    communityId: options.communityId.toLowerCase() as Hex, chainId: source.chainId, registry: getAddress(source.registry),
    paymentToken: source.constructor.paymentToken, deploymentBlock: source.deployment.blockNumber,
  };
}

function readScopedTld(options: MemberPaymentApiOptions, tld: string): StoredTldRecord {
  const scope = expectedClaimsScope(options);
  const claims = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    if (!claims.assertScopeMatches(scope)) throw new V4RegistryError("indexer_scope_mismatch", "claims db scope mismatch");
    const row = claims.listTlds({ includeRetired: true }).find((item) => item.tld === tld);
    if (!row) throw new PaymentApiError(404, "tld_not_found");
    if (row.namespaceId.toLowerCase() !== sharedNamespaceIdFor(tld).toLowerCase()) throw new V4RegistryError("indexer_scope_mismatch", "namespace id mismatch");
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
  generation: bigint; status: number; reservedFor: Address; paymentToken: Address;
  primaryPrice: bigint; annualRenewalPrice: bigint; totalCost: bigint;
  pirateFeeBps: number; royaltyBps: number; payee: Address; authorityValidUntil: bigint; purchasable: boolean;
}
interface BuySnapshot {
  authorityPaused: boolean; authorityOpened: boolean; authorityValidUntil: bigint;
  salesEnabled: boolean; successorActive: Address; tokenId: bigint; generation: bigint;
  status: number; reservedFor: Address; quote: PaidQuoteResult;
  usdmAsset: Address; yearSeconds: bigint; allowance: bigint; balance: bigint;
}
interface RenewSnapshot {
  tokenId: bigint; generation: bigint; status: number; holder: Address; currentExpiry: bigint;
  recordVersion: bigint; annualRenewalPrice: bigint; royaltyBps: number;
  usdmAsset: Address; yearSeconds: bigint; graceSeconds: bigint; maxRemaining: bigint;
  allowance: bigint; balance: bigint;
}

async function readBuySnapshot(
  reader: PinnedV4Reader, registry: Address, namespaceId: Hex, label: string, years: number, signerWallet: Address,
): Promise<BuySnapshot> {
  const r = (fn: string, args: readonly unknown[] = []) => reader.read(registry, MEMBER_PAYMENT_V5_ABI, fn, args);
  const [authority, sale, successor, tokenTuple, reservedFor, quote, usdmAsset, yearSeconds] = (await Promise.all([
    r("authority", [namespaceId]), r("saleConfig", [namespaceId]), r("successor", [namespaceId]),
    r("currentToken", [namespaceId, label]), r("reservedFor", [namespaceId, label]),
    r("quotePaid", [namespaceId, label, years]), r("paymentToken"), r("YEAR"),
  ])) as [AuthorityStateV4, { salesEnabled: boolean }, { active: Address }, readonly [bigint, bigint, number], Address, PaidQuoteResult, Address, bigint];
  const asset = getAddress(usdmAsset);
  const [allowance, balance] = (await Promise.all([
    reader.read(asset, ERC20_PAYMENT_ABI, "allowance", [signerWallet, registry]),
    reader.read(asset, ERC20_PAYMENT_ABI, "balanceOf", [signerWallet]),
  ])) as [bigint, bigint];
  return {
    authorityPaused: authority.paused, authorityOpened: authority.opened, authorityValidUntil: authority.validUntil,
    salesEnabled: sale.salesEnabled, successorActive: getAddress(successor.active),
    tokenId: tokenTuple[0], generation: tokenTuple[1], status: Number(tokenTuple[2]), reservedFor: getAddress(reservedFor),
    quote: {
      ...quote, status: Number(quote.status), reservedFor: getAddress(quote.reservedFor), paymentToken: getAddress(quote.paymentToken),
      payee: getAddress(quote.payee), pirateFeeBps: Number(quote.pirateFeeBps), royaltyBps: Number(quote.royaltyBps),
    },
    usdmAsset: asset, yearSeconds, allowance, balance,
  };
}

const buySnapshotsAgree = (a: BuySnapshot, b: BuySnapshot) =>
  a.authorityPaused === b.authorityPaused && a.authorityOpened === b.authorityOpened && a.salesEnabled === b.salesEnabled &&
  a.successorActive === b.successorActive && a.tokenId === b.tokenId && a.generation === b.generation && a.status === b.status &&
  a.reservedFor === b.reservedFor && a.quote.purchasable === b.quote.purchasable && a.quote.generation === b.quote.generation &&
  a.quote.primaryPrice === b.quote.primaryPrice && a.quote.annualRenewalPrice === b.quote.annualRenewalPrice &&
  a.quote.totalCost === b.quote.totalCost && a.quote.royaltyBps === b.quote.royaltyBps &&
  a.quote.paymentToken === b.quote.paymentToken && a.usdmAsset === b.usdmAsset && a.allowance === b.allowance && a.balance === b.balance;

async function readRenewSnapshot(
  reader: PinnedV4Reader, registry: Address, namespaceId: Hex, label: string, signerWallet: Address,
): Promise<RenewSnapshot> {
  const r = (fn: string, args: readonly unknown[] = []) => reader.read(registry, MEMBER_PAYMENT_V5_ABI, fn, args);
  const [tokenTuple, usdmAsset, yearSeconds, graceSeconds, maxRemaining] = (await Promise.all([
    r("currentToken", [namespaceId, label]), r("paymentToken"), r("YEAR"), r("GRACE"), r("MAX_REMAINING"),
  ])) as [readonly [bigint, bigint, number], Address, bigint, bigint, bigint];
  const [tokenId, generation, rawStatus] = tokenTuple;
  const asset = getAddress(usdmAsset);
  const [allowance, balance] = (await Promise.all([
    reader.read(asset, ERC20_PAYMENT_ABI, "allowance", [signerWallet, registry]),
    reader.read(asset, ERC20_PAYMENT_ABI, "balanceOf", [signerWallet]),
  ])) as [bigint, bigint];
  if (generation === 0n || tokenId === 0n) {
    return { tokenId, generation, status: Number(rawStatus), holder: zeroAddress, currentExpiry: 0n, recordVersion: 0n, annualRenewalPrice: 0n, royaltyBps: 0, usdmAsset: asset, yearSeconds, graceSeconds, maxRemaining, allowance, balance };
  }
  const [holder, currentExpiry, recordVersion, annualRenewalPrice, royaltyBps] = (await Promise.all([
    r("registrant", [tokenId]), r("expiresAt", [tokenId]), r("recordVersion", [tokenId]),
    r("lockedRenewalPrice", [tokenId]), r("lockedRoyaltyBps", [tokenId]),
  ])) as [Address, bigint, bigint, bigint, number];
  return {
    tokenId, generation, status: Number(rawStatus), holder: getAddress(holder), currentExpiry, recordVersion,
    annualRenewalPrice, royaltyBps: Number(royaltyBps), usdmAsset: asset, yearSeconds, graceSeconds, maxRemaining, allowance, balance,
  };
}

const renewSnapshotsAgree = (a: RenewSnapshot, b: RenewSnapshot) =>
  a.tokenId === b.tokenId && a.generation === b.generation && a.status === b.status && a.holder === b.holder &&
  a.currentExpiry === b.currentExpiry && a.recordVersion === b.recordVersion && a.annualRenewalPrice === b.annualRenewalPrice &&
  a.royaltyBps === b.royaltyBps && a.usdmAsset === b.usdmAsset && a.allowance === b.allowance && a.balance === b.balance;

function selectNextStep(intent: MemberPaymentIntentRecord, allowance: bigint): UnsignedPaymentStep {
  if (intent.totalCost > 0n && allowance < intent.totalCost) {
    return allowance > 0n
      ? encodeResetStep(intent.chainId, intent.signerWallet, intent.usdmAsset, intent.registry, allowance)
      : encodeApproveStep(intent.chainId, intent.signerWallet, intent.usdmAsset, intent.registry, intent.totalCost, allowance);
  }
  return intent.action === "buy" ? encodeRegisterStep(intent) : encodeRenewStep(intent);
}

const approvalExposure = (intent: MemberPaymentIntentRecord, allowance: bigint) => ({
  approvalWarning: intent.totalCost > 0n ? "ERC-20 approvals have no on-chain expiry guard; only exact required allowance is requested." : null,
  residualAllowance: allowance,
  hasResidualAllowance: allowance > 0n,
});

function simulationFailureToError(
  f: DecodedSimulationFailure,
  intent: MemberPaymentIntentRecord,
  allowance: bigint,
  paymentTokenDecimals: number,
): PaymentApiError {
  const base = { quoteId: intent.quoteId, paymentTokenDecimals, ...approvalExposure(intent, allowance) };
  if (f.kind === "expiry_mismatch") return new PaymentApiError(409, "terms_changed", { ...base, expectedExpiry: f.expectedExpiry, currentExpiry: f.currentExpiry });
  if (f.kind === "unavailable") return new PaymentApiError(409, "name_unavailable", base);
  if (f.kind === "reserved") return new PaymentApiError(409, "name_reserved", base);
  if (f.kind === "deadline_expired") return new PaymentApiError(409, "deadline_expired", { ...base, deadline: intent.deadline });
  if (f.kind === "terms_changed") return new PaymentApiError(409, "terms_changed", { ...base, reason: f.errorName });
  if (f.kind === "not_renewable") return new PaymentApiError(409, "not_renewable", { ...base, statusCode: f.status });
  if (f.kind === "term_too_long") return new PaymentApiError(409, "term_too_long", base);
  if (f.kind === "namespace_moved") return new PaymentApiError(409, "namespace_moved", { ...base, successor: f.successor });
  return new PaymentApiError(409, "simulation_reverted", { ...base, reason: f.errorName });
}

// The same transaction can revert on one fork and succeed on its replacement.
const recordStepProof = (existing: readonly ConfirmedPaymentStepProof[], proof: ConfirmedPaymentStepProof) =>
  [...existing.filter(i => i.txHash.toLowerCase() !== proof.txHash.toLowerCase()), proof];

const headsOrdered = (s: { number: bigint; hash: Hex; timestamp: bigint }, l: { number: bigint; hash: Hex; timestamp: bigint }) =>
  l.number >= s.number && l.timestamp >= s.timestamp && (l.number !== s.number || l.hash.toLowerCase() === s.hash.toLowerCase());

const buildExecutedTerms = (intent: MemberPaymentIntentRecord, proof: ConfirmedPaymentStepProof) => ({
  cost: proof.executedCost ?? intent.totalCost,
  primaryPrice: intent.action === "buy" ? (proof.executedPrimaryPrice ?? intent.firstYearPrice) : null,
  annualRenewalPrice: proof.executedAnnualRenewalPrice ?? intent.annualRenewalPrice,
  royaltyBps: proof.executedRoyaltyBps ?? intent.royaltyBps,
  expiry: proof.newExpiry ?? intent.proposedExpiry,
  tokenId: proof.tokenId ?? intent.tokenId,
});

function formatQuoteSummary(record: StoredMemberPaymentIntent, allowance: bigint, paymentTokenDecimals: number, extra: Record<string, unknown> = {}) {
  const { intent, progress } = record;
  return {
    quoteId: intent.quoteId, action: intent.action, tld: intent.tld, namespaceId: intent.namespaceId,
    label: intent.label, name: `${intent.label}.${intent.tld}`, shownName: formatShownName(intent.label, intent.tld),
    signerWallet: intent.signerWallet, chainId: intent.chainId, registry: intent.registry, usdmAsset: intent.usdmAsset,
    paymentTokenDecimals,
    tokenId: intent.tokenId, generation: intent.generation, years: intent.years,
    expectedExpiry: intent.expectedExpiry, proposedExpiry: intent.proposedExpiry,
    firstYearPrice: intent.firstYearPrice, annualRenewalPrice: intent.annualRenewalPrice,
    totalCost: intent.totalCost, maxCost: intent.maxCost, maxRenewalPrice: intent.maxRenewalPrice,
    royaltyBps: intent.royaltyBps, maxRoyaltyBps: intent.maxRoyaltyBps, deadline: intent.deadline,
    holder: intent.holder, recordVersion: intent.recordVersion, holderBindingDisclosure: intent.holderBindingDisclosure,
    ...(intent.action === "buy" ? { choice: intent.choice, published: false, publicationDisclosure: BUY_PUBLICATION_DISCLOSURE } : {}),
    claimedPaymentTxHash: progress.claimedPaymentTxHash, confirmedSteps: progress.confirmedSteps,
    pendingTxHash: progress.pendingTxHashes.at(-1) ?? null, pendingTxHashes: progress.pendingTxHashes,
    ...approvalExposure(intent, allowance), ...extra,
  };
}

type VerifiedSource = Awaited<ReturnType<typeof verifySharedSourceV4>>;

async function withPinnedHeads<T>(
  sourceOptions: SharedV4SourceOptions,
  fn: (ctx: { v: VerifiedSource; latest: PinnedV4Reader; finalize: () => Promise<void> }) => Promise<T>,
): Promise<T> {
  const v = await verifySharedSourceV4(sourceOptions);
  let finished = false;
  let latest: PinnedV4Reader | null = null;
  try {
    latest = await PinnedV4Reader.open(sourceOptions.rpcUrl, "latest", BigInt(v.source.chainId), sourceOptions.rpcRetry);
    const finalize = async () => {
      if (finished) return;
      finished = true;
      await Promise.all([latest!.verifyCanonical(), v.finish()]);
    };
    return await fn({ v, latest, finalize });
  } finally {
    if (!finished) await v.finish().catch(() => {});
  }
}

async function readPostCheckState(intent: MemberPaymentIntentRecord, v: VerifiedSource) {
  return Promise.all([
    v.reader.read(intent.usdmAsset, ERC20_PAYMENT_ABI, "allowance", [intent.signerWallet, intent.registry]) as Promise<bigint>,
    intent.action === "renew"
      ? readRenewSnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.signerWallet)
      : Promise.resolve(null),
  ]);
}

function formatSettledJson(
  record: StoredMemberPaymentIntent, freshProof: ConfirmedPaymentStepProof, allowance: bigint, paymentTokenDecimals: number, currentState: RenewSnapshot | null,
  history?: { historical: true; enrollmentEpoch: number },
): Response {
  const executedTerms = buildExecutedTerms(record.intent, freshProof);
  return json(formatQuoteSummary(record, allowance, paymentTokenDecimals, {
    ...history, status: "settled", confirmedSteps: [freshProof], executedExpiry: executedTerms.expiry, executedTokenId: executedTerms.tokenId, executedTerms,
    currentOnChainState: currentState
      ? { status: currentState.status, holder: currentState.holder, currentExpiry: currentState.currentExpiry, recordVersion: currentState.recordVersion }
      : undefined,
  }));
}

function formatRevertedJson(
  intent: MemberPaymentIntentRecord, proof: ConfirmedPaymentStepProof, allowance: bigint, paymentTokenDecimals: number, currentRenew: RenewSnapshot | null,
  history?: { historical: true; enrollmentEpoch: number },
): Response {
  return json({
    ...history, status: "reverted", error: "transaction_reverted", quoteId: intent.quoteId, paymentTokenDecimals, proof,
    ...(currentRenew ? { expectedExpiry: intent.expectedExpiry, currentExpiry: currentRenew.currentExpiry } : {}),
    ...approvalExposure(intent, allowance),
  }, 409);
}

async function handleQuote(
  request: Request, url: URL, options: MemberPaymentApiOptions,
  auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<Response> {
  await checkPostOriginAndCsrf(request, url, options, auth);
  const body = await readJsonBody(request);
  const action = body.action;
  if (action !== "buy" && action !== "renew") throw new PaymentApiError(400, "invalid_action");
  const tld = typeof body.tld === "string" ? parseTldLabel(body.tld) : null;
  if (!tld) throw new PaymentApiError(400, "invalid_tld");
  const parsedLabel = typeof body.label === "string" ? parseNameLabel(body.label) : null;
  if (!parsedLabel) throw new PaymentApiError(400, "invalid_label");
  const label = parsedLabel.ascii;
  const years = parseYears(body.years);
  const signerWallet = parseWallet(body.signerWallet);
  assertLinkedWallet(auth.linkedWallets, signerWallet);

  const row = readScopedTld(options, tld);
  if (row.retired) throw new PaymentApiError(409, "tld_retired");
  const entrance = normalizedEntranceLabel(options, tld);
  if (entrance !== null && label === entrance) throw new PaymentApiError(403, "entrance_label_forbidden");
  const deadlineSec = parseDeadlineSeconds(body.deadlineSeconds, options.defaultDeadlineSeconds ?? DEFAULT_DEADLINE_SECONDS);
  const choice = action === "buy" ? parseChoice(body.choice) : null;

  return withPinnedHeads(options.sourceOptions, async ({ v, latest, finalize }) => {
    if (!headsOrdered(v.reader.block, latest.block)) { await finalize(); return json({ status: "waiting", reason: "heads_unsettled" }); }
    const paymentTokenDecimals = await readVerifiedPaymentTokenDecimals(v.reader, v.source.constructor.paymentToken);
    const now = latest.block.timestamp;
    const latestBlock = { number: latest.block.number, hash: latest.block.hash };
    const latestPin = { ...latestBlock, parentHash: latest.block.parentHash };
    const quoteId = `0x${randomBytes(32).toString("hex")}` as Hex;
    let intent: MemberPaymentIntentRecord;
    let allowance: bigint;

    if (action === "buy") {
      const [s, l] = await Promise.all([
        readBuySnapshot(v.reader, v.source.registry, row.namespaceId, label, years, signerWallet),
        readBuySnapshot(latest, v.source.registry, row.namespaceId, label, years, signerWallet),
      ]);
      if (!buySnapshotsAgree(s, l)) { await finalize(); return json({ status: "waiting", reason: "heads_unsettled", paymentTokenDecimals, residualAllowance: l.allowance }); }
      if (!s.authorityOpened || s.authorityPaused || s.authorityValidUntil <= now || s.successorActive !== zeroAddress || !s.salesEnabled) throw new PaymentApiError(409, "sales_unavailable");
      if (s.reservedFor !== zeroAddress && s.reservedFor !== signerWallet) throw new PaymentApiError(409, "name_reserved");
      if (!s.quote.purchasable || (s.status !== NameStatusV5.Unknown && s.status !== NameStatusV5.Released)) throw new PaymentApiError(409, "name_unavailable");
      if (s.quote.paymentToken !== s.usdmAsset) throw new PaymentApiError(409, "terms_changed");
      if (s.balance < s.quote.totalCost) throw new PaymentApiError(409, "insufficient_funds", { paymentTokenDecimals, required: s.quote.totalCost, balance: s.balance, residualAllowance: s.allowance });

      const nextGen = s.generation + 1n;
      intent = {
        quoteId, subject: auth.subject, signerWallet, chainId: v.source.chainId, registry: getAddress(v.source.registry),
        usdmAsset: s.usdmAsset, communityId: options.communityId.toLowerCase() as Hex, tld, namespaceId: row.namespaceId,
        enrollmentEpoch: row.enrollmentEpoch, entranceLabel: entrance, label, action: "buy",
        tokenId: sharedTokenIdFor(sharedNameKeyFor(row.namespaceId, label), nextGen), generation: nextGen,
        holder: null, recordVersion: null, holderBindingDisclosure: null,
        pinnedBlockNumber: v.reader.block.number, pinnedBlockHash: v.reader.block.hash, latestPin,
        expectedExpiry: null, years, proposedExpiry: now + BigInt(years) * s.yearSeconds, yearSeconds: s.yearSeconds,
        firstYearPrice: s.quote.primaryPrice, annualRenewalPrice: s.quote.annualRenewalPrice,
        totalCost: s.quote.totalCost, maxCost: s.quote.totalCost, maxRenewalPrice: s.quote.annualRenewalPrice,
        royaltyBps: s.quote.royaltyBps, maxRoyaltyBps: s.quote.royaltyBps, deadline: now + BigInt(deadlineSec), choice,
      };
      allowance = s.allowance;
    } else {
      const [s, l] = await Promise.all([
        readRenewSnapshot(v.reader, v.source.registry, row.namespaceId, label, signerWallet),
        readRenewSnapshot(latest, v.source.registry, row.namespaceId, label, signerWallet),
      ]);
      if (!renewSnapshotsAgree(s, l)) { await finalize(); return json({ status: "waiting", reason: "heads_unsettled", paymentTokenDecimals, residualAllowance: l.allowance }); }
      if ((s.status !== NameStatusV5.Active && s.status !== NameStatusV5.Grace) || s.generation === 0n) throw new PaymentApiError(409, "not_renewable", { statusCode: s.status });
      if (s.holder !== signerWallet) throw new PaymentApiError(403, "not_holder", { currentHolder: s.holder });
      if (s.status === NameStatusV5.Grace && now > s.currentExpiry + s.graceSeconds) throw new PaymentApiError(409, "not_renewable", { statusCode: s.status });
      const proposedExpiry = s.currentExpiry + BigInt(years) * s.yearSeconds;
      if (proposedExpiry > now + s.maxRemaining) throw new PaymentApiError(409, "term_too_long", { currentExpiry: s.currentExpiry, proposedExpiry, maxExpiry: now + s.maxRemaining });
      const totalCost = s.annualRenewalPrice * BigInt(years);
      if (s.balance < totalCost) throw new PaymentApiError(409, "insufficient_funds", { paymentTokenDecimals, required: totalCost, balance: s.balance, residualAllowance: s.allowance });

      intent = {
        quoteId, subject: auth.subject, signerWallet, chainId: v.source.chainId, registry: getAddress(v.source.registry),
        usdmAsset: s.usdmAsset, communityId: options.communityId.toLowerCase() as Hex, tld, namespaceId: row.namespaceId,
        enrollmentEpoch: row.enrollmentEpoch, entranceLabel: entrance, label, action: "renew",
        tokenId: s.tokenId, generation: s.generation, holder: s.holder, recordVersion: s.recordVersion,
        holderBindingDisclosure: HOLDER_BINDING_DISCLOSURE,
        pinnedBlockNumber: v.reader.block.number, pinnedBlockHash: v.reader.block.hash, latestPin,
        expectedExpiry: s.currentExpiry, years, proposedExpiry, yearSeconds: s.yearSeconds,
        firstYearPrice: null, annualRenewalPrice: s.annualRenewalPrice,
        totalCost, maxCost: totalCost, maxRenewalPrice: null, royaltyBps: s.royaltyBps, maxRoyaltyBps: null,
        deadline: now + BigInt(deadlineSec), choice: null,
      };
      allowance = s.allowance;
    }

    const step = selectNextStep(intent, allowance);
    const sim = await simulateUnsignedStep(latest.client, latest.block.hash, intent, step);
    await finalize();
    if (!sim.ok) throw simulationFailureToError(sim.failure, intent, allowance, paymentTokenDecimals);

    // The entrance lookup and chain checks may outlive the original enrollment.
    const current = readScopedTld(options, tld);
    if (current.retired) throw new PaymentApiError(409, "tld_retired");
    if (current.enrollmentEpoch !== intent.enrollmentEpoch) throw new PaymentApiError(409, "enrollment_changed");
    const record = options.store.create(intent, {
      handedOutStep: step, claimedPaymentTxHash: null, pendingTxHashes: [], confirmedSteps: [], status: "open", conflictReason: null,
    });
    return json(formatQuoteSummary(record, allowance, paymentTokenDecimals, {
      status: "ready", call: step,
      checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash },
      latestBlock,
    }));
  });
}

function unresolvedPayment(intent: MemberPaymentIntentRecord, error: string): PaymentApiError {
  return new PaymentApiError(409, error, {
    historical: true, enrollmentEpoch: intent.enrollmentEpoch, quoteId: intent.quoteId,
    outcome: "unresolved", confirmedSteps: [],
  });
}

// A pending hash can appear on several identical quotes. Only the permanent
// settlement claim made during the original enrollment identifies its owner.
async function readHistoricalPayment(
  options: MemberPaymentApiOptions, record: StoredMemberPaymentIntent, submitted: Hex | null, row: StoredTldRecord,
): Promise<Response> {
  const { intent, progress } = record;
  const history = { historical: true, enrollmentEpoch: intent.enrollmentEpoch } as const;
  const hash = progress.claimedPaymentTxHash;
  const kind = intent.action === "buy" ? "register" : "renew";
  if (row.enrollmentEpoch <= intent.enrollmentEpoch || !intent.latestPin ||
      !isBlockHash(intent.latestPin.hash) || !isBlockHash(intent.pinnedBlockHash) ||
      intent.latestPin.number < intent.pinnedBlockNumber || !hash || progress.status !== "settled" ||
      !progress.confirmedSteps.some(proof =>
        proof.stepKind === kind && !proof.reverted && proof.txHash.toLowerCase() === hash && proof.tokenId === intent.tokenId)) {
    throw unresolvedPayment(intent, row.retired ? "tld_retired" : "enrollment_changed");
  }
  if (submitted && submitted !== hash) throw unresolvedPayment(intent, "transaction_mismatch");

  const step = intent.action === "buy" ? encodeRegisterStep(intent) : encodeRenewStep(intent);
  const v = await verifySharedSourceV4(options.sourceOptions);
  try {
    const outcome = await verifyCanonicalStepReceipt(v.reader.client, v.reader.block.number, intent, step, hash);
    if (outcome.state === "mismatch") throw unresolvedPayment(intent, outcome.reason);
    if (outcome.state === "waiting") return json({ ...history, quoteId: intent.quoteId, status: "waiting", reason: outcome.reason, confirmedSteps: [] });

    const [paymentTokenDecimals, allowance] = await Promise.all([
      readVerifiedPaymentTokenDecimals(v.reader, intent.usdmAsset),
      v.reader.read(intent.usdmAsset, ERC20_PAYMENT_ABI, "allowance", [intent.signerWallet, intent.registry]) as Promise<bigint>,
    ]);
    if (outcome.state === "reverted") return formatRevertedJson(intent, outcome.proof, allowance, paymentTokenDecimals, null, history);
    return formatSettledJson(record, outcome.proof, allowance, paymentTokenDecimals, null, history);
  } finally {
    await v.finish();
  }
}

function isAllowanceCall(step: UnsignedPaymentStep | null): step is UnsignedPaymentStep & { kind: "reset" | "approve" } {
  return step?.kind === "reset" || step?.kind === "approve";
}

// The first allowance call has the quote's own receipt boundaries. Preserve
// those even if the next instruction is issued before its hash arrives.
function issuedAllowances({ intent, progress }: StoredMemberPaymentIntent): readonly ApprovalAttempt[] {
  if (progress.approvalAttempts?.length) return progress.approvalAttempts;
  const step = progress.handedOutStep;
  if (!isAllowanceCall(step)) return [];
  const { pinnedBlockNumber, pinnedBlockHash, latestPin } = intent;
  return [{ step, hashes: [], pins: { pinnedBlockNumber, pinnedBlockHash, latestPin } }];
}

// Even after handing out the debit, an incoming hash may be a delayed
// token transaction. Save it before any RPC without choosing a step. No
// further handout can be issued until all these hashes have been checked.
function rememberSubmission(store: MemberPaymentStore, record: StoredMemberPaymentIntent, hash: Hex) {
  const attempts = issuedAllowances(record);
  const { progress } = record;
  const candidates = progress.unclassifiedTxHashes ?? [];
  if (progress.pendingTxHashes.includes(hash) || candidates.includes(hash) ||
      attempts.some(a => a.hashes.includes(hash))) return record;
  if (candidates.length >= MAX_PENDING_TX_HASHES) return record;
  const saved = store.advance(record, {
    ...progress, approvalAttempts: attempts, unclassifiedTxHashes: [...candidates, hash],
    ...(progress.status === "reverted" ? { status: "open", conflictReason: null } : {}),
  });
  if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
  return saved.record;
}

async function handleResume(
  request: Request, url: URL, options: MemberPaymentApiOptions,
  auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<Response> {
  await checkPostOriginAndCsrf(request, url, options, auth);
  const body = await readJsonBody(request);
  const quoteId = parseBytes32Hex(body.quoteId);
  const submittedTxHash = body.transactionHash === undefined || body.transactionHash === null ? null : parseBytes32Hex(body.transactionHash);

  let record = options.store.get(quoteId);
  const scope = expectedClaimsScope(options);
  if (!record || record.intent.quoteId !== quoteId || record.intent.subject !== auth.subject ||
      record.intent.communityId !== scope.communityId || record.intent.chainId !== scope.chainId ||
      getAddress(record.intent.registry) !== scope.registry) {
    throw new PaymentApiError(404, "quote_not_found");
  }
  assertLinkedWallet(auth.linkedWallets, record.intent.signerWallet);

  const { intent } = record;
  const row = readScopedTld(options, intent.tld);
  if (!Number.isSafeInteger(intent.enrollmentEpoch) || intent.enrollmentEpoch < 1 ||
      !Number.isSafeInteger(row.enrollmentEpoch) || row.enrollmentEpoch < intent.enrollmentEpoch ||
      row.namespaceId.toLowerCase() !== intent.namespaceId.toLowerCase() ||
      getAddress(intent.usdmAsset) !== scope.paymentToken || intent.generation <= 0n ||
      sharedTokenIdFor(sharedNameKeyFor(intent.namespaceId, intent.label), intent.generation) !== intent.tokenId ||
      (intent.action === "renew" && intent.holder !== intent.signerWallet)) {
    throw new PaymentApiError(409, "payment_scope_mismatch");
  }
  if (row.retired || row.enrollmentEpoch !== intent.enrollmentEpoch) {
    return readHistoricalPayment(options, record, submittedTxHash, row);
  }
  const entrance = normalizedEntranceLabel(options, intent.tld);
  if (entrance !== null && intent.label === entrance) throw new PaymentApiError(403, "entrance_label_forbidden");

  const attempts = issuedAllowances(record);
  if (submittedTxHash && attempts.length && !record.progress.claimedPaymentTxHash) {
    const current = readScopedTld(options, intent.tld);
    if (current.retired || current.enrollmentEpoch !== intent.enrollmentEpoch) {
      throw unresolvedPayment(intent, current.retired ? "tld_retired" : "enrollment_changed");
    }
    record = rememberSubmission(options.store, record, submittedTxHash);
  }
  return checkPaymentProgress(options, record, submittedTxHash);
}

async function checkPaymentProgress(
  options: MemberPaymentApiOptions, record: StoredMemberPaymentIntent, submittedTxHash: Hex | null,
): Promise<Response> {
  const { intent } = record;
  const attempts = issuedAllowances(record);
  const candidates = record.progress.unclassifiedTxHashes ?? [];
  const ambiguous = [...attempts.flatMap(a => a.hashes), ...candidates];
  const submittedFinalHash = submittedTxHash && !ambiguous.includes(submittedTxHash) ? submittedTxHash : null;

  return withPinnedHeads(options.sourceOptions, async ({ v, latest, finalize: finish }) => {
    const finalize = async () => {
      await finish();
      // Retirement can race the RPC reads. Do not claim a hash or issue a step across epochs.
      const current = readScopedTld(options, intent.tld);
      if (current.retired || current.enrollmentEpoch !== intent.enrollmentEpoch) {
        throw unresolvedPayment(intent, current.retired ? "tld_retired" : "enrollment_changed");
      }
    };
    const paymentTokenDecimals = await readVerifiedPaymentTokenDecimals(v.reader, intent.usdmAsset);
    const finalStep = intent.action === "buy" ? encodeRegisterStep(intent) : encodeRenewStep(intent);
    const readAllowance = () =>
      v.reader.read(intent.usdmAsset, ERC20_PAYMENT_ABI, "allowance", [intent.signerWallet, intent.registry]) as Promise<bigint>;
    const conflictJson = (error: string, allowance: bigint, extra: Record<string, unknown> = {}) =>
      json({ status: "conflict", error, quoteId: intent.quoteId, paymentTokenDecimals, ...approvalExposure(intent, allowance), ...extra }, 409);

    const scanCandidates = async (raw: readonly Hex[], submitted: Hex | null, exclude?: Hex, ambiguous: readonly Hex[] = []) => {
      const seen = new Set<string>(exclude ? [exclude.toLowerCase()] : []);
      const confirmed: Array<{ hash: Hex; proof: ConfirmedPaymentStepProof }> = [];
      const waiting: Hex[] = [];
      let unclassifiedWaiting: Hex | undefined;
      let reverted: ConfirmedPaymentStepProof | null = null;
      let submittedMismatch = false;
      let anyMismatch = false;
      for (const h of [...raw, ...(submitted ? [submitted] : []), ...ambiguous]) {
        const hash = h.toLowerCase() as Hex;
        if (seen.has(hash)) continue;
        seen.add(hash);
        const o = await verifyCanonicalStepReceipt(v.reader.client, v.reader.block.number, intent, finalStep, hash);
        if (o.state === "confirmed") confirmed.push({ hash, proof: o.proof });
        // An allowance submission may actually be the final call. Only
        // positive final evidence can move it out of the allowance path.
        else if (ambiguous.includes(hash) && o.state !== "reverted") {
          if (o.state === "waiting" && candidates.includes(hash)) unclassifiedWaiting ??= hash;
        }
        else if (o.state === "waiting") waiting.push(hash);
        else if (o.state === "reverted" && !reverted) reverted = o.proof;
        else if (o.state === "mismatch") {
          anyMismatch = true;
          if (submitted && hash === submitted.toLowerCase()) submittedMismatch = true;
        }
      }
      return { confirmed, waiting, unclassifiedWaiting, keptWaiting: waiting.slice(0, MAX_PENDING_TX_HASHES), overflow: waiting.length > MAX_PENDING_TX_HASHES, reverted, submittedMismatch, anyMismatch };
    };

    // Case 1: Permanent final payment claim exists -> ALWAYS re-verify fresh at current safe head (never cached!).
    // If claimed A no longer confirms (e.g. reorged out), also check queued/submitted replacement B without releasing A.
    if (record!.progress.claimedPaymentTxHash) {
      const claimedA = record!.progress.claimedPaymentTxHash.toLowerCase() as Hex;
      const outcomeA = await verifyCanonicalStepReceipt(v.reader.client, v.reader.block.number, intent, finalStep, claimedA);
      if (outcomeA.state === "confirmed") {
        const [allowance, currentState] = await readPostCheckState(intent, v);
        await finalize();
        return formatSettledJson(record!, outcomeA.proof, allowance, paymentTokenDecimals, currentState);
      }
      // A same-nonce replacement may still be among the unclassified
      // submissions from an earlier allowance handout.
      const repl = await scanCandidates(record!.progress.pendingTxHashes, submittedFinalHash, claimedA, ambiguous);
      if (repl.confirmed.length > 0) {
        const [allowance, currentState] = await readPostCheckState(intent, v);
        await finalize();
        let sawClaimConflict = false;
        for (const entry of repl.confirmed) {
          const advanced = options.store.advance(record!, {
            ...record!.progress, handedOutStep: null, claimedPaymentTxHash: entry.hash,
            pendingTxHashes: repl.keptWaiting.filter((h) => h !== entry.hash),
            confirmedSteps: [entry.proof], status: "settled", conflictReason: null,
          }, { claimTx: { chainId: intent.chainId, txHash: entry.hash, stepKind: finalStep.kind as "register" | "renew" } });
          if (advanced.ok) return formatSettledJson(advanced.record, entry.proof, allowance, paymentTokenDecimals, currentState);
          if (advanced.reason === "settlement_tx_already_claimed") sawClaimConflict = true;
          else throw new PaymentApiError(409, "progress_changed");
        }
        if (sawClaimConflict) return conflictJson("settlement_tx_already_claimed", allowance);
      }
      if (outcomeA.state === "waiting" || repl.waiting.length > 0 || repl.unclassifiedWaiting) {
        const allowance = await readAllowance();
        await finalize();
        if (repl.keptWaiting.length !== record!.progress.pendingTxHashes.length || repl.keptWaiting.some((h, i) => h !== record!.progress.pendingTxHashes[i])) {
          const saved = options.store.advance(record!, { ...record!.progress, pendingTxHashes: repl.keptWaiting });
          if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
          record = saved.record;
        }
        if (repl.overflow) return conflictJson("too_many_pending_transactions", allowance);
        if (repl.submittedMismatch) return conflictJson("transaction_mismatch", allowance);
        return json(formatQuoteSummary(record, allowance, paymentTokenDecimals, {
          status: "waiting", reason: "receipt_unconfirmed", confirmedSteps: [],
          pendingTxHash: repl.unclassifiedWaiting ?? repl.keptWaiting.at(-1) ?? null,
        }));
      }
      if (outcomeA.state === "reverted" || repl.reverted) {
        const [allowance, currentState] = await readPostCheckState(intent, v);
        await finalize();
        return formatRevertedJson(intent, outcomeA.state === "reverted" ? outcomeA.proof : repl.reverted!, allowance, paymentTokenDecimals, currentState);
      }
      const allowance = await readAllowance();
      await finalize();
      return conflictJson("transaction_mismatch", allowance);
    }

    // Recheck each handout, even after a successful read. Neither the
    // allowance nor another receipt explains a still missing transaction.
    const mismatches: Hex[] = [];
    const unrelated = new Set<Hex>();
    let unresolved: Hex | undefined;
    let rejected = false;
    let reverted: ConfirmedPaymentStepProof | undefined;
    const proofs = new Map<number, ConfirmedPaymentStepProof>();
    const debits: ConfirmedPaymentStepProof[] = [];
    const issued = attempts.map(({ step, pins }) => {
      if (!isAllowanceCall(step) || step.expectedAllowance === undefined ||
          !isDeepStrictEqual(step, selectNextStep(intent, step.expectedAllowance))) {
        throw new PaymentApiError(409, "payment_scope_mismatch");
      }
      const { pinnedBlockNumber, pinnedBlockHash, latestPin } = pins;
      return { step, intent: { ...intent, pinnedBlockNumber, pinnedBlockHash, latestPin } };
    });

    // Recheck saved proofs within their original issuance boundaries.
    // Unclassified submissions can match any handout already on the quote.
    const eligibleCounts = new Map<Hex, number>();
    for (const [index, attempt] of attempts.entries()) {
      for (const hash of attempt.hashes) eligibleCounts.set(hash, index + 1);
    }
    for (const hash of candidates) {
      if (!eligibleCounts.has(hash)) eligibleCounts.set(hash, issued.length);
    }
    for (const [hash, count] of eligibleCounts) {
      const eligible = [...issued.slice(0, count), { step: finalStep, intent }];
      const outcome = await verifyIssuedStepReceipt(v.reader.client, v.reader.block.number, eligible, hash);
      if (outcome.state === "waiting") unresolved ??= hash;
      else if (outcome.state === "mismatch") {
        mismatches.push(hash);
        if (outcome.unrelated) unrelated.add(hash);
        // An exact debit with inconsistent events cannot be discarded as
        // an unrelated submission, even after all token calls succeeded.
        if (outcome.issuedIndex !== undefined || (!outcome.unrelated && !candidates.includes(hash))) rejected = true;
      } else if (outcome.proof.stepKind === finalStep.kind) debits.push(outcome.proof);
      else if (outcome.state === "reverted") reverted = outcome.proof;
      else if (outcome.issuedIndex === undefined || proofs.has(outcome.issuedIndex)) rejected = true;
      else proofs.set(outcome.issuedIndex, outcome.proof);
    }
    // Only an outstanding allowance instruction needs a correction. A
    // handout that was never signed cannot supply a historical receipt.
    const needsCorrection = isAllowanceCall(record.progress.handedOutStep) &&
      !proofs.has(attempts.length - 1) &&
      (mismatches.length > 0 || record.progress.conflictReason === "transaction_mismatch");
    if (needsCorrection) rejected = true;
    const retained = candidates.filter(hash => !unrelated.has(hash));
    if (retained.length < candidates.length) {
      // Close both readers before dropping proven unrelated transactions.
      // If the queue was full, admit the new hash in the same versioned
      // write before looking it up. Never evict a still uncertain hash.
      const wrongSubmission = submittedTxHash && unrelated.has(submittedTxHash);
      const allowance = wrongSubmission ? await readAllowance() : null;
      await finalize();
      if (submittedFinalHash && !record.progress.pendingTxHashes.includes(submittedFinalHash)) {
        retained.push(submittedFinalHash);
      }
      const saved = options.store.advance(record, {
        ...record.progress, unclassifiedTxHashes: retained,
        conflictReason: needsCorrection ? "transaction_mismatch" : record.progress.conflictReason,
      });
      if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
      if (allowance !== null) return conflictJson("transaction_mismatch", allowance);
      // Each pass removes at least one unrelated hash. Only the first pass
      // can add a submission, and the queue is bounded.
      return checkPaymentProgress(options, saved.record, submittedTxHash);
    }
    let previousProof: ConfirmedPaymentStepProof | undefined;
    for (const index of attempts.keys()) {
      const proof = proofs.get(index);
      if (!proof) continue;
      if (previousProof && (proof.blockNumber < previousProof.blockNumber ||
          (proof.blockNumber === previousProof.blockNumber && proof.transactionIndex <= previousProof.transactionIndex))) {
        rejected = true;
      }
      previousProof = proof;
    }

    // Check final receipts before expiry, including a real debit submitted
    // while an allowance call was outstanding.
    const finalQueue = record!.progress.pendingTxHashes;
    if (finalQueue.length || submittedFinalHash || debits.length) {
      // At capacity the extra hash is read only. A verified debit may
      // settle, but an unknown hash cannot displace a candidate or spill
      // into the separate final queue.
      const extra = attempts.length && submittedFinalHash && !finalQueue.includes(submittedFinalHash) ? submittedFinalHash : null;
      const scan = await scanCandidates(finalQueue, extra ? null : submittedFinalHash, undefined, extra ? [extra] : []);
      if (extra && !scan.confirmed.length && !debits.some(proof => !proof.reverted)) {
        const allowance = await readAllowance();
        await finalize();
        return conflictJson("too_many_pending_transactions", allowance);
      }
      for (const proof of debits) {
        if (proof.reverted) scan.reverted ??= proof;
        else scan.confirmed.push({ hash: proof.txHash, proof });
      }
      const persistPending = (nextPending: readonly Hex[]) => {
        if (nextPending.length === record!.progress.pendingTxHashes.length && nextPending.every((h, i) => h === record!.progress.pendingTxHashes[i])) return;
        const saved = options.store.advance(record!, { ...record!.progress, handedOutStep: finalStep, pendingTxHashes: nextPending });
        if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
        record = saved.record;
      };

      if (scan.confirmed.length > 0) {
        const [allowance, currentState] = await readPostCheckState(intent, v);
        await finalize();
        let sawClaimConflict = false;
        for (const entry of scan.confirmed) {
          const advanced = options.store.advance(record!, {
            ...record!.progress, handedOutStep: null, claimedPaymentTxHash: entry.hash,
            pendingTxHashes: scan.keptWaiting.filter((h) => h !== entry.hash),
            confirmedSteps: recordStepProof(record!.progress.confirmedSteps, entry.proof), status: "settled", conflictReason: null,
          }, { claimTx: { chainId: intent.chainId, txHash: entry.hash, stepKind: finalStep.kind as "register" | "renew" } });
          if (advanced.ok) return formatSettledJson(advanced.record, entry.proof, allowance, paymentTokenDecimals, currentState);
          if (advanced.reason === "settlement_tx_already_claimed") sawClaimConflict = true;
          else throw new PaymentApiError(409, "progress_changed");
        }
        if (sawClaimConflict) { persistPending(scan.keptWaiting); return conflictJson("settlement_tx_already_claimed", allowance); }
      } else if (scan.waiting.length || scan.reverted || scan.anyMismatch) {
        const needsRenewState = Boolean(scan.reverted && !unresolved && !scan.overflow && !scan.submittedMismatch && scan.keptWaiting.length === 0);
        const [allowance, currentState] = needsRenewState ? await readPostCheckState(intent, v) : [await readAllowance(), null];
        await finalize();
        if (scan.overflow) { persistPending(scan.keptWaiting); return conflictJson("too_many_pending_transactions", allowance); }
        if (scan.submittedMismatch) { persistPending(scan.keptWaiting); return conflictJson("transaction_mismatch", allowance); }
        if (scan.keptWaiting.length > 0 || unresolved) {
          persistPending(scan.keptWaiting);
          return json(formatQuoteSummary(record, allowance, paymentTokenDecimals, {
            status: "waiting", reason: "receipt_unconfirmed", confirmedSteps: [],
            pendingTxHash: unresolved ?? scan.keptWaiting.at(-1),
          }));
        }
        if (scan.reverted) {
          const saved = options.store.advance(record!, {
            ...record!.progress, handedOutStep: finalStep, claimedPaymentTxHash: null, pendingTxHashes: [],
            confirmedSteps: recordStepProof(record!.progress.confirmedSteps, scan.reverted),
            status: "reverted", conflictReason: "transaction_reverted",
          });
          if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
          return formatRevertedJson(intent, scan.reverted, allowance, paymentTokenDecimals, currentState);
        }
        if (scan.anyMismatch) { persistPending(scan.keptWaiting); return conflictJson("transaction_mismatch", allowance); }
      }
    }

    const submittedMismatch = submittedTxHash && mismatches.includes(submittedTxHash);
    if (unresolved || rejected || reverted || submittedMismatch) {
      const [allowance, currentState] = reverted ? await readPostCheckState(intent, v) : [await readAllowance(), null];
      await finalize();
      if (submittedMismatch) return conflictJson("transaction_mismatch", allowance);
      if (unresolved) {
        return json(formatQuoteSummary(record!, allowance, paymentTokenDecimals, {
          status: "waiting", reason: "receipt_unconfirmed", pendingTxHash: unresolved, confirmedSteps: [],
        }));
      }
      if (reverted) return formatRevertedJson(intent, reverted, allowance, paymentTokenDecimals, currentState);
      return conflictJson("transaction_mismatch", allowance);
    }

    // Step 4: No final settlement yet. Check deadline, head freshness, drift, and hand out next step.
    if (latest.block.timestamp > intent.deadline) {
      const allowance = await readAllowance();
      await finalize();
      if (record!.progress.status !== "expired") {
        const expired = options.store.advance(record!, { ...record!.progress, pendingTxHashes: [], status: "expired", conflictReason: "deadline_expired" });
        if (!expired.ok) throw new PaymentApiError(409, "progress_changed");
      }
      return json({ status: "expired", error: "deadline_expired", quoteId: intent.quoteId, paymentTokenDecimals, deadline: intent.deadline, ...approvalExposure(intent, allowance) }, 409);
    }
    if (!headsOrdered(v.reader.block, latest.block)) {
      const allowance = await readAllowance();
      await finalize();
      return json(formatQuoteSummary(record!, allowance, paymentTokenDecimals, { status: "waiting", reason: "heads_unsettled" }));
    }

    let allowance: bigint;
    if (intent.action === "buy") {
      const [s, l] = await Promise.all([
        readBuySnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.years, intent.signerWallet),
        readBuySnapshot(latest, intent.registry, intent.namespaceId, intent.label, intent.years, intent.signerWallet),
      ]);
      if (!buySnapshotsAgree(s, l)) { await finalize(); return json(formatQuoteSummary(record!, l.allowance, paymentTokenDecimals, { status: "waiting", reason: "heads_unsettled" })); }
      const exp = { quoteId: intent.quoteId, paymentTokenDecimals, ...approvalExposure(intent, s.allowance) };
      if (s.reservedFor !== zeroAddress && s.reservedFor !== intent.signerWallet) throw new PaymentApiError(409, "name_reserved", exp);
      if (!s.quote.purchasable || (s.status !== NameStatusV5.Unknown && s.status !== NameStatusV5.Released) || s.generation + 1n !== intent.generation) throw new PaymentApiError(409, "name_unavailable", exp);
      if (s.quote.paymentToken !== s.usdmAsset || s.quote.totalCost !== intent.totalCost || s.quote.annualRenewalPrice !== intent.annualRenewalPrice || s.quote.royaltyBps !== intent.royaltyBps) throw new PaymentApiError(409, "terms_changed", exp);
      if (s.balance < intent.totalCost) throw new PaymentApiError(409, "insufficient_funds", { ...exp, required: intent.totalCost, balance: s.balance });
      allowance = s.allowance;
    } else {
      const [s, l] = await Promise.all([
        readRenewSnapshot(v.reader, intent.registry, intent.namespaceId, intent.label, intent.signerWallet),
        readRenewSnapshot(latest, intent.registry, intent.namespaceId, intent.label, intent.signerWallet),
      ]);
      if (!renewSnapshotsAgree(s, l)) { await finalize(); return json(formatQuoteSummary(record!, l.allowance, paymentTokenDecimals, { status: "waiting", reason: "heads_unsettled" })); }
      const exp = { quoteId: intent.quoteId, paymentTokenDecimals, ...approvalExposure(intent, s.allowance) };
      if ((s.status !== NameStatusV5.Active && s.status !== NameStatusV5.Grace) || s.tokenId !== intent.tokenId) throw new PaymentApiError(409, "not_renewable", { ...exp, statusCode: s.status });
      if (s.currentExpiry !== intent.expectedExpiry) throw new PaymentApiError(409, "terms_changed", { ...exp, expectedExpiry: intent.expectedExpiry, currentExpiry: s.currentExpiry });
      if (s.holder !== intent.holder) throw new PaymentApiError(409, "holder_changed", { ...exp, holderChanged: true, reviewedHolder: intent.holder, currentHolder: s.holder, holderBindingDisclosure: HOLDER_BINDING_DISCLOSURE });
      if (s.recordVersion !== intent.recordVersion) throw new PaymentApiError(409, "record_version_changed", { ...exp, recordVersionChanged: true, reviewedRecordVersion: intent.recordVersion, currentRecordVersion: s.recordVersion, holderBindingDisclosure: HOLDER_BINDING_DISCLOSURE });
      if (s.balance < intent.totalCost) throw new PaymentApiError(409, "insufficient_funds", { ...exp, required: intent.totalCost, balance: s.balance });
      allowance = s.allowance;
    }

    const nextStep = selectNextStep(intent, allowance);
    const sim = await simulateUnsignedStep(latest.client, latest.block.hash, intent, nextStep);
    await finalize();
    if (!sim.ok) throw simulationFailureToError(sim.failure, intent, allowance, paymentTokenDecimals);

    // Only verified token hashes consume allowance history. The next
    // instruction gets all eight candidate slots regardless of delivery order.
    const approvalAttempts: ApprovalAttempt[] = attempts.map((attempt, index) => {
      const proof = proofs.get(index);
      return { ...attempt, hashes: proof ? [proof.txHash] : [] };
    });
    if (isAllowanceCall(nextStep)) {
      const previous = attempts.at(-1);
      const replay = previous && !proofs.has(attempts.length - 1) && isDeepStrictEqual(previous.step, nextStep);
      if (!replay && attempts.length >= MAX_PENDING_TX_HASHES) {
        return conflictJson("too_many_pending_transactions", allowance);
      }
      if (!replay) {
        approvalAttempts.push({
          step: nextStep, hashes: [], pins: {
            pinnedBlockNumber: v.reader.block.number, pinnedBlockHash: v.reader.block.hash,
            latestPin: { number: latest.block.number, hash: latest.block.hash, parentHash: latest.block.parentHash },
          },
        });
      }
    }
    const saved = options.store.advance(record!, {
      ...record!.progress, handedOutStep: nextStep, approvalAttempts, unclassifiedTxHashes: [], pendingTxHashes: [], status: "open", conflictReason: null,
    });
    if (!saved.ok) throw new PaymentApiError(409, "progress_changed");
    return json(formatQuoteSummary(saved.record, allowance, paymentTokenDecimals, {
      status: "ready", call: nextStep,
      checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash },
      latestBlock: { number: latest.block.number, hash: latest.block.hash },
    }));
  });
}

export type ExpiryReminderBucket = "grace" | "7d" | "30d";
export interface MemberExpiryReminderItem {
  readonly bucket: ExpiryReminderBucket; readonly tld: string; readonly label: string;
  readonly name: string; readonly shownName: string; readonly tokenId: string;
  readonly owner: Address; readonly currentExpiry: string; readonly graceEndsAt: string;
  readonly secondsRemaining: string; readonly annualRenewalPrice: string; readonly availableYears: number;
}
const BUCKET_ORDER: Record<ExpiryReminderBucket, number> = { grace: 0, "7d": 1, "30d": 2 };

async function handleReminders(
  options: MemberPaymentApiOptions, auth: Extract<MemberAuthResult, { status: "authenticated" }>,
): Promise<Response> {
  const scope = expectedClaimsScope(options);
  const wallets = Array.from(new Set(
    auth.linkedWallets.filter((w) => isAddress(w) && getAddress(w) !== zeroAddress).map((w) => getAddress(w).toLowerCase()),
  ));
  const claimsHandle = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    if (!claimsHandle.assertScopeMatches(scope)) throw new V4RegistryError("indexer_scope_mismatch", "claims db scope mismatch");
  } finally {
    claimsHandle.close();
  }

  type TokenRow = { tld: string; namespace_id: string; label: string; token_id: string; owner: string };
  let rows: TokenRow[] = [];
  if (wallets.length > 0) {
    const db = new DatabaseSync(options.claimsDbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      rows = db.prepare(
        `SELECT tok.tld, tok.namespace_id, tok.label, tok.token_id, tok.owner
         FROM pirate_v5_tokens tok JOIN pirate_v4_tlds t ON lower(t.namespace_id) = lower(tok.namespace_id)
         WHERE t.retired = 0 AND tok.exported = 0 AND tok.superseded = 0 AND lower(tok.owner) IN (${wallets.map(() => "?").join(", ")})`,
      ).all(...wallets) as unknown as TokenRow[];
    } finally {
      db.close();
    }
  }

  const v = await verifySharedSourceV4(options.sourceOptions);
  try {
    const now = v.reader.block.timestamp;
    const r = (fn: string, args: readonly unknown[] = []) => v.reader.read(v.source.registry, MEMBER_PAYMENT_V5_ABI, fn, args);
    const [yearSeconds, graceSeconds, maxRemaining, paymentTokenDecimals] = (await Promise.all([
      r("YEAR"), r("GRACE"), r("MAX_REMAINING"),
      readVerifiedPaymentTokenDecimals(v.reader, v.source.constructor.paymentToken),
    ])) as [bigint, bigint, bigint, number];
    const walletSet = new Set(wallets);
    const reminders: MemberExpiryReminderItem[] = [];

    for (const row of rows) {
      const tld = parseTldLabel(row.tld);
      const parsedLabel = parseNameLabel(row.label);
      if (!tld || !parsedLabel) continue;
      const entrance = normalizedEntranceLabel(options, tld);
      if (entrance !== null && parsedLabel.ascii === entrance) continue;

      const [tokenId, generation, rawStatus] = (await r("currentToken", [sharedNamespaceIdFor(tld), parsedLabel.ascii])) as readonly [bigint, bigint, number];
      const status = Number(rawStatus);
      if (generation === 0n || BigInt(row.token_id) !== tokenId || (status !== NameStatusV5.Active && status !== NameStatusV5.Grace)) continue;

      const [holder, currentExpiry, annualRenewalPrice] = (await Promise.all([
        r("registrant", [tokenId]), r("expiresAt", [tokenId]), r("lockedRenewalPrice", [tokenId]),
      ])) as [Address, bigint, bigint];
      const checksumHolder = getAddress(holder);
      if (!walletSet.has(checksumHolder.toLowerCase())) continue;

      const graceEndsAt = currentExpiry + graceSeconds;
      if (now >= graceEndsAt) continue;
      const remaining = currentExpiry - now;
      const bucket: ExpiryReminderBucket | null = now >= currentExpiry ? "grace" : remaining <= DAYS_7_SEC ? "7d" : remaining <= DAYS_30_SEC ? "30d" : null;
      if (!bucket) continue;

      const headroom = now + maxRemaining - currentExpiry;
      const availableYears = Math.max(0, Math.min(5, headroom > 0n && yearSeconds > 0n ? Number(headroom / yearSeconds) : 0));
      reminders.push({
        bucket, tld, label: parsedLabel.ascii, name: `${parsedLabel.ascii}.${tld}`,
        shownName: formatShownName(parsedLabel.ascii, tld), tokenId: tokenId.toString(),
        owner: checksumHolder, currentExpiry: currentExpiry.toString(), graceEndsAt: graceEndsAt.toString(),
        secondsRemaining: remaining.toString(), annualRenewalPrice: annualRenewalPrice.toString(), availableYears,
      });
    }

    reminders.sort((a, b) =>
      BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket] ||
      (BigInt(a.currentExpiry) < BigInt(b.currentExpiry) ? -1 : BigInt(a.currentExpiry) > BigInt(b.currentExpiry) ? 1 : 0) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    await v.finish();
    return json({ schema: "pirate.v5-member-expiry-reminders/1", paymentTokenDecimals, checkedBlock: { number: v.reader.block.number, hash: v.reader.block.hash }, checkedAt: now, reminders });
  } catch (error) {
    await v.finish().catch(() => {});
    throw error;
  }
}

/** Intentionally unmounted. Host injects authenticated member session, verified source, and dedicated payment store. */
export async function memberPaymentApi(request: Request, options: MemberPaymentApiOptions): Promise<Response | null> {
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
    return isQuote ? await handleQuote(request, url, options, auth) : await handleResume(request, url, options, auth);
  } catch (error) {
    if (error instanceof PaymentApiError) return json({ status: error.status === 409 ? "conflict" : "error", error: error.code, ...(error.details ?? {}) }, error.status);
    if (error instanceof V4RegistryError && error.code === "indexer_scope_mismatch") return json({ status: "error", error: error.code }, 503);
    return json({ status: "error", error: "source_unavailable" }, 503);
  }
}
