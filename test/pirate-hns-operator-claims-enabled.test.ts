// End-to-end and behavioral tests for the simplified unmounted operator
// `claimsEnabled` route (`services/pirate-operator-claims-api.ts`) and audit
// store (`packages/community-names/operator-claims-audit.ts`) against live
// Anvil V5 and a real running `startPirateNameClaimServer`.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getAddress, keccak256, stringToHex, zeroAddress, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sqliteOperatorClaimsAuditStore } from "../packages/community-names/operator-claims-audit.ts";
import { openReadOnlyClaimsDb } from "../packages/community-names/tld-store.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { AttestationActionV5 } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi as abi } from "../packages/community-names/v4-source.ts";
import { signEd25519ClaimAuthToken, startPirateNameClaimServer } from "../services/pirate-name-claim-server.ts";
import {
  operatorClaimsApi,
  type OperatorClaimsApiOptions,
  type OperatorClaimsAuthResult,
  type OperatorClaimsPricingState,
  type SerializedClaimsWriterPort,
} from "../services/pirate-operator-claims-api.ts";

const TRUSTED_ORIGIN = "https://operator.example";
const COMMUNITY_ID: Hex = `0x${"cd".repeat(32)}`;
const reqHex = (tag: string): Hex => keccak256(stringToHex(tag));

test("Operator claimsEnabled route (simplified): auth, CSRF, GET head agreement, immediate stop, open guards, idempotency, and audit", { timeout: 180_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const tmpBase = process.env.TMPDIR ?? tmpdir();
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(join(tmpBase, "operator-claims-api-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const auditDbPath = join(dir, "operator-claims-audit.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fleet = await stack.admitTld({
    tld: "fleet", communityId: COMMUNITY_ID, authTag: "fleet", scopeTag: "fleet-s", authorityLifetimeSeconds: 30n * 86400n,
  });
  const reef = await stack.admitTld({ tld: "reef", communityId: COMMUNITY_ID, authTag: "reef", scopeTag: "reef-s" });

  await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, true]);
  await stack.settle();

  const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
    async verifyNamespace() {
      return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
    },
    async verifyScope() {
      return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
    },
  });

  const issuer = generateKeyPairSync("ed25519");
  const issuerPubPem = issuer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerPrivPem = issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const audience = "pirate-name-claim-service:lane-f";
  let clockMs = Date.now();
  const gas = {
    gasLimit: 800_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    budgetBucket: keccak256(stringToHex("lane-f-bucket")),
    budgetLimitWei: 10_000_000_000_000_000n,
  };
  const claimServer = await startPirateNameClaimServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      tld: "fleet",
      tlds: [
        { tld: "fleet", claimsEnabled: true, authorization: fleet.scopeAuth },
        { tld: "reef", claimsEnabled: true, authorization: reef.scopeAuth },
      ],
      sqlitePath: claimsDbPath,
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      maxSourceAgeSeconds: 900,
      authorization: fleet.scopeAuth,
      timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
      gas,
      auth: {
        audience,
        maxTokenLifetimeSeconds: 300,
        clockSkewSeconds: 30,
        issuers: [{ issuer: "community-lane-f", communityId: COMMUNITY_ID, publicKeyPem: issuerPubPem, keyId: "k1" }],
      },
      suggestMaxAttempts: 6,
    },
    proofsByTld: {
      fleet: makeProofs(fleet.authHash, fleet.scopeAuth.evidenceHash),
      reef: makeProofs(reef.authHash, reef.scopeAuth.evidenceHash),
    },
    sourceOptions: async () => ({ ...(await stack.sourceOptions()), maxAgeSeconds: 900 }),
    signGrant: async (td) => stack.accounts.grantSigner.signTypedData(td as never),
    submitterAddress: stack.accounts.submitter.address,
    signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
    afterBroadcast: async () => { await stack.settle(); },
    nowMs: () => clockMs,
    startIndexerOnLaunch: false,
  });
  t.after(() => claimServer.close());

  const iat = Math.floor(Date.now() / 1000);
  const memberToken = await signEd25519ClaimAuthToken(
    issuerPrivPem,
    { iss: "community-lane-f", aud: audience, communityId: COMMUNITY_ID, subjectId: "member-1", recipient: stack.accounts.memberA.address, iat, exp: iat + 240 },
    "k1",
  );
  const seedClaim = await fetch(`${claimServer.url}/api/pirate-names/claims`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
    body: JSON.stringify({ tld: "fleet", label: "sailor001", idempotencyKey: "seed-claim-lane-f-0001" }),
  });
  assert.equal(seedClaim.status, 200, await seedClaim.text());
  await stack.settle();

  let rpcOutage = false;
  let lagSafeHex: string | undefined;
  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (rpcOutage) { res.writeHead(503).end("rpc unavailable"); return; }
    if (rpc.method === "eth_getBlockByNumber" && rpc.params?.[0] === "safe" && lagSafeHex) {
      rpc.params[0] = lagSafeHex;
    }
    const upstream = await fetch(stack.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rpc),
    });
    res.writeHead(200, { "content-type": "application/json" }).end(await upstream.text());
  });
  const proxyUrl = new URL(stack.rpcUrl);
  await new Promise<void>((resolve) => proxy.listen(0, proxyUrl.hostname, resolve));
  t.after(() => proxy.close());
  const proxyAddr = proxy.address();
  assert.ok(proxyAddr && typeof proxyAddr !== "string");
  proxyUrl.port = String(proxyAddr.port);

  let writerCalls = 0;
  let beforeWriterMutate: (() => Promise<void> | void) | undefined;
  let afterWriterMutate: (() => Promise<void> | void) | undefined;
  let writeChain = Promise.resolve();
  const claimWriter: SerializedClaimsWriterPort = {
    async setClaimsEnabled(input) {
      let out!: Awaited<ReturnType<SerializedClaimsWriterPort["setClaimsEnabled"]>>;
      writeChain = writeChain.then(async () => {
        writerCalls += 1;
        if (beforeWriterMutate) await beforeWriterMutate();
        if (input.notAfterUnixSec !== undefined && input.nowUnixSec && input.notAfterUnixSec <= input.nowUnixSec()) {
          out = { ok: false, reason: "authority_lapsed" };
          return;
        }
        const ro = openReadOnlyClaimsDb(claimsDbPath);
        const row = ro.listTlds({ includeRetired: true }).find((r) => r.tld === input.tld);
        ro.close();
        if (!row) { out = { ok: false, reason: "tld_not_found" }; return; }
        if (row.retired) { out = { ok: false, reason: "tld_retired" }; return; }
        if (row.enrollmentEpoch !== input.expectedEnrollmentEpoch) { out = { ok: false, reason: "enrollment_changed" }; return; }
        if (row.updatedAtMs !== input.expectedUpdatedAtMs) { out = { ok: false, reason: "version_changed" }; return; }
        clockMs += 100;
        await claimServer.setClaimsEnabled(input.tld, input.enabled);
        if (afterWriterMutate) await afterWriterMutate();
        out = { ok: true, claimsEnabled: input.enabled, updatedAtMs: clockMs };
      });
      await writeChain;
      return out;
    },
  };

  const pricingState: OperatorClaimsPricingState = "paid";
  let signerReady: { ok: true } | { ok: false; reason?: string } = { ok: true };
  const auditStore = sqliteOperatorClaimsAuditStore(auditDbPath);

  function readRow(tld: string) {
    const ro = openReadOnlyClaimsDb(claimsDbPath);
    try {
      const row = ro.listTlds({ includeRetired: true }).find((r) => r.tld === tld);
      assert.ok(row);
      return row;
    } finally { ro.close(); }
  }

  async function buildOptions(patch: Partial<OperatorClaimsApiOptions> = {}): Promise<OperatorClaimsApiOptions> {
    const base = await stack.sourceOptions();
    return {
      claimsDbPath,
      communityId: COMMUNITY_ID,
      sourceOptions: { ...base, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 } },
      trustedOrigin: TRUSTED_ORIGIN,
      auditStore,
      claimWriter,
      authenticate: (req): OperatorClaimsAuthResult => {
        const hdr = req.headers.get("x-test-auth");
        if (!hdr) return { status: "unauthenticated" };
        if (hdr === "forbidden") return { status: "forbidden" };
        if (hdr === "admin") return { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: true };
        if (hdr === "admin-no-csrf") return { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: false };
        if (hdr === "delegate-fleet") return { status: "authenticated", actorId: "delegate-1", role: "tld_delegate", delegatedTlds: ["fleet"], csrfVerified: true };
        if (hdr === "delegate-reef") return { status: "authenticated", actorId: "delegate-2", role: "tld_delegate", delegatedTlds: ["reef"], csrfVerified: true };
        return { status: "forbidden" };
      },
      readPricingState: () => pricingState,
      verifySignerConfig: () => signerReady,
      nowMs: () => clockMs,
      ...patch,
    };
  }

  async function callApi(
    method: string,
    tld: string,
    body?: unknown,
    opts: { auth?: string; origin?: string | null; secFetchSite?: string | null; query?: string; contentType?: string; patch?: Partial<OperatorClaimsApiOptions> } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.auth !== undefined) headers["x-test-auth"] = opts.auth;
    if (method === "POST") {
      if (opts.origin !== null) headers.origin = opts.origin ?? TRUSTED_ORIGIN;
      if (opts.secFetchSite !== undefined && opts.secFetchSite !== null) headers["sec-fetch-site"] = opts.secFetchSite;
      headers["content-type"] = opts.contentType ?? "application/json";
    }
    const req = new Request(`${TRUSTED_ORIGIN}/api/pirate-names/operator/tlds/${tld}/claims-enabled${opts.query ?? ""}`, {
      method, headers, body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body ?? {})) : undefined,
    });
    const res = await operatorClaimsApi(req, await buildOptions(opts.patch));
    assert.ok(res);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("vary"), "Cookie");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    return { status: res.status, headers: res.headers, data: JSON.parse(await res.text()) };
  }

  await t.test("dedicated audit store refuses existing claims database", () => {
    const bad = sqliteOperatorClaimsAuditStore(claimsDbPath);
    assert.throws(() => bad.listAudits("any"), /dedicated_claims_audit_store_required/);
  });

  await t.test("auth boundaries, fail-closed Origin/Sec-Fetch-Site/CSRF, chain 4326, missing/retired/version", async () => {
    assert.equal((await callApi("GET", "fleet")).status, 401);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "forbidden" })).status, 403);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "delegate-reef" })).status, 403);
    const getOk = await callApi("GET", "fleet", undefined, { auth: "delegate-fleet" });
    assert.equal(getOk.status, 200);
    assert.equal(getOk.data.claimsEnabled, true);
    assert.equal(getOk.data.salesEnabled, true);
    assert.equal(getOk.data.salesHeadAgreement, "agreed");
    assert.equal(getOk.data.pricingState, "paid");
    assert.equal(getOk.data.existingClaimsPreserved, true);

    const badMethod = await callApi("DELETE", "fleet", undefined, { auth: "admin" });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get("allow"), "GET, POST");
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin", query: "?x=1" })).status, 400);

    const ver = readRow("fleet").updatedAtMs;
    const body = { claimsEnabled: false, reviewedVersion: ver };
    assert.equal((await callApi("POST", "fleet", body, { auth: "admin", origin: "https://evil.example" })).data.error, "invalid_origin");
    assert.equal((await callApi("POST", "fleet", body, { auth: "admin", origin: null })).data.error, "invalid_origin");
    assert.equal((await callApi("POST", "fleet", body, { auth: "admin", secFetchSite: "cross-site" })).data.error, "cross_site_forbidden");
    const noCsrf = await callApi("POST", "fleet", body, { auth: "admin-no-csrf" });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.data.error, "csrf_failed");
    const csrfPrecedence = await callApi("POST", "fleet", body, {
      auth: "admin", patch: { verifyCsrf: () => false },
    });
    assert.equal(csrfPrecedence.status, 403);
    assert.equal(csrfPrecedence.data.error, "csrf_failed");
    assert.equal((await callApi("POST", "fleet", body, { auth: "admin", contentType: "text/plain" })).status, 400);
    assert.equal((await callApi("POST", "fleet", JSON.stringify({ claimsEnabled: false, reviewedVersion: ver, extra: "x" }), { auth: "admin" })).status, 400);
    assert.equal((await callApi("POST", "fleet", JSON.stringify({ claimsEnabled: false, reviewedVersion: ver, pad: "a".repeat(20_000) }), { auth: "admin" })).status, 400);

    // Commit-time auth revocation prevents mutation
    const beforeCalls = writerCalls;
    const revoked = await callApi("POST", "fleet", body, {
      auth: "admin", patch: { recheckAuthorization: () => ({ status: "forbidden" }) },
    });
    assert.equal(revoked.status, 403);
    assert.equal(writerCalls, beforeCalls);

    // Chain 4326 pin, wrong community, missing TLD, version mismatch, retired TLD
    const baseOpts = await buildOptions();
    assert.equal((await callApi("GET", "fleet", undefined, {
      auth: "admin", patch: { sourceOptions: { ...baseOpts.sourceOptions, source: { ...stack.source, chainId: 4326 } } },
    })).status, 503);
    assert.equal((await callApi("GET", "fleet", undefined, {
      auth: "admin", patch: { communityId: `0x${"11".repeat(32)}` },
    })).data.error, "indexer_scope_mismatch");
    assert.equal((await callApi("GET", "missingtld", undefined, { auth: "admin" })).status, 404);
    assert.equal((await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: ver + 1 }, { auth: "admin" })).data.error, "version_changed");

    await claimServer.retireTld("reef");
    assert.equal((await callApi("GET", "reef", undefined, { auth: "admin" })).data.error, "tld_retired");
  });

  await t.test("GET salesHeadAgreement reports heads_unsettled and unavailable cleanly", async () => {
    // Disagreement between safe and latest -> heads_unsettled with salesEnabled: null
    const preSafe = await stack.publicClient.getBlock({ blockTag: "safe" });
    const snap = await stack.testClient.snapshot();
    try {
      lagSafeHex = `0x${preSafe.number.toString(16)}`;
      await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, false]);
      const unsettled = await callApi("GET", "fleet", undefined, { auth: "admin" });
      assert.equal(unsettled.status, 200);
      assert.equal(unsettled.data.salesHeadAgreement, "heads_unsettled");
      assert.equal(unsettled.data.salesEnabled, null);
    } finally {
      lagSafeHex = undefined;
      await stack.testClient.revert({ id: snap });
    }

    // RPC outage -> unavailable with salesEnabled: null
    rpcOutage = true;
    try {
      const unavailable = await callApi("GET", "fleet", undefined, { auth: "admin" });
      assert.equal(unavailable.status, 200);
      assert.equal(unavailable.data.salesHeadAgreement, "unavailable");
      assert.equal(unavailable.data.salesEnabled, null);
    } finally {
      rpcOutage = false;
    }
  });

  await t.test("Stop works during RPC outage, updates live claim server immediately, preserves holdings, and writes one audit", async () => {
    rpcOutage = true;
    try {
      const ver = readRow("fleet").updatedAtMs;
      const stop = await callApi("POST", "fleet", {
        claimsEnabled: false, reviewedVersion: ver, requestId: reqHex("stop-outage-1"),
      }, { auth: "delegate-fleet", secFetchSite: "same-origin" });
      assert.equal(stop.status, 200);
      assert.equal(stop.data.claimsEnabled, false);
      assert.equal(stop.data.changed, true);
      assert.equal(stop.data.salesEnabled, null);
      assert.equal(stop.data.existingClaimsPreserved, true);
      assert.ok(stop.data.auditId);

      // Running claim server's in-memory listTlds AND HTTP claim endpoint immediately reject new claims
      assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, false);
      const blocked = await fetch(`${claimServer.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ tld: "fleet", label: "sailor002", idempotencyKey: "blocked-after-stop-0001" }),
      });
      assert.notEqual(blocked.status, 200);

      // Existing holding stays intact
      const ro = openReadOnlyClaimsDb(claimsDbPath);
      const existing = ro.findClaimedName("fleet", "sailor001");
      ro.close();
      assert.ok(existing);
      assert.equal(existing.claimedWallet, getAddress(stack.accounts.memberA.address));

      // Open during RPC outage is refused
      const openOutage = await callApi("POST", "fleet", {
        claimsEnabled: true, reviewedVersion: stop.data.version,
      }, { auth: "admin" });
      assert.equal(openOutage.status, 503);

      // Scoped requestId idempotent replay returns stored response without re-writing or re-auditing
      const callsBefore = writerCalls;
      const replay = await callApi("POST", "fleet", {
        claimsEnabled: false, reviewedVersion: ver, requestId: reqHex("stop-outage-1"),
      }, { auth: "admin" });
      assert.equal(replay.status, 200);
      assert.deepEqual(replay.data, stop.data);
      assert.equal(writerCalls, callsBefore);

      // Conflicting requestId reuse -> 409 request_id_conflict
      const conflict = await callApi("POST", "fleet", {
        claimsEnabled: true, reviewedVersion: ver, requestId: reqHex("stop-outage-1"),
      }, { auth: "admin" });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.data.error, "request_id_conflict");

      // Unchanged no-op skips claimWriter and audit insert
      const noop = await callApi("POST", "fleet", {
        claimsEnabled: false, reviewedVersion: stop.data.version,
      }, { auth: "admin" });
      assert.equal(noop.status, 200);
      assert.equal(noop.data.changed, false);
      assert.equal(writerCalls, callsBefore);
    } finally {
      rpcOutage = false;
    }

    // Split state (claimsEnabled: false, salesEnabled: true) is reported cleanly with no inferred pending op
    const splitGet = await callApi("GET", "fleet", undefined, { auth: "admin" });
    assert.equal(splitGet.status, 200);
    assert.equal(splitGet.data.claimsEnabled, false);
    assert.equal(splitGet.data.salesEnabled, true);
    assert.equal(splitGet.data.salesHeadAgreement, "agreed");
    assert.equal(splitGet.data.recentAudits.length, 1);
  });

  await t.test("Open on live Anvil V5 enforces safe/latest agreement, pause, lapse, active successor, signer ready, and never mutates salesEnabled", async () => {
    const ver = readRow("fleet").updatedAtMs;

    // Bad signer rejected
    signerReady = { ok: false, reason: "signer_key_missing" };
    assert.equal((await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" })).data.error, "signer_key_missing");
    signerReady = { ok: true };

    // Disagreeing safe/latest heads rejected with 409 heads_unsettled
    const preSafeOpen = await stack.publicClient.getBlock({ blockTag: "safe" });
    const snapDiff = await stack.testClient.snapshot();
    try {
      lagSafeHex = `0x${preSafeOpen.number.toString(16)}`;
      await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, false]);
      const diff = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" });
      assert.equal(diff.status, 409);
      assert.equal(diff.data.error, "heads_unsettled");
    } finally {
      lagSafeHex = undefined;
      await stack.testClient.revert({ id: snapDiff });
    }

    // Paused authority rejected (while Stop stays allowed during pause)
    const snapPause = await stack.testClient.snapshot();
    try {
      const now = await stack.currentNow();
      const pauseAtt = {
        ...fleet.attestation, action: AttestationActionV5.Pause, controller: zeroAddress,
        expectedRevision: 1n, observedAt: now, validUntil: 0n, submitBy: now + 3600n,
      };
      await stack.writeReg(1, "pauseNamespace", [pauseAtt, await stack.signAttestation(pauseAtt)]);
      await stack.settle();
      assert.equal((await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" })).data.error, "authority_paused");
    } finally {
      await stack.testClient.revert({ id: snapPause });
    }

    // Lapsed authority rejected
    const snapLapse = await stack.testClient.snapshot();
    try {
      await stack.testClient.increaseTime({ seconds: 31 * 86400 });
      await stack.settle();
      assert.equal((await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" })).data.error, "authority_lapsed");
    } finally {
      await stack.testClient.revert({ id: snapLapse });
    }

    // Active successor rejected
    const snapSucc = await stack.testClient.snapshot();
    try {
      await stack.writeReg(0, "proposeSuccessor", [fleet.namespaceId, stack.paymentToken]);
      const succ = (await stack.publicClient.readContract({
        address: stack.registry, abi, functionName: "successor", args: [fleet.namespaceId],
      })) as { activateAfter: bigint };
      await stack.testClient.setNextBlockTimestamp({ timestamp: succ.activateAfter + 1n });
      await stack.writeReg(0, "activateSuccessor", [fleet.namespaceId]);
      await stack.settle();
      assert.equal((await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" })).data.error, "successor_active");
    } finally {
      await stack.testClient.revert({ id: snapSucc });
    }

    // Turn off on-chain salesEnabled to prove Open NEVER switches salesEnabled by itself
    await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, false]);
    await stack.settle();

    const opened = await callApi("POST", "fleet", {
      claimsEnabled: true, reviewedVersion: ver, requestId: reqHex("open-ok-1"),
    }, { auth: "admin" });
    assert.equal(opened.status, 200);
    assert.equal(opened.data.claimsEnabled, true);
    assert.equal(opened.data.changed, true);
    assert.equal(opened.data.salesEnabled, false);
    assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, true);

    // On-chain salesEnabled remained false (Open never mutated it)
    const saleAfter = (await stack.publicClient.readContract({
      address: stack.registry, abi, functionName: "saleConfig", args: [fleet.namespaceId],
    })) as { salesEnabled: boolean };
    assert.equal(saleAfter.salesEnabled, false);

    // Exactly 2 durable audit entries (1 stop + 1 open)
    const finalGet = await callApi("GET", "fleet", undefined, { auth: "admin" });
    assert.equal(finalGet.status, 200);
    assert.equal(finalGet.data.claimsEnabled, true);
    assert.equal(finalGet.data.salesEnabled, false);
    assert.equal(finalGet.data.salesHeadAgreement, "agreed");
    assert.equal(finalGet.data.recentAudits.length, 2);
  });

  await t.test("Round 2 regressions: unchanged true during outage, locked audit DB, overlapping requestId, late lapse, and scope hash", async () => {
    // 1. Unchanged claimsEnabled: true succeeds during an RPC outage with zero RPC/writer/audit calls
    rpcOutage = true;
    const callsBeforeNoop = writerCalls;
    const auditsBeforeNoop = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;
    const noopTrue = await callApi("POST", "fleet", {
      claimsEnabled: true, reviewedVersion: readRow("fleet").updatedAtMs, requestId: reqHex("noop-true-outage"),
    }, { auth: "admin" });
    rpcOutage = false;
    assert.equal(noopTrue.status, 200);
    assert.equal(noopTrue.data.changed, false);
    assert.equal(noopTrue.data.claimsEnabled, true);
    assert.equal(writerCalls, callsBeforeNoop);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsBeforeNoop);

    // Move fleet to claimsEnabled=false so we can test Open regressions cleanly
    const stopRes = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: readRow("fleet").updatedAtMs }, { auth: "admin" });
    assert.equal(stopRes.status, 200);
    const closedVer = stopRes.data.version as number;

    // 2. Locked audit DB aborts Open with 503 BEFORE mutating claimsEnabled (both with and without requestId)
    const lockConn = new DatabaseSync(auditDbPath);
    lockConn.exec("BEGIN IMMEDIATE");
    try {
      const callsBeforeLock = writerCalls;
      const lockedNoReq = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVer }, { auth: "admin" });
      assert.equal(lockedNoReq.status, 503);
      assert.equal(lockedNoReq.data.error, "audit_store_unavailable");
      const lockedWithReq = await callApi("POST", "fleet", {
        claimsEnabled: true, reviewedVersion: closedVer, requestId: reqHex("locked-req-1"),
      }, { auth: "admin" });
      assert.equal(lockedWithReq.status, 503);
      assert.equal(lockedWithReq.data.error, "audit_store_unavailable");
      assert.equal(writerCalls, callsBeforeLock);
      assert.equal(readRow("fleet").claimsEnabled, false);
    } finally {
      lockConn.exec("ROLLBACK");
      lockConn.close();
    }

    // 3. Clock advancing to validUntil during verifySignerConfig OR recheckAuthorization aborts Open with 409 authority_lapsed
    const snapLateLapse = await stack.testClient.snapshot();
    try {
      const authOnChain = (await stack.publicClient.readContract({
        address: stack.registry, abi, functionName: "authority", args: [fleet.namespaceId],
      })) as { validUntil: bigint };
      await stack.testClient.setNextBlockTimestamp({ timestamp: authOnChain.validUntil - 20n });
      await stack.settle();
      const baseSrc = await stack.sourceOptions();
      let testNow = baseSrc.now!();
      const callsBeforeLapse = writerCalls;
      const lapseInSigner = await callApi("POST", "fleet", {
        claimsEnabled: true, reviewedVersion: closedVer, requestId: reqHex("lapse-signer"),
      }, {
        auth: "admin",
        patch: {
          sourceOptions: { ...baseSrc, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => testNow },
          verifySignerConfig: async () => { testNow = authOnChain.validUntil + 1n; return { ok: true }; },
        },
      });
      assert.equal(lapseInSigner.status, 409);
      assert.equal(lapseInSigner.data.error, "authority_lapsed");
      assert.equal(writerCalls, callsBeforeLapse);

      testNow = baseSrc.now!();
      const lapseInRecheck = await callApi("POST", "fleet", {
        claimsEnabled: true, reviewedVersion: closedVer, requestId: reqHex("lapse-recheck"),
      }, {
        auth: "admin",
        patch: {
          sourceOptions: { ...baseSrc, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => testNow },
          recheckAuthorization: async () => {
            testNow = authOnChain.validUntil + 1n;
            return { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: true };
          },
        },
      });
      assert.equal(lapseInRecheck.status, 409);
      assert.equal(lapseInRecheck.data.error, "authority_lapsed");
      assert.equal(writerCalls, callsBeforeLapse);
    } finally {
      await stack.testClient.revert({ id: snapLateLapse });
    }

    // 4. Replacement installation scope.authorizationHash (split across safe/latest AND settled vs local authorizationJson)
    const snapScope = await stack.testClient.snapshot();
    try {
      const preSafeScope = await stack.publicClient.getBlock({ blockTag: "safe" });
      const replacementScope = {
        ...fleet.scopeAuth,
        installationId: keccak256(stringToHex("replacement-installation-2")),
        evidenceHash: keccak256(stringToHex("replacement-evidence-2")),
      };
      lagSafeHex = `0x${preSafeScope.number.toString(16)}`;
      await stack.writeReg(0, "authorizeScope", [
        replacementScope, stack.accounts.submitter.address, stack.accounts.grantSigner.address, 50n, 1n,
      ]);
      const splitScope = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVer }, { auth: "admin" });
      assert.equal(splitScope.status, 409);
      assert.equal(splitScope.data.error, "heads_unsettled");

      lagSafeHex = undefined;
      await stack.settle();
      const mismatchScope = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVer }, { auth: "admin" });
      assert.equal(mismatchScope.status, 409);
      assert.equal(mismatchScope.data.error, "scope_not_authorized");
    } finally {
      lagSafeHex = undefined;
      await stack.testClient.revert({ id: snapScope });
    }

    // 5. Overlapping same-requestId requests serialize cleanly (conflict -> 409 request_id_conflict, duplicate -> 409 request_in_progress)
    let releaseGate!: () => void;
    let enteredGate!: () => void;
    const gateEntered = new Promise<void>((r) => { enteredGate = r; });
    const gate = new Promise<void>((r) => { releaseGate = r; });
    const overlapId = reqHex("overlap-req-1");
    const callsBeforeOverlap = writerCalls;
    const inFlightOpen = callApi("POST", "fleet", {
      claimsEnabled: true, reviewedVersion: closedVer, requestId: overlapId,
    }, {
      auth: "admin",
      patch: {
        verifySignerConfig: async () => { enteredGate(); await gate; return { ok: true }; },
      },
    });
    await gateEntered;

    const overlapConflict = await callApi("POST", "fleet", {
      claimsEnabled: false, reviewedVersion: closedVer, requestId: overlapId,
    }, { auth: "admin" });
    assert.equal(overlapConflict.status, 409);
    assert.equal(overlapConflict.data.error, "request_id_conflict");

    const overlapDup = await callApi("POST", "fleet", {
      claimsEnabled: true, reviewedVersion: closedVer, requestId: overlapId,
    }, { auth: "admin" });
    assert.equal(overlapDup.status, 409);
    assert.equal(overlapDup.data.error, "request_in_progress");

    releaseGate();
    const doneOverlap = await inFlightOpen;
    assert.equal(doneOverlap.status, 200);
    assert.equal(doneOverlap.data.claimsEnabled, true);
    assert.equal(doneOverlap.data.changed, true);
    assert.equal(writerCalls, callsBeforeOverlap + 1);

    // Post-completion replay returns stored response with zero extra write
    const replayOverlap = await callApi("POST", "fleet", {
      claimsEnabled: true, reviewedVersion: closedVer, requestId: overlapId,
    }, { auth: "admin" });
    assert.equal(replayOverlap.status, 200);
    assert.deepEqual(replayOverlap.data, doneOverlap.data);
    assert.equal(writerCalls, callsBeforeOverlap + 1);
  });

  await t.test("Round 3 regressions: race, lateLock, interrupt/reversal/noid reconciliation, and post-reserve/queue deadline", async () => {
    // Enable salesEnabled=true on-chain so reconciled Open audits prove original observedSalesEnabled=true is preserved
    await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, true]);
    await stack.settle();

    // 1. race: Open A paused at verifySignerConfig, Open B succeeds, A fails signer_not_ready; retrying A returns 409 version_changed
    const stopForRace = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: readRow("fleet").updatedAtMs }, { auth: "admin" });
    assert.equal(stopForRace.status, 200);
    const raceBaseVer = stopForRace.data.version as number;
    const auditsBeforeRace = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;

    let releaseA!: () => void;
    let enteredA!: () => void;
    const aEntered = new Promise<void>((r) => { enteredA = r; });
    const aGate = new Promise<void>((r) => { releaseA = r; });
    const reqA = reqHex("race-open-a");
    const openA = callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: raceBaseVer, requestId: reqA }, {
      auth: "admin",
      patch: { verifySignerConfig: async () => { enteredA(); await aGate; return { ok: false, reason: "signer_not_ready" }; } },
    });
    await aEntered;
    const openB = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: raceBaseVer, requestId: reqHex("race-open-b") }, { auth: "admin" });
    assert.equal(openB.status, 200);
    releaseA();
    assert.equal((await openA).status, 409);
    const retryA = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: raceBaseVer, requestId: reqA }, { auth: "admin" });
    assert.equal(retryA.status, 409);
    assert.equal(retryA.data.error, "version_changed");
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsBeforeRace + 1);

    // 2. lateLock: audit DB locks during recheckAuthorization -> 503, zero write, retry after unlock succeeds (never stuck)
    const stopForLock = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: readRow("fleet").updatedAtMs }, { auth: "admin" });
    const lateLockVer = stopForLock.data.version as number;
    const lateLockReq = reqHex("late-lock-1");
    let lateConn: DatabaseSync | undefined;
    const callsBeforeLateLock = writerCalls;
    try {
      const locked = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: lateLockVer, requestId: lateLockReq }, {
        auth: "admin",
        patch: {
          recheckAuthorization: async () => {
            lateConn = new DatabaseSync(auditDbPath);
            lateConn.exec("BEGIN IMMEDIATE");
            return { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: true };
          },
        },
      });
      assert.equal(locked.status, 503);
      assert.equal(locked.data.error, "audit_store_unavailable");
      assert.equal(writerCalls, callsBeforeLateLock);
      assert.equal(readRow("fleet").claimsEnabled, false);
    } finally {
      lateConn?.exec("ROLLBACK");
      lateConn?.close();
    }
    const afterUnlock = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: lateLockVer, requestId: lateLockReq }, { auth: "admin" });
    assert.equal(afterUnlock.status, 200);
    assert.equal(afterUnlock.data.claimsEnabled, true);

    // 3. interrupt + noid: audit DB locks right after claimWriter commits Open (NO requestId) -> 503; after unlock, GET reconciles with original observedSalesEnabled=true
    const stopForNoid = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: readRow("fleet").updatedAtMs }, { auth: "admin" });
    const noidVer = stopForNoid.data.version as number;
    const auditsBeforeNoid = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;
    let noidLock: DatabaseSync | undefined;
    afterWriterMutate = () => {
      noidLock = new DatabaseSync(auditDbPath);
      noidLock.exec("BEGIN IMMEDIATE");
    };
    try {
      const interrupted = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: noidVer }, { auth: "admin" });
      assert.equal(interrupted.status, 503);
      assert.equal(interrupted.data.error, "audit_store_unavailable");
      assert.equal(readRow("fleet").claimsEnabled, true);
    } finally {
      afterWriterMutate = undefined;
      noidLock?.exec("ROLLBACK");
      noidLock?.close();
    }
    const reconciledGet = await callApi("GET", "fleet", undefined, { auth: "admin" });
    assert.equal(reconciledGet.status, 200);
    assert.equal(reconciledGet.data.recentAudits.length, auditsBeforeNoid + 1);
    assert.equal(reconciledGet.data.recentAudits[0].afterClaimsEnabled, true);
    assert.equal(reconciledGet.data.recentAudits[0].observedSalesEnabled, true);

    // 4. interrupt + reversal: audit DB locks right after claimWriter commits Open (WITH requestId); after unlock, a Stop runs FIRST, then GET shows both audits and retrying Open's requestId replays 200 with salesEnabled: true
    const stopForRev = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: readRow("fleet").updatedAtMs }, { auth: "admin" });
    const revBaseVer = stopForRev.data.version as number;
    const auditsBeforeRev = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;
    const revOpenReq = reqHex("interrupt-rev-open");
    let revLock: DatabaseSync | undefined;
    afterWriterMutate = () => {
      revLock = new DatabaseSync(auditDbPath);
      revLock.exec("BEGIN IMMEDIATE");
    };
    try {
      const interrupted = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: revBaseVer, requestId: revOpenReq }, { auth: "admin" });
      assert.equal(interrupted.status, 503);
      assert.equal(readRow("fleet").claimsEnabled, true);
    } finally {
      afterWriterMutate = undefined;
      revLock?.exec("ROLLBACK");
      revLock?.close();
    }
    // Run Stop BEFORE retrying Open's requestId
    const laterStop = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: readRow("fleet").updatedAtMs }, { auth: "admin" });
    assert.equal(laterStop.status, 200);
    const revGet = await callApi("GET", "fleet", undefined, { auth: "admin" });
    assert.equal(revGet.data.recentAudits.length, auditsBeforeRev + 2);
    const replayRevOpen = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: revBaseVer, requestId: revOpenReq }, { auth: "admin" });
    assert.equal(replayRevOpen.status, 200);
    assert.equal(replayRevOpen.data.claimsEnabled, true);
    assert.equal(replayRevOpen.data.salesEnabled, true);

    // 5. deadline + queue: clock advancing during reserveAudit OR while queued in claimWriter returns 409 authority_lapsed with zero mutation & zero audit
    const snapQueue = await stack.testClient.snapshot();
    try {
      const authOnChain = (await stack.publicClient.readContract({
        address: stack.registry, abi, functionName: "authority", args: [fleet.namespaceId],
      })) as { validUntil: bigint };
      await stack.testClient.setNextBlockTimestamp({ timestamp: authOnChain.validUntil - 20n });
      await stack.settle();
      const baseSrc = await stack.sourceOptions();
      const closedVerQ = readRow("fleet").updatedAtMs;
      const auditsBeforeQ = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;

      // 5a: expire during reserveAudit
      let qNow = baseSrc.now!();
      const wrappedStore = {
        ...auditStore,
        reserveAudit: (sk: string, entry: Parameters<typeof auditStore.reserveAudit>[1]) => {
          auditStore.reserveAudit(sk, entry);
          qNow = authOnChain.validUntil + 1n;
        },
      };
      const callsBeforeQ = writerCalls;
      const lapsedAfterReserve = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVerQ }, {
        auth: "admin",
        patch: {
          auditStore: wrappedStore,
          sourceOptions: { ...baseSrc, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => qNow },
        },
      });
      assert.equal(lapsedAfterReserve.status, 409);
      assert.equal(lapsedAfterReserve.data.error, "authority_lapsed");
      assert.equal(writerCalls, callsBeforeQ);
      assert.equal(readRow("fleet").claimsEnabled, false);

      // 5b: expire while queued inside claimWriter right before mutation
      qNow = baseSrc.now!();
      beforeWriterMutate = () => { qNow = authOnChain.validUntil + 1n; };
      try {
        const lapsedInQueue = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVerQ }, {
          auth: "admin",
          patch: {
            sourceOptions: { ...baseSrc, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => qNow },
          },
        });
        assert.equal(lapsedInQueue.status, 409);
        assert.equal(lapsedInQueue.data.error, "authority_lapsed");
        assert.equal(readRow("fleet").claimsEnabled, false);
        assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsBeforeQ);
      } finally {
        beforeWriterMutate = undefined;
      }
    } finally {
      await stack.testClient.revert({ id: snapQueue });
    }
  });
});
