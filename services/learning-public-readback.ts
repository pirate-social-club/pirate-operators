/** Signed-out public result readback for Web2 Study and Karaoke activities.
 *
 * Returns strictly allowlisted, wallet-linked public result projections with
 * no cookies, no accountIds, no session material, no raw audio, and no private
 * speech transcripts. Karaoke results are cryptographically re-verified against
 * the configured operator signer before emission. */
import type { Address, Hex } from "viem";
import { bytes32, insist } from "../packages/community/common.ts";
import { verify, type Signed } from "../packages/protocol/index.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";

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

/** Reads public, assessed Study results for a community without requiring a session. */
export async function readPublicStudyResults(input: {
  db: D1Database;
  communityId: Hex;
  wallet?: string | null;
  postId?: string | null;
}): Promise<PublicStudyResultsPage> {
  const walletFilter = optionalWallet(input.wallet ?? null);
  const postFilter = optionalPostId(input.postId ?? null);

  const lessons = (
    await input.db
      .prepare(
        `SELECT l.lesson_id, l.song_json, l.state_json, l.started_at, b.subject AS wallet
         FROM study_lessons l
         JOIN credential_bindings b
           ON b.account_id = l.account_id AND b.namespace = 'moss' AND b.network = 6343
         WHERE l.community_id = ?
           AND l.history_deleted_at IS NULL
           AND (? IS NULL OR lower(b.subject) = ?)
         ORDER BY l.started_at DESC, l.lesson_id DESC
         LIMIT 50`,
      )
      .bind(input.communityId, walletFilter, walletFilter)
      .all<{
        lesson_id: string;
        song_json: string;
        state_json: string;
        started_at: number;
        wallet: string;
      }>()
  ).results;

  const items: PublicStudyResultItem[] = [];
  for (const row of lessons) {
    let song: { postId?: string };
    let state: {
      status?: string;
      progress?: {
        totalLines?: number;
        firstPassCorrect?: number;
        completedLines?: number;
      };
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
    )
      continue;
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

    const firstPassCorrect = assessedAttempts.filter(
      (a) => a.takeNumber === 1 && a.correct,
    ).length;
    const completedLines = new Set(
      assessedAttempts.filter((a) => a.correct).map((a) => a.lineId),
    ).size;

    items.push({
      lessonId: row.lesson_id,
      wallet: row.wallet.toLowerCase() as Address,
      postId,
      status: String(state.status ?? "active"),
      startedAt: Number(row.started_at),
      progress: {
        totalLines: Number(
          state.progress?.totalLines ??
            (Array.isArray(state.cards) ? state.cards.length : 0),
        ),
        firstPassCorrect: Number(
          state.progress?.firstPassCorrect ?? firstPassCorrect,
        ),
        completedLines: Number(
          state.progress?.completedLines ?? completedLines,
        ),
      },
      assessedAttempts,
    });
  }

  return {
    schema: "pirate.public-study-results/1",
    communityId: input.communityId,
    items,
  };
}

/** Reads operator-signed public Karaoke results for a community without requiring a session. */
export async function readPublicKaraokeResults(input: {
  db: D1Database;
  communityId: Hex;
  operatorAddress: Address;
  signatureChainId: number;
  wallet?: string | null;
  postId?: string | null;
}): Promise<PublicKaraokeResultsPage> {
  const walletFilter = optionalWallet(input.wallet ?? null);
  const postFilter = optionalPostId(input.postId ?? null);

  const prefix = walletFilter
    ? postFilter
      ? `publicKaraokeResult:${walletFilter}:${postFilter.toLowerCase()}:`
      : `publicKaraokeResult:${walletFilter}:`
    : "publicKaraokeResult:";

  const rows = (
    await input.db
      .prepare(
        "SELECT key, value FROM karaoke_state WHERE key >= ? AND key < ? ORDER BY key DESC LIMIT 50",
      )
      .bind(prefix, prefix + "\uffff")
      .all<{ key: string; value: string }>()
  ).results;

  const items: PublicKaraokeResultItem[] = [];
  for (const row of rows) {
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
    )
      continue;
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
    if (body.communityId.toLowerCase() !== input.communityId.toLowerCase())
      continue;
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

  return {
    schema: "pirate.public-karaoke-results/1",
    communityId: input.communityId,
    items,
  };
}
