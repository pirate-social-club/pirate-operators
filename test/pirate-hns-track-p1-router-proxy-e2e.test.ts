// Track P1 end-to-end test: real local Anvil V5 (`75109e9d2`), real SQLite claims DB,
// real `startPirateNameClaimServer` with unified router + mounted `operatorClaimsApi`,
// and real `pirateNamesCommunityProxyApi` with real community SQLite/D1 sessions,
// real Ed25519 signing keys, Origin/Sec-Fetch-Site/CSRF enforcement, and live operator
// permission store.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keccak256, stringToHex, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { claimsScopeKey, listOperatorClaimsAudits } from "../packages/community-names/operator-claims-audit.ts";
import { openReadOnlyClaimsDb } from "../packages/community-names/tld-store.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { signEd25519ClaimAuthToken } from "../services/pirate-name-claim-auth.ts";
import {
  pirateNamesCommunityProxyApi,
  type PirateOperatorRoleResolution,
} from "../services/pirate-name-claim-proxy.ts";
import {
  openClaimsSqliteD1,
  startPirateNameClaimServer,
  type RunningClaimServer,
} from "../services/pirate-name-claim-server.ts";
import { signEd25519OperatorAuthToken } from "../services/pirate-operator-auth.ts";
import type { OperatorClaimsAuthResult } from "../services/pirate-operator-claims-api.ts";
import { communityRuntime } from "./community-runtime.ts";

const COMMUNITY_ID: Hex = `0x${"ab".repeat(32)}`;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test(
  "Track P1: unified router, live proxy boundary, auth isolation, audited claims cache switch across restart, and revocation while queued",
  { timeout: 180_000 },
  async (t) => {
    const stack = await startLocalV4Stack();
    t.after(() => stack.dispose());

    const tmpBase = process.env.TMPDIR ?? tmpdir();
    mkdirSync(tmpBase, { recursive: true });
    const dir = mkdtempSync(join(tmpBase, "pirate-track-p1-e2e-"));
    const claimsDbPath = join(dir, "claims.sqlite");
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const runtime = await communityRuntime();
    t.after(() => runtime.dispose());

    const fleet = await stack.admitTld({
      tld: "fleet",
      communityId: COMMUNITY_ID,
      authTag: "p1-fleet",
      scopeTag: "p1-fleet-s",
      authorityLifetimeSeconds: 30n * 86400n,
    });
    const reef = await stack.admitTld({
      tld: "reef",
      communityId: COMMUNITY_ID,
      authTag: "p1-reef",
      scopeTag: "p1-reef-s",
      authorityLifetimeSeconds: 30n * 86400n,
    });

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return {
          namespaceAuthorizationHash: authHash,
          validUntil: (await stack.currentNow()) + 3600n,
          finish: async () => {},
        };
      },
      async verifyScope() {
        return {
          evidenceHash,
          validUntil: (await stack.currentNow()) + 3600n,
          finish: async () => {},
        };
      },
    });

    const issuerKeys = generateKeyPairSync("ed25519");
    const issuerPubPem = issuerKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
    const issuerPrivPem = issuerKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const issuerName = "community-p1";
    const memberAudience = "pirate-name-claim-service:p1";
    const operatorAudience = `${memberAudience}:operator`;

    const gas = {
      gasLimit: 800_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      budgetBucket: keccak256(stringToHex("p1-gas-bucket")),
      budgetLimitWei: 10_000_000_000_000_000n,
    };

    // Sign in three real community accounts (two regular members and one community admin).
    const authCtx = { communityId: COMMUNITY_ID, origin: firstSong.origin };
    const signIn = async (acct: typeof stack.accounts.memberA) => {
      const ch = await loginChallenge(runtime.db, authCtx, acct.address);
      const sig = await acct.signMessage({ message: ch.message });
      const ver = await loginVerify(runtime.db, authCtx, ch.id, sig, verifyLoginOffline);
      const cookie = ver.cookie.split(";")[0]!;
      const sess = await accountSession(
        new Request(firstSong.origin, { headers: { cookie } }),
        runtime.db,
        authCtx,
      );
      return { accountId: sess.account_id, authorId: sess.author_id, wallet: acct.address, cookie, csrf: ver.csrf };
    };
    const member1 = await signIn(stack.accounts.memberA);
    const member2 = await signIn(stack.accounts.memberB);
    const admin = await signIn(stack.accounts.admin);
    const reefDelegate = await signIn(stack.accounts.operatorB);

    // Live operator permission store shared by both the community proxy and claim server recheck.
    const liveOperatorRoles = new Map<string, PirateOperatorRoleResolution>([
      [admin.accountId, { role: "community_admin" }],
      [reefDelegate.accountId, { role: "tld_delegate", delegatedTlds: ["reef"] }],
    ]);

    let clockMs = Date.now();
    let onAfterServerOperatorRecheck:
      | ((actorId: string, path: string, method: string, result: OperatorClaimsAuthResult) => Promise<void> | void)
      | undefined;

    const baseServerConfig = () => ({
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
        audience: memberAudience,
        maxTokenLifetimeSeconds: 300,
        clockSkewSeconds: 30,
        issuers: [{ issuer: issuerName, communityId: COMMUNITY_ID, publicKeyPem: issuerPubPem, keyId: "k1" }],
      },
      suggestMaxAttempts: 6,
    });

    const startServer = async (): Promise<RunningClaimServer> =>
      startPirateNameClaimServer({
        config: baseServerConfig(),
        proofsByTld: {
          fleet: makeProofs(fleet.authHash, fleet.scopeAuth.evidenceHash),
          reef: makeProofs(reef.authHash, reef.scopeAuth.evidenceHash),
        },
        sourceOptions: async () => ({ ...(await stack.sourceOptions()), maxAgeSeconds: 900 }),
        signGrant: async (td) => stack.accounts.grantSigner.signTypedData(td as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) =>
          (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => {
          await stack.settle();
        },
        operatorClaims: {
          trustedOrigin: firstSong.origin,
          readPricingState: () => "paid",
          recheckAuthorization: async (actor, request): Promise<OperatorClaimsAuthResult> => {
            const liveRole = liveOperatorRoles.get(actor.rawActorId);
            const result: OperatorClaimsAuthResult = !liveRole
              ? { status: "forbidden" }
              : liveRole.role === "community_admin"
                ? {
                    status: "authenticated",
                    actorId: actor.actorId,
                    role: "community_admin",
                    csrfVerified: actor.csrfVerified,
                  }
                : {
                    status: "authenticated",
                    actorId: actor.actorId,
                    role: "tld_delegate",
                    delegatedTlds: liveRole.delegatedTlds,
                    csrfVerified: actor.csrfVerified,
                  };
            await onAfterServerOperatorRecheck?.(
              actor.rawActorId,
              new URL(request.url).pathname,
              request.method,
              result,
            );
            return result;
          },
        },
        nowMs: () => clockMs,
        startIndexerOnLaunch: false,
      });

    let claimServer = await startServer();
    t.after(async () => {
      await claimServer.close();
    });

    const callProxy = async (
      path: string,
      opts: {
        method?: string;
        session?: typeof member1;
        origin?: string | null;
        secFetchSite?: string | null;
        csrf?: string | null;
        body?: unknown;
      } = {},
    ) => {
      const method = opts.method ?? "GET";
      const headers: Record<string, string> = {};
      if (opts.session) headers.cookie = opts.session.cookie;
      if (method === "POST" || method === "PUT" || method === "DELETE") {
        if (opts.origin !== null) headers.origin = opts.origin ?? firstSong.origin;
        if (opts.secFetchSite !== null) headers["sec-fetch-site"] = opts.secFetchSite ?? "same-origin";
        if (opts.csrf !== null && opts.session) headers["x-csrf-token"] = opts.csrf ?? opts.session.csrf;
        if (opts.body !== undefined) headers["content-type"] = "application/json";
      }
      const res = await pirateNamesCommunityProxyApi(
        new Request(`${firstSong.origin}${path}`, {
          method,
          headers,
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        }),
        {
          db: runtime.db,
          context: authCtx,
          proxyConfig: {
            claimServiceBaseUrl: claimServer.url,
            issuer: issuerName,
            audience: memberAudience,
            operatorAudience,
            communityId: COMMUNITY_ID,
            keyId: "k1",
            signingKeyPem: issuerPrivPem,
          },
          resolveOperatorRole: ({ session }) => liveOperatorRoles.get(session.account_id) ?? null,
          nowMs: () => clockMs,
        },
      );
      assert.ok(res);
      return { status: res.status, headers: res.headers, data: JSON.parse(await res.text()) };
    };

    const readTldRow = (tld: string) => {
      const ro = openReadOnlyClaimsDb(claimsDbPath);
      try {
        const row = ro.listTlds({ includeRetired: true }).find((r) => r.tld === tld);
        assert.ok(row, `missing stored row for .${tld}`);
        return row;
      } finally {
        ro.close();
      }
    };

    // 1. Signed-in member happy path through the real proxy.
    await t.test("signed-in member happy path, holdings/primary, and CSRF/Origin guards", async () => {
      const tldsRes = await callProxy("/api/pirate-names/tlds", { session: member1 });
      assert.equal(tldsRes.status, 200);
      assert.equal(tldsRes.data.tlds.find((x: { tld: string }) => x.tld === "fleet")?.claimsEnabled, true);

      // Method and unknown-path rejection at the proxy boundary.
      assert.equal((await callProxy("/api/pirate-names/tlds", { method: "DELETE", session: member1 })).status, 405);
      assert.equal((await callProxy("/api/pirate-names/unknown-route", { session: member1 })).status, 404);

      // Mutating member calls without CSRF or with wrong Origin fail closed.
      const noCsrfClaim = await callProxy("/api/pirate-names/claims", {
        method: "POST",
        session: member1,
        csrf: null,
        body: { tld: "fleet", label: "captain01", idempotencyKey: "p1-no-csrf-0001" },
      });
      assert.equal(noCsrfClaim.status, 403);

      const badOriginClaim = await callProxy("/api/pirate-names/claims", {
        method: "POST",
        session: member1,
        origin: "https://evil.example",
        body: { tld: "fleet", label: "captain01", idempotencyKey: "p1-bad-origin-0001" },
      });
      assert.equal(badOriginClaim.status, 403);

      // Valid free claim with selectAsPrimary: true mints on local Anvil V5 and settles cleanly.
      const claimRes = await callProxy("/api/pirate-names/claims", {
        method: "POST",
        session: member1,
        body: {
          tld: "fleet",
          label: "captain01",
          idempotencyKey: "p1-member1-claim-0001",
          selectAsPrimary: true,
        },
      });
      assert.equal(claimRes.status, 200, JSON.stringify(claimRes.data));
      assert.equal(claimRes.data.state, "consumed");
      assert.equal(claimRes.data.name, "captain01.fleet");

      await claimServer.syncHoldingsIndex();

      // Holdings returns minted name and rejects client-supplied wallet param with 400.
      const holdingsRes = await callProxy("/api/pirate-names/holdings", { session: member1 });
      assert.equal(holdingsRes.status, 200);
      assert.equal(holdingsRes.data.holdings.length, 1);
      assert.equal(holdingsRes.data.holdings[0].name, "captain01.fleet");

      const walletParamRes = await callProxy(`/api/pirate-names/holdings?wallet=${member1.wallet}`, {
        session: member1,
      });
      assert.equal(walletParamRes.status, 400);
      assert.equal(walletParamRes.data.error, "wallet_parameter_forbidden");

      // Primary GET -> DELETE -> PUT end-to-end, plus missing CSRF / wrong Origin fail-closed checks.
      const primaryGet = await callProxy("/api/pirate-names/primary", { session: member1 });
      assert.equal(primaryGet.status, 200);
      assert.equal(primaryGet.data.primary?.name, "captain01.fleet");

      assert.equal(
        (await callProxy("/api/pirate-names/primary", { method: "DELETE", session: member1, csrf: null })).status,
        403,
      );
      assert.equal(
        (
          await callProxy("/api/pirate-names/primary", {
            method: "PUT",
            session: member1,
            origin: "https://evil.example",
            body: { tld: "fleet", label: "captain01" },
          })
        ).status,
        403,
      );

      const primaryDel = await callProxy("/api/pirate-names/primary", { method: "DELETE", session: member1 });
      assert.equal(primaryDel.status, 200);
      assert.equal(primaryDel.data.primary, null);

      const primaryPut = await callProxy("/api/pirate-names/primary", {
        method: "PUT",
        session: member1,
        body: { tld: "fleet", label: "captain01" },
      });
      assert.equal(primaryPut.status, 200);
      assert.equal(primaryPut.data.primary?.name, "captain01.fleet");
    });

    // 2. Auth isolation checks.
    await t.test("auth isolation: non-admin rejected at proxy, member token and mismatched operator tokens rejected at server", async () => {
      // Non-admin member calling operator GET/POST through proxy gets 403 before forwarding.
      const memberGetOp = await callProxy("/api/pirate-names/operator/tlds/fleet/claims-enabled", {
        session: member1,
      });
      assert.equal(memberGetOp.status, 403);

      const memberPostOp = await callProxy("/api/pirate-names/operator/tlds/fleet/claims-enabled", {
        method: "POST",
        session: member1,
        body: { claimsEnabled: false, reviewedVersion: readTldRow("fleet").updatedAtMs },
      });
      assert.equal(memberPostOp.status, 403);

      const iat = Math.floor(clockMs / 1000);

      // Valid member bearer token (`pirate-claim-auth+jwt`) sent directly to private server's operator route fails closed.
      const memberJwt = await signEd25519ClaimAuthToken(
        issuerPrivPem,
        {
          iss: issuerName,
          aud: memberAudience,
          communityId: COMMUNITY_ID,
          subjectId: member1.accountId,
          recipient: member1.wallet,
          iat,
          exp: iat + 60,
        },
        "k1",
      );
      const directMemberGet = await fetch(`${claimServer.url}/api/pirate-names/operator/tlds/fleet/claims-enabled`, {
        headers: { authorization: `Bearer ${memberJwt}` },
      });
      assert.equal(directMemberGet.status, 401);

      const directMemberPost = await fetch(`${claimServer.url}/api/pirate-names/operator/tlds/fleet/claims-enabled`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberJwt}`,
          origin: firstSong.origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ claimsEnabled: false, reviewedVersion: readTldRow("fleet").updatedAtMs }),
      });
      assert.equal(directMemberPost.status, 401);

      // Operator token minted for GET replayed against POST fails closed.
      const opGetToken = await signEd25519OperatorAuthToken(
        issuerPrivPem,
        {
          iss: issuerName,
          aud: operatorAudience,
          communityId: COMMUNITY_ID,
          actorId: admin.accountId,
          sessionHash: "p1-test-session",
          bindingId: "p1-test-binding",
          role: "community_admin",
          method: "GET",
          path: "/api/pirate-names/operator/tlds/fleet/claims-enabled",
          csrfVerified: true,
          iat,
          exp: iat + 30,
        },
        "k1",
      );
      const replayMethodRes = await fetch(`${claimServer.url}/api/pirate-names/operator/tlds/fleet/claims-enabled`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opGetToken}`,
          origin: firstSong.origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ claimsEnabled: false, reviewedVersion: readTldRow("fleet").updatedAtMs }),
      });
      assert.equal(replayMethodRes.status, 403);

      // Operator token minted for another TLD/path fails closed.
      const opWrongPathToken = await signEd25519OperatorAuthToken(
        issuerPrivPem,
        {
          iss: issuerName,
          aud: operatorAudience,
          communityId: COMMUNITY_ID,
          actorId: admin.accountId,
          sessionHash: "p1-test-session",
          bindingId: "p1-test-binding",
          role: "community_admin",
          method: "POST",
          path: "/api/pirate-names/operator/tlds/reef/claims-enabled",
          csrfVerified: true,
          iat,
          exp: iat + 30,
        },
        "k1",
      );
      const replayPathRes = await fetch(`${claimServer.url}/api/pirate-names/operator/tlds/fleet/claims-enabled`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opWrongPathToken}`,
          origin: firstSong.origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ claimsEnabled: false, reviewedVersion: readTldRow("fleet").updatedAtMs }),
      });
      assert.equal(replayPathRes.status, 403);

      // Operator token minted with member audience instead of operator audience fails closed.
      const opWrongAudToken = await signEd25519OperatorAuthToken(
        issuerPrivPem,
        {
          iss: issuerName,
          aud: memberAudience,
          communityId: COMMUNITY_ID,
          actorId: admin.accountId,
          sessionHash: "p1-test-session",
          bindingId: "p1-test-binding",
          role: "community_admin",
          method: "GET",
          path: "/api/pirate-names/operator/tlds/fleet/claims-enabled",
          csrfVerified: false,
          iat,
          exp: iat + 30,
        },
        "k1",
      );
      const wrongAudRes = await fetch(`${claimServer.url}/api/pirate-names/operator/tlds/fleet/claims-enabled`, {
        headers: { authorization: `Bearer ${opWrongAudToken}` },
      });
      assert.equal(wrongAudRes.status, 401);
    });

    // 3. Audited live cache switch (before & after restart).
    let fleetScopeKey!: string;
    await t.test("audited live cache switch disables claims immediately and persists across restart", async () => {
      const opGet = await callProxy("/api/pirate-names/operator/tlds/fleet/claims-enabled", { session: admin });
      assert.equal(opGet.status, 200, JSON.stringify(opGet.data));
      assert.equal(opGet.data.claimsEnabled, true);
      assert.equal(opGet.data.pricingState, "paid");
      assert.deepEqual(opGet.data.recentAudits, []);

      clockMs += 200;
      const opClose = await callProxy("/api/pirate-names/operator/tlds/fleet/claims-enabled", {
        method: "POST",
        session: admin,
        body: { claimsEnabled: false, reviewedVersion: opGet.data.version },
      });
      assert.equal(opClose.status, 200, JSON.stringify(opClose.data));
      assert.equal(opClose.data.changed, true);
      assert.equal(opClose.data.claimsEnabled, false);
      assert.match(opClose.data.auditId, /^0x[0-9a-f]{64}$/);

      // Exactly one completed audit row in `operator_claims_audit` and `claims_enabled === 0` in DB.
      const rowAfterClose = readTldRow("fleet");
      assert.equal(rowAfterClose.claimsEnabled, false);
      fleetScopeKey = claimsScopeKey({
        communityId: COMMUNITY_ID,
        chainId: stack.source.chainId,
        registry: stack.source.registry,
        deploymentBlock: stack.source.deployment.blockNumber,
        tld: "fleet",
        namespaceId: rowAfterClose.namespaceId,
        enrollmentEpoch: rowAfterClose.enrollmentEpoch,
      });
      const audits = listOperatorClaimsAudits(claimsDbPath, fleetScopeKey, 20);
      assert.equal(audits.length, 1);
      assert.equal(audits[0]!.outcome, "completed");
      assert.equal(audits[0]!.beforeClaimsEnabled, true);
      assert.equal(audits[0]!.afterClaimsEnabled, false);
      assert.equal(audits[0]!.actorRole, "community_admin");

      // Immediate live cache update BEFORE restart: second member's free claim is blocked immediately.
      const tldsClosed = await callProxy("/api/pirate-names/tlds", { session: member2 });
      assert.equal(tldsClosed.status, 200);
      assert.equal(tldsClosed.data.tlds.find((x: { tld: string }) => x.tld === "fleet")?.claimsEnabled, false);

      const blockedBeforeRestart = await callProxy("/api/pirate-names/claims", {
        method: "POST",
        session: member2,
        body: { tld: "fleet", label: "mariner02", idempotencyKey: "p1-member2-blocked-before-restart" },
      });
      assert.equal(blockedBeforeRestart.status, 409);
      assert.equal(blockedBeforeRestart.data.error, "claims_closed");

      // First member's existing claim, holdings, and primary clear/select continue working.
      const mineRes = await callProxy("/api/pirate-names/mine?tld=fleet", { session: member1 });
      assert.equal(mineRes.status, 200);
      assert.equal(mineRes.data.claim?.name, "captain01.fleet");

      const holdingsRes = await callProxy("/api/pirate-names/holdings", { session: member1 });
      assert.equal(holdingsRes.status, 200);
      assert.equal(holdingsRes.data.holdings[0]?.name, "captain01.fleet");

      const clearRes = await callProxy("/api/pirate-names/primary", { method: "DELETE", session: member1 });
      assert.equal(clearRes.status, 200);
      assert.equal(clearRes.data.primary, null);

      const selectAgain = await callProxy("/api/pirate-names/primary", {
        method: "PUT",
        session: member1,
        body: { tld: "fleet", label: "captain01" },
      });
      assert.equal(selectAgain.status, 200);
      assert.equal(selectAgain.data.primary?.name, "captain01.fleet");

      // Close and restart claim server with the SAME config (`claimsEnabled: true` in JSON) and SAME SQLite DB.
      await claimServer.close();
      claimServer = await startServer();

      const tldsAfterRestart = await callProxy("/api/pirate-names/tlds", { session: member2 });
      assert.equal(tldsAfterRestart.status, 200);
      assert.equal(tldsAfterRestart.data.tlds.find((x: { tld: string }) => x.tld === "fleet")?.claimsEnabled, false);

      const blockedAfterRestart = await callProxy("/api/pirate-names/claims", {
        method: "POST",
        session: member2,
        body: { tld: "fleet", label: "mariner02", idempotencyKey: "p1-member2-blocked-after-restart" },
      });
      assert.equal(blockedAfterRestart.status, 409);
      assert.equal(blockedAfterRestart.data.error, "claims_closed");
    });

    // 4. Revocation-while-queued test.
    await t.test("revocation while queued fails closed before BEGIN IMMEDIATE with zero DB/audit/cache change", async () => {
      const fleetRowBefore = readTldRow("fleet");
      const reefRowBefore = readTldRow("reef");
      assert.equal(fleetRowBefore.claimsEnabled, false);
      assert.equal(reefRowBefore.claimsEnabled, true);

      const queueHeld = deferred<void>();
      const releaseQueue = deferred<void>();
      const fleetEnteredQueue = deferred<void>();
      let reefPostRechecks = 0;
      let fleetPostRechecks = 0;
      const fleetRecheckOutcomes: OperatorClaimsAuthResult["status"][] = [];

      onAfterServerOperatorRecheck = async (_actorId, path, method, result) => {
        if (method !== "POST") return;
        if (path === "/api/pirate-names/operator/tlds/reef/claims-enabled") {
          reefPostRechecks += 1;
          // 1st call: initial authenticate; 2nd call: pre-queue recheck; 3rd call: inside beforeCommit holding the serialized queue!
          if (reefPostRechecks === 3) {
            queueHeld.resolve();
            await releaseQueue.promise;
          }
        } else if (path === "/api/pirate-names/operator/tlds/fleet/claims-enabled") {
          fleetPostRechecks += 1;
          fleetRecheckOutcomes.push(result.status);
          // 2nd call: pre-queue recheck already resolved as `authenticated`; wait one turn so Request B
          // returns from lookup #2, calls `claimWriter.setClaimsEnabled`, and parks in `enqueueTldWrite`.
          if (fleetPostRechecks === 2) {
            assert.equal(result.status, "authenticated");
            setImmediate(() => fleetEnteredQueue.resolve());
          }
        }
      };

      try {
        // Request A (`reefDelegate`) holds the sole serialized TLD write queue inside `beforeCommit`.
        const reqA = callProxy("/api/pirate-names/operator/tlds/reef/claims-enabled", {
          method: "POST",
          session: reefDelegate,
          body: { claimsEnabled: false, reviewedVersion: reefRowBefore.updatedAtMs },
        });
        await queueHeld.promise;

        // Request B (re-open `fleet`) passes edge auth + lookup #1 + lookup #2 (`authenticated`),
        // then enters `claimWriter.setClaimsEnabled` and waits behind Request A in `enqueueTldWrite`.
        const reqB = callProxy("/api/pirate-names/operator/tlds/fleet/claims-enabled", {
          method: "POST",
          session: admin,
          body: { claimsEnabled: true, reviewedVersion: fleetRowBefore.updatedAtMs },
        });
        await fleetEnteredQueue.promise;

        // Revoke admin permission in the live permission store AFTER Request B is queued!
        liveOperatorRoles.delete(admin.accountId);

        // Release Request A so Request B dequeues and enters `beforeCommit` (lookup #3) right before `BEGIN IMMEDIATE`.
        releaseQueue.resolve();

        const [resA, resB] = await Promise.all([reqA, reqB]);
        assert.equal(resA.status, 200, JSON.stringify(resA.data));
        assert.equal(resB.status, 403, JSON.stringify(resB.data));
        assert.equal(resB.data.error, "forbidden");
        // Verify lookup #1 and #2 passed (`authenticated`), and lookup #3 inside `beforeCommit` caught the revocation!
        assert.equal(fleetPostRechecks, 3);
        assert.deepEqual(fleetRecheckOutcomes, ["authenticated", "authenticated", "forbidden"]);

        // Verify `fleet` stayed closed in SQLite, has ZERO new audit rows, and live cache is unchanged.
        const fleetRowAfter = readTldRow("fleet");
        assert.equal(fleetRowAfter.claimsEnabled, false);
        assert.equal(fleetRowAfter.updatedAtMs, fleetRowBefore.updatedAtMs);

        const auditsAfter = listOperatorClaimsAudits(claimsDbPath, fleetScopeKey, 20);
        assert.equal(auditsAfter.length, 1);

        const tldsAfter = await callProxy("/api/pirate-names/tlds", { session: member2 });
        assert.equal(tldsAfter.status, 200);
        assert.equal(tldsAfter.data.tlds.find((x: { tld: string }) => x.tld === "fleet")?.claimsEnabled, false);
      } finally {
        onAfterServerOperatorRecheck = undefined;
      }
    });

    // 5. Startup fail-closed guards, canonical `retireTld`, and `addTld` publish-after-persist.
    await t.test("startup fail-closed guards, canonical retireTld, and failed addTld does not leak to live cache", async () => {
      // (a) Startup fails closed if `operatorClaims` omits `recheckAuthorization`.
      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            config: baseServerConfig(),
            proofsByTld: {
              fleet: makeProofs(fleet.authHash, fleet.scopeAuth.evidenceHash),
              reef: makeProofs(reef.authHash, reef.scopeAuth.evidenceHash),
            },
            signGrant: async (td) => stack.accounts.grantSigner.signTypedData(td as never),
            submitterAddress: stack.accounts.submitter.address,
            signSubmitterTx: async (tx) =>
              (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
            operatorClaims: {
              trustedOrigin: firstSong.origin,
            } as never,
            startIndexerOnLaunch: false,
          }),
        /recheckAuthorization is required/,
      );

      // (a2) Startup fails closed if `operatorClaims` is combined with an injected `options.db`.
      const injectedMem = openClaimsSqliteD1(":memory:");
      t.after(() => injectedMem.close());
      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            config: baseServerConfig(),
            db: injectedMem.db,
            proofsByTld: {
              fleet: makeProofs(fleet.authHash, fleet.scopeAuth.evidenceHash),
              reef: makeProofs(reef.authHash, reef.scopeAuth.evidenceHash),
            },
            signGrant: async (td) => stack.accounts.grantSigner.signTypedData(td as never),
            submitterAddress: stack.accounts.submitter.address,
            signSubmitterTx: async (tx) =>
              (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
            operatorClaims: {
              trustedOrigin: firstSong.origin,
              recheckAuthorization: () => ({ status: "forbidden" }),
            },
            startIndexerOnLaunch: false,
          }),
        /cannot be combined with an injected db/,
      );

      // (b) `retireTld("reef.")` canonicalizes via `parseTldLabel` and removes `"reef"` from live `listTlds()`.
      assert.ok(claimServer.listTlds().some((x) => x.tld === "reef"));
      await claimServer.retireTld("reef.");
      assert.equal(claimServer.listTlds().some((x) => x.tld === "reef"), false);
      assert.equal(claimServer.services.has("reef"), false);

      // (c) A failed `addTld` persistence does not leak the new TLD into live `listTlds()` or `services`.
      const failDb = openClaimsSqliteD1(":memory:");
      t.after(() => failDb.close());
      let failTldUpsert = false;
      const wrappedDb = {
        prepare(sql: string) {
          if (failTldUpsert && sql.includes("INSERT INTO pirate_v4_tlds")) {
            throw new Error("simulated_db_write_failure");
          }
          return failDb.db.prepare(sql);
        },
        batch: failDb.db.batch.bind(failDb.db),
        exec: failDb.db.exec.bind(failDb.db),
      } as typeof failDb.db;
      const isolatedServer = await startPirateNameClaimServer({
        config: { ...baseServerConfig(), sqlitePath: undefined, tlds: [{ tld: "fleet", claimsEnabled: true, authorization: fleet.scopeAuth }] },
        db: wrappedDb,
        proofsByTld: { fleet: makeProofs(fleet.authHash, fleet.scopeAuth.evidenceHash) },
        signGrant: async (td) => stack.accounts.grantSigner.signTypedData(td as never),
        submitterAddress: stack.accounts.submitter.address,
        signSubmitterTx: async (tx) =>
          (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        startIndexerOnLaunch: false,
      });
      t.after(() => isolatedServer.close());
      failTldUpsert = true;
      await assert.rejects(
        () =>
          isolatedServer.addTld(
            { tld: "reef", claimsEnabled: true, authorization: reef.scopeAuth },
            { proofs: makeProofs(reef.authHash, reef.scopeAuth.evidenceHash) },
          ),
        /simulated_db_write_failure/,
      );
      assert.equal(isolatedServer.listTlds().some((x) => x.tld === "reef"), false);
      assert.equal(isolatedServer.services.has("reef"), false);
    });
  },
);
