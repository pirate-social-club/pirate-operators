// Integration tests for Slice 4 (idempotent TLD admission, 30-day refresh, and safe live TLD move):
//  - 8-tier length-price guard (tier 8 MUST be NOT_FOR_SALE; rejects shorter arrays).
//  - Annual renewal price locked before first claim; entrance label (`club`) + reserved/unknown rules
//    written in batches via `setPremiumPrices(..., NOT_FOR_SALE)` BEFORE `attestNamespace` opens the TLD.
//  - Explicitly priced names (`setPremiumPrices`) and wallet-held names (`setReservations`) batched before open.
//  - Idempotent run-twice admission (`status: "already_converged"`, `actions: []` on second run).
//  - 30-day refresh verifies Handshake holder continuity, NS targets, glue IPs, and DNSSEC DS before emitting
//    `refreshNamespace`, refuses on any mismatch, and recovers a lapsed TLD cleanly.
//  - Safe live TLD move (`prepareLiveTldMove`) copies all existing records + `club.<tld>` A/TLSA, verifies
//    every answer on direct query before emitting Handshake UPDATE instructions, and retains rollback snapshot.
//  - CLI defaults to dry-run and refuses mainnet (4326) execution without `--allow-mainnet`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createWalletClient, defineChain, getAddress, http, keccak256, stringToHex, type Address, type Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import {
  computeDnskeyTag,
  computeDsFromDnskey,
  formatDsString,
  type AuthoritativeZoneHealth,
  type DnskeyRecord,
  type ParentChainObservation,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { encodeHnsBech32Address, formatHnsBindingRecordV5 } from "../packages/community-names/hns-binding.ts";
import { DNS_TYPE_CODES, HsdRpcClient, type DnsQueryResult, type QueryDnsType } from "../packages/community-names/hns-regtest-dns.ts";
import { PowerDnsClient, type PowerDnsCryptokey } from "../packages/community-names/pirate-zone-publisher.ts";
import {
  buildSafeLengthPrices,
  buildSafeLengthTiers,
  executePlannedRegistryActions,
  NOT_FOR_SALE,
  observeHsdTldHolder,
  planTldOpenV5,
  planTldRefreshV5,
  prepareLiveTldMove,
  prepareNewTldZone,
  type PlannedRegistryAction,
} from "../packages/community-names/tld-admission.ts";
import { runTldRefreshCycle } from "../services/pirate-tld-refresh-runner.ts";
import type { NamespaceAttestationV5 } from "../packages/community-names/v4-claims.ts";
import { AttestationActionV5, sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";

const ADMISSION_CLI_SCRIPT = fileURLToPath(new URL("../harness/hns-tld-admission-cli.ts", import.meta.url));
const REFRESH_CLI_SCRIPT = fileURLToPath(new URL("../services/pirate-tld-refresh-runner.ts", import.meta.url));

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function makeZoneDnskey(): { dnskey: DnskeyRecord; cryptokey: PowerDnsCryptokey; ds: ReturnType<typeof computeDsFromDnskey> } {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const publicKeyBase64 = raw.toString("base64");
  const dnskey: DnskeyRecord = { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64 };
  const ds = computeDsFromDnskey("testtld.", dnskey, 2);
  return {
    dnskey,
    ds,
    cryptokey: {
      id: 1,
      active: true,
      published: true,
      keytype: "csk",
      flags: 257,
      algorithm: "ECDSAP256SHA256",
      bits: 256,
      dnskey: `257 3 13 ${publicKeyBase64}`,
      ds: [formatDsString(ds)],
    },
  };
}

interface StoredRrset {
  name: string;
  type: string;
  ttl: number;
  records: Array<{ content: string; disabled?: boolean }>;
}

async function startMockPdnsServer(cryptokey: PowerDnsCryptokey): Promise<{
  baseUrl: string;
  zones: Map<string, Map<string, StoredRrset>>;
  close: () => Promise<void>;
}> {
  const zones = new Map<string, Map<string, StoredRrset>>();
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = /^\/api\/v1\/servers\/localhost\/zones(?:\/([^/]+))?(?:\/(cryptokeys|rectify))?$/.exec(url.pathname);
    if (!m) {
      res.writeHead(404).end();
      return;
    }
    const zoneName = m[1] ? decodeURIComponent(m[1]) : undefined;
    const sub = m[2];
    if (!zoneName && req.method === "POST") {
      const payload = JSON.parse(bodyText) as { name: string; rrsets?: StoredRrset[] };
      const map = new Map<string, StoredRrset>();
      for (const rr of payload.rrsets ?? []) map.set(`${rr.name}|${rr.type}`, rr);
      zones.set(payload.name, map);
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: payload.name, name: payload.name }));
      return;
    }
    if (zoneName && !sub && req.method === "GET") {
      const map = zones.get(zoneName);
      if (!map) {
        res.writeHead(404).end(JSON.stringify({ error: "Not Found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ id: zoneName, name: zoneName, kind: "Master", dnssec: true, rrsets: Array.from(map.values()) }),
      );
      return;
    }
    if (zoneName && !sub && req.method === "PATCH") {
      const map = zones.get(zoneName);
      if (!map) {
        res.writeHead(404).end();
        return;
      }
      const payload = JSON.parse(bodyText) as {
        rrsets: Array<{ name: string; type: string; ttl?: number; changetype: "REPLACE" | "DELETE"; records?: Array<{ content: string }> }>;
      };
      for (const rr of payload.rrsets) {
        const key = `${rr.name}|${rr.type}`;
        if (rr.changetype === "DELETE") map.delete(key);
        else map.set(key, { name: rr.name, type: rr.type, ttl: rr.ttl ?? 300, records: rr.records ?? [] });
      }
      res.writeHead(204).end();
      return;
    }
    if (zoneName && sub === "cryptokeys" && req.method === "GET") {
      const fqdn = zoneName.endsWith(".") ? zoneName : `${zoneName}.`;
      const parts = cryptokey.dnskey.trim().split(/\s+/);
      const parsedKey: DnskeyRecord = {
        flags: Number(parts[0]),
        protocol: Number(parts[1]),
        algorithm: Number(parts[2]),
        publicKeyBase64: parts[3]!,
      };
      const zoneDs = computeDsFromDnskey(fqdn, parsedKey, 2);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify([{ ...cryptokey, ds: [formatDsString(zoneDs)] }]),
      );
      return;
    }
    if (zoneName && sub === "rectify" && req.method === "PUT") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: "Rectified" }));
      return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    zones,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections();
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

test("buildSafeLengthPrices guards against the <8-tier, zero-price, rising-price, and >10-tier traps", () => {
  const def = buildSafeLengthPrices();
  assert.equal(def.length, 8);
  assert.equal(def[7], NOT_FOR_SALE);

  const custom = buildSafeLengthPrices(8, [100n, 90n, 80n, 70n, 60n, 50n, 40n]);
  assert.equal(custom.length, 8);
  assert.equal(custom[0], 100n);
  assert.equal(custom[6], 40n);
  assert.equal(custom[7], NOT_FOR_SALE);

  // Closed (NOT_FOR_SALE) lengths are skipped in the monotonicity comparison.
  const withGaps = buildSafeLengthPrices(8, [100n, NOT_FOR_SALE, 80n, NOT_FOR_SALE, 60n, 50n, 40n]);
  assert.equal(withGaps[1], NOT_FOR_SALE);
  assert.equal(withGaps[2], 80n);

  assert.throws(() => buildSafeLengthPrices(8, [100n, 50n]), /expected exactly 7 shorter tiers/);
  assert.throws(() => buildSafeLengthPrices(8, [0n, 0n, 0n, 0n, 0n, 0n, 0n]), /invalid_length_price_value/);
  assert.throws(() => buildSafeLengthPrices(8, [1n, 2n, 3n, 4n, 5n, 6n, 7n]), /invalid_length_prices_order/);
  assert.throws(() => buildSafeLengthPrices(11), /invalid_min_free_label_length/);

  // Paired tiers: separate schedule length (10) from minFreeLabelLength (8), allowing distinct renewals at 8, 9, 10+
  // and non-monotonic renewals, while validating renewal bounds before the NOT_FOR_SALE primary skip.
  const tenTiers = buildSafeLengthTiers({
    minFreeLabelLength: 8,
    defaultAnnualRenewalPrice: 100_000n,
    lengthTiers: [
      { primaryPrice: 500n, annualRenewalPrice: 10n },
      { primaryPrice: 200n, annualRenewalPrice: 20n },
      { primaryPrice: 100n, annualRenewalPrice: 30n },
      { primaryPrice: 50n, annualRenewalPrice: 40n },
      { primaryPrice: 25n, annualRenewalPrice: 50n },
      { primaryPrice: 15n, annualRenewalPrice: 60n },
      { primaryPrice: 10n, annualRenewalPrice: 70n },
      { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 3_000_000n },
      { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 1_000_000n },
      { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 0n },
    ],
  });
  assert.equal(tenTiers.length, 10);
  assert.equal(tenTiers[7]!.annualRenewalPrice, 3_000_000n);
  assert.equal(tenTiers[8]!.annualRenewalPrice, 1_000_000n);
  assert.equal(tenTiers[9]!.annualRenewalPrice, 0n);

  // Closed tier with NOT_FOR_SALE or >uint128.max renewal must be refused!
  assert.throws(
    () =>
      buildSafeLengthTiers({
        minFreeLabelLength: 2,
        defaultAnnualRenewalPrice: 0n,
        lengthTiers: [
          { primaryPrice: 10n, annualRenewalPrice: 1n },
          { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: NOT_FOR_SALE },
        ],
      }),
    /invalid_length_renewal_price_value/,
  );
  assert.throws(
    () =>
      buildSafeLengthTiers({
        minFreeLabelLength: 2,
        defaultAnnualRenewalPrice: 0n,
        lengthTiers: [
          { primaryPrice: 10n, annualRenewalPrice: 1n },
          { primaryPrice: 5n, annualRenewalPrice: 1n },
        ],
      }),
    /invalid_free_tier_primary/,
  );
});

test("Idempotent V5 TLD open locks renewal price, 10 tiers, and special rules atomically; 30-day refresh uses checker quorum", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-tld-admission-");
  try {
    const authHash = keccak256(stringToHex("admission-auth-testtld-v1"));
    const evidenceHash = keccak256(stringToHex("admission-evidence-testtld-v1"));
    const communityId = keccak256(stringToHex("admission-community-1"));
    const installationId = keccak256(stringToHex("admission-install-1"));
    const scopeEvidenceHash = keccak256(stringToHex("admission-scope-ev-1"));
    const nsId = sharedNamespaceIdFor("testtld");

    const { dnskey, ds } = makeZoneDnskey();
    const makeParentAndHealth = (nowSec: number, overrides?: Partial<ParentChainObservation>) => {
      const keyTag = computeDnskeyTag(dnskey);
      const parentObservation: ParentChainObservation = {
        provider: "hsd-test",
        tld: "testtld",
        network: "regtest",
        blockTimeSeconds: nowSec,
        observedAtSeconds: nowSec,
        chainHeight: 1000,
        bestBlockHash: "a".repeat(64),
        synced: true,
        rootExists: true,
        nameState: "CLOSED",
        renewalPeriodEnd: 51_000,
        remainingBlocks: 50_000,
        dsRecords: [ds],
        nsTargets: ["ns1.testtld."],
        glue4: [{ ns: "ns1.testtld.", address: "198.51.100.10" }],
        txtValues: [],
        unparsedRecordTypes: [],
        ...overrides,
      };
      const zoneHealth: AuthoritativeZoneHealth = {
        probedZone: "testtld.",
        probedAddresses: ["198.51.100.10"],
        checkedAtSeconds: nowSec,
        liveDnskeys: [dnskey],
        verifiedDnskeySigners: [dnskey],
        verifiedDnskeySigningKeyTags: [keyTag],
        verifiedSoaSigners: [dnskey],
        verifiedSoaKeyTags: [keyTag],
        verifiedPayloadChecks: [{ name: "testtld.", type: "NS", valid: true, keyTag }],
        dnssecValid: true,
      };
      return { parentObservation, zoneHealth };
    };
    const holderAddress = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x21));
    const goodHnsVerification = async () => ({
      network: "regtest" as const,
      observedHolderAddress: holderAddress,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(Number(await stack.currentNow())),
    });

    const nowOpen = await stack.currentNow();
    const checkerEpoch = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "checkerEpoch",
    })) as bigint;
    const openAtt: NamespaceAttestationV5 = {
      action: AttestationActionV5.Open,
      namespaceId: nsId,
      controller: stack.accounts.admin.address,
      authorizationHash: authHash,
      evidenceHash,
      observedAt: nowOpen,
      validUntil: nowOpen + 30n * 86400n,
      submitBy: nowOpen + 4n * 3600n,
      checkerEpoch,
      expectedRevision: 0n,
    };
    const openSigs = await stack.signAttestation(openAtt);

    const openInput = {
      tld: "testtld",
      controller: stack.accounts.admin.address,
      operator: stack.accounts.operatorB.address,
      payee: stack.accounts.payeeB.address,
      maxPirateFeeBps: 1000,
      annualRenewalPrice: 5_000_000n,
      reservedRenewalPrice: 6_000_000n,
      namespaceClaimLimit: 500n,
      minFreeLabelLength: 8,
      lengthRenewalPrices: [
        50_000_000n,
        25_000_000n,
        15_000_000n,
        10_000_000n,
        8_000_000n,
        7_000_000n,
        6_000_000n,
        5_000_000n, // 8L
        2_000_000n, // 9L
        0n, // 10L+
      ],
      entranceHostname: "club.testtld",
      reservedLabels: ["admin", "ns1"],
      specialNameRules: [
        { label: "specialvip", kind: "reserved" },
        { label: "dutchlot", kind: "dutch_auction", annualRenewalPrice: 25_000_000n },
      ],
      rulesPerBatch: 2,
      attestation: openAtt,
      checkerSignatures: openSigs,
      hnsVerification: await goodHnsVerification(),
      scope: {
        communityId,
        installationId,
        evidenceHash: scopeEvidenceHash,
        submitter: stack.accounts.submitter.address,
        grantSigner: stack.accounts.grantSigner.address,
        totalClaimLimit: 250n,
      },
    };

    // Passing empty-string maxPirateFeeBps MUST throw!
    await assert.rejects(
      () => planTldOpenV5(stack.sourceOptions() as never, { ...openInput, maxPirateFeeBps: "" as unknown as number }),
      /invalid_max_pirate_fee_bps/,
    );

    // 1. Stale safe block waits cleanly instead of failing.
    const baseOpts = await stack.sourceOptions();
    const stalePlan = await planTldOpenV5(
      { ...baseOpts, maxAgeSeconds: 10, now: () => baseOpts.now!() + 500n },
      openInput,
    );
    assert.equal(stalePlan.status, "waiting_fresh_source");
    assert.equal(stalePlan.waitingReason, "stale_state");
    assert.equal(stalePlan.actions.length, 0);

    // 2. CLI guards: refuses missing maxPirateFeeBps, missing checkerUrls, and mainnet (4326) --execute or env keys!
    const baseCliPayload = {
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      maxSourceAgeSeconds: 900,
      checkerUrls: ["http://127.0.0.1:19999"],
      tld: openInput.tld,
      controller: openInput.controller,
      operator: openInput.operator,
      payee: openInput.payee,
      maxPirateFeeBps: openInput.maxPirateFeeBps,
      annualRenewalPrice: openInput.annualRenewalPrice.toString(),
      reservedRenewalPrice: openInput.reservedRenewalPrice.toString(),
      lengthRenewalPrices: openInput.lengthRenewalPrices.map((v) => v.toString()),
      namespaceClaimLimit: openInput.namespaceClaimLimit.toString(),
      scope: { ...openInput.scope, totalClaimLimit: openInput.scope.totalClaimLimit.toString() },
    };
    const { maxPirateFeeBps: _droppedFee, ...withoutFee } = baseCliPayload;
    const missingFeePath = join(tmpDir, "missing-fee.json");
    writeFileSync(missingFeePath, JSON.stringify(withoutFee), "utf8");
    const noFeeRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "open", "--config", missingFeePath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(noFeeRun.status, 0);
    assert.match(noFeeRun.stderr, /maxPirateFeeBps is required/);

    const emptyFeePath = join(tmpDir, "empty-fee.json");
    writeFileSync(emptyFeePath, JSON.stringify({ ...baseCliPayload, maxPirateFeeBps: "" }), "utf8");
    const emptyFeeRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "open", "--config", emptyFeePath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(emptyFeeRun.status, 0);
    assert.match(emptyFeeRun.stderr, /maxPirateFeeBps is required/);

    const noCheckersPath = join(tmpDir, "no-checkers.json");
    writeFileSync(noCheckersPath, JSON.stringify({ ...baseCliPayload, checkerUrls: [] }), "utf8");
    const noCheckersRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "open", "--config", noCheckersPath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(noCheckersRun.status, 0);
    assert.match(noCheckersRun.stderr, /checkerUrls is required/);

    // Review-11 point 2: string "false" for issuanceEnabled/salesEnabled MUST NOT coerce to true, and malformed reservations must fail!
    const strIssuancePath = join(tmpDir, "str-issuance.json");
    writeFileSync(strIssuancePath, JSON.stringify({ ...baseCliPayload, issuanceEnabled: "false" }), "utf8");
    const strIssuanceRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "open", "--config", strIssuancePath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(strIssuanceRun.status, 0);
    assert.match(strIssuanceRun.stderr, /issuanceEnabled must be a boolean/);

    const strSalesPath = join(tmpDir, "str-sales.json");
    writeFileSync(strSalesPath, JSON.stringify({ ...baseCliPayload, salesEnabled: "false" }), "utf8");
    const strSalesRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "open", "--config", strSalesPath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(strSalesRun.status, 0);
    assert.match(strSalesRun.stderr, /salesEnabled must be a boolean/);

    const badResPath = join(tmpDir, "bad-reservations.json");
    writeFileSync(badResPath, JSON.stringify({ ...baseCliPayload, reservations: "invalid" }), "utf8");
    const badResRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "open", "--config", badResPath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(badResRun.status, 0);
    assert.match(badResRun.stderr, /reservations must be an array/);

    const mainnetConfigPath = join(tmpDir, "mainnet.json");
    writeFileSync(
      mainnetConfigPath,
      JSON.stringify({ ...baseCliPayload, source: { ...stack.source, chainId: 4326 } }),
      "utf8",
    );
    const mainnetExecRefusal = spawnSync(
      process.execPath,
      [ADMISSION_CLI_SCRIPT, "open", "--config", mainnetConfigPath, "--execute"],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.notEqual(mainnetExecRefusal.status, 0);
    assert.match(mainnetExecRefusal.stderr, /mainnet_execution_forbidden/);

    const mainnetEnvKeyRefusal = spawnSync(
      process.execPath,
      [ADMISSION_CLI_SCRIPT, "open", "--config", mainnetConfigPath],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, PIRATE_REGISTRY_CONTROLLER_KEY: `0x${"11".repeat(32)}` },
      },
    );
    assert.notEqual(mainnetEnvKeyRefusal.status, 0);
    assert.match(mainnetEnvKeyRefusal.stderr, /mainnet_key_forbidden/);

    // Blocks if HNS continuity fails (e.g. unverified holder).
    const blockedOpen = await planTldOpenV5(await stack.sourceOptions(), {
      ...openInput,
      hnsVerification: {
        network: "regtest",
        observedHolderAddress: null,
        expectedNsTargets: ["ns1.testtld."],
        expectedGlueAddresses: ["198.51.100.10"],
        ...makeParentAndHealth(Number(await stack.currentNow())),
      },
    });
    assert.equal(blockedOpen.status, "blocked");
    assert.ok(blockedOpen.reasons.includes("holder_unverified"));
    assert.equal(blockedOpen.actions.length, 0);

    // 3. Opening is ALWAYS a single transaction: when rulesPerBatch=2 < 5 rules, refuse before sending and say how many fit!
    const oversizedPlan = await planTldOpenV5(await stack.sourceOptions(), {
      ...openInput,
      hnsVerification: await goodHnsVerification(),
    });
    assert.equal(oversizedPlan.status, "blocked");
    assert.equal(oversizedPlan.actions.length, 0);
    assert.ok(
      oversizedPlan.reasons.some((r) => r.includes("too_many_reserved_names") && r.includes("2")),
      `expected too_many_reserved_names naming 2 fitting, got ${oversizedPlan.reasons.join("; ")}`,
    );

    // With default/sufficient rulesPerBatch (50 >= 5 rules), all 5 rules + 10 tiers + scope open atomically in 1 tx!
    const plan1 = await planTldOpenV5(await stack.sourceOptions(), {
      ...openInput,
      rulesPerBatch: 50,
      hnsVerification: await goodHnsVerification(),
    });
    assert.equal(plan1.observedHolderAddress, holderAddress);
    assert.equal(plan1.status, "ready");
    assert.equal(plan1.actions.length, 1);
    assert.equal(plan1.actions[0]!.functionName, "openNamespace");

    // Execute planned actions against Anvil.
    const localChain = defineChain({
      id: 31337,
      name: "pirate-v5-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [stack.rpcUrl] } },
    });
    const submitAction = async (action: PlannedRegistryAction): Promise<Hex> => {
      const account =
        action.callerRole === "operator"
          ? stack.accounts.operatorB
          : stack.accounts.admin;
      const wallet = createWalletClient({ chain: localChain, account, transport: http(stack.rpcUrl) });
      const hash = await wallet.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
      const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      return hash;
    };
    const receipts = await executePlannedRegistryActions(plan1.actions, submitAction);
    assert.equal(receipts.length, plan1.actions.length);
    await stack.settle();

    // Verify on-chain invariants!
    const clubPrice = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [nsId, "club"],
    })) as readonly [boolean, bigint, bigint];
    assert.deepEqual(clubPrice, [true, NOT_FOR_SALE, 6_000_000n]);

    const dutchPrice = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [nsId, "dutchlot"],
    })) as readonly [boolean, bigint, bigint];
    assert.deepEqual(
      dutchPrice,
      [true, NOT_FOR_SALE, 25_000_000n],
      "unknown special rule kind must fail closed as NOT_FOR_SALE with deliberate renewal price",
    );

    const freeQuote8 = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "sailor01"],
    })) as { initialPrice: bigint; issuanceEnabled: boolean; annualRenewalPrice: bigint };
    assert.equal(freeQuote8.initialPrice, 0n);
    assert.equal(freeQuote8.issuanceEnabled, true);
    assert.equal(freeQuote8.annualRenewalPrice, 5_000_000n);

    const freeQuote9 = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "sailor009"],
    })) as { issuanceEnabled: boolean; annualRenewalPrice: bigint };
    assert.equal(freeQuote9.issuanceEnabled, true);
    assert.equal(freeQuote9.annualRenewalPrice, 2_000_000n);

    const freeQuote10 = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "sailor0010"],
    })) as { issuanceEnabled: boolean; annualRenewalPrice: bigint };
    assert.equal(freeQuote10.issuanceEnabled, true);
    assert.equal(freeQuote10.annualRenewalPrice, 0n);

    const clubQuote = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "club"],
    })) as { initialPrice: bigint; issuanceEnabled: boolean; salesEnabled: boolean; annualRenewalPrice: bigint };
    assert.equal(clubQuote.initialPrice, NOT_FOR_SALE);
    assert.equal(clubQuote.issuanceEnabled, false);
    assert.equal(clubQuote.salesEnabled, false);
    assert.equal(clubQuote.annualRenewalPrice, 6_000_000n);

    // 4. Re-planning after open is idempotent (`already_open_matching`, 0 actions).
    const plan2 = await planTldOpenV5(await stack.sourceOptions(), openInput);
    assert.equal(plan2.status, "already_open_matching");
    assert.equal(plan2.actions.length, 0);

    // 5. 30-day V5 Refresh: fresh skips checkers; after 25 days emits refreshNamespace; recovers after > 30d lapse.
    const freshCheck = await planTldRefreshV5(await stack.sourceOptions(), {
      tld: "testtld",
      collectRefreshQuorum: async () => {
        throw new Error("should not query checkers while fresh");
      },
    });
    assert.equal(freshCheck.status, "fresh");
    assert.equal(freshCheck.actions.length, 0);

    const buildRefreshQuorum = async (tag: string) => {
      const nowCur = await stack.currentNow();
      const authLive = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "authority",
        args: [nsId],
      })) as { controller: Address; bindingRevision: bigint };
      const att: NamespaceAttestationV5 = {
        action: AttestationActionV5.Refresh,
        namespaceId: nsId,
        controller: authLive.controller,
        authorizationHash: authHash,
        evidenceHash: keccak256(stringToHex(tag)),
        observedAt: nowCur,
        validUntil: nowCur + 30n * 86400n,
        submitBy: nowCur + 4n * 3600n,
        checkerEpoch,
        expectedRevision: authLive.bindingRevision,
      };
      const sigs = await stack.signAttestation(att);
      return {
        status: "quorum_met" as const,
        digest: keccak256(stringToHex(`digest-${tag}`)),
        attestation: att,
        signers: [stack.accounts.checker1.address, stack.accounts.checker2.address],
        signatures: sigs,
        threshold: 2,
        checkerEpoch,
        refusals: [],
      };
    };

    await stack.testClient.increaseTime({ seconds: 25 * 86400 });
    await stack.settle();
    const refreshPlan = await planTldRefreshV5(await stack.sourceOptions(), {
      tld: "testtld",
      collectRefreshQuorum: () => buildRefreshQuorum("refresh-25d"),
    });
    assert.equal(refreshPlan.status, "refresh_ready");
    assert.equal(refreshPlan.actions.length, 1);
    assert.equal(refreshPlan.actions[0]!.functionName, "refreshNamespace");
    await executePlannedRegistryActions(refreshPlan.actions, submitAction);
    await stack.settle();

    const postRefresh = await planTldRefreshV5(await stack.sourceOptions(), {
      tld: "testtld",
      collectRefreshQuorum: () => buildRefreshQuorum("should-not-run"),
    });
    assert.equal(postRefresh.status, "fresh");

    // 6. Recover a lapsed TLD (> 30 days elapsed) via `refreshNamespace`.
    await stack.testClient.increaseTime({ seconds: 32 * 86400 });
    await stack.settle();
    const lapsedRefresh = await planTldRefreshV5(await stack.sourceOptions(), {
      tld: "testtld",
      collectRefreshQuorum: () => buildRefreshQuorum("refresh-after-lapse"),
    });
    assert.equal(lapsedRefresh.status, "refresh_ready");
    await executePlannedRegistryActions(lapsedRefresh.actions, submitAction);
    await stack.settle();

    const recoveredQuote = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "sailor01"],
    })) as { issuanceEnabled: boolean };
    assert.equal(recoveredQuote.issuanceEnabled, true, "lapsed TLD must reopen cleanly after refreshNamespace");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});

test("Safe live TLD move copies all records + club.<tld>, blocks cutover on mismatch, and retains rollback snapshot", async () => {
  const { dnskey, cryptokey } = makeZoneDnskey();
  const pdnsServer = await startMockPdnsServer(cryptokey);
  try {
    const pdns = new PowerDnsClient({ apiBaseUrl: pdnsServer.baseUrl, apiKey: "move-test-key" });
    const entranceTlsa = `3 1 1 ${"ab".repeat(32)}`;
    const oldHnsResource = {
      records: [
        { type: "NS", ns: "ns1.oldhost.invalid." },
        { type: "GLUE4", ns: "ns1.oldhost.invalid.", address: "198.51.100.5" },
        { type: "TXT", txt: ["v=hns-proof-preserve-me"] },
      ],
    };
    const existingZoneRecords = [
      { name: "www.testtld.", type: "A", ttl: 300, records: ["198.51.100.20"] },
      { name: "testtld.", type: "TXT", ttl: 300, records: ['"v=pirate-site-1"'] },
    ];

    const serveFromPdns = (dropWww: boolean) => async (q: { name: string; type: QueryDnsType }): Promise<DnsQueryResult> => {
      const zone = pdnsServer.zones.get("testtld.");
      const rr = zone?.get(`${q.name}|${q.type}`);
      if (!rr || (dropWww && q.name === "www.testtld.")) {
        return {
          rcode: "NXDOMAIN",
          rcodeNum: 3,
          aa: true,
          tc: false,
          rd: false,
          ad: false,
          cd: false,
          ra: false,
          answers: [],
          authorities: [],
          additionals: [],
        };
      }
      const answers = rr.records.map((r) => {
        if (q.type === "TLSA") {
          const [u, s, m, data] = r.content.split(/\s+/);
          return {
            name: q.name,
            type: DNS_TYPE_CODES.TLSA,
            ttl: rr.ttl,
            rdata: new Uint8Array(),
            canonicalRdata: new Uint8Array(),
            decoded: {
              usage: Number(u),
              selector: Number(s),
              matchingType: Number(m),
              certificateAssociationData: data ?? "",
            },
          };
        }
        if (q.type === "TXT") {
          return {
            name: q.name,
            type: DNS_TYPE_CODES.TXT,
            ttl: rr.ttl,
            rdata: new Uint8Array(),
            canonicalRdata: new Uint8Array(),
            decoded: [r.content.replace(/^"|"$/g, "")],
          };
        }
        return {
          name: q.name,
          type: DNS_TYPE_CODES[q.type],
          ttl: rr.ttl,
          rdata: new Uint8Array(),
          canonicalRdata: new Uint8Array(),
          decoded: r.content,
        };
      });
      return {
        rcode: "NOERROR",
        rcodeNum: 0,
        aa: true,
        tc: false,
        rd: false,
        ad: false,
        cd: false,
        ra: false,
        answers,
        authorities: [],
        additionals: [],
      };
    };

    const moveKeyTag = computeDnskeyTag(dnskey);
    const baseMoveInput = {
      tld: "testtld",
      entranceHostname: "club.testtld",
      entranceIpv4: ["203.0.113.50"],
      entranceTlsaRecords: [entranceTlsa],
      existingZoneRecords,
      oldHnsResource,
      pdns,
      nameservers: ["ns1.testtld."],
      glue: [{ name: "ns1.testtld.", type: "A" as const, address: "203.0.113.10" }],
      newServerEndpoints: [{ host: "127.0.0.1", port: 5353 }],
      probeZoneHealth: async (): Promise<AuthoritativeZoneHealth> => ({
        probedZone: "testtld.",
        probedAddresses: ["203.0.113.10"],
        checkedAtSeconds: Math.floor(Date.now() / 1000),
        liveDnskeys: [dnskey],
        verifiedDnskeySigners: [dnskey],
        verifiedDnskeySigningKeyTags: [moveKeyTag],
        verifiedSoaSigners: [dnskey],
        verifiedSoaKeyTags: [moveKeyTag],
        dnssecValid: true,
      }),
    };

    // 0. Review-2 Point 6 & 7: omitting dryRun defaults to dryRun=true with ZERO PowerDNS writes,
    //    and reports oldServerChecked=false + warnings explicitly!
    const defaultDryRes = await prepareLiveTldMove({
      ...baseMoveInput,
      queryDns: serveFromPdns(false),
    });
    assert.equal(defaultDryRes.dryRun, true);
    assert.equal(defaultDryRes.cutoverReady, false);
    assert.equal(defaultDryRes.oldServerChecked, false);
    assert.ok(defaultDryRes.warnings.some((w) => w.includes("old_server_not_checked")));
    assert.ok(defaultDryRes.warnings.some((w) => w.includes("manual_zone_completeness_required")));
    assert.equal(pdnsServer.zones.size, 0, "default dryRun move must not write any zone to PowerDNS");

    // 1. Point 16: unchecked MX record blocks cutoverReady and is reported explicitly!
    const uncheckedMx = await prepareLiveTldMove({
      ...baseMoveInput,
      dryRun: false,
      existingZoneRecords: [
        ...existingZoneRecords,
        { name: "testtld.", type: "MX", ttl: 300, records: ["10 mail.testtld."] },
      ],
      queryDns: serveFromPdns(false),
    });
    assert.equal(uncheckedMx.cutoverReady, false);
    assert.ok(uncheckedMx.uncheckedRecords.includes("testtld. MX"));

    // 2. If a copied record mismatches on direct query, cutoverReady is FALSE and hnsUpdateInstructions is NULL!
    const blockedMove = await prepareLiveTldMove({
      ...baseMoveInput,
      dryRun: false,
      queryDns: serveFromPdns(true),
    });
    assert.equal(blockedMove.cutoverReady, false);
    assert.equal(blockedMove.hnsUpdateInstructions, null);
    assert.ok(blockedMove.mismatches.some((m) => m.includes("www.testtld.")));
    assert.deepEqual(blockedMove.rollbackSnapshot.oldHnsResource, oldHnsResource);
    assert.deepEqual(blockedMove.requiredReservedLabels, ["club"]);

    // 3. Once every copied record and entrance A + TLSA verify on direct query, cutoverReady is TRUE
    // AND existing Handshake TXT records from oldHnsResource are preserved in hnsUpdateInstructions!
    const readyMove = await prepareLiveTldMove({
      ...baseMoveInput,
      dryRun: false,
      queryDns: serveFromPdns(false),
    });
    assert.equal(readyMove.cutoverReady, true);
    assert.equal(readyMove.mismatches.length, 0);
    assert.equal(readyMove.verifiedRecordCount, 4); // www A, apex TXT, club A, _443._tcp.club TLSA
    assert.ok(readyMove.hnsUpdateInstructions);
    assert.equal(readyMove.hnsUpdateInstructions.tld, "testtld");
    assert.ok(readyMove.hnsUpdateInstructions.records.some((r) => r.type === "NS" && r.ns === "ns1.testtld."));
    assert.ok(readyMove.hnsUpdateInstructions.records.some((r) => r.type === "GLUE4" && r.address === "203.0.113.10"));
    assert.ok(
      readyMove.hnsUpdateInstructions.records.some(
        (r) => r.type === "DS" && r.keyTag === computeDnskeyTag(dnskey),
      ),
    );
    assert.ok(
      readyMove.hnsUpdateInstructions.records.some(
        (r) => r.type === "TXT" && r.txt[0] === "v=hns-proof-preserve-me",
      ),
      "existing HNS TXT records must be preserved in UPDATE instructions",
    );
    assert.deepEqual(readyMove.rollbackSnapshot.oldHnsResource, oldHnsResource);
    assert.equal(readyMove.rollbackSnapshot.copiedZoneRecords.length, 2);

    // Review-3 Item 4 & Review-4 Items 1–2: `prepareNewTldZone` defaults to dryRun (0 DNS writes, omits incomplete hnsRecords
    // until `--execute` produces DS), refuses in-bailiwick NS without glue and foreign-TLD glue, and creates/signs with `--execute`.
    await assert.rejects(
      () =>
        prepareNewTldZone({
          tld: "newsecondtld",
          pdns,
          nameservers: ["ns1.newsecondtld."],
          glue: [],
        }),
      /in_bailiwick_nameserver_requires_glue/,
    );
    await assert.rejects(
      () =>
        prepareNewTldZone({
          tld: "newsecondtld",
          pdns,
          nameservers: ["ns1.newsecondtld."],
          glue: [{ name: "ns1.othertld.", type: "A", address: "203.0.113.10" }],
        }),
      /glue_outside_zone/,
    );
    await assert.rejects(
      () =>
        prepareNewTldZone({
          tld: "newsecondtld",
          pdns,
          nameservers: ["ns1.newsecondtld."],
          glue: [
            { name: "ns1.newsecondtld.", type: "A", address: "203.0.113.10" },
            { name: "ns2.newsecondtld.", type: "A", address: "203.0.113.11" },
          ],
        }),
      /glue_not_in_nameservers/,
    );

    const prepDry = await prepareNewTldZone({
      tld: "newsecondtld",
      pdns,
      nameservers: ["ns1.newsecondtld.", "ns2.external.example."],
      glue: [{ name: "ns1.newsecondtld.", type: "A", address: "203.0.113.10" }],
      reservedLabels: ["admin"],
    });
    assert.equal(prepDry.dryRun, true);
    assert.equal(prepDry.action, "planned");
    assert.equal(pdnsServer.zones.has("newsecondtld."), false, "prepareNewTldZone dry-run must not write to PowerDNS");
    assert.equal(prepDry.hnsRecords, null, "dry-run must omit hnsRecords until --execute produces DS");
    assert.match(prepDry.note ?? "", /--execute/);
    assert.match(prepDry.note ?? "", /DS/);

    const prepExec = await prepareNewTldZone({
      dryRun: false,
      tld: "newsecondtld",
      pdns,
      nameservers: ["ns1.newsecondtld.", "ns2.external.example."],
      glue: [{ name: "ns1.newsecondtld.", type: "A", address: "203.0.113.10" }],
      reservedLabels: ["admin"],
    });
    assert.equal(prepExec.dryRun, false);
    assert.equal(prepExec.action, "created");
    assert.equal(pdnsServer.zones.has("newsecondtld."), true);
    assert.ok(prepExec.hnsRecords, "execute run must emit complete Handshake records including DS");
    assert.ok(prepExec.hnsRecords.some((r) => r.type === "GLUE4" && r.ns === "ns1.newsecondtld." && r.address === "203.0.113.10"));
    assert.ok(prepExec.hnsRecords.some((r) => r.type === "NS" && r.ns === "ns2.external.example."));
    assert.ok(prepExec.hnsRecords.some((r) => r.type === "DS" && r.digestType === 2));

    // Review-10 Finding 7, Review-11 Point 5, and Review-12 Points 2 & 3:
    // `prepareNewTldZone` with a V5 binding ALWAYS requires a live hsd client (refuses hand-supplied holder alone),
    // reads the live holder, compares any supplied holder, preserves an existing nonce on BOTH `valid` and
    // `other_target` records for the same holder and controller, and refuses > 512 bytes BEFORE writing PowerDNS.
    const validBindingHolder = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x33));
    const mainnetBindingHolder = encodeHnsBech32Address("hs", 0, new Uint8Array(32).fill(0xaa));
    const liveHolder = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x88));
    const staleHolder = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x89));
    const existingNonce = "0x11223344556677889900aabbccddeeff";
    const prepRegistry = "0x1111111111111111111111111111111111111111" as Address;
    const prepController = "0x2222222222222222222222222222222222222222" as Address;
    const otherRegistry = "0x9999999999999999999999999999999999999999" as Address;
    const otherController = "0x8888888888888888888888888888888888888888" as Address;
    const existingTxt = formatHnsBindingRecordV5({
      chainId: 31337,
      registry: prepRegistry,
      controller: prepController,
      holder: liveHolder,
      nonce: existingNonce,
      expectedNetwork: "regtest",
    });

    // Review-12 point 2: `prepareNewTldZone` with `binding` and NO `hsd` refuses even when `binding.holder` is supplied!
    await assert.rejects(
      () =>
        prepareNewTldZone({
          dryRun: false,
          tld: "nohsdbind",
          pdns,
          nameservers: ["ns1.nohsdbind."],
          glue: [{ name: "ns1.nohsdbind.", type: "A", address: "203.0.113.10" }],
          binding: {
            chainId: 31337,
            registry: prepRegistry,
            controller: prepController,
            holder: validBindingHolder,
            nonce: "0123456789abcdef0123456789abcdef",
            expectedNetwork: "regtest",
          },
        }),
      /hsd_required/,
    );
    assert.equal(pdnsServer.zones.has("nohsdbind."), false, "refused prepare without hsd must not touch PowerDNS");

    let prepHsdChain: "regtest" | "main" = "regtest";
    let prepHsdHolder = validBindingHolder;
    let prepHsdTxt: string[][] = [];
    const prepBlockHash = "f".repeat(64);
    const prepOwnerHash = "e".repeat(64);
    const prepHsdServer = createServer(async (req, res) => {
      if (req.method === "GET") {
        const m = /^\/coin\/([0-9a-f]{64})\/(\d+)$/.exec(req.url ?? "");
        if (m && m[1] === prepOwnerHash && Number(m[2]) === 0) {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              version: 0,
              height: 992,
              value: 1,
              address: prepHsdHolder,
              covenant: { type: 7, action: "UPDATE", items: [] },
              coinbase: false,
              hash: prepOwnerHash,
              index: 0,
            }),
          );
          return;
        }
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string };
      const ok = (result: unknown) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      if (body.method === "getblockchaininfo") {
        ok({ chain: prepHsdChain, blocks: 1000, bestblockhash: prepBlockHash, verificationprogress: 1, initialblockdownload: false });
      } else if (body.method === "getblockheader") {
        ok({ hash: prepBlockHash, height: 1000, time: Math.floor(Date.now() / 1000) });
      } else if (body.method === "getnameinfo") {
        ok({ info: { state: "CLOSED", transfer: 0, owner: { hash: prepOwnerHash, index: 0 }, stats: { renewalPeriodEnd: 51_000 } } });
      } else if (body.method === "getnameresource") {
        ok({ records: prepHsdTxt.map((txt) => ({ type: "TXT", txt })) });
      } else if (body.method === "gettxout") {
        ok({ bestblock: prepBlockHash, confirmations: 9, value: 1, address: { version: 0, hash: "88".repeat(20), string: prepHsdHolder }, version: 0, coinbase: false });
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => prepHsdServer.listen(0, "127.0.0.1", resolve));
    const prepHsdAddr = prepHsdServer.address();
    assert.ok(prepHsdAddr && typeof prepHsdAddr !== "string");
    const prepHsdUrl = `http://127.0.0.1:${prepHsdAddr.port}`;
    const prepTmpDir = makeTempDir("pirate-prep-cli-");
    try {
      const prepHsdClient = new HsdRpcClient({ nodeUrl: prepHsdUrl, expectedNetwork: "regtest" });
      const prepMainHsdClient = new HsdRpcClient({ nodeUrl: prepHsdUrl, expectedNetwork: "main" });

      const prepWithBindingDry = await prepareNewTldZone({
        tld: "boundtld",
        pdns,
        hsd: prepHsdClient,
        nameservers: ["ns1.boundtld."],
        glue: [{ name: "ns1.boundtld.", type: "A", address: "203.0.113.10" }],
        binding: {
          chainId: 31337,
          registry: prepRegistry,
          controller: prepController,
          holder: validBindingHolder,
          nonce: "0123456789abcdef0123456789abcdef",
          expectedNetwork: "regtest",
        },
      });
      assert.equal(prepWithBindingDry.dryRun, true);
      assert.equal(prepWithBindingDry.mode, "v5_full");
      assert.equal(prepWithBindingDry.observedHolderAddress, validBindingHolder);
      assert.ok(prepWithBindingDry.bindingRecord?.startsWith("names-v5="));
      assert.ok(prepWithBindingDry.authorizationHash);
      assert.ok((prepWithBindingDry.estimatedHnsResourceBytes ?? 0) > 0 && (prepWithBindingDry.estimatedHnsResourceBytes ?? 999) <= 512);
      assert.equal(pdnsServer.zones.has("boundtld."), false);

      const prepWithBindingExec = await prepareNewTldZone({
        dryRun: false,
        tld: "boundtld",
        pdns,
        hsd: prepHsdClient,
        nameservers: ["ns1.boundtld."],
        glue: [{ name: "ns1.boundtld.", type: "A", address: "203.0.113.10" }],
        binding: {
          chainId: 31337,
          registry: prepRegistry,
          controller: prepController,
          holder: validBindingHolder,
          nonce: "0123456789abcdef0123456789abcdef",
          expectedNetwork: "regtest",
        },
      });
      assert.ok(prepWithBindingExec.hnsRecords);
      assert.ok(
        prepWithBindingExec.hnsRecords.some(
          (r) => r.type === "TXT" && r.txt[0] === prepWithBindingExec.bindingRecord,
        ),
        "prepare --execute with binding must include names-v5 TXT alongside delegation and DS",
      );

      // Oversized combined HNS resource (> 512 wire bytes) refuses BEFORE creating any PowerDNS zone!
      prepHsdChain = "main";
      prepHsdHolder = mainnetBindingHolder;
      const manyNameservers = Array.from({ length: 10 }, (_, i) => `very-long-external-nameserver-host-${i}.delegation-provider.example.`);
      await assert.rejects(
        () =>
          prepareNewTldZone({
            dryRun: false,
            tld: "toobigtld",
            pdns,
            hsd: prepMainHsdClient,
            nameservers: manyNameservers,
            glue: [],
            binding: {
              chainId: 4326,
              registry: prepRegistry,
              controller: prepController,
              holder: mainnetBindingHolder,
              nonce: "0123456789abcdef0123456789abcdef",
              expectedNetwork: "main",
            },
          }),
        /hns_resource_too_large/,
      );
      assert.equal(pdnsServer.zones.has("toobigtld."), false, "oversized HNS resource must refuse before touching PowerDNS");

      prepHsdChain = "regtest";
      prepHsdHolder = liveHolder;

      // 1. CLI without `binding` refuses by default (V5 prepare requires binding + hsd).
      const noBindingCfg = join(prepTmpDir, "no-binding.json");
      writeFileSync(
        noBindingCfg,
        JSON.stringify({
          tld: "nobindtld",
          pdns: { apiBaseUrl: pdnsServer.baseUrl, apiKey: "move-test-key" },
          nameservers: ["ns1.nobindtld."],
          glue: [{ name: "ns1.nobindtld.", type: "A", address: "203.0.113.10" }],
        }),
      );
      const noBindingCli = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "prepare", "--config", noBindingCfg], {
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.notEqual(noBindingCli.status, 0);
      assert.match(noBindingCli.stderr, /V5 prepare requires config\.binding/);

      // 2. Explicit `--dns-only` produces clearly marked `mode: "dns_only"` output without a binding record.
      const dnsOnlyCli = spawnSync(
        process.execPath,
        [ADMISSION_CLI_SCRIPT, "prepare", "--config", noBindingCfg, "--dns-only"],
        { encoding: "utf8", timeout: 15_000 },
      );
      assert.equal(dnsOnlyCli.status, 0, dnsOnlyCli.stderr);
      const dnsOnlyParsed = JSON.parse(dnsOnlyCli.stdout) as { mode: string; bindingRecord?: string };
      assert.equal(dnsOnlyParsed.mode, "dns_only");
      assert.equal(dnsOnlyParsed.bindingRecord, undefined);

      // 3. Stale supplied `binding.holder` MUST fail against the live hsd holder (even though syntactically valid Bech32!).
      await assert.rejects(
        () =>
          prepareNewTldZone({
            tld: "livetld",
            pdns,
            hsd: prepHsdClient,
            nameservers: ["ns1.livetld."],
            glue: [{ name: "ns1.livetld.", type: "A", address: "203.0.113.10" }],
            binding: {
              chainId: 31337,
              registry: prepRegistry,
              controller: prepController,
              holder: staleHolder,
              expectedNetwork: "regtest",
            },
          }),
        /holder_mismatch/,
      );

      // 4. Existing valid `names-v5=` record on chain for the SAME holder + controller -> KEEP its nonce!
      prepHsdTxt = [[existingTxt]];
      const reused = await prepareNewTldZone({
        tld: "livetld",
        pdns,
        hsd: prepHsdClient,
        nameservers: ["ns1.livetld."],
        glue: [{ name: "ns1.livetld.", type: "A", address: "203.0.113.10" }],
        binding: {
          chainId: 31337,
          registry: prepRegistry,
          controller: prepController,
          holder: liveHolder,
          expectedNetwork: "regtest",
        },
      });
      assert.equal(reused.mode, "v5_full");
      assert.equal(reused.observedHolderAddress, liveHolder);
      assert.equal(reused.reusedExistingNonce, true);
      assert.equal(reused.bindingNonce, existingNonce);
      assert.equal(reused.bindingRecord, existingTxt);

      // Passing a DIFFERENT nonce when an active record already exists for the same holder + controller refuses!
      await assert.rejects(
        () =>
          prepareNewTldZone({
            tld: "livetld",
            pdns,
            hsd: prepHsdClient,
            nameservers: ["ns1.livetld."],
            glue: [{ name: "ns1.livetld.", type: "A", address: "203.0.113.10" }],
            binding: {
              chainId: 31337,
              registry: prepRegistry,
              controller: prepController,
              nonce: "ffeeddccbbaa00998877665544332211",
              expectedNetwork: "regtest",
            },
          }),
        /binding_nonce_conflict/,
      );

      // 5. Review-12 point 3: If the existing record has the same holder & controller but another chain or registry
      //    (`other_target`), KEEP its nonce so fixing a chain/registry typo restores the original binding hash!
      const wrongChainTxt = formatHnsBindingRecordV5({
        chainId: 999999,
        registry: prepRegistry,
        controller: prepController,
        holder: liveHolder,
        nonce: existingNonce,
        expectedNetwork: "regtest",
      });
      prepHsdTxt = [[wrongChainTxt]];
      const fixedChain = await prepareNewTldZone({
        tld: "livetld",
        pdns,
        hsd: prepHsdClient,
        nameservers: ["ns1.livetld."],
        glue: [{ name: "ns1.livetld.", type: "A", address: "203.0.113.10" }],
        binding: {
          chainId: 31337,
          registry: prepRegistry,
          controller: prepController,
          expectedNetwork: "regtest",
        },
      });
      assert.equal(fixedChain.reusedExistingNonce, true);
      assert.equal(fixedChain.bindingNonce, existingNonce);
      assert.equal(fixedChain.bindingRecord, existingTxt);
      assert.equal(fixedChain.authorizationHash, reused.authorizationHash);

      const wrongRegistryTxt = formatHnsBindingRecordV5({
        chainId: 31337,
        registry: otherRegistry,
        controller: prepController,
        holder: liveHolder,
        nonce: existingNonce,
        expectedNetwork: "regtest",
      });
      prepHsdTxt = [[wrongRegistryTxt]];
      const fixedRegistry = await prepareNewTldZone({
        tld: "livetld",
        pdns,
        hsd: prepHsdClient,
        nameservers: ["ns1.livetld."],
        glue: [{ name: "ns1.livetld.", type: "A", address: "203.0.113.10" }],
        binding: {
          chainId: 31337,
          registry: prepRegistry,
          controller: prepController,
          expectedNetwork: "regtest",
        },
      });
      assert.equal(fixedRegistry.reusedExistingNonce, true);
      assert.equal(fixedRegistry.bindingNonce, existingNonce);
      assert.equal(fixedRegistry.bindingRecord, existingTxt);
      assert.equal(fixedRegistry.authorizationHash, reused.authorizationHash);
      await assert.rejects(
        () =>
          prepareNewTldZone({
            tld: "livetld",
            pdns,
            hsd: prepHsdClient,
            nameservers: ["ns1.livetld."],
            glue: [{ name: "ns1.livetld.", type: "A", address: "203.0.113.10" }],
            binding: {
              chainId: 31337,
              registry: prepRegistry,
              controller: prepController,
              nonce: "ffeeddccbbaa00998877665544332211",
              expectedNetwork: "regtest",
            },
          }),
        /binding_nonce_conflict/,
      );

      // Different controller on an existing record does NOT reuse the old controller's nonce.
      const diffCtrlTxt = formatHnsBindingRecordV5({
        chainId: 999999,
        registry: otherRegistry,
        controller: otherController,
        holder: liveHolder,
        nonce: existingNonce,
        expectedNetwork: "regtest",
      });
      prepHsdTxt = [[diffCtrlTxt]];
      const freshForNewCtrl = await prepareNewTldZone({
        tld: "livetld",
        pdns,
        hsd: prepHsdClient,
        nameservers: ["ns1.livetld."],
        glue: [{ name: "ns1.livetld.", type: "A", address: "203.0.113.10" }],
        binding: {
          chainId: 31337,
          registry: prepRegistry,
          controller: prepController,
          expectedNetwork: "regtest",
        },
      });
      assert.equal(freshForNewCtrl.reusedExistingNonce, false);
      assert.notEqual(freshForNewCtrl.bindingNonce, existingNonce);
    } finally {
      rmSync(prepTmpDir, { recursive: true, force: true });
      await new Promise<void>((r) => prepHsdServer.close(() => r()));
    }
  } finally {
    await pdnsServer.close();
  }
});

test("Review Points 3, 10, 18, 19: tip-bracketed HNS owner address survives RENEW, refresh runner CLI refuses mainnet execute, RPC error does not look unregistered", async () => {
  let currentTxHash = "a".repeat(64);
  let currentVout = 0;
  let currentAddress = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x41));
  const blockHash = "d".repeat(64);
  const hsdServer = createServer(async (req, res) => {
    // Real hsd REST endpoint `GET /coin/:hash/:index` supplies covenant, height, address, hash, index.
    if (req.method === "GET") {
      const m = /^\/coin\/([0-9a-f]{64})\/(\d+)$/.exec(req.url ?? "");
      if (m && m[1] === currentTxHash && Number(m[2]) === currentVout) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            version: 0,
            height: 1000 - 9 + 1,
            value: 1,
            address: currentAddress,
            covenant: { type: 7, action: "UPDATE", items: [] },
            coinbase: false,
            hash: currentTxHash,
            index: currentVout,
          }),
        );
        return;
      }
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
    const ok = (result: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    if (body.method === "getblockchaininfo") {
      ok({ chain: "regtest", blocks: 1000, bestblockhash: blockHash, verificationprogress: 1, initialblockdownload: false });
      return;
    }
    if (body.method === "getblockheader") {
      ok({ hash: blockHash, height: 1000, time: Math.floor(Date.now() / 1000) });
      return;
    }
    if (body.method === "getnameinfo") {
      ok({
        info: {
          state: "CLOSED",
          transfer: 0,
          owner: { hash: currentTxHash, index: currentVout },
          stats: { renewalPeriodEnd: 51_000 },
        },
      });
      return;
    }
    if (body.method === "getnameresource") {
      ok({ records: [] });
      return;
    }
    if (body.method === "gettxout") {
      // Real hsd gettxout omits covenant (hsd/lib/node/rpc.js:947-960).
      ok({
        bestblock: blockHash,
        confirmations: 9,
        value: 1,
        address: { version: 0, hash: "11".repeat(20), string: currentAddress },
        version: 0,
        coinbase: false,
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => hsdServer.listen(0, "127.0.0.1", resolve));
  const hsdAddr = hsdServer.address();
  assert.ok(hsdAddr && typeof hsdAddr !== "string");
  const hsdUrl = `http://127.0.0.1:${hsdAddr.port}`;

  const tmpDir = makeTempDir("pirate-refresh-cli-");
  const stack = await startLocalV4Stack();
  try {
    const hsdClient = new HsdRpcClient({ nodeUrl: hsdUrl, expectedNetwork: "regtest" });
    const holderBeforeRenew = await observeHsdTldHolder(hsdClient, "testtld");
    assert.ok(holderBeforeRenew);
    assert.equal(holderBeforeRenew.holderAddress, currentAddress);
    assert.equal(holderBeforeRenew.holderId, currentAddress);

    // Simulate Handshake RENEW / UPDATE: brand-new owner UTXO hash & vout, SAME bech32 owner address!
    currentTxHash = "b".repeat(64);
    currentVout = 2;
    const holderAfterRenew = await observeHsdTldHolder(hsdClient, "testtld");
    assert.ok(holderAfterRenew);
    assert.equal(holderAfterRenew.holderId, holderBeforeRenew.holderId, "RENEW/UPDATE must preserve holderId");

    // Simulate Handshake TRANSFER + FINALIZE to a different bech32 address: holderId MUST change!
    currentTxHash = "c".repeat(64);
    currentVout = 0;
    currentAddress = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(0x42));
    const holderAfterTransfer = await observeHsdTldHolder(hsdClient, "testtld");
    assert.ok(holderAfterTransfer);
    assert.notEqual(holderAfterTransfer.holderId, holderBeforeRenew.holderId, "TRANSFER must change holderId");

    // 2. Refresh runner CLI refuses --execute on mainnet (4326) and runTldRefreshCycle enforces it too.
    const mainnetSource = { ...stack.source, chainId: 4326 as const };
    const cfgPath = join(tmpDir, "refresh-mainnet.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mode: "once",
        intervalSeconds: 300,
        rpcUrl: stack.rpcUrl,
        source: mainnetSource,
        maxSourceAgeSeconds: 900,
        checkerUrls: ["http://127.0.0.1:19999"],
        tlds: [{ tld: "testtld" }],
      }),
    );
    const cliMainnet = spawnSync(process.execPath, [REFRESH_CLI_SCRIPT, "--config", cfgPath, "--once", "--execute"], {
      encoding: "utf8",
    });
    assert.notEqual(cliMainnet.status, 0);
    assert.match(cliMainnet.stderr, /mainnet_execution_forbidden/);

    await assert.rejects(
      () =>
        runTldRefreshCycle({
          config: {
            mode: "once",
            intervalSeconds: 300,
            rpcUrl: stack.rpcUrl,
            source: mainnetSource,
            expectedSourceSha256: stack.expectedSourceSha256,
            maxSourceAgeSeconds: 900,
            checkerUrls: ["http://127.0.0.1:19999"],
            tlds: [{ tld: "testtld" }],
          },
          execute: true,
        }),
      /mainnet_execution_forbidden/,
    );

    // 3. RPC read failure on `authority()` rethrows instead of claiming the TLD is unregistered.
    const failingRpc = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "upstream backend unavailable" } }),
      );
    });
    await new Promise<void>((resolve) => failingRpc.listen(0, "127.0.0.1", resolve));
    const fAddr = failingRpc.address();
    assert.ok(fAddr && typeof fAddr !== "string");
    const nsId = sharedNamespaceIdFor("testtld");
    const nowBig = await stack.currentNow();
    const att: NamespaceAttestationV5 = {
      action: AttestationActionV5.Open,
      namespaceId: nsId,
      controller: stack.accounts.admin.address,
      authorizationHash: keccak256(stringToHex("p19-auth")),
      evidenceHash: keccak256(stringToHex("p19-ev")),
      observedAt: nowBig,
      validUntil: nowBig + 30n * 86400n,
      submitBy: nowBig + 4n * 3600n,
      checkerEpoch: 1n,
      expectedRevision: 0n,
    };
    const sigs = await stack.signAttestation(att);
    try {
      await assert.rejects(
        () =>
          planTldOpenV5(
            {
              source: stack.source,
              expectedSourceSha256: stack.expectedSourceSha256,
              rpcUrl: `http://127.0.0.1:${fAddr.port}`,
              maxAgeSeconds: 900,
              rpcRetry: { maxRetries: 0, attemptTimeoutMs: 500, initialBackoffMs: 0, maxBackoffMs: 0, maxTotalMs: 1000 },
            },
            {
              tld: "testtld",
              controller: stack.accounts.admin.address,
              operator: stack.accounts.operatorB.address,
              payee: stack.accounts.payeeB.address,
              maxPirateFeeBps: 1000,
              annualRenewalPrice: 5_000_000n,
              namespaceClaimLimit: 500n,
              minFreeLabelLength: 8,
              attestation: att,
              checkerSignatures: sigs,
            },
          ),
        /rpc_error|upstream|unavailable|source/i,
      );
    } finally {
      await new Promise<void>((r) => failingRpc.close(() => r()));
    }

    // 4. Point 18: immediately after `openNamespace` before extra safe blocks mine, re-planning returns `pending_finality`
    //    or `already_open_matching` with ZERO actions (never repeats `openNamespace`).
    const adminWallet = createWalletClient({
      account: stack.accounts.admin,
      chain: defineChain({
        id: 31337,
        name: "Anvil",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [stack.rpcUrl] } },
      }),
      transport: http(stack.rpcUrl),
    });
    const p18Input = {
      tld: "testtld",
      controller: stack.accounts.admin.address,
      operator: stack.accounts.operatorB.address,
      payee: stack.accounts.payeeB.address,
      maxPirateFeeBps: 1000,
      annualRenewalPrice: 5_000_000n,
      namespaceClaimLimit: 500n,
      minFreeLabelLength: 8,
      shorterTierPrices: [100_000_000n, 50_000_000n, 20_000_000n, 10_000_000n, 5_000_000n, 2_000_000n, 1_000_000n],
      entranceHostname: "club.testtld",
      reservedLabels: ["xn--qg8h"],
      attestation: att,
      checkerSignatures: sigs,
    };
    const initialPlan = await planTldOpenV5(await stack.sourceOptions(), p18Input);
    assert.equal(initialPlan.status, "ready");
    assert.equal(initialPlan.actions.length, 1);
    await executePlannedRegistryActions(initialPlan.actions, async (action) => {
      const hash = await adminWallet.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
      await stack.publicClient.waitForTransactionReceipt({ hash });
      return hash;
    });

    const immediateReplan = await planTldOpenV5(await stack.sourceOptions(), p18Input);
    assert.ok(
      immediateReplan.status === "pending_finality" || immediateReplan.status === "already_open_matching",
      `expected pending_finality or already_open_matching, got ${immediateReplan.status}`,
    );
    assert.equal(immediateReplan.actions.length, 0, "must never repeat openNamespace immediately after execute");
  } finally {
    await new Promise<void>((r) => hsdServer.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});
