#!/usr/bin/env node
/** Sends the two launch contracts on MegaETH testnet 6343, one reviewed step at
 * a time. See docs/self-hosting/launch-contracts.md.
 *
 * `stock-command` prints the stock dry run. `prepare` reads the chain and saves
 * one exact public operation. `review` reads the chain again, rebuilds that
 * operation and prints what it would do, with a digest to approve. `send` needs
 * the review's digest, takes one permanent claim, signs once and broadcasts
 * once. `verify` follows the original hash and reads the contracts at a safe
 * block, or at the current one when the terms allow inclusion. Only `send` can
 * open the signer or use a method that is not a read.
 *
 * Any send without a clear reply and a saved receipt is a final hold. There is
 * no retry, replacement, fee bump, funding or recovery. */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { createJSON, hash } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, readPrivateText } from "../deploy/linux/installed-records.ts";
import { amount, bytes32, canonical, hashJson, insist, integer } from "../packages/community/common.ts";
import { checkSigned, fixedRpc, observeStep, proveStep, readOnlyRpc, type StepProof } from "./launch-contracts-chain.ts";
import {
  fixed,
  launchCommand,
  launchOperation,
  launchReview,
  launchSteps,
  launchTransaction,
  ownCode,
  readInputs,
  readLaunchContracts,
  readTerms,
  stockCommand,
  type LaunchContracts,
  type LaunchOperation,
  type LaunchReview,
  type LaunchStep,
  type LearningProof,
} from "./launch-contracts-plan.ts";
import { launchSigner, type OpenLaunchSigner } from "./launch-contracts-signer.ts";
import type { CommunityActivationDeploymentReceipt } from "./megaeth/deploy-community-activation.ts";
import { boundedPilotRpc, type PilotRpc } from "./megaeth/pilot-eip1559-reader.ts";

/** For tests. The command line always uses the defaults. */
export interface LaunchContractPorts {
  rpc?: () => PilotRpc;
  openSigner?: OpenLaunchSigner;
  clock?: () => number;
}
const COMMAND_LIMIT_MS = 600_000;
const READ_FAILURES: readonly (string | null)[] = [
  "launch_contract_rpc_unavailable", "launch_contract_rpc_reply", "launch_contract_safe_stale",
  "launch_contract_record_unreadable",
];
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
const recordPath = (launch: LaunchContracts, name: string) => join(launch.inputs.stateDirectory, `${name}.json`);

const stored = <T>(launch: LaunchContracts, name: string) =>
  fixed("launch_contract_record_unreadable", async (): Promise<T | undefined> => {
    try {
      return await readPrivateJSON<T>(recordPath(launch, name));
    } catch (error) {
      if (errno(error) === "ENOENT") return undefined;
      throw error;
    }
  });
/** Writes once. A later value must equal the first one. Returns the file's SHA-256. */
async function keep(launch: LaunchContracts, name: string, value: unknown) {
  try {
    return (await createJSON(launch.inputs.stateDirectory, name, value)).sha256;
  } catch (error) {
    if (errno(error) !== "EEXIST") throw error;
    const saved = await readPrivateText(recordPath(launch, name));
    insist(canonical(JSON.parse(saved)) === canonical(value), "launch_contract_record_changed");
    return hash(saved);
  }
}
/** Accepts a repeated Learning proof. It must equal the record. The exception is a
 * record first made on inclusion: until one proof at a safe block settles it, the
 * same transaction and contract may have moved to another block. The first record
 * is never rewritten, and a record without the inclusion mark is always exact. */
async function repeatLearning(launch: LaunchContracts, proof: StepProof, code: string) {
  const saved = await stored<StepProof>(launch, "verified-learning");
  insist(saved, "launch_contract_learning_not_verified");
  const mark = await stored<{ transactionHash: Hex }>(launch, "included-learning");
  const settled = mark && await stored<StepProof>(launch, "settled-learning");
  if (!mark || settled) return insist(canonical(settled ?? saved) === canonical(proof), code);
  insist(
    [mark.transactionHash, saved.transactionHash].every((hash) => hash === proof.transactionHash) &&
      canonical(saved.contract) === canonical(proof.contract),
    code,
  );
  if (launch.terms.confirmation !== "included") await keep(launch, "settled-learning", proof);
}
async function keepProof(launch: LaunchContracts, step: LaunchStep, proof: StepProof) {
  if (step === "learning") {
    if (await stored(launch, "verified-learning")) return repeatLearning(launch, proof, "launch_contract_record_changed");
    if (launch.terms.confirmation === "included")
      await keep(launch, "included-learning", { transactionHash: proof.transactionHash });
  }
  await keep(launch, `verified-${step}`, proof);
}
const unclaimed = async (launch: LaunchContracts, step: LaunchStep) =>
  insist(!(await stored(launch, `claim-${step}`)), "launch_contract_already_claimed");

/** Bound to the fixed inputs and the plan. The terms are compared where an operation is reused. */
async function storedOperation(launch: LaunchContracts, step: LaunchStep, digest: Hex) {
  const operation = await stored<LaunchOperation>(launch, `operation-${step}-${digest.slice(2)}`);
  insist(operation, "launch_contract_operation_not_found");
  insist(
    hashJson(operation) === digest && operation.step === step && operation.inputsSha256 === launch.inputsSha256 &&
      operation.planSha256 === launch.planSha256,
    "launch_contract_operation_changed",
  );
  return operation;
}
async function storedReview(launch: LaunchContracts, step: LaunchStep, digest: Hex) {
  const review = await stored<LaunchReview>(launch, `review-${step}-${digest.slice(2)}`);
  insist(review, "launch_contract_review_not_found");
  insist(
    hashJson(review) === digest && review.schema === "pirate.launch-contract-review/2" && review.step === step,
    "launch_contract_review_changed",
  );
  return review;
}
/** Everything a review shows must follow from its stored operation. The base fee,
 * gas estimate, data fee and safe block were read at review time, so they must be
 * possible under the reviewed limits. The review time must be inside the window. */
const requireReview = (launch: LaunchContracts, review: LaunchReview, operation: LaunchOperation, now: number) =>
  fixed("launch_contract_review_changed", () => {
    const { anchor, baseFeePerGasWei, estimatedGas, dataFeeQuoteWei } = review.observed, { terms } = launch;
    const prepared = operation.observed, { number, hash, timestampS } = anchor;
    const shown = launchReview(launch, operation, hashJson(operation), {
      anchor: { number, hash, timestampS }, nonce: prepared.nonce, balanceWei: prepared.balanceWei,
      baseFeePerGasWei, estimatedGas, dataFeeQuoteWei,
    }, review.reviewedAtMs);
    insist(canonical(shown) === canonical(review), "launch_contract_review_changed");
    integer(review.reviewedAtMs, operation.preparedAtMs, Math.min(now, operation.expiresAtMs - 1));
    const age = BigInt(Math.floor(review.reviewedAtMs / 1000)) - amount(timestampS), gas = amount(estimatedGas);
    amount(number);
    insist(
      age >= 0n && age <= BigInt(terms.maxSafeAgeSeconds) &&
        (number !== prepared.anchor.number || bytes32(hash) === prepared.anchor.hash) && bytes32(hash) === hash &&
        amount(baseFeePerGasWei) <= amount(terms.maxFeePerGasWei) && gas > 0n && gas <= amount(terms.gas) &&
        amount(dataFeeQuoteWei) <= amount(terms.dataFeeReserveWei),
      "launch_contract_review_changed",
    );
  });
async function prove(launch: LaunchContracts, step: LaunchStep, rpc: PilotRpc, clock: () => number) {
  const claim = await stored<{ operationDigest: Hex }>(launch, `claim-${step}`);
  insist(claim, "launch_contract_not_claimed");
  const signed = await stored<{ operationDigest: Hex; transactionHash: Hex }>(launch, `signed-${step}`);
  insist(signed && signed.operationDigest === claim.operationDigest, "launch_contract_hash_not_recorded");
  const operation = await storedOperation(launch, step, claim.operationDigest);
  const sent = { hash: signed.transactionHash, transaction: operation.transaction };
  return { operation, result: await proveStep(rpc, launch, step, sent, clock) };
}

/** Rereads everything a step depends on. Dance also repeats the Learning proof. */
async function ready(launch: LaunchContracts, step: LaunchStep, rpc: PilotRpc, clock: () => number) {
  if (step === "learning") return { observed: await observeStep(rpc, launch, step, clock), learning: null };
  insist(await stored(launch, "verified-learning"), "launch_contract_learning_not_verified");
  const { operation: previous, result } = await prove(launch, "learning", rpc, clock);
  insist(result.state === "verified", "launch_contract_learning_not_verified");
  await repeatLearning(launch, result.proof, "launch_contract_learning_not_verified");
  const { transactionHash, blockNumber, contract, executionFeeWei } = result.proof;
  const learning: LearningProof = {
    address: contract.address, runtimeCodeHash: contract.runtimeCodeHash, transactionHash, blockNumber,
  };
  const observed = await observeStep(rpc, launch, step, clock);
  insist(observed.nonce === previous.transaction.nonce + 1, "launch_contract_nonce_not_next");
  // Only Learning's execution fee is subtracted. Its data and operator fee is not
  // in the proof, so an unreviewed transfer up to that fee is not seen here.
  const explained = amount(previous.observed.balanceWei) - amount(executionFeeWei) + amount(launch.terms.reviewedTopUpWei);
  insist(amount(observed.balanceWei) <= explained, "launch_contract_unreviewed_funds");
  return { observed, learning };
}

/** The operation must still follow from the reviewed files and the present chain, and be in
 * time. The nonce and balance must be exactly the prepared ones, so an increase also stops. */
async function stillCurrent(
  launch: LaunchContracts, operation: LaunchOperation, rpc: PilotRpc, clock: () => number,
) {
  const { observed, learning } = await ready(launch, operation.step, rpc, clock);
  const rebuilt = launchOperation(
    launch, operation.step, { ...operation.observed, nonce: observed.nonce, balanceWei: observed.balanceWei },
    learning, operation.preparedAtMs,
  );
  insist(canonical(rebuilt) === canonical(operation), "launch_contract_changed_since_approval");
  const now = clock();
  insist(now >= operation.preparedAtMs && now < operation.expiresAtMs, "launch_contract_approval_expired");
  return observed;
}

interface Dispatch { state: "sent" | "not-sent" | "unknown" }

async function send(
  launch: LaunchContracts, step: LaunchStep, reviewDigest: Hex, openSigner: OpenLaunchSigner,
  rpc: PilotRpc, clock: () => number,
) {
  const { inputs, terms } = launch, save = (name: string, value: unknown) => createJSON(inputs.stateDirectory, name, value);
  const review = await storedReview(launch, step, reviewDigest), operationDigest = review.operationDigest;
  insist(isDigest(operationDigest), "launch_contract_review_changed");
  const operation = await storedOperation(launch, step, operationDigest);
  await unclaimed(launch, step);
  await requireReview(launch, review, operation, clock());
  const current = () => stillCurrent(launch, operation, readOnlyRpc(rpc), clock);
  await current();
  const signer = await fixed("launch_contract_signer_unavailable", () =>
    openSigner({ key: inputs.signerKey, infisicalUrl: inputs.infisicalUrl, rpcUrl: terms.rpcUrl, unsignedHash: operation.unsignedHash }));
  insist(signer.address.toLowerCase() === inputs.sender, "launch_contract_signer_address");
  // Opening the key can be slow, so read again before the claim is spent.
  await current();
  try {
    await save(`claim-${step}`, { operationDigest, reviewDigest, claimedAtMs: clock() });
  } catch (error) {
    insist(errno(error) !== "EEXIST", "launch_contract_already_claimed");
    throw error;
  }

  // The claim is permanent. From here every exit is a final result for review.
  let state: Dispatch["state"] = "not-sent", reason: string | null = "signing_failed", detail: string | null = null;
  let transactionHash: Hex | null = null;
  try {
    const tx = launchTransaction(launch.steps[step], operation.transaction.nonce, operation.transaction);
    const raw = await signer.signTransaction(tx);
    reason = "signed_transaction_refused";
    transactionHash = await checkSigned(launch, tx, raw);
    reason = "hash_not_saved";
    await save(`signed-${step}`, { operationDigest, transactionHash });
    try {
      await current();
    } catch (error) {
      detail = ownCode(error);
      reason = READ_FAILURES.includes(detail) ? "read_failed_after_signing" : "state_changed_after_signing";
      throw error;
    }
    reason = "attempt_not_saved";
    await save(`attempt-${step}`, { operationDigest, transactionHash });
    state = "unknown";
    reason = "broadcast_reply_unclear";
    // The only request in this command that is not a read.
    if ((await rpc.request("eth_sendRawTransaction", [raw])) === transactionHash) {
      state = "sent";
      reason = null;
    }
  } catch {
    // Signer and RPC error text may hold private detail, so only fixed codes are kept.
  }
  const outcome = { state, reason, detail, step, operationDigest, reviewDigest, transactionHash };
  try {
    await save(`dispatch-${step}`, outcome);
    return { ...outcome, recorded: true, held: state !== "sent" };
  } catch {
    // A failed save can still leave a file, so a second record keeps `verify` held.
    await save(`hold-${step}`, { operationDigest, reason: "receipt_not_saved" }).catch(() => {});
    const lost = state === "sent" ? { state: "unknown" as const, reason: "receipt_not_saved" } : {};
    return { ...outcome, ...lost, recorded: false, held: true };
  }
}

/** The stock receipt shape, with both contracts at the top level. */
async function saveResult(launch: LaunchContracts, learning: StepProof, dance: StepProof) {
  const { source, deploymentBlock } = dance.contract, name = "launch-contracts-result";
  insist(source && deploymentBlock, "launch_contract_result");
  const outcome = (proof: StepProof) => ({
    status: "deployed" as const, transactionHash: proof.transactionHash, blockNumber: proof.blockNumber,
    runtimeCodeHash: proof.contract.runtimeCodeHash, admitted: false,
  });
  const result: CommunityActivationDeploymentReceipt = {
    ...launch.plan,
    dryRun: false,
    learningRecords: { ...launch.plan.learningRecords, ...outcome(learning) },
    danceVerdicts: {
      ...launch.plan.danceVerdicts, ...outcome(dance), deploymentBlock, sourceHash: source.sourceHash as Hex,
    },
    source,
  };
  return { resultFile: recordPath(launch, name), resultSha256: await keep(launch, name, result) };
}

async function verify(launch: LaunchContracts, step: LaunchStep, rpc: PilotRpc, clock: () => number) {
  const { operation, result } = await prove(launch, step, rpc, clock);
  const dispatch = (await stored<Dispatch>(launch, `dispatch-${step}`))?.state ?? "not-recorded";
  // Only a clear reply with a saved receipt lets a proof count. Finding the original later does not lift a hold.
  const held = dispatch !== "sent" || !!(await stored(launch, `hold-${step}`));
  const status = {
    step, operationDigest: hashJson(operation), held, dispatch, attempted: !!(await stored(launch, `attempt-${step}`)),
  };
  if (result.state !== "verified") return { ...status, ...result };
  const anchor = launch.terms.confirmation === "included" ? { included: result.safe } : { safe: result.safe };
  const proven = { ...status, state: result.state, ...result.proof, ...anchor };
  if (held) return proven;
  if (step === "learning") {
    await keepProof(launch, step, result.proof);
    return proven;
  }
  // An included Learning may have moved since its first proof. The result names its present block.
  const { result: learning } = await prove(launch, "learning", rpc, clock);
  insist(learning.state === "verified", "launch_contract_learning_not_verified");
  await repeatLearning(launch, learning.proof, "launch_contract_learning_not_verified");
  // Dance stores its block. In another block it is another contract, so this proof is always exact.
  await keepProof(launch, step, result.proof);
  return { ...proven, ...await saveResult(launch, learning.proof, result.proof) };
}

const isDigest = (value: string | undefined): value is Hex => /^0x[0-9a-f]{64}$/.test(value ?? "");

export async function launchContractsMain(args = process.argv.slice(2), ports: LaunchContractPorts = {}) {
  const { values } = await fixed("launch_contract_usage", () => parseArgs({
    args,
    strict: true,
    options: {
      action: { type: "string" }, step: { type: "string" }, operation: { type: "string" }, approve: { type: "string" },
      inputs: { type: "string" }, "inputs-sha256": { type: "string" },
      terms: { type: "string" }, "terms-sha256": { type: "string" },
      plan: { type: "string" }, "plan-sha256": { type: "string" },
    },
  }));
  const { action, approve, operation: reviewing, inputs, terms, plan } = values;
  const inputsSha256 = values["inputs-sha256"], termsSha256 = values["terms-sha256"], planSha256 = values["plan-sha256"];
  insist(inputs && inputsSha256 && terms && termsSha256, "launch_contract_usage");
  if (action === "stock-command") {
    insist(!plan && !planSha256 && !values.step && !approve && !reviewing, "launch_contract_usage");
    const invocation = stockCommand(await readInputs(inputs, inputsSha256), await readTerms(terms, termsSha256, "learning"));
    return { state: "printed" as const, invocation };
  }
  const step = launchSteps.find((name) => name === values.step);
  insist(
    (action === "prepare" || action === "review" || action === "send" || action === "verify") && step && plan && planSha256 &&
      (action === "send" ? isDigest(approve) : approve === undefined) &&
      (action === "review" ? isDigest(reviewing) : reviewing === undefined),
    "launch_contract_usage",
  );
  const files = { inputs, inputsSha256, terms, termsSha256, plan, planSha256 }, launch = await readLaunchContracts(files, step);
  const clock = ports.clock ?? Date.now;
  const port = fixedRpc(ports.rpc?.() ?? boundedPilotRpc(launch.terms.rpcUrl, Date.now() + COMMAND_LIMIT_MS));
  if (action === "send") return send(launch, step, approve as Hex, ports.openSigner ?? launchSigner(), port, clock);

  const rpc = readOnlyRpc(port);
  if (action === "verify") return verify(launch, step, rpc, clock);
  if (action === "prepare") {
    await unclaimed(launch, step);
    const { observed, learning } = await ready(launch, step, rpc, clock);
    const operation = launchOperation(launch, step, observed, learning, clock());
    const operationDigest = hashJson(operation), name = `operation-${step}-${operationDigest.slice(2)}`;
    await keep(launch, name, operation);
    return {
      state: "prepared" as const, operationDigest, operation, operationFile: recordPath(launch, name),
      invocation: launchCommand("review", step, files, operationDigest),
    };
  }
  const operationDigest = reviewing as Hex, operation = await storedOperation(launch, step, operationDigest);
  await unclaimed(launch, step);
  const observed = await stillCurrent(launch, operation, rpc, clock);
  const review = launchReview(launch, operation, operationDigest, observed, clock());
  // The same check as in `send`, so a saved review is never one that `send` must refuse.
  await requireReview(launch, review, operation, review.reviewedAtMs);
  const reviewDigest = hashJson(review), name = `review-${step}-${reviewDigest.slice(2)}`;
  await keep(launch, name, review);
  return {
    state: "reviewed" as const, reviewDigest, review, operation, reviewFile: recordPath(launch, name),
    invocation: launchCommand("send", step, files, reviewDigest),
  };
}

/** A held step is always an error, whatever its state says. */
export const launchExitCode = (result: { state: string; held?: boolean }) =>
  result.held || !["printed", "prepared", "reviewed", "sent", "verified"].includes(result.state) ? 1 : 0;

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.umask(0o077);
  launchContractsMain()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exitCode = launchExitCode(result);
    })
    .catch((error: unknown) => {
      // Only this command's own fixed codes are printed. Other text may hold detail.
      process.stderr.write(`${ownCode(error) ?? "launch_contract_failed"}\n`);
      process.exitCode = 1;
    });
}
