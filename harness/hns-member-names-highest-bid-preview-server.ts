// Local clickable preview server for V5 highest-bid $USDm auctions (SharedNameHighestBidAuctionV5).
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createWalletClient, decodeEventLog, defineChain, getAddress, http, keccak256, numberToHex, parseAbi, stringToHex, toEventSelector, zeroAddress, type Abi, type Address, type Hex } from "viem";
import type { CheckLabelResponse, HighestBidLotView, HighestBidPreviewSession, HighestBidPreviewState, PreviewRoleId } from "../apps/web/src/shell/names/highest-bid-preview-adapter.ts";
import { ERC20_MIN_ABI, sharedHighestBidAuctionV5Abi, sharedHighestBidAuctionV5InitCode } from "../packages/community-names/highest-bid-auction-evidence.ts";
import { sqliteHighestBidAuctionStore } from "../packages/community-names/highest-bid-auction-store.ts";
import { formatShownName, parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { buildSafeLengthTiers, NOT_FOR_SALE, type SpecialNameRule } from "../packages/community-names/tld-admission.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { NameStatusV5, sharedNamespaceIdFor, visibleLengthV5 } from "../packages/community-names/v4-codec.ts";
import { verifySharedSourceV4 } from "../packages/community-names/v4-source.ts";
import { highestBidAuctionApi } from "../services/pirate-highest-bid-auction-api.ts";
import { signEd25519ClaimAuthToken, startPirateNameClaimServer, type RunningClaimServer } from "../services/pirate-name-claim-server.ts";
import { RECOMMENDED_LOCAL_CLAIM_GAS_LIMIT } from "../services/pirate-name-claim-service.ts";
import { startLocalV4Stack } from "./hns-v4-local-stack.ts";

export const DEFAULT_HIGHEST_BID_PREVIEW_PORT = 4183;
const FORBIDDEN_PORTS = new Set([4177, 4178, 4179, 4180, 4181, 4182]);
const MOCK_TOKEN_ABI = parseAbi(["function mint(address to, uint256 amount)", "function setFailTransferTo(address to, bool fail)", "function approve(address spender, uint256 amount) returns (bool)"]);
const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url)), WEB_DIR = join(ROOT_DIR, "apps", "web"), DIST_DIR = join(WEB_DIR, "dist", "highest-bid-preview");
const REFUSABLE_USDM = JSON.parse(readFileSync(join(ROOT_DIR, "fixtures", "hns-v5-mock-refusable-usdm.json"), "utf8")) as { abi: Abi; deployedBytecode: Hex };
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const EV_SELS = ["LotSettled", "LotCancelled", "LotRefunded", "RefundPaid", "RefundCredited"].map((n) => toEventSelector(sharedHighestBidAuctionV5Abi.find((i) => i.type === "event" && i.name === n) as never));
type RoleAcct = { id: PreviewRoleId; role: "member" | "operator"; subjectId: string; authorId: Hex; wallet: Address };
const makeProof = (authHash: Hex, evidenceHash: Hex, nowSec: () => Promise<bigint>): V4ScopeProofPort => ({
  async verifyNamespace() { return { namespaceAuthorizationHash: authHash, validUntil: (await nowSec()) + 3600n, finish: async () => {} }; },
  async verifyScope() { return { evidenceHash, validUntil: (await nowSec()) + 3600n, finish: async () => {} }; },
});
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  for await (const c of req) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); if (chunks.reduce((n, b) => n + b.length, 0) > 32_768) throw new Error("payload_too_large"); }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}
const jsonOf = async <T,>(req: IncomingMessage) => JSON.parse(((await readBody(req)) ?? Buffer.from("{}")).toString("utf8")) as T;
const sendJson = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); res.end(Buffer.from(JSON.stringify(body), "utf8")); };

export interface StartHighestBidPreviewOptions { port?: number; host?: string; autoBuild?: boolean }
export interface RunningHighestBidPreviewServer {
  readonly url: string; readonly port: number; readonly stateDir: string; readonly auctionAddress: Address;
  readonly testHooks: { readonly settle: () => Promise<void>; readonly readUsdmBalance: (role: PreviewRoleId) => Promise<bigint>; readonly advanceTime: (seconds: number) => Promise<number>; readonly failNextTransferTo: (role: PreviewRoleId) => Promise<void> };
  readonly stop: () => Promise<void>;
}

export async function startHighestBidPreviewServer(options: StartHighestBidPreviewOptions = {}): Promise<RunningHighestBidPreviewServer> {
  const host = options.host ?? "127.0.0.1", requestedPort = options.port ?? DEFAULT_HIGHEST_BID_PREVIEW_PORT;
  if (host !== "127.0.0.1") throw new Error("invalid_config: highest-bid preview binds strictly to 127.0.0.1");
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) throw new Error(`invalid_config: invalid port ${String(requestedPort)}`);
  if (FORBIDDEN_PORTS.has(requestedPort)) throw new Error(`invalid_config: port ${requestedPort} is reserved; use ${DEFAULT_HIGHEST_BID_PREVIEW_PORT}`);
  if ((options.autoBuild ?? true) && !existsSync(join(DIST_DIR, "highest-bid-preview.html")) && existsSync(join(WEB_DIR, "node_modules", ".bin", "vite"))) {
    execFileSync(join(WEB_DIR, "node_modules", ".bin", "vite"), ["build", "--config", "vite.highest-bid-preview.config.ts"], { cwd: WEB_DIR, stdio: "inherit" });
  }

  const stack = await startLocalV4Stack({ initialTimestamp: Math.floor(Date.now() / 1000) - 48 * 3600 });
  const instanceId = randomUUID(), stateDir = mkdtempSync(join(tmpdir(), "pirate-highest-bid-preview-"));
  let claimServer: RunningClaimServer | null = null, httpServer: Server | null = null;
    const cleanup = async () => {
    try { if (httpServer) { httpServer.closeIdleConnections(); httpServer.closeAllConnections(); await new Promise<void>((r) => httpServer!.close(() => r())); } } catch {}
    try { if (claimServer) await claimServer.close(); } catch {} try { await stack.dispose(); } catch {} try { rmSync(stateDir, { recursive: true, force: true }); } catch {}
  };

  try {
    await stack.testClient.setCode({ address: stack.paymentToken, bytecode: REFUSABLE_USDM.deployedBytecode });
    const communityId = keccak256(stringToHex("pirate-hb-auction-preview-community"));
    const reserved: SpecialNameRule[] = [{ label: "club", kind: "reserved" }, { label: "admin", kind: "reserved" }, { label: "support", kind: "reserved" }];
    const reservedSet = new Set(reserved.map((r) => r.label));
    const harbor = await stack.admitTld({ tld: "harbor", authTag: "hb-harbor-a", scopeTag: "hb-harbor-s", communityId, reservedLabels: [...reservedSet], salesEnabled: true, royaltyBps: 500, authorityLifetimeSeconds: 30n * 86_400n });
    const lights = await stack.admitTld({ tld: "lights", authTag: "hb-lights-a", scopeTag: "hb-lights-s", communityId, reservedLabels: [...reservedSet], salesEnabled: true, royaltyBps: 500, authorityLifetimeSeconds: 30n * 86_400n });
    const tiers = (longRenew: bigint) => buildSafeLengthTiers({ minFreeLabelLength: 8, defaultAnnualRenewalPrice: longRenew, lengthTiers: [{ primaryPrice: 500_000_000n, annualRenewalPrice: 50_000_000n }, { primaryPrice: 100_000_000n, annualRenewalPrice: 20_000_000n }, { primaryPrice: 50_000_000n, annualRenewalPrice: 10_000_000n }, { primaryPrice: 25_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: 25_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: 5_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: 5_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: longRenew }] });
    await stack.writeReg(0, "setLengthPrices", [harbor.namespaceId, tiers(0n)]);
    await stack.writeReg(0, "setLengthPrices", [lights.namespaceId, tiers(1_000_000n)]);
    await stack.writeReg(0, "gift", [harbor.namespaceId, "beacon", stack.accounts.holderC.address]);

    const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [stack.rpcUrl] } } });
    const walletFor = (acct: typeof stack.accounts.admin) => createWalletClient({ chain, account: acct, transport: http(stack.rpcUrl) });
    const adminW = walletFor(stack.accounts.admin), m1W = walletFor(stack.accounts.memberA), m2W = walletFor(stack.accounts.memberB);
    const depHash = await adminW.deployContract({ abi: sharedHighestBidAuctionV5Abi, bytecode: sharedHighestBidAuctionV5InitCode, args: [stack.registry] });
    const auctionAddress = getAddress((await stack.publicClient.waitForTransactionReceipt({ hash: depHash })).contractAddress!);
    await stack.writeReg(0, "setSeller", [harbor.namespaceId, auctionAddress, true]);
    await stack.writeReg(0, "setSeller", [lights.namespaceId, auctionAddress, true]);
    for (const addr of [stack.accounts.memberA.address, stack.accounts.memberB.address]) await stack.publicClient.waitForTransactionReceipt({ hash: await adminW.writeContract({ address: stack.paymentToken, abi: MOCK_TOKEN_ABI, functionName: "mint", args: [addr, 210_000_000n] }) });

    const seedLot = async (ns: Hex, label: string, start: bigint, startTime: bigint, dur: bigint, renewal: bigint) => {
      await stack.writeReg(0, "setReservations", [ns, [label], [auctionAddress]]);
      await stack.writeReg(0, "setPremiumPrices", [ns, [{ label, primaryPrice: NOT_FOR_SALE, annualRenewalPrice: renewal }]]);
      await stack.publicClient.waitForTransactionReceipt({ hash: await adminW.writeContract({ address: auctionAddress, abi: sharedHighestBidAuctionV5Abi, functionName: "createLot", args: [ns, label, 1, start, startTime, startTime + dur, renewal, 500] }) });
      return (await stack.publicClient.readContract({ address: auctionAddress, abi: sharedHighestBidAuctionV5Abi, functionName: "nextLotId" })) as bigint;
    };
    const seedBid = async (w: typeof m1W, lotId: bigint, amount: bigint, renewal: bigint) => {
      const lot = (await stack.publicClient.readContract({ address: auctionAddress, abi: sharedHighestBidAuctionV5Abi, functionName: "getLot", args: [lotId] })) as { lotHash: Hex };
      await stack.publicClient.waitForTransactionReceipt({ hash: await w.writeContract({ address: stack.paymentToken, abi: MOCK_TOKEN_ABI, functionName: "approve", args: [auctionAddress, amount] }) });
      await stack.publicClient.waitForTransactionReceipt({ hash: await w.writeContract({ address: auctionAddress, abi: sharedHighestBidAuctionV5Abi, functionName: "bid", args: [lotId, lot.lotHash, w.account.address, amount, renewal, 500, (await stack.currentNow()) + 600n] }) });
    };

    const tPast = await stack.currentNow();
    await seedLot(lights.namespaceId, "dawn", 20_000_000n, tPast, 24n * 3600n, 5_000_000n);
    const reefId = await seedLot(harbor.namespaceId, "reef", 20_000_000n, tPast, 24n * 3600n, 5_000_000n), mistId = await seedLot(lights.namespaceId, "mist", 20_000_000n, tPast, 24n * 3600n, 5_000_000n);
    await seedBid(m1W, reefId, 20_000_000n, 5_000_000n); await seedBid(m1W, mistId, 20_000_000n, 5_000_000n);
    await stack.testClient.increaseTime({ seconds: 46 * 3600 }); await stack.testClient.mine({ blocks: 1 });
    const tNow = await stack.currentNow();
    await seedLot(harbor.namespaceId, "cove", 20_000_000n, tNow, 2n * 86_400n, 5_000_000n);
    const tideId = await seedLot(harbor.namespaceId, "tide", 20_000_000n, tNow, 8n * 3600n, 5_000_000n);
    await seedBid(m1W, tideId, 20_000_000n, 5_000_000n);
    await stack.publicClient.waitForTransactionReceipt({ hash: await adminW.writeContract({ address: stack.paymentToken, abi: MOCK_TOKEN_ABI, functionName: "setFailTransferTo", args: [stack.accounts.memberA.address, true] }) });
    await seedBid(m2W, tideId, 25_000_000n, 5_000_000n);
    await stack.publicClient.waitForTransactionReceipt({ hash: await adminW.writeContract({ address: stack.paymentToken, abi: MOCK_TOKEN_ABI, functionName: "setFailTransferTo", args: [stack.accounts.memberA.address, false] }) });
    await seedLot(lights.namespaceId, "star", 250_000_000n, tNow, 3n * 86_400n, 10_000_000n); await stack.settle();

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString(), privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const gas = { gasLimit: RECOMMENDED_LOCAL_CLAIM_GAS_LIMIT, maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, budgetBucket: keccak256(stringToHex("hb-auc-gas")), budgetLimitWei: 5_000_000_000_000_000_000n };
    const claimsDbPath = join(stateDir, "claims.sqlite"), auctionStore = sqliteHighestBidAuctionStore(join(stateDir, "highest-bid-auctions.sqlite"));
    claimServer = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1", port: 0, tld: "harbor", sqlitePath: claimsDbPath, rpcUrl: stack.rpcUrl, source: stack.source, expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 300, authorization: harbor.scopeAuth, timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 }, gas,
        tlds: [{ tld: "harbor", authorization: harbor.scopeAuth, claimsEnabled: true, gas, specialNameRules: reserved }, { tld: "lights", authorization: lights.scopeAuth, claimsEnabled: true, gas, specialNameRules: reserved }],
        auth: { audience: "pirate-hb-preview", maxTokenLifetimeSeconds: 300, clockSkewSeconds: 30, issuers: [{ issuer: "preview-community", communityId, publicKeyPem: pubPem, keyId: "k1" }] },
        suggestMaxAttempts: 8, indexerIntervalSeconds: 0,
      },
      proofsByTld: new Map([["harbor", makeProof(harbor.authHash, harbor.scopeAuth.evidenceHash, stack.currentNow)], ["lights", makeProof(lights.authHash, lights.scopeAuth.evidenceHash, stack.currentNow)]]),
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never), submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx as never)) as `0x02${string}`,
      sourceOptions: stack.sourceOptions, afterBroadcast: async () => { await stack.settle(); }, indexerIntervalSeconds: 0, startIndexerOnLaunch: false, indexFreshnessMaxAgeMs: 86_400_000,
    });
    await claimServer.syncHoldingsIndex();

    const roles: Record<PreviewRoleId, RoleAcct> = {
      member: { id: "member", role: "member", subjectId: "preview-member", authorId: keccak256(stringToHex("preview-member")), wallet: stack.accounts.memberA.address },
      "second-member": { id: "second-member", role: "member", subjectId: "preview-second-member", authorId: keccak256(stringToHex("preview-second-member")), wallet: stack.accounts.memberB.address },
      moderator: { id: "moderator", role: "operator", subjectId: "preview-moderator", authorId: keccak256(stringToHex("preview-moderator")), wallet: stack.accounts.admin.address },
    };
    const wallets: Record<PreviewRoleId, ReturnType<typeof walletFor>> = { member: m1W, "second-member": m2W, moderator: adminW };
    const lastTxByIntent = new Map<string, Hex>();
    let activeRoleId: PreviewRoleId = "member";
    const resolveRole = (req: IncomingMessage, url: URL): RoleAcct => roles[((typeof req.headers["x-preview-role"] === "string" ? req.headers["x-preview-role"] : url.searchParams.get("role")) ?? activeRoleId) as PreviewRoleId] ?? roles[activeRoleId];
    const bearerFor = async (a: RoleAcct) => { const now = Math.floor(Date.now() / 1000); return `Bearer ${await signEd25519ClaimAuthToken(privPem, { iss: "preview-community", aud: "pirate-hb-preview", communityId, subjectId: a.subjectId, authorId: a.authorId, recipient: a.wallet, wallets: [a.wallet], iat: now, exp: now + 120 }, "k1")}`; };
    const advanceTime = async (seconds: number) => { await stack.testClient.increaseTime({ seconds }); await stack.testClient.mine({ blocks: 1 }); await stack.settle(); await claimServer!.syncHoldingsIndex(); return Number(await stack.currentNow()); };
    const callHbApi = async (req: Request, acct: RoleAcct, origin: string) => highestBidAuctionApi(req, { claimsDbPath, communityId, auctionAddress, allowedOrigin: origin, sourceOptions: await stack.sourceOptions(), store: auctionStore, authenticate: async () => ({ subject: acct.subjectId, role: acct.role, wallet: acct.wallet, csrfVerified: true }), entranceLabel: () => "club" });

    const readState = async (acct: RoleAcct, origin: string): Promise<HighestBidPreviewState> => {
      const apiRes = await callHbApi(new Request(`${origin}/api/pirate-names/highest-bid-auctions`), acct, origin);
      if (!apiRes || !apiRes.ok) throw new Error("highest_bid_list_failed");
      const list = (await apiRes.json()) as { checkedBlock: { timestamp: string }; paymentTokenDecimals: number; minBidIncrement: string; pendingRefund: string; lots: Array<Record<string, unknown>> };
      const v = await verifySharedSourceV4(await stack.sourceOptions());
      try {
        const fromBlock = BigInt(v.source.deployment.blockNumber);
        const [balance, logs] = await Promise.all([
          v.reader.read(stack.paymentToken, ERC20_MIN_ABI, "balanceOf", [acct.wallet]) as Promise<bigint>,
          v.reader.client.request({ method: "eth_getLogs", params: [{ address: auctionAddress, topics: [EV_SELS], fromBlock: numberToHex(fromBlock), toBlock: numberToHex(v.reader.block.number) }] } as never) as Promise<Array<{ removed?: boolean; topics: Hex[]; data: Hex; blockNumber: Hex }>>,
        ]);
        const paidByLot = new Map<string, string>(), creditedLots = new Set<string>(), completedBlk = new Map<string, bigint>(), blkTs = new Map<bigint, number>();
        for (const log of logs) {
          if (log.removed) continue;
          const d = decodeEventLog({ abi: sharedHighestBidAuctionV5Abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true }), a = d.args as unknown as { lotId: bigint; bidder?: Address; amount?: bigint };
          const id = BigInt(a.lotId).toString();
          if (d.eventName === "LotSettled" || d.eventName === "LotCancelled" || d.eventName === "LotRefunded") completedBlk.set(id, BigInt(log.blockNumber));
          else if (d.eventName === "RefundPaid" && a.bidder && getAddress(a.bidder).toLowerCase() === acct.wallet.toLowerCase()) paidByLot.set(id, BigInt(a.amount ?? 0n).toString());
          else if (d.eventName === "RefundCredited" && a.bidder && getAddress(a.bidder).toLowerCase() === acct.wallet.toLowerCase()) creditedLots.add(id);
        }
        await Promise.all([...new Set(completedBlk.values())].map(async (b) => { blkTs.set(b, Number((await v.reader.client.getBlock({ blockNumber: b })).timestamp)); }));
        const hasPending = BigInt(list.pendingRefund) > 0n;
        const lots: HighestBidLotView[] = await Promise.all(list.lots.map(async (l) => {
          const p = (await v.reader.read(v.source.registry, v.abi, "priceOf", [l.namespaceId as Hex, String(l.label)])) as [bigint, bigint];
          const lotId = String(l.lotId), hb = String(l.highestBidder), cb = completedBlk.get(lotId), paidAmt = paidByLot.get(lotId);
          return { lotId, lotHash: String(l.lotHash), tld: String(l.tld), label: String(l.label), name: formatShownName(String(l.label), String(l.tld)), status: l.status as HighestBidLotView["status"], startPrice: String(l.startPrice), minBidIncrement: String(l.minBidIncrement), minNextBid: String(l.minNextBid), highestBid: String(l.highestBid), highestBidder: hb, highestRecipient: String(l.highestRecipient), bidCount: Number(l.bidCount), startTime: Number(l.startTime), originalEndTime: Number(l.originalEndTime), endTime: Number(l.endTime), hardEndTime: Number(l.hardEndTime), settleDeadline: Number(l.settleDeadline), ...(cb !== undefined && blkTs.has(cb) ? { completedAtSec: blkTs.get(cb) } : {}), years: Number(l.years), maxRenewalPrice: String(l.maxRenewalPrice), maxRoyaltyBps: Number(l.maxRoyaltyBps), annualRenewalPrice: BigInt(p[1]).toString(), ...(l.settledPrice ? { settledPrice: String(l.settledPrice) } : {}), enrollmentEpoch: 1, ...(paidAmt ? { outbidPaidAmount: paidAmt } : {}), hasCreditedRefundForUser: hasPending && creditedLots.has(lotId) };
        }));
        return { chainNowSec: Number(list.checkedBlock.timestamp), role: acct.id, wallet: acct.wallet, balanceAtomic: balance.toString(), paymentTokenDecimals: list.paymentTokenDecimals, minBidIncrement: list.minBidIncrement, pendingRefund: list.pendingRefund, tlds: [{ tld: "harbor", enrollmentEpoch: 1, royaltyBps: 500 }, { tld: "lights", enrollmentEpoch: 1, royaltyBps: 500 }], lots };
      } finally { await v.finish(); }
    };

    const checkLabel = async (tldRaw: string, labelRaw: string): Promise<CheckLabelResponse> => {
      const tld = parseTldLabel(tldRaw) ?? "harbor", parsed = parseNameLabel(labelRaw.trim());
      if (!parsed || visibleLengthV5(parsed.ascii) === 0) return { tld, label: labelRaw, normalizedLabel: "", problem: labelRaw.trim() ? "Use letters, numbers, hyphens and emoji." : null };
      if (reservedSet.has(parsed.ascii)) return { tld, label: labelRaw, normalizedLabel: parsed.ascii, problem: "Reserved" };
      const ns = sharedNamespaceIdFor(tld), v = await verifySharedSourceV4(await stack.sourceOptions());
      try {
        const [tok, resFor, activeLot] = await Promise.all([v.reader.read(v.source.registry, v.abi, "currentToken", [ns, parsed.ascii]) as Promise<[bigint, bigint, number]>, v.reader.read(v.source.registry, v.abi, "reservedFor", [ns, parsed.ascii]) as Promise<Address>, v.reader.read(auctionAddress, sharedHighestBidAuctionV5Abi, "activeLotId", [ns, keccak256(stringToHex(parsed.ascii))]) as Promise<bigint>]);
        const st = Number(tok[2]);
        return { tld, label: labelRaw, normalizedLabel: parsed.ascii, problem: (st !== NameStatusV5.Unknown && st !== NameStatusV5.Released) ? "Taken" : BigInt(activeLot) !== 0n ? "In another auction" : (getAddress(resFor) !== zeroAddress && getAddress(resFor) !== auctionAddress) ? "Reserved" : null };
      } finally { await v.finish(); }
    };

    httpServer = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${requestedPort}`}`), { pathname } = url, acct = resolveRole(req, url);
        if (pathname === "/api/preview/session" && req.method === "GET") return sendJson(res, 200, { instanceId, activeRoleId, communityName: "Harbor Collective", marketHref: "https://opensea.io", tlds: ["harbor", "lights"] } satisfies HighestBidPreviewSession);
        if (pathname === "/api/preview/role" && req.method === "POST") { const { roleId } = await jsonOf<{ roleId?: string }>(req); if (!roleId || !(roleId in roles)) return sendJson(res, 400, { error: "invalid_role" }); activeRoleId = roleId as PreviewRoleId; return sendJson(res, 200, { activeRoleId }); }
        if (pathname === "/api/preview/state" && req.method === "GET") return sendJson(res, 200, await readState(acct, url.origin));
        if (pathname === "/api/preview/check-label" && req.method === "GET") return sendJson(res, 200, await checkLabel(url.searchParams.get("tld") ?? "harbor", url.searchParams.get("label") ?? ""));
        if (pathname === "/api/preview/advance-time" && req.method === "POST") {
          const p = await jsonOf<{ mode?: string; seconds?: number; lotId?: string }>(req);
          if (p.mode === "near-end") {
            const st = await readState(acct, url.origin);
            const target = p.lotId ? st.lots.find((l) => l.lotId === p.lotId && l.status === "active") : [...st.lots].filter((l) => l.status === "active" && l.endTime > st.chainNowSec + 300).sort((a, b) => a.endTime - b.endTime)[0];
            return sendJson(res, 200, { chainNowSec: await advanceTime(target ? Math.max(1, target.endTime - st.chainNowSec - 300) : 60) });
          }
          const secs = p.seconds ?? 12 * 3600;
          return (!Number.isSafeInteger(secs) || secs < 1 || secs > 30 * 86_400) ? sendJson(res, 400, { error: "invalid_seconds" }) : sendJson(res, 200, { chainNowSec: await advanceTime(secs) });
        }
        if (pathname === "/api/preview/prepare-auction-label" && req.method === "POST") {
          if (acct.role !== "operator") return sendJson(res, 403, { error: "forbidden" });
          const { tld = "harbor", label = "" } = await jsonOf<{ tld?: string; label?: string }>(req), chk = await checkLabel(tld, label);
          if (chk.problem || !chk.normalizedLabel) return sendJson(res, 409, { error: "label_unavailable", problem: chk.problem ?? "Use letters, numbers, hyphens and emoji." });
          const ns = sharedNamespaceIdFor(chk.tld), v = await verifySharedSourceV4(await stack.sourceOptions());
          let annual = 5_000_000n;
          try { annual = ((await v.reader.read(v.source.registry, v.abi, "priceOf", [ns, chk.normalizedLabel])) as [bigint, bigint])[1]; } finally { await v.finish(); }
          await stack.writeReg(0, "setReservations", [ns, [chk.normalizedLabel], [auctionAddress]]);
          await stack.writeReg(0, "setPremiumPrices", [ns, [{ label: chk.normalizedLabel, primaryPrice: NOT_FOR_SALE, annualRenewalPrice: annual }]]);
          await stack.settle();
          return sendJson(res, 200, { ok: true, tld: chk.tld, label: chk.normalizedLabel, annualRenewalPrice: annual.toString(), royaltyBps: 500, enrollmentEpoch: 1 });
        }
        if (pathname === "/api/preview/sign" && req.method === "POST") {
          const p = await jsonOf<{ to?: string; data?: Hex; value?: string; settle?: boolean; intentId?: string }>(req);
          if (typeof p.to !== "string" || typeof p.data !== "string" || !p.data.startsWith("0x")) return sendJson(res, 400, { error: "invalid_request", notSent: true });
          const target = getAddress(p.to);
          if (target !== getAddress(stack.registry) && target !== auctionAddress && target !== getAddress(stack.paymentToken)) return sendJson(res, 403, { error: "forbidden_target", notSent: true });
          const txHash = await wallets[acct.id].sendTransaction({ to: target, data: p.data, value: p.value ? BigInt(p.value) : 0n });
          if (typeof p.intentId === "string" && /^0x[0-9a-fA-F]{64}$/.test(p.intentId)) lastTxByIntent.set(p.intentId.toLowerCase(), txHash);
          if (p.settle !== false) { await stack.publicClient.waitForTransactionReceipt({ hash: txHash }); await stack.settle(); }
          return sendJson(res, 200, { transactionHash: txHash });
        }
        let bodyBuf = await readBody(req);
        if (pathname === "/api/pirate-names/highest-bid-auctions/resume" && req.method === "POST" && bodyBuf) {
          try { const parsed = JSON.parse(bodyBuf.toString("utf8")) as { intentId?: string; transactionHash?: string | null }; const rem = typeof parsed.intentId === "string" ? lastTxByIntent.get(parsed.intentId.toLowerCase()) : undefined; if (!parsed.transactionHash && rem) bodyBuf = Buffer.from(JSON.stringify({ ...parsed, transactionHash: rem }), "utf8"); } catch {}
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
        if (!headers.has("origin")) headers.set("origin", url.origin);
        if (!headers.has("sec-fetch-site")) headers.set("sec-fetch-site", "same-origin");
        const aucRes = await callHbApi(new Request(url.toString(), { method: req.method ?? "GET", headers, ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}) }), acct, url.origin);
        if (aucRes) {
          const bytes = Buffer.from(await aucRes.arrayBuffer());
          if (aucRes.ok && pathname === "/api/pirate-names/highest-bid-auctions/resume") { try { if ((JSON.parse(bytes.toString("utf8")) as { status?: string }).status === "settled") await claimServer!.syncHoldingsIndex(); } catch {} }
          res.writeHead(aucRes.status, { "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": aucRes.headers.get("content-type") ?? "application/json" });
          return res.end(bytes);
        }
        if (pathname.startsWith("/api/pirate-names/") || pathname === "/healthz") {
          if (pathname === "/api/pirate-names/holdings" && req.method === "GET") await claimServer!.syncHoldingsIndex();
          const upH = new Headers({ authorization: await bearerFor(acct) });
          if (typeof req.headers["content-type"] === "string") upH.set("content-type", req.headers["content-type"]);
          const up = await fetch(`${claimServer!.url}${pathname}${url.search}`, { method: req.method ?? "GET", headers: upH, ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}) });
          const bytes = Buffer.from(await up.arrayBuffer());
          if (up.ok && pathname === "/api/pirate-names/primary" && req.method === "PUT") await claimServer!.syncHoldingsIndex();
          res.writeHead(up.status, { "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": up.headers.get("content-type") ?? "application/json" });
          return res.end(bytes);
        }
        const file = pathname === "/" || pathname === "/highest-bid-preview.html" ? join(DIST_DIR, "highest-bid-preview.html") : resolve(DIST_DIR, `.${pathname}`);
        if (!file.startsWith(resolve(DIST_DIR)) || !existsSync(file)) { res.writeHead(404).end("Not found"); return; }
        res.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
        res.end(readFileSync(file));
      } catch (err) { if (!res.headersSent) sendJson(res, 500, { error: "internal_error", message: err instanceof Error ? err.message : "internal_error" }); }
    });

    await new Promise<void>((ok, fail) => { httpServer!.once("error", fail); httpServer!.listen(requestedPort, host, () => { httpServer!.off("error", fail); ok(); }); });
    const addr = httpServer.address(); if (!addr || typeof addr === "string") throw new Error("preview_server_bind_failed");
    let stopPromise: Promise<void> | null = null;
    return {
      url: `http://${addr.address}:${addr.port}`, port: addr.port, stateDir, auctionAddress, stop: () => (stopPromise ??= cleanup()),
      testHooks: { settle: async () => { await stack.settle(); }, readUsdmBalance: (id) => stack.publicClient.readContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "balanceOf", args: [roles[id].wallet] }) as Promise<bigint>, advanceTime, failNextTransferTo: async (id) => { await stack.publicClient.waitForTransactionReceipt({ hash: await adminW.writeContract({ address: stack.paymentToken, abi: MOCK_TOKEN_ABI, functionName: "setFailTransferTo", args: [roles[id].wallet, true] }) }); await stack.settle(); } },
    };
  } catch (err) { await cleanup(); throw err; }
}

if (typeof process.argv[1] === "string" && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({ options: { port: { type: "string" }, "no-auto-build": { type: "boolean", default: false } } });
  startHighestBidPreviewServer({ port: values.port !== undefined ? Number(values.port) : DEFAULT_HIGHEST_BID_PREVIEW_PORT, autoBuild: !values["no-auto-build"] }).then((preview) => {
    process.removeAllListeners("SIGINT"); process.removeAllListeners("SIGTERM");
    let stopping = false;
    const stop = (signal: string) => { if (stopping) return; stopping = true; void preview.stop().then(() => { process.stdout.write(`${JSON.stringify({ event: "highest_bid_preview_stopped", signal })}\n`); process.exitCode = 0; setTimeout(() => process.exit(0), 5_000).unref(); }, () => { process.exitCode = 1; setTimeout(() => process.exit(1), 5_000).unref(); }); };
    process.once("SIGINT", () => stop("SIGINT")); process.once("SIGTERM", () => stop("SIGTERM"));
    process.stdout.write(`${JSON.stringify({ event: "highest_bid_preview_started", url: preview.url, stateDir: preview.stateDir })}\n`);
  }).catch((err: unknown) => { console.error(err instanceof Error ? err.stack : String(err)); process.exitCode = 1; });
}
