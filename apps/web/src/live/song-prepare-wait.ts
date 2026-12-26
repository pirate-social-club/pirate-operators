import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";
import { ShownError } from "../ui/readable-error.ts";

/** Waiting retry schedule: 5 s, 10 s, 20 s, then every 30 s up to 5 minutes. */
export const SONG_PREPARE_DELAYS_MS = [5_000, 10_000, 20_000, 30_000] as const;
export const SONG_PREPARE_MAX_MS = 5 * 60_000;

export interface PreparePoller {
  /** Schedule the next retry, or call onTimeout once maxMs has elapsed. */
  schedule(): void;
  /** Stop any pending retry without clearing elapsed time or backoff step. */
  cancel(): void;
  /** Reset backoff step and elapsed time for a fresh wait. */
  reset(): void;
  /** Stop retries and remove visibility listeners permanently. */
  dispose(): void;
}

export function createPreparePoller(options: {
  onRetry: () => void;
  onTimeout: () => void;
  delaysMs?: readonly number[];
  maxMs?: number;
}): PreparePoller {
  const delays = options.delaysMs ?? SONG_PREPARE_DELAYS_MS;
  const maxMs = options.maxMs ?? SONG_PREPARE_MAX_MS;
  let startedAt: number | null = null;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting = false;
  let disposed = false;

  const isPaused = () =>
    (typeof document !== "undefined" && document.visibilityState === "hidden") ||
    (typeof navigator !== "undefined" && navigator.onLine === false);

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const arm = () => {
    if (disposed || !waiting || isPaused()) return;
    const now = Date.now();
    const elapsed = startedAt === null ? 0 : Math.max(0, now - startedAt);
    if (elapsed >= maxMs) {
      waiting = false;
      options.onTimeout();
      return;
    }
    const base = delays[Math.min(attempt, delays.length - 1)] ?? 30_000;
    const delay = Math.min(base, maxMs - elapsed);
    attempt += 1;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || !waiting || isPaused()) return;
      waiting = false;
      options.onRetry();
    }, delay);
  };

  const onAvailability = () => {
    if (disposed || !waiting) return;
    if (isPaused()) {
      clearTimer();
    } else {
      clearTimer();
      waiting = false;
      options.onRetry();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onAvailability);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("online", onAvailability);
    window.addEventListener("offline", onAvailability);
  }

  return {
    schedule() {
      if (disposed) return;
      const now = Date.now();
      if (startedAt === null) startedAt = now;
      if (isPaused()) {
        clearTimer();
        waiting = true;
        return;
      }
      if (now - startedAt >= maxMs) {
        clearTimer();
        waiting = false;
        options.onTimeout();
        return;
      }
      waiting = true;
      arm();
    },
    cancel() {
      clearTimer();
      waiting = false;
    },
    reset() {
      clearTimer();
      waiting = false;
      startedAt = null;
      attempt = 0;
    },
    dispose() {
      disposed = true;
      clearTimer();
      waiting = false;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onAvailability);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onAvailability);
        window.removeEventListener("offline", onAvailability);
      }
    },
  };
}

const errorCode = (error: unknown) =>
  (error as { code?: unknown } | null | undefined)?.code;

export const waitsForKaraokeSong = (error: unknown) => {
  const code = errorCode(error);
  return code === "catalog_pending" || code === "karaoke_preparing";
};

export const isKaraokeComingTomorrow = (error: unknown) =>
  errorCode(error) === "karaoke_coming_tomorrow";

export const isKaraokeUnavailable = (error: unknown) =>
  errorCode(error) === "karaoke_timing_unavailable";

export const waitsForStudySong = (error: unknown) =>
  errorCode(error) === "catalog_pending";

/** A dropped connection or 5xx while waiting does not end waiting early. */
export const isTransientPrepareError = (error: unknown) => {
  const value = error as { status?: unknown; code?: unknown } | null | undefined;
  if (typeof value?.status === "number") return value.status >= 500;
  if (value?.code === "learning_response_uncertain") return true;
  return !(error instanceof ShownError) && error instanceof Error;
};

const words = {
  en: {
    karaoke: "Getting Karaoke ready",
    study: "Getting Study ready",
    page: "It opens by itself.",
    takesLonger: "This takes longer than usual",
    tryAgain: "Try again",
    karaokeLater: "Karaoke comes later",
    karaokeUnavailable: "Karaoke isn’t available for this song",
    karaokeReady: "Karaoke is ready",
    studyReady: "Study is ready",
  },
  ar: {
    karaoke: "جارٍ تجهيز الكاريوكي",
    study: "جارٍ تجهيز Study",
    page: "تُفتح من تلقاء نفسها.",
    takesLonger: "يستغرق هذا وقتًا أطول من المعتاد",
    tryAgain: "حاول مرة أخرى",
    karaokeLater: "يتوفر الكاريوكي لاحقًا",
    karaokeUnavailable: "الكاريوكي غير متاح لهذه الأغنية",
    karaokeReady: "الكاريوكي جاهز",
    studyReady: "Study جاهز",
  },
};

export const songPrepareWords = (locale: LocaleCode = liveStatusLocale()) =>
  words[locale === "ar" ? "ar" : "en"];
