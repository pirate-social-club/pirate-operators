// Reward wallet ErrorState and fixed failure notices (English and Arabic).
// Kept beside the reward wallet so it stays in the lazy rewards chunk.
import {
  message,
  type LocaleCode,
  type MessageCatalog,
} from "../locale.ts";

const walletEn = {
  tryAgain: "Try again",
  unavailableTitle: "Wallet unavailable",
  unavailableDescription: "Your wallets could not be loaded.",
  signInAgain: "Sign in again",
  signInAgainNotice: "Sign in again to view your wallet.",
  rewardUnavailable: "This reward can no longer be claimed.",
  openingRecovery: "Didn’t open. Press Claim again.",
  networkRefresh:
    "Your wallet could not be refreshed. Check your connection and try again.",
  networkAction:
    "Could not reach the community. Check your connection and try again.",
  stepFailed: "This step could not complete. Refresh to check again.",
  verificationPending:
    "Still checking. Your winnings are held.",
  verificationCheckFailed:
    "Couldn’t check your scan. Your winnings are held. Press Check palm scan.",
  subjectConflict:
    "This palm is linked to another account. Your winnings are held. Contact support.",
  verificationExpired:
    "Code expired. Your winnings are held. Press Claim again.",
  palmLinkIncomplete:
    "This palm verification link is incomplete. Press Claim to start again.",
  palmClaimNotReady:
    "Couldn’t claim with this scan. Scan again.",
  amountHeldSupport: "Your winnings are held. Contact support.",
  codeExpired: "Code expired. Your winnings are held.",
  codeTimedOut: "Couldn’t load the code. Try again.",
} as const;

export type WalletStatusKey = keyof typeof walletEn;

// Keep untranslated action names verbatim where the surrounding live screen
// is still English.
const walletAr: MessageCatalog<WalletStatusKey> = {
  tryAgain: "حاول مرة أخرى",
  unavailableTitle: "المحفظة غير متاحة",
  unavailableDescription: "تعذّر تحميل محافظك.",
  signInAgain: "سجّل الدخول مرة أخرى",
  signInAgainNotice: "سجّل الدخول مرة أخرى لعرض محفظتك.",
  rewardUnavailable: "لم يعد بالإمكان المطالبة بهذه المكافأة.",
  openingRecovery: "لم يُفتح. اضغط على Claim مرة أخرى.",
  networkRefresh:
    "تعذّر تحديث محفظتك. تحقّق من اتصالك وحاول مرة أخرى.",
  networkAction:
    "تعذّر الوصول إلى المجتمع. تحقّق من اتصالك وحاول مرة أخرى.",
  stepFailed: "تعذّر إكمال هذه الخطوة. حدّث المحفظة للتحقّق مرة أخرى.",
  verificationPending: "ما زال التحقّق جارياً. مكافأتك محفوظة.",
  verificationCheckFailed:
    "تعذّر التحقّق من المسح. مكافأتك محفوظة. اضغط على Check palm scan.",
  subjectConflict:
    "راحة اليد هذه مرتبطة بحساب آخر. مكافأتك محفوظة. تواصل مع الدعم.",
  verificationExpired:
    "انتهت صلاحية الرمز. مكافأتك محفوظة. اضغط على Claim مرة أخرى.",
  palmLinkIncomplete:
    "رابط التحقّق براحة اليد غير مكتمل. اضغط على Claim للبدء من جديد.",
  palmClaimNotReady:
    "تعذّرت المطالبة بهذا المسح. امسح مجدداً.",
  amountHeldSupport: "مكافأتك محفوظة. تواصل مع الدعم.",
  codeExpired: "انتهت صلاحية الرمز. مكافأتك محفوظة.",
  codeTimedOut: "تعذّر تحميل الرمز. حاول مجددًا.",
};

export function walletStatusCatalog(
  locale: LocaleCode,
): MessageCatalog<WalletStatusKey> {
  return locale === "ar" ? walletAr : walletEn;
}

export function walletStatusMessage(
  locale: LocaleCode,
  key: WalletStatusKey,
  values?: Record<string, string>,
): string {
  return message(walletStatusCatalog(locale), key, values);
}
