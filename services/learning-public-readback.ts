/** Signed-out public result readback for Web2 Study and Karaoke activities.
 *
 * Returns strictly allowlisted, wallet-linked public result projections with
 * no cookies, no accountIds, no session material, no raw audio, and no private
 * speech transcripts.
 *
 * Study results are strictly scoped to finished Web2 private-v5 lessons matching the
 * active profileHash and carrying an immutable assessment learner wallet
 * (never joining mutable credential_bindings, never exposing legacy V3/V4 or
 * Telegram lessons). Karaoke results are cryptographically re-verified against
 * the configured operator signer before emission. Both readers filter by
 * postId, wallet, and eligibility BEFORE limiting and paginate past invalid
 * rows so matching results are never hidden behind LIMIT. */
import type { Address, Hex } from "viem";
import { bytes32, insist } from "../packages/community/common.ts";
import { verify, type Signed } from "../packages/protocol/index.ts";
import type { LessonItem } from "../packages/study/lesson.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";

const DEFAULT_LIMIT = 50;
const MAX_SCAN_BATCHES = 20;

export interface PublicStudyAttemptSummary {
  attemptId: string;
  lineId: string;
  presentationNumber: number;
  takeNumber: number;
  correct: boolean;
  matchKind: string;
  policyRevision: string;
  completedAt: number;
}

export interface PublicStudyResultItem {
  lessonId: string;
  wallet: Address;
  postId: Hex;
  status: string;
  startedAt: number;
  progress: {
    totalLines: number;
    firstPassCorrect: number;
    completedLines: number;
  };
  assessedAttempts: PublicStudyAttemptSummary[];
}

export interface PublicStudyResultsPage {
  schema: "pirate.public-study-results/1";
  communityId: Hex;
  items: PublicStudyResultItem[];
}

export interface PublicKaraokeLineSummary {
  lineId: string;
  lineVersion: number;
  status: string;
  scoreBps: number | null;
}

export interface PublicKaraokeResultItem {
  ticketId: Hex;
  wallet: Address;
  postId: Hex;
  songHash: Hex;
  manifestSha256: Hex;
  status: string;
  endedAt: number;
  summary: {
    scoreBps: number;
    coverageBps: number;
    scoringVersion: number;
  };
  lines: PublicKaraokeLineSummary[];
  signature: Hex;
}

export interface PublicKaraokeResultsPage {
  schema: "pirate.public-karaoke-results/1";
  communityId: Hex;
  items: PublicKaraokeResultItem[];
}

function optionalWallet(raw: string | null): Address | null {
  if (raw === null || raw === "") return null;
  insist(/^0x[0-9a-fA-F]{40}$/.test(raw), "invalid_wallet_filter", 400);
  return raw.toLowerCase() as Address;
}

function optionalPostId(raw: string | null): Hex | null {
  if (raw === null || raw === "") return null;
  return bytes32(raw);
}

/** Reads public results of finished Web2 private-v5 Study lessons without requiring a session. */
export async function readPublicStudyResults(input: {
  db: D1Database;
  communityId: Hex;
  profileHash: Hex;
  wallet?: string | null;
  postId?: string | null;
  limit?: number;
}): Promise<PublicStudyResultsPage> {
  const walletFilter = optionalWallet(input.wallet ?? null);
  const postFilter = optionalPostId(input.postId ?? null);
  const normalizedProfileHash = bytes32(input.profileHash).toLowerCase();
  const limit = Math.max(1, Math.min(DEFAULT_LIMIT, input.limit ?? DEFAULT_LIMIT));

  const items: PublicStudyResultItem[] = [];
  let cursorStartedAt: number | null = null;
  let cursorLessonId: string | null = null;

  for (let batch = 0; batch < MAX_SCAN_BATCHES && items.length < limit; batch++) {
    const remaining = limit - items.length;
    type StudyLessonScanRow = {
      lesson_id: string;
      song_json: string;
      state_json: string;
      started_at: number;
      learner_wallet: string | null;
    };
    const rows: StudyLessonScanRow[] = (
      await input.db
        .prepare(
          `SELECT l.lesson_id, l.song_json, l.state_json, l.started_at,
                  lower(json_extract(l.state_json, '$.privateV5.learner')) AS learner_wallet
           FROM study_lessons l
           WHERE l.community_id = ?
             AND l.history_deleted_at IS NULL
             AND json_extract(l.state_json, '$.status') = 'completed'
             AND json_extract(l.state_json, '$.telegram') IS NULL
             AND json_extract(l.state_json, '$.privateV5.schema') = 'pirate.study-private-entry/5'
             AND json_extract(l.state_json, '$.privateV5.version') = 5
             AND json_extract(l.state_json, '$.privateV5.publication.kind') = 'private'
             AND lower(json_extract(l.state_json, '$.privateV5.profileHash')) = ?
             AND json_extract(l.state_json, '$.privateV5.learner') IS NOT NULL
             AND (? IS NULL OR lower(json_extract(l.state_json, '$.privateV5.learner')) = ?)
             AND (? IS NULL OR lower(json_extract(l.song_json, '$.postId')) = ?)
             AND EXISTS (
               SELECT 1 FROM study_attempts a
               WHERE a.community_id = l.community_id
                 AND a.lesson_id = l.lesson_id
                 AND a.state = 'assessed'
                 AND a.grade_json IS NOT NULL
             )
             AND (? IS NULL OR l.started_at < ? OR (l.started_at = ? AND l.lesson_id < ?))
           ORDER BY l.started_at DESC, l.lesson_id DESC
           LIMIT ?`,
        )
        .bind(
          input.communityId,
          normalizedProfileHash,
          walletFilter,
          walletFilter,
          postFilter ? postFilter.toLowerCase() : null,
          postFilter ? postFilter.toLowerCase() : null,
          cursorStartedAt,
          cursorStartedAt,
          cursorStartedAt,
          cursorLessonId,
          remaining,
        )
        .all<StudyLessonScanRow>()
    ).results;

    if (rows.length === 0) break;
    const last = rows[rows.length - 1]!;
    cursorStartedAt = Number(last.started_at);
    cursorLessonId = last.lesson_id;

    for (const row of rows) {
      if (items.length >= limit) break;
      if (
        typeof row.learner_wallet !== "string" ||
        !/^0x[0-9a-f]{40}$/.test(row.learner_wallet)
      ) {
        continue;
      }
      let song: { postId?: string };
      let state: {
        status?: string;
        items?: LessonItem[];
        progress?: Partial<PublicStudyResultItem["progress"]>;
        cards?: unknown[];
      };
      try {
        song = JSON.parse(row.song_json);
        state = JSON.parse(row.state_json);
      } catch {
        continue;
      }
      if (
        typeof song.postId !== "string" ||
        !/^0x[0-9a-fA-F]{64}$/.test(song.postId)
      ) {
        continue;
      }
      const postId = song.postId.toLowerCase() as Hex;
      if (postFilter && postId !== postFilter.toLowerCase()) continue;

      const attemptRows = (
        await input.db
          .prepare(
            `SELECT attempt_id, line_json, presentation_number, take_number, grade_json, completed_at
             FROM study_attempts
             WHERE community_id = ? AND lesson_id = ? AND state = 'assessed' AND grade_json IS NOT NULL
             ORDER BY presentation_number ASC, take_number ASC`,
          )
          .bind(input.communityId, row.lesson_id)
          .all<{
            attempt_id: string;
            line_json: string;
            presentation_number: number;
            take_number: number;
            grade_json: string;
            completed_at: number;
          }>()
      ).results;
      if (attemptRows.length === 0) continue;

      const assessedAttempts: PublicStudyAttemptSummary[] = [];
      for (const a of attemptRows) {
        let line: { lineId?: string };
        let grade: {
          correct?: boolean;
          matchKind?: string;
          policyRevision?: string;
        };
        try {
          line = JSON.parse(a.line_json);
          grade = JSON.parse(a.grade_json);
        } catch {
          continue;
        }
        if (typeof line.lineId !== "string") continue;
        assessedAttempts.push({
          attemptId: a.attempt_id,
          lineId: line.lineId,
          presentationNumber: Number(a.presentation_number),
          takeNumber: Number(a.take_number),
          correct: Boolean(grade.correct),
          matchKind: String(grade.matchKind ?? "unknown"),
          policyRevision: String(grade.policyRevision ?? ""),
          completedAt: Number(a.completed_at ?? 0),
        });
      }
      if (assessedAttempts.length === 0) continue;

      // A later presentation can start at take one. Only the lesson records
      // the first outcome and whether a line exhausted its presentations.
      const assigned = Array.isArray(state.items) ? state.items : null;
      const progress = assigned
        ? {
            totalLines: assigned.length,
            firstPassCorrect: assigned.filter((i) => i?.firstPassOutcome === "correct").length,
            completedLines: assigned.filter((i) => i?.resolved === true).length,
          }
        : {
            totalLines: Number(state.progress?.totalLines ??
              (Array.isArray(state.cards) ? state.cards.length : 0)),
            firstPassCorrect: Number(state.progress?.firstPassCorrect ??
              assessedAttempts.filter((a) => a.takeNumber === 1 && a.correct).length),
            completedLines: Number(state.progress?.completedLines ??
              new Set(assessedAttempts.filter((a) => a.correct).map((a) => a.lineId)).size),
          };
      items.push({
        lessonId: row.lesson_id,
        wallet: row.learner_wallet as Address,
        postId,
        status: String(state.status ?? "active"),
        startedAt: Number(row.started_at),
        progress,
        assessedAttempts,
      });
    }

    if (rows.length < remaining) break;
  }

  return {
    schema: "pirate.public-study-results/1",
    communityId: input.communityId,
    items,
  };
}

/** Reads operator-signed public results of finished Karaoke takes for a community without requiring a session. */
export async function readPublicKaraokeResults(input: {
  db: D1Database;
  communityId: Hex;
  operatorAddress: Address;
  signatureChainId: number;
  wallet?: string | null;
  postId?: string | null;
  limit?: number;
}): Promise<PublicKaraokeResultsPage> {
  const walletFilter = optionalWallet(input.wallet ?? null);
  const postFilter = optionalPostId(input.postId ?? null);
  const communityLower = input.communityId.toLowerCase();
  const limit = Math.max(1, Math.min(DEFAULT_LIMIT, input.limit ?? DEFAULT_LIMIT));

  const prefix = walletFilter
    ? postFilter
      ? `publicKaraokeResult:${walletFilter}:${postFilter.toLowerCase()}:`
      : `publicKaraokeResult:${walletFilter}:`
    : "publicKaraokeResult:";
  const upperBound = prefix + "\uffff";

  const items: PublicKaraokeResultItem[] = [];
  let cursorKey: string | null = null;

  for (let batch = 0; batch < MAX_SCAN_BATCHES && items.length < limit; batch++) {
    const remaining = limit - items.length;
    type KaraokeStateRow = { key: string; value: string };
    const rows: KaraokeStateRow[] = (
      await input.db
        .prepare(
          `SELECT key, value
           FROM karaoke_state
           WHERE key >= ?
             AND key < ?
             AND (? IS NULL OR key < ?)
             AND json_valid(value)
             AND lower(json_extract(value, '$.result.body.communityId')) = ?
             AND json_extract(value, '$.result.body.status') = 'completed'
             AND (? IS NULL OR lower(json_extract(value, '$.postId')) = ?)
             AND (? IS NULL OR lower(json_extract(value, '$.result.body.participant')) = ?)
           ORDER BY key DESC
           LIMIT ?`,
        )
        .bind(
          prefix,
          upperBound,
          cursorKey,
          cursorKey,
          communityLower,
          postFilter ? postFilter.toLowerCase() : null,
          postFilter ? postFilter.toLowerCase() : null,
          walletFilter,
          walletFilter,
          remaining,
        )
        .all<KaraokeStateRow>()
    ).results;

    if (rows.length === 0) break;
    cursorKey = rows[rows.length - 1]!.key;

    for (const row of rows) {
      if (items.length >= limit) break;
      let parsed: { postId?: string; result?: Signed<KaraokeResultBody> };
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (
        typeof parsed.postId !== "string" ||
        !/^0x[0-9a-fA-F]{64}$/.test(parsed.postId) ||
        !parsed.result
      ) {
        continue;
      }
      const postId = parsed.postId.toLowerCase() as Hex;
      if (postFilter && postId !== postFilter.toLowerCase()) continue;

      let body: KaraokeResultBody;
      try {
        body = await verify(
          parsed.result,
          "result",
          input.operatorAddress,
          input.signatureChainId,
        );
      } catch {
        continue;
      }
      if (body.communityId.toLowerCase() !== communityLower) continue;
      const participant = body.participant.toLowerCase() as Address;
      if (walletFilter && participant !== walletFilter) continue;

      items.push({
        ticketId: body.ticketId,
        wallet: participant,
        postId,
        songHash: body.songHash,
        manifestSha256: body.manifestSha256,
        status: body.status,
        endedAt: body.endedAt,
        summary: {
          scoreBps: body.summary.scoreBps,
          coverageBps: body.summary.coverageBps,
          scoringVersion: body.summary.scoringVersion,
        },
        lines: body.lines.map((line) => ({
          lineId: line.lineId,
          lineVersion: line.lineVersion,
          status: line.status,
          scoreBps: line.scoreBps,
        })),
        signature: parsed.result.signature,
      });
    }

    if (rows.length < remaining) break;
  }

  return {
    schema: "pirate.public-karaoke-results/1",
    communityId: input.communityId,
    items,
  };
}
