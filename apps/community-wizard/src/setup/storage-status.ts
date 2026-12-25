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
