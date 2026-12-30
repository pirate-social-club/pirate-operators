// Unmounted HTTP API for V5 falling-price $USDm auctions (SharedNameFallingAuctionV5).
// Enforces auth, Origin, sec-fetch-site, fail-closed CSRF, pre-launch chain guard,
// safe/latest head agreement, pinned eth_call simulation, and canonical safe receipt verification.
import { createHash } from "node:crypto";
import { getAddress, keccak256, stringToHex, zeroAddress, type Address, type Hex } from "viem";
import {
  encodeAllowanceCall, encodeBuyCall, encodeCancelLotCall, encodeCreateLotCall, ERC20_MIN_ABI,
  findLotSettledBuyerAtSafe, LOT_STATUS, MAX_SELL_PRICE, readLotOnChain, sharedFallingAuctionV5Abi,
  simulateAuctionCall, verifyCanonicalAuctionTx, verifyFallingAuctionContract, type UnsignedAuctionCall,
} from "../packages/community-names/falling-auction-evidence.ts";
import {
  MAX_PENDING_TX_HASHES, type AuctionIntentPayload, type AuctionIntentScope, type AuctionPin, type AuctionStepKind,
  type ExecutedAuctionTerms, type FallingAuctionStore, type StoredAuctionIntent,
} from "../packages/community-names/falling-auction-store.ts";
import { fallingAuctionPage, type FallingCursor } from "../packages/community-names/falling-auction-reads.ts";
import { parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { NOT_FOR_SALE } from "../packages/community-names/tld-admission.ts";
import { openReadOnlyClaimsDb, type StoredTldRecord } from "../packages/community-names/tld-store.ts";
import { NameStatusV5, requireV4, sharedNamespaceIdFor, V4RegistryError, visibleLengthV5 } from "../packages/community-names/v4-codec.ts";
import { parseSharedRegistrySourceV4, PinnedV4Reader, verifySharedSourceV4, type SharedV4SourceOptions } from "../packages/community-names/v4-source.ts";

export interface FallingAuctionAuth {
  readonly subject: string; readonly role: "member" | "operator"; readonly wallet: Address | null; readonly csrfVerified?: boolean;
  readonly delegatedTlds?: readonly string[];
}

export interface FallingAuctionApiOptions {
  readonly claimsDbPath: string; readonly communityId: Hex; readonly auctionAddress: Address; readonly allowedOrigin: string;
  readonly sourceOptions: SharedV4SourceOptions; readonly store: FallingAuctionStore;
  readonly authenticate: (request: Request) => Promise<FallingAuctionAuth | null>;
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
const requireHex32Nonzero = (v: unknown, name: string): Hex => {
  if (!isHex32(v) || /^0x0+$/i.test(v)) throw new ApiError(400, `invalid_${name}`);
  return v.toLowerCase() as Hex;
};
const parseBig = (v: unknown, name: string): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v)) return BigInt(v);
  throw new ApiError(400, `invalid_${name}`);
};
const parseIntRange = (v: unknown, min: number, max: number, name: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new ApiError(400, `invalid_${name}`);
  return v;
};

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 32_768) throw new ApiError(413, "payload_too_large");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new ApiError(400, "invalid_json"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiError(400, "invalid_json");
  return parsed as Record<string, unknown>;
}

function withReadOnlyTlds<T>(options: FallingAuctionApiOptions, read: (tlds: StoredTldRecord[]) => T): T {
  const source = parseSharedRegistrySourceV4(options.sourceOptions.source);
  if (source.chainId === 4326) throw new ApiError(403, "prelaunch_chain_blocked");
  requireV4(/^0x[0-9a-f]{64}$/i.test(options.communityId), "invalid_config");
  const claims = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    requireV4(claims.assertScopeMatches({ communityId: options.communityId.toLowerCase() as Hex, chainId: source.chainId, registry: getAddress(source.registry), deploymentBlock: source.deployment.blockNumber }), "indexer_scope_mismatch");
    return read(claims.listTlds({ includeRetired: false }));
  } finally { claims.close(); }
}

function requireActiveTld(options: FallingAuctionApiOptions, tld: string, epoch: number): StoredTldRecord {
  const row = withReadOnlyTlds(options, (rows) => rows.find((r) => r.tld === tld));
  if (!row || row.retired) throw new ApiError(404, "tld_not_found");
  requireV4(row.namespaceId.toLowerCase() === sharedNamespaceIdFor(tld).toLowerCase(), "indexer_scope_mismatch");
  if (row.enrollmentEpoch !== epoch) throw new ApiError(409, "enrollment_epoch_mismatch");
  return row;
}

function checkEntranceForbidden(options: FallingAuctionApiOptions, tld: string, labelAscii: string): void {
  if (labelAscii === "club") throw new ApiError(403, "entrance_label_forbidden");
  const configured = options.entranceLabel(tld);
  if (configured === null) return;
  const parsed = parseNameLabel(configured)?.ascii;
  if (!parsed) throw new ApiError(500, "invalid_config");
  if (labelAscii === parsed) throw new ApiError(403, "entrance_label_forbidden");
}

async function requireMutatingGuards(request: Request, options: FallingAuctionApiOptions) {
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

const makeIntentId = (scope: AuctionIntentScope, payload: AuctionIntentPayload, pin: AuctionPin, latestPin: AuctionPin): Hex =>
  `0x${createHash("sha256").update(stringify([scope, payload, pin, latestPin])).digest("hex")}` as Hex;

function createStoredIntent(
  options: FallingAuctionApiOptions, subject: string, chainId: number, registry: Address, auction: Address,
  paymentToken: Address, tld: string, namespaceId: Hex, enrollmentEpoch: number, signerWallet: Address,
  payload: AuctionIntentPayload, safe: AuctionPin, latest: AuctionPin,
) {
  const scope: AuctionIntentScope = {
    communityId: options.communityId.toLowerCase() as Hex, subject, chainId, registry, auction, paymentToken, tld,
    namespaceId: namespaceId.toLowerCase() as Hex, enrollmentEpoch, signerWallet,
  };
  const pin = { number: safe.number, hash: safe.hash };
  const latestPin = { number: latest.number, hash: latest.hash };
  return options.store.create({
    intentId: makeIntentId(scope, payload, pin, latestPin), scope, payload, pin,
    latestPin: { ...latestPin, parentHash: latest.parentHash }, createdAtMs: Date.now(),
  });
}

function finalCandidateForIntent(intent: StoredAuctionIntent): { step: AuctionStepKind; call: UnsignedAuctionCall }[] {
  const { scope, payload } = intent;
  if (payload.kind === "create") return [{ step: "createLot", call: encodeCreateLotCall(scope.auction, scope.chainId, scope.signerWallet, { ...payload, namespaceId: scope.namespaceId }) }];
  if (payload.kind === "cancel") return [{ step: "cancelLot", call: encodeCancelLotCall(scope.auction, scope.chainId, scope.signerWallet, payload.lotId, payload.expectedLotHash) }];
  return [{ step: "buy", call: encodeBuyCall(scope.auction, scope.chainId, scope.signerWallet, payload) }];
}

function approvalCandidatesForIntent(intent: StoredAuctionIntent): { step: AuctionStepKind; call: UnsignedAuctionCall; expectedAllowance: bigint }[] {
  if (intent.payload.kind !== "buy") return [];
  const { scope, payload } = intent;
  return [
    { step: "resetAllowance", call: encodeAllowanceCall(scope.paymentToken, scope.chainId, scope.signerWallet, scope.auction, 0n), expectedAllowance: 0n },
    { step: "approveAllowance", call: encodeAllowanceCall(scope.paymentToken, scope.chainId, scope.signerWallet, scope.auction, payload.maxPrice), expectedAllowance: payload.maxPrice },
  ];
}

async function readCreateSetup(reader: PinnedV4Reader, registry: Address, abi: Parameters<PinnedV4Reader["read"]>[1], auction: Address, ns: Hex, label: string) {
  const labelHash = keccak256(stringToHex(label));
  const [authority, successor, sale, isSeller, reservedFor, priceOf, token, existingLot] = await Promise.all([
    reader.read(registry, abi, "authority", [ns]) as Promise<{ issuanceEnabled: boolean; paused: boolean; validUntil: bigint; bindingRevision: bigint; authorizationHash: Hex }>,
    reader.read(registry, abi, "successor", [ns]) as Promise<{ active: Address }>,
    reader.read(registry, abi, "saleConfig", [ns]) as Promise<{ operator: Address; salesEnabled: boolean; royaltyBps: number }>,
    reader.read(registry, abi, "isSeller", [ns, auction]) as Promise<boolean>,
    reader.read(registry, abi, "reservedFor", [ns, label]) as Promise<Address>,
    reader.read(registry, abi, "priceOf", [ns, label]) as Promise<[bigint, bigint]>,
    reader.read(registry, abi, "currentToken", [ns, label]) as Promise<[bigint, bigint, number]>,
    reader.read(auction, sharedFallingAuctionV5Abi, "activeLotId", [ns, labelHash]) as Promise<bigint>,
  ]);
  return {
    authority, successorActive: getAddress(successor.active), operator: getAddress(sale.operator), salesEnabled: Boolean(sale.salesEnabled),
    royaltyBps: Number(sale.royaltyBps), isSeller: Boolean(isSeller), reservedFor: getAddress(reservedFor), primaryPrice: BigInt(priceOf[0]),
    annualRenewalPrice: BigInt(priceOf[1]), tokenStatus: Number(token[2]), generation: BigInt(token[1]), existingLot: BigInt(existingLot),
  };
}

async function readBuyState(reader: PinnedV4Reader, registry: Address, abi: Parameters<PinnedV4Reader["read"]>[1], auction: Address, paymentToken: Address, lotId: bigint, wallet: Address) {
  const { lot, currentPrice } = await readLotOnChain(reader, auction, lotId);
  if (lot.status === LOT_STATUS.None) {
    return { lot, currentPrice: null, sale: null, authority: null, successorActive: zeroAddress, isSeller: false, reservedFor: zeroAddress, primaryPrice: 0n, annualRenewalPrice: 0n, allowance: 0n, balance: 0n, generation: 0n };
  }
  const [sale, authority, successor, isSeller, reservedFor, priceOf, token, allowance, balance] = await Promise.all([
    reader.read(registry, abi, "saleConfig", [lot.namespaceId]) as Promise<{ operator: Address; salesEnabled: boolean; royaltyBps: number }>,
    reader.read(registry, abi, "authority", [lot.namespaceId]) as Promise<{ issuanceEnabled: boolean; paused: boolean; validUntil: bigint; bindingRevision: bigint; authorizationHash: Hex }>,
    reader.read(registry, abi, "successor", [lot.namespaceId]) as Promise<{ active: Address }>,
    reader.read(registry, abi, "isSeller", [lot.namespaceId, auction]) as Promise<boolean>,
    reader.read(registry, abi, "reservedFor", [lot.namespaceId, lot.label]) as Promise<Address>,
    reader.read(registry, abi, "priceOf", [lot.namespaceId, lot.label]) as Promise<[bigint, bigint]>,
    reader.read(registry, abi, "currentToken", [lot.namespaceId, lot.label]) as Promise<[bigint, bigint, number]>,
    reader.read(paymentToken, ERC20_MIN_ABI, "allowance", [wallet, auction]) as Promise<bigint>,
    reader.read(paymentToken, ERC20_MIN_ABI, "balanceOf", [wallet]) as Promise<bigint>,
  ]);
  return {
    lot, currentPrice, sale, authority, successorActive: getAddress(successor.active), isSeller: Boolean(isSeller),
    reservedFor: getAddress(reservedFor), primaryPrice: BigInt(priceOf[0]), annualRenewalPrice: BigInt(priceOf[1]),
    generation: BigInt(token[1]), allowance: BigInt(allowance), balance: BigInt(balance),
  };
}

type BuyState = Awaited<ReturnType<typeof readBuyState>>;

const buyHeadsAgree = (s: BuyState, l: BuyState): boolean =>
  s.lot.status === l.lot.status && s.lot.lotHash === l.lot.lotHash && s.allowance === l.allowance && s.balance === l.balance &&
  s.primaryPrice === l.primaryPrice && s.annualRenewalPrice === l.annualRenewalPrice && s.sale?.royaltyBps === l.sale?.royaltyBps &&
  s.sale?.salesEnabled === l.sale?.salesEnabled && s.successorActive === l.successorActive && s.isSeller === l.isSeller &&
  s.reservedFor === l.reservedFor && s.generation === l.generation && s.authority?.issuanceEnabled === l.authority?.issuanceEnabled &&
  s.authority?.paused === l.authority?.paused && s.authority?.validUntil === l.authority?.validUntil &&
  s.authority?.bindingRevision === l.authority?.bindingRevision &&
  s.authority?.authorizationHash?.toLowerCase() === l.authority?.authorizationHash?.toLowerCase();

function assertBuyableNow(latest: PinnedV4Reader, state: BuyState, auction: Address, terms: { maxPrice: bigint; maxRenewalPrice: bigint; maxRoyaltyBps: number; deadline: bigint }) {
  const { lot } = state;
  if (latest.block.timestamp > terms.deadline) throw new ApiError(409, "deadline_passed");
  if (lot.status !== LOT_STATUS.Active) throw new ApiError(409, "lot_not_active");
  if (latest.block.timestamp < lot.startTime) throw new ApiError(409, "auction_not_started");
  if (latest.block.timestamp > lot.endTime) throw new ApiError(409, "auction_ended");
  if (state.authority && (BigInt(state.authority.bindingRevision) !== lot.bindingRevision || state.authority.authorizationHash.toLowerCase() !== lot.authorizationHash)) throw new ApiError(409, "binding_changed");
  if (state.generation + 1n !== lot.expectedGeneration) throw new ApiError(409, "generation_changed");
  if (state.successorActive !== zeroAddress) throw new ApiError(409, "namespace_moved");
  if (!state.authority?.issuanceEnabled || state.authority.paused || state.authority.validUntil <= latest.block.timestamp) throw new ApiError(409, "authority_unavailable");
  if (!state.sale?.salesEnabled) throw new ApiError(409, "sales_disabled");
  if (!state.isSeller) throw new ApiError(409, "seller_not_approved");
  if (state.reservedFor !== auction) throw new ApiError(409, "not_reserved_for_auction");
  if (state.primaryPrice !== NOT_FOR_SALE) throw new ApiError(409, "label_not_locked_for_auction");
  if (state.currentPrice === null || terms.maxPrice < state.currentPrice) throw new ApiError(409, "price_above_max");
  if (state.balance < terms.maxPrice) throw new ApiError(409, "insufficient_funds");
  if (state.annualRenewalPrice > terms.maxRenewalPrice || state.annualRenewalPrice > lot.maxRenewalPrice) throw new ApiError(409, "renewal_price_above_max");
  if (state.sale.royaltyBps > terms.maxRoyaltyBps || state.sale.royaltyBps > lot.maxRoyaltyBps) throw new ApiError(409, "royalty_above_max");
}

function nextBuyStep(paymentToken: Address, chainId: number, wallet: Address, auction: Address, allowance: bigint, payload: Extract<AuctionIntentPayload, { kind: "buy" }>) {
  const step: AuctionStepKind = allowance > 0n && allowance < payload.maxPrice ? "resetAllowance" : allowance < payload.maxPrice ? "approveAllowance" : "buy";
  const call = step === "resetAllowance" ? encodeAllowanceCall(paymentToken, chainId, wallet, auction, 0n)
    : step === "approveAllowance" ? encodeAllowanceCall(paymentToken, chainId, wallet, auction, payload.maxPrice)
    : encodeBuyCall(auction, chainId, wallet, payload);
  return { step, call };
}

export async function fallingAuctionApi(request: Request, options: FallingAuctionApiOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const isList = path === "/api/pirate-names/auctions";
  const isMemberResume = path === "/api/pirate-names/auctions/resume";
  const operatorResumeMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/auctions\/resume$/.exec(path);
  const isOperatorResume = Boolean(operatorResumeMatch);
  const isResume = isMemberResume || isOperatorResume;
  const createMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/auctions\/create$/.exec(path);
  const cancelMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/auctions\/([1-9][0-9]*)\/cancel$/.exec(path);
  const buyMatch = /^\/api\/pirate-names\/member\/auctions\/([1-9][0-9]*)\/buy$/.exec(path);
  if (!isList && !createMatch && !cancelMatch && !buyMatch && !isResume) return null;

  try {
    if (isList) {
      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      const auth = await options.authenticate(request);
      if (!auth) return json({ error: "unauthenticated" }, 401);
      if (auth.role !== "member" && auth.role !== "operator") return json({ error: "forbidden" }, 403);
      const tldParam = url.searchParams.get("tld");
      const filterTld = tldParam !== null ? parseTldLabel(tldParam) : null;
      if (tldParam !== null && !filterTld) return json({ error: "invalid_tld" }, 400);
      for (const key of url.searchParams.keys()) {
        if (!["tld", "limit", "cursor"].includes(key) || url.searchParams.getAll(key).length !== 1) {
          return json({ error: "invalid_request" }, 400);
        }
      }
      const limit = url.searchParams.get("limit") ?? "20";
      if (!/^(?:[1-9]|1[0-9]|20)$/.test(limit)) return json({ error: "invalid_limit" }, 400);
      const enrolled = () => withReadOnlyTlds(options, rows => filterTld ? rows.filter(r => r.tld === filterTld) : rows);
      const tlds = enrolled();
      const byNamespace = new Map(tlds.map(row => [row.namespaceId.toLowerCase() as Hex, row]));
      // The checksum detects mixed pages. Authentication and enrollment are
      // checked independently on every request, including continuations.
      const scope = (rows: StoredTldRecord[]) => stringify([options.communityId, options.sourceOptions.expectedSourceSha256,
        options.auctionAddress, auth.subject, auth.role, auth.wallet, filterTld, rows.map(r => [r.namespaceId, r.tld, r.enrollmentEpoch])]);
      const context = scope(tlds);
      const encode = ({ nextId, number, hash, timestamp }: FallingCursor) => {
        const position = `${nextId}.${number}.${hash}.${timestamp}`;
        return position + "." + createHash("sha256").update(context).update(position).digest("hex");
      };
      const param = url.searchParams.get("cursor");
      let cursor: FallingCursor | null = null;
      if (param !== null) {
        const parts = /^([1-9][0-9]{0,77})\.(0|[1-9][0-9]{0,19})\.(0x[0-9a-fA-F]{64})\.(0|[1-9][0-9]{0,19})\.[0-9a-f]{64}$/.exec(param);
        if (!parts) return json({ error: "invalid_cursor" }, 400);
        cursor = { nextId: BigInt(parts[1]), number: BigInt(parts[2]), hash: parts[3] as Hex, timestamp: BigInt(parts[4]) };
        if (encode(cursor) !== param) return json({ error: "auction_pin_changed" }, 409);
      }
      const v = await verifySharedSourceV4(options.sourceOptions);
      try {
        const { nextId, ...page } = await fallingAuctionPage(v, options.auctionAddress, byNamespace,
          Number(limit), cursor, options.sourceOptions.maxAgeSeconds);
        if (scope(enrolled()) !== context) return json({ error: "auction_pin_changed" }, 409);
        const nextCursor = nextId ? encode({ nextId, ...page.checkedBlock }) : null;
        return json({ status: "ok", registry: v.source.registry, ...page, nextCursor });
      } catch (error) {
        if (error instanceof V4RegistryError && ["auction_pin_changed", "source_unconfirmed", "stale_state"].includes(error.code)) {
          return json({ error: "auction_pin_changed" }, 409);
        }
        throw error;
      }
    }

    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const { auth, wallet, source } = await requireMutatingGuards(request, options);
    const body = await readJsonBody(request);

    if (createMatch) {
      if (auth.role !== "operator") throw new ApiError(403, "forbidden");
      const tld = parseTldLabel(decodeURIComponent(createMatch[1]!));
      if (!tld) throw new ApiError(400, "invalid_tld");
      const epoch = parseIntRange(body.enrollmentEpoch, 1, 1_000_000, "enrollment_epoch");
      const row = requireActiveTld(options, tld, epoch);
      const parsedLabel = typeof body.label === "string" ? parseNameLabel(body.label) : null;
      if (!parsedLabel || visibleLengthV5(parsedLabel.ascii) === 0) throw new ApiError(400, "invalid_label");
      checkEntranceForbidden(options, tld, parsedLabel.ascii);

      const years = parseIntRange(body.years, 1, 5, "years");
      const startPrice = parseBig(body.startPrice, "start_price"), floorPrice = parseBig(body.floorPrice, "floor_price");
      const startTime = parseBig(body.startTime, "start_time"), endTime = parseBig(body.endTime, "end_time");
      const maxRenewalPrice = parseBig(body.maxRenewalPrice, "max_renewal_price");
      const maxRoyaltyBps = parseIntRange(body.maxRoyaltyBps, 0, 10_000, "max_royalty_bps");
      if (floorPrice === 0n || startPrice < floorPrice || startPrice > MAX_SELL_PRICE) throw new ApiError(400, "invalid_price_range");
      if (endTime <= startTime) throw new ApiError(400, "invalid_schedule");

      const v = await verifySharedSourceV4(options.sourceOptions);
      const { auction, paymentToken, paymentTokenDecimals } = await verifyFallingAuctionContract(v, options.auctionAddress);
      const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(source.chainId), options.sourceOptions.rpcRetry);
      if (endTime <= latest.block.timestamp) { await v.finish(); throw new ApiError(400, "invalid_schedule"); }

      const [safeS, latestS] = await Promise.all([
        readCreateSetup(v.reader, v.source.registry, v.abi, auction, row.namespaceId, parsedLabel.ascii),
        readCreateSetup(latest, v.source.registry, v.abi, auction, row.namespaceId, parsedLabel.ascii),
      ]);
      if (stringify(safeS) !== stringify(latestS)) { await v.finish(); return json({ status: "waiting", reason: "heads_unsettled" }); }
      if (latestS.operator !== wallet) { await v.finish(); throw new ApiError(403, "not_namespace_operator"); }
      if (latestS.successorActive !== zeroAddress) throw new ApiError(409, "namespace_moved");
      if (!latestS.authority.issuanceEnabled || latestS.authority.paused || latestS.authority.validUntil <= latest.block.timestamp) throw new ApiError(409, "authority_unavailable");
      if (!latestS.salesEnabled) throw new ApiError(409, "sales_disabled");
      if (!latestS.isSeller) throw new ApiError(409, "seller_not_approved");
      if (latestS.reservedFor !== auction) throw new ApiError(409, "not_reserved_for_auction");
      if (latestS.primaryPrice !== NOT_FOR_SALE) throw new ApiError(409, "label_not_locked_for_auction");
      if (latestS.annualRenewalPrice > maxRenewalPrice) throw new ApiError(409, "renewal_price_above_max");
      if (latestS.royaltyBps > maxRoyaltyBps) throw new ApiError(409, "royalty_above_max");
      if (latestS.tokenStatus !== NameStatusV5.Unknown && latestS.tokenStatus !== NameStatusV5.Released) throw new ApiError(409, "label_not_available");
      if (latestS.existingLot !== 0n) throw new ApiError(409, "lot_already_active");

      const payload: AuctionIntentPayload = { kind: "create", label: parsedLabel.ascii, years, startPrice, floorPrice, startTime, endTime, maxRenewalPrice, maxRoyaltyBps };
      const call = encodeCreateLotCall(auction, source.chainId, wallet, { ...payload, namespaceId: row.namespaceId });
      const sim = await simulateAuctionCall(latest, call);
      if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      requireActiveTld(options, tld, epoch);

      const intent = createStoredIntent(options, auth.subject, source.chainId, v.source.registry, auction, paymentToken, tld, row.namespaceId, epoch, wallet, payload, v.reader.block, latest.block);
      return json({ status: "ready", intentId: intent.intentId, step: "createLot", paymentTokenDecimals, call, checkedBlock: v.reader.block, latestBlock: latest.block });
    }

    if (cancelMatch) {
      if (auth.role !== "operator") throw new ApiError(403, "forbidden");
      const tld = parseTldLabel(decodeURIComponent(cancelMatch[1]!));
      if (!tld) throw new ApiError(400, "invalid_tld");
      const lotId = BigInt(cancelMatch[2]!);
      const epoch = parseIntRange(body.enrollmentEpoch, 1, 1_000_000, "enrollment_epoch");
      const reqLotHash = requireHex32Nonzero(body.expectedLotHash, "expected_lot_hash");
      const row = requireActiveTld(options, tld, epoch);

      const v = await verifySharedSourceV4(options.sourceOptions);
      const { auction, paymentToken, paymentTokenDecimals } = await verifyFallingAuctionContract(v, options.auctionAddress);
      const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(source.chainId), options.sourceOptions.rpcRetry);
      const [safeSale, latestSale, safeLot, latestLot] = await Promise.all([
        v.reader.read(v.source.registry, v.abi, "saleConfig", [row.namespaceId]) as Promise<{ operator: Address }>,
        latest.read(v.source.registry, v.abi, "saleConfig", [row.namespaceId]) as Promise<{ operator: Address }>,
        readLotOnChain(v.reader, auction, lotId),
        readLotOnChain(latest, auction, lotId),
      ]);
      if (getAddress(safeSale.operator) !== getAddress(latestSale.operator) || safeLot.lot.status !== latestLot.lot.status || safeLot.lot.lotHash !== latestLot.lot.lotHash) {
        await v.finish(); return json({ status: "waiting", reason: "heads_unsettled" });
      }
      if (getAddress(latestSale.operator) !== wallet) { await v.finish(); throw new ApiError(403, "not_namespace_operator"); }
      if (latestLot.lot.status === LOT_STATUS.None || latestLot.lot.namespaceId !== row.namespaceId.toLowerCase()) { await v.finish(); throw new ApiError(404, "lot_not_found"); }
      if (latestLot.lot.status !== LOT_STATUS.Active) { await v.finish(); throw new ApiError(409, "lot_not_active"); }
      const expectedLotHash = ((await v.reader.read(auction, sharedFallingAuctionV5Abi, "lotHash", [lotId])) as Hex).toLowerCase() as Hex;
      if (reqLotHash !== expectedLotHash || reqLotHash !== latestLot.lot.lotHash) { await v.finish(); throw new ApiError(409, "lot_mismatch"); }
      const call = encodeCancelLotCall(auction, source.chainId, wallet, lotId, expectedLotHash);
      const sim = await simulateAuctionCall(latest, call);
      if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      requireActiveTld(options, tld, epoch);

      const payload: AuctionIntentPayload = { kind: "cancel", lotId, expectedLotHash, label: latestLot.lot.label };
      const intent = createStoredIntent(options, auth.subject, source.chainId, v.source.registry, auction, paymentToken, tld, row.namespaceId, epoch, wallet, payload, v.reader.block, latest.block);
      return json({ status: "ready", intentId: intent.intentId, step: "cancelLot", lotId, expectedLotHash, paymentTokenDecimals, call, checkedBlock: v.reader.block, latestBlock: latest.block });
    }

    if (buyMatch) {
      const lotId = BigInt(buyMatch[1]!);
      const epoch = parseIntRange(body.enrollmentEpoch, 1, 1_000_000, "enrollment_epoch");
      const reqLotHash = requireHex32Nonzero(body.expectedLotHash, "expected_lot_hash");
      const maxPrice = parseBig(body.maxPrice, "max_price"), maxRenewalPrice = parseBig(body.maxRenewalPrice, "max_renewal_price");
      const maxRoyaltyBps = parseIntRange(body.maxRoyaltyBps, 0, 10_000, "max_royalty_bps");
      const deadline = parseBig(body.deadline, "deadline");

      const v = await verifySharedSourceV4(options.sourceOptions);
      const { auction, paymentToken, paymentTokenDecimals } = await verifyFallingAuctionContract(v, options.auctionAddress);
      const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(source.chainId), options.sourceOptions.rpcRetry);
      if (deadline - latest.block.timestamp < 60n || deadline - latest.block.timestamp > 3600n) { await v.finish(); throw new ApiError(400, "invalid_deadline"); }

      const [safeB, latestB] = await Promise.all([
        readBuyState(v.reader, v.source.registry, v.abi, auction, paymentToken, lotId, wallet),
        readBuyState(latest, v.source.registry, v.abi, auction, paymentToken, lotId, wallet),
      ]);
      if (safeB.lot.status === LOT_STATUS.None && latestB.lot.status === LOT_STATUS.None) { await v.finish(); throw new ApiError(404, "lot_not_found"); }
      if (!buyHeadsAgree(safeB, latestB)) { await v.finish(); return json({ status: "waiting", outcome: "waiting", reason: "heads_unsettled" }); }
      const lot = latestB.lot;
      const expectedLotHash = ((await v.reader.read(auction, sharedFallingAuctionV5Abi, "lotHash", [lotId])) as Hex).toLowerCase() as Hex;
      if (reqLotHash !== expectedLotHash || reqLotHash !== lot.lotHash) { await v.finish(); throw new ApiError(409, "lot_mismatch"); }
      const tldRow = withReadOnlyTlds(options, (rows) => rows.find((r) => r.namespaceId.toLowerCase() === lot.namespaceId));
      if (!tldRow || tldRow.retired) { await v.finish(); throw new ApiError(404, "tld_not_found"); }
      if (tldRow.enrollmentEpoch !== epoch) { await v.finish(); throw new ApiError(409, "enrollment_epoch_mismatch"); }
      checkEntranceForbidden(options, tldRow.tld, lot.label);
      try { assertBuyableNow(latest, latestB, auction, { maxPrice, maxRenewalPrice, maxRoyaltyBps, deadline }); } catch (e) { await v.finish(); throw e; }

      const payload: Extract<AuctionIntentPayload, { kind: "buy" }> = {
        kind: "buy", lotId, expectedLotHash, label: lot.label, years: lot.years, recipient: wallet, maxPrice, maxRenewalPrice, maxRoyaltyBps, deadline,
        lotStartPrice: lot.startPrice, lotFloorPrice: lot.floorPrice, lotStartTime: lot.startTime, lotEndTime: lot.endTime,
        lotMaxRenewalPrice: lot.maxRenewalPrice, lotMaxRoyaltyBps: lot.maxRoyaltyBps,
      };
      const { step, call } = nextBuyStep(paymentToken, source.chainId, wallet, auction, latestB.allowance, payload);
      const sim = await simulateAuctionCall(latest, call);
      if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      requireActiveTld(options, tldRow.tld, epoch);

      const intent = createStoredIntent(options, auth.subject, source.chainId, v.source.registry, auction, paymentToken, tldRow.tld, lot.namespaceId, epoch, wallet, payload, v.reader.block, latest.block);
      return json({
        status: "ready", outcome: "waiting", intentId: intent.intentId, step, lotId, expectedLotHash, label: lot.label, years: lot.years,
        paymentTokenDecimals, currentPrice: latestB.currentPrice, allowance: latestB.allowance, balance: latestB.balance, published: false, call, checkedBlock: v.reader.block, latestBlock: latest.block,
      });
    }

    // POST /api/pirate-names/auctions/resume or /api/pirate-names/operator/tlds/:tld/auctions/resume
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
    const { paymentTokenDecimals } = await verifyFallingAuctionContract(v, options.auctionAddress);
    const allCandidates = [...finalCandidateForIntent(intent), ...approvalCandidatesForIntent(intent)];
    const claimed = intent.progress.claimedFinalTxHash;
    const priorClaims = options.store.listClaims(intent.intentId);
    const priorClaimSet = new Set(priorClaims);
    const pending = [...intent.progress.pendingTxHashes];
    const incoming = txHash ? (txHash.toLowerCase() as Hex) : null;
    const uniqueHashes = [...new Set([...(claimed ? [claimed] : []), ...priorClaims, ...pending, ...(incoming ? [incoming] : [])])];

    const results = new Map<Hex, Awaited<ReturnType<typeof verifyCanonicalAuctionTx>>>();
    for (const hash of uniqueHashes) results.set(hash, await verifyCanonicalAuctionTx(v.reader, { hash, intent, candidates: allCandidates }));
    await v.finish();

    const claimedRes = claimed ? results.get(claimed) : undefined, incomingRes = incoming ? results.get(incoming) : undefined;
    if (incomingRes?.status === "mismatch") throw new ApiError(409, "transaction_mismatch");
    const waitingHashes = uniqueHashes.filter((h) => h !== claimed && !priorClaimSet.has(h) && results.get(h)?.status === "waiting");
    if (incoming && !pending.includes(incoming) && incoming !== claimed && !priorClaimSet.has(incoming) && incomingRes?.status === "waiting" && pending.length >= MAX_PENDING_TX_HASHES) {
      throw new ApiError(409, "pending_tx_limit_reached");
    }

    if (claimed && claimedRes?.status === "confirmed" && claimedRes.executedTerms) {
      if (stringify(waitingHashes) !== stringify(pending)) { const saved = options.store.advance(intent, { pendingTxHashes: waitingHashes, claimedFinalTxHash: claimed }); if (!saved.ok) throw new ApiError(409, saved.reason); }
      return json({ status: "settled", outcome: "done", intentId: intent.intentId, kind: intent.payload.kind, paymentTokenDecimals, executedTerms: claimedRes.executedTerms, actualBuyer: claimedRes.actualBuyer, published: false, confirmedSteps: [claimedRes.confirmed] });
    }

    const confirmedFinals = uniqueHashes.map((hash) => ({ hash, res: results.get(hash)! }))
      .filter((x): x is { hash: Hex; res: Extract<Awaited<ReturnType<typeof verifyCanonicalAuctionTx>>, { status: "confirmed" }> & { executedTerms: ExecutedAuctionTerms } } => x.res.status === "confirmed" && Boolean(x.res.executedTerms));
    if (confirmedFinals.length > 0) {
      let claimedConflict = false;
      for (const { hash, res } of confirmedFinals) {
        const adv = options.store.advance(intent, { pendingTxHashes: waitingHashes.filter((h) => h !== hash), claimedFinalTxHash: hash }, { chainId: intent.scope.chainId, txHash: hash, kind: res.confirmed.step });
        if (adv.ok) return json({ status: "settled", outcome: "done", intentId: intent.intentId, kind: intent.payload.kind, paymentTokenDecimals, executedTerms: res.executedTerms, actualBuyer: res.actualBuyer, published: false, confirmedSteps: [res.confirmed] });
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
    const revertedFinal = uniqueHashes.some((h) => { const r = results.get(h); return r?.status === "reverted" && (r.step === "buy" || r.step === "createLot" || r.step === "cancelLot"); });

    if (intent.payload.kind !== "buy") {
      return revertedFinal
        ? staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "transaction_reverted", confirmedSteps: [] })
        : json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "transaction_hash_required", pendingTxHashes: [], confirmedSteps: [] });
    }

    const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(source.chainId), options.sourceOptions.rpcRetry);
    const [safeB, latestB] = await Promise.all([
      readBuyState(v.reader, v.source.registry, v.abi, intent.scope.auction, intent.scope.paymentToken, intent.payload.lotId, intent.scope.signerWallet),
      readBuyState(latest, v.source.registry, v.abi, intent.scope.auction, intent.scope.paymentToken, intent.payload.lotId, intent.scope.signerWallet),
    ]);
    if (!buyHeadsAgree(safeB, latestB)) { await v.finish(); return json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "heads_unsettled", confirmedSteps: [] }); }
    if (safeB.lot.status === LOT_STATUS.None) {
      await v.finish();
      return v.reader.block.timestamp <= intent.payload.deadline && v.reader.block.timestamp <= intent.payload.lotEndTime
        ? json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "lot_not_confirmed", confirmedSteps: [] })
        : staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: v.reader.block.timestamp > intent.payload.lotEndTime ? "auction_ended" : "deadline_passed", paidNothing: true, confirmedSteps: [] });
    }
    if (safeB.lot.lotHash !== intent.payload.expectedLotHash) { await v.finish(); return staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason: "lot_mismatch", paidNothing: true, confirmedSteps: [] }); }
    if (safeB.lot.status === LOT_STATUS.Settled) {
      const winner = await findLotSettledBuyerAtSafe(v.reader, intent.scope.auction, BigInt(v.source.deployment.blockNumber), intent.payload.lotId);
      await v.finish();
      return winner && winner !== intent.scope.signerWallet
        ? staleStoreResponse(claimed) ?? json({ status: "late", outcome: "late", intentId: intent.intentId, reason: "lot_already_sold", actualBuyer: winner, paidNothing: true, confirmedSteps: [] })
        : json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "transaction_hash_required", confirmedSteps: [] });
    }
    if (safeB.lot.status === LOT_STATUS.Cancelled || (safeB.lot.status === LOT_STATUS.Active && (v.reader.block.timestamp > safeB.lot.endTime || v.reader.block.timestamp > intent.payload.deadline))) {
      await v.finish();
      const reason = safeB.lot.status === LOT_STATUS.Cancelled ? "lot_cancelled" : v.reader.block.timestamp > safeB.lot.endTime ? "auction_ended" : "deadline_passed";
      return staleStoreResponse(claimed) ?? json({ status: "failed", outcome: "failed", intentId: intent.intentId, reason, paidNothing: true, confirmedSteps: [] });
    }
    if (revertedFinal) { await v.finish(); return json({ status: "waiting", outcome: "waiting", intentId: intent.intentId, reason: "deadline_not_elapsed", confirmedSteps: [] }); }
    if (wallet !== intent.scope.signerWallet) { await v.finish(); throw new ApiError(403, "wallet_mismatch"); }
    requireActiveTld(options, intent.scope.tld, intent.scope.enrollmentEpoch);
    checkEntranceForbidden(options, intent.scope.tld, intent.payload.label);
    try { assertBuyableNow(latest, latestB, intent.scope.auction, intent.payload); } catch (e) { await v.finish(); throw e; }
    const { step, call } = nextBuyStep(intent.scope.paymentToken, source.chainId, intent.scope.signerWallet, intent.scope.auction, latestB.allowance, intent.payload);
    const sim = await simulateAuctionCall(latest, call);
    if (!sim.ok) { await v.finish(); throw new ApiError(409, sim.code, sim.detail); }
    await Promise.all([latest.verifyCanonical(), v.finish()]);
    requireActiveTld(options, intent.scope.tld, intent.scope.enrollmentEpoch);
    return json({ status: "ready", outcome: "waiting", intentId: intent.intentId, step, call, paymentTokenDecimals, allowance: latestB.allowance, balance: latestB.balance, currentPrice: latestB.currentPrice, published: false, confirmedSteps: [], checkedBlock: v.reader.block, latestBlock: latest.block });
  } catch (error) {
    if (error instanceof ApiError) return json({ error: error.code, ...(error.detail ? { detail: error.detail } : {}) }, error.status);
    return json({ error: error instanceof V4RegistryError ? error.code : "service_unavailable" }, 503);
  }
}
