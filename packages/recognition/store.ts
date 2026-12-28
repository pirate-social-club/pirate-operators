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
import type { ProviderResponse } from "../moderation/provider-http.ts";
import {
  associationId,
  recordingId,
  verifiedPublication,
  exactCatalogFile,
  type Association,
  type CatalogEnrollment,
  type CatalogFile,
  type CatalogStatusSnapshot,
  type RecognitionCatalog,
  type Recording,
  type RecordingState,
  type VerifiedPublication,
} from "./model.ts";
import { FAULT_ENDS_AFTER_MS, FAULT_LOOKS, LONGEST_PAUSE_MS, LOOKS_UNBROKEN_MS, providerAnswer, servicePause, type FileFault } from "./provider-answers.ts";
import { verificationFromReceipt } from "./verification.ts";

/** Paid verifications that may follow a first inconclusive one at the quick
 * pace. After these the minute cron decides. */
const QUICK_VERIFICATIONS = 5;

export const CHECK_REPEATED = "verification_repeated";
/** The provider refused the service, not the song. */
export const SERVICE_FAILING = "catalog_service_failing";
/** An upload that may have been stored is not listed after a pause. */
export const UPLOAD_REPEATED = "catalog_upload_repeated";
/** A request/worker-local primary session; no global mutable database state. */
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
   * every retained answer says exactly that may a few more follow quickly, under
   * the song's one charge. Any other answer,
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
  /** Zero starts the first enrollment. Each deletion of this recording
   * starts the next one. Read both current and earlier IDs in one snapshot. */
  async enrollment(id: string): Promise<CatalogEnrollment> {
    const { results } = await this.database.withSession("first-primary")
      .prepare("SELECT event_id FROM shared_recognition_events WHERE recording_id=? AND kind='deleted' ORDER BY event_id")
      .bind(id).all<{ event_id: number }>();
    const ids = [0, ...results.map(row => row.event_id)];
    return { current: ids.pop()!, earlier: new Set(ids) };
  }
  /** The part of the journal that belongs to the song that has the recording. */
  private static readonly own = `own AS (SELECT event_id,kind,evidence_json,created_at FROM shared_recognition_events WHERE recording_id=?1
    AND event_id>COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=?1 AND kind='deleted'),0))`;
  /** After an upload that was refused because the service is at fault. */
  async uploadPaused(r: Recording): Promise<boolean> {
    const row = await this.database.withSession("first-primary")
      .prepare(`WITH ${RecognitionStore.own} SELECT count(*) AS n,max(created_at) AS at FROM own
        WHERE kind='pending' AND json_extract(evidence_json,'$.reason')='${SERVICE_FAILING}'`)
      .bind(r.recording_id).first<{ n: number; at: number | null }>();
    return !!row?.at && this.now() - row.at < servicePause(row.n);
  }
  /** A refusal answers only its own dispatch. Retry timing uses the last
   * possible send, while cleanup must account for every one of them. */
  async uploadHistory(r: Recording) {
    const { results } = await this.database.withSession("first-primary")
      .prepare(`WITH ${RecognitionStore.own} SELECT kind,created_at,evidence_json FROM own
        WHERE kind IN ('upload_unknown','upload_released','receipt:upload') ORDER BY event_id`)
      .bind(r.recording_id).all<{ kind: string; created_at: number; evidence_json: string }>();
    const sends = new Map<number, { attempt: number; sentAt: number; receipt: ProviderResponse | null }>();
    for (const row of results) {
      const { attempt, receipt } = JSON.parse(row.evidence_json);
      if (row.kind === "upload_unknown") sends.set(attempt, { attempt, sentAt: row.created_at, receipt: null });
      else if (row.kind === "upload_released") sends.delete(attempt);
      else {
        const send = sends.get(attempt);
        if (send) send.receipt = receipt;
      }
    }
    const attempts = [...sends.values()];
    const possible = attempts.filter(send => !send.receipt || providerAnswer("upload", send.receipt).stored);
    return { last: attempts.at(-1), outstanding: possible.at(-1), possibleUploads: possible.map(send => send.attempt) };
  }
  /** Remember confirmed copies across selection and acknowledged removals
   * across restarts. An ID in this history alone never authorizes a new removal. */
  async cleanupFiles(r: Recording, catalog: RecognitionCatalog, enrollment: CatalogEnrollment) {
    const { results } = await this.database.withSession("first-primary")
      .prepare(`WITH ${RecognitionStore.own} SELECT event_id,kind,evidence_json FROM own
        WHERE kind IN ('processing','failed','deleting','receipt:delete','receipt:lookup','receipt:upload') ORDER BY event_id`)
      .bind(r.recording_id).all<{ event_id: number; kind: string; evidence_json: string }>();
    const missing = new Set<string>(), removed = new Set<string>();
    const uncertain = new Set<string>(), earlier = new Set<string>(), unmarked = new Set<string>();
    const lastTried = new Map<string, number>(), dispatch = new Map<string, number | null>();
    let confirmation: ProviderResponse | undefined;
    for (const row of results) {
      const { attempt, copies, fileId, receipt, trying } = JSON.parse(row.evidence_json);
      // Only the last listing after an acknowledgement can confirm cleanup.
      // Another attempt or receipt invalidates the earlier confirmation.
      confirmation = removed.size && row.kind === "receipt:lookup" ? receipt : undefined;
      if (row.kind === "receipt:lookup" || row.kind === "receipt:upload") {
        // The answer can survive a stop before selection. Its file is still
        // owed even if the marker disagrees with the send or another answer.
        for (const copy of catalog.receiptCopies?.(row.kind, r, receipt) ?? []) {
          // A successful upload answers this dispatch even without an
          // enrollment echo. A listing without it cannot identify a send.
          if (row.kind === "receipt:lookup" && copy.enrollment !== enrollment.current) {
            if (copy.enrollment !== null && enrollment.earlier.has(copy.enrollment)) earlier.add(copy.fileId);
            else if (copy.unmarked) {
              // Contrary evidence resolves only a prior title match, never
              // a marked copy or an outstanding dispatch.
              if ("foreign" in copy && copy.foreign === true) unmarked.delete(copy.fileId);
              else unmarked.add(copy.fileId);
            } else uncertain.add(copy.fileId);
            continue;
          }
          const prior = dispatch.get(copy.fileId);
          const consistent = (row.kind === "receipt:lookup" || attempt === copy.uploadAttempt) &&
            (prior === undefined || prior === copy.uploadAttempt);
          dispatch.set(copy.fileId, consistent ? copy.uploadAttempt : null);
          if (!removed.has(copy.fileId)) missing.add(copy.fileId);
        }
        continue;
      }
      for (const id of copies ?? []) if (!removed.has(id)) missing.add(id);
      if (trying) lastTried.set(trying, row.event_id);
      // Older attempts may have only a failed receipt identifying the copy.
      if (!fileId || !receipt || removed.has(fileId)) continue;
      lastTried.set(fileId, row.event_id);
      if (receipt.status === 404 || (receipt.status >= 200 && receipt.status < 300)) {
        removed.add(fileId);
        missing.delete(fileId);
      } else missing.add(fileId);
    }
    const accounted = new Set([...removed].map(fileId => dispatch.get(fileId)));
    // Once a removal could otherwise settle the send, check every page
    // for unresolved siblings. A lone title retains its usual failure path.
    if (removed.size) for (const id of unmarked) uncertain.add(id);
    const unresolved = [...uncertain].some(id => !earlier.has(id) && !removed.has(id));
    return { missing, removed, lastTried, accounted, unresolved, confirmation };
  }
  uploadOver(sentAt: number) {
    return this.now() - sentAt >= LONGEST_PAUSE_MS;
  }
  /** Notes one look at which this song's own file was not right, and tells
   * whether the song has had its twelve looks and its hour. The hour counts from
   * the first such look since the last gap between two of them. */
  async fileFault(r: Recording, fault: FileFault): Promise<boolean> {
    const now = this.now(),
      saved = await this.db.prepare(`INSERT INTO shared_recognition_events(recording_id,kind,evidence_json,created_at)
        SELECT recording_id,'file_fault',?,? FROM shared_recognition_recordings WHERE recording_id=? AND namespace=? AND claim_token=? AND attempt=? AND state=?`)
        .bind(canonical({ attempt: r.attempt, fault }), now, r.recording_id, this.namespace, r.claim_token, r.attempt, r.state).run();
    insist(saved.meta.changes === 1, "recognition_claim_lost", 409);
    const row = await this.database.withSession("first-primary")
      .prepare(`WITH ${RecognitionStore.own}, looks AS (SELECT event_id,created_at,json_extract(evidence_json,'$.fault') AS fault,
          created_at-lag(created_at) OVER (ORDER BY event_id) AS gap FROM own WHERE kind='file_fault')
        SELECT count(*) AS n,min(created_at) AS since FROM looks WHERE fault=?2
          AND event_id>=COALESCE((SELECT max(event_id) FROM looks WHERE gap>?3),0)`)
      .bind(r.recording_id, fault, LOOKS_UNBROKEN_MS).first<{ n: number; since: number }>();
    return !!row && row.n >= FAULT_LOOKS && now - row.since >= FAULT_ENDS_AFTER_MS;
  }
  /** Whether a check without a usable answer is due again. The pause grows with
   * every send since the last answer that counted. */
  async checkDue(r: Recording): Promise<boolean> {
    const row = await this.database.withSession("first-primary")
      .prepare(`SELECT sum(kind='verification_unknown')-sum(kind='verify_released') AS sends,
          max(CASE WHEN kind='verification_unknown' THEN created_at END) AS sent
        FROM shared_recognition_events WHERE recording_id=?1 AND event_id>
          COALESCE((SELECT max(event_id) FROM shared_recognition_events WHERE recording_id=?1 AND kind='processing'),0)`)
      .bind(r.recording_id).first<{ sends: number | null; sent: number | null }>();
    return !!row?.sent && this.now() - row.sent >= servicePause(row.sends ?? 1);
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
  /** The spending identity of a song's upload, and of its check. Each is charged
   * once, however often it is sent: it changes only with the song that has the
   * recording, or with the source. It comes from persisted state, so a new
   * process finds it again before any charge. The claim attempt stays the fence
   * for transitions and receipts. */
  async effectOperation(
    r: Recording,
    effect: "upload" | "verify",
    source: unknown,
  ) {
    return hashJson({
      purpose: "recognition-effect/2",
      recordingId: r.recording_id,
      effect,
      round: integer((await this.enrollment(r.recording_id)).current, 0, Number.MAX_SAFE_INTEGER),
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
    prior: "pending" | "upload_unknown" | "processing" | "verification_unknown",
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
        canonical({ attempt: r.attempt, receipt: value, ...(kind === "delete" ? { fileId: r.provider_file_id } : {}) }),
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
