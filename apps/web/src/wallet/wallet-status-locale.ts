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
  unavailableDescription: "Couldn’t read your wallet right now.",
  signInAgain: "Sign in again",
  signInAgainNotice: "Sign in again to view your wallet.",
  rewardUnavailable: "This reward can no longer be claimed.",
  openingRecovery: "Didn’t open. Press Claim again.",
  refreshFailed: "Couldn’t refresh",
  refreshFailedLine: "These are the numbers from before.",
  networkAction:
    "Could not reach the community. Check your connection and try again.",
  stepFailed: "This step could not complete. Refresh to check again.",
  verificationPending:
    "Still checking. Your winnings are held.",
  verificationCheckFailed:
    "Couldn’t check your scan. Your winnings are held. Press Check palm scan.",
  subjectConflict:
    "This palm is already linked to another account.",
  palmLinkIncomplete:
    "This palm verification link is incomplete. Press Claim to start again.",
  palmClaimNotReady:
    "Couldn’t claim with this scan. Scan again.",
  amountHeldSupport: "Your winnings are held.",
  codeExpired: "Code expired. Your winnings are held.",
  codeTimedOut: "Couldn’t load the code. Try again.",
  claimBy: "Claim by {time}",
  awaitingPayment: "Waiting to be paid. The community pays each prize by hand.",
  receiveToken: "Send {token} to this address.",
  sendChoose: "Choose who to pay and how much in your wallet.",
  sendContinue: "Continue in wallet",
  sendOpening: "Opening your wallet",
  sendAsked: "Waiting for your wallet",
  sendAskedLine: "Your wallet may still send after you close this.",
  sendSent: "Sent",
  sendFailed: "Send failed",
  sendFailedLine: "Your test USDm didn’t move.",
  sendUnknown: "Couldn’t confirm the send",
  sendUnknownLine: "Check your wallet before you send again.",
  sendChangedLine: "The account in your wallet changed. Check both accounts for this send.",
  sendTransaction: "View transaction",
  sendHistory: "Open wallet history",
  sendDone: "Done",
  sendCancel: "Cancel",
  sendClose: "Close",
} as const;

export type WalletStatusKey = keyof typeof walletEn;

// Keep untranslated action names verbatim where the surrounding live screen
// is still English.
const walletAr: MessageCatalog<WalletStatusKey> = {
  tryAgain: "حاول مرة أخرى",
  unavailableTitle: "المحفظة غير متاحة",
  unavailableDescription: "تعذّرت قراءة محفظتك الآن.",
  signInAgain: "سجّل الدخول مرة أخرى",
  signInAgainNotice: "سجّل الدخول مرة أخرى لعرض محفظتك.",
  rewardUnavailable: "لم يعد بالإمكان المطالبة بهذه المكافأة.",
  openingRecovery: "لم يُفتح. اضغط على Claim مرة أخرى.",
  refreshFailed: "تعذّر التحديث",
  refreshFailedLine: "هذه هي الأرقام السابقة.",
  networkAction:
    "تعذّر الوصول إلى المجتمع. تحقّق من اتصالك وحاول مرة أخرى.",
  stepFailed: "تعذّر إكمال هذه الخطوة. حدّث المحفظة للتحقّق مرة أخرى.",
  verificationPending: "ما زال التحقّق جارياً. مكافأتك محفوظة.",
  verificationCheckFailed:
    "تعذّر التحقّق من المسح. مكافأتك محفوظة. اضغط على Check palm scan.",
  subjectConflict:
    "راحة اليد هذه مرتبطة بحساب آخر.",
  palmLinkIncomplete:
    "رابط التحقّق براحة اليد غير مكتمل. اضغط على Claim للبدء من جديد.",
  palmClaimNotReady:
    "تعذّرت المطالبة بهذا المسح. امسح مجدداً.",
  amountHeldSupport: "مكافأتك محفوظة.",
  codeExpired: "انتهت صلاحية الرمز. مكافأتك محفوظة.",
  codeTimedOut: "تعذّر تحميل الرمز. حاول مجددًا.",
  claimBy: "طالِب بها قبل {time}",
  awaitingPayment: "في انتظار الدفع. يدفع المجتمع كل جائزة يدوياً.",
  receiveToken: "أرسل {token} إلى هذا العنوان.",
  sendChoose: "اختر المستلم والمبلغ في محفظتك.",
  sendContinue: "المتابعة في المحفظة",
  sendOpening: "جارٍ فتح محفظتك",
  sendAsked: "في انتظار محفظتك",
  sendAskedLine: "قد ترسل محفظتك المبلغ حتى بعد إغلاق هذه النافذة.",
  sendSent: "تم الإرسال",
  sendFailed: "فشل الإرسال",
  sendFailedLine: "لم ينتقل رصيدك من test USDm.",
  sendUnknown: "تعذّر تأكيد الإرسال",
  sendUnknownLine: "تحقّق من محفظتك قبل الإرسال مرة أخرى.",
  sendChangedLine: "تغيّر الحساب في محفظتك. تحقّق من الحسابين بحثاً عن هذا الإرسال.",
  sendTransaction: "عرض المعاملة",
  sendHistory: "فتح سجل المحفظة",
  sendDone: "تم",
  sendCancel: "إلغاء",
  sendClose: "إغلاق",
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
