// What a member reads when claiming, choosing and renewing a name (English and Arabic).
import { liveStatusLocale } from "../../live-status-locale.ts";
import { message, type LocaleCode, type MessageCatalog } from "../../locale.ts";

const en = {
  choose: "Choose your handle",
  handle: "Handle",
  handles: "Handles",
  where: "Where to claim it",
  claim: "Claim handle",
  next: "Continue",
  hint: "8 or more characters are free.",
  taken: "That handle is taken. Try another.",
  reserved: "That handle is reserved. Try another.",
  invalid: "Use letters, numbers, hyphens and emoji.",
  emoji: "Can’t use this emoji.",
  used: "You already have a free handle on {tld}.",
  hyphens: "No hyphen first, last, or third and fourth.",
  short: "Use 8 or more characters.",
  paused: "Claiming on {tld} is paused.",
  retired: "{tld} is no longer available.",
  checking: "Checking…",
  unchecked: "Couldn’t check that handle.",
  claiming: "Claiming handle…",
  stillClaiming: "Still claiming handle…",
  ready: "Your handle is ready.",
  claimFailed: "Couldn’t claim handle",
  loading: "Loading handles",
  loadFailed: "Couldn’t load handles",
  showFailed: "Couldn’t change your handle. Try again.",
  claimPublic: "When you claim this handle, you ask to show it on your public profile and posts. You can clear it later in Handles.",
  choosePublic: "The handle you choose appears on your public profile and posts. You keep all your handles when you clear your choice.",
  clearPublic: "Clear public handle",
  refreshHandles: "Refresh handles",
  checkingClear: "Checking your public handle…",
  cleared: "Public handle cleared. You still own your handles.",
  clearChanged: "Your public handle changed. Check the current choice before clearing it.",
  clearUnavailable: "Couldn’t read your public handle. Checking again…",
  clearUnconfirmed: "Couldn’t confirm the change. Check your public handle again.",
  none: "No handles yet",
  markPaused: "Paused",
  markTaken: "Taken",
  markReserved: "Reserved",
  markUsed: "You have one",
  free: "Free",
  freeLine: "Free.",
  perYear: "{price} per year.",
  thenPerYear: "{first}, then {after} per year.",
  thenFree: "{first}, then free.",
  add: "Add handle",
  sell: "Sell on OpenSea",
  renew: "Renew",
  howLong: "How long",
  notEnough: "Not enough",
  expires: "Expires",
  paidIn: "Paid in",
  renewing: "Renewing…",
  renewFailed: "Couldn’t renew",
  expiresOn: "Expires {date}",
  expiresToday: "Expires today",
  expiresTomorrow: "Expires tomorrow",
  expired: "Expired. Renew by {date}",
  tryAgain: "Try again",
  done: "Done",
  back: "Back",
} as const;
export type NameTextKey = keyof typeof en;

const ar: MessageCatalog<NameTextKey> = {
  choose: "اختر اسم المستخدم",
  handle: "اسم المستخدم",
  handles: "أسماء المستخدم",
  where: "أين تحصل عليه",
  claim: "احصل على الاسم",
  next: "متابعة",
  hint: "الأسماء من 8 أحرف أو أكثر مجانية.",
  taken: "هذا الاسم مأخوذ. جرّب اسمًا آخر.",
  reserved: "هذا الاسم محجوز. جرّب اسمًا آخر.",
  invalid: "استخدم أحرفًا إنجليزية وأرقامًا وشرطات ورموزًا تعبيرية.",
  emoji: "لا يمكن استخدام هذا الرمز التعبيري.",
  used: "لديك بالفعل اسم مجاني على {tld}",
  hyphens: "لا تضع شرطة في البداية أو النهاية، أو في الموضعين الثالث والرابع معًا.",
  short: "استخدم 8 أحرف أو أكثر.",
  paused: "الحصول على أسماء على {tld} متوقف مؤقتًا.",
  retired: "لم يعد {tld} متاحًا.",
  checking: "جارٍ التحقّق…",
  unchecked: "تعذّر التحقّق من هذا الاسم.",
  claiming: "جارٍ الحصول على الاسم…",
  stillClaiming: "ما زال الحصول على الاسم جاريًا…",
  ready: "اسمك جاهز.",
  claimFailed: "تعذّر الحصول على الاسم",
  loading: "جارٍ تحميل الأسماء",
  loadFailed: "تعذّر تحميل الأسماء",
  showFailed: "تعذّر تغيير اسمك. حاول مرة أخرى.",
  claimPublic: "عند طلب هذا الاسم، تطلب عرضه في ملفك الشخصي العام ومنشوراتك. يمكنك إلغاء اختياره لاحقًا من أسماء المستخدم.",
  choosePublic: "يظهر الاسم الذي تختاره في ملفك الشخصي العام ومنشوراتك. تظل جميع الأسماء ملكك عند إلغاء الاختيار.",
  clearPublic: "إلغاء اختيار الاسم العام",
  refreshHandles: "تحديث أسماء المستخدم",
  checkingClear: "جارٍ التحقّق من اسمك العام…",
  cleared: "أُلغي اختيار الاسم العام. لا تزال جميع الأسماء ملكك.",
  clearChanged: "تغيّر اسمك العام. راجع الاختيار الحالي قبل إلغائه.",
  clearUnavailable: "تعذّر عرض اسمك العام. جارٍ التحقّق مجددًا…",
  clearUnconfirmed: "تعذّر تأكيد التغيير. تحقّق من اسمك العام مرة أخرى.",
  none: "لا توجد أسماء بعد",
  markPaused: "متوقف",
  markTaken: "مأخوذ",
  markReserved: "محجوز",
  markUsed: "لديك واحد",
  free: "مجاني",
  freeLine: "مجاني.",
  perYear: "{price} سنويًا.",
  thenPerYear: "{first}، ثم {after} سنويًا.",
  thenFree: "{first}، ثم مجاني.",
  add: "إضافة اسم",
  sell: "البيع على OpenSea",
  renew: "تجديد",
  howLong: "المدة",
  notEnough: "الرصيد غير كافٍ",
  expires: "ينتهي في",
  paidIn: "الدفع بعملة",
  renewing: "جارٍ التجديد…",
  renewFailed: "تعذّر التجديد",
  expiresOn: "ينتهي في {date}",
  expiresToday: "ينتهي اليوم",
  expiresTomorrow: "ينتهي غدًا",
  expired: "انتهت صلاحيته. يمكنك تجديده حتى {date}",
  tryAgain: "حاول مرة أخرى",
  done: "تم",
  back: "رجوع",
};

export const namesCatalog = (locale: LocaleCode): MessageCatalog<NameTextKey> => (locale === "ar" ? ar : en);

/** Keeps a name, a price or a date in its own order inside a sentence that runs the other way. */
const apart = (value: string): string => `\u2068${value}\u2069`;

export function nameText(key: NameTextKey, values: Record<string, string> = {}, locale: LocaleCode = liveStatusLocale()): string {
  const kept = locale === "ar" ? Object.fromEntries(Object.entries(values).map(([name, value]) => [name, apart(value)])) : values;
  return message(namesCatalog(locale), key, kept);
}

export function yearsText(years: number, locale: LocaleCode = liveStatusLocale()): string {
  if (locale === "en") return years === 1 ? "1 year" : `${years} years`;
  if (years === 1) return "سنة واحدة";
  if (years === 2) return "سنتان";
  return years % 100 >= 3 && years % 100 <= 10 ? `${years} سنوات` : `${years} سنة`;
}

/** From two days on; today and tomorrow have their own words. */
export function expiresInText(days: number, locale: LocaleCode = liveStatusLocale()): string {
  if (locale === "en") return `Expires in ${days} days`;
  if (days === 2) return "ينتهي خلال يومين";
  return days % 100 >= 3 && days % 100 <= 10 ? `ينتهي خلال ${days} أيام` : `ينتهي خلال ${days} يومًا`;
}

/** The day a name ends, such as "28 Dec 2027". */
export const nameDay = (time: number, year = true, locale: LocaleCode = liveStatusLocale()): string =>
  new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-GB",
    { day: "numeric", month: "short", ...(year ? { year: "numeric" as const } : {}), timeZone: "UTC" }).format(time);
