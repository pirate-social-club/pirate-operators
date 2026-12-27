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
  "storage-missing": "Storage isn’t connected.",
  "storage-refused": "Filebase refused the key.",
  "name-limit": "Your Filebase plan has no names left.",
  "key-mismatch": "This Filebase account didn’t publish this name.",
};
export const ENS_FAILED: Record<EnsPublishOutageCode, string> = {
  ens_mirror_storage_auth_failed: ENS_BLOCKED["storage-refused"],
  ens_mirror_ipns_quota_exceeded: ENS_BLOCKED["name-limit"],
  ens_mirror_ipns_key_missing: ENS_BLOCKED["key-mismatch"],
  ens_mirror_ipns_key_custody_conflict: ENS_BLOCKED["key-mismatch"],
  ens_mirror_publish_unavailable: "Couldn’t publish right now.",
};

/** What gets the owner past a problem. `publish` is offered as well where the
 * server would accept it. */
export type EnsFix = "connect-storage" | "open-filebase" | "check-again" | "publish";
export const ENS_BLOCKED_FIX: Record<EnsBlocked, EnsFix> = {
  // The operator settles these three. A new read shows when that is done.
  "not-set-up": "check-again",
  "page-missing": "check-again",
  "update-pending": "check-again",
  "storage-missing": "connect-storage",
  "storage-refused": "connect-storage",
  "name-limit": "open-filebase",
  "key-mismatch": "connect-storage",
};
export const ENS_FAILED_FIX: Record<EnsPublishOutageCode, EnsFix> = {
  ens_mirror_storage_auth_failed: "connect-storage",
  ens_mirror_ipns_quota_exceeded: "open-filebase",
  ens_mirror_ipns_key_missing: "connect-storage",
  ens_mirror_ipns_key_custody_conflict: "connect-storage",
  ens_mirror_publish_unavailable: "publish",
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
      !view.targetIssue &&
      view.checkedListener &&
      view.published.rootCid === view.checkedListener.rootCid &&
      view.check?.outcome === "found" &&
      view.mirrorAdmission === "admitted",
  );
}

/** One failure is often over at the next try, minutes later. */
export function ensRenewalNeedsOwner(view: Web2EnsMirrorView): boolean {
  return Boolean(
    view.recovery || view.published && (view.targetIssue || view.publishedStale || view.renewalOverdue || (view.renewal?.consecutiveFailures ?? 0) >= 3),
  );
}

/** The server renews the published page by itself. This names a problem; the
 * page offers what fixes it. */
export function ensRenewalAlert(view: Web2EnsMirrorView): string | undefined {
  if (view.recovery === "creating")
    return "Key creation was interrupted. Verify the IPNS identity in Filebase and configure that existing key in setup.";
  if (view.recovery === "unknown")
    return "The publication record is missing. Verify the original IPNS identity and configure that existing key in setup.";
  if (view.recovery === "missing")
    return "The publication record is missing. Check the original key and publish again if it still opens this page.";
  if (!view.published) return undefined;
  if (view.targetIssue) {
    const issue = {
      "retry-published": "Publish the current page again to resume renewal. The update will still wait.",
      "prior-update": view.canConfirmCurrent
        ? "The name points to the published page again. Confirm it to resume renewal." +
          (view.checkedListener?.rootCid === view.published.rootCid ? "" : " The update will still wait.")
        : "The previous page needs confirmation. Open the last update and confirm it before publishing another.",
      previous: "The name points to the previous page.",
      destination: "The new page is visible, but publication is unconfirmed.",
      other: "The name points to an unexpected page. Check the target before publishing.",
      unavailable: "Couldn’t verify the current page. Check again.",
      unconfirmed: "Couldn’t confirm the update. Check again.",
    }[view.targetIssue];
    const retry = view.targetIssue === "previous" || view.targetIssue === "destination"
      ? " Choose Publish update to confirm the new page." : "";
    return issue + retry + " Renewal is paused. Last confirmed publication was " +
      new Date(view.published.publishedAt * 1000).toUTCString() + ".";
  }
  const code = view.renewal?.lastErrorCode;
  const reason =
    code === "ens_mirror_publish_unavailable"
      ? ensRenewalNeedsOwner(view)
        ? "Couldn’t renew it."
        : "The last renewal failed. The server tries again."
      : code && ENS_FAILED[code];
  const age = view.publishedStale
    ? "This name may no longer open your page."
    : view.renewalOverdue
      ? "This name wasn’t renewed for two days."
      : undefined;
  return [age, reason].filter(Boolean).join(" ") || undefined;
}

export interface EnsPublishInput {
  confirmPublish: true;
  expectedEns: string;
  expectedRootCid: string;
  expectedCarSha256: string;
  expectedWaitingRootCid?: string;
  retryWhileWaitingFor?: string;
}

export interface EnsPageState {
  name: string;
  content?: string;
  check?: EnsCheckOutcome;
  blocked?: EnsBlocked;
  renewal?: string;
  renewalFix?: EnsFix;
  /** Renewal does not recover by itself, so Settings says so too. */
  attention?: true;
  /** Present only while there is something to publish and nothing blocks it. */
  publishInput?: EnsPublishInput;
}

/** Null without a name: it is chosen in host setup and never entered here. */
export function ensPageState(view: Web2EnsMirrorView | null | undefined): EnsPageState | null {
  if (!view?.ens) return null;
  const republish = view.targetIssue === "retry-published";
  const waiting = view.canConfirmCurrent || republish ? view.checkedListener : null;
  const page = waiting ? view.published : view.checkedListener;
  const outcome = view.check?.outcome;
  // Keep the retry for a previously published page during an outage.
  // Publish always rechecks the running site before using storage.
  const retry = view.published?.rootCid === page?.rootCid;
  const blocked: EnsBlocked | undefined = !page
    ? "page-missing"
    : (waiting && (!view.activeMirrors?.includes(page.rootCid) ||
        (view.confirmationSourceRootCid && !view.activeMirrors.includes(view.confirmationSourceRootCid)))) ||
        view.mirrorAdmission === "pending" || (view.mirrorAdmission === "unavailable" && (!retry || waiting))
      ? "update-pending"
      : !view.storageReady
        ? "storage-missing"
        : undefined;
  const attention = ensRenewalNeedsOwner(view);
  // Publishing the same page again renews it at once.
  const due = view.targetIssue
    ? !!waiting || view.targetIssue === "previous" || view.targetIssue === "destination"
    : !view.published || attention || view.published.rootCid !== page?.rootCid;
  const renewal = ensRenewalAlert(view);
  const renewalCode = view.published && view.renewal?.lastErrorCode;
  return {
    name: view.ens,
    ...(view.ipns ? { content: ensContentValue(view.ipns) } : {}),
    // "found" reads as Connected, so it is held back until that is true.
    ...(outcome && (outcome !== "found" || ensMirrorIsConnected(view)) ? { check: outcome } : {}),
    ...(blocked ? { blocked } : {}),
    ...(renewal ? { renewal } : {}),
    ...(renewalCode ? { renewalFix: ENS_FAILED_FIX[renewalCode] } : {}),
    ...(attention ? { attention } : {}),
    ...(page && !blocked && due && (!view.recovery || view.recovery === "missing")
      ? {
          publishInput: {
            confirmPublish: true,
            expectedEns: view.ens,
            expectedRootCid: page.rootCid,
            expectedCarSha256: page.carSha256,
            ...(waiting && (republish
              ? { retryWhileWaitingFor: waiting.rootCid }
              : { expectedWaitingRootCid: waiting.rootCid })),
          },
        }
      : {}),
  };
}

/** What the name's row says is wrong. A published name still opens nothing, or
 * another page, while its record is known to be wrong or something blocks the page. */
export function ensRowProblem(
  name: Pick<EnsPageState, "content" | "blocked"> & { check?: EnsCheckOutcome | null; attention?: boolean },
): "Not published" | "Needs attention" | undefined {
  if (name.attention) return "Needs attention";
  if (!name.content) return "Not published";
  return name.blocked || name.check === "elsewhere" || name.check === "missing"
    ? "Needs attention"
    : undefined;
}

/** Refusals that prove nothing was published. For any other error, also a lost
 * reply, the page says that it is not confirmed. */
export function ensRefusal(code?: string | null): EnsBlocked | undefined {
  switch (code) {
    case "ens_mirror_credential_unavailable":
    case "media_storage_unavailable":
    case "media_storage_credential_missing":
      return "storage-missing";
    case "ens_mirror_admission_required":
    case "ens_mirror_list_both_pages":
      return "update-pending";
    case "ens_mirror_verify_published_admission":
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
