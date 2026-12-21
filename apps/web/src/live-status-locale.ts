// Live-app status and error copy for playback, Live watch and reward wallet.
//
// Kept separate from src/locale.ts so the static client's startup bundle does
// not carry live-only messages. Each feature slice keeps its own tree-shakeable
// catalog so lazy routes (Live watch, reward wallet) do not pull their strings
// into the live startup chunk. Reuses LocaleCode, MessageCatalog, directionOf
// and message() from src/locale.ts without introducing a second locale system.
import {
  directionOf,
  message,
  type LocaleCode,
  type MessageCatalog,
} from "./locale.ts";

/**
 * In the live app, switch to Arabic only for an explicit `?lang=ar`. Do not
 * read navigator.languages or localStorage and do not persist the choice while
 * most of the live app remains English.
 */
export function liveStatusLocale(search?: string): LocaleCode {
  const query =
    search ?? (typeof location === "undefined" ? "" : location.search);
  const explicit = new URLSearchParams(query).get("lang")?.trim().toLowerCase();
  return explicit === "ar" ? "ar" : "en";
}

export function liveStatusLocaleAttrs(locale: LocaleCode): {
  readonly lang: LocaleCode;
  readonly dir: "ltr" | "rtl";
} {
  return { lang: locale, dir: directionOf(locale) };
}

// --- Playback errors (playbackMessages in playback-context.tsx) ---

const playbackEn = {
  accessShort: "Couldn’t play",
  accessDetail: "This song could not be played. Try again.",
  audioShort: "Couldn’t play",
  audioDetail: "Audio could not be loaded. Retry playback.",
  blockedShort: "Press play",
  blockedDetail: "Press play to start the song.",
  seekShort: "Couldn’t seek",
  seekDetail: "This position could not be reached. Try again.",
} as const;

export type PlaybackStatusKey = keyof typeof playbackEn;

// Unreviewed Arabic copy.
const playbackAr: MessageCatalog<PlaybackStatusKey> = {
  accessShort: "تعذّر التشغيل",
  accessDetail: "تعذّر تشغيل هذه الأغنية. حاول مرة أخرى.",
  audioShort: "تعذّر التشغيل",
  audioDetail: "تعذّر تحميل الصوت. أعد محاولة التشغيل.",
  blockedShort: "اضغط للتشغيل",
  blockedDetail: "اضغط للتشغيل لبدء الأغنية.",
  seekShort: "تعذّر الانتقال",
  seekDetail: "تعذّر الوصول إلى هذا الموضع. حاول مرة أخرى.",
};

export function playbackStatusCatalog(
  locale: LocaleCode,
): MessageCatalog<PlaybackStatusKey> {
  return locale === "ar" ? playbackAr : playbackEn;
}

export function playbackStatusMessage(
  locale: LocaleCode,
  key: PlaybackStatusKey,
  values?: Record<string, string>,
): string {
  return message(playbackStatusCatalog(locale), key, values);
}

// --- Live watch status and error copy (live-watch.tsx) ---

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

// --- Reward wallet ErrorState and fixed failure notices (live/rewards.tsx + wallet/use-reward-wallet.ts) ---

const walletEn = {
  tryAgain: "Try again",
  unavailableTitle: "Wallet unavailable",
  unavailableDescription: "Your wallets could not be loaded.",
  signInAgain: "Sign in again",
  signInAgainNotice: "Sign in again to view your wallet.",
  rewardUnavailable: "This reward is no longer available to claim.",
  openingRecovery: "That did not open. Press Claim again in a moment.",
  networkRefresh:
    "Your wallet could not be refreshed. Check your connection and try again.",
  networkAction:
    "Could not reach the community. Check your connection and try again.",
  stepFailed: "This step could not complete. Refresh to check again.",
  verificationPending:
    "Verification is still pending. Your winnings stay held.",
  verificationCheckFailed:
    "Verification could not be checked. Your winnings stay held. Press Check palm scan to resume this same verification.",
  subjectConflict:
    "This palm scan is linked to another reward account. Your amount stays held; contact support.",
  verificationExpired:
    "Verification expired. Your winnings stay held. Press Claim again.",
  palmLinkIncomplete:
    "This palm verification link is incomplete. Press Claim to start again.",
  palmClaimNotReady:
    "Your palm scan could not be used to claim yet. Try verifying again.",
  amountHeldSupport: "Your amount stays held; contact support.",
} as const;

export type WalletStatusKey = keyof typeof walletEn;

// Unreviewed Arabic copy. Keep untranslated action names verbatim where the
// surrounding live screen is still English.
const walletAr: MessageCatalog<WalletStatusKey> = {
  tryAgain: "حاول مرة أخرى",
  unavailableTitle: "المحفظة غير متاحة",
  unavailableDescription: "تعذّر تحميل محافظك.",
  signInAgain: "سجّل الدخول مرة أخرى",
  signInAgainNotice: "سجّل الدخول مرة أخرى لعرض محفظتك.",
  rewardUnavailable: "لم تعد هذه المكافأة متاحة للمطالبة بها.",
  openingRecovery: "لم يُفتح ذلك. اضغط على Claim مرة أخرى بعد قليل.",
  networkRefresh:
    "تعذّر تحديث محفظتك. تحقّق من اتصالك وحاول مرة أخرى.",
  networkAction:
    "تعذّر الوصول إلى المجتمع. تحقّق من اتصالك وحاول مرة أخرى.",
  stepFailed: "تعذّر إكمال هذه الخطوة. حدّث الصفحة للتحقّق مرة أخرى.",
  verificationPending: "التحقّق لا يزال معلّقًا. تبقى أرباحك محفوظة.",
  verificationCheckFailed:
    "تعذّر التحقّق من حالة المسح. تبقى أرباحك محفوظة. اضغط على Check palm scan لاستئناف التحقّق نفسه.",
  subjectConflict:
    "مسح راحة اليد هذا مرتبط بحساب مكافآت آخر. يبقى مبلغك محفوظًا؛ تواصل مع الدعم.",
  verificationExpired:
    "انتهت صلاحية التحقّق. تبقى أرباحك محفوظة. اضغط على Claim مرة أخرى.",
  palmLinkIncomplete:
    "رابط التحقّق من راحة اليد هذا غير مكتمل. اضغط على Claim للبدء من جديد.",
  palmClaimNotReady:
    "تعذّر استخدام مسح راحة اليد للمطالبة بعد. حاول التحقّق مرة أخرى.",
  amountHeldSupport: "يبقى مبلغك محفوظًا؛ تواصل مع الدعم.",
};

export function walletStatusCatalog(
  locale: LocaleCode,
): MessageCatalog<WalletStatusKey> {
  return locale === "ar" ? walletAr : walletEn;
}

export function walletStatusMessage(
  locale: LocaleCode,
  key: WalletStatusKey,
  values?: Record<string, string>,
): string {
  return message(walletStatusCatalog(locale), key, values);
}
