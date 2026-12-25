// Shared wording and session flag when the owner has restricted this account.
// Prizes, notifications and sign-out stay open.
import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";

const sentence = {
  en: "Your account is restricted. You can still watch and claim prizes.",
  ar: "حسابك مقيّد. لا يزال بإمكانك المشاهدة والمطالبة بالجوائز.",
} as const;
export const accountRestrictedSentence = (locale: LocaleCode = liveStatusLocale()) => sentence[locale];
export const blockedAccountsHeading = (locale: LocaleCode = liveStatusLocale()) =>
  locale === "ar" ? "الحسابات المحظورة" : "Blocked accounts";
let restricted = false;
export const isAccountRestricted = () => restricted;
export const setAccountRestricted = (value: boolean) => { restricted = value; };
