import {
  bytes32,
  canonical,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import {
  fetchPublicIpfs,
  preparePin,
  type PinIntent,
} from "../packages/community/ipfs.ts";
import {
  executePosting,
  preparePosting,
  reconcilePosting,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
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
  requireMedia,
  terminal,
} from "../packages/community-media/validation.ts";
import type { CommunityMedia } from "./community-media.ts";

const encode = (value: unknown) => new TextEncoder().encode(canonical(value));

async function current(service: CommunityMedia, record: MediaRecord) {
  const song = await service.usable(record);
  requireMedia(
    record.purpose === "public-feed" &&
      record.publicConsent &&
      record.publicationConsent === VIDEO_CONSENT &&
      song.allowsDerivatives !== false &&
      (await service.capability({ accountId: record.accountId }, song)).allowed,
    "media_public_posting_not_permitted",
    403,
  );
  const fresh = await service.ports.repository.get(record.id);
  requireMedia(
    fresh.revision === record.revision && !terminal(fresh),
    "media_state_changed",
    409,
  );
}

async function changePin(
  service: CommunityMedia,
  posting: PostingPorts,
  journal: VideoJournal,
  role: VideoRole,
  intent: PinIntent,
  bytes?: Uint8Array,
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
  insist(response.status === 200, "video_pin_pending", 503);
  const body = (await response.json()) as {
    retained?: PinIntent;
    removed?: boolean;
  };
  insist(
    bytes
      ? body.retained && canonical(body.retained) === canonical(intent)
      : body.removed === true,
    "video_pin_unverified",
    503,
  );
}

async function prepare(
  record: MediaRecord,
  journal: VideoJournal,
  manifest: PinIntent,
  ports: PostingPorts,
) {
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
  const operation: ExternalOperation = {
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
  const { operation_id, job_id, request_json, request_hash } = operation;
  return {
    operation_id,
    job_id,
    request_json,
    request_hash,
    prepared_json: canonical(await preparePosting(operation, ports)),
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

async function dispatch(
  input: VideoOperation,
  ports: PostingPorts,
  first: boolean,
) {
  const op = operation(input);
  const prior = first ? null : await reconcilePosting(op, ports);
  const result =
    !prior || prior.kind === "absent" ? await executePosting(op, ports) : prior;
  insist(result.kind === "confirmed", "video_transaction_pending", 503);
  return bytes32(result.providerId);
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

export async function publishVideo(
  service: CommunityMedia,
  record: MediaRecord,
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
  const posting = videoPosting(service, () => record, 1),
    config = posting.config;
  await current(service, record);
  let journal = record.videoPost;
  const first = !journal?.operation;
  if (!journal?.operation) {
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
    if (!journal) {
      journal = { ...identity, manifest };
      record = await repository.save(record, { videoPost: journal });
    }
    insist(
      canonical(journal) === canonical({ ...identity, manifest }),
      "video_intent_changed",
      409,
    );
    await current(service, record);
    await changePin(service, posting, journal, "video", intent, bytes);
    await current(service, record);
    await changePin(service, posting, journal, "manifest", manifest, content);
    await current(service, record);
    journal = {
      ...journal,
      operation: await prepare(record, journal, manifest, posting),
    };
    record = await repository.save(record, { videoPost: journal });
  }
  const transactionHash = await dispatch(journal.operation!, posting, first);
  journal = { ...journal, transactionHash };
  await verifiedVideo(
    { ...record, videoPost: journal },
    config,
    video.reads,
    service.ports.song,
  );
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
    expiresAt: Number.MAX_SAFE_INTEGER,
    error: undefined,
  });
  if (journal.routinePending) await projectVideoRoutine(service, ready);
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
  await current(service, ready);
  await onRoutineReady(ready);
  await repository.save(ready, {
    videoPost: { ...ready.videoPost, routinePending: false },
  });
}

/** Withdrawal immediately closes local access. Never broadcast an unseen
 * creation to remove it. Observe any in-flight transaction before hiding. */
export async function removeVideo(
  service: CommunityMedia,
  record: MediaRecord,
) {
  const { repository, video } = service.ports;
  let journal = record.videoPost;
  if (!journal || journal.removed) return record;
  requireMedia(video && terminal(record), "media_publication_unavailable", 503);
  const posting = videoPosting(service, () => record, 2);
  // Close pin access even if confirmation or funding for the hide is delayed.
  const removals = await Promise.allSettled([
    changePin(service, posting, journal, "video", journal.video),
    changePin(service, posting, journal, "manifest", journal.manifest),
  ]);
  let visible = !!journal.transactionHash;
  if (!visible && journal.operation) {
    const prior = await reconcilePosting(operation(journal.operation), {
      ...posting,
      videoRevision: 1,
    });
    insist(
      prior.kind === "confirmed" || prior.kind === "absent",
      "video_transaction_pending",
      503,
    );
    visible = prior.kind === "confirmed";
  }
  if (visible) {
    const first = !journal.hide;
    if (first) {
      const bytes = encode(
        videoManifest(record, posting.config, journal, true),
      );
      const hidden = await preparePin(bytes, "application/json");
      await changePin(service, posting, journal, "hidden", hidden, bytes);
      journal = {
        ...journal,
        hide: await prepare(record, journal, hidden, posting),
      };
      record = await repository.save(record, { videoPost: journal });
    }
    await dispatch(journal.hide!, posting, first);
  }
  insist(
    removals.every((result) => result.status === "fulfilled"),
    "video_unpin_pending",
    503,
  );
  return repository.save(record, { videoPost: { ...journal, removed: true } });
}

export async function publicVideoBytes(
  service: CommunityMedia,
  record: MediaRecord,
) {
  const video = service.ports.video;
  requireMedia(video, "media_publication_unavailable", 503);
  const intent = await verifiedVideo(
    record,
    await video.currentConfiguration(),
    video.reads,
    service.ports.song,
  );
  const { bytes } = await fetchPublicIpfs(
    intent.uri,
    intent.sha256,
    intent.byteLength,
    video.reads.transport,
    video.reads.contentCache,
  );
  requireMedia(
    bytes.length === intent.byteLength,
    "media_rendition_mismatch",
    503,
  );
  return bytes;
}
