// Shared local Anvil + SharedNameRegistryV5 (pirate-registry src/ approved at 0fda099b, finalized at 617c63a)
// + Miniflare D1 bootstrap for the HNS V5 integration tests and harnesses.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { D1Database } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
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
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { NOT_FOR_SALE, buildSafeLengthTiers } from "../packages/community-names/tld-admission.ts";
import {
  attestationTypedDataV5,
  type NamespaceAttestationV5,
  type ScopeAuthorizationV4,
} from "../packages/community-names/v4-claims.ts";
import {
  AttestationActionV5,
  launchDefaultAnnualRenewalPrice,
  sharedNamespaceIdFor,
} from "../packages/community-names/v4-codec.ts";
import {
  sharedRegistryV4Abi,
  sharedRegistryV4Build,
  sharedRegistryV4InitCode,
  sharedRegistryV4Sizes,
  sharedSourceSha256V4,
  verifySharedSourceV4,
  v4RegistryArtifact,
  type SharedRegistrySourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

const TEST_MNEMONIC = "test test test test test test test test test test test junk";

export const PINNED_V4_FINGERPRINTS = Object.freeze({
  commit: "617c63a12b7d20cb345aae0497c8a9a101868547",
  mergeCommit: "0fda099b731dda51c98dba9dbf46e4e52a7b737c",
  tree: "8834420c5cc3d516e769457cac94847bb1f33c59",
  sourceSha256: "21c2ba924833c9c38d64efb27effa810daed570cf6ce549f712f318a0cd2b665",
  abiSha256: "331c664763dbb64d1fac79facf167151c283de9c8ab80997528a027d97e31308",
  initCodeSha256: "d22b94e8c7f2b8c21415c228edc68512f99586cc5c4bc836132146c300631083",
  runtimeTemplateSha256: "c55c9e6b4a9a40c4bbbd06113f53ab08a2c226c16fca0d89d56e607d94ed430f",
  initCodeBytes: 62485,
  completeInitCodeBytes: 62773,
  runtimeBytes: 60313,
});

export function assertPinnedV4ArtifactFingerprints(): void {
  assert.equal(v4RegistryArtifact.provenance.commit, PINNED_V4_FINGERPRINTS.commit);
  assert.equal(v4RegistryArtifact.provenance.mergeCommit, PINNED_V4_FINGERPRINTS.mergeCommit);
  assert.equal(v4RegistryArtifact.provenance.tree, PINNED_V4_FINGERPRINTS.tree);
  assert.equal(sharedRegistryV4Build.sourceSha256, PINNED_V4_FINGERPRINTS.sourceSha256);
  assert.equal(sharedRegistryV4Build.abiSha256, PINNED_V4_FINGERPRINTS.abiSha256);
  assert.equal(sharedRegistryV4Build.initCodeSha256, PINNED_V4_FINGERPRINTS.initCodeSha256);
  assert.equal(sharedRegistryV4Build.runtimeTemplateSha256, PINNED_V4_FINGERPRINTS.runtimeTemplateSha256);
  assert.equal(sharedRegistryV4Build.initCodeBytes, PINNED_V4_FINGERPRINTS.initCodeBytes);
  assert.equal(sharedRegistryV4Build.completeInitCodeBytes, PINNED_V4_FINGERPRINTS.completeInitCodeBytes);
  assert.equal(sharedRegistryV4Build.runtimeBytes, PINNED_V4_FINGERPRINTS.runtimeBytes);
  assert.equal(sharedRegistryV4Sizes.runtimeBytes, PINNED_V4_FINGERPRINTS.runtimeBytes);
  assert.equal(sharedRegistryV4Sizes.completeInitCodeBytes, PINNED_V4_FINGERPRINTS.completeInitCodeBytes);
}

export function findFreeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function resolveAnvilBin(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN;
  if (process.env.HOME) {
    const foundryAnvil = join(process.env.HOME, ".foundry", "bin", "anvil");
    if (existsSync(foundryAnvil)) return foundryAnvil;
  }
  return "anvil";
}

async function startAnvil(): Promise<{ child: ChildProcess; port: number; rpcUrl: string }> {
  const anvilBin = resolveAnvilBin();
  const child = spawn(
    anvilBin,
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
        // Keep draining stdout so anvil never blocks on a full pipe buffer.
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

export async function createClaimsD1(): Promise<{ db: D1Database; dispose: () => Promise<void> }> {
  const runtime = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
  });
  try {
    const db = (await runtime.getD1Database("DB")) as unknown as D1Database;
    const ddl = readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8");
    const statements = ddl
      .split("-- @statement\n")
      .slice(1)
      .map((stmt) => stmt.trim())
      .filter(Boolean);
    await db.batch(statements.map((sql) => db.prepare(sql)));
    return { db, dispose: () => runtime.dispose() };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

export async function startLocalV4Stack() {
  const { child: anvil, port, rpcUrl } = await startAnvil();
  const d1 = await createClaimsD1();
  const dispose = async () => {
    await d1.dispose();
    if (anvil.pid && anvil.exitCode === null) anvil.kill("SIGTERM");
  };
  try {
    const publicClient = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }), cacheTime: 0 });
    const chain = defineChain({
      id: 31337,
      name: "pirate-v5-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
    const testClient = createTestClient({ chain, mode: "anvil", transport: http(rpcUrl) });
    const accounts = Array.from({ length: 14 }, (_, addressIndex) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex }));
    const [
      admin,
      refresher,
      treasury,
      grantSigner,
      submitter,
      memberA,
      memberB,
      operatorB,
      payeeB,
      holderC,
      checker1,
      checker2,
      checker3,
      controllerB,
    ] = accounts;
    const checkerAccounts = [checker1!, checker2!, checker3!];
    const initialCheckers = checkerAccounts.map((c) => c.address);
    const initialThreshold = 2;
    const wallet = (index: number) => createWalletClient({ chain, account: accounts[index], transport: http(rpcUrl) });
    const settle = () => testClient.mine({ blocks: 2 });

    const mockUsdc = JSON.parse(readFileSync(new URL("../fixtures/hns-v4-mock-usdc.json", import.meta.url), "utf8")) as {
      abi: Abi;
      bytecode: Hex;
    };
    const deploy = async (abi: Abi, bytecode: Hex, args: readonly unknown[]) => {
      const hash = await wallet(0).deployContract({ abi, bytecode, args });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      assert.ok(receipt.contractAddress);
      return receipt;
    };

    const usdcReceipt = await deploy(mockUsdc.abi, mockUsdc.bytecode, []);
    const paymentToken = usdcReceipt.contractAddress as Address;
    const v4Receipt = await deploy(sharedRegistryV4Abi, sharedRegistryV4InitCode, [
      admin!.address,
      paymentToken,
      treasury!.address,
      initialCheckers,
      initialThreshold,
    ]);
    const registry = v4Receipt.contractAddress as Address;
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
        blockNumber: v4Receipt.blockNumber.toString(),
        blockHash: v4Receipt.blockHash,
        transactionHash: v4Receipt.transactionHash,
      },
      constructor: {
        admin: admin!.address,
        paymentToken,
        treasury: treasury!.address,
        checkers: initialCheckers,
        threshold: initialThreshold,
      },
    };
    const expectedSourceSha256 = sharedSourceSha256V4(source);
    const currentNow = async () => (await publicClient.getBlock()).timestamp;
    const sourceOptions = async (): Promise<SharedV4SourceOptions> => {
      const now = await currentNow();
      return {
        source,
        expectedSourceSha256,
        rpcUrl,
        maxAgeSeconds: 300,
        now: () => now,
      };
    };

    // Prove vendored artifact and deployed bytecode match reviewed pirate-registry 0fda099b / 617c63a fingerprints & immutables.
    assertPinnedV4ArtifactFingerprints();
    const verifiedInit = await verifySharedSourceV4(await sourceOptions());

    const writeReg = async (accountIndex: number, functionName: string, args: readonly unknown[]) => {
      const hash = await wallet(accountIndex).writeContract({
        address: registry,
        abi: sharedRegistryV4Abi,
        functionName,
        args,
      } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success", `${functionName} reverted`);
      return receipt;
    };

    const signAttestation = async (
      att: NamespaceAttestationV5,
      signers = [checker1!, checker2!],
    ): Promise<Hex[]> => {
      const typedData = attestationTypedDataV5(sharedRegistryV4Abi, verifiedInit.preparationSource, att);
      const ordered = [...signers].sort((a, b) =>
        BigInt(getAddress(a.address)) < BigInt(getAddress(b.address)) ? -1 : 1,
      );
      return Promise.all(ordered.map((acct) => acct.signTypedData(typedData as never)));
    };

    const launchRenewalPrice = launchDefaultAnnualRenewalPrice(6);
    const platformCommunity = keccak256(stringToHex("pirate-platform-scope"));

    const admitTld = async (opts: {
      tld: string;
      authTag: string;
      scopeTag: string;
      communityId?: Hex;
      controllerIndex?: number;
      operatorIndex?: number;
      payeeAddress?: Address;
      maxPirateFeeBps?: number;
      royaltyBps?: number;
      reservedLabels?: string[];
      premiumLabels?: Array<{ label: string; price: bigint; renewalPrice?: bigint }>;
      authorizationHash?: Hex;
      salesEnabled?: boolean;
      authorityLifetimeSeconds?: bigint;
    }) => {
      const nsId = sharedNamespaceIdFor(opts.tld);
      const controllerIdx = opts.controllerIndex ?? 0;
      const operatorIdx = opts.operatorIndex ?? controllerIdx;
      const controllerAddr = accounts[controllerIdx]!.address;
      const operatorAddr = accounts[operatorIdx]!.address;
      const authHash = opts.authorizationHash ?? keccak256(stringToHex(opts.authTag));
      const now0 = await currentNow();
      const lifetime = opts.authorityLifetimeSeconds ?? 7n * 86400n;
      const checkerEpoch = (await publicClient.readContract({
        address: registry,
        abi: sharedRegistryV4Abi,
        functionName: "checkerEpoch",
      } as never)) as bigint;

      const att: NamespaceAttestationV5 = {
        action: AttestationActionV5.Open,
        namespaceId: nsId,
        controller: controllerAddr,
        authorizationHash: authHash,
        evidenceHash: keccak256(stringToHex(`${opts.authTag}-evidence`)),
        observedAt: now0,
        validUntil: now0 + lifetime,
        submitBy: now0 + 4n * 3600n,
        checkerEpoch,
        expectedRevision: 0n,
      };
      const sigs = await signAttestation(att);

      const scopeAuth: ScopeAuthorizationV4 = {
        namespaceId: nsId,
        communityId: opts.communityId ?? platformCommunity,
        installationId: keccak256(stringToHex(`${opts.scopeTag}-installation`)),
        controller: controllerAddr,
        namespaceAuthorizationHash: authHash,
        namespaceAuthorizationRevision: 1n,
        evidenceHash: keccak256(stringToHex(`${opts.scopeTag}-evidence`)),
      };

      const lengthPrices = buildSafeLengthTiers({
        minFreeLabelLength: 8,
        defaultAnnualRenewalPrice: launchRenewalPrice,
      });
      const premiumPrices = (opts.premiumLabels ?? []).map((p) => ({
        label: p.label,
        primaryPrice: p.price,
        annualRenewalPrice: p.renewalPrice ?? launchRenewalPrice,
      }));
      const reservations = (opts.reservedLabels ?? []).map((label) => ({
        label,
        claimant: treasury!.address,
      }));
      const openConfig = {
        operator: operatorAddr,
        payee: opts.payeeAddress ?? treasury!.address,
        maxPirateFeeBps: opts.maxPirateFeeBps ?? 10_000,
        royaltyBps: opts.royaltyBps ?? 0,
        totalClaimLimit: 100n,
        minFreeLabelLength: 8,
        lengthPrices,
        premiumPrices,
        reservations,
        enableScope: true,
        initialScope: {
          authorization: scopeAuth,
          submitter: submitter!.address,
          grantSigner: grantSigner!.address,
          totalClaimLimit: 50n,
        },
        issuanceEnabled: true,
        salesEnabled: Boolean(opts.salesEnabled),
      };

      await writeReg(controllerIdx, "openNamespace", [opts.tld, att, sigs, openConfig]);
      await settle();
      return { namespaceId: nsId, authHash, scopeAuth, attestation: att };
    };

    const setNamespaceOperator = async (opts: {
      namespaceId: Hex;
      newOperator: Address;
      newPayee: Address;
      newAnnualRenewalPrice: bigint;
      retireOperatorPolicy: boolean;
      callerIndex?: number;
    }) => {
      const receipt = await writeReg(opts.callerIndex ?? 0, "setNamespaceOperator", [
        opts.namespaceId,
        opts.newOperator,
        opts.newPayee,
        opts.newAnnualRenewalPrice,
        opts.retireOperatorPolicy,
      ]);
      await settle();
      return receipt;
    };

    return {
      rpcUrl,
      publicClient,
      testClient,
      db: d1.db,
      accounts: {
        admin: admin!,
        refresher: refresher!,
        treasury: treasury!,
        grantSigner: grantSigner!,
        submitter: submitter!,
        memberA: memberA!,
        memberB: memberB!,
        operatorB: operatorB!,
        payeeB: payeeB!,
        holderC: holderC!,
        checker1: checker1!,
        checker2: checker2!,
        checker3: checker3!,
        controllerB: controllerB!,
      },
      paymentToken,
      registry,
      source,
      expectedSourceSha256,
      sourceOptions,
      preparationSource: verifiedInit.preparationSource,
      currentNow,
      settle,
      writeReg,
      signAttestation,
      admitTld,
      setNamespaceOperator,
      dispose,
      NOT_FOR_SALE,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
