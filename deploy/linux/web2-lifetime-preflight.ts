#!/usr/bin/env node
/** Pre-signing provisioning lifetime preflight library and CLI.
 * Zero side effects on import. Inspects lifecycle windows and X.509 certs,
 * refusing any non-exempt operational dependency expiring under 5 years. */
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { TEN_YEAR_OWNER_WINDOW_MS, TEN_YEAR_OWNER_WINDOW_SECONDS } from "./web2-host-provision.ts";

export { TEN_YEAR_OWNER_WINDOW_MS, TEN_YEAR_OWNER_WINDOW_SECONDS };
export const MIN_LIFECYCLE_WINDOW_SECONDS = TEN_YEAR_OWNER_WINDOW_SECONDS / 2;
export const MIN_LIFECYCLE_WINDOW_MS = MIN_LIFECYCLE_WINDOW_SECONDS * 1_000;
export const MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS = 9_007_199_254_740;

const MIN_EPOCH_MS = 1_000_000_000_000;
const THIRTY_DAYS_SECONDS = 30 * 86_400;
const SAFE_CODE = /^[a-z][a-z0-9_]{2,96}$/;
const POS_INT_STR = /^[1-9][0-9]{0,15}$/;

export type PreflightStatus =
  | "PASS" | "EXEMPT_ONE_USE" | "REFUSE_MISSING" | "REFUSE_EXPIRED"
  | "REFUSE_NOT_YET_VALID" | "REFUSE_UNDER_5_YEARS" | "REFUSE_UNIT_MISMATCH"
  | "REFUSE_INVALID_WINDOW" | "REFUSE_X509_PARSE" | "REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH"
  | "REFUSE_RESTART_DEADLINE_OUTSIDE_WINDOW" | "REFUSE_EXEMPTION_CAP_EXCEEDED"
  | "REFUSE_EXCEEDS_ONCHAIN_CAP" | "REFUSE_GRANT_MISMATCH";

export interface NamedExemptionSpec {
  readonly name: string;
  readonly capSeconds: number;
  readonly impact: string;
  readonly reason: string;
}

export const NAMED_ONE_USE_EXEMPTIONS: readonly NamedExemptionSpec[] = Object.freeze([
  { name: "hosted_enrollment_invite", capSeconds: THIRTY_DAYS_SECONDS, impact: "onboarding", reason: "one-use onboarding invite (cap 30d)" },
  { name: "hosted_enrollment_challenge", capSeconds: THIRTY_DAYS_SECONDS, impact: "onboarding", reason: "one-use onboarding challenge (accepted plan survives expiry)" },
  { name: "upgrade_approval_restart_deadline", capSeconds: 86_400, impact: "upgrade", reason: "one-use maintenance cutover window bounded by successor policy" },
  { name: "host_pairing_code", capSeconds: 86_400, impact: "operator", reason: "one-use 24h host pairing code" },
  { name: "operator_session", capSeconds: THIRTY_DAYS_SECONDS, impact: "operator", reason: "30d re-pairable operator session" },
  { name: "member_siwe_challenge", capSeconds: 300, impact: "auth", reason: "one-use 5m SIWE login challenge" },
  { name: "member_siwe_session", capSeconds: THIRTY_DAYS_SECONDS, impact: "auth", reason: "30d re-signable member SIWE session" },
  { name: "web2_directory_verification", capSeconds: THIRTY_DAYS_SECONDS, impact: "discovery", reason: "on-chain 30d MAX_WEB2_AGE cap; requires Directory recheck runner" },
  { name: "web2_dns_challenge", capSeconds: 7 * 86_400, impact: "discovery", reason: "one-use 7d DNS ownership verification challenge" },
  { name: "hns_directory_verification", capSeconds: 86_400, impact: "discovery", reason: "on-chain 1d HNS verification cap; requires Directory recheck runner" },
  { name: "public_acme_tls", capSeconds: 90 * 86_400, impact: "site", reason: "~90d public HTTPS cert; requires Caddy ACME auto-renewal" },
  { name: "short_operational_leases", capSeconds: 300, impact: "request", reason: "automatic per-request leases and replay windows (60s-300s)" },
  { name: "reward_claim_expiry_30d", capSeconds: THIRTY_DAYS_SECONDS, impact: "rewards", reason: "30d reward claim expiry window (Stream E)" },
  { name: "reward_offer_window", capSeconds: THIRTY_DAYS_SECONDS, impact: "rewards", reason: "bounded reward offer window (Stream E)" },
  { name: "reward_verification_intent", capSeconds: 1_800, impact: "rewards", reason: "one-use reward verification intent (Stream E)" },
  { name: "ens_mirror_ipns_ttl_168h", capSeconds: 7 * 86_400, impact: "mirror", reason: "168h ENS mirror IPNS TTL; requires IPNS republish runner (Stream H)" },
  { name: "live_swarm_postage_batch_ttl_7d", capSeconds: 7 * 86_400, impact: "live", reason: "7d renewable Swarm postage batch TTL (Stream I)" },
  { name: "live_swarm_transport_stability_72h", capSeconds: 72 * 3_600, impact: "live", reason: "72h live Swarm transport stability window (Stream I)" },
]);

export interface LifetimeWindowResult {
  name: string; units: "ms" | "s" | "x509" | "policy";
  notBeforeIso: string | null; notAfterIso: string | null;
  remainingSeconds: number | null; remainingDays: number | null;
  impact: string; status: PreflightStatus; detail: string; warning?: string;
}

export interface MaxSafeBlockAgeCheck {
  policySeconds: number | null; deploymentFreshnessSeconds: number | null;
  status: "PASS" | "REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH"; detail: string;
}

export interface LifetimePreflightReport {
  ok: boolean; exitCode: 0 | 1; evaluatedAtIso: string;
  minLifecycleWindowSeconds: number; recommendedOwnerWindowSeconds: number;
  windows: LifetimeWindowResult[]; exemptions: LifetimeWindowResult[];
  maxSafeBlockAge: MaxSafeBlockAgeCheck; refusals: LifetimeWindowResult[];
}

export interface ProvisioningLifetimeBundle {
  hostProvisionConfig?: Record<string, unknown>; bindingPolicy?: Record<string, unknown>;
  bindingPolicyBody?: Record<string, unknown>; hostAdmission?: Record<string, unknown>;
  upgrade?: { successorPolicy?: Record<string, unknown>; approval?: { issuedAt?: unknown; restartDeadlineAt?: unknown }; restartDeadlineAt?: unknown };
  ownerPublishingGrant?: Record<string, unknown>; managedPublishingRegistration?: Record<string, unknown>;
  danceOwnerWindow?: { validFromSeconds?: unknown; expiresAtSeconds?: unknown };
  directoryRegistrar?: { validUntil?: unknown }; hostedEnrollmentPolicy?: Record<string, unknown>;
  deployment?: Record<string, unknown>; wizard?: Record<string, unknown>; tls?: Record<string, unknown>;
}

const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined);
const isoFromMs = (ms: number): string => new Date(ms).toISOString();
const daysFromSec = (sec: number): number => Number((sec / 86_400).toFixed(2));

function makeWindow(
  name: string,
  units: LifetimeWindowResult["units"],
  nbMs: number | null,
  naMs: number | null,
  nowMs: number,
  impact: string,
  status: PreflightStatus,
  detail: string,
  warning?: string,
): LifetimeWindowResult {
  const remSec = naMs === null ? null : Math.floor((naMs - nowMs) / 1_000);
  return {
    name, units,
    notBeforeIso: nbMs === null ? null : isoFromMs(nbMs),
    notAfterIso: naMs === null ? null : isoFromMs(naMs),
    remainingSeconds: remSec,
    remainingDays: remSec === null ? null : daysFromSec(remSec),
    impact, status, detail,
    ...(warning ? { warning } : {}),
  };
}

function evalMsWindow(
  name: string,
  impact: string,
  nowMs: number,
  rawIssuedAt: unknown,
  rawExpiresAt: unknown,
  allowDefaultExpires: boolean,
  passDetail?: string,
): { row: LifetimeWindowResult; resolvedIssuedMs?: number; resolvedExpiresMs?: number } {
  const issuedMs = rawIssuedAt === undefined ? nowMs : rawIssuedAt;
  if (typeof issuedMs !== "number" || !Number.isSafeInteger(issuedMs) || issuedMs < MIN_EPOCH_MS) {
    return { row: makeWindow(name, "ms", null, null, nowMs, impact, "REFUSE_UNIT_MISMATCH", "issuedAt must be epoch ms >= 1e12") };
  }
  const expiresMs = rawExpiresAt === undefined && allowDefaultExpires ? issuedMs + TEN_YEAR_OWNER_WINDOW_MS : rawExpiresAt;
  if (expiresMs === undefined) return { row: makeWindow(name, "ms", issuedMs, null, nowMs, impact, "REFUSE_MISSING", "expiresAt is missing") };
  if (typeof expiresMs !== "number" || !Number.isSafeInteger(expiresMs) || expiresMs < MIN_EPOCH_MS) {
    return { row: makeWindow(name, "ms", issuedMs, null, nowMs, impact, "REFUSE_UNIT_MISMATCH", "expiresAt must be epoch ms >= 1e12") };
  }
  if (expiresMs <= issuedMs) return { row: makeWindow(name, "ms", issuedMs, expiresMs, nowMs, impact, "REFUSE_INVALID_WINDOW", "expiresAt must exceed issuedAt") };
  if (issuedMs > nowMs) return { row: makeWindow(name, "ms", issuedMs, expiresMs, nowMs, impact, "REFUSE_NOT_YET_VALID", "window is not yet valid") };
  if (expiresMs <= nowMs) return { row: makeWindow(name, "ms", issuedMs, expiresMs, nowMs, impact, "REFUSE_EXPIRED", "window is already expired") };
  const remMs = expiresMs - nowMs;
  if (remMs < MIN_LIFECYCLE_WINDOW_MS) return { row: makeWindow(name, "ms", issuedMs, expiresMs, nowMs, impact, "REFUSE_UNDER_5_YEARS", "remaining lifetime is under 5 years") };
  const warn = remMs < TEN_YEAR_OWNER_WINDOW_MS ? "remaining lifetime is under recommended 10-year owner window" : undefined;
  const note = passDetail ?? (rawExpiresAt === undefined ? "resolved via default 10-year owner window" : "explicit ms window");
  return { row: makeWindow(name, "ms", issuedMs, expiresMs, nowMs, impact, "PASS", note, warn), resolvedIssuedMs: issuedMs, resolvedExpiresMs: expiresMs };
}

function evalSecWindow(
  name: string,
  impact: string,
  nowMs: number,
  rawValidFrom: unknown,
  rawExpiresAt: unknown,
  maxCapSeconds?: number,
): LifetimeWindowResult {
  const nowSec = Math.floor(nowMs / 1_000);
  if (rawExpiresAt === undefined) return makeWindow(name, "s", null, null, nowMs, impact, "REFUSE_MISSING", "expiresAt is missing");
  if (typeof rawExpiresAt !== "number" || !Number.isSafeInteger(rawExpiresAt) || rawExpiresAt <= 0 || rawExpiresAt >= MIN_EPOCH_MS) {
    return makeWindow(name, "s", null, null, nowMs, impact, "REFUSE_UNIT_MISMATCH", "expiresAt must be Unix seconds");
  }
  let validFromSec: number | null = null;
  if (rawValidFrom !== undefined) {
    if (typeof rawValidFrom !== "number" || !Number.isSafeInteger(rawValidFrom) || rawValidFrom <= 0 || rawValidFrom >= MIN_EPOCH_MS) {
      return makeWindow(name, "s", null, rawExpiresAt * 1_000, nowMs, impact, "REFUSE_UNIT_MISMATCH", "validFrom must be Unix seconds");
    }
    validFromSec = rawValidFrom;
  }
  const nbMs = validFromSec === null ? null : validFromSec * 1_000;
  const naMs = rawExpiresAt * 1_000;
  if (maxCapSeconds !== undefined && rawExpiresAt > maxCapSeconds) return makeWindow(name, "s", nbMs, naMs, nowMs, impact, "REFUSE_EXCEEDS_ONCHAIN_CAP", `exceeds cap ${maxCapSeconds}s`);
  if (validFromSec !== null && validFromSec >= rawExpiresAt) return makeWindow(name, "s", nbMs, naMs, nowMs, impact, "REFUSE_INVALID_WINDOW", "validFrom must be strictly less than expiresAt");
  if (validFromSec !== null && validFromSec > nowSec) return makeWindow(name, "s", nbMs, naMs, nowMs, impact, "REFUSE_NOT_YET_VALID", "validFrom is in the future");
  if (rawExpiresAt <= nowSec) return makeWindow(name, "s", nbMs, naMs, nowMs, impact, "REFUSE_EXPIRED", "window is already expired");
  const remSec = rawExpiresAt - nowSec;
  if (remSec < MIN_LIFECYCLE_WINDOW_SECONDS) return makeWindow(name, "s", nbMs, naMs, nowMs, impact, "REFUSE_UNDER_5_YEARS", "remaining lifetime is under 5 years");
  const warn = remSec < TEN_YEAR_OWNER_WINDOW_SECONDS ? "remaining lifetime is under recommended 10-year owner window" : undefined;
  return makeWindow(name, "s", nbMs, naMs, nowMs, impact, "PASS", "Unix seconds window", warn);
}

async function evalX509Cert(name: string, certPath: string | undefined, required: boolean, nowMs: number): Promise<LifetimeWindowResult | null> {
  const impact = "site/restart/publish";
  if (!certPath) return required ? makeWindow(name, "x509", null, null, nowMs, impact, "REFUSE_MISSING", "certificate file path is missing") : null;
  try {
    const cert = new X509Certificate(await readFile(certPath));
    const nbMs = Date.parse(cert.validFrom);
    const naMs = Date.parse(cert.validTo);
    if (!Number.isFinite(nbMs) || !Number.isFinite(naMs)) return makeWindow(name, "x509", null, null, nowMs, impact, "REFUSE_X509_PARSE", "invalid X.509 validity dates");
    if (nbMs > nowMs) return makeWindow(name, "x509", nbMs, naMs, nowMs, impact, "REFUSE_NOT_YET_VALID", "certificate not yet valid");
    if (naMs <= nowMs) return makeWindow(name, "x509", nbMs, naMs, nowMs, impact, "REFUSE_EXPIRED", "certificate is expired");
    if (naMs - nowMs < MIN_LIFECYCLE_WINDOW_MS) return makeWindow(name, "x509", nbMs, naMs, nowMs, impact, "REFUSE_UNDER_5_YEARS", "certificate expires in under 5 years");
    const warn = naMs - nowMs < TEN_YEAR_OWNER_WINDOW_MS ? "certificate expires in under 10 years" : undefined;
    return makeWindow(name, "x509", nbMs, naMs, nowMs, impact, "PASS", `X.509 subject ${cert.subject}`, warn);
  } catch {
    return makeWindow(name, "x509", null, null, nowMs, impact, "REFUSE_X509_PARSE", "failed to read or parse X.509 certificate");
  }
}

const asPosSec = (v: unknown): number | null =>
  typeof v === "number"
    ? Number.isSafeInteger(v) && v > 0 ? v : null
    : typeof v === "string" && POS_INT_STR.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null;

function evalMaxSafeBlockAge(policy: Record<string, unknown> | undefined, deployment: Record<string, unknown> | undefined): MaxSafeBlockAgeCheck {
  const freshness = asObj(deployment?.freshness);
  const pRaw = policy?.maxSafeBlockAgeSeconds;
  const dRaw = freshness?.maxSafeBlockAgeSeconds;
  const pNum = asPosSec(pRaw);
  const dNum = asPosSec(dRaw);
  if ((pRaw !== undefined && pNum === null) || (dRaw !== undefined && dNum === null)) {
    return { policySeconds: pNum, deploymentFreshnessSeconds: dNum, status: "REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH", detail: "maxSafeBlockAgeSeconds must be a positive integer" };
  }
  if (pNum !== null && dNum !== null && pNum !== dNum) {
    return { policySeconds: pNum, deploymentFreshnessSeconds: dNum, status: "REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH", detail: `policy=${pNum}s disagrees with deployment.freshness=${dNum}s` };
  }
  if (policy && freshness && (pNum === null) !== (dNum === null)) {
    return { policySeconds: pNum, deploymentFreshnessSeconds: dNum, status: "REFUSE_MAX_SAFE_BLOCK_AGE_MISMATCH", detail: "maxSafeBlockAgeSeconds missing on one side" };
  }
  const detail = pNum !== null ? `consistent (${pNum}s)` : dNum !== null ? `deployment.freshness=${dNum}s` : "not configured";
  return { policySeconds: pNum, deploymentFreshnessSeconds: dNum, status: "PASS", detail };
}

export async function evaluateProvisioningLifetimes(
  bundle: ProvisioningLifetimeBundle,
  options: { nowMs?: number; requireHostAdmission?: boolean } = {},
): Promise<LifetimePreflightReport> {
  const nowMs = options.nowMs ?? Date.now();
  const hostCfg = asObj(bundle.hostProvisionConfig);
  const bp = asObj(bundle.bindingPolicy) ?? asObj(bundle.bindingPolicyBody) ?? asObj(hostCfg?.bindingPolicyBody);
  const wizard = asObj(bundle.wizard) ?? asObj(hostCfg?.wizard);
  const policy = asObj(bundle.hostedEnrollmentPolicy) ?? asObj(wizard?.policy);
  const deployment = asObj(bundle.deployment) ?? asObj(wizard?.deployment);
  const tls = asObj(bundle.tls) ?? asObj(hostCfg?.tls);
  const graphTls = asObj(asObj(bp?.graph)?.tls);
  const ingress = asObj(bp?.ingress);

  const windows: LifetimeWindowResult[] = [];
  const bpEval = bp
    ? evalMsWindow("binding_policy", "restart/upgrade", nowMs, bp.issuedAt, bp.expiresAt, true)
    : { row: makeWindow("binding_policy", "ms", null, null, nowMs, "restart/upgrade", "REFUSE_MISSING", "binding policy is missing") };
  windows.push(bpEval.row);

  const adm = asObj(bundle.hostAdmission);
  windows.push(
    adm
      ? evalMsWindow("host_admission", "restart/upgrade", nowMs, adm.issuedAt, adm.expiresAt, false).row
      : options.requireHostAdmission
        ? makeWindow("host_admission", "ms", null, null, nowMs, "restart/upgrade", "REFUSE_MISSING", "host admission is required (--require-host-admission)")
        : bpEval.resolvedIssuedMs !== undefined && bpEval.resolvedExpiresMs !== undefined
          ? evalMsWindow("host_admission", "restart/upgrade", nowMs, bpEval.resolvedIssuedMs, bpEval.resolvedExpiresMs, false, "inferred from binding policy, admission not read").row
          : makeWindow("host_admission", "ms", null, null, nowMs, "restart/upgrade", "REFUSE_MISSING", "host admission unavailable from binding policy"),
  );

  let restartDeadlineRow: LifetimeWindowResult | undefined;
  if (bundle.upgrade) {
    const sp = asObj(bundle.upgrade.successorPolicy);
    const spEval = sp
      ? evalMsWindow("upgrade_successor_policy", "restart/upgrade", nowMs, sp.issuedAt, sp.expiresAt, false)
      : { row: makeWindow("upgrade_successor_policy", "ms", null, null, nowMs, "restart/upgrade", "REFUSE_MISSING", "successor policy is missing") };
    windows.push(spEval.row);
    const rawDeadline = bundle.upgrade.approval?.restartDeadlineAt ?? bundle.upgrade.restartDeadlineAt;
    const rawAppIssued = bundle.upgrade.approval?.issuedAt;
    if (rawDeadline !== undefined) {
      if (typeof rawDeadline !== "number" || !Number.isSafeInteger(rawDeadline) || rawDeadline < MIN_EPOCH_MS) {
        restartDeadlineRow = makeWindow("upgrade_approval_restart_deadline", "ms", null, null, nowMs, "upgrade", "REFUSE_UNIT_MISMATCH", "restartDeadlineAt must be epoch ms");
      } else {
        const appIssuedMs = typeof rawAppIssued === "number" && Number.isSafeInteger(rawAppIssued) && rawAppIssued >= MIN_EPOCH_MS ? rawAppIssued : nowMs;
        if (rawDeadline <= nowMs) {
          restartDeadlineRow = makeWindow("upgrade_approval_restart_deadline", "ms", appIssuedMs, rawDeadline, nowMs, "upgrade", "REFUSE_EXPIRED", "restartDeadlineAt is expired");
        } else if (spEval.resolvedIssuedMs !== undefined && spEval.resolvedExpiresMs !== undefined && !(spEval.resolvedIssuedMs < rawDeadline && rawDeadline <= spEval.resolvedExpiresMs)) {
          restartDeadlineRow = makeWindow("upgrade_approval_restart_deadline", "ms", appIssuedMs, rawDeadline, nowMs, "upgrade", "REFUSE_RESTART_DEADLINE_OUTSIDE_WINDOW", "restartDeadlineAt outside successor policy window");
        } else {
          restartDeadlineRow = makeWindow("upgrade_approval_restart_deadline", "ms", appIssuedMs, rawDeadline, nowMs, "upgrade", "EXEMPT_ONE_USE", "one-use maintenance cutover window bounded by successor policy");
        }
      }
    }
  }

  const reg = asObj(bundle.managedPublishingRegistration);
  const regGrant = asObj(reg?.grant) ?? reg;
  const grant = asObj(bundle.ownerPublishingGrant) ?? regGrant;
  if (!grant) {
    windows.push(makeWindow("owner_publishing_grant", "s", null, null, nowMs, "publish", "REFUSE_MISSING", "Approval 3 owner publishing grant is missing"));
  } else if (bundle.ownerPublishingGrant && regGrant && (grant.validFrom !== regGrant.validFrom || grant.expiresAt !== regGrant.expiresAt)) {
    windows.push(makeWindow("owner_publishing_grant", "s", null, null, nowMs, "publish", "REFUSE_GRANT_MISMATCH", "ownerPublishingGrant disagrees with managedPublishingRegistration"));
  } else {
    windows.push(evalSecWindow("owner_publishing_grant", "publish", nowMs, grant.validFrom, grant.expiresAt));
  }

  if (bundle.danceOwnerWindow) {
    windows.push(evalSecWindow("dance_owner_window", "publish", nowMs, bundle.danceOwnerWindow.validFromSeconds, bundle.danceOwnerWindow.expiresAtSeconds, MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS));
  }
  if (bundle.directoryRegistrar) {
    windows.push(evalSecWindow("directory_registrar", "onboarding", nowMs, undefined, bundle.directoryRegistrar.validUntil));
  }

  const certRows = await Promise.all([
    evalX509Cert("upstream_tls_cert", asStr(tls?.upstreamCertFile) ?? asStr(graphTls?.certificateFile) ?? asStr(tls?.serverCertFile), true, nowMs),
    evalX509Cert("upstream_ca_cert", asStr(tls?.upstreamCaFile) ?? asStr(ingress?.upstreamCaFile), true, nowMs),
    evalX509Cert("canonical_ingress_ca_cert", asStr(tls?.canonicalIngressCaFile), false, nowMs),
  ]);
  for (const row of certRows) if (row) windows.push(row);

  const maxSafeBlockAge = evalMaxSafeBlockAge(policy, deployment);
  const inviteSec = policy?.inviteMaxSeconds;
  const challengeSec = policy?.challengeSeconds;

  const exemptions: LifetimeWindowResult[] = NAMED_ONE_USE_EXEMPTIONS.map((spec) => {
    if (spec.name === "upgrade_approval_restart_deadline" && restartDeadlineRow) return restartDeadlineRow;
    if (spec.name === "hosted_enrollment_invite" && inviteSec !== undefined) {
      return typeof inviteSec === "number" && Number.isSafeInteger(inviteSec) && inviteSec >= 1 && inviteSec <= spec.capSeconds
        ? makeWindow(spec.name, "s", nowMs, nowMs + inviteSec * 1_000, nowMs, spec.impact, "EXEMPT_ONE_USE", spec.reason)
        : makeWindow(spec.name, "s", nowMs, null, nowMs, spec.impact, "REFUSE_EXEMPTION_CAP_EXCEEDED", `inviteMaxSeconds exceeds cap ${spec.capSeconds}s`);
    }
    if (spec.name === "hosted_enrollment_challenge" && challengeSec !== undefined) {
      return typeof challengeSec === "number" && Number.isSafeInteger(challengeSec) && challengeSec >= 1 && challengeSec <= spec.capSeconds && (typeof inviteSec !== "number" || challengeSec <= inviteSec)
        ? makeWindow(spec.name, "s", nowMs, nowMs + challengeSec * 1_000, nowMs, spec.impact, "EXEMPT_ONE_USE", spec.reason)
        : makeWindow(spec.name, "s", nowMs, null, nowMs, spec.impact, "REFUSE_EXEMPTION_CAP_EXCEEDED", `challengeSeconds violates cap ${spec.capSeconds}s or exceeds inviteMaxSeconds`);
    }
    return makeWindow(spec.name, "s", null, null, nowMs, spec.impact, "EXEMPT_ONE_USE", spec.reason);
  });

  const refusals = [...windows, ...exemptions].filter((r) => r.status.startsWith("REFUSE_"));
  if (maxSafeBlockAge.status !== "PASS") {
    refusals.push(makeWindow("max_safe_block_age_seconds", "policy", null, null, nowMs, "onboarding/restart", maxSafeBlockAge.status, maxSafeBlockAge.detail));
  }
  const ok = refusals.length === 0;
  return {
    ok, exitCode: ok ? 0 : 1, evaluatedAtIso: isoFromMs(nowMs),
    minLifecycleWindowSeconds: MIN_LIFECYCLE_WINDOW_SECONDS,
    recommendedOwnerWindowSeconds: TEN_YEAR_OWNER_WINDOW_SECONDS,
    windows, exemptions, maxSafeBlockAge, refusals,
  };
}

export function formatLifetimePreflightReport(report: LifetimePreflightReport): string {
  const fmtRow = (r: LifetimeWindowResult) =>
    `${r.name} | ${r.notBeforeIso ?? "-"} | ${r.notAfterIso ?? "-"} | ${r.remainingSeconds ?? "-"} | ${r.remainingDays ?? "-"} | ${r.impact} | ${r.status} | ${r.detail}${r.warning ? ` [WARN: ${r.warning}]` : ""}`;
  return [
    `Web2 Provisioning Lifetime Preflight (${report.ok ? "PASS" : "REFUSE"}) at ${report.evaluatedAtIso}`,
    `Floor: ${report.minLifecycleWindowSeconds}s (${daysFromSec(report.minLifecycleWindowSeconds)}d) | Recommended owner window: ${report.recommendedOwnerWindowSeconds}s (${daysFromSec(report.recommendedOwnerWindowSeconds)}d)`,
    "",
    "Lifecycle Windows:",
    "name | notBefore | notAfter | remaining_s | remaining_d | impact | status | detail",
    ...report.windows.map(fmtRow),
    "",
    "Consistency Checks:",
    `max_safe_block_age_seconds | policy=${report.maxSafeBlockAge.policySeconds ?? "-"}s | deployment.freshness=${report.maxSafeBlockAge.deploymentFreshnessSeconds ?? "-"}s | ${report.maxSafeBlockAge.status} | ${report.maxSafeBlockAge.detail}`,
    "",
    "Declared, not inspected:",
    "name | notBefore | notAfter | remaining_s | remaining_d | impact | status | detail",
    ...report.exemptions.map(fmtRow),
    "",
  ].join("\n");
}

export async function runWeb2LifetimePreflightCli(
  args: readonly string[],
  io: { stdout?: (line: string) => void; stderr?: (line: string) => void } = {},
): Promise<{ ok: boolean; exitCode: 0 | 1; report?: LifetimePreflightReport; error?: string }> {
  const out = io.stdout ?? ((s: string) => process.stdout.write(s));
  const err = io.stderr ?? ((s: string) => process.stderr.write(s));
  let bundleFile: string | undefined;
  let jsonMode = false;
  let requireHostAdmission = false;
  let nowMs: number | undefined;
  try {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      if (flag === "--json") jsonMode = true;
      else if (flag === "--require-host-admission") requireHostAdmission = true;
      else if (flag === "--bundle" || flag === "--config") {
        bundleFile = args[++i];
        if (!bundleFile || bundleFile.startsWith("--")) throw new Error("web2_preflight_cli_args_invalid");
      } else if (flag === "--now-ms") {
        const raw = args[++i];
        if (!raw || !/^[1-9][0-9]*$/.test(raw)) throw new Error("web2_preflight_cli_args_invalid");
        nowMs = Number(raw);
        if (!Number.isSafeInteger(nowMs) || nowMs < MIN_EPOCH_MS) throw new Error("web2_preflight_cli_args_invalid");
      } else {
        throw new Error("web2_preflight_cli_args_invalid");
      }
    }
    if (!bundleFile) throw new Error("web2_preflight_cli_args_invalid");
    const obj = asObj(JSON.parse(await readFile(bundleFile, "utf8")) as unknown);
    if (!obj) throw new Error("web2_preflight_bundle_invalid");
    const report = await evaluateProvisioningLifetimes(obj as ProvisioningLifetimeBundle, {
      ...(nowMs === undefined ? {} : { nowMs }),
      ...(requireHostAdmission ? { requireHostAdmission } : {}),
    });
    out(jsonMode ? JSON.stringify(report, null, 2) + "\n" : formatLifetimePreflightReport(report));
    return { ok: report.ok, exitCode: report.exitCode, report };
  } catch (e) {
    const code = e instanceof Error && SAFE_CODE.test(e.message) ? e.message : "web2_preflight_failed";
    err(JSON.stringify({ error: code }) + "\n");
    return { ok: false, exitCode: 1, error: code };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outcome = await runWeb2LifetimePreflightCli(process.argv.slice(2));
  process.exitCode = outcome.exitCode;
}
