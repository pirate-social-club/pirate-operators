// Reproducible build of the staging controller, its probe and the
// non-broadcast rehearsal with the pinned solc-js 0.8.30 package already in
// the root lockfile. The metadata hash is omitted, so the output depends only
// on the Solidity source and these settings, not on paths or comments. The
// focused test prints this output so lab or CI logs carry the reviewed bytecode
// and ABI; nothing here touches a chain.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import solc from "solc";
import { keccak256, sha256, type Abi, type Hex } from "viem";

export const STAGING_CONTROLLER_SOURCES = [
  "contracts/testnet/StagingControllerAccount.sol",
  "contracts/testnet/StagingControllerRehearsal.sol",
] as const;
export const STAGING_CONTROLLER_SOLC = /^0\.8\.30\+commit\.73712a01/;
const settings = {
  optimizer: { enabled: true, runs: 200 },
  evmVersion: "cancun",
  metadata: { bytecodeHash: "none" },
  outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
} as const;

export interface StagingArtifact {
  abi: Abi;
  bytecode: Hex;
  deployedBytecode: Hex;
}
export interface StagingControllerBuild {
  solc: string;
  settings: typeof settings;
  /** SHA-256 of each source file's exact bytes, for cross-checking a review. */
  sourceSha256: Record<string, string>;
  controller: StagingArtifact;
  probe: StagingArtifact;
  rehearsal: StagingArtifact;
}

/** Compiles from the given repository root, which defaults to the working directory. */
export function buildStagingController(root = "."): StagingControllerBuild {
  const version = solc.version();
  if (!STAGING_CONTROLLER_SOLC.test(version)) throw new Error("staging_controller_solc_changed");
  const files = STAGING_CONTROLLER_SOURCES.map((path) => [path, readFileSync(`${root}/${path}`)] as const);
  const sources = Object.fromEntries(files.map(([path, bytes]) => [path, { content: bytes.toString("utf8") }]));
  const output = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources, settings }))) as {
    errors?: { severity: string; formattedMessage: string }[];
    contracts: Record<string, Record<string, { abi: Abi; evm: { bytecode: { object: string }; deployedBytecode: { object: string } } }>>;
  };
  const errors = output.errors?.filter((e) => e.severity === "error") ?? [];
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const artifact = (path: string, name: string): StagingArtifact => {
    const c = output.contracts[path]?.[name];
    if (!c) throw new Error(`staging_controller_missing_${name}`);
    return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, deployedBytecode: `0x${c.evm.deployedBytecode.object}` };
  };
  return {
    solc: version,
    settings,
    sourceSha256: Object.fromEntries(files.map(([path, bytes]) => [path, createHash("sha256").update(bytes).digest("hex")])),
    controller: artifact(STAGING_CONTROLLER_SOURCES[0], "StagingControllerAccount"),
    probe: artifact(STAGING_CONTROLLER_SOURCES[1], "StagingControllerProbe"),
    rehearsal: artifact(STAGING_CONTROLLER_SOURCES[1], "StagingControllerRehearsal"),
  };
}

/** Public build record for logs: ABI, creation code and code hashes only. */
export function stagingControllerBuildRecord(build: StagingControllerBuild) {
  const entry = (a: StagingArtifact) => ({
    creationCodeKeccak: keccak256(a.bytecode),
    creationCodeSha256: sha256(a.bytecode),
    runtimeTemplateKeccak: keccak256(a.deployedBytecode),
    creationBytes: (a.bytecode.length - 2) / 2,
    abi: a.abi,
    creationCode: a.bytecode,
  });
  return {
    schema: "pirate.staging-controller-build/1",
    solc: build.solc,
    settings: build.settings,
    sources: STAGING_CONTROLLER_SOURCES,
    sourceSha256: build.sourceSha256,
    controller: entry(build.controller),
    probe: entry(build.probe),
    rehearsal: entry(build.rehearsal),
  };
}
