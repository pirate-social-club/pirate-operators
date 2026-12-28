import { accountSession, lessonRequest, type AuthContext } from "../packages/community/accounts.ts";
import { requestOrigin } from "../packages/community/common.ts";
import { studySong } from "../packages/study/lesson.ts";
import { StudyLessonStore } from "../packages/study/lesson-store.ts";
import { intentOf } from "./public-slow-chain.ts";

/** Set on an answer that goes on with an open lesson. */
export const openLessonHeader = "x-study-lesson";
/** Study asks once: go on with my open lesson for this song, or start one. For
 * a member who has an open one, this is the reading of it that the page used to
 * ask for first, and it is answered as that reading: from what may be kept for
 * reading, without the live configuration that a new lesson waits for. Null
 * where nothing seems open, or where the request is not in order: then the
 * request is answered as it came, and says itself what is wrong with it. */
export async function openLessonReading(
  request: Request,
  db: D1Database,
  context: AuthContext,
): Promise<Request | null> {
  try {
    requestOrigin(request, context.origin);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return null;
    const session = await accountSession(request, db, context),
      body = (await intentOf(request.clone().body)) as { resume?: unknown; song?: unknown } | null;
    if (body?.resume !== true) return null;
    const store = new StudyLessonStore(db),
      song = studySong(body.song),
      row = await store.latest(
        { accountId: session.account_id, communityId: context.communityId },
        song,
        { fenceHash: null },
      );
    if (!row || store.state(row).status !== "active") return null;
    const url = new URL(request.url),
      headers = new Headers(request.headers);
    url.search = "?song=" + encodeURIComponent(JSON.stringify(song));
    headers.delete("content-type");
    headers.delete("content-length");
    return lessonRequest(request, new Request(url, { headers }));
  } catch {
    return null;
  }
}
