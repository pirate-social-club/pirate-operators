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
  rewardUnavailable: "This reward is no longer available to claim.",
  openingRecovery: "That did not open. Press Claim again in a moment.",
  networkRefresh:
    "Your wallet could not be refreshed. Check your connection and try again.",
  networkAction:
    "Could not reach the community. Check your connection and try again.",
  stepFailed: "This step could not complete. Refresh to check again.",
  verificationPending:
    "Verification is still pending. Your winnings stay held.",
  verificationCheckFailed:
    "Verification could not be checked. Your winnings stay held. Press Check palm scan to resume this same verification.",
  subjectConflict:
    "This palm scan is linked to another reward account. Your amount stays held; contact support.",
  verificationExpired:
    "Verification expired. Your winnings stay held. Press Claim again.",
  palmLinkIncomplete:
    "This palm verification link is incomplete. Press Claim to start again.",
  palmClaimNotReady:
    "Your palm scan could not be used to claim yet. Try verifying again.",
  amountHeldSupport: "Your amount stays held.",
  codeExpired: "This code expired. Your winnings stay held.",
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
  rewardUnavailable: "لم تعد هذه المكافأة متاحة للمطالبة بها.",
  openingRecovery: "تعذّر الفتح. اضغط على Claim مرة أخرى بعد لحظات.",
  networkRefresh:
    "تعذّر تحديث محفظتك. تحقّق من اتصالك وحاول مرة أخرى.",
  networkAction:
    "تعذّر الوصول إلى المجتمع. تحقّق من اتصالك وحاول مرة أخرى.",
  stepFailed: "تعذّر إكمال هذه الخطوة. حدّث المحفظة للتحقّق مرة أخرى.",
  verificationPending: "لا يزال التحقّق قيد الانتظار. تبقى مكافأتك محفوظة.",
  verificationCheckFailed:
    "تعذّر التحقّق من حالة المسح. تبقى مكافأتك محفوظة. اضغط على Check palm scan لاستئناف عملية التحقّق نفسها.",
  subjectConflict:
    "مسح راحة اليد هذا مرتبط بحساب مكافآت آخر. يبقى مبلغك محفوظًا؛ تواصل مع الدعم.",
  verificationExpired:
    "انتهت صلاحية التحقّق. تبقى مكافأتك محفوظة. اضغط على Claim مرة أخرى.",
  palmLinkIncomplete:
    "رابط التحقّق براحة اليد غير مكتمل. اضغط على Claim للبدء من جديد.",
  palmClaimNotReady:
    "لا يمكن استخدام مسح راحة يدك للمطالبة بالمكافأة بعد. حاول التحقّق مرة أخرى.",
  amountHeldSupport: "يبقى مبلغك محفوظًا.",
  codeExpired: "انتهت صلاحية هذا الرمز. تبقى مكافأتك محفوظة.",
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
