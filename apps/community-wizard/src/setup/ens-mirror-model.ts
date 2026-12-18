// Pure view-model and plain-copy helpers for the optional additive ENS listener
// mirror UI. Kept free of SolidJS/DOM imports so both browser components and
// Node integration tests share one source of truth.
import { normalize } from "viem/ens";
import type {
  EnsCheckOutcome,
  EnsPublishOutageCode,
  Web2EnsMirrorView,
} from "../../server/web2-ens-mirror.ts";

export function normalizeEnsMirrorName(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > 63 || /[\s/:?#\\@\x00-\x1f]/.test(raw)) return null;
  try {
    const normalized = normalize(raw);
    if (
      !normalized.endsWith(".eth") ||
      normalized.length <= 4 ||
      normalized.length > 63 ||
      normalized.startsWith(".") ||
      normalized.includes("..")
    ) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

export function ensContentValue(ipns: string): string {
  return `ipns://${ipns}`;
}

export function ensRecordStatus(
  outcome?: EnsCheckOutcome | null,
): "Found" | "Not found yet" | "Points elsewhere" | undefined {
  if (outcome === "found") return "Found";
  if (outcome === "missing") return "Not found yet";
  if (outcome === "elsewhere") return "Points elsewhere";
  return undefined;
}

export function ensCheckAlert(
  ens: string,
  outcome?: EnsCheckOutcome | null,
): string | undefined {
  if (outcome === "missing") {
    return "Not found yet. It can take a few minutes after updating ENS.";
  }
  if (outcome === "elsewhere") {
    return `${ens} points elsewhere. Set Content to this value in the ENS app, then check again.`;
  }
  if (outcome === "unavailable") {
    return "Couldn’t check ENS right now. Try again.";
  }
  return undefined;
}

export function ensPublishAlert(
  code?: EnsPublishOutageCode | null,
): string | undefined {
  if (code === "ens_mirror_ipns_key_custody_conflict") {
    return "The IPNS key in Filebase does not match the expected key for this community. Verify key custody in Filebase before retrying; do not create a replacement key.";
  }
  if (code === "ens_mirror_ipns_key_missing") {
    return "The configured IPNS key isn’t available in Filebase. Verify the configured key on the server, then try again.";
  }
  if (code === "ens_mirror_ipns_quota_exceeded") {
    return "Filebase IPNS name limit reached. Remove an unused IPNS name or upgrade your Filebase plan, then try again.";
  }
  if (code === "ens_mirror_storage_auth_failed") {
    return "Filebase declined the IPNS storage key. Ask the host operator to update it.";
  }
  if (code === "ens_mirror_publish_unavailable") {
    return "Couldn’t publish the listener archive right now. Try again.";
  }
  return undefined;
}

export function ensActionErrorAlert(code?: string | null): string | undefined {
  if (code === "web2_ens_mirror_busy") {
    return "Another ENS mirror action is already running. Wait a moment and try again.";
  }
  if (code === "ens_mirror_car_digest_mismatch") {
    return "The listener archive on the server does not match the verified build. Reload the page or check the server files before retrying.";
  }
  if (code === "ens_mirror_receipt_selection_mismatch") {
    return "The verified listener archive does not match this community. Reload the page and check the server configuration.";
  }
  if (code === "ens_mirror_name_changed") {
    return "The saved ENS name changed. Reload the page and try again.";
  }
  if (code === "web2_ens_mirror_admission_pin_mismatch") {
    return "The ENS mirror configuration on the server changed or could not be verified. Check the server setup before retrying.";
  }
  if (code === "web2_ens_mirror_live_community_required") {
    return "Finish setting up your live community before managing the ENS mirror.";
  }
  if (code === "ens_mirror_credential_unavailable" || code === "media_storage_unavailable") {
    return "Ask the host operator to check the dedicated Filebase IPNS storage key.";
  }
  return undefined;
}

export function ensRenewalAlert(view: Web2EnsMirrorView): string | undefined {
  if (!view.published) return undefined;
  const code = view.renewal?.lastErrorCode ?? null;
  if (view.publishedStale) {
    if (code === "ens_mirror_ipns_key_custody_conflict") {
      return "IPNS refresh is overdue. Check which Filebase key is active.";
    }
    if (code === "ens_mirror_ipns_key_missing") {
      return "IPNS refresh is overdue. The Filebase key is missing.";
    }
    if (code === "ens_mirror_ipns_quota_exceeded") {
      return "IPNS refresh is overdue. Filebase IPNS name limit reached.";
    }
    if (code === "ens_mirror_storage_auth_failed") {
      return "IPNS refresh is overdue. Filebase declined the IPNS storage key.";
    }
    return "IPNS refresh is overdue. Check the dedicated Filebase IPNS storage key.";
  }
  if (code === "ens_mirror_ipns_key_custody_conflict") {
    return "Filebase key mismatch. Retrying IPNS refresh.";
  }
  if (code === "ens_mirror_ipns_key_missing") {
    return "Filebase key missing. Retrying IPNS refresh.";
  }
  if (code === "ens_mirror_ipns_quota_exceeded") {
    return "Filebase IPNS name limit reached. Retrying IPNS refresh.";
  }
  if (code === "ens_mirror_storage_auth_failed") {
    return "Filebase declined the IPNS storage key. Retrying IPNS refresh.";
  }
  if (code === "ens_mirror_publish_unavailable") {
    return "Retrying IPNS refresh.";
  }
  return undefined;
}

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

export function ensRowSummary(view: Web2EnsMirrorView): {
  label: string;
  actionText: string;
  actionLabel: string;
  statusLabel?: string;
  connected: boolean;
} {
  if (!view.ens && !view.ipns) {
    return {
      label: "ENS mirror",
      actionText: "Add",
      actionLabel: "Add ENS mirror",
      connected: false,
    };
  }
  const connected = ensMirrorIsConnected(view);
  const cidOutdated = Boolean(
    view.published &&
      view.checkedListener &&
      view.published.rootCid !== view.checkedListener.rootCid,
  );
  const statusLabel = connected
    ? "Connected"
    : view.published && view.publishedStale
      ? "Refresh overdue"
      : view.check?.outcome === "unavailable"
        ? "Check failed"
        : view.check?.outcome === "elsewhere"
          ? "Points elsewhere"
          : view.check?.outcome === "missing"
            ? "Not found yet"
            : cidOutdated
              ? "Update pending"
              : view.published
                ? view.mirrorAdmission === "unavailable"
                  ? "Mirror check failed"
                  : view.mirrorAdmission === "pending"
                    ? "Mirror pending"
                    : "Published (not checked yet)"
                : "Not published";
  return {
    label: view.ens ? `${view.ens} · ENS mirror` : "ENS mirror",
    actionText: "Open",
    actionLabel: `Manage ENS mirror ${view.ens ?? ""}`.trim(),
    statusLabel,
    connected,
  };
}
