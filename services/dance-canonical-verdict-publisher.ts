/** Real canonical-chain DanceVerdictsV2 verdict publisher ("canonical-chain/1").
 *
 * Publishes private-v2 Dance verdicts directly to a deployed DanceVerdictsV2
 * contract via Viem PublicClient + WalletClient (local anvil or MegaETH),
 * verifies the committed VerdictCommittedV2 event against a canonical block at
 * or below the safe head using verifyCanonicalDanceVerdictV2Log, refuses policy
 * hash mismatches, preserves the exact seal-anchored review deadline and
 * recorded reviewer decision timestamp across retries, and returns
 * DanceCanonicalEvidence verified by the canonical V2 reader. */
import {
  createWalletClient,
  decodeEventLog,
  http,
  keccak256,
  stringToHex,
  zeroHash,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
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
  type DanceSourcePin,
} from "../packages/dance/contracts.ts";
import {
  parseDanceCaptureV2,
  type PrivateCaptureV2,
} from "../packages/dance/capture-v2.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { PublicReadPorts } from "./community-public.ts";
import { historicalDanceSong } from "./dance-reward-source.ts";
import type { CategoricalRewardReader } from "./reward-sources.ts";
import type { DanceLog } from "../packages/dance-chain/reader.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import { learningResultsV5Abi } from "../packages/protocol/generated/learning-results-v5.ts";
import {
  danceAccountCommitment,
  danceCaptureHash,
  danceCommand,
  danceConsentHash,
  danceMediaBinding,
  danceMediaId,
  danceRecordingBinding,
  danceRecordingReplay,
  danceReviewerConsent,
  danceSingletonId,
  danceSourceHash,
  danceSubmissionHash,
  danceSubmissionId,
  type DanceConsent as WireDanceConsent,
  type DanceSubmission as WireDanceSubmission,
} from "../packages/dance-chain/v2/wire.ts";
import type { DancePublicationSourceV2 } from "./dance-publication-source.ts";
import {
  wireCaptureFromPrivateV2,
  wireDanceReferenceId,
  type DancePrivateVerdictPublisher,
  type DanceReferenceRegistrationInput,
  type DanceReferenceRegistrationReceipt,
} from "./dance-verdict-publisher-wire.ts";
import {
  rewardDanceV2Reader,
  verifyCanonicalDanceVerdictV2Log,
  type RewardDanceV2Proofs,
} from "./reward-dance-v2-reader.ts";

const REVIEW_WINDOW_MS = 604_800_000;
const LEARNER_PURPOSE_HASH = keccak256(stringToHex("dance-verdict"));
const REVIEWER_PURPOSE_HASH = keccak256(
  stringToHex("dance-review-attribution"),
);

const PUBLICATION_GRANTED_EVENT = learningResultsV5Abi.find(
  (entry) => entry.type === "event" && entry.name === "PublicationGranted",
)!;

export interface CanonicalChainVerdictPublisherInputs {
  source: DancePublicationSourceV2;
  sourcePin: DanceSourcePin;
  client: PublicClient;
  walletClient: WalletClient;
  publisherAccount: Account;
  songPostIdForKey(songKey: string): Promise<Hex | null> | Hex | null;
  /** Optional grant resolver; defaults to live LearningResultsV5 on-chain lookup. */
  grantIdFor?(
    kind: "learner" | "reviewer",
    wallet: Address,
    atSeconds: bigint,
  ): Promise<Hex> | Hex;
}

const same = (a: string | null | undefined, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

const address = (v: unknown): Address => {
  insist(
    typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v),
    "dance_canonical_source_invalid",
    503,
  );
  return v.toLowerCase() as Address;
};

const bigintString = (v: unknown): bigint => {
  insist(
    (typeof v === "string" && /^[0-9]+$/.test(v)) ||
      (typeof v === "number" && Number.isSafeInteger(v) && v >= 0),
    "dance_canonical_source_invalid",
    503,
  );
  return BigInt(v);
};

/** Parses serializable Worker env JSON into verified DancePublicationSourceV2
 * and DanceSourcePin for packaged Linux/Worker construction. */
export function parseCanonicalDanceSourceV2(rawJson: string): {
  source: DancePublicationSourceV2;
  sourcePin: DanceSourcePin;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    insist(false, "dance_canonical_source_invalid", 503);
  }
  const root = object(parsed);
  insist(
    root.schema === "pirate.dance-canonical-source/2",
    "dance_canonical_source_invalid",
    503,
  );
  const d = object(root.domain);
  const p = object(root.pin);
  const domain = {
    chainId: bigintString(d.chainId),
    verifier: address(d.verifier),
    communityId: bytes32(d.communityId),
  };
  const pin = {
    directory: address(p.directory),
    directoryRuntimeHash: bytes32(p.directoryRuntimeHash),
    consentRegistry: address(p.consentRegistry),
    consentRegistryRuntimeHash: bytes32(p.consentRegistryRuntimeHash),
    posts: address(p.posts),
    postsRuntimeHash: bytes32(p.postsRuntimeHash),
    executionRule: bytes32(p.executionRule),
    learnerConsentPolicyHash: bytes32(p.learnerConsentPolicyHash),
    reviewerConsentPolicyHash: bytes32(p.reviewerConsentPolicyHash),
    publicityPolicyHash: bytes32(p.publicityPolicyHash),
    rulesSha256: bytes32(p.rulesSha256),
    termsSha256: bytes32(p.termsSha256),
    rubricSha256: bytes32(p.rubricSha256),
    mediaPolicySha256: bytes32(p.mediaPolicySha256),
    deploymentBlock: bigintString(p.deploymentBlock),
    runtimeCodeHash: bytes32(p.runtimeCodeHash),
  };
  const sourceHash = danceSourceHash(domain, pin);
  insist(
    root.sourceHash === undefined || same(String(root.sourceHash), sourceHash),
    "dance_canonical_source_invalid",
    503,
  );
  const source: DancePublicationSourceV2 = {
    version: 2,
    domain,
    pin,
    sourceHash,
    capturePolicy: address(root.capturePolicy),
    capturePolicyRuntimeHash: bytes32(root.capturePolicyRuntimeHash),
  };
  const sourcePin: DanceSourcePin = {
    chainId: Number(domain.chainId),
    address: domain.verifier,
    runtimeCodeHash: pin.runtimeCodeHash,
    fromBlock: pin.deploymentBlock.toString(),
    communityId: domain.communityId,
    publisher: pin.directory,
    policyHash: pin.publicityPolicyHash,
    sourceHash,
  };
  return { source, sourcePin };
}

/** Creates a canonical-chain verdict publisher from Worker bindings (D1,
 * PublicClient, RPC URL, publisher private key, and serialized source JSON). */
export function createCanonicalChainVerdictPublisherFromEnv(input: {
  sourceJson: string;
  publisherPrivateKey: Hex;
  rpcUrl: string;
  client: PublicClient;
  db: D1Database;
  communityId: string;
}) {
  const { source, sourcePin } = parseCanonicalDanceSourceV2(input.sourceJson);
  insist(
    same(source.domain.communityId, input.communityId),
    "dance_canonical_source_invalid",
    503,
  );
  const publisherAccount = privateKeyToAccount(input.publisherPrivateKey);
  const walletClient = createWalletClient({
    account: publisherAccount,
    transport: http(input.rpcUrl, { retryCount: 0 }),
  });
  return createCanonicalChainVerdictPublisher({
    source,
    sourcePin,
    client: input.client,
    walletClient,
    publisherAccount,
    songPostIdForKey: async (songKey) => {
      const row = await input.db
        .prepare(
          "SELECT post_id FROM dance_host_song_keys WHERE community_id=? AND song_key=?",
        )
        .bind(input.communityId, bytes32(songKey))
        .first<{ post_id: Hex }>();
      return row?.post_id ?? null;
    },
  });
}

/** Production-safe D1 retained-capture proof adapter for canonical-chain
 * DanceVerdictsV2 verdicts read by services/reward-dance-v2-reader.ts. Reads
 * ONLY retained dance_captures, dance_consents, and dance_reviews rows (never
 * current credentials, queue state, or video visibility choices). */
export function retainedCanonicalPrivateV2Capture(input: {
  db: D1Database;
  source: DancePublicationSourceV2;
  songPostIdForKey(songKey: string): Promise<Hex | null> | Hex | null;
}): RewardDanceV2Proofs["retainedCapture"] {
  const { db, source, songPostIdForKey } = input;
  return async ({
    sourceHash,
    captureId,
    captureHash,
    identityEpoch,
    groupId,
    groupEpoch,
    publicationGrantId,
  }) => {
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
    const postId = await songPostIdForKey(parsed.songKey);
    if (!postId) return null;
    const baseCapture = wireCaptureFromPrivateV2({
      source,
      capture: parsed as PrivateCaptureV2,
      songPostId: postId,
      ...(publicationGrantId !== undefined ? { publicationGrantId } : {}),
    });
    const wireCapture = {
      ...baseCapture,
      ...(identityEpoch !== undefined ? { identityEpoch } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(groupEpoch !== undefined ? { groupEpoch } : {}),
      ...(publicationGrantId !== undefined ? { publicationGrantId } : {}),
    };
    if (!same(danceCaptureHash(source.domain, wireCapture), captureHash))
      return null;
    return {
      accountId: row.account_id,
      capture: wireCapture,
    };
  };
}

/** Creates a production-safe canonical DanceVerdictsV2 categorical reward
 * reader bound to the packaged DANCE_PRIVATE_V2_SOURCE_JSON binding, retained
 * D1 captures, and historical song authentication. */
export function createCanonicalDanceV2RewardReaderFromEnv(input: {
  sourceJson: string;
  db: D1Database;
  config: CommunityConfig;
  reads: PublicReadPorts;
}): {
  source: DancePublicationSourceV2;
  reader: CategoricalRewardReader;
} {
  const { source } = parseCanonicalDanceSourceV2(input.sourceJson);
  insist(
    source.domain.chainId === 6343n &&
      same(source.domain.communityId, input.config.communityId) &&
      same(source.pin.directory, input.config.directory) &&
      same(source.pin.posts, input.reads.profile.address) &&
      same(source.pin.postsRuntimeHash, input.reads.profile.runtimeCodeHash),
    "dance_reward_source_unavailable",
    503,
  );
  const reader = rewardDanceV2Reader({
    source,
    client: input.reads.client,
    proofs: {
      retainedCapture: retainedCanonicalPrivateV2Capture({
        db: input.db,
        source,
        songPostIdForKey: async (songKey) => {
          const row = await input.db
            .prepare(
              "SELECT post_id FROM dance_host_song_keys WHERE community_id=? AND song_key=?",
            )
            .bind(input.config.communityId, bytes32(songKey))
            .first<{ post_id: Hex }>();
          return row?.post_id ?? null;
        },
      }),
      authenticateSong: historicalDanceSong({
        client: input.reads.client,
        posts: input.reads.profile,
        transport: input.reads.transport,
        history:
          input.reads.configurationHistory ?? (async () => [input.config]),
      }),
    },
  });
  return { source, reader };
}

async function resolvePublicationGrantFromChain(input: {
  client: PublicClient;
  source: DancePublicationSourceV2;
  kind: "learner" | "reviewer";
  wallet: Address;
  atSeconds: bigint;
}): Promise<Hex> {
  const { client, source, kind, wallet, atSeconds } = input;
  const purposeHash =
    kind === "learner" ? LEARNER_PURPOSE_HASH : REVIEWER_PURPOSE_HASH;
  const expectedPolicy =
    kind === "learner"
      ? source.pin.learnerConsentPolicyHash
      : source.pin.reviewerConsentPolicyHash;
  const logs = await client.getLogs({
    address: source.pin.consentRegistry,
    event: PUBLICATION_GRANTED_EVENT,
    args: { learner: wallet, purposeHash },
    fromBlock: 0n,
    toBlock: "latest",
  });
  for (let i = logs.length - 1; i >= 0; i--) {
    const id = logs[i]?.args.grantId;
    if (!id) continue;
    const [allowed] = await client.readContract({
      address: source.pin.consentRegistry,
      abi: learningResultsV5Abi,
      functionName: "checkGrant",
      args: [
        id,
        wallet,
        purposeHash,
        source.domain.verifier,
        expectedPolicy,
        atSeconds,
      ],
    });
    if (allowed) return id;
  }
  insist(false, "dance_publication_grant_missing", 403);
}

function toDanceLog(entry: {
  address: Address;
  blockNumber: bigint | null;
  blockHash: Hex | null;
  transactionHash: Hex | null;
  transactionIndex: number | null;
  logIndex: number | null;
  removed?: boolean;
  data: Hex;
  topics: readonly Hex[];
}): DanceLog {
  return {
    address: entry.address,
    blockNumber: entry.blockNumber,
    blockHash: entry.blockHash,
    transactionHash: entry.transactionHash,
    transactionIndex: entry.transactionIndex,
    logIndex: entry.logIndex,
    removed: Boolean(entry.removed),
    data: entry.data,
    topics: (entry.topics.length > 0
      ? [entry.topics[0]!, ...entry.topics.slice(1)]
      : []) as DanceLog["topics"],
  };
}

export function createCanonicalChainVerdictPublisher(
  input: CanonicalChainVerdictPublisherInputs,
): DancePrivateVerdictPublisher & {
  readonly client: PublicClient;
  readonly publicationSource: DancePublicationSourceV2;
} {
  const {
    source,
    sourcePin,
    client,
    walletClient,
    publisherAccount,
    songPostIdForKey,
  } = input;
  const domain = source.domain;
  const verifier = domain.verifier;
  const resolveGrant =
    input.grantIdFor ??
    ((kind: "learner" | "reviewer", wallet: Address, atSeconds: bigint) =>
      resolvePublicationGrantFromChain({
        client,
        source,
        kind,
        wallet,
        atSeconds,
      }));

  async function sendCommand(data: Hex) {
    const txHash = await walletClient.sendTransaction({
      account: publisherAccount,
      chain: walletClient.chain ?? null,
      to: verifier,
      data,
    });
    const receipt = await client.waitForTransactionReceipt({
      hash: txHash,
      pollingInterval: 50,
    });
    insist(receipt.status === "success", "dance_canonical_tx_reverted", 503);
    return receipt;
  }

  async function ensureIdentityBound(
    accountCommitment: Hex,
    wallet: Address,
    ownerEpoch: bigint,
    configRevision: bigint,
  ): Promise<{ identityEpoch: bigint; groupId: Hex; groupEpoch: bigint }> {
    const existing = await client.readContract({
      address: verifier,
      abi: danceVerdictsAbi,
      functionName: "identities",
      args: [accountCommitment],
    });
    const [boundWallet, boundEpoch, boundGroup, boundGroupEpoch, active] =
      existing;
    if (active && boundEpoch > 0n) {
      insist(
        same(boundWallet, wallet),
        "dance_canonical_identity_mismatch",
        409,
      );
      return {
        identityEpoch: boundEpoch,
        groupId: boundGroup,
        groupEpoch: boundGroupEpoch,
      };
    }
    const groupId = danceSingletonId(domain, accountCommitment);
    const commandId = hashJson({
      schema: "pirate.dance-v2-bind-identity/1",
      accountCommitment,
      wallet: wallet.toLowerCase(),
      expectedIdentityEpoch: boundEpoch.toString(),
    });
    const cmd = danceCommand(
      domain,
      "bindIdentity",
      publisherAccount.address,
      commandId,
      {
        expectedOwnerEpoch: ownerEpoch,
        expectedConfigurationRevision: configRevision,
        accountCommitment,
        wallet,
        expectedIdentityEpoch: boundEpoch,
        sourceGroupId: zeroHash,
        sourceBindingGroupEpoch: 0n,
        sourceCurrentGroupEpoch: 0n,
        destinationGroupId: groupId,
        destinationGroupEpoch: 0n,
        createSingleton: true,
        active: true,
      },
    );
    await sendCommand(cmd.data);
    const bound = await client.readContract({
      address: verifier,
      abi: danceVerdictsAbi,
      functionName: "identities",
      args: [accountCommitment],
    });
    insist(bound[4] && bound[1] > 0n, "dance_canonical_identity_unbound", 503);
    return {
      identityEpoch: bound[1],
      groupId: bound[2],
      groupEpoch: bound[3],
    };
  }

  async function ensureReferenceOnChain(params: {
    wireReferenceId: Hex;
    revision: bigint;
    epoch: bigint;
    segmentLayoutSha256: Hex;
    ownerEpoch: bigint;
    configRevision: bigint;
  }): Promise<DanceReferenceRegistrationReceipt> {
    const {
      wireReferenceId,
      revision,
      epoch,
      segmentLayoutSha256,
      ownerEpoch,
      configRevision,
    } = params;
    insist(
      revision > 0n &&
        epoch > 0n &&
        BigInt(wireReferenceId) !== 0n &&
        BigInt(segmentLayoutSha256) !== 0n,
      "dance_canonical_reference_invalid",
      409,
    );
    const readCurrent = () =>
      client.readContract({
        address: verifier,
        abi: danceVerdictsAbi,
        functionName: "references",
        args: [wireReferenceId],
      });
    const [curEpoch, curRevision, curLayout, curActive] = await readCurrent();
    if (
      curActive &&
      curEpoch === epoch &&
      curRevision === revision &&
      same(curLayout, segmentLayoutSha256)
    ) {
      return {
        wireReferenceId,
        epoch: curEpoch,
        revision: curRevision,
        segmentLayoutSha256: curLayout,
        active: curActive,
        transactionHash: null,
      };
    }
    insist(
      curEpoch + 1n === epoch && revision > curRevision,
      "dance_canonical_reference_mismatch",
      409,
    );
    const commandId = hashJson({
      schema: "pirate.dance-v2-set-reference/1",
      referenceId: wireReferenceId.toLowerCase(),
      expectedReferenceEpoch: curEpoch.toString(),
      revision: revision.toString(),
      segmentLayoutSha256: segmentLayoutSha256.toLowerCase(),
      active: true,
    });
    const cmd = danceCommand(
      domain,
      "setReference",
      publisherAccount.address,
      commandId,
      {
        expectedOwnerEpoch: ownerEpoch,
        expectedConfigurationRevision: configRevision,
        referenceId: wireReferenceId,
        expectedReferenceEpoch: curEpoch,
        revision,
        segmentLayoutSha256,
        active: true,
      },
    );
    let transactionHash: Hex | null = null;
    try {
      const receipt = await sendCommand(cmd.data);
      transactionHash = receipt.transactionHash;
    } catch (error) {
      const [afterEpoch, afterRevision, afterLayout, afterActive] =
        await readCurrent();
      if (
        afterActive &&
        afterEpoch === epoch &&
        afterRevision === revision &&
        same(afterLayout, segmentLayoutSha256)
      ) {
        return {
          wireReferenceId,
          epoch: afterEpoch,
          revision: afterRevision,
          segmentLayoutSha256: afterLayout,
          active: afterActive,
          transactionHash: null,
        };
      }
      throw error;
    }
    const [savedEpoch, savedRevision, savedLayout, savedActive] =
      await readCurrent();
    insist(
      savedActive &&
        savedEpoch === epoch &&
        savedRevision === revision &&
        same(savedLayout, segmentLayoutSha256),
      "dance_canonical_reference_unregistered",
      503,
    );
    return {
      wireReferenceId,
      epoch: savedEpoch,
      revision: savedRevision,
      segmentLayoutSha256: savedLayout,
      active: savedActive,
      transactionHash,
    };
  }

  return {
    mode: "canonical-chain/1",
    source: sourcePin,
    publicationSource: source,
    client,
    async ensureReference(
      refInput: DanceReferenceRegistrationInput,
    ): Promise<DanceReferenceRegistrationReceipt> {
      insist(
        Number.isSafeInteger(refInput.revision) &&
          refInput.revision >= 1 &&
          Number.isSafeInteger(refInput.epoch) &&
          refInput.epoch >= 1 &&
          Number.isSafeInteger(refInput.configurationRevision) &&
          refInput.configurationRevision >= 1,
        "dance_canonical_reference_invalid",
        409,
      );
      const wireReferenceId = wireDanceReferenceId(
        bytes32(refInput.referenceId),
      );
      const segmentLayoutSha256 = bytes32(refInput.segmentLayoutSha256);
      const [ownerCtx, onChainSourceHash] = await Promise.all([
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "ownerContext",
        }),
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "sourceHash",
        }),
      ]);
      insist(
        same(onChainSourceHash, source.sourceHash),
        "dance_canonical_source_hash_mismatch",
        503,
      );
      const [ownerEpoch, ownerConfigRevision] = ownerCtx;
      insist(ownerEpoch > 0n, "dance_canonical_owner_unconfigured", 503);
      insist(
        ownerConfigRevision === BigInt(refInput.configurationRevision),
        "dance_canonical_configuration_mismatch",
        409,
      );
      return ensureReferenceOnChain({
        wireReferenceId,
        revision: BigInt(refInput.revision),
        epoch: BigInt(refInput.epoch),
        segmentLayoutSha256,
        ownerEpoch,
        configRevision: BigInt(refInput.configurationRevision),
      });
    },
    async publish({ review, intent, verdict }) {
      const postId = await songPostIdForKey(review.capture.songKey);
      insist(postId, "dance_song_post_not_found", 503);

      // Verify the receipt's 7-day review deadline stays anchored to server upload seal.
      insist(
        typeof review.receipt.sealedAtMs === "number" &&
          Number.isSafeInteger(review.receipt.sealedAtMs) &&
          review.receipt.reviewDeadlineMs ===
            review.receipt.sealedAtMs + REVIEW_WINDOW_MS &&
          review.receipt.trustedSubmittedAtMs >= review.receipt.sealedAtMs &&
          review.receipt.trustedSubmittedAtMs < review.receipt.reviewDeadlineMs,
        "dance_review_window_invalid",
        409,
      );

      const [
        ownerCtx,
        publicityPolicyHash,
        rulesSha256,
        termsSha256,
        rubricSha256,
        mediaPolicySha256,
        onChainSourceHash,
      ] = await Promise.all([
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "ownerContext",
        }),
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "publicityPolicyHash",
        }),
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "rulesSha256",
        }),
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "termsSha256",
        }),
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "rubricSha256",
        }),
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "mediaPolicySha256",
        }),
        client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "sourceHash",
        }),
      ]);
      const [ownerEpoch, , , ownerWallet] = ownerCtx;
      insist(
        same(onChainSourceHash, source.sourceHash),
        "dance_canonical_source_hash_mismatch",
        503,
      );

      const configRevision = BigInt(
        review.capture.expected.configurationRevision,
      );
      const baseCapture = wireCaptureFromPrivateV2({
        source,
        capture: review.capture,
        songPostId: postId,
      });

      // Refuse any mismatch between accepted capture/consent policy hashes and
      // the pinned/on-chain policy — never overwrite captured hashes with chain reads.
      const consent = review.capture.consent;
      insist(consent && consent.accepted === true, "dance_consent_invalid", 409);
      insist(
        same(baseCapture.rulesSha256, source.pin.rulesSha256) &&
          same(baseCapture.rulesSha256, rulesSha256) &&
          same(baseCapture.termsSha256, source.pin.termsSha256) &&
          same(baseCapture.termsSha256, termsSha256) &&
          same(baseCapture.rubricSha256, source.pin.rubricSha256) &&
          same(baseCapture.rubricSha256, rubricSha256) &&
          same(baseCapture.mediaPolicySha256, source.pin.mediaPolicySha256) &&
          same(baseCapture.mediaPolicySha256, mediaPolicySha256) &&
          same(consent.termsHash, baseCapture.termsSha256) &&
          same(consent.publicityPolicyHash, source.pin.publicityPolicyHash) &&
          same(consent.publicityPolicyHash, publicityPolicyHash),
        "dance_policy_mismatch",
        409,
      );

      const reviewer = intent.preimage.reviewer;
      insist(
        reviewer.consentAccepted === true &&
          typeof reviewer.consentVersion === "string" &&
          /^[a-zA-Z0-9_:-]{1,128}$/.test(reviewer.consentVersion) &&
          same(reviewer.publicityPolicyHash, source.pin.publicityPolicyHash) &&
          same(reviewer.publicityPolicyHash, publicityPolicyHash) &&
          (!intent.preimage.reviewerDisclosure ||
            (intent.preimage.reviewerDisclosure.version ===
              reviewer.consentVersion &&
              same(
                intent.preimage.reviewerDisclosure.publicityPolicyHash,
                reviewer.publicityPolicyHash,
              ))),
        "dance_reviewer_consent_invalid",
        409,
      );

      const trustedSubmittedAtMs = BigInt(review.receipt.trustedSubmittedAtMs);
      const reviewDeadlineMs = BigInt(review.receipt.reviewDeadlineMs);
      const intentAcceptedAtMs = BigInt(intent.preimage.intentAcceptedAtMs);
      insist(
        intentAcceptedAtMs >= trustedSubmittedAtMs &&
          intentAcceptedAtMs < reviewDeadlineMs,
        "dance_intent_window_invalid",
        409,
      );

      // Check for an already-committed verdict before resolving grants so
      // lagging chain time always returns retryable 503 dance_chain_time_pending
      // rather than a false 403 from checkGrant(boundAt > block.timestamp).
      const submissionId = danceSubmissionId(
        domain,
        baseCapture.learner,
        baseCapture.captureId,
      );
      const priorVerdict = await client.readContract({
        address: verifier,
        abi: danceVerdictsAbi,
        functionName: "verdicts",
        args: [submissionId],
      });
      if (priorVerdict[5] === 0) {
        const latestBlock = await client.getBlock({ blockTag: "latest" });
        const chainNowMs = latestBlock.timestamp * 1000n;
        insist(
          chainNowMs >= baseCapture.reservedAtMs &&
            chainNowMs >= trustedSubmittedAtMs &&
            chainNowMs >= intentAcceptedAtMs,
          "dance_chain_time_pending",
          503,
        );
      }

      const learnerIdentity = await ensureIdentityBound(
        baseCapture.accountCommitment,
        baseCapture.learner,
        ownerEpoch,
        configRevision,
      );
      const learnerGrantId = await resolveGrant(
        "learner",
        baseCapture.learner,
        baseCapture.reservedAtMs / 1000n,
      );

      const reviewerWallet = reviewer.wallet.toLowerCase() as Address;
      const reviewerAccountCommitment = danceAccountCommitment(
        domain,
        reviewer.accountId,
        reviewerWallet,
      );
      const reviewerIdentity = await ensureIdentityBound(
        reviewerAccountCommitment,
        reviewerWallet,
        ownerEpoch,
        configRevision,
      );
      const reviewerGrantId = await resolveGrant(
        "reviewer",
        reviewerWallet,
        intentAcceptedAtMs / 1000n,
      );

      // Preserve the dancer's accepted policy hashes from baseCapture/consent.
      const wireCapture = {
        ...baseCapture,
        identityEpoch: learnerIdentity.identityEpoch,
        groupId: learnerIdentity.groupId,
        groupEpoch: learnerIdentity.groupEpoch,
        publicationGrantId: learnerGrantId,
      };
      const captureHash = danceCaptureHash(domain, wireCapture);
      const wireConsent: WireDanceConsent = {
        accepted: true,
        acceptedAtMs: BigInt(consent.acceptedAtMs),
        captureHash,
        termsSha256: consent.termsHash as Hex,
        publicityPolicyHash: consent.publicityPolicyHash as Hex,
      };
      const mediaIdCommit = danceMediaId(domain, review.receipt.mediaId);
      const recordingSha = bytes32(review.media.recordingSha256);
      const mediaBindingHash = danceMediaBinding(
        domain,
        captureHash,
        mediaIdCommit,
        BigInt(review.receipt.mediaRevision),
        recordingSha,
      );
      const wireSubmission: WireDanceSubmission = {
        submissionId: danceSubmissionId(
          domain,
          wireCapture.learner,
          wireCapture.captureId,
        ),
        captureHash,
        consentHash: danceConsentHash(domain, wireConsent),
        mediaBindingHash,
        mediaIdCommitment: mediaIdCommit,
        mediaGeneration: BigInt(review.receipt.mediaRevision),
        recordingReplayKey: danceRecordingReplay(domain, recordingSha),
        recordingBindingHash: danceRecordingBinding(
          domain,
          recordingSha,
          mediaBindingHash,
        ),
        trustedSubmittedAtMs,
        reviewDeadlineMs,
        mediaExpiresAtMs: reviewDeadlineMs,
      };
      const submissionHash = danceSubmissionHash(domain, wireSubmission);

      // Build the immutable verdict command from the recorded decision timestamp
      // (never clamping intentAcceptedAtMs to chain time).
      const category = verdict === "pass" ? 1 : 2;
      let reviewerRoleEpoch = ownerEpoch;
      if (!same(ownerWallet, reviewerWallet)) {
        const [roleEpoch, roleOwnerEpoch, , roleActive] =
          await client.readContract({
            address: verifier,
            abi: danceVerdictsAbi,
            functionName: "reviewerRoles",
            args: [reviewerWallet],
          });
        insist(
          roleActive && roleOwnerEpoch === ownerEpoch && roleEpoch > 0n,
          "dance_canonical_reviewer_unauthorized",
          403,
        );
        reviewerRoleEpoch = roleEpoch;
      }

      const reviewerConsentHash = danceReviewerConsent(
        domain,
        reviewerAccountCommitment,
        reviewerWallet,
        reviewer.publicityPolicyHash as Hex,
        intentAcceptedAtMs,
      );
      const commitCommandId = hashJson({
        schema: "pirate.dance-v2-command-id/1",
        commandId: intent.commandId,
      });
      const commitCmd = danceCommand(
        domain,
        "commitVerdict",
        publisherAccount.address,
        commitCommandId,
        {
          decision: {
            submissionId: wireSubmission.submissionId,
            verdict: category,
            reviewerAccountCommitment,
            reviewerWallet,
            reviewerPublicationGrantId: reviewerGrantId,
            reviewerIdentityEpoch: reviewerIdentity.identityEpoch,
            reviewerGroupId: reviewerIdentity.groupId,
            reviewerGroupEpoch: reviewerIdentity.groupEpoch,
            expectedOwnerEpoch: ownerEpoch,
            expectedReviewerRoleEpoch: reviewerRoleEpoch,
            expectedMediaEpoch: 1n,
            intentAcceptedAtMs,
            expectedConfigurationRevision: configRevision,
            expectedRulesEpoch: 0n,
            reviewerConsentHash,
          },
        },
      );

      let candidateLogs: DanceLog[];
      if (priorVerdict[5] !== 0) {
        insist(
          same(priorVerdict[0], commitCmd.hash) &&
            same(priorVerdict[1], submissionHash) &&
            same(priorVerdict[2], reviewerAccountCommitment) &&
            same(priorVerdict[3], reviewerWallet) &&
            priorVerdict[5] === category,
          "dance_verdict_conflict",
          409,
        );
        const existingLogs = await client.getLogs({
          address: verifier,
          fromBlock: source.pin.deploymentBlock,
          toBlock: "latest",
        });
        candidateLogs = existingLogs.map(toDanceLog);
      } else {
        const existingMedia = await client.readContract({
          address: verifier,
          abi: danceVerdictsAbi,
          functionName: "media",
          args: [wireSubmission.submissionId],
        });
        if (existingMedia[0] === 0n) {
          if (wireCapture.referenceSelection.present) {
            await ensureReferenceOnChain({
              wireReferenceId: wireCapture.referenceSelection.id,
              revision: wireCapture.referenceSelection.revision,
              epoch: wireCapture.referenceSelection.epoch,
              segmentLayoutSha256:
                wireCapture.referenceSelection.segmentLayoutSha256,
              ownerEpoch,
              configRevision,
            });
          }
          const registerCommandId = hashJson({
            schema: "pirate.dance-v2-register-submission/1",
            reviewId: review.reviewId,
            submissionId: wireSubmission.submissionId,
          });
          const regCmd = danceCommand(
            domain,
            "registerSubmission",
            publisherAccount.address,
            registerCommandId,
            {
              expectedOwnerEpoch: ownerEpoch,
              expectedConfigurationRevision: configRevision,
              expectedRulesEpoch: 0n,
              expectedMediaEpoch: 0n,
              capture: wireCapture,
              consent: wireConsent,
              submission: wireSubmission,
              recordingSha256: recordingSha,
            },
          );
          await sendCommand(regCmd.data);
        }

        const receipt = await sendCommand(commitCmd.data);
        candidateLogs = receipt.logs.map(toDanceLog);
      }

      // Locate the exact VerdictCommittedV2 log matching submissionId AND commandId.
      let matchedLog: DanceLog | undefined;
      for (const entry of candidateLogs) {
        if (!same(entry.address, verifier)) continue;
        try {
          const decoded = decodeEventLog({
            abi: danceVerdictsAbi,
            data: entry.data,
            topics: entry.topics as [Hex, ...Hex[]],
          });
          if (
            decoded.eventName === "VerdictCommittedV2" &&
            same(decoded.args.submissionId, wireSubmission.submissionId) &&
            same(decoded.args.commandId, commitCommandId)
          ) {
            matchedLog = entry;
            break;
          }
        } catch {
          // Ignore non-VerdictCommittedV2 logs (e.g. CommandCommitted).
        }
      }
      insist(matchedLog, "dance_canonical_verdict_log_missing", 503);

      // Verify the exact VerdictCommittedV2 event against a canonical block at
      // or below the safe head using the shared canonical V2 verifier (throws
      // retryable 503 dance_verdict_finality_pending while blockNumber > safe).
      const verified = await verifyCanonicalDanceVerdictV2Log({
        source,
        client,
        log: matchedLog,
      });
      const eventArgs = verified.args;
      insist(
        same(eventArgs.submissionId, wireSubmission.submissionId) &&
          same(eventArgs.commandId, commitCommandId) &&
          same(eventArgs.learner, wireCapture.learner) &&
          same(
            eventArgs.learnerAccountCommitment,
            wireCapture.accountCommitment,
          ) &&
          same(eventArgs.sourceHash, source.sourceHash) &&
          same(eventArgs.verdict.commandHash, commitCmd.hash) &&
          same(eventArgs.verdict.submissionHash, submissionHash) &&
          same(
            eventArgs.verdict.reviewerAccountCommitment,
            reviewerAccountCommitment,
          ) &&
          same(eventArgs.verdict.reviewerWallet, reviewerWallet) &&
          eventArgs.verdict.category === category &&
          same(eventArgs.learnerPublicationGrantId, learnerGrantId) &&
          same(eventArgs.reviewerPublicationGrantId, reviewerGrantId) &&
          eventArgs.configurationRevision === configRevision &&
          verified.submission.reviewDeadlineMs === reviewDeadlineMs &&
          verified.submission.trustedSubmittedAtMs === trustedSubmittedAtMs,
        "dance_canonical_verdict_mismatch",
        409,
      );

      const evidence: DanceCanonicalEvidence = {
        version: DANCE_SOURCE,
        verification: "coordinator-validated/1",
        commandId: intent.commandId,
        submissionId: review.reviewId,
        intentIntegrityHash: intent.localIntegrityHash,
        commandHash: commitCmd.hash,
        submissionHash,
        source: sourcePin,
        verdict,
        committedAtSeconds: eventArgs.verdict.committedAtSeconds.toString(),
        transactionHash: matchedLog.transactionHash!,
        transactionIndex: matchedLog.transactionIndex!,
        logIndex: matchedLog.logIndex!,
        blockNumber: matchedLog.blockNumber!.toString(),
        blockHash: matchedLog.blockHash!,
        removed: false,
        finality: "safe",
        canonical: true,
        evidenceHash: verified.evidenceHash,
      };
      return evidence;
    },
  };
}
