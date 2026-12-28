// Shared local Anvil + SharedNameRegistryV5 (pirate-registry feat/shared-names-v5-20261228 a31c369b) + Miniflare D1 bootstrap
// for the HNS Assignment 2 integration test and mixed-delegation regtest harness.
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
  http,
  keccak256,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import type { ScopeAuthorizationV4 } from "../packages/community-names/v4-claims.ts";
import { launchDefaultAnnualRenewalPrice, sharedNamespaceIdFor } from "../packages/community-names/v4-codec.ts";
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
const ZERO_DIGEST = `0x${"0".repeat(64)}` as Hex;

export const PINNED_V4_FINGERPRINTS = Object.freeze({
  commit: "a31c369b7a405818c6b45e88d70a080edf7435e4",
  mergeCommit: "a31c369b7a405818c6b45e88d70a080edf7435e4",
  tree: "d57b44c55f09f0530bc64221235d7fb825f7a172",
  sourceSha256: "193d529f147cf55dd1c75b2c3ef0584f468ebea7494cb33e197db1bbe10ffce6",
  abiSha256: "40bef5dcd3ea1e763857273422557a0ba141654ad2782071b81177815b912866",
  initCodeSha256: "a8ef1a29356686858120a8654c00dbbfcbd5090a286f3d15b456eefad19d66da",
  runtimeTemplateSha256: "0e1576832c8087a1ddae41d687b6756dbb86b36bbbab5c88ef8b98849ffb6c43",
  initCodeBytes: 50885,
  completeInitCodeBytes: 50981,
  runtimeBytes: 49386,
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

async function startAnvil(port: number): Promise<ChildProcess> {
  const anvilBin = resolveAnvilBin();
  const child = spawn(
    anvilBin,
    ["--port", String(port), "--slots-in-an-epoch", "1", "--code-size-limit", "524288", "--silent"],
    { stdio: "ignore" },
  );
  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await client.getChainId()) === 31337) return child;
    } catch {}
    await sleep(100);
  }
  child.kill("SIGTERM");
  throw new Error("timed out waiting for ephemeral anvil");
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
  const port = await findFreeTcpPort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const anvil = await startAnvil(port);
  const d1 = await createClaimsD1();
  const dispose = async () => {
    await d1.dispose();
    if (anvil.pid && anvil.exitCode === null) anvil.kill("SIGTERM");
  };
  try {
    const publicClient = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
    const chain = defineChain({
      id: 31337,
      name: "pirate-v4-local",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
    const testClient = createTestClient({ chain, mode: "anvil", transport: http(rpcUrl) });
    const accounts = Array.from({ length: 10 }, (_, addressIndex) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex }));
    const [admin, refresher, treasury, grantSigner, submitter, memberA, memberB, operatorB, payeeB, holderC] = accounts;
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
      admin.address,
      paymentToken,
      treasury.address,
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
      constructor: { admin: admin.address, paymentToken, treasury: treasury.address },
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

    // Prove vendored artifact and deployed bytecode match reviewed pirate-registry a31c369 fingerprints & immutables.
    assertPinnedV4ArtifactFingerprints();
    await verifySharedSourceV4(await sourceOptions());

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

    await writeReg(0, "setRefresher", [refresher.address]);

    const launchRenewalPrice = launchDefaultAnnualRenewalPrice(6);
    const platformCommunity = keccak256(stringToHex("pirate-platform-scope"));

    const admitTld = async (opts: {
      tld: string;
      authTag: string;
      scopeTag: string;
      communityId?: Hex;
      operatorIndex?: number;
      payeeAddress?: Address;
      pirateFeeBps?: number;
      reservedLabels?: string[];
      premiumLabels?: Array<{ label: string; price: bigint; renewalPrice?: bigint }>;
    }) => {
      const nsId = sharedNamespaceIdFor(opts.tld);
      const authHash = keccak256(stringToHex(opts.authTag));
      const now0 = await currentNow();
      await writeReg(0, "registerNamespace", [
        opts.tld,
        false,
        accounts[opts.operatorIndex ?? 0]!.address,
        opts.payeeAddress ?? treasury.address,
        opts.pirateFeeBps ?? 10_000,
        14n * 86400n,
        launchRenewalPrice,
      ]);
      await writeReg(0, "attestNamespace", [
        nsId,
        authHash,
        keccak256(stringToHex(`${opts.authTag}-evidence`)),
        now0,
        now0 + 7n * 86400n,
        true,
        ZERO_DIGEST,
      ]);
      await writeReg(0, "configurePolicy", [nsId, 100n, 8]);
      if (opts.reservedLabels && opts.reservedLabels.length > 0) {
        await writeReg(opts.operatorIndex ?? 0, "setReservations", [
          nsId,
          opts.reservedLabels,
          opts.reservedLabels.map(() => treasury.address),
        ]);
      }
      if (opts.premiumLabels && opts.premiumLabels.length > 0) {
        await writeReg(opts.operatorIndex ?? 0, "setPremiumPrices", [
          nsId,
          opts.premiumLabels.map((p) => ({
            label: p.label,
            primaryPrice: p.price,
            annualRenewalPrice: p.renewalPrice ?? launchRenewalPrice,
          })),
        ]);
      }
      const scopeAuth: ScopeAuthorizationV4 = {
        namespaceId: nsId,
        communityId: opts.communityId ?? platformCommunity,
        installationId: keccak256(stringToHex(`${opts.scopeTag}-installation`)),
        controller: accounts[opts.operatorIndex ?? 0]!.address,
        namespaceAuthorizationHash: authHash,
        namespaceAuthorizationRevision: 1n,
        evidenceHash: keccak256(stringToHex(`${opts.scopeTag}-evidence`)),
      };
      await writeReg(0, "authorizeScope", [scopeAuth, submitter.address, grantSigner.address, 50n, 0n]);
      await settle();
      return { namespaceId: nsId, authHash, scopeAuth };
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
      accounts: { admin, refresher, treasury, grantSigner, submitter, memberA, memberB, operatorB, payeeB, holderC },
      paymentToken,
      registry,
      source,
      expectedSourceSha256,
      sourceOptions,
      currentNow,
      settle,
      writeReg,
      admitTld,
      setNamespaceOperator,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
