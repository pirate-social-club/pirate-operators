#!/usr/bin/env node
/** Pre-provisioning inputs preflight library and CLI.
 * Zero side effects on import. Runs read-only checks across lifetimes,
 * signing helper, enrollment endpoint, Wizard providers, RPC, and DNS,
 * emitting one unified table and one exit code without echoing secrets. */
import { supportsOrdinarySignIn } from "../../packages/community/ordinary-sign-in.ts";
import { requireCanonicalTrust } from "./primary-admission.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { resolve4, resolve6 } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { SUPPORTED_SIGNING_PURPOSES, verifyOperatorSigningHelperPreflight, type SigningPurpose } from "../../packages/community-setup/operator-signing-preflight.ts";
import { CommunityError } from "../../packages/community/common.ts";
import { evaluateProvisioningLifetimes, type LifetimeWindowResult, type PreflightStatus, type ProvisioningLifetimeBundle } from "./web2-lifetime-preflight.ts";
import { WEB2_STALE_SAFE_MAX_WAIT_MS, WEB2_STALE_SAFE_POLL_INTERVAL_MS } from "./web2-profile-authority.ts";

export { WEB2_STALE_SAFE_MAX_WAIT_MS, WEB2_STALE_SAFE_POLL_INTERVAL_MS };

const MIN_EPOCH_MS = 1_000_000_000_000, DEFAULT_TIMEOUT_MS = 10_000, MAX_JSON_BYTES = 256 * 1024;
const SAFE_CODE = /^[a-z][a-z0-9_]{2,96}$/, POS_INT_STR = /^[1-9][0-9]{0,15}$/, HEX_QTY = /^0x[0-9a-fA-F]+$/;

export type ProvisioningPreflightStatus =
  | "PASS" | "WAITING" | "EXEMPT_ONE_USE" | "REFUSE_MISSING_EVIDENCE" | "REFUSE_MISMATCH"
  | "REFUSE_UNREACHABLE" | "REFUSE_STALE_SAFE_BLOCK" | "REFUSE_PROVIDER_REJECTED" | PreflightStatus;

export interface ProvisioningPreflightRow {
  section: string; check: string; status: ProvisioningPreflightStatus; detail: string;
}

export interface ProvisioningInputsPreflightReport {
  ok: boolean; exitCode: 0 | 1; evaluatedAtIso: string;
  rows: ProvisioningPreflightRow[]; refusals: ProvisioningPreflightRow[]; waiting: ProvisioningPreflightRow[];
}

export interface ProvisioningInputsBundle {
  lifetimes?: ProvisioningLifetimeBundle;
  signingHelper?: { signingOrigin?: string; expectedClosureSha256?: string; requiredPurposes?: readonly SigningPurpose[]; openerOrigin?: string };
  enrollment?: { origin?: string; probePath?: string };
  wizard?: { origin?: string };
  rpc?: { url?: string; expectedChainId?: number; maxSafeBlockAgeSeconds?: number; confirmation?: "included" };
  dns?: { hostname?: string; expectedIps?: readonly string[] };
}

export interface DnsFamilyResolvers { resolve4: (hostname: string) => Promise<string[]>; resolve6: (hostname: string) => Promise<string[]>; }
export interface ProvisioningInputsPreflightOptions {
  nowMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>;
  staleSafePollIntervalMs?: number; staleSafeMaxWaitMs?: number; onWaitStart?: (line: string) => void;
  timeoutMs?: number; fetch?: typeof fetch; resolveDns?: (hostname: string) => Promise<string[]>;
  dnsResolvers?: DnsFamilyResolvers; cookieHeader?: string; wizardCookie?: string;
  /** Repeat the server checks only. The paired service enforces approval inputs itself. */
  serverOnly?: boolean;
}

const mkRow = (section: string, check: string, status: ProvisioningPreflightStatus, detail: string): ProvisioningPreflightRow =>
  ({ section, check, status, detail });
const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const asPosInt = (v: unknown): number | null =>
  typeof v === "number"
    ? Number.isSafeInteger(v) && v > 0 ? v : null
    : typeof v === "string" && POS_INT_STR.test(v.trim()) && Number.isSafeInteger(Number(v.trim())) ? Number(v.trim()) : null;

function parseOrigin(raw: string): string | null {
  try { const p = new URL(raw); return p.protocol === "http:" || p.protocol === "https:" ? p.origin : null; } catch { return null; }
}
const isHttpsOrLoopback = (origin: string): boolean => {
  const p = new URL(origin);
  return p.protocol === "https:" || p.hostname === "127.0.0.1" || p.hostname === "::1" || p.hostname === "[::1]" || p.hostname === "localhost";
};

async function readBoundedJson(res: Response): Promise<unknown> {
  const cl = res.headers.get("content-length");
  if (cl !== null && Number(cl) > MAX_JSON_BYTES) { await res.body?.cancel().catch(() => {}); throw new Error("response_too_large"); }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > MAX_JSON_BYTES) throw new Error("response_too_large");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf)) as unknown;
  }
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JSON_BYTES) { await reader.cancel().catch(() => {}); throw new Error("response_too_large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(total);
  for (let off = 0, i = 0; i < chunks.length; i += 1) { out.set(chunks[i]!, off); off += chunks[i]!.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(out)) as unknown;
}
const fmtWindowDetail = (w: LifetimeWindowResult): string =>
  [w.detail, w.remainingDays !== null ? `rem=${w.remainingDays}d` : "", w.warning ? `[WARN: ${w.warning}]` : ""].filter(Boolean).join(" ");
const DEFAULT_DNS_RESOLVERS: DnsFamilyResolvers = { resolve4: (h) => resolve4(h), resolve6: (h) => resolve6(h) };
async function resolveDnsBoth(hostname: string, resolvers: DnsFamilyResolvers = DEFAULT_DNS_RESOLVERS): Promise<string[]> {
  const ips: string[] = [];
  for (const fn of [resolvers.resolve4, resolvers.resolve6]) {
    try { ips.push(...(await fn(hostname))); } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENODATA" && code !== "ENOTFOUND") throw e;
    }
  }
  return ips;
}

function resolveConsistentPosInt(sources: readonly [string, unknown][]): { status: "ok"; value: number } | { status: "missing" } | { status: "mismatch"; detail: string } {
  const present: [string, number][] = [];
  for (const [label, raw] of sources) {
    if (raw === undefined) continue;
    const parsed = asPosInt(raw);
    if (parsed === null) return { status: "mismatch", detail: `${label} is not a valid positive integer` };
    present.push([label, parsed]);
  }
  if (present.length === 0) return { status: "missing" };
  const first = present[0]![1];
  if (present.some(([, v]) => v !== first)) return { status: "mismatch", detail: `disagreeing values (${present.map(([k, v]) => `${k}=${v}`).join(", ")})` };
  return { status: "ok", value: first };
}

async function checkSigningHelper(bundle: ProvisioningInputsBundle, hostCfg: Record<string, unknown> | undefined, send: typeof fetch, timeoutMs: number): Promise<ProvisioningPreflightRow[]> {
  const rows: ProvisioningPreflightRow[] = [];
  const hostOrigin = asStr(hostCfg?.signingOrigin), explicitOrigin = asStr(bundle.signingHelper?.signingOrigin);
  if (hostOrigin && explicitOrigin && hostOrigin !== explicitOrigin) {
    return [mkRow("signing_helper", "signing_origin", "REFUSE_MISMATCH", "signingHelper.signingOrigin disagrees with hostProvisionConfig.signingOrigin")];
  }
  const rawOrigin = hostOrigin ?? explicitOrigin, normalizedOrigin = rawOrigin ? parseOrigin(rawOrigin) : null;
  const expectedClosureSha256 = asStr(bundle.signingHelper?.expectedClosureSha256), openerOrigin = asStr(bundle.signingHelper?.openerOrigin);
  if (!normalizedOrigin) rows.push(mkRow("signing_helper", "signing_origin", "REFUSE_MISSING_EVIDENCE", "signingOrigin is missing"));
  if (!expectedClosureSha256) rows.push(mkRow("signing_helper", "closure_pin", "REFUSE_MISSING_EVIDENCE", "expectedClosureSha256 is missing"));
  if (!openerOrigin) rows.push(mkRow("signing_helper", "opener_origin", "REFUSE_MISSING_EVIDENCE", "signingHelper.openerOrigin is missing"));
  if (!normalizedOrigin || !expectedClosureSha256 || !openerOrigin) return rows;

  try {
    const res = await verifyOperatorSigningHelperPreflight({
      signingOrigin: normalizedOrigin, expectedClosureSha256, openerOrigin,
      requiredPurposes: bundle.signingHelper?.requiredPurposes ?? SUPPORTED_SIGNING_PURPOSES, timeoutMs, fetch: send,
    });
    rows.push(
      mkRow("signing_helper", "manifest_closure", "PASS", `origin=${res.origin} closure=${res.closureSha256.slice(0, 14)}...`),
      mkRow("signing_helper", "supported_purposes", "PASS", `purposes=${res.supportedPurposes.join(",")}`),
    );
  } catch (err) {
    rows.push(err instanceof CommunityError
      ? mkRow("signing_helper", "manifest_closure", err.code.endsWith("_unavailable") ? "REFUSE_UNREACHABLE" : "REFUSE_MISMATCH", err.code)
      : mkRow("signing_helper", "manifest_closure", "REFUSE_UNREACHABLE", "operator_signing_preflight_failed"));
  }
  const popupUrl = `${normalizedOrigin}/operator-signing?openerOrigin=${encodeURIComponent(openerOrigin)}`;
  try {
    const res = await send(popupUrl, { method: "GET", redirect: "manual", headers: { accept: "text/html" }, signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel().catch(() => {});
    rows.push(res.status === 200
      ? mkRow("signing_helper", "popup_route_200", "PASS", "GET /operator-signing?openerOrigin=... returned HTTP 200")
      : mkRow("signing_helper", "popup_route_200", "REFUSE_MISMATCH", `GET /operator-signing?openerOrigin=... returned HTTP ${res.status}`));
  } catch { rows.push(mkRow("signing_helper", "popup_route_200", "REFUSE_UNREACHABLE", "GET /operator-signing?openerOrigin=... unreachable")); }
  return rows;
}

async function checkEnrollment(bundle: ProvisioningInputsBundle, policyObj: Record<string, unknown> | undefined, send: typeof fetch, timeoutMs: number): Promise<ProvisioningPreflightRow[]> {
  const mk = (st: ProvisioningPreflightStatus, detail: string) => [mkRow("enrollment", "endpoint_reachability", st, detail)];
  const policyOrigin = asStr(policyObj?.serviceOrigin), explicitOrigin = asStr(bundle.enrollment?.origin);
  if (policyOrigin && explicitOrigin && policyOrigin !== explicitOrigin) return mk("REFUSE_MISMATCH", "enrollment.origin disagrees with hostedEnrollmentPolicy.serviceOrigin");
  const rawOrigin = explicitOrigin ?? policyOrigin, serviceOrigin = rawOrigin ? parseOrigin(rawOrigin) : null;
  if (!serviceOrigin) return mk("REFUSE_MISSING_EVIDENCE", "enrollment serviceOrigin is missing");
  const rawPath = asStr(bundle.enrollment?.probePath) ?? "/__preflight_unknown__", probePath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  let res: Response;
  try { res = await send(`${serviceOrigin}${probePath}`, { method: "GET", redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) }); }
  catch { return mk("REFUSE_UNREACHABLE", `GET ${probePath} unreachable`); }
  if (res.status !== 404) { await res.body?.cancel().catch(() => {}); return mk("REFUSE_MISMATCH", `GET ${probePath} returned HTTP ${res.status}, expected 404 not_found`); }
  let body: Record<string, unknown> | undefined;
  try { body = asObj(await readBoundedJson(res)); } catch { body = undefined; }
  if (body?.error !== "not_found") return mk("REFUSE_MISMATCH", `GET ${probePath} HTTP 404 body did not match { error: "not_found" }`);
  return mk("PASS", "reachable (HTTP 404 not_found on unknown path); policy/chain cannot be verified remotely");
}

function evalProviderView(check: "storage_provider" | "speech_provider", label: string, viewObj: Record<string, unknown> | undefined, withPins: boolean): ProvisioningPreflightRow {
  if (!viewObj || viewObj.state !== "saved") {
    return mkRow("wizard_providers", check, "REFUSE_MISSING_EVIDENCE", viewObj?.state === "empty" ? `${label} state is empty` : `${label} missing or not saved`);
  }
  const obs = asObj(viewObj.observation);
  if (!obs || typeof obs.outcome !== "string") return mkRow("wizard_providers", check, "REFUSE_MISSING_EVIDENCE", `${label} observation is missing`);
  if (obs.outcome === "ok") {
    const gen = asPosInt(viewObj.generation) ?? "?";
    if (!withPins) return mkRow("wizard_providers", check, "PASS", `providers accepted when saved per Wizard (not a fresh provider check): gen=${gen}`);
    const pins = typeof obs.pinCount === "number" ? obs.pinCount : "?";
    return mkRow("wizard_providers", check, "PASS", `providers accepted when saved per Wizard (not a fresh provider check): gen=${gen} pins=${pins}`);
  }
  if (obs.outcome === "declined") {
    const rawReason = asStr(asObj(obs.refusal)?.reason);
    const code = !withPins && rawReason && SAFE_CODE.test(rawReason) ? rawReason : undefined;
    return mkRow("wizard_providers", check, "REFUSE_PROVIDER_REJECTED", code ? `${label} declined (${code})` : `${label} observation declined`);
  }
  if (obs.outcome === "unavailable") return mkRow("wizard_providers", check, "REFUSE_UNREACHABLE", `${label} observation unavailable`);
  return mkRow("wizard_providers", check, "REFUSE_MISSING_EVIDENCE", `${label} observation outcome unrecognized`);
}

/** Only the paired proxy sets this header, and only after its own service
 * compared the two values at this start (bootstrap-local-target.ts). */
function evalServiceHome(indication: string | null): ProvisioningPreflightRow {
  const mk = (st: ProvisioningPreflightStatus, detail: string) => mkRow("paired_service", "signed_home", st, detail);
  if (indication === null) return mk("REFUSE_MISSING_EVIDENCE", "the paired service did not report a HOME comparison for this start");
  if (indication !== "matched") return mk("REFUSE_MISMATCH", "the paired service sent an unrecognized HOME indication");
  return mk("PASS", "the paired service reports that the HOME it received at this start matches its signed target");
}

async function checkPairedWizard(bundle: ProvisioningInputsBundle, options: ProvisioningInputsPreflightOptions, send: typeof fetch, timeoutMs: number): Promise<ProvisioningPreflightRow[]> {
  const rawOrigin = asStr(bundle.wizard?.origin), wizardOrigin = rawOrigin ? parseOrigin(rawOrigin) : null;
  const providers = (st: ProvisioningPreflightStatus, msg: string) => [mkRow("wizard_providers", "storage_provider", st, msg), mkRow("wizard_providers", "speech_provider", st, msg)];
  // Without a Wizard origin there is no paired service to ask, so there is no row for it.
  const all = (st: ProvisioningPreflightStatus, msg: string) => [...providers(st, msg), ...(rawOrigin ? [mkRow("paired_service", "signed_home", st, msg)] : [])];
  if (options.serverOnly) {
    if (Object.hasOwn(bundle, "wizard") || options.cookieHeader || options.wizardCookie)
      return all("REFUSE_MISMATCH", "server-only check requires a bundle without Wizard inputs");
    return [];
  }
  const rawWizard = asObj(bundle.wizard);
  if (rawWizard && (Object.hasOwn(rawWizard, "cookieHeader") || Object.hasOwn(rawWizard, "wizardCookie"))) return all("REFUSE_MISMATCH", "cookie fields forbidden in evidence JSON");
  if (!wizardOrigin) return all("REFUSE_MISSING_EVIDENCE", "wizard origin is missing");
  const cookie = asStr(options.cookieHeader) ?? asStr(options.wizardCookie);
  if (cookie && !isHttpsOrLoopback(wizardOrigin)) return all("REFUSE_MISMATCH", "refusing to send wizard cookie over non-HTTPS non-loopback origin");
  let res: Response;
  try { res = await send(`${wizardOrigin}/api/web2/state`, { method: "GET", redirect: "manual", headers: { accept: "application/json", ...(cookie ? { cookie } : {}) }, signal: AbortSignal.timeout(timeoutMs) }); }
  catch { return all("REFUSE_UNREACHABLE", "wizard /api/web2/state unreachable"); }
  if (res.status !== 200) { await res.body?.cancel().catch(() => {}); return all(res.status === 401 || res.status === 403 ? "REFUSE_MISSING_EVIDENCE" : "REFUSE_UNREACHABLE", `wizard /api/web2/state returned HTTP ${res.status}`); }
  const home = evalServiceHome(res.headers.get("x-pirate-service-home"));
  let view: Record<string, unknown> | undefined;
  try { view = asObj(asObj(await readBoundedJson(res))?.view); } catch { view = undefined; }
  if (!view) return [...providers("REFUSE_MISSING_EVIDENCE", "wizard state missing view object"), home];
  return [evalProviderView("storage_provider", "mediaStorage", asObj(view.mediaStorage), true), evalProviderView("speech_provider", "speechCredential", asObj(view.speechCredential), false), home];
}

async function rpcCall(send: typeof fetch, rpcUrl: string, id: number, method: "eth_chainId" | "eth_getBlockByNumber", params: readonly unknown[], timeoutMs: number): Promise<unknown> {
  const res = await send(rpcUrl, {
    method: "POST", redirect: "manual", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status !== 200) { await res.body?.cancel().catch(() => {}); throw new Error(`rpc_http_${res.status}`); }
  const body = asObj(await readBoundedJson(res));
  if (!body || body.error !== undefined) throw new Error("rpc_error");
  return body.result;
}

async function checkRpc(
  bundle: ProvisioningInputsBundle, hostCfg: Record<string, unknown> | undefined, policyObj: Record<string, unknown> | undefined,
  deploymentObj: Record<string, unknown> | undefined, nowFn: () => number, sleepFn: (ms: number) => Promise<void>,
  pollIntervalMs: number, maxWaitMs: number, onWaitStart: ((line: string) => void) | undefined, send: typeof fetch, timeoutMs: number,
): Promise<ProvisioningPreflightRow[]> {
  const tag = bundle.rpc?.confirmation === "included" ? "latest" : "safe";
  const ageCheck = tag === "latest" ? "latest_block_age" : "safe_block_age";
  const rpcUrl = asStr(bundle.rpc?.url) ?? asStr(hostCfg?.rpcTransportUrl) ?? asStr(deploymentObj?.rpcUrl);
  const chainRes = resolveConsistentPosInt([["rpc.expectedChainId", bundle.rpc?.expectedChainId], ["deployment.chainId", deploymentObj?.chainId], ["policy.deployment.chainId", asObj(policyObj?.deployment)?.chainId]]);
  const ageRes = resolveConsistentPosInt([["rpc.maxSafeBlockAgeSeconds", bundle.rpc?.maxSafeBlockAgeSeconds], ["policy.maxSafeBlockAgeSeconds", policyObj?.maxSafeBlockAgeSeconds], ["deployment.freshness.maxSafeBlockAgeSeconds", asObj(deploymentObj?.freshness)?.maxSafeBlockAgeSeconds]]);
  const rows: ProvisioningPreflightRow[] = [];
  if (chainRes.status === "mismatch" || ageRes.status === "mismatch") {
    if (chainRes.status === "mismatch") rows.push(mkRow("rpc", "chain_id", "REFUSE_MISMATCH", chainRes.detail));
    else if (!rpcUrl || chainRes.status === "missing") rows.push(mkRow("rpc", "chain_id", "REFUSE_MISSING_EVIDENCE", "rpcUrl or expectedChainId is missing"));
    if (ageRes.status === "mismatch") rows.push(mkRow("rpc", ageCheck, "REFUSE_MISMATCH", ageRes.detail));
    else if (!rpcUrl || ageRes.status === "missing") rows.push(mkRow("rpc", ageCheck, "REFUSE_MISSING_EVIDENCE", "rpcUrl or maxSafeBlockAgeSeconds is missing"));
    return rows;
  }
  if (!rpcUrl || chainRes.status === "missing") rows.push(mkRow("rpc", "chain_id", "REFUSE_MISSING_EVIDENCE", "rpcUrl or expectedChainId is missing"));
  else {
    try {
      const res = await rpcCall(send, rpcUrl, 1, "eth_chainId", [], timeoutMs);
      if (typeof res !== "string" || !HEX_QTY.test(res)) rows.push(mkRow("rpc", "chain_id", "REFUSE_MISMATCH", "eth_chainId returned invalid hex quantity"));
      else {
        const got = Number(BigInt(res));
        rows.push(got === chainRes.value ? mkRow("rpc", "chain_id", "PASS", `chainId=${got}`) : mkRow("rpc", "chain_id", "REFUSE_MISMATCH", `eth_chainId=${got} disagrees with expected ${chainRes.value}`));
      }
    } catch { rows.push(mkRow("rpc", "chain_id", "REFUSE_UNREACHABLE", "RPC eth_chainId unreachable")); }
  }
  if (!rpcUrl || ageRes.status === "missing") rows.push(mkRow("rpc", ageCheck, "REFUSE_MISSING_EVIDENCE", "rpcUrl or maxSafeBlockAgeSeconds is missing"));
  else {
    const maxAge = ageRes.value, startMs = nowFn();
    let sleptMs = 0, waitNotified = false;
    try {
      for (;;) {
        const block = asObj(await rpcCall(send, rpcUrl, 2, "eth_getBlockByNumber", [tag, false], timeoutMs));
        const tsHex = asStr(block?.timestamp);
        if (!tsHex || !HEX_QTY.test(tsHex)) { rows.push(mkRow("rpc", ageCheck, "REFUSE_MISMATCH", `${tag} block missing valid timestamp`)); break; }
        const blockTs = Number(BigInt(tsHex)), curMs = nowFn(), nowSec = Math.floor(curMs / 1_000), ageSec = nowSec - blockTs;
        if (!Number.isSafeInteger(blockTs) || blockTs <= 0 || blockTs > nowSec + 60) { rows.push(mkRow("rpc", ageCheck, "REFUSE_MISMATCH", `${tag} block timestamp invalid or in future (${blockTs})`)); break; }
        const waitedMs = Math.max(0, curMs - startMs, sleptMs), waitedSec = Math.floor(waitedMs / 1_000);
        if (ageSec <= maxAge) { rows.push(mkRow("rpc", ageCheck, "PASS", waitedSec > 0 ? `${tag} block age ${ageSec}s <= ${maxAge}s (waited ${waitedSec}s)` : `${tag} block age ${ageSec}s <= ${maxAge}s`)); break; }
        const remainingMs = maxWaitMs - waitedMs;
        if (remainingMs <= 0) { rows.push(mkRow("rpc", ageCheck, "WAITING", `${tag} block still stale (age ${ageSec}s > ${maxAge}s) after waiting ${waitedSec}s; run again without fault`)); break; }
        if (!waitNotified) { waitNotified = true; onWaitStart?.(`Waiting for fresh ${tag} block (age ${ageSec}s > ${maxAge}s; polling every ${Math.max(1, Math.ceil(pollIntervalMs / 1_000))}s up to ${Math.max(1, Math.ceil(maxWaitMs / 1_000))}s)\n`); }
        const stepMs = Math.min(Math.max(1, pollIntervalMs), remainingMs);
        await sleepFn(stepMs);
        sleptMs += stepMs;
      }
    } catch { rows.push(mkRow("rpc", ageCheck, "REFUSE_UNREACHABLE", `RPC eth_getBlockByNumber(${tag}) unreachable`)); }
  }
  return rows;
}

async function checkDns(bundle: ProvisioningInputsBundle, hostCfg: Record<string, unknown> | undefined, bp: Record<string, unknown> | undefined, resolveDns: (hostname: string) => Promise<string[]>): Promise<ProvisioningPreflightRow[]> {
  let hostname = asStr(bundle.dns?.hostname);
  if (!hostname && asStr(bp?.origin)) {
    try { hostname = new URL(asStr(bp?.origin)!).hostname; } catch { hostname = undefined; }
  }
  const fallbackIp = asStr(asObj(hostCfg?.dns)?.serverIpv4);
  const rawExpected = Array.isArray(bundle.dns?.expectedIps)
    ? bundle.dns.expectedIps.map((v) => asStr(v)).filter((v): v is string => Boolean(v))
    : fallbackIp ? [fallbackIp] : [];
  const expectedIps = [...new Set(rawExpected.map((ip) => ip.toLowerCase()))];
  if (!hostname || expectedIps.length === 0) return [mkRow("dns", "host_resolution", "REFUSE_MISSING_EVIDENCE", "DNS hostname or expectedIps is missing")];
  if (asObj(asObj(bp?.ingress)?.tls)?.kind === "hns-primary") {
    const ingress = publicIngressFrom(bp?.ingress);
    const placement = requireCanonicalTrust(ingress);
    const match = placement && ingress.origin === "https://" + hostname && ingress.origin === bp?.origin &&
      placement.hostFingerprint === bp?.hostFingerprint && placement.ipv4 === fallbackIp &&
      expectedIps.length === 1 && expectedIps[0] === placement.ipv4;
    return [mkRow("dns", "host_resolution", match ? "PASS" : "REFUSE_MISMATCH",
      "Handshake placement must match setup. Only the registrar can approve public access.")];
  }
  let resolved: string[];
  try { resolved = [...new Set((await resolveDns(hostname)).map((ip) => ip.trim().toLowerCase()).filter(Boolean))]; } catch {
    return [mkRow("dns", "host_resolution", "REFUSE_UNREACHABLE", `DNS lookup failed for ${hostname}`)];
  }
  if (resolved.length === 0) return [mkRow("dns", "host_resolution", "REFUSE_MISSING_EVIDENCE", `no DNS records resolved for ${hostname}`)];
  const expSet = new Set(expectedIps);
  const resSet = new Set(resolved);
  const extraDns = resolved.filter((ip) => !expSet.has(ip));
  const extraExpected = expectedIps.filter((ip) => !resSet.has(ip));
  if (extraDns.length === 0 && extraExpected.length === 0) return [mkRow("dns", "host_resolution", "PASS", `${hostname} -> [${resolved.join(",")}]`)];
  const parts: string[] = [];
  if (extraDns.length > 0) parts.push(`DNS had extra address(es) [${extraDns.join(",")}]`);
  if (extraExpected.length > 0) parts.push(`expected host had extra address(es) [${extraExpected.join(",")}]`);
  return [mkRow("dns", "host_resolution", "REFUSE_MISMATCH", `${hostname}: ${parts.join("; ")}`)];
}

export async function evaluateProvisioningInputsPreflight(
  bundle: ProvisioningInputsBundle,
  options: ProvisioningInputsPreflightOptions = {},
): Promise<ProvisioningInputsPreflightReport> {
  const nowFn = options.now ?? (options.nowMs !== undefined ? () => options.nowMs! : () => Date.now()), initialNowMs = options.nowMs ?? nowFn();
  const sleepFn = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollIntervalMs = options.staleSafePollIntervalMs ?? WEB2_STALE_SAFE_POLL_INTERVAL_MS, maxWaitMs = options.staleSafeMaxWaitMs ?? WEB2_STALE_SAFE_MAX_WAIT_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const send: typeof fetch = options.fetch ?? ((resource, init) => globalThis.fetch(resource, init));
  const resolveDns = options.resolveDns ?? ((h: string) => resolveDnsBoth(h, options.dnsResolvers));
  const ltBundle = bundle.lifetimes ?? {}, hostCfg = asObj(ltBundle.hostProvisionConfig);
  const bp = asObj(ltBundle.bindingPolicy) ?? asObj(ltBundle.bindingPolicyBody) ?? asObj(hostCfg?.bindingPolicyBody);
  const wizardCfg = asObj(ltBundle.wizard) ?? asObj(hostCfg?.wizard);
  const policyObj = asObj(ltBundle.hostedEnrollmentPolicy) ?? asObj(wizardCfg?.policy), deploymentObj = asObj(ltBundle.deployment) ?? asObj(wizardCfg?.deployment);

  const [ltReport, signingRows, enrollRows, wizardRows, rpcRows, dnsRows] = await Promise.all([
    evaluateProvisioningLifetimes(ltBundle, { nowMs: initialNowMs, requireHostAdmission: true }),
    checkSigningHelper(bundle, hostCfg, send, timeoutMs),
    checkEnrollment(bundle, policyObj, send, timeoutMs),
    checkPairedWizard(bundle, options, send, timeoutMs),
    checkRpc(bundle, hostCfg, policyObj, deploymentObj, nowFn, sleepFn, pollIntervalMs, maxWaitMs, options.onWaitStart, send, timeoutMs),
    checkDns(bundle, hostCfg, bp, resolveDns),
  ]);

  // A DNS probe can name a different host. Check the exact application URI
  // from the binding policy whenever one is supplied.
  const hostname = asStr(bundle.dns?.hostname)?.toLowerCase().replace(/\.$/, "");
  const origin = bp?.origin ?? (hostname && "https://" + hostname);
  const rows: ProvisioningPreflightRow[] = [
    ...ltReport.windows.map((w) => mkRow("lifetimes", w.name, w.status, fmtWindowDetail(w))),
    mkRow("lifetimes", "max_safe_block_age_seconds", ltReport.maxSafeBlockAge.status, ltReport.maxSafeBlockAge.detail),
    ...ltReport.exemptions.map((e) => mkRow("lifetimes", e.name, e.status, e.detail)),
    ...signingRows, ...enrollRows, ...wizardRows, ...rpcRows, ...dnsRows,
  ];
  if (origin !== undefined) rows.push(typeof origin === "string" && supportsOrdinarySignIn(origin)
    ? mkRow("dns", "ordinary_sign_in", "PASS", "The community origin supports ordinary sign-in")
    : mkRow("dns", "ordinary_sign_in", "REFUSE_MISMATCH", "Members cannot sign in at this community origin"));
  const refusals = rows.filter((r) => r.status.startsWith("REFUSE_")), waiting = rows.filter((r) => r.status === "WAITING");
  const ok = refusals.length === 0 && waiting.length === 0;
  return { ok, exitCode: ok ? 0 : 1, evaluatedAtIso: new Date(initialNowMs).toISOString(), rows, refusals, waiting };
}

export function formatProvisioningInputsPreflightReport(report: ProvisioningInputsPreflightReport): string {
  const label = report.ok ? "PASS" : report.refusals.length > 0 ? "REFUSE" : "WAITING";
  return [
    `Web2 Provisioning Inputs Preflight (${label}) at ${report.evaluatedAtIso} | exitCode=${report.exitCode} | checks=${report.rows.length} | refusals=${report.refusals.length} | waiting=${report.waiting.length}`,
    "section | check | status | detail", ...report.rows.map((r) => `${r.section} | ${r.check} | ${r.status} | ${r.detail}`), "",
  ].join("\n");
}

export async function runWeb2ProvisioningPreflightCli(
  args: readonly string[],
  io: { stdout?: (line: string) => void; stderr?: (line: string) => void } = {},
  options: ProvisioningInputsPreflightOptions = {},
): Promise<{ ok: boolean; exitCode: 0 | 1; report?: ProvisioningInputsPreflightReport; error?: string }> {
  const out = io.stdout ?? ((s: string) => process.stdout.write(s)), err = io.stderr ?? ((s: string) => process.stderr.write(s));
  let bundleFile: string | undefined, serverOnly = false, jsonMode = false, nowMs = options.nowMs;
  try {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      if (flag === "--json") jsonMode = true;
      else if (flag === "--bundle" || flag === "--config") {
        bundleFile = args[++i]; if (!bundleFile || bundleFile.startsWith("--")) throw new Error("web2_provisioning_preflight_cli_args_invalid");
      } else if (flag === "--server-only") {
        serverOnly = true;
      } else if (flag === "--now-ms") {
        const raw = args[++i];
        if (!raw || !/^[1-9][0-9]*$/.test(raw)) throw new Error("web2_provisioning_preflight_cli_args_invalid");
        nowMs = Number(raw); if (!Number.isSafeInteger(nowMs) || nowMs < MIN_EPOCH_MS) throw new Error("web2_provisioning_preflight_cli_args_invalid");
      } else throw new Error("web2_provisioning_preflight_cli_args_invalid");
    }
    if (!bundleFile) throw new Error("web2_provisioning_preflight_cli_args_invalid");
    const obj = asObj(JSON.parse(await readFile(bundleFile, "utf8")) as unknown);
    if (!obj) throw new Error("web2_provisioning_preflight_bundle_invalid");
    const report = await evaluateProvisioningInputsPreflight(obj as ProvisioningInputsBundle, {
      ...options, onWaitStart: options.onWaitStart ?? err, ...(nowMs === undefined ? {} : { nowMs }), serverOnly,
    });
    if (serverOnly) err("Server checks only. The paired Wizard checks storage, speech and signed HOME before approval 1.\n");
    out(jsonMode ? JSON.stringify(report, null, 2) + "\n" : formatProvisioningInputsPreflightReport(report));
    return { ok: report.ok, exitCode: report.exitCode, report };
  } catch (e) {
    const code = e instanceof Error && SAFE_CODE.test(e.message) ? e.message : "web2_provisioning_preflight_failed";
    err(JSON.stringify({ error: code }) + "\n");
    return { ok: false, exitCode: 1, error: code };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outcome = await runWeb2ProvisioningPreflightCli(process.argv.slice(2));
  process.exitCode = outcome.exitCode;
}
