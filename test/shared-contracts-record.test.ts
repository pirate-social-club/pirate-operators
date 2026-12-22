// Version 1 of the shared contract record against the repository source and
// verified chain 6343 metadata.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { keccak256, type Hex } from "viem";
import { directoryV3Build } from "../packages/community/generated/directory-v3.ts";
import { danceCapturePolicyBuild, danceCapturePolicyRuntime, danceVerdictsBuild } from "../packages/dance-chain/v2/abi.ts";
import { learningResultsV5Build } from "../packages/protocol/generated/learning-results-v5.ts";

const root = join(import.meta.dirname, "..");
const text = (path: string) => readFile(join(root, path), "utf8");
const json = async (path: string) => JSON.parse(await text(path));

test("every recorded contract value is verified, non-null, and matches repository build hashes", async () => {
  const record = await json("docs/self-hosting/shared-contracts-6343.v1.json");
  const parent = await json("test/fixtures/pilot-unsigned-parent.json");
  const oracle = /const feeOracle = "(0x[0-9a-fA-F]{40})"/.exec(await text("packages/rewards/drawing-sender.ts"))![1]!;
  assert.equal(record.schema, "pirate.shared-contracts-record/1");
  assert.equal(record.version, 1);
  assert.equal(record.chainId, parent.chainId);
  assert.equal(record.status, "verified-live-6343");
  assert.equal(record.verification.safeBlock, 38184649);
  assert.match(record.verification.safeBlockHash, /^0x[0-9a-f]{64}$/);
  assert.equal(record.verification.matchedInstallB, true);
  assert.equal(record.verification.readers.length, 2);

  const entries: Record<string, { value: string | null; source: string | null; liveCheck: string }> = {};
  const collect = (value: Record<string, unknown>, path: string) => {
    for (const [name, item] of Object.entries(value)) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      if (name === "verification") continue;
      if (Object.hasOwn(item, "value")) entries[path + name] = item as (typeof entries)[string];
      else collect(item as Record<string, unknown>, path + name + ".");
    }
  };
  collect(record, "");
  assert.deepEqual(Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.value])), {
    genesisHash: "0x37521b7ab268caffc10a6e23bee0ace6e53f8227b7595fff117b00ac837f29a8",
    "directory.address": parent.predicted.directory.toLowerCase(),
    "directory.runtimeHash": directoryV3Build.runtimeCodeHash,
    "directory.abiSha256": directoryV3Build.abiSha256,
    "directory.sourceCommit": parent.source,
    "directory.deploymentBlock": "35319754",
    "posts.address": parent.predicted.posts.toLowerCase(),
    "posts.runtimeHash": parent.steps[1].expectedRuntimeHash,
    "posts.deploymentBlock": "35320117",
    "capturePolicy.address": "0xfd2ca8319cbed9df74eb2a36b8cdadd391e64054",
    "capturePolicy.runtimeHash": danceCapturePolicyBuild.runtimeTemplateHash,
    "capturePolicy.deploymentBlock": "37060213",
    "feeOracle.address": oracle.toLowerCase(),
    "feeOracle.proxyRuntimeHash": "0xfa8c9db6c6cab7108dea276f4cd09d575674eb0852c0fa3187e59e98ef977998",
    "feeOracle.implementation": "0xc0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3c0d3000f",
    "feeOracle.implementationRuntimeHash": "0x4d195a9d7caf9fb6d4beaf80de252c626c853afd5868c4f4f8d19c9d301c2679",
    "runtimeTemplates.learning": learningResultsV5Build.runtimeTemplateHash,
    "runtimeTemplates.dance": danceVerdictsBuild.runtimeTemplateHash,
  });
  assert.equal(parent.steps[0].expectedRuntimeHash, directoryV3Build.runtimeCodeHash);
  assert.equal(keccak256(danceCapturePolicyRuntime as Hex), danceCapturePolicyBuild.runtimeTemplateHash);
  for (const [name, entry] of Object.entries(entries)) {
    assert.deepEqual(Object.keys(entry), ["value", "source", "liveCheck"], name);
    assert(typeof entry.value === "string" && entry.value.length > 0, name);
    assert(typeof entry.source === "string" && entry.source.length > 0, name);
    assert(entry.liveCheck.length > 0, name);
    if (!entry.source.startsWith("live-6343-two-reader:")) {
      await text(entry.source.split("#")[0]!);
    }
  }
});
