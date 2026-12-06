/** Local simulated DanceVerdictsV2 verdict publisher and D1 retained-capture
 * proof adapter for the private-v2 prototype.
 *
 * Explicitly labels publication mode as "local-simulated-chain/1" so simulated
 * local EVM event emission and safe-block finality are clearly distinguished
 * from a live deployed DanceVerdictsV2 contract on MegaETH. Durable verdict
 * persistence across runtime restarts lives in D1 dance_chain_observations. */
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  keccak256,
  stringToHex,
  zeroHash,
  type AbiParameter,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  bytes32,
  hashJson,
  insist,
  object,
} from "../packages/community/common.ts";
import {
  DANCE_SOURCE,
  type DanceCanonicalEvidence,
  type DanceConsentReceipt,
  type DanceDecisionIntent,
  type DanceSourcePin,
  type DanceVerdict,
} from "../packages/dance/contracts.ts";
import {
  parseDanceCaptureV2,
  type PrivateCaptureV2,
} from "../packages/dance/capture-v2.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import { danceShapes } from "../packages/dance-chain/v2/wire-shapes.ts";
import {
  danceAccountCommitment,
  danceCaptureHash,
  danceConsentHash,
  danceMediaBinding,
  danceMediaId,
  danceOfferId,
  danceRecordingBinding,
  danceRecordingReplay,
  danceReviewerConsent,
  danceSingletonId,
  danceSourceHash,
  danceSubmissionHash,
  danceSubmissionId,
  type DanceCapture as WireDanceCapture,
  type DanceSubmission as WireDanceSubmission,
} from "../packages/dance-chain/v2/wire.ts";
import type { DancePublicationSourceV2 } from "./dance-publication-source.ts";
import type { DancePrivateReview } from "./dance-private-review.ts";
import type { RewardDanceV2Proofs } from "./reward-dance-v2-reader.ts";

export {
  createCanonicalChainVerdictPublisher,
  type CanonicalChainVerdictPublisherInputs,
} from "./dance-canonical-verdict-publisher.ts";
export interface DancePrivateVerdictPublisher {
  readonly mode: "local-simulated-chain/1" | "canonical-chain/1";
  readonly source: DanceSourcePin;
  publish(input: {
    review: DancePrivateReview;
    intent: DanceDecisionIntent;
    verdict: DanceVerdict;
    committedAtMs: number;
  }): Promise<DanceCanonicalEvidence>;
}

const same = (a: string | null | undefined, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

const verdictEvent = danceVerdictsAbi.find(
  (item) => item.type === "event" && item.name === "VerdictCommittedV2",
)!;
const verdictDataParams = verdictEvent.inputs.filter(
  (item) => !item.indexed,
) as readonly AbiParameter[];

function localGrantId(kind: "learner" | "reviewer", seed: string): Hex {
  return hashJson({
    schema: "pirate.dance-local-simulated-grant/1",
    kind,
    seed,
  });
}

/** Deterministic mapping from a D1-retained PrivateCaptureV2 to the canonical
 * V2 wire capture tuple. Deliberately omits showPubliclyIfPassed so private-
 * video and public-video passes are identical to rewardDanceV2Reader. */
export function wireCaptureFromPrivateV2(input: {
  source: DancePublicationSourceV2;
  capture: PrivateCaptureV2;
  songPostId: Hex;
}): WireDanceCapture {
  const { source, capture, songPostId } = input;
  const domain = source.domain;
  const learner = capture.learner.wallet.toLowerCase() as Address;
  const accountCommitment = danceAccountCommitment(
    domain,
    capture.learner.accountId,
    learner,
  );
  const groupId = danceSingletonId(domain, accountCommitment);
  const referenceSelection: WireDanceCapture["referenceSelection"] =
    capture.reference
      ? {
          present: true,
          id: hashJson({
            schema: "pirate.dance-ref/2",
            id: capture.reference.id,
          }),
          revision: BigInt(capture.reference.revision),
          epoch: BigInt(capture.reference.epoch),
          segmentLayoutSha256: capture.reference.segmentLayoutSha256 as Hex,
          segmentId: hashJson({
            schema: "pirate.dance-segment/2",
            id: capture.reference.segmentId,
          }),
          startSample: BigInt(capture.startSample),
          durationSamples: BigInt(capture.durationSamples),
        }
      : {
          present: false,
          id: zeroHash,
          revision: 0n,
          epoch: 0n,
          segmentLayoutSha256: zeroHash,
          segmentId: zeroHash,
          startSample: BigInt(capture.startSample),
          durationSamples: BigInt(capture.durationSamples),
        };
  const offer: WireDanceCapture["offer"] = capture.offer
    ? {
        present: true,
        offerIdCommitment: danceOfferId(domain, capture.offer.offerId),
        inputHash: capture.offer.inputHash as Hex,
        sourceHash: capture.offer.sourceHash as Hex,
        opensAtMs: BigInt(capture.offer.opensAtMs),
        cutoffAtMs: BigInt(capture.offer.cutoffAtMs),
      }
    : {
        present: false,
        offerIdCommitment: zeroHash,
        inputHash: zeroHash,
        sourceHash: zeroHash,
        opensAtMs: 0n,
        cutoffAtMs: 0n,
      };
  return {
    captureId: capture.captureId,
    accountCommitment,
    learner,
    identityEpoch: 1n,
    groupId,
    groupEpoch: 1n,
    publicationGrantId: localGrantId("learner", capture.captureId),
    reservedAtMs: BigInt(capture.reservedAtMs),
    song: {
      chainId: domain.chainId,
      posts: source.pin.posts,
      communityId: domain.communityId,
      postId: bytes32(songPostId),
      revision: BigInt(capture.songRevision),
      manifestSha256: capture.manifestSha256 as Hex,
      audioSha256: capture.audioSha256 as Hex,
    },
    rulesSha256: capture.rulesHash as Hex,
    termsSha256: capture.termsHash as Hex,
    rubricSha256: capture.rubricHash as Hex,
    mediaPolicySha256: capture.mediaPolicyHash as Hex,
    referenceSelection,
    offer,
  };
}

/** Real D1 retained-capture proof adapter for services/reward-dance-v2-reader.ts.
 * Reads ONLY retained dance_captures, dance_consents, and dance_reviews rows
 * (never current credentials, queue state, or video visibility choice). */
export function retainedPrivateV2Capture(input: {
  db: D1Database;
  source: DancePublicationSourceV2;
  songPostIdForKey(songKey: string): Hex | null;
}): RewardDanceV2Proofs["retainedCapture"] {
  const { db, source, songPostIdForKey } = input;
  return async ({ sourceHash, captureId, captureHash }) => {
    if (!same(sourceHash, source.sourceHash)) return null;
    const row = await db
      .prepare(
        `SELECT c.account_id,c.capture_json,k.consent_json
         FROM dance_captures c
         JOIN dance_consents k ON k.capture_id=c.capture_id
         JOIN dance_reviews r ON r.review_id=c.capture_id
           AND r.community_id=c.community_id AND r.account_id=c.account_id
         WHERE c.capture_id=? AND c.community_id=?`,
      )
      .bind(bytes32(captureId), source.domain.communityId)
      .first<{
        account_id: string;
        capture_json: string;
        consent_json: string;
      }>();
    if (!row) return null;
    const rawCapture = JSON.parse(row.capture_json) as Record<string, unknown>;
    const consent = JSON.parse(row.consent_json) as DanceConsentReceipt;
    const parsed = parseDanceCaptureV2({ ...rawCapture, consent }, true);
    if (
      parsed.publication.kind !== "private" ||
      parsed.canonical !== null ||
      parsed.learner.accountId !== row.account_id ||
      consent.accepted !== true ||
      consent.accountId !== row.account_id ||
      consent.captureId !== parsed.captureId ||
      !same(consent.captureHash, parsed.captureHash)
    )
      return null;
    const postId = songPostIdForKey(parsed.songKey);
    if (!postId) return null;
    const wireCapture = wireCaptureFromPrivateV2({
      source,
      capture: parsed as PrivateCaptureV2,
      songPostId: postId,
    });
    if (!same(danceCaptureHash(source.domain, wireCapture), captureHash))
      return null;
    return {
      accountId: row.account_id,
      capture: wireCapture,
    };
  };
}

export function createLocalDancePublicationSourceV2(input: {
  communityId: Hex;
  directory: Address;
  posts: Address;
  rulesSha256: Hex;
  termsSha256: Hex;
  rubricSha256: Hex;
  mediaPolicySha256: Hex;
  publicityPolicyHash: Hex;
  reviewerConsentPolicyHash?: Hex;
  deploymentBlock?: bigint;
}): {
  source: DancePublicationSourceV2;
  sourcePin: DanceSourcePin;
  runtimeCode: Hex;
} {
  const runtimeCode = "0x60006000f3" as Hex;
  const codeHash = keccak256(runtimeCode);
  const verifier =
    "0x000000000000000000000000000000000000d202" as Address;
  const consentRegistry =
    "0x000000000000000000000000000000000000c202" as Address;
  const capturePolicy =
    "0x000000000000000000000000000000000000a202" as Address;
  const deploymentBlock = input.deploymentBlock ?? 10n;
  const domain = {
    chainId: 6343n,
    verifier,
    communityId: bytes32(input.communityId),
  };
  const pin = {
    directory: input.directory,
    directoryRuntimeHash: codeHash,
    consentRegistry,
    consentRegistryRuntimeHash: codeHash,
    posts: input.posts,
    postsRuntimeHash: codeHash,
    executionRule: keccak256(stringToHex("directory-current-publisher/1")),
    learnerConsentPolicyHash: input.publicityPolicyHash,
    reviewerConsentPolicyHash:
      input.reviewerConsentPolicyHash ?? input.publicityPolicyHash,
    publicityPolicyHash: input.publicityPolicyHash,
    rulesSha256: input.rulesSha256,
    termsSha256: input.termsSha256,
    rubricSha256: input.rubricSha256,
    mediaPolicySha256: input.mediaPolicySha256,
    deploymentBlock,
    runtimeCodeHash: codeHash,
  };
  const sourceHash = danceSourceHash(domain, pin);
  const source: DancePublicationSourceV2 = {
    version: 2,
    domain,
    pin,
    sourceHash,
    capturePolicy,
    capturePolicyRuntimeHash: codeHash,
  };
  const sourcePin: DanceSourcePin = {
    chainId: 6343,
    address: verifier,
    runtimeCodeHash: codeHash,
    fromBlock: deploymentBlock.toString(),
    communityId: domain.communityId,
    publisher: input.directory,
    policyHash: input.publicityPolicyHash,
    sourceHash,
  };
  return { source, sourcePin, runtimeCode };
}

type SimBlock = {
  number: bigint;
  hash: Hex;
  timestamp: bigint;
  transactions: Hex[];
};
type SimLog = {
  address: Address;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: number;
  logIndex: number;
  removed: false;
  data: Hex;
  topics: Hex[];
};
type SimEvent = {
  submissionId: Hex;
  commandId: string;
  reviewId: string;
  log: SimLog;
  receipt: {
    status: "0x1";
    blockNumber: bigint;
    blockHash: Hex;
    transactionHash: Hex;
    transactionIndex: number;
    logs: SimLog[];
  };
  registration: [Hex, Hex, Hex];
  evidence: DanceCanonicalEvidence;
};

/** Local simulated DanceVerdictsV2 publisher backed by authentic V2 ABI/wire
 * encoding and a Viem PublicClient readable directly by rewardDanceV2Reader. */
export function createLocalSimulatedVerdictPublisher(input: {
  source: DancePublicationSourceV2;
  sourcePin: DanceSourcePin;
  runtimeCode: Hex;
  songPostIdForKey(songKey: string): Hex | null;
  baseTimestampSeconds: bigint;
}): DancePrivateVerdictPublisher & {
  readonly client: PublicClient;
  readonly publicationSource: DancePublicationSourceV2;
  readonly events: readonly SimEvent[];
  sealCutoff(cutoffAtMs: number): {
    fromBlock: bigint;
    cutoff: { number: bigint; hash: Hex; timestamp: bigint };
  };
} {
  const { source, sourcePin, runtimeCode, songPostIdForKey } = input;
  const domain = source.domain;
  const blocks = new Map<bigint, SimBlock>();
  const events: SimEvent[] = [];
  const byReview = new Map<string, SimEvent>();
  const bySubmissionId = new Map<string, [Hex, Hex, Hex]>();
  const byTx = new Map<string, SimEvent["receipt"]>();

  const blockHashFor = (num: bigint): Hex =>
    hashJson({
      schema: "pirate.dance-local-sim-block/1",
      communityId: domain.communityId,
      blockNumber: num.toString(),
    });

  const deploymentBlock = source.pin.deploymentBlock;
  let headNumber = deploymentBlock;
  let headTimestamp = input.baseTimestampSeconds;
  blocks.set(deploymentBlock, {
    number: deploymentBlock,
    hash: blockHashFor(deploymentBlock),
    timestamp: headTimestamp,
    transactions: [],
  });

  function appendBlock(timestamp: bigint): SimBlock {
    const nextNumber = headNumber + 1n;
    const nextTimestamp = timestamp > headTimestamp ? timestamp : headTimestamp + 1n;
    const block: SimBlock = {
      number: nextNumber,
      hash: blockHashFor(nextNumber),
      timestamp: nextTimestamp,
      transactions: [],
    };
    blocks.set(nextNumber, block);
    headNumber = nextNumber;
    headTimestamp = nextTimestamp;
    return block;
  }

  const codes = new Map<string, Hex>(
    [
      domain.verifier,
      source.pin.directory,
      source.pin.consentRegistry,
      source.pin.posts,
      source.capturePolicy,
    ].map((addr) => [addr.toLowerCase(), runtimeCode]),
  );

  const rawLog = (l: SimLog) => ({
    ...l,
    blockNumber: `0x${l.blockNumber.toString(16)}`,
    transactionIndex: `0x${l.transactionIndex.toString(16)}`,
    logIndex: `0x${l.logIndex.toString(16)}`,
  });

  const client = createPublicClient({
    cacheTime: 0,
    transport: custom({
      async request({ method, params }) {
        if (method === "eth_chainId")
          return `0x${domain.chainId.toString(16)}`;
        if (method === "eth_getBlockByNumber") {
          const arg = params?.[0];
          const num = arg === "safe" || arg === "latest"
            ? headNumber
            : BigInt(String(arg));
          const b = blocks.get(num);
          insist(b, "dance_sim_block_not_found", 503);
          return {
            ...b,
            number: `0x${b.number.toString(16)}`,
            timestamp: `0x${b.timestamp.toString(16)}`,
            parentHash: blockHashFor(b.number - 1n),
          };
        }
        if (method === "eth_getBlockByHash") {
          const hash = String(params?.[0] ?? "").toLowerCase();
          const b = [...blocks.values()].find(
            (item) => item.hash.toLowerCase() === hash,
          );
          insist(b, "dance_sim_block_not_found", 503);
          return {
            ...b,
            number: `0x${b.number.toString(16)}`,
            timestamp: `0x${b.timestamp.toString(16)}`,
            parentHash: blockHashFor(b.number - 1n),
          };
        }
        if (method === "eth_getCode") {
          const addr = String(params?.[0] ?? "").toLowerCase();
          return codes.get(addr) ?? "0x";
        }
        if (method === "eth_getLogs") {
          const filter = object(params?.[0]);
          const from = BigInt(String(filter.fromBlock ?? "0x0"));
          const to = BigInt(String(filter.toBlock ?? `0x${headNumber.toString(16)}`));
          const topics = Array.isArray(filter.topics)
            ? (filter.topics as (string | null)[])
            : [];
          return events
            .filter(
              (item) =>
                item.log.blockNumber >= from &&
                item.log.blockNumber <= to &&
                (!filter.address ||
                  same(String(filter.address), item.log.address)) &&
                topics.every(
                  (topic, i) => !topic || same(topic, item.log.topics[i] ?? ""),
                ),
            )
            .map((item) => rawLog(item.log));
        }
        if (method === "eth_getTransactionReceipt") {
          const hash = String(params?.[0] ?? "").toLowerCase();
          const r = byTx.get(hash);
          if (!r) return null;
          return {
            ...r,
            blockNumber: `0x${r.blockNumber.toString(16)}`,
            transactionIndex: `0x${r.transactionIndex.toString(16)}`,
            logs: r.logs.map(rawLog),
          };
        }
        if (method === "eth_call") {
          const call = object(params?.[0]);
          const decoded = decodeFunctionData({
            abi: danceVerdictsAbi,
            data: call.data as Hex,
          });
          if (decoded.functionName === "VERSION")
            return encodeFunctionResult({
              abi: danceVerdictsAbi,
              functionName: "VERSION",
              result: 2,
            });
          if (decoded.functionName === "sourceHash")
            return encodeFunctionResult({
              abi: danceVerdictsAbi,
              functionName: "sourceHash",
              result: source.sourceHash,
            });
          if (decoded.functionName === "communityId")
            return encodeFunctionResult({
              abi: danceVerdictsAbi,
              functionName: "communityId",
              result: domain.communityId,
            });
          if (decoded.functionName === "capturePolicy")
            return encodeFunctionResult({
              abi: danceVerdictsAbi,
              functionName: "capturePolicy",
              result: source.capturePolicy,
            });
          if (decoded.functionName === "capturePolicyRuntimeHash")
            return encodeFunctionResult({
              abi: danceVerdictsAbi,
              functionName: "capturePolicyRuntimeHash",
              result: source.capturePolicyRuntimeHash,
            });
          if (decoded.functionName === "registrationOf") {
            const reg = bySubmissionId.get(
              String(decoded.args[0]).toLowerCase(),
            );
            insist(reg, "dance_sim_registration_not_found", 404);
            return encodeFunctionResult({
              abi: danceVerdictsAbi,
              functionName: "registrationOf",
              result: reg,
            });
          }
          throw Error(`unsupported_sim_call:${decoded.functionName}`);
        }
        throw Error(`unsupported_sim_rpc:${method}`);
      },
    }),
  });

  return {
    mode: "local-simulated-chain/1",
    source: sourcePin,
    publicationSource: source,
    client,
    events,
    async publish({ review, intent, verdict, committedAtMs }) {
      const existing = byReview.get(review.reviewId);
      if (existing) {
        insist(
          existing.commandId === intent.commandId,
          "dance_verdict_conflict",
          409,
        );
        return existing.evidence;
      }
      const postId = songPostIdForKey(review.capture.songKey);
      insist(postId, "dance_song_post_not_found", 503);
      const wireCapture = wireCaptureFromPrivateV2({
        source,
        capture: review.capture,
        songPostId: postId,
      });
      const captureHash = danceCaptureHash(domain, wireCapture);
      const mediaIdCommit = danceMediaId(domain, review.receipt.mediaId);
      const recordingSha = bytes32(review.media.recordingSha256);
      const mediaBindingHash = danceMediaBinding(
        domain,
        captureHash,
        mediaIdCommit,
        BigInt(review.receipt.mediaRevision),
        recordingSha,
      );
      const consent = review.capture.consent!;
      const wireSubmission: WireDanceSubmission = {
        submissionId: danceSubmissionId(
          domain,
          wireCapture.learner,
          wireCapture.captureId,
        ),
        captureHash,
        consentHash: danceConsentHash(domain, {
          accepted: true,
          acceptedAtMs: BigInt(consent.acceptedAtMs),
          captureHash,
          termsSha256: consent.termsHash as Hex,
          publicityPolicyHash: consent.publicityPolicyHash as Hex,
        }),
        mediaBindingHash,
        mediaIdCommitment: mediaIdCommit,
        mediaGeneration: BigInt(review.receipt.mediaRevision),
        recordingReplayKey: danceRecordingReplay(domain, recordingSha),
        recordingBindingHash: danceRecordingBinding(
          domain,
          recordingSha,
          mediaBindingHash,
        ),
        trustedSubmittedAtMs: BigInt(review.receipt.trustedSubmittedAtMs),
        reviewDeadlineMs: BigInt(review.receipt.reviewDeadlineMs),
        mediaExpiresAtMs: BigInt(review.receipt.reviewDeadlineMs),
      };
      const submissionHash = danceSubmissionHash(domain, wireSubmission);
      // Ensure block timestamp is >= ceil(trustedSubmittedAtMs / 1000) and < floor(reviewDeadlineMs / 1000)
      const desiredSeconds = BigInt(Math.ceil(committedAtMs / 1000));
      const minSeconds = BigInt(
        Math.ceil(review.receipt.trustedSubmittedAtMs / 1000),
      );
      const block = appendBlock(
        desiredSeconds >= minSeconds ? desiredSeconds : minSeconds,
      );
      const completedMs = block.timestamp * 1000n;
      const category = verdict === "pass" ? 1 : 2;
      const withinFrozenOfferWindow =
        category === 1 &&
        wireCapture.offer.present &&
        completedMs >= wireCapture.offer.opensAtMs &&
        completedMs < wireCapture.offer.cutoffAtMs;
      const reviewer = intent.preimage.reviewer;
      insist(
        reviewer.consentAccepted === true &&
          typeof reviewer.consentVersion === "string" &&
          /^[a-zA-Z0-9_:-]{1,128}$/.test(reviewer.consentVersion) &&
          same(reviewer.publicityPolicyHash, source.pin.reviewerConsentPolicyHash) &&
          (!intent.preimage.reviewerDisclosure ||
            (intent.preimage.reviewerDisclosure.version ===
              reviewer.consentVersion &&
              same(
                intent.preimage.reviewerDisclosure.publicityPolicyHash,
                source.pin.reviewerConsentPolicyHash,
              ))),
        "dance_reviewer_consent_invalid",
        409,
      );
      const reviewerWallet = reviewer.wallet.toLowerCase() as Address;
      const reviewerAccountCommitment = danceAccountCommitment(
        domain,
        reviewer.accountId,
        reviewerWallet,
      );
      const reviewerConsentHash = danceReviewerConsent(
        domain,
        reviewerAccountCommitment,
        reviewerWallet,
        source.pin.reviewerConsentPolicyHash,
        BigInt(intent.preimage.intentAcceptedAtMs),
      );
      const commandIdHash = hashJson({
        schema: "pirate.dance-v2-command-id/1",
        commandId: intent.commandId,
      });
      const commandHash = hashJson({
        schema: "pirate.dance-v2-command-hash/1",
        commandId: intent.commandId,
        submissionHash,
        verdict,
        reviewerConsentVersion: reviewer.consentVersion,
        reviewerConsentHash,
      });
      const wireVerdict = {
        commandHash,
        submissionHash,
        reviewerAccountCommitment,
        reviewerWallet,
        committedAtSeconds: block.timestamp,
        category,
        withinFrozenOfferWindow,
      };
      const txHash = hashJson({
        schema: "pirate.dance-local-sim-tx/1",
        blockNumber: block.number.toString(),
        reviewId: review.reviewId,
        commandId: intent.commandId,
      });
      const transactionIndex = block.transactions.length;
      block.transactions.push(txHash);
      const logIndex = transactionIndex;
      const topics = encodeEventTopics({
        abi: danceVerdictsAbi,
        eventName: "VerdictCommittedV2",
        args: {
          submissionId: wireSubmission.submissionId,
          commandId: commandIdHash,
          learner: wireCapture.learner,
        },
      }) as Hex[];
      const data = encodeAbiParameters(verdictDataParams, [
        wireCapture.accountCommitment,
        source.sourceHash,
        wireVerdict,
        wireCapture.publicationGrantId,
        localGrantId("reviewer", intent.commandId),
        BigInt(review.capture.expected.configurationRevision),
      ]);
      const log: SimLog = {
        address: domain.verifier,
        blockNumber: block.number,
        blockHash: block.hash,
        transactionHash: txHash,
        transactionIndex,
        logIndex,
        removed: false,
        data,
        topics,
      };
      const receipt: SimEvent["receipt"] = {
        status: "0x1",
        blockNumber: block.number,
        blockHash: block.hash,
        transactionHash: txHash,
        transactionIndex,
        logs: [log],
      };
      const registration: [Hex, Hex, Hex] = [
        encodeAbiParameters([danceShapes.capture], [wireCapture]),
        encodeAbiParameters([danceShapes.submission], [wireSubmission]),
        submissionHash,
      ];
      const evidenceHash = hashJson({
        schema: "pirate.dance-reward-event/2",
        chainId: domain.chainId.toString(),
        verifier: domain.verifier.toLowerCase(),
        communityId: domain.communityId.toLowerCase(),
        sourceHash: source.sourceHash.toLowerCase(),
        blockNumber: block.number.toString(),
        blockHash: block.hash.toLowerCase(),
        transactionHash: txHash.toLowerCase(),
        transactionIndex,
        logIndex,
        data: data.toLowerCase(),
        topics: topics.map((t) => t.toLowerCase()),
      });
      const evidence: DanceCanonicalEvidence = {
        version: DANCE_SOURCE,
        verification: "coordinator-validated/1",
        commandId: intent.commandId,
        submissionId: review.reviewId,
        intentIntegrityHash: intent.localIntegrityHash,
        commandHash,
        submissionHash,
        source: sourcePin,
        verdict,
        committedAtSeconds: block.timestamp.toString(),
        transactionHash: txHash,
        transactionIndex,
        logIndex,
        blockNumber: block.number.toString(),
        blockHash: block.hash,
        removed: false,
        finality: "safe",
        canonical: true,
        evidenceHash,
      };
      const item: SimEvent = {
        submissionId: wireSubmission.submissionId,
        commandId: intent.commandId,
        reviewId: review.reviewId,
        log,
        receipt,
        registration,
        evidence,
      };
      events.push(item);
      byReview.set(review.reviewId, item);
      bySubmissionId.set(wireSubmission.submissionId.toLowerCase(), registration);
      byTx.set(txHash.toLowerCase(), receipt);
      return evidence;
    },
    sealCutoff(cutoffAtMs: number) {
      const cutoffSeconds = BigInt(Math.floor((cutoffAtMs - 1) / 1000));
      const cutoffBlock =
        headTimestamp * 1000n < BigInt(cutoffAtMs)
          ? appendBlock(cutoffSeconds > headTimestamp ? cutoffSeconds : headTimestamp + 1n)
          : blocks.get(headNumber)!;
      insist(
        cutoffBlock.timestamp * 1000n < BigInt(cutoffAtMs),
        "dance_sim_cutoff_already_passed",
        409,
      );
      const afterSeconds = BigInt(Math.ceil(cutoffAtMs / 1000));
      appendBlock(afterSeconds > cutoffBlock.timestamp ? afterSeconds : cutoffBlock.timestamp + 1n);
      return {
        fromBlock: deploymentBlock,
        cutoff: {
          number: cutoffBlock.number,
          hash: cutoffBlock.hash,
          timestamp: cutoffBlock.timestamp,
        },
      };
    },
  };
}
