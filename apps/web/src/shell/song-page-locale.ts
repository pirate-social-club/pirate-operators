// A song's menu, what copying a link says, and what an author reads on the page of their own song (English and Arabic).
import { liveStatusLocale } from "../live-status-locale.ts";
import type { LocaleCode, MessageCatalog } from "../locale.ts";

const en = {
  noKaraoke: "Karaoke isn’t available for this song. Its words couldn’t be matched to the singing.",
  makeVideo: "Make a video",
  share: "Share",
  copyCid: "Copy IPFS CID",
  cidCopied: "CID copied",
  cidFailed: "Couldn’t copy the CID.",
  report: "Report",
  replyingTo: "Replying to",
  comment: "comment",
  tooManyComments: "Too many comments right now. Wait a while, then send again.",
  linkCopied: "Link copied",
  copyFailed: "Couldn’t copy the link.",
  oneWallet: "Use one wallet; a second wallet can’t claim another share.",
} as const;
type Key = keyof typeof en;

const ar: MessageCatalog<Key> = {
  noKaraoke: "الكاريوكي غير متاح لهذه الأغنية. تعذّرت مطابقة كلماتها مع الغناء.",
  makeVideo: "إنشاء فيديو",
  share: "مشاركة",
  copyCid: "نسخ معرّف المحتوى على IPFS",
  cidCopied: "تم نسخ معرّف المحتوى",
  cidFailed: "تعذّر نسخ معرّف المحتوى.\u200f",
  report: "إبلاغ",
  replyingTo: "ردًا على",
  comment: "التعليق",
  tooManyComments: "التعليقات كثيرة الآن. انتظر بعض الوقت ثم أعد الإرسال.",
  linkCopied: "تم نسخ الرابط",
  copyFailed: "تعذّر نسخ الرابط.\u200f",
  oneWallet: "استخدم محفظة واحدة؛ لا يمكن لمحفظة ثانية المطالبة بحصة أخرى.",
};

export const songPageCatalog = (locale: LocaleCode): MessageCatalog<Key> =>
  locale === "ar" ? ar : en;
export const songPageText = (key: Key): string => songPageCatalog(liveStatusLocale())[key];
