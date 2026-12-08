/** Reusable routine selection projection over an admitted ready 6-15 s
 * community_media resource created with danceIntent === "new_choreography" and
 * a verified published song revision. Ordinary public videos and participant
 * takes are refused and never become selectable routines. */
import type { Hex } from "viem";
import {
  bytes32,
  canonical,
  hashJson,
  hashText,
  insist,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { fetchPublicIpfs } from "../packages/community/ipfs.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  type DanceFence,
} from "../packages/dance/contracts.ts";
import { DanceStore, DANCE_DB_NOW } from "../packages/dance/store.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { publicSongs, type PublicReadPorts } from "./community-public.ts";
import { type HostRow } from "./dance-account-facts-store.ts";
import type { DanceSelectedSong } from "./dance-selected-catalogue.ts";
import { probeDanceSongAudio } from "./dance-song-projection.ts";
import { createDanceSongResources } from "./dance-song-resources.ts";
import { compactDanceFence } from "./dance-source3-bindings.ts";

const MEDIA_UUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function danceReferenceIdForMedia(input: {
  communityId: string;
  songKey: string;
  resourceId: string;
}): Hex {
  bytes32(input.communityId);
  bytes32(input.songKey);
  insist(
    MEDIA_UUID_RE.test(input.resourceId),
    "dance_reference_unavailable",
    404,
  );
  return hashJson({
    version: "pirate.dance-reference-id/1",
    communityId: input.communityId,
    songKey: input.songKey,
    resourceId: input.resourceId,
  });
}

export interface ProjectReadyMediaRoutineInput {
  db: D1Database;
  config: CommunityConfig;
  reads: PublicReadPorts;
  currentConfiguration(): Promise<CommunityConfig>;
  mediaId: string;
  extraFences?: readonly DanceFence[];
  probe?: typeof probeDanceSongAudio;
  /** Designated Dance reference exception: when the song's public-video setting
   * is No, the routine is still projected if its uploader is the current
   * community owner. Absent, a No song is refused. */
  designatedReferenceOwner?(accountId: string): Promise<boolean>;
}

export interface ProjectedMediaRoutineSelection {
  revision: number;
  songKey: Hex;
  referenceId: Hex;
  selected: DanceSelectedSong;
}

export async function projectReadyMediaRoutineSelection(
  input: ProjectReadyMediaRoutineInput,
): Promise<ProjectedMediaRoutineSelection> {
  const db = input.db;
  const config = structuredClone(input.config);
  const fresh = await input.currentConfiguration();
  insist(
    config.chainId === 6343 &&
      input.reads.profile.address === config.postsContract &&
      canonical(fresh) === canonical(config),
    "dance_reference_selection_source_changed",
    503,
  );
  const communityId = bytes32(config.communityId);
  insist(
    MEDIA_UUID_RE.test(input.mediaId),
    "dance_reference_unavailable",
    404,
  );

  const mediaRow = await db
    .prepare(
      `SELECT revision,state,purpose,expires_at,body FROM community_media
      WHERE id=? AND community_id=?`,
    )
    .bind(input.mediaId, communityId)
    .first<{
      revision: number;
      state: string;
      purpose: string;
      expires_at: number;
      body: string;
    }>();
  insist(mediaRow, "media_not_found", 404);

  const media = JSON.parse(mediaRow.body) as MediaRecord;
  insist(
    mediaRow.purpose === "public-feed" &&
      media.purpose === "public-feed" &&
      media.publicConsent === true &&
      media.submissionId === undefined,
    "dance_reference_purpose_invalid",
    403,
  );
  insist(
    media.danceIntent === "new_choreography",
    "dance_reference_intent_required",
    403,
  );
  insist(
    mediaRow.state === "ready" &&
      media.state === "ready" &&
      !!media.rendition &&
      media.expiresAt === mediaRow.expires_at &&
      mediaRow.expires_at > Date.now(),
    "dance_reference_media_not_ready",
    409,
  );
  insist(
    Number.isSafeInteger(media.startSample) &&
      media.startSample >= 0 &&
      Number.isSafeInteger(media.durationSamples) &&
      media.durationSamples >= DANCE_PRIVATE_MEDIA_POLICY.minSamples &&
      media.durationSamples <= DANCE_PRIVATE_MEDIA_POLICY.maxSamples &&
      media.durationSamples % 48 === 0,
    "dance_interval_invalid",
    409,
  );

  const contextRow = await db
    .prepare(
      "SELECT revision,body_json FROM dance_host_context WHERE community_id=?",
    )
    .bind(communityId)
    .first<HostRow>();
  insist(contextRow, "dance_host_context_missing", 503);

  const configRow = await db
    .prepare(
      `SELECT publisher,manifest_sha256,manifest_json,manifest_uri,block_number,block_hash,transaction_hash
      FROM public_configurations WHERE community_id=? AND revision=?`,
    )
    .bind(communityId, config.configurationRevision)
    .first<{
      publisher: string;
      manifest_sha256: string;
      manifest_json: string;
      manifest_uri: string;
      block_number: string;
      block_hash: string;
      transaction_hash: string;
    }>();
  insist(
    configRow &&
      canonical(JSON.parse(configRow.manifest_json)) === canonical(config) &&
      hashText(configRow.manifest_json) === configRow.manifest_sha256 &&
      configRow.publisher === config.publisher,
    "dance_private_configuration_missing",
    503,
  );

  const cached = input.reads.configurationHistory
    ? [...(await input.reads.configurationHistory())]
    : [];
  insist(
    !cached.some(
      (row) =>
        row.configurationRevision === config.configurationRevision &&
        canonical(row) !== canonical(config),
    ),
    "dance_song_configuration_changed",
    503,
  );
  const history = cached.some((row) => canonical(row) === canonical(config))
    ? cached
    : [...cached, config];
  const reads: PublicReadPorts = {
    ...input.reads,
    configurationHistory: async () => history,
  };

  const songs = await publicSongs(db, config, reads);
  const matches = songs.filter(
    ({ post }) =>
      songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId,
        postId: post.postId,
      }) === media.songKey,
  );
  insist(matches.length === 1, "dance_song_not_found", 404);
  const post = matches[0]!.post;
  insist(
    post.revision === media.songRevision,
    "dance_song_revision_changed",
    409,
  );
  insist(
    post.terms?.allowsDerivatives !== false ||
      (await input.designatedReferenceOwner?.(media.accountId)) === true,
    "media_song_derivatives_disallowed",
    403,
  );

  const audio = post.media.filter((m) => m.role === "audio");
  insist(
    audio.length === 1 && audio[0]!.sha256 === `0x${media.audioSha256}`,
    "dance_song_audio_changed",
    409,
  );
  const audioRef = audio[0]!;
  const { bytes } = await fetchPublicIpfs(
    audioRef.uri,
    audioRef.sha256,
    audioRef.byteLength,
    reads.transport,
    reads.contentCache,
  );
  insist(
    bytes.byteLength === audioRef.byteLength,
    "dance_song_audio_changed",
    409,
  );
  const measured = await (input.probe ?? probeDanceSongAudio)(bytes.slice());
  insist(
    measured.sampleRate === 48_000 &&
      measured.samples > 0 &&
      typeof measured.receiptBytes === "string" &&
      measured.receiptBytes.length > 0 &&
      measured.receiptBytes.length <= 64 * 1024,
    "dance_projection_probe_unavailable",
    503,
  );
  insist(
    media.startSample + media.durationSamples <= measured.samples,
    "dance_interval_invalid",
    409,
  );

  const probeReceipt = canonical({
    version: "pirate.dance-measured-audio/1",
    audioSha256: audioRef.sha256,
    sampleRate: measured.sampleRate,
    samples: measured.samples,
    producerReceipt: measured.receiptBytes,
  });
  const probeEvidenceSha256 = hashText(probeReceipt);

  const songKey = bytes32(media.songKey) as Hex;
  const referenceId = danceReferenceIdForMedia({
    communityId,
    songKey,
    resourceId: media.id,
  });
  const segmentLayoutSha256 = hashJson({
    version: "pirate.dance-reference-segment-layout/1",
    communityId,
    songKey,
    songRevision: post.revision,
    audioSha256: audioRef.sha256,
    startSample: media.startSample,
    durationSamples: media.durationSamples,
  });
  const segmentId = hashJson({
    version: "pirate.dance-reference-segment/1",
    referenceId,
    segmentLayoutSha256,
  });

  const selected: DanceSelectedSong = {
    version: "pirate.dance-selected-song/1",
    postId: post.postId,
    songRevision: post.revision,
    manifestSha256: hashJson(post),
    audioSha256: audioRef.sha256,
    songDurationSamples: measured.samples,
    probeEvidenceSha256,
    startSample: media.startSample,
    durationSamples: media.durationSamples,
    reference: {
      id: referenceId,
      revision: 1,
      epoch: 1,
      segmentId,
      segmentLayoutSha256,
      resourceId: media.id,
    },
    offerProgramId: null,
    offer: null,
  };

  const resources = createDanceSongResources({ db, config, reads });
  const published = await resources.publication(songKey, selected);

  const extraFences = structuredClone(input.extraFences ?? []);
  for (const fence of extraFences) {
    insist(
      typeof fence?.sql === "string" &&
        fence.sql.trim().length > 0 &&
        Array.isArray(fence.values),
      "dance_private_fence_invalid",
      503,
    );
  }
  const baseFences: DanceFence[] = [
    ...extraFences,
    {
      sql: "EXISTS(SELECT 1 FROM dance_host_context WHERE community_id=? AND body_json=?)",
      values: [communityId, contextRow.body_json],
    },
    {
      sql: `EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?)
        AND EXISTS(SELECT 1 FROM public_configurations WHERE community_id=? AND revision=? AND publisher=?
          AND manifest_sha256=? AND manifest_json=? AND manifest_uri=? AND block_number=? AND block_hash=? AND transaction_hash=?)
        AND NOT EXISTS(SELECT 1 FROM public_configurations WHERE community_id=? AND revision>?)`,
      values: [
        communityId,
        config.app.origin,
        communityId,
        config.configurationRevision,
        configRow.publisher,
        configRow.manifest_sha256,
        configRow.manifest_json,
        configRow.manifest_uri,
        configRow.block_number,
        configRow.block_hash,
        configRow.transaction_hash,
        communityId,
        config.configurationRevision,
      ],
    },
    published.fence,
    {
      sql: `EXISTS(SELECT 1 FROM community_media WHERE id=? AND community_id=? AND revision=? AND state='ready' AND purpose='public-feed' AND expires_at=? AND body=? AND expires_at>${DANCE_DB_NOW})`,
      values: [
        media.id,
        communityId,
        mediaRow.revision,
        mediaRow.expires_at,
        mediaRow.body,
      ],
    },
  ].map((fence) => compactDanceFence([fence]));

  const store = new DanceStore(db);
  await store.atomic(baseFences, [
    db
      .prepare(
        `INSERT INTO dance_host_audio_probes(community_id,audio_sha256,evidence_sha256,samples,receipt_bytes)
        SELECT ?,?,?,?,?
        WHERE NOT EXISTS(SELECT 1 FROM dance_host_audio_probes WHERE community_id=? AND audio_sha256=? AND evidence_sha256=?)`,
      )
      .bind(
        communityId,
        audioRef.sha256,
        probeEvidenceSha256,
        measured.samples,
        probeReceipt,
        communityId,
        audioRef.sha256,
        probeEvidenceSha256,
      ),
    db
      .prepare(
        `INSERT INTO dance_host_song_keys(community_id,song_key,post_id)
        SELECT ?,?,?
        WHERE NOT EXISTS(SELECT 1 FROM dance_host_song_keys WHERE community_id=? AND (song_key=? OR post_id=?))`,
      )
      .bind(communityId, songKey, post.postId, communityId, songKey, post.postId),
  ]);

  const probeRow = await db
    .prepare(
      `SELECT samples,receipt_bytes FROM dance_host_audio_probes
      WHERE community_id=? AND audio_sha256=? AND evidence_sha256=?`,
    )
    .bind(communityId, audioRef.sha256, probeEvidenceSha256)
    .first<{ samples: number; receipt_bytes: string }>();
  insist(
    probeRow &&
      probeRow.samples === measured.samples &&
      probeRow.receipt_bytes === probeReceipt,
    "dance_projection_probe_changed",
    409,
  );
  const mapped = await resources.mapping(songKey);
  insist(mapped.postId === post.postId, "dance_song_mapping_changed", 409);

  const selectionJson = canonical(selected);
  const readSelection = () =>
    db
      .prepare(
        `SELECT revision,body_json FROM dance_host_selections
        WHERE community_id=? AND song_key=? AND reference_id=? AND offer_id=''`,
      )
      .bind(communityId, songKey, referenceId)
      .first<HostRow>();

  const selectionFences: DanceFence[] = [
    ...baseFences,
    compactDanceFence([mapped.fence]),
    compactDanceFence([
      {
        sql: `EXISTS(SELECT 1 FROM dance_host_audio_probes WHERE community_id=? AND audio_sha256=? AND evidence_sha256=? AND samples=? AND receipt_bytes=?)`,
        values: [
          communityId,
          audioRef.sha256,
          probeEvidenceSha256,
          probeRow.samples,
          probeRow.receipt_bytes,
        ],
      },
    ]),
  ];

  const before = await readSelection();
  if (before) {
    insist(
      before.body_json === selectionJson,
      "dance_selection_binding_changed",
      409,
    );
    await store.assert([
      ...selectionFences,
      compactDanceFence([
        {
          sql: `EXISTS(SELECT 1 FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id=? AND offer_id='' AND revision=? AND body_json=?)`,
          values: [
            communityId,
            songKey,
            referenceId,
            before.revision,
            selectionJson,
          ],
        },
      ]),
    ]);
    await resources.selected(songKey, referenceId, null);
    return {
      revision: before.revision,
      songKey,
      referenceId,
      selected: structuredClone(selected),
    };
  }

  let reconciled = false;
  try {
    await store.atomic(selectionFences, [
      db
        .prepare(
          `INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json)
          SELECT ?,?,?,'',1,?
          WHERE NOT EXISTS(SELECT 1 FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id=? AND offer_id='')`,
        )
        .bind(
          communityId,
          songKey,
          referenceId,
          selectionJson,
          communityId,
          songKey,
          referenceId,
        ),
      store.changed(),
    ]);
  } catch (error) {
    const saved = await readSelection();
    if (!saved || saved.body_json !== selectionJson) throw error;
    reconciled = true;
  }

  const saved = await readSelection();
  insist(
    saved && saved.body_json === selectionJson,
    "dance_projection_outcome_unknown",
    503,
  );
  if (reconciled) {
    await store.assert([
      ...selectionFences,
      compactDanceFence([
        {
          sql: `EXISTS(SELECT 1 FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id=? AND offer_id='' AND revision=? AND body_json=?)`,
          values: [
            communityId,
            songKey,
            referenceId,
            saved.revision,
            selectionJson,
          ],
        },
      ]),
    ]);
  }
  await resources.selected(songKey, referenceId, null);

  return {
    revision: saved.revision,
    songKey,
    referenceId,
    selected: structuredClone(selected),
  };
}

export interface ProjectPublishedSongDanceSelectionInput {
  db: D1Database;
  config: CommunityConfig;
  reads: PublicReadPorts;
  currentConfiguration(): Promise<CommunityConfig>;
  postId: string;
  startSample?: number;
  durationSamples?: number;
  /** Optional open Dance-admitting reward offer bound to this song selection. */
  offer?: {
    offerProgramId: string;
    offer: NonNullable<DanceSelectedSong["offer"]>;
  };
  /** Atomic session and actor authority fences enforced inside every accepting
   * D1 batch (probe/song-key write and final selection commit). */
  extraFences?: readonly DanceFence[];
  probe?: typeof probeDanceSongAudio;
  /** Designated Dance reference exception: the caller has verified the actor is
   * the current community owner, who may select the song even when its
   * public-video setting is No. Absent or false, a No song is refused. */
  actorIsCommunityOwner?: boolean;
}

export interface ProjectedPublishedSongDanceSelection {
  revision: number;
  songKey: Hex;
  selected: DanceSelectedSong;
}

/** Authorized, idempotent song-only Dance selection projection for a verified
 * published song revision (reference=null, offer=null). Never overwrites newer
 * or differing selection rows, probes, or song-key mappings. */
export async function projectPublishedSongDanceSelection(
  input: ProjectPublishedSongDanceSelectionInput,
): Promise<ProjectedPublishedSongDanceSelection> {
  const db = input.db;
  const config = structuredClone(input.config);
  const fresh = await input.currentConfiguration();
  insist(
    config.chainId === 6343 &&
      input.reads.profile.address === config.postsContract &&
      canonical(fresh) === canonical(config),
    "dance_song_selection_source_changed",
    503,
  );
  const communityId = bytes32(config.communityId);
  const postId = bytes32(input.postId) as Hex;

  const contextRow = await db
    .prepare(
      "SELECT revision,body_json FROM dance_host_context WHERE community_id=?",
    )
    .bind(communityId)
    .first<HostRow>();
  insist(contextRow, "dance_host_context_missing", 503);

  const configRow = await db
    .prepare(
      `SELECT publisher,manifest_sha256,manifest_json,manifest_uri,block_number,block_hash,transaction_hash
      FROM public_configurations WHERE community_id=? AND revision=?`,
    )
    .bind(communityId, config.configurationRevision)
    .first<{
      publisher: string;
      manifest_sha256: string;
      manifest_json: string;
      manifest_uri: string;
      block_number: string;
      block_hash: string;
      transaction_hash: string;
    }>();
  insist(
    configRow &&
      canonical(JSON.parse(configRow.manifest_json)) === canonical(config) &&
      hashText(configRow.manifest_json) === configRow.manifest_sha256 &&
      configRow.publisher === config.publisher,
    "dance_private_configuration_missing",
    503,
  );

  const cached = input.reads.configurationHistory
    ? [...(await input.reads.configurationHistory())]
    : [];
  insist(
    !cached.some(
      (row) =>
        row.configurationRevision === config.configurationRevision &&
        canonical(row) !== canonical(config),
    ),
    "dance_song_configuration_changed",
    503,
  );
  const history = cached.some((row) => canonical(row) === canonical(config))
    ? cached
    : [...cached, config];
  const reads: PublicReadPorts = {
    ...input.reads,
    configurationHistory: async () => history,
  };

  const songs = await publicSongs(db, config, reads, postId);
  const matches = songs.filter(({ post }) => post.postId === postId);
  insist(matches.length === 1, "dance_song_not_found", 404);
  const post = matches[0]!.post;
  insist(
    post.terms?.allowsDerivatives !== false ||
      input.actorIsCommunityOwner === true,
    "media_song_derivatives_disallowed",
    403,
  );

  const audio = post.media.filter((m) => m.role === "audio");
  insist(audio.length === 1, "dance_song_audio_changed", 409);
  const audioRef = audio[0]!;
  const { bytes } = await fetchPublicIpfs(
    audioRef.uri,
    audioRef.sha256,
    audioRef.byteLength,
    reads.transport,
    reads.contentCache,
  );
  insist(
    bytes.byteLength === audioRef.byteLength,
    "dance_song_audio_changed",
    409,
  );
  const measured = await (input.probe ?? probeDanceSongAudio)(bytes.slice());
  insist(
    measured.sampleRate === 48_000 &&
      measured.samples > 0 &&
      typeof measured.receiptBytes === "string" &&
      measured.receiptBytes.length > 0 &&
      measured.receiptBytes.length <= 64 * 1024,
    "dance_projection_probe_unavailable",
    503,
  );

  const startSample = input.startSample ?? 0;
  const defaultDuration =
    Math.floor(
      Math.min(
        DANCE_PRIVATE_MEDIA_POLICY.maxSamples,
        Math.min(measured.samples - startSample, 7 * 48_000),
      ) / 48,
    ) * 48;
  const durationSamples = input.durationSamples ?? defaultDuration;
  insist(
    Number.isSafeInteger(startSample) &&
      startSample >= 0 &&
      Number.isSafeInteger(durationSamples) &&
      durationSamples >= DANCE_PRIVATE_MEDIA_POLICY.minSamples &&
      durationSamples <= DANCE_PRIVATE_MEDIA_POLICY.maxSamples &&
      durationSamples % 48 === 0 &&
      Number.isSafeInteger(startSample + durationSamples) &&
      startSample + durationSamples <= measured.samples,
    "dance_interval_invalid",
    409,
  );

  const probeReceipt = canonical({
    version: "pirate.dance-measured-audio/1",
    audioSha256: audioRef.sha256,
    sampleRate: measured.sampleRate,
    samples: measured.samples,
    producerReceipt: measured.receiptBytes,
  });
  const probeEvidenceSha256 = hashText(probeReceipt);
  const songKey = songKeyOf({
    chainId: config.chainId,
    posts: config.postsContract,
    communityId,
    postId: post.postId,
  });

  const offerKey = input.offer ? input.offer.offer.offerId : "";
  const selected: DanceSelectedSong = {
    version: "pirate.dance-selected-song/1",
    postId: post.postId,
    songRevision: post.revision,
    manifestSha256: hashJson(post),
    audioSha256: audioRef.sha256,
    songDurationSamples: measured.samples,
    probeEvidenceSha256,
    startSample,
    durationSamples,
    reference: null,
    offerProgramId: input.offer ? input.offer.offerProgramId : null,
    offer: input.offer ? structuredClone(input.offer.offer) : null,
  };

  const resources = createDanceSongResources({ db, config, reads });
  const published = await resources.publication(songKey, selected);

  const extraFences = structuredClone(input.extraFences ?? []);
  for (const fence of extraFences) {
    insist(
      typeof fence?.sql === "string" &&
        fence.sql.trim().length > 0 &&
        Array.isArray(fence.values),
      "dance_private_fence_invalid",
      503,
    );
  }
  const baseFences: DanceFence[] = [
    ...extraFences,
    {
      sql: "EXISTS(SELECT 1 FROM dance_host_context WHERE community_id=? AND body_json=?)",
      values: [communityId, contextRow.body_json],
    },
    {
      sql: `EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?)
        AND EXISTS(SELECT 1 FROM public_configurations WHERE community_id=? AND revision=? AND publisher=?
          AND manifest_sha256=? AND manifest_json=? AND manifest_uri=? AND block_number=? AND block_hash=? AND transaction_hash=?)
        AND NOT EXISTS(SELECT 1 FROM public_configurations WHERE community_id=? AND revision>?)`,
      values: [
        communityId,
        config.app.origin,
        communityId,
        config.configurationRevision,
        configRow.publisher,
        configRow.manifest_sha256,
        configRow.manifest_json,
        configRow.manifest_uri,
        configRow.block_number,
        configRow.block_hash,
        configRow.transaction_hash,
        communityId,
        config.configurationRevision,
      ],
    },
    published.fence,
  ].map((fence) => compactDanceFence([fence]));

  const store = new DanceStore(db);
  await store.atomic(baseFences, [
    db
      .prepare(
        `INSERT INTO dance_host_audio_probes(community_id,audio_sha256,evidence_sha256,samples,receipt_bytes)
        SELECT ?,?,?,?,?
        WHERE NOT EXISTS(SELECT 1 FROM dance_host_audio_probes WHERE community_id=? AND audio_sha256=? AND evidence_sha256=?)`,
      )
      .bind(
        communityId,
        audioRef.sha256,
        probeEvidenceSha256,
        measured.samples,
        probeReceipt,
        communityId,
        audioRef.sha256,
        probeEvidenceSha256,
      ),
    db
      .prepare(
        `INSERT INTO dance_host_song_keys(community_id,song_key,post_id)
        SELECT ?,?,?
        WHERE NOT EXISTS(SELECT 1 FROM dance_host_song_keys WHERE community_id=? AND (song_key=? OR post_id=?))`,
      )
      .bind(communityId, songKey, post.postId, communityId, songKey, post.postId),
  ]);

  const probeRow = await db
    .prepare(
      `SELECT samples,receipt_bytes FROM dance_host_audio_probes
      WHERE community_id=? AND audio_sha256=? AND evidence_sha256=?`,
    )
    .bind(communityId, audioRef.sha256, probeEvidenceSha256)
    .first<{ samples: number; receipt_bytes: string }>();
  insist(
    probeRow &&
      probeRow.samples === measured.samples &&
      probeRow.receipt_bytes === probeReceipt,
    "dance_projection_probe_changed",
    409,
  );
  const mapped = await resources.mapping(songKey);
  insist(mapped.postId === post.postId, "dance_song_mapping_changed", 409);

  const selectionJson = canonical(selected);
  const readSelection = () =>
    db
      .prepare(
        `SELECT revision,body_json FROM dance_host_selections
        WHERE community_id=? AND song_key=? AND reference_id='' AND offer_id=?`,
      )
      .bind(communityId, songKey, offerKey)
      .first<HostRow>();

  const selectionFences: DanceFence[] = [
    ...baseFences,
    compactDanceFence([mapped.fence]),
    compactDanceFence([
      {
        sql: `EXISTS(SELECT 1 FROM dance_host_audio_probes WHERE community_id=? AND audio_sha256=? AND evidence_sha256=? AND samples=? AND receipt_bytes=?)`,
        values: [
          communityId,
          audioRef.sha256,
          probeEvidenceSha256,
          probeRow.samples,
          probeRow.receipt_bytes,
        ],
      },
    ]),
  ];

  const before = await readSelection();
  if (before) {
    insist(
      before.body_json === selectionJson,
      "dance_selection_binding_changed",
      409,
    );
    await store.assert([
      ...selectionFences,
      compactDanceFence([
        {
          sql: `EXISTS(SELECT 1 FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id='' AND offer_id=? AND revision=? AND body_json=?)`,
          values: [communityId, songKey, offerKey, before.revision, selectionJson],
        },
      ]),
    ]);
    await resources.selected(songKey, null, offerKey || null);
    return {
      revision: before.revision,
      songKey,
      selected: structuredClone(selected),
    };
  }

  let reconciled = false;
  try {
    await store.atomic(selectionFences, [
      db
        .prepare(
          `INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json)
          SELECT ?,?,'',?,1,?
          WHERE NOT EXISTS(SELECT 1 FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id='' AND offer_id=?)`,
        )
        .bind(
          communityId,
          songKey,
          offerKey,
          selectionJson,
          communityId,
          songKey,
          offerKey,
        ),
      store.changed(),
    ]);
  } catch (error) {
    const saved = await readSelection();
    if (!saved || saved.body_json !== selectionJson) throw error;
    reconciled = true;
  }

  const saved = await readSelection();
  insist(
    saved && saved.body_json === selectionJson,
    "dance_projection_outcome_unknown",
    503,
  );
  if (reconciled) {
    await store.assert([
      ...selectionFences,
      compactDanceFence([
        {
          sql: `EXISTS(SELECT 1 FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id='' AND offer_id=? AND revision=? AND body_json=?)`,
          values: [communityId, songKey, offerKey, saved.revision, selectionJson],
        },
      ]),
    ]);
  }
  await resources.selected(songKey, null, offerKey || null);

  return {
    revision: saved.revision,
    songKey,
    selected: structuredClone(selected),
  };
}
