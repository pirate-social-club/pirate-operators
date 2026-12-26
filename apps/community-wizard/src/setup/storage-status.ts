// Pure status projection for the live Filebase storage row.
import type { StorageDeclineReason, Web2MediaStorageView } from "../../server/web2-storage-setup.ts";

export interface StorageRowStatus {
  connected: boolean;
  warning: boolean;
  detail: string;
  canCheck: boolean;
}

export function storageRowStatus(
  media: Web2MediaStorageView,
  reason?: StorageDeclineReason,
  arabic = false,
): StorageRowStatus {
  if (media.state !== "saved") {
    return {
      connected: false,
      warning: false,
      detail: "Not connected",
      canCheck: false,
    };
  }
  if (media.needsResave) {
    return {
      connected: false,
      warning: true,
      detail: arabic
        ? "استخدم استبدال المفتاح لحفظ مفتاح المخزن الأصلي مرة أخرى قبل النشر."
        : "Posting is paused. Use Replace key to save the original bucket’s key again.",
      canCheck: false,
    };
  }
  const outcome = media.observation?.outcome;
  if (outcome === "declined" || (outcome === "unavailable" && reason === "plan-full")) {
    const detail =
      reason === "plan-full"
        ? arabic
          ? "خطة التخزين ممتلئة. ارفع الخطة في نفس حساب Filebase."
          : "This storage plan is full. Raise the plan in the same Filebase account."
        : reason === "bucket-refused"
          ? arabic
            ? "رفض Filebase هذا المخزن. تحقّق في Filebase من أنه ما زال موجودًا ونشطًا."
            : "Filebase refused this bucket. Check in Filebase that it still exists and is active."
          : "Filebase refused the key.";
    return {
      connected: false,
      warning: true,
      detail,
      canCheck: true,
    };
  }
  if (outcome === "unavailable") {
    return {
      connected: false,
      warning: true,
      detail: "Couldn’t reach Filebase. Try again.",
      canCheck: true,
    };
  }
  if (media.configurationMissing) {
    return {
      connected: false,
      warning: true,
      detail: "Community files aren’t confirmed in this storage yet.",
      canCheck: true,
    };
  }
  if (media.unverified || media.pendingRemovals?.length) {
    return {
      connected: true,
      warning: true,
      detail: media.unverified
        ? "Storage works, but the original bucket is unverified. If you chose the wrong bucket, use Replace key before posting. Old removals may still be open."
        : "Storage works, but some file removals are unconfirmed.",
      canCheck: true,
    };
  }
  return {
    connected: true,
    warning: false,
    detail: "Connected",
    canCheck: true,
  };
}

/** One short line naming the present storage state after a conflict in another window. */
export function storageCurrentStatusLine(media: Web2MediaStorageView, arabic = false): string {
  if (media.needsResave) return storageRowStatus(media, undefined, arabic).detail;
  if (!arabic) return `Current storage: ${storageRowStatus(media).detail}`;
  if (media.state !== "saved") return "التخزين الحالي: غير متّصل";
  if (media.observation?.outcome === "declined") return "التخزين الحالي: رفض Filebase المفتاح.";
  if (media.observation?.outcome === "unavailable") return "التخزين الحالي: تعذّر الوصول إلى Filebase. حاول مرة أخرى.";
  if (media.configurationMissing) return "التخزين الحالي: لم تُؤكَّد ملفات المجتمع في هذا التخزين بعد.";
  return "التخزين الحالي: متّصل";
}
