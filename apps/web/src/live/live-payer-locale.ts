// What the payer of a livestream reads while signing in with a browser wallet,
// and what the host reads about who pays (English and Arabic).
import type { LocaleCode, MessageCatalog } from "../locale.ts";

const en = {
  whoPays: "Who pays?",
  invite: "Open the link with a Gnosis wallet, or send it.",
  stream: "Live stream",
  copyLink: "Copy link",
  copied: "Copied",
  inviteLink: "Invitation link",
  earlierPayment: "An earlier payment may still arrive. The next price opens after {time}.",
  opening: "Opening this link",
  signing: "Confirm in your wallet",
  signingDetail: "Signing in costs nothing.",
  noWallet: "No wallet here",
  noWalletDetail: "Open this link in the browser with your Gnosis wallet.",
  declined: "Not signed in",
  declinedDetail: "You declined it in your wallet.",
  failed: "Couldn’t sign in",
  failedDetail: "Nothing was sent. Try again.",
  notFound: "Couldn’t find this order",
  notFoundDetail: "Ask the host for a new link.",
  tryAgain: "Try again",
  otherWallet: "Use another wallet",
  choose: "Choose the account",
  chooseDetail: "Switch to it in your wallet, then sign in.",
  signIn: "Sign in",
} as const;
type Key = keyof typeof en;

const ar: MessageCatalog<Key> = {
  whoPays: "من سيدفع؟",
  invite: "افتح الرابط بمحفظة Gnosis، أو أرسله.",
  stream: "البث المباشر",
  copyLink: "نسخ الرابط",
  copied: "تم النسخ",
  inviteLink: "رابط الدعوة",
  earlierPayment: "قد تصل دفعة سابقة. يتاح السعر التالي بعد {time}.",
  opening: "جارٍ فتح الرابط",
  signing: "أكّد في محفظتك",
  signingDetail: "تسجيل الدخول مجاني.",
  noWallet: "لا توجد محفظة هنا",
  noWalletDetail: "افتح هذا الرابط في المتصفح الذي توجد فيه محفظة Gnosis.",
  declined: "لم يتم تسجيل الدخول",
  declinedDetail: "رفضت الطلب في محفظتك.",
  failed: "تعذّر تسجيل الدخول",
  failedDetail: "لم يُرسل أي شيء. حاول مرة أخرى.",
  notFound: "تعذّر العثور على هذا الطلب",
  notFoundDetail: "اطلب رابطًا جديدًا من المضيف.",
  tryAgain: "حاول مرة أخرى",
  otherWallet: "استخدام محفظة أخرى",
  choose: "اختر الحساب",
  chooseDetail: "انتقل إليه في محفظتك، ثم سجّل الدخول.",
  signIn: "تسجيل الدخول",
};

export const livePayerCatalog = (locale: LocaleCode): MessageCatalog<Key> => locale === "ar" ? ar : en;
