import type {
  StudyLesson,
  StudyLessonSubmission,
  StudySong,
} from "../../../../packages/study/lesson.ts";
import { STUDY_LESSON_SCHEMA } from "../../../../packages/study/lesson.ts";
import type { StudyClient } from "./client.ts";

export interface GuestStudyClientOptions {
  apiOrigin: string;
  song: StudySong;
  initialLessonId?: string;
  onOpened?: (lessonId: string) => void;
  active?: () => boolean;
  /** Session storage keeps a retry exact within this browser session without
   * introducing a cookie or sending the bearer implicitly. */
  storageKey?: string;
}

class GuestBearerError extends Error {
  readonly status = 401;
  constructor(readonly code: string) {
    super("This guest Study session expired. Start again.");
  }
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const newBearer = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

export function createGuestStudyClient(
  options: GuestStudyClientOptions,
): StudyClient {
  const apiOrigin = new URL(options.apiOrigin).origin;
  const song = Object.freeze({ ...options.song });
  const storageKey =
    options.storageKey ??
    `pirate-guest-study:${song.communityId}:${song.postId}:${song.lyricRevision}`;
  const bearerKey = `${storageKey}:bearer`;
  const startKey = `${storageKey}:start`;
  const storage = globalThis.sessionStorage;
  let bearer = storage?.getItem(bearerKey) || newBearer();
  if (storage && storage.getItem(bearerKey) !== bearer)
    storage.setItem(bearerKey, bearer);
  let lessonId = options.initialLessonId;
  type PendingStart = { requestId: string; requestJson: string };
  const readPending = (): PendingStart | null => {
    try {
      const raw = storage?.getItem(startKey);
      if (!raw) return null;
      const value = JSON.parse(raw) as PendingStart;
      return /^[a-zA-Z0-9_-]{16,128}$/.test(value.requestId) &&
        typeof value.requestJson === "string"
        ? value
        : null;
    } catch {
      return null;
    }
  };
  let pending = readPending();
  const freshPending = () => {
    const requestId = crypto.randomUUID();
    pending = {
      requestId,
      requestJson: JSON.stringify({ requestId, song }),
    };
    storage?.setItem(startKey, JSON.stringify(pending));
    return pending;
  };
  const rotateBearer = () => {
    bearer = newBearer();
    storage?.setItem(bearerKey, bearer);
  };
  const ensureActive = () => {
    if (options.active?.() === false) throw new Error("Study was closed.");
  };
  async function call(path: string, init: RequestInit = {}) {
    ensureActive();
    const response = await fetch(`${apiOrigin}/api/guest/study/lessons${path}`, {
      ...init,
      mode: "cors",
      credentials: "omit",
      headers: {
        ...init.headers,
        authorization: `Bearer ${bearer}`,
      },
    });
    if (!response.ok) {
      const body = await response
        .json()
        .catch(() => ({ error: "guest_study_unavailable" }));
      if (
        response.status === 401 &&
        (body.error === "guest_bearer_required" ||
          body.error === "guest_bearer_expired")
      )
        throw new GuestBearerError(body.error);
      throw Object.assign(
        new Error(
          body.error === "study_recording_too_short"
            ? "Record for at least one second, then try again."
            : body.error === "speech_website_capacity_reserved"
              ? "Guest Study is full. Try again later."
              : "Your answer could not be saved. Try again.",
        ),
        { status: response.status, code: body.error },
      );
    }
    return response.json();
  }
  function validate(lesson: StudyLesson) {
    if (
      lesson.schema !== STUDY_LESSON_SCHEMA ||
      lesson.kind !== "say-it-back" ||
      Object.entries(song).some(
        ([key, value]) => lesson.song[key as keyof StudySong] !== value,
      )
    )
      throw new Error("This lesson is unavailable.");
    return lesson;
  }
  function remember(lesson: StudyLesson) {
    ensureActive();
    validate(lesson);
    lessonId = lesson.lessonId;
    options.onOpened?.(lessonId);
    return lesson;
  }
  async function start() {
    const original = pending ?? freshPending();
    for (let retry = 0; ; retry++) {
      try {
        const accepted = validate(
          await call("", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: original.requestJson,
          }),
        );
        if (pending === original) {
          pending = null;
          storage?.removeItem(startKey);
        }
        return remember(accepted);
      } catch (error) {
        if (error instanceof GuestBearerError && retry === 0) {
          rotateBearer();
          continue;
        }
        throw error;
      }
    }
  }
  return {
    async load() {
      if (lessonId)
        try {
          const linked: StudyLesson = await call(
            "/" + encodeURIComponent(lessonId),
          );
          if (linked.status === "active" || linked.status === "completed")
            return remember(linked);
          lessonId = undefined;
        } catch (error) {
          if (error instanceof GuestBearerError) throw error;
          lessonId = undefined;
        }
      if (pending) return start();
      try {
        const latest: StudyLesson | null = await call(
          "?song=" + encodeURIComponent(JSON.stringify(song)),
        );
        return latest?.status === "active" ? remember(latest) : start();
      } catch (error) {
        if (error instanceof GuestBearerError) return start();
        throw error;
      }
    },
    async refresh() {
      if (!lessonId) throw new Error("This lesson is unavailable.");
      return remember(await call("/" + encodeURIComponent(lessonId)));
    },
    async restart() {
      if (lessonId)
        await call("/" + encodeURIComponent(lessonId) + "/abandon", {
          method: "POST",
        }).catch(() => undefined);
      pending = null;
      storage?.removeItem(startKey);
      freshPending();
      return start();
    },
    async open(lesson) {
      if (!lesson.current) throw new Error("This lesson has finished.");
      return call("/" + encodeURIComponent(lesson.lessonId) + "/attempts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          presentationNumber: lesson.current.presentationNumber,
          takeNumber: lesson.current.takeNumber,
        }),
      });
    },
    async submit(id, attemptId, audio, durationMs) {
      return call(
        "/" +
          encodeURIComponent(id) +
          "/attempts/" +
          encodeURIComponent(attemptId) +
          "/audio",
        {
          method: "PUT",
          headers: {
            "content-type": audio.type,
            "x-study-duration-ms": String(durationMs),
          },
          body: audio,
        },
      ) as Promise<StudyLessonSubmission>;
    },
  };
}
