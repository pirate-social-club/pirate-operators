// Live watch status and error copy (English and Arabic).
// Kept beside live-watch.tsx so it stays in the lazy Live watch chunk.
import {
  message,
  type LocaleCode,
  type MessageCatalog,
} from "../locale.ts";

const liveWatchEn = {
  tryAgain: "Try again",
  interrupted: "Live interrupted",
  reconnecting: "Reconnecting",
  loadingPost: "Loading live post",
  ended: "Live ended",
  preparingReplay: "Preparing the replay",
  showsWhenReady: "It shows here when it’s ready.",
  backToCommunity: "Back to community",
  replayUnavailable: "Replay unavailable",
  replayEnded: "This replay has ended.",
  postGone: "This post is gone",
  postUnavailable: "Live post unavailable",
  postLoadFailed: "This post could not be loaded here.",
  preparingVideo: "Preparing live video",
  preparingRecording: "Preparing recording",
  micOff: "Mic off",
  backToLive: "Back to live",
  replay: "Replay",
  availableUntil: "Available until {time}",
} as const;

export type LiveWatchStatusKey = keyof typeof liveWatchEn;

const liveWatchAr: MessageCatalog<LiveWatchStatusKey> = {
  tryAgain: "حاول مرة أخرى",
  interrupted: "انقطع البث المباشر",
  reconnecting: "جارٍ إعادة الاتصال",
  loadingPost: "جارٍ تحميل منشور البث المباشر",
  ended: "انتهى البث المباشر",
  preparingReplay: "جارٍ تجهيز إعادة البث",
  showsWhenReady: "ستظهر هنا عندما تصبح جاهزة.",
  backToCommunity: "العودة إلى المجتمع",
  replayUnavailable: "إعادة البث غير متاحة",
  replayEnded: "انتهت مدة إعادة البث.",
  postGone: "هذا المنشور لم يعد موجودًا",
  postUnavailable: "منشور البث المباشر غير متاح",
  postLoadFailed: "تعذّر تحميل هذا المنشور هنا.",
  preparingVideo: "جارٍ تجهيز البث المباشر",
  preparingRecording: "جارٍ تجهيز التسجيل",
  micOff: "الميكروفون مغلق",
  backToLive: "العودة إلى البث المباشر",
  replay: "إعادة البث",
  availableUntil: "متاحة حتى {time}",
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
