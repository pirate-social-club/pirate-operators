// What the ENS row and page show for the server's view. No SolidJS or DOM
// imports, so Node tests check the same rules as the browser.
import type {
  EnsCheckOutcome,
  EnsPublishOutageCode,
  Web2EnsMirrorView,
} from "../../server/web2-ens-mirror.ts";

/** Why the owner cannot publish now. */
export type EnsBlocked =
  | "not-set-up"
  | "page-missing"
  | "update-pending"
  | "storage-missing"
  | "storage-refused"
  | "name-limit"
  /** Filebase holds another key than the one recorded for this site. A Content
   * record that points elsewhere is not this: that is only named. */
  | "key-mismatch";

export const ENS_BLOCKED: Record<EnsBlocked, string> = {
  "not-set-up": "This server isn’t set up for ENS.",
  "page-missing": "The page to publish isn’t ready on this server.",
  "update-pending": "Your community needs an update before you can publish.",
  "storage-missing": "Storage isn’t connected. Connect it first.",
  "storage-refused": "Filebase refused the key. Save a new one in Connect storage.",
  "name-limit": "Filebase allows no further name on this plan.",
  "key-mismatch": "Filebase holds a different key for this name. Don’t create a new one.",
};
export const ENS_FAILED: Record<EnsPublishOutageCode, string> = {
  ens_mirror_storage_auth_failed: ENS_BLOCKED["storage-refused"],
  ens_mirror_ipns_quota_exceeded: ENS_BLOCKED["name-limit"],
  ens_mirror_ipns_key_missing: "The key for this name is missing in Filebase. Don’t create a new one.",
  ens_mirror_ipns_key_custody_conflict: ENS_BLOCKED["key-mismatch"],
  ens_mirror_publish_unavailable: "Couldn’t publish right now. Try again.",
};

export function ensContentValue(ipns: string): string {
  return `ipns://${ipns}`;
}

/** The ENS record alone is not enough. The site must list this exact page, and
 * the publication must still be valid. */
export function ensMirrorIsConnected(view: Web2EnsMirrorView): boolean {
  return Boolean(
    view.ens &&
      view.published &&
      !view.publishedStale &&
      view.checkedListener &&
      view.published.rootCid === view.checkedListener.rootCid &&
      view.check?.outcome === "found" &&
      view.mirrorAdmission === "admitted",
  );
}

/** The server renews the published page by itself. This names a problem. */
export function ensRenewalAlert(view: Web2EnsMirrorView): string | undefined {
  if (!view.published) return undefined;
  const code = view.renewal?.lastErrorCode;
  const reason =
    code === "ens_mirror_publish_unavailable"
      ? "The last renewal failed. The server tries again."
      : code && ENS_FAILED[code];
  // With a known validity the page already says that the name may have stopped.
  if (!view.publishedStale || view.validForSeconds !== undefined) return reason || undefined;
  return ["This name may no longer open your page.", reason].filter(Boolean).join(" ");
}

export interface EnsPublishInput {
  confirmPublish: true;
  expectedEns: string;
  expectedRootCid: string;
  expectedCarSha256: string;
}

export interface EnsPageState {
  name: string;
  content?: string;
  check?: EnsCheckOutcome;
  blocked?: EnsBlocked;
  renewal?: string;
  /** Present only while there is something to publish and nothing blocks it. */
  publishInput?: EnsPublishInput;
}

/** Null without a name: it is chosen in host setup and never entered here. */
export function ensPageState(view: Web2EnsMirrorView | null | undefined): EnsPageState | null {
  if (!view?.ens) return null;
  const page = view.checkedListener;
  const outcome = view.check?.outcome;
  const blocked: EnsBlocked | undefined = !page
    ? "page-missing"
    : view.mirrorAdmission === "pending"
      ? "update-pending"
      : !view.storageReady
        ? "storage-missing"
        : undefined;
  const due = !view.published || view.publishedStale || view.published.rootCid !== page?.rootCid;
  const renewal = ensRenewalAlert(view);
  return {
    name: view.ens,
    ...(view.ipns ? { content: ensContentValue(view.ipns) } : {}),
    // "found" reads as Connected, so it is held back until that is true.
    ...(outcome && (outcome !== "found" || ensMirrorIsConnected(view)) ? { check: outcome } : {}),
    ...(blocked ? { blocked } : {}),
    ...(renewal ? { renewal } : {}),
    ...(page && !blocked && due
      ? {
          publishInput: {
            confirmPublish: true,
            expectedEns: view.ens,
            expectedRootCid: page.rootCid,
            expectedCarSha256: page.carSha256,
          },
        }
      : {}),
  };
}

/** Refusals that prove nothing was published. For any other error, also a lost
 * reply, the page says that it is not confirmed. */
export function ensRefusal(code?: string | null): EnsBlocked | undefined {
  switch (code) {
    case "ens_mirror_credential_unavailable":
    case "media_storage_unavailable":
    case "media_storage_credential_missing":
      return "storage-missing";
    case "ens_mirror_car_unavailable":
    case "ens_mirror_car_digest_mismatch":
    case "ens_mirror_receipt_changed":
    case "ens_mirror_receipt_selection_mismatch":
    case "ens_mirror_name_changed":
    case "web2_ens_mirror_admission_digest_mismatch":
    case "web2_ens_mirror_admission_pin_mismatch":
      return "page-missing";
    case "web2_ens_mirror_live_community_required":
      return "not-set-up";
    default:
      return undefined;
  }
}

/** How long the published record lasts without another renewal. The server
 * renews it daily, so fewer than three days means that renewal is failing. */
export function ensValidity(seconds: number | undefined): { text: string; urgent: boolean } | undefined {
  if (seconds === undefined) return undefined;
  if (seconds <= 0) return { text: "This name may have stopped working.", urgent: true };
  const hours = Math.max(1, Math.floor(seconds / 3600));
  const days = Math.floor(hours / 24);
  if (days >= 3) return { text: `Valid for ${days} more days`, urgent: false };
  const [count, unit] = days >= 1 ? [days, "day"] : [hours, "hour"];
  return {
    text: `This name stops working in ${count} ${unit}${count === 1 ? "" : "s"} if it is not renewed.`,
    urgent: true,
  };
}
