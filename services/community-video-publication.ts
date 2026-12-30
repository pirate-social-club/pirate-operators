import {
  BaseError,
  ContractFunctionRevertedError,
  hexToBytes,
  serializeTransaction,
  TransactionNotFoundError,
  type Hex,
  type Transaction,
} from "viem";
import {
  bytes32,
  canonical,
  CommunityError,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import {
  fetchPublicIpfs,
  readBoundedStream,
  preparePin,
  type PinIntent,
} from "../packages/community/ipfs.ts";
import { hasCacheWriteBackRoom } from "../packages/community-media/room.ts";
import {
  abortableTransport,
  DOWNLOAD_SHARE_BUDGET_MS,
  hasSharedBucketDownload,
  shareBucketDownload,
  sharedDownloadCompletions,
  VERIFIED_R2_TTL_MS,
  verifyPublicIpfsBytes,
  watchVerifiedR2Stream,
} from "./public-ipfs-cache.ts";
import {
  observePublication,
  postsAbi,
  publicationData,
  verifiedPostsHead,
  type FirstPublication,
} from "../packages/community/post-chain.ts";
import {
  closeUnsentVideoCreate,
  executePosting,
  reconcilePosting,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import {
  preparePostingWithReserve,
  requirePayableWithReserve,
} from "./posting-gas-reserve.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import {
  VIDEO_CONSENT,
  type MediaRecord,
  type VideoJournal,
  type VideoOperation,
} from "../packages/community-media/contracts.ts";
import {
  videoManifest,
  verifiedVideo,
} from "../packages/community-media/video-post.ts";
import {
  videoPinRequest,
  type VideoRole,
} from "../packages/community-media/video-pin.ts";
import {
  failedLimit,
  MediaError,
  NO_LIMIT,
  requireMedia,
  terminal,
} from "../packages/community-media/validation.ts";
import {
  earlierPosting,
  finishHideRetirement,
  replaceFailedHide,
  replaceOutdatedHide,
} from "./community-video-hide.ts";
import { createId, finishCreateReplacement, replaceUnsentCreate } from "./community-video-create.ts";
import { outcome, receiptOf, settle, stored, type StoredPost } from "./outdated-publisher-nonce.ts";
import { reconcileWithdrawnVideoCreate } from "./community-video-revert.ts";
import type { CommunityMedia, StoredMedia } from "./community-media.ts";
import { StageTimes } from "./post-timing.ts";
import { executePostingAndLook } from "./posting-receipt.ts";
import { unpaid } from "./posting-steps.ts";

interface DanceHold {
  returnId: string;
  accountId: string;
  wallet: string;
  mediaId: string;
  mediaRevision: number;
  digest: string;
  choiceRevision: number;
  releaseId: string | null;
  granted: boolean;
}

/** Only the member's visibility command can change this marker. Keep its exact
 * bytes for the compare-and-set, including the case of a never-restored clip. */
export async function danceHold(db: D1Database, communityId: string, reviewId: string) {
  const key = `communityReturn:dance:${communityId}:${reviewId}`;
  const row = await db.withSession("first-primary").prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(key).first<{ value: string }>();
  const fence = row
    ? { sql: "EXISTS(SELECT 1 FROM karaoke_state WHERE key=? AND value=?)", values: [key, row.value] }
    : { sql: "NOT EXISTS(SELECT 1 FROM karaoke_state WHERE key=?)", values: [key] };
  if (!row) return { key, fence, hold: null };
  const hold = JSON.parse(row.value) as DanceHold;
  insist(hold && /^[0-9a-f]{64}$/.test(hold.returnId) && typeof hold.granted === "boolean" &&
    Number.isSafeInteger(hold.choiceRevision) && hold.choiceRevision > 0, "community_return_unread", 503);
  return { key, fence, hold };
}

const encode = (value: unknown) => new TextEncoder().encode(canonical(value));

/** Its post may be on its way or public. Missing means an older journal. */
function maybeSent({ videoPost }: MediaRecord) {
  const create: DispatchOperation | undefined = videoPost?.operation;
  return !!videoPost?.transactionHash || (!!create && create.retryAt !== null);
}

async function current(service: CommunityMedia, record: MediaRecord) {
  // A post that may be out is finished. Then the video is as any other that was
  // public when its song was withdrawn or its author blocked: kept, and shown to
  // nobody here. Its nonce would otherwise hold up every post of the community.
  const actor = { accountId: record.accountId },
    sent = maybeSent(record),
    song = await service.usable(record, undefined, sent),
    active = !sent || (await service.ports.active(actor));
  requireMedia(!song.withdrawn || sent, "song_withdrawn", 410);
  requireMedia(
    record.purpose === "public-feed" &&
      record.publicConsent &&
      record.publicationConsent === VIDEO_CONSENT &&
      song.allowsDerivatives !== false &&
      (song.withdrawn || !active || (await service.capability(actor, song)).allowed),
    "media_public_posting_not_permitted",
    403,
  );
  const fresh = await service.ports.repository.get(record.id);
  requireMedia(
    fresh.revision === record.revision && !terminal(fresh),
    "media_state_changed",
    409,
  );
  /** Why nothing new is signed for it. */
  const ended = song.withdrawn ? "song_withdrawn" : active ? undefined : "media_account_inactive";
  return { withdrawn: song.withdrawn, ended };
}

async function changePin(
  service: CommunityMedia,
  posting: PostingPorts,
  journal: VideoJournal,
  role: VideoRole,
  intent: PinIntent,
  bytes?: Uint8Array,
  onSent?: () => void,
) {
  const port = service.ports.video!;
  const request = await videoPinRequest(
    posting.config,
    posting.publisher,
    journal.postId,
    role,
    intent,
    bytes,
  );
  const response = await port.pin(request);
  // 202: the storage has the request and has not confirmed it yet.
  if (response.status === 200 || response.status === 202) onSent?.();
  if (response.status === 503) {
    const refused = (await response.json().catch(() => null)) as {
      state?: unknown;
    } | null;
    if (refused?.state === "refused")
      throw new CommunityError("video_pin_refused", 503);
  }
  insist(response.status === 200, "video_pin_pending", 503);
  const body = (await response.json()) as {
    retained?: PinIntent;
    removed?: boolean;
    kept?: "community_return";
  };
  insist(
    bytes
      ? body.retained && canonical(body.retained) === canonical(intent)
      : body.removed === true || body.kept === "community_return",
    "video_pin_unverified",
    503,
  );
  return body.kept;
}

/** Whether the owner's storage that is in use now has the file of a posted video. */
export async function storageHolds(
  service: CommunityMedia,
  journal: VideoJournal,
  signal: AbortSignal,
): Promise<"held" | "missing" | "unavailable"> {
  try {
    const port = service.ports.video!;
    const { config, publisher } = port.posting();
    const request = await videoPinRequest(
      config, publisher, journal.postId, "video", journal.video, undefined, "held",
    );
    const response = await port.pin(new Request(request, { signal }));
    if (response.status !== 200) return "unavailable";
    const { storage } = (await response.json()) as { storage?: unknown };
    return storage === "held" || storage === "missing" ? storage : "unavailable";
  } catch {
    return "unavailable";
  }
}

// Only an explicit null proves a new journal never crossed the send boundary.
// Missing on older operations means dispatch is possible. A deadline throttles
// identical retries, but its expiry never proves absence for a withdrawal.
type DispatchOperation = VideoOperation & {
  retryAt?: number | null;
  revertedHash?: string;
};
const SEND_RETRY_MS = 120_000;

function planned(
  record: MediaRecord,
  journal: Pick<VideoJournal, "postId" | "authorId">,
  manifest: PinIntent,
  ports: PostingPorts,
): ExternalOperation {
  const request = {
    publication: {
      communityId: record.communityId,
      postId: journal.postId,
      authorId: journal.authorId,
      configurationRevision: ports.config.configurationRevision,
      manifestURI: manifest.uri,
      manifestSha256: manifest.sha256,
    },
  };
  return {
    operation_id: hashJson({
      postId: journal.postId,
      revision: ports.videoRevision,
    }),
    job_id: record.id,
    step: "publication",
    request_json: canonical(request),
    request_hash: hashJson(request),
    prepared_json: null,
    status: "planned",
    provider_id: null,
    result_json: null,
  };
}

async function prepare(
  record: MediaRecord,
  journal: VideoJournal,
  manifest: PinIntent,
  ports: PostingPorts,
) {
  const operation = planned(record, journal, manifest, ports);
  const { operation_id, job_id, request_json, request_hash } = operation;
  return {
    operation_id,
    job_id,
    request_json,
    request_hash,
    prepared_json: canonical(await preparePostingWithReserve(operation, ports)),
    retryAt: null,
  };
}

/** Once an operation exists only the captured signed bytes may be sent.
 * Reconcile an interrupted send before considering the same transaction. */
function operation(input: VideoOperation): ExternalOperation {
  return {
    ...input,
    step: "publication",
    status: "running",
    provider_id: null,
    result_json: null,
  };
}

/** A public video that was signed, and not yet noted as sent, when the copy was
 * made that this site returned from. Its author can have withdrawn it since, so
 * nothing here sends it again. Its row stays as evidence; the mark is beside it. */
interface ReturnedHold {
  key: string;
  /** The exact stored bytes, for the compare-and-set. */
  value: string;
  preparedJson: string;
  /** The publisher's open nonce at the first look after the return. */
  openNonce?: number;
  /** The safe blocks above this one do not have its first revision. */
  searchTo?: number;
}

async function returnedHold(db: D1Database, record: MediaRecord): Promise<ReturnedHold | null> {
  const create: DispatchOperation | undefined = record.videoPost?.operation;
  if (!create || create.retryAt !== null || create.revertedHash || record.videoPost?.transactionHash)
    return null;
  const key = `communityReturn:video:${record.communityId}:${record.id}`;
  const row = await db.withSession("first-primary").prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(key).first<{ value: string }>();
  if (!row) return null;
  const hold = JSON.parse(row.value) as Omit<ReturnedHold, "key" | "value">;
  insist(hold?.preparedJson === create.prepared_json &&
    [hold.openNonce, hold.searchTo].every((n) => n === undefined || Number.isSafeInteger(n)),
    "community_return_video_changed", 503);
  return { ...hold, key, value: row.value };
}

/** Of two looks at once only one is noted. The next look goes on from there. */
const noteHold = (
  db: D1Database,
  { key, value, preparedJson, openNonce, searchTo }: ReturnedHold,
  changes: Pick<ReturnedHold, "openNonce" | "searchTo">,
) =>
  db.prepare("UPDATE karaoke_state SET value=? WHERE key=? AND value=?")
    .bind(JSON.stringify({ preparedJson, openNonce, searchTo, ...changes }), key, value)
    .run();

const SEARCH_BLOCKS = 10_000n;
const SEARCHES_PER_RUN = 20;

/** The transaction that made this post, searched back from the safe block. Those
 * blocks no longer change, so a long search goes on in the next run. */
async function firstRevision(
  { client, db, profile }: PostingPorts,
  hold: ReturnedHold,
  { communityId, postId, authorId }: FirstPublication,
  safe: bigint,
): Promise<Hex | undefined> {
  let to = hold.searchTo === undefined ? safe : BigInt(hold.searchTo);
  for (let page = 0; page < SEARCHES_PER_RUN && to >= profile.deploymentBlock; page++) {
    const start = to - SEARCH_BLOCKS + 1n;
    const from = start > profile.deploymentBlock ? start : profile.deploymentBlock;
    const logs = await client.getLogs({
      address: profile.address,
      event: postsAbi[3],
      args: { communityId, postId, authorId },
      fromBlock: from,
      toBlock: to,
      strict: true,
    });
    const first = logs.filter(({ args }) => args.kind === 1 && args.revision === 1n);
    insist(first.length < 2, "publication_event_missing_or_ambiguous", 503);
    if (first[0]) return first[0].transactionHash;
    to = from - 1n;
  }
  await noteHold(db, hold, { searchTo: to >= profile.deploymentBlock ? Number(to) : undefined });
  return undefined;
}

type ReturnedOutcome =
  /** Not final yet, or not known. Nothing was written about the post. */
  | { kind: "waiting" }
  /** Neither this signature nor one after it can post any more. */
  | { kind: "never" }
  | { kind: "reverted"; hash: Hex }
  /** `hidden`: its removal is there too. `quiet`: no post of the publisher waits,
   * such as that removal. */
  | { kind: "posted"; journal: VideoJournal; hidden: boolean; quiet: boolean };

/** What became of a held video, from safe blocks only. The lost server may have
 * posted these bytes. If another post took their nonce, it signed the same post
 * again for a later one, which this copy does not know. Never signs or sends, and
 * settles the fee only for an end that the network can no longer replace. */
async function returnedOutcome(
  service: CommunityMedia,
  record: MediaRecord,
  hold: ReturnedHold,
  posting: PostingPorts,
): Promise<ReturnedOutcome> {
  const journal = record.videoPost!;
  const copied: DispatchOperation = journal.operation!;
  const op = operation(copied);
  const ports: PostingPorts = {
    ...(journal.configurationRevision < posting.config.configurationRevision
      ? await earlierPosting(service, op, posting)
      : posting),
    videoRevision: 1,
  };
  const { client, config, db, profile } = ports, address = config.publisher;
  const expected = planned(record, journal, journal.manifest, ports);
  insist(
    op.job_id === expected.job_id &&
      op.operation_id === createId(journal) &&
      op.request_json === expected.request_json &&
      op.request_hash === expected.request_hash,
    "video_create_authority_mismatch",
    503,
  );
  const publication: FirstPublication = {
    ...(JSON.parse(op.request_json) as { publication: FirstPublication }).publication,
    videoRevision: 1,
  };
  const signed = async (operation_id: string, prepared_json: string) => {
    const post: StoredPost = {
      kind: "video_create", id: record.id, operation_id, request_hash: op.request_hash, prepared_json,
    };
    const tx = await stored(post, ports);
    insist(tx.from === address && tx.data === publicationData(publication),
      "publication_signed_intent_changed", 503);
    return { post, tx };
  };
  const { post, tx } = await signed(op.operation_id, copied.prepared_json);
  await verifiedPostsHead(client, profile, config);
  const { number: safe } = await client.getBlock({ blockTag: "safe" });
  insist(typeof safe === "bigint", "posts_not_confirmed", 503);
  // Counted before the post is read, so a used nonce has had its effect there.
  const [used, latest, pending] = (await Promise.all(
    (["safe", "latest", "pending"] as const).map((blockTag) =>
      client.getTransactionCount({ address, blockTag })),
  )) as [number, number, number];
  const row = await client.readContract({
    address: profile.address,
    abi: postsAbi,
    functionName: "getPost",
    args: [publication.communityId, publication.postId],
    blockTag: "safe",
  }).catch((error: unknown) => {
    const cause = error instanceof BaseError
      ? error.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    if (cause instanceof ContractFunctionRevertedError && cause.data?.errorName === "UnknownPost")
      return null;
    throw error;
  });
  const end = await outcome(tx, ports, safe);
  if (!row) {
    if (end) {
      if (!end.refused) return { kind: "waiting" };
      await settle(post, tx, ports, end.cost);
      return { kind: "reverted", hash: tx.hash };
    }
    // The lost server signed for the nonce that was open then, so for none above
    // the one that is open now. Once a safe block is past that, whatever it signed
    // is on the chain or never can be.
    if (hold.openNonce === undefined) {
      await noteHold(db, hold, { openNonce: Math.max(latest, tx.nonce) });
      return { kind: "waiting" };
    }
    if (used <= hold.openNonce || (await receiptOf(ports, tx.hash))) return { kind: "waiting" };
    const seen = await client.getTransaction({ hash: tx.hash }).then(() => true, (error: unknown) => {
      if (error instanceof TransactionNotFoundError) return false;
      throw error;
    });
    if (seen) return { kind: "waiting" };
    await settle(post, tx, ports, 0n);
    return { kind: "never" };
  }
  // The contract keeps the author and the kind. Only this publisher writes a
  // second revision of a video, and that one is always its removal.
  insist(
    row.kind === 1 && row.authorId === journal.authorId &&
      (row.revision > 1n ||
        (row.configurationRevision === BigInt(journal.configurationRevision) &&
          row.manifestURI === journal.manifest.uri &&
          row.manifestSha256 === journal.manifest.sha256)),
    "existing_post_conflict",
    503,
  );
  const mined = !!end && !end.refused;
  const hash = mined ? tx.hash : await firstRevision(ports, hold, publication, safe);
  if (!hash || (!mined && hash === tx.hash)) return { kind: "waiting" };
  const posted = await observePublication(client, profile, config, hash, address, publication);
  if (!posted || BigInt(posted.blockNumber) > safe) return { kind: "waiting" };
  let known: VideoJournal = { ...journal, transactionHash: hash };
  if (!mined) {
    // Keep the successor as the lost server did. The chain has its signature,
    // and only the exact signed bytes give this hash.
    const raw = (await client.getTransaction({ hash })) as Transaction;
    insist(raw.type === "legacy", "publication_transaction_mismatch", 503);
    const { nonce, gas, gasPrice, to, value, input, r, s, v } = raw;
    const operation_id = createId({ ...journal, unsentCreate: copied });
    const prepared_json = canonical({
      replay: {
        kind: "same_signed_transaction",
        signedTransaction: serializeTransaction(
          { type: "legacy", chainId: 6343, nonce, gas, gasPrice, to, value, data: input },
          { r, s, v },
        ),
        transactionHash: hash,
      },
      payload: { maximumFee: (gas * gasPrice).toString(), nonceGuard: true },
    });
    const successor = await signed(operation_id, prepared_json);
    insist(successor.tx.nonce > tx.nonce, "publication_transaction_mismatch", 503);
    known = {
      ...known,
      operation: { ...copied, operation_id, prepared_json },
      ...(end ? {} : { unsentCreate: copied }),
    };
  }
  await settle(post, tx, ports, end?.cost ?? 0n);
  return { kind: "posted", journal: known, hidden: row.revision > 1n, quiet: latest === pending };
}

async function dispatch(
  service: CommunityMedia,
  record: MediaRecord,
  ports: PostingPorts,
  onDispatchWrite?: () => void,
) {
  const key = ports.videoRevision === 1 ? "operation" : "hide";
  const journal = record.videoPost!;
  const input: DispatchOperation = journal[key]!;
  const op = operation(input);
  if (input.retryAt !== null) {
    const prior = await reconcilePosting(op, ports);
    if (prior.kind === "confirmed")
      return { record, transactionHash: bytes32(prior.providerId) };
    insist(
      prior.kind === "absent" && (input.retryAt ?? 0) <= service.ports.now(),
      "video_transaction_pending",
      503,
    );
  }
  const sending: PostingPorts = {
    ...ports,
    async beforeBroadcast(operation) {
      await ports.beforeBroadcast?.(operation);
      // Race withdrawal and other deliveries on this exact media revision.
      // The winner records possible dispatch before transport can see bytes.
      const retryAt = service.ports.now() + SEND_RETRY_MS;
      onDispatchWrite?.();
      record = await service.ports.repository.save(record, {
        videoPost: { ...journal, [key]: { ...input, retryAt } },
        ...(key === "operation" && unpaid(record.error) ? { error: undefined } : {}),
      });
    },
  };
  // Nobody waits on the page for a removal, so the sweep looks for its receipt.
  const result =
    ports.videoRevision === 1
      ? await executePostingAndLook(op, sending, service.ports.receiptPause)
      : await executePosting(op, sending);
  insist(result.kind === "confirmed", "video_transaction_pending", 503);
  return { record, transactionHash: bytes32(result.providerId) };
}

function videoPosting(
  service: CommunityMedia,
  record: () => MediaRecord,
  revision: 1 | 2,
): PostingPorts {
  const base = service.ports.video!.posting();
  insist(
    base.ownerGrant && base.config.communityId === record().communityId,
    "video_publisher_unavailable",
    503,
  );
  return {
    ...base,
    videoRevision: revision,
    hideSource: revision === 2 ? record().videoPost : undefined,
    // The canonical backing song has already passed the catalogue. Every
    // video send revalidates that exact song, active member and media CAS.
    catalogBeforeBroadcast: async () => {
      if (revision === 1) await current(service, record());
      else insist(terminal(record()), "video_hide_not_authorized", 403);
    },
    beforeBroadcast: async (op) => {
      await base.beforeBroadcast?.(op);
      if (revision === 1) await current(service, record());
      else
        insist(
          terminal(await service.ports.repository.get(record().id)),
          "video_hide_not_authorized",
          403,
        );
    },
  };
}

/** The longest rest of a video that is refused at its turn again and again. */
const LONGEST_REST_MS = 3_600_000;
/** What one run did with the day's places in the owner's storage. */
interface StoragePlace {
  record: MediaRecord;
  /** Which videos may take a place now, for one that has none. */
  turn?: ReturnType<CommunityMedia["ports"]["repository"]["storageTurn"]>;
  taken?: true;
  sent?: true;
}

export async function publishVideo(
  service: CommunityMedia,
  record: MediaRecord,
  times = new StageTimes(),
) {
  const place: StoragePlace = { record };
  try {
    await publishInTurn(service, record, times, place);
  } catch (error) {
    await leaveTurn(service, record, place).catch(() => {});
    throw error;
  }
}

/** A place counts only for what was sent. Whatever refused a waiting video at
 * its turn, it goes behind the others and rests longer each time. */
async function leaveTurn(
  service: CommunityMedia,
  before: MediaRecord,
  { record, turn, taken, sent }: StoragePlace,
) {
  const { repository, now } = service.ports;
  if (!turn || sent) return;
  const waited = before.waitingSince !== undefined;
  // Another took the last place first. That is no refusal, so it stays in front.
  if (!taken && (!waited || !(await repository.allowed(turn)))) return;
  const missedTurns = (before.missedTurns ?? 0) + 1;
  await repository.save(record, {
    storedAt: undefined,
    ...(waited
      ? {
          missedTurns,
          waitingSince: now() + Math.min(LONGEST_REST_MS, 60_000 * 2 ** Math.min(10, missedTurns - 1)),
          error: "media_waiting_for_storage",
        }
      : {}),
  });
}

async function publishInTurn(
  service: CommunityMedia,
  record: MediaRecord,
  times: StageTimes,
  place: StoragePlace,
) {
  const { repository, video, bucket } = service.ports;
  requireMedia(
    video &&
      record.state === "publishing" &&
      record.renditionKey &&
      record.rendition,
    "media_publication_unavailable",
    503,
  );
  let journal = record.videoPost;
  // Media recovery runs before Dance reconciliation. A copied winner can
  // already have an operation, but permission to send it was not copied.
  if (record.requestId.startsWith("dance-release:")) {
    const reviewId = bytes32(record.requestId.split(":")[1]);
    const { hold } = await danceHold(repository.db, record.communityId, reviewId);
    if (hold) {
      insist(hold.accountId === record.accountId && hold.digest === "0x" + record.recordingSha256 &&
        (hold.releaseId === null || hold.releaseId === record.id), "community_return_dance_changed", 503);
      if (!hold.granted && !journal?.transactionHash) {
        const sent: DispatchOperation | undefined = journal?.operation;
        if (!journal || !sent || sent.retryAt === null) return;
        const observed = await reconcilePosting(operation(sent), videoPosting(service, () => record, 1));
        if (observed.kind !== "confirmed") return;
        journal = { ...journal, transactionHash: bytes32(observed.providerId) };
      }
    }
  }
  const posting = videoPosting(service, () => record, 1),
    config = posting.config;
  const held = await returnedHold(repository.db, record);
  if (held) {
    await finishCreateReplacement(record, posting);
    const found = await returnedOutcome(service, record, held, posting);
    if (found.kind === "waiting") return;
    if (found.kind !== "posted") {
      const ended: Partial<StoredMedia> = {
        ...failedLimit(record, service.ports.now()),
        state: "failed",
        waitingSince: undefined,
        error: "media_public_consent_required",
        returnError: "media_public_consent_required",
      };
      if (found.kind === "reverted") {
        const refused: DispatchOperation = { ...journal!.operation!, revertedHash: found.hash };
        ended.videoPost = { ...journal!, operation: refused };
      }
      await repository.save(record, ended);
      return;
    }
    if (found.hidden) {
      // It was taken down before the return. Only its files are left to remove.
      await repository.save(record, {
        state: "withdrawn",
        erasePending: true,
        removedAt: service.ports.now(),
        waitingSince: undefined,
        error: undefined,
        videoPost: { ...found.journal, hiddenBefore: true },
      });
      return;
    }
    if (!found.quiet) return;
    // Saved only with the ready state below. A removal that no safe block has yet
    // makes the check there refuse, and the next run then looks at all of it again.
    journal = found.journal;
    record = { ...record, videoPost: journal };
  }
  if (
    journal &&
    !journal.transactionHash &&
    journal.configurationRevision < config.configurationRevision
  ) {
    // The contract refuses it now, so nothing here may send it. Bytes that may
    // be out are freeOutdatedNonce's to finish. Without them it simply ends.
    const signed: DispatchOperation | undefined = journal.operation;
    insist(!signed || signed.retryAt === null, "video_transaction_pending", 503);
    await repository.save(record, {
      state: "expired",
      erasePending: true,
      error: "publication_configuration_outdated",
    });
    return;
  }
  // Every new video costs the community's owner storage. Over the day's number
  // it keeps its place here and goes later, oldest first.
  const turn = journal?.operation || record.storedAt !== undefined
    ? undefined
    : repository.storageTurn(record, service.ports.now(), await service.places());
  place.turn = turn;
  if (turn && !(await repository.allowed(turn))) {
    if (record.waitingSince === undefined)
      await repository.save(record, {
        waitingSince: service.ports.now(),
        error: "media_waiting_for_storage",
      });
    return;
  }
  const { ended } = await current(service, record);
  if (!journal?.operation && !journal?.transactionHash) {
    // The record can have been replaced since the start, so its file is checked again.
    requireMedia(
      record.renditionKey && record.rendition,
      "media_publication_unavailable",
      503,
    );
    const object = await bucket.get(record.renditionKey);
    requireMedia(
      object && object.size === record.rendition.bytes,
      "media_rendition_missing",
      503,
    );
    const bytes = new Uint8Array(await object.arrayBuffer());
    const intent = await preparePin(bytes, "video/mp4");
    requireMedia(
      intent.sha256 === "0x" + record.rendition.sha256,
      "media_rendition_mismatch",
      422,
    );
    const authorId = bytes32(
      await repository.db
        .prepare("SELECT author_id FROM community_accounts WHERE account_id=?")
        .bind(record.accountId)
        .first("author_id"),
    );
    const identity = {
      authorId,
      postId: hashJson({
        schema: "pirate.video-id/1",
        communityId: record.communityId,
        mediaId: record.id,
      }),
      configurationRevision: config.configurationRevision,
      video: intent,
    };
    const content = encode(videoManifest(record, config, identity));
    const manifest = await preparePin(content, "application/json");
    // The community pays to store a video. With too little in the wallet for its
    // post nothing is stored, and the sweep asks again until it is refilled.
    await requirePayableWithReserve(planned(record, identity, manifest, posting), posting);
    if (!journal || turn) {
      journal ??= { ...identity, manifest };
      record = await repository.save(
        record,
        {
          videoPost: journal,
          storedAt: service.ports.now(),
          waitingSince: undefined,
          ...(record.waitingSince !== undefined || unpaid(record.error) ? { error: undefined } : {}),
        },
        turn,
      );
      place.record = record;
      place.taken = true;
    } else if (unpaid(record.error)) {
      record = await repository.save(record, { error: undefined });
    }
    insist(
      canonical(journal) === canonical({ ...identity, manifest }),
      "video_intent_changed",
      409,
    );
    const pinned = journal;
    await current(service, record);
    await times.measure("pin_video", () =>
      changePin(service, posting, pinned, "video", intent, bytes, () => {
        place.sent = true;
      }));
    await current(service, record);
    await times.measure("pin_manifest", () =>
      changePin(service, posting, pinned, "manifest", manifest, content));
    await current(service, record);
    journal = {
      ...journal,
      operation: await prepare(record, journal, manifest, posting),
    };
    record = await repository.save(record, {
      videoPost: journal,
      publishingStartedAt: service.ports.now(),
    });
  }
  // freeOutdatedNonce found the receipt of a post signed for an earlier
  // configuration. It is only checked and shown, never sent.
  if (!journal.transactionHash) {
    await finishCreateReplacement(record, posting);
    let mayReplace = true;
    const send = (sending: MediaRecord) =>
      times.measure("publication", () =>
        dispatch(service, sending, posting, () => { mayReplace = false; }));
    const sent = await send(record).catch(async (error: unknown) => {
      // Once a send was noted, only a later run may judge it.
      if (!mayReplace) throw error;
      // Nothing new is signed for a withdrawn song or a blocked author. What was
      // sent may have failed or lost its nonce, and endUnpostable finds out which.
      if (ended) {
        if (error instanceof CommunityError && error.code === "publication_reverted") throw error;
        throw new CommunityError(ended, 410);
      }
      record = await replaceUnsentCreate(service, record, posting, error);
      await finishCreateReplacement(record, posting);
      return send(record);
    });
    record = sent.record;
    journal = { ...record.videoPost!, transactionHash: sent.transactionHash };
  }
  const published = { ...record, videoPost: journal };
  await times.measure("verify", () =>
    verifiedVideo(published, config, video.reads, service.ports.song));
  await current(service, record);
  // A signed, confirmed publication can resume without the source. Never
  // retain the original recording for the life of a public post.
  if (record.sourceKey) await bucket.delete(record.sourceKey);
  if (record.danceIntent === "new_choreography")
    journal = { ...journal, routinePending: true };
  const ready = await repository.save(record, {
    state: "ready",
    sourceKey: undefined,
    videoPost: journal,
    readyAt: service.ports.now(),
    expiresAt: NO_LIMIT,
    error: undefined,
  });
  if (journal.routinePending) await projectVideoRoutine(service, ready);
}

/** Ends a video that cannot be posted, with its reason: its song was withdrawn or
 * its author blocked before anything was sent, or the chain refused its post. The
 * fee is settled before the state is saved, so after a stop the next run does both.
 * False while its post may still be public. */
export async function endUnpostable(
  service: CommunityMedia,
  record: MediaRecord,
  reason: string,
): Promise<boolean> {
  const reverted = reason === "publication_reverted";
  if (!reverted && reason !== "song_withdrawn" && reason !== "media_account_inactive") return false;
  const { repository } = service.ports;
  let journal = record.videoPost;
  if (journal?.transactionHash) return false;
  if (journal?.operation) {
    if (await returnedHold(repository.db, record)) return false;
    const posting = videoPosting(service, () => record, 1),
      create: DispatchOperation = journal.operation;
    // A delivery that is about to send this must lose its last write first.
    record = await repository.save(record, {});
    await finishCreateReplacement(record, posting);
    const ended: DispatchOperation = { ...create };
    if (await closeUnsentVideoCreate(operation(create), posting, create.retryAt))
      ended.retryAt = null;
    else {
      if (!reverted) return false;
      const { revertedHash } = await reconcileWithdrawnVideoCreate(record, operation(create), posting);
      if (!revertedHash) return false;
      ended.revertedHash = revertedHash;
    }
    journal = { ...journal, operation: ended };
  } else if (reverted) return false;
  await repository.save(record, {
    ...failedLimit(record, service.ports.now()),
    state: "failed",
    waitingSince: undefined,
    error: reason,
    ...(journal ? { videoPost: journal } : {}),
  });
  return true;
}

// A failed selection or reference registration must not publish a second post.
export async function projectVideoRoutine(
  service: CommunityMedia,
  ready: MediaRecord,
) {
  const { video, onRoutineReady, repository, song } = service.ports;
  requireMedia(
    video &&
      onRoutineReady &&
      ready.state === "ready" &&
      ready.videoPost?.routinePending &&
      ready.danceIntent === "new_choreography",
    "dance_routine_projection_unavailable",
    503,
  );
  await verifiedVideo(
    ready,
    await video.currentConfiguration(),
    video.reads,
    song,
  );
  // Registering costs a fee, and nobody can dance to a withdrawn song.
  const { withdrawn } = await current(service, ready);
  if (!withdrawn) await onRoutineReady(ready);
  await repository.save(ready, {
    videoPost: { ...ready.videoPost, routinePending: false },
  });
}

/** Withdrawal immediately closes local access. Never broadcast an unseen
 * creation to remove it. Observe any in-flight transaction before hiding. */
/** Nothing is left to do for the post of a withdrawn video. */
export function videoRemoved({ videoPost: journal }: MediaRecord) {
  if (!journal) return true;
  const create: DispatchOperation | undefined = journal.operation,
    mayHaveSent = create && create.retryAt !== null;
  return !!(journal.removed || journal.kept) && (!mayHaveSent || !!journal.hide || !!journal.hiddenBefore || !!create.revertedHash);
}

export async function removeVideo(
  service: CommunityMedia,
  record: MediaRecord,
) {
  const files: FileOutcome = {};
  try {
    return await hideVideo(service, record, files);
  } catch (error) {
    if (!(error instanceof CommunityError && error.code === "video_already_hidden")) throw error;
    insist(files.done, "video_unpin_pending", 503);
  }
  // The removal went out from another copy of this site. Once a safe block has
  // it, nothing more is signed.
  const { client, config, profile } = service.ports.video!.posting(),
    current = await service.ports.repository.get(record.id),
    journal = current.videoPost!,
    { revision } = await client.readContract({
      address: profile.address, abi: postsAbi, functionName: "getPost",
      args: [config.communityId, journal.postId], blockTag: "safe",
    });
  insist(terminal(current) && revision >= 2n, "video_transaction_pending", 503);
  return service.ports.repository.save(current, {
    videoPost: { ...journal, ...files.done, hiddenBefore: true },
  });
}

type FileOutcome = { done?: { removed: true } | { kept: "community_return" } };

async function hideVideo(service: CommunityMedia, record: MediaRecord, files: FileOutcome) {
  const { repository, video } = service.ports;
  let journal = record.videoPost;
  if (!journal) return record;
  const create: DispatchOperation | undefined = journal.operation;
  if (videoRemoved(record)) return record;
  requireMedia(video && terminal(record), "media_publication_unavailable", 503);
  // Older sweeps could close erasure on a temporarily absent signed create.
  if (journal.removed) {
    journal = { ...journal, removed: false };
    record = await repository.save(record, { videoPost: journal });
  }
  const posting = videoPosting(service, () => record, 2);
  // Close pin access even if confirmation or funding for the hide is delayed.
  const removals = await Promise.allSettled([
    changePin(service, posting, journal, "video", journal.video),
    changePin(service, posting, journal, "manifest", journal.manifest),
  ]);
  if (removals.every(result => result.status === "fulfilled"))
    files.done = removals.some(result => result.status === "fulfilled" && result.value === "community_return")
      ? { kept: "community_return" } : { removed: true };
  await finishCreateReplacement(record, posting);
  const held = await returnedHold(repository.db, record);
  if (held) {
    const found = await returnedOutcome(service, record, held, posting);
    insist(found.kind !== "waiting", "video_transaction_pending", 503);
    if (found.kind === "posted")
      journal = { ...found.journal, ...(found.hidden ? { hiddenBefore: true as const } : {}) };
    else if (found.kind === "reverted") {
      const refused: DispatchOperation = { ...create!, revertedHash: found.hash };
      journal = { ...journal, operation: refused };
    }
  } else if (!journal.transactionHash && create && !create.revertedHash) {
    const op = operation(create);
    const createPorts = {
      ...(journal.configurationRevision < posting.config.configurationRevision
        ? await earlierPosting(service, op, posting)
        : posting),
      videoRevision: 1 as const,
    };
    if (await closeUnsentVideoCreate(op, createPorts, create.retryAt)) {
      // Keep the original signed identity. Only the dispatch evidence changes.
      const unsent: DispatchOperation = { ...create, retryAt: null };
      journal = { ...journal, operation: unsent };
    } else {
      const result = await reconcileWithdrawnVideoCreate(
        record,
        op,
        createPorts,
      );
      if (result.revertedHash) {
        const failed: DispatchOperation = {
          ...create,
          revertedHash: result.revertedHash,
        };
        journal = { ...journal, operation: failed };
      } else {
        journal = { ...journal, transactionHash: result.transactionHash };
      }
    }
  }
  if (journal.transactionHash && !journal.hiddenBefore) {
    let mayReplace = !!journal.hide;
    if (!journal.hide) {
      const bytes = encode(
        videoManifest(record, posting.config, journal, true),
      );
      const hidden = await preparePin(bytes, "application/json");
      await changePin(service, posting, journal, "hidden", hidden, bytes);
      const hide = await prepare(record, journal, hidden, posting);
      journal = { ...journal, hide };
      record = await repository.save(record, { videoPost: journal });
    }
    await finishHideRetirement(record, posting);
    const { publication } = JSON.parse(record.videoPost!.hide!.request_json) as {
      publication: { configurationRevision: number };
    };
    if (publication.configurationRevision !== posting.config.configurationRevision) {
      const replaced = await replaceOutdatedHide(
        service,
        record,
        operation(record.videoPost!.hide!),
        posting,
        async (hidden, bytes) => { await changePin(service, posting, record.videoPost!, "hidden", hidden, bytes); },
      );
      record = replaced.record;
      if (replaced.transactionHash) {
        insist(files.done, "video_unpin_pending", 503);
        const { hideOutdated: _, ...finished } = record.videoPost!;
        return repository.save(record, { videoPost: { ...finished, ...files.done } });
      }
      mayReplace = false;
      await finishHideRetirement(record, posting);
    }
    try {
      const sent = await dispatch(service, record, posting, () => {
        // The retry marker may commit even if its reply is lost. Only a
        // later sweep may inspect the new revision and replace that attempt.
        mayReplace = false;
      });
      record = sent.record;
    } catch (error) {
      if (!record.videoPost?.hide || !create || !mayReplace) throw error;
      record = await replaceFailedHide(
        service,
        record,
        operation(record.videoPost.hide),
        posting,
        error,
      );
      await finishHideRetirement(record, posting);
      record = (await dispatch(service, record, posting)).record;
    }
    journal = record.videoPost!;
  }
  insist(files.done, "video_unpin_pending", 503);
  return repository.save(record, { videoPost: { ...journal, ...files.done } });
}

/** When a video that was just restored or not confirmed may be tried again. */
export const PINNED_RETRY_MS = 24 * 60 * 60_000;
const nextTrim = new Map<string, number>();
export const videoTrimAt = (id: string) => nextTrim.get(id) ?? 0;
export const deferVideoTrim = (id: string, until: number) => {
  nextTrim.set(id, until);
};
export const clearVideoTrim = (id: string) => {
  nextTrim.delete(id);
};

interface VerifiedLocalVideo {
  readonly etag: string;
  readonly version?: string;
  readonly uri: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly verifiedAt: number;
}
// Keyed per R2Bucket instance so distinct test fixtures never share verification state.
const verifiedLocalVideos = new WeakMap<R2Bucket, Map<string, VerifiedLocalVideo>>();
const VERIFIED_LOCAL_VIDEO_LIMIT = 512;

function bucketVerifiedVideos(bucket: R2Bucket) {
  let map = verifiedLocalVideos.get(bucket);
  if (!map) {
    map = new Map();
    verifiedLocalVideos.set(bucket, map);
  }
  return map;
}

function rememberVerifiedLocalVideo(
  bucket: R2Bucket,
  key: string,
  entry: VerifiedLocalVideo,
) {
  const map = bucketVerifiedVideos(bucket);
  map.delete(key);
  map.set(key, entry);
  while (map.size > VERIFIED_LOCAL_VIDEO_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Ends a warm local R2 verification entry immediately when a video file is dropped from disk. */
export function forgetVerifiedLocalVideo(bucket: R2Bucket, key: string) {
  verifiedLocalVideos.get(bucket)?.delete(key);
}

async function verifiedLocalVideo(
  bucket: R2Bucket,
  key: string,
  intent: Awaited<ReturnType<typeof verifiedVideo>>,
): Promise<
  | {
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly etag?: string;
      readonly version?: string;
    }
  | undefined
> {
  try {
    const object = await bucket.get(key);
    if (!object) return undefined;
    const matchedSize = object.size === intent.byteLength;
    const bytes = await readBoundedStream(object.body, intent.byteLength);
    await verifyPublicIpfsBytes(
      intent.uri,
      intent.sha256,
      intent.byteLength,
      bytes,
    );
    if (bytes.length !== intent.byteLength) return undefined;
    return {
      bytes,
      etag: matchedSize ? object.etag : undefined,
      version: matchedSize ? object.version : undefined,
    };
  } catch {
    return undefined;
  }
}

const DEFINITIVE_VIDEO_CODES = new Set([
  "video_post_unavailable",
  "video_post_missing",
  "video_song_changed",
  "video_manifest_invalid",
]);
const isDefinitiveRefusal = (error: unknown) =>
  (error instanceof MediaError || error instanceof CommunityError) &&
  (error.status === 404 ||
    error.status === 409 ||
    error.status === 410 ||
    DEFINITIVE_VIDEO_CODES.has(error.code));

/** Keeps a fetched published copy again only while at least 5 GiB + 256 MiB +
 * file size remain for uploads and one fresh chain check confirms the clip is
 * still public and active. Any withdrawal, revocation, expiry, author block,
 * song withdrawal or on-chain hide prevents retention and cleans up a racing
 * write immediately. */
async function restoreLocalVideo(
  service: CommunityMedia,
  record: MediaRecord,
  intent: Awaited<ReturnType<typeof verifiedVideo>>,
  key: string,
  bytes: Uint8Array,
) {
  if (
    record.purpose !== "public-feed" ||
    record.publicationConsent !== VIDEO_CONSENT ||
    !record.videoPost?.transactionHash
  ) {
    return;
  }
  if (!(await hasCacheWriteBackRoom(service.ports.room, bytes.byteLength))) {
    return;
  }
  let allowed = false;
  try {
    const fresh = await service.verifyFreshPublicClip(record.id);
    allowed =
      fresh.record.revision === record.revision &&
      fresh.record.state === "ready" &&
      fresh.record.renditionKey === key &&
      fresh.published.uri === intent.uri &&
      fresh.published.sha256 === intent.sha256 &&
      fresh.published.byteLength === intent.byteLength;
  } catch (error) {
    if (isDefinitiveRefusal(error)) throw error;
    return;
  }
  if (!allowed) return;
  let stored: Awaited<ReturnType<typeof service.ports.bucket.put>>;
  try {
    forgetVerifiedLocalVideo(service.ports.bucket, key);
    stored = await service.ports.bucket.put(key, new Uint8Array(bytes), {
      sha256: hexToBytes(intent.sha256),
      httpMetadata: { contentType: "video/mp4" },
    });
  } catch {
    return;
  }
  let keep = false;
  let restoredRow = false;
  let refusal: unknown;
  try {
    restoredRow = await service.ports.repository.noteRestored(
      record,
      service.ports.now(),
    );
    if (restoredRow) {
      const local = await service.verifyLocalPublicClip(record.id);
      keep =
        local.revision === record.revision &&
        local.state === "ready" &&
        local.renditionKey === key;
    }
  } catch (error) {
    if (isDefinitiveRefusal(error)) refusal = error;
    keep = false;
  }
  if (!keep) {
    forgetVerifiedLocalVideo(service.ports.bucket, key);
    await service.ports.bucket.delete(key).catch(() => {});
    forgetVerifiedLocalVideo(service.ports.bucket, key);
    if (restoredRow && record.renditionTrimmed)
      await service.ports.repository.noteTrimmed(record).catch(() => {});
    if (refusal) throw refusal;
    return;
  }
  if (stored?.etag && stored.size === intent.byteLength) {
    rememberVerifiedLocalVideo(service.ports.bucket, key, {
      etag: stored.etag,
      version: stored.version,
      uri: intent.uri,
      sha256: intent.sha256,
      byteLength: intent.byteLength,
      verifiedAt: service.ports.now(),
    });
  }
  deferVideoTrim(record.id, service.ports.now() + PINNED_RETRY_MS);
}

async function resolvedVideoBytes(
  service: CommunityMedia,
  record: MediaRecord,
  intent: Awaited<ReturnType<typeof verifiedVideo>>,
): Promise<Uint8Array<ArrayBuffer>> {
  const video = service.ports.video;
  requireMedia(video, "media_publication_unavailable", 503);
  const key = record.renditionKey;
  requireMedia(key, "media_not_ready", 409);
  const bucket = service.ports.bucket;
  const shareKey = `video:${key}\n${intent.uri}\n${intent.sha256}\n${intent.byteLength}`;
  const rememberLocal = (
    local: NonNullable<Awaited<ReturnType<typeof verifiedLocalVideo>>>,
  ) => {
    if (local.etag) {
      rememberVerifiedLocalVideo(bucket, key, {
        etag: local.etag,
        version: local.version,
        uri: intent.uri,
        sha256: intent.sha256,
        byteLength: intent.byteLength,
        verifiedAt: service.ports.now(),
      });
    }
    return local.bytes;
  };
  const before = sharedDownloadCompletions();
  let checkedLocal = false;
  if (!hasSharedBucketDownload(bucket, shareKey)) {
    const local = await verifiedLocalVideo(bucket, key, intent);
    if (local) return rememberLocal(local);
    checkedLocal = true;
  }
  const resolved = await shareBucketDownload<{
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly remote: boolean;
  }>({
    bucket,
    key: shareKey,
    budgetMs: DOWNLOAD_SHARE_BUDGET_MS,
    waitUntil: service.ports.background,
    read: async (budgetMs, signal) => {
      if (!checkedLocal || sharedDownloadCompletions() !== before) {
        const local = await verifiedLocalVideo(bucket, key, intent);
        if (local) return { bytes: rememberLocal(local), remote: false };
      }
      const { bytes } = await fetchPublicIpfs(
        intent.uri,
        intent.sha256,
        intent.byteLength,
        abortableTransport(video.reads.transport, signal),
        undefined,
        Date.now() + budgetMs,
      );
      requireMedia(
        bytes.length === intent.byteLength,
        "media_rendition_mismatch",
        503,
      );
      return { bytes, remote: true };
    },
    after: async (result) => {
      if (result.remote) {
        await restoreLocalVideo(service, record, intent, key, result.bytes);
      }
    },
  });
  return resolved.bytes;
}

export type PublicVideoRangeResult =
  | { readonly kind: "head" }
  | {
      readonly kind: "stream";
      readonly body: NonNullable<Awaited<ReturnType<R2Bucket["get"]>>>["body"];
    }
  | { readonly kind: "bytes"; readonly bytes: Uint8Array };

/** Stream a verified published video range directly from local R2 once its
 * exact (key, etag, version, uri, sha256, byteLength) has been cryptographically
 * proved in this process, avoiding full-MP4 RAM reads and 3x pure-JS SHA-256 on
 * every HTTP Range request and HEAD probe. */
export async function publicVideoRange(
  service: CommunityMedia,
  record: MediaRecord,
  intent: Awaited<ReturnType<typeof verifiedVideo>>,
  range: { readonly start: number; readonly end: number },
  method: "GET" | "HEAD",
): Promise<PublicVideoRangeResult> {
  const video = service.ports.video;
  requireMedia(video, "media_publication_unavailable", 503);
  const key = record.renditionKey;
  requireMedia(key, "media_not_ready", 409);
  const bucket = service.ports.bucket;
  const nowMs = service.ports.now();
  const known = bucketVerifiedVideos(bucket).get(key);
  if (
    known &&
    known.uri === intent.uri &&
    known.sha256 === intent.sha256 &&
    known.byteLength === intent.byteLength &&
    nowMs >= known.verifiedAt &&
    nowMs - known.verifiedAt < VERIFIED_R2_TTL_MS
  ) {
    try {
      if (method === "HEAD") {
        const head = await bucket.head(key);
        if (
          head &&
          head.etag === known.etag &&
          head.version === known.version &&
          head.size === intent.byteLength
        ) {
          return { kind: "head" };
        }
      } else {
        const expectedBytes = range.end - range.start + 1;
        const object = await bucket.get(key, {
          range: { offset: range.start, length: expectedBytes },
        });
        if (object) {
          if (
            object.etag === known.etag &&
            object.version === known.version &&
            object.size === intent.byteLength
          ) {
            return {
              kind: "stream",
              body: watchVerifiedR2Stream(object.body, expectedBytes, () => {
                const currentEntry = bucketVerifiedVideos(bucket).get(key);
                if (currentEntry === known) bucketVerifiedVideos(bucket).delete(key);
              }) as unknown as NonNullable<Awaited<ReturnType<R2Bucket["get"]>>>["body"],
            };
          }
          await object.body.cancel().catch(() => {});
        }
      }
    } catch {
      // Fall through to verified IPFS fetch when local storage errors on a warm lookup.
    }
    bucketVerifiedVideos(bucket).delete(key);
  } else if (known) {
    bucketVerifiedVideos(bucket).delete(key);
  }
  const bytes = await resolvedVideoBytes(service, record, intent);
  return method === "HEAD" ? { kind: "head" } : { kind: "bytes", bytes };
}

/** The create transaction may have reached the chain. Until its retry deadline
 * passes, publishVideo can only observe it, so looking again sends nothing. */
export function videoAwaitsReceipt(record: MediaRecord, now: number) {
  const create: DispatchOperation | undefined = record.videoPost?.operation;
  return (
    record.state === "publishing" &&
    typeof create?.retryAt === "number" &&
    create.retryAt > now
  );
}
