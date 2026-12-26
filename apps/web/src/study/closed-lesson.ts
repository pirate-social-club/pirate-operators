import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";

/** The server's refusals of a stored lesson that no later try can open: it was
 * begun under other settings or for another channel. */
const CODES = new Set([
  "study_private_v5_entry_changed",
  "study_lesson_channel_changed",
  "study_lesson_policy_unavailable",
  "study_lesson_not_bound",
  "study_lesson_binding_changed",
  "study_lesson_binding_invalid",
  "study_binding_changed",
  "study_contract_changed",
]);
export const lessonIsClosed = (error: unknown) =>
  CODES.has((error as { code?: string } | null | undefined)?.code ?? "");

const words = {
  en: {
    title: "This lesson can’t be opened again",
    page: "You can’t go on with it, but you can start a new one.",
    action: "New lesson",
  },
  ar: {
    title: "لا يمكن فتح هذا الدرس مرة أخرى",
    page: "لا يمكنك متابعته، لكن يمكنك بدء درس جديد.",
    action: "درس جديد",
  },
};
export const closedLessonWords = (locale: LocaleCode = liveStatusLocale()) =>
  words[locale === "ar" ? "ar" : "en"];

export const songIsGone = (error: unknown) =>
  (error as { code?: string } | null | undefined)?.code ===
  "public_song_not_found";

const goneWords = {
  en: { title: "This song is no longer here.", action: "Go Home" },
  ar: { title: "لم تعد هذه الأغنية هنا.", action: "العودة إلى الرئيسية" },
};
export const songGoneWords = (locale: LocaleCode = liveStatusLocale()) =>
  goneWords[locale === "ar" ? "ar" : "en"];

const checkingWords = {
  en: {
    title: "Your answer is being checked",
    page: "Wait a moment, then check again.",
    action: "Check again",
  },
  ar: {
    title: "جارٍ التحقق من إجابتك",
    page: "انتظر قليلًا، ثم تحقق مرة أخرى.",
    action: "التحقق مرة أخرى",
  },
};
export const checkingAnswerWords = (locale: LocaleCode = liveStatusLocale()) =>
  checkingWords[locale === "ar" ? "ar" : "en"];
