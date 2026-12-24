import { captureNativeBusiness } from "../community/native-business-binding.ts";
import {
  VIDEO_CONSENT,
  type MediaQuota,
  type MediaRecord,
  type MediaReviewWitness,
} from "./contracts.ts";
import { PUBLIC_CLIP as publication, UNFINISHED_PUBLIC_REMOVAL } from "./public-removal.ts";
import { MAX_MEDIA_BYTES, PUBLIC_RETENTION_MS, requireMedia } from "./validation.ts";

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
  perCommunityDaily: 200,
  bytesPerCommunity: 4 * 1024 * 1024 * 1024,
};
const erasing = "json_extract(body,'$.erasePending')=1";
const active = `(state NOT IN ('withdrawn','revoked','expired') OR ${erasing})`;
/** Posted videos and dances that wait for a reviewer are finished: the member
 * can do nothing more about them. One that failed holds no place either, and
 * needs one again when its member retries it. A removal holds its place until it
 * is done, or until only its public post is left and that is tried at long
 * intervals. */
const unfinished = `${active} AND json_extract(body,'$.removalRest') IS NULL AND (coalesce(${erasing},0) OR NOT (state='failed' OR (state='ready' AND
  (purpose='public-feed' OR json_extract(body,'$.submissionId') IS NOT NULL))))`;
const waiting = "(state='publishing' AND json_extract(body,'$.waitingSince') IS NOT NULL)";
/** Those that may be sent to storage now, oldest first. The rest wait. One that
 * was refused rests until its time and holds up nobody. */
const turns = (now: number, communityId: string, quota?: Partial<MediaQuota>) => {
  const limit = quota?.perCommunityDaily ?? defaultQuota.perCommunityDaily;
  requireMedia(Number.isSafeInteger(limit) && limit > 0, "media_quota_unconfigured", 503);
  const free = `max(0, ? - (SELECT count(*) FROM community_media
    WHERE community_id=? AND json_extract(body,'$.storedAt') > ?))`;
  const due = `community_id=? AND ${waiting} AND json_extract(body,'$.waitingSince') <= ?`;
  return {
    /** Every waiting one has a place, and there is one more. */
    spare: `(SELECT count(*) FROM community_media WHERE ${due}) < ${free}`,
    sql: `SELECT id FROM community_media WHERE ${due}
      ORDER BY json_extract(body,'$.waitingSince'), id LIMIT ${free}`,
    values: [communityId, now, limit, communityId, now - DAY_MS],
  };
};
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

/** Each upload that is not converted yet can still get a copy of this size. */
const unconverted = "state IN ('uploading','receiving','queued','processing')";
function spaceLimit(
  communityId: string,
  sourceBytes: number,
  now: number,
  quota?: Partial<MediaQuota>,
) {
  const code = "media_capacity_full";
  // The free space already misses what is stored, but not what was promised to
  // uploads that have not arrived, nor the copies that are still to be made.
  return quota?.room !== undefined
    ? {
        code,
        sql: `(SELECT coalesce(sum(CASE WHEN state IN ('uploading','receiving')
          THEN json_extract(body,'$.sourceBytes') ELSE 0 END + ?),0) FROM community_media
          WHERE community_id=? AND ${unconverted}) + ? <= ?`,
        values: [MAX_MEDIA_BYTES, communityId, sourceBytes + MAX_MEDIA_BYTES, quota.room],
      }
    : {
        code,
        sql: `(SELECT coalesce(sum(${stored}),0) FROM community_media
          WHERE community_id=? AND ${active}) + ? <= ?`,
        values: [
          now - PUBLIC_RETENTION_MS,
          communityId,
          sourceBytes,
          quota?.bytesPerCommunity ?? defaultQuota.bytesPerCommunity,
        ],
      };
}

/** Every upload and Dance release meets these limits in the statement that
 * records it. Each names its own refusal. None looks at a member's posted
 * videos beyond today's, and a community that is over a limit keeps all it has. */
export function mediaCapacity(record: MediaRecord, quota?: Partial<MediaQuota>) {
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
      // One that waits for its turn is not refused, and does not refuse others.
      sql: count(`${unfinished} AND NOT ${waiting}`),
      values: [communityId, perCommunity],
    },
    spaceLimit(communityId, record.sourceBytes, createdAt, quota),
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
  /** A member's own Dance take, which nobody else may watch. */
  async isPrivateRecording(id: string) {
    const row = await this.db
      .prepare("SELECT 1 AS found FROM community_media WHERE id=? AND community_id=? AND purpose='private-review'")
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
    quota?: Partial<MediaQuota>,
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
      await this.nameLimit(capacity.limits);
      // Room came free between the two reads.
      requireMedia(false, "media_capacity_full", 429);
    }
    return JSON.parse(row.body) as MediaRecord;
  }
  /** Refuses by the first limit that is met. */
  private async nameLimit(limits: ReturnType<typeof mediaCapacity>["limits"]) {
    for (const { code, sql, values } of limits)
      requireMedia(await this.allowed({ sql, values }), code, 429);
  }
  /** Takes a failed one up again, under the limits of a new upload. Its recording
   * is on the disk already, and only the copy still needs room. */
  async resume(
    failed: MediaRecord,
    changes: Partial<MediaRecord>,
    now: number,
    quota?: Partial<MediaQuota>,
  ): Promise<MediaRecord> {
    const capacity = mediaCapacity({ ...failed, sourceBytes: 0, createdAt: now }, quota);
    try {
      return await this.save(failed, changes, capacity);
    } catch (error) {
      // Another tab may have taken it up, and then no limit refused this.
      if ((await this.get(failed.id)).revision === failed.revision)
        await this.nameLimit(capacity.limits);
      throw error;
    }
  }
  async save(
    before: MediaRecord,
    changes: Partial<MediaRecord>,
    fence?: MediaReservationFence,
  ): Promise<MediaRecord> {
    const next = { ...before, ...changes, revision: before.revision + 1 };
    const result = await this.db
      .prepare(
        `UPDATE community_media SET revision=?,state=?,expires_at=?,ready_at=?,body=?
      WHERE id=? AND community_id=? AND revision=?${fence ? ` AND (${fence.sql})` : ""}`,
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
        ...(fence?.values ?? []),
      )
      .run();
    requireMedia(result.meta.changes === 1, "media_state_changed", 409);
    return next;
  }
  /** Whether a video may be sent to storage today. One that has not waited yet
   * goes behind all that do. */
  storageTurn(
    record: MediaRecord,
    now: number,
    quota?: Partial<MediaQuota>,
  ): MediaReservationFence {
    const turn = turns(now, this.communityId, quota);
    return record.waitingSince !== undefined
      ? { sql: `? IN (${turn.sql})`, values: [record.id, ...turn.values] }
      : { sql: turn.spare, values: turn.values };
  }
  async allowed(fence: MediaReservationFence) {
    return !!(await this.db
      .prepare(`SELECT 1 AS allowed WHERE ${fence.sql}`)
      .bind(...fence.values)
      .first());
  }
  /** The first waiting videos whose turn it is. */
  async storageTurns(now: number, most: number, quota?: Partial<MediaQuota>) {
    const { sql, values } = turns(now, this.communityId, quota);
    const rows = await this.db.prepare(`SELECT id FROM (${sql}) LIMIT ?`)
      .bind(...values, most).all<{ id: string }>();
    return rows.results.map((row) => row.id);
  }
  /** Whether an upload of this size still fits, by the limit that refuses it. */
  hasSpace(sourceBytes: number, now: number, quota?: Partial<MediaQuota>) {
    return this.allowed(spaceLimit(this.communityId, sourceBytes, now, quota));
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
  /** Removals of public clips that were asked for before this time and are still
   * not finished in storage or on the chain. */
  async lateRemovals(before: number, limit: number) {
    const rows = await this.db
      .prepare(
        `SELECT id,at FROM (SELECT id,coalesce(json_extract(body,'$.removedAt'),
             json_extract(body,'$.readyAt'),json_extract(body,'$.createdAt')) AS at
           FROM community_media WHERE community_id=? AND ${UNFINISHED_PUBLIC_REMOVAL})
         WHERE at<=? ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .bind(this.communityId, before, limit)
      .all<{ id: string; at: number }>();
    return rows.results;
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
