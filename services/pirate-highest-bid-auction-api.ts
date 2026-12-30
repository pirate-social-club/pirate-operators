// Unmounted HTTP API for V5 highest-bid $USDm auctions (SharedNameHighestBidAuctionV5).
// Enforces auth, Origin, sec-fetch-site, fail-closed CSRF, pre-launch chain guard,
// safe/latest head agreement, pinned eth_call simulation, and canonical safe receipt verification.
import { createHash } from "node:crypto";
import { getAddress, keccak256, stringToHex, zeroAddress, type Address, type Hex } from "viem";
import {
  decodeUint256Result, encodeAllowanceCall, encodeBidCall, encodeCancelLotCall, encodeClaimRefundCall, encodeCreateLotCall,
  encodeRefundExpiredCall, encodeSettleCall, ERC20_MIN_ABI, findHighestBidLotSettledAtSafe, findMatchingBidTxAtSafe,
  LOT_STATUS, MAX_EXTENSION, MAX_SELL_PRICE, MAX_UINT64, readHighestBidLot, SETTLE_WINDOW,
  sharedHighestBidAuctionV5Abi, simulateHighestBidCall, validCreationHeads, verifiedCreationParent, verifyCanonicalHighestBidTx, verifyHighestBidAuctionContract,
  type OnChainHighestBidLot, type UnsignedAuctionCall,
} from "../packages/community-names/highest-bid-auction-evidence.ts";
import {
  MAX_PENDING_TX_HASHES, type ExecutedHighestBidTerms, type HighestBidAuctionStore, type HighestBidIntentPayload,
  type HighestBidIntentScope, type HighestBidPin, type HighestBidStepKind, type StoredHighestBidIntent,
} from "../packages/community-names/highest-bid-auction-store.ts";
import { highestBidPage, type AuctionCursor } from "../packages/community-names/highest-bid-auction-reads.ts";
import { parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { NOT_FOR_SALE } from "../packages/community-names/tld-admission.ts";
import { openReadOnlyClaimsDb, type StoredTldRecord } from "../packages/community-names/tld-store.ts";
import { NameStatusV5, requireV4, sharedNamespaceIdFor, V4RegistryError, visibleLengthV5 } from "../packages/community-names/v4-codec.ts";
import { parseSharedRegistrySourceV4, PinnedV4Reader, verifySharedSourceV4, type SharedV4SourceOptions } from "../packages/community-names/v4-source.ts";

export interface HighestBidAuctionAuth {
  readonly subject: string; readonly role: "member" | "operator"; readonly wallet: Address | null; readonly csrfVerified?: boolean;
  readonly delegatedTlds?: readonly string[];
}
export interface HighestBidAuctionApiOptions {
  readonly claimsDbPath: string; readonly communityId: Hex; readonly auctionAddress: Address; readonly allowedOrigin: string;
  readonly sourceOptions: SharedV4SourceOptions; readonly store: HighestBidAuctionStore;
  readonly authenticate: (request: Request) => Promise<HighestBidAuctionAuth | null>;
  readonly verifyCsrf?: (request: Request) => Promise<boolean> | boolean;
  readonly entranceLabel: (tld: string) => string | null;
}

class ApiError extends Error {
  readonly status: number; readonly code: string; readonly detail?: string;
  constructor(status: number, code: string, detail?: string) { super(code); this.status = status; this.code = code; this.detail = detail; }
}

const stringify = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x));
const json = (v: unknown, status = 200, extra?: Record<string, string>) =>
  new Response(stringify(v), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra } });
const isHex32 = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const requireHex32Nonzero = (v: unknown, name: string): Hex => { if (!isHex32(v) || /^0x0+$/i.test(v)) throw new ApiError(400, `invalid_${name}`); return v.toLowerCase() as Hex; };
const MAX_UINT256 = (1n << 256n) - 1n;
const parseBig = (v: unknown, name: string): bigint => { const n = typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v) ? BigInt(v) : -1n; if (n < 0n || n > MAX_UINT256) throw new ApiError(400, `invalid_${name}`); return n; };
const parseIntRange = (v: unknown, min: number, max: number, name: string): number => { if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new ApiError(400, `invalid_${name}`); return v; };
const parseRecipient = (v: unknown, fallback: Address, auction: Address, name: string): Address => {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new ApiError(400, `invalid_${name}`);
  const addr = getAddress(v); if (addr === zeroAddress || addr === auction) throw new ApiError(400, `invalid_${name}`); return addr;
};
async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text(); if (Buffer.byteLength(text, "utf8") > 32_768) throw new ApiError(413, "payload_too_large");
  let parsed: unknown; try { parsed = JSON.parse(text); } catch { throw new ApiError(400, "invalid_json"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiError(400, "invalid_json");
  return parsed as Record<string, unknown>;
}

function withReadOnlyTlds<T>(options: HighestBidAuctionApiOptions, read: (tlds: StoredTldRecord[]) => T): T {
  const source = parseSharedRegistrySourceV4(options.sourceOptions.source);
  if (source.chainId === 4326) throw new ApiError(403, "prelaunch_chain_blocked");
  requireV4(/^0x[0-9a-f]{64}$/i.test(options.communityId), "invalid_config");
  const claims = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    requireV4(claims.assertScopeMatches({ communityId: options.communityId.toLowerCase() as Hex, chainId: source.chainId, registry: getAddress(source.registry), deploymentBlock: source.deployment.blockNumber }), "indexer_scope_mismatch");
    return read(claims.listTlds({ includeRetired: false }));
  } finally { claims.close(); }
}

function requireActiveTld(options: HighestBidAuctionApiOptions, tld: string, epoch: number): StoredTldRecord {
  const row = withReadOnlyTlds(options, (rows) => rows.find((r) => r.tld === tld));
  if (!row || row.retired) throw new ApiError(404, "tld_not_found");
  requireV4(row.namespaceId.toLowerCase() === sharedNamespaceIdFor(tld).toLowerCase(), "indexer_scope_mismatch");
  if (row.enrollmentEpoch !== epoch) throw new ApiError(409, "enrollment_epoch_mismatch");
  return row;
}

function checkEntranceForbidden(options: HighestBidAuctionApiOptions, tld: string, labelAscii: string): void {
  if (labelAscii === "club") throw new ApiError(403, "entrance_label_forbidden");
  const configured = options.entranceLabel(tld);
  if (configured === null) return;
  const parsed = parseNameLabel(configured)?.ascii;
  if (!parsed) throw new ApiError(500, "invalid_config");
  if (labelAscii === parsed) throw new ApiError(403, "entrance_label_forbidden");
}

async function requireMutatingGuards(request: Request, options: HighestBidAuctionApiOptions) {
  const auth = await options.authenticate(request);
  if (!auth) throw new ApiError(401, "unauthenticated");
  if (auth.role !== "member" && auth.role !== "operator") throw new ApiError(403, "forbidden");
  const origin = request.headers.get("origin");
  if (!origin || origin !== new URL(options.allowedOrigin).origin) throw new ApiError(403, "invalid_origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== "same-origin" && fetchSite !== "none") throw new ApiError(403, "invalid_fetch_site");
  const csrfOk = options.verifyCsrf ? (await options.verifyCsrf(request)) === true : auth.csrfVerified === true;
  if (!csrfOk) throw new ApiError(403, "csrf_failed");
  const source = parseSharedRegistrySourceV4(options.sourceOptions.source);
  if (source.chainId === 4326) throw new ApiError(403, "prelaunch_chain_blocked");
  if (!auth.wallet || !/^0x[0-9a-fA-F]{40}$/.test(auth.wallet) || getAddress(auth.wallet) === zeroAddress) throw new ApiError(403, "wallet_required");
  return { auth, wallet: getAddress(auth.wallet), source };
}

function createStoredIntent(
  options: HighestBidAuctionApiOptions, scope: Omit<HighestBidIntentScope, "communityId">, payload: HighestBidIntentPayload,
  latest: HighestBidPin, safe?: HighestBidPin, creationParent?: HighestBidPin,
) {
  const fullScope: HighestBidIntentScope = { ...scope, communityId: options.communityId.toLowerCase() as Hex, namespaceId: scope.namespaceId ? (scope.namespaceId.toLowerCase() as Hex) : null };
  const pin = { number: latest.number, hash: latest.hash, parentHash: latest.parentHash };
  const creationSafe = safe && { number: safe.number, hash: safe.hash };
  const identity = [fullScope, payload, pin.number, pin.hash, ...(creationSafe ? [creationSafe, creationParent] : [])];
  const intentId: Hex = `0x${createHash("sha256").update(stringify(identity)).digest("hex")}`;
  return options.store.create({ intentId, scope: fullScope, payload, pin, creationSafe, creationParent, createdAtMs: Date.now() });
}

function finalCandidateForIntent(intent: StoredHighestBidIntent): { step: HighestBidStepKind; call: UnsignedAuctionCall }[] {
  const { scope, payload } = intent;
  if (payload.kind === "create") return [{ step: "createLot", call: encodeCreateLotCall(scope.auction, scope.chainId, scope.signerWallet, { ...payload, namespaceId: scope.namespaceId! }) }];
  if (payload.kind === "cancel") return [{ step: "cancelLot", call: encodeCancelLotCall(scope.auction, scope.chainId, scope.signerWallet, payload.lotId, payload.expectedLotHash) }];
  if (payload.kind === "bid") return [{ step: "bid", call: encodeBidCall(scope.auction, scope.chainId, scope.signerWallet, payload) }];
  if (payload.kind === "settle") return [{ step: payload.mode, call: encodeSettleCall(scope.auction, scope.chainId, scope.signerWallet, payload.lotId, payload.mode, payload.recipient) }];
  if (payload.kind === "refundExpired") return [{ step: payload.mode, call: encodeRefundExpiredCall(scope.auction, scope.chainId, scope.signerWallet, payload.lotId, payload.mode, payload.to) }];
  return [{ step: "claimRefund", call: encodeClaimRefundCall(scope.auction, scope.chainId, scope.signerWallet, payload.to) }];
}

function approvalCandidatesForIntent(intent: StoredHighestBidIntent): { step: HighestBidStepKind; call: UnsignedAuctionCall; expectedAllowance: bigint }[] {
  if (intent.payload.kind !== "bid") return [];
  const { scope, payload } = intent;
  return [
    { step: "resetAllowance", call: encodeAllowanceCall(scope.paymentToken, scope.chainId, scope.signerWallet, scope.auction, 0n), expectedAllowance: 0n },
    { step: "approveAllowance", call: encodeAllowanceCall(scope.paymentToken, scope.chainId, scope.signerWallet, scope.auction, payload.amount), expectedAllowance: payload.amount },
  ];
}

async function readV5LiveState(reader: PinnedV4Reader, registry: Address, abi: Parameters<PinnedV4Reader["read"]>[1], auction: Address, ns: Hex, label: string) {
  const [authority, successor, sale, isSeller, reservedFor, priceOf, token] = await Promise.all([
    reader.read(registry, abi, "authority", [ns]) as Promise<{ opened: boolean; issuanceEnabled: boolean; paused: boolean; validUntil: bigint; bindingRevision: bigint; authorizationHash: Hex }>,
    reader.read(registry, abi, "successor", [ns]) as Promise<{ active: Address }>,
    reader.read(registry, abi, "saleConfig", [ns]) as Promise<{ operator: Address; salesEnabled: boolean; royaltyBps: number }>,
    reader.read(registry, abi, "isSeller", [ns, auction]) as Promise<boolean>,
    reader.read(registry, abi, "reservedFor", [ns, label]) as Promise<Address>,
    reader.read(registry, abi, "priceOf", [ns, label]) as Promise<[bigint, bigint]>,
    reader.read(registry, abi, "currentToken", [ns, label]) as Promise<[bigint, bigint, number]>,
  ]);
  return {
    authority, successorActive: getAddress(successor.active), operator: getAddress(sale.operator), salesEnabled: Boolean(sale.salesEnabled),
    royaltyBps: Number(sale.royaltyBps), isSeller: Boolean(isSeller), reservedFor: getAddress(reservedFor), primaryPrice: BigInt(priceOf[0]),
    annualRenewalPrice: BigInt(priceOf[1]), tokenStatus: Number(token[2]), generation: BigInt(token[1]),
  };
}
type V5LiveState = Awaited<ReturnType<typeof readV5LiveState>>;

function assertV5LiveConditions(ts: bigint, s: V5LiveState, auction: Address, maxRenewal: bigint, maxRoyalty: number, lot?: OnChainHighestBidLot) {
  if (s.successorActive !== zeroAddress) throw new ApiError(409, "namespace_moved");
  if (!s.authority.opened || !s.authority.issuanceEnabled || s.authority.paused || ts >= s.authority.validUntil) throw new ApiError(409, "authority_unavailable");
  if (!s.salesEnabled) throw new ApiError(409, "sales_disabled");
  if (!s.isSeller) throw new ApiError(409, "seller_not_approved");
  if (s.reservedFor !== auction) throw new ApiError(409, "not_reserved_for_auction");
  if (s.primaryPrice !== NOT_FOR_SALE) throw new ApiError(409, "label_not_locked_for_auction");
  if (s.annualRenewalPrice > maxRenewal || s.royaltyBps > maxRoyalty) throw new ApiError(409, "cap_exceeded");
  if (s.generation === MAX_UINT64 || (s.tokenStatus !== NameStatusV5.Unknown && s.tokenStatus !== NameStatusV5.Released)) throw new ApiError(409, "label_not_available");
  if (lot && (BigInt(s.authority.bindingRevision) !== lot.bindingRevision || s.authority.authorizationHash.toLowerCase() !== lot.authorizationHash || s.generation + 1n !== lot.expectedGeneration)) throw new ApiError(409, "lot_invalidated");
}

async function readBidState(reader: PinnedV4Reader, registry: Address, abi: Parameters<PinnedV4Reader["read"]>[1], auction: Address, paymentToken: Address, lotId: bigint, wallet: Address) {
  const lot = await readHighestBidLot(reader, auction, lotId);
  if (lot.status === LOT_STATUS.None) return { lot, live: null as V5LiveState | null, allowance: 0n, balance: 0n };
  const [live, allowance, balance] = await Promise.all([
    readV5LiveState(reader, registry, abi, auction, lot.namespaceId, lot.label),
    reader.read(paymentToken, ERC20_MIN_ABI, "allowance", [wallet, auction]) as Promise<bigint>,
    reader.read(paymentToken, ERC20_MIN_ABI, "balanceOf", [wallet]) as Promise<bigint>,
  ]);
  return { lot, live, allowance: BigInt(allowance), balance: BigInt(balance) };
}
type BidState = Awaited<ReturnType<typeof readBidState>>;

function assertBiddableNow(latest: PinnedV4Reader, state: BidState, auction: Address, wallet: Address, minBidIncrement: bigint, terms: { amount: bigint; maxRenewalPrice: bigint; maxRoyaltyBps: number; deadline: bigint }) {
  const { lot, live } = state;
  if (latest.block.timestamp > terms.deadline) throw new ApiError(409, "deadline_passed");
  if (lot.status !== LOT_STATUS.Active || !live) throw new ApiError(409, "lot_not_active");
  if (latest.block.timestamp < lot.startTime || latest.block.timestamp > lot.endTime) throw new ApiError(409, "auction_window");
  if (wallet === lot.highestBidder) throw new ApiError(409, "already_highest_bidder");
  if (terms.amount > MAX_SELL_PRICE) throw new ApiError(400, "invalid_amount");
  const minNextBid = lot.bidCount === 0n ? lot.startPrice : lot.highestBid + minBidIncrement;
  if (terms.amount < minNextBid) throw new ApiError(409, "bid_too_low");
  if (state.balance < terms.amount) throw new ApiError(409, "insufficient_funds");
  assertV5LiveConditions(latest.block.timestamp, live, auction, lot.maxRenewalPrice < terms.maxRenewalPrice ? lot.maxRenewalPrice : terms.maxRenewalPrice, lot.maxRoyaltyBps < terms.maxRoyaltyBps ? lot.maxRoyaltyBps : terms.maxRoyaltyBps, lot);
}

function nextBidStep(paymentToken: Address, chainId: number, wallet: Address, auction: Address, allowance: bigint, payload: Extract<HighestBidIntentPayload, { kind: "bid" }>) {
  const step: HighestBidStepKind = allowance > 0n && allowance < payload.amount ? "resetAllowance" : allowance < payload.amount ? "approveAllowance" : "bid";
  const call = step === "resetAllowance" ? encodeAllowanceCall(paymentToken, chainId, wallet, auction, 0n)
    : step === "approveAllowance" ? encodeAllowanceCall(paymentToken, chainId, wallet, auction, payload.amount)
    : encodeBidCall(auction, chainId, wallet, payload);
  return { step, call };
}

export async function highestBidAuctionApi(request: Request, options: HighestBidAuctionApiOptions): Promise<Response | null> {
  const url = new URL(request.url), path = url.pathname;
  const isList = path === "/api/pirate-names/highest-bid-auctions";
  const isMemberResume = path === "/api/pirate-names/highest-bid-auctions/resume";
  const operatorResumeMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/highest-bid-auctions\/resume$/.exec(path);
  const isOperatorResume = Boolean(operatorResumeMatch);
  const isResume = isMemberResume || isOperatorResume;
  const isClaimRefund = path === "/api/pirate-names/member/highest-bid-auctions/claim-refund";
  const createMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/highest-bid-auctions\/create$/.exec(path), cancelMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/highest-bid-auctions\/([1-9][0-9]*)\/cancel$/.exec(path);
  const bidMatch = /^\/api\/pirate-names\/member\/highest-bid-auctions\/([1-9][0-9]*)\/bid$/.exec(path), settleMatch = /^\/api\/pirate-names\/member\/highest-bid-auctions\/([1-9][0-9]*)\/settle$/.exec(path), refundExpiredMatch = /^\/api\/pirate-names\/member\/highest-bid-auctions\/([1-9][0-9]*)\/refund-expired$/.exec(path);
  if (!isList && !isResume && !isClaimRefund && !createMatch && !cancelMatch && !bidMatch && !settleMatch && !refundExpiredMatch) return null;

  try {
    if (isList) {
      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      const auth = await options.authenticate(request);
      if (!auth) return json({ error: "unauthenticated" }, 401);
      if (auth.role !== "member" && auth.role !== "operator") return json({ error: "forbidden" }, 403);
      const tldParam = url.searchParams.get("tld"), filterTld = tldParam !== null ? parseTldLabel(tldParam) : null;
      if (tldParam !== null && !filterTld) return json({ error: "invalid_tld" }, 400);
      const limitParam = url.searchParams.get("limit") ?? "20";
      if (!/^(?:[1-9]|1[0-9]|20)$/.test(limitParam)) return json({ error: "invalid_limit" }, 400);
      if (["limit", "cursor", "tld"].some((key) => url.searchParams.getAll(key).length > 1)) return json({ error: "duplicate_parameter" }, 400);
      const wallet = auth.wallet && /^0x[0-9a-fA-F]{40}$/.test(auth.wallet) && getAddress(auth.wallet) !== zeroAddress ? getAddress(auth.wallet) : null;
      const enrolled = () => withReadOnlyTlds(options, (rows) => filterTld ? rows.filter((r) => r.tld === filterTld) : rows);
      const tlds = enrolled();
      const tldsByNs = new Map(tlds.map((r) => [r.namespaceId.toLowerCase() as Hex, r]));
      // The cursor detects mixed pages. Authorization and enrollment are read afresh on every request.
      const scope = (rows: StoredTldRecord[]) => stringify([options.communityId, options.sourceOptions.expectedSourceSha256,
        options.auctionAddress, auth.subject, auth.role, wallet, filterTld, rows.map((r) => [r.namespaceId, r.tld, r.enrollmentEpoch])]);
      const context = scope(tlds);
      const encode = ({ nextId, number, hash }: AuctionCursor) => {
        const position = `${nextId}.${number}.${hash}`;
        return position + "." + createHash("sha256").update(context).update(position).digest("hex");
      };
      const param = url.searchParams.get("cursor");
      let cursor: AuctionCursor | null = null;
      if (param !== null) {
        const parts = /^([1-9][0-9]{0,77})\.(0|[1-9][0-9]{0,19})\.(0x[0-9a-fA-F]{64})\.[0-9a-f]{64}$/.exec(param);
        if (!parts) return json({ error: "invalid_cursor" }, 400);
        cursor = { nextId: parseBig(parts[1], "cursor"), number: BigInt(parts[2]), hash: parts[3] as Hex };
        if (encode(cursor) !== param) return json({ error: "auction_pin_changed" }, 409);
      }
      const v = await verifySharedSourceV4(options.sourceOptions);
      try {
        const { nextId, ...page } = await highestBidPage(v, options.auctionAddress, wallet, tldsByNs,
          Number(limitParam), cursor, options.sourceOptions.maxAgeSeconds);
        if (scope(enrolled()) !== context) return json({ error: "auction_pin_changed" }, 409);
        const nextCursor = nextId ? encode({ nextId, ...page.checkedBlock }) : null;
        return json({ status: "ok", registry: v.source.registry, ...page, nextCursor });
      } catch (error) {
        if (error instanceof V4RegistryError && error.code === "auction_pin_changed") return json({ error: error.code }, 409);
        throw error;
      }
    }

    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const { auth, wallet, source } = await requireMutatingGuards(request, options);
    const body = await readJsonBody(request);
    const openHeads = async () => {
      const v = await verifySharedSourceV4(options.sourceOptions);
      const auc = await verifyHighestBidAuctionContract(v, options.auctionAddress);
      const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(source.chainId), options.sourceOptions.rpcRetry);
      return { v, auc, latest };
    };

    if (createMatch) {
      if (auth.role !== "operator") throw new ApiError(403, "forbidden");
      const tld = parseTldLabel(decodeURIComponent(createMatch[1]!)); if (!tld) throw new ApiError(400, "invalid_tld");
      const epoch = parseIntRange(body.enrollmentEpoch, 1, 1_000_000, "enrollment_epoch");
      const row = requireActiveTld(options, tld, epoch);
      const parsedLabel = typeof body.label === "string" ? parseNameLabel(body.label) : null;
      if (!parsedLabel || visibleLengthV5(parsedLabel.ascii) === 0) throw new ApiError(400, "invalid_label");
      checkEntranceForbidden(options, tld, parsedLabel.ascii);
      const years = parseIntRange(body.years, 1, 5, "years"), startPrice = parseBig(body.startPrice, "start_price");
      const startTime = parseBig(body.startTime, "start_time"), endTime = parseBig(body.endTime, "end_time");
      const maxRenewalPrice = parseBig(body.maxRenewalPrice, "max_renewal_price"), maxRoyaltyBps = parseIntRange(body.maxRoyaltyBps, 0, 10_000, "max_royalty_bps");
      if (startPrice === 0n || startPrice > MAX_SELL_PRICE) throw new ApiError(400, "invalid_price_range");
      if (endTime <= startTime || endTime > MAX_UINT64 - MAX_EXTENSION - SETTLE_WINDOW) throw new ApiError(400, "invalid_schedule");

      const { v, auc: { auction, paymentToken, paymentTokenDecimals }, latest } = await openHeads();
      const safe = v.reader.block;
      if (!validCreationHeads(safe, latest.block) || latest.block.timestamp < safe.timestamp ||
        (latest.block.number === safe.number && latest.block.timestamp !== safe.timestamp)) {
        await v.finish();
        return json({ status: "waiting", reason: "heads_unsettled" });
      }
      if (endTime <= latest.block.timestamp) { await v.finish(); throw new ApiError(400, "invalid_schedule"); }
      const labelHash = keccak256(stringToHex(parsedLabel.ascii));
      const [safeL, latestL, safeActive, latestActive] = await Promise.all([
        readV5LiveState(v.reader, v.source.registry, v.abi, auction, row.namespaceId, parsedLabel.ascii),
        readV5LiveState(latest, v.source.registry, v.abi, auction, row.namespaceId, parsedLabel.ascii),
        v.reader.read(auction, sharedHighestBidAuctionV5Abi, "activeLotId", [row.namespaceId, labelHash]) as Promise<bigint>,
        latest.read(auction, sharedHighestBidAuctionV5Abi, "activeLotId", [row.namespaceId, labelHash]) as Promise<bigint>,
      ]);
      if (stringify([safeL, safeActive]) !== stringify([latestL, latestActive])) { await v.finish(); return json({ status: "waiting", reason: "heads_unsettled" }); }
      if (latestL.operator !== wallet) { await v.finish(); throw new ApiError(403, "not_namespace_operator"); }
      if (BigInt(latestActive) !== 0n) { await v.finish(); throw new ApiError(409, "lot_already_active"); }
      try { assertV5LiveConditions(latest.block.timestamp, latestL, auction, maxRenewalPrice, maxRoyaltyBps); } catch (e) { await v.finish(); throw e; }

      const payload: HighestBidIntentPayload = { kind: "create", label: parsedLabel.ascii, years, startPrice, startTime, endTime, maxRenewalPrice, maxRoyaltyBps };
      const call = encodeCreateLotCall(auction, source.chainId, wallet, { ...payload, namespaceId: row.namespaceId });
      const sim = await simulateHighestBidCall(latest, call); if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      const parent = await verifiedCreationParent(latest);
      if (!parent) { await v.finish(); return json({ status: "waiting", reason: "heads_unsettled" }); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      requireActiveTld(options, tld, epoch);
      const intent = createStoredIntent(options, { subject: auth.subject, chainId: source.chainId, registry: v.source.registry, auction, paymentToken, tld, namespaceId: row.namespaceId, enrollmentEpoch: epoch, signerWallet: wallet }, payload, latest.block, safe, parent);
      return json({ status: "ready", intentId: intent.intentId, step: "createLot", paymentTokenDecimals, call, checkedBlock: v.reader.block, latestBlock: latest.block });
    }

    if (cancelMatch) {
      if (auth.role !== "operator") throw new ApiError(403, "forbidden");
      const tld = parseTldLabel(decodeURIComponent(cancelMatch[1]!)); if (!tld) throw new ApiError(400, "invalid_tld");
      const lotId = BigInt(cancelMatch[2]!), epoch = parseIntRange(body.enrollmentEpoch, 1, 1_000_000, "enrollment_epoch");
      const expectedLotHash = requireHex32Nonzero(body.expectedLotHash, "expected_lot_hash"), row = requireActiveTld(options, tld, epoch);
      const { v, auc: { auction, paymentToken, paymentTokenDecimals }, latest } = await openHeads();
      const [safeSale, latestSale, safeLot, latestLot] = await Promise.all([
        v.reader.read(v.source.registry, v.abi, "saleConfig", [row.namespaceId]) as Promise<{ operator: Address }>,
        latest.read(v.source.registry, v.abi, "saleConfig", [row.namespaceId]) as Promise<{ operator: Address }>,
        readHighestBidLot(v.reader, auction, lotId), readHighestBidLot(latest, auction, lotId),
      ]);
      if (getAddress(safeSale.operator) !== getAddress(latestSale.operator) || stringify(safeLot) !== stringify(latestLot)) { await v.finish(); return json({ status: "waiting", reason: "heads_unsettled" }); }
      if (getAddress(latestSale.operator) !== wallet) { await v.finish(); throw new ApiError(403, "not_namespace_operator"); }
      if (latestLot.status === LOT_STATUS.None || latestLot.namespaceId !== row.namespaceId.toLowerCase()) { await v.finish(); throw new ApiError(404, "lot_not_found"); }
      if (latestLot.status !== LOT_STATUS.Active) { await v.finish(); throw new ApiError(409, "lot_not_active"); }
      if (latestLot.lotHash !== expectedLotHash) { await v.finish(); throw new ApiError(409, "lot_mismatch"); }
      if (latestLot.bidCount !== 0n) { await v.finish(); throw new ApiError(409, "bids_already_placed"); }
      const call = encodeCancelLotCall(auction, source.chainId, wallet, lotId, expectedLotHash);
      const sim = await simulateHighestBidCall(latest, call); if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      requireActiveTld(options, tld, epoch);
      const intent = createStoredIntent(options, { subject: auth.subject, chainId: source.chainId, registry: v.source.registry, auction, paymentToken, tld, namespaceId: row.namespaceId, enrollmentEpoch: epoch, signerWallet: wallet }, { kind: "cancel", lotId, expectedLotHash, label: latestLot.label }, { number: latest.block.number, hash: latest.block.hash });
      return json({ status: "ready", intentId: intent.intentId, step: "cancelLot", lotId, expectedLotHash, paymentTokenDecimals, call, checkedBlock: v.reader.block, latestBlock: latest.block });
    }

    if (bidMatch) {
      const lotId = BigInt(bidMatch[1]!), epoch = parseIntRange(body.enrollmentEpoch, 1, 1_000_000, "enrollment_epoch");
      const expectedLotHash = requireHex32Nonzero(body.expectedLotHash, "expected_lot_hash"), amount = parseBig(body.amount, "amount");
      const maxRenewalPrice = parseBig(body.maxRenewalPrice, "max_renewal_price"), maxRoyaltyBps = parseIntRange(body.maxRoyaltyBps, 0, 10_000, "max_royalty_bps");
      const deadline = parseBig(body.deadline, "deadline");
      const { v, auc: { auction, paymentToken, paymentTokenDecimals, minBidIncrement }, latest } = await openHeads();
      const recipient = parseRecipient(body.recipient, wallet, auction, "recipient");
      if (deadline - latest.block.timestamp < 60n || deadline - latest.block.timestamp > 3600n) { await v.finish(); throw new ApiError(400, "invalid_deadline"); }
      const [safeB, latestB] = await Promise.all([
        readBidState(v.reader, v.source.registry, v.abi, auction, paymentToken, lotId, wallet),
        readBidState(latest, v.source.registry, v.abi, auction, paymentToken, lotId, wallet),
      ]);
      if (safeB.lot.status === LOT_STATUS.None && latestB.lot.status === LOT_STATUS.None) { await v.finish(); throw new ApiError(404, "lot_not_found"); }
      if (stringify(safeB) !== stringify(latestB)) { await v.finish(); return json({ status: "waiting", outcome: "waiting", reason: "heads_unsettled" }); }
      const lot = latestB.lot;
      if (lot.lotHash !== expectedLotHash) { await v.finish(); throw new ApiError(409, "lot_mismatch"); }
      const tldRow = withReadOnlyTlds(options, (rows) => rows.find((r) => r.namespaceId.toLowerCase() === lot.namespaceId));
      if (!tldRow || tldRow.retired) { await v.finish(); throw new ApiError(404, "tld_not_found"); }
      if (tldRow.enrollmentEpoch !== epoch) { await v.finish(); throw new ApiError(409, "enrollment_epoch_mismatch"); }
      checkEntranceForbidden(options, tldRow.tld, lot.label);
      try { assertBiddableNow(latest, latestB, auction, wallet, minBidIncrement, { amount, maxRenewalPrice, maxRoyaltyBps, deadline }); } catch (e) { await v.finish(); throw e; }

      const payload: Extract<HighestBidIntentPayload, { kind: "bid" }> = {
        kind: "bid", lotId, expectedLotHash, label: lot.label, years: lot.years, recipient, amount, maxRenewalPrice, maxRoyaltyBps,
        observed: { bidCount: lot.bidCount, highestBid: lot.highestBid, highestBidder: lot.highestBidder, highestRecipient: lot.highestRecipient, endTime: lot.endTime },
        deadline, lotMaxRenewalPrice: lot.maxRenewalPrice, lotMaxRoyaltyBps: lot.maxRoyaltyBps, lotHardEndTime: lot.hardEndTime,
      };
      const { step, call } = nextBidStep(paymentToken, source.chainId, wallet, auction, latestB.allowance, payload);
      const sim = await simulateHighestBidCall(latest, call); if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      requireActiveTld(options, tldRow.tld, epoch);
      const intent = createStoredIntent(options, { subject: auth.subject, chainId: source.chainId, registry: v.source.registry, auction, paymentToken, tld: tldRow.tld, namespaceId: lot.namespaceId, enrollmentEpoch: epoch, signerWallet: wallet }, payload, { number: latest.block.number, hash: latest.block.hash });
      return json({
        status: "ready", outcome: "waiting", intentId: intent.intentId, step, lotId, expectedLotHash, label: lot.label, years: lot.years, amount,
        paymentTokenDecimals, minNextBid: lot.bidCount === 0n ? lot.startPrice : lot.highestBid + minBidIncrement, allowance: latestB.allowance, balance: latestB.balance,
        endTime: lot.endTime, settleDeadline: lot.endTime + SETTLE_WINDOW, call, checkedBlock: v.reader.block, latestBlock: latest.block,
      });
    }

    if (settleMatch) {
      const lotId = BigInt(settleMatch[1]!), epoch = parseIntRange(body.enrollmentEpoch, 1, 1_000_000, "enrollment_epoch");
      const expectedLotHash = requireHex32Nonzero(body.expectedLotHash, "expected_lot_hash");
      const { v, auc: { auction, paymentToken, paymentTokenDecimals }, latest } = await openHeads();
      const [safeLot, latestLot] = await Promise.all([readHighestBidLot(v.reader, auction, lotId), readHighestBidLot(latest, auction, lotId)]);
      if (safeLot.status === LOT_STATUS.None && latestLot.status === LOT_STATUS.None) { await v.finish(); throw new ApiError(404, "lot_not_found"); }
      if (stringify(safeLot) !== stringify(latestLot)) { await v.finish(); return json({ status: "waiting", outcome: "waiting", reason: "heads_unsettled" }); }
      if (latestLot.status !== LOT_STATUS.Active) { await v.finish(); throw new ApiError(409, "lot_not_active"); }
      if (latestLot.lotHash !== expectedLotHash) { await v.finish(); throw new ApiError(409, "lot_mismatch"); }
      if (latestLot.bidCount === 0n) { await v.finish(); throw new ApiError(409, "no_bids_placed"); }
      if (latest.block.timestamp <= latestLot.endTime) { await v.finish(); throw new ApiError(409, "auction_window"); }
      if (latest.block.timestamp > latestLot.endTime + SETTLE_WINDOW) { await v.finish(); throw new ApiError(409, "settlement_window_expired"); }
      const targetRecipient = parseRecipient(body.recipient, latestLot.highestRecipient, auction, "recipient");
      const mode: "settle" | "settleTo" = targetRecipient === latestLot.highestRecipient ? "settle" : "settleTo";
      if (mode === "settleTo" && wallet !== latestLot.highestBidder) { await v.finish(); throw new ApiError(403, "forbidden"); }
      const tldRow = withReadOnlyTlds(options, (rows) => rows.find((r) => r.namespaceId.toLowerCase() === latestLot.namespaceId));
      if (!tldRow || tldRow.retired) { await v.finish(); throw new ApiError(404, "tld_not_found"); }
      if (tldRow.enrollmentEpoch !== epoch) { await v.finish(); throw new ApiError(409, "enrollment_epoch_mismatch"); }
      const [safeL, latestL] = await Promise.all([
        readV5LiveState(v.reader, v.source.registry, v.abi, auction, latestLot.namespaceId, latestLot.label),
        readV5LiveState(latest, v.source.registry, v.abi, auction, latestLot.namespaceId, latestLot.label),
      ]);
      if (stringify(safeL) !== stringify(latestL)) { await v.finish(); return json({ status: "waiting", outcome: "waiting", reason: "heads_unsettled" }); }
      try { assertV5LiveConditions(latest.block.timestamp, latestL, auction, latestLot.winnerMaxRenewalPrice, latestLot.winnerMaxRoyaltyBps, latestLot); } catch (e) { await v.finish(); throw e; }

      const call = encodeSettleCall(auction, source.chainId, wallet, lotId, mode, targetRecipient);
      const sim = await simulateHighestBidCall(latest, call); if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      requireActiveTld(options, tldRow.tld, epoch);
      const payload: HighestBidIntentPayload = { kind: "settle", lotId, expectedLotHash, namespaceId: latestLot.namespaceId, label: latestLot.label, years: latestLot.years, mode, recipient: targetRecipient, expectedBid: latestLot.highestBid, winnerMaxRenewalPrice: latestLot.winnerMaxRenewalPrice, winnerMaxRoyaltyBps: latestLot.winnerMaxRoyaltyBps };
      const intent = createStoredIntent(options, { subject: auth.subject, chainId: source.chainId, registry: v.source.registry, auction, paymentToken, tld: tldRow.tld, namespaceId: latestLot.namespaceId, enrollmentEpoch: epoch, signerWallet: wallet }, payload, { number: latest.block.number, hash: latest.block.hash });
      return json({ status: "ready", outcome: "waiting", intentId: intent.intentId, step: mode, lotId, recipient: targetRecipient, price: latestLot.highestBid, paymentTokenDecimals, published: false, call, checkedBlock: v.reader.block, latestBlock: latest.block });
    }

    if (refundExpiredMatch) {
      if (body.to !== undefined && body.to !== null) throw new ApiError(400, "invalid_to");
      const lotId = BigInt(refundExpiredMatch[1]!), expectedLotHash = requireHex32Nonzero(body.expectedLotHash, "expected_lot_hash");
      const { v, auc: { auction, paymentToken, paymentTokenDecimals }, latest } = await openHeads();
      const [safeLot, latestLot, safePending, latestPending] = await Promise.all([
        readHighestBidLot(v.reader, auction, lotId), readHighestBidLot(latest, auction, lotId),
        v.reader.read(auction, sharedHighestBidAuctionV5Abi, "pendingRefunds", [wallet]) as Promise<bigint>,
        latest.read(auction, sharedHighestBidAuctionV5Abi, "pendingRefunds", [wallet]) as Promise<bigint>,
      ]);
      if (safeLot.status === LOT_STATUS.None && latestLot.status === LOT_STATUS.None) { await v.finish(); throw new ApiError(404, "lot_not_found"); }
      const isWinner = wallet === latestLot.highestBidder;
      if (stringify(safeLot) !== stringify(latestLot) || (isWinner && BigInt(safePending) !== BigInt(latestPending))) { await v.finish(); return json({ status: "waiting", outcome: "waiting", reason: "heads_unsettled" }); }
      if (latestLot.status !== LOT_STATUS.Active) { await v.finish(); throw new ApiError(409, "lot_not_active"); }
      if (latestLot.lotHash !== expectedLotHash) { await v.finish(); throw new ApiError(409, "lot_mismatch"); }
      if (latestLot.bidCount === 0n) { await v.finish(); throw new ApiError(409, "no_bids_placed"); }
      const deadline = latestLot.endTime + SETTLE_WINDOW;
      if (v.reader.block.timestamp <= deadline || latest.block.timestamp <= deadline) { await v.finish(); throw new ApiError(409, "auction_window"); }
      const mode: "refundExpired" | "refundExpiredTo" = isWinner ? "refundExpiredTo" : "refundExpired";
      const to = isWinner ? wallet : null, pendingAmt = isWinner ? BigInt(latestPending) : 0n, totalSweep = latestLot.highestBid + pendingAmt;
      const call = encodeRefundExpiredCall(auction, source.chainId, wallet, lotId, mode, to);
      const sim = await simulateHighestBidCall(latest, call); if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      if (mode === "refundExpiredTo" && decodeUint256Result(sharedHighestBidAuctionV5Abi, "refundExpiredTo", sim.data) !== totalSweep) { await v.finish(); throw new ApiError(409, "sweep_amount_mismatch"); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      const intent = createStoredIntent(options, { subject: auth.subject, chainId: source.chainId, registry: v.source.registry, auction, paymentToken, tld: null, namespaceId: latestLot.namespaceId, enrollmentEpoch: null, signerWallet: wallet }, { kind: "refundExpired", lotId, expectedLotHash, mode, to, expectedBidder: latestLot.highestBidder, expectedBid: latestLot.highestBid, expectedPending: pendingAmt }, { number: latest.block.number, hash: latest.block.hash });
      return json({ status: "ready", outcome: "waiting", intentId: intent.intentId, step: mode, lotId, to, bidAmount: latestLot.highestBid, pendingRefund: pendingAmt, amount: totalSweep, paymentTokenDecimals, sweepsAllPendingRefunds: isWinner, call, checkedBlock: v.reader.block, latestBlock: latest.block });
    }

    if (isClaimRefund) {
      if (body.to !== undefined && body.to !== null) throw new ApiError(400, "invalid_to");
      const { v, auc: { auction, paymentToken, paymentTokenDecimals }, latest } = await openHeads();
      const [safePending, latestPending] = await Promise.all([
        v.reader.read(auction, sharedHighestBidAuctionV5Abi, "pendingRefunds", [wallet]) as Promise<bigint>,
        latest.read(auction, sharedHighestBidAuctionV5Abi, "pendingRefunds", [wallet]) as Promise<bigint>,
      ]);
      if (BigInt(safePending) !== BigInt(latestPending)) { await v.finish(); return json({ status: "waiting", outcome: "waiting", reason: "heads_unsettled" }); }
      const pendingAmt = BigInt(latestPending);
      if (pendingAmt === 0n) { await v.finish(); throw new ApiError(409, "no_refund_available"); }
      const call = encodeClaimRefundCall(auction, source.chainId, wallet, wallet);
      const sim = await simulateHighestBidCall(latest, call); if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      if (decodeUint256Result(sharedHighestBidAuctionV5Abi, "claimRefund", sim.data) !== pendingAmt) { await v.finish(); throw new ApiError(409, "sweep_amount_mismatch"); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      const intent = createStoredIntent(options, { subject: auth.subject, chainId: source.chainId, registry: v.source.registry, auction, paymentToken, tld: null, namespaceId: null, enrollmentEpoch: null, signerWallet: wallet }, { kind: "claimRefund", to: wallet, expectedAmount: pendingAmt }, { number: latest.block.number, hash: latest.block.hash });
      return json({ status: "ready", outcome: "waiting", intentId: intent.intentId, step: "claimRefund", to: wallet, amount: pendingAmt, paymentTokenDecimals, sweepsAllPendingRefunds: true, call, checkedBlock: v.reader.block, latestBlock: latest.block });
    }

    // POST /api/pirate-names/highest-bid-auctions/resume or /api/pirate-names/operator/tlds/:tld/highest-bid-auctions/resume
    let operatorResumeTld: string | null = null;
    if (operatorResumeMatch) {
      if (auth.role !== "operator") throw new ApiError(403, "forbidden");
      let decodedTld: string;
      try { decodedTld = decodeURIComponent(operatorResumeMatch[1]!); } catch { throw new ApiError(400, "invalid_tld"); }
      operatorResumeTld = !decodedTld.includes("/") ? parseTldLabel(decodedTld) : null;
      if (!operatorResumeTld) throw new ApiError(400, "invalid_tld");
    }
    if (!isHex32(body.intentId)) throw new ApiError(400, "invalid_intent_id");
    const txHash = body.transactionHash === undefined || body.transactionHash === null ? null : body.transactionHash;
    if (txHash !== null && !isHex32(txHash)) throw new ApiError(400, "invalid_transaction_hash");
    let intent = options.store.get(body.intentId.toLowerCase() as Hex);
    if (!intent || intent.scope.subject !== auth.subject || intent.scope.communityId !== options.communityId.toLowerCase() ||
      intent.scope.chainId !== source.chainId || intent.scope.registry !== source.registry || intent.scope.auction !== getAddress(options.auctionAddress)) throw new ApiError(404, "intent_not_found");
    const isOperatorIntent = intent.payload.kind === "create" || intent.payload.kind === "cancel";
    if (isOperatorIntent) {
      if (auth.role !== "operator") throw new ApiError(403, "forbidden");
      if (operatorResumeTld !== null && intent.scope.tld !== operatorResumeTld) throw new ApiError(403, "forbidden");
      if (auth.delegatedTlds !== undefined && (!intent.scope.tld || !auth.delegatedTlds.includes(intent.scope.tld))) {
        throw new ApiError(403, "forbidden");
      }
    } else if (isOperatorResume) {
      throw new ApiError(403, "forbidden");
    }

    const v = await verifySharedSourceV4(options.sourceOptions);
    const { minBidIncrement, paymentTokenDecimals } = await verifyHighestBidAuctionContract(v, options.auctionAddress);
    const allCandidates = [...finalCandidateForIntent(intent), ...approvalCandidatesForIntent(intent)];
    const claimed = intent.progress.claimedFinalTxHash, priorClaims = options.store.listClaims(intent.intentId), priorClaimSet = new Set(priorClaims);
    const pending = [...intent.progress.pendingTxHashes], incoming = txHash ? (txHash.toLowerCase() as Hex) : null;
    const uniqueHashes = [...new Set([...(claimed ? [claimed] : []), ...priorClaims, ...pending, ...(incoming ? [incoming] : [])])];
    const results = new Map<Hex, Awaited<ReturnType<typeof verifyCanonicalHighestBidTx>>>();
    for (const hash of uniqueHashes) results.set(hash, await verifyCanonicalHighestBidTx(v.reader, { hash, intent, candidates: allCandidates }));
    await v.finish();

    const claimedRes = claimed ? results.get(claimed) : undefined, incomingRes = incoming ? results.get(incoming) : undefined;
    if (incomingRes?.status === "mismatch") throw new ApiError(409, "transaction_mismatch");
    const waitingHashes = uniqueHashes.filter((h) => h !== claimed && !priorClaimSet.has(h) && results.get(h)?.status === "waiting");
    if (incoming && !pending.includes(incoming) && incoming !== claimed && !priorClaimSet.has(incoming) && incomingRes?.status === "waiting" && pending.length >= MAX_PENDING_TX_HASHES) throw new ApiError(409, "pending_tx_limit_reached");

    if (claimed && claimedRes?.status === "confirmed" && claimedRes.executedTerms) {
      if (stringify(waitingHashes) !== stringify(pending)) { const saved = options.store.advance(intent, { pendingTxHashes: waitingHashes, claimedFinalTxHash: claimed }); if (!saved.ok) throw new ApiError(409, saved.reason); }
      return json({ status: "settled", outcome: "done", intentId: intent.intentId, kind: intent.payload.kind, paymentTokenDecimals, executedTerms: claimedRes.executedTerms, confirmedSteps: [claimedRes.confirmed] });
    }
    const confirmedFinals = uniqueHashes.map((hash) => ({ hash, res: results.get(hash)! }))
      .filter((x): x is { hash: Hex; res: Extract<Awaited<ReturnType<typeof verifyCanonicalHighestBidTx>>, { status: "confirmed" }> & { executedTerms: ExecutedHighestBidTerms } } => x.res.status === "confirmed" && Boolean(x.res.executedTerms));
    if (confirmedFinals.length > 0) {
      let claimedConflict = false;
      for (const { hash, res } of confirmedFinals) {
        const adv = options.store.advance(intent, { pendingTxHashes: waitingHashes.filter((h) => h !== hash), claimedFinalTxHash: hash }, { chainId: intent.scope.chainId, txHash: hash, kind: res.confirmed.step });
        if (adv.ok) return json({ status: "settled", outcome: "done", intentId: intent.intentId, kind: intent.payload.kind, paymentTokenDecimals, executedTerms: res.executedTerms, confirmedSteps: [res.confirmed] });
        if (adv.reason === "tx_already_claimed") { claimedConflict = true; continue; }
        throw new ApiError(409, adv.reason);
      }
      if (claimedConflict) { options.store.advance(intent, { pendingTxHashes: waitingHashes, claimedFinalTxHash: claimed }); throw new ApiError(409, "tx_already_claimed"); }
    }
    if (stringify(waitingHashes) !== stringify(pending)) { const adv = options.store.advance(intent, { pendingTxHashes: waitingHashes, claimedFinalTxHash: claimed }); if (!adv.ok) throw new ApiError(409, adv.reason); intent = adv.intent; }
    const anyClaimWaiting = claimedRes?.status === "waiting" || priorClaims.some((h) => results.get(h)?.status === "waiting");
    if (waitingHashes.length > 0 || anyClaimWaiting) return json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: anyClaimWaiting ? "heads_unsettled" : "receipt_unconfirmed", pendingTxHashes: waitingHashes, confirmedSteps: [] });
    if (claimedRes?.status === "mismatch") throw new ApiError(409, "transaction_mismatch");

    const staleStoreResponse = (expectedClaimed: Hex | null) => {
      const cur = options.store.get(intent!.intentId);
      return !cur || cur.version !== intent!.version || cur.progress.pendingTxHashes.length > 0 || cur.progress.claimedFinalTxHash !== expectedClaimed || options.store.listClaims(intent!.intentId).length !== priorClaims.length
        ? json({ status: "waiting", outcome: "waiting", intentId: intent!.intentId, reason: "progress_changed", confirmedSteps: [] }) : null;
    };
    const revertedFinal = uniqueHashes.some((h) => { const r = results.get(h); return r?.status === "reverted" && r.step !== "resetAllowance" && r.step !== "approveAllowance"; });

    const waitHash = () => json({ status: "waiting", outcome: "waiting", intentId: intent!.intentId, reason: "transaction_hash_required", pendingTxHashes: [], confirmedSteps: [] });
    if (intent.payload.kind === "settle") {
      const safeLot = await readHighestBidLot(v.reader, intent.scope.auction, intent.payload.lotId);
      if (safeLot.status === LOT_STATUS.Settled && safeLot.lotHash === intent.payload.expectedLotHash) {
        const ev = (await findHighestBidLotSettledAtSafe(v.reader, intent.scope.auction, BigInt(v.source.deployment.blockNumber), intent.payload.lotId)).get(intent.payload.lotId);
        await v.finish();
        if (ev && (ev.recipient === safeLot.highestRecipient || ev.recipient === intent.payload.recipient)) {
          return json({ status: "settled", outcome: "done", settledByOther: true, intentId: intent.intentId, kind: "settle", lotId: intent.payload.lotId, tokenId: ev.tokenId, recipient: ev.recipient, price: ev.price, paymentTokenDecimals, published: false, confirmedSteps: [] });
        }
      } else { await v.finish(); }
      return revertedFinal ? staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "transaction_reverted", confirmedSteps: [] }) : waitHash();
    }
    if (intent.payload.kind === "claimRefund") {
      let orphanedPin = uniqueHashes.some((h) => { const r = results.get(h); return r?.status === "reverted" && r.reason === "preview_replaced"; });
      if (!orphanedPin && v.reader.block.number >= intent.pin.number) {
        const pinBlock = await v.reader.client.getBlock({ blockNumber: intent.pin.number }).catch(() => null);
        if (pinBlock?.hash && pinBlock.hash.toLowerCase() !== intent.pin.hash.toLowerCase()) orphanedPin = true;
        await v.finish();
      }
      if (orphanedPin) return staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "preview_replaced", confirmedSteps: [] });
      return revertedFinal ? staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "transaction_reverted", confirmedSteps: [] }) : waitHash();
    }
    if (intent.payload.kind !== "bid") {
      return revertedFinal ? staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "transaction_reverted", confirmedSteps: [] }) : waitHash();
    }

    const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(source.chainId), options.sourceOptions.rpcRetry);
    const [safeB, latestB] = await Promise.all([
      readBidState(v.reader, v.source.registry, v.abi, intent.scope.auction, intent.scope.paymentToken, intent.payload.lotId, intent.scope.signerWallet),
      readBidState(latest, v.source.registry, v.abi, intent.scope.auction, intent.scope.paymentToken, intent.payload.lotId, intent.scope.signerWallet),
    ]);
    if (stringify(safeB) !== stringify(latestB)) { await v.finish(); return json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "heads_unsettled", confirmedSteps: [] }); }
    if (safeB.lot.status !== LOT_STATUS.None && safeB.lot.lotHash === intent.payload.expectedLotHash) {
      const found = await findMatchingBidTxAtSafe(
        v.reader, BigInt(v.source.deployment.blockNumber), safeB.lot, intent, finalCandidateForIntent(intent),
      ).catch(() => ({ ok: false as const }));
      if (!found.ok) { await v.finish(); return waitHash(); }
      if (found.match) {
        const disc = found.match;
        await v.finish();
        if (disc.status === "confirmed" && disc.executedTerms) {
          const adv = options.store.advance(intent, { pendingTxHashes: [], claimedFinalTxHash: disc.confirmed.txHash }, { chainId: intent.scope.chainId, txHash: disc.confirmed.txHash, kind: disc.confirmed.step });
          if (adv.ok) return json({ status: "settled", outcome: "done", intentId: intent.intentId, kind: "bid", paymentTokenDecimals, executedTerms: disc.executedTerms, confirmedSteps: [disc.confirmed] });
        }
        return waitHash();
      }
      if (safeB.lot.highestBidder === intent.scope.signerWallet) { await v.finish(); return waitHash(); }
    }
    // Expiry or a different lot can end this intent without proving its payment history.
    if (safeB.lot.status === LOT_STATUS.None) {
      await v.finish();
      return v.reader.block.timestamp <= intent.payload.deadline ? json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "lot_not_confirmed", confirmedSteps: [] })
        : staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "deadline_passed", confirmedSteps: [] });
    }
    if (safeB.lot.lotHash !== intent.payload.expectedLotHash) { await v.finish(); return staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "lot_mismatch", confirmedSteps: [] }); }
    if (safeB.lot.status === LOT_STATUS.Cancelled || safeB.lot.status === LOT_STATUS.Settled || safeB.lot.status === LOT_STATUS.Refunded ||
      v.reader.block.timestamp > safeB.lot.endTime || v.reader.block.timestamp > intent.payload.deadline) {
      await v.finish();
      const reason = safeB.lot.status === LOT_STATUS.Cancelled ? "lot_cancelled" : safeB.lot.status === LOT_STATUS.Settled ? "lot_settled" : safeB.lot.status === LOT_STATUS.Refunded ? "lot_refunded" : v.reader.block.timestamp > safeB.lot.endTime ? "auction_ended" : "deadline_passed";
      return staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason, paidNothing: true, confirmedSteps: [] });
    }
    if (revertedFinal) { await v.finish(); return json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "deadline_not_elapsed", confirmedSteps: [] }); }
    if (wallet !== intent.scope.signerWallet) { await v.finish(); throw new ApiError(403, "wallet_mismatch"); }
    requireActiveTld(options, intent.scope.tld!, intent.scope.enrollmentEpoch!);
    checkEntranceForbidden(options, intent.scope.tld!, intent.payload.label);
    try { assertBiddableNow(latest, latestB, intent.scope.auction, intent.scope.signerWallet, minBidIncrement, intent.payload); } catch (e) { await v.finish(); throw e; }
    const { step, call } = nextBidStep(intent.scope.paymentToken, source.chainId, intent.scope.signerWallet, intent.scope.auction, latestB.allowance, intent.payload);
    const sim = await simulateHighestBidCall(latest, call); if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
    await Promise.all([latest.verifyCanonical(), v.finish()]);
    requireActiveTld(options, intent.scope.tld!, intent.scope.enrollmentEpoch!);
    return json({ status: "ready", outcome: "waiting", intentId: intent.intentId, step, call, paymentTokenDecimals, allowance: latestB.allowance, balance: latestB.balance, endTime: latestB.lot.endTime, settleDeadline: latestB.lot.endTime + SETTLE_WINDOW, confirmedSteps: [], checkedBlock: v.reader.block, latestBlock: latest.block });
  } catch (error) {
    if (error instanceof ApiError) return json({ error: error.code, ...(error.detail ? { detail: error.detail } : {}) }, error.status);
    return json({ error: error instanceof V4RegistryError ? error.code : "service_unavailable" }, 503);
  }
}
