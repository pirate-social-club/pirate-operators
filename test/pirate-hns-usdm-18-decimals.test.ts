// End-to-end local Anvil V5 verification on an 18-decimal $USDm payment token:
// Direct Buy (Small C3, #883), 5-Argument Renew (Small C3, #883), and
// Falling-Price Auction (#7 + #886) with exact wei-level accounting and V5 splits.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  sharedFallingAuctionV5Abi,
  sharedFallingAuctionV5InitCode,
} from "../packages/community-names/falling-auction-evidence.ts";
import { sqliteFallingAuctionStore } from "../packages/community-names/falling-auction-store.ts";
import {
  ERC20_PAYMENT_ABI,
  MEMBER_PAYMENT_V5_ABI,
  decodeSimulationFailure,
} from "../packages/community-names/member-payment-evidence.ts";
import { sqliteMemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import { NOT_FOR_SALE, buildSafeLengthTiers } from "../packages/community-names/tld-admission.ts";
import {
  attestationTypedDataV5,
  type NamespaceAttestationV5,
  type ScopeAuthorizationV4,
} from "../packages/community-names/v4-claims.ts";
import {
  AttestationActionV5,
  launchDefaultAnnualRenewalPrice,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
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
import {
  fallingAuctionApi,
  type FallingAuctionApiOptions,
  type FallingAuctionAuth,
} from "../services/pirate-falling-auction-api.ts";
import { memberPaymentApi } from "../services/pirate-member-payment-api.ts";

const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const COMMUNITY_ID: Hex = `0x${"cd".repeat(32)}`;
const ORIGIN = "https://usdm18.example";
const USDM_UNIT = 10n ** 18n;
const PIRATE_FEE_BPS = 500;
const ROYALTY_BPS = 500;
const BPS_DENOMINATOR = 10_000n;
const YEAR_SEC = 365n * 86_400n;

function assertCanonicalDecimalString(value: unknown, expected: bigint, label: string): void {
  assert.equal(typeof value, "string", `${label} must be a JSON string`);
  assert.match(value as string, /^(0|[1-9][0-9]*)$/, `${label} must be canonical integer decimal string`);
  assert.equal(value, expected.toString(), `${label} mismatch`);
}

function resolveAnvilBin(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN;
  if (process.env.HOME) {
    const foundryAnvil = join(process.env.HOME, ".foundry", "bin", "anvil");
    if (existsSync(foundryAnvil)) return foundryAnvil;
  }
  return "anvil";
}

async function startEphemeralAnvil(): Promise<{ child: ChildProcess; port: number; rpcUrl: string }> {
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
        rejectPort(new Error("timed out waiting for ephemeral anvil listening port"));
      }
    }, 20_000);
    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPort(new Error(`ephemeral anvil exited prematurely with code ${String(code)}`));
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
    if (child.exitCode !== null) {
      throw new Error(`ephemeral anvil exited with code ${child.exitCode}`);
    }
    try {
      if ((await client.getChainId()) === 31337) return { child, port, rpcUrl };
    } catch {}
    await sleep(50);
  }
  child.kill("SIGTERM");
  throw new Error("timed out waiting for ephemeral anvil RPC");
}

async function stopAnvilAndVerifyExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  child.kill("SIGTERM");
  const outcome = await Promise.race([
    exited.then(() => "exited" as const),
    sleep(5_000).then(() => "timeout" as const),
  ]);
  if (outcome === "timeout" && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
  assert.ok(child.exitCode !== null || child.signalCode !== null, "ephemeral anvil must exit cleanly");
}

test("18-decimal $USDm end-to-end on local Anvil V5: direct buy, 5-arg renew, and falling-price auction", { timeout: 180_000 }, async () => {
  clearVerifiedV4DeploymentCache();
  const { child: anvil, rpcUrl } = await startEphemeralAnvil();
  const dir = mkdtempSync(join(tmpdir(), "pirate-usdm-18-e2e-"));

  try {
    const claimsDbPath = join(dir, "claims.sqlite");
    const paymentDbPath = join(dir, "member-payments.sqlite");
    const auctionDbPath = join(dir, "falling-auctions.sqlite");

    const publicClient = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }), cacheTime: 0 });
    const chain = defineChain({
      id: 31337,
      name: "pirate-v5-usdm18-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
    const testClient = createTestClient({ chain, mode: "anvil", transport: http(rpcUrl) });
    const accounts = Array.from({ length: 14 }, (_, addressIndex) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex }));
    const [
      admin,
      _refresher,
      treasury,
      grantSigner,
      submitter,
      memberA,
      memberB,
      _operatorB,
      payeeAccount,
      _holderC,
      checker1,
    ] = accounts;

    const adminAddr = getAddress(admin!.address);
    const treasuryAddr = getAddress(treasury!.address);
    const payeeAddr = getAddress(payeeAccount!.address);
    const memberAAddr = getAddress(memberA!.address);
    const memberBAddr = getAddress(memberB!.address);
    assert.notEqual(treasuryAddr, payeeAddr, "treasury and operator payee must be distinct addresses");

    const walletFor = (acct: typeof admin) => createWalletClient({ chain, account: acct!, transport: http(rpcUrl) });
    const adminWallet = walletFor(admin);
    const memberAWallet = walletFor(memberA);
    const memberBWallet = walletFor(memberB);
    const settle = () => testClient.mine({ blocks: 2 });
    const currentNow = async () => (await publicClient.getBlock()).timestamp;

    const deployContract = async (abi: Abi, bytecode: Hex, args: readonly unknown[]) => {
      const hash = await adminWallet.deployContract({ abi, bytecode, args });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      assert.ok(receipt.contractAddress);
      return receipt;
    };

    // 1. Deploy 18-decimal $USDm mock ERC-20 and verify decimals() === 18 and symbol() === "USDm" on-chain.
    const mockUsdm18 = JSON.parse(
      readFileSync(new URL("../fixtures/hns-v4-mock-usdm-18.json", import.meta.url), "utf8"),
    ) as { abi: Abi; bytecode: Hex };
    const usdmReceipt = await deployContract(mockUsdm18.abi, mockUsdm18.bytecode, []);
    const usdm18 = getAddress(usdmReceipt.contractAddress!);

    const onChainDecimals = await publicClient.readContract({
      address: usdm18,
      abi: mockUsdm18.abi,
      functionName: "decimals",
    });
    const onChainSymbol = await publicClient.readContract({
      address: usdm18,
      abi: mockUsdm18.abi,
      functionName: "symbol",
    });
    assert.equal(Number(onChainDecimals), 18, "mock USDm must have 18 decimals on-chain");
    assert.equal(onChainSymbol, "USDm", "mock USDm must report symbol USDm");

    // 2. Deploy real pinned SharedNameRegistryV5 with constructor (admin, usdm18, treasury, [checker1], 1).
    const checkers = [getAddress(checker1!.address)];
    const registryReceipt = await deployContract(sharedRegistryV4Abi, sharedRegistryV4InitCode, [
      adminAddr,
      usdm18,
      treasuryAddr,
      checkers,
      1,
    ]);
    const registry = getAddress(registryReceipt.contractAddress!);
    await settle();

    const liveCode = await publicClient.getCode({ address: registry });
    assert.ok(liveCode && liveCode !== "0x");
    assert.equal((liveCode.length - 2) / 2, sharedRegistryV4Sizes.runtimeBytes);

    const source: SharedRegistrySourceV4 = {
      schema: "pirate.shared-registry-source/5",
      protocolVersion: 5,
      sourceCommit: v4RegistryArtifact.provenance.commit,
      sourceSha256: sharedRegistryV4Build.sourceSha256,
      abiSha256: sharedRegistryV4Build.abiSha256,
      chainId: 31337,
      registry,
      runtimeCodeHash: keccak256(liveCode),
      deployment: {
        blockNumber: registryReceipt.blockNumber.toString(),
        blockHash: registryReceipt.blockHash,
        transactionHash: registryReceipt.transactionHash,
      },
      constructor: {
        admin: adminAddr,
        paymentToken: usdm18,
        treasury: treasuryAddr,
        checkers,
        threshold: 1,
      },
    };
    const expectedSourceSha256 = sharedSourceSha256V4(source);
    const makeSourceOptions = async (): Promise<SharedV4SourceOptions> => {
      const now = await currentNow();
      return {
        source,
        expectedSourceSha256,
        rpcUrl,
        maxAgeSeconds: 3600,
        now: () => now,
      };
    };

    const verifiedInit = await verifySharedSourceV4(await makeSourceOptions());

    // 3. Deploy real pinned SharedNameFallingAuctionV5 pointed at registry and verify auction.paymentToken() == usdm18.
    const auctionReceipt = await deployContract(sharedFallingAuctionV5Abi, sharedFallingAuctionV5InitCode, [registry]);
    const auction = getAddress(auctionReceipt.contractAddress!);
    const auctionPaymentToken = getAddress(
      (await publicClient.readContract({
        address: auction,
        abi: sharedFallingAuctionV5Abi,
        functionName: "paymentToken",
      })) as Address,
    );
    assert.equal(auctionPaymentToken, usdm18, "SharedNameFallingAuctionV5 must use 18-decimal USDm");

    const writeReg = async (functionName: string, args: readonly unknown[]) => {
      const hash = await adminWallet.writeContract({
        address: registry,
        abi: sharedRegistryV4Abi,
        functionName,
        args,
      } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success", `${functionName} reverted`);
      return receipt;
    };

    // 4. Configure defaultPirateFeeBps = 500 (5%) and open .harbor with 18-decimal length tiers.
    await writeReg("setDefaultPirateFeeBps", [PIRATE_FEE_BPS]);

    const defaultRenewal18 = launchDefaultAnnualRenewalPrice(18);
    assert.equal(defaultRenewal18, 10n ** 17n, "launchDefaultAnnualRenewalPrice(18) must equal 10^17 ($0.10)");

    const nsHarbor = sharedNamespaceIdFor("harbor");
    const authHash = keccak256(stringToHex("harbor-usdm18-auth"));
    const now0 = await currentNow();
    const checkerEpoch = (await publicClient.readContract({
      address: registry,
      abi: sharedRegistryV4Abi,
      functionName: "checkerEpoch",
    } as never)) as bigint;

    const att: NamespaceAttestationV5 = {
      action: AttestationActionV5.Open,
      namespaceId: nsHarbor,
      controller: adminAddr,
      authorizationHash: authHash,
      evidenceHash: keccak256(stringToHex("harbor-usdm18-evidence")),
      observedAt: now0,
      validUntil: now0 + 30n * 86_400n,
      submitBy: now0 + 4n * 3600n,
      checkerEpoch,
      expectedRevision: 0n,
    };
    const typedData = attestationTypedDataV5(sharedRegistryV4Abi, verifiedInit.preparationSource, att);
    const sigs = [await checker1!.signTypedData(typedData as never)];

    const scopeAuth: ScopeAuthorizationV4 = {
      namespaceId: nsHarbor,
      communityId: COMMUNITY_ID,
      installationId: keccak256(stringToHex("harbor-usdm18-installation")),
      controller: adminAddr,
      namespaceAuthorizationHash: authHash,
      namespaceAuthorizationRevision: 1n,
      evidenceHash: keccak256(stringToHex("harbor-usdm18-scope-evidence")),
    };

    const lengthPrices = buildSafeLengthTiers({
      minFreeLabelLength: 8,
      defaultAnnualRenewalPrice: defaultRenewal18,
      lengthTiers: [
        { primaryPrice: 1_000_000n * USDM_UNIT, annualRenewalPrice: 1_000n * USDM_UNIT },
        { primaryPrice: 100_000n * USDM_UNIT, annualRenewalPrice: 500n * USDM_UNIT },
        { primaryPrice: 1_000n * USDM_UNIT, annualRenewalPrice: 50n * USDM_UNIT },
        { primaryPrice: 25n * USDM_UNIT, annualRenewalPrice: 5n * USDM_UNIT },
        { primaryPrice: 10n * USDM_UNIT, annualRenewalPrice: 2n * USDM_UNIT },
        { primaryPrice: 5n * USDM_UNIT, annualRenewalPrice: 1n * USDM_UNIT },
        { primaryPrice: 1n * USDM_UNIT, annualRenewalPrice: 5n * 10n ** 17n },
        { primaryPrice: NOT_FOR_SALE, annualRenewalPrice: defaultRenewal18 },
      ],
    });

    await writeReg("openNamespace", [
      "harbor",
      att,
      sigs,
      {
        operator: adminAddr,
        payee: payeeAddr,
        maxPirateFeeBps: 10_000,
        royaltyBps: ROYALTY_BPS,
        totalClaimLimit: 100n,
        minFreeLabelLength: 8,
        lengthPrices,
        premiumPrices: [
          { label: "cove", primaryPrice: NOT_FOR_SALE, annualRenewalPrice: 5n * USDM_UNIT },
        ],
        reservations: [
          { label: "cove", claimant: auction },
        ],
        enableScope: true,
        initialScope: {
          authorization: scopeAuth,
          submitter: submitter!.address,
          grantSigner: grantSigner!.address,
          totalClaimLimit: 50n,
        },
        issuanceEnabled: true,
        salesEnabled: true,
      },
    ]);
    await writeReg("setSeller", [nsHarbor, auction, true]);

    const saleCfg = (await publicClient.readContract({
      address: registry,
      abi: sharedRegistryV4Abi,
      functionName: "saleConfig",
      args: [nsHarbor],
    } as never)) as { operator: Address; payee: Address; pirateFeeBps: number; salesEnabled: boolean; royaltyBps: number };
    assert.equal(Number(saleCfg.pirateFeeBps), PIRATE_FEE_BPS, "pirateFeeBps must be 500 (5%)");
    assert.equal(getAddress(saleCfg.payee), payeeAddr);
    assert.equal(saleCfg.salesEnabled, true);

    // 5. Seed disposable SQLite claims DB scoped to this registry + .harbor.
    const initDb = new DatabaseSync(claimsDbPath);
    initDb.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
    initDb
      .prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, ?, ?, ?, 0)")
      .run(COMMUNITY_ID, 31337, registry.toLowerCase(), source.deployment.blockNumber);
    initDb
      .prepare(
        "INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms) VALUES ('harbor', ?, 0, 1, 0, 1, 0)",
      )
      .run(nsHarbor);
    initDb.close();

    // Mint ample 18-decimal $USDm to memberA ($2,000,000) and memberB ($10,000).
    for (const [recipient, amount] of [
      [memberAAddr, 2_000_000n * USDM_UNIT],
      [memberBAddr, 10_000n * USDM_UNIT],
    ] as const) {
      const hash = await adminWallet.writeContract({
        address: usdm18,
        abi: mockUsdm18.abi,
        functionName: "mint",
        args: [recipient, amount],
      });
      const r = await publicClient.waitForTransactionReceipt({ hash });
      assert.equal(r.status, "success");
    }
    await settle();

    // On-chain accounting helpers.
    const readUsdmBalance = (acct: Address) =>
      publicClient.readContract({
        address: usdm18,
        abi: ERC20_PAYMENT_ABI,
        functionName: "balanceOf",
        args: [acct],
      }) as Promise<bigint>;
    const readPirateOwed = () =>
      publicClient.readContract({
        address: registry,
        abi: sharedRegistryV4Abi,
        functionName: "pirateOwed",
      } as never) as Promise<bigint>;
    const readPayeeOwed = (acct: Address) =>
      publicClient.readContract({
        address: registry,
        abi: sharedRegistryV4Abi,
        functionName: "owedBalance",
        args: [acct],
      } as never) as Promise<bigint>;
    const readExpiry = (tokenId: bigint) =>
      publicClient.readContract({
        address: registry,
        abi: MEMBER_PAYMENT_V5_ABI,
        functionName: "expiresAt",
        args: [tokenId],
      }) as Promise<bigint>;

    const assertAndWithdrawSplit = async (expectedTotal: bigint, label: string) => {
      const expectedTreasury = (expectedTotal * BigInt(PIRATE_FEE_BPS)) / BPS_DENOMINATOR;
      const expectedPayee = expectedTotal - expectedTreasury;
      assert.equal(expectedTreasury + expectedPayee, expectedTotal, `${label}: split sum`);
      assert.equal(await readPirateOwed(), expectedTreasury, `${label}: pirateOwed`);
      assert.equal(await readPayeeOwed(payeeAddr), expectedPayee, `${label}: owedBalance(payee)`);

      const treasuryBalBefore = await readUsdmBalance(treasuryAddr);
      const payeeBalBefore = await readUsdmBalance(payeeAddr);

      await writeReg("sweep", []);
      await writeReg("withdraw", [payeeAddr]);
      await settle();

      assert.equal((await readUsdmBalance(treasuryAddr)) - treasuryBalBefore, expectedTreasury, `${label}: treasury sweep delta`);
      assert.equal((await readUsdmBalance(payeeAddr)) - payeeBalBefore, expectedPayee, `${label}: payee withdraw delta`);
      assert.equal(await readPirateOwed(), 0n, `${label}: pirateOwed cleared`);
      assert.equal(await readPayeeOwed(payeeAddr), 0n, `${label}: payeeOwed cleared`);
      assert.equal(await readUsdmBalance(registry), 0n, `${label}: registry drained cleanly`);
      return { expectedTreasury, expectedPayee };
    };

    const sendUnsignedCall = async (
      signer: ReturnType<typeof walletFor>,
      call: { to: Address; data: Hex },
      expectSuccess = true,
    ) => {
      const hash = await signer.sendTransaction({
        to: call.to,
        data: call.data,
        value: 0n,
        gas: 1_500_000n,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (expectSuccess) assert.equal(receipt.status, "success", `tx ${hash} reverted unexpectedly`);
      return { hash, receipt };
    };

    const paymentStore = sqliteMemberPaymentStore(paymentDbPath);
    const callMemberPaymentApi = async (path: string, body: unknown, signerWallets: readonly Address[] = [memberAAddr]) => {
      const req = new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "x-csrf-token": "usdm18-csrf",
        },
        body: JSON.stringify(body),
      });
      const res = await memberPaymentApi(req, {
        claimsDbPath,
        communityId: COMMUNITY_ID,
        sourceOptions: { ...(await makeSourceOptions()), cacheVerifiedDeployment: true },
        store: paymentStore,
        entranceLabel: (tld) => (tld === "harbor" ? "club" : null),
        authenticate: async () => ({
          status: "authenticated",
          subject: "usdm18-member-1",
          linkedWallets: signerWallets,
          csrfVerified: true,
        }),
        verifyCsrf: async (r) => r.headers.get("x-csrf-token") === "usdm18-csrf",
        expectedOrigin: ORIGIN,
      });
      assert.ok(res);
      return { status: res.status, data: JSON.parse(await res.text()) as Record<string, unknown> };
    };

    // =========================================================================
    // Test 1A — Direct Buy (Small C3, #883): wave.harbor ($25, 1 yr, $5/yr renewal, 5% fee)
    // =========================================================================
    const waveCost = 25n * USDM_UNIT;
    const waveRenewal = 5n * USDM_UNIT;
    const memberABalBeforeWave = await readUsdmBalance(memberAAddr);
    const regBalBeforeWave = await readUsdmBalance(registry);

    const waveQuote = await callMemberPaymentApi("/api/pirate-names/member/payments/quote", {
      action: "buy",
      tld: "harbor",
      label: "wave",
      years: 1,
      signerWallet: memberAAddr,
      choice: { mode: "select_after_confirm", selectionRevision: 1 },
    });
    assert.equal(waveQuote.status, 200);
    assert.equal(waveQuote.data.status, "ready");
    assert.equal((waveQuote.data.call as { kind: string }).kind, "approve");
    assertCanonicalDecimalString(waveQuote.data.totalCost, waveCost, "wave quote.totalCost");
    assertCanonicalDecimalString(waveQuote.data.firstYearPrice, waveCost, "wave quote.firstYearPrice");
    assertCanonicalDecimalString(waveQuote.data.annualRenewalPrice, waveRenewal, "wave quote.annualRenewalPrice");
    assertCanonicalDecimalString(waveQuote.data.maxCost, waveCost, "wave quote.maxCost");

    const waveApproveTx = await sendUnsignedCall(memberAWallet, waveQuote.data.call as { to: Address; data: Hex });
    await settle();
    const waveStep2 = await callMemberPaymentApi("/api/pirate-names/member/payments/resume", {
      quoteId: waveQuote.data.quoteId,
      transactionHash: waveApproveTx.hash,
    });
    assert.equal(waveStep2.status, 200);
    assert.equal((waveStep2.data.call as { kind: string }).kind, "register");

    const waveRegTx = await sendUnsignedCall(memberAWallet, waveStep2.data.call as { to: Address; data: Hex });
    await settle();
    const waveSettled = await callMemberPaymentApi("/api/pirate-names/member/payments/resume", {
      quoteId: waveQuote.data.quoteId,
      transactionHash: waveRegTx.hash,
    });
    assert.equal(waveSettled.status, 200);
    assert.equal(waveSettled.data.status, "settled");
    const waveExec = waveSettled.data.executedTerms as Record<string, unknown>;
    assertCanonicalDecimalString(waveExec.cost, waveCost, "wave executedTerms.cost");
    assertCanonicalDecimalString(waveExec.primaryPrice, waveCost, "wave executedTerms.primaryPrice");
    assertCanonicalDecimalString(waveExec.annualRenewalPrice, waveRenewal, "wave executedTerms.annualRenewalPrice");

    assert.equal(memberABalBeforeWave - (await readUsdmBalance(memberAAddr)), waveCost, "wave buyer debit");
    assert.equal((await readUsdmBalance(registry)) - regBalBeforeWave, waveCost, "wave registry delta");
    const waveSplit = await assertAndWithdrawSplit(waveCost, "wave buy");
    assert.equal(waveSplit.expectedTreasury, 1_250_000_000_000_000_000n);
    assert.equal(waveSplit.expectedPayee, 23_750_000_000_000_000_000n);

    // =========================================================================
    // Test 1B — High-Value 1-Char Direct Buy: z.harbor ($1,000,000 = 10^24 >> Number.MAX_SAFE_INTEGER)
    // =========================================================================
    const zCost = 1_000_000n * USDM_UNIT; // 10n ** 24n
    const zRenewal = 1_000n * USDM_UNIT;  // 10n ** 21n
    assert.ok(zCost > BigInt(Number.MAX_SAFE_INTEGER), "1-char price must exceed Number.MAX_SAFE_INTEGER");
    const memberABalBeforeZ = await readUsdmBalance(memberAAddr);

    const zQuote = await callMemberPaymentApi("/api/pirate-names/member/payments/quote", {
      action: "buy",
      tld: "harbor",
      label: "z",
      years: 1,
      signerWallet: memberAAddr,
      choice: { mode: "select_after_confirm", selectionRevision: 2 },
    });
    assert.equal(zQuote.status, 200);
    assert.equal(zQuote.data.status, "ready");
    assertCanonicalDecimalString(zQuote.data.totalCost, zCost, "z quote.totalCost");
    assertCanonicalDecimalString(zQuote.data.firstYearPrice, zCost, "z quote.firstYearPrice");
    assertCanonicalDecimalString(zQuote.data.annualRenewalPrice, zRenewal, "z quote.annualRenewalPrice");
    assertCanonicalDecimalString(zQuote.data.maxCost, zCost, "z quote.maxCost");

    const zApproveTx = await sendUnsignedCall(memberAWallet, zQuote.data.call as { to: Address; data: Hex });
    await settle();
    const zStep2 = await callMemberPaymentApi("/api/pirate-names/member/payments/resume", {
      quoteId: zQuote.data.quoteId,
      transactionHash: zApproveTx.hash,
    });
    assert.equal(zStep2.status, 200);
    assert.equal((zStep2.data.call as { kind: string }).kind, "register");

    const zRegTx = await sendUnsignedCall(memberAWallet, zStep2.data.call as { to: Address; data: Hex });
    await settle();
    const zSettled = await callMemberPaymentApi("/api/pirate-names/member/payments/resume", {
      quoteId: zQuote.data.quoteId,
      transactionHash: zRegTx.hash,
    });
    assert.equal(zSettled.status, 200);
    assert.equal(zSettled.data.status, "settled");
    const zExec = zSettled.data.executedTerms as Record<string, unknown>;
    assertCanonicalDecimalString(zExec.cost, zCost, "z executedTerms.cost");
    assertCanonicalDecimalString(zExec.primaryPrice, zCost, "z executedTerms.primaryPrice");
    assertCanonicalDecimalString(zExec.annualRenewalPrice, zRenewal, "z executedTerms.annualRenewalPrice");

    assert.equal(memberABalBeforeZ - (await readUsdmBalance(memberAAddr)), zCost, "z buyer debit");
    assert.equal(await readUsdmBalance(registry), zCost, "z registry delta");
    const zSplit = await assertAndWithdrawSplit(zCost, "z buy");
    assert.equal(zSplit.expectedTreasury, 50_000n * USDM_UNIT);
    assert.equal(zSplit.expectedPayee, 950_000n * USDM_UNIT);

    // =========================================================================
    // Test 2 — 5-Argument Renew (Small C3, #883): wave.harbor 2 years ($10 = 10e18, 5% fee)
    // =========================================================================
    const waveTokenId = sharedTokenIdFor(sharedNameKeyFor(nsHarbor, "wave"), 1n);
    const expiryBeforeRenew = await readExpiry(waveTokenId);
    const renewCost = 10n * USDM_UNIT;

    const renewQuote1 = await callMemberPaymentApi("/api/pirate-names/member/payments/quote", {
      action: "renew",
      tld: "harbor",
      label: "wave",
      years: 2,
      signerWallet: memberAAddr,
      deadlineSeconds: 600,
    });
    const renewQuoteStale = await callMemberPaymentApi("/api/pirate-names/member/payments/quote", {
      action: "renew",
      tld: "harbor",
      label: "wave",
      years: 2,
      signerWallet: memberAAddr,
      deadlineSeconds: 900,
    });
    assert.equal(renewQuote1.status, 200);
    assert.equal(renewQuoteStale.status, 200);
    assertCanonicalDecimalString(renewQuote1.data.totalCost, renewCost, "renew quote.totalCost");
    assertCanonicalDecimalString(renewQuote1.data.annualRenewalPrice, waveRenewal, "renew quote.annualRenewalPrice");
    assertCanonicalDecimalString(renewQuote1.data.maxCost, renewCost, "renew quote.maxCost");
    assert.equal(renewQuote1.data.expectedExpiry, expiryBeforeRenew.toString());
    assert.equal(renewQuoteStale.data.expectedExpiry, expiryBeforeRenew.toString());

    const memberABalBeforeRenew = await readUsdmBalance(memberAAddr);
    const renewApproveTx = await sendUnsignedCall(memberAWallet, renewQuote1.data.call as { to: Address; data: Hex });
    await settle();
    const renewStep2 = await callMemberPaymentApi("/api/pirate-names/member/payments/resume", {
      quoteId: renewQuote1.data.quoteId,
      transactionHash: renewApproveTx.hash,
    });
    assert.equal(renewStep2.status, 200);
    assert.equal((renewStep2.data.call as { kind: string }).kind, "renew");
    const renewCall1 = renewStep2.data.call as { to: Address; data: Hex };

    const renewTx = await sendUnsignedCall(memberAWallet, renewCall1);
    await settle();
    const renewSettled = await callMemberPaymentApi("/api/pirate-names/member/payments/resume", {
      quoteId: renewQuote1.data.quoteId,
      transactionHash: renewTx.hash,
    });
    assert.equal(renewSettled.status, 200);
    assert.equal(renewSettled.data.status, "settled");
    const renewExec = renewSettled.data.executedTerms as Record<string, unknown>;
    assertCanonicalDecimalString(renewExec.cost, renewCost, "renew executedTerms.cost");
    assertCanonicalDecimalString(renewExec.annualRenewalPrice, waveRenewal, "renew executedTerms.annualRenewalPrice");

    const expiryAfterRenew = await readExpiry(waveTokenId);
    assert.equal(expiryAfterRenew, expiryBeforeRenew + 2n * YEAR_SEC);
    assert.equal(memberABalBeforeRenew - (await readUsdmBalance(memberAAddr)), renewCost, "renew buyer debit");
    assert.equal(await readUsdmBalance(registry), renewCost, "renew registry delta");
    const renewSplit = await assertAndWithdrawSplit(renewCost, "wave 2y renew");
    assert.equal(renewSplit.expectedTreasury, 500_000_000_000_000_000n);
    assert.equal(renewSplit.expectedPayee, 9_500_000_000_000_000_000n);

    // Second quote pinned to the old expectedExpiry MUST fail with 409 terms_changed and zero second debit.
    const memberABalBeforeStale = await readUsdmBalance(memberAAddr);
    const staleResume = await callMemberPaymentApi("/api/pirate-names/member/payments/resume", {
      quoteId: renewQuoteStale.data.quoteId,
    });
    assert.equal(staleResume.status, 409);
    assert.equal(staleResume.data.error, "terms_changed");
    assert.equal(staleResume.data.expectedExpiry, expiryBeforeRenew.toString());
    assert.equal(staleResume.data.currentExpiry, expiryAfterRenew.toString());

    // Direct on-chain simulation of 5-arg renew pinned to old expectedExpiry also reverts with ExpiryMismatch.
    const staleRenewData = encodeFunctionData({
      abi: MEMBER_PAYMENT_V5_ABI,
      functionName: "renew",
      args: [waveTokenId, 2, expiryBeforeRenew, renewCost, (await currentNow()) + 600n],
    });
    try {
      await publicClient.call({ account: memberAAddr, to: registry, data: staleRenewData });
      assert.fail("expected ExpiryMismatch revert on stale 5-arg renew");
    } catch (err) {
      const decoded = decodeSimulationFailure(err);
      assert.ok(decoded && decoded.kind === "expiry_mismatch", "expected decoded expiry_mismatch");
      assert.equal(decoded.expectedExpiry, expiryBeforeRenew);
      assert.equal(decoded.currentExpiry, expiryAfterRenew);
    }
    assert.equal(await readUsdmBalance(memberAAddr), memberABalBeforeStale, "zero second debit on stale renew");

    // =========================================================================
    // Test 3 — Falling-Price Auction (#7 + #886): cove.harbor (400e18 -> 20e18 over 2 days, buy ~13h in)
    // =========================================================================
    const auctionStore = sqliteFallingAuctionStore(auctionDbPath);
    let currentAuctionAuth: FallingAuctionAuth | null = {
      subject: "op-usdm18",
      role: "operator",
      wallet: adminAddr,
      csrfVerified: true,
    };

    const makeAuctionOptions = async (): Promise<FallingAuctionApiOptions> => ({
      claimsDbPath,
      communityId: COMMUNITY_ID,
      auctionAddress: auction,
      allowedOrigin: ORIGIN,
      sourceOptions: await makeSourceOptions(),
      store: auctionStore,
      authenticate: async () => currentAuctionAuth,
      entranceLabel: () => "club",
    });

    const postAuction = async (path: string, body: unknown) => {
      const req = new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" },
        body: JSON.stringify(body),
      });
      const res = await fallingAuctionApi(req, await makeAuctionOptions());
      assert.ok(res);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const getAuction = async (path: string) => {
      const req = new Request(`${ORIGIN}${path}`, { method: "GET" });
      const res = await fallingAuctionApi(req, await makeAuctionOptions());
      assert.ok(res);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const startPrice = 400n * USDM_UNIT;
    const floorPrice = 20n * USDM_UNIT;
    const maxRenewalPrice = 10n * USDM_UNIT;
    const coveRenewalPrice = 5n * USDM_UNIT;
    const auctionDuration = 2n * 86_400n; // 2 days = 172,800s
    const auctionStartTime = await currentNow();
    const auctionEndTime = auctionStartTime + auctionDuration;

    const createPrev = await postAuction("/api/pirate-names/operator/tlds/harbor/auctions/create", {
      enrollmentEpoch: 1,
      label: "cove",
      years: 1,
      startPrice: startPrice.toString(),
      floorPrice: floorPrice.toString(),
      startTime: auctionStartTime.toString(),
      endTime: auctionEndTime.toString(),
      maxRenewalPrice: maxRenewalPrice.toString(),
      maxRoyaltyBps: ROYALTY_BPS,
    });
    assert.equal(createPrev.status, 200);
    assert.equal(createPrev.body.status, "ready");
    assert.equal(createPrev.body.step, "createLot");

    const createTx = await sendUnsignedCall(adminWallet, createPrev.body.call as { to: Address; data: Hex });
    await settle();
    const createSettled = await postAuction("/api/pirate-names/auctions/resume", {
      intentId: createPrev.body.intentId,
      transactionHash: createTx.hash,
    });
    assert.equal(createSettled.status, 200);
    assert.equal(createSettled.body.status, "settled");
    const createdTerms = createSettled.body.executedTerms as Record<string, unknown>;
    assert.equal(createdTerms.lotId, "1");
    assert.equal(createdTerms.label, "cove");
    assertCanonicalDecimalString(createdTerms.startPrice, startPrice, "createLot executedTerms.startPrice");
    assertCanonicalDecimalString(createdTerms.floorPrice, floorPrice, "createLot executedTerms.floorPrice");

    // Advance chain time 13 hours into the 48-hour schedule (non-trivial fractional 18-decimal linear drop).
    await testClient.setNextBlockTimestamp({ timestamp: auctionStartTime + 13n * 3600n });
    await settle();

    // List via GET /api/pirate-names/auctions and verify full-precision decimal strings.
    const listRes = await getAuction("/api/pirate-names/auctions");
    assert.equal(listRes.status, 200);
    const lots = listRes.body.lots as Array<Record<string, unknown>>;
    assert.equal(lots.length, 1);
    const lot1View = lots[0]!;
    assert.equal(lot1View.lotId, "1");
    assert.equal(lot1View.label, "cove");
    assertCanonicalDecimalString(lot1View.startPrice, startPrice, "GET /auctions startPrice");
    assertCanonicalDecimalString(lot1View.floorPrice, floorPrice, "GET /auctions floorPrice");
    const listNow = await currentNow();
    const expectedListPrice =
      startPrice - ((startPrice - floorPrice) * (listNow - auctionStartTime)) / (auctionEndTime - auctionStartTime);
    assertCanonicalDecimalString(lot1View.currentPrice, expectedListPrice, "GET /auctions currentPrice");
    assert.ok(expectedListPrice > floorPrice && expectedListPrice < startPrice);
    assert.notEqual(expectedListPrice % USDM_UNIT, 0n, "13h drop price should have non-zero fractional wei");

    // Buy via POST /api/pirate-names/member/auctions/1/buy -> approve -> resume -> buy -> settle -> resume.
    const lot1Hash = ((await publicClient.readContract({
      address: auction,
      abi: sharedFallingAuctionV5Abi,
      functionName: "lotHash",
      args: [1n],
    })) as Hex).toLowerCase() as Hex;

    currentAuctionAuth = {
      subject: "member-b-usdm18",
      role: "member",
      wallet: memberBAddr,
      csrfVerified: true,
    };
    const buyMaxPrice = expectedListPrice + 5n * USDM_UNIT;
    const buyDeadline = (await currentNow()) + 600n;

    const auctionBuyPrev = await postAuction("/api/pirate-names/member/auctions/1/buy", {
      enrollmentEpoch: 1,
      expectedLotHash: lot1Hash,
      maxPrice: buyMaxPrice.toString(),
      maxRenewalPrice: maxRenewalPrice.toString(),
      maxRoyaltyBps: ROYALTY_BPS,
      deadline: buyDeadline.toString(),
    });
    assert.equal(auctionBuyPrev.status, 200);
    assert.equal(auctionBuyPrev.body.status, "ready");
    assert.equal(auctionBuyPrev.body.step, "approveAllowance");
    assertCanonicalDecimalString(auctionBuyPrev.body.currentPrice, expectedListPrice, "buy preview currentPrice");
    assertCanonicalDecimalString(auctionBuyPrev.body.allowance, 0n, "buy preview allowance");
    assertCanonicalDecimalString(auctionBuyPrev.body.balance, 10_000n * USDM_UNIT, "buy preview balance");

    const auctionApproveTx = await sendUnsignedCall(memberBWallet, auctionBuyPrev.body.call as { to: Address; data: Hex });
    await settle();
    const auctionAfterApprove = await postAuction("/api/pirate-names/auctions/resume", {
      intentId: auctionBuyPrev.body.intentId,
      transactionHash: auctionApproveTx.hash,
    });
    assert.equal(auctionAfterApprove.status, 200);
    assert.equal(auctionAfterApprove.body.status, "ready");
    assert.equal(auctionAfterApprove.body.step, "buy");

    const memberBBalBeforeBuy = await readUsdmBalance(memberBAddr);
    const auctionBalBeforeBuy = await readUsdmBalance(auction);
    const registryBalBeforeAuctionBuy = await readUsdmBalance(registry);

    const auctionBuyTx = await sendUnsignedCall(memberBWallet, auctionAfterApprove.body.call as { to: Address; data: Hex });
    const execBlock = await publicClient.getBlock({ blockNumber: auctionBuyTx.receipt.blockNumber });
    const execTs = execBlock.timestamp;
    const expectedExecPrice =
      startPrice - ((startPrice - floorPrice) * (execTs - auctionStartTime)) / (auctionEndTime - auctionStartTime);
    await settle();

    const auctionSettled = await postAuction("/api/pirate-names/auctions/resume", {
      intentId: auctionBuyPrev.body.intentId,
      transactionHash: auctionBuyTx.hash,
    });
    assert.equal(auctionSettled.status, 200);
    assert.equal(auctionSettled.body.status, "settled");
    const auctionExec = auctionSettled.body.executedTerms as Record<string, unknown>;
    assertCanonicalDecimalString(auctionExec.price, expectedExecPrice, "auction executedTerms.price");
    assertCanonicalDecimalString(auctionExec.annualRenewalPrice, coveRenewalPrice, "auction executedTerms.annualRenewalPrice");

    assert.equal(memberBBalBeforeBuy - (await readUsdmBalance(memberBAddr)), expectedExecPrice, "auction buyer debit");
    assert.equal((await readUsdmBalance(auction)) - auctionBalBeforeBuy, 0n, "auction net balance delta must be 0");
    assert.equal((await readUsdmBalance(registry)) - registryBalBeforeAuctionBuy, expectedExecPrice, "auction registry delta");

    const auctionSplit = await assertAndWithdrawSplit(expectedExecPrice, "cove falling auction");
    assert.equal(auctionSplit.expectedTreasury, (expectedExecPrice * BigInt(PIRATE_FEE_BPS)) / BPS_DENOMINATOR);
    assert.equal(auctionSplit.expectedPayee, expectedExecPrice - auctionSplit.expectedTreasury);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await stopAnvilAndVerifyExit(anvil);
  }
});
