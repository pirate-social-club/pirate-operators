// One dance on a computer: the words beside the video (English and Arabic).
import { liveStatusLocale } from "../live-status-locale.ts";
import type { MessageCatalog } from "../locale.ts";

const en = {
  title: "Dance",
  song: "Song",
  danceBy: "Dance by",
  youGet: "You get",
  reward: "Reward",
  doThisDance: "Do this dance",
  scan: "Scan with your phone",
  code: "QR code to do this dance on your phone",
  back: "Back",
  backToDances: "Back to dances",
  checking: "Checking your recording…",
  yourVideo: "Your video",
  unavailable: "Not available here.",
} as const;
type Key = keyof typeof en;

const ar: MessageCatalog<Key> = {
  title: "رقصة",
  song: "الأغنية",
  danceBy: "أداء",
  youGet: "تحصل على",
  reward: "مكافأة",
  doThisDance: "أدِّ هذه الرقصة",
  scan: "امسح الرمز بهاتفك",
  code: "رمز QR لأداء هذه الرقصة على هاتفك",
  back: "رجوع",
  backToDances: "رجوع إلى الرقصات",
  checking: "جارٍ التحقق من تسجيلك…",
  yourVideo: "الفيديو الخاص بك",
  unavailable: "غير متاح هنا.",
};

export const danceWatchText = (key: Key): string =>
  (liveStatusLocale() === "ar" ? ar : en)[key];
