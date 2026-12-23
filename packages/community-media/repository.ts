import { captureNativeBusiness } from "../community/native-business-binding.ts";
import {
  VIDEO_CONSENT,
  type MediaQuota,
  type MediaRecord,
  type MediaReviewWitness,
} from "./contracts.ts";
import { PUBLIC_CLIP as publication, UNFINISHED_PUBLIC_REMOVAL } from "./public-removal.ts";
import { PUBLIC_RETENTION_MS, requireMedia } from "./validation.ts";

/** A fixed predicate from the admitted runtime, never from browser input. */
export interface MediaReservationFence {
  sql: string;
  values: (string | number | null)[];
}
const DAY_MS = 86_400_000;
const defaultQuota = {
  perAccount: 5,
  perCommunity: 100,
  perAccountDaily: 20,
  bytesPerCommunity: 4 * 1024 * 1024 * 1024,
};
const erasing = "json_extract(body,'$.erasePending')=1";
const active = `(state NOT IN ('withdrawn','revoked','expired') OR ${erasing})`;
/** Posted videos and dances that wait for a reviewer are finished: the member
 * can do nothing more about them. A removal holds its place until it is done. */
const unfinished = `${active} AND (coalesce(${erasing},0) OR NOT (state='ready' AND
  (purpose='public-feed' OR json_extract(body,'$.submissionId') IS NOT NULL)))`;
/** The rule by which recoverCommunityMedia deletes the converted copy of a
 * posted video. The record keeps its key, so the rule is repeated here. */
const trimmed = `(state='ready' AND ${publication}
  AND json_extract(body,'$.videoPost.transactionHash') IS NOT NULL
  AND json_extract(body,'$.danceIntent') IS NOT 'new_choreography'
  AND coalesce(json_extract(body,'$.videoPost.routinePending'),0)=0
  AND json_extract(body,'$.readyAt') <= ?)`;
/** Bytes on this server's disk: the upload, from its reservation until it is
 * deleted, and the converted copy. */
const stored = `CASE WHEN json_extract(body,'$.sourceKey') IS NOT NULL
    OR state IN ('uploading','receiving')
    OR (json_extract(body,'$.renditionKey') IS NULL AND ${erasing})
  THEN json_extract(body,'$.sourceBytes') ELSE 0 END
  + CASE WHEN json_extract(body,'$.renditionKey') IS NULL OR ${trimmed}
  THEN 0 ELSE coalesce(json_extract(body,'$.rendition.bytes'),0) END`;

/** Every upload and Dance release meets these limits in the statement that
 * records it. Each names its own refusal. None looks at a member's posted
 * videos beyond today's, and a community that is over a limit keeps all it has. */
export function mediaCapacity(record: MediaRecord, quota?: MediaQuota) {
  const { perAccount, perCommunity, perAccountDaily, bytesPerCommunity } = {
    ...defaultQuota,
    ...quota,
  };
  for (const value of [perAccount, perCommunity, perAccountDaily, bytesPerCommunity])
    requireMedia(
      Number.isSafeInteger(value) && value > 0,
      "media_quota_unconfigured",
      503,
    );
  const { communityId, accountId, createdAt } = record;
  const count = (where: string) =>
    `(SELECT count(*) FROM community_media WHERE community_id=? AND ${where}) < ?`;
  const limits = [
    {
      code: "media_capacity_full_unfinished",
      sql: count(`account_id=? AND ${unfinished}`),
      values: [communityId, accountId, perAccount],
    },
    {
      code: "media_capacity_full_community",
      sql: count(unfinished),
      values: [communityId, perCommunity],
    },
    {
      code: "media_capacity_full",
      sql: `(SELECT coalesce(sum(${stored}),0) FROM community_media
        WHERE community_id=? AND ${active}) + ? <= ?`,
      values: [
        createdAt - PUBLIC_RETENTION_MS,
        communityId,
        record.sourceBytes,
        bytesPerCommunity,
      ],
    },
  ];
  // Every posted video is kept in storage that the community's owner pays for,
  // also one that was removed the same day. One that never got there is not.
  if (
    record.purpose === "public-feed" &&
    record.publicationConsent === VIDEO_CONSENT
  )
    limits.push({
      code: "media_capacity_full_today",
      sql: count(`account_id=? AND ${publication}
        AND json_extract(body,'$.createdAt') > ?
        AND (state NOT IN ('withdrawn','revoked','expired','failed')
          OR json_extract(body,'$.videoPost') IS NOT NULL)`),
      values: [communityId, accountId, createdAt - DAY_MS, perAccountDaily],
    });
  return {
    sql: limits.map((limit) => limit.sql).join(" AND "),
    values: limits.flatMap((limit) => limit.values),
    limits,
  };
}

export class MediaRepository {
  readonly db: D1Database;
  readonly communityId: string;
  constructor(db: D1Database, communityId: string) {
    this.db = db;
    this.communityId = communityId;
  }
  /** Whether this clip was published for everyone, by its own record. A private
   * clip has the same playback address, so the address never decides it. */
  async isPublicClip(id: string) {
    const row = await this.db
      .prepare(
        `SELECT 1 AS found FROM community_media WHERE id=? AND community_id=? AND ${publication}`,
      )
      .bind(id, this.communityId)
      .first();
    return !!row;
  }
  async get(id: string): Promise<MediaRecord> {
    const row = await this.db
      .prepare("SELECT body FROM community_media WHERE id=? AND community_id=?")
      .bind(id, this.communityId)
      .first<{ body: string }>();
    requireMedia(row, "media_not_found", 404);
    return JSON.parse(row.body) as MediaRecord;
  }
  async reserve(
    record: MediaRecord,
    quota?: MediaQuota,
    fence?: MediaReservationFence,
  ): Promise<MediaRecord> {
    const capacity = mediaCapacity(record, quota);
    // Capacity is reserved in the same statement as intent. Uncollected and
    // pending-erasure bytes retain capacity until the recovery sweep removes them.
    const guard = fence ? `AND (${fence.sql})` : "";
    if (fence)
      requireMedia(
        fence.sql.trim(),
        "media_reservation_fence_unavailable",
        503,
      );
    const insert = this.db
      .prepare(
        `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,body)
      SELECT ?,?,?,?,?,?,?,?,? WHERE ${capacity.sql}
      ${guard} ON CONFLICT(community_id,account_id,request_id) DO NOTHING`,
      )
      .bind(
        record.id,
        record.communityId,
        record.accountId,
        record.requestId,
        record.revision,
        record.state,
        record.purpose,
        record.expiresAt,
        JSON.stringify(record),
        ...capacity.values,
        ...(fence?.values ?? []),
      );
    const native = await captureNativeBusiness(
      this.db,
      "media",
      record.id,
      record.accountId,
      record.requestId,
    );
    await this.db.batch([insert, ...native]);
    const row = await this.db
      .prepare(
        `SELECT body FROM community_media WHERE community_id=? AND account_id=? AND request_id=? ${guard}`,
      )
      .bind(
        this.communityId,
        record.accountId,
        record.requestId,
        ...(fence?.values ?? []),
      )
      .first<{ body: string }>();
    if (!row && fence) {
      const allowed = await this.db
        .prepare(`SELECT 1 AS allowed WHERE (${fence.sql})`)
        .bind(...fence.values)
        .first<{ allowed: number }>();
      requireMedia(
        allowed?.allowed === 1,
        "media_reservation_not_admitted",
        403,
      );
    }
    if (!row) {
      for (const { code, sql, values } of capacity.limits) {
        const free = await this.db
          .prepare(`SELECT 1 AS free WHERE ${sql}`)
          .bind(...values)
          .first();
        requireMedia(free, code, 429);
      }
      // Room came free between the two reads.
      requireMedia(false, "media_capacity_full", 429);
    }
    return JSON.parse(row.body) as MediaRecord;
  }
  async save(
    before: MediaRecord,
    changes: Partial<MediaRecord>,
  ): Promise<MediaRecord> {
    const next = { ...before, ...changes, revision: before.revision + 1 };
    const result = await this.db
      .prepare(
        `UPDATE community_media SET revision=?,state=?,expires_at=?,ready_at=?,body=?
      WHERE id=? AND community_id=? AND revision=?`,
      )
      .bind(
        next.revision,
        next.state,
        next.expiresAt,
        next.readyAt ?? 0,
        JSON.stringify(next),
        before.id,
        this.communityId,
        before.revision,
      )
      .run();
    requireMedia(result.meta.changes === 1, "media_state_changed", 409);
    return next;
  }
  async records(limit = 100, after = ""): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        "SELECT body FROM community_media WHERE community_id=? AND id>? ORDER BY id LIMIT ?",
      )
      .bind(this.communityId, after, limit)
      .all<{ body: string }>();
    return rows.results.map((r) => JSON.parse(r.body) as MediaRecord);
  }
  /** Every attempt raises the row's revision, so a removal that keeps failing
   * falls behind the others. */
  async unfinishedPublicRemovals(limit: number): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media
         WHERE community_id=? AND ${UNFINISHED_PUBLIC_REMOVAL}
         ORDER BY revision, id LIMIT ?`,
      )
      .bind(this.communityId, limit)
      .all<{ body: string }>();
    return rows.results.map((r) => JSON.parse(r.body) as MediaRecord);
  }
  /** The account's own public videos that could not be posted. */
  async failedVideos(accountId: string, limit: number): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media
         WHERE community_id=? AND purpose='public-feed' AND state='failed' AND account_id=?
         ORDER BY COALESCE(json_extract(body,'$.sealedAt'),json_extract(body,'$.createdAt')) DESC, id DESC LIMIT ?`,
      )
      .bind(this.communityId, accountId, limit)
      .all<{ body: string }>();
    return rows.results.map((r) => JSON.parse(r.body) as MediaRecord);
  }
  async ownerVideos(
    accountId: string,
    limit: number,
    cursor?: { readyAt: number; id: string },
  ): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media
         WHERE community_id=? AND account_id=? AND purpose='public-feed'
           AND state NOT IN ('withdrawn','revoked','expired')
           AND (ready_at, id) < (?, ?)
         ORDER BY ready_at DESC, id DESC LIMIT ?`,
      )
      .bind(
        this.communityId,
        accountId,
        cursor?.readyAt ?? Number.MAX_SAFE_INTEGER,
        cursor?.id ?? "~",
        limit,
      )
      .all<{ body: string }>();
    return rows.results.map((r) => JSON.parse(r.body) as MediaRecord);
  }
  /** One author's posted videos, found by their account so that no other
   * account's rows are read. A video without a public author has none here. */
  async authorFeed(
    authorId: string,
    limit: number,
    cursor?: { readyAt: number; id: string },
  ): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media
         WHERE community_id=? AND account_id=(SELECT account_id FROM community_accounts WHERE author_id=?)
           AND +purpose='public-feed' AND +state='ready'
           AND json_extract(body,'$.videoPost.authorId')=?
           AND json_extract(body,'$.videoPost.transactionHash') IS NOT NULL
           AND (ready_at, id) < (?, ?)
         ORDER BY ready_at DESC, id DESC LIMIT ?`,
      )
      .bind(
        this.communityId,
        authorId,
        authorId,
        cursor?.readyAt ?? Number.MAX_SAFE_INTEGER,
        cursor?.id ?? "~",
        limit,
      )
      .all<{ body: string }>();
    return rows.results.map((r) => JSON.parse(r.body) as MediaRecord);
  }
  async feed(
    limit: number,
    cursor?: { readyAt: number; id: string },
  ): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media WHERE community_id=? AND purpose='public-feed' AND state='ready'
      AND (ready_at < ? OR (ready_at = ? AND id < ?)) ORDER BY ready_at DESC,id DESC LIMIT ?`,
      )
      .bind(
        this.communityId,
        cursor?.readyAt ?? Number.MAX_SAFE_INTEGER,
        cursor?.readyAt ?? Number.MAX_SAFE_INTEGER,
        cursor?.id ?? "~",
        limit,
      )
      .all<{ body: string }>();
    return rows.results.map((r) => JSON.parse(r.body) as MediaRecord);
  }
}

/** Embed this fixed predicate in the pending-intent INSERT ... SELECT ... WHERE.
 * Bind these values after the verdict values, never interpolate account input.
 * Reviewer delegation/identity and rules/offer gates belong in that SAME write.
 * This is not the final canonical on-chain ordering fence.
 */
export const MEDIA_COMMIT_GUARD = `EXISTS (SELECT 1 FROM community_media
  WHERE id=? AND community_id=? AND account_id=? AND revision=?
  AND purpose='private-review' AND state='ready' AND expires_at>?
  AND json_extract(body,'$.recordingSha256')=?)`;
export function mediaCommitValues(
  witness: MediaReviewWitness,
  commitAt: number,
) {
  requireMedia(
    Number.isSafeInteger(commitAt) &&
      commitAt >= 0 &&
      commitAt < witness.expiresAt,
    "media_expired",
    409,
  );
  return [
    witness.id,
    witness.communityId,
    witness.accountId,
    witness.revision,
    commitAt,
    witness.recordingSha256,
  ];
}
