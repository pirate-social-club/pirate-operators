// The words of the human check (English and Arabic), beside the sheets that say
// them so they stay out of the startup chunk. App names stay as they are.
import { message, type LocaleCode, type MessageCatalog } from "../locale.ts";

const humanCheckEn = {
  title: "Prove you’re human",
  scanPalm: "Scan your palm",
  uniqueHuman: "You must prove you’re a unique human.",
  scanWithApp: "Scan with the Very.org app",
  codeAlt: "Scan with Very.org to verify this claim",
  loadingCode: "Loading QR code",
  waiting: "Waiting for {app}",
  unchecked: "Couldn’t check",
  notOpened: "The app didn’t open",
  haveApp: "Do you have the Very.org app?",
  timedOut: "Scan timed out",
  codeExpired: "Code expired",
  codeUnavailable: "Couldn’t load the code",
  palmUsed: "Palm already used",
  idUsed: "ID already used",
  linked: "It’s linked to another account.",
  openVery: "Open Very.org app",
  openAgain: "Open again",
  getOnApple: "Get it on the App Store",
  getOnGoogle: "Get it on Google Play",
  getApp: "Get the app",
  getVeryApp: "Get the Very.org app",
  forPhones: "For iPhone and Android.",
  scanWithCamera: "Scan with your phone’s camera",
  hasApp: "I have the app",
  tryAgain: "Try again",
  scanAgain: "Scan again",
  newCode: "New code",
  cancel: "Cancel",
  close: "Close",
} as const;

export type HumanCheckKey = keyof typeof humanCheckEn;

const humanCheckAr: MessageCatalog<HumanCheckKey> = {
  title: "أثبت أنك إنسان",
  scanPalm: "امسح راحة يدك",
  uniqueHuman: "عليك إثبات أنك إنسان فريد.",
  scanWithApp: "امسح بتطبيق Very.org",
  codeAlt: "رمز QR للتحقّق بتطبيق Very.org",
  loadingCode: "جارٍ تحميل الرمز",
  waiting: "في انتظار {app}",
  unchecked: "تعذّر التحقّق",
  notOpened: "لم يُفتح التطبيق",
  haveApp: "هل لديك تطبيق Very.org؟",
  timedOut: "انتهى وقت المسح",
  codeExpired: "انتهت صلاحية الرمز",
  codeUnavailable: "تعذّر تحميل الرمز",
  palmUsed: "راحة اليد مستخدمة من قبل",
  idUsed: "الهوية مستخدمة من قبل",
  linked: "مرتبطة بحساب آخر.",
  openVery: "افتح تطبيق Very.org",
  openAgain: "افتح مرة أخرى",
  getOnApple: "احصل عليه من App Store",
  getOnGoogle: "احصل عليه من Google Play",
  getApp: "نزّل التطبيق",
  getVeryApp: "نزّل تطبيق Very.org",
  forPhones: "لأجهزة iPhone وAndroid.",
  scanWithCamera: "امسح بكاميرا هاتفك",
  hasApp: "لديّ التطبيق",
  tryAgain: "حاول مرة أخرى",
  scanAgain: "امسح مرة أخرى",
  newCode: "رمز جديد",
  cancel: "إلغاء",
  close: "إغلاق",
};

export function humanCheckMessage(
  locale: LocaleCode,
  key: HumanCheckKey,
  values?: Record<string, string>,
): string {
  return message(locale === "ar" ? humanCheckAr : humanCheckEn, key, values);
}
