import { parseTransaction } from "viem";
import {
  amount,
  bytes32,
  canonical,
  CommunityError,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import {
  CanonicalTransactionError,
  canonicalReceiptTransaction,
} from "../packages/community/canonical-transaction.ts";
import { verifiedPostsHead } from "../packages/community/post-chain.ts";
import { nonceSafe } from "../packages/community/publisher-nonce.ts";
import {
  reconcilePosting,
  settleVideoFee,
  signedVideoPosting,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import { createId } from "./community-video-create.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";

/** A failed create has no publication event. Prove inclusion of the signed
 * create itself before charging its original reservation and closing erasure. */
export async function reconcileWithdrawnVideoCreate(
  record: MediaRecord,
  operation: ExternalOperation,
  ports: PostingPorts,
) {
  const { config, ownerGrant } = ports;
  try {
    const prior = await reconcilePosting(operation, ports);
    insist(prior.kind === "confirmed", "video_transaction_pending", 503);
    return { transactionHash: bytes32(prior.providerId) };
  } catch (error) {
    if (
      !(
        error instanceof CommunityError && error.code === "publication_reverted"
      )
    )
      throw error;
  }
  const journal = record.videoPost!;
  const request = {
    publication: {
      communityId: record.communityId,
      postId: journal.postId,
      authorId: journal.authorId,
      configurationRevision: journal.configurationRevision,
      manifestURI: journal.manifest.uri,
      manifestSha256: journal.manifest.sha256,
    },
  };
  insist(
    ports.videoRevision === 1 &&
      !journal.hide &&
      operation.job_id === record.id &&
      operation.operation_id ===
        createId(journal) &&
      operation.request_json === canonical(request) &&
      operation.request_hash === hashJson(request) &&
      journal.configurationRevision === config.configurationRevision &&
      ownerGrant?.communityId === config.communityId &&
      ownerGrant.destination.publisher === config.publisher &&
      ownerGrant.destination.postsContract === config.postsContract &&
      ownerGrant.destination.chainId === config.chainId &&
      ports.publisher.address.toLowerCase() === config.publisher &&
      canonical(await ports.currentConfiguration()) === canonical(config),
    "video_create_authority_mismatch",
    503,
  );
  return { revertedHash: await settleRevertedPosting(operation, ports) };
}

/** The caller verifies the hide attempt and authority before settlement.
 * A reverted hide consumes its nonce and fee but does not remove the post. */
export async function settleRevertedVideoHide(
  record: MediaRecord,
  operation: ExternalOperation,
  ports: PostingPorts,
): Promise<void> {
  insist(
    ports.videoRevision === 2 &&
      record.videoPost?.transactionHash &&
      record.communityId === ports.config.communityId &&
      operation.job_id === record.id,
    "video_hide_authority_mismatch",
    503,
  );
  await settleRevertedPosting(operation, ports);
}

async function settleRevertedPosting(
  operation: ExternalOperation,
  ports: PostingPorts,
) {
  const { client, config, profile } = ports;
  const signed = await signedVideoPosting(operation, ports);
  const original = parseTransaction(signed.raw);
  const hash = bytes32(signed.hash);
  // Archived before that, it could still succeed in another block unseen.
  insist(await nonceSafe(client, config.publisher, signed.nonce), "video_transaction_pending", 503);
  const receipt = await client.getTransactionReceipt({ hash });
  const head = await verifiedPostsHead(client, profile, config);
  const {
    blockNumber,
    blockHash,
    transactionIndex,
    gasUsed,
    effectiveGasPrice,
  } = receipt;
  insist(
    receipt.transactionHash === hash &&
      receipt.status === "reverted" &&
      receipt.type === "legacy" &&
      receipt.from.toLowerCase() === config.publisher &&
      receipt.to?.toLowerCase() === profile.address &&
      Array.isArray(receipt.logs) &&
      receipt.logs.length === 0 &&
      typeof blockNumber === "bigint" &&
      blockNumber >= profile.deploymentBlock &&
      blockNumber <= head &&
      Number.isSafeInteger(transactionIndex) &&
      transactionIndex >= 0 &&
      typeof gasUsed === "bigint" &&
      gasUsed > 0n &&
      gasUsed <= original.gas! &&
      typeof effectiveGasPrice === "bigint" &&
      effectiveGasPrice > 0n &&
      effectiveGasPrice === original.gasPrice &&
      gasUsed * effectiveGasPrice <= amount(signed.maximumFee),
    "video_revert_unconfirmed",
    503,
  );
  let tx;
  try {
    ({ transaction: tx } = await canonicalReceiptTransaction(client, {
      hash,
      receipt,
      head,
    }));
  } catch (error) {
    if (error instanceof CanonicalTransactionError) {
      throw new CommunityError(
        error.code === "canonical_transaction_block_mismatch"
          ? "video_revert_block_changed"
          : "video_revert_transaction_mismatch",
        503,
      );
    }
    throw error;
  }
  insist(
    tx.hash === hash &&
      tx.type === "legacy" &&
      tx.chainId === 6343 &&
      tx.nonce === signed.nonce &&
      tx.from.toLowerCase() === config.publisher &&
      tx.to?.toLowerCase() === profile.address &&
      tx.input === original.data &&
      tx.value === 0n &&
      tx.gas === original.gas &&
      tx.gasPrice === original.gasPrice &&
      tx.blockNumber === blockNumber &&
      tx.blockHash === bytes32(blockHash) &&
      tx.transactionIndex === transactionIndex,
    "video_revert_transaction_mismatch",
    503,
  );
  const block = await client.getBlock({ blockNumber });
  insist(
    block.number === blockNumber &&
      block.hash === blockHash &&
      block.transactions[transactionIndex] === hash,
    "video_revert_block_changed",
    503,
  );
  await settleVideoFee(
    operation,
    ports,
    (gasUsed * effectiveGasPrice).toString(),
  );
  return hash;
}
