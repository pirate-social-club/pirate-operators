// What an author reads when a video did not go up, or cannot (English and
// Arabic). Kept beside the video flow so it stays in the lazy composer chunk.
import { liveStatusLocale } from "../live-status-locale.ts";
import type { MessageCatalog } from "../locale.ts";

const en = {
  tryAgain: "That didn’t work. Try again.",
  chooseAnother: "That video didn’t work. Choose another.",
  nothingUploaded: "That didn’t work. Nothing was uploaded.",
  uploaded: "Your video has uploaded.",
  uploadedTitle: "Video uploaded",
  uploading: "Uploading video…",
  otherPart: "Choose a different part of the song.",
  songChangedChoose: "The song changed. Choose it again before recording.",
  songChangedStartOver: "The song changed. Start over.",
  songChangedRecord: "The song changed. Record a new video.",
  notInTime: "The video couldn’t play in time with the song. Record again.",
  notUploaded: "Your video couldn’t upload. Try again.",
  reconnect: "Reconnect your community account before continuing.",
  withdrawing: "This video is being withdrawn. Playback is unavailable.",
  stoppedTitle: "Upload stopped",
  stopped: "Your video is saved here.",
  unconfirmed: "Couldn’t confirm it. Your video is saved here. Try again to resume the same upload.",
  notPosted: "Your video wasn’t posted. It’s saved here. Try again.",
  gone: "This isn’t here. Start over.",
  lastUnfinished: "Your last video isn’t finished. Open New video in another tab to finish it first.",
  lastUnreadable: "Your last video can’t be opened. Open New video in another tab to start over.",
} as const;
type Key = keyof typeof en;

// Names of pages that are still English stay as they are written there.
const ar: MessageCatalog<Key> = {
  tryAgain: "لم ينجح ذلك. حاول مرة أخرى.",
  chooseAnother: "لم ينجح هذا الفيديو. اختر فيديو آخر.",
  nothingUploaded: "لم ينجح ذلك. لم يُرفع أي شيء.",
  uploaded: "تم رفع الفيديو.",
  uploadedTitle: "تم رفع الفيديو",
  uploading: "جارٍ رفع الفيديو…",
  otherPart: "اختر جزءًا آخر من الأغنية.",
  songChangedChoose: "تغيّرت الأغنية. اخترها مرة أخرى قبل التسجيل.",
  songChangedStartOver: "تغيّرت الأغنية. ابدأ من جديد.",
  songChangedRecord: "تغيّرت الأغنية. سجّل فيديو جديدًا.",
  notInTime: "تعذّر تشغيل الفيديو متزامنًا مع الأغنية. سجّل مرة أخرى.",
  notUploaded: "تعذّر رفع الفيديو. حاول مرة أخرى.",
  reconnect: "أعد ربط حسابك في المجتمع قبل المتابعة.",
  withdrawing: "يجري سحب هذا الفيديو. لا يمكن تشغيله.",
  stoppedTitle: "توقّف الرفع",
  stopped: "الفيديو محفوظ هنا.",
  unconfirmed: "تعذّر التأكيد. الفيديو محفوظ هنا. حاول مرة أخرى لمتابعة الرفع نفسه.",
  notPosted: "لم يُنشر الفيديو. إنه محفوظ هنا. حاول مرة أخرى.",
  gone: "هذا غير موجود. ابدأ من جديد.",
  lastUnfinished: "الفيديو السابق غير مكتمل. افتح New video في علامة تبويب أخرى لإكماله أولًا.",
  lastUnreadable: "تعذّر فتح الفيديو السابق. افتح New video في علامة تبويب أخرى للبدء من جديد.",
};

export const videoPostText = (key: Key): string => (liveStatusLocale() === "ar" ? ar : en)[key];
