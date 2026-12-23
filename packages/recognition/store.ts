import { acceptedIntent, reservationId, type AcceptedIntent } from "./intent.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  hashJson,
  insist,
  integer,
  token,
} from "../community/common.ts";
import {
  ACCESS_REFUSALS,
  associationId,
  recordingId,
  verifiedPublication,
  exactCatalogFile,
  type Association,
  type CatalogFile,
  type CatalogStatusSnapshot,
  type Recording,
  type RecordingState,
  type VerifiedPublication,
} from "./model.ts";
import { verificationFromReceipt } from "./verification.ts";

/** Paid verifications that may follow a first inconclusive one at the quick
 * pace. After these the minute cron decides. */
const QUICK_VERIFICATIONS = 5;

/** A request/worker-local primary session; no global mutable database state. */
/** A song whose upload or check got no answer ends after this long, on a look
 * at which the provider answers and shows no finished file. */
export const UNANSWERED_ENDS_AFTER_MS = 60 * 60_000;
/** The pause after a check without a usable answer. It doubles each time. */
export const CHECK_REPEATS_AFTER_MS = 2 * 60_000;
/** No repeat sooner: the claim lease of 120 s and the request's own 30 s. A
 * check that was sent at the end of its lease is over by then. */
export const EARLIER_CHECK_OVER_AFTER_MS = 150_000;
export const CHECK_REPEATED = "verification_repeated";
/** The service's access was refused, so nothing was stored. The upload is sent
 * again after a pause, without an end. */
export const UPLOAD_REFUSED = "catalog_access_refused";
const REFUSED_UPLOAD_PAUSE_MS = 10 * 60_000;
/** For one file in all. The provider may count each repeat. */
export const CHECK_REPEATS = 12;
/** The service looks each minute. After a longer gap, such as an outage, nobody
 * knows what the provider did meanwhile. */
const LOOKS_UNBROKEN_MS = 10 * 60_000;
export class RecognitionStore {
  readonly database: D1Database;
  readonly db: D1DatabaseSession;
  readonly namespace: string;
  readonly now: () => number;
  constructor(db: D1Database, namespace: string, now = Date.now) {
    this.database = db;
    this.db = db.withSession("first-primary");
    this.namespace = bytes32(namespace);
    this.now = now;
  }
  async get(id: string) {
    return this.database.withSession("first-primary")
      .prepare(
        "SELECT * FROM shared_recognition_recordings WHERE recording_id=? AND namespace=?",
      )
      .bind(id, this.namespace)
      .first<Recording>();
  }
  /** Capture immediately before the fresh recognition/coverage read. */
  async catalogRevision() {
    await this.db
      .prepare(
        "INSERT INTO shared_recognition_catalog_revision(namespace) VALUES(?) ON CONFLICT DO NOTHING",
      )
      .bind(this.namespace)
      .run();
    const row = await this.db
      .prepare(
        "SELECT revision FROM shared_recognition_catalog_revision WHERE namespace=?",
      )
      .bind(this.namespace)
      .first<{ revision: number }>();
    insist(row, "recognition_catalog_unavailable", 503);
    return row.revision;
  }
  /** Current verified publication/creator facts and a fresh original disposition
   * are required. The same transaction fences any intervening catalog change. */
  async enroll(input: VerifiedPublication, catalogRevision: number) {
    const p = verifiedPublication(input);
    integer(catalogRevision, 0, Number.MAX_SAFE_INTEGER - 1);
    insist(
      p.namespace === this.namespace,
      "recognition_namespace_mismatch",
      403,
    );
    const id = recordingId(p),
      aid = associationId(p),
      json = canonical(p),
      enrollmentToken = token();
    let reserved = false;
    try {
      const results = await this.db.batch([
        this.db
          .prepare(
            `UPDATE shared_recognition_catalog_revision SET revision=revision+1,enrollment_token=?
        WHERE namespace=? AND revision=? AND NOT EXISTS(SELECT 1 FROM shared_recognition_original_gate g WHERE g.namespace=shared_recognition_catalog_revision.namespace AND g.reservation_id IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM shared_recognition_recordings
          WHERE namespace=? AND recording_id<>? AND state NOT IN ('ready','deleted'))`,
          )
          .bind(
            enrollmentToken,
            this.namespace,
            catalogRevision,
            this.namespace,
            id,
          ),
        this.db
          .prepare(
            `INSERT INTO shared_recognition_recordings
        (recording_id,namespace,creator_key,audio_sha256,audio_bytes,state)
        SELECT ?,?,?,?,?,'pending' WHERE EXISTS(SELECT 1 FROM shared_recognition_catalog_revision
          WHERE namespace=? AND enrollment_token=?)
        ON CONFLICT DO NOTHING`,
          )
          .bind(
            id,
            p.namespace,
            p.creatorKey,
            p.audioSha256,
            p.audioBytes,
            p.namespace,
            enrollmentToken,
          ),
        this.db
          .prepare(
            `INSERT INTO shared_recognition_publications
        (association_id,recording_id,namespace,community_id,post_id,publication_revision,publication_json,state)
        SELECT ?,?,?,?,?,?,?,'active' WHERE EXISTS(SELECT 1 FROM shared_recognition_catalog_revision
          WHERE namespace=? AND enrollment_token=?) ON CONFLICT DO NOTHING`,
          )
          .bind(
            aid,
            id,
            p.namespace,
            p.communityId,
            p.postId,
            p.publicationRevision,
            json,
            p.namespace,
            enrollmentToken,
          ),
        this.db
          .prepare(
            `UPDATE shared_recognition_publications SET state='withdrawn'
        WHERE namespace=? AND community_id=? AND post_id=? AND publication_revision<? AND state='active'
        AND EXISTS(SELECT 1 FROM shared_recognition_catalog_revision WHERE namespace=? AND enrollment_token=?)`,
          )
          .bind(
            p.namespace,
            p.communityId,
            p.postId,
            p.publicationRevision,
            p.namespace,
            enrollmentToken,
          ),
      ]);
      reserved = results[0]!.meta.changes === 1;
    } catch (error) {
      if (
        error instanceof Error &&
        /recognition_(recording|publication)_conflict/.test(error.message)
      )
        throw new CommunityError("recognition_publication_conflict", 409);
      throw error;
    }
    insist(reserved, "recognition_catalog_changed_or_incomplete", 409);
    const association = await this.association(aid, p.communityId);
    insist(
      association?.publication_json === json && association.recording_id === id,
      "recognition_publication_conflict",
      409,
    );
    return { recording: (await this.get(id))!, association };
  }
  /** A server-verified acoustic match can associate different encoded bytes
   * with an existing canonical recording without another catalog upload. */
  async associateMatched(
    input: VerifiedPublication,
    canonicalRecordingId: string,
    evidenceSha256: string,
  ) {
    const p = verifiedPublication(input),
      aid = associationId(p),
      json = canonical(p);
    bytes32(canonicalRecordingId);
    bytes32(evidenceSha256);
    insist(
      p.namespace === this.namespace,
      "recognition_namespace_mismatch",
      403,
    );
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO shared_recognition_publications
        (association_id,recording_id,namespace,community_id,post_id,publication_revision,publication_json,match_evidence_sha256,state)
        SELECT ?,r.recording_id,?,?,?,?,?,?,'active' FROM shared_recognition_recordings r
        WHERE r.recording_id=? AND r.namespace=? AND r.creator_key=? AND r.state='ready'
        ON CONFLICT DO NOTHING`,
        )
        .bind(
          aid,
          p.namespace,
          p.communityId,
          p.postId,
          p.publicationRevision,
          json,
          evidenceSha256,
          canonicalRecordingId,
          this.namespace,
          p.creatorKey,
        ),
      this.db
        .prepare(
          `UPDATE shared_recognition_publications SET state='withdrawn'
        WHERE namespace=? AND community_id=? AND post_id=? AND publication_revision<? AND state='active'
        AND EXISTS(SELECT 1 FROM shared_recognition_publications n WHERE n.association_id=? AND n.publication_json=?)`,
        )
        .bind(
          p.namespace,
          p.communityId,
          p.postId,
          p.publicationRevision,
          aid,
          json,
        ),
    ]);
    const association = await this.association(aid, p.communityId),
      r = await this.get(canonicalRecordingId);
    insist(
      association?.publication_json === json &&
        association.recording_id === canonicalRecordingId &&
        r,
      "recognition_match_binding_changed",
      409,
    );
    return { recording: r, association };
  }
  async association(id: string, communityId: string) {
    return this.db
      .prepare(
        `SELECT association_id,recording_id,publication_json,state
      FROM shared_recognition_publications WHERE association_id=? AND namespace=? AND community_id=?`,
      )
      .bind(id, this.namespace, communityId)
      .first<Association>();
  }
  /** Every status fence is the first query in a fresh primary-anchored session.
   * Reusing a request session could serve a replica at its older bookmark after
   * another request withdrew the association during asynchronous signing.
   * The single joined read also prevents a mixed association/recording state. */
  async status(id: string, communityId: string) {
    return this.database
      .withSession("first-primary")
      .prepare(
        `SELECT p.association_id,p.recording_id,p.publication_json,
      p.state AS association_state,r.state AS recording_state,r.audio_sha256 AS canonical_audio_sha256,
      c.revision AS catalog_revision FROM shared_recognition_publications p
      JOIN shared_recognition_recordings r ON r.recording_id=p.recording_id AND r.namespace=p.namespace
      JOIN shared_recognition_catalog_revision c ON c.namespace=p.namespace
      WHERE p.association_id=? AND p.namespace=? AND p.community_id=?`,
      )
      .bind(id, this.namespace, communityId)
      .first<CatalogStatusSnapshot>();
  }
  async active(id: string, source?: { communityId: string; postId: string }) {
    const row = await this.db
      .prepare(
        `SELECT publication_json FROM shared_recognition_publications
      WHERE recording_id=? AND namespace=? AND state='active'${source ? " AND community_id=? AND post_id=?" : ""}
      ORDER BY publication_revision DESC,association_id LIMIT 1`,
      )
      .bind(
        id,
        this.namespace,
        ...(source ? [source.communityId, source.postId] : []),
      )
      .first<{ publication_json: string }>();
    return row ? verifiedPublication(JSON.parse(row.publication_json)) : null;
  }

  /** Provisional ownership is separate from published associations. No fabricated
   * publication evidence is created merely to feed the enrollment worker. */
  async source(id: string): Promise<VerifiedPublication | AcceptedIntent | null> {
    const row = await this.database.withSession("first-primary").prepare(`
      SELECT publication_json AS source_json,'publication' AS kind FROM shared_recognition_publications
      WHERE recording_id=? AND namespace=? AND state='active'
      UNION ALL SELECT intent_json AS source_json,'intent' AS kind FROM shared_recognition_reservations
      WHERE recording_id=? AND namespace=? AND state IN ('enrollment_pending','ready','committing') LIMIT 1`)
      .bind(id,this.namespace,id,this.namespace).first<{source_json:string;kind:string}>();
    return row ? row.kind === "intent" ? acceptedIntent(JSON.parse(row.source_json)) : verifiedPublication(JSON.parse(row.source_json)) : null;
  }
  /** The run a quick re-check would follow, or null when the minute cron should
   * decide. The Console can report a file ready before identification can see
   * it, so a verification may answer "not found" for a few seconds. Only while
   * every retained answer says exactly that may a few more follow quickly; each
   * is still charged and authorized as its own verification. Any other answer,
   * an unclear send, a withdrawal and every settled recording keep the cron's
   * pace. */
  async quickCheckAttempt(id: string): Promise<number | null> {
    const row = await this.get(id);
    if (!row || !["pending", "upload_unknown", "processing"].includes(row.state)) return null;
    if (!(await this.source(id))) return null;
    const answers = await this.db
      .prepare(
        "SELECT evidence_json FROM shared_recognition_events WHERE recording_id=? AND kind='receipt:verify' ORDER BY event_id LIMIT ?",
      )
      .bind(id, QUICK_VERIFICATIONS + 1)
      .all<{ evidence_json: string }>();
    if (answers.results.length > QUICK_VERIFICATIONS) return null;
    try {
      for (const { evidence_json } of answers.results)
        if (verificationFromReceipt(row, JSON.parse(evidence_json).receipt).outcome !== "waiting")
          return null;
    } catch {
      return null; // An answer that cannot be read is not known to be inconclusive.
    }
    return row.attempt;
  }
  /** Reservations that were waiting for this recording to become ready. */
  async waitingReservations(id: string): Promise<string[]> {
    const rows = await this.db
      .prepare(
        "SELECT reservation_id FROM shared_recognition_reservations WHERE recording_id=? AND namespace=? AND state='enrollment_pending' ORDER BY reservation_id LIMIT 20",
      )
      .bind(id, this.namespace)
      .all<{ reservation_id: string }>();
    return rows.results.map((row) => row.reservation_id);
  }
  /** Server-verified withdrawal facts must match the enrolled revision exactly. */
  async withdraw(input: VerifiedPublication, withdrawalEvidenceSha256: string) {
    const p = verifiedPublication(input),
      aid = associationId(p);
    bytes32(withdrawalEvidenceSha256);
    insist(
      p.namespace === this.namespace,
      "recognition_namespace_mismatch",
      403,
    );
    const before = await this.association(aid, p.communityId);
    insist(
      before && before.publication_json === canonical(p),
      "recognition_withdrawal_conflict",
      409,
    );
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
        SELECT recording_id,'withdrawal',?,? FROM shared_recognition_publications
        WHERE association_id=? AND namespace=? AND state='active'`,
        )
        .bind(
          canonical({ associationId: aid, withdrawalEvidenceSha256 }),
          this.now(),
          aid,
          this.namespace,
        ),
      this.db
        .prepare(
          `UPDATE shared_recognition_publications SET state='withdrawn'
        WHERE association_id=? AND namespace=? AND publication_json=?`,
        )
        .bind(aid, this.namespace, canonical(p)),
    ]);
    return before.recording_id;
  }
  /** `after` claims only a recording that has made exactly that many attempts,
   * so of several deliveries following one run at most one ever runs. */
  async claim(id: string, leaseMs = 60000, after?: number) {
    insist(
      Number.isSafeInteger(leaseMs) && leaseMs >= 1000 && leaseMs <= 180000,
      "invalid_recognition_lease",
    );
    const now = this.now();
    return this.db
      .prepare(
        `UPDATE shared_recognition_recordings
      SET claim_token=?,lease_until=?,attempt=attempt+1
      WHERE recording_id=? AND namespace=? AND lease_until<=? AND (? IS NULL OR attempt=?) AND state<>'deleted'
      AND (state NOT IN ('ready','failed') OR NOT EXISTS(SELECT 1 FROM shared_recognition_publications p
        WHERE p.recording_id=shared_recognition_recordings.recording_id AND p.state='active') AND NOT EXISTS(SELECT 1 FROM shared_recognition_reservations q WHERE q.recording_id=shared_recognition_recordings.recording_id AND q.state IN ('enrollment_pending','ready','committing'))) RETURNING *`,
      )
      .bind(token(), now + leaseMs, id, this.namespace, now, after ?? null, after ?? null)
      .first<Recording>();
  }
  /** Which enrollment of its audio this is. A deletion ends one, so a file with
   * this number was stored by the song that has the recording now. */
  async enrollment(id: string): Promise<number> {
    const row = await this.database.withSession("first-primary")
      .prepare("SELECT COALESCE(max(event_id),0) AS n FROM shared_recognition_events WHERE recording_id=? AND kind='deleted'")
      .bind(id).first<{ n: number }>();
    insist(row, "recognition_enrollment_unavailable", 503);
    return row.n;
  }
  async uploadPaused(r: Recording): Promise<boolean> {
    return await this.database.withSession("first-primary")
      .prepare(`SELECT 1 FROM shared_recognition_events WHERE recording_id=? AND kind='pending'
        AND json_extract(evidence_json,'$.reason')='${UPLOAD_REFUSED}' AND created_at>? LIMIT 1`)
      .bind(r.recording_id, this.now() - REFUSED_UPLOAD_PAUSE_MS).first() !== null;
  }
  /** Whether this song's upload was sent an hour ago or more and got no usable
   * answer. An earlier song of the same recording ended with "deleted". */
  async unansweredUpload(r: Recording) {
    const row = await this.database.withSession("first-primary")
      .prepare(
        `SELECT e.created_at AS sent, EXISTS(SELECT 1 FROM shared_recognition_events a WHERE a.recording_id=e.recording_id AND a.event_id>e.event_id
          AND a.kind='receipt:upload' AND json_extract(a.evidence_json,'$.receipt.status') BETWEEN 200 AND 299) AS answered
        FROM shared_recognition_events e WHERE e.recording_id=? AND e.kind='upload_unknown'
          AND e.event_id>COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=? AND kind='deleted'),0)
        ORDER BY e.event_id DESC LIMIT 1`,
      )
      .bind(r.recording_id, r.recording_id)
      .first<{ sent: number; answered: number }>();
    return row !== null && row.answered === 0 && this.now() - row.sent >= UNANSWERED_ENDS_AFTER_MS;
  }
  /** Whether the provider has listed this song's own file for an hour without
   * finishing it. The hour starts when this song first saw the file, and again
   * after every gap in the looks. */
  async neverFinished(r: Recording) {
    const row = await this.database.withSession("first-primary")
      .prepare(
        `WITH own AS (SELECT event_id,kind,evidence_json,created_at FROM shared_recognition_events WHERE recording_id=?1 AND event_id>
          COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=?1 AND kind='deleted'),0)),
        looks AS (SELECT created_at,created_at-lag(created_at) OVER (ORDER BY event_id) AS gap FROM own
          WHERE kind='receipt:lookup' AND json_extract(evidence_json,'$.receipt.status') BETWEEN 200 AND 299)
        SELECT min(created_at) AS seen,(SELECT max(created_at) FROM looks WHERE gap>?2) AS resumed
        FROM own WHERE kind='processing' AND json_extract(evidence_json,'$.file') IS NOT NULL`,
      )
      .bind(r.recording_id, LOOKS_UNBROKEN_MS)
      .first<{ seen: number | null; resumed: number | null }>();
    return !!row?.seen && this.now() - Math.max(row.seen, row.resumed ?? 0) >= UNANSWERED_ENDS_AFTER_MS;
  }
  /** When a check without a usable answer is due again, from the journal alone.
   * The pause doubles with every send since the last answer that counted, up to
   * an hour, and runs from the later of the send and a listing read after it. */
  async repeatCheck(r: Recording): Promise<{ due: boolean; anHour: boolean; usedUp: boolean }> {
    const row = await this.database.withSession("first-primary")
      .prepare(
        `WITH since AS (SELECT event_id,kind,evidence_json,created_at FROM shared_recognition_events WHERE recording_id=?1 AND event_id>
          COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=?1 AND kind='processing'),0))
        SELECT sum(kind='verification_unknown')-sum(kind='verify_released') AS sends,
          max(CASE WHEN kind='verification_unknown' THEN created_at END) AS sent,
          max(CASE WHEN kind='receipt:lookup' AND json_extract(evidence_json,'$.receipt.status') BETWEEN 200 AND 299 THEN created_at END) AS looked,
          (SELECT count(*) FROM shared_recognition_events v WHERE recording_id=?1 AND kind='verification_unknown' AND json_extract(evidence_json,'$.reason')='${CHECK_REPEATED}'
            AND event_id>COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=?1 AND kind='deleted'),0)
            AND NOT EXISTS(SELECT 1 FROM shared_recognition_events x WHERE x.recording_id=?1 AND x.kind='verify_released'
              AND json_extract(x.evidence_json,'$.attempt')=json_extract(v.evidence_json,'$.attempt'))) AS repeats
        FROM since`,
      )
      .bind(r.recording_id)
      .first<{ sends: number | null; sent: number | null; looked: number | null; repeats: number }>();
    if (!row?.sent) return { due: false, anHour: false, usedUp: false };
    const now = this.now(),
      pause = Math.min(UNANSWERED_ENDS_AFTER_MS, Math.max(EARLIER_CHECK_OVER_AFTER_MS, CHECK_REPEATS_AFTER_MS * 2 ** Math.min(10, Math.max(0, (row.sends ?? 1) - 1))));
    return { due: now - Math.max(row.sent, row.looked ?? 0) >= pause, anHour: now - row.sent >= UNANSWERED_ENDS_AFTER_MS, usedUp: row.repeats >= CHECK_REPEATS };
  }
  async requireClaim(r: Recording) {
    const live = await this.get(r.recording_id);
    insist(
      live &&
        live.claim_token === r.claim_token &&
        live.attempt === r.attempt &&
        live.lease_until > this.now() &&
        live.state === r.state,
      "recognition_claim_lost",
      409,
    );
  }
  async release(r: Recording) {
    await this.db
      .prepare(
        `UPDATE shared_recognition_recordings SET claim_token=NULL,lease_until=0
      WHERE recording_id=? AND namespace=? AND claim_token=? AND attempt=?`,
      )
      .bind(r.recording_id, this.namespace, r.claim_token, r.attempt)
      .run();
  }
  async transition(
    r: Recording,
    state: RecordingState,
    evidence: unknown,
    file?: CatalogFile,
    /** For a paid send: the exact source it was authorized for must still be
     * eligible when the journal commits, not merely some association. */
    source?: VerifiedPublication | AcceptedIntent,
  ) {
    if (file) {
      insist(
        exactCatalogFile(r, file) &&
          (!r.provider_file_id ||
            (r.provider_file_id === file.fileId &&
              r.provider_match_id === file.matchId)),
        "recognition_catalog_identity_changed",
        409,
      );
    }
    const now = this.now(),
      condition = `recording_id=? AND namespace=? AND claim_token=? AND attempt=? AND lease_until>? AND state=?`,
      binds = [
        r.recording_id,
        this.namespace,
        r.claim_token,
        r.attempt,
        now,
        r.state,
      ];
    // The active-association predicate commits with the upload intent. A last
    // withdrawal cannot race an unclaimed read into permission for a new upload.
    const active =
      state === "upload_unknown"
        ? ` AND (EXISTS(SELECT 1 FROM shared_recognition_publications p
      WHERE p.recording_id=shared_recognition_recordings.recording_id AND p.state='active') OR EXISTS(SELECT 1 FROM shared_recognition_reservations q
      WHERE q.recording_id=shared_recognition_recordings.recording_id AND q.state IN ('enrollment_pending','ready','committing')))`
        : state === "deleting" || state === "deleted"
          ? ` AND NOT EXISTS(SELECT 1 FROM shared_recognition_publications p
      WHERE p.recording_id=shared_recognition_recordings.recording_id AND p.state='active') AND NOT EXISTS(SELECT 1 FROM shared_recognition_reservations q
      WHERE q.recording_id=shared_recognition_recordings.recording_id AND q.state IN ('enrollment_pending','ready','committing'))`
          : "";
    const exact = !source
      ? { sql: "", binds: [] as unknown[] }
      : "schema" in source
        ? {
            sql: ` AND EXISTS(SELECT 1 FROM shared_recognition_reservations q
      WHERE q.recording_id=shared_recognition_recordings.recording_id AND q.namespace=? AND q.reservation_id=? AND q.intent_json=?
      AND q.state IN ('enrollment_pending','ready','committing'))`,
            binds: [this.namespace, reservationId(source), canonical(source)],
          }
        : {
            sql: ` AND EXISTS(SELECT 1 FROM shared_recognition_publications p
      WHERE p.recording_id=shared_recognition_recordings.recording_id AND p.namespace=? AND p.association_id=? AND p.publication_json=?
      AND p.state='active')`,
            binds: [this.namespace, associationId(source), canonical(source)],
          };
    const results = await this.db.batch<Recording>([
      this.db
        .prepare(
          `INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
        SELECT recording_id,?,?,? FROM shared_recognition_recordings WHERE ${condition}${active}${exact.sql}`,
        )
        .bind(state, canonical(evidence), now, ...binds, ...exact.binds),
      this.db
        .prepare(
          `UPDATE shared_recognition_recordings SET state=?,
        provider_file_id=COALESCE(?,provider_file_id),provider_match_id=COALESCE(?,provider_match_id)
        WHERE ${condition}${active}${exact.sql} RETURNING *`,
        )
        .bind(state, file?.fileId ?? null, file?.matchId ?? null, ...binds, ...exact.binds),
    ]);
    insist(
      results[1]!.results.length === 1,
      "recognition_claim_or_association_changed",
      409,
    );
    // Use the exact CAS result. A separate read could observe a successor lease
    // after expiry and accidentally let this worker adopt another worker's claim.
    return results[1]!.results[0]!;
  }
  /** The spending identity of one logical upload or verification. It is
   * derived from persisted state, so a new process recovers it before any
   * charge: it changes only when a response about the song is retained
   * (a new verification after a known inconclusive one) or the source
   * changes. An answer about the request or our own access is none. Proven pre-send failures and released dispatches reuse it. The
   * claim attempt stays the fence for transitions and receipts. */
  async effectOperation(
    r: Recording,
    effect: "upload" | "verify",
    source: unknown,
  ) {
    const row = await this.db
      .prepare(
        `SELECT count(*) AS received FROM shared_recognition_events WHERE recording_id=? AND kind=? AND ${effect === "upload"
          ? `json_extract(evidence_json,'$.receipt.status') NOT IN (${ACCESS_REFUSALS.join(",")})`
          : `json_extract(evidence_json,'$.receipt.status') BETWEEN 200 AND 299 AND CASE WHEN json_valid(json_extract(evidence_json,'$.receipt.body'))
              THEN json_extract(json_extract(evidence_json,'$.receipt.body'),'$.status.code') IN (0,1001,2004) ELSE 0 END`}`,
      )
      .bind(r.recording_id, `receipt:${effect}`)
      .first<{ received: number }>();
    insist(row, "recognition_effect_identity_unavailable", 503);
    return hashJson({
      purpose: "recognition-effect/2",
      recordingId: r.recording_id,
      effect,
      round: integer(row.received, 0, Number.MAX_SAFE_INTEGER),
      sourceSha256: hashJson(source),
    });
  }
  /** Synchronous: the claim this worker holds has not lapsed by its own clock. */
  leaseLive(r: Recording) {
    return r.lease_until > this.now();
  }
  /** Undoes one journaled dispatch whose request provably never reached the
   * transport: only for this claim token and attempt, only while the
   * recording is still in that dispatch's unknown state, and only if no
   * response was retained for that attempt. A successor claim is never
   * rewound. Decides from persisted state: if the row is not back in its
   * prior state afterwards, the dispatch stays unknown. */
  async releaseDispatch(
    r: Recording,
    prior: "pending" | "processing" | "verification_unknown",
    effect: "upload" | "verify",
    operationId: string,
  ) {
    const unknown = effect === "upload" ? "upload_unknown" : "verification_unknown",
      condition = `recording_id=? AND namespace=? AND claim_token=? AND attempt=? AND state=?
        AND NOT EXISTS(SELECT 1 FROM shared_recognition_events e WHERE e.recording_id=? AND e.kind=?
          AND json_extract(e.evidence_json,'$.attempt')=?)`,
      binds = [
        r.recording_id,
        this.namespace,
        r.claim_token,
        r.attempt,
        unknown,
        r.recording_id,
        `receipt:${effect}`,
        r.attempt,
      ];
    const results = await this.db.batch<Recording>([
      this.db
        .prepare(
          `INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
        SELECT recording_id,?,?,? FROM shared_recognition_recordings WHERE ${condition}`,
        )
        .bind(
          `${effect}_released`,
          canonical({ attempt: r.attempt, operationId }),
          this.now(),
          ...binds,
        ),
      this.db
        .prepare(
          `UPDATE shared_recognition_recordings SET state=? WHERE ${condition} RETURNING *`,
        )
        .bind(prior, ...binds),
    ]);
    const released = results[1]!.results[0];
    insist(released, "recognition_release_unresolved", 409);
    return released;
  }
  async matched(matchId: string) {
    return this.db
      .prepare(
        `SELECT r.* FROM shared_recognition_recordings r
      WHERE r.namespace=? AND r.provider_match_id=? AND r.state='ready'
      AND (EXISTS(SELECT 1 FROM shared_recognition_publications p WHERE p.recording_id=r.recording_id AND p.state='active') OR EXISTS(SELECT 1 FROM shared_recognition_reservations q WHERE q.recording_id=r.recording_id AND q.state IN ('enrollment_pending','ready','committing')))`,
      )
      .bind(this.namespace, matchId)
      .first<Recording>();
  }
  async verificationReceipt(r: Recording): Promise<unknown | null> {
    const row = await this.db
      .prepare(
        `SELECT evidence_json FROM shared_recognition_events
      WHERE recording_id=? AND kind='receipt:verify' AND event_id >
        COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=? AND kind='verification_unknown'),0)
      ORDER BY event_id DESC LIMIT 1`,
      )
      .bind(r.recording_id, r.recording_id)
      .first<{ evidence_json: string }>();
    return row ? JSON.parse(row.evidence_json).receipt : null;
  }
  async receipt(r: Recording, kind: string, value: unknown) {
    const changed = await this.db
      .prepare(
        `INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
      SELECT recording_id,?,?,? FROM shared_recognition_recordings
      WHERE recording_id=? AND namespace=? AND claim_token=? AND attempt=?`,
      )
      .bind(
        `receipt:${kind}`,
        canonical({ attempt: r.attempt, receipt: value }),
        this.now(),
        r.recording_id,
        this.namespace,
        r.claim_token,
        r.attempt,
      )
      .run();
    insist(
      changed.meta.changes === 1,
      "recognition_receipt_claim_changed",
      409,
    );
  }
  async due(limit = 20) {
    insist(
      Number.isSafeInteger(limit) && limit >= 1 && limit <= 100,
      "invalid_recognition_batch",
    );
    const rows = await this.db
      .prepare(
        `SELECT recording_id FROM shared_recognition_recordings r
      WHERE namespace=? AND lease_until<=? AND state<>'deleted'
      AND (state NOT IN ('ready','failed') OR NOT EXISTS(SELECT 1 FROM shared_recognition_publications p
        WHERE p.recording_id=r.recording_id AND p.state='active') AND NOT EXISTS(SELECT 1 FROM shared_recognition_reservations q WHERE q.recording_id=r.recording_id AND q.state IN ('enrollment_pending','ready','committing'))) ORDER BY recording_id LIMIT ?`,
      )
      .bind(this.namespace, this.now(), limit)
      .all<{ recording_id: string }>();
    return rows.results.map((row) => row.recording_id);
  }
}
