// A song's menu, and what an author reads on the page of their own song (English and Arabic).
import { liveStatusLocale } from "../live-status-locale.ts";
import type { LocaleCode, MessageCatalog } from "../locale.ts";

const en = {
  noKaraoke: "Karaoke isn’t available for this song. Its words couldn’t be matched to the singing.",
  share: "Share",
  report: "Report",
} as const;
type Key = keyof typeof en;

const ar: MessageCatalog<Key> = {
  noKaraoke: "الكاريوكي غير متاح لهذه الأغنية. تعذّرت مطابقة كلماتها مع الغناء.",
  share: "مشاركة",
  report: "إبلاغ",
};

export const songPageCatalog = (locale: LocaleCode): MessageCatalog<Key> =>
  locale === "ar" ? ar : en;
export const songPageText = (key: Key): string => songPageCatalog(liveStatusLocale())[key];
