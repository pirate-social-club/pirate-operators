// Pure status projection for the live Filebase storage row.
import type { Web2MediaStorageView } from "../../server/web2-storage-setup.ts";

export interface StorageRowStatus {
  connected: boolean;
  warning: boolean;
  detail: string;
  canCheck: boolean;
}

export function storageRowStatus(media: Web2MediaStorageView): StorageRowStatus {
  if (media.state !== "saved") {
    return {
      connected: false,
      warning: false,
      detail: "Not connected",
      canCheck: false,
    };
  }
  const outcome = media.observation?.outcome;
  if (outcome === "declined") {
    return {
      connected: false,
      warning: true,
      detail: "Filebase refused the key.",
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
  return {
    connected: true,
    warning: false,
    detail: "Connected",
    canCheck: true,
  };
}

/** One short line naming the present storage state after a conflict in another window. */
export function storageCurrentStatusLine(media: Web2MediaStorageView, arabic = false): string {
  if (!arabic) return `Current storage: ${storageRowStatus(media).detail}`;
  if (media.state !== "saved") return "التخزين الحالي: غير متّصل";
  if (media.observation?.outcome === "declined") return "التخزين الحالي: رفض Filebase المفتاح.";
  if (media.observation?.outcome === "unavailable") return "التخزين الحالي: تعذّر الوصول إلى Filebase. حاول مرة أخرى.";
  if (media.configurationMissing) return "التخزين الحالي: لم تُؤكَّد ملفات المجتمع في هذا التخزين بعد.";
  return "التخزين الحالي: متّصل";
}
