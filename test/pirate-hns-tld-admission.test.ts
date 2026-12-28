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
import { DNS_TYPE_CODES, HsdRpcClient, type DnsQueryResult, type QueryDnsType } from "../packages/community-names/hns-regtest-dns.ts";
import { PowerDnsClient, type PowerDnsCryptokey } from "../packages/community-names/pirate-zone-publisher.ts";
import {
  buildSafeLengthPrices,
  buildSafeLengthTiers,
  executePlannedRegistryActions,
  NOT_FOR_SALE,
  observeHsdTldHolder,
  planTldAdmission,
  planTldRefresh,
  prepareLiveTldMove,
  prepareNewTldZone,
  type PlannedRegistryAction,
} from "../packages/community-names/tld-admission.ts";
import { runTldRefreshCycle } from "../services/pirate-tld-refresh-runner.ts";
import { sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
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

test("Idempotent TLD admission locks renewal price, 8 tiers, and batched special rules before opening; 30-day refresh checks holder, NS, glue, and DNSSEC", { timeout: 60_000 }, async () => {
  const stack = await startLocalV4Stack();
  const tmpDir = makeTempDir("pirate-tld-admission-");
  try {
    const authHash = keccak256(stringToHex("admission-auth-testtld-v1"));
    const evidenceHash = keccak256(stringToHex("admission-evidence-testtld-v1"));
    const communityId = keccak256(stringToHex("admission-community-1"));
    const installationId = keccak256(stringToHex("admission-install-1"));
    const scopeEvidenceHash = keccak256(stringToHex("admission-scope-ev-1"));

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
    const holderAddress = "rs1qtesttldholderaddress0000000000000000000";
    const goodHnsVerification = async () => ({
      network: "regtest" as const,
      observedHolderAddress: holderAddress,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(Number(await stack.currentNow())),
    });

    const admissionInput = {
      tld: "testtld",
      operator: stack.accounts.operatorB.address,
      payee: stack.accounts.payeeB.address,
      pirateFeeBps: 1000,
      maxAuthorityLifetimeSeconds: 30n * 86400n,
      attestationLifetimeSeconds: 30n * 86400n,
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
        // Unknown kind in open list must fail closed as NOT_FOR_SALE on-chain with its deliberate renewal!
        { label: "dutchlot", kind: "dutch_auction", annualRenewalPrice: 25_000_000n },
      ],
      rulesPerBatch: 2,
      hnsVerification: await goodHnsVerification(),
      authorizationHash: authHash,
      evidenceHash,
      scope: {
        communityId,
        installationId,
        controller: stack.accounts.admin.address,
        evidenceHash: scopeEvidenceHash,
        submitter: stack.accounts.submitter.address,
        grantSigner: stack.accounts.grantSigner.address,
        totalClaimLimit: 250n,
      },
    };

    // Review-2 Point 6 & 11: Omitting hnsVerification or passing pirateFeeBps: "" MUST throw!
    await assert.rejects(
      () => planTldAdmission(stack.sourceOptions() as never, { ...admissionInput, hnsVerification: undefined as never }),
      /hns_verification_required/,
    );
    await assert.rejects(
      () => planTldAdmission(stack.sourceOptions() as never, { ...admissionInput, pirateFeeBps: "" as unknown as number }),
      /invalid_pirate_fee_bps/,
    );

    // 1. Stale safe block waits cleanly instead of failing.
    const baseOpts = await stack.sourceOptions();
    const stalePlan = await planTldAdmission(
      { ...baseOpts, maxAgeSeconds: 10, now: () => baseOpts.now!() + 500n },
      admissionInput,
    );
    assert.equal(stalePlan.status, "waiting_fresh_source");
    assert.equal(stalePlan.waitingReason, "stale_state");
    assert.equal(stalePlan.actions.length, 0);

    // 2. CLI guards: refuses missing pirateFeeBps (Point 5) AND empty-string pirateFeeBps: "" (Review-2 Point 11),
    // refuses admitting without hsd verification (Point 4), and forbids --execute & PIRATE_REGISTRY_ADMIN_KEY on mainnet 4326!
    const missingFeePath = join(tmpDir, "missing-fee.json");
    const baseCliPayload = {
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      maxSourceAgeSeconds: 900,
      ...admissionInput,
      maxAuthorityLifetimeSeconds: admissionInput.maxAuthorityLifetimeSeconds.toString(),
      attestationLifetimeSeconds: admissionInput.attestationLifetimeSeconds.toString(),
      annualRenewalPrice: admissionInput.annualRenewalPrice.toString(),
      reservedRenewalPrice: admissionInput.reservedRenewalPrice.toString(),
      lengthRenewalPrices: admissionInput.lengthRenewalPrices.map((v) => v.toString()),
      namespaceClaimLimit: admissionInput.namespaceClaimLimit.toString(),
      specialNameRules: admissionInput.specialNameRules.map((r) => ({
        label: r.label,
        kind: r.kind,
        ...(r.annualRenewalPrice !== undefined ? { annualRenewalPrice: r.annualRenewalPrice.toString() } : {}),
      })),
      scope: { ...admissionInput.scope, totalClaimLimit: admissionInput.scope.totalClaimLimit.toString() },
    };
    const { pirateFeeBps: _droppedFee, ...withoutFee } = baseCliPayload;
    writeFileSync(missingFeePath, JSON.stringify(withoutFee), "utf8");
    const noFeeRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "admit", "--config", missingFeePath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(noFeeRun.status, 0);
    assert.match(noFeeRun.stderr, /pirateFeeBps is required/);

    const emptyFeePath = join(tmpDir, "empty-fee.json");
    writeFileSync(emptyFeePath, JSON.stringify({ ...baseCliPayload, pirateFeeBps: "" }), "utf8");
    const emptyFeeRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "admit", "--config", emptyFeePath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(emptyFeeRun.status, 0);
    assert.match(emptyFeeRun.stderr, /pirateFeeBps is required/);

    const noHsdPath = join(tmpDir, "no-hsd.json");
    writeFileSync(noHsdPath, JSON.stringify(baseCliPayload), "utf8");
    const noHsdRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "admit", "--config", noHsdPath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(noHsdRun.status, 0);
    assert.match(noHsdRun.stderr, /hsd \{ nodeUrl, expectedNetwork \} is required/);

    // Mainnet (4326) forbids --execute AND forbids PIRATE_REGISTRY_ADMIN_KEY in env (no --allow-mainnet bypass).
    const mainnetConfigPath = join(tmpDir, "mainnet.json");
    writeFileSync(
      mainnetConfigPath,
      JSON.stringify({ ...baseCliPayload, source: { ...stack.source, chainId: 4326 } }),
      "utf8",
    );
    const mainnetExecRefusal = spawnSync(
      process.execPath,
      [ADMISSION_CLI_SCRIPT, "admit", "--config", mainnetConfigPath, "--execute"],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.notEqual(mainnetExecRefusal.status, 0);
    assert.match(mainnetExecRefusal.stderr, /mainnet_execution_forbidden/);

    const mainnetEnvKeyRefusal = spawnSync(
      process.execPath,
      [ADMISSION_CLI_SCRIPT, "admit", "--config", mainnetConfigPath],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, PIRATE_REGISTRY_ADMIN_KEY: `0x${"11".repeat(32)}` },
      },
    );
    assert.notEqual(mainnetEnvKeyRefusal.status, 0);
    assert.match(mainnetEnvKeyRefusal.stderr, /mainnet_admin_key_forbidden/);

    // Point 4: planTldAdmission blocks if HNS verification fails (e.g. unverified holder or wrong NS).
    const blockedAdmit = await planTldAdmission(await stack.sourceOptions(), {
      ...admissionInput,
      hnsVerification: {
        network: "regtest",
        observedHolderAddress: null,
        expectedNsTargets: ["ns1.testtld."],
        expectedGlueAddresses: ["198.51.100.10"],
        ...makeParentAndHealth(Number(await stack.currentNow())),
      },
    });
    assert.equal(blockedAdmit.status, "blocked");
    assert.ok(blockedAdmit.reasons.includes("holder_unverified"));
    assert.equal(blockedAdmit.actions.length, 0);

    // 3. Plan admission with passing HNS verification and verify exact ordering: special rules BEFORE attestNamespace!
    const plan1 = await planTldAdmission(await stack.sourceOptions(), {
      ...admissionInput,
      hnsVerification: await goodHnsVerification(),
    });
    assert.equal(plan1.observedHolderAddress, holderAddress);
    assert.equal(plan1.status, "ready");
    const fnNames = plan1.actions.map((a) => a.functionName);
    assert.equal(fnNames[0], "registerNamespace");
    assert.equal(fnNames[1], "setLengthPrices");
    const firstAttestIdx = fnNames.indexOf("attestNamespace");
    const lastPremiumIdx = fnNames.lastIndexOf("setPremiumPrices");
    assert.ok(lastPremiumIdx > 1 && lastPremiumIdx < firstAttestIdx, "setPremiumPrices must run in batches before attestNamespace");
    assert.ok(fnNames.filter((n) => n === "setPremiumPrices").length >= 3, "rulesPerBatch=2 must split 5 reserved/special labels into 3 batches");
    assert.equal(fnNames.at(-1), "authorizeScope");

    // Execute planned actions against Anvil.
    const localChain = defineChain({
      id: 31337,
      name: "pirate-v4-local",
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
    const nsId = sharedNamespaceIdFor("testtld");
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

    const specialVipPrice = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [nsId, "specialvip"],
    })) as readonly [boolean, bigint, bigint];
    assert.deepEqual(specialVipPrice, [true, NOT_FOR_SALE, 6_000_000n]);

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
    })) as { initialPrice: bigint; issuanceEnabled: boolean; annualRenewalPrice: bigint };
    assert.equal(freeQuote9.issuanceEnabled, true);
    assert.equal(freeQuote9.annualRenewalPrice, 2_000_000n);

    const freeQuote10 = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "sailor0010"],
    })) as { initialPrice: bigint; issuanceEnabled: boolean; annualRenewalPrice: bigint };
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

    // 4. Running planTldAdmission a SECOND time is a no-op (idempotent!), and Point 14: changing config renewal
    // prices on an already-opened TLD only reports `policyDiffs` without overwriting moderator edits unless forced!
    const plan2 = await planTldAdmission(await stack.sourceOptions(), admissionInput);
    assert.equal(plan2.status, "already_converged");
    assert.equal(plan2.actions.length, 0);

    const updatedLengthRenewals = [...admissionInput.lengthRenewalPrices];
    updatedLengthRenewals[7] = 9_000_000n;
    const openedDiffPlan = await planTldAdmission(await stack.sourceOptions(), {
      ...admissionInput,
      lengthRenewalPrices: updatedLengthRenewals,
      reservedRenewalPrice: 12_000_000n,
    });
    assert.equal(openedDiffPlan.status, "already_converged");
    assert.equal(openedDiffPlan.actions.length, 0, "must not overwrite prices on an already-opened TLD by default");
    assert.ok(openedDiffPlan.policyDiffs.some((d) => d.includes("lengthPrices")));
    assert.ok(openedDiffPlan.policyDiffs.some((d) => d.includes('reserved label "club"')));

    const forcedPlan = await planTldAdmission(await stack.sourceOptions(), {
      ...admissionInput,
      lengthRenewalPrices: updatedLengthRenewals,
      reservedRenewalPrice: 12_000_000n,
      forceUpdateOpenedPolicy: true,
    });
    assert.equal(forcedPlan.status, "ready");
    assert.ok(forcedPlan.actions.some((a) => a.functionName === "setLengthPrices"));
    assert.ok(forcedPlan.actions.some((a) => a.functionName === "setPremiumPrices"));

    // 5. 30-day Refresh verification (Change 4 + Points 3 & 21): holder ADDRESS, NS, glue, DNSSEC, and HNS expiry cap!
    const holderId = holderAddress;
    const now1 = Number(await stack.currentNow());
    const freshCheck = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(now1),
    });
    assert.equal(freshCheck.status, "fresh");
    assert.equal(freshCheck.actions.length, 0);

    // Advance 25 days (5 days remaining < 7-day renew window):
    await stack.testClient.increaseTime({ seconds: 25 * 86400 });
    await stack.settle();
    const now2 = Number(await stack.currentNow());
    const goodObs = makeParentAndHealth(now2);

    // Point 21: refresh MUST NOT exceed the TLD's own Handshake registration remaining blocks (remainingBlocks * 600s)!
    const shortHnsObs = makeParentAndHealth(now2, { remainingBlocks: 2000 }); // 2000 * 600s = 1_200_000s (~13.8 days < 30 days)
    const cappedRefresh = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...shortHnsObs,
    });
    assert.equal(cappedRefresh.status, "refresh_ready");
    assert.equal(cappedRefresh.cappedByHnsRegistration, true);
    assert.ok(BigInt(cappedRefresh.validUntilAfter!) - BigInt(now2) <= 2000n * 600n + 1n);

    // Must block if holder address changed, NS changed, glue disappeared, or DS mismatches!
    const holderChanged = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: "rs1qdifferentholderaddress00000000000000000",
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...goodObs,
    });
    assert.equal(holderChanged.status, "blocked");
    assert.ok(holderChanged.reasons.includes("holder_changed"));

    const nsChanged = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(now2, { nsTargets: ["ns1.evil.invalid."] }),
    });
    assert.equal(nsChanged.status, "blocked");
    assert.ok(nsChanged.reasons.includes("nameserver_changed"));

    const glueMissing = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(now2, { glue4: [{ ns: "ns1.testtld.", address: "203.0.113.99" }] }),
    });
    assert.equal(glueMissing.status, "blocked");
    assert.ok(glueMissing.reasons.includes("glue_missing:198.51.100.10"));

    const dsMismatch = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(now2, { dsRecords: [{ ...ds, digest: "0".repeat(64) }] }),
    });
    assert.equal(dsMismatch.status, "blocked");
    assert.ok(dsMismatch.reasons.includes("parent_ds_mismatch"));

    // With all continuity checks passing, refresh plan emits one `refreshNamespace` action.
    const refreshPlan = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...goodObs,
    });
    assert.equal(refreshPlan.status, "refresh_ready");
    assert.equal(refreshPlan.actions.length, 1);
    assert.equal(refreshPlan.actions[0]!.functionName, "refreshNamespace");

    await executePlannedRegistryActions(refreshPlan.actions, submitAction);
    await stack.settle();

    // Re-running refresh immediately is idempotent (`status: "fresh"`).
    const postRefresh = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(Number(await stack.currentNow())),
    });
    assert.equal(postRefresh.status, "fresh");

    // 6. Recover a lapsed TLD (> 30 days elapsed) via `refreshNamespace`.
    await stack.testClient.increaseTime({ seconds: 32 * 86400 });
    await stack.settle();
    const lapsedRefresh = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: holderId,
      expectedNsTargets: ["ns1.testtld."],
      expectedGlueAddresses: ["198.51.100.10"],
      ...makeParentAndHealth(Number(await stack.currentNow())),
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
  } finally {
    await pdnsServer.close();
  }
});

test("Review Points 3, 10, 18, 19, 20: HNS owner address survives RENEW, refresh runner CLI refuses mainnet execute, RPC error does not look unregistered, and already-owned reserved label is reported", async () => {
  // 1. Point 3: Mock hsd JSON-RPC proving holderId is the bech32 owner address (unchanged across RENEW UTXO change, changed on TRANSFER).
  let currentTxHash = "a".repeat(64);
  let currentVout = 0;
  let currentAddress = "hs1qcommunityowner0000000000000000000000000";
  const hsdServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
    const ok = (result: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    if (body.method === "getnameinfo") {
      ok({
        info: {
          state: "CLOSED",
          owner: { hash: currentTxHash, index: currentVout },
        },
      });
      return;
    }
    if (body.method === "gettxout") {
      // Real hsd lib/node/rpc.js shape: address is `{ version, hash, string }` (addrToJSON).
      ok({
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
    currentAddress = "hs1qbuyernewowner00000000000000000000000000";
    const holderAfterTransfer = await observeHsdTldHolder(hsdClient, "testtld");
    assert.ok(holderAfterTransfer);
    assert.notEqual(holderAfterTransfer.holderId, holderBeforeRenew.holderId, "TRANSFER must change holderId");

    // 2. Point 10: Refresh runner CLI refuses --execute on mainnet (4326) and runTldRefreshCycle enforces it too.
    const mainnetSource = { ...stack.source, chainId: 4326 as const };
    const cfgPath = join(tmpDir, "refresh-mainnet.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mode: "once",
        intervalSeconds: 3600,
        rpcUrl: stack.rpcUrl,
        source: mainnetSource,
        maxSourceAgeSeconds: 900,
        hsd: { nodeUrl: hsdUrl, expectedNetwork: "main" },
        tlds: [
          {
            tld: "testtld",
            expectedAuthorizationHash: keccak256(stringToHex("auth")),
            expectedHolderAddress: currentAddress,
            expectedNsTargets: ["ns1.testtld."],
            expectedGlueAddresses: ["198.51.100.10"],
            authorityEndpoints: [{ host: "127.0.0.1", port: 5353 }],
          },
        ],
      }),
    );
    const cliMainnet = spawnSync(process.execPath, [REFRESH_CLI_SCRIPT, "--config", cfgPath, "--once", "--execute"], {
      encoding: "utf8",
    });
    assert.notEqual(cliMainnet.status, 0);
    assert.match(cliMainnet.stderr, /mainnet_execution_forbidden|mainnet_execute_forbidden/);

    await assert.rejects(
      () =>
        runTldRefreshCycle({
          config: {
            mode: "once",
            intervalSeconds: 3600,
            rpcUrl: stack.rpcUrl,
            source: mainnetSource,
            expectedSourceSha256: stack.expectedSourceSha256,
            maxSourceAgeSeconds: 900,
            hsd: { nodeUrl: hsdUrl, expectedNetwork: "main" },
            tlds: [
              {
                tld: "testtld",
                expectedAuthorizationHash: keccak256(stringToHex("auth")),
                expectedHolderAddress: currentAddress,
                expectedNsTargets: ["ns1.testtld."],
                expectedGlueAddresses: ["198.51.100.10"],
                authorityEndpoints: [{ host: "127.0.0.1", port: 5353 }],
              },
            ],
          },
          execute: true,
        }),
      /mainnet_execution_forbidden/,
    );

    const p20Scope = {
      communityId: keccak256(stringToHex("p20-comm")),
      installationId: keccak256(stringToHex("p20-inst")),
      controller: stack.accounts.admin.address,
      evidenceHash: keccak256(stringToHex("p20-scope-ev")),
      submitter: stack.accounts.submitter.address,
      grantSigner: stack.accounts.grantSigner.address,
      totalClaimLimit: 100n,
    };

    const { dnskey: p20Key, ds: p20Ds } = makeZoneDnskey();
    const makeP20HnsVerification = async () => {
      const nowSec = Number(await stack.currentNow());
      const keyTag = computeDnskeyTag(p20Key);
      return {
        network: "regtest" as const,
        observedHolderAddress: currentAddress,
        expectedNsTargets: ["ns1.testtld."],
        expectedGlueAddresses: ["198.51.100.10"],
        parentObservation: {
          provider: "hsd-test",
          tld: "testtld",
          network: "regtest" as const,
          blockTimeSeconds: nowSec,
          observedAtSeconds: nowSec,
          chainHeight: 1000,
          bestBlockHash: "a".repeat(64),
          synced: true,
          rootExists: true,
          nameState: "CLOSED",
          renewalPeriodEnd: 51_000,
          remainingBlocks: 50_000,
          dsRecords: [p20Ds],
          nsTargets: ["ns1.testtld."],
          glue4: [{ ns: "ns1.testtld.", address: "198.51.100.10" }],
          txtValues: [],
          unparsedRecordTypes: [],
        },
        zoneHealth: {
          probedZone: "testtld.",
          probedAddresses: ["198.51.100.10"],
          checkedAtSeconds: nowSec,
          liveDnskeys: [p20Key],
          verifiedDnskeySigners: [p20Key],
          verifiedDnskeySigningKeyTags: [keyTag],
          verifiedSoaSigners: [p20Key],
          verifiedSoaKeyTags: [keyTag],
          verifiedPayloadChecks: [{ name: "testtld.", type: "NS", valid: true, keyTag }],
          dnssecValid: true,
        },
      };
    };

    // 3. Point 19: RPC read failure on `authority()` rethrows instead of claiming the TLD is unregistered.
    const failingRpc = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "upstream backend unavailable" } }),
      );
    });
    await new Promise<void>((resolve) => failingRpc.listen(0, "127.0.0.1", resolve));
    const fAddr = failingRpc.address();
    assert.ok(fAddr && typeof fAddr !== "string");
    try {
      await assert.rejects(
        () =>
          planTldAdmission(
            {
              source: stack.source,
              expectedSourceSha256: stack.expectedSourceSha256,
              rpcUrl: `http://127.0.0.1:${fAddr.port}`,
              maxAgeSeconds: 900,
              rpcRetry: { maxRetries: 0, attemptTimeoutMs: 500, initialBackoffMs: 0, maxBackoffMs: 0, maxTotalMs: 1000 },
            },
            {
              tld: "testtld",
              operator: stack.accounts.operatorB.address,
              payee: stack.accounts.payeeB.address,
              pirateFeeBps: 1000,
              maxAuthorityLifetimeSeconds: 30n * 86400n,
              attestationLifetimeSeconds: 30n * 86400n,
              annualRenewalPrice: 5_000_000n,
              namespaceClaimLimit: 500n,
              minFreeLabelLength: 8,
              hnsVerification: {
                network: "regtest",
                observedHolderAddress: currentAddress,
                expectedNsTargets: ["ns1.testtld."],
                expectedGlueAddresses: ["198.51.100.10"],
                parentObservation: {
                  provider: "hsd-test",
                  tld: "testtld",
                  network: "regtest",
                  blockTimeSeconds: Math.floor(Date.now() / 1000),
                  observedAtSeconds: Math.floor(Date.now() / 1000),
                  chainHeight: 1000,
                  bestBlockHash: "a".repeat(64),
                  synced: true,
                  rootExists: true,
                  nameState: "CLOSED",
                  renewalPeriodEnd: 51_000,
                  remainingBlocks: 50_000,
                  dsRecords: [p20Ds],
                  nsTargets: ["ns1.testtld."],
                  glue4: [{ ns: "ns1.testtld.", address: "198.51.100.10" }],
                  txtValues: [],
                  unparsedRecordTypes: [],
                },
                zoneHealth: {
                  probedZone: "testtld.",
                  probedAddresses: ["198.51.100.10"],
                  checkedAtSeconds: Math.floor(Date.now() / 1000),
                  liveDnskeys: [p20Key],
                  verifiedDnskeySigners: [p20Key],
                  verifiedDnskeySigningKeyTags: [computeDnskeyTag(p20Key)],
                  verifiedSoaSigners: [p20Key],
                  verifiedSoaKeyTags: [computeDnskeyTag(p20Key)],
                  verifiedPayloadChecks: [{ name: "testtld.", type: "NS", valid: true, keyTag: computeDnskeyTag(p20Key) }],
                  dnssecValid: true,
                },
              },
              authorizationHash: keccak256(stringToHex("p19-auth")),
              evidenceHash: keccak256(stringToHex("p19-ev")),
              scope: p20Scope,
            },
          ),
        /rpc_error|upstream|unavailable|source/i,
      );
    } finally {
      await new Promise<void>((r) => failingRpc.close(() => r()));
    }

    // 4. Point 20: Already-owned label listed in `reservedLabels` is explicitly reported in `alreadyOwnedReservedLabels`,
    //    AND Point 18: `planTldAdmission` observes `latest` block even before `safe` catches up (`pending_finality`).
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
    const operatorWallet = createWalletClient({
      account: stack.accounts.operatorB,
      chain: defineChain({
        id: 31337,
        name: "Anvil",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [stack.rpcUrl] } },
      }),
      transport: http(stack.rpcUrl),
    });
    const submitAction = async (action: PlannedRegistryAction): Promise<Hex> => {
      const wallet = action.callerRole === "operator" ? operatorWallet : adminWallet;
      const hash = await wallet.writeContract({
        address: action.to,
        abi: sharedRegistryV4Abi,
        functionName: action.functionName as never,
        args: action.args as never,
      });
      await stack.publicClient.waitForTransactionReceipt({ hash });
      return hash;
    };

    const p20Input = {
      tld: "testtld",
      operator: stack.accounts.operatorB.address,
      payee: stack.accounts.payeeB.address,
      pirateFeeBps: 1000,
      maxAuthorityLifetimeSeconds: 730n * 86400n,
      attestationLifetimeSeconds: 730n * 86400n,
      annualRenewalPrice: 5_000_000n,
      namespaceClaimLimit: 500n,
      minFreeLabelLength: 8,
      shorterTierPrices: [100_000_000n, 50_000_000n, 20_000_000n, 10_000_000n, 5_000_000n, 2_000_000n, 1_000_000n],
      entranceHostname: "club.testtld",
      reservedLabels: ["xn--qg8h"],
      hnsVerification: await makeP20HnsVerification(),
      authorizationHash: keccak256(stringToHex("p20-auth")),
      evidenceHash: keccak256(stringToHex("p20-ev")),
      scope: p20Scope,
    };
    const initialPlan = await planTldAdmission(await stack.sourceOptions(), p20Input);
    assert.equal(initialPlan.status, "ready");
    await executePlannedRegistryActions(initialPlan.actions, submitAction);

    // Point 18: Immediately re-plan before mining extra safe blocks — latest is ahead of safe or already converged,
    // so zero duplicate actions are emitted!
    const immediateReplan = await planTldAdmission(await stack.sourceOptions(), p20Input);
    assert.ok(
      immediateReplan.status === "pending_finality" || immediateReplan.status === "already_converged",
      `expected pending_finality or already_converged, got ${immediateReplan.status}`,
    );
    assert.equal(immediateReplan.actions.length, 0, "must never repeat actions immediately after execute");

    await stack.settle();

    // Enable sales and register `sailor7` (7-char paid tier = 1 USDC) via payment token so it is actively owned on-chain,
    // then run `planTldAdmission` with `reservedLabels: ["sailor7"]` and verify `alreadyOwnedReservedLabels` reports it!
    const nsId = sharedNamespaceIdFor("testtld");
    const enableSalesHash = await operatorWallet.writeContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "setSalesEnabled",
      args: [nsId, true],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: enableSalesHash });
    const approveHash = await adminWallet.writeContract({
      address: stack.source.constructor.paymentToken,
      abi: [{ type: "function", name: "mint", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [], stateMutability: "nonpayable" }],
      functionName: "mint",
      args: [stack.accounts.admin.address, 100_000_000n],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: approveHash });
    const allowHash = await adminWallet.writeContract({
      address: stack.source.constructor.paymentToken,
      abi: [{ type: "function", name: "approve", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" }],
      functionName: "approve",
      args: [stack.source.registry, 100_000_000n],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: allowHash });
    const deadline = (await stack.currentNow()) + 3600n;
    const regHash = await adminWallet.writeContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "register",
      args: [nsId, "sailor7", 1, stack.accounts.memberA.address, 10_000_000n, 5_000_000n, deadline],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: regHash });
    await stack.settle();

    const reserveExistingPlan = await planTldAdmission(await stack.sourceOptions(), {
      ...p20Input,
      reservedLabels: ["sailor7"],
    });
    assert.ok(
      reserveExistingPlan.alreadyOwnedReservedLabels.some(
        (x) => x.label === "sailor7" && getAddress(x.owner) === getAddress(stack.accounts.memberA.address),
      ),
      "already-owned reserved label must be reported in plan.alreadyOwnedReservedLabels",
    );
  } finally {
    await new Promise<void>((r) => hsdServer.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
    await stack.dispose();
  }
});
