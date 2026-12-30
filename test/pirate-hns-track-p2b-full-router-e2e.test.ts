// Track P2b end-to-end test:
//   - Local Anvil with pinned SharedNameRegistryV5 (`75109e9d2`), pinned
//     SharedNameFallingAuctionV5 (`803f26643`), pinned SharedNameHighestBidAuctionV5 (`f47d89f98`),
//     and 18-decimal $USDm (`fixtures/hns-v4-mock-usdm-18.json`, decimals() === 18).
//   - REAL `pirateNamesCommunityProxyApi` + REAL `startPirateNameClaimServer` unified router
//     mounting ALL 7 handlers (`claims-enabled`, `C1a`, `C1b`, `C2`, `Small C3`,
//     `Falling Auction`, `Highest-Bid Auction`) + REAL loopback HTTPS `operatorRoleRecheckApi`.
//   - Verifies auth isolation, consistent `paymentTokenDecimals === 18`, mid-payment
//     claim-server restart without double debit, falling-price & highest-bid auctions
//     (including outbid `RefundPaid` on 18-decimal $USDm), and chain 4326 pre-launch refusals.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import {
  generateProfileHostKeyPair,
  mintExactNameCertificate,
} from "../packages/community-names/profile-host-certs.ts";
import { NOT_FOR_SALE, buildSafeLengthTiers } from "../packages/community-names/tld-admission.ts";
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
  parseClaimServerConfig,
  signEd25519ClaimAuthToken,
  signEd25519OperatorAuthToken,
  startPirateNameClaimServer,
  type RunningClaimServer,
  type StartClaimServerOptions,
} from "../services/pirate-name-claim-server.ts";
import {
  createCommunityOperatorRoleResolver,
  operatorRoleRecheckApi,
  type CommunityOperatorPolicyPorts,
} from "../services/pirate-operator-role-resolver.ts";
import { communityRuntime } from "./community-runtime.ts";

const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const COMMUNITY_ID: Hex = `0x${"eb".repeat(32)}`;
const USDM_UNIT = 10n ** 18n;
const PIRATE_FEE_BPS = 500;
const ROYALTY_BPS = 500;
const LOOPBACK_SNI = "community.internal";
const SERVICE_AUTH_TOKEN = "p2b-loopback-recheck-secret";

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
  "Track P2b: full unified router + proxy for C1a-Highest-Bid, paymentTokenDecimals === 18, restart durability, and chain 4326 refusals",
  { timeout: 180_000 },
  async (t) => {
    clearVerifiedV4DeploymentCache();
    const anvil = await startEphemeralAnvil();
    t.after(() => stopAnvil(anvil.child));

    const tmpBase = process.env.TMPDIR ?? tmpdir();
    mkdirSync(tmpBase, { recursive: true });
    const dir = mkdtempSync(join(tmpBase, "pirate-track-p2b-e2e-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const claimsDbPath = join(dir, "claims.sqlite");
    const policyDbPath = join(dir, "policy.sqlite");
    const plansDbPath = join(dir, "plans.sqlite");
    const paymentDbPath = join(dir, "member-payments.sqlite");
    const fallingDbPath = join(dir, "falling-auctions.sqlite");
    const highestBidDbPath = join(dir, "highest-bid-auctions.sqlite");

    const runtime = await communityRuntime();
    t.after(() => runtime.dispose());

    const chain = defineChain({
      id: 31337,
      name: "Anvil",
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [anvil.rpcUrl] } },
    });
    const pub = createPublicClient({ chain, transport: http(anvil.rpcUrl, { retryCount: 0 }), cacheTime: 0 });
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
    const unfundedAcct = acct(8);
    const otherControllerAcct = acct(9);
    const adminWallet = walletFor(adminAcct);
    const member1Wallet = walletFor(member1Acct);
    const member2Wallet = walletFor(member2Acct);

    const settle = async (blocks = 2) => {
      await testClient.mine({ blocks });
    };
    const sendPrepared = async (
      wallet: ReturnType<typeof walletFor>,
      call: { to: Address; data: Hex },
    ): Promise<Hex> => {
      const hash = await wallet.sendTransaction({ to: call.to, data: call.data, value: 0n });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success", `tx ${hash} reverted`);
      return hash;
    };

    // 1. Deploy 18-decimal $USDm, SharedNameRegistryV5, SharedNameFallingAuctionV5, and SharedNameHighestBidAuctionV5.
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

    const fallingReceipt = await pub.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({
        abi: sharedFallingAuctionV5Abi,
        bytecode: sharedFallingAuctionV5InitCode,
        args: [registryAddress],
      }),
    });
    const fallingAuctionAddress = getAddress(fallingReceipt.contractAddress!);

    const highestBidReceipt = await pub.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({
        abi: sharedHighestBidAuctionV5Abi,
        bytecode: sharedHighestBidAuctionV5InitCode,
        args: [registryAddress],
      }),
    });
    const highestBidAuctionAddress = getAddress(highestBidReceipt.contractAddress!);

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

    // Mint 18-decimal $USDm to member1 and member2.
    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: usdmAddress,
        abi: mockUsdm18.abi,
        functionName: "mint",
        args: [member1Acct.address, 1000n * USDM_UNIT],
      }),
    });
    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: usdmAddress,
        abi: mockUsdm18.abi,
        functionName: "mint",
        args: [member2Acct.address, 1000n * USDM_UNIT],
      }),
    });

    // Open `.pirate` namespace with 18-decimal pricing, enable sales, and authorize both auction contracts.
    const tld = "pirate";
    const nsId = sharedNamespaceIdFor(tld);
    const nowBlock = await pub.getBlock({ blockTag: "latest" });
    const observedAt = nowBlock.timestamp;
    const verifiedInit = await verifySharedSourceV4({
      source,
      expectedSourceSha256,
      rpcUrl: anvil.rpcUrl,
      maxAgeSeconds: 3600,
      now: () => observedAt,
      cacheVerifiedDeployment: true,
    });
    await verifiedInit.finish();

    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: registryAddress,
        abi: sharedRegistryV4Abi,
        functionName: "setDefaultPirateFeeBps",
        args: [PIRATE_FEE_BPS],
      }),
    });

    const checkerEpoch = (await pub.readContract({
      address: registryAddress,
      abi: sharedRegistryV4Abi,
      functionName: "checkerEpoch",
    })) as bigint;

    const authHash = keccak256(stringToHex(`p2b-auth-${tld}`));
    const evidenceHash = keccak256(stringToHex(`p2b-evidence-${tld}`));
    const att: NamespaceAttestationV5 = {
      action: AttestationActionV5.Open,
      namespaceId: nsId,
      controller: adminAcct.address,
      authorizationHash: authHash,
      evidenceHash,
      observedAt,
      validUntil: observedAt + 30n * 86_400n,
      submitBy: observedAt + 4n * 3600n,
      checkerEpoch,
      expectedRevision: 0n,
    };
    const attSig = await authoritySigner.signTypedData(
      attestationTypedDataV5(sharedRegistryV4Abi, verifiedInit.preparationSource, att) as never,
    );
    const renewalDefault = launchDefaultAnnualRenewalPrice(18);
    const tiers = buildSafeLengthTiers({
      minFreeLabelLength: 8,
      defaultAnnualRenewalPrice: renewalDefault,
      lengthTiers: [
        { primaryPrice: 1000n * USDM_UNIT, annualRenewalPrice: renewalDefault },
        { primaryPrice: 500n * USDM_UNIT, annualRenewalPrice: renewalDefault },
        { primaryPrice: 250n * USDM_UNIT, annualRenewalPrice: renewalDefault },
        { primaryPrice: 100n * USDM_UNIT, annualRenewalPrice: renewalDefault },
        { primaryPrice: 50n * USDM_UNIT, annualRenewalPrice: renewalDefault },
        { primaryPrice: 25n * USDM_UNIT, annualRenewalPrice: renewalDefault },
        { primaryPrice: 10n * USDM_UNIT, annualRenewalPrice: renewalDefault },
        { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: renewalDefault },
      ],
    });
    const scopeAuth: ScopeAuthorizationV4 = {
      namespaceId: nsId,
      communityId: COMMUNITY_ID,
      installationId: keccak256(stringToHex("p2b-install")),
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
          tld,
          att,
          [attSig],
          {
            operator: adminAcct.address,
            payee: payee.address,
            maxPirateFeeBps: 10_000,
            royaltyBps: ROYALTY_BPS,
            totalClaimLimit: 10_000n,
            minFreeLabelLength: 8,
            lengthPrices: tiers,
            premiumPrices: [
              { label: "club", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: renewalDefault },
              { label: "vault", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: renewalDefault },
              { label: "galleon", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 1n * USDM_UNIT },
              { label: "kraken", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 1n * USDM_UNIT },
            ],
            reservations: [
              { label: "galleon", claimant: fallingAuctionAddress },
              { label: "kraken", claimant: highestBidAuctionAddress },
            ],
            enableScope: true,
            initialScope: {
              authorization: scopeAuth,
              submitter: submitter.address,
              grantSigner: grantSigner.address,
              totalClaimLimit: 10_000n,
            },
            issuanceEnabled: true,
            salesEnabled: true,
          },
        ],
      }),
    });
    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: registryAddress,
        abi: sharedRegistryV4Abi,
        functionName: "setSeller",
        args: [nsId, fallingAuctionAddress, true],
      }),
    });
    await pub.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: registryAddress,
        abi: sharedRegistryV4Abi,
        functionName: "setSeller",
        args: [nsId, highestBidAuctionAddress, true],
      }),
    });
    await settle();

    // 2. Community runtime, real signed-in sessions (admin, member1, member2), and loopback HTTPS recheck server.
    const communityOrigin = firstSong.origin;
    const communityHost = new URL(communityOrigin).host;
    const communityContext = {
      communityId: COMMUNITY_ID,
      origin: communityOrigin,
    };

    const signIn = async (account: ReturnType<typeof acct>) => {
      const ch = await loginChallenge(runtime.db, communityContext, account.address);
      const signature = await account.signMessage({ message: ch.message });
      const ver = await loginVerify(runtime.db, communityContext, ch.id, signature, verifyLoginOffline);
      const cookie = ver.cookie.split(";")[0]!;
      const sess = await accountSession(
        new Request(communityOrigin, { headers: { cookie } }),
        runtime.db,
        communityContext,
      );
      return {
        cookie,
        csrfToken: ver.csrf,
        accountId: sess.account_id,
        sessionHash: sess.session_hash,
        bindingId: sess.binding_id,
        wallet: account.address,
      };
    };

    const adminSession = await signIn(adminAcct);
    const member1Session = await signIn(member1Acct);
    const member2Session = await signIn(member2Acct);
    const unfundedSession = await signIn(unfundedAcct);

    let currentController: Address = adminAcct.address;
    let delegatedTldsByWallet = new Map<string, readonly string[]>();
    const policyPorts: CommunityOperatorPolicyPorts = {
      db: runtime.db,
      context: communityContext,
      getCurrentController: () => currentController,
      getDelegatedTlds: ({ wallet }) => delegatedTldsByWallet.get(wallet.toLowerCase()) ?? [],
    };
    const resolveOperatorRole = createCommunityOperatorRoleResolver(policyPorts);

    const loopbackKeys = generateProfileHostKeyPair();
    const leafCert = mintExactNameCertificate({
      keyMaterial: loopbackKeys,
      hostname: LOOPBACK_SNI,
    });
    const recheckServer: HttpsServer = createHttpsServer(
      { key: loopbackKeys.privateKeyPem, cert: leafCert.certPem },
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }
        const webReq = new Request(`https://${LOOPBACK_SNI}${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          ...(chunks.length > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
        });
        const response = await operatorRoleRecheckApi(webReq, {
          ...policyPorts,
          serviceAuthToken: SERVICE_AUTH_TOKEN,
        });
        if (!response) {
          res.writeHead(404);
          res.end();
          return;
        }
        const outHeaders: Record<string, string> = {};
        response.headers.forEach((v, k) => {
          outHeaders[k] = v;
        });
        res.writeHead(response.status, outHeaders);
        res.end(Buffer.from(await response.arrayBuffer()));
      },
    );
    await new Promise<void>((resolveListen) => recheckServer.listen(0, "127.0.0.1", () => resolveListen()));
    t.after(
      () =>
        new Promise<void>((resolveClose) => {
          recheckServer.closeAllConnections();
          recheckServer.close(() => resolveClose());
        }),
    );
    const recheckAddr = recheckServer.address();
    assert.ok(recheckAddr && typeof recheckAddr !== "string");
    const recheckUpstreamUrl = `https://127.0.0.1:${recheckAddr.port}`;

    // 3. Start REAL `startPirateNameClaimServer` mounting ALL 7 handlers.
    const { privateKey: signingKeyObj, publicKey: verifyKeyObj } = generateKeyPairSync("ed25519");
    const signingKeyPem = signingKeyObj.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = verifyKeyObj.export({ type: "spki", format: "pem" }).toString();

    let overrideChainIdFor4326Test = false;
    let failSourceForC2Test = false;
    const currentNow = async () => (await pub.getBlock()).timestamp;
    const makeSourceOptions = async (): Promise<SharedV4SourceOptions> => {
      const now = await currentNow();
      const effectiveSource = overrideChainIdFor4326Test ? { ...source, chainId: 4326 as const } : source;
      return {
        source: effectiveSource,
        expectedSourceSha256: sharedSourceSha256V4(effectiveSource),
        rpcUrl: failSourceForC2Test ? "http://127.0.0.1:1" : anvil.rpcUrl,
        ...(failSourceForC2Test ? { rpcRetry: { maxRetries: 0 } } : {}),
        maxAgeSeconds: 3600,
        cacheVerifiedDeployment: false,
        now: () => now,
      };
    };

    const proofs: V4ScopeProofPort = {
      async verifyNamespace(ctx) {
        return {
          namespaceAuthorizationHash: ctx.authority.authorizationHash,
          validUntil: ctx.authority.validUntil,
          finish: async () => {},
        };
      },
      async verifyScope(ctx) {
        return {
          evidenceHash: ctx.authorization.evidenceHash,
          validUntil: ctx.authority.validUntil,
          finish: async () => {},
        };
      },
    };

    const buildServerOptions = (): StartClaimServerOptions => ({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld,
        sqlitePath: claimsDbPath,
        rpcUrl: anvil.rpcUrl,
        source,
        expectedSourceSha256,
        maxSourceAgeSeconds: 3600,
        authorization: scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 500_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("p2b-budget")),
          budgetLimitWei: 10n ** 18n,
        },
        auth: {
          audience: "pirate-claim-service:p2b",
          issuers: [{ issuer: "community-p2b", communityId: COMMUNITY_ID, publicKeyPem, keyId: "k1" }],
        },
        operatorClaims: {
          trustedOrigin: communityOrigin,
          recheck: {
            upstreamUrl: recheckUpstreamUrl,
            upstreamCaPem: leafCert.certPem,
            upstreamServerName: LOOPBACK_SNI,
            communityHost,
            serviceAuthToken: SERVICE_AUTH_TOKEN,
            timeoutMs: 2000,
          },
        },
        suggestMaxAttempts: 4,
        indexerIntervalSeconds: 0,
      },
      proofs,
      signGrant: (typedData) => grantSigner.signTypedData(typedData as never),
      submitterAddress: submitter.address,
      signSubmitterTx: async (tx) => (await submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      sourceOptions: makeSourceOptions,
      operatorNamesRead: {
        hsd: {
          async observeNameBinding() {
            throw new Error("hsd_offline");
          },
        },
        pdns: {
          async getZone() {
            return { status: 404, data: null };
          },
          async getCryptokeys() {
            return [];
          },
        },
        expected: () => null,
        sourceOptions: makeSourceOptions,
      },
      operatorPolicy: {
        policyDbPath,
        entranceLabel: () => "club",
        sourceOptions: makeSourceOptions,
      },
      operatorWrite: {
        policyDbPath,
        plansDbPath,
        entranceLabel: () => "club",
        surface: "manage",
        sourceOptions: makeSourceOptions,
      },
      memberPayment: {
        dbPath: paymentDbPath,
        entranceLabel: () => "club",
        expectedOrigin: communityOrigin,
        sourceOptions: makeSourceOptions,
      },
      fallingAuction: {
        auctionAddress: fallingAuctionAddress,
        dbPath: fallingDbPath,
        allowedOrigin: communityOrigin,
        entranceLabel: () => "club",
        sourceOptions: makeSourceOptions,
      },
      highestBidAuction: {
        auctionAddress: highestBidAuctionAddress,
        dbPath: highestBidDbPath,
        allowedOrigin: communityOrigin,
        entranceLabel: () => "club",
        sourceOptions: makeSourceOptions,
      },
      startIndexerOnLaunch: false,
    });

    let claimServer: RunningClaimServer = await startPirateNameClaimServer(buildServerOptions());
    t.after(() => claimServer.close());

    const callProxy = async (
      session: { cookie: string; csrfToken: string },
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      body?: Record<string, unknown>,
    ): Promise<{ status: number; data: Record<string, unknown> }> => {
      const headers: Record<string, string> = {
        cookie: session.cookie,
      };
      if (method !== "GET") {
        headers.origin = communityOrigin;
        headers["sec-fetch-site"] = "same-origin";
        headers["x-csrf-token"] = session.csrfToken;
        headers["content-type"] = "application/json";
      }
      const req = new Request(`${communityOrigin}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const res = await pirateNamesCommunityProxyApi(req, {
        db: runtime.db,
        context: communityContext,
        proxyConfig: {
          claimServiceBaseUrl: claimServer.url,
          issuer: "community-p2b",
          audience: "pirate-claim-service:p2b",
          communityId: COMMUNITY_ID,
          keyId: "k1",
          signingKeyPem,
        },
        resolveOperatorRole,
      });
      assert.ok(res, `proxy must handle ${method} ${path}`);
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    // Subtest 1: Auth isolation (edge + direct private server) and method/query guards.
    await t.test("1. auth isolation across all operator routes and strict method/query guards", async () => {
      // Non-admin member gets 403 at proxy edge on unscoped C1a, C1b, C2, and operator auction routes.
      const forbiddenProxyCalls: Array<["GET" | "POST", string, Record<string, unknown>?]> = [
        ["GET", "/api/pirate-names/operator/tlds"],
        ["GET", "/api/pirate-names/operator/tlds/pirate"],
        ["GET", "/api/pirate-names/operator/tlds/pirate/policy"],
        ["POST", "/api/pirate-names/operator/gift-recipient", { query: member1Acct.address }],
        ["POST", "/api/pirate-names/operator/tlds/pirate/write-preview", {}],
        ["POST", "/api/pirate-names/operator/tlds/pirate/auctions/create", {}],
        ["POST", "/api/pirate-names/operator/tlds/pirate/auctions/1/cancel", {}],
        ["POST", "/api/pirate-names/operator/tlds/pirate/auctions/resume", {}],
        ["POST", "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/create", {}],
        ["POST", "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/1/cancel", {}],
        ["POST", "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/resume", {}],
      ];
      for (const [m, p, b] of forbiddenProxyCalls) {
        const res = await callProxy(member1Session, m, p, b);
        assert.equal(res.status, 403, `non-admin must get 403 on ${m} ${p}, got ${res.status}`);
      }

      // Direct member bearer token sent to private claim server operator routes fails closed (401).
      const nowSec = Math.floor(Date.now() / 1000);
      const memberToken = await signEd25519ClaimAuthToken(
        signingKeyPem,
        {
          iss: "community-p2b",
          aud: "pirate-claim-service:p2b",
          communityId: COMMUNITY_ID,
          subjectId: member1Session.accountId,
          recipient: member1Acct.address,
          wallets: [member1Acct.address],
          iat: nowSec,
          exp: nowSec + 60,
        },
        "k1",
      );
      for (const [m, p, b] of forbiddenProxyCalls) {
        const directRes = await fetch(`${claimServer.url}${p}`, {
          method: m,
          headers: {
            authorization: `Bearer ${memberToken}`,
            ...(m === "POST"
              ? { origin: communityOrigin, "sec-fetch-site": "same-origin", "content-type": "application/json" }
              : {}),
          },
          ...(b ? { body: JSON.stringify(b) } : {}),
        });
        assert.ok(
          directRes.status === 401 || directRes.status === 403,
          `member token on private server ${m} ${p} must fail closed, got ${directRes.status}`,
        );
      }

      // Wrong method returns 405, unknown path returns 404, forbidden wallet query param returns 400.
      assert.equal((await callProxy(member1Session, "POST", "/api/pirate-names/auctions", {})).status, 405);
      assert.equal((await callProxy(member1Session, "GET", "/api/pirate-names/nonexistent")).status, 404);
      assert.equal(
        (await callProxy(member1Session, "GET", `/api/pirate-names/member/reminders?wallet=${member1Acct.address}`))
          .status,
        400,
      );
      assert.equal(
        (await callProxy(member1Session, "GET", `/api/pirate-names/auctions?wallet=${member1Acct.address}`)).status,
        400,
      );
    });

    // Subtest 2: C1a (operatorNamesReadApi) through proxy + unified router.
    await t.test("2. C1a operatorNamesReadApi lists TLDs and reads detail through proxy + unified router", async () => {
      const listRes = await callProxy(adminSession, "GET", "/api/pirate-names/operator/tlds");
      assert.equal(listRes.status, 200, JSON.stringify(listRes.data));
      const tlds = listRes.data.tlds as Array<{ tld: string; authorityStatus: string }>;
      assert.equal(tlds.length, 1);
      assert.equal(tlds[0]!.tld, "pirate");
      assert.equal(tlds[0]!.authorityStatus, "open");

      const detailRes = await callProxy(adminSession, "GET", "/api/pirate-names/operator/tlds/pirate");
      assert.equal(detailRes.status, 200, JSON.stringify(detailRes.data));
      assert.equal(detailRes.data.tld, "pirate");
      assert.equal(detailRes.data.salesEnabled, true);
    });

    // Subtest 3: C1b (operatorPolicyApi) returns paymentTokenDecimals === 18.
    await t.test("3. C1b operatorPolicyApi reads policy and overrides with paymentTokenDecimals === 18", async () => {
      await syncOperatorPolicyIndex(
        {
          claimsDbPath,
          policyDbPath,
          communityId: COMMUNITY_ID,
          sourceOptions: await makeSourceOptions(),
          entranceLabel: () => "club",
        },
        tld,
      );

      const policyRes = await callProxy(adminSession, "GET", "/api/pirate-names/operator/tlds/pirate/policy");
      assert.equal(policyRes.status, 200, JSON.stringify(policyRes.data));
      assert.equal(policyRes.data.paymentTokenDecimals, 18);
      assert.equal(policyRes.data.salesEnabled, true);

      const overridesRes = await callProxy(
        adminSession,
        "GET",
        "/api/pirate-names/operator/tlds/pirate/overrides?limit=10",
      );
      assert.equal(overridesRes.status, 200, JSON.stringify(overridesRes.data));
      assert.equal(overridesRes.data.paymentTokenDecimals, 18);
      assert.equal(overridesRes.data.snapshotReady, true);
    });

    // Subtest 4: C2 (operatorWriteApi) previews, broadcasts, and resumes with paymentTokenDecimals === 18.
    await t.test("4. C2 operatorWriteApi previews, broadcasts, and resumes 18-dec pricing write", async () => {
      const policyRes = await callProxy(adminSession, "GET", "/api/pirate-names/operator/tlds/pirate/policy");
      assert.equal(policyRes.status, 200);
      const previewRes = await callProxy(adminSession, "POST", "/api/pirate-names/operator/tlds/pirate/write-preview", {
        review: {
          operator: policyRes.data.operator,
          enrollmentEpoch: policyRes.data.enrollmentEpoch,
          safeBlockNumber: policyRes.data.safeBlockNumber,
          safeBlockHash: policyRes.data.safeBlockHash,
        },
        changes: {
          premiums: [
            {
              label: "harbor",
              price: {
                primary: (25n * USDM_UNIT).toString(),
                renewal: (1n * USDM_UNIT).toString(),
              },
            },
          ],
        },
      });
      assert.equal(previewRes.status, 200, JSON.stringify(previewRes.data));
      assert.equal(previewRes.data.status, "ready");
      assert.equal(previewRes.data.paymentTokenDecimals, 18);

      const txHash = await sendPrepared(adminWallet, previewRes.data.call as { to: Address; data: Hex });
      await settle();

      const resumeRes = await callProxy(adminSession, "POST", "/api/pirate-names/operator/tlds/pirate/write-resume", {
        planId: previewRes.data.planId,
        transactionHash: txHash,
      });
      assert.equal(resumeRes.status, 200, JSON.stringify(resumeRes.data));
      assert.equal(resumeRes.data.status, "complete");
      assert.equal(resumeRes.data.paymentTokenDecimals, 18);

      // Completed pricing plan resumed after local claimsEnabled drift still emits persisted paymentTokenDecimals === 18.
      await claimServer.setClaimsEnabled(tld, false);
      try {
        const afterDriftRes = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/pirate/write-resume",
          {
            planId: previewRes.data.planId,
            transactionHash: txHash,
          },
        );
        assert.equal(afterDriftRes.status, 200, JSON.stringify(afterDriftRes.data));
        assert.equal(afterDriftRes.data.status, "complete");
        assert.equal(afterDriftRes.data.paymentTokenDecimals, 18);
        assert.ok(Array.isArray(afterDriftRes.data.effects));
      } finally {
        await claimServer.setClaimsEnabled(tld, true);
      }

      // Completed pricing plan resumed during RPC source failure still emits persisted paymentTokenDecimals === 18.
      failSourceForC2Test = true;
      try {
        const afterOutageRes = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/pirate/write-resume",
          {
            planId: previewRes.data.planId,
            transactionHash: txHash,
          },
        );
        assert.equal(afterOutageRes.status, 503, JSON.stringify(afterOutageRes.data));
        assert.equal(afterOutageRes.data.status, "waiting");
        assert.equal(afterOutageRes.data.planId, previewRes.data.planId);
        assert.equal(afterOutageRes.data.call, undefined);
        assert.deepEqual(afterOutageRes.data.confirmed, resumeRes.data.confirmed);
        assert.equal(afterOutageRes.data.paymentTokenDecimals, 18);
        assert.ok(Array.isArray(afterOutageRes.data.effects));
      } finally {
        failSourceForC2Test = false;
      }

      // Blocked-gift renewal error includes verified paymentTokenDecimals === 18 alongside blockedPrice.
      await syncOperatorPolicyIndex(
        {
          claimsDbPath,
          policyDbPath,
          communityId: COMMUNITY_ID,
          sourceOptions: await makeSourceOptions(),
          entranceLabel: () => "club",
        },
        tld,
      );
      const policyAfter = await callProxy(adminSession, "GET", "/api/pirate-names/operator/tlds/pirate/policy");
      assert.equal(policyAfter.status, 200);
      const blockedGiftRes = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/operator/tlds/pirate/write-preview",
        {
          review: {
            operator: policyAfter.data.operator,
            enrollmentEpoch: policyAfter.data.enrollmentEpoch,
            safeBlockNumber: policyAfter.data.safeBlockNumber,
            safeBlockHash: policyAfter.data.safeBlockHash,
          },
          changes: {
            gift: {
              label: "vault",
              recipient: member1Acct.address,
            },
          },
        },
      );
      assert.equal(blockedGiftRes.status, 409, JSON.stringify(blockedGiftRes.data));
      assert.equal(blockedGiftRes.data.error, "blocked_name");
      assert.equal(blockedGiftRes.data.paymentTokenDecimals, 18);
      assert.ok(blockedGiftRes.data.blockedPrice, "blocked-gift response must include blockedPrice");

      // Legacy upgrade-compat: strip paymentTokenDecimals from a saved SQLite plan baseline and verify:
      // (1) remaining step resumes cleanly without 409,
      // (2) completed legacy row with unchanged state returns drift: false with live decimals,
      // (3) completed legacy row during RPC outage withholds both paymentTokenDecimals and effects.
      const legacyPreviewRes = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/operator/tlds/pirate/write-preview",
        {
          review: {
            operator: policyAfter.data.operator,
            enrollmentEpoch: policyAfter.data.enrollmentEpoch,
            safeBlockNumber: policyAfter.data.safeBlockNumber,
            safeBlockHash: policyAfter.data.safeBlockHash,
          },
          changes: {
            premiums: [
              {
                label: "compass",
                price: {
                  primary: (30n * USDM_UNIT).toString(),
                  renewal: (1n * USDM_UNIT).toString(),
                },
              },
            ],
          },
        },
      );
      assert.equal(legacyPreviewRes.status, 200, JSON.stringify(legacyPreviewRes.data));
      const legacyPlanId = String(legacyPreviewRes.data.planId);
      const plansDb = new DatabaseSync(plansDbPath);
      try {
        const row = plansDb.prepare("SELECT immutable FROM operator_write_plan WHERE id = ?").get(legacyPlanId) as {
          immutable: string;
        };
        const parsedPlan = JSON.parse(row.immutable) as { baseline: Record<string, unknown> };
        delete parsedPlan.baseline.paymentTokenDecimals;
        plansDb
          .prepare("UPDATE operator_write_plan SET immutable = ? WHERE id = ?")
          .run(JSON.stringify(parsedPlan), legacyPlanId);
      } finally {
        plansDb.close();
      }

      // (1) Remaining step resumes cleanly without 409.
      const legacyRemainingRes = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/operator/tlds/pirate/write-resume",
        { planId: legacyPlanId },
      );
      assert.equal(legacyRemainingRes.status, 200, JSON.stringify(legacyRemainingRes.data));
      assert.equal(legacyRemainingRes.data.status, "ready");
      assert.equal(legacyRemainingRes.data.drift, false);
      assert.equal(legacyRemainingRes.data.paymentTokenDecimals, 18);

      const legacyTx = await sendPrepared(adminWallet, legacyRemainingRes.data.call as { to: Address; data: Hex });
      await settle();
      await syncOperatorPolicyIndex(
        {
          claimsDbPath,
          policyDbPath,
          communityId: COMMUNITY_ID,
          sourceOptions: await makeSourceOptions(),
          entranceLabel: () => "club",
        },
        tld,
      );

      // (2) Completed legacy row with unchanged state returns drift: false with live decimals.
      const legacyCompleteRes = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/operator/tlds/pirate/write-resume",
        { planId: legacyPlanId, transactionHash: legacyTx },
      );
      assert.equal(legacyCompleteRes.status, 200, JSON.stringify(legacyCompleteRes.data));
      assert.equal(legacyCompleteRes.data.status, "complete");
      assert.equal(legacyCompleteRes.data.drift, false);
      assert.equal(legacyCompleteRes.data.paymentTokenDecimals, 18);

      // (3) Completed legacy row during RPC outage withholds both paymentTokenDecimals and effects.
      failSourceForC2Test = true;
      try {
        const legacyOutageRes = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/pirate/write-resume",
          { planId: legacyPlanId, transactionHash: legacyTx },
        );
        assert.equal(legacyOutageRes.status, 503, JSON.stringify(legacyOutageRes.data));
        assert.equal(legacyOutageRes.data.status, "waiting");
        assert.equal(legacyOutageRes.data.planId, legacyPlanId);
        assert.equal(legacyOutageRes.data.call, undefined);
        assert.deepEqual(legacyOutageRes.data.confirmed, legacyCompleteRes.data.confirmed);
        assert.equal(legacyOutageRes.data.paymentTokenDecimals, undefined);
        assert.equal(legacyOutageRes.data.effects, undefined);
      } finally {
        failSourceForC2Test = false;
      }
    });

    // Subtest 5: Small C3 (memberPaymentApi) 18-dec paid Buy with FULL SERVER RESTART mid-payment.
    await t.test("5. Small C3 18-dec paid Buy ($25 = 25e18) survives full claim-server restart without double debit", async () => {
      // Insufficient balance quote returns 409 insufficient_funds with paymentTokenDecimals === 18.
      const poorQuoteRes = await callProxy(unfundedSession, "POST", "/api/pirate-names/member/payments/quote", {
        action: "buy",
        tld,
        label: "harbor",
        years: 1,
        signerWallet: unfundedAcct.address,
      });
      assert.equal(poorQuoteRes.status, 409, JSON.stringify(poorQuoteRes.data));
      assert.equal(poorQuoteRes.data.error, "insufficient_funds");
      assert.equal(poorQuoteRes.data.paymentTokenDecimals, 18);
      assert.equal(poorQuoteRes.data.required, (25n * USDM_UNIT).toString());

      const balBefore = (await pub.readContract({
        address: usdmAddress,
        abi: mockUsdm18.abi,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;

      const quoteRes = await callProxy(member1Session, "POST", "/api/pirate-names/member/payments/quote", {
        action: "buy",
        tld,
        label: "harbor",
        years: 1,
        signerWallet: member1Acct.address,
      });
      assert.equal(quoteRes.status, 200, JSON.stringify(quoteRes.data));
      assert.equal(quoteRes.data.status, "ready");
      assert.equal(quoteRes.data.paymentTokenDecimals, 18);
      assert.equal(quoteRes.data.totalCost, (25n * USDM_UNIT).toString());
      const approveCall = quoteRes.data.call as { kind: string; to: Address; data: Hex };
      assert.equal(approveCall.kind, "approve");

      const approveTx = await sendPrepared(member1Wallet, approveCall);
      await settle();

      const step2Res = await callProxy(member1Session, "POST", "/api/pirate-names/member/payments/resume", {
        quoteId: quoteRes.data.quoteId,
        transactionHash: approveTx,
      });
      assert.equal(step2Res.status, 200, JSON.stringify(step2Res.data));
      assert.equal(step2Res.data.status, "ready");
      assert.equal(step2Res.data.paymentTokenDecimals, 18);
      const registerCall = step2Res.data.call as { kind: string; to: Address; data: Hex };
      assert.equal(registerCall.kind, "register");

      const registerTx = await sendPrepared(member1Wallet, registerCall);
      await settle();

      // FULL SERVER RESTART mid-payment!
      await claimServer.close();
      claimServer = await startPirateNameClaimServer(buildServerOptions());

      const settledRes = await callProxy(member1Session, "POST", "/api/pirate-names/member/payments/resume", {
        quoteId: quoteRes.data.quoteId,
        transactionHash: registerTx,
      });
      assert.equal(settledRes.status, 200, JSON.stringify(settledRes.data));
      assert.equal(settledRes.data.status, "settled");
      assert.equal(settledRes.data.paymentTokenDecimals, 18);

      // Idempotent second resume returns settled with zero double debit.
      const replayRes = await callProxy(member1Session, "POST", "/api/pirate-names/member/payments/resume", {
        quoteId: quoteRes.data.quoteId,
        transactionHash: registerTx,
      });
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.data.status, "settled");
      assert.equal(replayRes.data.paymentTokenDecimals, 18);

      const balAfter = (await pub.readContract({
        address: usdmAddress,
        abi: mockUsdm18.abi,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;
      assert.equal(balBefore - balAfter, 25n * USDM_UNIT, "must debit exactly 25e18 once");

      const remindersRes = await callProxy(member1Session, "GET", "/api/pirate-names/member/reminders");
      assert.equal(remindersRes.status, 200, JSON.stringify(remindersRes.data));
      assert.equal(remindersRes.data.paymentTokenDecimals, 18);
    });

    // Subtest 6: Falling Auction (fallingAuctionApi) create + list + buy + resume on 18-dec $USDm.
    await t.test("6. Falling Auction create, list, buy, and resume on 18-dec $USDm through proxy", async () => {
      const block = await pub.getBlock();
      const createRes = await callProxy(adminSession, "POST", "/api/pirate-names/operator/tlds/pirate/auctions/create", {
        enrollmentEpoch: 1,
        label: "galleon",
        years: 1,
        startPrice: (50n * USDM_UNIT).toString(),
        floorPrice: (10n * USDM_UNIT).toString(),
        startTime: block.timestamp.toString(),
        endTime: (block.timestamp + 3600n).toString(),
        maxRenewalPrice: (2n * USDM_UNIT).toString(),
        maxRoyaltyBps: ROYALTY_BPS,
      });
      assert.equal(createRes.status, 200, JSON.stringify(createRes.data));
      assert.equal(createRes.data.status, "ready");
      assert.equal(createRes.data.paymentTokenDecimals, 18);

      const createTx = await sendPrepared(adminWallet, createRes.data.call as { to: Address; data: Hex });
      await settle();

      // Same account calling member /auctions/resume on an operator create intent MUST be refused with 403!
      const memberResumeAttempt = await callProxy(adminSession, "POST", "/api/pirate-names/auctions/resume", {
        intentId: createRes.data.intentId,
        transactionHash: createTx,
      });
      assert.equal(memberResumeAttempt.status, 403, JSON.stringify(memberResumeAttempt.data));

      // Admin passing a `pirate` intentId on a wrong TLD path (`/tlds/other/auctions/resume`) MUST be refused with 403!
      const wrongTldAdminResume = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/operator/tlds/other/auctions/resume",
        {
          intentId: createRes.data.intentId,
          transactionHash: createTx,
        },
      );
      assert.equal(wrongTldAdminResume.status, 403, JSON.stringify(wrongTldAdminResume.data));

      // Delegate tests (valid delegate -> 200, wrong TLD -> 403, revoked delegate -> 403 via proxy + direct server)!
      const nowOpSec = Math.floor(Date.now() / 1000);
      const mintedFallingDelegateToken = await signEd25519OperatorAuthToken(
        signingKeyPem,
        {
          iss: "community-p2b",
          aud: "pirate-claim-service:p2b:operator",
          communityId: COMMUNITY_ID,
          actorId: adminSession.accountId,
          sessionHash: adminSession.sessionHash,
          bindingId: adminSession.bindingId,
          role: "tld_delegate",
          delegatedTlds: ["pirate"],
          method: "POST",
          path: "/api/pirate-names/operator/tlds/pirate/auctions/resume",
          csrfVerified: true,
          iat: nowOpSec,
          exp: nowOpSec + 60,
        },
        "k1",
      );
      currentController = otherControllerAcct.address;
      delegatedTldsByWallet = new Map([[adminAcct.address.toLowerCase(), ["pirate"]]]);
      let lotHash: Hex;
      try {
        // Wrong TLD for delegate -> 403
        const wrongTldDelegateResume = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/other/auctions/resume",
          {
            intentId: createRes.data.intentId,
            transactionHash: createTx,
          },
        );
        assert.equal(wrongTldDelegateResume.status, 403, JSON.stringify(wrongTldDelegateResume.data));

        // Valid delegate for `pirate` -> 200 settled!
        const createResume = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/pirate/auctions/resume",
          {
            intentId: createRes.data.intentId,
            transactionHash: createTx,
          },
        );
        assert.equal(createResume.status, 200, JSON.stringify(createResume.data));
        assert.equal(createResume.data.status, "settled");
        assert.equal(createResume.data.paymentTokenDecimals, 18);
        lotHash = (createResume.data.executedTerms as { lotHash: Hex }).lotHash;

        // Revoked delegate -> 403 via proxy AND directly on claim server with already-minted delegate token!
        delegatedTldsByWallet = new Map();
        const revokedProxyResume = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/pirate/auctions/resume",
          {
            intentId: createRes.data.intentId,
            transactionHash: createTx,
          },
        );
        assert.equal(revokedProxyResume.status, 403, JSON.stringify(revokedProxyResume.data));

        const revokedDirectResume = await fetch(
          `${claimServer.url}/api/pirate-names/operator/tlds/pirate/auctions/resume`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${mintedFallingDelegateToken}`,
              origin: communityOrigin,
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: JSON.stringify({ intentId: createRes.data.intentId, transactionHash: createTx }),
          },
        );
        assert.equal(revokedDirectResume.status, 403);
      } finally {
        currentController = adminAcct.address;
        delegatedTldsByWallet = new Map();
      }

      const listRes = await callProxy(member1Session, "GET", "/api/pirate-names/auctions?tld=pirate");
      assert.equal(listRes.status, 200, JSON.stringify(listRes.data));
      assert.equal(listRes.data.paymentTokenDecimals, 18);
      assert.equal((listRes.data.lots as unknown[]).length, 1);

      const buyDeadline = (await pub.getBlock()).timestamp + 600n;
      const buyStart = await callProxy(member1Session, "POST", "/api/pirate-names/member/auctions/1/buy", {
        enrollmentEpoch: 1,
        expectedLotHash: lotHash,
        maxPrice: (50n * USDM_UNIT).toString(),
        maxRenewalPrice: (2n * USDM_UNIT).toString(),
        maxRoyaltyBps: ROYALTY_BPS,
        deadline: buyDeadline.toString(),
      });
      assert.equal(buyStart.status, 200, JSON.stringify(buyStart.data));
      assert.equal(buyStart.data.status, "ready");
      assert.equal(buyStart.data.step, "approveAllowance");
      assert.equal(buyStart.data.paymentTokenDecimals, 18);

      const approveTx = await sendPrepared(member1Wallet, buyStart.data.call as { to: Address; data: Hex });
      await settle();

      const buyNext = await callProxy(member1Session, "POST", "/api/pirate-names/auctions/resume", {
        intentId: buyStart.data.intentId,
        transactionHash: approveTx,
      });
      assert.equal(buyNext.status, 200, JSON.stringify(buyNext.data));
      assert.equal(buyNext.data.status, "ready");
      assert.equal(buyNext.data.step, "buy");
      assert.equal(buyNext.data.paymentTokenDecimals, 18);

      const buyTx = await sendPrepared(member1Wallet, buyNext.data.call as { to: Address; data: Hex });
      await settle();

      const buySettled = await callProxy(member1Session, "POST", "/api/pirate-names/auctions/resume", {
        intentId: buyStart.data.intentId,
        transactionHash: buyTx,
      });
      assert.equal(buySettled.status, 200, JSON.stringify(buySettled.data));
      assert.equal(buySettled.data.status, "settled");
      assert.equal(buySettled.data.paymentTokenDecimals, 18);
    });

    // Subtest 7: Highest-Bid Auction create + bid1 + outbid2 (RefundPaid on 18-dec $USDm) + settle + resume.
    await t.test("7. Highest-Bid Auction create, bid, outbid RefundPaid, and settle on 18-dec $USDm through proxy", async () => {
      const block = await pub.getBlock();
      const endTime = block.timestamp + 3600n;
      const createRes = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/create",
        {
          enrollmentEpoch: 1,
          label: "kraken",
          years: 1,
          startPrice: (100n * USDM_UNIT).toString(),
          startTime: block.timestamp.toString(),
          endTime: endTime.toString(),
          maxRenewalPrice: (2n * USDM_UNIT).toString(),
          maxRoyaltyBps: ROYALTY_BPS,
        },
      );
      assert.equal(createRes.status, 200, JSON.stringify(createRes.data));
      assert.equal(createRes.data.status, "ready");
      assert.equal(createRes.data.paymentTokenDecimals, 18);

      const createTx = await sendPrepared(adminWallet, createRes.data.call as { to: Address; data: Hex });
      await settle();

      // Same account calling member /highest-bid-auctions/resume on an operator create intent MUST get 403!
      const memberHbResumeAttempt = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/highest-bid-auctions/resume",
        {
          intentId: createRes.data.intentId,
          transactionHash: createTx,
        },
      );
      assert.equal(memberHbResumeAttempt.status, 403, JSON.stringify(memberHbResumeAttempt.data));

      // Admin passing a `pirate` intentId on a wrong TLD path (`/tlds/other/highest-bid-auctions/resume`) -> 403!
      const wrongTldAdminHbResume = await callProxy(
        adminSession,
        "POST",
        "/api/pirate-names/operator/tlds/other/highest-bid-auctions/resume",
        {
          intentId: createRes.data.intentId,
          transactionHash: createTx,
        },
      );
      assert.equal(wrongTldAdminHbResume.status, 403, JSON.stringify(wrongTldAdminHbResume.data));

      // Delegate tests (valid delegate -> 200, wrong TLD -> 403, revoked delegate -> 403 via proxy + direct server)!
      const nowHbOpSec = Math.floor(Date.now() / 1000);
      const mintedHbDelegateToken = await signEd25519OperatorAuthToken(
        signingKeyPem,
        {
          iss: "community-p2b",
          aud: "pirate-claim-service:p2b:operator",
          communityId: COMMUNITY_ID,
          actorId: adminSession.accountId,
          sessionHash: adminSession.sessionHash,
          bindingId: adminSession.bindingId,
          role: "tld_delegate",
          delegatedTlds: ["pirate"],
          method: "POST",
          path: "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/resume",
          csrfVerified: true,
          iat: nowHbOpSec,
          exp: nowHbOpSec + 60,
        },
        "k1",
      );
      currentController = otherControllerAcct.address;
      delegatedTldsByWallet = new Map([[adminAcct.address.toLowerCase(), ["pirate"]]]);
      let lotHash: Hex;
      try {
        // Wrong TLD for delegate -> 403
        const wrongTldDelegateHbResume = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/other/highest-bid-auctions/resume",
          {
            intentId: createRes.data.intentId,
            transactionHash: createTx,
          },
        );
        assert.equal(wrongTldDelegateHbResume.status, 403, JSON.stringify(wrongTldDelegateHbResume.data));

        // Valid delegate for `pirate` -> 200 settled!
        const createResume = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/resume",
          {
            intentId: createRes.data.intentId,
            transactionHash: createTx,
          },
        );
        assert.equal(createResume.status, 200, JSON.stringify(createResume.data));
        assert.equal(createResume.data.status, "settled");
        assert.equal(createResume.data.paymentTokenDecimals, 18);
        lotHash = (createResume.data.executedTerms as { lotHash: Hex }).lotHash;

        // Revoked delegate -> 403 via proxy AND directly on claim server with already-minted delegate token!
        delegatedTldsByWallet = new Map();
        const revokedHbProxyResume = await callProxy(
          adminSession,
          "POST",
          "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/resume",
          {
            intentId: createRes.data.intentId,
            transactionHash: createTx,
          },
        );
        assert.equal(revokedHbProxyResume.status, 403, JSON.stringify(revokedHbProxyResume.data));

        const revokedHbDirectResume = await fetch(
          `${claimServer.url}/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/resume`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${mintedHbDelegateToken}`,
              origin: communityOrigin,
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: JSON.stringify({ intentId: createRes.data.intentId, transactionHash: createTx }),
          },
        );
        assert.equal(revokedHbDirectResume.status, 403);
      } finally {
        currentController = adminAcct.address;
        delegatedTldsByWallet = new Map();
      }

      const listRes = await callProxy(member1Session, "GET", "/api/pirate-names/highest-bid-auctions?tld=pirate");
      assert.equal(listRes.status, 200, JSON.stringify(listRes.data));
      assert.equal(listRes.data.paymentTokenDecimals, 18);
      assert.equal(listRes.data.minBidIncrement, (5n * USDM_UNIT).toString());

      // Member 1 bids 100e18.
      const bid1Start = await callProxy(member1Session, "POST", "/api/pirate-names/member/highest-bid-auctions/1/bid", {
        enrollmentEpoch: 1,
        expectedLotHash: lotHash,
        amount: (100n * USDM_UNIT).toString(),
        maxRenewalPrice: (2n * USDM_UNIT).toString(),
        maxRoyaltyBps: ROYALTY_BPS,
        deadline: ((await pub.getBlock()).timestamp + 600n).toString(),
      });
      assert.equal(bid1Start.status, 200, JSON.stringify(bid1Start.data));
      assert.equal(bid1Start.data.step, "approveAllowance");
      assert.equal(bid1Start.data.paymentTokenDecimals, 18);
      const bid1ApproveTx = await sendPrepared(member1Wallet, bid1Start.data.call as { to: Address; data: Hex });
      await settle();

      const bid1Next = await callProxy(member1Session, "POST", "/api/pirate-names/highest-bid-auctions/resume", {
        intentId: bid1Start.data.intentId,
        transactionHash: bid1ApproveTx,
      });
      assert.equal(bid1Next.status, 200, JSON.stringify(bid1Next.data));
      assert.equal(bid1Next.data.step, "bid");
      assert.equal(bid1Next.data.paymentTokenDecimals, 18);
      const bid1Tx = await sendPrepared(member1Wallet, bid1Next.data.call as { to: Address; data: Hex });
      await settle();

      const bid1Settled = await callProxy(member1Session, "POST", "/api/pirate-names/highest-bid-auctions/resume", {
        intentId: bid1Start.data.intentId,
        transactionHash: bid1Tx,
      });
      assert.equal(bid1Settled.status, 200, JSON.stringify(bid1Settled.data));
      assert.equal(bid1Settled.data.status, "settled");
      assert.equal(bid1Settled.data.paymentTokenDecimals, 18);

      // Member 2 outbids at 105e18 -> triggers RefundPaid of 100e18 back to Member 1.
      const m1BalBeforeOutbid = (await pub.readContract({
        address: usdmAddress,
        abi: mockUsdm18.abi,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;

      const bid2Start = await callProxy(member2Session, "POST", "/api/pirate-names/member/highest-bid-auctions/1/bid", {
        enrollmentEpoch: 1,
        expectedLotHash: lotHash,
        amount: (105n * USDM_UNIT).toString(),
        maxRenewalPrice: (2n * USDM_UNIT).toString(),
        maxRoyaltyBps: ROYALTY_BPS,
        deadline: ((await pub.getBlock()).timestamp + 600n).toString(),
      });
      assert.equal(bid2Start.status, 200, JSON.stringify(bid2Start.data));
      assert.equal(bid2Start.data.step, "approveAllowance");
      assert.equal(bid2Start.data.paymentTokenDecimals, 18);
      const bid2ApproveTx = await sendPrepared(member2Wallet, bid2Start.data.call as { to: Address; data: Hex });
      await settle();

      const bid2Next = await callProxy(member2Session, "POST", "/api/pirate-names/highest-bid-auctions/resume", {
        intentId: bid2Start.data.intentId,
        transactionHash: bid2ApproveTx,
      });
      assert.equal(bid2Next.status, 200, JSON.stringify(bid2Next.data));
      assert.equal(bid2Next.data.step, "bid");
      assert.equal(bid2Next.data.paymentTokenDecimals, 18);
      const bid2Tx = await sendPrepared(member2Wallet, bid2Next.data.call as { to: Address; data: Hex });
      await settle();

      const bid2Settled = await callProxy(member2Session, "POST", "/api/pirate-names/highest-bid-auctions/resume", {
        intentId: bid2Start.data.intentId,
        transactionHash: bid2Tx,
      });
      assert.equal(bid2Settled.status, 200, JSON.stringify(bid2Settled.data));
      assert.equal(bid2Settled.data.status, "settled");
      assert.equal(bid2Settled.data.paymentTokenDecimals, 18);
      const bid2Terms = bid2Settled.data.executedTerms as { refundMode: string; refundedAmount: string };
      assert.equal(bid2Terms.refundMode, "paid");
      assert.equal(bid2Terms.refundedAmount, (100n * USDM_UNIT).toString());

      const m1BalAfterOutbid = (await pub.readContract({
        address: usdmAddress,
        abi: mockUsdm18.abi,
        functionName: "balanceOf",
        args: [member1Acct.address],
      })) as bigint;
      assert.equal(m1BalAfterOutbid - m1BalBeforeOutbid, 100n * USDM_UNIT, "Member 1 must receive 100e18 RefundPaid");

      // Advance past endTime and settle cleanly.
      await testClient.setNextBlockTimestamp({ timestamp: endTime + 10n });
      await settle();

      const settleStart = await callProxy(
        member2Session,
        "POST",
        "/api/pirate-names/member/highest-bid-auctions/1/settle",
        {
          enrollmentEpoch: 1,
          expectedLotHash: lotHash,
        },
      );
      assert.equal(settleStart.status, 200, JSON.stringify(settleStart.data));
      assert.equal(settleStart.data.status, "ready");
      assert.equal(settleStart.data.paymentTokenDecimals, 18);
      const settleTx = await sendPrepared(member2Wallet, settleStart.data.call as { to: Address; data: Hex });
      await settle();

      const settleResume = await callProxy(member2Session, "POST", "/api/pirate-names/highest-bid-auctions/resume", {
        intentId: settleStart.data.intentId,
        transactionHash: settleTx,
      });
      assert.equal(settleResume.status, 200, JSON.stringify(settleResume.data));
      assert.equal(settleResume.data.status, "settled");
      assert.equal(settleResume.data.paymentTokenDecimals, 18);
    });

    // Subtest 8: Chain 4326 pre-launch refusal across all 7 mounted operator/payment/auction handlers.
    await t.test("8. chain 4326 pre-launch refusal holds across all 7 mounted handlers", async () => {
      overrideChainIdFor4326Test = true;
      try {
        const checks: Array<{
          label: string;
          session: { cookie: string; csrfToken: string };
          method: "GET" | "POST";
          path: string;
          body?: Record<string, unknown>;
        }> = [
          { label: "claims-enabled", session: adminSession, method: "GET", path: "/api/pirate-names/operator/tlds/pirate/claims-enabled" },
          { label: "C1a", session: adminSession, method: "GET", path: "/api/pirate-names/operator/tlds" },
          { label: "C1b policy", session: adminSession, method: "GET", path: "/api/pirate-names/operator/tlds/pirate/policy" },
          { label: "C1b gift-recipient wallet", session: adminSession, method: "POST", path: "/api/pirate-names/operator/gift-recipient", body: { query: member1Acct.address } },
          { label: "C2", session: adminSession, method: "POST", path: "/api/pirate-names/operator/tlds/pirate/write-preview", body: {} },
          { label: "Small C3 reminders", session: member1Session, method: "GET", path: "/api/pirate-names/member/reminders" },
          { label: "Falling Auction list", session: member1Session, method: "GET", path: "/api/pirate-names/auctions" },
          { label: "Falling Auction create", session: adminSession, method: "POST", path: "/api/pirate-names/operator/tlds/pirate/auctions/create", body: {} },
          { label: "Highest-Bid Auction list", session: member1Session, method: "GET", path: "/api/pirate-names/highest-bid-auctions" },
          { label: "Highest-Bid Auction create", session: adminSession, method: "POST", path: "/api/pirate-names/operator/tlds/pirate/highest-bid-auctions/create", body: {} },
        ];
        for (const c of checks) {
          const res = await callProxy(c.session, c.method, c.path, c.body);
          assert.ok(
            res.status === 403 || res.status === 503,
            `${c.label} must refuse chain 4326 (got ${res.status}: ${JSON.stringify(res.data)})`,
          );
          if (c.label === "C1b gift-recipient wallet") {
            assert.equal(res.status, 503);
            assert.equal(res.data.error, "invalid_config");
          }
        }
      } finally {
        overrideChainIdFor4326Test = false;
      }
    });

    // Subtest 9: Startup refusal on `:memory:` paths for all 4 built-in P2b stores.
    await t.test("9. startup refuses :memory: paths for all 4 built-in P2b stores", async () => {
      const baseOpts = buildServerOptions();
      const baseCfg = baseOpts.config;

      assert.throws(
        () => parseClaimServerConfig({ ...baseCfg, operatorWrite: { policyDbPath, plansDbPath: ":memory:" } }),
        /invalid_config/,
      );
      assert.throws(
        () => parseClaimServerConfig({ ...baseCfg, memberPayment: { dbPath: ":memory:" } }),
        /invalid_config/,
      );
      assert.throws(
        () =>
          parseClaimServerConfig({
            ...baseCfg,
            fallingAuction: { auctionAddress: fallingAuctionAddress, dbPath: ":memory:" },
          }),
        /invalid_config/,
      );
      assert.throws(
        () =>
          parseClaimServerConfig({
            ...baseCfg,
            highestBidAuction: { auctionAddress: highestBidAuctionAddress, dbPath: ":memory:" },
          }),
        /invalid_config/,
      );

      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            ...baseOpts,
            operatorWrite: { ...baseOpts.operatorWrite!, plansDbPath: ":memory:" },
          }),
        /invalid_config/,
      );
      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            ...baseOpts,
            memberPayment: { ...baseOpts.memberPayment!, dbPath: ":memory:" },
          }),
        /invalid_config/,
      );
      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            ...baseOpts,
            fallingAuction: { ...baseOpts.fallingAuction!, dbPath: ":memory:" },
          }),
        /invalid_config/,
      );
      await assert.rejects(
        () =>
          startPirateNameClaimServer({
            ...baseOpts,
            highestBidAuction: { ...baseOpts.highestBidAuction!, dbPath: ":memory:" },
          }),
        /invalid_config/,
      );
    });
  },
);
