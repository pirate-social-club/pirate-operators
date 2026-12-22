// "Prove you're human" copy (English and Arabic), beside the sheet so it stays
// out of the startup chunk.
import { message, type LocaleCode, type MessageCatalog } from "../locale.ts";

const verifyEn = {
  title: "Prove you're human",
  start: "You need this to withdraw, vote or comment.",
  scanPalm: "Scan your palm",
  scanId: "Scan your passport or ID",
  usePalmApp: "Use the Very app.",
  haveId: "Have your passport or ID ready.",
  scanWithPhoneHaveId: "Scan with your phone. Have your passport or ID ready.",
  waiting: "Waiting for {app}. Come back here when you're done.",
  unchecked: "Couldn't check.",
  expired: "That expired.",
  palmLinked: "This palm is already linked to another account.",
  idLinked: "This ID is already linked to another account.",
  openVery: "Open Very",
  openZkPassport: "Open ZKPassport",
  continue: "Continue",
  back: "Back",
  cancel: "Cancel",
  tryAgain: "Try again",
  close: "Close",
  palmCode: "QR code for the Very app",
  idCode: "QR code to scan your passport or ID",
} as const;

export type VerifyKey = keyof typeof verifyEn;

// App and product names stay as they are written.
const verifyAr: MessageCatalog<VerifyKey> = {
  title: "أثبت أنك إنسان",
  start: "تحتاج إلى هذا للسحب أو التصويت أو التعليق.",
  scanPalm: "امسح راحة يدك",
  scanId: "امسح جواز سفرك أو هويتك",
  usePalmApp: "استخدم تطبيق Very.",
  haveId: "جهّز جواز سفرك أو هويتك.",
  scanWithPhoneHaveId: "امسح الرمز بهاتفك. جهّز جواز سفرك أو هويتك.",
  waiting: "في انتظار {app}. عُد إلى هنا عند الانتهاء.",
  unchecked: "تعذّر التحقّق.",
  expired: "انتهت الصلاحية.",
  palmLinked: "راحة اليد هذه مرتبطة بحساب آخر.",
  idLinked: "هذه الهوية مرتبطة بحساب آخر.",
  openVery: "افتح Very",
  openZkPassport: "افتح ZKPassport",
  continue: "متابعة",
  back: "رجوع",
  cancel: "إلغاء",
  tryAgain: "حاول مرة أخرى",
  close: "إغلاق",
  palmCode: "رمز QR لتطبيق Very",
  idCode: "رمز QR لمسح جواز سفرك أو هويتك",
};

export function verifyMessage(locale: LocaleCode, key: VerifyKey, values?: Record<string, string>): string {
  return message(locale === "ar" ? verifyAr : verifyEn, key, values);
}
