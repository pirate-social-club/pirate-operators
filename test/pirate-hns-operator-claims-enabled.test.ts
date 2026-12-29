// End-to-end and behavioral tests for the unmounted operator `claimsEnabled`
// route (`services/pirate-operator-claims-api.ts`) and dedicated store
// (`packages/community-names/operator-claims-store.ts`) against live Anvil V5
// and a real running `startPirateNameClaimServer`.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  decodeFunctionData,
  getAddress,
  keccak256,
  stringToHex,
  type Hex,
  type TransactionSerializedEIP1559,
} from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { sqliteOperatorClaimsStore } from "../packages/community-names/operator-claims-store.ts";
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

test("Operator claimsEnabled route: auth, CSRF, scope, emergency local stop, open guards, and live Anvil V5 C2 coordination", { timeout: 180_000 }, async (t) => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const tmpBase = process.env.TMPDIR ?? tmpdir();
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(join(tmpBase, "operator-claims-api-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const opsDbPath = join(dir, "operator-claims.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fleet = await stack.admitTld({ tld: "fleet", communityId: COMMUNITY_ID, authTag: "fleet", scopeTag: "fleet-s" });
  const reef = await stack.admitTld({ tld: "reef", communityId: COMMUNITY_ID, authTag: "reef", scopeTag: "reef-s" });

  // Enable sales initially on fleet so combined stop exercises C2 setSalesEnabled(false).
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

  // Start a real running claim server on fleet & reef so we prove serialized writer updates
  // its in-memory `tldEntries` cache and claim endpoints immediately.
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

  // Submit one real free claim on fleet so we prove existing holdings remain intact when claims stop.
  const iat = Math.floor(Date.now() / 1000);
  const memberToken = await signEd25519ClaimAuthToken(
    issuerPrivPem,
    {
      iss: "community-lane-f",
      aud: audience,
      communityId: COMMUNITY_ID,
      subjectId: "member-subject-1",
      recipient: stack.accounts.memberA.address,
      iat,
      exp: iat + 240,
    },
    "k1",
  );
  const claimRes = await fetch(`${claimServer.url}/api/pirate-names/claims`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
    body: JSON.stringify({ tld: "fleet", label: "sailor001", idempotencyKey: "seed-claim-1" }),
  });
  assert.equal(claimRes.status, 200, await claimRes.text());
  await stack.settle();

  // Controllable RPC proxy for simulating outages and lagging safe heads.
  let rpcOutage = false;
  let lagSafeHex: string | undefined;
  let forceLatestDiff = false;
  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (rpcOutage) {
      res.writeHead(503).end("rpc unavailable");
      return;
    }
    if (rpc.method === "eth_getBlockByNumber" && rpc.params?.[0] === "safe" && lagSafeHex) {
      rpc.params[0] = lagSafeHex;
    }
    const upstream = await fetch(stack.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpc),
    });
    const text = await upstream.text();
    if (forceLatestDiff && rpc.method === "eth_getBlockByNumber" && rpc.params?.[0] === "latest") {
      const parsed = JSON.parse(text);
      if (parsed.result) parsed.result.hash = `0x${"99".repeat(32)}`;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(parsed));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(text);
  });
  const proxyUrl = new URL(stack.rpcUrl);
  await new Promise<void>((resolve) => proxy.listen(0, proxyUrl.hostname, resolve));
  t.after(() => proxy.close());
  const proxyAddr = proxy.address();
  assert.ok(proxyAddr && typeof proxyAddr !== "string");
  proxyUrl.port = String(proxyAddr.port);

  // Serialized writer port wrapping the running claim server's in-memory + SQLite writer.
  let writerCalls = 0;
  let failWriterOnce = false;
  let writeChain = Promise.resolve();
  const claimWriter: SerializedClaimsWriterPort = {
    async setClaimsEnabled(input) {
      let out!: Awaited<ReturnType<SerializedClaimsWriterPort["setClaimsEnabled"]>>;
      writeChain = writeChain.then(async () => {
        writerCalls += 1;
        if (failWriterOnce) {
          failWriterOnce = false;
          throw new Error("simulated_writer_disconnect");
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
        out = { ok: true, claimsEnabled: input.enabled, updatedAtMs: clockMs };
      });
      await writeChain;
      return out;
    },
  };

  let pricingState: OperatorClaimsPricingState = "paid";
  let signerReady: { ok: true } | { ok: false; reason?: string } = { ok: true };
  const store = sqliteOperatorClaimsStore(opsDbPath);

  function readTldRow(tld: string) {
    const ro = openReadOnlyClaimsDb(claimsDbPath);
    try {
      const row = ro.listTlds({ includeRetired: true }).find((r) => r.tld === tld);
      assert.ok(row, `missing row for ${tld}`);
      return row;
    } finally {
      ro.close();
    }
  }

  async function buildOptions(patch: Partial<OperatorClaimsApiOptions> = {}): Promise<OperatorClaimsApiOptions> {
    const baseSource = await stack.sourceOptions();
    return {
      claimsDbPath,
      communityId: COMMUNITY_ID,
      sourceOptions: { ...baseSource, rpcUrl: proxyUrl.href, rpcRetry: { maxRetries: 0 } },
      trustedOrigin: TRUSTED_ORIGIN,
      store,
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
    opts: {
      auth?: string;
      origin?: string | null;
      secFetchSite?: string | null;
      query?: string;
      contentType?: string;
      patch?: Partial<OperatorClaimsApiOptions>;
    } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.auth !== undefined) headers["x-test-auth"] = opts.auth;
    if (method === "POST") {
      if (opts.origin !== null) headers.origin = opts.origin ?? TRUSTED_ORIGIN;
      if (opts.secFetchSite !== undefined && opts.secFetchSite !== null) headers["sec-fetch-site"] = opts.secFetchSite;
      headers["content-type"] = opts.contentType ?? "application/json";
    }
    const url = `${TRUSTED_ORIGIN}/api/pirate-names/operator/tlds/${tld}/claims-enabled${opts.query ?? ""}`;
    const req = new Request(url, {
      method,
      headers,
      body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body ?? {})) : undefined,
    });
    const res = await operatorClaimsApi(req, await buildOptions(opts.patch));
    assert.ok(res, "expected route match");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("vary"), "Cookie");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const data = JSON.parse(await res.text());
    return { status: res.status, headers: res.headers, data };
  }

  await t.test("dedicated store refuses existing claims database", () => {
    const badStore = sqliteOperatorClaimsStore(claimsDbPath);
    assert.throws(() => badStore.listAudits("any"), /dedicated_claims_store_required/);
  });

  await t.test("auth boundaries, CSRF/Origin/Sec-Fetch-Site fail-closed, and request validation", async () => {
    assert.equal((await callApi("GET", "fleet")).status, 401);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "forbidden" })).status, 403);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "delegate-reef" })).status, 403);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "delegate-fleet" })).status, 200);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).status, 200);

    const badMethod = await callApi("DELETE", "fleet", undefined, { auth: "admin" });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get("allow"), "GET, POST");
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin", query: "?x=1" })).status, 400);

    const payload = { requestId: "csrf-check", desiredClaimsEnabled: false, localOnly: true };
    assert.equal((await callApi("POST", "fleet", payload, { auth: "admin", origin: "https://evil.example" })).data.error, "invalid_origin");
    assert.equal((await callApi("POST", "fleet", payload, { auth: "admin", origin: null })).data.error, "invalid_origin");
    assert.equal((await callApi("POST", "fleet", payload, { auth: "admin", secFetchSite: "cross-site" })).data.error, "cross_site_forbidden");
    assert.equal((await callApi("POST", "fleet", payload, { auth: "admin", secFetchSite: "same-site" })).data.error, "cross_site_forbidden");
    const noCsrf = await callApi("POST", "fleet", payload, { auth: "admin-no-csrf" });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.data.error, "csrf_failed");
    assert.equal((await callApi("POST", "fleet", payload, { auth: "admin", contentType: "text/plain" })).status, 400);
    assert.equal((await callApi("POST", "fleet", JSON.stringify({ requestId: "big", desiredClaimsEnabled: false, pad: "a".repeat(20_000) }), { auth: "admin" })).status, 400);

    // Recheck authorization failure at commit time blocks mutation
    const beforeCalls = writerCalls;
    const recheckFail = await callApi("POST", "fleet", { requestId: "recheck-fail", desiredClaimsEnabled: false, localOnly: true }, {
      auth: "admin",
      patch: { recheckAuthorization: () => ({ status: "forbidden" }) },
    });
    assert.equal(recheckFail.status, 403);
    assert.equal(writerCalls, beforeCalls);
    assert.equal(readTldRow("fleet").claimsEnabled, true);
  });

  await t.test("scope, chain 4326 pin, missing/retired TLD, and epoch/version guards", async () => {
    const baseOpts = await buildOptions();
    const chain4326 = await callApi("GET", "fleet", undefined, {
      auth: "admin",
      patch: { sourceOptions: { ...baseOpts.sourceOptions, source: { ...stack.source, chainId: 4326 } } },
    });
    assert.equal(chain4326.status, 503);
    assert.equal(chain4326.data.error, "invalid_config");

    const wrongCommunity = await callApi("GET", "fleet", undefined, {
      auth: "admin",
      patch: { communityId: `0x${"11".repeat(32)}` },
    });
    assert.equal(wrongCommunity.status, 503);
    assert.equal(wrongCommunity.data.error, "indexer_scope_mismatch");

    assert.equal((await callApi("GET", "missingtld", undefined, { auth: "admin" })).status, 404);

    const row = readTldRow("fleet");
    const badEpoch = await callApi("POST", "fleet", {
      requestId: "bad-epoch", desiredClaimsEnabled: false, localOnly: true, expectedEnrollmentEpoch: row.enrollmentEpoch + 1,
    }, { auth: "admin" });
    assert.equal(badEpoch.status, 409);
    assert.equal(badEpoch.data.error, "enrollment_changed");

    const badVer = await callApi("POST", "fleet", {
      requestId: "bad-ver", desiredClaimsEnabled: false, localOnly: true, expectedUpdatedAtMs: row.updatedAtMs + 999,
    }, { auth: "admin" });
    assert.equal(badVer.status, 409);
    assert.equal(badVer.data.error, "version_changed");

    await claimServer.retireTld("reef");
    const retiredRes = await callApi("GET", "reef", undefined, { auth: "admin" });
    assert.equal(retiredRes.status, 409);
    assert.equal(retiredRes.data.error, "tld_retired");
  });

  await t.test("emergency localOnly stop during RPC outage updates live claim server while preserving holdings", async () => {
    rpcOutage = true;
    try {
      const getOutage = await callApi("GET", "fleet", undefined, { auth: "admin" });
      assert.equal(getOutage.status, 200);
      assert.equal(getOutage.data.claimsEnabled, true);
      assert.equal(getOutage.data.salesEnabled, null);
      assert.equal(getOutage.data.existingClaimsPreserved, true);

      const stop = await callApi("POST", "fleet", {
        requestId: "emerg-stop-1", desiredClaimsEnabled: false, localOnly: true,
      }, { auth: "delegate-fleet", secFetchSite: "same-origin" });
      assert.equal(stop.status, 200);
      assert.equal(stop.data.status, "complete");
      assert.equal(stop.data.mode, "local_only_stop");
      assert.equal(stop.data.claimsEnabled, false);
      assert.equal(stop.data.salesEnabled, null);
      assert.equal(stop.data.existingClaimsPreserved, true);

      // Running claim server's in-memory listTlds AND HTTP claim endpoint immediately reject new claims
      assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, false);
      const blockedClaim = await fetch(`${claimServer.url}/api/pirate-names/claims`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ tld: "fleet", label: "sailor002", idempotencyKey: "blocked-after-stop" }),
      });
      assert.notEqual(blockedClaim.status, 200);

      // Existing holding stays intact in claims DB
      const ro = openReadOnlyClaimsDb(claimsDbPath);
      const existing = ro.findClaimedName("fleet", "sailor001");
      ro.close();
      assert.ok(existing);
      assert.equal(existing.claimedWallet, getAddress(stack.accounts.memberA.address));

      // Opening during RPC outage is refused
      const openOutage = await callApi("POST", "fleet", {
        requestId: "open-during-outage", desiredClaimsEnabled: true,
      }, { auth: "admin" });
      assert.equal(openOutage.status, 503);
    } finally {
      rpcOutage = false;
    }
  });

  await t.test("free-only open enforces safe/latest binding, pause, lapse, active successor, signer readiness, and heads agreement", async () => {
    signerReady = { ok: false, reason: "signer_key_missing" };
    const badSigner = await callApi("POST", "fleet", { requestId: "open-bad-signer", desiredClaimsEnabled: true }, { auth: "admin" });
    assert.equal(badSigner.status, 409);
    assert.equal(badSigner.data.error, "signer_key_missing");
    signerReady = { ok: true };

    forceLatestDiff = true;
    const unsettled = await callApi("POST", "fleet", { requestId: "open-unsettled", desiredClaimsEnabled: true }, { auth: "admin" });
    forceLatestDiff = false;
    assert.equal(unsettled.status, 200);
    assert.equal(unsettled.data.status, "waiting");
    assert.equal(unsettled.data.reason, "heads_unsettled");

    const badBinding = await callApi("POST", "fleet", {
      requestId: "open-bad-binding",
      desiredClaimsEnabled: true,
      reviewedBinding: { bindingRevision: "999", authorizationHash: `0x${"aa".repeat(32)}` },
    }, { auth: "admin" });
    assert.equal(badBinding.status, 409);
    assert.equal(badBinding.data.error, "binding_changed");

    // Pause authority on-chain (using snapshot/revert so state restores cleanly)
    const snapPause = await stack.testClient.snapshot();
    try {
      const now = await stack.currentNow();
      const pauseAtt = {
        ...fleet.attestation,
        action: AttestationActionV5.Pause,
        expectedRevision: 1n,
        observedAt: now,
        validUntil: now + 3600n,
        submitBy: now + 3600n,
      };
      await stack.writeReg(1, "pauseNamespace", [pauseAtt, await stack.signAttestation(pauseAtt)]);
      await stack.settle();
      const pausedOpen = await callApi("POST", "fleet", { requestId: "open-paused", desiredClaimsEnabled: true }, { auth: "admin" });
      assert.equal(pausedOpen.status, 409);
      assert.equal(pausedOpen.data.error, "authority_paused");
    } finally {
      await stack.testClient.revert({ id: snapPause });
    }

    // Lapsed authority rejected
    const snapLapse = await stack.testClient.snapshot();
    try {
      await stack.testClient.increaseTime({ seconds: 10 * 86400 });
      await stack.settle();
      const lapsedOpen = await callApi("POST", "fleet", { requestId: "open-lapsed", desiredClaimsEnabled: true }, { auth: "admin" });
      assert.equal(lapsedOpen.status, 409);
      assert.equal(lapsedOpen.data.error, "authority_lapsed");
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
      const succOpen = await callApi("POST", "fleet", { requestId: "open-succ", desiredClaimsEnabled: true }, { auth: "admin" });
      assert.equal(succOpen.status, 409);
      assert.equal(succOpen.data.error, "successor_active");
    } finally {
      await stack.testClient.revert({ id: snapSucc });
    }

    // Healthy free-only open succeeds with NO on-chain transaction
    const opened = await callApi("POST", "fleet", { requestId: "open-free-ok", desiredClaimsEnabled: true }, { auth: "admin" });
    assert.equal(opened.status, 200);
    assert.equal(opened.data.status, "complete");
    assert.equal(opened.data.mode, "free_only_open");
    assert.equal(opened.data.claimsEnabled, true);
    assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, true);
  });

  await t.test("live Anvil V5 combined Stop: cancel, lagging safe head, tx claim conflict, completion, replay, and unchanged", async () => {
    const startStop = await callApi("POST", "fleet", { requestId: "comb-stop-1", desiredClaimsEnabled: false }, { auth: "admin" });
    assert.equal(startStop.status, 200);
    assert.equal(startStop.data.status, "awaiting_sales_tx");
    assert.equal(startStop.data.requiredSalesEnabled, false);
    assert.equal(startStop.data.claimsCompleted, false);
    assert.equal(startStop.data.salesCompleted, false);
    assert.equal(startStop.data.existingClaimsPreserved, true);
    const decoded = decodeFunctionData({ abi, data: startStop.data.call.data });
    assert.equal(decoded.functionName, "setSalesEnabled");
    assert.deepEqual(decoded.args, [fleet.namespaceId, false]);

    // Cancel (do not sign): local claimsEnabled remains true
    assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, true);

    // Pin safe behind the upcoming C2 tx to test lagging safe head preservation & unique tx claim
    const preSafe = await stack.publicClient.getBlock({ blockTag: "safe" });
    lagSafeHex = `0x${preSafe.number.toString(16)}`;
    const tx = await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, false]);
    await stack.settle();

    const lagging = await callApi("POST", "fleet", {
      operationId: startStop.data.operationId, transactionHash: tx.transactionHash,
    }, { auth: "admin" });
    assert.equal(lagging.status, 200);
    assert.equal(lagging.data.status, "waiting");
    assert.equal(lagging.data.reason, "heads_unsettled");

    // Claim is preserved while safe head lags
    const otherOpId = `0x${"55".repeat(32)}` as Hex;
    assert.equal(store.claimTx(31337, tx.transactionHash, otherOpId, clockMs).ok, false);

    // Release safe lag and resume WITHOUT re-passing transactionHash (uses persisted pendingTxHashes)
    lagSafeHex = undefined;
    const doneStop = await callApi("POST", "fleet", { operationId: startStop.data.operationId }, { auth: "admin" });
    assert.equal(doneStop.status, 200);
    assert.equal(doneStop.data.status, "complete");
    assert.equal(doneStop.data.mode, "combined_stop");
    assert.equal(doneStop.data.claimsEnabled, false);
    assert.equal(doneStop.data.salesEnabled, false);
    assert.equal(doneStop.data.salesCompleted, true);
    assert.equal(doneStop.data.claimsCompleted, true);
    assert.equal(doneStop.data.c2Proof.txHash, tx.transactionHash.toLowerCase());
    assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, false);

    // Idempotent replay: zero extra writer calls, zero duplicate audit
    const auditsAfterStop = (await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length;
    const callsBeforeReplay = writerCalls;
    const replay = await callApi("POST", "fleet", { requestId: "comb-stop-1", desiredClaimsEnabled: false }, { auth: "admin" });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.status, "complete");
    assert.equal(writerCalls, callsBeforeReplay);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsAfterStop);

    // Conflicting requestId reuse -> 409 request_id_conflict
    const conflict = await callApi("POST", "fleet", { requestId: "comb-stop-1", desiredClaimsEnabled: true }, { auth: "admin" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.error, "request_id_conflict");

    // Unchanged state -> 200 unchanged with zero writer calls and zero audit row
    const unchanged = await callApi("POST", "fleet", { requestId: "stop-noop", desiredClaimsEnabled: false }, { auth: "admin" });
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.data.status, "unchanged");
    assert.equal(writerCalls, callsBeforeReplay);
    assert.equal((await callApi("GET", "fleet", undefined, { auth: "admin" })).data.recentAudits.length, auditsAfterStop);
  });

  await t.test("live Anvil V5 combined Open: pricing gates, consent, partial_completion recovery without second tx", async () => {
    pricingState = "unknown";
    const unknownRes = await callApi("POST", "fleet", {
      requestId: "comb-open-unknown", desiredClaimsEnabled: true, reopenSales: true, confirmReopenSales: true,
    }, { auth: "admin" });
    assert.equal(unknownRes.status, 409);
    assert.equal(unknownRes.data.error, "pricing_refresh_required");

    pricingState = "free_only";
    const freeRes = await callApi("POST", "fleet", {
      requestId: "comb-open-free", desiredClaimsEnabled: true, reopenSales: true, confirmReopenSales: true,
    }, { auth: "admin" });
    assert.equal(freeRes.status, 409);
    assert.equal(freeRes.data.error, "no_paid_pricing_configured");

    pricingState = "paid";
    const noConfirm = await callApi("POST", "fleet", {
      requestId: "comb-open-noconf", desiredClaimsEnabled: true, reopenSales: true,
    }, { auth: "admin" });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.data.error, "confirmation_required");

    // Start two competing combined open operations to test 409 tx_already_claimed at HTTP level
    const open1 = await callApi("POST", "fleet", {
      requestId: "comb-open-1", desiredClaimsEnabled: true, reopenSales: true, confirmReopenSales: true,
    }, { auth: "admin" });
    const open2 = await callApi("POST", "fleet", {
      requestId: "comb-open-2", desiredClaimsEnabled: true, reopenSales: true, confirmReopenSales: true,
    }, { auth: "admin" });
    assert.equal(open1.status, 200);
    assert.equal(open1.data.status, "awaiting_sales_tx");
    assert.equal(open2.status, 200);
    assert.equal(open2.data.status, "awaiting_sales_tx");

    const openTx = await stack.writeReg(0, "setSalesEnabled", [fleet.namespaceId, true]);
    await stack.settle();

    // Simulate local writer failure after salesCompleted === true -> partial_completion
    failWriterOnce = true;
    const partial = await callApi("POST", "fleet", {
      operationId: open1.data.operationId, transactionHash: openTx.transactionHash,
    }, { auth: "admin" });
    assert.equal(partial.status, 503);
    assert.equal(partial.data.status, "partial_completion");
    assert.equal(partial.data.salesCompleted, true);
    assert.equal(partial.data.claimsCompleted, false);

    // Competing operation open2 trying to reuse openTx gets 409 tx_already_claimed via HTTP
    const stolen = await callApi("POST", "fleet", {
      operationId: open2.data.operationId, transactionHash: openTx.transactionHash,
    }, { auth: "admin" });
    assert.equal(stolen.status, 409);
    assert.equal(stolen.data.error, "tx_already_claimed");

    // Resume open1: retries ONLY claimWriter with zero second on-chain tx (even during RPC outage)
    rpcOutage = true;
    const resumed = await callApi("POST", "fleet", { operationId: open1.data.operationId }, { auth: "admin" });
    rpcOutage = false;
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.status, "complete");
    assert.equal(resumed.data.claimsEnabled, true);
    assert.equal(resumed.data.salesEnabled, true);
    assert.equal(resumed.data.salesCompleted, true);
    assert.equal(resumed.data.claimsCompleted, true);
    assert.equal(claimServer.listTlds().find((x) => x.tld === "fleet")?.claimsEnabled, true);

    // Verify audit trail recorded once per completed transition
    const finalGet = await callApi("GET", "fleet", undefined, { auth: "admin" });
    assert.equal(finalGet.status, 200);
    assert.equal(finalGet.data.claimsEnabled, true);
    assert.equal(finalGet.data.salesEnabled, true);
    assert.equal(finalGet.data.recentAudits.length, 4);
    assert.equal(finalGet.data.recentAudits[0].c2TxHash, openTx.transactionHash.toLowerCase());
  });
});
