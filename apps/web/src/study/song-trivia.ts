import { memberFetch } from "../live/member-service.ts";
import type { StudyTrivia } from "./studying-route-view.tsx";

export type SongQuestions = Omit<StudyTrivia, "lessonId"> & { readonly expires: number };

/** A song's questions, or nothing. Study never waits for this and never says
 * that it failed. `lessonTrivia` checks each question before it is shown. */
export async function readSongQuestions(postId: string, signal: AbortSignal): Promise<SongQuestions | undefined> {
  if (!/^0x[0-9a-f]{64}$/.test(postId)) return;
  try {
    const response = await memberFetch(`/api/public/posts/${postId}/trivia`, {
      credentials: "omit", cache: "no-store", headers: { accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status !== 200) return;
    const value = await response.json() as Record<string, unknown> | null;
    if (value?.schema !== "pirate.song-trivia/1" || value.postId !== postId || value.language !== "en" ||
        typeof value.revision !== "string" || !value.revision || typeof value.expires !== "number" ||
        value.expires <= Date.now() || !Array.isArray(value.questions)) return;
    return {
      postId, expires: value.expires, rotationKey: postId + ":" + value.revision,
      questions: value.questions as SongQuestions["questions"],
    };
  } catch { return; }
}
