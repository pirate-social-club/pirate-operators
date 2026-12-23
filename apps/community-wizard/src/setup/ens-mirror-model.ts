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

/** What the owner can do when renewal keeps failing. The messages for a refused
 * key and for a full plan say what to change, or get it here. */
const RENEWAL_HELP: Record<EnsPublishOutageCode, string> = {
  ens_mirror_storage_auth_failed: "",
  ens_mirror_ipns_quota_exceeded: "Change your Filebase plan or remove a name there.",
  ens_mirror_ipns_key_missing: "Check that Connect storage has the key of the bucket that you published this name with.",
  ens_mirror_ipns_key_custody_conflict:
    "Check that Connect storage has the key of the bucket that you published this name with.",
  ens_mirror_publish_unavailable:
    "Check that you can sign in to Filebase, then choose Publish update. If that fails too, ask the administrator of this server.",
};
const SKIPPED_HELP = "Choose Publish update. If that fails, ask the administrator of this server.";

/** One failure is often over at the next try, minutes later. */
export function ensRenewalNeedsOwner(view: Web2EnsMirrorView): boolean {
  return Boolean(
    view.published && (view.publishedStale || view.renewalOverdue || (view.renewal?.consecutiveFailures ?? 0) >= 3),
  );
}

/** The server renews the published page by itself. This names a problem, and
 * what to do about it once it does not pass by itself. `blocked` means that
 * the page already says why nothing can be published. */
export function ensRenewalAlert(view: Web2EnsMirrorView, blocked = false): string | undefined {
  if (!view.published) return undefined;
  const code = view.renewal?.lastErrorCode;
  const reason =
    code === "ens_mirror_publish_unavailable"
      ? "The last renewal failed. The server tries again."
      : code && ENS_FAILED[code];
  const help = blocked || !ensRenewalNeedsOwner(view) ? undefined : code ? RENEWAL_HELP[code] : SKIPPED_HELP;
  const age = view.publishedStale
    ? "This name may no longer open your page."
    : view.renewalOverdue
      ? "This name wasn’t renewed for two days. After seven days it stops opening your page."
      : undefined;
  return [age, reason, help].filter(Boolean).join(" ") || undefined;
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
  /** Renewal does not recover by itself, so Status says so too. */
  attention?: true;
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
  const attention = ensRenewalNeedsOwner(view);
  // Publishing the same page again renews it at once.
  const due = !view.published || attention || view.published.rootCid !== page?.rootCid;
  const renewal = ensRenewalAlert(view, Boolean(blocked));
  return {
    name: view.ens,
    ...(view.ipns ? { content: ensContentValue(view.ipns) } : {}),
    // "found" reads as Connected, so it is held back until that is true.
    ...(outcome && (outcome !== "found" || ensMirrorIsConnected(view)) ? { check: outcome } : {}),
    ...(blocked ? { blocked } : {}),
    ...(renewal ? { renewal } : {}),
    ...(attention ? { attention } : {}),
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
