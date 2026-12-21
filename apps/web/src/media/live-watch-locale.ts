// Live watch status and error copy (English and unreviewed Arabic).
// Kept beside live-watch.tsx so it stays in the lazy Live watch chunk.
import {
  message,
  type LocaleCode,
  type MessageCatalog,
} from "../locale.ts";

const liveWatchEn = {
  tryAgain: "Try again",
  interrupted: "Live interrupted",
  loadingPost: "Loading live post",
  ended: "Live ended",
  replayNotReady: "The replay is not ready yet.",
  replayUnavailable: "Replay unavailable",
  replayEnded: "This replay has ended.",
  postUnavailable: "Live post unavailable",
  postLoadFailed: "This post could not be loaded here.",
  preparingVideo: "Preparing live video",
  preparingRecording: "Preparing recording",
} as const;

export type LiveWatchStatusKey = keyof typeof liveWatchEn;

// Unreviewed Arabic copy.
const liveWatchAr: MessageCatalog<LiveWatchStatusKey> = {
  tryAgain: "حاول مرة أخرى",
  interrupted: "انقطع البث المباشر",
  loadingPost: "جارٍ تحميل منشور البث المباشر",
  ended: "انتهى البث المباشر",
  replayNotReady: "إعادة التشغيل غير جاهزة بعد.",
  replayUnavailable: "إعادة التشغيل غير متاحة",
  replayEnded: "انتهت إعادة التشغيل هذه.",
  postUnavailable: "منشور البث المباشر غير متاح",
  postLoadFailed: "تعذّر تحميل هذا المنشور هنا.",
  preparingVideo: "جارٍ تجهيز البث المباشر",
  preparingRecording: "جارٍ تجهيز التسجيل",
};

export function liveWatchStatusCatalog(
  locale: LocaleCode,
): MessageCatalog<LiveWatchStatusKey> {
  return locale === "ar" ? liveWatchAr : liveWatchEn;
}

export function liveWatchStatusMessage(
  locale: LocaleCode,
  key: LiveWatchStatusKey,
  values?: Record<string, string>,
): string {
  return message(liveWatchStatusCatalog(locale), key, values);
}
