import test from "node:test";
import assert from "node:assert/strict";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { learningResultsV5Abi } from "../packages/protocol/generated/learning-results-v5.ts";
import {
  learningCommitmentV5,
  readLearningPublicationV5,
  type LearningResultV5,
} from "../packages/protocol/learning-results-v5.ts";
import {
  danceCaptureHash,
  danceCommand,
  danceSourceHash,
  danceSubmissionHash,
  danceSubmissionId,
  decodeDanceRegistration,
} from "../packages/dance-chain/v2/wire.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import { danceShapes } from "../packages/dance-chain/v2/wire-shapes.ts";

const digest = (char: string): Hex => `0x${char.repeat(64)}`;
const learner: Address = "0x1111111111111111111111111111111111111111";
const registry: Address = "0x2222222222222222222222222222222222222222";
const publisherB: Address = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const communityId: Hex = digest("3");

function result(): LearningResultV5 {
  return {
    sessionId: digest("7"),
    learner,
    song: {
      chainId: 31337n,
      posts: registry,
      communityId,
      postId: digest("9"),
    },
    contentRevision: digest("1"),
    exercisesHash: keccak256("0x0001"),
    linesTotal: 1,
    activity: 1,
    grader: learner,
    scoringPolicy: digest("2"),
    qualificationPolicy: digest("0"),
    startedAt: 1800000000n,
    completedAt: 1800000000n,
    status: 1,
    revision: 1,
    supersedes: digest("0"),
  };
}

function log(
  r: LearningResultV5,
  outcomes: Hex,
  publisher: Address,
  configurationRevision: bigint,
) {
  const event = learningResultsV5Abi.find(
    (e) => e.type === "event" && e.name === "ResultPublishedV5",
  )!;
  const data = encodeAbiParameters(
    event.inputs.filter((i) => !i.indexed),
    [
      r,
      outcomes,
      learningCommitmentV5(r, outcomes),
      publisher,
      configurationRevision,
    ],
  );
  const topics = encodeEventTopics({
    abi: learningResultsV5Abi,
    eventName: "ResultPublishedV5",
    args: { sessionId: r.sessionId, learner: r.learner, revision: r.revision },
  });
  assert.ok(topics.length > 0 && topics.every((t) => typeof t === "string"));
  const exactTopics = [
    topics[0],
    ...topics.slice(1).map((t) => {
      if (typeof t !== "string") throw Error("invalid_topic");
      return t;
    }),
  ] as const;
  return { address: registry, data, topics: exactTopics, removed: false };
}

test("LearningResultsV5 ABI carries no grant or document-hash fields and authenticates publisher rotation", () => {
  const publish = learningResultsV5Abi.find(
    (e) => e.type === "function" && e.name === "publish",
  )!;
  const fieldNames: string[] = publish.inputs[0].components.map((c) => c.name);
  for (const removed of ["grantId", "termsSha256", "privacySha256"]) {
    assert.equal(fieldNames.includes(removed), false);
  }
  const abiNames = new Set(
    learningResultsV5Abi.flatMap((e) => ("name" in e ? [String(e.name)] : [])),
  );
  for (const removed of [
    "grant",
    "withdraw",
    "configurePurpose",
    "PublicationGranted",
  ]) {
    assert.equal(abiNames.has(removed), false);
  }

  const previous = { result: result(), outcomes: "0x0001012710" as Hex };
  const first = readLearningPublicationV5(
    log(previous.result, previous.outcomes, learner, 2n),
    { registry, publisherAtEvent: learner, configurationRevision: 2n },
  );
  const corrected = {
    ...previous.result,
    revision: 2,
    supersedes: first.commitment,
  };
  const next = log(corrected, "0x0001011388", publisherB, 3n);
  const read = readLearningPublicationV5(next, {
    registry,
    publisherAtEvent: publisherB,
    configurationRevision: 3n,
    previous,
  });
  assert.equal(read.result.grader, learner);
  assert.equal(read.publisher.toLowerCase(), publisherB);
  assert.throws(() =>
    readLearningPublicationV5(next, {
      registry,
      publisherAtEvent: learner,
      configurationRevision: 3n,
      previous,
    }),
  );
  assert.throws(() =>
    readLearningPublicationV5(
      log({ ...corrected, grader: publisherB }, "0x0001011388", publisherB, 3n),
      {
        registry,
        publisherAtEvent: publisherB,
        configurationRevision: 3n,
        previous,
      },
    ),
  );
});

test("historical LearningResultsV5 decoder refuses removed logs, source swaps, missing prior and broken chain", () => {
  const r = result(),
    event = log(r, "0x0001012710", learner, 2n),
    expected = {
      registry,
      publisherAtEvent: learner,
      configurationRevision: 2n,
    };
  assert.throws(() =>
    readLearningPublicationV5({ ...event, removed: true }, expected),
  );
  assert.throws(() =>
    readLearningPublicationV5({ ...event, data: `${event.data}00` }, expected),
  );
  assert.throws(() =>
    readLearningPublicationV5({ ...event, address: learner }, expected),
  );
  assert.throws(() =>
    readLearningPublicationV5(
      log({ ...r, revision: 2 }, "0x0001012710", learner, 2n),
      expected,
    ),
  );
  assert.throws(() =>
    readLearningPublicationV5(
      log(
        { ...r, revision: 2, supersedes: digest("a") },
        "0x0001012710",
        learner,
        2n,
      ),
      { ...expected, previous: { result: r, outcomes: "0x0001012710" } },
    ),
  );
});

test("compiler-derived DanceVerdictsV2 commands carry no grants or document hashes and round-trip cleanly", () => {
  const d = {
    chainId: 31337n,
    verifier: registry,
    communityId,
  };
  const payload = {
    expectedOwnerEpoch: 0n,
    expectedConfigurationRevision: 2n,
    expectedController: learner,
    expectedPublisher: publisherB,
    expectedLearningRecords: registry,
    ownerWallet: learner,
    validFromSeconds: 1800000000n,
    expiresAtSeconds: 1800000000n + 10n * 365n * 86400n,
  };
  const prepared = danceCommand(
    d,
    "configureOwner",
    learner,
    digest("a"),
    payload,
  );
  const decoded = decodeFunctionData({
    abi: danceVerdictsAbi,
    data: prepared.data,
  });
  assert.equal(decoded.functionName, "configureOwner");
  assert.deepEqual(decoded.args, [
    prepared.id,
    prepared.hash,
    {
      ...payload,
      expectedController: getAddress(payload.expectedController),
      expectedPublisher: getAddress(payload.expectedPublisher),
      expectedLearningRecords: getAddress(payload.expectedLearningRecords),
      ownerWallet: getAddress(payload.ownerWallet),
    },
  ]);
  assert.notEqual(
    danceCommand(d, "configureOwner", publisherB, digest("a"), payload).hash,
    prepared.hash,
  );
  assert.notEqual(
    danceCommand(
      { ...d, chainId: 6343n },
      "configureOwner",
      learner,
      digest("a"),
      payload,
    ).hash,
    prepared.hash,
  );

  const pin = {
    directory: "0x000000000000000000000000000000000000000b" as Address,
    directoryRuntimeHash: digest("1"),
    learningRecords: "0x000000000000000000000000000000000000000d" as Address,
    learningRecordsRuntimeHash: digest("2"),
    posts: "0x000000000000000000000000000000000000000f" as Address,
    postsRuntimeHash: digest("3"),
    executionRule: digest("4"),
    deploymentBlock: 25n,
    runtimeCodeHash: digest("5"),
  } as const;
  assert.match(danceSourceHash(d, pin), /^0x[0-9a-f]{64}$/);

  const capture = {
    captureId: digest("b"),
    accountCommitment: digest("c"),
    learner,
    identityEpoch: 1n,
    groupId: digest("f"),
    groupEpoch: 1n,
    reservedAtMs: 1800000000000n,
    song: {
      chainId: 31337n,
      posts: pin.posts,
      communityId,
      postId: digest("6"),
      revision: 1n,
      manifestSha256: digest("7"),
      audioSha256: digest("8"),
    },
    referenceSelection: {
      present: false,
      id: digest("0"),
      revision: 0n,
      epoch: 0n,
      segmentLayoutSha256: digest("0"),
      segmentId: digest("0"),
      startSample: 0n,
      durationSamples: 288000n,
    },
    offer: {
      present: false,
      offerIdCommitment: digest("0"),
      inputHash: digest("0"),
      sourceHash: digest("0"),
      opensAtMs: 0n,
      cutoffAtMs: 0n,
    },
  } as const;
  const captureHash = danceCaptureHash(d, capture);
  const submission = {
    submissionId: danceSubmissionId(d, capture.learner, capture.captureId),
    captureHash,
    mediaBindingHash: digest("9"),
    mediaIdCommitment: digest("a"),
    mediaGeneration: 1n,
    recordingReplayKey: digest("d"),
    recordingBindingHash: digest("e"),
    trustedSubmittedAtMs: 1800000001000n,
    reviewDeadlineMs: 1800604801000n,
    mediaExpiresAtMs: 1800604801000n,
  } as const;
  const submissionHash = danceSubmissionHash(d, submission);
  const captureAbi = encodeAbiParameters([danceShapes.capture], [capture]);
  const submissionAbi = encodeAbiParameters(
    [danceShapes.submission],
    [submission],
  );
  const roundTripped = decodeDanceRegistration(
    d,
    captureAbi,
    submissionAbi,
    submissionHash,
  );
  assert.deepEqual(roundTripped.capture, {
    ...capture,
    song: {
      ...capture.song,
      posts: getAddress(capture.song.posts),
    },
  });
  assert.deepEqual(roundTripped.submission, submission);
});
