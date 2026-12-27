/** What the host inspection says about the two optional names. A start that had
 * to leave one out keeps a record beside its lease. Only the records of the
 * service that is running now count. */
import { readFile, readlink } from "node:fs/promises";
import type { ProcessIdentity } from "./backend-state.ts";
import type { AppRecordPhase } from "./web2-app-watch.ts";
import type { ExplanationItem } from "./web2-host-inspect.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { serviceBootId } from "./web2-service-takeover.ts";

export interface BootNameRecords {
  /** `running`: the web service holds the lock now, and only what it recorded
   * itself counts. `unverified`: it may run. `stopped`: also when a tool holds it. */
  service: "running" | "unverified" | "stopped";
  /** The ingress processes that this boot recorded. */
  ingress: { process: RecordedProcess; redirectServed: boolean }[];
  names: { phase: NameRecordPhase; sequence: unknown; facts: unknown }[];
  /** Stops and starts of the application. See web2-app-watch.ts. */
  app: { phase: AppRecordPhase; sequence: unknown; at: unknown; facts: unknown }[];
}
export type RecordedProcess = "present" | "gone" | "unproven";
const NAME_RECORD_PHASES = ["public-ingress-redirect-disabled", "ens-mirror-disabled", "ens-mirror-enabled",
  "phone-certificate-failed", "phone-certificate-ready", "phone-reads-closed", "phone-reads-open"] as const;
type NameRecordPhase = typeof NAME_RECORD_PHASES[number];
export const isNameRecordPhase = (phase: unknown): phase is NameRecordPhase =>
  NAME_RECORD_PHASES.some(known => known === phase);

/** Only for this report, and only after the full identity check was refused.
 * Every user can read the start time in /proc/<pid>/stat, so it needs no right
 * that the inspector lacks. It leaves out the namespaces, so no lock, takeover
 * or recovery may use it: those keep an unreadable owner as uncertain. */
export async function recordedProcess(holder: ProcessIdentity, bootId?: unknown): Promise<RecordedProcess> {
  try {
    if (bootId !== undefined && bootId !== await serviceBootId()) return "gone";
    if (holder.pidNamespace !== await readlink("/proc/self/ns/pid")) return "unproven";
    const stat = await readFile(`/proc/${holder.hostPid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // An exited process that nobody has reaped yet still has its entry.
    return fields[19] === holder.hostStartTicks && !/^[ZXx]$/.test(fields[0]!) ? "present" : "gone";
  } catch (error) {
    return ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code!) ? "gone" : "unproven";
  }
}

/** Fixed codes only, so a damaged record cannot put a path or a secret here.
 * ABORT_ERR is the one Node code for a stopped wait that does not begin with E. */
const safeReason = (facts: unknown) => {
  const reason = (facts as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === "string" && /^(?:[a-z][a-z0-9_]{2,96}|E[A-Z0-9_]{2,30}|ABORT_ERR)$/.test(reason)
    ? reason : "redacted_unrecognized_reason";
};

export function inspectOptionalNames(
  policy: Web2RuntimeBindingPolicy, admissionFile: unknown, boots: readonly BootNameRecords[],
  explanations: ExplanationItem[],
) {
  // Only the boot folder that the lock names can be other than stopped.
  const boot = boots.find(row => row.service !== "stopped");
  // One service can start its ingress again, so the last record counts.
  const last = (...phases: NameRecordPhase[]) => boot?.names.filter(row => phases.includes(row.phase))
    .sort((a, b) => Number(b.sequence) - Number(a.sequence))[0];
  const notRunning = { status: "not_running" as const, reason: null };
  const enabled = { status: "enabled" as const, reason: null };
  const disabled = (row: { facts: unknown } | undefined) => ({ status: "disabled" as const, reason: safeReason(row?.facts) });
  const unknown = (reason: string) => ({ status: "unknown" as const, reason });
  const describeRedirect = () => {
    if (!boot) return notRunning;
    if (boot.service === "unverified") return unknown("service_process_unverified");
    const off = last("public-ingress-redirect-disabled");
    const served = boot.ingress.find(row => row.process === "present");
    if (served) return served.redirectServed ? enabled : disabled(off);
    if (boot.ingress.some(row => row.process === "unproven")) return unknown("ingress_process_unverified");
    if (boot.ingress.length) return notRunning;
    return off ? disabled(off) : unknown("ingress_state_not_recorded");
  };
  const describeMirror = () => {
    if (!boot) return notRunning;
    if (boot.service === "unverified") return unknown("service_process_unverified");
    const row = last("ens-mirror-disabled", "ens-mirror-enabled");
    if (row?.phase === "ens-mirror-disabled") return disabled(row);
    // Nothing is recorded before the mirror opens, or by an older release.
    return row ? enabled : unknown("ens_mirror_state_not_recorded");
  };
  const redirect = policy.ingress?.hnsRedirect;
  const hnsRedirect = redirect === undefined ? null : { hnsHostname: redirect.hnsHostname, ...describeRedirect() };
  const mirror = describeMirror();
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
  for (const [field, code, state] of [
    ["names.hnsRedirect", "hns_redirect_state_unknown", hnsRedirect],
    ["names.ensMirror", "ens_mirror_state_unknown", ensMirror],
  ] as const) {
    if (state?.status === "unknown") {
      explanations.push({
        stage: "names", field, code,
        explanation: `The records of the service do not show the state of this name (${state.reason}). This does not mean that the service is stopped, and the inspection needs no more rights. Check the unit and its journal.`,
      });
    }
  }
  if (!policy.ingress?.phone) return { hnsRedirect, ensMirror };
  const certificate = last("phone-certificate-failed", "phone-certificate-ready");
  const reads = last("phone-reads-closed", "phone-reads-open");
  const phone = !boot ? notRunning : boot.service !== "running" ? unknown("service_process_unverified")
    : !boot.ingress.some(row => row.process === "present") ? unknown("ingress_process_unverified")
    : reads?.phase === "phone-reads-closed" ? { status: "closed" as const, reason: safeReason(reads.facts) }
    : certificate?.phase === "phone-certificate-failed" ? disabled(certificate)
    : certificate ? enabled : unknown("phone_certificate_pending");
  if (phone.status === "closed") explanations.push({
    stage: "names", field: "names.phone", code: "phone_reads_closed",
    explanation: phone.reason === "phone_members_closed" ? "Phone reads are closed to members."
      : "Phone reads are closed until the original application certificate and authority can be verified again.",
  });
  if (phone.status === "disabled") explanations.push({
    stage: "names", field: "names.phone", code: "phone_certificate_failed",
    explanation: "The address certificate could not be issued or renewed. Check port 80 and the issuer. The named site keeps its own certificate.",
  });
  return { hnsRedirect, ensMirror, phone };
}
