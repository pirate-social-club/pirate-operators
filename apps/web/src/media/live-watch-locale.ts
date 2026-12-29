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
  // Its time is over, and it cannot be watched any more.
  replayEnded: "This replay has ended",
  // Played to its end, and it can be watched again.
  replayPlayed: "This replay has ended",
  postGone: "This post is gone",
  postUnavailable: "Live post unavailable",
  postLoadFailed: "This post could not be loaded here.",
  preparingVideo: "Preparing live video",
  preparingRecording: "Preparing recording",
  micOff: "Mic off",
  backToLive: "Back to live",
  live: "Live",
  watchLive: "Watch live",
  watchReplay: "Watch replay",
  linkCopied: "Link copied",
  copyFailed: "Couldn’t copy the link.",
  tapForSound: "Tap for sound",
  position: "Position",
  play: "Play",
  pause: "Pause",
  mute: "Mute",
  unmute: "Unmute",
  fullScreen: "Full screen",
  exitFullScreen: "Exit full screen",
  back: "Back",
  share: "Share",
  report: "Report",
  more: "More options",
  hideReplay: "Hide replay",
  hideReplayTitle: "Hide this replay?",
  hideReplayBody: "It leaves the feed and its page for good.",
  hidingReplay: "Hiding…",
  cancel: "Cancel",
  replayHidden: "Replay hidden",
  pauseChat: "Pause chat",
  reopenChat: "Reopen chat",
  chatPaused: "Chat paused",
  chatReopened: "Chat reopened",
  actionFailed: "That didn’t work. Try again.",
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
  replayEnded: "انتهت مدة إعادة البث",
  replayPlayed: "انتهت إعادة البث",
  postGone: "هذا المنشور لم يعد موجودًا",
  postUnavailable: "منشور البث المباشر غير متاح",
  postLoadFailed: "تعذّر تحميل هذا المنشور هنا.",
  preparingVideo: "جارٍ تجهيز البث المباشر",
  preparingRecording: "جارٍ تجهيز التسجيل",
  micOff: "الميكروفون مغلق",
  backToLive: "العودة إلى البث المباشر",
  live: "مباشر",
  watchLive: "مشاهدة البث المباشر",
  watchReplay: "مشاهدة إعادة البث",
  linkCopied: "تم نسخ الرابط",
  copyFailed: "تعذّر نسخ الرابط.",
  tapForSound: "اضغط لتشغيل الصوت",
  position: "الموضع",
  play: "تشغيل",
  pause: "إيقاف مؤقت",
  mute: "كتم الصوت",
  unmute: "إلغاء كتم الصوت",
  fullScreen: "ملء الشاشة",
  exitFullScreen: "الخروج من ملء الشاشة",
  back: "رجوع",
  share: "مشاركة",
  report: "إبلاغ",
  more: "خيارات أخرى",
  hideReplay: "إخفاء الإعادة",
  hideReplayTitle: "إخفاء هذه الإعادة؟",
  hideReplayBody: "ستُزال من الخلاصة وصفحتها نهائياً.",
  hidingReplay: "جارٍ الإخفاء…",
  cancel: "إلغاء",
  replayHidden: "تم إخفاء الإعادة",
  pauseChat: "إيقاف الدردشة",
  reopenChat: "إعادة فتح الدردشة",
  chatPaused: "الدردشة متوقفة مؤقتاً",
  chatReopened: "تمت إعادة فتح الدردشة",
  actionFailed: "تعذّر تنفيذ ذلك. حاول مجدداً.",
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
