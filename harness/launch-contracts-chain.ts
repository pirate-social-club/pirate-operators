// Chain reads for the launch contracts. Every contract read is pinned to one
// safe block by hash. Nothing in this file sends.
import {
  decodeFunctionResult,
  encodeFunctionData,
  keccak256,
  padHex,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import type { CanonicalDanceSourceV2Json } from "../deploy/linux/web2-private-practice-release.ts";
import { agreesWithReceipt } from "../packages/community/canonical-transaction.ts";
import { amount, insist, object } from "../packages/community/common.ts";
import { danceCapturePolicyAbi, danceVerdictsAbi, danceVerdictsBuild, danceVerdictsRuntimeTemplate } from "../packages/dance-chain/v2/abi.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import {
  learningResultsV5Abi,
  learningResultsV5Build,
  learningResultsV5RuntimeTemplate,
} from "../packages/protocol/generated/learning-results-v5.ts";
import {
  feeLimits,
  fixed,
  launchTransaction,
  requiredBalanceWei,
  type LaunchContracts,
  type LaunchOperation,
  type LaunchStep,
  type Observation,
} from "./launch-contracts-plan.ts";
import {
  CANONICAL_CREATE2_FACTORY,
  CANONICAL_CREATE2_FACTORY_RUNTIME,
  DANCE_EXECUTION_RULE_V2,
  runtimeMatchesTemplate,
} from "./megaeth/deploy-community-activation.ts";
import type { PilotRpc } from "./megaeth/pilot-eip1559-reader.ts";

const READS = new Set([
  "eth_chainId", "eth_getBlockByNumber", "eth_getTransactionCount", "eth_getBalance", "eth_getCode", "eth_getStorageAt",
  "eth_estimateGas", "eth_call", "eth_getTransactionReceipt", "eth_getTransactionByHash",
]);
/** Gives every transport or node failure one fixed code. */
export const fixedRpc = (rpc: PilotRpc): PilotRpc => ({
  request: (method, params) => fixed("launch_contract_rpc_unavailable", () => rpc.request(method, params)),
});
/** Refuses every method that is not one of the reads above, before it leaves the command. */
export const readOnlyRpc = (rpc: PilotRpc): PilotRpc => ({
  async request(method, params) {
    insist(READS.has(method), "launch_contract_read_only");
    return rpc.request(method, params);
  },
});

const feeAbi = parseAbi([
  "function getL1Fee(bytes data) view returns (uint256)",
  "function getL1FeeUpperBound(uint256 size) view returns (uint256)",
  "function getOperatorFee(uint256 gas) view returns (uint256)",
]);
/** EIP-1967, as in pilot-eip1559-reader.ts. */
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const postsAbi = parseAbi(["function directory() view returns (address)"]);

const toHex = (n: bigint) => `0x${n.toString(16)}` as Hex;
function quantity(value: unknown) {
  insist(typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(value), "launch_contract_rpc_reply");
  return BigInt(value);
}
function bytes(value: unknown) {
  insist(typeof value === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(value), "launch_contract_rpc_reply");
  return value.toLowerCase() as Hex;
}
const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

async function block(rpc: PilotRpc, tag: string) {
  const b = object(await rpc.request("eth_getBlockByNumber", [tag, false])), hash = bytes(b.hash);
  insist(hash.length === 66, "launch_contract_rpc_reply");
  return { number: quantity(b.number), hash, timestamp: quantity(b.timestamp), baseFee: b.baseFeePerGas,
    transactions: b.transactions };
}
type Block = Awaited<ReturnType<typeof block>>;
const at = (b: Block) => ({ blockHash: b.hash, requireCanonical: true });

async function requireChain(rpc: PilotRpc) {
  insist(quantity(await rpc.request("eth_chainId", [])) === 6343n, "launch_contract_wrong_chain");
}
function requireFresh(launch: LaunchContracts, safe: Block, clock: () => number) {
  const age = BigInt(Math.floor(clock() / 1000)) - safe.timestamp;
  insist(age >= 0n && age <= BigInt(launch.terms.maxSafeAgeSeconds), "launch_contract_safe_stale");
}
/** Checks the chain, its genesis and a fresh block at the reviewed confirmation level. */
async function safeBlock(rpc: PilotRpc, launch: LaunchContracts, clock: () => number) {
  await requireChain(rpc);
  insist((await block(rpc, "0x0")).hash === launch.inputs.genesisHash, "launch_contract_wrong_genesis");
  const safe = await block(rpc, launch.terms.confirmation === "included" ? "latest" : "safe");
  requireFresh(launch, safe, clock);
  return safe;
}
/** After all reads, the same block must still be canonical and fresh. */
async function finish(rpc: PilotRpc, launch: LaunchContracts, safe: Block, clock: () => number) {
  insist((await block(rpc, toHex(safe.number))).hash === safe.hash, "launch_contract_safe_changed");
  await requireChain(rpc);
  requireFresh(launch, safe, clock);
}
const codeAt = async (rpc: PilotRpc, address: Address, where: object | string) =>
  bytes(await rpc.request("eth_getCode", [address, where]));
async function call(rpc: PilotRpc, address: Address, abi: Abi, functionName: string, args: readonly unknown[], safe: Block) {
  const data = encodeFunctionData({ abi, functionName, args });
  const result = bytes(await rpc.request("eth_call", [{ to: address, data }, at(safe)]));
  insist(result !== "0x", "launch_contract_rpc_reply");
  return decodeFunctionResult({ abi, functionName, data: result });
}

async function sharedContracts(rpc: PilotRpc, launch: LaunchContracts, safe: Block) {
  insist(
    (await codeAt(rpc, CANONICAL_CREATE2_FACTORY, at(safe))) === CANONICAL_CREATE2_FACTORY_RUNTIME,
    "launch_contract_factory_changed",
  );
  const { directory, posts, capturePolicy } = launch.inputs;
  for (const pin of [directory, posts, capturePolicy])
    insist(keccak256(await codeAt(rpc, pin.address, at(safe))) === pin.runtimeHash, "launch_contract_shared_changed");
  insist(
    same(await call(rpc, posts.address, postsAbi, "directory", [], safe), directory.address) &&
      same(await call(rpc, capturePolicy.address, danceCapturePolicyAbi as unknown as Abi, "VERSION", [], safe), 2),
    "launch_contract_shared_changed",
  );
}

/** The data and operator fee quote, from the reviewed oracle code only. */
async function dataFee(rpc: PilotRpc, launch: LaunchContracts, unsigned: Hex, gas: bigint, safe: Block) {
  const o = launch.inputs.feeOracle;
  insist(
    keccak256(await codeAt(rpc, o.address, at(safe))) === o.proxyRuntimeHash &&
      keccak256(await codeAt(rpc, o.implementation, at(safe))) === o.implementationRuntimeHash &&
      bytes(await rpc.request("eth_getStorageAt", [o.address, IMPLEMENTATION_SLOT, at(safe)])) === padHex(o.implementation, { size: 32 }),
    "launch_contract_fee_oracle_changed",
  );
  const quote = async (name: string, argument: unknown) =>
    BigInt(String(await call(rpc, o.address, feeAbi as Abi, name, [argument], safe)));
  const exactFee = await quote("getL1Fee", unsigned);
  const sizeFee = await quote("getL1FeeUpperBound", BigInt((unsigned.length - 2) / 2));
  return (exactFee > sizeFee ? exactFee : sizeFee) + (await quote("getOperatorFee", gas));
}

function runtimeMatches(launch: LaunchContracts, step: LaunchStep, code: Hex) {
  return step === "learning"
    ? runtimeMatchesTemplate(code, learningResultsV5RuntimeTemplate as Hex, learningResultsV5Build.immutableReferences) &&
        keccak256(code) === launch.steps.learning.runtimeCodeHash
    : runtimeMatchesTemplate(code, danceVerdictsRuntimeTemplate as Hex, danceVerdictsBuild.immutableReferences);
}
/** Dance stores ten fixed words. Nine are reviewed values, and the last is its deployment block. */
function danceDeploymentBlock(launch: LaunchContracts, code: Hex) {
  const { communityId, directory, posts, capturePolicy } = launch.inputs, learning = launch.steps.learning;
  const references: readonly (readonly { start: number; length: number }[])[] = Object.values(danceVerdictsBuild.immutableReferences);
  const words = references.map((ranges) => {
    const copies = new Set(ranges.map(({ start, length }) => code.slice(2 + start * 2, 2 + (start + length) * 2)));
    insist(copies.size === 1, "launch_contract_immutables");
    return `0x${[...copies][0]}`;
  });
  for (const expected of [
    communityId, padHex(directory.address, { size: 32 }), directory.runtimeHash, padHex(learning.address, { size: 32 }),
    learning.runtimeCodeHash!, padHex(posts.address, { size: 32 }), posts.runtimeHash,
    padHex(capturePolicy.address, { size: 32 }), capturePolicy.runtimeHash,
  ]) {
    const index = words.indexOf(expected);
    insist(index >= 0, "launch_contract_immutables");
    words.splice(index, 1);
  }
  insist(words.length === 1, "launch_contract_immutables");
  return BigInt(words[0]!);
}

async function readStep(
  rpc: PilotRpc, launch: LaunchContracts, step: LaunchStep, clock: () => number,
): Promise<Observation> {
  const { inputs, terms } = launch, planned = launch.steps[step];
  const safe = await safeBlock(rpc, launch, clock);
  await sharedContracts(rpc, launch, safe);
  for (const where of [at(safe), "latest"]) {
    insist((await codeAt(rpc, inputs.sender, where)) === "0x", "launch_contract_sender_has_code");
    insist((await codeAt(rpc, planned.address, where)) === "0x", "launch_contract_target_occupied");
  }
  const nonces: bigint[] = [];
  for (const where of ["latest", "pending", at(safe)])
    nonces.push(quantity(await rpc.request("eth_getTransactionCount", [inputs.sender, where])));
  insist(nonces.every((n) => n === nonces[0]), "launch_contract_nonce_not_settled");
  const nonce = Number(nonces[0]);
  insist(Number.isSafeInteger(nonce), "launch_contract_rpc_reply");

  const fees = [quantity(safe.baseFee), quantity((await block(rpc, "latest")).baseFee)];
  const baseFee = fees[0]! > fees[1]! ? fees[0]! : fees[1]!;
  insist(baseFee <= amount(terms.maxFeePerGasWei), "launch_contract_base_fee_ceiling");
  const balance = quantity(await rpc.request("eth_getBalance", [inputs.sender, at(safe)]));
  insist(balance <= amount(terms.walletBalanceCapWei), "launch_contract_balance_above_cap");
  insist(balance >= requiredBalanceWei(terms), "launch_contract_balance_low");

  // Running the init code shows the runtime that the send would leave behind.
  const simulated = bytes(await rpc.request("eth_call", [{ data: planned.initCode }, at(safe)]));
  insist(simulated !== "0x" && runtimeMatches(launch, step, simulated), "launch_contract_simulated_runtime");
  // Dance stores block.number (DanceVerdictAuthorityV2.sol:137). Run at the safe
  // block, it must give that block, or the check after the send could not pass.
  if (step === "dance")
    insist(danceDeploymentBlock(launch, simulated) === safe.number, "launch_contract_simulated_block");
  const tx = launchTransaction(planned, nonce, feeLimits(terms));
  const estimate = quantity(await rpc.request("eth_estimateGas", [
    {
      from: inputs.sender, to: tx.to, data: tx.data, value: "0x0", nonce: toHex(BigInt(nonce)), gas: toHex(tx.gas),
      maxFeePerGas: toHex(tx.maxFeePerGas), maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas),
    },
    at(safe),
  ]));
  insist(estimate > 0n && estimate <= tx.gas, "launch_contract_gas_ceiling");
  const quoted = await dataFee(rpc, launch, serializeTransaction(tx), tx.gas, safe);
  insist(quoted <= amount(terms.dataFeeReserveWei), "launch_contract_data_fee_ceiling");
  await finish(rpc, launch, safe, clock);
  return {
    anchor: { number: String(safe.number), hash: safe.hash, timestampS: String(safe.timestamp) },
    nonce,
    balanceWei: String(balance),
    baseFeePerGasWei: String(baseFee),
    estimatedGas: String(estimate),
    dataFeeQuoteWei: String(quoted),
  };
}
/** Everything that must hold immediately before one send. A reply that cannot
 * be read has one fixed code, whichever action asked. */
export const observeStep = (...args: Parameters<typeof readStep>) =>
  fixed("launch_contract_rpc_reply", () => readStep(...args));

/** Accepts only the approved fields, signed by the reviewed sender. */
export async function checkSigned(launch: LaunchContracts, approved: ReturnType<typeof launchTransaction>, raw: Hex) {
  insist(/^0x02[0-9a-f]+$/.test(raw), "launch_contract_signature");
  const parsed = parseTransaction(raw);
  insist(
    parsed.type === "eip1559" && parsed.r && parsed.s && (parsed.yParity === 0 || parsed.yParity === 1),
    "launch_contract_signature",
  );
  const expected = serializeTransaction(approved, { r: parsed.r, s: parsed.s, yParity: parsed.yParity });
  insist(
    expected === raw && same(await recoverTransactionAddress({ serializedTransaction: expected }), launch.inputs.sender),
    "launch_contract_signature",
  );
  return keccak256(raw);
}

export interface ContractProof {
  address: Address;
  runtimeCodeHash: Hex;
  admitted: false;
  deploymentBlock: string | null;
  source: CanonicalDanceSourceV2Json | null;
}
/** Reads code and every identity getter at one safe block. `receiptBlock` is needed for Dance only. */
async function contractAt(
  rpc: PilotRpc, launch: LaunchContracts, step: LaunchStep, receiptBlock: bigint, safe: Block,
): Promise<ContractProof> {
  const { inputs } = launch, { address } = launch.steps[step];
  const code = await codeAt(rpc, address, at(safe));
  insist(code !== "0x" && runtimeMatches(launch, step, code), "launch_contract_runtime");
  // The constructor stores block.number (DanceVerdictAuthorityV2.sol:137).
  if (step === "dance") insist(danceDeploymentBlock(launch, code) === receiptBlock, "launch_contract_immutables");
  const runtimeCodeHash = keccak256(code);
  const common = {
    communityId: inputs.communityId, directory: inputs.directory.address,
    directoryRuntimeHash: inputs.directory.runtimeHash, isAdmitted: false,
  };
  const learning = {
    learningRecords: launch.steps.learning.address,
    learningRecordsRuntimeHash: launch.steps.learning.runtimeCodeHash!,
  };
  const capture = {
    capturePolicy: inputs.capturePolicy.address, capturePolicyRuntimeHash: inputs.capturePolicy.runtimeHash,
  };
  const expected: Record<string, unknown> = step === "learning"
    ? { VERSION: 5, ...common }
    : {
        VERSION: 2, ...common, ...learning, ...capture, posts: inputs.posts.address,
        postsRuntimeHash: inputs.posts.runtimeHash, EXECUTION_RULE: DANCE_EXECUTION_RULE_V2, deploymentBlock: receiptBlock,
      };
  const abi = (step === "learning" ? learningResultsV5Abi : danceVerdictsAbi) as unknown as Abi;
  for (const [name, value] of Object.entries(expected))
    insist(same(await call(rpc, address, abi, name, [], safe), value), `launch_contract_getter_${name}`);
  if (step === "learning") return { address, runtimeCodeHash, admitted: false, deploymentBlock: null, source: null };

  const pin = {
    directory: inputs.directory.address, directoryRuntimeHash: inputs.directory.runtimeHash, ...learning,
    posts: inputs.posts.address, postsRuntimeHash: inputs.posts.runtimeHash,
    executionRule: DANCE_EXECUTION_RULE_V2, runtimeCodeHash,
  };
  const domain = { verifier: address, communityId: inputs.communityId };
  return {
    address, runtimeCodeHash, admitted: false, deploymentBlock: String(receiptBlock),
    source: {
      schema: "pirate.dance-canonical-source/2",
      domain: { chainId: "6343", ...domain },
      pin: { ...pin, deploymentBlock: String(receiptBlock) },
      sourceHash: danceSourceHash({ chainId: 6343n, ...domain }, { ...pin, deploymentBlock: receiptBlock }),
      ...capture,
    },
  };
}

async function readProof(
  rpc: PilotRpc, launch: LaunchContracts, step: LaunchStep,
  sent: { hash: Hex; transaction: LaunchOperation["transaction"] }, clock: () => number,
) {
  const { inputs } = launch, planned = launch.steps[step], { nonce } = sent.transaction;
  const safe = await safeBlock(rpc, launch, clock), transactionHash = sent.hash;
  const found = await rpc.request("eth_getTransactionReceipt", [transactionHash]);
  const known = await rpc.request("eth_getTransactionByHash", [transactionHash]);
  if (found === null) {
    // Only null means that the node does not know the hash.
    if (known !== null) insist(bytes(object(known).hash) === transactionHash, "launch_contract_rpc_reply");
    const used = quantity(await rpc.request("eth_getTransactionCount", [inputs.sender, at(safe)])) > BigInt(nonce);
    const targetHasCode = (await codeAt(rpc, planned.address, at(safe))) !== "0x";
    await finish(rpc, launch, safe, clock);
    return {
      state: "unknown" as const, transactionHash,
      original: { knownToNode: known !== null, nonceUsedAtSafe: used, targetHasCode },
    };
  }
  const receipt = object(found), tx = object(known);
  const number = quantity(receipt.blockNumber), expected = launchTransaction(planned, nonce, sent.transaction);
  const included = await block(rpc, toHex(number)), status = quantity(receipt.status);
  const gasUsed = quantity(receipt.gasUsed), gasPrice = quantity(receipt.effectiveGasPrice);
  // Every field is parsed before it is compared, so an unreadable one is not called a change.
  const hashes = [receipt.transactionHash, tx.hash].map(bytes), index = Number(quantity(receipt.transactionIndex));
  const senders = [receipt.from, tx.from].map(bytes), targets = [receipt.to, tx.to].map(bytes);
  const fields = [tx.nonce, tx.value, tx.chainId, tx.type, tx.gas, tx.maxFeePerGas, tx.maxPriorityFeePerGas].map(quantity);
  const reviewed = [BigInt(nonce), 0n, 6343n, 2n, expected.gas, expected.maxFeePerGas, expected.maxPriorityFeePerGas];
  insist(
    bytes(tx.input) === expected.data && included.number === number &&
      hashes.every((hash) => hash === transactionHash) && bytes(receipt.blockHash) === included.hash &&
      agreesWithReceipt(tx, receipt) && Array.isArray(included.transactions) && included.transactions[index] === transactionHash &&
      senders.every((from) => from === inputs.sender) && targets.every((to) => to === expected.to) &&
      fields.every((value, index) => value === reviewed[index]) &&
      gasUsed <= expected.gas && gasPrice <= expected.maxFeePerGas && (status === 0n || status === 1n),
    "launch_contract_receipt_changed",
  );
  const blockNumber = String(number);
  if (number > safe.number) return { state: "waiting" as const, transactionHash, blockNumber };
  if (status === 0n) return { state: "reverted" as const, transactionHash, blockNumber };
  await sharedContracts(rpc, launch, safe);
  // Dance is read together with Learning, at the same safe block.
  if (step === "dance") await contractAt(rpc, launch, "learning", 0n, safe);
  const contract = await contractAt(rpc, launch, step, number, safe);
  if (launch.terms.confirmation === "included") {
    insist((await block(rpc, toHex(number))).hash === included.hash, "launch_contract_receipt_changed");
  }
  await finish(rpc, launch, safe, clock);
  return {
    state: "verified" as const,
    proof: { transactionHash, blockNumber, blockHash: included.hash, executionFeeWei: String(gasUsed * gasPrice), contract },
    safe: { number: String(safe.number), hash: safe.hash },
  };
}
/** Follows one original hash. It never looks for a replacement. The expected
 * fees come from the saved operation, so later terms cannot change them. */
export const proveStep = (...args: Parameters<typeof readProof>) =>
  fixed("launch_contract_rpc_reply", () => readProof(...args));
export type StepProof = Extract<Awaited<ReturnType<typeof readProof>>, { state: "verified" }>["proof"];
