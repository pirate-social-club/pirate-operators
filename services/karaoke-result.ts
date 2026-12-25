import type { Address, Hex } from "viem";
import { digest, type Ticket } from "../packages/protocol/index.ts";
import { karaokePresentation } from "./karaoke-feedback.ts";
import {
  lineReached,
  rewardScore,
  songEndMs,
  type BillingEntry,
  type KaraokeManifest,
  type KaraokeResultBody,
  type LineOutcome,
  type OperatorQuote,
  type RedemptionRef,
} from "../packages/protocol/payments.ts";
import {
  aggregateKaraokeSession,
  applyTimingOffsetCompensation,
  bucketRecognizedWordsIntoLines,
  scoreKaraokeLine,
  KARAOKE_SCORING_VERSION,
  type KaraokeRecognizedWord,
} from "../packages/scoring/scoring.ts";
import type { Store } from "./runtime.ts";
import type { KaraokeRelaySnapshot } from "../packages/karaoke/audio-relay.ts";

// Ingress allowance only; the signed performance cutoff stays at the song end.
export const INTERNAL_COMPLETION_GRACE_S = 2;

/** A singer's page sends frames all the time. One that has sent none for so long
 * at the song's end, and did not pause, has lost its connection. */
export const SILENT_S = 10;

export interface Attempt {
  ticketId: Hex;
  attemptId: Hex;
  startedAt: number;
  connected: boolean;
  disconnectedAt: number | null;
  lastAudioAt: number | null;
  /** When the last microphone frame arrived; null while the singer has paused.
   * Absent until one arrives, and on takes from before this was kept. */
  sendingAt?: number | null;
  failedLineIds: string[];
  ended: null | {
    endedAt: number;
    /** When singing stopped; the disconnect time if the learner never returned. */
    performanceEndedAt: number;
    status: KaraokeResultBody["status"];
    paymentDeadline: number;
  };
  /** Set at the payment deadline; the closure's block once it is mined. */
  closing: null | { block: number | null };
  finalized: boolean;
  /** Increments with each accepted connection; only the newest is live. */
  generation: number;
}

/**
 * Builds the final result from the purchases reconciled at the closure block.
 * Unpaid lines are never scored or revealed; the session timing compensation
 * runs over paid lines only.
 */
export function resultBody(
  store: Pick<Store, "get">,
  ticket: Ticket,
  manifest: KaraokeManifest,
  quote: OperatorQuote,
  quoteId: Hex,
  attempt: Attempt,
  paid: ReadonlyMap<string, RedemptionRef>,
  closedAtBlock: number,
): KaraokeResultBody {
  const ended = attempt.ended!;
  const billing: BillingEntry[] =
    quote.serviceMode === "internal"
      ? []
      : manifest.segments.map((segment) => ({
          segmentId: segment.segmentId,
          take: 0,
          lineIds: segment.lineIds,
          redemption: paid.get(segment.segmentId) ?? null,
        }));
  const paidLines = new Set(
    quote.serviceMode === "internal"
      ? manifest.lines.map((l) => l.lineId)
      : billing.filter((b) => b.redemption).flatMap((b) => b.lineIds),
  );
  const words =
    store.get<KaraokeRecognizedWord[]>(`words:${ticket.ticketId}`) ?? [];
  const relay = store.get<KaraokeRelaySnapshot>(
    `audioRelay:${ticket.ticketId}`,
  );
  const failed = new Set([
    ...attempt.failedLineIds,
    ...(relay?.failedLineIds ?? []),
  ]);
  if (quote.serviceMode === "internal") {
    const cutoffMs = Math.max(
      0,
      (ended.performanceEndedAt - attempt.startedAt) * 1000,
    );
    const resolved = relay?.resolvedThroughMs;
    for (const line of manifest.lines) {
      // Timer/alarm finalization cannot assume missing trailing audio was
      // measured silence. Keep reached separate from received, and preserve
      // the existing cutoff for a line interrupted by abandonment.
      if (
        line.startMs < cutoffMs &&
        (resolved === undefined ||
          !Number.isFinite(resolved) ||
          resolved < Math.min(line.endMs, cutoffMs))
      )
        failed.add(line.lineId);
    }
  }
  const buckets = bucketRecognizedWordsIntoLines({
    lines: manifest.lines.map((line, i) => ({
      lineId: line.lineId,
      lineIndex: i,
      scoredLineIndex: i,
      text: line.text,
      startMs: line.startMs,
      endMs: line.endMs,
      words: line.words,
    })),
    words,
    nowMs: songEndMs(manifest) + 1000,
    finalizedReason: "session_end",
  }).map((bucket) =>
    failed.has(bucket.lineId)
      ? { ...bucket, finalizedReason: "provider_failed" as const }
      : bucket,
  );
  const reached = new Set(
    manifest.lines
      .filter((line) =>
        lineReached(line, attempt.startedAt, ended.performanceEndedAt),
      )
      .map((line) => line.lineId),
  );
  const paidScores = buckets
    .filter(
      (bucket) => paidLines.has(bucket.lineId) && reached.has(bucket.lineId),
    )
    .map((bucket) => scoreKaraokeLine({ bucket }));
  const compensated = new Map(
    applyTimingOffsetCompensation(paidScores).lineScores.map((s) => [
      s.lineId,
      s,
    ]),
  );
  const lines: LineOutcome[] = manifest.lines.map((line) => {
    const score = compensated.get(line.lineId);
    const outcome = (
      status: LineOutcome["status"],
      scoreBps: number | null,
    ) => ({
      lineId: line.lineId,
      lineVersion: line.lineVersion,
      status,
      scoreBps,
    });
    if (!reached.has(line.lineId)) return outcome("unattempted", null);
    if (!score) return outcome("unpaid", null);
    if (score.uncertain) return outcome("unmeasured", null);
    if (score.recognizedWords.length === 0) return outcome("silent", null);
    return outcome(
      "assessed",
      Math.min(10000, Math.max(0, Math.round(score.score * 10000))),
    );
  });
  const session = aggregateKaraokeSession({ lineScores: paidScores });
  const summary = {
    scoreBps: Math.round(session.finalScore * 10000),
    coverageBps:
      session.lineCount > 0
        ? Math.round((session.scoredLineCount / session.lineCount) * 10000)
        : 0,
    scoringVersion: KARAOKE_SCORING_VERSION,
  };
  const reward = rewardScore(lines);
  const paidCount = billing.filter((b) => b.redemption).length;
  return {
    ...(quote.serviceMode === "internal"
      ? { serviceMode: "internal" as const }
      : {}),
    attemptId: attempt.attemptId,
    ticketId: ticket.ticketId,
    communityId: ticket.communityId,
    participant: ticket.participant as Address,
    songHash: ticket.songHash,
    manifestSha256: ticket.manifestSha256,
    quoteId,
    community: ticket.community,
    mode: ticket.mode,
    status: ended.status,
    finality: "final",
    revision: 1,
    startedAt: attempt.startedAt,
    lastAudioAt: attempt.lastAudioAt,
    performanceEndedAt: ended.performanceEndedAt,
    endedAt: ended.endedAt,
    closedAtBlock,
    summary,
    presentation: karaokePresentation(session, paidScores),
    summaryHash: digest(summary),
    lines,
    billing,
    linesHash: digest(lines),
    billingHash: digest(billing),
    ...reward,
    paidCount,
    paidAmount: (BigInt(paidCount) * BigInt(quote.segmentPrice)).toString(),
  };
}
