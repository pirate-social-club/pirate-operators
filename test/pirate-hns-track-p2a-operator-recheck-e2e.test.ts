// Track P2a end-to-end test:
//   - Local Anvil V5 (`75109e9d2`) with 18-decimal $USDm (`fixtures/hns-v4-mock-usdm-18.json`),
//     real SQLite claims DB, real community D1 session DB,
//     real `pirateNamesCommunityProxyApi` wired with `createCommunityOperatorRoleResolver`,
//     real `startPirateNameClaimServer` wired with `createLoopbackOperatorRecheck` via config,
//     and a real local loopback HTTPS `operatorRoleRecheckApi` server (pinned self-signed CA +
//     SNI + separate service auth secret, never cookies).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  keccak256,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
  type TransactionSerializedEIP1559,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { formatShownTld, parseTldLabel, restoreEmojiColour } from "../packages/community-names/name-label.ts";
import { claimsScopeKey, listOperatorClaimsAudits } from "../packages/community-names/operator-claims-audit.ts";
import {
  generateProfileHostKeyPair,
  mintExactNameCertificate,
} from "../packages/community-names/profile-host-certs.ts";
import { NOT_FOR_SALE, buildSafeLengthTiers } from "../packages/community-names/tld-admission.ts";
import { openReadOnlyClaimsDb } from "../packages/community-names/tld-store.ts";
import {
  attestationTypedDataV5,
  type NamespaceAttestationV5,
  type ScopeAuthorizationV4,
  type V4ScopeProofPort,
} from "../packages/community-names/v4-claims.ts";
import {
  AttestationActionV5,
  launchDefaultAnnualRenewalPrice,
  sharedNamespaceIdFor,
} from "../packages/community-names/v4-codec.ts";
import {
  clearVerifiedV4DeploymentCache,
  sharedRegistryV4Abi,
  sharedRegistryV4Build,
  sharedRegistryV4InitCode,
  sharedRegistryV4Sizes,
  sharedSourceSha256V4,
  v4RegistryArtifact,
  verifySharedSourceV4,
  type SharedRegistrySourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import {
  createLoopbackOperatorRecheck,
  parseClaimServerConfig,
  parseOperatorRecheckClientConfig,
  startPirateNameClaimServer,
  type RunningClaimServer,
} from "../services/pirate-name-claim-server.ts";
import {
  OPERATOR_RECHECK_PATH,
  OPERATOR_RECHECK_TOKEN_HEADER,
  createCommunityOperatorRoleResolver,
  operatorRoleRecheckApi,
  resolveCommunityOperatorRole,
  type CommunityOperatorPolicyPorts,
} from "../services/pirate-operator-role-resolver.ts";
import { communityRuntime } from "./community-runtime.ts";

const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const COMMUNITY_ID: Hex = `0x${"ea".repeat(32)}`;
const USDM_UNIT = 10n ** 18n;
const PIRATE_FEE_BPS = 500;
const ROYALTY_BPS = 500;
const LOOPBACK_SNI = "community.internal";
const SERVICE_AUTH_TOKEN = "p2a-loopback-recheck-secret";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function resolveAnvilBin(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN;
  if (process.env.HOME) {
    const foundryAnvil = join(process.env.HOME, ".foundry", "bin", "anvil");
    if (existsSync(foundryAnvil)) return foundryAnvil;
  }
  return "anvil";
}

async function startEphemeralAnvil(): Promise<{ child: ChildProcess; rpcUrl: string }> {
  const child = spawn(
    resolveAnvilBin(),
    ["--port", "0", "--accounts", "12", "--slots-in-an-epoch", "1", "--code-size-limit", "524288"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let stdoutBuf = "";
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        rejectPort(new Error("timed out waiting for anvil port"));
      }
    }, 20_000);
    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPort(new Error(`anvil exited prematurely (${String(code)})`));
      }
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBuf += chunk.toString("utf8");
      const m = /Listening on 127\.0\.0\.1:(\d+)/.exec(stdoutBuf);
      if (m) {
        settled = true;
        clearTimeout(timer);
        child.stdout?.resume();
        resolvePort(Number(m[1]));
      }
    });
  });

  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await client.getChainId()) === 31337) return { child, rpcUrl };
    } catch {}
    await sleep(50);
  }
  child.kill("SIGTERM");
  throw new Error("timed out waiting for anvil RPC");
}

async function stopAnvil(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

test(
  "Track P2a: session-bound loopback HTTPS operator recheck, CLI startup wiring, shownTld, and 18-dec quote decimals",
  { timeout: 180_000 },
  async (t) => {
    clearVerifiedV4DeploymentCache();
    const anvil = await startEphemeralAnvil();
    t.after(() => stopAnvil(anvil.child));

    const tmpBase = process.env.TMPDIR ?? tmpdir();
    mkdirSync(tmpBase, { recursive: true });
    const dir = mkdtempSync(join(tmpBase, "pirate-track-p2a-e2e-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const claimsDbPath = join(dir, "claims.sqlite");

    const runtime = await communityRuntime();
    t.after(() => runtime.dispose());

    const chain = defineChain({
      id: 31337,
      name: "Anvil",
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [anvil.rpcUrl] } },
    });
    const pub = createPublicClient({ chain, transport: http(anvil.rpcUrl, { retryCount: 0 }) });
    const testClient = createTestClient({ chain, mode: "anvil", transport: http(anvil.rpcUrl, { retryCount: 0 }) });
    const acct = (index: number) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex: index });
    const walletFor = (account: ReturnType<typeof acct>) =>
      createWalletClient({ account, chain, transport: http(anvil.rpcUrl, { retryCount: 0 }) });

    const authoritySigner = acct(0);
    const adminAcct = acct(1);
    const grantSigner = acct(2);
    const submitter = acct(3);
    const payee = acct(4);
    const treasury = acct(5);
    const member1Acct = acct(6);
    const otherControllerAcct = acct(7);
    const adminWallet = walletFor(adminAcct);

    const settle = async (blocks = 2) => {
      await testClient.mine({ blocks });
    };

    // 1. Deploy 18-decimal $USDm + pinned SharedNameRegistryV5.
    const mockUsdm18 = JSON.parse(
      readFileSync(new URL("../fixtures/hns-v4-mock-usdm-18.json", import.meta.url), "utf8"),
    ) as { abi: Abi; bytecode: Hex };
    const usdmReceipt = await pub.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({ abi: mockUsdm18.abi, bytecode: mockUsdm18.bytecode, args: [] }),
    });
    const usdmAddress = getAddress(usdmReceipt.contractAddress!);
    assert.equal(
      Number(await pub.readContract({ address: usdmAddress, abi: mockUsdm18.abi, functionName: "decimals" })),
      18,
    );

    const checkers = [authoritySigner.address] as const;
    const regReceipt = await pub.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({
        abi: sharedRegistryV4Abi,
        bytecode: sharedRegistryV4InitCode,
        args: [adminAcct.address, usdmAddress, treasury.address, checkers, 1],
      }),
    });
    const registryAddress = getAddress(regReceipt.contractAddress!);
    await settle();
    const runtimeCode = await pub.getCode({ address: registryAddress });
    assert.ok(runtimeCode && runtimeCode !== "0x");
    assert.equal((runtimeCode.length - 2) / 2, sharedRegistryV4Sizes.runtimeBytes);

    const source: SharedRegistrySourceV4 = {
      schema: "pirate.shared-registry-source/5",
      protocolVersion: 5,
      chainId: 31337,
      registry: registryAddress,
      sourceCommit: v4RegistryArtifact.provenance.commit,
      sourceSha256: sharedRegistryV4Build.sourceSha256,
      abiSha256: sharedRegistryV4Build.abiSha256,
      runtimeCodeHash: keccak256(runtimeCode),
      constructor: {
        admin: adminAcct.address,
        paymentToken: usdmAddress,
        treasury: treasury.address,
        checkers: [...checkers],
        threshold: 1,
      },
      deployment: {
        blockNumber: regReceipt.blockNumber.toString(),
        blockHash: regReceipt.blockHash,
        transactionHash: regReceipt.transactionHash,
      },
    };
    const expectedSourceSha256 = sharedSourceSha256V4(source);
    const sourceOptions = async (): Promise<SharedV4SourceOptions> => {
      const latest = await pub.getBlock({ blockTag: "latest" });
      return {
        source,
        expectedSourceSha256,
        rpcUrl: anvil.rpcUrl,
        maxAgeSeconds: 3600,
        now: () => latest.timestamp,
        cacheVerifiedDeployment: true,
      };
    };
    const verifiedInit = await verifySharedSourceV4(await sourceOptions());

    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: registryAddress,
        abi: sharedRegistryV4Abi,
        functionName: "setDefaultPirateFeeBps",
        args: [PIRATE_FEE_BPS],
      }),
    });

    // 2. Admit two TLDs: ASCII `fleet` and emoji TLD `🌊` (`xn--758h`) to verify `shownTld`.
    const emojiTld = parseTldLabel("🌊");
    assert.ok(emojiTld && emojiTld.startsWith("xn--"));
    assert.equal(formatShownTld(emojiTld), restoreEmojiColour("🌊"));

    const annualRenewal = launchDefaultAnnualRenewalPrice(18);
    const tiers = buildSafeLengthTiers({
      minFreeLabelLength: 8,
      defaultAnnualRenewalPrice: annualRenewal,
      lengthTiers: [
        { primaryPrice: 1000n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 500n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 250n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 100n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 50n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 25n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 10n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: annualRenewal },
      ],
    });

    const checkerEpoch = (await pub.readContract({
      address: registryAddress,
      abi: sharedRegistryV4Abi,
      functionName: "checkerEpoch",
    })) as bigint;

    const admit = async (tldLabel: string, tag: string) => {
      const namespaceId = sharedNamespaceIdFor(tldLabel);
      const nowBlock = await pub.getBlock({ blockTag: "latest" });
      const authHash = keccak256(stringToHex(`${tag}-auth`));
      const evidenceHash = keccak256(stringToHex(`${tag}-evidence`));
      const att: NamespaceAttestationV5 = {
        action: AttestationActionV5.Open,
        namespaceId,
        controller: adminAcct.address,
        authorizationHash: authHash,
        evidenceHash,
        observedAt: nowBlock.timestamp,
        validUntil: nowBlock.timestamp + 30n * 86_400n,
        submitBy: nowBlock.timestamp + 4n * 3600n,
        checkerEpoch,
        expectedRevision: 0n,
      };
      const sig = await authoritySigner.signTypedData(
        attestationTypedDataV5(sharedRegistryV4Abi, verifiedInit.preparationSource, att) as never,
      );
      const scopeAuth: ScopeAuthorizationV4 = {
        namespaceId,
        communityId: COMMUNITY_ID,
        installationId: keccak256(stringToHex(`${tag}-install`)),
        controller: adminAcct.address,
        namespaceAuthorizationHash: authHash,
        namespaceAuthorizationRevision: 1n,
        evidenceHash,
      };
      await pub.waitForTransactionReceipt({
        hash: await adminWallet.writeContract({
          address: registryAddress,
          abi: sharedRegistryV4Abi,
          functionName: "openNamespace",
          args: [
            tldLabel,
            att,
            [sig],
            {
              operator: adminAcct.address,
              payee: payee.address,
              maxPirateFeeBps: 10_000,
              royaltyBps: ROYALTY_BPS,
              totalClaimLimit: 100n,
              minFreeLabelLength: 8,
              lengthPrices: tiers,
              premiumPrices: [],
              reservations: [],
              enableScope: true,
              initialScope: {
                authorization: scopeAuth,
                submitter: submitter.address,
                grantSigner: grantSigner.address,
                totalClaimLimit: 100n,
              },
              issuanceEnabled: true,
              salesEnabled: true,
            },
          ],
        }),
      });
      return { tld: tldLabel, namespaceId, authHash, evidenceHash, scopeAuth };
    };

    const fleet = await admit("fleet", "p2a-fleet");
    const wave = await admit(emojiTld, "p2a-wave");
    await settle();

    // 3. Sign in accounts: admin has TWO concurrent sessions (adminS1, adminS2).
    const authCtx = { communityId: COMMUNITY_ID, origin: firstSong.origin };
    const signIn = async (account: ReturnType<typeof acct>) => {
      const ch = await loginChallenge(runtime.db, authCtx, account.address);
      const sig = await account.signMessage({ message: ch.message });
      const ver = await loginVerify(runtime.db, authCtx, ch.id, sig, verifyLoginOffline);
      const cookie = ver.cookie.split(";")[0]!;
      const sess = await accountSession(new Request(firstSong.origin, { headers: { cookie } }), runtime.db, authCtx);
      return {
        accountId: sess.account_id,
        sessionHash: sess.session_hash,
        bindingId: sess.binding_id,
        wallet: account.address,
        cookie,
        csrf: ver.csrf,
      };
    };
    const adminS1 = await signIn(adminAcct);
    const adminS2 = await signIn(adminAcct);
    assert.equal(adminS1.accountId, adminS2.accountId);
    assert.notEqual(adminS1.sessionHash, adminS2.sessionHash);
    const member1 = await signIn(member1Acct);

    // 4. Shared live community operator policy ports (used by BOTH proxy AND loopback HTTPS recheck).
    let currentController: Address = adminAcct.address;
    const communityOperatorPorts: CommunityOperatorPolicyPorts = {
      db: runtime.db,
      context: authCtx,
      getCurrentController: () => currentController,
    };

    // 5. Real local loopback HTTPS server serving `operatorRoleRecheckApi` with pinned CA + SNI.
    const loopbackKeys = generateProfileHostKeyPair();
    const loopbackCert = mintExactNameCertificate({ keyMaterial: loopbackKeys, hostname: LOOPBACK_SNI });
    let onLoopbackRecheck: ((req: Request) => Promise<Response | null> | Response | null) | undefined;

    const loopbackServer: HttpsServer = createHttpsServer(
      { key: loopbackKeys.privateKeyPem, cert: loopbackCert.certPem },
      async (req, res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(", "));
          }
          const webReq = new Request(`https://${LOOPBACK_SNI}${req.url ?? "/"}`, {
            method: req.method ?? "GET",
            headers,
            ...(body ? { body: new Uint8Array(body) } : {}),
          });
          if (onLoopbackRecheck) {
            const intercepted = await onLoopbackRecheck(webReq);
            if (intercepted) {
              const out = Buffer.from(await intercepted.arrayBuffer());
              const outHeaders: Record<string, string> = {};
              intercepted.headers.forEach((v, k) => (outHeaders[k] = v));
              res.writeHead(intercepted.status, outHeaders);
              res.end(out);
              return;
            }
          }
          const response =
            (await operatorRoleRecheckApi(webReq, {
              ...communityOperatorPorts,
              serviceAuthToken: SERVICE_AUTH_TOKEN,
            })) ?? Response.json({ error: "not_found" }, { status: 404 });
          const out = Buffer.from(await response.arrayBuffer());
          const outHeaders: Record<string, string> = {};
          response.headers.forEach((v, k) => (outHeaders[k] = v));
          res.writeHead(response.status, outHeaders);
          res.end(out);
        } catch {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "internal_error" }));
          }
        }
      },
    );
    await new Promise<void>((resolveListen, rejectListen) => {
      loopbackServer.once("error", rejectListen);
      loopbackServer.listen(0, "127.0.0.1", () => {
        loopbackServer.off("error", rejectListen);
        resolveListen();
      });
    });
    t.after(async () => {
      loopbackServer.closeAllConnections?.();
      await new Promise<void>((r) => loopbackServer.close(() => r()));
    });
    const loopbackAddr = loopbackServer.address();
    assert.ok(loopbackAddr && typeof loopbackAddr !== "string");
    const loopbackUrl = `https://127.0.0.1:${loopbackAddr.port}`;

    // 6. Start real `startPirateNameClaimServer` using CLI/config `operatorClaims.recheck` wiring.
    const issuerKeys = generateKeyPairSync("ed25519");
    const issuerPubPem = issuerKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
    const issuerPrivPem = issuerKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const issuerName = "community-p2a";
    const memberAudience = "pirate-name-claim-service:p2a";

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        const b = await pub.getBlock({ blockTag: "latest" });
        return { namespaceAuthorizationHash: authHash, validUntil: b.timestamp + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        const b = await pub.getBlock({ blockTag: "latest" });
        return { evidenceHash, validUntil: b.timestamp + 3600n, finish: async () => {} };
      },
    });

    const gas = {
      gasLimit: 800_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      budgetBucket: keccak256(stringToHex("p2a-gas-bucket")),
      budgetLimitWei: 10_000_000_000_000_000n,
    };

    const baseServerConfig = () => ({
      host: "127.0.0.1",
      port: 0,
      tld: fleet.tld,
      tlds: [
        { tld: fleet.tld, claimsEnabled: true, authorization: fleet.scopeAuth },
        { tld: wave.tld, claimsEnabled: true, authorization: wave.scopeAuth },
      ],
      sqlitePath: claimsDbPath,
      rpcUrl: anvil.rpcUrl,
      source,
      expectedSourceSha256,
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
      operatorClaims: {
        trustedOrigin: firstSong.origin,
        recheck: {
          upstreamUrl: loopbackUrl,
          upstreamCaPem: loopbackCert.certPem,
          upstreamServerName: LOOPBACK_SNI,
          communityHost: new URL(firstSong.origin).host,
          serviceAuthToken: SERVICE_AUTH_TOKEN,
          timeoutMs: 2000,
        },
      },
      suggestMaxAttempts: 6,
    });

    const startServer = (): Promise<RunningClaimServer> =>
      startPirateNameClaimServer({
        config: baseServerConfig(),
        proofsByTld: {
          [fleet.tld]: makeProofs(fleet.authHash, fleet.evidenceHash),
          [wave.tld]: makeProofs(wave.authHash, wave.evidenceHash),
        },
        sourceOptions,
        signGrant: async (td) => grantSigner.signTypedData(td as never),
        submitterAddress: submitter.address,
        signSubmitterTx: async (tx) => (await submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => {
          await settle();
        },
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
            communityId: COMMUNITY_ID,
            keyId: "k1",
            signingKeyPem: issuerPrivPem,
          },
          resolveOperatorRole: createCommunityOperatorRoleResolver(communityOperatorPorts),
        },
      );
      assert.ok(res, `proxy returned null for ${path}`);
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    const readFleetRow = () => {
      const ro = openReadOnlyClaimsDb(claimsDbPath);
      try {
        const row = ro.listTlds({ includeRetired: true }).find((r) => r.tld === fleet.tld);
        assert.ok(row);
        return row;
      } finally {
        ro.close();
      }
    };
    const fleetScopeKey = () => {
      const row = readFleetRow();
      return claimsScopeKey({
        communityId: COMMUNITY_ID,
        chainId: 31337,
        registry: registryAddress,
        deploymentBlock: source.deployment.blockNumber,
        tld: fleet.tld,
        namespaceId: fleet.namespaceId,
        enrollmentEpoch: row.enrollmentEpoch,
      });
    };

    // 1. Queued logout with second active session -> fails closed, DB/audit/cache unchanged, queue released.
    await t.test("1. queued logout of originating session while second session stays active fails closed", async () => {
      const initialRow = readFleetRow();
      assert.equal(initialRow.claimsEnabled, true);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 0);

      let recheckCount = 0;
      const reachedBeforeCommit = deferred<void>();
      const releaseBeforeCommit = deferred<void>();
      onLoopbackRecheck = async () => {
        recheckCount += 1;
        if (recheckCount === 3) {
          reachedBeforeCommit.resolve();
          await releaseBeforeCommit.promise;
        }
        return null;
      };

      const togglePromise = callProxy(`/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`, {
        method: "POST",
        session: adminS1,
        body: { claimsEnabled: false, reviewedVersion: initialRow.updatedAtMs },
      });

      await reachedBeforeCommit.promise;
      // Revoke ONLY adminS1 while adminS2 for the SAME account remains active!
      await runtime.db
        .prepare("DELETE FROM community_sessions WHERE session_hash = ?")
        .bind(adminS1.sessionHash)
        .run();
      releaseBeforeCommit.resolve();

      const res = await togglePromise;
      onLoopbackRecheck = undefined;
      assert.ok(res.status === 401 || res.status === 403, `expected 401/403, got ${res.status}`);
      assert.equal(readFleetRow().claimsEnabled, true);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 0);
      const tldsRes = await callProxy("/api/pirate-names/tlds", { session: member1 });
      assert.equal((tldsRes.data.tlds as Array<{ tld: string; claimsEnabled: boolean }>)[0]!.claimsEnabled, true);
    });

    // 2. Queued controller change -> fails closed, DB/audit/cache unchanged, queue released.
    await t.test("2. queued controller change fails closed and releases queue cleanly", async () => {
      const initialRow = readFleetRow();
      let recheckCount = 0;
      const reachedBeforeCommit = deferred<void>();
      const releaseBeforeCommit = deferred<void>();
      onLoopbackRecheck = async () => {
        recheckCount += 1;
        if (recheckCount === 3) {
          reachedBeforeCommit.resolve();
          await releaseBeforeCommit.promise;
        }
        return null;
      };

      const togglePromise = callProxy(`/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`, {
        method: "POST",
        session: adminS2,
        body: { claimsEnabled: false, reviewedVersion: initialRow.updatedAtMs },
      });

      await reachedBeforeCommit.promise;
      currentController = otherControllerAcct.address;
      releaseBeforeCommit.resolve();

      const res = await togglePromise;
      onLoopbackRecheck = undefined;
      currentController = adminAcct.address;
      assert.equal(res.status, 403);
      assert.equal(readFleetRow().claimsEnabled, true);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 0);
      const tldsRes = await callProxy("/api/pirate-names/tlds", { session: member1 });
      assert.equal((tldsRes.data.tlds as Array<{ tld: string; claimsEnabled: boolean }>)[0]!.claimsEnabled, true);
    });

    // 3. 2-second recheck timeout inside beforeCommit while holding the queue -> aborts cleanly,
    //    fails closed, releases queue for subsequent writes, and drains close() while an upstream hang is still open.
    await t.test("3. 2-second loopback recheck timeout inside beforeCommit aborts cleanly, releases queue, and drains close()", async () => {
      const initialRow = readFleetRow();
      let recheckCount = 0;
      const hangBeforeCommit = deferred<Response>();
      onLoopbackRecheck = async () => {
        recheckCount += 1;
        // Let lookup #1 (authenticate) and lookup #2 (pre-queue recheck) succeed;
        // hang lookup #3 inside beforeCommit while holding the serialized TLD write queue.
        if (recheckCount === 3) {
          return hangBeforeCommit.promise;
        }
        return null;
      };

      const t0 = Date.now();
      const res = await callProxy(`/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`, {
        method: "POST",
        session: adminS2,
        body: { claimsEnabled: false, reviewedVersion: initialRow.updatedAtMs },
      });
      const elapsedMs = Date.now() - t0;
      onLoopbackRecheck = undefined;

      assert.equal(recheckCount, 3, "must have timed out specifically on lookup #3 inside beforeCommit");
      assert.equal(res.status, 403);
      assert.ok(elapsedMs >= 1_800 && elapsedMs < 5_000, `expected ~2s timeout, took ${elapsedMs}ms`);
      assert.equal(readFleetRow().claimsEnabled, true);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 0);
      const tldsRes = await callProxy("/api/pirate-names/tlds", { session: member1 });
      assert.equal((tldsRes.data.tlds as Array<{ tld: string; claimsEnabled: boolean }>)[0]!.claimsEnabled, true);

      // Prove the serialized TLD write queue was released by executing a subsequent authorized toggle.
      const closeClaimsRes = await callProxy(`/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`, {
        method: "POST",
        session: adminS2,
        body: { claimsEnabled: false, reviewedVersion: readFleetRow().updatedAtMs },
      });
      assert.equal(closeClaimsRes.status, 200);
      assert.equal(closeClaimsRes.data.claimsEnabled, false);
      assert.equal(readFleetRow().claimsEnabled, false);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 1);

      // Re-open claims cleanly so subsequent tests see claimsEnabled=true.
      const reopenClaimsRes = await callProxy(`/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`, {
        method: "POST",
        session: adminS2,
        body: { claimsEnabled: true, reviewedVersion: readFleetRow().updatedAtMs },
      });
      assert.equal(reopenClaimsRes.status, 200);
      assert.equal(reopenClaimsRes.data.claimsEnabled, true);

      // Release first hang handler now that queue liveness is proven.
      hangBeforeCommit.resolve(Response.json({ status: "forbidden" }, { status: 200 }));

      // Verify claimServer.close() drains cleanly while a hanging upstream recheck is STILL open.
      const hangDuringClose = deferred<Response>();
      const reachedCloseHang = deferred<void>();
      onLoopbackRecheck = async () => {
        reachedCloseHang.resolve();
        return hangDuringClose.promise;
      };
      const inFlightDuringClose = callProxy(`/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`, {
        method: "POST",
        session: adminS2,
        body: { claimsEnabled: false, reviewedVersion: readFleetRow().updatedAtMs },
      });
      await reachedCloseHang.promise;
      const closeT0 = Date.now();
      await claimServer.close();
      const closeElapsedMs = Date.now() - closeT0;
      const inFlightRes = await inFlightDuringClose;
      assert.ok(closeElapsedMs < 5_000, `claimServer.close() must drain promptly while upstream hangs (took ${closeElapsedMs}ms)`);
      assert.equal(inFlightRes.status, 403);
      assert.equal(readFleetRow().claimsEnabled, true);

      // Only release the hanging upstream handler AFTER close() has already drained.
      onLoopbackRecheck = undefined;
      hangDuringClose.resolve(Response.json({ status: "forbidden" }, { status: 200 }));
      claimServer = await startServer();
    });

    // 4. Service-auth guards, loopback/CA/controller startup guards, emoji shownTld, and 18-dec quote paymentTokenDecimals.
    await t.test("4. service-auth & config guards, controller-null fail-closed, shownTld with emoji TLD, and 18-dec quote paymentTokenDecimals", async () => {
      // Wrong service auth header -> 401
      const wrongAuthRes = await operatorRoleRecheckApi(
        new Request(`https://${LOOPBACK_SNI}${OPERATOR_RECHECK_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [OPERATOR_RECHECK_TOKEN_HEADER]: "wrong-secret",
          },
          body: JSON.stringify({
            communityId: COMMUNITY_ID,
            actorId: adminS2.accountId,
            sessionHash: adminS2.sessionHash,
            bindingId: adminS2.bindingId,
            tld: fleet.tld,
          }),
        }),
        { ...communityOperatorPorts, serviceAuthToken: SERVICE_AUTH_TOKEN },
      );
      assert.ok(wrongAuthRes);
      assert.equal(wrongAuthRes.status, 401);

      // Cookie header -> 403
      const cookieRes = await operatorRoleRecheckApi(
        new Request(`https://${LOOPBACK_SNI}${OPERATOR_RECHECK_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: adminS2.cookie,
            [OPERATOR_RECHECK_TOKEN_HEADER]: SERVICE_AUTH_TOKEN,
          },
          body: JSON.stringify({
            communityId: COMMUNITY_ID,
            actorId: adminS2.accountId,
            sessionHash: adminS2.sessionHash,
            bindingId: adminS2.bindingId,
          }),
        }),
        { ...communityOperatorPorts, serviceAuthToken: SERVICE_AUTH_TOKEN },
      );
      assert.ok(cookieRes);
      assert.equal(cookieRes.status, 403);

      // Non-loopback and `localhost` recheck URLs -> rejected at startup config parse
      const badRemoteCfg = baseServerConfig();
      badRemoteCfg.operatorClaims.recheck.upstreamUrl = "https://community.example:29443";
      assert.throws(() => parseClaimServerConfig(badRemoteCfg), /literal 127\.0\.0\.1 or \[::1\]/);

      const badLocalhostCfg = baseServerConfig();
      badLocalhostCfg.operatorClaims.recheck.upstreamUrl = "https://localhost:29443";
      assert.throws(() => parseClaimServerConfig(badLocalhostCfg), /literal 127\.0\.0\.1 or \[::1\]/);

      // Both literal 127.0.0.1 and [::1] parse cleanly with unbracketed host IP
      const parsedIpv4 = parseOperatorRecheckClientConfig({
        ...baseServerConfig().operatorClaims.recheck,
        upstreamUrl: "https://127.0.0.1:29443",
      });
      assert.equal(parsedIpv4.host, "127.0.0.1");
      const parsedIpv6 = parseOperatorRecheckClientConfig({
        ...baseServerConfig().operatorClaims.recheck,
        upstreamUrl: "https://[::1]:29443",
      });
      assert.equal(parsedIpv6.host, "::1");

      // Truncated / malformed CA PEM -> rejected immediately at startup before listen
      const badCaCfg = baseServerConfig();
      badCaCfg.operatorClaims.recheck.upstreamCaPem = "-----BEGIN CERTIFICATE-----\nMIIBtruncated";
      assert.throws(() => parseClaimServerConfig(badCaCfg), /valid PEM|invalid or truncated/);

      const trailingGarbageCaCfg = baseServerConfig();
      trailingGarbageCaCfg.operatorClaims.recheck.upstreamCaPem = `${loopbackCert.certPem}\n-----BEGIN CERTIFICATE-----\ntruncated`;
      assert.throws(() => parseClaimServerConfig(trailingGarbageCaCfg), /trailing or truncated/);

      // Two PEM certs concatenated without a separating newline are canonicalized into distinct
      // X509Certificate blocks and loaded cleanly by Node TLS against the live loopback server.
      const otherKeys = generateProfileHostKeyPair();
      const otherCert = mintExactNameCertificate({ keyMaterial: otherKeys, hostname: "other.internal" });
      const noNewlineConcatPem = `${otherCert.certPem.trim()}${loopbackCert.certPem.trim()}`;
      const parsedConcatCa = parseOperatorRecheckClientConfig({
        ...baseServerConfig().operatorClaims.recheck,
        upstreamCaPem: noNewlineConcatPem,
      });
      assert.equal(parsedConcatCa.caCerts.length, 2);
      const concatClient = createLoopbackOperatorRecheck(parsedConcatCa, COMMUNITY_ID);
      const concatRes = await concatClient(
        {
          status: "authenticated",
          actorId: `${issuerName}:${adminS2.accountId}`,
          rawActorId: adminS2.accountId,
          sessionHash: adminS2.sessionHash,
          bindingId: adminS2.bindingId,
          issuer: issuerName,
          role: "community_admin",
          csrfVerified: false,
          method: "GET",
          path: `/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 30,
        },
        new Request(`${firstSong.origin}/api/pirate-names/operator/tlds/${fleet.tld}/claims-enabled`),
      );
      assert.equal(concatRes.status, "authenticated");
      assert.equal(concatRes.role, "community_admin");

      // Fail closed when getCurrentController() returns null — must NOT fall through to tld_delegate
      const nullControllerRes = await resolveCommunityOperatorRole(
        {
          sessionHash: member1.sessionHash,
          bindingId: member1.bindingId,
          accountId: member1.accountId,
          tld: fleet.tld,
        },
        {
          db: runtime.db,
          context: authCtx,
          getCurrentController: () => null,
          getDelegatedTlds: () => [fleet.tld],
        },
      );
      assert.equal(nullControllerRes.status, "forbidden");

      // GET /api/pirate-names/tlds returns `shownTld` for both ASCII and emoji punycode TLDs
      const tldsRes = await callProxy("/api/pirate-names/tlds", { session: member1 });
      assert.equal(tldsRes.status, 200);
      const tlds = tldsRes.data.tlds as Array<{ tld: string; shownTld: string; claimsEnabled: boolean; order: number }>;
      assert.equal(tlds.length, 2);
      assert.equal(tlds[0]!.tld, "fleet");
      assert.equal(tlds[0]!.shownTld, "fleet");
      assert.equal(tlds[1]!.tld, wave.tld);
      assert.equal(tlds[1]!.shownTld, restoreEmojiColour("🌊"));

      // GET /api/pirate-names/quote returns verified on-chain `paymentTokenDecimals === 18`
      const quoteRes = await callProxy(`/api/pirate-names/quote?label=starlight&tld=${fleet.tld}`, { session: member1 });
      assert.equal(quoteRes.status, 200);
      assert.equal(quoteRes.data.paymentTokenDecimals, 18);
      assert.equal(quoteRes.data.annualRenewalPriceAtomic, annualRenewal.toString());
    });
  },
);
