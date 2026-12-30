import { isBlocked } from "../community/blocks.ts";
import { captureNativeBusiness } from "../community/native-business-binding.ts";
import { forUnproven, isProven } from "../community/proven.ts";
import {
  VIDEO_CONSENT,
  type MediaQuota,
  type MediaRecord,
  type MediaReviewWitness,
} from "./contracts.ts";
import { MEMBER_VIDEOS_STOPPED, memberVideosStopped } from "./member-videos.ts";
import { PUBLIC_CLIP as publication, UNFINISHED_PUBLIC_REMOVAL } from "./public-removal.ts";
import { MAX_MEDIA_BYTES, MediaError, PUBLIC_RETENTION_MS, requireMedia, UNSUBMITTED_TTL_MS } from "./validation.ts";

/** A fixed predicate from the admitted runtime, never from browser input. */
export interface MediaReservationFence {
  sql: string;
  values: (string | number | null)[];
}
// Rows are retained as tombstones. Each new row and every transition that
// releases pending bytes increases this sum, even if the busy row changes.
const roomRevisionSql = "SELECT coalesce(sum(revision),0) AS generation FROM community_media WHERE community_id=?";
type AdmissionQuota = Partial<MediaQuota> & {
  roomRevision?: number;
  readRoom?: () => Promise<number | undefined>;
};

const DAY_MS = 86_400_000;
/** The community's places are only for files that are being worked on, so empty
 * reservations and failed videos keep nobody out. What is left: somebody with
 * many wallets and many real videos can still make all others but the owner wait. */
const defaultQuota = {
  perAccount: 5,
  perCommunity: 100,
  perAccountDaily: 20,
  perAccountDailyDances: 40,
  perCommunityDaily: 200,
  bytesPerCommunity: 4 * 1024 * 1024 * 1024,
};
const erasing = "json_extract(body,'$.erasePending')=1";
const active = `(state NOT IN ('withdrawn','revoked','expired') OR ${erasing})`;
/** A failed recording still takes one of its author's unfinished places.
 * A retry excludes its own id, so it works even at the limit.
 * Posted videos and dances that wait for a reviewer are finished: the member
 * can do nothing more about them. A removal holds its place until it is done, or
 * until only its public post is left and that is tried at long intervals. */
const unfinished = `${active} AND json_extract(body,'$.removalRest') IS NULL AND (coalesce(${erasing},0) OR NOT (state='ready' AND
  (purpose='public-feed' OR json_extract(body,'$.submissionId') IS NOT NULL)))`;
/** Those that hold one of the community's places: the file is here and not yet
 * posted, or a removal is not finished. */
const working = `${active} AND json_extract(body,'$.removalRest') IS NULL AND (coalesce(${erasing},0) OR
  state IN ('receiving','queued','processing','publishing'))`;
/** Of the places, and of a day's posts, these are only for the owner. */
const OWNER_PLACES = 10;
const forMembers = (limit: number) => limit - Math.min(OWNER_PLACES, Math.floor(limit / 10));
/** And so is the room for one more upload with its copy. */
const OWNER_ROOM = 2 * MAX_MEDIA_BYTES;
const failedFiles = `state='failed' AND (json_extract(body,'$.sourceKey') IS NOT NULL
  OR json_extract(body,'$.renditionKey') IS NOT NULL)`;
/** Fall back to the original limits for rows without a failure timestamp. */
const failedAt = `coalesce(json_extract(body,'$.failedAt'),
  expires_at - CASE purpose WHEN 'public-feed' THEN ${PUBLIC_RETENTION_MS} ELSE ${UNSUBMITTED_TTL_MS} END)`;
const waiting = "(state='publishing' AND json_extract(body,'$.waitingSince') IS NOT NULL)";
/** Those that may be sent to storage now, oldest first. The rest wait. One that
 * was refused rests until its time and holds up nobody. */
const turns = (now: number, communityId: string, quota?: Partial<MediaQuota>) => {
  const limit = quota?.perCommunityDaily ?? defaultQuota.perCommunityDaily;
  requireMedia(Number.isSafeInteger(limit) && limit > 0, "media_quota_unconfigured", 503);
  const due = `community_id=? AND ${waiting} AND json_extract(body,'$.waitingSince') <= ?`;
  // Each group goes in a row of its own, which reaches to another last place:
  // the owner's to the day's, and that of unproven members the least far.
  const row = (owners: boolean, places: number, who = "") => {
    const mine = `${due} AND account_id IS ${owners ? "" : "NOT "}?${who}`;
    const free = `max(0, ${owners ? "?" : `CASE WHEN ${memberVideosStopped} THEN 0 ELSE ? END`}
      - (SELECT count(*) FROM community_media
        WHERE community_id=? AND json_extract(body,'$.storedAt') > ?))`;
    return {
      /** Every waiting one has a place, and there is one more. */
      spare: `(SELECT count(*) FROM community_media WHERE ${mine}) < ${free}`,
      sql: `SELECT id FROM (SELECT id FROM community_media WHERE ${mine}
        ORDER BY json_extract(body,'$.waitingSince'), id LIMIT ${free})`,
      values: [communityId, now, quota?.owner ?? null, places, communityId, now - DAY_MS],
    };
  };
  const owner = row(true, limit), places = forMembers(limit);
  if (!quota?.proofs) return { owner, members: [row(false, places)] };
  const proven = isProven("community_media.community_id", "community_media.account_id");
  return {
    owner,
    members: [row(false, places, ` AND ${proven}`), row(false, forUnproven(places), ` AND NOT ${proven}`)],
  };
};
/** Whether the owner lets this video in at all. */
const memberVideosOpen = (record: MediaRecord, quota?: AdmissionQuota) =>
  record.purpose === "public-feed" && record.accountId !== quota?.owner
    ? [{ code: MEMBER_VIDEOS_STOPPED, sql: `NOT ${memberVideosStopped}`, values: [] }]
    : [];
/** A claim survives withdrawal. Only the source precedes sealing. */
const reservedSource = `(${erasing} AND json_extract(body,'$.claim') IS NOT NULL
  AND json_extract(body,'$.sealedAt') IS NULL AND json_extract(body,'$.sourceKey') IS NULL
  AND json_extract(body,'$.rendition') IS NULL)`;
const reservedCopy = `(json_extract(body,'$.claim') IS NOT NULL AND json_extract(body,'$.rendition') IS NOT NULL
  AND json_extract(body,'$.renditionKey') IS NULL AND (state='processing' OR ${erasing}))`;
/** Count the retained upload and either the confirmed copy or its reservation.
 * Withdrawal may erase the upload while the copy is still pending. */
const charged = `CASE WHEN json_extract(body,'$.sourceKey') IS NOT NULL
    OR state='receiving'
    OR (json_extract(body,'$.renditionKey') IS NULL AND ${erasing} AND NOT ${reservedCopy})
  THEN json_extract(body,'$.sourceBytes') ELSE 0 END
  + CASE WHEN ${reservedCopy} OR (json_extract(body,'$.renditionKey') IS NOT NULL
    AND json_extract(body,'$.renditionTrimmed') IS NULL)
  THEN coalesce(json_extract(body,'$.rendition.bytes'),0) ELSE 0 END`;

/** Each upload that is not converted yet can still get a copy of this size. */
const unconverted = "(state IN ('queued','processing') OR (state='receiving' AND json_extract(body,'$.interruptedClaim') IS NULL))";
function spaceLimit(
  communityId: string,
  sourceBytes: number,
  quota?: Partial<MediaQuota>,
  accountId?: string,
) {
  const code = "media_capacity_full";
  const kept = accountId !== undefined && accountId === quota?.owner ? 0 : OWNER_ROOM;
  // The free space already misses what is stored, but not what is arriving now,
  // nor the copies that are still to be made. Processing already reserves a
  // full copy. After withdrawal only the outstanding PUT can still arrive.
  return quota?.room !== undefined
    ? {
        code,
        sql: `(SELECT coalesce(sum(CASE WHEN state='receiving'
          THEN json_extract(body,'$.sourceBytes') ELSE 0 END
          + CASE WHEN ${unconverted} THEN ?
            WHEN ${reservedSource} THEN json_extract(body,'$.sourceBytes')
            ELSE json_extract(body,'$.rendition.bytes') END),0)
          FROM community_media WHERE community_id=? AND (${unconverted} OR ${reservedSource} OR ${reservedCopy})) + ? <= ?`,
        values: [MAX_MEDIA_BYTES, communityId, sourceBytes + MAX_MEDIA_BYTES + kept, quota.room],
      }
    : {
        code,
        sql: `(SELECT coalesce(sum(${charged}),0) FROM community_media
          WHERE community_id=? AND ${active}) + ? <= ?`,
        values: [
          communityId,
          sourceBytes,
          quota?.bytesPerCommunity ?? defaultQuota.bytesPerCommunity,
        ],
      };
}

/** Every reservation, arriving file, retry and Dance release meets these limits in
 * the statement that records it. Itself it does not count. Each names its own
 * refusal. None looks at a member's posted videos beyond today's, and a community that is over a limit keeps all it has. */
export function mediaCapacity(
  record: MediaRecord,
  quota?: AdmissionQuota,
  first: { code: string; sql: string; values: (string | number)[] }[] = [],
) {
  const { perAccount, perCommunity, perAccountDaily, perAccountDailyDances, bytesPerCommunity } = {
    ...defaultQuota,
    ...quota,
  };
  for (const value of [perAccount, perCommunity, perAccountDaily, perAccountDailyDances, bytesPerCommunity])
    requireMedia(
      Number.isSafeInteger(value) && value > 0,
      "media_quota_unconfigured",
      503,
    );
  const { id, communityId, accountId, createdAt } = record;
  const count = (where: string) =>
    `(SELECT count(*) FROM community_media WHERE community_id=? AND id<>? AND ${where}) < ?`;
  const limits = [
    ...first,
    {
      code: "media_capacity_full_unfinished",
      sql: count(`account_id=? AND ${unfinished}`),
      values: [communityId, id, accountId, perAccount],
    },
    {
      code: "media_capacity_full_community",
      // One that waits for its turn is not refused, and does not refuse others.
      sql: count(`${working} AND NOT ${waiting}`),
      values: [communityId, id,
        accountId === quota?.owner ? perCommunity : forMembers(perCommunity)],
    },
    spaceLimit(communityId, record.sourceBytes, quota, accountId),
  ];
  // A write can finish between the host reading and this statement. Its
  // bytes must be covered by either the reading or the pending reservations.
  if (quota?.room !== undefined) {
    requireMedia(quota.roomRevision !== undefined, "media_quota_unconfigured", 503);
    limits.push({
      code: "media_capacity_full",
      sql: `(${roomRevisionSql}) = ?`,
      values: [communityId, quota.roomRevision],
    });
  }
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
      values: [communityId, id, accountId, createdAt - DAY_MS, perAccountDaily],
    });
  // Each dance that was sent to be judged is work for the owner, also one that was
  // taken back since. A take that was discarded or has failed is none.
  if (record.purpose === "private-review")
    limits.push({
      code: "media_capacity_full_dances_today",
      sql: count(`account_id=? AND purpose='private-review'
        AND json_extract(body,'$.createdAt') > ?
        AND (state NOT IN ('withdrawn','revoked','expired','failed')
          OR json_extract(body,'$.submissionId') IS NOT NULL)`),
      values: [communityId, id, accountId, createdAt - DAY_MS, perAccountDailyDances],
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
  async roomRevision() {
    const row = await this.db.prepare(roomRevisionSql).bind(this.communityId)
      .first<{ generation: number }>();
    requireMedia(row && Number.isSafeInteger(row.generation), "media_quota_unconfigured", 503);
    return row.generation;
  }
  // Retry a stale reading once. A second conflict or a missing refresh must
  // refuse admission, even if the fixed quota would have allowed the file.
  private async refreshRoom(quota?: AdmissionQuota) {
    if (quota?.room === undefined || !quota.readRoom) return;
    const roomRevision = await this.roomRevision();
    if (roomRevision === quota.roomRevision) return;
    const room = await quota.readRoom();
    requireMedia(room !== undefined, "media_capacity_full", 429);
    return { ...quota, roomRevision, room, readRoom: undefined };
  }
  async reserve(
    record: MediaRecord,
    quota?: AdmissionQuota,
    fence?: MediaReservationFence,
  ): Promise<MediaRecord> {
    const capacity = mediaCapacity(record, quota, memberVideosOpen(record, quota));
    // Without a file it takes only one of the member's own places. The others are
    // asked for here so that nobody sends a file in vain, and taken by takePlace.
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
      const fresh = await this.refreshRoom(quota);
      if (fresh) return this.reserve(record, fresh, fence);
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
  /** Work begins on a file that has arrived, or on a failed one again. In the same
   * statement it takes a place and room, which for a failed one is only the copy's. */
  async takePlace(
    before: MediaRecord,
    changes: Partial<MediaRecord>,
    now: number,
    quota?: AdmissionQuota,
  ): Promise<MediaRecord> {
    const sourceBytes = before.sourceKey ? 0 : before.sourceBytes;
    const capacity = mediaCapacity({ ...before, sourceBytes, createdAt: now }, quota,
      memberVideosOpen(before, quota));
    try {
      return await this.save(before, changes, capacity);
    } catch (error) {
      // Another tab may have moved it on, and then no limit refused this.
      if ((await this.get(before.id)).revision === before.revision) {
        if (error instanceof MediaError && error.code === "media_state_changed") {
          const fresh = await this.refreshRoom(quota);
          if (fresh) return this.takePlace(before, changes, now, fresh);
        }
        await this.nameLimit(capacity.limits);
      }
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
  /** Notes that the converted copy is deleted here. The revision stays, so
   * that a play under way goes on. If another writer
   * was faster, or overwrites it, the next sweep notes it again. */
  async noteTrimmed(record: MediaRecord) {
    await this.db
      .prepare(
        `UPDATE community_media SET body=json_set(body,'$.renditionTrimmed',json('true'))
         WHERE id=? AND community_id=? AND revision=?`,
      )
      .bind(record.id, this.communityId, record.revision)
      .run();
  }
  /** Notes that a missing converted copy is back on this server. Keeps the
   * revision so plays under way go on, and matches only an active ready row at
   * this exact revision and key so a withdrawal or removal is never undone. */
  async noteRestored(record: MediaRecord, now: number): Promise<boolean> {
    if (!record.renditionKey) return false;
    const result = await this.db
      .prepare(
        `UPDATE community_media SET body=json_remove(body,'$.renditionTrimmed')
         WHERE id=? AND community_id=? AND revision=? AND state='ready'
           AND expires_at>? AND json_extract(body,'$.renditionKey')=?`,
      )
      .bind(
        record.id,
        this.communityId,
        record.revision,
        now,
        record.renditionKey,
      )
      .run();
    return result.meta.changes === 1;
  }
  /** Whether a video may be sent to storage today. One that has not waited yet
   * goes behind all that do. */
  storageTurn(
    record: MediaRecord,
    now: number,
    quota?: Partial<MediaQuota>,
  ): MediaReservationFence {
    const { members, owner } = turns(now, this.communityId, quota);
    const rows = record.accountId === quota?.owner ? [owner] : members;
    if (record.waitingSince !== undefined)
      return {
        sql: `(${rows.map((row) => `? IN (${row.sql})`).join(" OR ")})`,
        values: rows.flatMap((row) => [record.id, ...row.values]),
      };
    const [turn, unproven] = rows;
    // The proof is read when the place is taken, not before.
    return unproven
      ? {
          sql: `CASE WHEN ${isProven("?", "?")} THEN ${turn!.spare} ELSE ${unproven.spare} END`,
          values: [this.communityId, record.accountId, ...turn!.values, ...unproven.values],
        }
      : { sql: turn!.spare, values: turn!.values };
  }
  async allowed(fence: MediaReservationFence) {
    return !!(await this.db
      .prepare(`SELECT 1 AS allowed WHERE ${fence.sql}`)
      .bind(...fence.values)
      .first());
  }
  /** The first waiting videos whose turn it is. */
  async storageTurns(now: number, most: number, quota?: Partial<MediaQuota>) {
    const { members, owner } = turns(now, this.communityId, quota);
    const rows = [owner, ...members];
    const { results } = await this.db.prepare(`${rows.map((row) => row.sql).join(" UNION ALL ")} LIMIT ?`)
      .bind(...rows.flatMap((row) => row.values), most).all<{ id: string }>();
    return results.map((row) => row.id);
  }
  /** Whether a member's upload of this size still fits, by the limit that refuses it. */
  hasSpace(sourceBytes: number, quota?: Partial<MediaQuota>) {
    return this.allowed(spaceLimit(this.communityId, sourceBytes, quota));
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
  /** Earliest time a public video began waiting for publisher ETH, at or before `before`. */
  async waitingForFunds(before: number): Promise<number | null> {
    const row = await this.db
      .prepare(
        `SELECT MIN(at) AS at FROM (
           SELECT coalesce(json_extract(body,'$.readyAt'),json_extract(body,'$.sealedAt'),json_extract(body,'$.createdAt')) AS at
           FROM community_media
           WHERE community_id=? AND purpose='public-feed' AND state='publishing'
             AND json_extract(body,'$.error')='publication_publisher_balance_low'
         ) WHERE at<=?`,
      )
      .bind(this.communityId, before)
      .first<{ at: number | null }>();
    return typeof row?.at === "number" ? row.at : null;
  }
  /** Finish interrupted deletions first, then consider the oldest failures
   * across all recovery pages. The batch size never decides what to keep. */
  async failedFiles(): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media WHERE community_id=? AND ${failedFiles}
         ORDER BY json_extract(body,'$.filesDropped') DESC, ${failedAt}, id LIMIT 100`,
      )
      .bind(this.communityId)
      .all<{ body: string }>();
    return rows.results.map((r) => JSON.parse(r.body) as MediaRecord);
  }
  /** The account's own public videos that could not be posted. */
  async failedVideos(accountId: string, limit: number): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media
         WHERE community_id=? AND purpose='public-feed' AND state='failed' AND account_id=?
         ORDER BY COALESCE(json_extract(body,'$.failedAt'),json_extract(body,'$.sealedAt'),json_extract(body,'$.createdAt')) DESC, id DESC LIMIT ?`,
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
  /** Everybody's videos. Those of blocked accounts are passed over here, or many of
   * them in a row would leave a whole page empty. */
  async feed(
    limit: number,
    cursor?: { readyAt: number; id: string },
  ): Promise<MediaRecord[]> {
    const rows = await this.db
      .prepare(
        `SELECT body FROM community_media WHERE community_id=? AND purpose='public-feed' AND state='ready'
      AND NOT ${isBlocked("account_id")}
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
