// Reproducible Assignment 2 mixed-delegation regtest proof.
// Proves end to end on local ephemeral infrastructure (zero mainnet/public writes):
//  1. SharedNameRegistryV4 (pirate-registry main 491fc951 / commit 9c6a951c, tree f2ff1ca5) verified on Anvil (--code-size-limit 524288).
//  2. Eligible free 8+ label.pirate claims delivered via pirate-operators claim service + D1 custody.
//  3. Signed `.pirate.` zone published to PowerDNS 5.1 (ECDSAP256SHA256 + NSEC3) with DS anchored in hsd regtest.
//  4. Mixed delegation verified end to end through hsd 8.0.0 DNSSEC-validating recursive resolver:
//     (a) Claimed `member001.pirate.` and `member002.pirate.` resolve with DNSSEC AD=true.
//     (b) Separately delegated `partner.pirate.` (NS + glue + DS in `.pirate.` -> independent PowerDNS)
//         resolves `app.partner.pirate.` with DNSSEC AD=true (two-hop DNSSEC chain from Handshake root).
//     (c) Unclaimed `missing99.pirate.` returns NSEC3 NXDOMAIN with AD=true.
//     (d) Transfer of `member001.pirate.` clears seller records on republish without rotating KSK/DS.
//     (e) Separately delegated HIP-5 `_evm` TLD `pirateclub.` resolves `memberone.pirateclub` via V4 resolver against live hsd.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { keccak256, stringToHex, type Hex, type TransactionSerializedEIP1559 } from "viem";
import {
  applyParentAndZoneObservation,
  createInitialDsLifecycle,
  evaluateDsDelegationState,
  recordIssuedKeyset,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { DNS_TYPE_CODES, HsdRpcClient, queryDnsUdp } from "../packages/community-names/hns-regtest-dns.ts";
import {
  PowerDnsClient,
  probeAuthoritativeZoneHealth,
  projectV4ClaimsForZone,
  publishSignedZone,
  type StaticZonePolicy,
} from "../packages/community-names/pirate-zone-publisher.ts";
import { resolveSharedNameV4, type V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import {
  dnsKey,
  encodeA,
  encodeRRset,
  encodeTXT,
  formatEvmDelegation,
  parseEvmDelegation,
  RRTYPE,
} from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Build, sharedRegistryV4Sizes, v4RegistryArtifact } from "../packages/community-names/v4-source.ts";
import { pirateNameClaimApi, PirateNameClaimService, type PirateClaimView } from "../services/pirate-name-claim-service.ts";
import { assertPinnedV4ArtifactFingerprints, startLocalV4Stack } from "./hns-v4-local-stack.ts";

const PDNS_IMAGE = process.env.PIRATE_PDNS_IMAGE ?? "powerdns/pdns-auth-51:latest";
const HSD_IMAGE = process.env.PIRATE_HSD_REGTEST_IMAGE ?? "pirate-hsd-regtest:hns-import-plan";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

function createIsolatedBridge(name: string): { subnetPrefix: string } {
  for (let attempt = 0; attempt < 24; attempt++) {
    const octet = 120 + ((randomBytes(1)[0]! + attempt) % 120);
    const prefix = `10.251.${octet}`;
    try {
      docker(["network", "create", `--subnet=${prefix}.0/24`, name]);
      return { subnetPrefix: prefix };
    } catch {}
  }
  throw new Error(`unable to allocate isolated Docker bridge network ${name}`);
}

async function waitForReady(check: () => Promise<boolean>, label: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function mappedHostPort(container: string, containerPort: string): number {
  const out = docker(["port", container, containerPort]);
  const port = Number(out.split("\n")[0]!.split(":").pop());
  assert.ok(Number.isInteger(port) && port > 0, `invalid port mapping for ${container} ${containerPort}: ${out}`);
  return port;
}

async function startPowerDnsContainer(opts: {
  name: string;
  network: string;
  ip: string;
  dataDir: string;
  apiKey: string;
}): Promise<{ apiPort: number; dnsPort: number; client: PowerDnsClient }> {
  mkdirSync(opts.dataDir, { recursive: true });
  chmodSync(opts.dataDir, 0o777);
  docker([
    "run", "--rm", "-v", `${opts.dataDir}:/var/lib/powerdns`, "--entrypoint", "sh", PDNS_IMAGE, "-c",
    "sqlite3 /var/lib/powerdns/pdns.sqlite3 < /usr/local/share/doc/pdns/schema.sqlite3.sql && chmod 666 /var/lib/powerdns/pdns.sqlite3",
  ]);
  docker([
    "run", "-d", "--name", opts.name, "--network", opts.network, "--ip", opts.ip,
    "-p", "127.0.0.1:0:8081", "-p", "127.0.0.1:0:5353/udp",
    "-v", `${opts.dataDir}:/var/lib/powerdns`,
    "--entrypoint", "pdns_server", PDNS_IMAGE,
    "--launch=gsqlite3", "--gsqlite3-database=/var/lib/powerdns/pdns.sqlite3", "--gsqlite3-dnssec=yes", "--direct-dnskey=yes",
    "--api=yes", `--api-key=${opts.apiKey}`,
    "--webserver=yes", "--webserver-address=0.0.0.0", "--webserver-port=8081", "--webserver-allow-from=0.0.0.0/0",
    "--local-address=0.0.0.0:53,0.0.0.0:5353", "--daemon=no", "--guardian=no",
  ]);
  const apiPort = mappedHostPort(opts.name, "8081/tcp");
  const dnsPort = mappedHostPort(opts.name, "5353/udp");
  const client = new PowerDnsClient({ apiBaseUrl: `http://127.0.0.1:${apiPort}`, apiKey: opts.apiKey });
  await waitForReady(async () => (await client.request("")).status === 200, `${opts.name} API`);
  return { apiPort, dnsPort, client };
}

async function registerHsdTld(hsd: HsdRpcClient, addr: string, tld: string, records: unknown[]): Promise<void> {
  await hsd.wallet("sendopen", [tld]);
  await hsd.node("generatetoaddress", [6, addr]);
  await hsd.wallet("sendbid", [tld, 1, 2]);
  await hsd.node("generatetoaddress", [5, addr]);
  await hsd.wallet("sendreveal", [tld]);
  await hsd.node("generatetoaddress", [10, addr]);
  await hsd.wallet("sendupdate", [tld, { records }]);
  await hsd.node("generatetoaddress", [15, addr]);
}

function runDigDnssec(port: number, name: string, type: string): string {
  return execFileSync("dig", ["@127.0.0.1", "-p", String(port), name, type, "+dnssec", "+noall", "+comments", "+answer", "+authority"], {
    encoding: "utf8",
  }).trim();
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(tmpBase, { recursive: true });
  const runId = randomBytes(4).toString("hex");
  const scratchDir = mkdtempSync(`${tmpBase}/hns-assignment2-regtest-${runId}-`);
  const netName = `pirate-hns-a2-${runId}`;
  const pdnsPirateName = `pirate-a2-pdns-pirate-${runId}`;
  const pdnsDelegatedName = `pirate-a2-pdns-partner-${runId}`;
  const hsdName = `pirate-a2-hsd-${runId}`;
  const containers = [pdnsPirateName, pdnsDelegatedName, hsdName];

  assertPinnedV4ArtifactFingerprints();
  const stack = await startLocalV4Stack();
  try {
    const { subnetPrefix } = createIsolatedBridge(netName);
    const pirateNsIp = `${subnetPrefix}.10`;
    const partnerNsIp = `${subnetPrefix}.11`;
    const hsdIp = `${subnetPrefix}.20`;

    const [pdnsPirate, pdnsPartner] = await Promise.all([
      startPowerDnsContainer({
        name: pdnsPirateName, network: netName, ip: pirateNsIp,
        dataDir: `${scratchDir}/pdns-pirate`, apiKey: `pirate-${runId}`,
      }),
      startPowerDnsContainer({
        name: pdnsDelegatedName, network: netName, ip: partnerNsIp,
        dataDir: `${scratchDir}/pdns-partner`, apiKey: `partner-${runId}`,
      }),
    ]);

    // 1. Provision independent signed zone `partner.pirate.` on the SEPARATE PowerDNS authority.
    const partnerPolicy: StaticZonePolicy = {
      zone: "partner.pirate.",
      nameservers: ["ns1.partner.pirate."],
      glue: [{ name: "ns1.partner.pirate.", type: "A", address: partnerNsIp }],
      extraStaticRrsets: [
        { name: "app.partner.pirate.", type: "A", ttl: 300, records: ["203.0.113.77"] },
        { name: "app.partner.pirate.", type: "TXT", ttl: 300, records: ['"delegated-authority=partner.pirate"'] },
      ],
      delegations: [],
    };
    const partnerReceipt = await publishSignedZone(pdnsPartner.client, partnerPolicy, []);
    const partnerSha256Ds = partnerReceipt.dsRecords.filter((d) => d.digestType === 2);
    assert.equal(partnerSha256Ds.length, 1);

    // 2. Start isolated hsd 8.0.0 regtest with wallet + DNSSEC-validating recursive resolver.
    const hsdApiKey = `hsd-${runId}`;
    docker([
      "run", "-d", "--name", hsdName, "--network", netName, "--ip", hsdIp,
      "-p", "127.0.0.1:0:14037", "-p", "127.0.0.1:0:14039",
      "-p", "127.0.0.1:0:5350/udp", "-p", "127.0.0.1:0:5349/udp",
      "--entrypoint", "node", HSD_IMAGE,
      "node_modules/hsd/bin/hsd", "--network=regtest", "--memory=true",
      "--http-host=0.0.0.0", "--wallet-http-host=0.0.0.0",
      "--rs-host=0.0.0.0", "--rs-port=5350", "--ns-host=0.0.0.0", "--ns-port=5349",
      `--api-key=${hsdApiKey}`, "--log-level=warning",
    ]);
    const hsdRpcPort = mappedHostPort(hsdName, "14037/tcp");
    const hsdWalletPort = mappedHostPort(hsdName, "14039/tcp");
    const hsdRsPort = mappedHostPort(hsdName, "5350/udp");
    const hsd = new HsdRpcClient({
      nodeUrl: `http://127.0.0.1:${hsdRpcPort}/`,
      walletUrl: `http://127.0.0.1:${hsdWalletPort}/`,
      apiKey: hsdApiKey,
      expectedNetwork: "regtest",
      providerName: `hsd_regtest:${hsdRpcPort}`,
    });
    await waitForReady(async () => (await hsd.node<number>("getblockcount")) >= 0, "hsd regtest RPC");
    const miningAddr = await hsd.wallet<string>("getnewaddress");
    await hsd.node("generatetoaddress", [120, miningAddr]);

    // 3. Admit `.pirate` (with reserved `partner` & `partner01` and premium `flagship`) and `.pirateclub` on V4.
    const pirateTld = await stack.admitTld({
      tld: "pirate",
      authTag: "hns-pirate-regtest-epoch-1",
      scopeTag: "pirate-platform-scope-1",
      reservedLabels: ["partner", "partner01"],
      premiumLabels: [{ label: "flagship", price: 25_000_000n }],
    });
    const clubTld = await stack.admitTld({
      tld: "pirateclub",
      authTag: "hns-pirateclub-regtest-epoch-1",
      scopeTag: "pirateclub-platform-scope-1",
      operatorIndex: 7,
      payeeAddress: stack.accounts.payeeB.address,
      pirateFeeBps: 1500,
    });

    // Register `.pirateclub` on Handshake regtest with HIP-5 `_evm` delegation to the live V4 registry!
    const clubEvmNs = formatEvmDelegation(stack.registry, 31337);
    await registerHsdTld(hsd, miningAddr, "pirateclub", [{ type: "NS", ns: clubEvmNs }]);

    // Register `.pirate` on Handshake regtest initially WITHOUT DS (GLUE4 only) so we observe `unsecured` -> `secure`.
    await registerHsdTld(hsd, miningAddr, "pirate", [
      { type: "GLUE4", ns: "ns1.pirate.", address: pirateNsIp },
    ]);

    // 4. Construct the standalone `pirate-operators` V4 claim service backed by Miniflare D1.
    const makeProofs = (tld: string, expectedAuthHash: Hex, scopeEvidence: Hex, requireEvmDelegation = false): V4ScopeProofPort => ({
      async verifyNamespace(ctx) {
        const parent = await hsd.observeParent(tld);
        assert.equal(parent.rootExists, true, `${tld} must be CLOSED in hsd regtest`);
        if (requireEvmDelegation) {
          const parsed = parseEvmDelegation(parent.nsTargets);
          assert.equal(parsed.registry, ctx.source.registry);
          assert.equal(parsed.chainId, BigInt(ctx.source.chainId));
        } else {
          assert.ok(parent.glue4.some((g) => g.ns === "ns1.pirate." && g.address === pirateNsIp));
        }
        return {
          namespaceAuthorizationHash: expectedAuthHash,
          validUntil: (await stack.currentNow()) + 3600n,
          finish: async () => {},
        };
      },
      async verifyScope() {
        return {
          evidenceHash: scopeEvidence,
          validUntil: (await stack.currentNow()) + 3600n,
          finish: async () => {},
        };
      },
    });

    const pirateProofs = makeProofs("pirate", pirateTld.authHash, pirateTld.scopeAuth.evidenceHash, false);
    const clubProofs = makeProofs("pirateclub", clubTld.authHash, clubTld.scopeAuth.evidenceHash, true);

    const claimService = new PirateNameClaimService({
      db: stack.db,
      tld: "pirate",
      authorization: pirateTld.scopeAuth,
      sourceOptions: stack.sourceOptions,
      proofs: pirateProofs,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 500_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: keccak256(stringToHex("pirate-regtest-budget")),
        budgetLimitWei: 10_000_000_000_000_000n,
      },
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    const callClaimApi = async (path: string, method: "GET" | "POST", subject: "a" | "b", body?: unknown) => {
      const member = subject === "a" ? stack.accounts.memberA : stack.accounts.memberB;
      const req = new Request(`https://claim.pirate.local${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const res = await pirateNameClaimApi(req, {
        service: claimService,
        authenticate: async () => ({ subjectId: `member-${subject}`, recipient: member.address }),
      });
      assert.ok(res);
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    // 5. Negative controls + eligible free 8+ claims through the HTTP claim service.
    const shortRes = await callClaimApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "req-short-00000001", label: "short77" });
    assert.equal(shortRes.status, 422);
    assert.equal(shortRes.json.error, "invalid_label");

    const reservedRes = await callClaimApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "req-resv-000000001", label: "partner01" });
    assert.equal(reservedRes.status, 409);
    assert.equal(reservedRes.json.error, "name_reserved");

    const premiumRes = await callClaimApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "req-prem-000000001", label: "flagship" });
    assert.equal(premiumRes.status, 409);
    assert.equal(premiumRes.json.error, "not_free");

    const claimOneRes = await callClaimApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "req-member1-000001", label: "member001" });
    assert.equal(claimOneRes.status, 200);
    const claimOne = claimOneRes.json as unknown as PirateClaimView;
    assert.equal(claimOne.state, "consumed");
    assert.ok(claimOne.receipt);

    // Idempotent replay returns exact original consumed receipt without new nonce/tx.
    const claimOneReplay = await callClaimApi("/api/pirate-names/claims", "POST", "a", { idempotencyKey: "req-member1-000001", label: "member001" });
    assert.equal(claimOneReplay.status, 200);
    assert.equal((claimOneReplay.json as unknown as PirateClaimView).requestId, claimOne.requestId);
    assert.equal((claimOneReplay.json as unknown as PirateClaimView).transactionHash, claimOne.transactionHash);

    const claimTwoRes = await callClaimApi("/api/pirate-names/claims", "POST", "b", { idempotencyKey: "req-member2-000001", label: "member002" });
    assert.equal(claimTwoRes.status, 200);
    const claimTwo = claimTwoRes.json as unknown as PirateClaimView;
    assert.equal(claimTwo.state, "consumed");

    // Holders write DNS A and TXT records on-chain in SharedNameRegistryV4.
    const memberOneTokenId = BigInt(claimOne.receipt.tokenId);
    const memberTwoTokenId = BigInt(claimTwo.receipt!.tokenId);
    await stack.writeReg(5, "setRecord", [memberOneTokenId, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.42")] })]);
    await stack.writeReg(5, "setRecord", [memberOneTokenId, dnsKey("", RRTYPE.TXT), encodeRRset({ ttl: 300, rdatas: [encodeTXT([`v=pirate-v4;holder=${stack.accounts.memberA.address}`])] })]);
    await stack.writeReg(6, "setRecord", [memberTwoTokenId, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.43")] })]);
    await stack.settle();

    // 6. Publish signed `.pirate.` zone (with claimed names + separately delegated `partner.pirate.`).
    const pirateZonePolicy: StaticZonePolicy = {
      zone: "pirate.",
      nameservers: ["ns1.pirate."],
      glue: [{ name: "ns1.pirate.", type: "A", address: pirateNsIp }],
      reservedLabels: ["partner01"],
      delegations: [
        {
          name: "partner.pirate.",
          nameservers: ["ns1.partner.pirate."],
          glue: [{ name: "ns1.partner.pirate.", type: "A", address: partnerNsIp }],
          ds: partnerSha256Ds,
          ttl: 300,
        },
      ],
    };

    const projectedV1 = await projectV4ClaimsForZone({
      sourceOptions: await stack.sourceOptions(),
      tld: "pirate",
      enumerateFromChain: true,
      proofs: pirateProofs,
    });
    assert.equal(projectedV1.coverage, "complete");
    assert.deepEqual(projectedV1.coveredLabels, ["member001", "member002"]);
    const publish1 = await publishSignedZone(pdnsPirate.client, pirateZonePolicy, projectedV1);
    assert.equal(publish1.action, "created");
    assert.equal(publish1.coverage, "complete");
    assert.deepEqual(publish1.publishedClaimedLabels, ["member001", "member002"]);
    assert.deepEqual(publish1.preservedDelegations, ["partner.pirate."]);

    // Observe DS lifecycle BEFORE anchoring DS in Handshake parent -> must be `unsecured`, `dsUpdateRequired=true`.
    let lifecycle = recordIssuedKeyset(
      createInitialDsLifecycle("pirate", "regtest"),
      "pirate.",
      publish1.dnskeys,
      Math.floor(Date.now() / 1000),
    );
    const parentBeforeDs = await hsd.observeParent("pirate");
    const zoneHealth1 = await probeAuthoritativeZoneHealth({
      host: "127.0.0.1",
      port: pdnsPirate.dnsPort,
      delegatedAddress: pirateNsIp,
      allowLocalForwardingOverride: true,
      zone: "pirate.",
      requiredPayloads: [
        { name: "member001.pirate.", type: "A" },
        { name: "member001.pirate.", type: "TXT" },
      ],
    });
    assert.equal(zoneHealth1.dnssecValid, true, zoneHealth1.detail);
    assert.ok(zoneHealth1.verifiedDnskeySigningKeyTags.includes(publish1.activeKeyTags[0]!));
    assert.ok(zoneHealth1.verifiedSoaKeyTags.length > 0);
    lifecycle = applyParentAndZoneObservation(lifecycle, parentBeforeDs, zoneHealth1);
    const evalBeforeDs = evaluateDsDelegationState(
      lifecycle,
      Math.max(parentBeforeDs.observedAtSeconds, zoneHealth1.checkedAtSeconds),
      300,
    );
    assert.equal(evalBeforeDs.delegationSecurity, "unsecured");
    assert.equal(evalBeforeDs.secureDelegationVerified, false);
    assert.equal(evalBeforeDs.dsUpdateRequired, true);

    // Anchor `.pirate`'s SHA-256 DS in Handshake regtest parent and mine commitment blocks.
    const pirateSha256Ds = publish1.dsRecords.find((d) => d.digestType === 2)!;
    await hsd.wallet("sendupdate", [
      "pirate",
      {
        records: [
          { type: "GLUE4", ns: "ns1.pirate.", address: pirateNsIp },
          {
            type: "DS",
            keyTag: pirateSha256Ds.keyTag,
            algorithm: pirateSha256Ds.algorithm,
            digestType: pirateSha256Ds.digestType,
            digest: pirateSha256Ds.digest,
          },
        ],
      },
    ]);
    await hsd.node("generatetoaddress", [15, miningAddr]);

    // Observe DS lifecycle AFTER anchoring DS -> must transition directly to `secure`, `authenticatedRoutingAllowed=true`.
    const parentAfterDs = await hsd.observeParent("pirate");
    const zoneHealth2 = await probeAuthoritativeZoneHealth({
      host: "127.0.0.1",
      port: pdnsPirate.dnsPort,
      delegatedAddress: pirateNsIp,
      allowLocalForwardingOverride: true,
      zone: "pirate.",
      requiredPayloads: [
        { name: "member001.pirate.", type: "A" },
        { name: "member001.pirate.", type: "TXT" },
      ],
    });
    assert.equal(zoneHealth2.dnssecValid, true, zoneHealth2.detail);
    lifecycle = applyParentAndZoneObservation(lifecycle, parentAfterDs, zoneHealth2);
    const evalAfterDs = evaluateDsDelegationState(
      lifecycle,
      Math.max(parentAfterDs.observedAtSeconds, zoneHealth2.checkedAtSeconds),
      300,
    );
    assert.equal(evalAfterDs.delegationSecurity, "secure");
    assert.equal(evalAfterDs.parentDsMatchesLiveDnskey, true);
    assert.equal(evalAfterDs.authoritativeDnssecValid, true);
    assert.equal(evalAfterDs.secureDelegationVerified, true);
    assert.equal(evalAfterDs.authenticatedRoutingAllowed, true);
    assert.equal(evalAfterDs.dsUpdateRequired, false);

    // 7. Mixed-delegation DNSSEC resolution through hsd 8.0.0 recursive resolver!
    const memberOneA = await queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "member001.pirate.", type: "A" });
    assert.equal(memberOneA.rcode, "NOERROR");
    assert.equal(memberOneA.ad, true, "member001.pirate A must validate with DNSSEC AD=true");
    assert.deepEqual(memberOneA.answers.filter((r) => r.type === DNS_TYPE_CODES.A).map((r) => r.decoded), ["198.51.100.42"]);

    const memberOneTxt = await queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "member001.pirate.", type: "TXT" });
    assert.equal(memberOneTxt.rcode, "NOERROR");
    assert.equal(memberOneTxt.ad, true, "member001.pirate TXT must validate with DNSSEC AD=true");
    assert.deepEqual(
      memberOneTxt.answers.filter((r) => r.type === DNS_TYPE_CODES.TXT).map((r) => r.decoded),
      [[`v=pirate-v4;holder=${stack.accounts.memberA.address}`]],
    );

    const partnerAppA = await queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "app.partner.pirate.", type: "A" });
    assert.equal(partnerAppA.rcode, "NOERROR");
    assert.equal(partnerAppA.ad, true, "app.partner.pirate A must validate two-hop DNSSEC with AD=true");
    assert.deepEqual(partnerAppA.answers.filter((r) => r.type === DNS_TYPE_CODES.A).map((r) => r.decoded), ["203.0.113.77"]);

    const partnerAppTxt = await queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "app.partner.pirate.", type: "TXT" });
    assert.equal(partnerAppTxt.rcode, "NOERROR");
    assert.equal(partnerAppTxt.ad, true, "app.partner.pirate TXT must validate two-hop DNSSEC with AD=true");
    assert.deepEqual(
      partnerAppTxt.answers.filter((r) => r.type === DNS_TYPE_CODES.TXT).map((r) => r.decoded),
      [["delegated-authority=partner.pirate"]],
    );

    const missingA = await queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "missing99.pirate.", type: "A" });
    assert.equal(missingA.rcode, "NXDOMAIN");
    assert.equal(missingA.ad, true, "unclaimed missing99.pirate must return NSEC3 NXDOMAIN with AD=true");

    const digMemberOneA = runDigDnssec(hsdRsPort, "member001.pirate", "A");
    const digPartnerAppA = runDigDnssec(hsdRsPort, "app.partner.pirate", "A");

    // 8. Transfer `member001.pirate` -> seller records cleared on V4 -> incremental republish removes stale A/TXT
    //    WITHOUT rotating KSK/DS, while `member002.pirate` and `app.partner.pirate` keep resolving with AD=true.
    await stack.writeReg(5, "transferFrom", [stack.accounts.memberA.address, stack.accounts.holderC.address, memberOneTokenId]);
    await stack.settle();
    const projectedV2 = await projectV4ClaimsForZone({
      sourceOptions: await stack.sourceOptions(),
      tld: "pirate",
      enumerateFromChain: true,
      proofs: pirateProofs,
    });
    assert.equal(projectedV2.coverage, "complete");
    const publish2 = await publishSignedZone(pdnsPirate.client, pirateZonePolicy, projectedV2);
    assert.equal(publish2.action, "patched");
    assert.deepEqual(publish2.activeKeyTags, publish1.activeKeyTags);
    assert.deepEqual(publish2.publishedClaimedLabels, ["member002"]);
    assert.deepEqual(publish2.preservedDelegations, ["partner.pirate."]);

    const memberOneAfterTransfer = await queryDnsUdp({ host: "127.0.0.1", port: pdnsPirate.dnsPort, name: "member001.pirate.", type: "A", rd: false });
    assert.equal(memberOneAfterTransfer.rcode, "NXDOMAIN", "transferred member001.pirate must drop seller records after republish");
    const memberTwoStillLive = await queryDnsUdp({ host: "127.0.0.1", port: hsdRsPort, name: "member002.pirate.", type: "A" });
    assert.equal(memberTwoStillLive.rcode, "NOERROR");
    assert.equal(memberTwoStillLive.ad, true);
    assert.deepEqual(memberTwoStillLive.answers.filter((r) => r.type === DNS_TYPE_CODES.A).map((r) => r.decoded), ["198.51.100.43"]);

    // 9. Separately delegated HIP-5 `_evm` TLD (`pirateclub.`) on the exact same hsd regtest root!
    const clubClaimService = new PirateNameClaimService({
      db: stack.db,
      tld: "pirateclub",
      authorization: clubTld.scopeAuth,
      sourceOptions: stack.sourceOptions,
      proofs: clubProofs,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas: {
        gasLimit: 500_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        budgetBucket: keccak256(stringToHex("pirateclub-regtest-budget")),
        budgetLimitWei: 10_000_000_000_000_000n,
      },
      signGrant: (typedData) => stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });
    const clubClaim = await clubClaimService.claimFreeName(
      { subjectId: "club-member-1", recipient: stack.accounts.memberA.address },
      { idempotencyKey: "req-club-000000001", label: "memberone" },
    );
    assert.equal(clubClaim.state, "consumed");
    const clubTokenId = BigInt(clubClaim.receipt!.tokenId);
    await stack.writeReg(5, "setRecord", [clubTokenId, dnsKey("", RRTYPE.A), encodeRRset({ ttl: 300, rdatas: [encodeA("198.51.100.88")] })]);
    await stack.writeReg(5, "setRecord", [clubTokenId, dnsKey("", RRTYPE.TXT), encodeRRset({ ttl: 300, rdatas: [encodeTXT(["hip5-delegated=pirateclub"])] })]);
    await stack.settle();

    const resolvedClub = await resolveSharedNameV4(
      await stack.sourceOptions(),
      { name: "memberone.pirateclub", dnsTypes: ["A", "TXT"] },
      clubProofs,
    );
    assert.equal(resolvedClub.usable, true);
    assert.deepEqual(resolvedClub.records.dns.A?.values, ["198.51.100.88"]);
    assert.deepEqual(resolvedClub.records.dns.TXT?.values, [["hip5-delegated=pirateclub"]]);

    const report = {
      schema: "pirate.hns-assignment-2-mixed-delegation-regtest/1",
      passed: true,
      timestampUtc: new Date().toISOString(),
      v4Interface: {
        sourceCommit: v4RegistryArtifact.provenance.commit,
        mergeCommit: v4RegistryArtifact.provenance.mergeCommit,
        tree: v4RegistryArtifact.provenance.tree,
        sourceSha256: sharedRegistryV4Build.sourceSha256,
        abiSha256: sharedRegistryV4Build.abiSha256,
        initCodeSha256: sharedRegistryV4Build.initCodeSha256,
        runtimeTemplateSha256: sharedRegistryV4Build.runtimeTemplateSha256,
        runtimeBytes: sharedRegistryV4Sizes.runtimeBytes,
        completeInitCodeBytes: sharedRegistryV4Sizes.completeInitCodeBytes,
        deployedRegistry: stack.registry,
        chainId: 31337,
      },
      claimService: {
        negativeControls: { shortLabel: "422/invalid_label", reservedLabel: "409/name_reserved", premiumLabel: "409/not_free" },
        memberOneClaim: {
          name: claimOne.name,
          requestId: claimOne.requestId,
          transactionHash: claimOne.transactionHash,
          tokenId: claimOne.receipt.tokenId,
          annualRenewalPriceAtomic: claimOne.receipt.annualRenewalPriceAtomic,
          idempotentReplayMatched: true,
        },
        memberTwoClaim: {
          name: claimTwo.name,
          requestId: claimTwo.requestId,
          transactionHash: claimTwo.transactionHash,
          tokenId: claimTwo.receipt!.tokenId,
        },
      },
      signedPirateZone: {
        pdnsImage: PDNS_IMAGE,
        hsdImage: HSD_IMAGE,
        initialPublish: {
          action: publish1.action,
          serial: publish1.serial,
          coverage: publish1.coverage,
          projectionBlockNumber: publish1.projectionBlockNumber,
          projectionBlockHash: publish1.projectionBlockHash,
          activeKeyTags: publish1.activeKeyTags,
          verifiedDnskeySigningKeyTags: zoneHealth2.verifiedDnskeySigningKeyTags,
          verifiedSoaKeyTags: zoneHealth2.verifiedSoaKeyTags,
          sha256Ds: pirateSha256Ds,
          publishedClaimedLabels: publish1.publishedClaimedLabels,
          preservedDelegations: publish1.preservedDelegations,
        },
        dsLifecycleTransitions: {
          beforeParentDs: {
            delegationSecurity: evalBeforeDs.delegationSecurity,
            secureDelegationVerified: evalBeforeDs.secureDelegationVerified,
            dsUpdateRequired: evalBeforeDs.dsUpdateRequired,
          },
          afterParentDs: {
            delegationSecurity: evalAfterDs.delegationSecurity,
            parentDsMatchesLiveDnskey: evalAfterDs.parentDsMatchesLiveDnskey,
            authoritativeDnssecValid: evalAfterDs.authoritativeDnssecValid,
            secureDelegationVerified: evalAfterDs.secureDelegationVerified,
            authenticatedRoutingAllowed: evalAfterDs.authenticatedRoutingAllowed,
            dsUpdateRequired: evalAfterDs.dsUpdateRequired,
            parentBlockHeight: parentAfterDs.chainHeight,
          },
        },
        afterTransferRepublish: {
          action: publish2.action,
          serial: publish2.serial,
          keyTagsUnchanged: true,
          publishedClaimedLabels: publish2.publishedClaimedLabels,
          memberOneAfterTransferRcode: memberOneAfterTransfer.rcode,
        },
      },
      mixedDelegationReadbacks: {
        claimedPirateA: { name: "member001.pirate.", rcode: memberOneA.rcode, ad: memberOneA.ad, values: ["198.51.100.42"] },
        claimedPirateTxt: { name: "member001.pirate.", rcode: memberOneTxt.rcode, ad: memberOneTxt.ad, values: [[`v=pirate-v4;holder=${stack.accounts.memberA.address}`]] },
        separatelyDelegatedSubzoneA: { name: "app.partner.pirate.", rcode: partnerAppA.rcode, ad: partnerAppA.ad, values: ["203.0.113.77"], partnerKeyTags: partnerReceipt.activeKeyTags },
        separatelyDelegatedSubzoneTxt: { name: "app.partner.pirate.", rcode: partnerAppTxt.rcode, ad: partnerAppTxt.ad, values: [["delegated-authority=partner.pirate"]] },
        unclaimedPirateNsec3: { name: "missing99.pirate.", rcode: missingA.rcode, ad: missingA.ad },
        memberTwoAfterTransferA: { name: "member002.pirate.", rcode: memberTwoStillLive.rcode, ad: memberTwoStillLive.ad, values: ["198.51.100.43"] },
        separatelyDelegatedHip5Tld: {
          name: resolvedClub.name,
          hsdParentNs: clubEvmNs,
          tokenId: resolvedClub.token.tokenId.toString(),
          holder: resolvedClub.token.holder,
          dnsA: resolvedClub.records.dns.A?.values,
          dnsTxt: resolvedClub.records.dns.TXT?.values,
        },
        digSnapshots: {
          member001PirateA: digMemberOneA,
          appPartnerPirateA: digPartnerAppA,
        },
      },
    };

    const output = `${JSON.stringify(report, null, 2)}\n`;
    if (values.out) writeFileSync(values.out, output);
    process.stdout.write(output);
  } finally {
    await stack.dispose();
    for (const c of containers) {
      try { docker(["rm", "-f", c]); } catch {}
    }
    try { docker(["network", "rm", netName]); } catch {}
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
