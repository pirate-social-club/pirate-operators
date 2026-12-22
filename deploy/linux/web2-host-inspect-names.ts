/** What the host inspection says about the two optional names. A start that had
 * to leave one out keeps a record beside its lease. Only the records of the
 * service that is running now count. */
import type { ExplanationItem } from "./web2-host-inspect.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export interface BootNameRecords {
  holderAlive: boolean;
  /** Set only for a live ingress: whether it was started with the redirect. */
  redirectServed?: boolean;
  disabled: { phase: NameRecordPhase; sequence: unknown; facts: unknown }[];
}
type NameRecordPhase = "public-ingress-redirect-disabled" | "ens-mirror-disabled";
export const isNameRecordPhase = (phase: unknown): phase is NameRecordPhase =>
  phase === "public-ingress-redirect-disabled" || phase === "ens-mirror-disabled";

/** Fixed codes only, so a damaged record cannot put a path or a secret here. */
const safeReason = (facts: unknown) => {
  const reason = (facts as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === "string" && /^(?:[a-z][a-z0-9_]{2,96}|E[A-Z0-9_]{2,30})$/.test(reason)
    ? reason : "redacted_unrecognized_reason";
};

export function inspectOptionalNames(
  policy: Web2RuntimeBindingPolicy, admissionFile: unknown, boots: readonly BootNameRecords[],
  explanations: ExplanationItem[],
) {
  const running = boots.filter(boot => boot.holderAlive);
  const describe = (phase: NameRecordPhase, boot: BootNameRecords | undefined, enabled?: boolean) => {
    if (!boot) return { status: "not_running" as const, reason: null };
    // One service can start its ingress again, so the last record counts.
    const last = boot.disabled.filter(row => row.phase === phase)
      .sort((a, b) => Number(b.sequence) - Number(a.sequence))[0];
    if (enabled ?? !last) return { status: "enabled" as const, reason: null };
    return { status: "disabled" as const, reason: safeReason(last?.facts) };
  };
  const served = running.find(boot => boot.redirectServed !== undefined);
  const redirect = policy.ingress?.hnsRedirect;
  const hnsRedirect = redirect === undefined ? null : {
    hnsHostname: redirect.hnsHostname,
    ...describe("public-ingress-redirect-disabled", served, served?.redirectServed),
  };
  const mirror = describe("ens-mirror-disabled", running[0]);
  const selected = policy.ensMirrorAdmissionSha256 !== undefined || admissionFile !== undefined;
  // An admission at its default place is not named here. A refused one still shows.
  const ensMirror = selected || mirror.status === "disabled" ? mirror : null;
  if (hnsRedirect?.status === "disabled") {
    explanations.push({
      stage: "names", field: "names.hnsRedirect", code: "hns_redirect_disabled",
      explanation: `The site runs without its Handshake redirect (${hnsRedirect.reason}). Repair the cause and restart the service. No new approval is needed.`,
    });
  }
  if (ensMirror?.status === "disabled") {
    explanations.push({
      stage: "names", field: "names.ensMirror", code: "ens_mirror_disabled",
      explanation: `The site runs without its ENS mirror and does not renew it (${ensMirror.reason}). Repair the cause and restart the service.`,
    });
  }
  return { hnsRedirect, ensMirror };
}
