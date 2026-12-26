// Plain words on the Karaoke result page when a take does not count (English and Arabic).
import type { LocaleCode, MessageCatalog } from "../locale.ts";

const en = {
  notCountedHeading: "Take didn’t count",
  notCountedNote:
    "This take ended before the song finished, so it doesn’t count. Sing again.",
  takeNotSaved: "This take wasn’t saved.",
  unsupportedBrowser: "This browser can’t record. Try another browser.",
} as const;
export type KaraokeResultsNoticeKey = keyof typeof en;

const ar: MessageCatalog<KaraokeResultsNoticeKey> = {
  notCountedHeading: "لم تُحتسب هذه المحاولة",
  notCountedNote:
    "انتهت هذه المحاولة قبل نهاية الأغنية، لذلك لا تُحتسب. غنِّ مرة أخرى.",
  takeNotSaved: "لم تُحفظ هذه المحاولة.",
  unsupportedBrowser: "لا يمكن لهذا المتصفح التسجيل. جرّب متصفحًا آخر.",
};

export const karaokeResultsCatalog = (
  locale: LocaleCode,
): MessageCatalog<KaraokeResultsNoticeKey> => (locale === "ar" ? ar : en);
