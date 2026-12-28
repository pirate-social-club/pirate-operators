// The pre-binding observation of the reviewed LearningResultsV4 deployment,
// against a real local-chain deployment. The local chain is 31337; the client
// reports the selection's chain 6343 so the fixed-chain rule applies, and every
// other read is the deployed contract's own state at the pinned block.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { keccak256, type Address, type Hex, type PublicClient } from "viem";
import { chain } from "../harness/chain.ts";
import { accounts } from "../harness/runtime.ts";
import { observeLearningV4Release } from "../harness/learning-v4-release-observation.ts";
import {
  learningV4ReleaseSelection,
  type LearningV4ReleaseSelection,
} from "../harness/learning-v4-release-profile.ts";
import {
  canonicalOriginV4,
  signInMessageV4,
  resultsV4Abi,
} from "../packages/protocol/learning-results-v4.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { learningV4PublicityPolicy } from "../services/learning-policy-v4.ts";
import { stopChain } from "./payments-fixture.ts";

type Chain = Awaited<ReturnType<typeof chain>>;
let evm: Chain;
const communityId = firstSong.directoryProfile.communityId as Hex;
const controller = accounts[3].address,
  publisher = accounts[2].address;
const expected = { communityId, publisher, communityOrigin: firstSong.origin };

/** A V4 deployment with both grader roles, mined below the observed head. */
async function deployV4(
  policy: Hex = learningV4PublicityPolicy,
  community = communityId,
  origin: string = firstSong.origin,
) {
  const contract = await evm.deploy("LearningResultsV4", [
    controller,
    community,
    policy,
    origin,
  ]);
  for (const activity of [1, 2])
    await evm.write(contract, "LearningResultsV4", "setGrader", [publisher, activity, true], 3);
  await evm.rpc("evm_mine", []);
  const code = await evm.publicClient.getCode({ address: contract });
  const selection: LearningV4ReleaseSelection = {
    schema: "pirate.learning-v4-release-selection/1",
    chainId: 6343,
    contract: contract.toLowerCase(),
    codeHash: keccak256(code!),
    controller: controller.toLowerCase(),
    publicationPolicy: learningV4PublicityPolicy,
    policyVersion: 4,
    communityOrigin: origin,
  };
  return { contract, selection };
}
/** The local chain's own reads, reporting the selection's chain id. */
const client = (chainId = 6343) =>
  ({
    getChainId: async () => chainId,
    getBlockNumber: (a: never) => evm.publicClient.getBlockNumber(a),
    getBlock: (a: never) => evm.publicClient.getBlock(a),
    getCode: (a: never) => evm.publicClient.getCode(a),
    readContract: (a: never) => evm.publicClient.readContract(a),
  }) as unknown as PublicClient;

before(async () => {
  evm = await chain(19977);
});
after(async () => {
  await stopChain(evm);
});

test("the reviewed V4 deployment is observed at a pinned block before it is bound", async () => {
  const { selection } = await deployV4();
  const head = await evm.publicClient.getBlockNumber({ cacheTime: 0 });
  const observed = await observeLearningV4Release(client(), selection, expected);
  assert.equal(observed.blockNumber, (head - 1n).toString());
  assert.equal(
    observed.blockHash,
    (await evm.publicClient.getBlock({ blockNumber: head - 1n })).hash,
  );
  assert.equal(observed.selection.codeHash, selection.codeHash);
});

test("observation refuses a changed runtime code hash", async () => {
  const { selection } = await deployV4();
  await assert.rejects(
    observeLearningV4Release(
      client(),
      { ...selection, codeHash: "0x" + "4c".repeat(32) },
      expected,
    ),
    /^Error: learning_v4_release_code_changed$/,
  );
  // An address with no code is refused the same way.
  await assert.rejects(
    observeLearningV4Release(
      client(),
      { ...selection, contract: "0x" + "c4".repeat(20) },
      expected,
    ),
    /^Error: learning_v4_release_code_changed$/,
  );
});

test("observation refuses a contract whose VERSION is not 4", async () => {
  // A V3 deployment pinned by its own code hash.
  const v3 = await evm.deploy("LearningResultsV3", [
    controller,
    communityId,
    learningV4PublicityPolicy,
  ]);
  for (const activity of [1, 2])
    await evm.write(v3, "LearningResultsV3", "setGrader", [publisher, activity, true], 3);
  await evm.rpc("evm_mine", []);
  const { selection } = await deployV4();
  await assert.rejects(
    observeLearningV4Release(
      client(),
      {
        ...selection,
        contract: v3.toLowerCase(),
        codeHash: keccak256((await evm.publicClient.getCode({ address: v3 }))!),
      },
      expected,
    ),
    /^Error: learning_v4_release_version_changed$/,
  );
});

test("observation refuses another community", async () => {
  const other = keccak256(new TextEncoder().encode("another community"));
  const { selection } = await deployV4(learningV4PublicityPolicy, other);
  await assert.rejects(
    observeLearningV4Release(client(), selection, expected),
    /^Error: learning_v4_release_community_changed$/,
  );
});

test("observation refuses a publicity policy other than the V4 policy", async () => {
  const { selection } = await deployV4(
    keccak256(new TextEncoder().encode("another policy")),
  );
  await assert.rejects(
    observeLearningV4Release(client(), selection, expected),
    /^Error: learning_v4_release_policy_changed$/,
  );
});

test("observation refuses a contract whose sign-in names another community origin", async () => {
  // Deployed for another origin; the selection claims the right one.
  const { selection } = await deployV4(learningV4PublicityPolicy, communityId, "https://phish.example");
  assert.equal(selection.communityOrigin, "https://phish.example");
  await assert.rejects(
    observeLearningV4Release(client(), { ...selection, communityOrigin: firstSong.origin }, expected),
    /^Error: learning_v4_release_origin_changed$/,
  );
  // A selection that names the deployed origin is still not this community's.
  await assert.rejects(
    observeLearningV4Release(client(), selection, expected),
    /^Error: learning_v4_release_origin_changed$/,
  );
  // The right deployment against a selection naming another origin.
  const right = await deployV4();
  await assert.rejects(
    observeLearningV4Release(client(), { ...right.selection, communityOrigin: "https://phish.example" }, expected),
    /^Error: learning_v4_release_origin_changed$/,
  );
  // The selection itself must be a canonical origin.
  await assert.rejects(
    observeLearningV4Release(client(), { ...right.selection, communityOrigin: firstSong.origin + "/" }, expected),
    /^Error: learning_v4_release_selection_invalid$/,
  );
});

test("a release refuses an origin the contract accepts but the sign-in builder cannot render", async () => {
  // communityOrigin is immutable: a contract deployed with one of these could
  // never sign anyone in, so the release selection refuses it.
  const unbuildable = [
    "https://example.123",
    "https://example.0x1",
    `https://${"a".repeat(64)}.com`,
    "https://1.2.3",
    "https://0x7f.1",
  ];
  const ctx = {
    chainId: 6343,
    contract: `0x${"ab".repeat(20)}` as Address,
    communityId,
    publicationPolicy: learningV4PublicityPolicy,
  };
  const signIn = { learner: publisher, nonce: `0x${"33".repeat(32)}` as Hex, issuedAt: 1794240000n };
  for (const origin of unbuildable) {
    assert.throws(() => signInMessageV4({ ...ctx, origin }, signIn), Error, origin);
    assert.equal(canonicalOriginV4(origin), false, origin);
    const { selection } = await deployV4(learningV4PublicityPolicy, communityId, origin);
    assert.equal(selection.communityOrigin, origin);
    assert.throws(() => learningV4ReleaseSelection(selection), /^Error: learning_v4_release_selection_invalid$/, origin);
    await assert.rejects(
      observeLearningV4Release(client(), selection, { ...expected, communityOrigin: origin }),
      /^Error: learning_v4_release_selection_invalid$/,
      origin,
    );
  }
  for (const origin of [
    firstSong.origin,
    "https://community.example",
    "https://localhost:8443",
    "https://127.0.0.1:8443",
    "https://xn--bcher-kva.example",
    "https://a.b",
    "https://club.77c",
  ]) {
    assert.equal(canonicalOriginV4(origin), true, origin);
    assert.ok(signInMessageV4({ ...ctx, origin }, signIn).includes(`URI: ${origin}\n`), origin);
  }
  // Node/ICU versions differ on this IDNA form. The release rule requires
  // compatibility with the actual builder, rather than a cached verdict from
  // a different runtime's URL parser.
  const origin = "https://xn--a.com";
  let built: string | undefined;
  try {
    built = signInMessageV4({ ...ctx, origin }, signIn);
  } catch { /* A parser refusal must also refuse the release. */ }
  assert.equal(canonicalOriginV4(origin), built !== undefined);
  const {contract, selection} = await deployV4(learningV4PublicityPolicy,communityId,origin);
  if (built === undefined) {
    assert.throws(() => learningV4ReleaseSelection(selection), /^Error: learning_v4_release_selection_invalid$/);
  } else {
    assert.doesNotThrow(() => learningV4ReleaseSelection(selection));
    assert.equal(await evm.publicClient.readContract({address:contract,abi:resultsV4Abi,functionName:"signInMessage",args:[signIn]}),
      signInMessageV4({...ctx,origin,chainId:31337,contract:contract.toLowerCase() as Address},signIn));
    await observeLearningV4Release(client(),selection,{...expected,communityOrigin:origin});
  }
});

test("observation refuses a controller other than the selection's", async () => {
  const { contract, selection } = await deployV4();
  await evm.write(contract, "LearningResultsV4", "setController", [accounts[4].address], 3);
  await evm.rpc("evm_mine", []);
  await assert.rejects(
    observeLearningV4Release(client(), selection, expected),
    /^Error: learning_v4_release_controller_changed$/,
  );
});

for (const activity of [1, 2])
  test(`observation refuses a publisher without the activity ${activity} grader role`, async () => {
    const { contract, selection } = await deployV4();
    await evm.write(contract, "LearningResultsV4", "setGrader", [publisher, activity, false], 3);
    await evm.rpc("evm_mine", []);
    await assert.rejects(
      observeLearningV4Release(client(), selection, expected),
      /^Error: learning_v4_release_grader_missing$/,
    );
    // Another publisher is not the configured one.
    await evm.write(contract, "LearningResultsV4", "setGrader", [publisher, activity, true], 3);
    await evm.rpc("evm_mine", []);
    await assert.rejects(
      observeLearningV4Release(client(), selection, {
        ...expected,
        publisher: accounts[6].address as Address,
      }),
      /^Error: learning_v4_release_grader_missing$/,
    );
  });

test("observation refuses any chain but the selection's", async () => {
  const { selection } = await deployV4();
  await assert.rejects(
    observeLearningV4Release(client(31337), selection, expected),
    /^Error: learning_v4_release_wrong_chain$/,
  );
});

test("the release observes V4 before it binds LEARNING_RESULTS_V4_CONTRACT, and only when V4 is selected", async () => {
  const source = await readFile(
    new URL("../harness/community-release.ts", import.meta.url),
    "utf8",
  );
  const observed = source.indexOf(
    "if (learningV4)\n    await observeLearningV4Release(megaethReadClient(), learningV4);",
  );
  assert.ok(observed > 0);
  // After the plan-only return, before credentials, inventory and binding.
  assert.ok(observed > source.indexOf("if (!values.execute && !values.preflight)"));
  assert.ok(observed < source.indexOf("communityReleaseCloudflareToken("));
  assert.ok(observed < source.indexOf("LEARNING_RESULTS_V4_CONTRACT:"));
});
