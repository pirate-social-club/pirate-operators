import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";

/** How long Karaoke or Study waits between checks while a new song is still
 * being prepared. */
export const SONG_PREPARE_WAIT_MS = 10_000;

const errorCode = (error: unknown) =>
  (error as { code?: unknown } | null | undefined)?.code;

export const waitsForKaraokeSong = (error: unknown) => {
  const code = errorCode(error);
  return code === "catalog_pending" || code === "karaoke_timing_unavailable";
};

export const waitsForStudySong = (error: unknown) =>
  errorCode(error) === "catalog_pending";

const words = {
  en: {
    karaoke: "Getting Karaoke ready",
    study: "Getting Study ready",
    page: "This page goes on by itself.",
  },
  ar: {
    karaoke: "جارٍ تجهيز الكاريوكي",
    study: "جارٍ تجهيز Study",
    page: "ستتابع هذه الصفحة من تلقاء نفسها.",
  },
};

export const songPrepareWords = (locale: LocaleCode = liveStatusLocale()) =>
  words[locale === "ar" ? "ar" : "en"];
