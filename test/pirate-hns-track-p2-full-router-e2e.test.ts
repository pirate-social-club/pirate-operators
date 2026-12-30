// Track P2 end-to-end test:
//   - Local Anvil with pinned SharedNameRegistryV5 (75109e9d2),
//     SharedNameFallingAuctionV5 (803f26643), SharedNameHighestBidAuctionV5 (f47d89f98),
//     and 18-decimal $USDm ERC-20 (`fixtures/hns-v4-mock-usdm-18.json`, decimals() === 18).
//   - Real `pirateNamesCommunityProxyApi` wired with `createProxyOperatorRoleResolver`.
//   - Real `startPirateNameClaimServer` unified router mounting ALL 6 remaining handlers
//     (C1a, C1b, C2, Small C3, Falling Auction, Highest-Bid Auction) + `operatorClaimsApi`.
//   - Real local loopback HTTPS server (`node:https`, pinned self-signed CA + SNI +
//     separate service auth token, never cookies) serving `operatorRoleRecheckApi`.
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
import {
  sharedFallingAuctionV5Abi,
  sharedFallingAuctionV5InitCode,
} from "../packages/community-names/falling-auction-evidence.ts";
import {
  sharedHighestBidAuctionV5Abi,
  sharedHighestBidAuctionV5InitCode,
} from "../packages/community-names/highest-bid-auction-evidence.ts";
import { ERC20_PAYMENT_ABI } from "../packages/community-names/member-payment-evidence.ts";
import { claimsScopeKey, listOperatorClaimsAudits } from "../packages/community-names/operator-claims-audit.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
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
  startPirateNameClaimServer,
  type RunningClaimServer,
} from "../services/pirate-name-claim-server.ts";
import {
  createProxyOperatorRoleResolver,
  operatorRoleRecheckApi,
  type CommunityOperatorPolicyPorts,
} from "../services/pirate-operator-role-resolver.ts";
import { communityRuntime } from "./community-runtime.ts";

const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const COMMUNITY_ID: Hex = `0x${"e2".repeat(32)}`;
const USDM_UNIT = 10n ** 18n;
const PIRATE_FEE_BPS = 500;
const ROYALTY_BPS = 500;
const LOOPBACK_SNI = "community.internal";
const SERVICE_AUTH_TOKEN = "p2-loopback-recheck-secret-token";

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
    ["--port", "0", "--accounts", "15", "--slots-in-an-epoch", "1", "--code-size-limit", "524288"],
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
  "Track P2: Option A loopback HTTPS operator recheck, all 6 mounted handlers, paymentTokenDecimals, and 18-decimal $USDm E2E",
  { timeout: 240_000 },
  async (t) => {
    clearVerifiedV4DeploymentCache();
    const anvil = await startEphemeralAnvil();
    t.after(() => stopAnvil(anvil.child));

    const tmpBase = process.env.TMPDIR ?? tmpdir();
    mkdirSync(tmpBase, { recursive: true });
    const dir = mkdtempSync(join(tmpBase, "pirate-track-p2-e2e-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const claimsDbPath = join(dir, "claims.sqlite");
    const policyDbPath = join(dir, "policy.sqlite");
    const plansDbPath = join(dir, "plans.sqlite");
    const paymentsDbPath = join(dir, "payments.sqlite");
    const fallingDbPath = join(dir, "falling.sqlite");
    const highestDbPath = join(dir, "highest.sqlite");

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
    const member2Acct = acct(7);
    const otherControllerAcct = acct(8);

    const adminWallet = walletFor(adminAcct);
    const member1Wallet = walletFor(member1Acct);
    const member2Wallet = walletFor(member2Acct);

    const settle = async (blocks = 2) => {
      await testClient.mine({ blocks });
    };
    const sendUnsignedCall = async (
      wc: ReturnType<typeof walletFor>,
      call: { to: Address; data: Hex; value?: string },
    ): Promise<Hex> => {
      const hash = await wc.sendTransaction({
        to: call.to,
        data: call.data,
        value: call.value ? BigInt(call.value) : 0n,
      });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success", `tx ${hash} reverted`);
      await settle();
      return hash;
    };

    // 1. Deploy 18-decimal $USDm, V5 Registry, Falling Auction, and Highest-Bid Auction.
    const mockUsdm18 = JSON.parse(
      readFileSync(new URL("../fixtures/hns-v4-mock-usdm-18.json", import.meta.url), "utf8"),
    ) as { abi: Abi; bytecode: Hex };
    const usdmDeployTx = await adminWallet.deployContract({
      abi: mockUsdm18.abi,
      bytecode: mockUsdm18.bytecode,
      args: [],
    });
    const usdmReceipt = await pub.waitForTransactionReceipt({ hash: usdmDeployTx });
    const usdmAddress = getAddress(usdmReceipt.contractAddress!);
    const tokenDecimals = Number(
      await pub.readContract({ address: usdmAddress, abi: mockUsdm18.abi, functionName: "decimals" }),
    );
    assert.equal(tokenDecimals, 18, "fixture $USDm must have 18 decimals");

    const checkers = [authoritySigner.address] as const;
    const regDeployTx = await adminWallet.deployContract({
      abi: sharedRegistryV4Abi,
      bytecode: sharedRegistryV4InitCode,
      args: [adminAcct.address, usdmAddress, treasury.address, checkers, 1],
    });
    const regReceipt = await pub.waitForTransactionReceipt({ hash: regDeployTx });
    const registryAddress = getAddress(regReceipt.contractAddress!);
    await settle();
    const runtimeCode = await pub.getCode({ address: registryAddress });
    assert.ok(runtimeCode && runtimeCode !== "0x");
    assert.equal((runtimeCode.length - 2) / 2, sharedRegistryV4Sizes.runtimeBytes);

    const fallingDeployTx = await adminWallet.deployContract({
      abi: sharedFallingAuctionV5Abi,
      bytecode: sharedFallingAuctionV5InitCode,
      args: [registryAddress],
    });
    const fallingReceipt = await pub.waitForTransactionReceipt({ hash: fallingDeployTx });
    const fallingAuctionAddress = getAddress(fallingReceipt.contractAddress!);

    const minBidIncrement = 5n * USDM_UNIT;
    const highestDeployTx = await adminWallet.deployContract({
      abi: sharedHighestBidAuctionV5Abi,
      bytecode: sharedHighestBidAuctionV5InitCode,
      args: [registryAddress],
    });
    const highestReceipt = await pub.waitForTransactionReceipt({ hash: highestDeployTx });
    const highestAuctionAddress = getAddress(highestReceipt.contractAddress!);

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

    // 2. Admit `.fleet` with 18-decimal prices ($25 primary for 6-char, $0.10 annual renewal).
    const tld = "fleet";
    const namespaceId = sharedNamespaceIdFor(tld);
    const nowBlock = await pub.getBlock({ blockTag: "latest" });
    const authHash = keccak256(stringToHex("p2-fleet-auth"));
    const evidenceHash = keccak256(stringToHex("p2-fleet-evidence"));
    const checkerEpoch = (await pub.readContract({
      address: registryAddress,
      abi: sharedRegistryV4Abi,
      functionName: "checkerEpoch",
    })) as bigint;
    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: registryAddress,
        abi: sharedRegistryV4Abi,
        functionName: "setDefaultPirateFeeBps",
        args: [PIRATE_FEE_BPS],
      }),
    });

    const attestation: NamespaceAttestationV5 = {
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
    const attSig = await authoritySigner.signTypedData(
      attestationTypedDataV5(sharedRegistryV4Abi, verifiedInit.preparationSource, attestation) as never,
    );

    const scopeAuth: ScopeAuthorizationV4 = {
      namespaceId,
      communityId: COMMUNITY_ID,
      installationId: keccak256(stringToHex("p2-fleet-install")),
      controller: adminAcct.address,
      namespaceAuthorizationHash: authHash,
      namespaceAuthorizationRevision: 1n,
      evidenceHash,
    };

    const annualRenewal = launchDefaultAnnualRenewalPrice(18); // 10^17 = $0.10
    assert.equal(annualRenewal, 10n ** 17n);
    const primaryPrice = 25n * USDM_UNIT; // $25
    const tiers = buildSafeLengthTiers({
      minFreeLabelLength: 8,
      defaultAnnualRenewalPrice: annualRenewal,
      lengthTiers: [
        { primaryPrice: 1000n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 500n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 250n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 100n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: 50n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: primaryPrice, annualRenewalPrice: annualRenewal },
        { primaryPrice: 10n * USDM_UNIT, annualRenewalPrice: annualRenewal },
        { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: annualRenewal },
      ],
    });

    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: registryAddress,
        abi: sharedRegistryV4Abi,
        functionName: "openNamespace",
        args: [
          tld,
          attestation,
          [attSig],
          {
            operator: adminAcct.address,
            payee: payee.address,
            maxPirateFeeBps: 10_000,
            royaltyBps: ROYALTY_BPS,
            totalClaimLimit: 100n,
            minFreeLabelLength: 8,
            lengthPrices: tiers,
            premiumPrices: [
              { label: "club", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: annualRenewal },
              { label: "falllot", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: annualRenewal },
              { label: "highlot", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: annualRenewal },
            ],
            reservations: [
              { label: "falllot", claimant: fallingAuctionAddress },
              { label: "highlot", claimant: highestAuctionAddress },
            ],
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

    for (const seller of [fallingAuctionAddress, highestAuctionAddress]) {
      await pub.waitForTransactionReceipt({
        hash: await adminWallet.writeContract({
          address: registryAddress,
          abi: sharedRegistryV4Abi,
          functionName: "setSeller",
          args: [namespaceId, seller, true],
        }),
      });
    }

    // Mint 1000 $USDm (18-dec) each to member1 and member2.
    for (const recipient of [member1Acct.address, member2Acct.address]) {
      await pub.waitForTransactionReceipt({
        hash: await adminWallet.writeContract({
          address: usdmAddress,
          abi: mockUsdm18.abi,
          functionName: "mint",
          args: [recipient, 1_000n * USDM_UNIT],
        }),
      });
    }
    await settle();

    // 3. Sign in community accounts: admin has TWO concurrent sessions (adminS1, adminS2).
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
    const member2 = await signIn(member2Acct);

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

    // 6. Start real `startPirateNameClaimServer` with ALL 6 handlers + Option A loopback HTTPS recheck.
    const issuerKeys = generateKeyPairSync("ed25519");
    const issuerPubPem = issuerKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
    const issuerPrivPem = issuerKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const issuerName = "community-p2";
    const memberAudience = "pirate-name-claim-service:p2";

    const proofs: V4ScopeProofPort = {
      async verifyNamespace() {
        const b = await pub.getBlock({ blockTag: "latest" });
        return { namespaceAuthorizationHash: authHash, validUntil: b.timestamp + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        const b = await pub.getBlock({ blockTag: "latest" });
        return { evidenceHash, validUntil: b.timestamp + 3600n, finish: async () => {} };
      },
    };

    const gas = {
      gasLimit: 800_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      budgetBucket: keccak256(stringToHex("p2-gas-bucket")),
      budgetLimitWei: 10_000_000_000_000_000n,
    };

    const startServer = (): Promise<RunningClaimServer> =>
      startPirateNameClaimServer({
        config: {
          host: "127.0.0.1",
          port: 0,
          tld,
          tlds: [{ tld, claimsEnabled: true, authorization: scopeAuth }],
          sqlitePath: claimsDbPath,
          rpcUrl: anvil.rpcUrl,
          source,
          expectedSourceSha256,
          maxSourceAgeSeconds: 900,
          authorization: scopeAuth,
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
          c1b: { policyDbPath, entranceLabels: { [tld]: "club" } },
          c2: { policyDbPath, plansDbPath, surface: "manage", entranceLabels: { [tld]: "club" } },
          payments: { storeDbPath: paymentsDbPath, expectedOrigin: firstSong.origin, entranceLabels: { [tld]: "club" } },
          fallingAuction: {
            auctionAddress: fallingAuctionAddress,
            storeDbPath: fallingDbPath,
            allowedOrigin: firstSong.origin,
            entranceLabels: { [tld]: "club" },
          },
          highestBidAuction: {
            auctionAddress: highestAuctionAddress,
            storeDbPath: highestDbPath,
            allowedOrigin: firstSong.origin,
            entranceLabels: { [tld]: "club" },
          },
          suggestMaxAttempts: 6,
        },
        proofsByTld: { [tld]: proofs },
        sourceOptions,
        signGrant: async (td) => grantSigner.signTypedData(td as never),
        submitterAddress: submitter.address,
        signSubmitterTx: async (tx) => (await submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
        afterBroadcast: async () => {
          await settle();
        },
        operatorNamesRead: {
          hsd: {
            observeNameBinding: async () => ({
              status: "ok" as const,
              tld,
              records: [],
              holderAddress: "hs1qp2test",
              height: 100,
              network: "regtest" as const,
              delegation: { nameservers: ["ns1.fleet."], glueA: ["127.0.0.1"], glueAAAA: [], ds: [] },
            }) as never,
          },
          pdns: {
            getZone: async () => ({ rrsets: [] }) as never,
            getCryptokeys: async () => [],
          },
          expected: () => null,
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
          resolveOperatorRole: createProxyOperatorRoleResolver(communityOperatorPorts),
        },
      );
      assert.ok(res, `proxy returned null for ${path}`);
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    const readFleetRow = () => {
      const ro = openReadOnlyClaimsDb(claimsDbPath);
      try {
        const row = ro.listTlds({ includeRetired: true }).find((r) => r.tld === tld);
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
        tld,
        namespaceId,
        enrollmentEpoch: row.enrollmentEpoch,
      });
    };

    // =========================================================================
    // PART 1: Loopback HTTPS Operator Recheck Security Tests
    // =========================================================================
    await t.test("1a. queued logout of originating session while second session stays active fails closed", async () => {
      const initialRow = readFleetRow();
      assert.equal(initialRow.claimsEnabled, true);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 0);

      // Pause on the 2nd loopback recheck (beforeCommit inside serialized queue) after
      // the 1st recheck (authenticate) and 2nd recheck (pre-queue) have passed.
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

      const togglePromise = callProxy(`/api/pirate-names/operator/tlds/${tld}/claims-enabled`, {
        method: "POST",
        session: adminS1,
        body: { claimsEnabled: false, reviewedVersion: initialRow.updatedAtMs },
      });

      await reachedBeforeCommit.promise;
      // Log out ONLY adminS1 while adminS2 for the SAME account remains active!
      await runtime.db
        .prepare("DELETE FROM community_sessions WHERE session_hash = ?")
        .bind(adminS1.sessionHash)
        .run();
      releaseBeforeCommit.resolve();

      const res = await togglePromise;
      onLoopbackRecheck = undefined;
      assert.ok(res.status === 401 || res.status === 403, `expected 401/403, got ${res.status}`);

      // SQLite flag, audit rows, and live cache must remain unchanged.
      assert.equal(readFleetRow().claimsEnabled, true);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 0);
      const tldsRes = await callProxy("/api/pirate-names/tlds", { session: member1 });
      assert.equal((tldsRes.data.tlds as Array<{ tld: string; claimsEnabled: boolean }>)[0]!.claimsEnabled, true);
    });

    await t.test("1b. controller change while queued fails closed and releases queue cleanly", async () => {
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

      const togglePromise = callProxy(`/api/pirate-names/operator/tlds/${tld}/claims-enabled`, {
        method: "POST",
        session: adminS2,
        body: { claimsEnabled: false, reviewedVersion: initialRow.updatedAtMs },
      });

      await reachedBeforeCommit.promise;
      // Rotate community controller away from adminAcct while queued.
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

    await t.test("1c. strict 2s loopback recheck timeout aborts cleanly, fails closed, and drains shutdown", async () => {
      const initialRow = readFleetRow();
      const hangForever = deferred<Response>();
      onLoopbackRecheck = () => hangForever.promise;

      const t0 = Date.now();
      const res = await callProxy(`/api/pirate-names/operator/tlds/${tld}/claims-enabled`, {
        method: "POST",
        session: adminS2,
        body: { claimsEnabled: false, reviewedVersion: initialRow.updatedAtMs },
      });
      const elapsedMs = Date.now() - t0;
      onLoopbackRecheck = undefined;
      hangForever.resolve(Response.json({ status: "forbidden" }, { status: 200 }));

      assert.equal(res.status, 403);
      assert.ok(elapsedMs >= 1_800 && elapsedMs < 5_000, `expected ~2s timeout, took ${elapsedMs}ms`);
      assert.equal(readFleetRow().claimsEnabled, true);
      assert.equal(listOperatorClaimsAudits(claimsDbPath, fleetScopeKey(), 20).length, 0);
      const tldsRes = await callProxy("/api/pirate-names/tlds", { session: member1 });
      assert.equal((tldsRes.data.tlds as Array<{ tld: string; claimsEnabled: boolean }>)[0]!.claimsEnabled, true);

      // Verify queue released and server closes/restarts cleanly without hanging.
      const closeT0 = Date.now();
      await claimServer.close();
      assert.ok(Date.now() - closeT0 < 5_000, "claimServer.close() must drain promptly");
      claimServer = await startServer();
    });

    // =========================================================================
    // PART 2: Full 6-Handler 18-Decimal $USDm E2E Journey Through Proxy + Router
    // =========================================================================
    await t.test("2a. GET /api/pirate-names/quote returns paymentTokenDecimals === 18", async () => {
      const res = await callProxy(`/api/pirate-names/quote?label=starlight&tld=${tld}`, { session: member1 });
      assert.equal(res.status, 200);
      assert.equal(res.data.paymentTokenDecimals, 18);
      assert.equal(res.data.annualRenewalPriceAtomic, annualRenewal.toString());
    });

    await t.test("2b. C1a operator TLD list (admin-only) and detail reads through proxy", async () => {
      const memberList = await callProxy("/api/pirate-names/operator/tlds", { session: member1 });
      assert.equal(memberList.status, 403);

      const adminList = await callProxy("/api/pirate-names/operator/tlds", { session: adminS2 });
      assert.equal(adminList.status, 200);
      assert.ok(Array.isArray(adminList.data.tlds) && adminList.data.tlds.length === 1);

      const adminDetail = await callProxy(`/api/pirate-names/operator/tlds/${tld}`, { session: adminS2 });
      assert.equal(adminDetail.status, 200);
      assert.equal(adminDetail.data.tld, tld);
    });

    await t.test("2c. C1b operator policy & overrides read returns paymentTokenDecimals === 18", async () => {
      await syncOperatorPolicyIndex(
        { claimsDbPath, policyDbPath, communityId: COMMUNITY_ID, sourceOptions: await sourceOptions(), entranceLabel: () => "club" },
        tld,
      );
      const policyRes = await callProxy(`/api/pirate-names/operator/tlds/${tld}/policy`, { session: adminS2 });
      assert.equal(policyRes.status, 200);
      assert.equal(policyRes.data.paymentTokenDecimals, 18);

      const overridesRes = await callProxy(`/api/pirate-names/operator/tlds/${tld}/overrides?limit=20`, { session: adminS2 });
      assert.equal(overridesRes.status, 200);
      assert.equal(overridesRes.data.paymentTokenDecimals, 18);
    });

    await t.test("2d. C2 operator pricing write preview + broadcast + resume on 18-dec $USDm", async () => {
      await syncOperatorPolicyIndex(
        { claimsDbPath, policyDbPath, communityId: COMMUNITY_ID, sourceOptions: await sourceOptions(), entranceLabel: () => "club" },
        tld,
      );
      const policyRes = await callProxy(`/api/pirate-names/operator/tlds/${tld}/policy`, { session: adminS2 });
      assert.equal(policyRes.status, 200);

      const previewRes = await callProxy(`/api/pirate-names/operator/tlds/${tld}/write-preview`, {
        method: "POST",
        session: adminS2,
        body: {
          review: {
            enrollmentEpoch: policyRes.data.enrollmentEpoch,
            safeBlockNumber: policyRes.data.safeBlockNumber,
            safeBlockHash: policyRes.data.safeBlockHash,
            operator: adminAcct.address,
          },
          changes: {
            premiums: [
              {
                label: "anchor",
                price: {
                  primary: (50n * USDM_UNIT).toString(),
                  renewal: annualRenewal.toString(),
                },
              },
            ],
          },
        },
      });
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.data.status, "ready");
      assert.equal(previewRes.data.paymentTokenDecimals, 18);

      const txHash = await sendUnsignedCall(adminWallet, previewRes.data.call as { to: Address; data: Hex });
      await syncOperatorPolicyIndex(
        { claimsDbPath, policyDbPath, communityId: COMMUNITY_ID, sourceOptions: await sourceOptions(), entranceLabel: () => "club" },
        tld,
      );
      const resumeRes = await callProxy(`/api/pirate-names/operator/tlds/${tld}/write-resume`, {
        method: "POST",
        session: adminS2,
        body: { planId: previewRes.data.planId, transactionHash: txHash },
      });
      assert.equal(resumeRes.status, 200);
      assert.equal(resumeRes.data.status, "complete");
      assert.equal(resumeRes.data.paymentTokenDecimals, 18);
    });

    await t.test("2e. Small C3 18-dec Buy with mid-payment claim server restart + clean resume (zero double debit)", async () => {
      const balBefore = (await pub.readContract({
        address: usdmAddress,
        abi: ERC20_PAYMENT_ABI,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;

      const quoteRes = await callProxy("/api/pirate-names/member/payments/quote", {
        method: "POST",
        session: member1,
        body: {
          action: "buy",
          tld,
          label: "voyage",
          years: 1,
          signerWallet: member1Acct.address,
        },
      });
      assert.equal(quoteRes.status, 200);
      assert.equal(quoteRes.data.status, "ready");
      assert.equal(quoteRes.data.paymentTokenDecimals, 18);
      assert.equal(quoteRes.data.totalCost, primaryPrice.toString());

      const approveCall = quoteRes.data.call as { kind: string; to: Address; data: Hex };
      assert.equal(approveCall.kind, "approve");
      const approveTx = await sendUnsignedCall(member1Wallet, approveCall);

      const step2Res = await callProxy("/api/pirate-names/member/payments/resume", {
        method: "POST",
        session: member1,
        body: { quoteId: quoteRes.data.quoteId, transactionHash: approveTx },
      });
      assert.equal(step2Res.status, 200);
      assert.equal(step2Res.data.status, "ready");
      assert.equal(step2Res.data.paymentTokenDecimals, 18);

      const registerCall = step2Res.data.call as { kind: string; to: Address; data: Hex };
      assert.equal(registerCall.kind, "register");
      const registerTx = await sendUnsignedCall(member1Wallet, registerCall);

      // Restart `startPirateNameClaimServer` mid-payment before calling resume!
      await claimServer.close();
      claimServer = await startServer();

      const settledRes = await callProxy("/api/pirate-names/member/payments/resume", {
        method: "POST",
        session: member1,
        body: { quoteId: quoteRes.data.quoteId, transactionHash: registerTx },
      });
      assert.equal(settledRes.status, 200);
      assert.equal(settledRes.data.status, "settled");
      assert.equal(settledRes.data.paymentTokenDecimals, 18);

      // Idempotent second resume does not double debit.
      const replayRes = await callProxy("/api/pirate-names/member/payments/resume", {
        method: "POST",
        session: member1,
        body: { quoteId: quoteRes.data.quoteId, transactionHash: registerTx },
      });
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.data.status, "settled");
      assert.equal(replayRes.data.paymentTokenDecimals, 18);

      const balAfter = (await pub.readContract({
        address: usdmAddress,
        abi: ERC20_PAYMENT_ABI,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;
      assert.equal(balBefore - balAfter, primaryPrice, "exact $25e18 single debit");

      const remRes = await callProxy("/api/pirate-names/member/reminders", { session: member1 });
      assert.equal(remRes.status, 200);
      assert.equal(remRes.data.paymentTokenDecimals, 18);
    });

    await t.test("2f. Falling Auction: operator create + member list & buy on 18-dec $USDm + resume", async () => {
      const row = readFleetRow();
      const latestBlock = await pub.getBlock({ blockTag: "latest" });
      const startTime = latestBlock.timestamp;
      const endTime = startTime + 3600n;
      const startPrice = 40n * USDM_UNIT;
      const floorPrice = 10n * USDM_UNIT;

      const createRes = await callProxy(`/api/pirate-names/operator/tlds/${tld}/auctions/create`, {
        method: "POST",
        session: adminS2,
        body: {
          enrollmentEpoch: row.enrollmentEpoch,
          label: "falllot",
          years: 1,
          startPrice: startPrice.toString(),
          floorPrice: floorPrice.toString(),
          startTime: startTime.toString(),
          endTime: endTime.toString(),
          maxRenewalPrice: annualRenewal.toString(),
          maxRoyaltyBps: ROYALTY_BPS,
        },
      });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.data.status, "ready");
      assert.equal(createRes.data.paymentTokenDecimals, 18);

      const createTx = await sendUnsignedCall(adminWallet, createRes.data.call as { to: Address; data: Hex });
      const createResume = await callProxy("/api/pirate-names/auctions/resume", {
        method: "POST",
        session: adminS2,
        body: { intentId: createRes.data.intentId, transactionHash: createTx },
      });
      assert.equal(createResume.status, 200);
      assert.equal(createResume.data.status, "settled");
      assert.equal(createResume.data.paymentTokenDecimals, 18);

      const listRes = await callProxy(`/api/pirate-names/auctions?tld=${tld}`, { session: member1 });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.data.paymentTokenDecimals, 18);
      const lots = listRes.data.lots as Array<{ lotId: string; lotHash: Hex; label: string }>;
      const lot = lots.find((l) => l.label === "falllot");
      assert.ok(lot);

      const buyNow = (await pub.getBlock({ blockTag: "latest" })).timestamp;
      const buyRes = await callProxy(`/api/pirate-names/member/auctions/${lot.lotId}/buy`, {
        method: "POST",
        session: member1,
        body: {
          enrollmentEpoch: row.enrollmentEpoch,
          expectedLotHash: lot.lotHash,
          maxPrice: startPrice.toString(),
          maxRenewalPrice: annualRenewal.toString(),
          maxRoyaltyBps: ROYALTY_BPS,
          deadline: (buyNow + 600n).toString(),
        },
      });
      assert.equal(buyRes.status, 200);
      assert.equal(buyRes.data.status, "ready");
      assert.equal(buyRes.data.paymentTokenDecimals, 18);

      const approveTx = await sendUnsignedCall(member1Wallet, buyRes.data.call as { to: Address; data: Hex });
      const step2 = await callProxy("/api/pirate-names/auctions/resume", {
        method: "POST",
        session: member1,
        body: { intentId: buyRes.data.intentId, transactionHash: approveTx },
      });
      assert.equal(step2.status, 200);
      assert.equal(step2.data.status, "ready");
      assert.equal(step2.data.step, "buy");
      assert.equal(step2.data.paymentTokenDecimals, 18);

      const buyTx = await sendUnsignedCall(member1Wallet, step2.data.call as { to: Address; data: Hex });
      const settled = await callProxy("/api/pirate-names/auctions/resume", {
        method: "POST",
        session: member1,
        body: { intentId: buyRes.data.intentId, transactionHash: buyTx },
      });
      assert.equal(settled.status, 200);
      assert.equal(settled.data.status, "settled");
      assert.equal(settled.data.paymentTokenDecimals, 18);
    });

    await t.test("2g. Highest-Bid Auction: create, member1 bid, member2 outbid (18-dec refund), settle & resume", async () => {
      const row = readFleetRow();
      const latestBlock = await pub.getBlock({ blockTag: "latest" });
      const startTime = latestBlock.timestamp;
      const endTime = startTime + 1200n;
      const startPrice = 20n * USDM_UNIT;

      const createRes = await callProxy(`/api/pirate-names/operator/tlds/${tld}/highest-bid-auctions/create`, {
        method: "POST",
        session: adminS2,
        body: {
          enrollmentEpoch: row.enrollmentEpoch,
          label: "highlot",
          years: 1,
          startPrice: startPrice.toString(),
          startTime: startTime.toString(),
          endTime: endTime.toString(),
          maxRenewalPrice: annualRenewal.toString(),
          maxRoyaltyBps: ROYALTY_BPS,
        },
      });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.data.status, "ready");
      assert.equal(createRes.data.paymentTokenDecimals, 18);

      const createTx = await sendUnsignedCall(adminWallet, createRes.data.call as { to: Address; data: Hex });
      const createResume = await callProxy("/api/pirate-names/highest-bid-auctions/resume", {
        method: "POST",
        session: adminS2,
        body: { intentId: createRes.data.intentId, transactionHash: createTx },
      });
      assert.equal(createResume.status, 200);
      assert.equal(createResume.data.status, "settled");
      assert.equal(createResume.data.paymentTokenDecimals, 18);

      const listRes = await callProxy(`/api/pirate-names/highest-bid-auctions?tld=${tld}`, { session: member1 });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.data.paymentTokenDecimals, 18);
      assert.equal(listRes.data.minBidIncrement, minBidIncrement.toString());
      const lots = listRes.data.lots as Array<{ lotId: string; lotHash: Hex; label: string }>;
      const lot = lots.find((l) => l.label === "highlot");
      assert.ok(lot);

      // Member 1 bids 20e18
      const m1BalBefore = (await pub.readContract({
        address: usdmAddress,
        abi: ERC20_PAYMENT_ABI,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;
      const bid1Now = (await pub.getBlock({ blockTag: "latest" })).timestamp;
      const bid1Res = await callProxy(`/api/pirate-names/member/highest-bid-auctions/${lot.lotId}/bid`, {
        method: "POST",
        session: member1,
        body: {
          enrollmentEpoch: row.enrollmentEpoch,
          expectedLotHash: lot.lotHash,
          amount: startPrice.toString(),
          maxRenewalPrice: annualRenewal.toString(),
          maxRoyaltyBps: ROYALTY_BPS,
          deadline: (bid1Now + 600n).toString(),
        },
      });
      assert.equal(bid1Res.status, 200);
      assert.equal(bid1Res.data.paymentTokenDecimals, 18);
      const bid1ApproveTx = await sendUnsignedCall(member1Wallet, bid1Res.data.call as { to: Address; data: Hex });
      const bid1Step2 = await callProxy("/api/pirate-names/highest-bid-auctions/resume", {
        method: "POST",
        session: member1,
        body: { intentId: bid1Res.data.intentId, transactionHash: bid1ApproveTx },
      });
      assert.equal(bid1Step2.status, 200);
      assert.equal(bid1Step2.data.step, "bid");
      assert.equal(bid1Step2.data.paymentTokenDecimals, 18);
      const bid1Tx = await sendUnsignedCall(member1Wallet, bid1Step2.data.call as { to: Address; data: Hex });
      const bid1Done = await callProxy("/api/pirate-names/highest-bid-auctions/resume", {
        method: "POST",
        session: member1,
        body: { intentId: bid1Res.data.intentId, transactionHash: bid1Tx },
      });
      assert.equal(bid1Done.status, 200);
      assert.equal(bid1Done.data.status, "settled");
      assert.equal(bid1Done.data.paymentTokenDecimals, 18);

      // Member 2 outbids with 25e18 -> triggers immediate RefundPaid of 20e18 to Member 1
      const bid2Amount = 25n * USDM_UNIT;
      const bid2Now = (await pub.getBlock({ blockTag: "latest" })).timestamp;
      const bid2Res = await callProxy(`/api/pirate-names/member/highest-bid-auctions/${lot.lotId}/bid`, {
        method: "POST",
        session: member2,
        body: {
          enrollmentEpoch: row.enrollmentEpoch,
          expectedLotHash: lot.lotHash,
          amount: bid2Amount.toString(),
          maxRenewalPrice: annualRenewal.toString(),
          maxRoyaltyBps: ROYALTY_BPS,
          deadline: (bid2Now + 600n).toString(),
        },
      });
      assert.equal(bid2Res.status, 200);
      assert.equal(bid2Res.data.paymentTokenDecimals, 18);
      const bid2ApproveTx = await sendUnsignedCall(member2Wallet, bid2Res.data.call as { to: Address; data: Hex });
      const bid2Step2 = await callProxy("/api/pirate-names/highest-bid-auctions/resume", {
        method: "POST",
        session: member2,
        body: { intentId: bid2Res.data.intentId, transactionHash: bid2ApproveTx },
      });
      assert.equal(bid2Step2.status, 200);
      assert.equal(bid2Step2.data.step, "bid");
      assert.equal(bid2Step2.data.paymentTokenDecimals, 18);
      const bid2Tx = await sendUnsignedCall(member2Wallet, bid2Step2.data.call as { to: Address; data: Hex });
      const bid2Done = await callProxy("/api/pirate-names/highest-bid-auctions/resume", {
        method: "POST",
        session: member2,
        body: { intentId: bid2Res.data.intentId, transactionHash: bid2Tx },
      });
      assert.equal(bid2Done.status, 200);
      assert.equal(bid2Done.data.status, "settled");
      assert.equal(bid2Done.data.paymentTokenDecimals, 18);

      // Member 1's 18-dec $USDm balance is restored via push refund (RefundPaid).
      const m1BalAfterOutbid = (await pub.readContract({
        address: usdmAddress,
        abi: ERC20_PAYMENT_ABI,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;
      assert.equal(m1BalAfterOutbid, m1BalBefore, "outbid member1 must receive exact 20e18 refund");

      // Advance time past endTime and settle.
      await testClient.increaseTime({ seconds: 1300 });
      await settle();

      const settleRes = await callProxy(`/api/pirate-names/member/highest-bid-auctions/${lot.lotId}/settle`, {
        method: "POST",
        session: member2,
        body: {
          enrollmentEpoch: row.enrollmentEpoch,
          expectedLotHash: lot.lotHash,
        },
      });
      assert.equal(settleRes.status, 200);
      assert.equal(settleRes.data.status, "ready");
      assert.equal(settleRes.data.paymentTokenDecimals, 18);

      const settleTx = await sendUnsignedCall(member2Wallet, settleRes.data.call as { to: Address; data: Hex });
      const settleDone = await callProxy("/api/pirate-names/highest-bid-auctions/resume", {
        method: "POST",
        session: member2,
        body: { intentId: settleRes.data.intentId, transactionHash: settleTx },
      });
      assert.equal(settleDone.status, 200);
      assert.equal(settleDone.data.status, "settled");
      assert.equal(settleDone.data.paymentTokenDecimals, 18);
    });
  },
);
