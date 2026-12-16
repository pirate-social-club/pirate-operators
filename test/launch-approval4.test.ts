// Runs the activation batch check on synthetic files in both result formats.
// Calls are encoded with the product ABI and Dance command builder.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { encodeFunctionData, zeroAddress, type Address, type Hex } from "viem";
import { hashJson, hashText } from "../packages/community/common.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { danceCommand } from "../packages/dance-chain/v2/wire.ts";
import { launchFiles, refused, runLaunch } from "./fixtures/launch-cli.ts";

const SCRIPT = "launch-approval4.ts";
const address = (digit: string) => ("0x" + digit.repeat(40)) as Address;
const other = address("9");
const base = { communityId: hashText("synthetic community"), directory: address("1"), learning: address("2"),
  dance: address("3"), controller: address("a"), publisher: address("b"), from: 1_796_000_000n };
const learningHash = hashText("learning code"), danceHash = hashText("dance code"), captureHash = hashText("capture code");
const uri = "ipfs://synthetic-configuration", capture = address("6");
const shared = { directory: base.directory, directoryRuntimeHash: hashText("directory code"),
  posts: address("5"), postsRuntimeHash: hashText("posts code") };

function batchFor(change: Partial<typeof base> = {}) {
  const v = { ...base, ...change };
  const first = encodeFunctionData({ abi: directoryV3Abi, functionName: "configureHostedCommunity", args: [
    v.communityId, 1n, { controller: v.controller, publisher: v.publisher, operatorPayments: zeroAddress,
      learningRecords: v.learning, sha256Digest: hashText("configuration"), uri }, hashText("https://community.example"),
  ] }).toLowerCase() as Hex;
  const second = danceCommand({ chainId: 6343n, verifier: v.dance, communityId: v.communityId }, "configureOwner",
    v.controller, hashText("command"), { expectedOwnerEpoch: 0n, expectedConfigurationRevision: 2n,
      expectedController: v.controller, expectedPublisher: v.publisher, expectedLearningRecords: v.learning,
      ownerWallet: v.controller, validFromSeconds: v.from, expiresAtSeconds: v.from + 3600n });
  return { schema: "pirate.web2-community-activation-batch/1", chainId: 6343, communityId: v.communityId, calls: [
    { address: v.directory, data: first, value: "0" },
    { address: v.dance, data: second.data.toLowerCase(), value: "0" },
  ] };
}
const copyOf = (batch: object, transactionHash: string | null = null) => ({
  schema: "pirate.web2-activation-sidecar/1", transactionHash, requestDigest: hashJson(batch), batch });

const source = {
  schema: "pirate.dance-canonical-source/2",
  domain: { chainId: "6343", verifier: base.dance, communityId: base.communityId },
  pin: { ...shared, learningRecords: base.learning, learningRecordsRuntimeHash: learningHash,
    executionRule: "synthetic", deploymentBlock: "90", runtimeCodeHash: danceHash },
  sourceHash: hashText("source"), capturePolicy: capture, capturePolicyRuntimeHash: captureHash,
};
/** The stock deployment command's output, before or after the contracts exist. */
function stockFile(dryRun: boolean, status: "dry-run" | "deployed" | "already-deployed") {
  const exists = status !== "dry-run", admitted = exists ? false : null;
  const entry = { salt: hashText("salt"), status, transactionHash: status === "deployed" ? hashText("creation") : null,
    blockNumber: status === "deployed" ? "90" : null };
  return {
    schema: "pirate.community-activation-deployment/1", dryRun, chainId: 6343, create2Factory: address("4"),
    saltVersion: 1, communityKey: hashText("synthetic key"), communityId: base.communityId, ...shared,
    capturePolicy: { ...entry, contract: "DanceCapturePolicyV2", address: capture, status: "already-deployed",
      runtimeCodeHash: captureHash, admitted: null },
    learningRecords: { ...entry, contract: "LearningResultsV5", address: base.learning, runtimeCodeHash: learningHash, admitted },
    danceVerdicts: { ...entry, contract: "DanceVerdictsV2", address: base.dance, runtimeCodeHash: exists ? danceHash : null,
      admitted, deploymentBlock: exists ? "90" : null, sourceHash: exists ? source.sourceHash : null },
    source: exists ? source : null, transactions: [],
  };
}
const plan = stockFile(true, "dry-run"), stock = stockFile(false, "deployed");
const nested = {
  chainId: 6343, communityId: base.communityId, release: "synthetic", safeBlock: "100", safeHash: hashText("block"),
  contracts: { learningRecords: { address: base.learning, runtimeCodeHash: learningHash },
    danceVerdicts: { address: base.dance, runtimeCodeHash: danceHash } },
  source,
};

interface Change { result?: object; format?: string; plan?: object; batch?: object; controller?: string }
async function checker(t: TestContext) {
  const files = await launchFiles(t);
  let count = 0;
  return async (change: Change = {}, recorded?: string) => {
    const n = ++count;
    const r = await files.json(`result-${n}.json`, change.result ?? stock);
    const p = await files.json(`plan-${n}.json`, change.plan ?? plan);
    const b = await files.json(`batch-${n}.json`, change.batch ?? copyOf(batchFor()));
    return runLaunch(SCRIPT, [recorded === undefined ? "before" : "recheck",
      "--result", r.path, "--result-sha256", r.sha256, "--result-format", change.format ?? "stock",
      "--plan", p.path, "--plan-sha256", p.sha256, "--batch", b.path, "--batch-sha256", b.sha256,
      "--controller", change.controller ?? base.controller,
      ...(recorded === undefined ? [] : ["--request-digest", recorded])]);
  };
}

test("the exact batch passes with either result format and lists every unverified value", async (t) => {
  const check = await checker(t);
  for (const [result, format] of [
    [stock, "stock"],
    // A stock dry run repeated after the contracts were sent separately.
    [stockFile(true, "already-deployed"), "stock"],
    [nested, "nested"],
  ] as const) {
    const accepted = await check({ result, format });
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(accepted.stdout), {
      ok: true, check: "before-approval-4", requestDigest: hashJson(batchFor()), communityId: base.communityId,
      directory: base.directory, learning: base.learning, dance: base.dance, controller: base.controller,
      compareByHand: { publisher: base.publisher, operatorPayments: zeroAddress, configurationUri: uri,
        configurationSha256: hashText("configuration"), originSha256: hashText("https://community.example"),
        commandId: hashText("command"), validFromSeconds: "1796000000", expiresAtSeconds: "1796003600" },
    });
  }
});

test("every changed contract, community, owner or file shape is refused", async (t) => {
  const check = await checker(t);
  const nestedWith = (contracts: object) => ({ format: "nested", result: { ...nested, contracts } });
  const withSource = (change: object) => ({ result: { ...stock, source: { ...source, ...change } } });
  const withPin = (change: object) => withSource({ pin: { ...source.pin, ...change } });
  const withDance = (change: object) => ({ result: { ...stock, danceVerdicts: { ...stock.danceVerdicts, ...change } } });
  for (const [change, code] of [
    // The wrong place, a mixed file or an empty value must stop.
    [{ result: nested, format: "stock" }, "result_format_unexpected"],
    [{ result: stock, format: "nested" }, "result_format_unexpected"],
    [{ result: { ...nested, learningRecords: stock.learningRecords }, format: "nested" }, "result_format_unexpected"],
    [withDance({ note: "synthetic" }), "result_format_unexpected"],
    [{ format: "other" }, "result_format_not_supplied"],
    [nestedWith({ danceVerdicts: nested.contracts.danceVerdicts }), "result_learning_invalid"],
    [withSource({ note: "synthetic" }), "result_source_invalid"],
    [{ result: plan }, "result_not_deployed"],
    [withDance({ admitted: true }), "result_already_admitted"],
    [{ plan: stock }, "plan_not_a_dry_run"],
    // The plan, result and Dance source must describe one pair.
    [{ result: { ...stock, communityId: hashText("other") } }, "result_community_mismatch"],
    [{ result: { ...stock, directory: other } }, "result_shared_mismatch"],
    [{ result: { ...stock, learningRecords: { ...stock.learningRecords, address: other } } }, "result_learning_mismatch"],
    [nestedWith({ ...nested.contracts, danceVerdicts: { address: other, runtimeCodeHash: danceHash } }), "result_dance_mismatch"],
    [withPin({ learningRecordsRuntimeHash: danceHash }), "source_learning_hash_mismatch"],
    [withPin({ runtimeCodeHash: learningHash }), "dance_hash_mismatch"],
    [withPin({ posts: other }), "source_shared_mismatch"],
    [withDance({ sourceHash: hashText("other") }), "result_source_mismatch"],
    // The batch must name that pair, this community and this owner.
    [{ batch: copyOf(batchFor({ communityId: hashText("other") })) }, "batch_community_mismatch"],
    [{ batch: copyOf(batchFor({ directory: other })) }, "batch_directory_mismatch"],
    [{ batch: copyOf(batchFor({ dance: other })) }, "batch_dance_mismatch"],
    [{ batch: copyOf(batchFor({ learning: other })) }, "batch_learning_mismatch"],
    [{ controller: other }, "web2_wallet_request_invalid"],
    [{ batch: copyOf(batchFor(), hashText("sent")) }, "batch_already_sent"],
    [{ batch: { ...copyOf(batchFor()), requestDigest: hashText("other") } }, "request_digest_mismatch"],
    [{ batch: { schema: "pirate.web2-activation-sidecar/1", requestDigest: hashJson(batchFor()), batch: batchFor() } },
      "batch_copy_format_unexpected"],
  ] as const) assert.deepEqual(await check(change), refused(code), code);
});

test("a recheck accepts only the recorded batch, even when a second batch is valid", async (t) => {
  const check = await checker(t), recorded = hashJson(batchFor());
  const first = await check(), again = await check({}, recorded);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { ...JSON.parse(first.stdout), check: "recheck-approval-4" });

  for (const change of [{ from: base.from + 60n }, { publisher: other }]) {
    const batch = copyOf(batchFor(change));
    assert.equal((await check({ batch })).code, 0);
    assert.deepEqual(await check({ batch }, recorded), refused("digest_changed"));
  }
  // The recheck also repeats the other comparisons.
  assert.deepEqual(await check({ result: { ...stock, directory: other } }, recorded), refused("result_shared_mismatch"));
  assert.deepEqual(await check({}, recorded.slice(2)), refused("invalid_bytes32"));
});

test("after the approval only the recorded digest with a saved hash is a success", async (t) => {
  const files = await launchFiles(t), batch = batchFor(), sent = hashText("transaction");
  const after = async (name: string, value: object) => {
    const file = await files.json(name, value);
    return runLaunch(SCRIPT, ["after", "--batch", file.path, "--batch-sha256", file.sha256,
      "--request-digest", hashJson(batch)]);
  };
  const saved = await after("saved.json", copyOf(batch, sent));
  assert.equal(saved.code, 0, saved.stderr);
  assert.deepEqual(JSON.parse(saved.stdout), { ok: true, check: "after-approval-4", requestDigest: hashJson(batch),
    transactionHash: sent });
  assert.deepEqual(await after("unknown.json", copyOf(batch)), refused("result_unknown"));
  assert.deepEqual(await after("changed.json", copyOf(batchFor({ publisher: other }), sent)), refused("digest_changed"));
});
