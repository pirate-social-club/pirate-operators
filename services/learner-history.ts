import type { KaraokeRecognizedWord } from "../packages/scoring/scoring.ts";
import type {
  KaraokeManifest,
  KaraokeResultBody,
} from "../packages/protocol/payments.ts";
import type { Store } from "./runtime.ts";
import type { KaraokeRelaySnapshot } from "../packages/karaoke/audio-relay.ts";
import { check } from "../packages/protocol/index.ts";
import type { Attempt } from "./karaoke-result.ts";

/** Private transport evidence, without PCM, recognized text or credentials. */
export function learnerHistoryDiagnostics(
  store: Pick<Store, "get">,
  ticketId: string,
) {
  const relay = store.get<KaraokeRelaySnapshot>(`audioRelay:${ticketId}`);
  const feedback = store.get<{ lineScores: { scoredLineIndex: number }[] }>(
    `feedback:${ticketId}`,
  );
  const attempt = store.get<Attempt>(`attempt:${ticketId}`);
  return {
    lastAudioSequence: relay?.lastSequence ?? null,
    lastAudioEndMs: relay?.lastAudioEndMs ?? null,
    providerMessageSequence: relay?.sttSequence ?? 0,
    providerTerminal: relay?.terminal ?? null,
    failedLineCount: relay?.failedLineIds.length ?? 0,
    resolvedThroughMs: relay?.resolvedThroughMs ?? null,
    feedbackThroughMs:
      store.get<number>(`feedbackWatermark:${ticketId}`) ?? null,
    feedbackLineCount: feedback?.lineScores.length ?? 0,
    feedbackLatestLineIndex:
      feedback?.lineScores.at(-1)?.scoredLineIndex ?? null,
    attempt: attempt
      ? {
          startedAt: attempt.startedAt,
          connected: attempt.connected,
          disconnectedAt: attempt.disconnectedAt,
          lastAudioAt: attempt.lastAudioAt,
          endedAt: attempt.ended?.endedAt ?? null,
          performanceEndedAt: attempt.ended?.performanceEndedAt ?? null,
          endStatus: attempt.ended?.status ?? null,
        }
      : null,
  };
}

export function saveLearnerHistory(
  store: Store,
  result: KaraokeResultBody,
  manifest: KaraokeManifest,
  retentionDays: number,
) {
  check(
    Number.isSafeInteger(retentionDays) &&
      retentionDays > 0 &&
      retentionDays <= 90,
    "history_retention_unconfigured",
  );
  const words =
    store.get<KaraokeRecognizedWord[]>(`words:${result.ticketId}`) ?? [];
  store.set(`history:${result.ticketId}`, {
    schema: "pirate.learner-history/1",
    activity: "karaoke",
    language: "und",
    sessionId: result.attemptId,
    communityId: result.communityId,
    source: manifest.song,
    contentRevision: result.manifestSha256,
    completedAt: result.performanceEndedAt,
    expiresAt: result.performanceEndedAt + retentionDays * 86400,
    observations: { expectedLines: manifest.lines, recognizedWords: words },
    assessment: {
      policy: `karaoke-scoring/${result.summary.scoringVersion}`,
      outcomes: result.lines,
    },
    provider: { name: "elevenlabs", model: "scribe_v2_realtime" },
    limitations: [
      "Recognized text and timings are speech-recognition evidence, not a direct pronunciation measurement.",
      "This operator-held export is an interim history copy. It is not an encrypted learner vault.",
    ],
  });
}
/** What was heard and shown during a take. Its signed result stays. */
export function eraseLearnerHistory(store: Store, ticketId: string) {
  store.delete(`history:${ticketId}`);
  store.delete(`words:${ticketId}`);
  store.delete(`audioRelay:${ticketId}`);
  store.delete(`feedback:${ticketId}`);
  store.delete(`feedbackWatermark:${ticketId}`);
  store.delete(`karaokeSingerProven:${ticketId}`);
}
export function expireLearnerHistory(store: Store) {
  for (const { key, value } of store.entries("history:")) {
    if ((value as { expiresAt: number }).expiresAt > store.now()) continue;
    eraseLearnerHistory(store, key.slice("history:".length));
  }
}
