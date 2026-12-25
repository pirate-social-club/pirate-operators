/** Fresh private practice over the existing selected-song tables and Posts
 * proof. Policy activation is explicit; historical V4 context is never inferred
 * as private V2 policy. No public grant or learning-authority read occurs here. */
import type { Address, Hex } from "viem";
import { danceOfferId } from "../packages/dance-chain/v2/wire.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashText,
  insist,
  integer,
  object,
} from "../packages/community/common.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  type DanceConsentPolicy,
  type DanceFence,
  type DanceReviewerConsentPolicy,
  type DanceSourcePin,
} from "../packages/dance/contracts.ts";
import { danceId } from "../packages/dance/validation.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import { DanceStore, DANCE_DB_NOW } from "../packages/dance/store.ts";
import {
  sameDanceTarget,
  validDanceTarget,
  type DanceProductionTarget,
} from "../packages/dance/production.ts";
import type { OfferRow } from "../packages/rewards/store.ts";
import { offerInput, offerView } from "../packages/rewards/offers.ts";
import { hashJson } from "../packages/community/common.ts";
import { VIDEO_CONSENT, type MediaRecord } from "../packages/community-media/contracts.ts";
import { Mp3WindowFailure } from "../packages/moderation/mp3-frames.ts";
import { syncPublicSongs, type PublicReadPorts } from "./community-public.ts";
import { hostRowFence, type HostRow } from "./dance-account-facts-store.ts";
import { createDanceSongResources } from "./dance-song-resources.ts";
import type { KeptSongProofs } from "./kept-song-proof.ts";
import { together } from "../packages/community/post-chain.ts";
import { preparePrivateDanceState } from "./dance-private-practice-state.ts";
import {
  danceFencesHold,
  danceSongExceptions,
  danceSongIsOff,
  danceSongOnFence,
  danceSongPublished,
  danceSongSwitchStatement,
  danceSweepFences,
  hasUnindexedPublishedSong,
  markDanceSongUnsupported,
  songAwaitingDance,
} from "./dance-song-switch.ts";
import {
  projectPublishedSongDanceSelection,
  projectReadyMediaRoutineSelection,
} from "./dance-reference-selection.ts";
import type { DancePrivateActor } from "./dance-private-session.ts";
import type {
  DanceReferenceAccess,
  DanceSelectedSong,
} from "./dance-selected-catalogue.ts";
import type { DancePrivateVerdictPublisher } from "./dance-verdict-publisher-wire.ts";
import { songChange, songShownFence } from "./song-changes.ts";

export interface DancePrivatePolicyV2 {
  version: "pirate.dance-private-policy/2";
  configurationRevision: number;
  rulesEpoch: number;
  mediaEpoch: number;
  captureTtlMs: number;
  consent: DanceConsentPolicy;
  reviewerConsent?: DanceReviewerConsentPolicy;
  rulesDocument: string;
  rubricText: string;
  mediaPolicyDocument: string;
}
type Snapshot = Omit<
  PrivateCaptureV2,
  "captureId" | "captureHash" | "consent" | "reservedAtMs"
>;
/** Refusals of the audio itself. The same bytes will be refused again. */
const audioRefused = (error: unknown) =>
  error instanceof Mp3WindowFailure ||
  (error instanceof CommunityError &&
    ["dance_song_audio_unsupported", "dance_interval_invalid"].includes(
      error.code,
    ));
const targetOf = (
  c: Pick<
    PrivateCaptureV2,
    | "communityId"
    | "songKey"
    | "songRevision"
    | "audioSha256"
    | "reference"
    | "offer"
  >,
): DanceProductionTarget => ({
  communityId: c.communityId,
  songKey: c.songKey,
  songRevision: c.songRevision,
  audioSha256: c.audioSha256,
  reference: c.reference
    ? { id: c.reference.id, revision: c.reference.revision }
    : null,
  offerId: c.offer?.offerId ?? null,
});

const DANCE_CATALOGUE_PAGE_SIZE = 20;

interface DanceCatalogueCursor {
  v: 1;
  communityId: string;
  songKey: string;
  priority: 0 | 1 | 2;
  readyAt: number;
  referenceId: string;
  offerId: string;
}

function parseCatalogueCursor(
  raw: string,
  communityId: string,
  songKey: string,
): DanceCatalogueCursor {
  insist(raw.length <= 2048, "dance_invalid_cursor", 409);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    insist(false, "dance_invalid_cursor", 409);
  }
  insist(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "dance_invalid_cursor",
    409,
  );
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  const expected = [
    "v",
    "communityId",
    "songKey",
    "priority",
    "readyAt",
    "referenceId",
    "offerId",
  ];
  insist(
    keys.length === expected.length && expected.every((k) => k in record),
    "dance_invalid_cursor",
    409,
  );
  insist(
    record.v === 1 &&
      record.communityId === communityId &&
      record.songKey === songKey &&
      (record.priority === 0 ||
        record.priority === 1 ||
        record.priority === 2) &&
      typeof record.readyAt === "number" &&
      Number.isSafeInteger(record.readyAt) &&
      record.readyAt >= 0 &&
      typeof record.referenceId === "string" &&
      record.referenceId.length <= 128 &&
      typeof record.offerId === "string" &&
      record.offerId.length <= 128 &&
      (record.priority === 0 ? record.offerId !== "" : record.offerId === ""),
    "dance_invalid_cursor",
    409,
  );
  return {
    v: 1,
    communityId,
    songKey,
    priority: record.priority as 0 | 1 | 2,
    readyAt: record.readyAt as number,
    referenceId: record.referenceId as string,
    offerId: record.offerId as string,
  };
}

/** The current configuration, as this community's database holds it. No Dance
 * policy is involved. */
export async function danceConfigurationFence(
  db: D1Database,
  config: CommunityConfig,
): Promise<DanceFence> {
  const community = config.communityId;
  const configRow = await db
    .prepare(
      "SELECT manifest_json,manifest_sha256 FROM public_configurations WHERE community_id=? AND revision=?",
    )
    .bind(community, config.configurationRevision)
    .first<{ manifest_json: string; manifest_sha256: string }>();
  insist(
    configRow &&
      canonical(JSON.parse(configRow.manifest_json)) === canonical(config) &&
      hashText(configRow.manifest_json) === configRow.manifest_sha256,
    "dance_private_configuration_missing",
    503,
  );
  return {
    sql: "EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?) AND EXISTS(SELECT 1 FROM public_configurations WHERE community_id=? AND revision=? AND manifest_json=? AND manifest_sha256=?) AND NOT EXISTS(SELECT 1 FROM public_configurations WHERE community_id=? AND revision>?)",
    values: [
      community,
      config.app.origin,
      community,
      config.configurationRevision,
      configRow.manifest_json,
      configRow.manifest_sha256,
      community,
      config.configurationRevision,
    ],
  };
}

const ACCOUNT_BINDINGS =
    "FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id",
  ACTIVE_BINDING = `b.namespace='moss' AND b.network=6343 AND NOT ${isBlocked("a.account_id")}`;

/** An account that signed in here with its wallet and is not blocked by the
 * community's owner. No Dance policy is involved. */
export async function activeCommunityAccount(
  db: D1Database,
  actor: { accountId: string },
) {
  const row = await db
    .prepare(
      `SELECT 1 AS active ${ACCOUNT_BINDINGS} WHERE a.account_id=? AND ${ACTIVE_BINDING}`,
    )
    .bind(actor.accountId)
    .first();
  return !!row;
}

/** Those of the given accounts for which activeCommunityAccount says yes, in
 * one query however many they are. An account that is not in it is not active. */
export async function activeCommunityAccounts(
  db: D1Database,
  accountIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT a.account_id ${ACCOUNT_BINDINGS} WHERE a.account_id IN (SELECT value FROM json_each(?)) AND ${ACTIVE_BINDING}`,
    )
    .bind(JSON.stringify([...new Set(accountIds)]))
    .all<{ account_id: string }>();
  return new Set(results.map((row) => row.account_id));
}

/** The account and wallet binding that signed in, unchanged since. */
async function signedInAccountFence(
  db: D1Database,
  actor: DancePrivateActor,
): Promise<DanceFence> {
  const row = await db
    .prepare(
      "SELECT a.created_at account_created,b.created_at binding_created FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND a.author_id=? AND b.binding_id=? AND b.namespace='moss' AND b.network=6343 AND b.subject=?",
    )
    .bind(actor.accountId, actor.authorId, actor.bindingId, actor.wallet)
    .first<{ account_created: number; binding_created: number }>();
  insist(row, "dance_private_account_changed", 403);
  return {
    sql: "EXISTS(SELECT 1 FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND a.author_id=? AND a.created_at=? AND b.binding_id=? AND b.created_at=? AND b.namespace='moss' AND b.network=6343 AND b.subject=?)",
    values: [
      actor.accountId,
      actor.authorId,
      row.account_created,
      actor.bindingId,
      row.binding_created,
      actor.wallet,
    ],
  };
}

interface ControllerSource {
  db: D1Database;
  config: CommunityConfig;
  /** Reads the chain. The controller must still be this one now. */
  currentConfiguration?: () => Promise<CommunityConfig>;
}
async function controllerAuthority(
  { db, config, currentConfiguration }: ControllerSource,
  actor: DancePrivateActor,
  base: DanceFence[],
) {
  const fences = [...base, await signedInAccountFence(db, actor)];
  if (currentConfiguration) {
    insist(
      canonical(await currentConfiguration()) === canonical(config),
      "dance_private_configuration_changed",
      409,
    );
  }
  const allowed =
    "controller" in config &&
    typeof config.controller === "string" &&
    actor.wallet.toLowerCase() === config.controller.toLowerCase();
  return { allowed, fences };
}
/** Whether this person is the community's present controller, who may take any
 * public clip down. No Dance policy is involved. */
export async function publicClipController(
  source: Required<ControllerSource>,
  actor: DancePrivateActor,
) {
  return controllerAuthority(source, actor, [
    await danceConfigurationFence(source.db, source.config),
  ]);
}

export function createDancePrivateCatalogue(input: {
  db: D1Database;
  config: CommunityConfig;
  reads: PublicReadPorts;
  policy: DancePrivatePolicyV2;
  referenceAccess?: DanceReferenceAccess;
  /** Only for a request that shows the list: a moment ago's proof of its song.
   * Its fence is still compared with the database every time. */
  keptSongs?: KeptSongProofs;
  currentConfiguration?: () => Promise<CommunityConfig>;
  current?: () => void | Promise<void>;
  operator?: (
    actor: DancePrivateActor,
  ) => Promise<{ allowed: boolean; fences: readonly DanceFence[] }>;
  verdictSourcePin?: DanceSourcePin;
  ensureReference?: DancePrivateVerdictPublisher["ensureReference"];
  now?: () => number;
}) {
  const { db } = input,
    config = structuredClone(input.config),
    policy = structuredClone(input.policy),
    store = new DanceStore(db);
  const clockNow = async () => (input.now ? input.now() : store.now());
  const resources = createDanceSongResources({ ...input, config }),
    community = config.communityId;
  exact(object(policy), [
    "version",
    "configurationRevision",
    "rulesEpoch",
    "mediaEpoch",
    "captureTtlMs",
    "consent",
    ...(Object.hasOwn(policy, "reviewerConsent") ? ["reviewerConsent"] : []),
    "rulesDocument",
    "rubricText",
    "mediaPolicyDocument",
  ]);
  insist(
    policy.version === "pirate.dance-private-policy/2" &&
      policy.configurationRevision === config.configurationRevision,
    "dance_private_policy_changed",
    503,
  );
  integer(policy.configurationRevision, 1, Number.MAX_SAFE_INTEGER);
  integer(policy.rulesEpoch, 0, Number.MAX_SAFE_INTEGER);
  integer(policy.mediaEpoch, 0, Number.MAX_SAFE_INTEGER);
  // Reservation is an upload deadline, distinct from the 48-hour unsubmitted
  // media lifetime and the seven-day accepted review window.
  integer(policy.captureTtlMs, 1, 3600000);
  exact(object(policy.consent), [
    "version",
    "termsHash",
    "publicityPolicyHash",
    "text",
    "admission",
  ]);
  insist(
    policy.consent.admission === "admitted" &&
      !!policy.consent.version &&
      !!policy.rulesDocument &&
      !!policy.rubricText &&
      hashText(policy.consent.text) === policy.consent.termsHash &&
      canonical(JSON.parse(policy.mediaPolicyDocument)) ===
        canonical(DANCE_PRIVATE_MEDIA_POLICY),
    "dance_private_policy_unavailable",
    503,
  );
  bytes32(policy.consent.termsHash);
  bytes32(policy.consent.publicityPolicyHash);
  let reviewerConsent: DanceReviewerConsentPolicy | null = null;
  if (policy.reviewerConsent !== undefined) {
    const rc = object(policy.reviewerConsent);
    exact(rc, [
      "version",
      "publicityPolicyHash",
      "termsHash",
      "text",
      "admission",
    ]);
    const version = danceId(rc.version);
    const publicityPolicyHash = bytes32(rc.publicityPolicyHash);
    const termsHash = bytes32(rc.termsHash);
    insist(
      typeof rc.text === "string" &&
        rc.text.trim().length > 0 &&
        rc.text.length <= 4096 &&
        hashText(rc.text) === termsHash &&
        (rc.admission === "admitted" || rc.admission === "review_pending"),
      "dance_private_policy_unavailable",
      503,
    );
    reviewerConsent = Object.freeze({
      version,
      publicityPolicyHash,
      termsHash,
      text: rc.text,
      admission: rc.admission,
    });
  }
  const policyJson = canonical(policy);
  async function context() {
    const row = await db
      .prepare(
        "SELECT revision,body_json FROM dance_host_context WHERE community_id=?",
      )
      .bind(community)
      .first<HostRow>();
    insist(
      row && canonical(JSON.parse(row.body_json)) === policyJson,
      "dance_private_policy_changed",
      409,
    );
    return [
      hostRowFence("dance_host_context", "community_id=?", [community], row),
      await configurationFence(),
    ];
  }
  const configurationFence = () => danceConfigurationFence(db, config);
  const account = (actor: DancePrivateActor) => signedInAccountFence(db, actor);
  async function offer(s: DanceSelectedSong): Promise<DanceFence[]> {
    if (!s.offer) return [];
    const row = await db
      .prepare("SELECT * FROM reward_offers WHERE program_id=? AND offer_id=?")
      .bind(s.offerProgramId, s.offer.offerId)
      .first<OfferRow>();
    const viewed = row ? offerView(row) : null;
    insist(
      row &&
        viewed &&
        row.state === "open" &&
        row.song_key === resources.songKeyForPost(s.postId) &&
        row.input_hash === s.offer.inputHash &&
        hashJson(offerInput(viewed)) === row.input_hash &&
        row.opens_at === s.offer.opensAtMs &&
        row.cutoff_at === s.offer.cutoffAtMs &&
        viewed.resultSources?.some(
          (hash) => hash.toLowerCase() === s.offer!.sourceHash.toLowerCase(),
        ),
      "dance_offer_changed",
      409,
    );
    return [
      {
        sql: `EXISTS(SELECT 1 FROM reward_offers WHERE program_id=? AND offer_id=? AND state='open' AND input_hash=? AND song_key=? AND drawing_id=? AND opens_at=? AND cutoff_at=? AND opens_at<=${DANCE_DB_NOW} AND cutoff_at>${DANCE_DB_NOW})`,
        values: [
          s.offerProgramId,
          row.offer_id,
          row.input_hash,
          row.song_key,
          row.drawing_id,
          row.opens_at,
          row.cutoff_at,
        ],
      },
    ];
  }
  async function select(
    actor: DancePrivateActor,
    target: DanceProductionTarget,
    // A new take needs the song to be on. One already started may finish.
    options: { newTake?: boolean } = {},
    publication = resources.publication,
  ) {
    insist(
      validDanceTarget(target) && target.communityId === community,
      "dance_preparation_target_changed",
      409,
    );
    const fences = [...(await context()), await account(actor)];
    const selected = await resources.selected(
        target.songKey,
        target.reference?.id ?? null,
        target.offerId,
      ),
      s = selected.song;
    const reference = s.reference
      ? {
          id: s.reference.id,
          revision: s.reference.revision,
          epoch: s.reference.epoch,
          segmentId: s.reference.segmentId,
          segmentLayoutSha256: s.reference.segmentLayoutSha256,
        }
      : null;
    const actual = {
      communityId: community,
      songKey: resources.songKeyForPost(s.postId),
      songRevision: s.songRevision,
      audioSha256: s.audioSha256,
      reference,
      offer: s.offer,
    };
    insist(
      sameDanceTarget(target, targetOf(actual)),
      "dance_preparation_target_changed",
      409,
    );
    if (options.newTake) {
      insist(
        !(await danceSongIsOff(db, community, s.postId)),
        "dance_song_off",
        409,
      );
      insist(
        !(await songChange(db, community, s.postId)).withdrawnAt,
        "public_song_not_found",
        404,
      );
      fences.push(
        danceSongOnFence(community, s.postId),
        songShownFence(community, s.postId),
      );
    }
    const proved = async () => {
      const published = await publication(target.songKey, s);
      return { published, offers: await offer(s) };
    };
    const leased = async () => {
      if (!reference) return null;
      insist(
        input.referenceAccess && s.reference,
        "dance_reference_access_missing",
        503,
      );
      return input.referenceAccess({
        communityId: community,
        accountId: actor.accountId,
        resourceId: s.reference.resourceId,
        target,
        interval: {
          startSample: s.startSample,
          durationSamples: s.durationSamples,
        },
        reference,
        mediaEpoch: policy.mediaEpoch,
      });
    };
    // Neither needs the other. The song is still the first reason to refuse.
    const [{ published, offers }, lease] = await together([proved(), leased()]);
    fences.push(selected.fence, published.fence, ...offers);
    let referenceGrant: {
      target: DanceProductionTarget;
      url: string;
      expiresAt: number;
      renewAt: number;
    } | null = null;
    if (lease) {
      const url = new URL(lease.url);
      insist(
        url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.hash &&
          Number.isSafeInteger(lease.renewAt) &&
          lease.renewAt > Date.now() &&
          Number.isSafeInteger(lease.expiresAt) &&
          lease.expiresAt > lease.renewAt,
        "dance_reference_access_expired",
        410,
      );
      referenceGrant = {
        target: structuredClone(target),
        url: lease.url,
        expiresAt: lease.expiresAt,
        renewAt: lease.renewAt,
      };
      fences.push(lease.fence, {
        sql: `${DANCE_DB_NOW}<?`,
        values: [lease.renewAt],
      });
    }
    const now = await clockNow(),
      expiry = Math.min(
        now + policy.captureTtlMs,
        s.offer?.cutoffAtMs ?? Number.MAX_SAFE_INTEGER,
      );
    const capture: Snapshot = {
      version: "pirate.dance/2",
      ...actual,
      learner: { accountId: actor.accountId, wallet: actor.wallet },
      songDurationSamples: s.songDurationSamples,
      manifestSha256: s.manifestSha256,
      audioSha256: s.audioSha256,
      mediaPolicyVersion: DANCE_PRIVATE_MEDIA_POLICY.version,
      mediaPolicyHash: hashText(policy.mediaPolicyDocument),
      reference,
      startSample: s.startSample,
      durationSamples: s.durationSamples,
      policy: "moderator-review-policy-v2",
      rulesHash: hashText(policy.rulesDocument),
      termsHash: policy.consent.termsHash,
      rubricHash: hashText(policy.rubricText),
      rubricText: policy.rubricText,
      expiresAtMs: expiry,
      expected: {
        configurationRevision: policy.configurationRevision,
        rulesEpoch: policy.rulesEpoch,
        mediaEpoch: policy.mediaEpoch,
      },
      publication: { kind: "private" },
      canonical: null,
    };
    await store.assert(fences);
    return {
      capture,
      consentPolicy: structuredClone(policy.consent),
      fences,
      referenceGrant,
      title: published.title,
    };
  }
  async function current(actor: DancePrivateActor, c: PrivateCaptureV2) {
    insist(
      c.publication.kind === "private" &&
        c.learner.accountId === actor.accountId &&
        c.learner.wallet === actor.wallet,
      "dance_private_account_changed",
      403,
    );
    const selected = await select(actor, targetOf(c));
    const {
      captureId: _id,
      captureHash: _hash,
      consent: _consent,
      reservedAtMs: _at,
      expiresAtMs: _expiry,
      ...original
    } = c;
    const { expiresAtMs: _newExpiry, ...fresh } = selected.capture;
    insist(
      canonical(original) === canonical(fresh),
      "dance_captured_inputs_changed",
      409,
    );
    return selected.fences;
  }
  async function mediaAccess(
    actor: { accountId: string },
    c: PrivateCaptureV2,
  ) {
    insist(
      actor.accountId === c.learner.accountId,
      "dance_private_account_changed",
      403,
    );
    const row = await db
      .prepare(
        "SELECT a.author_id,b.binding_id FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND b.namespace='moss' AND b.network=6343 AND b.subject=?",
      )
      .bind(actor.accountId, c.learner.wallet)
      .first<{ author_id: Hex; binding_id: string }>();
    insist(row, "dance_private_account_changed", 403);
    return current(
      {
        accountId: actor.accountId,
        wallet: c.learner.wallet,
        bindingId: row.binding_id,
        authorId: row.author_id,
      },
      c,
    );
  }
  async function operator(actor: DancePrivateActor) {
    if (input.operator) return input.operator(actor);
    return checkController(actor, await context());
  }
  // Public posts can precede the first Dance selection. Keep the verified
  // configuration and account checks independent of private practice state.
  async function publicVideoOperator(actor: DancePrivateActor) {
    if (input.operator) return input.operator(actor);
    return checkController(actor, [await configurationFence()]);
  }
  const checkController = (actor: DancePrivateActor, base: DanceFence[]) =>
    controllerAuthority({ ...input, config }, actor, base);
  async function list(
    actor: DancePrivateActor,
    songKey: string,
    cursor: string | null,
  ) {
    const normalizedSongKey = bytes32(songKey);
    const after =
      cursor === null
        ? null
        : parseCatalogueCursor(cursor, community, normalizedSongKey);
    const mapped = await db
      .prepare(
        "SELECT post_id FROM dance_host_song_keys WHERE community_id=? AND song_key=?",
      )
      .bind(community, normalizedSongKey)
      .first<{ post_id: string }>();
    if (mapped && (await danceSongIsOff(db, community, mapped.post_id))) {
      const op = await operator(actor);
      await store.assert([...op.fences]);
      return {
        page: {
          version: "pirate.dance-catalogue/1" as const,
          communityId: community,
          accountId: actor.accountId,
          choices: [],
          consent: structuredClone(policy.consent),
          owner: op.allowed,
          cursor: null,
        },
        fences: [...op.fences],
      };
    }
    const controllerWallet =
      "controller" in config && typeof config.controller === "string"
        ? config.controller
        : "";
    const hasOfferRows = await db
      .prepare(
        "SELECT 1 AS present FROM dance_host_selections WHERE community_id=? AND song_key=? AND offer_id!='' LIMIT 1",
      )
      .bind(community, normalizedSongKey)
      .first<{ present: number }>();
    // Only definitive local withdrawals and expiry can be skipped before paging.
    // Legacy references and live publication checks still go through select().
    const candidates = `candidates AS (
      SELECT s.reference_id, s.offer_id, s.song_key, s.body_json,
             m.account_id, COALESCE(m.ready_at, 0) AS ready_at
      FROM dance_host_selections s
      LEFT JOIN community_media m
        ON s.reference_id!=''
       AND m.community_id=s.community_id
       AND m.id=json_extract(s.body_json,'$.reference.resourceId')
      WHERE s.community_id=? AND s.song_key=?
        AND NOT (
          json_extract(m.body,'$.publicationConsent') IS '${VIDEO_CONSENT}'
          AND (m.state IN ('withdrawn','revoked','expired') OR m.expires_at<=${DANCE_DB_NOW})
        )
    )`;
    if (hasOfferRows) {
      const orphaned = await db
        .prepare(
          `WITH ${candidates}
           SELECT 1 AS orphaned FROM candidates s
           WHERE s.offer_id!=''
             AND NOT EXISTS(
               SELECT 1 FROM reward_offers o
               WHERE o.program_id=json_extract(s.body_json,'$.offerProgramId')
                 AND o.offer_id=s.offer_id
                 AND o.song_key=s.song_key
             )
           LIMIT 1`,
        )
        .bind(community, normalizedSongKey)
        .first<{ orphaned: number }>();
      insist(!orphaned, "dance_offer_changed", 409);
    }
    const afterClause = after
      ? `WHERE (
           priority > ?
           OR (priority = ? AND ready_at < ?)
           OR (priority = ? AND ready_at = ? AND reference_id < ?)
           OR (priority = ? AND ready_at = ? AND reference_id = ? AND offer_id > ?)
         )`
      : "";
    const afterParams: Array<string | number> = after
      ? [
          after.priority,
          after.priority,
          after.readyAt,
          after.priority,
          after.readyAt,
          after.referenceId,
          after.priority,
          after.readyAt,
          after.referenceId,
          after.offerId,
        ]
      : [];
    type CatalogueListRow = {
      reference_id: string;
      offer_id: string;
      priority: 0 | 1 | 2;
      ready_at: number;
    };
    // Communities without offers need no reward tables.
    const offers = hasOfferRows
      ? `active_offers AS (
           SELECT s.reference_id, s.offer_id, s.ready_at
           FROM candidates s
           JOIN reward_offers o
             ON o.program_id=json_extract(s.body_json,'$.offerProgramId')
            AND o.offer_id=s.offer_id
            AND o.song_key=s.song_key
           WHERE s.offer_id!=''
             AND o.state='open'
             AND o.opens_at<=${DANCE_DB_NOW}
             AND o.cutoff_at>${DANCE_DB_NOW}
         ),`
      : "";
    const rows = (
      await db
        .prepare(
          `WITH ${candidates}, ${offers}
           visible AS (
             ${hasOfferRows ? `SELECT reference_id, offer_id, 0 AS priority, ready_at
                               FROM active_offers UNION ALL` : ""}
             SELECT s.reference_id, s.offer_id,
               CASE
                 WHEN s.reference_id!='' AND s.account_id IS NOT NULL AND EXISTS(
                   SELECT 1
                   FROM community_accounts a
                   JOIN credential_bindings b ON b.account_id=a.account_id
                   WHERE a.account_id=s.account_id
                     AND b.namespace='moss'
                     AND b.network=6343
                     AND LOWER(b.subject)=LOWER(?)
                 ) THEN 1
                 ELSE 2
               END AS priority,
               s.ready_at
             FROM candidates s
             WHERE s.offer_id=''
               ${hasOfferRows ? `AND (s.reference_id='' OR NOT EXISTS(
                 SELECT 1 FROM active_offers ao WHERE ao.reference_id=s.reference_id
               ))` : ""}
           )
           SELECT reference_id, offer_id, priority, ready_at
           FROM visible
           ${afterClause}
           ORDER BY priority ASC, ready_at DESC, reference_id DESC, offer_id ASC
           LIMIT ?`,
        )
        .bind(
          community,
          normalizedSongKey,
          controllerWallet,
          ...afterParams,
          DANCE_CATALOGUE_PAGE_SIZE + 1,
        )
        .all<CatalogueListRow>()
    ).results;
    const hasMore = rows.length > DANCE_CATALOGUE_PAGE_SIZE;
    const pageRows = hasMore
      ? rows.slice(0, DANCE_CATALOGUE_PAGE_SIZE)
      : rows;
    const choices = [],
      op = await operator(actor),
      fences = [...op.fences];
    // Choices on one page share a song, so they share one proof of it. The key
    // holds every selected field that publication() checks.
    const proofs = new Map<
      string,
      Awaited<ReturnType<typeof resources.publication>>
    >();
    const publicationOnce: typeof resources.publication = async (key, s) => {
      const id = canonical([
        key,
        s.postId,
        s.songRevision,
        s.manifestSha256,
        s.audioSha256,
      ]);
      const known = proofs.get(id);
      if (known) return known;
      const prove = () => resources.publication(key, s),
        proof = await (input.keptSongs?.("songdance", hashText(id), config, prove, {
          // It names the index's place, which goes back with a replaced block.
          holds: ({ fence }) =>
            store.assert([fence]).then(
              () => true,
              (error: unknown) => {
                if (error instanceof CommunityError && error.code === "dance_fence_changed") return false;
                throw error;
              },
            ),
        }) ?? prove());
      proofs.set(id, proof);
      return proof;
    };
    for (const row of pageRows) {
      const chosen = await resources.selected(
          normalizedSongKey,
          row.reference_id || null,
          row.offer_id || null,
        ),
        s = chosen.song;
      const target = {
        communityId: community,
        songKey: normalizedSongKey,
        songRevision: s.songRevision,
        audioSha256: s.audioSha256,
        reference: s.reference
          ? { id: s.reference.id, revision: s.reference.revision }
          : null,
        offerId: s.offer?.offerId ?? null,
      };
      let selected;
      try {
        selected = await select(actor, target, {}, publicationOnce);
      } catch (error) {
        // A stale routine cannot remove other choices or grant a playback lease.
        if (target.reference && error instanceof CommunityError &&
            error.code === "dance_public_reference_unavailable") continue;
        throw error;
      }
      fences.push(...selected.fences);
      choices.push({
        ...target,
        title: selected.title,
        durationMs: s.durationSamples / 48,
        playback: selected.referenceGrant
          ? ("ready" as const)
          : ("unavailable" as const),
        recordingAllowed: true,
      });
    }
    await store.assert(fences);
    const last = pageRows.length > 0 ? pageRows[pageRows.length - 1]! : null;
    const nextCursor =
      hasMore && last
        ? JSON.stringify({
            v: 1,
            communityId: community,
            songKey: normalizedSongKey,
            priority: last.priority,
            readyAt: last.ready_at,
            referenceId: last.reference_id,
            offerId: last.offer_id,
          } satisfies DanceCatalogueCursor)
        : null;
    return {
      page: {
        version: "pirate.dance-catalogue/1" as const,
        communityId: community,
        accountId: actor.accountId,
        choices,
        consent: structuredClone(policy.consent),
        owner: op.allowed,
        cursor: nextCursor,
      },
      fences,
    };
  }
  async function guide(actor: DancePrivateActor, c: PrivateCaptureV2) {
    const fences = await current(actor, c),
      mapping = await resources.mapping(c.songKey);
    await store.assert([...fences, mapping.fence]);
    return {
      communityId: community,
      songKey: c.songKey,
      songRevision: c.songRevision,
      audioSha256: c.audioSha256,
      access: "public" as const,
      playback_url:
        config.app.origin + "/api/public/posts/" + mapping.postId + "/audio",
    };
  }
  const active = (actor: { accountId: string }) =>
    activeCommunityAccount(db, actor);
  async function publishedSong(songKey: string, revision: number) {
    const row = await db
      .prepare(
        "SELECT reference_id,offer_id FROM dance_host_selections WHERE community_id=? AND song_key=? ORDER BY reference_id,offer_id LIMIT 1",
      )
      .bind(community, bytes32(songKey))
      .first<{ reference_id: string; offer_id: string }>();
    insist(row, "dance_selection_missing", 503);
    const selected = await resources.selected(
        songKey,
        row.reference_id || null,
        row.offer_id || null,
      ),
      s = selected.song;
    insist(revision === s.songRevision, "dance_publication_changed", 409);
    const published = await resources.publication(songKey, s);
    await store.assert([selected.fence, published.fence, ...(await context())]);
    return {
      communityId: community,
      songKey,
      songRevision: revision,
      audioSha256: s.audioSha256.slice(2),
      durationSamples: s.songDurationSamples,
      title: published.title,
    };
  }
  async function releaseSourceFences(c: PrivateCaptureV2): Promise<DanceFence[]> {
    const selected = await resources.selected(
      c.songKey,
      c.reference?.id ?? null,
      c.offer?.offerId ?? null,
    );
    const s = selected.song;
    insist(
      s.songRevision === c.songRevision &&
        s.manifestSha256 === c.manifestSha256 &&
        s.audioSha256 === c.audioSha256,
      "dance_publication_changed",
      409,
    );
    const published = await resources.publication(c.songKey, s);
    return [...(await context()), selected.fence, published.fence];
  }
  const policyHash = hashJson(policy);
  async function checkCurrent() {
    await input.current?.();
    if (input.currentConfiguration) {
      insist(
        canonical(await input.currentConfiguration()) === canonical(config),
        "dance_private_configuration_changed",
        409,
      );
    }
  }
  function requireController(actor: DancePrivateActor) {
    const controller =
      "controller" in config && typeof config.controller === "string"
        ? config.controller
        : null;
    insist(
      controller !== null &&
        actor.wallet.toLowerCase() === controller.toLowerCase(),
      "dance_song_selection_forbidden",
      403,
    );
    return controller;
  }
  /** Give one published song its Dance selection without asking the controller.
   * With a postId, that song, right after its publication. Without one, a
   * maintenance tick: a single attempt at any song still waiting, and only
   * while nothing is being published or broadcast. Repeats and races settle on
   * the same row, and a song switched off in the meantime stays without one. */
  async function enableWaitingSong(justPublished?: string) {
    const idle = justPublished ? [] : await danceSweepFences(db, community);
    const quiet = async () =>
      !idle.length || (await danceFencesHold(db, idle));
    if (!(await quiet())) return null;
    if (
      !justPublished &&
      !(await songAwaitingDance(db, community, null)) &&
      !(await hasUnindexedPublishedSong(db, community))
    )
      return null;
    await checkCurrent();
    await syncPublicSongs(db, config, input.reads);
    const song = await songAwaitingDance(db, community, justPublished ?? null);
    // Asked again: reading the chain for the song index can take a while.
    if (!song || !(await quiet())) return null;
    const { postId, revision } = song;
    await preparePrivateDanceState({
      db,
      config,
      policy,
      policyHash,
      current: checkCurrent,
    });
    try {
      await projectPublishedSongDanceSelection({
        db,
        config,
        reads: input.reads,
        currentConfiguration:
          input.currentConfiguration ?? (async () => structuredClone(config)),
        postId,
        extraFences: [danceSongOnFence(community, postId), ...idle],
      });
      return { postId, state: "enabled" as const };
    } catch (error) {
      const unusable = audioRefused(error);
      if (unusable)
        await markDanceSongUnsupported(db, community, postId, revision);
      console.warn(
        JSON.stringify({
          event: "dance_song_not_enabled",
          postId,
          code: error instanceof Error ? error.message : "unknown",
        }),
      );
      return {
        postId,
        state: unusable ? ("unsupported" as const) : ("deferred" as const),
      };
    }
  }
  /** The controller's switch for one published song. Off refuses new takes and
   * hides the song's dances. Selections, started takes, reviews and verdicts
   * are kept, so on restores exactly what was there. */
  async function switchSong(
    actor: DancePrivateActor,
    postId: string,
    enabled: boolean,
    sessionFences: readonly DanceFence[],
  ) {
    bytes32(postId);
    const actorFence = await account(actor);
    await checkCurrent();
    requireController(actor);
    const song = await danceSongPublished(db, community, postId);
    // Select before switching on, so a refusal leaves the song as it was.
    if (enabled && !song.selected)
      await selectPublishedSong(actor, postId, { sessionFences });
    const fences = [
      ...sessionFences,
      actorFence,
      await configurationFence(),
    ];
    await store.atomic(fences, [
      danceSongSwitchStatement(db, community, postId, enabled),
    ]);
    return {
      body: {
        version: "pirate.dance-song-switch/1" as const,
        communityId: community,
        postId,
        enabled,
      },
      fences: [actorFence],
    };
  }
  async function selectPublishedSong(
    actor: DancePrivateActor,
    postId: string,
    options: {
      startSample?: number;
      durationSamples?: number;
      offerId?: string;
      referenceId?: string;
      sessionFences?: readonly DanceFence[];
      probe?: Parameters<typeof projectPublishedSongDanceSelection>[0]["probe"];
    } = {},
  ) {
    bytes32(postId);
    const actorFence = await account(actor);
    const authorityFences: DanceFence[] = [
      ...(options.sessionFences ?? []),
      actorFence,
    ];
    await checkCurrent();
    const controllerWallet = requireController(actor);
    let offerBinding:
      | Parameters<typeof projectPublishedSongDanceSelection>[0]["offer"]
      | undefined;
    if (options.offerId !== undefined) {
      danceId(options.offerId);
      const pin = input.verdictSourcePin;
      insist(pin !== undefined, "dance_verdict_publisher_required", 503);
      const songKey = resources.songKeyForPost(postId);
      const matches = (
        await db
          .prepare(
            `SELECT * FROM reward_offers WHERE offer_id=? AND song_key=? AND state='open' AND cutoff_at>${DANCE_DB_NOW}`,
          )
          .bind(options.offerId, songKey)
          .all<OfferRow & { program_id: string }>()
      ).results;
      insist(matches.length === 1, "dance_offer_changed", 409);
      const row = matches[0]!;
      const viewed = offerView(row);
      insist(
        hashJson(offerInput(viewed)) === row.input_hash &&
          viewed.resultSources?.some(
            (hash) => hash.toLowerCase() === pin.sourceHash.toLowerCase(),
          ),
        "dance_offer_changed",
        409,
      );
      const domain = {
        chainId: BigInt(pin.chainId),
        verifier: pin.address.toLowerCase() as Address,
        communityId: bytes32(pin.communityId),
      };
      offerBinding = {
        offerProgramId: row.program_id,
        offer: {
          offerId: row.offer_id,
          offerIdCommitment: danceOfferId(domain, row.offer_id),
          inputHash: row.input_hash,
          sourceHash: pin.sourceHash,
          opensAtMs: row.opens_at,
          cutoffAtMs: row.cutoff_at,
        },
      };
      authorityFences.push({
        sql: `EXISTS(SELECT 1 FROM reward_offers WHERE program_id=? AND offer_id=? AND state='open' AND input_hash=? AND song_key=? AND drawing_id=? AND opens_at=? AND cutoff_at=? AND cutoff_at>${DANCE_DB_NOW})`,
        values: [
          row.program_id,
          row.offer_id,
          row.input_hash,
          row.song_key,
          row.drawing_id,
          row.opens_at,
          row.cutoff_at,
        ],
      });
    }
    let projected: {
      revision: number;
      songKey: Hex;
      selected: DanceSelectedSong;
    };
    if (options.referenceId !== undefined) {
      insist(
        options.startSample === undefined &&
          options.durationSamples === undefined,
        "invalid_fields",
        400,
      );
      const referenceId = bytes32(options.referenceId);
      const songKey = resources.songKeyForPost(postId);
      const baseSelection = await resources.selected(songKey, referenceId, null);
      insist(
        baseSelection.song.reference &&
          baseSelection.song.reference.id === referenceId,
        "dance_reference_unavailable",
        404,
      );
      const resourceId = baseSelection.song.reference.resourceId;
      const mediaRow = await db
        .prepare(
          `SELECT account_id,state,purpose,expires_at,body FROM community_media
           WHERE id=? AND community_id=?`,
        )
        .bind(resourceId, community)
        .first<{
          account_id: string;
          state: string;
          purpose: string;
          expires_at: number;
          body: string;
        }>();
      insist(mediaRow, "dance_reference_unavailable", 404);
      const media = JSON.parse(mediaRow.body) as MediaRecord;
      insist(
        mediaRow.purpose === "public-feed" &&
          media.purpose === "public-feed" &&
          media.accountId === mediaRow.account_id &&
          media.publicConsent === true &&
          media.danceIntent === "new_choreography" &&
          media.submissionId === undefined &&
          media.songKey === songKey,
        "dance_reference_purpose_invalid",
        403,
      );
      insist(
        mediaRow.state === "ready" &&
          media.state === "ready" &&
          !!media.rendition &&
          mediaRow.expires_at > (await clockNow()),
        "dance_reference_media_not_ready",
        409,
      );
      if (offerBinding) {
        const ownerRoutine = await db
          .prepare(
            `SELECT a.created_at account_created,b.binding_id,b.created_at binding_created,b.subject
             FROM community_accounts a
             JOIN credential_bindings b ON b.account_id=a.account_id
             WHERE a.account_id=? AND b.namespace='moss' AND b.network=6343 AND LOWER(b.subject)=LOWER(?)`,
          )
          .bind(mediaRow.account_id, controllerWallet)
          .first<{
            account_created: number;
            binding_id: string;
            binding_created: number;
            subject: string;
          }>();
        insist(ownerRoutine, "dance_routine_offer_owner_only", 403);
        authorityFences.push({
          sql: `EXISTS(SELECT 1 FROM community_media WHERE id=? AND community_id=? AND account_id=? AND state='ready' AND purpose='public-feed')
            AND EXISTS(SELECT 1 FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id
              WHERE a.account_id=? AND a.created_at=? AND b.binding_id=? AND b.created_at=? AND b.namespace='moss' AND b.network=6343 AND b.subject=?)`,
          values: [
            resourceId,
            community,
            mediaRow.account_id,
            mediaRow.account_id,
            ownerRoutine.account_created,
            ownerRoutine.binding_id,
            ownerRoutine.binding_created,
            ownerRoutine.subject,
          ],
        });
      }
      await preparePrivateDanceState({
        db,
        config,
        policy,
        policyHash,
        extraFences: authorityFences,
        current: checkCurrent,
      });
      projected = await projectReadyMediaRoutineSelection({
        db,
        config,
        reads: input.reads,
        currentConfiguration:
          input.currentConfiguration ?? (async () => structuredClone(config)),
        mediaId: resourceId,
        offer: offerBinding,
        extraFences: authorityFences,
        probe: options.probe,
      });
      if (input.ensureReference && projected.selected.reference) {
        await input.ensureReference({
          referenceId: projected.selected.reference.id,
          revision: projected.selected.reference.revision,
          epoch: projected.selected.reference.epoch,
          segmentLayoutSha256:
            projected.selected.reference.segmentLayoutSha256 as Hex,
          configurationRevision: config.configurationRevision,
        });
      }
    } else {
      await preparePrivateDanceState({
        db,
        config,
        policy,
        policyHash,
        extraFences: authorityFences,
        current: checkCurrent,
      });
      projected = await projectPublishedSongDanceSelection({
        db,
        config,
        reads: input.reads,
        currentConfiguration:
          input.currentConfiguration ?? (async () => structuredClone(config)),
        postId,
        startSample: options.startSample,
        durationSamples: options.durationSamples,
        offer: offerBinding,
        extraFences: authorityFences,
        probe: options.probe,
      });
    }
    const ctxRow = await db
      .prepare(
        "SELECT revision FROM dance_host_context WHERE community_id=?",
      )
      .bind(community)
      .first<{ revision: number }>();
    insist(ctxRow, "dance_host_context_missing", 503);
    return {
      body: {
        version: "pirate.dance-song-selection/1" as const,
        communityId: community,
        accountId: actor.accountId,
        postId,
        songKey: projected.songKey,
        contextRevision: ctxRow.revision,
        selectionRevision: projected.revision,
        selected: projected.selected,
      },
      fences: [...(await context()), actorFence],
    };
  }
  async function hostReady() {
    try {
      const fences = await context();
      await store.assert(fences);
      return true;
    } catch {
      return false;
    }
  }
  return {
    policyHash,
    reviewerConsent,
    hostReady,
    selectPublishedSong,
    enableWaitingSong,
    switchSong,
    songExceptions: () => danceSongExceptions(db, community),
    context,
    configurationFence,
    account,
    operator,
    publicVideoOperator,
    now: input.now,
    select: (
      actor: DancePrivateActor,
      target: DanceProductionTarget,
      options?: { newTake?: boolean },
    ) => select(actor, target, options),
    current,
    mediaAccess,
    releaseSourceFences,
    list,
    guide,
    active,
    publishedSong,
    songKeyForPost: resources.songKeyForPost,
  };
}
