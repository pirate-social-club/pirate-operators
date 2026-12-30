import { liveStatusLocale } from "../../live-status-locale.ts";

const en = {
  title: "Renewal reminders",
  empty: "No reminders in this check.",
  failed: "Couldn’t check reminders. Refresh to try again.",
  stale: "Reminders are out of date. Refresh to check again.",
  refresh: "Refresh",
  review: "Review renewal",
  "30d": "Within 30 days",
  "7d": "Within 7 days",
  grace: "In grace",
  ends: "Grace ends",
};
const ar: Record<keyof typeof en, string> = {
  title: "تذكيرات التجديد",
  empty: "لا توجد تذكيرات في هذا الفحص.",
  failed: "تعذّر التحقّق من التذكيرات. حدّث الصفحة للمحاولة مرة أخرى.",
  stale: "التذكيرات قديمة. حدّثها للتحقّق مرة أخرى.",
  refresh: "تحديث",
  review: "مراجعة التجديد",
  "30d": "خلال 30 يومًا",
  "7d": "خلال 7 أيام",
  grace: "في فترة السماح",
  ends: "نهاية فترة السماح",
};

export function reminderText(key: keyof typeof en) {
  return (liveStatusLocale() === "ar" ? ar : en)[key];
}

export function reminderTime(seconds: bigint) {
  return new Intl.DateTimeFormat(liveStatusLocale(), {
    dateStyle: "medium", timeStyle: "medium", timeZone: "UTC", numberingSystem: "latn",
  }).format(Number(seconds) * 1000) + " UTC";
}
