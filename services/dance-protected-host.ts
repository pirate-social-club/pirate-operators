/** Server-owned protected host facts over the existing selected-catalogue and
 * exact account/V4 consent readers, plus community-media reference playback
 * leases that recheck the exact ready routine resource and canonical song on
 * every grant. */
import type { PublicClient } from "viem";
import { isBlocked } from "../packages/community/blocks.ts";
import { bytes32, CommunityError, insist, integer } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { isVideoPostUnavailable, verifiedVideo } from "../packages/community-media/video-post.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import type { DanceCanonicalSource } from "../packages/dance-chain/reader.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { DANCE_DB_NOW } from "../packages/dance/store.ts";
import { danceId } from "../packages/dance/validation.ts";
import type { CommunityMediaPorts } from "./community-media-ports.ts";
import { createDanceAccountFacts } from "./dance-account-facts.ts";
import {
  createDanceSelectedCatalogue,
  type DanceReferenceAccess,
} from "./dance-selected-catalogue.ts";
import type { PublicReadPorts } from "./community-public.ts";

const MEDIA_UUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export const closedDanceReferenceAccess: DanceReferenceAccess = async () => {
  insist(false, "dance_reference_access_unavailable", 503);
  throw new Error("unreachable");
};

/** Short-lived HTTPS playback lease over an exact ready 6-15 s public-feed
 * media resource, bound by an atomic D1 row fence and canonical song recheck.
 * Ordinary < 6 s clips and private-review participant takes are refused. */
export function createCommunityMediaReferenceAccess(input: {
  db: D1Database;
  origin: string;
  song: CommunityMediaPorts["song"];
  publicVideo?: Pick<NonNullable<CommunityMediaPorts["video"]>, "currentConfiguration" | "reads">;
  now?: () => number;
  leaseMs?: number;
}): DanceReferenceAccess {
  const originUrl = new URL(input.origin);
  insist(
    originUrl.protocol === "https:" &&
      !originUrl.username &&
      !originUrl.password &&
      originUrl.pathname === "/" &&
      !originUrl.search &&
      !originUrl.hash,
    "dance_reference_origin_invalid",
    503,
  );
  const origin = originUrl.origin;
  const leaseMs = integer(input.leaseMs ?? 15 * 60_000, 60_000, 3_600_000);
  const clock = input.now ?? Date.now;

  return async ({
    communityId,
    accountId,
    resourceId,
    target,
    interval,
    reference,
  }) => {
    bytes32(communityId);
    danceId(accountId);
    insist(MEDIA_UUID_RE.test(resourceId), "dance_reference_unavailable", 404);
    insist(
      target.communityId === communityId &&
        !!target.reference &&
        target.reference.id === reference.id &&
        target.reference.revision === reference.revision,
      "dance_reference_changed",
      409,
    );

    const row = await input.db
      .prepare(
        `SELECT revision,state,purpose,expires_at,body,${isBlocked("account_id")} AS blocked
        FROM community_media WHERE id=? AND community_id=?`,
      )
      .bind(resourceId, communityId)
      .first<{
        revision: number;
        state: string;
        purpose: string;
        expires_at: number;
        body: string;
        blocked: number;
      }>();
    insist(row, "dance_reference_unavailable", 404);
    // The list of dances passes over it, and its video would not play.
    insist(!row.blocked, "dance_public_reference_unavailable", 410);

    const record = JSON.parse(row.body) as MediaRecord;
    insist(
      row.purpose === "public-feed" &&
        record.purpose === "public-feed" &&
        record.publicConsent === true &&
        record.danceIntent === "new_choreography" &&
        record.submissionId === undefined,
      "dance_reference_unavailable",
      403,
    );
    insist(
      row.state === "ready" &&
        record.state === "ready" &&
        !!record.rendition &&
        record.expiresAt === row.expires_at,
      record.publicationConsent ? "dance_public_reference_unavailable" : "dance_reference_unavailable",
      410,
    );
    insist(
      Number.isSafeInteger(record.startSample) &&
        record.startSample >= 0 &&
        Number.isSafeInteger(record.durationSamples) &&
        record.durationSamples >= DANCE_PRIVATE_MEDIA_POLICY.minSamples &&
        record.durationSamples <= DANCE_PRIVATE_MEDIA_POLICY.maxSamples &&
        record.durationSamples % 48 === 0,
      "dance_interval_invalid",
      409,
    );
    insist(
      record.id === resourceId &&
        record.communityId === communityId &&
        record.songKey === target.songKey &&
        record.songRevision === target.songRevision &&
        `0x${record.audioSha256}` === target.audioSha256 &&
        record.startSample === interval.startSample &&
        record.durationSamples === interval.durationSamples,
      "dance_reference_changed",
      409,
    );

    const checkSong: CommunityMediaPorts["song"] = async (_key, _revision, head) => {
      const canonicalSong = await input.song(record.songKey, record.songRevision, head);
      insist(
        canonicalSong.communityId === communityId &&
          canonicalSong.songKey === record.songKey &&
          canonicalSong.songRevision === record.songRevision &&
          canonicalSong.audioSha256 === record.audioSha256 &&
          record.startSample + record.durationSamples <=
            canonicalSong.durationSamples,
        record.publicationConsent ? "dance_song_revision_changed" : "dance_reference_changed",
        409,
      );
      return canonicalSong;
    };
    if (record.publicationConsent) {
      const video = input.publicVideo;
      insist(video, "dance_public_reference_unavailable", 410);
      // Local readiness is insufficient after an external hide or quarantine.
      // Only a fresh, verified post may grant access to this routine.
      const config = await video.currentConfiguration();
      try {
        await verifiedVideo(record, config, video.reads, checkSong);
      } catch (error) {
        if (!(error instanceof CommunityError) || !isVideoPostUnavailable(error.code))
          throw error;
        throw new CommunityError("dance_public_reference_unavailable", 410);
      }
    } else {
      await checkSong(record.songKey, record.songRevision);
    }
    const now = clock();
    insist(row.expires_at > now + 2_000, "dance_reference_access_expired", 410);
    const expiresAt = Math.min(row.expires_at, now + leaseMs);
    const renewAt = now + Math.max(1_000, Math.floor((expiresAt - now) / 2));
    insist(
      renewAt > Date.now() && expiresAt > renewAt,
      "dance_reference_access_expired",
      410,
    );

    return {
      url: `${origin}/api/media/${resourceId}/playback`,
      expiresAt,
      renewAt,
      fence: {
        sql: `EXISTS(SELECT 1 FROM community_media WHERE id=? AND community_id=? AND revision=? AND state='ready' AND purpose='public-feed' AND expires_at=? AND json_remove(body,'$.renditionTrimmed')=json_remove(?,'$.renditionTrimmed') AND expires_at>${DANCE_DB_NOW})`,
        values: [
          resourceId,
          communityId,
          row.revision,
          row.expires_at,
          row.body,
        ],
      },
    };
  };
}

export function createDanceProtectedHostProducers(input: {
  db: D1Database;
  source: DanceCanonicalSource;
  config: CommunityConfig;
  client: PublicClient;
  reads: PublicReadPorts;
  referenceAccess?: DanceReferenceAccess;
}) {
  insist(
    input.client === input.reads.client &&
      input.config.communityId === input.source.domain.communityId &&
      input.config.chainId === 6343 && input.source.domain.chainId === 6343n &&
      input.config.directory === input.source.pin.directory &&
      input.config.postsContract === input.source.pin.posts &&
      input.config.learningRecords === input.source.pin.v4 &&
      input.config.publisher === input.source.pin.fixedPublisher &&
      input.reads.profile.address === input.source.pin.posts &&
      input.reads.profile.runtimeCodeHash === input.source.pin.postsRuntimeHash,
    "dance_protected_host_source_changed",
    503,
  );
  const accounts = createDanceAccountFacts(input);
  const catalogue = createDanceSelectedCatalogue({
    ...input,
    accounts,
    referenceAccess: input.referenceAccess ?? closedDanceReferenceAccess,
  });
  return { accounts, catalogue };
}
