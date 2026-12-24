// What only the shared sheet says (English and Arabic), beside it so it stays out
// of the startup chunk. The rest is in human-check-locale.ts.
import { message, type LocaleCode, type MessageCatalog } from "../locale.ts";

const verifyEn = {
  start: "You need this to withdraw, vote or comment.",
  scanPalm: "Scan your palm",
  scanId: "Scan your passport or ID",
  haveId: "Have your passport or ID ready.",
  scanWithPhoneHaveId: "Scan with your phone. Have your passport or ID ready.",
  openZkPassport: "Open ZKPassport",
  continue: "Continue",
  back: "Back",
  palmCode: "QR code for the Very.org app",
  idCode: "QR code to scan your passport or ID",
} as const;

export type VerifyKey = keyof typeof verifyEn;

// App and product names stay as they are written.
const verifyAr: MessageCatalog<VerifyKey> = {
  start: "تحتاج إلى هذا للسحب أو التصويت أو التعليق.",
  scanPalm: "امسح راحة يدك",
  scanId: "امسح جواز سفرك أو هويتك",
  haveId: "جهّز جواز سفرك أو هويتك.",
  scanWithPhoneHaveId: "امسح الرمز بهاتفك. جهّز جواز سفرك أو هويتك.",
  openZkPassport: "افتح ZKPassport",
  continue: "متابعة",
  back: "رجوع",
  palmCode: "رمز QR لتطبيق Very.org",
  idCode: "رمز QR لمسح جواز سفرك أو هويتك",
};

export function verifyMessage(locale: LocaleCode, key: VerifyKey, values?: Record<string, string>): string {
  return message(locale === "ar" ? verifyAr : verifyEn, key, values);
}
