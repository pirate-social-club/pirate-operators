// Reviewed files, the stock dry-run plan, the exact operation and the review a
// person approves. This file reads no chain and opens no key.
import { isAbsolute, join } from "node:path";
import { concatHex, encodeDeployData, keccak256, serializeTransaction, type Abi, type Address, type Hex } from "viem";
import { hash, rawDigest } from "../deploy/linux/backend-state.ts";
import { readPrivateText } from "../deploy/linux/installed-records.ts";
import { amount, bytes32, CommunityError, exact, insist, integer, object, text } from "../packages/community/common.ts";
import { danceCapturePolicyRuntime, danceVerdictsAbi, danceVerdictsBuild } from "../packages/dance-chain/v2/abi.ts";
import { infisicalEnvironment, infisicalTarget } from "../packages/community/infisical-target.ts";
import { learningResultsV5Abi, learningResultsV5Build } from "../packages/protocol/generated/learning-results-v5.ts";
import type { SecretLocator } from "./launch-deploy.ts";
import {
  CANONICAL_CREATE2_FACTORY, create2Address, MEGAETH_TESTNET_CHAIN_ID, type CommunityActivationDeploymentReceipt,
} from "./megaeth/deploy-community-activation.ts";

export const launchSteps = ["learning", "dance"] as const;
export type LaunchStep = (typeof launchSteps)[number];
interface PinnedContract { address: Address; runtimeHash: Hex }
/** Fixed for both steps. A change after Learning blocks Dance. */
export interface LaunchContractInputs {
  schema: "pirate.launch-contract-inputs/2";
  chainId: 6343;
  sourceCommit: string;
  runtimeTemplates: Record<LaunchStep, Hex>;
  genesisHash: Hex;
  communityId: Hex;
  saltVersion: number;
  sender: Address;
  signerKey: SecretLocator;
  /** The Infisical site that holds the signer key. Omitted means the default site. */
  infisicalUrl?: string;
  stateDirectory: string;
  directory: PinnedContract;
  posts: PinnedContract;
  capturePolicy: PinnedContract;
  feeOracle: { address: Address; proxyRuntimeHash: Hex; implementation: Address; implementationRuntimeHash: Hex };
}
/** Reviewed separately for each step, so Dance can take fresh values. */
export interface LaunchTerms {
  /** Only zero-value setup operations may use inclusion. Bound by the reviewed terms digest. */
  confirmation?: "included";
  schema: "pirate.launch-contract-terms/1";
  step: LaunchStep;
  rpcUrl: string;
  maxSafeAgeSeconds: number;
  approvalWindowSeconds: number;
  walletBalanceCapWei: string;
  gas: string;
  maxFeePerGasWei: string;
  maxPriorityFeePerGasWei: string;
  /** Highest accepted data and operator fee quote. A quote is not a charge cap. */
  dataFeeReserveWei: string;
  /** Learning only: kept in the wallet for Dance. */
  danceReserveWei: string;
  /** Dance only: an approved top-up since Learning. */
  reviewedTopUpWei: string;
}
export interface PlannedContract {
  contract: "LearningResultsV5" | "DanceVerdictsV2";
  address: Address;
  salt: Hex;
  data: Hex;
  initCode: Hex;
  initCodeHash: Hex;
  /** Named values in constructor order. The calldata was checked to end with them. */
  constructorArguments: Record<string, unknown>;
  /** Dance is null because its deployment block is part of its runtime. */
  runtimeCodeHash: Hex | null;
}
export interface LaunchFiles {
  inputs: string; inputsSha256: string; terms: string; termsSha256: string; plan: string; planSha256: string;
}
export interface LaunchContracts {
  inputs: LaunchContractInputs;
  inputsSha256: string;
  terms: LaunchTerms;
  termsSha256: string;
  plan: CommunityActivationDeploymentReceipt;
  planSha256: string;
  steps: Record<LaunchStep, PlannedContract>;
}

// The public Anvil accounts. A fixture sender is never a launch identity.
const FIXTURE_SENDERS = new Set([
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
  "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
  "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65", "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc",
  "0x976ea74026e726554db657fa54763abd0c3a0aa9", "0x14dc79964da2c08b23698b3d3cc7ca32193d9955",
  "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f", "0xa0ee7a142d267c1f36714e4a8f75612f20a79720",
]);

export const ownCode = (error: unknown) =>
  error instanceof CommunityError && /^launch_contract_[A-Za-z0-9_]{1,80}$/.test(error.code) ? error.code : null;
/** Keeps this command's own codes. Any other error may quote private text, so it becomes `code`. */
export async function fixed<T>(code: string, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw ownCode(error) ? error : new CommunityError(code, 409);
  }
}

function address(value: unknown): Address {
  insist(typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value) && BigInt(value) > 0n, "launch_contract_address");
  return value as Address;
}
async function reviewed<T>(path: string, sha256: string, check: (value: Record<string, unknown>) => T | Promise<T>): Promise<T> {
  insist(isAbsolute(path) && rawDigest(sha256), "launch_contract_usage");
  const body = await fixed("launch_contract_file_unreadable", () => readPrivateText(path));
  insist(hash(body) === sha256, "launch_contract_file_digest");
  return fixed("launch_contract_file_invalid", () => check(object(JSON.parse(body))));
}

export const readInputs = (path: string, sha256: string) => reviewed(path, sha256, async (value) => {
  exact(value, [
    "schema", "chainId", "sourceCommit", "runtimeTemplates", "genesisHash", "communityId", "saltVersion", "sender",
    "signerKey", "stateDirectory", "directory", "posts", "capturePolicy", "feeOracle",
    ...("infisicalUrl" in value ? ["infisicalUrl"] : []),
  ]);
  await fixed("launch_contract_signer_site", () => infisicalTarget(value.infisicalUrl));
  insist(value.schema === "pirate.launch-contract-inputs/2", "launch_contract_inputs_schema");
  insist(value.chainId === MEGAETH_TESTNET_CHAIN_ID, "launch_contract_chain_refused");
  insist(/^[0-9a-f]{40}$/.test(text(value.sourceCommit)), "launch_contract_source_commit");
  const templates = object(value.runtimeTemplates);
  exact(templates, launchSteps);
  insist(
    templates.learning === learningResultsV5Build.runtimeTemplateHash && templates.dance === danceVerdictsBuild.runtimeTemplateHash,
    "launch_contract_template_pin",
  );
  bytes32(value.genesisHash);
  bytes32(value.communityId);
  integer(value.saltVersion, 1, Number.MAX_SAFE_INTEGER);
  insist(!FIXTURE_SENDERS.has(address(value.sender)), "launch_contract_fixture_sender");
  const key = object(value.signerKey);
  exact(key, ["projectId", "environment", "secretPath", "secretName"]);
  await fixed("launch_contract_signer_key_reference", () => infisicalEnvironment(key.environment));
  // The same forms that the stock deploy launcher accepts.
  insist(
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(text(key.projectId)) &&
      /^(?:\/[A-Za-z0-9_-]{1,128}){1,16}$/.test(text(key.secretPath)) && /^[A-Z][A-Z0-9_]{0,127}$/.test(text(key.secretName)),
    "launch_contract_signer_key_reference",
  );
  insist(isAbsolute(text(value.stateDirectory)), "launch_contract_usage");
  for (const name of ["directory", "posts", "capturePolicy"]) {
    const pin = object(value[name]);
    exact(pin, ["address", "runtimeHash"]);
    address(pin.address);
    bytes32(pin.runtimeHash);
  }
  const oracle = object(value.feeOracle);
  exact(oracle, ["address", "proxyRuntimeHash", "implementation", "implementationRuntimeHash"]);
  address(oracle.address);
  address(oracle.implementation);
  bytes32(oracle.proxyRuntimeHash);
  bytes32(oracle.implementationRuntimeHash);
  const inputs = value as unknown as LaunchContractInputs;
  insist(
    inputs.capturePolicy.runtimeHash === keccak256(danceCapturePolicyRuntime as Hex),
    "launch_contract_capture_policy_pin",
  );
  return inputs;
});

export const stepMaximumWei = (terms: LaunchTerms) =>
  amount(terms.gas) * amount(terms.maxFeePerGasWei) + amount(terms.dataFeeReserveWei);
/** Before Learning, the wallet must be able to pay for both steps. */
export const requiredBalanceWei = (terms: LaunchTerms) => stepMaximumWei(terms) + amount(terms.danceReserveWei);

export const readTerms = (path: string, sha256: string, step: LaunchStep) => reviewed(path, sha256, (value) => {
  exact(value, [
    ...(value.confirmation === "included" ? ["confirmation"] : []),
    "schema", "step", "rpcUrl", "maxSafeAgeSeconds", "approvalWindowSeconds", "walletBalanceCapWei", "gas",
    "maxFeePerGasWei", "maxPriorityFeePerGasWei", "dataFeeReserveWei", "danceReserveWei", "reviewedTopUpWei",
  ]);
  insist(value.schema === "pirate.launch-contract-terms/1", "launch_contract_terms_schema");
  insist(value.step === step, "launch_contract_terms_step");
  const url = URL.parse(text(value.rpcUrl));
  // The address is printed, so it may not have a place where a token fits.
  insist(
    url && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
      ["/", "/rpc"].includes(url.pathname),
    "launch_contract_rpc_refused",
  );
  integer(value.maxSafeAgeSeconds, 1, 900);
  // How long the review of these terms holds. The nonce, balances and safe
  // block are still read again before the step is sent.
  integer(value.approvalWindowSeconds, 60, 2_592_000);
  insist(
    amount(value.gas) > 0n && amount(value.maxFeePerGasWei) > 0n && amount(value.dataFeeReserveWei) > 0n &&
      amount(value.maxPriorityFeePerGasWei) <= amount(value.maxFeePerGasWei),
    "launch_contract_fee_ceiling",
  );
  const reserve = amount(value.danceReserveWei), topUp = amount(value.reviewedTopUpWei);
  insist(step === "learning" ? reserve > 0n && topUp === 0n : reserve === 0n, "launch_contract_terms_reserve");
  insist(!value.confirmation || topUp === 0n, "launch_contract_terms_reserve");
  // The stock result carries canonical Dance source and no provisional state.
  insist(step !== "dance" || !value.confirmation, "launch_contract_dance_requires_safe");
  const terms = value as unknown as LaunchTerms;
  insist(requiredBalanceWei(terms) <= amount(value.walletBalanceCapWei), "launch_contract_budget_exceeds_cap");
  return terms;
});

const PLAN_FIELDS = [
  "schema", "dryRun", "chainId", "create2Factory", "saltVersion", "communityKey", "communityId", "directory",
  "directoryRuntimeHash", "posts", "postsRuntimeHash", "capturePolicy", "learningRecords", "danceVerdicts", "source", "transactions",
];

/** Reads the stock dry-run receipt. Its contracts must be at the top level. */
const readPlan = (inputs: LaunchContractInputs, path: string, sha256: string) => reviewed(path, sha256, (value) => {
  insist(
    Object.keys(value).length === PLAN_FIELDS.length && PLAN_FIELDS.every((key) => Object.hasOwn(value, key)),
    "launch_contract_plan_fields",
  );
  const plan = value as unknown as CommunityActivationDeploymentReceipt;
  insist(
    plan.schema === "pirate.community-activation-deployment/1" && plan.dryRun === true && plan.source === null,
    "launch_contract_plan_not_dry_run",
  );
  insist(plan.communityKey === null, "launch_contract_plan_has_community_key");
  insist(
    plan.chainId === inputs.chainId && plan.create2Factory === CANONICAL_CREATE2_FACTORY &&
      plan.saltVersion === inputs.saltVersion && plan.communityId === inputs.communityId &&
      plan.directory === inputs.directory.address && plan.directoryRuntimeHash === inputs.directory.runtimeHash &&
      plan.posts === inputs.posts.address && plan.postsRuntimeHash === inputs.posts.runtimeHash &&
      plan.capturePolicy.address === inputs.capturePolicy.address &&
      plan.capturePolicy.runtimeCodeHash === inputs.capturePolicy.runtimeHash,
    "launch_contract_plan_identity",
  );
  insist(plan.capturePolicy.status === "already-deployed", "launch_contract_capture_policy_missing");
  insist(
    plan.learningRecords.status === "dry-run" && plan.danceVerdicts.status === "dry-run",
    "launch_contract_already_deployed",
  );
  insist(Array.isArray(plan.transactions) && plan.transactions.length === 3, "launch_contract_plan_fields");
  const learningHash = bytes32(plan.learningRecords.runtimeCodeHash);
  const step = (
    index: 1 | 2, contract: PlannedContract["contract"], outcome: { address: Address; salt: Hex },
    abi: Abi, constructorArguments: Record<string, unknown>, runtimeCodeHash: Hex | null,
  ): PlannedContract => {
    const tx = plan.transactions[index]!, salt = bytes32(tx.salt);
    insist(typeof tx.data === "string" && /^0x(?:[0-9a-f]{2})+$/.test(tx.data), "launch_contract_calldata");
    const initCode = `0x${tx.data.slice(66)}` as Hex;
    const tail = encodeDeployData({ abi, bytecode: "0x", args: Object.values(constructorArguments) }).slice(2);
    insist(
      tx.contract === contract && tx.to === CANONICAL_CREATE2_FACTORY && tx.value === "0" &&
        concatHex([salt, initCode]) === tx.data && keccak256(initCode) === tx.initCodeHash &&
        initCode.length > tail.length + 2 && initCode.endsWith(tail) &&
        create2Address(salt, initCode) === tx.address && tx.address === outcome.address && salt === outcome.salt,
      "launch_contract_calldata",
    );
    return {
      contract, address: tx.address, salt, data: tx.data, initCode, initCodeHash: tx.initCodeHash,
      constructorArguments, runtimeCodeHash,
    };
  };
  const { directory, posts, capturePolicy, communityId } = inputs;
  const steps: Record<LaunchStep, PlannedContract> = {
    learning: step(
      1, "LearningResultsV5", plan.learningRecords, learningResultsV5Abi as unknown as Abi,
      { directory: directory.address, directoryRuntimeHash: directory.runtimeHash, communityId }, learningHash,
    ),
    dance: step(
      2, "DanceVerdictsV2", plan.danceVerdicts, danceVerdictsAbi as unknown as Abi,
      {
        configuration: {
          communityId,
          directory: directory.address,
          directoryRuntimeHash: directory.runtimeHash,
          learningRecords: plan.learningRecords.address,
          learningRecordsRuntimeHash: learningHash,
          posts: posts.address,
          postsRuntimeHash: posts.runtimeHash,
        },
        capturePolicy: capturePolicy.address,
        capturePolicyRuntimeHash: capturePolicy.runtimeHash,
      },
      null,
    ),
  };
  return { plan, steps };
});

export async function readLaunchContracts(files: LaunchFiles, step: LaunchStep): Promise<LaunchContracts> {
  const { inputsSha256, termsSha256, planSha256 } = files;
  const inputs = await readInputs(files.inputs, inputsSha256), terms = await readTerms(files.terms, termsSha256, step);
  return { inputs, inputsSha256, terms, termsSha256, planSha256, ...await readPlan(inputs, files.plan, planSha256) };
}

export interface Observation {
  anchor: { number: string; hash: Hex; timestampS: string };
  nonce: number;
  balanceWei: string;
  baseFeePerGasWei: string;
  estimatedGas: string;
  dataFeeQuoteWei: string;
}
export interface LearningProof {
  address: Address;
  runtimeCodeHash: Hex;
  transactionHash: Hex;
  blockNumber: string;
}

/** Decimal strings, as an operation stores them. */
export interface FeeLimits { gas: string; maxFeePerGas: string; maxPriorityFeePerGas: string }
export const feeLimits = (terms: LaunchTerms): FeeLimits => ({
  gas: terms.gas, maxFeePerGas: terms.maxFeePerGasWei, maxPriorityFeePerGas: terms.maxPriorityFeePerGasWei,
});

export function launchTransaction(planned: PlannedContract, nonce: number, fees: FeeLimits) {
  return {
    type: "eip1559" as const,
    chainId: 6343,
    nonce,
    to: CANONICAL_CREATE2_FACTORY as Address,
    data: planned.data,
    value: 0n,
    gas: amount(fees.gas),
    maxFeePerGas: amount(fees.maxFeePerGas),
    maxPriorityFeePerGas: amount(fees.maxPriorityFeePerGas),
    accessList: [],
  };
}

/** Everything public about one send. A review is made for exactly one of these. */
export function launchOperation(
  launch: LaunchContracts, step: LaunchStep, observed: Observation, learning: LearningProof | null, preparedAtMs: number,
) {
  const { inputs, terms } = launch, planned = launch.steps[step], fees = feeLimits(terms);
  const tx = launchTransaction(planned, observed.nonce, fees);
  return {
    schema: "pirate.launch-contract-operation/2" as const,
    step,
    contract: planned.contract,
    genesisHash: inputs.genesisHash,
    inputsSha256: launch.inputsSha256,
    termsSha256: launch.termsSha256,
    planSha256: launch.planSha256,
    stateDirectory: inputs.stateDirectory,
    from: inputs.sender,
    transaction: {
      type: tx.type,
      chainId: tx.chainId,
      nonce: tx.nonce,
      to: tx.to,
      value: "0",
      ...fees,
      accessList: [] as string[],
      data: tx.data,
    },
    unsignedHash: keccak256(serializeTransaction(tx)),
    expected: {
      address: planned.address,
      salt: planned.salt,
      initCodeHash: planned.initCodeHash,
      runtimeCodeHash: planned.runtimeCodeHash,
      communityId: inputs.communityId,
    },
    maximumWei: String(stepMaximumWei(terms)),
    requiredBalanceWei: String(requiredBalanceWei(terms)),
    learning,
    observed,
    preparedAtMs,
    expiresAtMs: preparedAtMs + terms.approvalWindowSeconds * 1000,
  };
}
export type LaunchOperation = ReturnType<typeof launchOperation>;

/** What the reviewer saw when the operation was read again. Its digest is the approval. */
export function launchReview(
  launch: LaunchContracts, operation: LaunchOperation, operationDigest: Hex, observed: Observation, reviewedAtMs: number,
) {
  return {
    schema: "pirate.launch-contract-review/2" as const,
    step: operation.step,
    contract: operation.contract,
    sourceCommit: launch.inputs.sourceCommit,
    operationDigest,
    unsignedHash: operation.unsignedHash,
    from: operation.from,
    nonce: operation.transaction.nonce,
    expectedAddress: operation.expected.address,
    constructorArguments: launch.steps[operation.step].constructorArguments,
    terms: launch.terms,
    maximumWei: operation.maximumWei,
    observed,
    reviewedAtMs,
    expiresAtMs: operation.expiresAtMs,
  };
}
export type LaunchReview = ReturnType<typeof launchReview>;

const shell = (words: string[]) =>
  words.map((word) => (/^[A-Za-z0-9_.\/:=-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)).join(" ");

export function stockCommand(inputs: LaunchContractInputs, terms: LaunchTerms) {
  return shell([
    "node", "harness/megaeth/deploy-community-activation.ts", "--dry-run", "--rpc", terms.rpcUrl,
    "--directory", inputs.directory.address, "--posts", inputs.posts.address, "--community-id", inputs.communityId,
    "--salt-version", String(inputs.saltVersion), "--out", join(inputs.stateDirectory, "stock-plan.json"),
  ]);
}
/** A review names its operation. A send names its review. */
export function launchCommand(action: "review" | "send", step: LaunchStep, files: LaunchFiles, digest: Hex) {
  return shell([
    "node", "harness/launch-contracts.ts", "--action", action, "--step", step,
    action === "review" ? "--operation" : "--approve", digest,
    "--inputs", files.inputs, "--inputs-sha256", files.inputsSha256, "--terms", files.terms, "--terms-sha256", files.termsSha256,
    "--plan", files.plan, "--plan-sha256", files.planSha256,
  ]);
}
