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
  refreshFailed: "Couldn’t refresh",
  refreshFailedLine: "These are the numbers from before.",
  networkAction:
    "Could not reach the community. Check your connection and try again.",
  scanTooSoon: "Try again in a minute.",
  nextScan: "Next scan in {time}.",
  stepFailed: "This step could not complete. Refresh to check again.",
  palmLinkIncomplete:
    "This palm verification link is incomplete. Press Claim to start again.",
  palmClaimNotReady:
    "Couldn’t claim with this scan. Scan again.",
  otherWallet: "This account’s prizes belong to its first wallet.",
  claim: "Claim",
  cancel: "Cancel",
  close: "Close",
  claimTitle: "Claim {amount}",
  claimPaysTo: "Pays to {name}’s wallet.",
  claimUnconfirmed: "Couldn’t confirm the claim. Try again.",
  winningsUnavailable: "Couldn’t load your winnings.",
  youWon: "You won {amount}",
  prizes: "{count} prizes",
  timeLeft: "{time} left",
  lastHour: "Less than an hour left",
  activity: "Activity",
  prize: "Prize",
  lottery: "Lottery",
  sending: "Sending",
  notPaid: "Not paid yet",
  notPaidLine: "The community pays each prize by hand.",
  notConfirmed: "Not confirmed yet",
  notConfirmedLine: "The payment may already be on its way.",
  cannotClaim: "Can’t claim",
  cannotClaimLine: "Your palm is linked to another account.",
  expired: "Expired",
  entered: "Entered",
  notEntered: "Not entered",
  noPrize: "No prize",
  checking: "Checking",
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
  refreshFailed: "تعذّر التحديث",
  refreshFailedLine: "هذه هي الأرقام السابقة.\u200f",
  networkAction:
    "تعذّر الوصول إلى المجتمع. تحقّق من اتصالك وحاول مرة أخرى.",
  scanTooSoon: "حاول مرة أخرى بعد دقيقة.",
  nextScan: "المسح التالي بعد {time}.",
  stepFailed: "تعذّر إكمال هذه الخطوة. حدّث المحفظة للتحقّق مرة أخرى.",
  palmLinkIncomplete:
    "رابط التحقّق براحة اليد غير مكتمل. اضغط على «المطالبة» للبدء من جديد.",
  palmClaimNotReady:
    "تعذّرت المطالبة بهذا المسح. امسح مجدداً.",
  otherWallet: "جوائز هذا الحساب تخص محفظته الأولى.",
  claim: "المطالبة",
  cancel: "إلغاء",
  close: "إغلاق",
  claimTitle: "المطالبة بمبلغ \u2068{amount}\u2069",
  claimPaysTo: "يُدفع إلى محفظة {name}.",
  claimUnconfirmed: "تعذّر تأكيد المطالبة. حاول مرة أخرى.",
  winningsUnavailable: "تعذّر تحميل أرباحك.",
  // The amount is kept apart, so that its dollar sign stays in front.
  youWon: "ربحت \u2068{amount}\u2069",
  prizes: "عدد الجوائز: {count}",
  timeLeft: "بقي {time}",
  lastHour: "بقي أقل من ساعة",
  activity: "النشاط",
  prize: "جائزة",
  lottery: "السحب",
  sending: "جارٍ الإرسال",
  notPaid: "لم تُدفع بعد",
  notPaidLine: "يدفع المجتمع كل جائزة يدوياً.",
  notConfirmed: "لم تتأكد بعد",
  notConfirmedLine: "قد تكون الدفعة في طريقها إليك.",
  cannotClaim: "لا يمكن المطالبة بها",
  cannotClaimLine: "راحة يدك مرتبطة بحساب آخر.",
  expired: "انتهت مهلتها",
  entered: "مشارك",
  notEntered: "غير مشارك",
  noPrize: "لا جائزة",
  checking: "جارٍ التحقّق",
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
