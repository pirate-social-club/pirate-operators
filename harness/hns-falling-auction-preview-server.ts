// Local clickable preview server for V5 falling-price $USDm auctions (SharedNameFallingAuctionV5).
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createWalletClient, decodeEventLog, defineChain, getAddress, http, keccak256, numberToHex, parseAbi, stringToHex, toEventSelector, zeroAddress, type Address, type Hex } from "viem";
import { computeLinearPrice, type AuctionLotView, type AuctionPreviewSession, type AuctionPreviewState, type CheckLabelResponse, type PreviewRoleId } from "../packages/community-names/auction-preview-adapter.ts";
import { ERC20_MIN_ABI, listLotsAtSafe, sharedFallingAuctionV5Abi, sharedFallingAuctionV5InitCode, verifyFallingAuctionContract } from "../packages/community-names/falling-auction-evidence.ts";
import { sqliteFallingAuctionStore } from "../packages/community-names/falling-auction-store.ts";
import { formatShownName, parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { buildSafeLengthTiers, NOT_FOR_SALE, type SpecialNameRule } from "../packages/community-names/tld-admission.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { NameStatusV5, sharedNamespaceIdFor, visibleLengthV5 } from "../packages/community-names/v4-codec.ts";
import { verifySharedSourceV4 } from "../packages/community-names/v4-source.ts";
import { fallingAuctionApi } from "../services/pirate-falling-auction-api.ts";
import { signEd25519ClaimAuthToken, startPirateNameClaimServer, type RunningClaimServer } from "../services/pirate-name-claim-server.ts";
import { RECOMMENDED_LOCAL_CLAIM_GAS_LIMIT } from "../services/pirate-name-claim-service.ts";
import { startLocalV4Stack } from "./hns-v4-local-stack.ts";

export const DEFAULT_AUCTION_PREVIEW_PORT = 4182;
const FORBIDDEN_PORTS = new Set([4177, 4178, 4179, 4180, 4181]);
const MINT_ABI = parseAbi(["function mint(address to, uint256 amount)"]);
const WEB_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "apps", "web"), DIST_DIR = join(WEB_DIR, "dist", "auction-preview");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const SETTLED_SEL = toEventSelector(sharedFallingAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotSettled") as never);
const CANCELLED_SEL = toEventSelector(sharedFallingAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotCancelled") as never);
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

export interface StartAuctionPreviewOptions { port?: number; host?: string; autoBuild?: boolean }
export interface RunningAuctionPreviewServer {
  readonly url: string; readonly port: number; readonly stateDir: string; readonly auctionAddress: Address;
  readonly testHooks: { readonly settle: () => Promise<void>; readonly readUsdmBalance: (role: PreviewRoleId) => Promise<bigint>; readonly advanceTime: (seconds: number) => Promise<number> };
  readonly stop: () => Promise<void>;
}

export async function startAuctionPreviewServer(options: StartAuctionPreviewOptions = {}): Promise<RunningAuctionPreviewServer> {
  const host = options.host ?? "127.0.0.1", requestedPort = options.port ?? DEFAULT_AUCTION_PREVIEW_PORT;
  if (host !== "127.0.0.1") throw new Error("invalid_config: auction preview binds strictly to 127.0.0.1");
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) throw new Error(`invalid_config: invalid port ${String(requestedPort)}`);
  if (FORBIDDEN_PORTS.has(requestedPort)) throw new Error(`invalid_config: port ${requestedPort} is reserved; use ${DEFAULT_AUCTION_PREVIEW_PORT}`);
  if ((options.autoBuild ?? true) && !existsSync(join(DIST_DIR, "auction-preview.html")) && existsSync(join(WEB_DIR, "node_modules", ".bin", "vite"))) {
    execFileSync(join(WEB_DIR, "node_modules", ".bin", "vite"), ["build", "--config", "vite.auction-preview.config.ts"], { cwd: WEB_DIR, stdio: "inherit" });
  }

  const stack = await startLocalV4Stack({ initialTimestamp: Math.floor(Date.now() / 1000) - 48 * 3600 });
  const instanceId = randomUUID(), stateDir = mkdtempSync(join(tmpdir(), "pirate-falling-auction-preview-"));
  let claimServer: RunningClaimServer | null = null, httpServer: Server | null = null;
  const cleanup = async () => {
    try { if (httpServer) { httpServer.closeIdleConnections(); httpServer.closeAllConnections(); await new Promise<void>((r) => httpServer!.close(() => r())); } } catch {}
    try { if (claimServer) await claimServer.close(); } catch {}
    try { await stack.dispose(); } catch {}
    try { rmSync(stateDir, { recursive: true, force: true }); } catch {}
  };

  try {
    const communityId = keccak256(stringToHex("pirate-auction-preview-community"));
    const reserved: SpecialNameRule[] = [{ label: "club", kind: "reserved" }, { label: "admin", kind: "reserved" }, { label: "support", kind: "reserved" }];
    const reservedSet = new Set(reserved.map((r) => r.label));
    const harbor = await stack.admitTld({ tld: "harbor", authTag: "auc-harbor-a", scopeTag: "auc-harbor-s", communityId, reservedLabels: [...reservedSet], salesEnabled: true, royaltyBps: 500, authorityLifetimeSeconds: 30n * 86_400n });
    const lights = await stack.admitTld({ tld: "lights", authTag: "auc-lights-a", scopeTag: "auc-lights-s", communityId, reservedLabels: [...reservedSet], salesEnabled: true, royaltyBps: 500, authorityLifetimeSeconds: 30n * 86_400n });
    const tiers = (longRenew: bigint) => buildSafeLengthTiers({ minFreeLabelLength: 8, defaultAnnualRenewalPrice: longRenew, lengthTiers: [{ primaryPrice: 500_000_000n, annualRenewalPrice: 50_000_000n }, { primaryPrice: 100_000_000n, annualRenewalPrice: 20_000_000n }, { primaryPrice: 50_000_000n, annualRenewalPrice: 10_000_000n }, { primaryPrice: 25_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: 25_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: 5_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: 5_000_000n, annualRenewalPrice: 5_000_000n }, { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: longRenew }] });
    await stack.writeReg(0, "setLengthPrices", [harbor.namespaceId, tiers(0n)]);
    await stack.writeReg(0, "setLengthPrices", [lights.namespaceId, tiers(1_000_000n)]);
    await stack.writeReg(0, "gift", [harbor.namespaceId, "beacon", stack.accounts.holderC.address]);

    const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [stack.rpcUrl] } } });
    const walletFor = (acct: typeof stack.accounts.admin) => createWalletClient({ chain, account: acct, transport: http(stack.rpcUrl) });
    const adminWallet = walletFor(stack.accounts.admin);
    const depHash = await adminWallet.deployContract({ abi: sharedFallingAuctionV5Abi, bytecode: sharedFallingAuctionV5InitCode, args: [stack.registry] });
    const auctionAddress = getAddress((await stack.publicClient.waitForTransactionReceipt({ hash: depHash })).contractAddress!);
    await stack.writeReg(0, "setSeller", [harbor.namespaceId, auctionAddress, true]);
    await stack.writeReg(0, "setSeller", [lights.namespaceId, auctionAddress, true]);
    for (const addr of [stack.accounts.memberA.address, stack.accounts.memberB.address]) {
      await stack.publicClient.waitForTransactionReceipt({ hash: await adminWallet.writeContract({ address: stack.paymentToken, abi: MINT_ABI, functionName: "mint", args: [addr, 60_000_000n] }) });
    }
    const seedLot = async (ns: Hex, label: string, start: bigint, floor: bigint, startTime: bigint, dur: bigint, renewal: bigint) => {
      await stack.writeReg(0, "setReservations", [ns, [label], [auctionAddress]]);
      await stack.writeReg(0, "setPremiumPrices", [ns, [{ label, primaryPrice: NOT_FOR_SALE, annualRenewalPrice: renewal }]]);
      await stack.publicClient.waitForTransactionReceipt({ hash: await adminWallet.writeContract({ address: auctionAddress, abi: sharedFallingAuctionV5Abi, functionName: "createLot", args: [ns, label, 1, start, floor, startTime, startTime + dur, renewal, 500] }) });
    };
    const tPast = await stack.currentNow();
    await seedLot(lights.namespaceId, "dawn", 50_000_000n, 20_000_000n, tPast, 24n * 3600n, 5_000_000n);
    await stack.testClient.increaseTime({ seconds: 48 * 3600 }); await stack.testClient.mine({ blocks: 1 });
    const tNow = await stack.currentNow();
    await seedLot(harbor.namespaceId, "cove", 30_000_000n, 10_000_000n, tNow, 2n * 86_400n, 5_000_000n);
    await seedLot(lights.namespaceId, "star", 250_000_000n, 120_000_000n, tNow, 3n * 86_400n, 10_000_000n);
    await seedLot(harbor.namespaceId, "tide", 40_000_000n, 15_000_000n, tNow, 8n * 3600n, 5_000_000n);
    await stack.settle();

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString(), privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const gas = { gasLimit: RECOMMENDED_LOCAL_CLAIM_GAS_LIMIT, maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, budgetBucket: keccak256(stringToHex("auc-gas")), budgetLimitWei: 5_000_000_000_000_000_000n };
    const claimsDbPath = join(stateDir, "claims.sqlite"), auctionStore = sqliteFallingAuctionStore(join(stateDir, "falling-auctions.sqlite"));
    claimServer = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1", port: 0, tld: "harbor", sqlitePath: claimsDbPath, rpcUrl: stack.rpcUrl, source: stack.source, expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 300, authorization: harbor.scopeAuth, timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 }, gas,
        tlds: [{ tld: "harbor", authorization: harbor.scopeAuth, claimsEnabled: true, gas, specialNameRules: reserved }, { tld: "lights", authorization: lights.scopeAuth, claimsEnabled: true, gas, specialNameRules: reserved }],
        auth: { audience: "pirate-auction-preview", maxTokenLifetimeSeconds: 300, clockSkewSeconds: 30, issuers: [{ issuer: "preview-community", communityId, publicKeyPem: pubPem, keyId: "k1" }] },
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
    const wallets: Record<PreviewRoleId, ReturnType<typeof walletFor>> = { member: walletFor(stack.accounts.memberA), "second-member": walletFor(stack.accounts.memberB), moderator: adminWallet };
    const lastTxByIntent = new Map<string, Hex>();
    let activeRoleId: PreviewRoleId = "member";
    const resolveRole = (req: IncomingMessage, url: URL): RoleAcct => roles[((typeof req.headers["x-preview-role"] === "string" ? req.headers["x-preview-role"] : url.searchParams.get("role")) ?? activeRoleId) as PreviewRoleId] ?? roles[activeRoleId];
    const bearerFor = async (a: RoleAcct) => { const now = Math.floor(Date.now() / 1000); return `Bearer ${await signEd25519ClaimAuthToken(privPem, { iss: "preview-community", aud: "pirate-auction-preview", communityId, subjectId: a.subjectId, authorId: a.authorId, recipient: a.wallet, wallets: [a.wallet], iat: now, exp: now + 120 }, "k1")}`; };
    const advanceTime = async (seconds: number) => { await stack.testClient.increaseTime({ seconds }); await stack.testClient.mine({ blocks: 1 }); await stack.settle(); await claimServer!.syncHoldingsIndex(); return Number(await stack.currentNow()); };

    const readState = async (acct: RoleAcct): Promise<AuctionPreviewState> => {
      const v = await verifySharedSourceV4(await stack.sourceOptions());
      try {
        const { auction, paymentToken } = await verifyFallingAuctionContract(v, auctionAddress);
        const byNs = new Map<Hex, string>([[harbor.namespaceId.toLowerCase() as Hex, "harbor"], [lights.namespaceId.toLowerCase() as Hex, "lights"]]);
        const fromBlock = BigInt(v.source.deployment.blockNumber);
        const [lots, balance, endLogs] = await Promise.all([
          listLotsAtSafe(v.reader, auction, fromBlock, byNs),
          v.reader.read(paymentToken, ERC20_MIN_ABI, "balanceOf", [acct.wallet]) as Promise<bigint>,
          v.reader.client.request({ method: "eth_getLogs", params: [{ address: auction, topics: [[SETTLED_SEL, CANCELLED_SEL]], fromBlock: numberToHex(fromBlock), toBlock: numberToHex(v.reader.block.number) }] } as never) as Promise<Array<{ removed?: boolean; topics: Hex[]; data: Hex; blockNumber: Hex }>>,
        ]);
        const settledMeta = new Map<bigint, { price: bigint; block: bigint }>(), cancelledBlock = new Map<bigint, bigint>(), blockTs = new Map<bigint, bigint>();
        for (const log of endLogs) {
          if (log.removed) continue;
          const d = decodeEventLog({ abi: sharedFallingAuctionV5Abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true }), blk = BigInt(log.blockNumber);
          if (d.eventName === "LotSettled") { const a = d.args as unknown as { lotId: bigint; price: bigint }; settledMeta.set(BigInt(a.lotId), { price: BigInt(a.price), block: blk }); }
          else if (d.eventName === "LotCancelled") cancelledBlock.set(BigInt((d.args as unknown as { lotId: bigint }).lotId), blk);
        }
        await Promise.all([...new Set([...[...settledMeta.values()].map((m) => m.block), ...cancelledBlock.values()])].map(async (b) => { blockTs.set(b, (await v.reader.client.getBlock({ blockNumber: b })).timestamp); }));
        const now = v.reader.block.timestamp;
        const mapped: AuctionLotView[] = await Promise.all(lots.map(async (l) => {
          const p = (await v.reader.read(v.source.registry, v.abi, "priceOf", [l.namespaceId, l.label])) as [bigint, bigint];
          const in2h = l.lotState === "active" ? computeLinearPrice(l.startPrice, l.floorPrice, l.startTime, l.endTime, now + 7200n) : null;
          const sm = settledMeta.get(l.lotId), cb = cancelledBlock.get(l.lotId);
          const endedAt = l.lotState === "sold" && sm ? Number(blockTs.get(sm.block) ?? l.endTime) : l.lotState === "cancelled" && cb ? Number(blockTs.get(cb) ?? l.endTime) : Number(l.endTime);
          const displayPrice = l.lotState === "active" ? (l.currentPrice ?? l.floorPrice) : l.lotState === "sold" && sm ? sm.price : l.lotState === "cancelled" && cb ? computeLinearPrice(l.startPrice, l.floorPrice, l.startTime, l.endTime, blockTs.get(cb) ?? l.endTime) : l.floorPrice;
          return { lotId: l.lotId.toString(), lotHash: l.lotHash, tld: l.tld, label: l.label, name: formatShownName(l.label, l.tld), lotState: l.lotState, startPrice: l.startPrice.toString(), floorPrice: l.floorPrice.toString(), currentPrice: l.currentPrice?.toString() ?? null, priceInTwoHours: in2h?.toString() ?? null, displayPrice: displayPrice.toString(), startTime: Number(l.startTime), endTime: Number(l.endTime), endedAt, years: l.years, maxRenewalPrice: l.maxRenewalPrice.toString(), maxRoyaltyBps: l.maxRoyaltyBps, annualRenewalPrice: BigInt(p[1]).toString(), actualBuyer: l.actualBuyer, enrollmentEpoch: 1 };
        }));
        return { chainNowSec: Number(now), role: acct.id, wallet: acct.wallet, balanceAtomic: balance.toString(), tlds: [{ tld: "harbor", enrollmentEpoch: 1, royaltyBps: 500 }, { tld: "lights", enrollmentEpoch: 1, royaltyBps: 500 }], lots: mapped };
      } finally { await v.finish(); }
    };

    const checkLabel = async (tldRaw: string, labelRaw: string): Promise<CheckLabelResponse> => {
      const tld = parseTldLabel(tldRaw) ?? "harbor", parsed = parseNameLabel(labelRaw.trim());
      if (!parsed || visibleLengthV5(parsed.ascii) === 0) return { tld, label: labelRaw, normalizedLabel: "", problem: labelRaw.trim() ? "Use letters, numbers, hyphens and emoji." : null };
      if (reservedSet.has(parsed.ascii)) return { tld, label: labelRaw, normalizedLabel: parsed.ascii, problem: "Reserved" };
      const ns = sharedNamespaceIdFor(tld), v = await verifySharedSourceV4(await stack.sourceOptions());
      try {
        const [tok, resFor, activeLot] = await Promise.all([
          v.reader.read(v.source.registry, v.abi, "currentToken", [ns, parsed.ascii]) as Promise<[bigint, bigint, number]>,
          v.reader.read(v.source.registry, v.abi, "reservedFor", [ns, parsed.ascii]) as Promise<Address>,
          v.reader.read(auctionAddress, sharedFallingAuctionV5Abi, "activeLotId", [ns, keccak256(stringToHex(parsed.ascii))]) as Promise<bigint>,
        ]);
        const st = Number(tok[2]);
        return { tld, label: labelRaw, normalizedLabel: parsed.ascii, problem: (st !== NameStatusV5.Unknown && st !== NameStatusV5.Released) ? "Taken" : BigInt(activeLot) !== 0n ? "In another auction" : (getAddress(resFor) !== zeroAddress && getAddress(resFor) !== auctionAddress) ? "Reserved" : null };
      } finally { await v.finish(); }
    };

    httpServer = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${requestedPort}`}`), { pathname } = url, acct = resolveRole(req, url);
        if (pathname === "/api/preview/session" && req.method === "GET") return sendJson(res, 200, { instanceId, activeRoleId, communityName: "Harbor Collective", marketHref: "https://opensea.io", tlds: ["harbor", "lights"] } satisfies AuctionPreviewSession);
        if (pathname === "/api/preview/role" && req.method === "POST") { const { roleId } = await jsonOf<{ roleId?: string }>(req); if (!roleId || !(roleId in roles)) return sendJson(res, 400, { error: "invalid_role" }); activeRoleId = roleId as PreviewRoleId; return sendJson(res, 200, { activeRoleId }); }
        if (pathname === "/api/preview/state" && req.method === "GET") return sendJson(res, 200, await readState(acct));
        if (pathname === "/api/preview/check-label" && req.method === "GET") return sendJson(res, 200, await checkLabel(url.searchParams.get("tld") ?? "harbor", url.searchParams.get("label") ?? ""));
        if (pathname === "/api/preview/advance-time" && req.method === "POST") { const { seconds = 12 * 3600 } = await jsonOf<{ seconds?: number }>(req); return (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 30 * 86_400) ? sendJson(res, 400, { error: "invalid_seconds" }) : sendJson(res, 200, { chainNowSec: await advanceTime(seconds) }); }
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
          if (typeof p.to !== "string" || typeof p.data !== "string" || !p.data.startsWith("0x")) return sendJson(res, 400, { error: "invalid_request" });
          const target = getAddress(p.to);
          if (target !== getAddress(stack.registry) && target !== auctionAddress && target !== getAddress(stack.paymentToken)) return sendJson(res, 403, { error: "forbidden_target" });
          const txHash = await wallets[acct.id].sendTransaction({ to: target, data: p.data, value: p.value ? BigInt(p.value) : 0n });
          if (typeof p.intentId === "string" && /^0x[0-9a-fA-F]{64}$/.test(p.intentId)) lastTxByIntent.set(p.intentId.toLowerCase(), txHash);
          if (p.settle !== false) { await stack.publicClient.waitForTransactionReceipt({ hash: txHash }); await stack.settle(); }
          return sendJson(res, 200, { transactionHash: txHash });
        }
        let bodyBuf = await readBody(req);
        if (pathname === "/api/pirate-names/auctions/resume" && req.method === "POST" && bodyBuf) {
          try { const parsed = JSON.parse(bodyBuf.toString("utf8")) as { intentId?: string; transactionHash?: string | null }; const rem = typeof parsed.intentId === "string" ? lastTxByIntent.get(parsed.intentId.toLowerCase()) : undefined; if (!parsed.transactionHash && rem) bodyBuf = Buffer.from(JSON.stringify({ ...parsed, transactionHash: rem }), "utf8"); } catch {}
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
        if (!headers.has("origin")) headers.set("origin", url.origin);
        if (!headers.has("sec-fetch-site")) headers.set("sec-fetch-site", "same-origin");
        const aucRes = await fallingAuctionApi(new Request(url.toString(), { method: req.method ?? "GET", headers, ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}) }), { claimsDbPath, communityId, auctionAddress, allowedOrigin: url.origin, sourceOptions: await stack.sourceOptions(), store: auctionStore, authenticate: async () => ({ subject: acct.subjectId, role: acct.role, wallet: acct.wallet, csrfVerified: true }), entranceLabel: () => "club" });
        if (aucRes) {
          const bytes = Buffer.from(await aucRes.arrayBuffer());
          if (aucRes.ok && pathname === "/api/pirate-names/auctions/resume") { try { if ((JSON.parse(bytes.toString("utf8")) as { status?: string }).status === "settled") await claimServer!.syncHoldingsIndex(); } catch {} }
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
        const file = pathname === "/" || pathname === "/auction-preview.html" ? join(DIST_DIR, "auction-preview.html") : resolve(DIST_DIR, `.${pathname}`);
        if (!file.startsWith(resolve(DIST_DIR)) || !existsSync(file)) { res.writeHead(404).end("Not found"); return; }
        res.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
        res.end(readFileSync(file));
      } catch (err) { if (!res.headersSent) sendJson(res, 500, { error: "internal_error", message: err instanceof Error ? err.message : "internal_error" }); }
    });

    await new Promise<void>((ok, fail) => { httpServer!.once("error", fail); httpServer!.listen(requestedPort, host, () => { httpServer!.off("error", fail); ok(); }); });
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("preview_server_bind_failed");
    let stopPromise: Promise<void> | null = null;
    return {
      url: `http://${addr.address}:${addr.port}`, port: addr.port, stateDir, auctionAddress,
      testHooks: { settle: async () => { await stack.settle(); }, readUsdmBalance: (id) => stack.publicClient.readContract({ address: stack.paymentToken, abi: ERC20_MIN_ABI, functionName: "balanceOf", args: [roles[id].wallet] }) as Promise<bigint>, advanceTime },
      stop: () => (stopPromise ??= cleanup()),
    };
  } catch (err) { await cleanup(); throw err; }
}

if (typeof process.argv[1] === "string" && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({ options: { port: { type: "string" }, "no-auto-build": { type: "boolean", default: false } } });
  startAuctionPreviewServer({ port: values.port !== undefined ? Number(values.port) : DEFAULT_AUCTION_PREVIEW_PORT, autoBuild: !values["no-auto-build"] }).then((preview) => {
    process.removeAllListeners("SIGINT"); process.removeAllListeners("SIGTERM");
    let stopping = false;
    const stop = (signal: string) => { if (stopping) return; stopping = true; void preview.stop().then(() => { process.stdout.write(`${JSON.stringify({ event: "auction_preview_stopped", signal })}\n`); process.exitCode = 0; setTimeout(() => process.exit(0), 5_000).unref(); }, () => { process.exitCode = 1; setTimeout(() => process.exit(1), 5_000).unref(); }); };
    process.once("SIGINT", () => stop("SIGINT")); process.once("SIGTERM", () => stop("SIGTERM"));
    process.stdout.write(`${JSON.stringify({ event: "auction_preview_started", url: preview.url, stateDir: preview.stateDir })}\n`);
  }).catch((err: unknown) => { console.error(err instanceof Error ? err.stack : String(err)); process.exitCode = 1; });
}
