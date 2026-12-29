// Local-only clickable preview server for ManageNames (#821) and UsernamesSetup (#880)
// backed by real C1a, C1b, and C2 HTTP handlers, disposable local Anvil V5, and SQLite.
// Strictly 127.0.0.1 only; never touches live servers, real keys, or mainnet RPCs.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createWalletClient,
  decodeFunctionData,
  defineChain,
  getAddress,
  http,
  isHex,
  type Address,
  type Hex,
} from "viem";
import { encodeHnsBech32Address, formatHnsBindingRecordV5 } from "../packages/community-names/hns-binding.ts";
import { computeDsFromDnskey, formatDsString, parseDnskeyString } from "../packages/community-names/hns-ds-lifecycle.ts";
import type { HnsNameBindingObservation } from "../packages/community-names/hns-regtest-dns.ts";
import { parseTldLabel } from "../packages/community-names/name-label.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { sqliteWritePlans } from "../packages/community-names/operator-write-store.ts";
import { NOT_FOR_SALE } from "../packages/community-names/tld-admission.ts";
import { sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { operatorNamesReadApi, type OperatorNamesReadApiOptions } from "../services/pirate-operator-names-read-api.ts";
import { operatorPolicyApi, type OperatorPolicyOptions } from "../services/pirate-operator-policy-api.ts";
import { operatorWriteApi, type OperatorWriteOptions } from "../services/pirate-operator-write-api.ts";
import { startLocalV4Stack } from "./hns-v4-local-stack.ts";

export type LightsHsdMode = "wrong" | "missing" | "unknown" | "ok";

export interface PreviewServerOptions {
  port?: number;
  distDir?: string;
  buildClientIfMissing?: boolean;
}

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_DIST_DIR = join(REPO_ROOT, "apps/web/dist/names-preview");
const COMMUNITY_ID: Hex = `0x${"ab".repeat(32)}`;
const ENTRANCE_LABEL = "club";
const USDM = 1_000_000n;
const DNSKEY_STR =
  "257 3 13 AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

function jsonResponse(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, (_, item) => (typeof item === "bigint" ? item.toString() : item));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

async function readIncomingBody(req: IncomingMessage, maxBytes = 65_536): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("body_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function toWebRequest(req: IncomingMessage, origin: string, body: Buffer): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD" && body.length > 0;
  return new Request(new URL(req.url ?? "/", origin), {
    method,
    headers,
    ...(hasBody ? { body: new Uint8Array(body) } : {}),
  });
}

async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  const bytes = Buffer.from(await response.arrayBuffer());
  res.end(bytes);
}

function buildPreviewClientIfNeeded(distDir: string): void {
  if (existsSync(join(distDir, "preview.html")) || existsSync(join(distDir, "index.html"))) return;
  const webDir = join(REPO_ROOT, "apps/web");
  const viteBin = join(webDir, "node_modules/.bin/vite");
  execFileSync(viteBin, ["build", "--config", "vite.names-preview.config.ts"], {
    cwd: webDir,
    stdio: "inherit",
  });
}

function fallbackHtml(info: {
  operator: Address;
  memberWallet: Address;
  registry: Address;
  sampleHandle: string;
}): string {
  return `<!doctype html>
<html lang="en" class="dark">
<head><meta charset="utf-8" /><title>Member Names Local Preview</title></head>
<body>
  <main id="app" data-preview-fallback="true">
    <h1>Member Names Local Preview</h1>
    <p>Client bundle not built yet. Run <code>cd apps/web &amp;&amp; node_modules/.bin/vite build --config vite.names-preview.config.ts</code> or start with <code>buildClientIfMissing: true</code>.</p>
    <pre>${JSON.stringify(info, null, 2)}</pre>
  </main>
</body>
</html>`;
}

export async function startMemberNamesPreviewServer(options: PreviewServerOptions = {}) {
  const distDir = options.distDir ?? DEFAULT_DIST_DIR;
  if (options.buildClientIfMissing) {
    buildPreviewClientIfNeeded(distDir);
  }

  const stack = await startLocalV4Stack();
  const stateDir = mkdtempSync(join(tmpdir(), "member-names-preview-"));
  const claimsDbPath = join(stateDir, "claims.sqlite");
  const policyDbPath = join(stateDir, "policy.sqlite");
  const plansDbPath = join(stateDir, "plans.sqlite");
  const claimsDb = new DatabaseSync(claimsDbPath);
  const cleanup = async () => {
    claimsDb.close();
    await stack.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  };

  try {
    claimsDb.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
    const registryLower = stack.registry.toLowerCase();
    const deployBlock = stack.source.deployment.blockNumber;
    claimsDb
      .prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
      .run(COMMUNITY_ID, 31337, registryLower, deployBlock);

    const operator = stack.accounts.admin.address;
    const memberA = stack.accounts.memberA.address;
    const memberB = stack.accounts.memberB.address;
    const holder = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(7));
    const harborNonce = "11".repeat(16);
    const lightsNonce = "22".repeat(16);
    const dockNonce = "33".repeat(16);

    // Seed TLD 1: harbor (working, sales on, length tiers, premiums, reserved labels, club entrance)
    await stack.admitTld({
      tld: "harbor",
      authTag: "preview-harbor",
      scopeTag: "preview-harbor",
      communityId: COMMUNITY_ID,
      salesEnabled: true,
      royaltyBps: 500,
      premiumLabels: [
        { label: ENTRANCE_LABEL, price: NOT_FOR_SALE, renewalPrice: 100_000n },
        { label: "support", price: NOT_FOR_SALE, renewalPrice: 100_000n },
        { label: "admin", price: NOT_FOR_SALE, renewalPrice: 100_000n },
        { label: "dj", price: 250n * USDM, renewalPrice: 250n * USDM },
        { label: "radio", price: 90n * USDM, renewalPrice: 180n * USDM },
      ],
    });
    const harborNs = sharedNamespaceIdFor("harbor");
    // Set realistic length tiers for harbor (1 char $500/$1000 .. 7 char $5, 8+ char Free/$1)
    await stack.writeReg(0, "setLengthPrices", [
      harborNs,
      [
        { primaryPrice: 500n * USDM, annualRenewalPrice: 1000n * USDM },
        { primaryPrice: 100n * USDM, annualRenewalPrice: 200n * USDM },
        { primaryPrice: 50n * USDM, annualRenewalPrice: 100n * USDM },
        { primaryPrice: 25n * USDM, annualRenewalPrice: 25n * USDM },
        { primaryPrice: 25n * USDM, annualRenewalPrice: 25n * USDM },
        { primaryPrice: 5n * USDM, annualRenewalPrice: 5n * USDM },
        { primaryPrice: 5n * USDM, annualRenewalPrice: 5n * USDM },
        { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 1n * USDM },
      ],
    ]);
    // Gift a sample member handle `nightowl.harbor` to memberA so gift lookup works both ways
    const giftReceipt = await stack.writeReg(0, "gift", [harborNs, "nightowl", memberA]);
    await stack.settle();

    // Seed TLD 2: lights (sales off, wrong Handshake records, unknown count)
    await stack.admitTld({
      tld: "lights",
      authTag: "preview-lights",
      scopeTag: "preview-lights",
      communityId: COMMUNITY_ID,
      salesEnabled: false,
      royaltyBps: 250,
      premiumLabels: [
        { label: ENTRANCE_LABEL, price: NOT_FOR_SALE, renewalPrice: 100_000n },
        { label: "help", price: NOT_FOR_SALE, renewalPrice: 100_000n },
      ],
    });
    const lightsNs = sharedNamespaceIdFor("lights");

    const nowSec = Number(await stack.currentNow());
    const safeInit = await stack.publicClient.getBlock({ blockTag: "safe" });
    const safeNum = Number(safeInit.number);

    claimsDb
      .prepare(
        `INSERT INTO pirate_v4_tlds
        (tld, namespace_id, sort_order, claims_enabled, retired, backfilled_block, updated_at_ms)
        VALUES (?, ?, ?, ?, 0, ?, 0)`,
      )
      .run("harbor", harborNs, 0, 1, String(safeNum));
    // lights intentionally leaves backfilled_block NULL so countsKnown=false (never shown as 0)
    claimsDb
      .prepare(
        `INSERT INTO pirate_v4_tlds
        (tld, namespace_id, sort_order, claims_enabled, retired, backfilled_block, updated_at_ms)
        VALUES (?, ?, ?, ?, 0, NULL, 0)`,
      )
      .run("lights", lightsNs, 1, 0);

    const recordIndexedTip = async (updateHarborBackfill = true) => {
      const safe = await stack.publicClient.getBlock({ blockTag: "safe" });
      const blockNum = Number(safe.number);
      claimsDb
        .prepare(
          `INSERT OR REPLACE INTO pirate_v5_indexed_blocks
          (community_id, chain_id, registry, deployment_block, block_number, block_hash, parent_hash, block_timestamp, indexed_at_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          COMMUNITY_ID,
          31337,
          registryLower,
          deployBlock,
          blockNum,
          safe.hash.toLowerCase(),
          safe.parentHash.toLowerCase(),
          Number(safe.timestamp),
        );
      if (updateHarborBackfill) {
        claimsDb
          .prepare("UPDATE pirate_v4_tlds SET backfilled_block = ? WHERE tld = 'harbor'")
          .run(String(blockNum));
      }
      return safe;
    };

    await recordIndexedTip(true);

    // Record the seeded `nightowl.harbor` token + selected handle for bidirectional gift lookup
    const sampleNameKey = sharedNameKeyFor(harborNs, "nightowl");
    const sampleTokenId = sharedTokenIdFor(sampleNameKey, 1n);
    const expirySec = nowSec + 365 * 86400;
    claimsDb
      .prepare(
        `INSERT INTO pirate_v5_tokens
        (namespace_id, token_id, tld, name_key, label, generation, owner, expires_at, record_version,
         exported, superseded, minted_kind, minted_recipient, minted_payer, minted_block, minted_at_ms, updated_block)
        VALUES (?, ?, 'harbor', ?, 'nightowl', '1', ?, ?, '0', 0, 0, 'gift', ?, ?, ?, 0, ?)`,
      )
      .run(
        harborNs,
        sampleTokenId.toString(),
        sampleNameKey,
        memberA.toLowerCase(),
        expirySec,
        memberA.toLowerCase(),
        operator.toLowerCase(),
        Number(giftReceipt.blockNumber),
        safeNum,
      );
    claimsDb
      .prepare(
        `INSERT INTO pirate_v5_selected_handles
        (community_id, subject_id, author_id, status, tld, namespace_id, label, token_id, generation,
         expected_record_version, chosen_wallet, selection_revision, chosen_at_ms, updated_at_ms, source_request_id)
        VALUES (?, 'member-a', NULL, 'selected', 'harbor', ?, 'nightowl', ?, '1', '0', ?, 1, 1000, 1000, NULL)`,
      )
      .run(COMMUNITY_ID, harborNs, sampleTokenId.toString(), memberA.toLowerCase());

    let lightsHsdMode: LightsHsdMode = "wrong";

    const expectedPlan = (tld: string) => {
      if (tld !== "harbor" && tld !== "lights") return null;
      const ns = `ns1.${tld}.`;
      const nonce = tld === "harbor" ? harborNonce : lightsNonce;
      const ipv4 = tld === "harbor" ? "192.0.2.10" : "203.0.113.7";
      const ipv6 = tld === "harbor" ? "2001:db8::10" : "2001:db8::7";
      return {
        network: "regtest" as const,
        holder,
        controller: operator,
        nonce,
        nameservers: [ns],
        glue: [
          { name: ns, type: "A" as const, address: ipv4 },
          { name: ns, type: "AAAA" as const, address: ipv6 },
        ],
      };
    };

    const dsForZone = (tld: string) =>
      computeDsFromDnskey(`${tld}.`, parseDnskeyString(DNSKEY_STR), 2);

    const hsd: OperatorNamesReadApiOptions["hsd"] = {
      async observeNameBinding(tld: string): Promise<HnsNameBindingObservation> {
        const plan = expectedPlan(tld);
        if (!plan) throw new Error("unknown_tld");
        const binding = formatHnsBindingRecordV5({
          chainId: 31337,
          registry: stack.registry,
          controller: plan.controller,
          holder: plan.holder,
          nonce: plan.nonce,
          expectedNetwork: plan.network,
        });
        const now = Number(await stack.currentNow());
        const ns = plan.nameservers[0]!;
        const ds = dsForZone(tld);
        const base: HnsNameBindingObservation = {
          tld,
          network: "regtest",
          chainHeight: 120,
          bestBlockHash: COMMUNITY_ID,
          blockTimeSeconds: now,
          synced: true,
          nameState: "CLOSED",
          expired: false,
          transferHeight: 0,
          revokedHeight: null,
          renewalPeriodEnd: 1120,
          remainingBlocks: 1000,
          outpoint: `${"01".repeat(32)}:0`,
          holderAddress: holder,
          confirmations: 12,
          covenant: "UPDATE",
          txtRecords: [[binding]],
          nsTargets: [ns],
          glue4: [{ ns, address: plan.glue[0]!.address }],
          glue6: [{ ns, address: plan.glue[1]!.address }],
          dsRecords: [ds],
        };
        if (tld === "harbor" || lightsHsdMode === "ok") return base;
        if (lightsHsdMode === "unknown") throw new Error("hsd_unreachable");
        if (lightsHsdMode === "missing") {
          return { ...base, confirmations: 2, txtRecords: [], dsRecords: [] };
        }
        // "wrong": wrong GLUE4 IP + extra foreign NS (needsSwitch=true) + multiple TXT strings
        return {
          ...base,
          confirmations: 2,
          nsTargets: [ns, "ns1.legacy-host.example."],
          glue4: [{ ns, address: "198.51.100.4" }],
        };
      },
    };

    const pdns: OperatorNamesReadApiOptions["pdns"] = {
      async getZone(name: string) {
        return { status: 200, data: { name, serial: 1, dnssec: true } };
      },
      async getCryptokeys() {
        return [
          {
            id: 1,
            active: true,
            flags: 257,
            keytype: "csk",
            algorithm: "13",
            bits: 256,
            dnskey: DNSKEY_STR,
          },
        ];
      },
    };

    const basePolicyOptions = async (): Promise<Omit<OperatorPolicyOptions, "authenticate" | "isWalletLinked">> => ({
      claimsDbPath,
      policyDbPath,
      communityId: COMMUNITY_ID,
      sourceOptions: await stack.sourceOptions(),
      entranceLabel: (tld) => (tld === "harbor" || tld === "lights" ? ENTRANCE_LABEL : null),
    });

    const syncAllPolicyIndexes = async () => {
      const opts = await basePolicyOptions();
      for (const tld of ["harbor", "lights"]) {
        let res = await syncOperatorPolicyIndex(opts, tld);
        while (!res.snapshotReady) res = await syncOperatorPolicyIndex(opts, tld);
      }
    };
    await syncAllPolicyIndexes();

    const localChain = defineChain({
      id: 31337,
      name: "pirate-v5-local-preview",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const operatorWalletClient = createWalletClient({
      chain: localChain,
      account: stack.accounts.admin,
      transport: http(stack.rpcUrl),
    });

    const authenticate = async () => "operator" as const;
    const isWalletLinked = async (subjectId: string, wallet: Address) =>
      subjectId === "member-a" && getAddress(wallet) === getAddress(memberA);

    const previewInfo = () => ({
      chainId: 31337,
      registry: stack.registry,
      communityId: COMMUNITY_ID,
      operator,
      entranceLabel: ENTRANCE_LABEL,
      sampleMember: {
        handle: "nightowl.harbor",
        wallet: memberA,
      },
      extraTestWallet: memberB,
      lightsHsdMode,
    });

    const httpServer = createServer(async (req, res) => {
      const addr = httpServer.address();
      const port = addr && typeof addr !== "string" ? addr.port : 0;
      const origin = `http://127.0.0.1:${port}`;
      const url = new URL(req.url ?? "/", origin);

      try {
        if (url.pathname === "/api/preview/info" && req.method === "GET") {
          return jsonResponse(res, 200, previewInfo());
        }

        if (url.pathname === "/api/preview/hsd-mode" && req.method === "POST") {
          const raw = await readIncomingBody(req);
          const parsed = JSON.parse(raw.toString("utf8")) as { mode?: string };
          if (!parsed.mode || !["wrong", "missing", "unknown", "ok"].includes(parsed.mode)) {
            return jsonResponse(res, 400, { error: "invalid_hsd_mode" });
          }
          lightsHsdMode = parsed.mode as LightsHsdMode;
          return jsonResponse(res, 200, { lightsHsdMode });
        }

        const claimsMatch = /^\/api\/preview\/tlds\/([^/]+)\/claims-enabled$/.exec(url.pathname);
        if (claimsMatch && req.method === "POST") {
          const tld = parseTldLabel(decodeURIComponent(claimsMatch[1]!));
          if (!tld) return jsonResponse(res, 400, { error: "invalid_tld" });
          const raw = await readIncomingBody(req);
          const parsed = JSON.parse(raw.toString("utf8")) as { claimsEnabled?: unknown };
          if (typeof parsed.claimsEnabled !== "boolean") {
            return jsonResponse(res, 400, { error: "invalid_claims_enabled" });
          }
          const updated = claimsDb
            .prepare("UPDATE pirate_v4_tlds SET claims_enabled=?, updated_at_ms=? WHERE tld=? AND retired=0")
            .run(parsed.claimsEnabled ? 1 : 0, Date.now(), tld);
          if (updated.changes === 0) return jsonResponse(res, 404, { error: "tld_not_found" });
          return jsonResponse(res, 200, { tld, claimsEnabled: parsed.claimsEnabled });
        }

        const setupRecordsMatch = /^\/api\/preview\/setup-records\/([^/]+)$/.exec(url.pathname);
        if (setupRecordsMatch && req.method === "GET") {
          const rawName = decodeURIComponent(setupRecordsMatch[1]!).trim().replace(/^\./u, "").toLowerCase();
          if (rawName !== "dock") {
            return jsonResponse(res, 400, { error: "preview_only_dock", allowed: ["dock"] });
          }
          const ns = "ns1.dock.";
          const binding = formatHnsBindingRecordV5({
            chainId: 31337,
            registry: stack.registry,
            controller: operator,
            holder,
            nonce: dockNonce,
            expectedNetwork: "regtest",
          });
          const ds = formatDsString(dsForZone("dock"));
          return jsonResponse(res, 200, {
            tld: "dock",
            displayTld: "dock",
            recordsStatus: "missing",
            needsSwitch: false,
            confirmations: 0,
            records: [
              { type: "TXT", expected: binding, found: [], status: "missing" },
              { type: "NS", expected: ns, found: [], status: "missing" },
              { type: "GLUE4", expected: `${ns} 198.51.100.20`, found: [], status: "missing" },
              { type: "GLUE6", expected: `${ns} 2001:db8::20`, found: [], status: "missing" },
              { type: "DS", expected: ds, found: [], status: "missing" },
            ],
          });
        }

        if (url.pathname === "/api/preview/sign" && req.method === "POST") {
          const raw = await readIncomingBody(req);
          const body = JSON.parse(raw.toString("utf8")) as {
            tld?: string;
            setClaimsEnabled?: boolean;
            call?: { chainId?: number; from?: string; to?: string; data?: string; value?: string };
          };
          const call = body.call;
          if (
            !call ||
            call.chainId !== 31337 ||
            !call.to ||
            !call.from ||
            !call.data ||
            !isHex(call.data) ||
            getAddress(call.to) !== getAddress(stack.registry) ||
            getAddress(call.from) !== getAddress(operator) ||
            (call.value !== undefined && call.value !== "0")
          ) {
            return jsonResponse(res, 400, { error: "invalid_local_preview_call" });
          }

          const decoded = decodeFunctionData({ abi: sharedRegistryV4Abi, data: call.data });
          const txHash = await operatorWalletClient.sendTransaction({
            to: getAddress(call.to),
            data: call.data,
            value: 0n,
          });
          const receipt = await stack.publicClient.waitForTransactionReceipt({ hash: txHash });
          if (receipt.status !== "success") {
            return jsonResponse(res, 409, { error: "transaction_reverted", transactionHash: txHash });
          }
          await stack.settle();
          const safe = await recordIndexedTip(true);

          // If this was a gift on harbor, record the newly minted token in claims.sqlite so C1a count updates live.
          if (decoded.functionName === "gift" && Array.isArray(decoded.args) && decoded.args.length >= 3) {
            const [nsId, giftLabel, giftRecipient] = decoded.args as [Hex, string, Address];
            const tld = nsId === harborNs ? "harbor" : nsId === lightsNs ? "lights" : null;
            if (tld) {
              const nameKey = sharedNameKeyFor(nsId, giftLabel);
              const existing = claimsDb
                .prepare("SELECT MAX(CAST(generation AS INTEGER)) AS maxGen FROM pirate_v5_tokens WHERE namespace_id=? AND label=?")
                .get(nsId, giftLabel) as { maxGen: number | null } | undefined;
              const nextGen = BigInt((existing?.maxGen ?? 0) + 1);
              const tokenId = sharedTokenIdFor(nameKey, nextGen);
              const currentNow = Number(await stack.currentNow());
              claimsDb
                .prepare(
                  `INSERT OR REPLACE INTO pirate_v5_tokens
                  (namespace_id, token_id, tld, name_key, label, generation, owner, expires_at, record_version,
                   exported, superseded, minted_kind, minted_recipient, minted_payer, minted_block, minted_at_ms, updated_block)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, '0', 0, 0, 'gift', ?, ?, ?, 0, ?)`,
                )
                .run(
                  nsId,
                  tokenId.toString(),
                  tld,
                  nameKey,
                  giftLabel,
                  nextGen.toString(),
                  giftRecipient.toLowerCase(),
                  currentNow + 365 * 86400,
                  giftRecipient.toLowerCase(),
                  operator.toLowerCase(),
                  Number(receipt.blockNumber),
                  Number(safe.number),
                );
            }
          }

          await syncAllPolicyIndexes();

          // Atomically update claims_enabled server-side when requested alongside setSalesEnabled
          // so unmounting/closing the client mid-Confirm can never leave split claims/sales state.
          if (typeof body.setClaimsEnabled === "boolean" && typeof body.tld === "string") {
            const parsedTld = parseTldLabel(body.tld);
            if (parsedTld) {
              claimsDb
                .prepare("UPDATE pirate_v4_tlds SET claims_enabled=?, updated_at_ms=? WHERE tld=? AND retired=0")
                .run(body.setClaimsEnabled ? 1 : 0, Date.now(), parsedTld);
            }
          }

          return jsonResponse(res, 200, {
            transactionHash: txHash,
            blockNumber: receipt.blockNumber.toString(),
            blockHash: receipt.blockHash,
            status: receipt.status,
            method: decoded.functionName,
          });
        }

        if (url.pathname.startsWith("/api/pirate-names/operator/")) {
          const body = await readIncomingBody(req);
          const webReq = toWebRequest(req, origin, body);
          const readOpts: OperatorNamesReadApiOptions = {
            claimsDbPath,
            communityId: COMMUNITY_ID,
            sourceOptions: await stack.sourceOptions(),
            hsd,
            pdns,
            expected: expectedPlan,
            authenticate,
          };
          const readRes = await operatorNamesReadApi(webReq, readOpts);
          if (readRes) return await writeWebResponse(res, readRes);

          const policyOpts: OperatorPolicyOptions = {
            ...(await basePolicyOptions()),
            authenticate,
            isWalletLinked,
          };
          const policyRes = await operatorPolicyApi(webReq, policyOpts);
          if (policyRes) return await writeWebResponse(res, policyRes);

          const surfaceHeader = req.headers["x-preview-surface"];
          const surface = surfaceHeader === "setup" ? "setup" : "manage";
          const writeOpts: OperatorWriteOptions = {
            ...(await basePolicyOptions()),
            authenticate,
            surface,
            plans: sqliteWritePlans(plansDbPath),
          };
          const writeRes = await operatorWriteApi(webReq, writeOpts);
          if (writeRes) return await writeWebResponse(res, writeRes);
        }

        // Static client assets (built SolidJS preview app)
        if (req.method === "GET" || req.method === "HEAD") {
          const defaultEntry = existsSync(join(distDir, "preview.html")) ? "preview.html" : "index.html";
          const rel = url.pathname === "/" ? defaultEntry : url.pathname.replace(/^\/+/, "");
          const safeRel = normalize(rel);
          if (!safeRel.startsWith("..") && !safeRel.includes("/../")) {
            const candidate = join(distDir, safeRel);
            if (existsSync(candidate)) {
              const ext = extname(candidate).toLowerCase();
              const bytes = readFileSync(candidate);
              res.writeHead(200, {
                "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
                "cache-control": "no-store",
              });
              return void res.end(req.method === "HEAD" ? undefined : bytes);
            }
          }
          if (url.pathname === "/") {
            const html = fallbackHtml({
              operator,
              memberWallet: memberA,
              registry: stack.registry,
              sampleHandle: "nightowl.harbor",
            });
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
            return void res.end(req.method === "HEAD" ? undefined : html);
          }
        }

        jsonResponse(res, 404, { error: "not_found" });
      } catch (error) {
        jsonResponse(res, 500, {
          error: "preview_server_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    });

    const requestedPort = options.port ?? 0;
    await new Promise<void>((resolveListen, rejectListen) => {
      httpServer.once("error", rejectListen);
      httpServer.listen(requestedPort, "127.0.0.1", () => resolveListen());
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("failed_to_bind_preview_server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    return {
      baseUrl,
      port: addr.port,
      info: previewInfo,
      close: async () => {
        await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const portArg = process.argv.find((arg) => arg.startsWith("--port="));
  const port = portArg ? Number(portArg.slice("--port=".length)) : 4177;
  const server = await startMemberNamesPreviewServer({ port, buildClientIfMissing: true });
  console.log(`Member Names local preview running at ${server.baseUrl}`);
  console.log(`Sample seeded handle: nightowl.harbor (${server.info().sampleMember.wallet})`);
  console.log(`Local Anvil operator: ${server.info().operator}`);
  console.log("Press Ctrl+C to stop.");
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await server.close();
    process.exit(0);
  };
  // Replace synchronous exit listeners registered by Miniflare during startLocalV4Stack
  // so Anvil and the temporary SQLite directory are always cleaned up before exit.
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
