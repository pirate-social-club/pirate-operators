/** Real canonical-chain DanceVerdictsV2 verdict publisher ("canonical-chain/1").
 *
 * Publishes private-v2 Dance verdicts directly to a deployed DanceVerdictsV2
 * contract via Viem PublicClient + WalletClient (local anvil or MegaETH), waits
 * for canonical receipts, extracts the authentic VerdictCommittedV2 event log,
 * and returns DanceCanonicalEvidence verified by rewardDanceV2Reader. */
import {
  decodeEventLog,
  zeroHash,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  bytes32,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import {
  DANCE_SOURCE,
  type DanceCanonicalEvidence,
  type DanceSourcePin,
} from "../packages/dance/contracts.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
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
  danceSubmissionHash,
  danceSubmissionId,
  type DanceConsent as WireDanceConsent,
  type DanceSubmission as WireDanceSubmission,
} from "../packages/dance-chain/v2/wire.ts";
import type { DancePublicationSourceV2 } from "./dance-publication-source.ts";
import {
  wireCaptureFromPrivateV2,
  type DancePrivateVerdictPublisher,
} from "./dance-private-verdict-publisher.ts";

export interface CanonicalChainVerdictPublisherInputs {
  source: DancePublicationSourceV2;
  sourcePin: DanceSourcePin;
  client: PublicClient;
  walletClient: WalletClient;
  publisherAccount: Account;
  songPostIdForKey(songKey: string): Hex | null;
  grantIdFor(kind: "learner" | "reviewer", wallet: Address): Promise<Hex> | Hex;
}

const same = (a: string | null | undefined, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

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
    grantIdFor,
  } = input;
  const domain = source.domain;
  const verifier = domain.verifier;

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

  return {
    mode: "canonical-chain/1",
    source: sourcePin,
    publicationSource: source,
    client,
    async publish({ review, intent, verdict }) {
      const postId = songPostIdForKey(review.capture.songKey);
      insist(postId, "dance_song_post_not_found", 503);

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

      const learnerIdentity = await ensureIdentityBound(
        baseCapture.accountCommitment,
        baseCapture.learner,
        ownerEpoch,
        configRevision,
      );
      const learnerGrantId = await grantIdFor("learner", baseCapture.learner);

      const reviewer = intent.preimage.reviewer;
      insist(
        reviewer.consentAccepted === true &&
          typeof reviewer.consentVersion === "string" &&
          /^[a-zA-Z0-9_:-]{1,128}$/.test(reviewer.consentVersion),
        "dance_reviewer_consent_invalid",
        409,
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
      const reviewerGrantId = await grantIdFor("reviewer", reviewerWallet);

      const wireCapture = {
        ...baseCapture,
        identityEpoch: learnerIdentity.identityEpoch,
        groupId: learnerIdentity.groupId,
        groupEpoch: learnerIdentity.groupEpoch,
        publicationGrantId: learnerGrantId,
        rulesSha256,
        termsSha256,
        rubricSha256,
        mediaPolicySha256,
      };
      const captureHash = danceCaptureHash(domain, wireCapture);
      const consent = review.capture.consent!;
      const wireConsent: WireDanceConsent = {
        accepted: true,
        acceptedAtMs: BigInt(consent.acceptedAtMs),
        captureHash,
        termsSha256,
        publicityPolicyHash,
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
      const trustedSubmittedAtMs = BigInt(review.receipt.trustedSubmittedAtMs);
      const canonicalReviewDeadlineMs = trustedSubmittedAtMs + 604_800_000n;
      const mediaExpiresAtMs =
        BigInt(review.receipt.reviewDeadlineMs) >= canonicalReviewDeadlineMs
          ? BigInt(review.receipt.reviewDeadlineMs)
          : canonicalReviewDeadlineMs;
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
        reviewDeadlineMs: canonicalReviewDeadlineMs,
        mediaExpiresAtMs,
      };
      const submissionHash = danceSubmissionHash(domain, wireSubmission);

      // Register submission on chain if not already registered.
      const existingMedia = await client.readContract({
        address: verifier,
        abi: danceVerdictsAbi,
        functionName: "media",
        args: [wireSubmission.submissionId],
      });
      if (existingMedia[0] === 0n) {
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

      // Resolve reviewer role epoch on chain (owner wallet uses ownerEpoch;
      // granted reviewer uses reviewerRoles(reviewerWallet).epoch).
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

      const category = verdict === "pass" ? 1 : 2;
      const latestBlock = await client.getBlock({ blockTag: "latest" });
      const chainNowMs = latestBlock.timestamp * 1000n;
      const rawIntentMs = BigInt(intent.preimage.intentAcceptedAtMs);
      const intentAcceptedAtMs =
        rawIntentMs < wireSubmission.trustedSubmittedAtMs
          ? wireSubmission.trustedSubmittedAtMs
          : rawIntentMs > chainNowMs
            ? chainNowMs
            : rawIntentMs;

      const reviewerConsentHash = danceReviewerConsent(
        domain,
        reviewerAccountCommitment,
        reviewerWallet,
        publicityPolicyHash,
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

      // Check for an already-committed verdict (idempotent retry or conflict).
      const priorVerdict = await client.readContract({
        address: verifier,
        abi: danceVerdictsAbi,
        functionName: "verdicts",
        args: [wireSubmission.submissionId],
      });
      let receiptLogs: readonly {
        address: Address;
        blockNumber: bigint;
        blockHash: Hex;
        transactionHash: Hex;
        transactionIndex: number;
        logIndex: number;
        removed: boolean;
        data: Hex;
        topics: readonly Hex[];
      }[];
      if (priorVerdict[5] !== 0) {
        insist(
          same(priorVerdict[0], commitCmd.hash),
          "dance_verdict_conflict",
          409,
        );
        const existingLogs = await client.getLogs({
          address: verifier,
          fromBlock: source.pin.deploymentBlock,
          toBlock: "latest",
        });
        receiptLogs = existingLogs.map((l) => ({
          address: l.address,
          blockNumber: l.blockNumber!,
          blockHash: l.blockHash!,
          transactionHash: l.transactionHash!,
          transactionIndex: l.transactionIndex!,
          logIndex: l.logIndex!,
          removed: Boolean(l.removed),
          data: l.data,
          topics: l.topics,
        }));
      } else {
        const receipt = await sendCommand(commitCmd.data);
        receiptLogs = receipt.logs.map((l) => ({
          address: l.address,
          blockNumber: l.blockNumber,
          blockHash: l.blockHash,
          transactionHash: l.transactionHash,
          transactionIndex: l.transactionIndex,
          logIndex: l.logIndex,
          removed: Boolean(l.removed),
          data: l.data,
          topics: l.topics,
        }));
      }

      let matchedLog: (typeof receiptLogs)[number] | undefined;
      let committedAtSeconds: bigint | undefined;
      for (const entry of receiptLogs) {
        if (!same(entry.address, verifier)) continue;
        try {
          const decoded = decodeEventLog({
            abi: danceVerdictsAbi,
            data: entry.data,
            topics: entry.topics as [Hex, ...Hex[]],
          });
          if (
            decoded.eventName === "VerdictCommittedV2" &&
            same(decoded.args.submissionId, wireSubmission.submissionId)
          ) {
            matchedLog = entry;
            committedAtSeconds = decoded.args.verdict.committedAtSeconds;
            break;
          }
        } catch {
          // Ignore non-VerdictCommittedV2 logs (e.g. CommandCommitted).
        }
      }
      insist(
        matchedLog && !matchedLog.removed && committedAtSeconds !== undefined,
        "dance_canonical_verdict_log_missing",
        503,
      );

      const evidenceHash = hashJson({
        schema: "pirate.dance-reward-event/2",
        chainId: domain.chainId.toString(),
        verifier: verifier.toLowerCase(),
        communityId: domain.communityId.toLowerCase(),
        sourceHash: source.sourceHash.toLowerCase(),
        blockNumber: matchedLog.blockNumber.toString(),
        blockHash: matchedLog.blockHash.toLowerCase(),
        transactionHash: matchedLog.transactionHash.toLowerCase(),
        transactionIndex: matchedLog.transactionIndex,
        logIndex: matchedLog.logIndex,
        data: matchedLog.data.toLowerCase(),
        topics: matchedLog.topics.map((t) => t.toLowerCase()),
      });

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
        committedAtSeconds: committedAtSeconds.toString(),
        transactionHash: matchedLog.transactionHash,
        transactionIndex: matchedLog.transactionIndex,
        logIndex: matchedLog.logIndex,
        blockNumber: matchedLog.blockNumber.toString(),
        blockHash: matchedLog.blockHash,
        removed: false,
        finality: "safe",
        canonical: true,
        evidenceHash,
      };
      return evidence;
    },
  };
}
