import {
  BaseError,
  ContractFunctionRevertedError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type PublicClient,
  type Hex,
  type TransactionSerializedLegacy,
} from "viem";
import { catalogOwner } from "./owner-policy.ts";
import type { PrivateKeyAccount } from "viem/accounts";
import {
  amount,
  bytes32,
  canonical,
  CommunityError,
  insist,
  object,
} from "./common.ts";
import type { CommunityConfig } from "./config-manifest.ts";
import {
  publicationData,
  observePublication,
  postsAbi,
  verifiedPostsHead,
  type PostsProfile,
  type FirstPublication,
} from "./post-chain.ts";
import { syncPublicPosts, indexedPublicPosts } from "./post-index.ts";
import { configureBudget, reserveBudget, settleBudget, type ReservationCondition } from "./budgets.ts";
import {
  ownerBudgetKey,
  requireOwnerGrantTime,
  reserveOwnerBudget,
  settleOwnerBudget,
  type OwnerBudgetGrant,
} from "../release/owner-grant.ts";
import type { ExternalOperation } from "./publication-store.ts";
import {
  preparedOperation,
  type OperationResult,
  type PreparedOperation,
  type Reconciliation,
} from "./publication.ts";

export interface PostingBounds {
  period: string;
  maximumGas: string;
  maximumGasPrice: string;
  maximumTotalFee: string;
  expiresAt: number;
}
export interface PostingPorts {
  /** Only the video queue selects this. Song requests cannot select a kind. */
  videoRevision?: 1 | 2;
  hideSource?: { configurationRevision: number; manifest: { uri: string; sha256: string } };
  db: D1Database;
  client: PublicClient;
  publisher: PrivateKeyAccount;
  profile: PostsProfile;
  config: CommunityConfig;
  currentConfiguration(): Promise<CommunityConfig>;
  bounds: PostingBounds;
  /** Owner jobs spend post fees from the bounded owner grant. */
  ownerGrant?: OwnerBudgetGrant;
  /** Mandatory for the new policy, called after all async fee/RPC checks at send. */
  catalogBeforeBroadcast?():Promise<void>;
  /** Only NEW fee reservations ask for fresh owner eligibility. Replays retain
   * their original identity and remain readable/settleable after expiry. */
  ownerReservationCondition?(operation:ExternalOperation,requested:string):Promise<ReservationCondition>;
  beforeBroadcast?(operation:ExternalOperation):Promise<void>;
}
function intent(operation: ExternalOperation, ports: PostingPorts): FirstPublication {
  const request = object(JSON.parse(operation.request_json)),
    publication = object(request.publication);
  return {
    ...(ports.videoRevision ? { videoRevision: ports.videoRevision } : {}),
    communityId: bytes32(publication.communityId),
    postId: bytes32(publication.postId),
    authorId: bytes32(publication.authorId),
    configurationRevision: Number(publication.configurationRevision),
    manifestSha256: bytes32(publication.manifestSha256),
    manifestURI: String(publication.manifestURI),
  };
}
async function authorize(ports: PostingPorts) {
  const fresh = await ports.currentConfiguration();
  if (ports.videoRevision && ports.ownerGrant) requireOwnerGrantTime(ports.ownerGrant);
  insist(
    canonical(fresh) === canonical(ports.config) &&
      ports.publisher.address.toLowerCase() === fresh.publisher,
    "publication_authority_changed",
    403,
  );
  insist(
    Math.floor(Date.now() / 1000) < ports.bounds.expiresAt,
    "publication_window_expired",
    409,
  );
}
// Only Web2 owner Songs share a publisher with video. Historical and
// registration-backed Songs keep their original preparation and replay rules.
function sharesPublisher(ports: PostingPorts) {
  return (
    !!ports.videoRevision ||
    (!!ports.ownerGrant && ports.config.schema === "pirate.community-config/4")
  );
}

// A durable, namespaced guard binds the nonce to the signed hash. The
// conditional insert is one SQLite write, even across different workers.
// Unlike fee reservations these guards have no amount, window or settlement.
// Continue respecting earlier budget-based claims without creating new ones.
async function nonceOwner(ports: PostingPorts, nonce: number, claim?: Hex) {
  insist(
    Number.isSafeInteger(nonce) && nonce >= 0,
    "invalid_publication_nonce",
    503,
  );
  const db = ports.db.withSession("first-primary");
  const id = `publisher:6343:${ports.config.publisher}:nonce:${nonce}`;
  const pattern = id + ":*";
  const owners = `SELECT request_hash FROM spending_reservations
      WHERE reservation_id=? AND asset='publication_nonce'
    UNION SELECT substr(guard_id, -66) AS request_hash FROM transaction_guards
      WHERE guard_id GLOB ?`;
  if (claim) {
    await db
      .prepare(
        `INSERT INTO transaction_guards(guard_id,valid)
         SELECT ?,1 WHERE NOT EXISTS (${owners})`,
      )
      .bind(id + ":" + claim, id, pattern)
      .run();
  }
  const { results } = await db
    .prepare(owners)
    .bind(id, pattern)
    .all<{ request_hash: string }>();
  insist(results.length <= 1, "publication_nonce_conflict", 409);
  return results.length ? bytes32(results[0]!.request_hash) : undefined;
}

function publisherCounts(ports: PostingPorts) {
  const address = ports.config.publisher;
  return Promise.all([
    ports.client.getTransactionCount({ address, blockTag: "latest" }),
    ports.client.getTransactionCount({ address, blockTag: "pending" }),
  ]);
}

export async function preparePosting(
  operation: ExternalOperation,
  ports: PostingPorts,
  beforeSign?: (maximumFee: string) => Promise<void>,
): Promise<PreparedOperation> {
  await authorize(ports);
  const publication = intent(operation, ports),
    head = await verifiedPostsHead(ports.client, ports.profile, ports.config);
  // A pre-existing exact stable post is observed, never purchased again.
  let exists = false;
  try {
    const row = await ports.client.readContract({
      address: ports.profile.address,
      abi: postsAbi,
      functionName: "getPost",
      args: [publication.communityId, publication.postId],
      blockNumber: head,
    });
    exists = ports.videoRevision !== 2;
    if (ports.videoRevision === 2) {
      const source = ports.hideSource;
      insist(
        source &&
          row.configurationRevision === BigInt(source.configurationRevision) &&
          row.manifestURI === source.manifest.uri &&
          row.manifestSha256 === source.manifest.sha256,
        "video_hide_source_changed",
        409,
      );
    }
    insist(
      row.kind === (ports.videoRevision ? 1 : 0) &&
      row.revision === 1n &&
        row.authorId === publication.authorId &&
        (ports.videoRevision === 2 || (row.configurationRevision ===
          BigInt(publication.configurationRevision) &&
        row.manifestSha256 === publication.manifestSha256 &&
        row.manifestURI === publication.manifestURI)),
      "existing_post_conflict",
      409,
    );
  } catch (error) {
    if (ports.videoRevision === 2) throw error;
    const cause =
      error instanceof BaseError
        ? error.walk((e) => e instanceof ContractFunctionRevertedError)
        : null;
    if (
      !(
        cause instanceof ContractFunctionRevertedError &&
        cause.data?.errorName === "UnknownPost"
      )
    )
      throw error;
  }
  if (exists) {
    // Video jobs persist their signed bytes before dispatch. An existing
    // revision without that journal is never authority to buy another.
    insist(!ports.videoRevision, "existing_post_conflict", 409);
    const scan = await syncPublicPosts(
      ports.db,
      ports.client,
      ports.profile,
      [ports.config],
      ports.config,
    );
    insist(scan.caughtUp, "public_index_catching_up", 503);
    const rows = await indexedPublicPosts(
      ports.db,
      ports.client,
      ports.profile,
      [ports.config],
      ports.config,
      scan.head,
      publication.postId,
    );
    insist(rows.length === 1, "existing_post_receipt_missing", 503);
    return {
      replay: { kind: "never" },
      payload: { alreadyPublishedHash: rows[0]!.transactionHash },
    };
  }
  const address = ports.publisher.address,
    [[nonce, pending], gasPrice, balance] = await Promise.all([
      publisherCounts(ports),
      ports.client.getGasPrice(),
      ports.client.getBalance({ address }),
    ]);
  insist(nonce === pending, "publication_operator_not_quiescent", 409);
  // Avoid journaling a loser while an accepted send is invisible to RPC.
  if (sharesPublisher(ports))
    insist(!(await nonceOwner(ports, nonce)), "publication_nonce_conflict", 409);
  const data = publicationData(publication),
    estimate = await ports.client.estimateGas({
      account: address,
      to: ports.profile.address,
      data,
      value: 0n,
    }),
    gas = (estimate * 120n + 99n) / 100n,
    maximumFee = gas * gasPrice;
  insist(
    gas > 0n &&
      gas <= amount(ports.bounds.maximumGas) &&
      gasPrice > 0n &&
      gasPrice <= amount(ports.bounds.maximumGasPrice) &&
      maximumFee <= amount(ports.bounds.maximumTotalFee) &&
      balance >= maximumFee,
    "publication_fee_exceeds_cap",
    409,
  );
  await beforeSign?.(maximumFee.toString());
  const raw = await ports.publisher.signTransaction({
    type: "legacy",
    chainId: 6343,
    nonce,
    to: ports.profile.address,
    data,
    value: 0n,
    gas,
    gasPrice,
  });
  return {
    replay: {
      kind: "same_signed_transaction",
      signedTransaction: raw,
      transactionHash: keccak256(raw),
    },
    payload: {
      maximumFee: maximumFee.toString(),
      ...(sharesPublisher(ports) ? { nonceGuard: true } : {}),
    },
  };
}
async function signed(operation: ExternalOperation, ports: PostingPorts) {
  const prepared = preparedOperation(operation);
  insist(
    prepared.replay.kind === "same_signed_transaction",
    "publication_signed_intent_missing",
    503,
  );
  const raw = prepared.replay.signedTransaction as TransactionSerializedLegacy,
    tx = parseTransaction(raw),
    publication = intent(operation, ports);
  insist(
    tx.type === "legacy" &&
      tx.gas !== undefined &&
      tx.gasPrice !== undefined &&
      Number(tx.chainId) === 6343 &&
      tx.to?.toLowerCase() === ports.profile.address &&
      tx.data === publicationData(publication) &&
      (tx.value ?? 0n) === 0n &&
      tx.gas <= amount(ports.bounds.maximumGas) &&
      tx.gasPrice <= amount(ports.bounds.maximumGasPrice) &&
      tx.gas * tx.gasPrice === amount(prepared.payload.maximumFee) &&
      tx.gas * tx.gasPrice <= amount(ports.bounds.maximumTotalFee) &&
      (
        await recoverTransactionAddress({ serializedTransaction: raw })
      ).toLowerCase() === ports.config.publisher,
    "publication_signed_intent_changed",
    503,
  );
  return {
    raw,
    hash: prepared.replay.transactionHash,
    nonce: tx.nonce!,
    maximumFee: String(prepared.payload.maximumFee),
  };
}
// Revert recovery can observe the original claim, never acquire or release it.
export async function signedVideoPosting(
  operation: ExternalOperation,
  ports: PostingPorts,
) {
  insist(
    ports.videoRevision && ports.ownerGrant,
    "video_publisher_unavailable",
    503,
  );
  const tx = await signed(operation, ports);
  insist(
    (await nonceOwner(ports, tx.nonce)) === tx.hash,
    "publication_nonce_conflict",
    409,
  );
  return tx;
}

const budgetKeys = (ports: PostingPorts, asset: string) => [
  {
    scope: `publication:${ports.config.communityId}`,
    period: ports.bounds.period,
    asset,
  },
];
// A hide may be mined or retried after the owner renews. Its signed bytes
// and fee hold still belong to the first window. Never guess between holds.
async function videoFee(operation: ExternalOperation, ports: PostingPorts) {
  insist(
    ports.videoRevision && ports.ownerGrant,
    "video_publisher_unavailable",
    503,
  );
  const key = ownerBudgetKey(ports.ownerGrant, "post_fee_wei");
  const { results } = await ports.db
    .withSession("first-primary")
    .prepare(
      `SELECT scope,period,request_hash,amount,status FROM spending_reservations
       WHERE reservation_id=? AND asset='post_fee_wei' LIMIT 2`,
    )
    .bind(operation.operation_id + ":fee")
    .all<{
      scope: string;
      period: string;
      request_hash: string;
      amount: string;
      status: string;
    }>();
  const row = results[0];
  if (!row) return;
  const [start, end] = row.period.split("-").map(Number);
  insist(
    results.length === 1 &&
      row.scope === key.scope &&
      (row.period === key.period ||
        (start !== undefined &&
          end !== undefined &&
          Number.isSafeInteger(start) &&
          start > 0 &&
          start < end &&
          end <= ports.ownerGrant.validFrom &&
          row.period === `${start}-${end}`)) &&
      row.request_hash === operation.request_hash &&
      row.amount === preparedOperation(operation).payload.maximumFee,
    "video_fee_reservation_conflict",
    409,
  );
  return { key: { ...key, period: row.period }, status: row.status };
}

export async function settleVideoFee(
  operation: ExternalOperation,
  ports: PostingPorts,
  actual: string,
) {
  const held = await videoFee(operation, ports);
  insist(held, "reservation_missing", 409);
  await settleBudget(
    ports.db,
    operation.operation_id + ":fee",
    [held.key],
    actual,
  );
}

async function reserveVideoFee(
  operation: ExternalOperation,
  ports: PostingPorts,
  maximumFee: string,
) {
  const held = await videoFee(operation, ports);
  if (held) {
    insist(held.status === "reserved", "video_fee_already_settled", 409);
    return;
  }
  const id = operation.operation_id + ":fee";
  // An older worker may still be reserving in the preceding window. The
  // predicate and the owner admission check commit with the new reservation.
  const grant = ports.ownerGrant!;
  const key = ownerBudgetKey(grant, "post_fee_wei");
  await reserveOwnerBudget(
    ports.db,
    grant,
    "post_fee_wei",
    id,
    operation.request_hash,
    maximumFee,
    undefined,
    async () => {
      const extra = await ports.ownerReservationCondition?.(
        operation,
        maximumFee,
      );
      const distinct = `NOT EXISTS(SELECT 1 FROM spending_reservations
        WHERE reservation_id=? AND asset='post_fee_wei' AND (scope<>? OR period<>?))`;
      const live =
        ports.videoRevision === 2
          ? distinct +
            " AND NOT EXISTS(SELECT 1 FROM transaction_guards WHERE guard_id=?)"
          : distinct;
      return {
        clause: extra ? `(${extra.clause}) AND ${live}` : live,
        binds: [
          ...(extra?.binds ?? []),
          id,
          key.scope,
          key.period,
          ...(ports.videoRevision === 2 ? [retiredHideId(operation)] : []),
        ],
        code: extra?.code ?? "video_fee_reservation_conflict",
      };
    },
  );
}

async function observed(
  operation: ExternalOperation,
  ports: PostingPorts,
): Promise<OperationResult | null> {
  const prepared = preparedOperation(operation),
    hash =
      prepared.replay.kind === "same_signed_transaction"
        ? prepared.replay.transactionHash
        : bytes32(prepared.payload.alreadyPublishedHash),
    value = await observePublication(
      ports.client,
      ports.profile,
      ports.config,
      hash,
      ports.config.publisher,
      intent(operation, ports),
    );
  if (!value) return null;
  if (prepared.replay.kind === "same_signed_transaction") {
    const receipt = await ports.client.getTransactionReceipt({ hash });
    insist(
      receipt.blockHash === value.blockHash && receipt.status === "success",
      "publication_fee_receipt_changed",
      503,
    );
    const cost = receipt.gasUsed * receipt.effectiveGasPrice;
    insist(
      cost <= amount(prepared.payload.maximumFee),
      "publication_actual_fee_exceeds_cap",
      503,
    );
    if (ports.videoRevision)
      await settleVideoFee(operation, ports, cost.toString());
    else if (ports.ownerGrant)
      // Needs only the reservation, so it also settles after the window ends.
      await settleOwnerBudget(
        ports.db,
        ports.ownerGrant,
        "post_fee_wei",
        operation.operation_id + ":fee",
        cost.toString(),
      );
    else {
      await settleBudget(
        ports.db,
        operation.operation_id + ":count",
        budgetKeys(ports, "post_transactions"),
        "1",
      );
      await settleBudget(
        ports.db,
        operation.operation_id + ":fee",
        budgetKeys(ports, "native_wei"),
        cost.toString(),
      );
    }
  }
  return { kind: "confirmed", providerId: hash, value };
}
const ownerPostingRefusals = new Set([
  "funding_cap_exhausted",
  "owner_budget_window_not_current",
  "owner_budget_window_overlap",
  "owner_budget_window_superseded",
  "owner_budget_limits_changed",
  "budget_profile_changed",
  "owner_grant_outside_window",
]);
const ownerPostingRefusal = (error: unknown): error is CommunityError =>
  error instanceof CommunityError &&
  (error.status === 403 || error.status === 409) &&
  ownerPostingRefusals.has(error.code);
async function feeReserved(operation: ExternalOperation, ports: PostingPorts) {
  return Boolean(
    await ports.db
      .prepare(
        "SELECT 1 AS present FROM spending_reservations WHERE reservation_id=?",
      )
      .bind(operation.operation_id + ":fee")
      .first(),
  );
}

async function settleUnsentFee(
  operation: ExternalOperation,
  ports: PostingPorts,
) {
  if (ports.videoRevision) {
    const held = await videoFee(operation, ports);
    if (held) await settleBudget(ports.db, operation.operation_id + ":fee", [held.key], "0");
    return;
  }
  if (ports.ownerGrant && (await feeReserved(operation, ports)))
    await settleOwnerBudget(
      ports.db,
      ports.ownerGrant,
      "post_fee_wei",
      operation.operation_id + ":fee",
      "0",
    );
}

async function requireUnseenHash(ports: PostingPorts, hash: Hex) {
  // A competing claim proves a lost send only in the absence of
  // contradictory inclusion evidence for the original signed hash.
  try {
    await ports.client.getTransactionReceipt({ hash: hash });
    throw new CommunityError("publication_nonce_conflict", 409);
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
  }
  // A receipt can be absent while the original transaction is pending.
  // Any sighting contradicts the local claim, even on a mixed-version host.
  try {
    await ports.client.getTransaction({ hash: hash });
    throw new CommunityError("publication_nonce_conflict", 409);
  } catch (error) {
    if (!(error instanceof TransactionNotFoundError)) throw error;
  }
}

// Retry only a hide known to have lost the send race. Counts and absence
// alone cannot establish this. For a claimed attempt, the permanent owner
// must be a different hash. A null marker means the media CAS never won.
export async function unsentHideNonce(
  operation: ExternalOperation,
  ports: PostingPorts,
  retryAt: number | null | undefined,
) {
  insist(
    ports.videoRevision === 2 &&
      ports.ownerGrant &&
      preparedOperation(operation).payload.nonceGuard === true,
    "video_hide_unproven",
    503,
  );
  const tx = await signed(operation, ports);
  const winner = await nonceOwner(ports, tx.nonce);
  insist(
    winner !== tx.hash &&
      (retryAt === null || (winner && Number.isSafeInteger(retryAt))),
    "video_hide_unproven",
    503,
  );
  const [latest, pending] = await publisherCounts(ports);
  insist(
    latest === pending && latest > tx.nonce,
    "video_transaction_pending",
    503,
  );
  await requireUnseenHash(ports, tx.hash);
  return tx.nonce;
}

const retiredHideId = (operation: ExternalOperation) =>
  "retired-video-hide:" + bytes32(operation.operation_id);

// Only after the media CAS archives the unsent operation. Fence a worker
// paused inside fee admission before reading and zero-settling its hold.
// On restart both writes can be repeated without releasing a nonce guard.
export async function retireUnsentHideFee(
  operation: ExternalOperation,
  ports: PostingPorts,
) {
  insist(
    ports.videoRevision === 2 && ports.ownerGrant,
    "video_publisher_unavailable",
    503,
  );
  await ports.db
    .withSession("first-primary")
    .prepare(
      "INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING",
    )
    .bind(retiredHideId(operation))
    .run();
  await settleUnsentFee(operation, ports);
}

// Called only after withdrawal has fenced the media revision. An explicit
// null means the send CAS never won. Otherwise only a different permanent
// holder can prove a newly guarded create lost, even if its worker crashed
// before settling the fee. Older signed journals remain ambiguous.
export async function closeUnsentVideoCreate(
  operation: ExternalOperation,
  ports: PostingPorts,
  retryAt: number | null | undefined,
) {
  insist(
    ports.videoRevision === 1 && ports.ownerGrant,
    "video_publisher_unavailable",
    503,
  );
  if (retryAt !== null) {
    if (preparedOperation(operation).payload.nonceGuard !== true) return false;
    const tx = await signed(operation, ports);
    const winner = await nonceOwner(ports, tx.nonce);
    if (!winner || winner === tx.hash) return false;
    await requireUnseenHash(ports, tx.hash);
  }
  await settleUnsentFee(operation, ports);
  return true;
}

export async function executePosting(
  operation: ExternalOperation,
  ports: PostingPorts,
): Promise<OperationResult> {
  const prepared = preparedOperation(operation);
  if (prepared.replay.kind === "never") {
    const result = await observed(operation, ports);
    insist(result, "publication_pending", 503);
    return result;
  }
  const tx = await signed(operation, ports);
  const guarded = sharesPublisher(ports);
  if (guarded) {
    const owner = await nonceOwner(ports, tx.nonce);
    insist(!owner || owner === tx.hash, "publication_nonce_conflict", 409);
  }
  if (ports.ownerGrant) {
    // A replayed reservation returns before any grant check, so an operation
    // that may have broadcast keeps its reconciliation path. A refusal means
    // no reservation exists for this operation, and none is ever made before
    // broadcast: the transaction was never sent, so the job holds.
    try {
      if (ports.videoRevision) await reserveVideoFee(operation, ports, tx.maximumFee);
      else await reserveOwnerBudget(
        ports.db,
        ports.ownerGrant,
        "post_fee_wei",
        operation.operation_id + ":fee",
        operation.request_hash,
        tx.maximumFee,
        undefined,
        ports.ownerReservationCondition ? ()=>ports.ownerReservationCondition!(operation,tx.maximumFee) : undefined,
      );
    } catch (error) {
      if (!ownerPostingRefusal(error)) throw error;
      return {
        kind: "held",
        providerId: operation.operation_id + ":fee",
        code: error.code,
        value: { serviceState: "refused", errorCode: error.code },
      };
    }
  } else {
    await configureBudget(
      ports.db,
      budgetKeys(ports, "post_transactions")[0]!,
      "1",
    );
    await configureBudget(
      ports.db,
      budgetKeys(ports, "native_wei")[0]!,
      ports.bounds.maximumTotalFee,
    );
    await reserveBudget(
      ports.db,
      operation.operation_id + ":count",
      operation.request_hash,
      budgetKeys(ports, "post_transactions"),
      "1",
    );
    await reserveBudget(
      ports.db,
      operation.operation_id + ":fee",
      operation.request_hash,
      budgetKeys(ports, "native_wei"),
      tx.maximumFee,
    );
  }
  const already = await observed(operation, ports);
  if (already) return already;
  if (guarded) {
    const [latest, pending] = await publisherCounts(ports);
    insist(
      latest === tx.nonce && pending === tx.nonce,
      "publication_operator_not_quiescent",
      409,
    );
  }
  await authorize(ports);
  if (catalogOwner(ports.config.policies.admission)) {
    insist(ports.catalogBeforeBroadcast,"catalog_pending",503);
    await ports.catalogBeforeBroadcast();
  }
  await ports.beforeBroadcast?.(operation);
  if (guarded) {
    const winner = await nonceOwner(ports, tx.nonce, tx.hash);
    insist(winner, "publication_nonce_unavailable", 503);
    if (winner !== tx.hash) {
      // A different permanent winner proves a newly guarded operation
      // never sent. Neither RPC absence nor a failed write proves this.
      if (prepared.payload.nonceGuard === true)
        await settleUnsentFee(operation, ports);
      throw new CommunityError("publication_nonce_conflict", 409);
    }
  }
  if (ports.videoRevision && ports.ownerGrant) requireOwnerGrantTime(ports.ownerGrant);
  try {
    const hash = await ports.client.sendRawTransaction({
      serializedTransaction: tx.raw,
    });
    insist(hash === tx.hash, "publication_broadcast_hash_mismatch", 503);
  } catch {
    /* Reconcile the same signed hash before any retry. */
  }
  const result = await observed(operation, ports);
  insist(result, "publication_pending", 503);
  return result;
}
export async function reconcilePosting(
  operation: ExternalOperation,
  ports: PostingPorts,
): Promise<Reconciliation> {
  const result = await observed(operation, ports);
  if (result) return result;
  const prepared = preparedOperation(operation);
  if (prepared.replay.kind !== "same_signed_transaction")
    return { kind: "unknown" };
  const tx = await signed(operation, ports);
  try {
    await ports.client.getTransaction({ hash: tx.hash });
    return { kind: "unknown" };
  } catch (error) {
    if (!(error instanceof TransactionNotFoundError)) throw error;
  }
  const [latest, pending] = await publisherCounts(ports);
  if (sharesPublisher(ports)) {
    if (latest !== tx.nonce || pending !== tx.nonce) return { kind: "unknown" };
    // Guarded hides claim only at dispatch. A sweep after a lost media
    // write reply must not create a claim for an attempt that never sent.
    // Preserve the conservative fence for creates and older video journals.
    const claim =
      ports.videoRevision === 1 ||
      (ports.videoRevision === 2 && prepared.payload.nonceGuard !== true);
    const owner = await nonceOwner(ports, tx.nonce, claim ? tx.hash : undefined);
    if (owner && owner !== tx.hash) return { kind: "unknown" };
  } else if (latest > tx.nonce || pending > tx.nonce) return { kind: "unknown" };
  return {
    kind: "absent",
    proof: canonical({
      chainId: 6343,
      transactionHash: tx.hash,
      nonce: tx.nonce,
      latest,
      pending,
    }),
  };
}
export async function validatePosting(
  operation: ExternalOperation,
  ports: PostingPorts,
  result: OperationResult,
) {
  // A held owner refusal is proven only while no fee reservation exists for
  // the operation: nothing is broadcast without one.
  if (result.kind === "held") {
    insist(
      ports.ownerGrant &&
        ownerPostingRefusals.has(result.code) &&
        !(await feeReserved(operation, ports)),
      "publication_result_mismatch",
      503,
    );
    return;
  }
  const actual = await observed(operation, ports);
  insist(
    actual && canonical(actual) === canonical(result),
    "publication_result_mismatch",
    503,
  );
}
