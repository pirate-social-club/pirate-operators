// Local clickable member preview server for multi-TLD free claiming, Handles / primary
// handle switching & clearing, received-name visibility, and standalone <handle>.<tld>
// NameSite pages backed by a disposable local Anvil V5 chain, disposable SQLite DB,
// and the real Delivery 1 + Delivery 2 claim server & holdings indexer.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createWalletClient,
  defineChain,
  getAddress,
  http,
  keccak256,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { ERC20_PAYMENT_ABI, MEMBER_PAYMENT_V5_ABI } from "../packages/community-names/member-payment-evidence.ts";
import { sqliteMemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import {
  formatUsdmAtomic,
  mapQuoteStateToAnswer,
  usedFreeTldsFromMine,
  type MineResponseDto,
  type PreviewMemberId,
  type PreviewMemberSummary,
  type PreviewQuoteResponse,
  type PreviewSessionResponse,
  type PreviewTldQuoteEntry,
  type PreviewWalletResponse,
} from "../packages/community-names/member-preview-adapter.ts";
import { formatShownName, parseNameLabel } from "../packages/community-names/name-label.ts";
import { buildSafeLengthTiers, NOT_FOR_SALE, type SpecialNameRule } from "../packages/community-names/tld-admission.ts";
import type { ScopeAuthorizationV4, V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { AttestationActionV5, sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import { verifySharedSourceV4 } from "../packages/community-names/v4-source.ts";
import { memberPaymentApi } from "../services/pirate-member-payment-api.ts";
import {
  signEd25519ClaimAuthToken,
  startPirateNameClaimServer,
  type PirateClaimServerConfig,
  type RunningClaimServer,
} from "../services/pirate-name-claim-server.ts";
import { RECOMMENDED_LOCAL_CLAIM_GAS_LIMIT, type PirateClaimQuoteView } from "../services/pirate-name-claim-service.ts";
import { startLocalV4Stack } from "./hns-v4-local-stack.ts";

export const DEFAULT_MEMBER_PREVIEW_PORT = 4181;
const FORBIDDEN_PORTS = new Set([4177, 4178, 4179, 4180]);
const SEED_USDM_BALANCE = 40_000_000n;
const AUTHORITY_LIFETIME_SEC = 30n * 86_400n;
const MAX_PREVIEW_BODY_BYTES = 16_384;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const CONTAINS_EMOJI_RE = /\p{Extended_Pictographic}|\u200d|\ufe0f|\u20e3|\p{Regional_Indicator}/u;

function isRefusedEmojiInput(raw: string): boolean {
  return CONTAINS_EMOJI_RE.test(raw);
}

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEB_DIR = join(REPO_ROOT, "apps", "web");
const DIST_DIR = join(WEB_DIR, "dist", "member-preview");
const BUILD_COMMAND = "cd apps/web && node_modules/.bin/vite build --config vite.member-preview.config.ts";

const COMMUNITY_NAME = "Harbor Collective";
const COMMUNITY_HREF = "#handles";
const MARKET_HREF = "https://opensea.io";
const AUTH_ISSUER = "preview-community";
const AUTH_AUDIENCE = "pirate-member-preview";
const AUTH_KEY_ID = "preview-k1";

interface PreviewMemberAccount extends PreviewMemberSummary {
  readonly subjectId: string;
  readonly authorId: Hex;
  readonly wallet: Address;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json; charset=utf-8",
};

function makeLocalProofPort(
  authHash: Hex,
  evidenceHash: Hex,
  nowSec: () => Promise<bigint>,
): V4ScopeProofPort {
  return {
    async verifyNamespace() {
      const now = await nowSec();
      return {
        namespaceAuthorizationHash: authHash,
        validUntil: now + 3600n,
        finish: async () => {},
      };
    },
    async verifyScope() {
      const now = await nowSec();
      return {
        evidenceHash,
        validUntil: now + 3600n,
        finish: async () => {},
      };
    },
  };
}

function buildPreviewLengthTiers(longRenewalAtomic: bigint) {
  return buildSafeLengthTiers({
    minFreeLabelLength: 8,
    defaultAnnualRenewalPrice: longRenewalAtomic,
    lengthTiers: [
      { primaryPrice: 500_000_000n, annualRenewalPrice: 1_000_000_000n },
      { primaryPrice: 100_000_000n, annualRenewalPrice: 200_000_000n },
      { primaryPrice: 50_000_000n, annualRenewalPrice: 100_000_000n },
      { primaryPrice: 25_000_000n, annualRenewalPrice: 25_000_000n },
      { primaryPrice: 25_000_000n, annualRenewalPrice: 25_000_000n },
      { primaryPrice: 5_000_000n, annualRenewalPrice: 5_000_000n },
      { primaryPrice: 5_000_000n, annualRenewalPrice: 5_000_000n },
      { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: longRenewalAtomic },
    ],
  });
}

function ensureBuiltBundle(autoBuild: boolean): boolean {
  const indexHtml = join(DIST_DIR, "member-preview.html");
  if (existsSync(indexHtml)) return true;
  if (!autoBuild) return false;
  const viteBin = join(WEB_DIR, "node_modules", ".bin", "vite");
  if (!existsSync(viteBin)) return false;
  execFileSync(viteBin, ["build", "--config", "vite.member-preview.config.ts"], {
    cwd: WEB_DIR,
    stdio: "inherit",
  });
  return existsSync(indexHtml);
}

function fallbackHtml(): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Handles preview</title></head>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;padding:32px;max-width:640px;margin:0 auto;">
<h1>Member preview bundle not built yet</h1>
<p>Build the preview bundle from the repository root with:</p>
<pre style="background:#1c1c1c;padding:12px;border-radius:8px;overflow:auto;">${BUILD_COMMAND}</pre>
<p>Then reload this page.</p>
</body>
</html>`;
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_PREVIEW_BODY_BYTES) {
      throw new Error("payload_too_large");
    }
    chunks.push(buf);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

export interface StartMemberPreviewOptions {
  port?: number;
  host?: string;
  autoBuild?: boolean;
}

export interface RunningMemberPreviewServer {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly stateDir: string;
  readonly claimServerUrl: string;
  readonly tlds: readonly string[];
  readonly testHooks: {
    readonly settle: () => Promise<void>;
    readonly readUsdmBalance: (memberId: PreviewMemberId) => Promise<bigint>;
    readonly registerAsOther: (tld: string, label: string) => Promise<void>;
    readonly setHarborLengthPrices: (fourCharPrice: bigint) => Promise<void>;
  };
  readonly stop: () => Promise<void>;
}

export async function startMemberPreviewServer(
  options: StartMemberPreviewOptions = {},
): Promise<RunningMemberPreviewServer> {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new Error("invalid_config: member preview server binds strictly to 127.0.0.1");
  }
  const requestedPort = options.port ?? DEFAULT_MEMBER_PREVIEW_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`invalid_config: invalid port ${String(requestedPort)}`);
  }
  if (FORBIDDEN_PORTS.has(requestedPort)) {
    throw new Error(`invalid_config: port ${requestedPort} is reserved; use ${DEFAULT_MEMBER_PREVIEW_PORT} or another port`);
  }

  ensureBuiltBundle(options.autoBuild ?? true);

  const stack = await startLocalV4Stack();
  const stateDir = mkdtempSync(join(tmpdir(), "member-names-member-preview-"));
  let claimServer: RunningClaimServer | null = null;
  let httpServer: Server | null = null;

  const cleanupOnError = async () => {
    try {
      if (httpServer) {
        httpServer.closeIdleConnections();
        httpServer.closeAllConnections();
        await new Promise<void>((resolveClose) => httpServer!.close(() => resolveClose()));
      }
    } catch {}
    try {
      if (claimServer) await claimServer.close();
    } catch {}
    try {
      await stack.dispose();
    } catch {}
    try {
      rmSync(stateDir, { recursive: true, force: true });
    } catch {}
  };

  try {
    const communityId = keccak256(stringToHex("pirate-member-preview-community"));
    const harborReserved: SpecialNameRule[] = [
      { label: "club", kind: "reserved" },
      { label: "admin", kind: "reserved" },
      { label: "support", kind: "reserved" },
      { label: "harbormaster", kind: "reserved" },
    ];
    const lightsReserved: SpecialNameRule[] = [
      { label: "club", kind: "reserved" },
      { label: "admin", kind: "reserved" },
      { label: "support", kind: "reserved" },
    ];

    const harbor = await stack.admitTld({
      tld: "harbor",
      authTag: "preview-harbor-auth",
      scopeTag: "preview-harbor-scope",
      communityId,
      reservedLabels: harborReserved.map((r) => r.label),
      salesEnabled: true,
      royaltyBps: 0,
      authorityLifetimeSeconds: AUTHORITY_LIFETIME_SEC,
    });
    const harborTiers = buildPreviewLengthTiers(0n);
    await stack.writeReg(0, "setLengthPrices", [harbor.namespaceId, harborTiers]);
    await stack.settle();

    const lights = await stack.admitTld({
      tld: "lights",
      authTag: "preview-lights-auth",
      scopeTag: "preview-lights-scope",
      communityId,
      reservedLabels: lightsReserved.map((r) => r.label),
      salesEnabled: true,
      royaltyBps: 0,
      authorityLifetimeSeconds: AUTHORITY_LIFETIME_SEC,
    });
    const lightsTiers = buildPreviewLengthTiers(1_000_000n);
    await stack.writeReg(0, "setLengthPrices", [lights.namespaceId, lightsTiers]);
    await stack.settle();

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v5-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const walletFor = (account: typeof stack.accounts.memberA) =>
      createWalletClient({ chain: localChain, account, transport: http(stack.rpcUrl) });
    const mockUsdc = JSON.parse(
      readFileSync(new URL("../fixtures/hns-v4-mock-usdc.json", import.meta.url), "utf8"),
    ) as { abi: Abi };
    const adminWallet = walletFor(stack.accounts.admin);
    for (const recipient of [stack.accounts.memberA.address, stack.accounts.memberB.address, stack.accounts.holderC.address]) {
      const h = await adminWallet.writeContract({
        address: stack.paymentToken,
        abi: mockUsdc.abi,
        functionName: "mint",
        args: [recipient, recipient === stack.accounts.holderC.address ? 500_000_000n : SEED_USDM_BALANCE],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: h });
    }
    // Seed Existing member's expiry states on Anvil V5:
    // 1) beacon.lights ($5/yr): expired 5 days into grace (renewable)
    // 2) tide.harbor ($25/yr): expires in 15 days (within 30d reminder, renewable)
    // 3) hi.harbor ($200/yr): exceeds $40 balance ("Not enough")
    await stack.writeReg(0, "gift", [lights.namespaceId, "beacon", stack.accounts.memberB.address]);
    await stack.testClient.increaseTime({ seconds: 20 * 86_400 });
    await stack.testClient.mine({ blocks: 1 });
    await stack.writeReg(0, "gift", [harbor.namespaceId, "tide", stack.accounts.memberB.address]);
    await stack.testClient.increaseTime({ seconds: 350 * 86_400 });
    await stack.testClient.mine({ blocks: 1 });
    for (const item of [
      { nsId: harbor.namespaceId, authHash: harbor.authHash, tag: "preview-harbor-refresh" },
      { nsId: lights.namespaceId, authHash: lights.authHash, tag: "preview-lights-refresh" },
    ]) {
      const now = await stack.currentNow();
      const att = {
        action: AttestationActionV5.Refresh, namespaceId: item.nsId, controller: stack.accounts.admin.address,
        authorizationHash: item.authHash, evidenceHash: keccak256(stringToHex(item.tag)),
        observedAt: now, validUntil: now + AUTHORITY_LIFETIME_SEC, submitBy: now + 4n * 3600n, checkerEpoch: 1n, expectedRevision: 1n,
      };
      await stack.writeReg(0, "refreshNamespace", [att, await stack.signAttestation(att)]);
    }
    await stack.writeReg(0, "gift", [harbor.namespaceId, "hi", stack.accounts.memberB.address]);
    await stack.settle();

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const gas = {
      gasLimit: RECOMMENDED_LOCAL_CLAIM_GAS_LIMIT,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      budgetBucket: keccak256(stringToHex("preview-gas-bucket")),
      budgetLimitWei: 5_000_000_000_000_000_000n,
    };

    const claimConfig: PirateClaimServerConfig = {
      host: "127.0.0.1",
      port: 0,
      tld: "harbor",
      tlds: [
        {
          tld: "harbor",
          authorization: harbor.scopeAuth,
          claimsEnabled: true,
          gas,
          specialNameRules: harborReserved,
        },
        {
          tld: "lights",
          authorization: lights.scopeAuth,
          claimsEnabled: true,
          gas,
          specialNameRules: lightsReserved,
        },
      ],
      sqlitePath: join(stateDir, "claims.sqlite"),
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      maxSourceAgeSeconds: 300,
      authorization: harbor.scopeAuth,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas,
      auth: {
        audience: AUTH_AUDIENCE,
        maxTokenLifetimeSeconds: 300,
        clockSkewSeconds: 30,
        issuers: [
          {
            issuer: AUTH_ISSUER,
            communityId,
            publicKeyPem,
            keyId: AUTH_KEY_ID,
          },
        ],
      },
      suggestMaxAttempts: 8,
      indexerIntervalSeconds: 0,
    };

    const proofsByTld = new Map<string, V4ScopeProofPort>([
      ["harbor", makeLocalProofPort(harbor.authHash, harbor.scopeAuth.evidenceHash, stack.currentNow)],
      ["lights", makeLocalProofPort(lights.authHash, lights.scopeAuth.evidenceHash, stack.currentNow)],
    ]);

    claimServer = await startPirateNameClaimServer({
      config: claimConfig,
      proofsByTld,
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) =>
        (await stack.accounts.submitter.signTransaction(tx as never)) as `0x02${string}`,
      sourceOptions: stack.sourceOptions,
      afterBroadcast: async () => {
        await stack.settle();
      },
      indexerIntervalSeconds: 0,
      startIndexerOnLaunch: false,
      indexFreshnessMaxAgeMs: 86_400_000,
    });

    const members: readonly PreviewMemberAccount[] = [
      {
        id: "new-member",
        label: "New member",
        bio: "New to Harbor Collective.",
        subjectId: "preview-new-member",
        authorId: keccak256(stringToHex("preview-new-member")),
        wallet: stack.accounts.memberA.address,
      },
      {
        id: "existing-member",
        label: "Existing member",
        bio: "Late-night loops and harbor field recordings.",
        subjectId: "preview-existing-member",
        authorId: keccak256(stringToHex("preview-existing-member")),
        wallet: stack.accounts.memberB.address,
      },
    ];
    const memberById = new Map<PreviewMemberId, PreviewMemberAccount>(
      members.map((m) => [m.id, m]),
    );
    const memberWalletById = new Map<PreviewMemberId, ReturnType<typeof walletFor>>([
      ["new-member", walletFor(stack.accounts.memberA)],
      ["existing-member", walletFor(stack.accounts.memberB)],
    ]);
    const paymentStore = sqliteMemberPaymentStore(join(stateDir, "member-payments.sqlite"));
    const claimsDbPath = join(stateDir, "claims.sqlite");
    const tldSpecialRules = new Map<string, ReadonlySet<string>>([
      ["harbor", new Set(harborReserved.map((r) => r.label))],
      ["lights", new Set(lightsReserved.map((r) => r.label))],
    ]);
    const tldDefaultLongRenewal = new Map<string, bigint>([
      ["harbor", 0n],
      ["lights", 1_000_000n],
    ]);
    const tldAuthByName = new Map<string, ScopeAuthorizationV4>([
      ["harbor", harbor.scopeAuth],
      ["lights", lights.scopeAuth],
    ]);

    let activeMemberId: PreviewMemberId = "new-member";

    const resolveMember = (req: IncomingMessage, url: URL): PreviewMemberAccount => {
      const headerMember = req.headers["x-preview-member"];
      const queryMember = url.searchParams.get("member");
      const candidate =
        typeof headerMember === "string"
          ? headerMember
          : typeof queryMember === "string"
            ? queryMember
            : activeMemberId;
      return memberById.get(candidate as PreviewMemberId) ?? memberById.get(activeMemberId)!;
    };

    const bearerFor = async (member: PreviewMemberAccount): Promise<string> => {
      const nowSec = Math.floor(Date.now() / 1000);
      const token = await signEd25519ClaimAuthToken(
        privateKeyPem,
        {
          iss: AUTH_ISSUER,
          aud: AUTH_AUDIENCE,
          communityId,
          subjectId: member.subjectId,
          authorId: member.authorId,
          recipient: member.wallet,
          wallets: [member.wallet],
          iat: nowSec,
          exp: nowSec + 120,
        },
        AUTH_KEY_ID,
      );
      return `Bearer ${token}`;
    };

    // Seed Existing member: free claim `nightowl.harbor` (as primary) + gifted `harborbell.harbor`
    // through the real authenticated HTTP endpoint so subjectId matches Ed25519 bearer auth.
    const existingMember = memberById.get("existing-member")!;
    const seedResp = await fetch(`${claimServer.url}/api/pirate-names/claims`, {
      method: "POST",
      headers: {
        authorization: await bearerFor(existingMember),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        idempotencyKey: "seed-existing-member-nightowl-harbor",
        tld: "harbor",
        label: "nightowl",
        maxAnnualRenewalPriceAtomic: "0",
        renewalToken: stack.paymentToken,
        maxRoyaltyBps: 0,
        selectAsPrimary: true,
      }),
    });
    if (!seedResp.ok) {
      throw new Error(`seed_claim_failed_${seedResp.status}: ${await seedResp.text()}`);
    }
    const seededClaim = (await seedResp.json()) as { requestId: Hex; state: string };
    if (seededClaim.state !== "consumed") {
      await stack.settle();
      await fetch(`${claimServer.url}/api/pirate-names/claims/${seededClaim.requestId}/reconcile?tld=harbor`, {
        method: "POST",
        headers: { authorization: await bearerFor(existingMember) },
      });
    }
    await stack.writeReg(0, "gift", [harbor.namespaceId, "harborbell", existingMember.wallet]);
    await stack.settle();
    await claimServer.reconcilePendingPrimaryChoices();
    await claimServer.syncHoldingsIndex();

    const quoteAcrossTlds = async (
      rawLabel: string,
      member: PreviewMemberAccount,
    ): Promise<PreviewQuoteResponse> => {
      const configuredTlds = claimServer!.listTlds();
      const tldNames = configuredTlds.map((entry) => entry.tld);
      const trimmed = rawLabel.trim();
      const answers: Record<string, PreviewTldQuoteEntry> = {};

      if (trimmed.length === 0) {
        for (const entry of configuredTlds) {
          const longRenewal = tldDefaultLongRenewal.get(entry.tld) ?? 0n;
          answers[entry.tld] = {
            tld: entry.tld,
            claimsEnabled: entry.claimsEnabled,
            kind: "empty",
            renewal: formatUsdmAtomic(longRenewal),
          };
        }
        return { label: rawLabel, normalizedLabel: "", tlds: tldNames, answers };
      }

      const parsed = parseNameLabel(trimmed);
      if (!parsed) {
        const refusedKind = isRefusedEmojiInput(trimmed) ? "emoji" : "invalid";
        for (const entry of configuredTlds) {
          const longRenewal = tldDefaultLongRenewal.get(entry.tld) ?? 0n;
          answers[entry.tld] = {
            tld: entry.tld,
            claimsEnabled: entry.claimsEnabled,
            kind: refusedKind,
            renewal: formatUsdmAtomic(longRenewal),
          };
        }
        return { label: rawLabel, normalizedLabel: trimmed.toLowerCase(), tlds: tldNames, answers };
      }

      const authHeader = await bearerFor(member);
      const mineResp = await fetch(`${claimServer!.url}/api/pirate-names/mine`, {
        headers: { authorization: authHeader },
      });
      const mineJson = mineResp.ok ? ((await mineResp.json()) as MineResponseDto) : null;
      const usedFree = usedFreeTldsFromMine(mineJson);

      if (parsed.visualLength >= 8) {
        await Promise.all(
          configuredTlds.map(async (entry) => {
            const quoteResp = await fetch(
              `${claimServer!.url}/api/pirate-names/quote?tld=${encodeURIComponent(entry.tld)}&label=${encodeURIComponent(parsed.ascii)}`,
              { headers: { authorization: authHeader } },
            );
            if (!quoteResp.ok) {
              throw new Error(`quote_failed_${quoteResp.status}`);
            }
            const q = (await quoteResp.json()) as PirateClaimQuoteView;
            const mapped = mapQuoteStateToAnswer({
              empty: false,
              hasUsedFreeOnTld: usedFree.has(entry.tld),
              eligible: q.eligible,
              reason: q.reason,
              claimsEnabled: entry.claimsEnabled,
            });
            answers[entry.tld] = {
              tld: entry.tld,
              claimsEnabled: entry.claimsEnabled,
              kind: mapped.kind,
              ...(mapped.price ? { price: mapped.price } : {}),
              renewal: formatUsdmAtomic(q.annualRenewalPriceAtomic ?? "0"),
              annualRenewalPriceAtomic: q.annualRenewalPriceAtomic,
              renewalToken: q.renewalToken,
              royaltyBps: q.royaltyBps,
              shownName: q.shownName,
              ...(q.reason ? { reason: q.reason } : {}),
            };
          }),
        );
        return { label: rawLabel, normalizedLabel: parsed.ascii, tlds: tldNames, answers };
      }

      // Short label (1..7 visual chars): read the real on-chain V5 quote directly so
      // `priced`, `taken`, `reserved`, and per-length renewal prices reflect live chain state.
      const v = await verifySharedSourceV4(await stack.sourceOptions());
      try {
        await Promise.all(
          configuredTlds.map(async (entry) => {
            const nsId = sharedNamespaceIdFor(entry.tld);
            const scopeAuth = tldAuthByName.get(entry.tld)!;
            const rawQuote = (await v.reader.read(v.source.registry, v.abi, "quote", [
              nsId,
              scopeAuth.communityId,
              parsed.ascii,
            ])) as {
              status: number;
              reservedFor: Address;
              initialPrice: bigint;
              paidPrice: bigint;
              renewalToken: Address;
              annualRenewalPrice: bigint;
              royaltyBps: number;
              salesEnabled: boolean;
            };
            const isSpecialReserved = tldSpecialRules.get(entry.tld)?.has(parsed.ascii) ?? false;
            let reason: string | undefined;
            if (rawQuote.status !== 0 && rawQuote.status !== 3) {
              reason = "name_taken";
            } else if (
              (rawQuote.reservedFor !== ZERO_ADDRESS &&
                getAddress(rawQuote.reservedFor) !== getAddress(member.wallet)) ||
              rawQuote.paidPrice === NOT_FOR_SALE ||
              isSpecialReserved
            ) {
              reason = "name_reserved";
            }
            const mapped = mapQuoteStateToAnswer({
              empty: false,
              reason,
              paidPriceAtomic:
                reason === undefined && rawQuote.paidPrice !== NOT_FOR_SALE
                  ? rawQuote.paidPrice.toString()
                  : null,
              salesEnabled: rawQuote.salesEnabled,
              claimsEnabled: entry.claimsEnabled,
            });
            answers[entry.tld] = {
              tld: entry.tld,
              claimsEnabled: entry.claimsEnabled,
              kind: mapped.kind,
              ...(mapped.price ? { price: mapped.price, priceAtomic: rawQuote.paidPrice.toString() } : {}),
              renewal: formatUsdmAtomic(rawQuote.annualRenewalPrice),
              annualRenewalPriceAtomic: rawQuote.annualRenewalPrice.toString(),
              renewalToken: getAddress(rawQuote.renewalToken),
              royaltyBps: Number(rawQuote.royaltyBps),
              shownName: formatShownName(parsed.ascii, entry.tld),
              ...(reason ? { reason } : {}),
            };
          }),
        );
      } finally {
        await v.finish();
      }
      return { label: rawLabel, normalizedLabel: parsed.ascii, tlds: tldNames, answers };
    };

    const proxyToClaimServer = async (
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      member: PreviewMemberAccount,
    ): Promise<void> => {
      const targetUrl = `${claimServer!.url}${url.pathname}${url.search}`;
      const bodyBuf = await readBody(req);
      const headers = new Headers();
      headers.set("authorization", await bearerFor(member));
      if (typeof req.headers["content-type"] === "string") {
        headers.set("content-type", req.headers["content-type"]);
      }
      const upstream = await fetch(targetUrl, {
        method: req.method ?? "GET",
        headers,
        ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}),
      });
      const responseBytes = Buffer.from(await upstream.arrayBuffer());
      if (upstream.ok) {
        if (url.pathname === "/api/pirate-names/claims" && req.method === "POST") {
          await claimServer!.reconcilePendingPrimaryChoices();
          await claimServer!.syncHoldingsIndex();
        } else if (url.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
          await claimServer!.syncHoldingsIndex();
        }
      }
      const outHeaders: Record<string, string> = {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      const ct = upstream.headers.get("content-type");
      if (ct) outHeaders["content-type"] = ct;
      res.writeHead(upstream.status, outHeaders);
      res.end(responseBytes);
    };

    const serveStatic = (res: ServerResponse, pathname: string): void => {
      const indexHtmlPath = join(DIST_DIR, "member-preview.html");
      if (pathname === "/" || pathname === "/member-preview.html") {
        if (!existsSync(indexHtmlPath)) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(fallbackHtml());
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(readFileSync(indexHtmlPath));
        return;
      }
      const normalized = resolve(DIST_DIR, `.${pathname}`);
      if (!normalized.startsWith(resolve(DIST_DIR)) || !existsSync(normalized)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }
      const mime = MIME_BY_EXT[extname(normalized).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { "content-type": mime, "cache-control": "no-store" });
      res.end(readFileSync(normalized));
    };

    httpServer = createServer(async (req, res) => {
      try {
        const hostHeader = req.headers.host ?? `${host}:${requestedPort}`;
        const url = new URL(req.url ?? "/", `http://${hostHeader}`);
        const { pathname } = url;

        if (pathname === "/api/preview/session") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "method_not_allowed" });
            return;
          }
          const payload: PreviewSessionResponse = {
            activeMemberId,
            communityName: COMMUNITY_NAME,
            communityHref: COMMUNITY_HREF,
            marketHref: MARKET_HREF,
            members: members.map(({ id, label, bio }) => ({ id, label, bio })),
          };
          sendJson(res, 200, payload);
          return;
        }

        if (pathname === "/api/preview/member") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "method_not_allowed" });
            return;
          }
          const bodyBuf = await readBody(req);
          const parsed = bodyBuf ? (JSON.parse(bodyBuf.toString("utf8")) as { memberId?: string }) : {};
          if (!parsed.memberId || !memberById.has(parsed.memberId as PreviewMemberId)) {
            sendJson(res, 400, { error: "invalid_member" });
            return;
          }
          activeMemberId = parsed.memberId as PreviewMemberId;
          sendJson(res, 200, { activeMemberId });
          return;
        }

        if (pathname === "/api/preview/quote") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "method_not_allowed" });
            return;
          }
          const member = resolveMember(req, url);
          const rawLabel = url.searchParams.get("label") ?? "";
          const quote = await quoteAcrossTlds(rawLabel, member);
          sendJson(res, 200, quote);
          return;
        }

        if (pathname === "/api/preview/wallet") {
          if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
          const member = resolveMember(req, url);
          const readReg = (fn: string, args: readonly unknown[] = []) =>
            stack.publicClient.readContract({ address: stack.registry, abi: MEMBER_PAYMENT_V5_ABI, functionName: fn, args } as never);
          const [balance, yearSeconds, chainNow, holdingsRes] = await Promise.all([
            stack.publicClient.readContract({ address: stack.paymentToken, abi: ERC20_PAYMENT_ABI, functionName: "balanceOf", args: [member.wallet] }) as Promise<bigint>,
            readReg("YEAR") as Promise<bigint>,
            stack.currentNow(),
            fetch(`${claimServer!.url}/api/pirate-names/holdings`, { headers: { authorization: await bearerFor(member) } }),
          ]);
          const holdings = holdingsRes.ok ? ((await holdingsRes.json()) as { holdings: Array<{ shownName: string; tokenId: string }> }).holdings : [];
          const renewalPrices: Record<string, string> = {};
          await Promise.all(holdings.map(async (item) => {
            renewalPrices[item.shownName] = ((await readReg("lockedRenewalPrice", [BigInt(item.tokenId)])) as bigint).toString();
          }));
          const payload: PreviewWalletResponse = {
            wallet: member.wallet, balanceAtomic: balance.toString(), chainNowSec: Number(chainNow), yearSeconds: Number(yearSeconds), renewalPrices,
          };
          return sendJson(res, 200, payload);
        }

        if (pathname === "/api/preview/sign") {
          if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
          const member = resolveMember(req, url);
          const bodyBuf = await readBody(req);
          const parsed = bodyBuf ? (JSON.parse(bodyBuf.toString("utf8")) as { to?: string; data?: Hex; value?: string; settle?: boolean }) : {};
          if (typeof parsed.to !== "string" || typeof parsed.data !== "string" || !parsed.data.startsWith("0x")) return sendJson(res, 400, { error: "invalid_request" });
          const target = getAddress(parsed.to);
          if (target !== getAddress(stack.registry) && target !== getAddress(stack.paymentToken)) return sendJson(res, 403, { error: "forbidden_target" });
          const txHash = await memberWalletById.get(member.id)!.sendTransaction({ to: target, data: parsed.data, value: parsed.value ? BigInt(parsed.value) : 0n });
          if (parsed.settle !== false) {
            await stack.publicClient.waitForTransactionReceipt({ hash: txHash });
            await stack.settle();
          }
          return sendJson(res, 200, { transactionHash: txHash });
        }

        if (
          pathname === "/api/pirate-names/member/payments/quote" ||
          pathname === "/api/pirate-names/member/payments/resume" ||
          pathname === "/api/pirate-names/member/reminders"
        ) {
          const member = resolveMember(req, url);
          const bodyBuf = await readBody(req);
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
          if (!headers.has("origin")) headers.set("origin", url.origin);
          const webReq = new Request(url.toString(), { method: req.method ?? "GET", headers, ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}) });
          const apiRes = await memberPaymentApi(webReq, {
            claimsDbPath, communityId, sourceOptions: await stack.sourceOptions(), store: paymentStore,
            entranceLabel: () => "club", expectedOrigin: url.origin,
            authenticate: async () => ({ status: "authenticated", subject: member.subjectId, linkedWallets: [member.wallet], csrfVerified: true }),
          });
          const outBytes = Buffer.from(await apiRes!.arrayBuffer());
          if (apiRes!.ok && pathname === "/api/pirate-names/member/payments/resume") {
            try { if ((JSON.parse(outBytes.toString("utf8")) as { status?: string }).status === "settled") await claimServer!.syncHoldingsIndex(); } catch {}
          }
          const ct = apiRes!.headers.get("content-type");
          res.writeHead(apiRes!.status, { "cache-control": "no-store", "x-content-type-options": "nosniff", ...(ct ? { "content-type": ct } : {}) });
          res.end(outBytes);
          return;
        }

        if (pathname.startsWith("/api/pirate-names/") || pathname === "/healthz") {
          const member = resolveMember(req, url);
          await proxyToClaimServer(req, res, url, member);
          return;
        }

        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        serveStatic(res, pathname);
      } catch (error) {
        const message = error instanceof Error ? error.message : "internal_error";
        if (!res.headersSent) {
          sendJson(res, 500, { error: "internal_error", message });
        }
      }
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      httpServer!.once("error", rejectListen);
      httpServer!.listen(requestedPort, host, () => {
        httpServer!.off("error", rejectListen);
        resolveListen();
      });
    });

    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("preview_server_bind_failed");
    }
    const url = `http://${address.address}:${address.port}`;

    let stopPromise: Promise<void> | null = null;
    const stop = () => {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        if (httpServer) {
          httpServer.closeIdleConnections();
          const closed = new Promise<void>((resolveClose) => httpServer!.close(() => resolveClose()));
          httpServer.closeAllConnections();
          await closed;
        }
        if (claimServer) {
          await claimServer.close();
        }
        await stack.dispose();
        rmSync(stateDir, { recursive: true, force: true });
      })();
      return stopPromise;
    };

    return {
      url,
      host: address.address,
      port: address.port,
      stateDir,
      claimServerUrl: claimServer.url,
      tlds: claimServer.listTlds().map((t) => t.tld),
      testHooks: {
        settle: async () => { await stack.settle(); },
        readUsdmBalance: (id: PreviewMemberId) =>
          stack.publicClient.readContract({ address: stack.paymentToken, abi: ERC20_PAYMENT_ABI, functionName: "balanceOf", args: [memberById.get(id)!.wallet] }) as Promise<bigint>,
        registerAsOther: async (tld: string, label: string) => {
          await stack.writeReg(0, "gift", [sharedNamespaceIdFor(tld), label, stack.accounts.holderC.address]);
          await stack.settle();
          await claimServer!.syncHoldingsIndex();
        },
        setHarborLengthPrices: async (fourCharPrice: bigint) => {
          const updated = harborTiers.map((t, i) => (i === 3 ? { ...t, primaryPrice: fourCharPrice } : t));
          await stack.writeReg(0, "setLengthPrices", [harbor.namespaceId, updated]);
          await stack.settle();
        },
      },
      stop,
    };
  } catch (error) {
    await cleanupOnError();
    throw error;
  }
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: "string" },
      "no-auto-build": { type: "boolean", default: false },
    },
  });
  const port =
    values.port !== undefined ? Number(values.port) : DEFAULT_MEMBER_PREVIEW_PORT;
  const preview = await startMemberPreviewServer({
    port,
    autoBuild: !values["no-auto-build"],
  });

  // Miniflare registers synchronous exit listeners on SIGINT/SIGTERM during startLocalV4Stack().
  // Clear them so direct SIGINT/SIGTERM cleanly awaits stop() (terminating Anvil, closing HTTP,
  // and removing the temporary SQLite directory) before exiting 0.
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    void preview.stop().then(
      () => {
        process.stdout.write(`${JSON.stringify({ event: "member_preview_stopped", signal })}\n`);
        // Let the event loop drain cleanly so Miniflare's async temp-dir cleanup finishes before exit.
        process.exitCode = 0;
        const guard = setTimeout(() => process.exit(0), 5_000);
        guard.unref();
      },
      (error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
        const guard = setTimeout(() => process.exit(1), 5_000);
        guard.unref();
      },
    );
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  process.stdout.write(
    `${JSON.stringify({
      event: "member_preview_started",
      url: preview.url,
      tlds: preview.tlds,
      stateDir: preview.stateDir,
    })}\n`,
  );
}

function isMainEntrypoint(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
