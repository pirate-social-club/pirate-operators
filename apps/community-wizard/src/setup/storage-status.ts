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
      detail: "Key declined by Filebase. Replace token.",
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
  // A bucket with very many files is not counted. An older count would be wrong.
  const pins = media.observation ? media.observation.pinCount : media.pinCount;
  const detail =
    typeof pins === "number"
      ? `Connected · ${pins} ${pins === 1 ? "pin" : "pins"}`
      : "Connected";
  return {
    connected: true,
    warning: false,
    detail,
    canCheck: true,
  };
}
