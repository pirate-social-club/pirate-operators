// Compare the saved activation batch with the launch contracts, then check what
// the host saved afterwards. Reads private copies only. Sends and signs nothing.
import { decodeFunctionData, type Abi, type Address, type Hex } from "viem";
import { checkedCommunityActivationBatch } from "../apps/community-wizard/src/web2-moss-window.ts";
import { bytes32, hashJson, insist } from "../packages/community/common.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import type { DancePayload } from "../packages/dance-chain/v2/wire.ts";
import { options, pinnedJSON, report } from "./launch-cli.ts";

type Row = Record<string, unknown>;

// Output of harness/megaeth/deploy-community-activation.ts, deployed or dry run.
const SHARED = ["directory", "directoryRuntimeHash", "posts", "postsRuntimeHash"] as const;
const STOCK = ["schema", "dryRun", "chainId", "create2Factory", "saltVersion", "communityKey", "communityId",
  ...SHARED, "capturePolicy", "learningRecords", "danceVerdicts", "source", "transactions"];
const CONTRACT = ["contract", "address", "salt", "status", "transactionHash", "blockNumber", "runtimeCodeHash", "admitted"];
// A separately guarded deployment that keeps both contracts under `.contracts`.
const NESTED = ["chainId", "communityId", "contracts", "release", "safeBlock", "safeHash", "source"];
// CanonicalDanceSourceV2Json, used by both formats.
const SOURCE = ["schema", "domain", "pin", "sourceHash", "capturePolicy", "capturePolicyRuntimeHash"];
const PIN = [...SHARED, "learningRecords", "learningRecordsRuntimeHash", "executionRule", "deploymentBlock", "runtimeCodeHash"];

function row(value: unknown, code: string): Row {
  insist(value !== null && typeof value === "object" && !Array.isArray(value), code);
  return value as Row;
}
function exactRow(value: unknown, names: readonly string[], code: string) {
  const result = row(value, code);
  insist(Object.keys(result).length === names.length && names.every((name) => Object.hasOwn(result, name)), code);
  return result;
}
function hex(value: unknown, bytes: number, code: string) {
  insist(typeof value === "string" && value.length === 2 + bytes * 2 && /^0x[0-9a-fA-F]+$/.test(value) &&
    !/^0x0+$/.test(value), code);
  return value.toLowerCase();
}
const address = (value: unknown, code: string) => hex(value, 20, code) as Address;
function same(actual: unknown, expected: string, code: string) {
  insist(typeof actual === "string" && actual.toLowerCase() === expected, code, 409);
}

function stockFile(value: Row, code: string) {
  exactRow(value, STOCK, code);
  insist(value.schema === "pirate.community-activation-deployment/1" && value.chainId === 6343, code);
  const contract = (entry: unknown, name: string, extra: string[] = []) => {
    const result = exactRow(entry, [...CONTRACT, ...extra], code);
    insist(result.contract === name, code);
    return result;
  };
  return {
    capture: contract(value.capturePolicy, "DanceCapturePolicyV2"),
    learning: contract(value.learningRecords, "LearningResultsV5"),
    dance: contract(value.danceVerdicts, "DanceVerdictsV2", ["deploymentBlock", "sourceHash"]),
  };
}

/** The stock dry run made before either contract was sent. */
function plannedContracts(plan: Row) {
  const { capture, learning, dance } = stockFile(plan, "plan_format_unexpected");
  insist(plan.dryRun === true && learning.status === "dry-run" && dance.status === "dry-run", "plan_not_a_dry_run");
  return {
    communityId: hex(plan.communityId, 32, "plan_community_invalid"),
    learning: address(learning.address, "plan_learning_invalid"),
    learningHash: hex(learning.runtimeCodeHash, 32, "plan_learning_invalid"),
    dance: address(dance.address, "plan_dance_invalid"),
    directory: address(plan.directory, "plan_shared_invalid"),
    directoryRuntimeHash: hex(plan.directoryRuntimeHash, 32, "plan_shared_invalid"),
    posts: address(plan.posts, "plan_shared_invalid"),
    postsRuntimeHash: hex(plan.postsRuntimeHash, 32, "plan_shared_invalid"),
    capture: address(capture.address, "plan_shared_invalid"),
    captureHash: hex(capture.runtimeCodeHash, 32, "plan_shared_invalid"),
  };
}

/** Read only the place that the named format uses. Never fall back to the other. */
function deployedContracts(result: Row, format: string) {
  insist(format === "stock" || format === "nested", "result_format_not_supplied");
  if (format === "nested") {
    exactRow(result, NESTED, "result_format_unexpected");
    insist(String(result.chainId) === "6343", "result_chain_mismatch");
    const contracts = row(result.contracts, "result_contracts_invalid");
    return { learning: row(contracts.learningRecords, "result_learning_invalid"),
      dance: row(contracts.danceVerdicts, "result_dance_invalid") };
  }
  const { learning, dance } = stockFile(result, "result_format_unexpected");
  for (const { status, admitted } of [learning, dance]) {
    insist(status === "deployed" || status === "already-deployed", "result_not_deployed");
    insist(admitted === false, "result_already_admitted", 409);
  }
  return { learning, dance };
}

function checkContracts(result: Row, plan: Row, format: string) {
  const expected = plannedContracts(plan), { learning, dance } = deployedContracts(result, format);
  const danceHash = hex(dance.runtimeCodeHash, 32, "result_dance_invalid");
  same(result.communityId, expected.communityId, "result_community_mismatch");
  same(learning.address, expected.learning, "result_learning_mismatch");
  same(dance.address, expected.dance, "result_dance_mismatch");
  same(learning.runtimeCodeHash, expected.learningHash, "learning_hash_mismatch");

  // The Dance source must describe these same contracts.
  const source = exactRow(result.source, SOURCE, "result_source_invalid");
  const domain = exactRow(source.domain, ["chainId", "verifier", "communityId"], "result_source_invalid");
  const pin = exactRow(source.pin, PIN, "result_source_invalid");
  insist(source.schema === "pirate.dance-canonical-source/2" && domain.chainId === "6343", "result_source_invalid");
  same(domain.communityId, expected.communityId, "source_community_mismatch");
  same(domain.verifier, expected.dance, "source_dance_mismatch");
  same(pin.learningRecords, expected.learning, "source_learning_mismatch");
  same(pin.learningRecordsRuntimeHash, expected.learningHash, "source_learning_hash_mismatch");
  same(pin.runtimeCodeHash, danceHash, "dance_hash_mismatch");
  for (const name of SHARED) same(pin[name], expected[name], "source_shared_mismatch");
  same(source.capturePolicy, expected.capture, "source_shared_mismatch");
  same(source.capturePolicyRuntimeHash, expected.captureHash, "source_shared_mismatch");
  if (format === "stock") {
    for (const name of SHARED) same(result[name], expected[name], "result_shared_mismatch");
    insist(typeof dance.sourceHash === "string" && dance.sourceHash === source.sourceHash &&
      typeof dance.deploymentBlock === "string" && dance.deploymentBlock === pin.deploymentBlock,
      "result_source_mismatch", 409);
  }
  return expected;
}

/** The four-field copy described in docs/self-hosting/launch-commands.md. */
async function savedBatch(path: string, sha256: string) {
  const saved = exactRow(await pinnedJSON(path, sha256),
    ["schema", "transactionHash", "requestDigest", "batch"], "batch_copy_format_unexpected");
  insist(saved.schema === "pirate.web2-activation-sidecar/1", "batch_schema_unexpected");
  const requestDigest = bytes32(saved.requestDigest);
  insist(hashJson(saved.batch) === requestDigest, "request_digest_mismatch", 409);
  return { batch: saved.batch, requestDigest,
    transactionHash: saved.transactionHash === null ? null : bytes32(saved.transactionHash) };
}

const BEFORE = ["result", "result-sha256", "result-format", "plan", "plan-sha256",
  "batch", "batch-sha256", "controller"] as const;

/** `recorded` is the digest from the first check. Every later copy must keep it. */
async function beforeApproval(args: Record<(typeof BEFORE)[number], string>, recorded?: Hex) {
  const controller = address(args.controller, "controller_invalid");
  const expected = checkContracts(await pinnedJSON(args.result, args["result-sha256"]),
    await pinnedJSON(args.plan, args["plan-sha256"]), args["result-format"]);

  const saved = await savedBatch(args.batch, args["batch-sha256"]);
  insist(saved.transactionHash === null, "batch_already_sent", 409);
  insist(recorded === undefined || saved.requestDigest === recorded, "digest_changed", 409);
  // The stock wallet check. It requires chain 6343, two zero-value calls, this
  // owner in both, and the same Learning contract and publisher in both.
  const batch = checkedCommunityActivationBatch(saved.batch, controller);
  same(batch.communityId, expected.communityId, "batch_community_mismatch");
  same(batch.calls[0].address, expected.directory, "batch_directory_mismatch");
  same(batch.calls[1].address, expected.dance, "batch_dance_mismatch");
  const first = decodeFunctionData({ abi: directoryV3Abi, data: batch.calls[0].data });
  insist(first.functionName === "configureHostedCommunity", "batch_call_unexpected", 409);
  const [, , selected, originSha256] = first.args;
  same(selected.learningRecords, expected.learning, "batch_learning_mismatch");
  // The stock check has already rebuilt this call exactly from these arguments.
  const second = decodeFunctionData({ abi: danceVerdictsAbi as unknown as Abi, data: batch.calls[1].data });
  const [commandId, , owner] = second.args as unknown as readonly [Hex, Hex, DancePayload<"configureOwner">];
  return {
    ok: true, check: recorded === undefined ? "before-approval-4" : "recheck-approval-4",
    requestDigest: saved.requestDigest, communityId: expected.communityId, directory: expected.directory,
    learning: expected.learning, dance: expected.dance, controller,
    // Every value in the two calls that has no independent source here.
    compareByHand: {
      publisher: selected.publisher.toLowerCase(),
      operatorPayments: selected.operatorPayments.toLowerCase(),
      configurationUri: selected.uri,
      configurationSha256: selected.sha256Digest,
      originSha256,
      commandId,
      validFromSeconds: String(owner.validFromSeconds),
      expiresAtSeconds: String(owner.expiresAtSeconds),
    },
  };
}

async function afterApproval(argv: string[]) {
  const args = options(argv, ["batch", "batch-sha256", "request-digest"]);
  const recorded = bytes32(args["request-digest"]);
  const saved = await savedBatch(args.batch, args["batch-sha256"]);
  insist(saved.requestDigest === recorded, "digest_changed", 409);
  // Once the wallet opened, an empty hash does not show that nothing was sent.
  insist(saved.transactionHash !== null, "result_unknown", 409);
  return { ok: true, check: "after-approval-4", requestDigest: recorded, transactionHash: saved.transactionHash };
}

await report(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "before") return beforeApproval(options(rest, BEFORE));
  if (command === "recheck") {
    const args = options(rest, [...BEFORE, "request-digest"]);
    return beforeApproval(args, bytes32(args["request-digest"]));
  }
  insist(command === "after", "launch_arguments_invalid");
  return afterApproval(rest);
});
