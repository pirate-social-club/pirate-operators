// Adopted from pirate-web-solid c7cb87835a1858a1955c820b03d566365e6d42db. Adapted to show partial line coverage.
import { clampResultPercent, resultHeadline, type ActivityResultStat } from "./activity-results.tsx";
import type { KaraokeOperatorResult } from "../api-contract.ts";
import type { KaraokeSessionSummary, KaraokeTimingTrend } from "../../../../packages/scoring/scoring.ts";
import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";
import { karaokeResultsCatalog } from "./results-locale.ts";

/** The parts of the server session summary the results page reads. */
export type KaraokeResultsSummary = Pick<KaraokeSessionSummary, "finalScore" | "lyricsScore" | "timingScore" | "timingTrend" | "scoredLineCount" | "uncertainLineCount"> & {
  /** Total from the stored line outcomes, when consistent with the score. */
  readonly totalLineCount?: number;
  /** Overall take status; anything other than completed did not count. */
  readonly status?: KaraokeOperatorResult["status"];
};

export interface KaraokeResultsView {
  readonly heading: string;
  readonly scorePercent: number | null;
  readonly scoreDetail?: string;
  readonly stats: readonly ActivityResultStat[];
  readonly note?: string;
}

/** Use the recorded take for coverage. The current song may have different lyrics. */
export function karaokeResultsSummary(
  result: KaraokeOperatorResult | null | undefined,
): KaraokeResultsSummary | null {
  const presentation = result?.presentation;
  if (!presentation) {
    return result?.status && result.status !== "completed"
      ? {
          finalScore: 0,
          lyricsScore: 0,
          timingScore: null,
          timingTrend: "on_time",
          scoredLineCount: 0,
          uncertainLineCount: 0,
          status: result.status,
        }
      : null;
  }
  const base: KaraokeResultsSummary = result.status
    ? { ...presentation, status: result.status }
    : presentation;
  if (!Array.isArray(result.lines)) return base;
  const total = result.lines.length;
  let assessed = 0;
  for (const line of result.lines) {
    if (!line?.status) return base;
    if (line.status === "assessed") assessed++;
  }
  if (
    assessed < total &&
    (result.linesTotal === undefined || result.linesTotal === total) &&
    assessed === presentation.scoredLineCount
  ) {
    return { ...base, totalLineCount: total };
  }
  return base;
}

const timingLabels = {
  early: "Early",
  late: "Late",
  mixed: "Mixed",
  on_time: "On time",
} satisfies Record<KaraokeTimingTrend, string>;

function lines(count: number): string {
  return count === 1 ? "1 line" : `${count} lines`;
}

/**
 * The first completion page for a Karaoke take, built only from the server
 * session summary and the client's own combo count. No number is invented:
 * a missing summary or a take with no assessed lines shows no score.
 */
export function karaokeResultsView(
  summary: KaraokeResultsSummary | null,
  bestCombo: number,
  locale: LocaleCode = liveStatusLocale(),
): KaraokeResultsView {
  if (summary === null) {
    return { heading: "Take ended", scorePercent: null, stats: [], note: "Your score didn’t arrive." };
  }
  const notCounted =
    summary.status !== undefined && summary.status !== "completed";
  const notice = notCounted ? karaokeResultsCatalog(locale) : null;
  const coverage = summary.totalLineCount === undefined ? {} : {
    scoreDetail: `${summary.scoredLineCount} of ${lines(summary.totalLineCount)} assessed`,
  };
  if (summary.scoredLineCount === 0) {
    return {
      heading: notice ? notice.notCountedHeading : "No lines scored",
      scorePercent: null,
      ...coverage,
      stats: [],
      note: notice
        ? notice.notCountedNote
        : summary.uncertainLineCount > 0
          ? "This take couldn’t be measured. Sing again."
          : "No lyrics heard. Check your microphone.",
    };
  }
  const score = clampResultPercent(summary.finalScore * 100);
  const stats: ActivityResultStat[] = [
    { label: "Lyrics", value: `${clampResultPercent(summary.lyricsScore * 100)}%`, tone: "success" },
    // A null timing score was not part of this take's score; say so rather than show a number.
    {
      label: "Timing",
      value: summary.timingScore === null ? "—" : timingLabels[summary.timingTrend],
      accessibilityValue: summary.timingScore === null ? "Not scored" : undefined,
      tone: "primary",
    },
    { label: "Best combo", value: `×${Math.max(0, Math.floor(bestCombo))}`, tone: "warning" },
  ];
  const note = notice
    ? notice.notCountedNote
    : summary.uncertainLineCount > 0
      ? `${lines(summary.uncertainLineCount)} couldn't be measured, so ${summary.uncertainLineCount === 1 ? "it doesn't" : "they don't"} count toward your score.`
      : undefined;
  return {
    heading: notice ? notice.notCountedHeading : resultHeadline(score, "Performance complete!"),
    scorePercent: score,
    ...coverage,
    stats,
    ...(note === undefined ? {} : { note }),
  };
}
