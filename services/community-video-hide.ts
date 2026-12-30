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
  reconcilePosting,
  retireUnsentVideoFee,
  unsentVideoNonce,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import { preparePostingWithReserve } from "./posting-gas-reserve.ts";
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

// Keep every signed attempt. Past the bound, or after a second revert, the next
// one waits: a revert consumes a fee, unlike an attempt that lost its nonce.
const MAX_PRIOR_HIDES = 8;
const FIRST_REST_MS = 24 * 60 * 60_000;
const LONGEST_REST_MS = 30 * FIRST_REST_MS;

/** Refuses until the rest is over. Each rest is twice as long as the last. */
async function restBeforeNextHide(
  service: CommunityMedia,
  record: MediaRecord,
  code: string,
) {
  const now = service.ports.now();
  let rest = record.removalRest;
  if (rest?.until === undefined) {
    const times = (rest?.times ?? 0) + 1;
    rest = {
      times,
      until: now + Math.min(LONGEST_REST_MS, FIRST_REST_MS * 2 ** Math.min(times - 1, 10)),
    };
    await service.ports.repository.save(record, { removalRest: rest });
  }
  insist(now >= rest.until!, code, 409);
}
/** The next attempt is signed, so a later refusal starts a new rest. */
const restUsed = ({ removalRest }: MediaRecord) =>
  removalRest && { removalRest: { times: removalRest.times } };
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

const publicationOf = (operation: VideoOperation) =>
  (JSON.parse(operation.request_json) as {
    publication: Record<string, unknown> & { configurationRevision: number };
  }).publication;

/** The same removal of the same post, signed for a later configuration. */
function laterRequest(previous: VideoOperation, next: VideoOperation) {
  const before = publicationOf(previous);
  const after = publicationOf(next);
  return (
    previous.request_hash === hashJson({ publication: before }) &&
    next.request_hash === hashJson({ publication: after }) &&
    before.configurationRevision < after.configurationRevision &&
    before.communityId === after.communityId &&
    before.postId === after.postId &&
    before.authorId === after.authorId
  );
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
      (last.operation.request_hash === journal.hide.request_hash ||
        laterRequest(last.operation, journal.hide)),
    "video_hide_history_changed",
    409,
  );
  await retireUnsentVideoFee(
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
  released = true,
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
  const credit = released ? amount(row.credit ?? "0") : 0n;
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
      !journal.removed && !journal.kept &&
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
    if (
      history.some(
        (entry) =>
          entry.reason === "reverted" &&
          publicationOf(entry.operation).configurationRevision ===
            config.configurationRevision,
      )
    )
      await restBeforeNextHide(service, record, "video_hide_revert_limit");
  } else {
    await unsentVideoNonce(operation, ports, current.retryAt);
  }
  if (history.length >= MAX_PRIOR_HIDES)
    await restBeforeNextHide(service, record, "video_hide_attempt_limit");
  const next: ExternalOperation = {
    ...operation,
    operation_id: hideId(journal.postId, current),
    prepared_json: null,
    status: "planned",
  };
  const prepared = await preparePostingWithReserve(next, ports, (maximumFee) =>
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
    ...restUsed(record),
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

/** The ports as they were when an earlier configuration was the present one.
 * They only read and settle: nothing is signed or sent with them. The bounds
 * are those of the signed bytes, which a later grant may have tightened. */
export async function earlierPosting(
  service: CommunityMedia,
  operation: ExternalOperation,
  ports: PostingPorts,
): Promise<PostingPorts> {
  const { configurationRevision } = publicationOf(operation as VideoOperation);
  const history = await service.ports.video!.reads.configurationHistory?.();
  const config = history?.find(
    (entry) => entry.configurationRevision === configurationRevision,
  );
  insist(
    config && config.communityId === ports.config.communityId,
    "publication_configuration_missing",
    503,
  );
  const { replay, payload } = preparedOperation(operation);
  insist(replay.kind === "same_signed_transaction", "video_signature_missing", 503);
  const tx = parseTransaction(replay.signedTransaction);
  return {
    ...ports,
    config,
    currentConfiguration: async () => config,
    bounds: {
      ...ports.bounds,
      maximumGas: tx.gas!.toString(),
      maximumGasPrice: tx.gasPrice!.toString(),
      maximumTotalFee: String(payload.maximumFee),
    },
  };
}

/** The contract accepts only the present configuration. A hide signed for an
 * earlier one is first brought to a proven end, then signed anew. Returns the
 * hash instead when the earlier hide did remove the post. */
export async function replaceOutdatedHide(
  service: CommunityMedia,
  record: MediaRecord,
  operation: ExternalOperation,
  ports: PostingPorts,
  pinHidden: (intent: Awaited<ReturnType<typeof preparePin>>, bytes: Uint8Array) => Promise<void>,
): Promise<{ record: MediaRecord; transactionHash?: string }> {
  const { config } = ports;
  const journal = record.videoPost!;
  const current = journal.hide! as VideoOperation & { retryAt?: number | null };
  const history = journal.hideHistory ?? [];
  const signedFor = publicationOf(current).configurationRevision;
  // A node that lags behind can answer with an earlier configuration.
  insist(signedFor < config.configurationRevision, "video_configuration_behind", 503);
  insist(
    terminal(record) &&
      !journal.removed && !journal.kept &&
      journal.transactionHash &&
      operation.job_id === record.id &&
      operation.operation_id === hideId(journal.postId, history.at(-1)?.operation) &&
      operation.request_hash === hashJson(JSON.parse(operation.request_json)) &&
      ports.ownerGrant?.communityId === config.communityId &&
      ports.publisher.address.toLowerCase() === config.publisher &&
      canonical(await ports.currentConfiguration()) === canonical(config),
    "video_hide_authority_mismatch",
    503,
  );
  const earlier = await earlierPosting(service, operation, ports);
  const samePublisher = earlier.config.publisher === config.publisher;
  let reason: NonNullable<typeof journal.hideHistory>[number]["reason"];
  // An explicit null proves that this hide never crossed the send boundary.
  if (current.retryAt === null) reason = "unsent";
  else {
    let reverted = false;
    try {
      const prior = await reconcilePosting(operation, earlier);
      if (prior.kind === "confirmed")
        return { record, transactionHash: prior.providerId };
    } catch (error) {
      if (!(error instanceof CommunityError && error.code === "publication_reverted"))
        throw error;
      reverted = true;
    }
    if (reverted) {
      await settleRevertedVideoHide(record, operation, earlier);
      reason = "reverted";
    } else if (!samePublisher) reason = "publisher_changed";
    else {
      // Either another transaction owns its nonce, or it is still open. Then
      // freeOutdatedNonce brings it to a receipt first.
      await unsentVideoNonce(operation, earlier, current.retryAt);
      reason = "unsent";
    }
  }
  if (
    reason === "reverted" &&
    history.some(
      (entry) =>
        entry.reason === "reverted" &&
        publicationOf(entry.operation).configurationRevision === signedFor,
    )
  )
    await restBeforeNextHide(service, record, "video_hide_revert_limit");
  if (history.length >= MAX_PRIOR_HIDES)
    await restBeforeNextHide(service, record, "video_hide_attempt_limit");
  // The manifest names the configuration, so this one has its own address.
  const bytes = new TextEncoder().encode(
    canonical(videoManifest(record, config, journal, true)),
  );
  const hidden = await preparePin(bytes, "application/json");
  await pinHidden(hidden, bytes);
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
  const next: ExternalOperation = {
    ...operation,
    operation_id: hideId(journal.postId, current),
    request_json: canonical(request),
    request_hash: hashJson(request),
    prepared_json: null,
    status: "planned",
  };
  next.prepared_json = canonical(
    await preparePostingWithReserve(next, ports, (maximumFee) =>
      checkReplacementFunding(operation, next, ports, maximumFee, reason === "unsent"),
    ),
  );
  // A hide that was never sent leaves its nonce free, and another publisher
  // counts from its own beginning.
  insist(
    !samePublisher ||
      (current.retryAt === null
        ? nonce(next) >= nonce(operation)
        : nonce(next) > nonce(operation)),
    "video_hide_nonce_not_advanced",
    409,
  );
  const { hideOutdated: _, ...rest } = journal;
  return {
    record: await service.ports.repository.save(record, {
      ...restUsed(record),
      videoPost: {
        ...rest,
        hide: {
          operation_id: next.operation_id,
          job_id: next.job_id,
          request_json: next.request_json,
          request_hash: next.request_hash,
          prepared_json: next.prepared_json,
          retryAt: null,
        } as VideoOperation,
        hideHistory: [...history, { operation: current, reason }],
      },
    }),
  };
}
