// Playback error copy (English and unreviewed Arabic).
import {
  message,
  type LocaleCode,
  type MessageCatalog,
} from "../../locale.ts";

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
