import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { generatePrivateKey } from "viem/accounts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { computeHnsAuthorizationHashV5, encodeHnsBech32Address } from "../packages/community-names/hns-binding.ts";
import { generateProfileHostKeyPair, mintExactNameCertificate } from "../packages/community-names/profile-host-certs.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import { parseClaimServerConfig, startPirateNameClaimServer } from "../services/pirate-name-claim-server.ts";
import { createCommunityOperatorRoleResolver, operatorRoleRecheckApi } from "../services/pirate-operator-role-resolver.ts";
import { communityRuntime } from "./community-runtime.ts";

test("Manage starts from saved configuration and checks live access with DNS offline", { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "manage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const runtime = await communityRuntime();
  t.after(() => runtime.dispose());
  const tld = "fleet";
  const controller = stack.accounts.admin;
  const holder = encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(7));
  const nonce = "12".repeat(16);
  const ns = "ns.fleet.";
  const records = {
    network: "regtest" as const, holder, controller: controller.address, nonce,
    nameservers: [ns], glue: [{ name: ns, type: "A", address: "192.0.2.1" }],
  };
  const { scopeAuth } = await stack.admitTld({
    tld, authTag: "manage", scopeTag: "local", salesEnabled: true, reservedLabels: ["club"],
    authorizationHash: computeHnsAuthorizationHashV5({ tld, ...records }),
  });
  const scopeAuthorizationHash = await stack.publicClient.readContract({
    address: stack.registry, abi: sharedRegistryV4Abi, functionName: "scopeAuthorizationHash", args: [scopeAuth],
  });
  const { communityId } = scopeAuth;
  const context = { communityId, origin: "https://community.example" };
  const challenge = await loginChallenge(runtime.db, context, controller.address);
  const signature = await controller.signMessage({ message: challenge.message });
  const session = await loginVerify(runtime.db, context, challenge.id, signature, verifyLoginOffline);
  const cookie = session.cookie.split(";")[0]!;
  const roles = { db: runtime.db, context, getCurrentController: () => controller.address };
  const resolveOperatorRole = createCommunityOperatorRoleResolver(roles);

  // Change authority after the proxy signs, before the claim server's independent recheck.
  let revoked = false;
  let rechecks = 0;
  const serviceAuthToken = randomBytes(32).toString("hex");
  const upstreamServerName = "recheck.example";
  const keyMaterial = generateProfileHostKeyPair();
  const { certPem } = mintExactNameCertificate({ hostname: upstreamServerName, keyMaterial });
  const recheck = createServer({ cert: certPem, key: keyMaterial.privateKeyPem }, async (req, res) => {
    rechecks++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
    const request = new Request(context.origin + req.url, {
      method: req.method, headers, body: new Uint8Array(Buffer.concat(chunks)),
    });
    const reply = await operatorRoleRecheckApi(request, {
      ...roles, serviceAuthToken, getCurrentController: () => revoked ? stack.accounts.operatorB.address : controller.address,
    });
    res.writeHead(reply?.status ?? 404, { "content-type": "application/json" });
    res.end(await reply?.text());
  });
  await new Promise<void>(resolve => recheck.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>(resolve => {
    recheck.closeAllConnections();
    recheck.close(() => resolve());
  }));
  const address = recheck.address();
  assert.ok(address && typeof address !== "string");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const signingKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const issuer = "community";
  const audience = "claims";
  const sqlitePath = join(dir, "claims.sqlite");
  const policyDbPath = join(dir, "policy.sqlite");
  const plan = { scopeAuthorizationHash, enrollmentEpoch: 1, entranceLabel: "club", records };
  const operatorNamesRead = { expectedSourceSha256: stack.expectedSourceSha256, expected: { fleet: plan } };
  const config = {
    port: 0, tld, sqlitePath, indexerIntervalSeconds: 0,
    source: stack.source, expectedSourceSha256: stack.expectedSourceSha256, rpcUrl: stack.rpcUrl,
    authorization: scopeAuth, grantSignerPrivateKey: generatePrivateKey(), submitterPrivateKey: generatePrivateKey(),
    gas: { gasLimit: 500000, maxFeePerGas: 2000000000, maxPriorityFeePerGas: 1,
      budgetBucket: communityId, budgetLimitWei: "1000000000000000000" },
    auth: { audience, issuers: [{ issuer, communityId, keyId: "k1", publicKeyPem }] },
    hsd: { expectedNetwork: "regtest", nodeUrl: "http://127.0.0.1:1",
      expectedHolderAddress: holder, expectedGlueAddresses: ["192.0.2.1"] },
    operatorClaims: {
      trustedOrigin: context.origin,
      recheck: { upstreamUrl: `https://127.0.0.1:${address.port}`, upstreamServerName, upstreamCaPem: certPem, serviceAuthToken },
    },
    operatorNamesRead,
    operatorPolicy: { policyDbPath, entranceLabels: { fleet: "club" } },
  };
  const start = async (overrides: object = {}) => {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ ...config, ...overrides }, (_, v) => typeof v === "bigint" ? String(v) : v),
      { mode: 0o600 });
    return startPirateNameClaimServer({ config: parseClaimServerConfig(JSON.parse(readFileSync(path, "utf8"))) });
  };
  const change = (patch: object) => ({
    operatorNamesRead: { ...operatorNamesRead, expected: { fleet: { ...plan, ...patch } } },
  });
  const dns = (patch: object) => change({ records: { ...records, ...patch } });
  const delegation = stack.registry.toLowerCase() + ".31337._evm.";
  const wrongChain = stack.registry.toLowerCase() + ".6343._evm.";
  const wrongRegistry = controller.address.toLowerCase() + ".31337._evm.";
  const required = { ...config.hsd, requireEvmDelegation: true };
  for (const invalid of [
    { auth: undefined }, { grantSignerPrivateKey: undefined }, { submitterPrivateKey: undefined },
    { auth: { ...config.auth, issuers: [{ ...config.auth.issuers[0], communityId: scopeAuth.installationId }] } },
    { hsd: required }, { hsd: required, ...change({ records: undefined }) },
    ...[[wrongChain], [wrongRegistry], [delegation, wrongChain], ["bad._evm."]].map(targets =>
      ({ hsd: required, ...dns({ nameservers: [ns, ...targets] }) })),
    dns({ nonce: "34".repeat(16) }), dns({ controller: stack.accounts.operatorB.address }),
    dns({ network: "main" }), dns({ holder: encodeHnsBech32Address("rs", 0, new Uint8Array(20).fill(8)) }),
    dns({ nameservers: ["other.fleet."] }), dns({ glue: [] }),
    { hsd: { ...config.hsd, expectedGlueAddresses: "192.0.2.1" } },
    { operatorClaims: undefined },
    dns({ glue: [{ name: ns, type: "A", address: "192.0.2.2" }] }),
    dns({ glue: [{ name: ns, type: "AAAA", address: "192.0.2.1" }] }),
    { operatorNamesRead: { ...operatorNamesRead, expectedSourceSha256: "0".repeat(64) } },
    { operatorNamesRead: { ...operatorNamesRead, pdns: { apiKey: "unused" } } },
    { authorization: { ...scopeAuth, installationId: communityId } },
    change({ enrollmentEpoch: 2 }), change({ entranceLabel: undefined }), change({ entranceLabel: null }),
    { memberPayment: { dbPath: join(dir, "payment.sqlite"), entranceLabels: { fleet: "other" } } },
  ]) {
    await assert.rejects(start(invalid), /invalid_config/);
    assert.equal(existsSync(sqlitePath), false);
    assert.equal(existsSync(policyDbPath), false);
  }

  // Mining on a disposable chain can put its safe block ahead of the CLI's wall clock.
  const safe = await stack.publicClient.getBlock({ blockTag: "safe" });
  await delay(Math.max(0, Number(safe.timestamp) * 1000 - Date.now()));
  let server = await start();
  t.after(() => server.close());
  const base = "/api/pirate-names/operator/tlds";
  const get = async (suffix: string, status = 200) => {
    const response = await pirateNamesCommunityProxyApi(new Request(context.origin + base + suffix, { headers: { cookie } }), {
      ...roles, resolveOperatorRole,
      proxyConfig: { claimServiceBaseUrl: server.url, issuer, audience, communityId, keyId: "k1", signingKeyPem },
    });
    assert.ok(response);
    const body = await response.text();
    assert.equal(response.status, status, body);
    assert.ok(!body.includes(serviceAuthToken) && !body.includes(dir) && !body.includes(config.hsd.nodeUrl));
    return JSON.parse(body);
  };
  assert.equal((await fetch(server.url + base)).status, 401);
  assert.equal((await get("")).tlds[0].authorityStatus, "open");
  const detail = await get("/fleet");
  assert.deepEqual([detail.tld, detail.recordsStatus, detail.salesEnabled], [tld, "unknown", true]);
  const inspection = await get("/fleet/records");
  const binding = `names-v5=chain:31337;registry:${stack.registry.toLowerCase()};controller:${controller.address.toLowerCase()};holder:${holder};nonce:${nonce}`;
  assert.deepEqual(inspection.records, [
    { type: "TXT", expected: binding, found: null, status: "unknown" },
    { type: "NS", expected: ns, found: null, status: "unknown" },
    { type: "GLUE4", expected: ns + " 192.0.2.1", found: null, status: "unknown" },
    { type: "DS", expected: null, found: null, status: "unknown" },
  ]);
  const policy = await get("/fleet/policy");
  assert.deepEqual([policy.entranceLabel, policy.enrollmentEpoch, policy.scopeEnabled], ["club", 1, true]);
  revoked = true;
  const before = rechecks;
  assert.deepEqual(await get("/fleet/records", 403), { error: "forbidden" });
  assert.equal(rechecks, before + 1);
  revoked = false;
  await server.close();

  server = await start({ operatorPolicy: { policyDbPath } });
  assert.deepEqual((await get("/fleet/records")).records, inspection.records);
  assert.equal((await get("/fleet/policy")).entranceLabel, "club");
  await server.close();

  server = await start({ ...change({ records: undefined, entranceLabel: null }), operatorPolicy: { policyDbPath } });
  assert.deepEqual((await get("/fleet/records")).records, []);
  assert.equal((await get("/fleet/policy")).entranceLabel, null);
  await server.close();

  await t.test("required delegation and IPv6 match the live issuance proof across restart", async sub => {
    // Simulate only HSD's public RPC and coin response. Quotes run both real proof checks.
    const tip = "aa".repeat(32);
    const owner = { hash: "bb".repeat(32), index: 0 };
    const expanded = "2001:0db8:0000:0000:0000:0000:0000:0001";
    let observedIp = "2001:db8::1";
    let targets = [delegation];
    const node = createHttpServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === `/coin/${owner.hash}/0`) {
        res.end(JSON.stringify({ ...owner, height: 99, address: holder, covenant: { type: 7, action: "UPDATE" } }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const { method } = JSON.parse(Buffer.concat(chunks).toString());
      const responses: Record<string, unknown> = {
        getblockchaininfo: { chain: "regtest", blocks: 100, bestblockhash: tip },
        getblockheader: { hash: tip, height: 100, time: Math.floor(Date.now() / 1000) },
        getnameinfo: { info: { state: "CLOSED", transfer: 0, owner } },
        gettxout: { bestblock: tip, confirmations: 2, address: holder },
        getnameresource: { records: [
          { type: "TXT", txt: [binding] }, { type: "GLUE6", ns, address: observedIp },
          ...targets.map(target => ({ type: "NS", ns: target })),
        ] },
      };
      res.end(JSON.stringify({ result: responses[method] }));
    });
    await new Promise<void>(resolve => node.listen(0, "127.0.0.1", () => resolve()));
    sub.after(() => new Promise<void>(resolve => {
      node.closeAllConnections();
      node.close(() => resolve());
    }));
    const local = node.address();
    assert.ok(local && typeof local !== "string");
    const delegated = {
      sqlitePath: join(dir, "delegated.sqlite"),
      hsd: { ...required, nodeUrl: `http://127.0.0.1:${local.port}`, expectedGlueAddresses: [expanded] },
      ...dns({ nameservers: [ns, delegation], glue: [{ name: ns, type: "AAAA", address: "2001:db8::1" }] }),
    };
    const quote = () => server.service.quoteLabel("longlabel");
    for (const spelling of ["2001:db8::1", expanded]) {
      observedIp = spelling;
      server = await start(delegated);
      const result = await get("/fleet/records");
      assert.equal(result.needsSwitch, false);
      assert.deepEqual(result.records.slice(1, 4), [
        { type: "NS", expected: ns, found: [ns], status: "ok" },
        { type: "NS", expected: delegation, found: [delegation], status: "ok" },
        { type: "GLUE6", expected: ns + " 2001:db8::1", found: [ns + " 2001:db8::1"], status: "ok" },
      ]);
      assert.equal((await quote()).eligible, true);
      // A standalone NS can repeat the nameserver implied by GLUE. Each _evm NS counts.
      targets = [ns, delegation];
      assert.deepEqual((await get("/fleet/records")).records, result.records);
      targets = [ns, delegation, delegation];
      await assert.rejects(quote(), { code: "delegation_ambiguous", status: 503 });
      const duplicate = await get("/fleet/records");
      assert.deepEqual(duplicate.records.filter((row: { type: string }) => row.type === "NS"), [
        { type: "NS", expected: ns, found: [ns], status: "ok" },
        { type: "NS", expected: delegation, found: [delegation], status: "ok" },
        { type: "NS", expected: null, found: [delegation], status: "wrong" },
      ]);
      assert.equal(duplicate.recordsStatus, "wrong");
      assert.equal((await get("/fleet")).recordsStatus, "wrong");
      targets = [];
      assert.equal((await get("/fleet/records")).records[2].status, "missing");
      await assert.rejects(quote(), { code: "delegation_missing" });
      targets = [wrongChain];
      assert.equal((await get("/fleet/records")).needsSwitch, true);
      await assert.rejects(quote(), { code: "authority_stale" });
      targets = [delegation];
      observedIp = "2001:db8::2";
      assert.equal((await get("/fleet/records")).records[3].status, "wrong");
      await assert.rejects(quote(), { code: "authority_stale" });
      await server.close();
      const saved = readFileSync(delegated.sqlitePath);
      await assert.rejects(start({ ...delegated, ...dns({ nameservers: [ns],
        glue: [{ name: ns, type: "AAAA", address: "2001:db8::1" }] }) }), /invalid_config/);
      assert.deepEqual(readFileSync(delegated.sqlitePath), saved);
    }

    targets = [ns];
    observedIp = "2001:db8::1";
    server = await start({
      ...delegated, hsd: { ...delegated.hsd, requireEvmDelegation: false },
      ...dns({ nameservers: [ns], glue: [{ name: ns, type: "AAAA", address: observedIp }] }),
    });
    const optional = await get("/fleet/records");
    assert.equal(optional.needsSwitch, false);
    assert.deepEqual(optional.records.filter((row: { type: string }) => row.type === "NS"), [
      { type: "NS", expected: ns, found: [ns], status: "ok" },
    ]);
    assert.equal((await quote()).eligible, true);
    await server.close();
  });

  const mutate = (sql: string) => {
    const db = new DatabaseSync(sqlitePath);
    try { db.exec(sql); } finally { db.close(); }
    return readFileSync(sqlitePath);
  };
  const conflict = mutate(`UPDATE pirate_v4_tlds SET zone_policy_json = '{"nameservers":["other.fleet."]}'`);
  await assert.rejects(start(), /invalid_config/);
  assert.deepEqual(readFileSync(sqlitePath), conflict);
  const stale = mutate("UPDATE pirate_v4_tlds SET zone_policy_json = NULL, enrollment_epoch = 2");
  await assert.rejects(start(), /invalid_config/);
  assert.deepEqual(readFileSync(sqlitePath), stale);
  const mismatch = mutate(`UPDATE pirate_v4_tlds SET enrollment_epoch = 1,
    authorization_json = json_set(authorization_json, '$.installationId', community_id)
    FROM pirate_v5_db_scope`);
  await assert.rejects(start(), /invalid_config/);
  assert.deepEqual(readFileSync(sqlitePath), mismatch);

  const other = join(dir, "other.sqlite");
  const foreign = new DatabaseSync(other);
  try {
    foreign.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
    foreign.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, 6343, ?, ?, 0)")
      .run(communityId, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
  } finally {
    foreign.close();
  }
  const wrongScope = readFileSync(other);
  await assert.rejects(start({ sqlitePath: other }), /indexer_scope_mismatch/);
  assert.deepEqual(readFileSync(other), wrongScope);
});
