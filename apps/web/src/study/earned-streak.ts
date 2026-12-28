import { memberFetch } from "../live/member-service.ts";
import { practiceReadSignal } from "../live/practice-read.ts";
import type { StudyCompletionCapability } from "./completion-flow.tsx";

type Owner = { account: string | null; csrf: string };
type Earned = { kind: "earned"; postId: string; current: number; today: number; week: boolean[] };

function earned(value: unknown, name: "lessonId" | "ticketId", id: string, postId: string): Earned | undefined {
  const row = value as Partial<Earned & Record<typeof name, string>> | null;
  if (row?.kind !== "earned" || row[name] !== id || row.postId !== postId ||
      !Number.isSafeInteger(row.current) || row.current! < 1 || !Array.isArray(row.week) || row.week.length !== 7 ||
      !row.week.every(day => typeof day === "boolean") || !Number.isInteger(row.today) || row.week[row.today!] !== true) return;
  return row as Earned;
}

/** The streak a finished lesson earned today, from the count behind the song's
 * leaderboard. A second lesson of the same day earns nothing new. */
export const studyStreak = (owner: Owner, current: () => boolean) =>
  resultStreak("/api/study/lessons/", "lessonId", owner, current);

/** The same for a finished Karaoke take. Its ticket stands in the lesson's place. */
export const karaokeStreak = (owner: Owner, current: () => boolean) =>
  resultStreak("/api/karaoke/tickets/", "ticketId", owner, current);

function resultStreak(
  path: string, name: "lessonId" | "ticketId", owner: Owner, current: () => boolean,
): StudyCompletionCapability {
  const shown = new Set<string>();
  // One answer serves both questions, so that they cannot disagree.
  let answer: (Earned & { of: string }) | undefined;
  return {
    state: "available",
    resolveAccount: async () => current() ? owner.account : null,
    async readCompletion(target, signal) {
      answer = undefined;
      const response = await memberFetch(path + target.lessonId + "/streak", {
        signal: practiceReadSignal(signal), credentials: "same-origin",
        headers: { "x-csrf-token": owner.csrf, "x-study-account": target.account },
      });
      if (!response.ok) throw new Error("study_streak_unavailable");
      const day = earned(await response.json(), name, target.lessonId, target.postId);
      answer = day && { ...day, of: target.lessonId };
      return {
        target, timezone: "UTC",
        decision: {
          status: answer ? "qualified" : "not_qualified",
          streak_day: String(answer?.today),
          earned_day: { status: answer ? "recorded" : "unavailable", song_day_newly_earned: !!answer, signal_id: target.lessonId },
        },
      };
    },
    async readProgress(target) {
      if (answer?.of !== target.lessonId) throw new Error("study_streak_unavailable");
      const today = String(answer.today);
      return {
        timezone: "UTC", timezone_pinned: true, today,
        streak: { last_day: today, current: answer.current },
        week: { days: answer.week.map((earned, day) => ({ day: String(day), earned })) },
      };
    },
    consumeEarnedSignal(account, id) {
      const key = account + ":" + id;
      return !shown.has(key) && !!shown.add(key);
    },
  };
}
