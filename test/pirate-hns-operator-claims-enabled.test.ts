// End-to-end and behavioral tests for the unmounted operator `claimsEnabled`
// route (`services/pirate-operator-claims-api.ts`) and single-transaction atomic
// writer (`packages/community-names/operator-claims-audit.ts`) against live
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
import { listOperatorClaimsAudits, writeClaimsEnabledWithAudit } from "../packages/community-names/operator-claims-audit.ts";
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

test("Operator claimsEnabled route (single-transaction): auth, CSRF, GET agreement, immediate stop, open guards, atomic write+audit, and deadline", { timeout: 180_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const tmpBase = process.env.TMPDIR ?? tmpdir();
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(join(tmpBase, "operator-claims-api-"));
  const claimsDbPath = join(dir, "claims.sqlite");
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
  let onRpcCall: (() => void) | undefined;
  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    onRpcCall?.();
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

  // Serialized claim writer executing `writeClaimsEnabledWithAudit` inside its queue,
  // then syncing the running claim server's in-memory TLD routing cache after commit.
  let writerCalls = 0;
  let beforeWriterMutate: (() => Promise<void> | void) | undefined;
  let writeChain = Promise.resolve();
  const claimWriter: SerializedClaimsWriterPort = {
    async setClaimsEnabled(input) {
      let out!: Awaited<ReturnType<SerializedClaimsWriterPort["setClaimsEnabled"]>>;
      let err: unknown;
      writeChain = writeChain.then(async () => {
        writerCalls += 1;
        if (beforeWriterMutate) await beforeWriterMutate();
        clockMs += 100;
        const result = await writeClaimsEnabledWithAudit(claimsDbPath, input, () => clockMs);
        if (result.ok) {
          // Sync running claim server's in-memory `tldEntries` cache without bumping version twice.
          const savedClock = clockMs;
          clockMs = result.updatedAtMs;
          await claimServer.setClaimsEnabled(input.tld, input.enabled);
          clockMs = savedClock;
        }
        out = result;
      }).catch((e) => { err = e; });
      await writeChain;
      if (err) throw err;
      return out;
    },
  };

  const pricingState: OperatorClaimsPricingState = "paid";
  let signerReady: { ok: true } | { ok: false; reason?: string } = { ok: true };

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

  await t.test("auth boundaries, fail-closed Origin/Sec-Fetch-Site/CSRF precedence, chain 4326, missing/retired/version", async () => {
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
    assert.deepEqual(getOk.data.recentAudits, []);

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
    const csrfPrecedence = await callApi("POST", "fleet", body, { auth: "admin", patch: { verifyCsrf: () => false } });
    assert.equal(csrfPrecedence.status, 403);
    assert.equal(csrfPrecedence.data.error, "csrf_failed");
    assert.equal((await callApi("POST", "fleet", body, { auth: "admin", contentType: "text/plain" })).status, 400);
    assert.equal((await callApi("POST", "fleet", JSON.stringify({ claimsEnabled: false, reviewedVersion: ver, requestId: "0x" + "aa".repeat(32) }), { auth: "admin" })).status, 400);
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

  await t.test("Stop works offline, updates live claim server, preserves holdings, and unchanged no-op skips RPC & audit", async () => {
    rpcOutage = true;
    try {
      // Unchanged claimsEnabled: true during RPC outage returns 200 changed: false with zero RPC/write/audit
      const callsBeforeNoopTrue = writerCalls;
      const noopTrue = await callApi("POST", "fleet", {
        claimsEnabled: true, reviewedVersion: readRow("fleet").updatedAtMs,
      }, { auth: "admin" });
      assert.equal(noopTrue.status, 200);
      assert.equal(noopTrue.data.changed, false);
      assert.equal(noopTrue.data.claimsEnabled, true);
      assert.equal(writerCalls, callsBeforeNoopTrue);

      const ver = readRow("fleet").updatedAtMs;
      const stop = await callApi("POST", "fleet", {
        claimsEnabled: false, reviewedVersion: ver,
      }, { auth: "delegate-fleet", secFetchSite: "same-origin" });
      assert.equal(stop.status, 200);
      assert.equal(stop.data.claimsEnabled, false);
      assert.equal(stop.data.changed, true);
      assert.equal(stop.data.salesEnabled, null);
      assert.equal(stop.data.existingClaimsPreserved, true);
      assert.ok(stop.data.auditId);

      // Running claim server immediately rejects new free claims while existing holding stays intact
      assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, false);
      const blocked = await fetch(`${claimServer.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ tld: "fleet", label: "sailor002", idempotencyKey: "blocked-after-stop-0001" }),
      });
      assert.notEqual(blocked.status, 200);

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

      // Unchanged no-op on false skips claimWriter and audit insert
      const callsBeforeNoopFalse = writerCalls;
      const noopFalse = await callApi("POST", "fleet", {
        claimsEnabled: false, reviewedVersion: stop.data.version,
      }, { auth: "admin" });
      assert.equal(noopFalse.status, 200);
      assert.equal(noopFalse.data.changed, false);
      assert.equal(writerCalls, callsBeforeNoopFalse);
    } finally {
      rpcOutage = false;
    }

    const splitGet = await callApi("GET", "fleet", undefined, { auth: "admin" });
    assert.equal(splitGet.status, 200);
    assert.equal(splitGet.data.claimsEnabled, false);
    assert.equal(splitGet.data.salesEnabled, true);
    assert.equal(splitGet.data.salesHeadAgreement, "agreed");
    assert.equal(splitGet.data.recentAudits.length, 1);
  });

  await t.test("Open enforces safe/latest binding, scope hash, pause, lapse, successor, signer, and single-tx atomicity + writer deadline", async () => {
    const ver = readRow("fleet").updatedAtMs;

    // Bad signer rejected
    signerReady = { ok: false, reason: "signer_key_missing" };
    assert.equal((await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" })).data.error, "signer_key_missing");
    signerReady = { ok: true };

    // Disagreeing safe/latest heads rejected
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

    // Paused authority rejected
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

    // Replacement installation scope.authorizationHash rejected (split -> heads_unsettled, settled -> scope_not_authorized)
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
      assert.equal((await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" })).data.error, "heads_unsettled");
      lagSafeHex = undefined;
      await stack.settle();
      assert.equal((await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" })).data.error, "scope_not_authorized");
    } finally {
      lagSafeHex = undefined;
      await stack.testClient.revert({ id: snapScope });
    }

    // Locked claims DB rolls back BOTH flag and audit atomically (503, zero flag change, zero audit)
    const auditsBeforeLock = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;
    const lockConn = new DatabaseSync(claimsDbPath);
    lockConn.exec("BEGIN IMMEDIATE");
    try {
      const locked = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" });
      assert.equal(locked.status, 503);
      assert.equal(readRow("fleet").claimsEnabled, false);
    } finally {
      lockConn.exec("ROLLBACK");
      lockConn.close();
    }
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsBeforeLock);

    // Authority deadline expiring during verifySignerConfig, recheckAuthorization, OR queued inside claimWriter -> 409 authority_lapsed (zero mutation, zero audit)
    const snapDeadline = await stack.testClient.snapshot();
    try {
      const authOnChain = (await stack.publicClient.readContract({
        address: stack.registry, abi, functionName: "authority", args: [fleet.namespaceId],
      })) as { validUntil: bigint };
      await stack.testClient.setNextBlockTimestamp({ timestamp: authOnChain.validUntil - 20n });
      await stack.settle();
      const baseSrc = await stack.sourceOptions();

      let testNow = baseSrc.now!();
      const inSigner = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, {
        auth: "admin",
        patch: {
          sourceOptions: { ...baseSrc, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => testNow },
          verifySignerConfig: async () => { testNow = authOnChain.validUntil + 1n; return { ok: true }; },
        },
      });
      assert.equal(inSigner.status, 409);
      assert.equal(inSigner.data.error, "authority_lapsed");

      testNow = baseSrc.now!();
      const inRecheck = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, {
        auth: "admin",
        patch: {
          sourceOptions: { ...baseSrc, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => testNow },
          recheckAuthorization: async () => {
            testNow = authOnChain.validUntil + 1n;
            return { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: true };
          },
        },
      });
      assert.equal(inRecheck.status, 409);
      assert.equal(inRecheck.data.error, "authority_lapsed");

      testNow = baseSrc.now!();
      beforeWriterMutate = () => { testNow = authOnChain.validUntil + 1n; };
      try {
        const inQueue = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, {
          auth: "admin",
          patch: { sourceOptions: { ...baseSrc, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => testNow } },
        });
        assert.equal(inQueue.status, 409);
        assert.equal(inQueue.data.error, "authority_lapsed");
        assert.equal(readRow("fleet").claimsEnabled, false);
        assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsBeforeLock);
      } finally {
        beforeWriterMutate = undefined;
      }
    } finally {
      await stack.testClient.revert({ id: snapDeadline });
    }

    // Concurrent Open A + Open B on same reviewedVersion: exactly one succeeds, the other gets 409 version_changed, exactly 1 new audit
    await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, false]);
    await stack.settle();
    const [resA, resB] = await Promise.all([
      callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" }),
      callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: ver }, { auth: "admin" }),
    ]);
    const statuses = [resA.status, resB.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 200 ? resB : resA;
    assert.equal(winner.data.claimsEnabled, true);
    assert.equal(winner.data.changed, true);
    assert.equal(winner.data.salesEnabled, false);
    assert.equal(loser.data.error, "version_changed");
    assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, true);

    // On-chain salesEnabled remained false (Open never mutated it)
    const saleAfter = (await stack.publicClient.readContract({
      address: stack.registry, abi, functionName: "saleConfig", args: [fleet.namespaceId],
    })) as { salesEnabled: boolean };
    assert.equal(saleAfter.salesEnabled, false);

    // Exactly 2 durable audit rows in claims DB (1 stop + 1 open)
    const finalGet = await callApi("GET", "fleet", undefined, { auth: "admin" });
    assert.equal(finalGet.status, 200);
    assert.equal(finalGet.data.claimsEnabled, true);
    assert.equal(finalGet.data.salesEnabled, false);
    assert.equal(finalGet.data.salesHeadAgreement, "agreed");
    assert.equal(finalGet.data.recentAudits.length, 2);
    assert.equal(listOperatorClaimsAudits(claimsDbPath, `${COMMUNITY_ID.toLowerCase()}:31337:${stack.registry.toLowerCase()}:${stack.source.deployment.blockNumber}:fleet:${fleet.namespaceId.toLowerCase()}:1`).length, 2);
  });

  await t.test("Harm 3 regressions: actor revoked while queued in writer AND chain paused during verifySignerConfig (split & settled)", async () => {
    // 1. Actor revoked while waiting in claimWriter queue -> 403 with zero mutation & zero audit (both Stop and Open)
    const verOpen = readRow("fleet").updatedAtMs;
    const auditsBefore = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;
    let revokedInQueue = false;
    beforeWriterMutate = () => { revokedInQueue = true; };
    try {
      const stopRevoked = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: verOpen }, {
        auth: "admin",
        patch: {
          recheckAuthorization: () => revokedInQueue
            ? { status: "forbidden" }
            : { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: true },
        },
      });
      assert.equal(stopRevoked.status, 403);
      assert.equal(readRow("fleet").claimsEnabled, true);
      assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsBefore);
    } finally {
      beforeWriterMutate = undefined;
    }

    // Move to closed for Open tests
    const stopOk = await callApi("POST", "fleet", { claimsEnabled: false, reviewedVersion: verOpen }, { auth: "admin" });
    assert.equal(stopOk.status, 200);
    const closedVer = stopOk.data.version as number;
    const auditsClosed = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;

    revokedInQueue = false;
    beforeWriterMutate = () => { revokedInQueue = true; };
    try {
      const openRevoked = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVer }, {
        auth: "admin",
        patch: {
          recheckAuthorization: () => revokedInQueue
            ? { status: "forbidden" }
            : { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: true },
        },
      });
      assert.equal(openRevoked.status, 403);
      assert.equal(readRow("fleet").claimsEnabled, false);
      assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsClosed);
    } finally {
      beforeWriterMutate = undefined;
    }

    // 2. Chain paused during verifySignerConfig: split (safe unpaused, latest paused -> 409 heads_unsettled) AND settled (-> 409 authority_paused)
    const snapSplitPause = await stack.testClient.snapshot();
    try {
      const preSafe = await stack.publicClient.getBlock({ blockTag: "safe" });
      const splitPause = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVer }, {
        auth: "admin",
        patch: {
          verifySignerConfig: async () => {
            lagSafeHex = `0x${preSafe.number.toString(16)}`;
            const now = await stack.currentNow();
            const pauseAtt = {
              ...fleet.attestation, action: AttestationActionV5.Pause, controller: zeroAddress,
              expectedRevision: 1n, observedAt: now, validUntil: 0n, submitBy: now + 3600n,
            };
            await stack.writeReg(1, "pauseNamespace", [pauseAtt, await stack.signAttestation(pauseAtt)]);
            return { ok: true };
          },
        },
      });
      assert.equal(splitPause.status, 409);
      assert.equal(splitPause.data.error, "heads_unsettled");
      assert.equal(readRow("fleet").claimsEnabled, false);
    } finally {
      lagSafeHex = undefined;
      await stack.testClient.revert({ id: snapSplitPause });
    }

    const snapSettledPause = await stack.testClient.snapshot();
    try {
      const baseSrcSettled = await stack.sourceOptions();
      let settledNow = baseSrcSettled.now!();
      const settledPause = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVer }, {
        auth: "admin",
        patch: {
          sourceOptions: { ...baseSrcSettled, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 }, now: () => settledNow },
          verifySignerConfig: async () => {
            const now = await stack.currentNow();
            const pauseAtt = {
              ...fleet.attestation, action: AttestationActionV5.Pause, controller: zeroAddress,
              expectedRevision: 1n, observedAt: now, validUntil: 0n, submitBy: now + 3600n,
            };
            await stack.writeReg(1, "pauseNamespace", [pauseAtt, await stack.signAttestation(pauseAtt)]);
            await stack.settle();
            settledNow = await stack.currentNow();
            return { ok: true };
          },
        },
      });
      assert.equal(settledPause.status, 409);
      assert.equal(settledPause.data.error, "authority_paused");
      assert.equal(readRow("fleet").claimsEnabled, false);
      assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsClosed);
    } finally {
      await stack.testClient.revert({ id: snapSettledPause });
    }

    // 3. Actor revoked WHILE beforeCommit awaits Open RPC -> 403, zero flag change, zero audit row
    let revokedDuringBeforeCommitRpc = false;
    let inBeforeCommit = false;
    beforeWriterMutate = () => { inBeforeCommit = true; };
    onRpcCall = () => { if (inBeforeCommit) revokedDuringBeforeCommitRpc = true; };
    try {
      const revokedMidRpc = await callApi("POST", "fleet", { claimsEnabled: true, reviewedVersion: closedVer }, {
        auth: "admin",
        patch: {
          recheckAuthorization: () => revokedDuringBeforeCommitRpc
            ? { status: "forbidden" }
            : { status: "authenticated", actorId: "admin-1", role: "community_admin", csrfVerified: true },
        },
      });
      assert.equal(revokedMidRpc.status, 403);
      assert.equal(readRow("fleet").claimsEnabled, false);
      assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsClosed);
    } finally {
      beforeWriterMutate = undefined;
      onRpcCall = undefined;
    }
  });
});
