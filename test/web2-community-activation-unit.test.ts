import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeFunctionData,
  http,
  keccak256,
  stringToHex,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CANONICAL_CREATE2_FACTORY,
  CANONICAL_CREATE2_FACTORY_RUNTIME,
  deployCommunityActivation,
  generatePreassignedCommunityKey,
  isFixturePrivateKey,
  isLoopbackRpcUrl,
} from "../harness/megaeth/deploy-community-activation.ts";
import {
  checkedCommunityActivationBatch,
  checkedMossWindowRequest,
  MOSS_WINDOW_PROTOCOL,
} from "../apps/community-wizard/src/web2-moss-window.ts";
import { createWeb2Wallet } from "../apps/community-wizard/src/web2-wallet.ts";
import { createWeb2Setup } from "../apps/community-wizard/server/web2-setup.ts";
import { createWeb2DnsSetup } from "../apps/community-wizard/server/web2-dns-setup.ts";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Abi,
  directoryV3Build,
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import {
  web2PrivatePracticeActivationBodyFor,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
} from "../packages/community/web2-private-practice-activation.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import { danceCommand, danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { learningResultsV5Abi } from "../packages/protocol/generated/learning-results-v5.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import {
  enrollmentTypedData,
  policyDocument,
  policyHash,
  type HostedPolicy,
} from "../packages/community/hosted-enrollment.ts";
import { canonicalDigest, signRecord, verifyRecord } from "../deploy/linux/installed-records.ts";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../deploy/linux/managed-key-channel.ts";
import {
  createWeb2RuntimeBinder,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeFromPolicy,
  type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import { openInstalledCommunityDanceRenderer } from "../deploy/linux/community-dance-renderer-bootstrap.ts";
import {
  PINNED_FFMPEG_MAJOR,
  PINNED_FFMPEG_MINOR,
  REQUIRED_FFMPEG_ENCODERS,
} from "../deploy/linux/community-dance-renderer-service.ts";
import { fetchCommunityDanceRendererSocket } from "../deploy/linux/community-dance-renderer-socket.ts";
import { communityDanceRendererSocket } from "../deploy/linux/community-release-path.ts";
import { createProductionWeb2BootstrapInputs } from "../deploy/linux/web2-production-bootstrap.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { digest } from "../packages/protocol/index.ts";

const CHAIN_ID = 6343;
const adminKey =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const controllerKey =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const publisherKey =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const registrarKey =
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex;

const adminAccount = privateKeyToAccount(adminKey);
const controllerAccount = privateKeyToAccount(controllerKey);
const publisherAccount = privateKeyToAccount(publisherKey);
const registrarAccount = privateKeyToAccount(registrarKey);

const chainDef = {
  id: CHAIN_ID,
  name: "local-web2-anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1"] } },
} as const;

async function pickFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close(() =>
        resolve(typeof addr === "object" && addr ? addr.port : 0),
      );
    });
  });
}

async function startAnvil(chainId = CHAIN_ID) {
  const port = await pickFreePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    "anvil",
    ["--port", String(port), "--chain-id", String(chainId), "--silent"],
    { stdio: "ignore" },
  );
  const rpc = async (method: string, params: unknown[] = []) => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (json.error) throw new Error(json.error.message);
    return json.result;
  };
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const cid = await rpc("eth_chainId");
      if (cid) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error("anvil_start_timeout");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    rpcUrl,
    rpc,
    async close() {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2000);
      });
    },
  };
}

async function loadFoundryArtifact(rel: string) {
  const parsed = JSON.parse(await readFile(rel, "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  return { abi: parsed.abi, bytecode: parsed.bytecode.object };
}

test("deploy-community-activation: dry-run, Path B deploy, idempotent rerun, tamper refusal, mainnet & fixture-key guards", async () => {
  const anvil = await startAnvil(CHAIN_ID);
  const mainnetAnvil = await startAnvil(1);
  try {
    // Etch canonical Arachnid CREATE2 factory on local Anvil (same as 6343).
    await anvil.rpc("anvil_setCode", [
      CANONICAL_CREATE2_FACTORY,
      CANONICAL_CREATE2_FACTORY_RUNTIME,
    ]);
    const transport = http(anvil.rpcUrl, { retryCount: 0 });
    const client = createPublicClient({ chain: chainDef, transport });
    const adminWallet = createWalletClient({
      chain: chainDef,
      transport,
      account: adminAccount,
    });

    const dirArt = await loadFoundryArtifact(
      "out/CommunityDirectoryV3.sol/CommunityDirectoryV3.json",
    );
    const postsArt = await loadFoundryArtifact(
      "out/CommunityPostsV1.sol/CommunityPostsV1.json",
    );
    const dirHash = await adminWallet.deployContract({
      abi: dirArt.abi,
      bytecode: dirArt.bytecode,
      args: [adminAccount.address],
    });
    const dirReceipt = await client.waitForTransactionReceipt({ hash: dirHash });
    const directory = dirReceipt.contractAddress!;
    const postsHash = await adminWallet.deployContract({
      abi: postsArt.abi,
      bytecode: postsArt.bytecode,
      args: [directory],
    });
    const postsReceipt = await client.waitForTransactionReceipt({
      hash: postsHash,
    });
    const posts = postsReceipt.contractAddress!;

    const communityKey = generatePreassignedCommunityKey();
    assert.match(communityKey, /^0x[0-9a-f]{64}$/);
    const expectedCommunityId = directoryInstanceId(CHAIN_ID, communityKey);

    // 1. --dry-run before registration predicts exact CREATE2 addresses & txs.
    const dryRun = await deployCommunityActivation({
      rpcUrl: anvil.rpcUrl,
      directory,
      posts,
      communityKey,
      dryRun: true,
    });
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.communityId, expectedCommunityId);
    assert.equal(dryRun.capturePolicy.status, "dry-run");
    assert.equal(dryRun.learningRecords.status, "dry-run");
    assert.equal(dryRun.danceVerdicts.status, "dry-run");
    assert.equal(dryRun.transactions.length, 3);
    assert.ok(
      dryRun.transactions.every(
        (tx) => tx.to === CANONICAL_CREATE2_FACTORY && tx.value === "0",
      ),
    );
    assert.equal(
      await client.getCode({ address: dryRun.learningRecords.address }),
      undefined,
    );

    // 2. Execute Path B deployment BEFORE rev-1 registration.
    const deployed = await deployCommunityActivation({
      rpcUrl: anvil.rpcUrl,
      directory,
      posts,
      communityKey,
      dryRun: false,
      privateKey: adminKey,
    });
    assert.equal(deployed.dryRun, false);
    assert.equal(deployed.capturePolicy.status, "deployed");
    assert.equal(deployed.learningRecords.status, "deployed");
    assert.equal(deployed.danceVerdicts.status, "deployed");
    assert.equal(deployed.capturePolicy.address, dryRun.capturePolicy.address);
    assert.equal(deployed.learningRecords.address, dryRun.learningRecords.address);
    assert.equal(deployed.danceVerdicts.address, dryRun.danceVerdicts.address);
    assert.equal(deployed.learningRecords.admitted, false);
    assert.equal(deployed.danceVerdicts.admitted, false);
    assert.ok(deployed.source !== null);
    assert.equal(deployed.source.domain.communityId, expectedCommunityId);
    assert.equal(
      deployed.source.pin.learningRecords,
      deployed.learningRecords.address.toLowerCase(),
    );

    // A cached empty response for "latest" can survive deployment on 6343.
    // Only the symbolic code reads are stale. The numbered blocks and all
    // contract calls come from this same chain after deployment.
    const staleHead = createPublicClient({
      transport: custom({
        request({ method, params = [] }: { method: string; params?: unknown[] }) {
          if (method === "eth_getCode" && params[1] === "latest" &&
              String(params[0]).toLowerCase() !== CANONICAL_CREATE2_FACTORY.toLowerCase()) {
            return Promise.resolve("0x");
          }
          return anvil.rpc(method, params);
        },
      }, { retryCount: 0 }),
    });
    const observed = await deployCommunityActivation({
      client: staleHead,
      rpcUrl: anvil.rpcUrl,
      directory,
      posts,
      communityKey,
      dryRun: true,
    });
    assert.equal(observed.capturePolicy.status, "already-deployed");
    assert.equal(observed.learningRecords.status, "already-deployed");
    assert.equal(observed.danceVerdicts.status, "already-deployed");
    assert.equal(observed.danceVerdicts.sourceHash, deployed.danceVerdicts.sourceHash);

    // 3. Idempotent rerun sends zero transactions and verifies all getters.
    const rerun = await deployCommunityActivation({
      rpcUrl: anvil.rpcUrl,
      directory,
      posts,
      communityKey,
      dryRun: false,
      privateKey: adminKey,
    });
    assert.equal(rerun.capturePolicy.status, "already-deployed");
    assert.equal(rerun.learningRecords.status, "already-deployed");
    assert.equal(rerun.danceVerdicts.status, "already-deployed");
    assert.equal(rerun.capturePolicy.transactionHash, null);
    assert.equal(rerun.learningRecords.transactionHash, null);
    assert.equal(rerun.danceVerdicts.transactionHash, null);
    assert.equal(rerun.danceVerdicts.sourceHash, deployed.danceVerdicts.sourceHash);

    // 4. Mainnet refusal (chainId = 1).
    await assert.rejects(
      () =>
        deployCommunityActivation({
          rpcUrl: mainnetAnvil.rpcUrl,
          directory,
          posts,
          communityKey,
          dryRun: true,
        }),
      /activation_deploy_mainnet_refused/,
    );

    // 5. Fixture key refused on public (non-loopback) RPC URLs.
    assert.equal(isFixturePrivateKey(adminKey), true);
    assert.equal(
      isFixturePrivateKey(("0x" + "0".repeat(62) + "05") as Hex),
      true,
    );
    assert.equal(isLoopbackRpcUrl("https://carrot.megaeth.com/rpc"), false);
    assert.equal(isLoopbackRpcUrl(anvil.rpcUrl), true);
    await assert.rejects(
      () =>
        deployCommunityActivation({
          rpcUrl: "https://carrot.megaeth.com/rpc",
          directory,
          posts,
          communityKey,
          dryRun: false,
          privateKey: adminKey,
          client,
        }),
      /activation_deploy_fixture_key_refused/,
    );

    // 6. Tampered deployed bytecode refused on rerun.
    await anvil.rpc("anvil_setCode", [
      deployed.learningRecords.address,
      "0x600160005260206000f3",
    ]);
    await assert.rejects(
      () =>
        deployCommunityActivation({
          rpcUrl: anvil.rpcUrl,
          directory,
          posts,
          communityKey,
          dryRun: false,
          privateKey: adminKey,
        }),
      /learning_v5_runtime_mismatch/,
    );
  } finally {
    await anvil.close();
    await mainnetAnvil.close();
  }
});

test("/operator-signing community-activation batch validator and createWeb2Wallet.sendActivationBatch", async () => {
  const controller = controllerAccount.address.toLowerCase() as Address;
  const publisher = publisherAccount.address.toLowerCase() as Address;
  const directory = "0x1111111111111111111111111111111111111111" as Address;
  const learningRecords = "0x2222222222222222222222222222222222222222" as Address;
  const danceVerdicts = "0x3333333333333333333333333333333333333333" as Address;
  const communityKey = generatePreassignedCommunityKey();
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);
  const validFrom = 1_796_000_000n;
  const expiresAt = validFrom + BigInt(TEN_YEAR_OWNER_WINDOW_SECONDS);

  const call0Data = encodeFunctionData({
    abi: directoryV3Abi,
    functionName: "configureHostedCommunity",
    args: [
      communityId,
      1n,
      {
        controller,
        publisher,
        operatorPayments: zeroAddress,
        learningRecords,
        sha256Digest: hashText("rev2-config"),
        uri: "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
      },
      hashText("https://community.example"),
    ],
  }).toLowerCase() as Hex;

  const commandId = hashText("cmd-owner-1");
  const ownerCmd = danceCommand(
    { chainId: 6343n, verifier: danceVerdicts, communityId },
    "configureOwner",
    controller,
    commandId,
    {
      expectedOwnerEpoch: 0n,
      expectedConfigurationRevision: 2n,
      expectedController: controller,
      expectedPublisher: publisher,
      expectedLearningRecords: learningRecords,
      ownerWallet: controller,
      validFromSeconds: validFrom,
      expiresAtSeconds: expiresAt,
    },
  );

  const validBatch = {
    schema: "pirate.web2-community-activation-batch/1" as const,
    chainId: 6343 as const,
    communityId,
    calls: [
      { address: directory, data: call0Data, value: "0" as const },
      {
        address: danceVerdicts,
        data: ownerCmd.data.toLowerCase() as Hex,
        value: "0" as const,
      },
    ] as const,
  };

  // Valid batch accepted by both batch validator and popup window request validator.
  const validated = checkedCommunityActivationBatch(validBatch, controller);
  assert.equal(validated.calls.length, 2);
  const requestDigest = hashJson(validBatch);
  const channel = hashText("channel-1");
  const windowReq = checkedMossWindowRequest(
    {
      protocol: MOSS_WINDOW_PROTOCOL,
      kind: "request",
      channel,
      requestDigest,
      purpose: "community-activation",
      expectedController: controller,
      network: "testnet",
      data: validBatch,
    },
    "http://127.0.0.1:41234",
    "https://signing.example",
  );
  assert.equal(windowReq.purpose, "community-activation");

  // Rejects wrong chain, non-zero value, extra call (e.g. setGrader / grantReviewer), swapped calls, non-controller owner.
  assert.throws(
    () => checkedCommunityActivationBatch({ ...validBatch, chainId: 1 }, controller),
    /web2_wallet_request_invalid/,
  );
  assert.throws(
    () =>
      checkedCommunityActivationBatch(
        {
          ...validBatch,
          calls: [
            { ...validBatch.calls[0], value: "1" },
            validBatch.calls[1],
          ],
        },
        controller,
      ),
    /web2_wallet_request_invalid/,
  );
  const grantReviewerCmd = danceCommand(
    { chainId: 6343n, verifier: danceVerdicts, communityId },
    "grantReviewer",
    controller,
    hashText("cmd-grant-1"),
    {
      expectedOwnerEpoch: 1n,
      expectedConfigurationRevision: 2n,
      reviewerWallet: publisher,
      expectedReviewerEpoch: 0n,
      expiresAtSeconds: expiresAt,
    },
  );
  assert.throws(
    () =>
      checkedCommunityActivationBatch(
        {
          ...validBatch,
          calls: [
            validBatch.calls[0],
            validBatch.calls[1],
            { address: danceVerdicts, data: grantReviewerCmd.data.toLowerCase(), value: "0" },
          ],
        },
        controller,
      ),
    /web2_wallet_request_invalid/,
  );
  assert.throws(
    () =>
      checkedCommunityActivationBatch(
        {
          ...validBatch,
          calls: [
            validBatch.calls[0],
            { address: danceVerdicts, data: grantReviewerCmd.data.toLowerCase(), value: "0" },
          ],
        },
        controller,
      ),
    /web2_wallet_activation_selector_invalid/,
  );
  assert.throws(
    () =>
      checkedCommunityActivationBatch(
        {
          ...validBatch,
          calls: [validBatch.calls[1], validBatch.calls[0]],
        },
        controller,
      ),
    /web2_wallet_activation_selector_invalid/,
  );
  const setGraderData = encodeFunctionData({
    abi: learningResultsV5Abi,
    functionName: "setGrader",
    args: [publisher, 1, true, 0n],
  }).toLowerCase() as Hex;
  assert.throws(
    () =>
      checkedCommunityActivationBatch(
        {
          ...validBatch,
          calls: [
            validBatch.calls[0],
            { address: learningRecords, data: setGraderData, value: "0" },
          ],
        },
        controller,
      ),
    /web2_wallet_activation_selector_invalid/,
  );

  // Different ownerWallet !== controller refused under D1.
  const wrongOwnerCmd = danceCommand(
    { chainId: 6343n, verifier: danceVerdicts, communityId },
    "configureOwner",
    controller,
    hashText("cmd-wrong-owner"),
    {
      expectedOwnerEpoch: 0n,
      expectedConfigurationRevision: 2n,
      expectedController: controller,
      expectedPublisher: publisher,
      expectedLearningRecords: learningRecords,
      ownerWallet: publisher,
      validFromSeconds: validFrom,
      expiresAtSeconds: expiresAt,
    },
  );
  assert.throws(
    () =>
      checkedCommunityActivationBatch(
        {
          ...validBatch,
          calls: [
            validBatch.calls[0],
            { address: danceVerdicts, data: wrongOwnerCmd.data.toLowerCase(), value: "0" },
          ],
        },
        controller,
      ),
    /web2_wallet_request_invalid/,
  );

  // createWeb2Wallet.sendActivationBatch sends exact 2-call batch via mega.callContract.
  const txHash = hashText("batch-tx-1");
  let capturedCalls: unknown = null;
  const wallet = createWeb2Wallet(async () => ({
    initialise: async () => undefined,
    connect: async () => ({ address: controller, network: "testnet" }),
    signData: async () => ({ status: "cancelled" }),
    callContract: async (calls) => {
      capturedCalls = calls;
      return { status: "approved", receipt: { transactionHash: txHash } };
    },
  }));
  const res = await wallet.sendActivationBatch!({
    expectedController: controller,
    requestDigest,
    data: validBatch,
  });
  assert.deepEqual(res, { status: "success", transactionHash: txHash });
  assert.deepEqual(capturedCalls, [
    { address: directory, data: call0Data, value: "0" },
    { address: danceVerdicts, data: ownerCmd.data.toLowerCase(), value: "0" },
  ]);

  // A refusal in MOSS is reported as that, also when MOSS signs out with it.
  let signedOut = false;
  const refused = createWeb2Wallet(async () => ({
    initialise: async () => undefined,
    connect: async () => (signedOut ? { status: "disconnected", network: "testnet" } : { address: controller, network: "testnet" }),
    signData: async () => ({ status: "cancelled" }),
    callContract: async () => {
      signedOut = true;
      return { status: "cancelled" };
    },
  }));
  assert.deepEqual(await refused.sendActivationBatch!({ expectedController: controller, requestDigest, data: validBatch }),
    { status: "cancelled" });
});

test("preassigned communityKey: consumed at prepare and refused if already registered", async () => {
  const anvil = await startAnvil(CHAIN_ID);
  const dir1 = await mkdtemp(join(tmpdir(), "web2-preassigned-free-"));
  const dir2 = await mkdtemp(join(tmpdir(), "web2-preassigned-taken-"));
  try {
    const safeTransport = http(anvil.rpcUrl, {
      retryCount: 0,
      fetchFn: async (url, init) => {
        if (init?.body && typeof init.body === "string" && init.body.includes('"safe"')) {
          return fetch(url, {
            ...init,
            body: init.body.replaceAll('"safe"', '"latest"'),
          });
        }
        return fetch(url, init);
      },
    });
    const client = createPublicClient({ chain: chainDef, transport: safeTransport });
    const adminWallet = createWalletClient({
      chain: chainDef,
      transport: safeTransport,
      account: adminAccount,
    });
    const registrarWallet = createWalletClient({
      chain: chainDef,
      transport: safeTransport,
      account: registrarAccount,
    });
    const dirArt = await loadFoundryArtifact(
      "out/CommunityDirectoryV3.sol/CommunityDirectoryV3.json",
    );
    const postsArt = await loadFoundryArtifact(
      "out/CommunityPostsV1.sol/CommunityPostsV1.json",
    );
    const dirReceipt = await client.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({
        abi: dirArt.abi,
        bytecode: dirArt.bytecode,
        args: [adminAccount.address],
      }),
    });
    const directory = dirReceipt.contractAddress!.toLowerCase() as Address;
    const postsReceipt = await client.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({
        abi: postsArt.abi,
        bytecode: postsArt.bytecode,
        args: [directory],
      }),
    });
    const posts = postsReceipt.contractAddress!.toLowerCase() as Address;
    const blockNow = (await client.getBlock({ blockTag: "latest" })).timestamp;
    assert.equal(
      (
        await client.waitForTransactionReceipt({
          hash: await adminWallet.writeContract({
            address: directory,
            abi: dirArt.abi,
            functionName: "configureRegistrar",
            args: [registrarAccount.address, blockNow + 86_400n, 10n, 0n],
          }),
        })
      ).status,
      "success",
    );
    const dirCodeHash = keccak256((await client.getCode({ address: directory }))!);
    const postsCodeHash = keccak256((await client.getCode({ address: posts }))!);

    const preassigned = generatePreassignedCommunityKey();
    const expectedCommunityId = directoryInstanceId(CHAIN_ID, preassigned);
    const notice = "Testnet pilot notice.";
    const hostedPolicy: HostedPolicy = {
      schema: "pirate.hosted-enrollment-policy/1",
      pilotId: "preassigned-test",
      serviceOrigin: "https://hosted.example",
      deployment: {
        schema: "pirate.web2-directory/3",
        chainId: CHAIN_ID,
        directory,
        directoryCodeHash: dirCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "a".repeat(40),
        deploymentBlock: dirReceipt.blockNumber,
      },
      registrar: registrarAccount.address.toLowerCase() as Address,
      funder: adminAccount.address.toLowerCase() as Address,
      registrarRevision: "1",
      noticeSha256: hashText(notice),
      inviteMaxSeconds: 3600,
      challengeSeconds: 1800,
      maxSafeBlockAgeSeconds: 600,
      broadcastRetrySeconds: 10,
      maxBroadcastAttempts: 3,
      registrationGas: "3000000",
      topupGas: "50000",
      maxFeePerGas: "1000000",
      maxPriorityFeePerGas: "1",
      extraFeeCeiling: "0",
      extraFeeField: "none",
      globalCeiling: "1000000000000000000",
      communityCeiling: "100000000000000000",
      recipientCeiling: "100000000000000000",
      controllerInitialWei: "0",
      publisherInitialWei: "0",
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const fakeSpeech = {
      status: async () => ({
        generation: 1,
        savedAt: nowSec,
        check: { checkedAt: nowSec },
        observation: { outcome: "ok" as const, observedAt: nowSec },
        definitiveObservation: { outcome: "ok" as const, observedAt: nowSec },
      }),
      save: async () => {
        throw new Error("unused");
      },
      check: async () => {
        throw new Error("unused");
      },
      reconcile: async () => {
        throw new Error("unused");
      },
      withApiKey: async () => {
        throw new Error("unused");
      },
      dispose: () => {},
    };
    const publisherProof = {
      selected: async () => ({
        address: publisherAccount.address.toLowerCase() as Address,
        custodyBindingDigest: hashText("custody-1"),
      }),
      signEnrollment: async () => {
        throw new Error("unused");
      },
    };
    const hostedTransport: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      assert.equal(url.pathname, "/api/hosted-enrollment/prepare");
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
        profile: ReturnType<typeof web2ProfileDocument>;
        config: Parameters<typeof prepareWeb2Registration>[1];
        uri: string;
      };
      const plan = prepareWeb2Registration(
        parseWeb2ProfileDocument(reqBody.profile),
        reqBody.config,
        reqBody.uri,
        hostedPolicy.registrar,
        BigInt(hostedPolicy.registrarRevision),
      );
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: hashText("enroll-preassigned-1"),
        inviteId: null,
        allowanceId: null,
        expiresAt: nowSec + 1800,
        policyHash: policyHash(hostedPolicy),
        noticeSha256: hostedPolicy.noticeSha256,
        plan,
      };
      const typedData = JSON.parse(
        JSON.stringify(enrollmentTypedData(enrollment), (_k, v) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      );
      return new Response(
        JSON.stringify({
          schema: "pirate.hosted-enrollment/1",
          enrollmentId: enrollment.id,
          expiresAt: enrollment.expiresAt,
          typedData,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const commonInputs = {
      policy: hostedPolicy,
      notice,
      deployment: {
        postingPeriod: "weekly-v1",
        rpcUrl: "https://rpc.example",
        ipfsGateways: ["https://ipfs.example"],
        managedOrigin: "https://managed.example",
        posts: {
          address: posts,
          runtimeCodeHash: postsCodeHash,
          deploymentBlock: String(postsReceipt.blockNumber),
        },
        freshness: { maxSafeBlockAgeSeconds: "120" },
      },
      configuration: {
        operatorPayments: zeroAddress,
        signingKeyId: "pub-1",
        policies: {
          admission: {
            version: UNREGISTERED_OWNER_POLICY_VERSION,
            sha256: UNREGISTERED_OWNER_POLICY_HASH,
          },
          moderationSigner: publisherAccount.address.toLowerCase() as Address,
        },
      },
      pinConfiguration: async () => {},
      publisherProof,
      speechCredential: fakeSpeech as unknown as Parameters<typeof createWeb2Setup>[1]["speechCredential"],
      transport: hostedTransport,
      clock: () => nowSec,
    };

    // 1. Fresh preassigned key succeeds against live Anvil directory check.
    await mkdir(join(dir1, "dns"), { recursive: true, mode: 0o700 });
    let dns1Txt: string | undefined;
    const dns1 = await createWeb2DnsSetup({
      directory: join(dir1, "dns"),
      serverIpv4: "203.0.113.10",
      resolver: {
        resolveTxt: async () => [[dns1Txt!]],
        resolve4: async () => ["203.0.113.10"],
        resolve6: async () => [],
      },
    });
    await dns1.select({ name: "Preassigned Community", hostname: "preassigned.example" });
    dns1Txt = dns1.snapshot().challenge!.value;
    await dns1.check();

    const setupFree = await createWeb2Setup(dir1, {
      ...commonInputs,
      dns: dns1,
      preassignedCommunityKey: preassigned,
      publishing: {
        chain: {
          client,
          send: async () => new Response("not found", { status: 404 }),
          now: () => BigInt(nowSec),
          maxSafeBlockAgeSeconds: 120n,
          deployment: {
            ...hostedPolicy.deployment,
            deploymentBlock: String(hostedPolicy.deployment.deploymentBlock),
          },
          registrar: hostedPolicy.registrar,
          registrarRevision: 1n,
        },
        grants: {
          prepare: async () => {
            throw new Error("unused");
          },
          attach: async () => {
            throw new Error("unused");
          },
          reconcile: async () => {
            throw new Error("unused");
          },
        },
      },
    });
    const prepared = await setupFree.send("prepare", {
      revision: setupFree.snapshot().revision,
      controller: controllerAccount.address.toLowerCase(),
      publisher: publisherAccount.address.toLowerCase(),
      noticeAccepted: true,
    });
    assert.equal(prepared.selection?.communityId, expectedCommunityId);

    // 2. Register that exact preassigned key on Anvil, then verify a fresh
    //    Wizard using publishing.chain.client refuses with 409 already_registered!
    const registeredConfig = {
      schema: "pirate.community-config/4" as const,
      chainId: CHAIN_ID,
      directory,
      communityKey: preassigned,
      communityId: expectedCommunityId,
      installationId: hashText("inst-taken"),
      controller: controllerAccount.address.toLowerCase() as Address,
      publisher: publisherAccount.address.toLowerCase() as Address,
      configurationRevision: 1,
      postsContract: posts,
      operatorPayments: zeroAddress,
      learningRecords: zeroAddress,
      app: { label: "Taken Community", origin: "https://taken.example" },
      feed: { signingKeyId: "pub-1", endpoint: "https://taken.example/api/feed" },
      policies: commonInputs.configuration.policies,
      publisherRevocations: [],
    };
    const regPin = await preparePin(
      new TextEncoder().encode(canonical(registeredConfig)),
      "application/json",
    );
    const regProfile = web2ProfileDocument({
      ...hostedPolicy.deployment,
      communityKey: preassigned,
      communityId: expectedCommunityId,
      installationId: registeredConfig.installationId,
    });
    const regPlan = prepareWeb2Registration(
      parseWeb2ProfileDocument(regProfile),
      registeredConfig,
      regPin.uri,
      hostedPolicy.registrar,
      1n,
    );
    assert.equal(
      (
        await client.waitForTransactionReceipt({
          hash: await registrarWallet.sendTransaction({
            to: directory,
            data: regPlan.data,
            type: "eip1559",
          }),
        })
      ).status,
      "success",
    );

    await mkdir(join(dir2, "dns"), { recursive: true, mode: 0o700 });
    let dns2Txt: string | undefined;
    const dns2 = await createWeb2DnsSetup({
      directory: join(dir2, "dns"),
      serverIpv4: "203.0.113.10",
      resolver: {
        resolveTxt: async () => [[dns2Txt!]],
        resolve4: async () => ["203.0.113.10"],
        resolve6: async () => [],
      },
    });
    await dns2.select({ name: "Taken Community", hostname: "taken.example" });
    dns2Txt = dns2.snapshot().challenge!.value;
    await dns2.check();

    const setupTaken = await createWeb2Setup(dir2, {
      ...commonInputs,
      dns: dns2,
      preassignedCommunityKey: preassigned,
      publishing: {
        chain: {
          client,
          send: async () => new Response("not found", { status: 404 }),
          now: () => BigInt(nowSec),
          maxSafeBlockAgeSeconds: 120n,
          deployment: {
            ...hostedPolicy.deployment,
            deploymentBlock: String(hostedPolicy.deployment.deploymentBlock),
          },
          registrar: hostedPolicy.registrar,
          registrarRevision: 1n,
        },
        grants: {
          prepare: async () => {
            throw new Error("unused");
          },
          attach: async () => {
            throw new Error("unused");
          },
          reconcile: async () => {
            throw new Error("unused");
          },
        },
      },
    });
    await assert.rejects(
      () =>
        setupTaken.send("prepare", {
          revision: setupTaken.snapshot().revision,
          controller: controllerAccount.address.toLowerCase(),
          publisher: publisherAccount.address.toLowerCase(),
          noticeAccepted: true,
        }),
      /web2_preassigned_community_already_registered/,
    );
  } finally {
    await anvil.close();
    await rm(dir1, { recursive: true, force: true });
    await rm(dir2, { recursive: true, force: true });
  }
});

test("golden signed-graph digest unchanged without privatePracticeTemplate and managed-key-channel private-practice-activation admission", async () => {
  const work = await mkdtemp(join("/tmp", "web2-golden-digest-"));
  const anvil = await startAnvil(CHAIN_ID);
  let keyAgent: Awaited<ReturnType<typeof startManagedKeyAgent>> | undefined;
  let lease: Awaited<ReturnType<typeof acquireOperation>> | undefined;
  let sockSrv: ReturnType<typeof createNetServer> | undefined;
  try {
    // Deploy minimal real Directory + Posts on Anvil and register rev 1.
    const safeTransport = http(anvil.rpcUrl, {
      retryCount: 0,
      fetchFn: async (url, init) => {
        if (init?.body && typeof init.body === "string" && init.body.includes('"safe"')) {
          return fetch(url, {
            ...init,
            body: init.body.replaceAll('"safe"', '"latest"'),
          });
        }
        return fetch(url, init);
      },
    });
    const client = createPublicClient({ chain: chainDef, transport: safeTransport });
    const adminWallet = createWalletClient({
      chain: chainDef,
      transport: safeTransport,
      account: adminAccount,
    });
    const registrarWallet = createWalletClient({
      chain: chainDef,
      transport: safeTransport,
      account: registrarAccount,
    });
    const dirArt = await loadFoundryArtifact(
      "out/CommunityDirectoryV3.sol/CommunityDirectoryV3.json",
    );
    const postsArt = await loadFoundryArtifact(
      "out/CommunityPostsV1.sol/CommunityPostsV1.json",
    );
    const dirReceipt = await client.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({
        abi: dirArt.abi,
        bytecode: dirArt.bytecode,
        args: [adminAccount.address],
      }),
    });
    const directory = dirReceipt.contractAddress!.toLowerCase() as Address;
    const postsReceipt = await client.waitForTransactionReceipt({
      hash: await adminWallet.deployContract({
        abi: postsArt.abi,
        bytecode: postsArt.bytecode,
        args: [directory],
      }),
    });
    const posts = postsReceipt.contractAddress!.toLowerCase() as Address;
    const blockNow = (await client.getBlock({ blockTag: "latest" })).timestamp;
    const regConfigReceipt = await client.waitForTransactionReceipt({
      hash: await adminWallet.writeContract({
        address: directory,
        abi: dirArt.abi,
        functionName: "configureRegistrar",
        args: [registrarAccount.address, blockNow + 86_400n, 10n, 0n],
      }),
    });
    assert.equal(regConfigReceipt.status, "success");

    const dirCodeHash = keccak256((await client.getCode({ address: directory }))!);
    const postsCodeHash = keccak256((await client.getCode({ address: posts }))!);

    const communityKey =
      "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
    const installationId =
      "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex;
    const communityId = directoryInstanceId(CHAIN_ID, communityKey);
    const origin = "https://golden.web2.example";
    const configRev1 = {
      schema: "pirate.community-config/4" as const,
      chainId: CHAIN_ID,
      directory,
      communityKey,
      communityId,
      installationId,
      controller: controllerAccount.address.toLowerCase() as Address,
      publisher: publisherAccount.address.toLowerCase() as Address,
      configurationRevision: 1,
      postsContract: posts,
      operatorPayments: zeroAddress,
      learningRecords: zeroAddress,
      app: { label: "Golden Community", origin },
      feed: { signingKeyId: "pub-1", endpoint: `${origin}/api/feed` },
      policies: {
        admission: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
        moderationSigner: publisherAccount.address.toLowerCase() as Address,
      },
      publisherRevocations: [],
    };
    const rev1Bytes = new TextEncoder().encode(canonical(configRev1));
    const rev1Pin = await preparePin(rev1Bytes, "application/json");
    const directoryProfile = web2ProfileDocument({
      schema: "pirate.web2-directory/3",
      chainId: CHAIN_ID,
      directory,
      directoryCodeHash: dirCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "a".repeat(40),
      deploymentBlock: dirReceipt.blockNumber,
      communityKey,
      communityId,
      installationId,
    });
    const regPlan = prepareWeb2Registration(
      parseWeb2ProfileDocument(directoryProfile),
      configRev1,
      rev1Pin.uri,
      registrarAccount.address.toLowerCase() as Address,
      1n,
    );
    const regTx = await registrarWallet.sendTransaction({
      to: directory,
      data: regPlan.data,
      type: "eip1559",
    });
    const regReceipt = await client.waitForTransactionReceipt({ hash: regTx });
    assert.equal(regReceipt.status, "success");
    for (let i = 0; i < 4; i++) await anvil.rpc("evm_mine", []);

    const draft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: "Golden Community",
      origin,
      deployment: {
        schema: "pirate.community-deployment/2",
        name: "Golden Community",
        origin,
        planId: regPlan.commitment.slice(2),
        postingPeriod: "weekly-v1",
        rpcUrl: "https://rpc.example",
        ipfsGateways: ["https://ipfs.example"],
        managedOrigin: "https://managed.example",
        posts: {
          address: posts,
          runtimeCodeHash: postsCodeHash,
          deploymentBlock: String(postsReceipt.blockNumber),
        },
        freshness: { maxSafeBlockAgeSeconds: "120" },
        directoryProfile,
      },
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: hashText("golden-enrollment"),
        communityId,
        installationId,
        profile: directoryProfile,
        configurationUri: rev1Pin.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: regTx,
            receipt: {
              transactionHash: regTx,
              blockNumber: String(regReceipt.blockNumber),
              blockHash: regReceipt.blockHash,
            },
          },
        ],
      },
      configuration: configRev1,
    });

    // Build minimal immutable release root so createWeb2RuntimeBinder verifies it cleanly.
    const releaseRoot = join(work, "release");
    await mkdir(join(releaseRoot, "toolchain/node_modules/tsx/dist"), {
      recursive: true,
    });
    await mkdir(join(releaseRoot, "source/deploy/linux"), { recursive: true });
    await mkdir(join(releaseRoot, "source/packages/community"), {
      recursive: true,
    });
    await mkdir(join(releaseRoot, "source/services"), { recursive: true });
    await mkdir(join(releaseRoot, "wizard"), { recursive: true });
    const requiredFiles: Record<string, string> = {
      "toolchain/node": "#!/bin/sh\n",
      "toolchain/node_modules/tsx/package.json": JSON.stringify({
        name: "tsx",
        version: "4.20.6",
      }),
      "toolchain/node_modules/tsx/dist/loader.mjs": "export {};\n",
      "source/backend.ts": "export {};\n",
      "source/package.json": JSON.stringify({ type: "module" }),
      "source/deploy/linux/local-install-main.ts": "export {};\n",
      "source/deploy/linux/local-installation.ts": "export {};\n",
      "source/deploy/linux/web2-local-installation.ts": "export {};\n",
      "source/deploy/linux/web2-launch.ts": "export {};\n",
      "source/deploy/linux/web2-service.ts": "export {};\n",
      "source/deploy/linux/web2-runtime-binding.ts": "export {};\n",
      "source/packages/community/web2-native-business-binding.ts": "export {};\n",
      "source/services/community-application.ts": "export {};\n",
      "source/services/linux-community.ts": "export {};\n",
      "wizard/index.html": "<!doctype html>\n",
      "application.mjs": "export default {};\n",
      "queue.mjs": "export default {};\n",
      "maintenance.mjs": "export default {};\n",
      "database.worker.js": "export default {};\n",
      "bucket.worker.js": "export default {};\n",
      "object-entry.worker.js": "export default {};\n",
      "shared.worker.js": "export default {};\n",
      "zod.worker.js": "export default {};\n",
      "assets.worker.mjs": "export default {};\n",
      "asset-index.json": "{}\n",
      "egress-policy.worker.mjs": "export default {};\n",
      "deny.worker.mjs": "export default {};\n",
      "full-gateway.worker.mjs": "export default {};\n",
      "full-startup.worker.mjs": "export default {};\n",
      "selected-handler-observer.worker.mjs": "export default {};\n",
      "maintenance.bootstrap.mjs": "export default {};\n",
      "cold-reconcile.worker.mjs": "export default {};\n",
      "operator.mjs": "export default {};\n",
      "dance-renderer.mjs": "export default {};\n",
      workerd: "workerd-placeholder\n",
      "workerd.capnp": "# capnp\n",
      "full-launch.mjs": "export {};\n",
      "migration-plan.json": "[]\n",
    };
    const files: Record<string, string> = {};
    const sourceHashes: Record<string, string> = {};
    for (const [rel, content] of Object.entries(requiredFiles)) {
      const full = join(releaseRoot, rel);
      await writeFile(full, content, { mode: 0o444 });
      const sha = createHash("sha256").update(content).digest("hex");
      files[rel] = sha;
      if (rel.startsWith("source/")) sourceHashes[rel.slice(7)] = sha;
    }
    // Make release directories read-only (immutable release invariant).
    const { chmod } = await import("node:fs/promises");
    for (const dir of [
      "toolchain/node_modules/tsx/dist",
      "toolchain/node_modules/tsx",
      "toolchain/node_modules",
      "toolchain",
      "source/deploy/linux",
      "source/deploy",
      "source/packages/community",
      "source/packages",
      "source/services",
      "source",
      "wizard",
      "",
    ]) {
      await chmod(join(releaseRoot, dir), 0o555);
    }

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const trust = {
      keyId: createHash("sha256")
        .update(publicKey.export({ format: "der", type: "spki" }))
        .digest("hex"),
      spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };
    const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });

    const bootstrapBody: Web2BootstrapRelease = {
      schema: "pirate.linux-web2-bootstrap-release/1",
      sourceHead: "a".repeat(40),
      sourceTree: "b".repeat(40),
      root: await realpath(releaseRoot),
      sourceRoot: join(await realpath(releaseRoot), "source"),
      execution: {
        node: "toolchain/node",
        nodeSha256: files["toolchain/node"]!,
        nodeVersion: "v24.18.1",
        loader: "toolchain/node_modules/tsx/dist/loader.mjs",
        tsxVersion: "4.20.6",
        backend: "source/backend.ts",
      },
      files,
      sourceHashes,
      artifactDigest: "0x" + canonicalDigest(files),
      sourceDigest: "0x" + canonicalDigest(sourceHashes),
      imageId: "sha256:" + "c".repeat(64),
    };
    const signedBootstrap = signRecord(bootstrapBody, trust, pkcs8);

    const stateBase = join(work, "state");
    const runtimeBase = join(work, "runtime");
    const dockerConfig = join(work, "docker-cfg");
    const dockerResources = join(work, "docker-res");
    const dockerOut = join(work, "docker-out");
    const maintDir = join(work, "maint");
    const leaseDir = join(work, "lease");
    const wizardDir = join(work, "wizard");
    for (const d of [
      stateBase,
      runtimeBase,
      dockerConfig,
      dockerResources,
      dockerOut,
      maintDir,
      leaseDir,
      wizardDir,
      join(stateBase, "bind-a"),
      join(stateBase, "bind-b"),
      join(stateBase, "admission-a"),
      join(stateBase, "admission-b"),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }
    const dockerSock = join(runtimeBase, "docker.sock");
    sockSrv = createNetServer();
    await new Promise<void>((resolve) => sockSrv!.listen(dockerSock, resolve));
    const dockerSockReal = await realpath(dockerSock);
    const fakeDocker = join(work, "fake-docker.mjs");
    const daemonId = "golden-daemon-1";
    await writeFile(
      fakeDocker,
      `#!${process.execPath}
import { hostname } from "node:os";
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: ${JSON.stringify(daemonId)}, Name: hostname(), OSType: "linux", Architecture: "x86_64",
    ServerVersion: "27.0.0", KernelVersion: "6.8.0", Driver: "overlay2", CgroupVersion: "2"
  }));
} else { process.stdout.write(""); }
`,
      { mode: 0o700 },
    );
    const fakeDockerReal = await realpath(fakeDocker);
    const fakeDockerSha = createHash("sha256")
      .update(await readFile(fakeDockerReal))
      .digest("hex");
    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostInstallationId = "golden-install-1";
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId: hostInstallationId,
      stateRoot: stateBase,
    });
    const durableScope = "d".repeat(64);
    const makePolicy = (
      bindDir: string,
      admissionFile: string,
      extra?: Partial<Web2RuntimeBindingPolicy>,
    ): Web2RuntimeBindingPolicy => ({
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrapBody.artifactDigest,
      bootstrapSourceDigest: bootstrapBody.sourceDigest,
      installationId: hostInstallationId,
      generation: 1,
      issuedAt: 1_700_000_000_000,
      expiresAt: 2_500_000_000_000,
      origin,
      hostFingerprint,
      graph: {
        installationId: hostInstallationId,
        durableScope,
        releaseRoot: bootstrapBody.root,
        schemaPath: join(bootstrapBody.root, "workerd.capnp"),
        stateRoots: {
          configuration: bindDir,
          database: join(stateBase, "db"),
          objects: join(stateBase, "obj"),
          jobs: join(stateBase, "jobs"),
          scheduler: join(stateBase, "sched"),
          readiness: join(stateBase, "ready"),
        },
        socket: join(runtimeBase, "control.sock"),
        applicationBindings: [],
        actors: [],
        requiredRoles: [
          "application",
          "database",
          "objects",
          "jobs",
          "scheduler",
          "assets",
        ],
        queueConfiguration: { scope: durableScope },
        maintenanceConfiguration: { scope: durableScope },
        allowedOrigins: [origin],
        secretBindings: [],
        listenAddress: "127.0.0.1:18443",
        tls: {
          keyFile: join(stateBase, "tls.key"),
          certificateFile: join(stateBase, "tls.crt"),
        },
        migrationPlanFile: join(bootstrapBody.root, "migration-plan.json"),
        probePlanFile: join(stateBase, "probe.json"),
        readbackKeyFile: join(stateBase, "readback.key"),
      },
      target: {
        installationId: hostInstallationId,
        daemonId,
        docker: fakeDockerReal,
        dockerSha256: fakeDockerSha,
        socket: dockerSockReal,
        dockerConfig,
        stateRoot: stateBase,
        resourceDirectory: dockerResources,
        outputDirectory: dockerOut,
        cwd: work,
        environment: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", TZ: "UTC" },
        maintenanceDirectory: maintDir,
        allowedReadOnlyRoots: [bootstrapBody.root],
        allowedWritableRoots: [stateBase, runtimeBase],
        hostWriters: [],
        containers: [
          {
            key: "application",
            name: "golden-app",
            imageId: bootstrapBody.imageId,
            configurationDigest: "a".repeat(64),
            ingress: true,
            user: "1000:1000",
            roles: ["application"],
            network: "bridge",
            argv: [
              join(bootstrapBody.root, "toolchain/node"),
              join(bootstrapBody.root, "full-launch.mjs"),
              join(bindDir, "web2-launch.json"),
            ],
            ports: [{ ip: "127.0.0.1", host: 18443, container: 18443 }],
            mounts: [
              { source: stateBase, target: stateBase, readOnly: false },
              { source: runtimeBase, target: runtimeBase, readOnly: false },
            ],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: "https://127.0.0.1:18443",
        upstreamServerName: "golden.web2.example",
        upstreamCaFile: join(stateBase, "ca.crt"),
        upstreamCaSha256: "e".repeat(64),
        executable: "/usr/bin/caddy",
        executableSha256: "f".repeat(64),
        configurationFile: join(stateBase, "Caddyfile"),
        dataDirectory: join(stateBase, "caddy"),
        httpPort: 18080,
        httpsPort: 18444,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: admissionFile,
      bindingDirectory: bindDir,
      nativeRuntimeDirectory: runtimeBase,
      ...extra,
    });

    const selfIdentity = await processIdentity(process.pid);
    assert.ok(selfIdentity);
    lease = await acquireOperation(
      leaseDir,
      "golden-op-1",
      hostInstallationId,
      { kind: "golden-digest-test" },
      selfIdentity.pidNamespace,
    );

    const ipfsSend = async (request: Request) => {
      if (request.url.includes(rev1Pin.uri.slice("ipfs://".length))) {
        return new Response(rev1Bytes, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const {
      communityId: _cid,
      communityKey: _ckey,
      installationId: _iid,
      ...dirDeployment
    } = directoryProfile;
    const chain = {
      client,
      send: ipfsSend,
      now: () => BigInt(Math.floor(Date.now() / 1000) + 10),
      maxSafeBlockAgeSeconds: 120n,
      deployment: dirDeployment,
      registrar: registrarAccount.address.toLowerCase() as Address,
      registrarRevision: 1n,
    };

    // 1. Bind WITHOUT privatePracticeTemplate (baseline golden signed graph).
    const policyA = makePolicy(
      join(stateBase, "bind-a"),
      join(stateBase, "admission-a/web2-host-admission.json"),
    );
    const binderA = await createWeb2RuntimeBinder(
      {
        bootstrap: signedBootstrap,
        trust,
        policy: signRecord(policyA, trust, pkcs8),
        lease,
        chain,
        now: () => 1_800_000_000_000,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
    );
    const hostA = await binderA.bind(draft);
    const graphA = verifyRecord(hostA.release, trust).graph;

    // Normalize the one per-binder config dir path so we compare pure graph structure!
    const normalizedA = {
      ...graphA,
      stateRoots: { ...graphA.stateRoots, configuration: "<bind>" },
    };
    const renderedA = renderFullNativeConfig(
      normalizedA,
      "serve",
      "1".repeat(64),
      undefined,
      normalizedA.socket,
      true,
      false,
      false,
    );
    const goldenDigestA = canonicalDigest({
      graph: normalizedA,
      capnp: renderedA,
    });

    // 2. Bind WITH preassignedCommunityKey + privatePracticeTemplate:
    //    rev-1 emitted signed graph MUST remain byte-for-byte identical!
    const learningAddr = "0x4444444444444444444444444444444444444444" as Address;
    const danceAddr = "0x5555555555555555555555555555555555555555" as Address;
    const captureAddr = "0x6666666666666666666666666666666666666666" as Address;
    const template: Web2PrivatePracticePolicySelection = {
      schema: "pirate.web2-private-practice-policy/1",
      learning: {
        study: true,
        karaoke: true,
        contract: learningAddr,
        releaseHash: digest({ release: "golden-test" }),
        speechAdmission: {
          keyGeneration: "gen-1",
          dailyUnits: 50,
          websiteStudyReservedUnits: 10,
          telegramTrialUnits: 0,
        },
        speechBudget: { service: "operator", className: "SpeechBudget" },
        karaokeOperator: {
          service: "operator",
          stateRoot: join(stateBase, "operator"),
          address: controllerAccount.address.toLowerCase() as Address,
          issuerAddress: publisherAccount.address.toLowerCase() as Address,
          communityAddress: controllerAccount.address.toLowerCase() as Address,
          paymentChainId: 6343,
          signatureChainId: 6343,
          paymentToken: "0x0000000000000000000000000000000000000001" as Address,
          rpcUrl: "https://rpc.example",
          signerKeyFile: join(stateBase, "karaoke.key"),
          operatorKeyFile: join(stateBase, "operator.key"),
          quoteValidFrom: 1_700_000_000,
          quoteValidUntil: 2_000_000_000,
        },
      },
      dance: {
        policy: {
          version: "pirate.dance-private-policy/2",
          configurationRevision: 2,
          rulesEpoch: 0,
          mediaEpoch: 0,
          captureTtlMs: 600_000,
          consent: {
            version: "private-review-v2",
            termsHash: hashText("Private practice and review terms."),
            publicityPolicyHash: hashText("unit-publicity/2"),
            text: "Private practice and review terms.",
            admission: "admitted",
          },
          rulesDocument: "private-rules-v2",
          rubricText: "Stay on rhythm for the 7-second interval.",
          mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
        },
        source: (() => {
          const domain = {
            chainId: 6343n,
            verifier: danceAddr,
            communityId,
          };
          const pin = {
            directory,
            directoryRuntimeHash: dirCodeHash,
            learningRecords: learningAddr,
            learningRecordsRuntimeHash: hashText("lr-runtime"),
            posts,
            postsRuntimeHash: postsCodeHash,
            executionRule: keccak256(
              stringToHex("directory-current-publisher/1"),
            ),
            deploymentBlock: 10n,
            runtimeCodeHash: hashText("dv-runtime"),
          };
          return {
            schema: "pirate.dance-canonical-source/2" as const,
            domain: { chainId: "6343", verifier: danceAddr, communityId },
            pin: {
              ...pin,
              deploymentBlock: "10",
            },
            sourceHash: danceSourceHash(domain, pin),
            capturePolicy: captureAddr,
            capturePolicyRuntimeHash: hashText("cp-runtime"),
          };
        })(),
        rendererService: "dance-renderer",
        rendererStateRoot: join(stateBase, "dance-renderer"),
        publisherKeyFile: join(stateBase, "dance-pub.key"),
      },
    };
    const policyB = makePolicy(
      join(stateBase, "bind-b"),
      join(stateBase, "admission-b/web2-host-admission.json"),
      {
        preassignedCommunityKey: communityKey,
        privatePracticeTemplate: template,
      },
    );
    const signedPolicyB = signRecord(policyB, trust, pkcs8);
    const binderB = await createWeb2RuntimeBinder(
      {
        bootstrap: signedBootstrap,
        trust,
        policy: signedPolicyB,
        lease,
        chain,
        now: () => 1_800_000_000_000,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
    );
    const hostB = await binderB.bind(draft);
    const graphB = verifyRecord(hostB.release, trust).graph;
    const normalizedB = {
      ...graphB,
      stateRoots: { ...graphB.stateRoots, configuration: "<bind>" },
    };
    const renderedB = renderFullNativeConfig(
      normalizedB,
      "serve",
      "1".repeat(64),
      undefined,
      normalizedB.socket,
      true,
      false,
      false,
    );
    const digestB = canonicalDigest({ graph: normalizedB, capnp: renderedB });
    assert.equal(
      digestB,
      goldenDigestA,
      "Rev-1 signed graph must remain byte-for-byte identical when privatePracticeTemplate is carried in host policy",
    );
    assert.equal(
      canonicalDigest(web2ApplicationReleaseBody(verifyRecord(hostA.release, trust))),
      canonicalDigest(web2ApplicationReleaseBody(verifyRecord(hostB.release, trust))),
    );

    // 3. Managed key agent "private-practice-activation" signing admission.
    const agentDir = join(work, "key-agent");
    const handoffDir = join(work, "key-handoff");
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    await mkdir(handoffDir, { recursive: true, mode: 0o700 });
    const signingKeyFile = join(agentDir, "issuer.pkcs8");
    await writeFile(signingKeyFile, pkcs8, { mode: 0o600 });
    const policyFile = join(work, "binding-policy-b.json");
    await writeFile(policyFile, canonical(signedPolicyB) + "\n", {
      mode: 0o600,
    });
    const planBody: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
      installationId: hostInstallationId,
      durableScope,
      generation: 1,
      draft,
      releaseArtifactDigest: bootstrapBody.artifactDigest,
      releaseSourceDigest: bootstrapBody.sourceDigest,
      targetDigest: "0".repeat(64),
      hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash: regTx,
        registrationBlock: String(regReceipt.blockNumber),
        registrationBlockHash: regReceipt.blockHash,
        safeBlock: String(regReceipt.blockNumber),
        safeBlockHash: regReceipt.blockHash,
        observedAt: "1796000000",
        configurationRevision: 1,
        configurationSha256: canonicalDigest(configRev1),
      },
      registrationAuthority: {
        registrar: registrarAccount.address.toLowerCase() as Address,
        registrarRevision: "1",
        maxSafeBlockAgeSeconds: "120",
      },
    };
    const planFile = join(work, "web2-original.json");
    await writeFile(planFile, canonical(signRecord(planBody, trust, pkcs8)) + "\n", {
      mode: 0o600,
    });
    const authKey = randomBytes(32);
    const agentSock = join(agentDir, "agent.sock");
    keyAgent = await startManagedKeyAgent({
      socket: agentSock,
      directory: agentDir,
      installationId: hostInstallationId,
      authenticationKey: authKey,
      lease,
      keys: [],
      signingKeyFile,
      trust,
      permittedProfileDigests: new Set(),
      web2Signing: {
        directory: handoffDir,
        admissions: [
          {
            purpose: "private-practice-activation",
            generation: 1,
            installPlanFile: planFile,
            bindingPolicyFile: policyFile,
          },
        ],
      },
      capturedRoots: [],
    });
    const keyClient = await createManagedKeyClient({
      socket: agentSock,
      installationId: hostInstallationId,
      authenticationKey: authKey,
      lease,
      web2SigningDirectory: handoffDir,
    });
    const activationBody = web2PrivatePracticeActivationBodyFor({
      plan: planBody,
      configurationRevision: 2,
      configurationUri:
        "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
      configurationSha256: hashText("rev2-config"),
      activationTransactionHash: hashText("activation-tx-1"),
      danceOwnerContextExpiresAtSeconds:
        1_796_000_000 + TEN_YEAR_OWNER_WINDOW_SECONDS,
      privatePractice: template,
    });
    const signedActivation = await keyClient.signWeb2Record({
      purpose: "private-practice-activation",
      body: activationBody,
      generation: 1,
    });
    assert.equal(
      canonical(verifyRecord(signedActivation as any, trust)),
      canonical(activationBody),
    );
    // Tampering with template learning contract is denied by the key agent.
    await assert.rejects(
      () =>
        keyClient.signWeb2Record({
          purpose: "private-practice-activation",
          body: {
            ...activationBody,
            learningRecords: "0x9999999999999999999999999999999999999999",
          },
          generation: 1,
        }),
      /key_channel_incomplete|web2_record_signing_denied/,
    );
    keyClient.dispose();

    // 4. privatePracticeTemplate.dance aligns community-dance-renderer bootstrap,
    //    production bootstrap inputs, and zero-fixtureTransport renderFullNativeConfig.
    const rendererStateDir = join(work, "renderer-bootstrap-state");
    await mkdir(rendererStateDir, { recursive: true, mode: 0o700 });

    // Without privatePractice.dance or privatePracticeTemplate.dance, bootstrap refuses.
    await assert.rejects(
      () =>
        openInstalledCommunityDanceRenderer(rendererStateDir, {
          policy: signRecord(policyA, trust, pkcs8),
          trust,
          lease: lease!,
        }),
      /community_dance_renderer_policy_required/,
    );

    // With only privatePracticeTemplate.dance (and no privatePractice), bootstrap
    // supervises the real host community-dance-renderer socket and verifies FFmpeg 6.1.
    const templateRenderer = await openInstalledCommunityDanceRenderer(
      rendererStateDir,
      {
        policy: signedPolicyB,
        trust,
        lease: lease!,
      },
      { ipfsGateways: draft.deployment.ipfsGateways },
    );
    try {
      const expectedSocket = communityDanceRendererSocket(
        policyB.graph.readbackKeyFile,
      );
      assert.equal(templateRenderer.socketPath, expectedSocket);
      const sockStat = await lstat(expectedSocket);
      assert.equal(sockStat.isSocket(), true);
      assert.equal(sockStat.mode & 0o777, 0o600);
      const healthRes = await fetchCommunityDanceRendererSocket(
        expectedSocket,
        new Request("https://community-dance-renderer.internal/health", {
          method: "GET",
        }),
        5_000,
      );
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        ok?: boolean;
        ffmpeg?: {
          major: number;
          minor: number;
          ffmpegVersion: string;
          ffprobeVersion: string;
          encoders: string[];
        };
      };
      assert.equal(health.ok, true);
      assert.equal(health.ffmpeg?.major, PINNED_FFMPEG_MAJOR);
      assert.equal(health.ffmpeg?.minor, PINNED_FFMPEG_MINOR);
      assert.equal(health.ffmpeg?.ffmpegVersion, health.ffmpeg?.ffprobeVersion);
      for (const enc of REQUIRED_FFMPEG_ENCODERS) {
        assert.ok(health.ffmpeg?.encoders.includes(enc));
      }
    } finally {
      await templateRenderer.close();
    }

    // Zero-fixtureTransport rev-2 overlay emits egress-policy.worker.mjs,
    // community-dance-renderer.sock, globalOutbound="deny" on dance-renderer,
    // and zero RENDERER_UPSTREAM_URL / fixture-peer.
    assert.equal(graphB.fixtureTransport, undefined);
    const producedRev2 = buildWeb2PrivatePracticeFromPolicy(
      draft.deployment,
      graphB.durableScope,
      template,
    );
    assert.equal(producedRev2.communityDanceRenderer, true);
    const rev2Rendered = applyWeb2PrivatePracticeToGraph(
      graphB,
      producedRev2,
    ).renderedConfig;
    assert.ok(rev2Rendered.includes("egress-policy.worker.mjs"));
    assert.ok(rev2Rendered.includes("community-dance-renderer.sock"));
    assert.ok(rev2Rendered.includes("COMMUNITY_DANCE_RENDERER_SERVICE"));
    assert.match(rev2Rendered, /name="dance-renderer"[\s\S]*?globalOutbound="deny"/);
    assert.equal(rev2Rendered.includes("web2-fixture-egress"), false);
    assert.equal(rev2Rendered.includes("fixture-peer"), false);
    assert.equal(rev2Rendered.includes("RENDERER_UPSTREAM_URL"), false);

    // Production bootstrap enables communityDanceRenderer for privatePracticeTemplate.dance
    // and refuses rendererUpstreamUrl on privatePracticeTemplate.dance.
    const prodControlDir = join(work, "prod-control");
    const prodWizardDir = join(work, "prod-wizard");
    await mkdir(prodControlDir, { recursive: true, mode: 0o700 });
    await mkdir(prodWizardDir, { recursive: true, mode: 0o700 });
    const prodAuthKeyFile = join(work, "prod-auth.key");
    await writeFile(prodAuthKeyFile, authKey, { mode: 0o600 });
    const prodHostedPolicy: HostedPolicy = {
      schema: "pirate.hosted-enrollment-policy/1",
      pilotId: "activation-unit-prod",
      serviceOrigin: "https://hosted.example",
      deployment: {
        schema: "pirate.web2-directory/3",
        chainId: CHAIN_ID,
        directory,
        directoryCodeHash: dirCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "a".repeat(40),
        deploymentBlock: 1n,
      },
      registrar: registrarAccount.address.toLowerCase() as Address,
      funder: adminAccount.address.toLowerCase() as Address,
      registrarRevision: "1",
      noticeSha256: hashText("activation unit bootstrap check"),
      inviteMaxSeconds: 3600,
      challengeSeconds: 1800,
      maxSafeBlockAgeSeconds: 600,
      broadcastRetrySeconds: 10,
      maxBroadcastAttempts: 3,
      registrationGas: "3000000",
      topupGas: "50000",
      maxFeePerGas: "1000000",
      maxPriorityFeePerGas: "1",
      extraFeeCeiling: "0",
      extraFeeField: "none",
      globalCeiling: "1000000000000000000",
      communityCeiling: "100000000000000000",
      recipientCeiling: "100000000000000000",
      controllerInitialWei: "0",
      publisherInitialWei: "0",
    };
    const policyWithCustody: Web2RuntimeBindingPolicy = {
      ...policyB,
      publisherCustody: {
        keyReference: "community-publisher",
        generation: 1,
        publisher: publisherAccount.address.toLowerCase() as Address,
      },
    };
    const prodConfigBase = {
      schema: "pirate.production-web2-bootstrap/1" as const,
      installationId: hostInstallationId,
      controlDirectory: prodControlDir,
      bootstrap: signedBootstrap,
      trust,
      keyAuthenticationFile: prodAuthKeyFile,
      keyAgent: { socket: agentSock, web2SigningDirectory: handoffDir },
      managedInputsFile: join(work, "unused-managed-inputs.json"),
      managedInputsTrust: trust,
      rpcTransportUrl: draft.deployment.rpcUrl,
      signingOrigin: "https://signing.example",
      wizardDirectory: prodWizardDir,
      media: { keyRef: "community-media", keyGeneration: 1 },
      speech: { keyRef: "community-speech", keyGeneration: 1 },
      dns: { serverIpv4: "203.0.113.10" },
      canonicalIngress: { port: 443, caFile: join(work, "unused-ca.pem") },
      wizard: {
        notice: "activation unit bootstrap check",
        deployment: draft.deployment,
        configuration: configRev1,
        policy: policyDocument(prodHostedPolicy),
      },
    };
    const badUpstreamPolicy: Web2RuntimeBindingPolicy = {
      ...policyWithCustody,
      privatePracticeTemplate: {
        ...template,
        dance: {
          ...template.dance!,
          rendererUpstreamUrl: "https://renderer.test/render",
        },
      },
    };
    const badProdConfigPath = join(work, "prod-bad-upstream.json");
    await writeFile(
      badProdConfigPath,
      JSON.stringify({
        ...prodConfigBase,
        bindingPolicy: signRecord(badUpstreamPolicy, trust, pkcs8),
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => createProductionWeb2BootstrapInputs(badProdConfigPath),
      /web2_dance_renderer_upstream_url_forbidden_in_production/,
    );
    const okProdConfigPath = join(work, "prod-template-renderer.json");
    await writeFile(
      okProdConfigPath,
      JSON.stringify({
        ...prodConfigBase,
        bindingPolicy: signRecord(policyWithCustody, trust, pkcs8),
      }),
      { mode: 0o600 },
    );
    const prodInputs = await createProductionWeb2BootstrapInputs(okProdConfigPath);
    try {
      assert.deepEqual(prodInputs.communityDanceRenderer, {
        ipfsGateways: draft.deployment.ipfsGateways,
      });
    } finally {
      await prodInputs.closeControl();
    }

    // 5. Request-path missing web2-original.json with activation file present throws
    //    coded 409 CommunityError (never raw AssertionError).
    await writeFile(
      join(stateBase, "admission-b/web2-private-practice-activation.json"),
      canonical(signedActivation) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(
      () => binderB.retained(),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.status === 409 &&
        err.code === "web2_private_practice_activation_plan_missing",
    );
  } finally {
    await keyAgent?.close();
    if (sockSrv) {
      await new Promise<void>((resolve) => sockSrv!.close(() => resolve()));
    }
    await anvil.close();
    // Restore write permissions before rm.
    const { chmod } = await import("node:fs/promises");
    for (const dir of [
      "",
      "toolchain",
      "toolchain/node_modules",
      "toolchain/node_modules/tsx",
      "toolchain/node_modules/tsx/dist",
      "source",
      "source/deploy",
      "source/deploy/linux",
      "source/packages",
      "source/packages/community",
      "source/services",
      "wizard",
    ]) {
      await chmod(join(work, "release", dir), 0o700).catch(() => {});
    }
    await rm(work, { recursive: true, force: true });
  }
});
