// Runs both launch contract steps on a private local anvil with the real contracts,
// the stock dry run and the canonical factory code. The fee oracle is stand-in code
// and the safe block is chosen by the test. Needs `anvil` and `forge build`. Every
// key is made in memory. It does not prove how a public chain numbers its blocks.
// The saved result then goes unchanged to the check made before the fourth approval.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPublicClient, createWalletClient, defineChain, http, keccak256, padHex, stringToHex, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { launchContractsMain } from "../harness/launch-contracts.ts";
import { launchSigner } from "../harness/launch-contracts-signer.ts";
import {
  CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME, deployCommunityActivation,
} from "../harness/megaeth/deploy-community-activation.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { danceVerdictsAbi, danceVerdictsBuild } from "../packages/dance-chain/v2/abi.ts";
import { learningResultsV5Build } from "../packages/protocol/generated/learning-results-v5.ts";
import { base, batchFor, copyOf, uri } from "./fixtures/launch-approval4.ts";
import { launchFiles, refused, runLaunch } from "./fixtures/launch-cli.ts";

const root = join(import.meta.dirname, "..");
const ORACLE = "0x420000000000000000000000000000000000000f" as Address;
const IMPLEMENTATION = `0x${"d4".repeat(20)}` as Address;
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
/** Returns the number one for every call. */
const ONE = "0x60015f5260205ff3" as Hex;

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

for (const included of [false, true]) test(included
  ? "both real contracts are deployed and proven at inclusion while the safe head stalls"
  : "the command deploys and proves both real contracts on a local chain", { timeout: 120_000 }, async (t) => {
  const url = `http://127.0.0.1:${await freePort()}`;
  const anvil = spawn("anvil", [
    "--host", "127.0.0.1", "--port", new URL(url).port, "--chain-id", "6343", "--silent",
    "--timestamp", String(Math.floor(Date.now() / 1000) - 90), "--hardfork", "cancun",
    "--block-base-fee-per-gas", "1000000", "--gas-price", "1000000", "--disable-min-priority-fee",
  ], { stdio: "ignore" });
  const failed = new Promise<never>((_, reject) => anvil.once("error", reject));
  failed.catch(() => {});
  t.after(() => anvil.kill("SIGKILL"));
  const request = async (method: string, params: unknown[] = []) => {
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = await response.json() as { result?: unknown; error?: unknown };
    assert.equal(body.error, undefined, JSON.stringify(body.error));
    return body.result;
  };
  for (let tries = 0; ; tries++) {
    const ready = await Promise.race([request("eth_chainId").then(() => true, () => false), failed]);
    if (ready) break;
    assert.ok(tries < 100, "anvil did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const chain = defineChain({
    id: 6343, name: "local", nativeCurrency: { name: "Test", symbol: "T", decimals: 18 }, rpcUrls: { default: { http: [url] } },
  });
  const transport = http(url), client = createPublicClient({ chain, transport, cacheTime: 0 });
  const setupAccount = privateKeyToAccount(generatePrivateKey()), senderKey = generatePrivateKey();
  const sender = privateKeyToAccount(senderKey).address.toLowerCase() as Address;
  const wallet = createWalletClient({ account: setupAccount, chain, transport });
  await request("anvil_setBalance", [setupAccount.address, "0x56bc75e2d63100000"]);
  await request("anvil_setBalance", [sender, "0x38d7ea4c68000"]); // 10^15 local wei.
  await request("anvil_setCode", [CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME]);
  await request("anvil_setCode", [ORACLE, ONE]);
  await request("anvil_setCode", [IMPLEMENTATION, ONE]);
  await request("anvil_setStorageAt", [ORACLE, IMPLEMENTATION_SLOT, padHex(IMPLEMENTATION, { size: 32 })]);

  const settled = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return receipt;
  };
  const deploy = async (name: string, args: unknown[]) => {
    const artifact = JSON.parse(await readFile(join(root, `out/${name}.sol/${name}.json`), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
    const { contractAddress } = await settled(await wallet.deployContract({
      abi: artifact.abi, bytecode: artifact.bytecode.object, args, maxPriorityFeePerGas: 1n,
    }));
    const address = contractAddress!.toLowerCase() as Address;
    return { address, runtimeHash: keccak256((await client.getCode({ address }))!) };
  };
  const directory = await deploy("CommunityDirectoryV3", [setupAccount.address]);
  const posts = await deploy("CommunityPostsV1", [directory.address]);

  // The stock tool plans the capture policy. The test sends that one transaction itself.
  const communityId = keccak256(stringToHex("local launch community"));
  const dryRun = () => deployCommunityActivation({
    rpcUrl: url, directory: directory.address, posts: posts.address, communityId, saltVersion: 1, dryRun: true, rootDir: root,
  });
  const policy = (await dryRun()).transactions[0]!;
  await settled(await wallet.sendTransaction({ to: policy.to, data: policy.data, maxPriorityFeePerGas: 1n }));
  const plan = await dryRun();
  assert.equal(plan.capturePolicy.status, "already-deployed");

  const temporary = await realpath(await mkdtemp(join(tmpdir(), "launch-contracts-local-")));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const stateDirectory = join(temporary, "state");
  await mkdir(stateDirectory, { mode: 0o700 });
  const save = async (name: string, flag: string, value: unknown) => {
    const file = await createJSON(temporary, name, value);
    return [`--${flag}`, join(temporary, file.relativePath), `--${flag}-sha256`, file.sha256];
  };
  const inputs = await save("inputs", "inputs", {
    schema: "pirate.launch-contract-inputs/2", chainId: 6343, sourceCommit: "a".repeat(40),
    runtimeTemplates: { learning: learningResultsV5Build.runtimeTemplateHash, dance: danceVerdictsBuild.runtimeTemplateHash },
    genesisHash: (await client.getBlock({ blockNumber: 0n })).hash, communityId, saltVersion: 1, sender,
    signerKey: {
      projectId: "11111111-1111-4111-8111-111111111111", environment: "synthetic",
      secretPath: "/synthetic/contracts", secretName: "SYNTHETIC_DEPLOYER",
    },
    stateDirectory, directory, posts,
    capturePolicy: { address: plan.capturePolicy.address, runtimeHash: plan.capturePolicy.runtimeCodeHash },
    feeOracle: {
      address: ORACLE, proxyRuntimeHash: keccak256(ONE), implementation: IMPLEMENTATION, implementationRuntimeHash: keccak256(ONE),
    },
  });
  const planFile = await save("plan", "plan", plan);
  const terms = {

    schema: "pirate.launch-contract-terms/1", rpcUrl: "https://local.example/", maxSafeAgeSeconds: 900, approvalWindowSeconds: 600,
    walletBalanceCapWei: "1000000000000000", gas: "12000000", maxFeePerGasWei: "2000000", maxPriorityFeePerGasWei: "0",
    dataFeeReserveWei: "1000", reviewedTopUpWei: "0",
  };

  // Local time follows the local chain, and the test decides which block is safe.
  let safe = await client.getBlockNumber(), now = 0;
  const tick = async () => { now = (Number((await client.getBlock()).timestamp) + 30) * 1000; };
  const advance = async () => {
    safe = await client.getBlockNumber();
    await tick();
  };
  const ports = {
    clock: () => now,
    rpc: () => ({
      request: (method: string, params: unknown[]) =>
        request(method, method === "eth_getBlockByNumber" && params[0] === "safe" ? [`0x${safe.toString(16)}`, false] : params),
    }),
    openSigner: launchSigner(async () => async () => senderKey),
  };
  const run = (action: string, args: string[]) =>
    launchContractsMain(["--action", action, ...args], ports) as Promise<Record<string, any>>;
  const states: string[] = [];
  async function deployStep(step: "learning" | "dance", own: object) {
    const files = ["--step", step, ...inputs, ...await save(`terms-${step}`, "terms", {
      ...terms, step, ...own, ...(included ? { confirmation: "included" } : {}),
    }), ...planFile];
    await (included ? tick() : advance());
    const { operationDigest } = await run("prepare", files);
    const { reviewDigest } = await run("review", ["--operation", operationDigest, ...files]);
    const sent = await run("send", ["--approve", reviewDigest, ...files]);
    assert.equal(sent.state, "sent", JSON.stringify(sent));
    const receipt = await settled(sent.transactionHash);
    // The contract exists in the latest block, but that block is not safe yet.
    if (!included) {
      assert.equal((await run("verify", files)).state, "waiting");
      await advance();
    }
    const verified = await run("verify", files);
    if (included) {
      assert.equal(verified.safe, undefined);
      assert.ok(BigInt(verified.included.number) > safe);
      assert.equal(verified.blockHash, receipt.blockHash);
    }
    states.push(verified.state);
    assert.equal(verified.state, "verified");
    return { verified, receipt, files };
  }
  const beforeLearning = await request("evm_snapshot");
  const learning = await deployStep("learning", { danceReserveWei: "30000000000000" });
  const record = async (name: string) => JSON.parse(await readFile(join(stateDirectory, `${name}.json`), "utf8"));
  if (included) {
    // The network replaces the block before it is safe. The same signed
    // transaction is included again at another height.
    const original = await record("verified-learning"), hash = learning.verified.transactionHash as Hex;
    const raw = await request("eth_getRawTransactionByHash", [hash]);
    assert.equal(await request("evm_revert", [beforeLearning]), true);
    await request("anvil_mine", ["0x3"]);
    const early = { ...terms, step: "dance", danceReserveWei: "0", gas: "12500000" };
    const files = ["--step", "dance", ...inputs, ...await save("terms-early-dance", "terms", early), ...planFile];
    const atInclusion = ["--step", "dance", ...inputs,
      ...await save("terms-early-included-dance", "terms", { ...early, confirmation: "included" }), ...planFile];
    await advance();
    for (const own of [files, atInclusion])
      await assert.rejects(run("prepare", own), /launch_contract_learning_not_verified/);
    assert.equal(await request("eth_sendRawTransaction", [raw]), hash);
    const moved = await settled(hash);
    assert.notEqual(moved.blockHash, learning.receipt.blockHash);
    // Dance can follow at once, in the block after Learning. Terms without the option still wait.
    await tick();
    assert.equal((await run("prepare", atInclusion)).state, "prepared");
    await assert.rejects(run("prepare", files), /launch_contract_learning_not_verified/);
    await assert.rejects(record("settled-learning"), { code: "ENOENT" });
    await advance();
    // The mark was made on inclusion. Without it, the first record is exact.
    const mark = join(stateDirectory, "included-learning.json"), bytes = await readFile(mark);
    await rm(mark);
    await assert.rejects(run("prepare", files), /launch_contract_learning_not_verified/);
    await writeFile(mark, bytes, { mode: 0o600 });
    await run("prepare", files);
    assert.deepEqual(await record("verified-learning"), original);
    const now = await record("settled-learning");
    assert.equal(now.blockNumber, String(moved.blockNumber));
    assert.deepEqual([now.transactionHash, now.contract], [original.transactionHash, original.contract]);
    // One proof at a safe block settles it. Another block is then refused.
    const settledFile = join(stateDirectory, "settled-learning.json"), kept = await readFile(settledFile);
    await writeFile(settledFile, JSON.stringify(original));
    await assert.rejects(run("prepare", files), /launch_contract_learning_not_verified/);
    await writeFile(settledFile, kept);
    learning.receipt = moved;
  }
  const beforeDance = await request("evm_snapshot");
  const dance = await deployStep("dance", { danceReserveWei: "0", gas: "12500000" });

  const onChain = await client.readContract({
    address: dance.verified.contract.address, abi: danceVerdictsAbi, functionName: "deploymentBlock",
  });
  assert.equal(onChain, dance.receipt.blockNumber);
  const saved = await readFile(dance.verified.resultFile), result = JSON.parse(saved.toString("utf8"));
  assert.equal(dance.verified.resultSha256, createHash("sha256").update(saved).digest("hex"));
  // The stock tool, run again after both sends, must see the same two contracts.
  const stock = await dryRun();
  for (const name of ["learningRecords", "danceVerdicts"] as const) {
    assert.equal(stock[name].status, "already-deployed");
    assert.equal(result[name].address, stock[name].address);
    assert.equal(result[name].runtimeCodeHash, stock[name].runtimeCodeHash);
  }
  assert.deepEqual(result.source, stock.source);
  assert.equal(result.learningRecords.blockNumber, String(learning.receipt.blockNumber));

  // The check before the fourth approval reads the same saved result and plan files,
  // with the digests that their own commands returned. Only the batch is synthetic.
  const batch = batchFor({
    communityId, directory: directory.address, learning: stock.learningRecords.address, dance: stock.danceVerdicts.address,
  });
  const copy = await (await launchFiles(t)).json("batch.json", copyOf(batch));
  const before = (format: string) => runLaunch("launch-approval4.ts", [
    "before", "--result", dance.verified.resultFile, "--result-sha256", dance.verified.resultSha256,
    "--result-format", format, ...planFile, "--batch", copy.path, "--batch-sha256", copy.sha256,
    "--controller", base.controller,
  ]);
  const accepted = await before("stock");
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout), {
    ok: true, check: "before-approval-4", requestDigest: hashJson(batch), communityId, directory: directory.address,
    learning: stock.learningRecords.address, dance: stock.danceVerdicts.address, controller: base.controller,
    compareByHand: {
      publisher: base.publisher, operatorPayments: zeroAddress, configurationUri: uri,
      configurationSha256: hashText("configuration"), originSha256: hashText("https://community.example"),
      commandId: hashText("command"), validFromSeconds: "1796000000", expiresAtSeconds: "1796003600",
    },
  });
  assert.deepEqual(await before("nested"), refused("result_format_unexpected"));

  if (included) {
    // Asked again, the same block still counts and safe has still not reached it.
    assert.equal((await run("verify", dance.files)).resultSha256, dance.verified.resultSha256);
    assert.ok(dance.receipt.blockNumber > safe);
    // The network replaces that block. Dance then stores another block number,
    // so it is not the reviewed contract, and nothing saved may change.
    const hash = dance.verified.transactionHash as Hex, raw = await request("eth_getRawTransactionByHash", [hash]);
    assert.equal(await request("evm_revert", [beforeDance]), true);
    await request("anvil_mine", ["0x3"]);
    await tick();
    assert.equal((await run("verify", dance.files)).state, "unknown");
    assert.equal(await request("eth_sendRawTransaction", [raw]), hash);
    assert.notEqual((await settled(hash)).blockNumber, dance.receipt.blockNumber);
    await tick();
    await assert.rejects(run("verify", dance.files), /launch_contract_record_changed/);
    assert.deepEqual(await readFile(dance.verified.resultFile), saved);
  }

  t.diagnostic(JSON.stringify({
    states, learningGas: String(learning.receipt.gasUsed), danceGas: String(dance.receipt.gasUsed),
    resultSha256: dance.verified.resultSha256,
  }));
});
