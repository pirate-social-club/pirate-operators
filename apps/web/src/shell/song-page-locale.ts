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
  commentNumber: "Comment {n}",
  replyNumber: "Comment {n} in reply to comment {parent}",
  replyOutside: "Comment {n} in reply to a comment outside this view",
  tooManyComments: "Too many comments in the last hour. Try again after {time}.",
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
  commentNumber: "التعليق {n}",
  replyNumber: "التعليق {n} ردًا على التعليق {parent}",
  replyOutside: "التعليق {n} ردًا على تعليق خارج هذا العرض",
  tooManyComments: "التعليقات كثيرة خلال آخر 60 دقيقة. أعد المحاولة بعد الساعة {time}.",
  linkCopied: "تم نسخ الرابط",
  copyFailed: "تعذّر نسخ الرابط.\u200f",
  oneWallet: "استخدم محفظة واحدة؛ لا يمكن لمحفظة ثانية المطالبة بحصة أخرى.",
};

export const songPageCatalog = (locale: LocaleCode): MessageCatalog<Key> =>
  locale === "ar" ? ar : en;
export const songPageText = (key: Key): string => songPageCatalog(liveStatusLocale())[key];
/** The heading of a comment. `parent` is the number of the comment it answers, if that one is on the page. */
export const commentHeading = (n: number, reply: boolean, parent?: number, locale = liveStatusLocale()) =>
  songPageCatalog(locale)[!reply ? "commentNumber" : parent ? "replyNumber" : "replyOutside"]
    .replace("{n}", String(n)).replace("{parent}", String(parent));
/** Names the first full minute after the wait, which stays true while it is on the page. */
export const tooManyComments = (untilMs: number, locale = liveStatusLocale()) =>
  songPageCatalog(locale).tooManyComments.replace("{time}",
    new Intl.DateTimeFormat(locale === "ar" ? "ar" : "en-GB", { hour: "2-digit", minute: "2-digit" })
      .format(Math.ceil(untilMs / 60_000) * 60_000));
