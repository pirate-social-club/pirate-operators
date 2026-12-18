#!/usr/bin/env node
/** Idempotent MegaETH testnet (6343) operator deployment tool for per-community
 * activation contracts: shared DanceCapturePolicyV2, per-community
 * LearningResultsV5, and per-community DanceVerdictsV2 (Path B pre-rev-2).
 *
 * Uses the canonical CREATE2 factory (0x4e59b44847b379578588920ca78fbf26c0b4956c).
 * Refuses mainnet and refuses fixture keys on non-loopback RPCs.
 * Supports --dry-run (prints exact deterministic addresses and transactions
 * without sending or reading a private key) and idempotent reruns (verifies
 * deployed bytecode and constructor getters on existing contracts and refuses
 * any mismatch). */
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeDeployData,
  getAddress,
  getContractAddress,
  http,
  keccak256,
  padHex,
  stringToHex,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CommunityError, insist } from "../../packages/community/common.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import {
  danceCapturePolicyAbi,
  danceCapturePolicyBuild,
  danceCapturePolicyRuntime,
  danceVerdictsAbi,
  danceVerdictsBuild,
  danceVerdictsRuntimeTemplate,
} from "../../packages/dance-chain/v2/abi.ts";
import { danceSourceHash, type DanceDomain, type DanceSourcePin } from "../../packages/dance-chain/v2/wire.ts";
import {
  learningResultsV5Abi,
  learningResultsV5Build,
  learningResultsV5RuntimeTemplate,
} from "../../packages/protocol/generated/learning-results-v5.ts";
import type { CanonicalDanceSourceV2Json } from "../../deploy/linux/web2-private-practice-release.ts";

export const CANONICAL_CREATE2_FACTORY =
  "0x4e59b44847b379578588920ca78fbf26c0b4956c" as const;
export const CANONICAL_CREATE2_FACTORY_RUNTIME =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3" as const;
export const MEGAETH_TESTNET_CHAIN_ID = 6343 as const;
export const DANCE_EXECUTION_RULE_V2 = keccak256(
  stringToHex("directory-current-publisher/1"),
);

const DEFAULT_RPC_URL = "https://carrot.megaeth.com/rpc";

/** Well-known Anvil / Hardhat deterministic fixture private keys. Refused on
 * any non-loopback RPC endpoint. */
const WELL_KNOWN_FIXTURE_KEYS = new Set<string>([
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
  "0xdbda1821b80057efc3f9b5f285965483135f193d121c0fa72b6cd8ab9b5a6497",
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
]);

const POSTS_DIRECTORY_ABI = [
  {
    type: "function",
    name: "directory",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
    stateMutability: "view",
  },
] as const;

type ImmutableRange = { readonly start: number; readonly length: number };
type ImmutableReferences = Record<string, readonly ImmutableRange[]>;

export interface CompiledActivationArtifact {
  name: string;
  abi: Abi;
  creationBytecode: Hex;
  deployedBytecode: Hex;
  immutableReferences: ImmutableReferences;
  immutableVarNames: Record<string, string>;
}

export interface ActivationArtifacts {
  capturePolicy: CompiledActivationArtifact;
  learningResultsV5: CompiledActivationArtifact;
  danceVerdictsV2: CompiledActivationArtifact;
}

export interface PlannedCreate2Transaction {
  contract: "DanceCapturePolicyV2" | "LearningResultsV5" | "DanceVerdictsV2";
  address: Address;
  salt: Hex;
  initCodeHash: Hex;
  to: Address;
  data: Hex;
  value: "0";
}

export interface CommunityActivationDeploymentPlan {
  schema: "pirate.community-activation-deployment-plan/1";
  chainId: 6343;
  create2Factory: Address;
  saltVersion: number;
  communityKey: Hex | null;
  communityId: Hex;
  directory: Address;
  directoryRuntimeHash: Hex;
  posts: Address;
  postsRuntimeHash: Hex;
  capturePolicy: {
    address: Address;
    salt: Hex;
    initCodeHash: Hex;
    expectedRuntimeHash: Hex;
  };
  learningRecords: {
    address: Address;
    salt: Hex;
    initCodeHash: Hex;
    expectedRuntimeHash: Hex;
    expectedRuntimeBytecode: Hex;
  };
  danceVerdicts: {
    address: Address;
    salt: Hex;
    initCodeHash: Hex;
  };
  transactions: readonly PlannedCreate2Transaction[];
}

export interface ContractDeploymentOutcome {
  contract: "DanceCapturePolicyV2" | "LearningResultsV5" | "DanceVerdictsV2";
  address: Address;
  salt: Hex;
  status: "dry-run" | "already-deployed" | "deployed";
  transactionHash: Hex | null;
  blockNumber: string | null;
  runtimeCodeHash: Hex | null;
  admitted: boolean | null;
}

export interface CommunityActivationDeploymentReceipt {
  schema: "pirate.community-activation-deployment/1";
  dryRun: boolean;
  chainId: 6343;
  create2Factory: Address;
  saltVersion: number;
  communityKey: Hex | null;
  communityId: Hex;
  directory: Address;
  directoryRuntimeHash: Hex;
  posts: Address;
  postsRuntimeHash: Hex;
  capturePolicy: ContractDeploymentOutcome;
  learningRecords: ContractDeploymentOutcome;
  danceVerdicts: ContractDeploymentOutcome & {
    deploymentBlock: string | null;
    sourceHash: Hex | null;
  };
  source: CanonicalDanceSourceV2Json | null;
  transactions: readonly PlannedCreate2Transaction[];
}

/** Generates a 32-byte CSPRNG community key for pre-assigned Web2 activation. */
export function generatePreassignedCommunityKey(): Hex {
  const bytes = randomBytes(32);
  if (bytes.every((b) => b === 0)) bytes[31] = 1;
  return `0x${bytes.toString("hex")}` as Hex;
}

function isAddress(value: unknown): value is Address {
  return (
    typeof value === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(value) &&
    value.toLowerCase() !== zeroAddress
  );
}

function isBytes32(value: unknown): value is Hex {
  return (
    typeof value === "string" &&
    /^0x[0-9a-fA-F]{64}$/.test(value) &&
    value.toLowerCase() !== zeroHash
  );
}

export function isLoopbackRpcUrl(rpcUrl: string): boolean {
  const parsed = new URL(rpcUrl);
  return (
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]"
  );
}

export function isFixturePrivateKey(privateKey: Hex): boolean {
  const normalized = privateKey.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) return true;
  if (BigInt(normalized) <= 1024n) return true;
  return WELL_KNOWN_FIXTURE_KEYS.has(normalized);
}

function loadCompiledArtifact(
  rootDir: string,
  name: "DanceCapturePolicyV2" | "LearningResultsV5" | "DanceVerdictsV2",
  sourcePath: string,
  expectedProfile: {
    compiler: string;
    evmVersion: string;
    optimizerRuns: number;
    viaIR: boolean;
    runtimeTemplateHash: Hex;
  },
  expectedAbi: Abi,
): CompiledActivationArtifact {
  const artifactPath = resolve(rootDir, `out/${name}.sol/${name}.json`);
  const raw = JSON.parse(readFileSync(artifactPath, "utf8")) as {
    abi: Abi;
    bytecode: { object: string };
    deployedBytecode: {
      object: string;
      immutableReferences?: ImmutableReferences;
    };
    rawMetadata?: string;
    ast?: {
      nodes?: Array<{
        nodeType?: string;
        name?: string;
        nodes?: Array<{
          id?: number;
          mutability?: string;
          name?: string;
        }>;
      }>;
    };
  };
  insist(typeof raw.rawMetadata === "string", `missing_metadata:${name}`, 500);
  const metadata = JSON.parse(raw.rawMetadata) as {
    compiler: { version: string };
    settings: {
      evmVersion: string;
      optimizer: { enabled: boolean; runs: number };
      viaIR?: boolean;
      compilationTarget: Record<string, string>;
    };
    sources: Record<string, { keccak256: string }>;
  };
  insist(
    metadata.compiler.version === expectedProfile.compiler &&
      metadata.settings.compilationTarget[sourcePath] === name &&
      metadata.settings.evmVersion === expectedProfile.evmVersion &&
      metadata.settings.optimizer.enabled === true &&
      metadata.settings.optimizer.runs === expectedProfile.optimizerRuns &&
      (metadata.settings.viaIR ?? false) === expectedProfile.viaIR,
    `activation_artifact_profile_mismatch:${name}`,
    500,
  );
  for (const [path, pin] of Object.entries(metadata.sources)) {
    const filePath = resolve(rootDir, path);
    insist(
      keccak256(readFileSync(filePath)) === pin.keccak256,
      `stale_activation_artifact_source:${path}`,
      500,
    );
  }
  const creationBytecode = raw.bytecode.object as Hex;
  const deployedBytecode = raw.deployedBytecode.object as Hex;
  insist(
    /^0x(?:[0-9a-f]{2})+$/.test(creationBytecode) &&
      /^0x(?:[0-9a-f]{2})+$/.test(deployedBytecode) &&
      keccak256(deployedBytecode) === expectedProfile.runtimeTemplateHash,
    `activation_artifact_bytecode_mismatch:${name}`,
    500,
  );
  const immutableVarNames: Record<string, string> = {};
  for (const node of raw.ast?.nodes ?? []) {
    if (node.nodeType !== "ContractDefinition") continue;
    for (const member of node.nodes ?? []) {
      if (member.mutability === "immutable" && member.id !== undefined && member.name) {
        immutableVarNames[String(member.id)] = member.name;
      }
    }
  }
  return {
    name,
    abi: expectedAbi,
    creationBytecode,
    deployedBytecode,
    immutableReferences: raw.deployedBytecode.immutableReferences ?? {},
    immutableVarNames,
  };
}

/** Loads and verifies the compiled Foundry artifacts for DanceCapturePolicyV2,
 * LearningResultsV5, and DanceVerdictsV2 against the pinned build metadata. */
export function loadActivationArtifacts(
  rootDir = process.cwd(),
): ActivationArtifacts {
  return {
    capturePolicy: loadCompiledArtifact(
      rootDir,
      "DanceCapturePolicyV2",
      "contracts/dance/DanceCapturePolicyV2.sol",
      danceCapturePolicyBuild,
      danceCapturePolicyAbi as unknown as Abi,
    ),
    learningResultsV5: loadCompiledArtifact(
      rootDir,
      "LearningResultsV5",
      "contracts/LearningResultsV5.sol",
      learningResultsV5Build,
      learningResultsV5Abi as unknown as Abi,
    ),
    danceVerdictsV2: loadCompiledArtifact(
      rootDir,
      "DanceVerdictsV2",
      "contracts/dance/DanceVerdictsV2.sol",
      danceVerdictsBuild,
      danceVerdictsAbi as unknown as Abi,
    ),
  };
}

/** Masks immutable byte ranges to zero so deployed on-chain bytecode can be
 * verified strictly against the pinned Foundry runtime template. */
export function maskImmutables(
  bytecode: Hex,
  immutableReferences: ImmutableReferences,
): Uint8Array {
  insist(/^0x(?:[0-9a-fA-F]{2})+$/.test(bytecode), "invalid_runtime_bytecode");
  const bytes = Uint8Array.from(Buffer.from(bytecode.slice(2), "hex"));
  for (const ranges of Object.values(immutableReferences)) {
    for (const range of ranges) {
      insist(
        range.start >= 0 &&
          range.length > 0 &&
          range.start + range.length <= bytes.length,
        "invalid_immutable_range",
      );
      bytes.fill(0, range.start, range.start + range.length);
    }
  }
  return bytes;
}

export function runtimeMatchesTemplate(
  actualRuntime: Hex,
  expectedTemplate: Hex,
  immutableReferences: ImmutableReferences,
): boolean {
  if (actualRuntime.length !== expectedTemplate.length) return false;
  const actual = maskImmutables(actualRuntime, immutableReferences);
  const template = maskImmutables(expectedTemplate, immutableReferences);
  if (actual.length !== template.length) return false;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== template[i]) return false;
  }
  return true;
}

/** Patches the three LearningResultsV5 immutables (directory,
 * directoryRuntimeHash, communityId) into the compiled runtime template so
 * --dry-run predicts the exact runtime bytecode hash and DanceVerdictsV2
 * CREATE2 address before sending any transaction. */
export function predictLearningResultsV5Runtime(
  artifact: CompiledActivationArtifact,
  args: {
    directory: Address;
    directoryRuntimeHash: Hex;
    communityId: Hex;
  },
): { bytecode: Hex; runtimeHash: Hex } {
  const bytes = Uint8Array.from(
    Buffer.from(artifact.deployedBytecode.slice(2), "hex"),
  );
  const refs = Object.entries(artifact.immutableReferences);
  insist(refs.length === 3, "learning_v5_immutable_layout_unexpected", 500);
  const valueByName: Record<string, Hex> = {
    directory: padHex(args.directory.toLowerCase() as Address, { size: 32 }),
    directoryRuntimeHash: args.directoryRuntimeHash.toLowerCase() as Hex,
    communityId: args.communityId.toLowerCase() as Hex,
  };
  const assigned = new Set<string>();
  for (const [id, ranges] of refs) {
    const varName = artifact.immutableVarNames[id];
    insist(
      varName && Object.hasOwn(valueByName, varName),
      `learning_v5_immutable_name_missing:${id}`,
      500,
    );
    assigned.add(varName);
    const word = Buffer.from(valueByName[varName]!.slice(2), "hex");
    insist(word.length === 32, "invalid_immutable_word", 500);
    for (const range of ranges) {
      insist(
        range.length === 32 && range.start + 32 <= bytes.length,
        "invalid_immutable_range",
        500,
      );
      bytes.set(word, range.start);
    }
  }
  insist(assigned.size === 3, "learning_v5_immutable_incomplete", 500);
  const bytecode = `0x${Buffer.from(bytes).toString("hex")}` as Hex;
  return { bytecode, runtimeHash: keccak256(bytecode) };
}

export function create2Address(salt: Hex, initCode: Hex): Address {
  return getAddress(
    getContractAddress({
      opcode: "CREATE2",
      from: CANONICAL_CREATE2_FACTORY,
      salt,
      bytecodeHash: keccak256(initCode),
    }),
  ).toLowerCase() as Address;
}

/** Computes the deterministic CREATE2 deployment plan for a community on
 * MegaETH testnet (6343). Pure: performs no network I/O and reads no keys. */
export function planCommunityActivationDeployment(input: {
  artifacts: ActivationArtifacts;
  chainId?: number;
  directory: Address;
  directoryRuntimeHash: Hex;
  posts: Address;
  postsRuntimeHash: Hex;
  communityKey?: Hex;
  communityId?: Hex;
  saltVersion?: number;
  /** Optional simulated or deployed LearningResultsV5 runtime bytecode (used
   * when Foundry artifacts were compiled without --ast). */
  learningRuntimeBytecode?: Hex;
}): CommunityActivationDeploymentPlan {
  const chainId = input.chainId ?? MEGAETH_TESTNET_CHAIN_ID;
  insist(
    chainId === MEGAETH_TESTNET_CHAIN_ID,
    "activation_deploy_megaeth_6343_only",
    400,
  );
  insist(isAddress(input.directory), "invalid_directory_address", 400);
  insist(isBytes32(input.directoryRuntimeHash), "invalid_directory_runtime_hash", 400);
  insist(isAddress(input.posts), "invalid_posts_address", 400);
  insist(isBytes32(input.postsRuntimeHash), "invalid_posts_runtime_hash", 400);
  const saltVersion = input.saltVersion ?? 1;
  insist(
    Number.isSafeInteger(saltVersion) && saltVersion >= 1,
    "invalid_salt_version",
    400,
  );
  let communityKey: Hex | null = null;
  let communityId: Hex;
  if (input.communityKey !== undefined) {
    insist(isBytes32(input.communityKey), "invalid_community_key", 400);
    communityKey = input.communityKey.toLowerCase() as Hex;
    communityId = directoryInstanceId(MEGAETH_TESTNET_CHAIN_ID, communityKey);
    if (input.communityId !== undefined) {
      insist(
        input.communityId.toLowerCase() === communityId.toLowerCase(),
        "community_key_id_mismatch",
        400,
      );
    }
  } else {
    insist(isBytes32(input.communityId), "community_key_or_id_required", 400);
    communityId = input.communityId.toLowerCase() as Hex;
  }
  const directory = getAddress(input.directory).toLowerCase() as Address;
  const posts = getAddress(input.posts).toLowerCase() as Address;
  const directoryRuntimeHash = input.directoryRuntimeHash.toLowerCase() as Hex;
  const postsRuntimeHash = input.postsRuntimeHash.toLowerCase() as Hex;

  // 1. Shared DanceCapturePolicyV2 (one canonical address per chain/saltVersion)
  const captureSalt = keccak256(
    stringToHex(`pirate.dance-capture-policy-v2/v${saltVersion}`),
  );
  const captureInitCode = encodeDeployData({
    abi: input.artifacts.capturePolicy.abi,
    bytecode: input.artifacts.capturePolicy.creationBytecode,
    args: [],
  });
  const captureAddress = create2Address(captureSalt, captureInitCode);
  const captureRuntimeHash = keccak256(danceCapturePolicyRuntime as Hex);

  // 2. Per-community LearningResultsV5 (Path B: deployable pre-rev-2)
  const learningSalt = keccak256(
    concatHex([
      stringToHex(`pirate.learning-results-v5/v${saltVersion}:`),
      communityId,
      directory,
      directoryRuntimeHash,
    ]),
  );
  const learningInitCode = encodeDeployData({
    abi: input.artifacts.learningResultsV5.abi,
    bytecode: input.artifacts.learningResultsV5.creationBytecode,
    args: [directory, directoryRuntimeHash, communityId],
  });
  const learningAddress = create2Address(learningSalt, learningInitCode);
  let predictedLearning: { bytecode: Hex; runtimeHash: Hex };
  if (input.learningRuntimeBytecode !== undefined) {
    insist(
      runtimeMatchesTemplate(
        input.learningRuntimeBytecode,
        learningResultsV5RuntimeTemplate as Hex,
        learningResultsV5Build.immutableReferences,
      ),
      "learning_v5_runtime_mismatch",
      409,
    );
    predictedLearning = {
      bytecode: input.learningRuntimeBytecode,
      runtimeHash: keccak256(input.learningRuntimeBytecode),
    };
    if (Object.keys(input.artifacts.learningResultsV5.immutableVarNames).length >= 3) {
      const astPredicted = predictLearningResultsV5Runtime(
        input.artifacts.learningResultsV5,
        { directory, directoryRuntimeHash, communityId },
      );
      insist(
        astPredicted.runtimeHash === predictedLearning.runtimeHash,
        "learning_v5_predicted_runtime_mismatch",
        500,
      );
    }
  } else {
    predictedLearning = predictLearningResultsV5Runtime(
      input.artifacts.learningResultsV5,
      { directory, directoryRuntimeHash, communityId },
    );
  }

  // 3. Per-community DanceVerdictsV2 (Path B: static pins only, deployable pre-rev-2)
  const danceSalt = keccak256(
    concatHex([
      stringToHex(`pirate.dance-verdicts-v2/v${saltVersion}:`),
      communityId,
      learningAddress,
      captureAddress,
    ]),
  );
  const danceInitCode = encodeDeployData({
    abi: input.artifacts.danceVerdictsV2.abi,
    bytecode: input.artifacts.danceVerdictsV2.creationBytecode,
    args: [
      {
        communityId,
        directory,
        directoryRuntimeHash,
        learningRecords: learningAddress,
        learningRecordsRuntimeHash: predictedLearning.runtimeHash,
        posts,
        postsRuntimeHash,
      },
      captureAddress,
      captureRuntimeHash,
    ],
  });
  const danceAddress = create2Address(danceSalt, danceInitCode);

  const transactions: PlannedCreate2Transaction[] = [
    {
      contract: "DanceCapturePolicyV2",
      address: captureAddress,
      salt: captureSalt,
      initCodeHash: keccak256(captureInitCode),
      to: CANONICAL_CREATE2_FACTORY,
      data: concatHex([captureSalt, captureInitCode]),
      value: "0",
    },
    {
      contract: "LearningResultsV5",
      address: learningAddress,
      salt: learningSalt,
      initCodeHash: keccak256(learningInitCode),
      to: CANONICAL_CREATE2_FACTORY,
      data: concatHex([learningSalt, learningInitCode]),
      value: "0",
    },
    {
      contract: "DanceVerdictsV2",
      address: danceAddress,
      salt: danceSalt,
      initCodeHash: keccak256(danceInitCode),
      to: CANONICAL_CREATE2_FACTORY,
      data: concatHex([danceSalt, danceInitCode]),
      value: "0",
    },
  ];

  return {
    schema: "pirate.community-activation-deployment-plan/1",
    chainId: MEGAETH_TESTNET_CHAIN_ID,
    create2Factory: CANONICAL_CREATE2_FACTORY,
    saltVersion,
    communityKey,
    communityId,
    directory,
    directoryRuntimeHash,
    posts,
    postsRuntimeHash,
    capturePolicy: {
      address: captureAddress,
      salt: captureSalt,
      initCodeHash: keccak256(captureInitCode),
      expectedRuntimeHash: captureRuntimeHash,
    },
    learningRecords: {
      address: learningAddress,
      salt: learningSalt,
      initCodeHash: keccak256(learningInitCode),
      expectedRuntimeHash: predictedLearning.runtimeHash,
      expectedRuntimeBytecode: predictedLearning.bytecode,
    },
    danceVerdicts: {
      address: danceAddress,
      salt: danceSalt,
      initCodeHash: keccak256(danceInitCode),
    },
    transactions,
  };
}

// On 6343 a symbolic "latest" code lookup can still return a cached empty
// result after a deployment is safe. Resolve a new height for each check
// across sends, including checks immediately following a mined receipt.
async function currentCode(client: PublicClient, address: Address) {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  return client.getCode({ address, blockNumber });
}

async function verifyCapturePolicyOnChain(
  client: PublicClient,
  address: Address,
  expectedRuntimeHash: Hex,
): Promise<{ runtimeCodeHash: Hex }> {
  const code = await currentCode(client, address);
  insist(
    code && code !== "0x" && keccak256(code) === expectedRuntimeHash,
    "capture_policy_runtime_mismatch",
    409,
  );
  const version = await client.readContract({
    address,
    abi: danceCapturePolicyAbi,
    functionName: "VERSION",
  });
  insist(Number(version) === 2, "capture_policy_version_mismatch", 409);
  return { runtimeCodeHash: keccak256(code) };
}

async function verifyLearningResultsV5OnChain(
  client: PublicClient,
  address: Address,
  expected: {
    directory: Address;
    directoryRuntimeHash: Hex;
    communityId: Hex;
    expectedRuntimeHash: Hex;
  },
): Promise<{ runtimeCodeHash: Hex; admitted: boolean }> {
  const code = await currentCode(client, address);
  insist(
    code &&
      code !== "0x" &&
      runtimeMatchesTemplate(
        code,
        learningResultsV5RuntimeTemplate as Hex,
        learningResultsV5Build.immutableReferences,
      ) &&
      keccak256(code) === expected.expectedRuntimeHash,
    "learning_v5_runtime_mismatch",
    409,
  );
  const [version, dir, dirHash, cid, admitted] = await Promise.all([
    client.readContract({
      address,
      abi: learningResultsV5Abi,
      functionName: "VERSION",
    }),
    client.readContract({
      address,
      abi: learningResultsV5Abi,
      functionName: "directory",
    }),
    client.readContract({
      address,
      abi: learningResultsV5Abi,
      functionName: "directoryRuntimeHash",
    }),
    client.readContract({
      address,
      abi: learningResultsV5Abi,
      functionName: "communityId",
    }),
    client.readContract({
      address,
      abi: learningResultsV5Abi,
      functionName: "isAdmitted",
    }),
  ]);
  insist(
    Number(version) === 5 &&
      (dir as Address).toLowerCase() === expected.directory.toLowerCase() &&
      (dirHash as Hex).toLowerCase() === expected.directoryRuntimeHash.toLowerCase() &&
      (cid as Hex).toLowerCase() === expected.communityId.toLowerCase(),
    "learning_v5_getter_mismatch",
    409,
  );
  return { runtimeCodeHash: keccak256(code), admitted: Boolean(admitted) };
}

async function verifyDanceVerdictsV2OnChain(
  client: PublicClient,
  address: Address,
  expected: {
    communityId: Hex;
    directory: Address;
    directoryRuntimeHash: Hex;
    learningRecords: Address;
    learningRecordsRuntimeHash: Hex;
    posts: Address;
    postsRuntimeHash: Hex;
    capturePolicy: Address;
    capturePolicyRuntimeHash: Hex;
  },
): Promise<{
  runtimeCodeHash: Hex;
  deploymentBlock: bigint;
  admitted: boolean;
  sourceHash: Hex;
  source: CanonicalDanceSourceV2Json;
}> {
  const code = await currentCode(client, address);
  insist(
    code &&
      code !== "0x" &&
      runtimeMatchesTemplate(
        code,
        danceVerdictsRuntimeTemplate as Hex,
        danceVerdictsBuild.immutableReferences,
      ),
    "dance_verdicts_v2_runtime_mismatch",
    409,
  );
  const runtimeCodeHash = keccak256(code);
  const [
    version,
    cid,
    dir,
    dirHash,
    lr,
    lrHash,
    posts,
    postsHash,
    cp,
    cpHash,
    execRule,
    deploymentBlock,
    admitted,
  ] = await Promise.all([
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "VERSION" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "communityId" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "directory" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "directoryRuntimeHash" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "learningRecords" }),
    client.readContract({
      address,
      abi: danceVerdictsAbi,
      functionName: "learningRecordsRuntimeHash",
    }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "posts" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "postsRuntimeHash" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "capturePolicy" }),
    client.readContract({
      address,
      abi: danceVerdictsAbi,
      functionName: "capturePolicyRuntimeHash",
    }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "EXECUTION_RULE" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "deploymentBlock" }),
    client.readContract({ address, abi: danceVerdictsAbi, functionName: "isAdmitted" }),
  ]);
  insist(
    Number(version) === 2 &&
      (cid as Hex).toLowerCase() === expected.communityId.toLowerCase() &&
      (dir as Address).toLowerCase() === expected.directory.toLowerCase() &&
      (dirHash as Hex).toLowerCase() === expected.directoryRuntimeHash.toLowerCase() &&
      (lr as Address).toLowerCase() === expected.learningRecords.toLowerCase() &&
      (lrHash as Hex).toLowerCase() === expected.learningRecordsRuntimeHash.toLowerCase() &&
      (posts as Address).toLowerCase() === expected.posts.toLowerCase() &&
      (postsHash as Hex).toLowerCase() === expected.postsRuntimeHash.toLowerCase() &&
      (cp as Address).toLowerCase() === expected.capturePolicy.toLowerCase() &&
      (cpHash as Hex).toLowerCase() === expected.capturePolicyRuntimeHash.toLowerCase() &&
      (execRule as Hex).toLowerCase() === DANCE_EXECUTION_RULE_V2.toLowerCase(),
    "dance_verdicts_v2_getter_mismatch",
    409,
  );
  const domain: DanceDomain = {
    chainId: BigInt(MEGAETH_TESTNET_CHAIN_ID),
    verifier: address.toLowerCase() as Address,
    communityId: expected.communityId.toLowerCase() as Hex,
  };
  const pin: DanceSourcePin = {
    directory: expected.directory.toLowerCase() as Address,
    directoryRuntimeHash: expected.directoryRuntimeHash.toLowerCase() as Hex,
    learningRecords: expected.learningRecords.toLowerCase() as Address,
    learningRecordsRuntimeHash: expected.learningRecordsRuntimeHash.toLowerCase() as Hex,
    posts: expected.posts.toLowerCase() as Address,
    postsRuntimeHash: expected.postsRuntimeHash.toLowerCase() as Hex,
    executionRule: DANCE_EXECUTION_RULE_V2.toLowerCase() as Hex,
    deploymentBlock: BigInt(deploymentBlock as bigint),
    runtimeCodeHash: runtimeCodeHash.toLowerCase() as Hex,
  };
  const computedSourceHash = danceSourceHash(domain, pin);
  if (admitted) {
    const onChainSourceHash = await client.readContract({
      address,
      abi: danceVerdictsAbi,
      functionName: "sourceHash",
    });
    insist(
      (onChainSourceHash as Hex).toLowerCase() === computedSourceHash.toLowerCase(),
      "dance_verdicts_v2_source_hash_mismatch",
      409,
    );
  }
  const source: CanonicalDanceSourceV2Json = {
    schema: "pirate.dance-canonical-source/2",
    domain: {
      chainId: String(MEGAETH_TESTNET_CHAIN_ID),
      verifier: address.toLowerCase() as Address,
      communityId: expected.communityId.toLowerCase() as Hex,
    },
    pin: {
      directory: pin.directory,
      directoryRuntimeHash: pin.directoryRuntimeHash,
      learningRecords: pin.learningRecords,
      learningRecordsRuntimeHash: pin.learningRecordsRuntimeHash,
      posts: pin.posts,
      postsRuntimeHash: pin.postsRuntimeHash,
      executionRule: pin.executionRule,
      deploymentBlock: String(pin.deploymentBlock),
      runtimeCodeHash: pin.runtimeCodeHash,
    },
    sourceHash: computedSourceHash,
    capturePolicy: expected.capturePolicy.toLowerCase() as Address,
    capturePolicyRuntimeHash: expected.capturePolicyRuntimeHash.toLowerCase() as Hex,
  };
  return {
    runtimeCodeHash,
    deploymentBlock: BigInt(deploymentBlock as bigint),
    admitted: Boolean(admitted),
    sourceHash: computedSourceHash,
    source,
  };
}

export interface DeployCommunityActivationInput {
  rpcUrl: string;
  directory: Address;
  posts: Address;
  communityKey?: Hex;
  communityId?: Hex;
  saltVersion?: number;
  dryRun: boolean;
  privateKey?: Hex;
  rootDir?: string;
  client?: PublicClient;
  walletClient?: WalletClient;
}

/** Deploys (or dry-runs / idempotently verifies) DanceCapturePolicyV2,
 * LearningResultsV5, and DanceVerdictsV2 on MegaETH testnet (6343). */
export async function deployCommunityActivation(
  input: DeployCommunityActivationInput,
): Promise<CommunityActivationDeploymentReceipt> {
  insist(isAddress(input.directory), "invalid_directory_address", 400);
  insist(isAddress(input.posts), "invalid_posts_address", 400);
  const rpcUrl = input.rpcUrl;
  const chain = defineChain({
    id: MEGAETH_TESTNET_CHAIN_ID,
    name: "MegaETH testnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = http(rpcUrl, { retryCount: 0, timeout: 30_000 });
  const client = input.client ?? createPublicClient({ chain, transport });

  const chainId = await client.getChainId();
  insist(
    chainId === MEGAETH_TESTNET_CHAIN_ID,
    chainId === 1
      ? "activation_deploy_mainnet_refused"
      : "activation_deploy_wrong_chain",
    400,
  );
  if (!input.dryRun) {
    insist(
      typeof input.privateKey === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test(input.privateKey),
      "activation_deploy_key_required",
      400,
    );
    if (!isLoopbackRpcUrl(rpcUrl)) {
      insist(
        !isFixturePrivateKey(input.privateKey),
        "activation_deploy_fixture_key_refused",
        400,
      );
    }
  }

  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const factoryCode = await client.getCode({
    address: CANONICAL_CREATE2_FACTORY,
    blockNumber,
  });
  insist(
    factoryCode &&
      factoryCode.toLowerCase() === CANONICAL_CREATE2_FACTORY_RUNTIME.toLowerCase(),
    "canonical_create2_factory_missing",
    503,
  );

  const [dirCode, postsCode, postsDirectory] = await Promise.all([
    client.getCode({ address: input.directory, blockNumber }),
    client.getCode({ address: input.posts, blockNumber }),
    client.readContract({
      address: input.posts,
      abi: POSTS_DIRECTORY_ABI,
      functionName: "directory",
      blockNumber,
    }),
  ]);
  insist(dirCode && dirCode !== "0x", "directory_code_missing", 503);
  insist(postsCode && postsCode !== "0x", "posts_code_missing", 503);
  insist(
    (postsDirectory as Address).toLowerCase() === input.directory.toLowerCase(),
    "posts_directory_mismatch",
    409,
  );

  const artifacts = loadActivationArtifacts(input.rootDir);
  const directoryRuntimeHash = keccak256(dirCode);
  const postsRuntimeHash = keccak256(postsCode);
  if (input.communityKey !== undefined) {
    insist(isBytes32(input.communityKey), "invalid_community_key", 400);
  }
  const resolvedCommunityId =
    input.communityKey !== undefined
      ? directoryInstanceId(
          MEGAETH_TESTNET_CHAIN_ID,
          input.communityKey.toLowerCase() as Hex,
        )
      : (input.communityId?.toLowerCase() as Hex);
  insist(isBytes32(resolvedCommunityId), "community_key_or_id_required", 400);
  const learningInitCode = encodeDeployData({
    abi: artifacts.learningResultsV5.abi,
    bytecode: artifacts.learningResultsV5.creationBytecode,
    args: [getAddress(input.directory), directoryRuntimeHash, resolvedCommunityId],
  });
  const simulatedLearning = await client.call({ data: learningInitCode, blockNumber });
  insist(
    simulatedLearning.data && simulatedLearning.data !== "0x",
    "learning_v5_dry_run_simulation_failed",
    500,
  );
  const plan = planCommunityActivationDeployment({
    artifacts,
    chainId: MEGAETH_TESTNET_CHAIN_ID,
    directory: input.directory,
    directoryRuntimeHash,
    posts: input.posts,
    postsRuntimeHash,
    communityKey: input.communityKey,
    communityId: input.communityId,
    saltVersion: input.saltVersion,
    learningRuntimeBytecode: simulatedLearning.data,
  });

  if (input.dryRun) {
    const [existingCapture, existingLearning, existingDance] = await Promise.all([
      client.getCode({ address: plan.capturePolicy.address, blockNumber }),
      client.getCode({ address: plan.learningRecords.address, blockNumber }),
      client.getCode({ address: plan.danceVerdicts.address, blockNumber }),
    ]);
    let captureOutcome: ContractDeploymentOutcome = {
      contract: "DanceCapturePolicyV2",
      address: plan.capturePolicy.address,
      salt: plan.capturePolicy.salt,
      status: "dry-run",
      transactionHash: null,
      blockNumber: null,
      runtimeCodeHash: plan.capturePolicy.expectedRuntimeHash,
      admitted: null,
    };
    if (existingCapture && existingCapture !== "0x") {
      const verified = await verifyCapturePolicyOnChain(
        client,
        plan.capturePolicy.address,
        plan.capturePolicy.expectedRuntimeHash,
      );
      captureOutcome = {
        ...captureOutcome,
        status: "already-deployed",
        runtimeCodeHash: verified.runtimeCodeHash,
      };
    }
    let learningOutcome: ContractDeploymentOutcome = {
      contract: "LearningResultsV5",
      address: plan.learningRecords.address,
      salt: plan.learningRecords.salt,
      status: "dry-run",
      transactionHash: null,
      blockNumber: null,
      runtimeCodeHash: plan.learningRecords.expectedRuntimeHash,
      admitted: null,
    };
    if (existingLearning && existingLearning !== "0x") {
      const verified = await verifyLearningResultsV5OnChain(
        client,
        plan.learningRecords.address,
        {
          directory: plan.directory,
          directoryRuntimeHash: plan.directoryRuntimeHash,
          communityId: plan.communityId,
          expectedRuntimeHash: plan.learningRecords.expectedRuntimeHash,
        },
      );
      learningOutcome = {
        ...learningOutcome,
        status: "already-deployed",
        runtimeCodeHash: verified.runtimeCodeHash,
        admitted: verified.admitted,
      };
    }
    let danceOutcome: CommunityActivationDeploymentReceipt["danceVerdicts"] = {
      contract: "DanceVerdictsV2",
      address: plan.danceVerdicts.address,
      salt: plan.danceVerdicts.salt,
      status: "dry-run",
      transactionHash: null,
      blockNumber: null,
      runtimeCodeHash: null,
      admitted: null,
      deploymentBlock: null,
      sourceHash: null,
    };
    let source: CanonicalDanceSourceV2Json | null = null;
    if (existingDance && existingDance !== "0x") {
      const verified = await verifyDanceVerdictsV2OnChain(
        client,
        plan.danceVerdicts.address,
        {
          communityId: plan.communityId,
          directory: plan.directory,
          directoryRuntimeHash: plan.directoryRuntimeHash,
          learningRecords: plan.learningRecords.address,
          learningRecordsRuntimeHash: plan.learningRecords.expectedRuntimeHash,
          posts: plan.posts,
          postsRuntimeHash: plan.postsRuntimeHash,
          capturePolicy: plan.capturePolicy.address,
          capturePolicyRuntimeHash: plan.capturePolicy.expectedRuntimeHash,
        },
      );
      danceOutcome = {
        ...danceOutcome,
        status: "already-deployed",
        runtimeCodeHash: verified.runtimeCodeHash,
        admitted: verified.admitted,
        deploymentBlock: String(verified.deploymentBlock),
        sourceHash: verified.sourceHash,
      };
      source = verified.source;
    }
    return {
      schema: "pirate.community-activation-deployment/1",
      dryRun: true,
      chainId: MEGAETH_TESTNET_CHAIN_ID,
      create2Factory: CANONICAL_CREATE2_FACTORY,
      saltVersion: plan.saltVersion,
      communityKey: plan.communityKey,
      communityId: plan.communityId,
      directory: plan.directory,
      directoryRuntimeHash: plan.directoryRuntimeHash,
      posts: plan.posts,
      postsRuntimeHash: plan.postsRuntimeHash,
      capturePolicy: captureOutcome,
      learningRecords: learningOutcome,
      danceVerdicts: danceOutcome,
      source,
      transactions: plan.transactions,
    };
  }

  const account = privateKeyToAccount(input.privateKey!);
  const wallet: WalletClient =
    input.walletClient ?? createWalletClient({ chain, transport, account });

  async function sendCreate2(tx: PlannedCreate2Transaction) {
    const hash = await wallet.sendTransaction({
      account,
      chain,
      to: tx.to,
      data: tx.data,
      value: 0n,
    });
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout: 120_000,
    });
    insist(
      receipt.status === "success",
      `create2_deployment_reverted:${tx.contract}`,
      500,
    );
    return { hash, blockNumber: receipt.blockNumber };
  }

  // 1. DanceCapturePolicyV2
  let captureOutcome: ContractDeploymentOutcome;
  const captureTx = plan.transactions[0]!;
  const existingCapture = await currentCode(client, plan.capturePolicy.address);
  if (existingCapture && existingCapture !== "0x") {
    const verified = await verifyCapturePolicyOnChain(
      client,
      plan.capturePolicy.address,
      plan.capturePolicy.expectedRuntimeHash,
    );
    captureOutcome = {
      contract: "DanceCapturePolicyV2",
      address: plan.capturePolicy.address,
      salt: plan.capturePolicy.salt,
      status: "already-deployed",
      transactionHash: null,
      blockNumber: null,
      runtimeCodeHash: verified.runtimeCodeHash,
      admitted: null,
    };
  } else {
    const sent = await sendCreate2(captureTx);
    const verified = await verifyCapturePolicyOnChain(
      client,
      plan.capturePolicy.address,
      plan.capturePolicy.expectedRuntimeHash,
    );
    captureOutcome = {
      contract: "DanceCapturePolicyV2",
      address: plan.capturePolicy.address,
      salt: plan.capturePolicy.salt,
      status: "deployed",
      transactionHash: sent.hash,
      blockNumber: String(sent.blockNumber),
      runtimeCodeHash: verified.runtimeCodeHash,
      admitted: null,
    };
  }

  // 2. LearningResultsV5
  let learningOutcome: ContractDeploymentOutcome;
  const learningTx = plan.transactions[1]!;
  const existingLearning = await currentCode(client, plan.learningRecords.address);
  if (existingLearning && existingLearning !== "0x") {
    const verified = await verifyLearningResultsV5OnChain(
      client,
      plan.learningRecords.address,
      {
        directory: plan.directory,
        directoryRuntimeHash: plan.directoryRuntimeHash,
        communityId: plan.communityId,
        expectedRuntimeHash: plan.learningRecords.expectedRuntimeHash,
      },
    );
    learningOutcome = {
      contract: "LearningResultsV5",
      address: plan.learningRecords.address,
      salt: plan.learningRecords.salt,
      status: "already-deployed",
      transactionHash: null,
      blockNumber: null,
      runtimeCodeHash: verified.runtimeCodeHash,
      admitted: verified.admitted,
    };
  } else {
    const sent = await sendCreate2(learningTx);
    const verified = await verifyLearningResultsV5OnChain(
      client,
      plan.learningRecords.address,
      {
        directory: plan.directory,
        directoryRuntimeHash: plan.directoryRuntimeHash,
        communityId: plan.communityId,
        expectedRuntimeHash: plan.learningRecords.expectedRuntimeHash,
      },
    );
    learningOutcome = {
      contract: "LearningResultsV5",
      address: plan.learningRecords.address,
      salt: plan.learningRecords.salt,
      status: "deployed",
      transactionHash: sent.hash,
      blockNumber: String(sent.blockNumber),
      runtimeCodeHash: verified.runtimeCodeHash,
      admitted: verified.admitted,
    };
  }

  // 3. DanceVerdictsV2 (Path B: deployable before rev 2)
  let danceOutcome: CommunityActivationDeploymentReceipt["danceVerdicts"];
  let source: CanonicalDanceSourceV2Json;
  const danceTx = plan.transactions[2]!;
  const existingDance = await currentCode(client, plan.danceVerdicts.address);
  if (existingDance && existingDance !== "0x") {
    const verified = await verifyDanceVerdictsV2OnChain(
      client,
      plan.danceVerdicts.address,
      {
        communityId: plan.communityId,
        directory: plan.directory,
        directoryRuntimeHash: plan.directoryRuntimeHash,
        learningRecords: plan.learningRecords.address,
        learningRecordsRuntimeHash: plan.learningRecords.expectedRuntimeHash,
        posts: plan.posts,
        postsRuntimeHash: plan.postsRuntimeHash,
        capturePolicy: plan.capturePolicy.address,
        capturePolicyRuntimeHash: plan.capturePolicy.expectedRuntimeHash,
      },
    );
    danceOutcome = {
      contract: "DanceVerdictsV2",
      address: plan.danceVerdicts.address,
      salt: plan.danceVerdicts.salt,
      status: "already-deployed",
      transactionHash: null,
      blockNumber: null,
      runtimeCodeHash: verified.runtimeCodeHash,
      admitted: verified.admitted,
      deploymentBlock: String(verified.deploymentBlock),
      sourceHash: verified.sourceHash,
    };
    source = verified.source;
  } else {
    const sent = await sendCreate2(danceTx);
    const verified = await verifyDanceVerdictsV2OnChain(
      client,
      plan.danceVerdicts.address,
      {
        communityId: plan.communityId,
        directory: plan.directory,
        directoryRuntimeHash: plan.directoryRuntimeHash,
        learningRecords: plan.learningRecords.address,
        learningRecordsRuntimeHash: plan.learningRecords.expectedRuntimeHash,
        posts: plan.posts,
        postsRuntimeHash: plan.postsRuntimeHash,
        capturePolicy: plan.capturePolicy.address,
        capturePolicyRuntimeHash: plan.capturePolicy.expectedRuntimeHash,
      },
    );
    danceOutcome = {
      contract: "DanceVerdictsV2",
      address: plan.danceVerdicts.address,
      salt: plan.danceVerdicts.salt,
      status: "deployed",
      transactionHash: sent.hash,
      blockNumber: String(sent.blockNumber),
      runtimeCodeHash: verified.runtimeCodeHash,
      admitted: verified.admitted,
      deploymentBlock: String(verified.deploymentBlock),
      sourceHash: verified.sourceHash,
    };
    source = verified.source;
  }

  return {
    schema: "pirate.community-activation-deployment/1",
    dryRun: false,
    chainId: MEGAETH_TESTNET_CHAIN_ID,
    create2Factory: CANONICAL_CREATE2_FACTORY,
    saltVersion: plan.saltVersion,
    communityKey: plan.communityKey,
    communityId: plan.communityId,
    directory: plan.directory,
    directoryRuntimeHash: plan.directoryRuntimeHash,
    posts: plan.posts,
    postsRuntimeHash: plan.postsRuntimeHash,
    capturePolicy: captureOutcome,
    learningRecords: learningOutcome,
    danceVerdicts: danceOutcome,
    source,
    transactions: plan.transactions,
  };
}

function readPrivateKeyFile(path: string, rpcUrl: string): Hex {
  const info = lstatSync(path);
  insist(
    info.isFile() &&
      !info.isSymbolicLink() &&
      !(info.mode & 0o077) &&
      (!process.getuid || info.uid === process.getuid()),
    "activation_deploy_key_file_not_private",
    400,
  );
  let parsed: { chainId?: number; privateKey?: Hex };
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as {
      chainId?: number;
      privateKey?: Hex;
    };
  } catch {
    throw new CommunityError("activation_deploy_key_unreadable", 400);
  }
  insist(
    parsed.chainId === MEGAETH_TESTNET_CHAIN_ID,
    "activation_deploy_key_wrong_chain",
    400,
  );
  insist(
    typeof parsed.privateKey === "string" &&
      /^0x[0-9a-fA-F]{64}$/.test(parsed.privateKey),
    "activation_deploy_key_invalid",
    400,
  );
  if (!isLoopbackRpcUrl(rpcUrl)) {
    insist(
      !isFixturePrivateKey(parsed.privateKey),
      "activation_deploy_fixture_key_refused",
      400,
    );
  }
  return parsed.privateKey;
}

export async function deployCommunityActivationMain(
  args = process.argv.slice(2),
): Promise<CommunityActivationDeploymentReceipt> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      rpc: { type: "string" },
      directory: { type: "string" },
      posts: { type: "string" },
      "community-key": { type: "string" },
      "community-id": { type: "string" },
      "salt-version": { type: "string" },
      "dry-run": { type: "boolean" },
      execute: { type: "boolean" },
      "key-file": { type: "string" },
      out: { type: "string" },
    },
  });
  const dryRun = values["dry-run"] === true || values.execute !== true;
  insist(
    !(values["dry-run"] === true && values.execute === true),
    "activation_deploy_mode_conflict",
    400,
  );
  insist(
    typeof values.directory === "string" && typeof values.posts === "string",
    "activation_deploy_directory_and_posts_required",
    400,
  );
  const rpcUrl = values.rpc ?? DEFAULT_RPC_URL;
  const saltVersion =
    values["salt-version"] !== undefined ? Number(values["salt-version"]) : 1;
  let privateKey: Hex | undefined;
  if (!dryRun) {
    insist(
      typeof values["key-file"] === "string" && values["key-file"].length > 0,
      "activation_deploy_key_file_required",
      400,
    );
    privateKey = readPrivateKeyFile(values["key-file"], rpcUrl);
  } else {
    insist(!values["key-file"], "activation_deploy_key_file_forbidden_in_dry_run", 400);
  }
  const receipt = await deployCommunityActivation({
    rpcUrl,
    directory: values.directory as Address,
    posts: values.posts as Address,
    ...(values["community-key"]
      ? { communityKey: values["community-key"] as Hex }
      : {}),
    ...(values["community-id"]
      ? { communityId: values["community-id"] as Hex }
      : {}),
    saltVersion,
    dryRun,
    privateKey,
  });
  if (values.out) {
    writeFileSync(values.out, JSON.stringify(receipt, null, 2) + "\n", {
      mode: 0o600,
    });
  }
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  deployCommunityActivationMain()
    .then((receipt) => {
      process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
    })
    .catch((error) => {
      const code =
        error instanceof CommunityError
          ? error.code
          : error instanceof Error && /^[a-z][a-z0-9_:-]{1,120}$/.test(error.message)
            ? error.message
            : "activation_deploy_failed";
      process.stderr.write(`${code}\n`);
      process.exitCode = 1;
    });
}
