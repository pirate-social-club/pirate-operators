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
import { DNS_TYPE_CODES, type DnsQueryResult, type QueryDnsType } from "../packages/community-names/hns-regtest-dns.ts";
import { PowerDnsClient, type PowerDnsCryptokey } from "../packages/community-names/pirate-zone-publisher.ts";
import {
  buildSafeLengthPrices,
  executePlannedRegistryActions,
  NOT_FOR_SALE,
  planTldAdmission,
  planTldRefresh,
  prepareLiveTldMove,
  type PlannedRegistryAction,
} from "../packages/community-names/tld-admission.ts";
import { sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";

const ADMISSION_CLI_SCRIPT = fileURLToPath(new URL("../harness/hns-tld-admission-cli.ts", import.meta.url));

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
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([cryptokey]));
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

test("buildSafeLengthPrices guards against the <8-tier free-claim trap", () => {
  const def = buildSafeLengthPrices();
  assert.equal(def.length, 8);
  assert.equal(def[7], NOT_FOR_SALE);

  const custom = buildSafeLengthPrices(8, [100n, 90n, 80n, 70n, 60n, 50n, 40n]);
  assert.equal(custom.length, 8);
  assert.equal(custom[0], 100n);
  assert.equal(custom[6], 40n);
  assert.equal(custom[7], NOT_FOR_SALE);

  assert.throws(() => buildSafeLengthPrices(8, [100n, 50n]), /expected exactly 7 shorter tiers/);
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

    const admissionInput = {
      tld: "testtld",
      operator: stack.accounts.operatorB.address,
      payee: stack.accounts.payeeB.address,
      pirateFeeBps: 1000,
      maxAuthorityLifetimeSeconds: 30n * 86400n,
      attestationLifetimeSeconds: 30n * 86400n,
      annualRenewalPrice: 5_000_000n,
      namespaceClaimLimit: 500n,
      minFreeLabelLength: 8,
      entranceHostname: "club.testtld",
      reservedLabels: ["admin", "ns1"],
      specialNameRules: [
        { label: "specialvip", kind: "reserved" },
        // Unknown kind in open list must fail closed as NOT_FOR_SALE on-chain!
        { label: "dutchlot", kind: "dutch_auction" },
      ],
      rulesPerBatch: 2,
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

    // 1. Stale safe block waits cleanly instead of failing.
    const baseOpts = await stack.sourceOptions();
    const stalePlan = await planTldAdmission(
      { ...baseOpts, maxAgeSeconds: 10, now: () => baseOpts.now!() + 500n },
      admissionInput,
    );
    assert.equal(stalePlan.status, "waiting_fresh_source");
    assert.equal(stalePlan.waitingReason, "stale_state");
    assert.equal(stalePlan.actions.length, 0);

    // 2. Dry-run CLI works without touching the chain and prints the exact admission plan.
    // Anvil mines several setup blocks in <1s, advancing block.timestamp slightly ahead of wall clock;
    // wait until real wall clock catches up so the CLI's strict clock-skew verification runs unmodified.
    const safeTs = Number(await stack.currentNow());
    const nowWall = Math.floor(Date.now() / 1000);
    if (safeTs > nowWall) {
      await new Promise((r) => setTimeout(r, (safeTs - nowWall + 1) * 1000));
    }
    const cliConfigPath = join(tmpDir, "admit.json");
    writeFileSync(
      cliConfigPath,
      JSON.stringify({
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        maxSourceAgeSeconds: 900,
        ...admissionInput,
        maxAuthorityLifetimeSeconds: admissionInput.maxAuthorityLifetimeSeconds.toString(),
        attestationLifetimeSeconds: admissionInput.attestationLifetimeSeconds.toString(),
        annualRenewalPrice: admissionInput.annualRenewalPrice.toString(),
        namespaceClaimLimit: admissionInput.namespaceClaimLimit.toString(),
        specialNameRules: admissionInput.specialNameRules,
        scope: { ...admissionInput.scope, totalClaimLimit: admissionInput.scope.totalClaimLimit.toString() },
      }),
      "utf8",
    );
    const cliDryRun = spawnSync(process.execPath, [ADMISSION_CLI_SCRIPT, "admit", "--config", cliConfigPath], {
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(cliDryRun.status, 0, `CLI dry-run failed: ${cliDryRun.stderr}`);
    const cliOutput = JSON.parse(cliDryRun.stdout) as { dryRun: boolean; plan: { status: string; actions: PlannedRegistryAction[] } };
    assert.equal(cliOutput.dryRun, true);
    assert.equal(cliOutput.plan.status, "ready");
    assert.ok(cliOutput.plan.actions.length >= 7);

    // Confirm mainnet (4326) execution is refused without --allow-mainnet.
    const mainnetConfigPath = join(tmpDir, "mainnet.json");
    writeFileSync(
      mainnetConfigPath,
      JSON.stringify({
        rpcUrl: stack.rpcUrl,
        source: { ...stack.source, chainId: 4326 },
        ...admissionInput,
        maxAuthorityLifetimeSeconds: admissionInput.maxAuthorityLifetimeSeconds.toString(),
        attestationLifetimeSeconds: admissionInput.attestationLifetimeSeconds.toString(),
        annualRenewalPrice: admissionInput.annualRenewalPrice.toString(),
        namespaceClaimLimit: admissionInput.namespaceClaimLimit.toString(),
        specialNameRules: [],
        scope: { ...admissionInput.scope, totalClaimLimit: admissionInput.scope.totalClaimLimit.toString() },
      }),
      "utf8",
    );
    const mainnetRefusal = spawnSync(
      process.execPath,
      [ADMISSION_CLI_SCRIPT, "admit", "--config", mainnetConfigPath, "--execute"],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.notEqual(mainnetRefusal.status, 0);
    assert.match(mainnetRefusal.stderr, /mainnet_execution_refused/);

    // 3. Plan admission programmatically and verify exact ordering: special rules BEFORE attestNamespace!
    const plan1 = await planTldAdmission(await stack.sourceOptions(), admissionInput);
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
    })) as readonly [boolean, bigint];
    assert.deepEqual(clubPrice, [true, NOT_FOR_SALE]);

    const dutchPrice = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [nsId, "dutchlot"],
    })) as readonly [boolean, bigint];
    assert.deepEqual(dutchPrice, [true, NOT_FOR_SALE], "unknown special rule kind must fail closed as NOT_FOR_SALE");

    const specialVipPrice = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "premiumPriceOf",
      args: [nsId, "specialvip"],
    })) as readonly [boolean, bigint];
    assert.deepEqual(specialVipPrice, [true, NOT_FOR_SALE]);

    const freeQuote = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "sailor01"],
    })) as { initialPrice: bigint; issuanceEnabled: boolean; annualRenewalPrice: bigint };
    assert.equal(freeQuote.initialPrice, 0n);
    assert.equal(freeQuote.issuanceEnabled, true);
    assert.equal(freeQuote.annualRenewalPrice, 5_000_000n);

    const clubQuote = (await stack.publicClient.readContract({
      address: stack.source.registry,
      abi: sharedRegistryV4Abi,
      functionName: "quote",
      args: [nsId, communityId, "club"],
    })) as { initialPrice: bigint; issuanceEnabled: boolean; salesEnabled: boolean };
    assert.equal(clubQuote.initialPrice, NOT_FOR_SALE);
    assert.equal(clubQuote.issuanceEnabled, false);
    assert.equal(clubQuote.salesEnabled, false);

    // 4. Running planTldAdmission a SECOND time is a no-op (idempotent!).
    const plan2 = await planTldAdmission(await stack.sourceOptions(), admissionInput);
    assert.equal(plan2.status, "already_converged");
    assert.equal(plan2.actions.length, 0);

    // 5. 30-day Refresh verification (Change 4): holder, NS, glue, and DNSSEC continuity!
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

    const holderId = `${"b".repeat(64)}:0`;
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

    // Must block if holder changed, NS changed, glue disappeared, or DS mismatches!
    const holderChanged = await planTldRefresh(await stack.sourceOptions(), {
      tld: "testtld",
      network: "regtest",
      expectedAuthorizationHash: authHash,
      expectedHolderId: holderId,
      observedHolderId: `${"c".repeat(64)}:1`,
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

    // 1. If a copied record mismatches on direct query, cutoverReady is FALSE and hnsUpdateInstructions is NULL!
    const blockedMove = await prepareLiveTldMove({
      ...baseMoveInput,
      queryDns: serveFromPdns(true),
    });
    assert.equal(blockedMove.cutoverReady, false);
    assert.equal(blockedMove.hnsUpdateInstructions, null);
    assert.ok(blockedMove.mismatches.some((m) => m.includes("www.testtld.")));
    assert.deepEqual(blockedMove.rollbackSnapshot.oldHnsResource, oldHnsResource);
    assert.deepEqual(blockedMove.requiredReservedLabels, ["club"]);

    // 2. Once every copied record and entrance A + TLSA verify on direct query, cutoverReady is TRUE!
    const readyMove = await prepareLiveTldMove({
      ...baseMoveInput,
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
    assert.deepEqual(readyMove.rollbackSnapshot.oldHnsResource, oldHnsResource);
    assert.equal(readyMove.rollbackSnapshot.copiedZoneRecords.length, 2);
  } finally {
    await pdnsServer.close();
  }
});
