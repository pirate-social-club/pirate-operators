import { parseTransaction } from "viem";
import {
  amount,
  canonical,
  CommunityError,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { preparedOperation } from "../packages/community/publication.ts";
import {
  preparePosting,
  retireUnsentHideFee,
  unsentHideNonce,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import type {
  MediaRecord,
  VideoOperation,
} from "../packages/community-media/contracts.ts";
import { terminal } from "../packages/community-media/validation.ts";
import { videoManifest } from "../packages/community-media/video-post.ts";
import {
  claimOwnerWindow,
  ownerBudgetKey,
  ownerWindowCondition,
  requireOwnerGrantTime,
} from "../packages/release/owner-grant.ts";
import { settleRevertedVideoHide } from "./community-video-revert.ts";
import type { CommunityMedia } from "./community-media.ts";

// Keep every signed attempt and refuse further automatic recovery at the
// bound. A revert consumes a fee, unlike an attempt that lost its nonce.
const MAX_PRIOR_HIDES = 8;
function hideId(postId: string, previous?: VideoOperation) {
  return hashJson({
    postId,
    revision: 2,
    ...(previous ? { replaces: previous.operation_id } : {}),
  });
}

function nonce(operation: ExternalOperation) {
  const { replay } = preparedOperation(operation);
  insist(
    replay.kind === "same_signed_transaction",
    "video_signature_missing",
    503,
  );
  return parseTransaction(replay.signedTransaction).nonce!;
}

// The archive and the successor become visible in one media CAS. Retire a
// loser's reservation on every restart before attempting its successor.
export async function finishHideRetirement(
  record: MediaRecord,
  ports: PostingPorts,
) {
  const journal = record.videoPost!;
  const last = journal.hideHistory?.at(-1);
  if (last?.reason !== "unsent") return;
  insist(
    terminal(record) &&
      journal.hide?.operation_id === hideId(journal.postId, last.operation) &&
      last.operation.job_id === record.id &&
      last.operation.request_hash === journal.hide.request_hash,
    "video_hide_history_changed",
    409,
  );
  await retireUnsentHideFee(
    {
      ...last.operation,
      step: "publication",
      status: "running",
      provider_id: null,
      result_json: null,
    },
    ports,
  );
}

// A new signature consumes a bounded history slot once saved. Avoid
// spending one on a known refusal. This snapshot grants no authority:
// dispatch still reserves atomically after the old hold has been retired.
async function checkReplacementFunding(
  previous: ExternalOperation,
  next: ExternalOperation,
  ports: PostingPorts,
  maximumFee: string,
) {
  const grant = ports.ownerGrant!;
  await claimOwnerWindow(ports.db, grant);
  const extra = await ports.ownerReservationCondition?.(next, maximumFee);
  const window = ownerWindowCondition(grant);
  const key = ownerBudgetKey(grant, "post_fee_wei");
  // Only the exact predecessor's reserved amount in this same budget
  // becomes available on retirement. Reverts have already been settled.
  const row = await ports.db
    .withSession("first-primary")
    .prepare(
      `SELECT b.ceiling, b.reserved, b.spent, r.amount AS credit,
              CASE WHEN (${extra?.clause ?? "1"}) THEN 1 ELSE 0 END AS allowed
       FROM spending_budgets b LEFT JOIN spending_reservations r
         ON r.scope=b.scope AND r.asset=b.asset AND r.period=b.period
         AND r.reservation_id=? AND r.request_hash=? AND r.amount=?
         AND r.status='reserved'
       WHERE b.scope=? AND b.period=? AND b.asset=? AND ${window.clause}`,
    )
    .bind(
      ...(extra?.binds ?? []),
      previous.operation_id + ":fee",
      previous.request_hash,
      preparedOperation(previous).payload.maximumFee,
      key.scope,
      key.period,
      key.asset,
      ...window.binds,
    )
    .first<{
      ceiling: string;
      reserved: string;
      spent: string;
      credit: string | null;
      allowed: number;
    }>();
  requireOwnerGrantTime(grant);
  insist(row, window.code, 409);
  insist(row.allowed === 1, extra?.code ?? "video_hide_fee_refused", 409);
  const credit = amount(row.credit ?? "0");
  insist(
    credit <= amount(row.reserved) &&
      amount(row.spent) + amount(row.reserved) - credit + amount(maximumFee) <=
        amount(row.ceiling),
    "funding_cap_exhausted",
    409,
  );
}

export async function replaceFailedHide(
  service: CommunityMedia,
  record: MediaRecord,
  operation: ExternalOperation,
  ports: PostingPorts,
  error: unknown,
) {
  if (!(error instanceof CommunityError)) throw error;
  const reverted = error.code === "publication_reverted";
  if (
    !reverted &&
    ![
      "publication_nonce_conflict",
      "publication_operator_not_quiescent",
      "video_transaction_pending",
      "video_fee_already_settled",
    ].includes(error.code)
  )
    throw error;
  const { config, ownerGrant: grant } = ports;
  const journal = record.videoPost!;
  const current = journal.hide! as VideoOperation & { retryAt?: number | null };
  const history = journal.hideHistory ?? [];
  const hidden = await preparePin(
    new TextEncoder().encode(
      canonical(videoManifest(record, config, journal, true)),
    ),
    "application/json",
  );
  const request = {
    publication: {
      communityId: record.communityId,
      postId: journal.postId,
      authorId: journal.authorId,
      configurationRevision: config.configurationRevision,
      manifestURI: hidden.uri,
      manifestSha256: hidden.sha256,
    },
  };
  insist(
    terminal(record) &&
      !journal.removed &&
      journal.transactionHash &&
      operation.job_id === record.id &&
      operation.operation_id ===
        hideId(journal.postId, history.at(-1)?.operation) &&
      operation.request_json === canonical(request) &&
      operation.request_hash === hashJson(request) &&
      grant?.communityId === config.communityId &&
      grant.destination.publisher === config.publisher &&
      grant.destination.postsContract === config.postsContract &&
      grant.destination.chainId === config.chainId &&
      ports.publisher.address.toLowerCase() === config.publisher &&
      canonical(await ports.currentConfiguration()) === canonical(config),
    "video_hide_authority_mismatch",
    503,
  );
  if (reverted) {
    await settleRevertedVideoHide(record, operation, ports);
    insist(
      !history.some((entry) => entry.reason === "reverted"),
      "video_hide_revert_limit",
      409,
    );
  } else {
    await unsentHideNonce(operation, ports, current.retryAt);
  }
  insist(history.length < MAX_PRIOR_HIDES, "video_hide_attempt_limit", 409);
  const next: ExternalOperation = {
    ...operation,
    operation_id: hideId(journal.postId, current),
    prepared_json: null,
    status: "planned",
  };
  const prepared = await preparePosting(next, ports, (maximumFee) =>
    checkReplacementFunding(operation, next, ports, maximumFee),
  );
  next.prepared_json = canonical(prepared);
  insist(nonce(next) > nonce(operation), "video_hide_nonce_not_advanced", 409);
  const hide = {
    operation_id: next.operation_id,
    job_id: next.job_id,
    request_json: next.request_json,
    request_hash: next.request_hash,
    prepared_json: next.prepared_json,
    retryAt: null,
  };
  return service.ports.repository.save(record, {
    videoPost: {
      ...journal,
      hide,
      hideHistory: [
        ...history,
        { operation: current, reason: reverted ? "reverted" : "unsent" },
      ],
    },
  });
}
