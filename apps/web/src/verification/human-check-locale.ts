// The words of the human check (English and Arabic), beside the sheets that say
// them so they stay out of the startup chunk. App names stay as they are.
import { message, type LocaleCode, type MessageCatalog } from "../locale.ts";

const humanCheckEn = {
  title: "Prove you’re human",
  usePalmApp: "Use the Very app.",
  scanWithPhone: "Scan with the Very app on your phone.",
  codeAlt: "Scan with Very to verify this claim",
  loadingCode: "Loading QR code",
  waiting: "Waiting for {app}",
  unchecked: "Couldn’t check",
  notOpened: "Very didn’t open",
  timedOut: "Scan timed out",
  codeExpired: "Code expired",
  codeUnavailable: "Couldn’t load the code",
  palmUsed: "Palm already used",
  idUsed: "ID already used",
  linked: "It’s linked to another account.",
  openVery: "Open Very",
  tryAgain: "Try again",
  scanAgain: "Scan again",
  newCode: "New code",
  cancel: "Cancel",
  close: "Close",
} as const;

export type HumanCheckKey = keyof typeof humanCheckEn;

const humanCheckAr: MessageCatalog<HumanCheckKey> = {
  title: "أثبت أنك إنسان",
  usePalmApp: "استخدم تطبيق Very.",
  scanWithPhone: "امسح الرمز بتطبيق Very على هاتفك.",
  codeAlt: "رمز QR للتحقّق بتطبيق Very",
  loadingCode: "جارٍ تحميل الرمز",
  waiting: "في انتظار {app}",
  unchecked: "تعذّر التحقّق",
  notOpened: "لم يُفتح Very",
  timedOut: "انتهى وقت المسح",
  codeExpired: "انتهت صلاحية الرمز",
  codeUnavailable: "تعذّر تحميل الرمز",
  palmUsed: "راحة اليد مستخدمة من قبل",
  idUsed: "الهوية مستخدمة من قبل",
  linked: "مرتبطة بحساب آخر.",
  openVery: "افتح Very",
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
