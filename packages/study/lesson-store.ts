import { captureNativeBusiness } from "../community/native-business-binding.ts";
import {
  StudyError,
  studyCheck,
  type StudyPrincipal,
  type StudyAttempt,
} from "./contracts.ts";
import {
  STUDY_QUEUE_POLICY,
  studyConsentExpiry,
  type LessonState,
  type StudySong,
} from "./lesson.ts";
import type { StudyLinePractice } from "./line-selection.ts";
import { canonical } from "../protocol/index.ts";
export interface LessonRow {
  lesson_id: string;
  revision: number;
  state_json: string;
  song_json: string;
  history_deleted_at: number | null;
}
/** Which lesson is a member's latest for a song on the website: never one that
 * a Telegram grant began. */
const LATEST_ON_WEBSITE = `account_id=? AND community_id=? AND song_json=? AND history_deleted_at IS NULL
        AND json_extract(state_json,'$.telegram.fenceHash') IS NULL
        AND NOT EXISTS (SELECT 1 FROM study_publications p
          WHERE p.lesson_id=study_lessons.lesson_id
          AND (json_extract(p.binding_json,'$.offer.speechChannel') IS NOT NULL
            OR json_extract(p.binding_json,'$.offer.telegramFence') IS NOT NULL))
        ORDER BY started_at DESC,rowid DESC LIMIT 1`;
export class StudyLessonStore {
  readonly db: D1Database;
  private readonly onCompleteStatement?: (
    lessonId: string,
    state: LessonState,
  ) => D1PreparedStatement | null;
  constructor(
    db: D1Database,
    options?: {
      onCompleteStatement?: (
        lessonId: string,
        state: LessonState,
      ) => D1PreparedStatement | null;
    },
  ) {
    this.db = db;
    this.onCompleteStatement = options?.onCompleteStatement;
  }
  async row(owner: StudyPrincipal, id: string) {
    const row = await this.db
      .prepare(
        "SELECT * FROM study_lessons WHERE lesson_id=? AND account_id=? AND community_id=?",
      )
      .bind(id, owner.accountId, owner.communityId)
      .first<LessonRow>();
    if (!row) throw new StudyError("study_lesson_not_found", 404);
    return row;
  }
  state(row: LessonRow): LessonState {
    studyCheck(row.history_deleted_at == null, "study_history_expired", 410);
    const state: LessonState = JSON.parse(row.state_json);
    studyCheck(
      state.policy === STUDY_QUEUE_POLICY,
      "study_lesson_policy_unavailable",
      503,
    );
    return state;
  }
  async latest(
    owner: StudyPrincipal,
    song: StudySong,
    entry?: { fenceHash: string | null },
  ) {
    const of = [owner.accountId, owner.communityId, JSON.stringify(song)];
    if (entry?.fenceHash === null)
      return this.db
        .prepare(`SELECT * FROM study_lessons WHERE ${LATEST_ON_WEBSITE}`)
        .bind(...of)
        .first<LessonRow>();
    return this.db
      .prepare(
        `SELECT * FROM study_lessons WHERE account_id=? AND community_id=? AND song_json=? AND history_deleted_at IS NULL
        ${entry ? "AND json_extract(state_json,'$.telegram.fenceHash') IS ?" : ""}
        ORDER BY started_at DESC,rowid DESC LIMIT 1`,
      )
      .bind(...of, ...(entry ? [entry.fenceHash] : []))
      .first<LessonRow>();
  }
  async byRequest(owner: StudyPrincipal, requestId: string) {
    return this.db
      .prepare(
        "SELECT * FROM study_lessons WHERE account_id=? AND community_id=? AND request_id=?",
      )
      .bind(owner.accountId, owner.communityId, requestId)
      .first<LessonRow>();
  }
  async practice(owner: StudyPrincipal, song: StudySong) {
    // Count immutable assessed attempts, including a saved grade whose queue
    // reconciliation has not run yet. Replays and ungraded failures add no row.
    const rows = await this.db
      .prepare(
        `
      SELECT json_extract(a.line_json,'$.text') AS text,
             json_extract(a.line_json,'$.language') AS language,
             count(*) AS presentations, max(a.completed_at) AS lastPractisedAt
        FROM study_attempts a
        JOIN study_lessons l ON l.lesson_id=a.lesson_id
         AND l.account_id=a.account_id AND l.community_id=a.community_id
       WHERE a.account_id=? AND a.community_id=? AND a.state='assessed'
         AND json_extract(l.song_json,'$.chainId')=?
         AND json_extract(l.song_json,'$.postsContract')=?
         AND json_extract(l.song_json,'$.postId')=?
       GROUP BY json_extract(a.line_json,'$.text'),
                json_extract(a.line_json,'$.language')
    `,
      )
      .bind(
        owner.accountId,
        owner.communityId,
        song.chainId,
        song.postsContract,
        song.postId,
      )
      .all<StudyLinePractice>();
    return rows.results;
  }
  async create(owner: StudyPrincipal, requestId: string, state: LessonState) {
    const row = await this.insert(owner, requestId, state, false);
    studyCheck(row, "study_request_conflict", 409);
    return row;
  }
  /** Begins a lesson unless the member's latest for this song is still open:
   * then null. Decided where it is written, so two presses, two tabs or a
   * reload that overtakes the first request still begin only one. */
  createUnlessOpen(owner: StudyPrincipal, requestId: string, state: LessonState) {
    return this.insert(owner, requestId, state, true);
  }
  private async insert(
    owner: StudyPrincipal,
    requestId: string,
    state: LessonState,
    unlessOpen: boolean,
  ) {
    const id = crypto.randomUUID(),
      song = JSON.stringify(state.song);
    const insert = this.db
      .prepare(
        `INSERT INTO study_lessons(lesson_id,account_id,community_id,request_id,song_json,state_json,started_at) ${
          unlessOpen
            ? `SELECT ?,?,?,?,?,?,? WHERE COALESCE((SELECT json_extract(state_json,'$.status')
              FROM study_lessons WHERE ${LATEST_ON_WEBSITE}),'')<>'active'`
            : "VALUES(?,?,?,?,?,?,?)"
        } ON CONFLICT(account_id,community_id,request_id) DO NOTHING`,
      )
      .bind(
        id,
        owner.accountId,
        owner.communityId,
        requestId,
        song,
        JSON.stringify(state),
        state.startedAt,
        ...(unlessOpen ? [owner.accountId, owner.communityId, song] : []),
      );
    const native = await captureNativeBusiness(
      this.db,
      "learning",
      id,
      owner.accountId,
      requestId,
    );
    await this.db.batch([insert, ...native]);
    const row = await this.byRequest(owner, requestId);
    if (!row && unlessOpen) return null;
    studyCheck(
      row && row.song_json === song,
      "study_request_conflict",
      409,
    );
    this.sameEntry(row, state);
    return row;
  }
  private sameEntry(row: LessonRow, state: LessonState) {
    const original = this.state(row),
      old = original.telegram;
    studyCheck(
      canonical(original.privateV5 ?? null) ===
        canonical(state.privateV5 ?? null),
      "study_private_v5_entry_changed",
      409,
    );
    studyCheck(
      old === undefined
        ? state.telegram === undefined
        : state.telegram?.fenceHash === old.fenceHash &&
            state.telegram?.authorizationId === old.authorizationId,
      "study_lesson_channel_changed",
      409,
    );
  }
  async update(owner: StudyPrincipal, row: LessonRow, state: LessonState) {
    this.sameEntry(row, state);
    const updateStmt = this.db
      .prepare(
        "UPDATE study_lessons SET state_json=?,revision=revision+1 WHERE lesson_id=? AND account_id=? AND community_id=? AND revision=?",
      )
      .bind(
        JSON.stringify(state),
        row.lesson_id,
        owner.accountId,
        owner.communityId,
        row.revision,
      );
    const extra =
      state.status === "completed"
        ? (this.onCompleteStatement?.(row.lesson_id, state) ?? null)
        : null;
    if (!extra) {
      const result = await updateStmt.run();
      return result.meta.changes === 1;
    }
    const results = await this.db.batch([updateStmt, extra]);
    return results[0]!.meta.changes === 1;
  }
  /**
   * The bound consent's end in seconds, or null for a draft never bound. A V4
   * binding's sign-in permission has no end, so it is +Infinity.
   */
  async consentExpiry(owner: StudyPrincipal, id: string) {
    const original = await this.row(owner, id);
    if (original.history_deleted_at == null && this.state(original).privateV5)
      return Infinity;
    const row = await this.db
      .prepare(
        "SELECT json_extract(binding_json,'$.enrollment.expiresAt') AS expires_at,json_extract(binding_json,'$.target.version') AS version,json_extract(binding_json,'$.authorization.id') AS authorization_id FROM study_publications WHERE lesson_id=? AND account_id=? AND community_id=?",
      )
      .bind(id, owner.accountId, owner.communityId)
      .first<{
        expires_at: number | null;
        version: number | null;
        authorization_id: string | null;
      }>();
    if (!row) return null;
    return studyConsentExpiry(row);
  }
  async submittedLines(owner: StudyPrincipal, id: string) {
    const rows = await this.db
      .prepare(
        "SELECT DISTINCT json_extract(line_json,'$.lineId') AS line_id FROM study_attempts WHERE lesson_id=? AND account_id=? AND community_id=? AND audio_digest IS NOT NULL",
      )
      .bind(id, owner.accountId, owner.communityId)
      .all<{ line_id: string }>();
    return new Set(rows.results.map((row) => row.line_id));
  }
  async close(
    owner: StudyPrincipal,
    row: LessonRow,
    state: LessonState,
    current: StudyAttempt | null,
  ) {
    this.sameEntry(row, state);
    // The current attempt's state is a second CAS input. If claim/finish won,
    // reread it before freezing absence or grade. The batch seals pending takes
    // only after a successful closure (or an already terminal competing close).
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE study_lessons SET state_json=?,revision=revision+1
        WHERE lesson_id=? AND account_id=? AND community_id=? AND revision=?
        AND json_extract(state_json,'$.status')='active'
        AND (? IS NULL OR EXISTS(SELECT 1 FROM study_attempts
          WHERE attempt_id=? AND lesson_id=study_lessons.lesson_id AND state=?))`,
        )
        .bind(
          JSON.stringify(state),
          row.lesson_id,
          owner.accountId,
          owner.communityId,
          row.revision,
          current?.attemptId ?? null,
          current?.attemptId ?? null,
          current?.state ?? null,
        ),
      this.db
        .prepare(
          `UPDATE study_attempts SET
        failure='study_lesson_closed',completed_at=?,
        state=CASE WHEN state='ready' THEN 'unavailable' ELSE 'uncertain' END
        WHERE lesson_id=? AND account_id=? AND community_id=?
        AND state IN ('ready','assessing')
        AND EXISTS(SELECT 1 FROM study_lessons WHERE lesson_id=study_attempts.lesson_id
          AND json_extract(state_json,'$.status')!='active')`,
        )
        .bind(
          state.completedAt,
          row.lesson_id,
          owner.accountId,
          owner.communityId,
        ),
    ]);
    return result[0].meta.changes === 1;
  }
}
