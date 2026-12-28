// Single-run custodian HNS DNSSEC proof gatherer and in-process verifier.
// Anchors Handshake node state (node, height, best block hash, block header,
// name state, resource), originates the challenge nonce and both timestamps
// from the local clock, collects authoritative DNSKEY/TXT/RRSIG records
// directly, and runs G3 verification within the 300-second challenge window.
// Zero side effects on import; unwired until independently reviewed.
import { createHash, randomBytes } from "node:crypto";
import {
  deriveCustodyChallengeDnskey,
  MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS,
  verifyCommittedUpdateDiff,
  verifyNonExportCustodyProof,
  type CommittedUpdateDiffInput,
  type CustodyChallengeMarker,
  type CustodyRrsigInput,
  type HsdResource,
  type HsdResourceRecord,
  type VerifyCustodyProofInput,
} from "../../packages/community-names/hns-custody-verifier.ts";
import type { DnskeyRecord, DsRecord } from "../../packages/community-names/hns-ds-lifecycle.ts";
import {
  HNS_CUSTODY_PDNS_DIRECT_DNSKEY_REQUIRED,
  HNS_CUSTODY_PDNS_TIMEOUT,
  HNS_CUSTODY_PDNS_ZONE_SERIAL_ZERO,
} from "../../packages/community-names/hns-entrance-records.ts";
import {
  DNS_TYPE_CODES,
  queryDnsTcp,
  queryDnsUdp,
  type DnsQueryResult,
  type DnsWireQueryOptions,
  type ParsedDnsRecord,
  type ParsedRrsig,
} from "../../packages/community-names/hns-regtest-dns.ts";

const STRICT_ROOT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const STRICT_NONCE_HEX_RE = /^[0-9a-f]{48}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const KNOWN_NAME_STATES = new Set(["NONE", "OPENING", "BIDDING", "REVEAL", "CLOSED", "REVOKED", "LOCKED"]);
const KNOWN_RCODES = new Set(["NOERROR", "FORMERR", "SERVFAIL", "NXDOMAIN", "NOTIMP", "REFUSED"]);
const KNOWN_VERIFICATION_REASONS = new Set([
  "invalid_hsd_resource",
  "malformed_hsd_record",
  "unexpected_glue_record",
  "unexpected_evm_record",
  "malformed_ns_record",
  "malformed_txt_record",
  "malformed_ds_record",
  "unexpected_hsd_record_type",
  "invalid_expected_ns_targets",
  "unexpected_ns_targets",
  "invalid_mode",
  "invalid_custody_root",
  "invalid_issued_at_seconds",
  "invalid_now_seconds",
  "invalid_challenge_nonce",
  "challenge_issued_in_future",
  "challenge_expired",
  "empty_dnskey_rrset",
  "malformed_dnskey_record",
  "missing_challenge_marker_dnskey",
  "no_eligible_ksk",
  "missing_dnskey_rrsig",
  "dnskey_rrsig_invalid",
  "custody_txt_nonce_mismatch",
  "missing_custody_txt_rrsig",
  "custody_txt_rrsig_invalid",
  "custody_txt_nxdomain",
  "missing_anchored_ds",
  "unsupported_anchored_ds_digest_type",
  "incomplete_anchored_ds_digest_types",
  "anchored_ds_mismatch",
  "missing_replacement_dnskey",
  "invalid_replacement_dnskey",
  "replacement_dnskey_not_verified_ksk",
  "replacement_keytag_not_distinct",
  "replacement_ds_not_distinct",
  "invalid_sibling_before",
  "invalid_sibling_after",
  "after_candidate_mismatch",
  "ns_records_drifted",
  "txt_records_drifted",
  "non_ds_order_drifted",
  "sibling_resource_drifted",
  "verification_failed",
]);
const MAX_ERROR_REASONS = 8;
const MAX_TIP_RETRIES = 3;
const MAX_POLL_ATTEMPTS = 30;
const MAX_POLL_INTERVAL_MS = 60_000;
const MAX_HSD_RESPONSE_BYTES = 1_048_576;
const DEFAULT_HSD_TIMEOUT_MS = 15_000;
const DEFAULT_DNS_TIMEOUT_MS = 4_000;
const MIN_MAIN_SYNC_PROGRESS = 0.9999;

export interface HnsTrustedNodeConfig {
  nodeUrl: string;
  expectedNetwork: "main" | "regtest";
  authCredential?: string;
  providerName?: string;
  timeoutMs?: number;
  useSafeTree?: boolean;
  maxBlockHeaderAgeSeconds?: number;
  clock?: () => number;
  fetcher?: typeof fetch;
}

export interface HnsCustodyDnsAuthority {
  host: string;
  port: number;
  timeoutMs?: number;
  queryDns?: (options: DnsWireQueryOptions) => Promise<DnsQueryResult>;
}

export interface HnsNodeAnchor {
  nodeOrigin: string;
  provider: string;
  network: "main" | "regtest";
  safeRead: boolean;
  chainHeight: number;
  bestBlockHash: string;
  blockTimeSeconds: number;
  nameState: string;
  synced: boolean;
  resourceSha256: string;
}

export interface HnsCustodyPollConfig {
  maxAttempts?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface HnsCustodyPublishTarget {
  mode: "retain" | "replace";
  root: string;
  expectedNsTargets: string[];
  anchoredDs: DsRecord[];
}

export interface HnsCustodyGatherInput {
  mode: "retain" | "replace";
  root: string;
  expectedNsTargets: readonly string[];
  hsdNode: HnsTrustedNodeConfig;
  dnsAuthority: HnsCustodyDnsAuthority;
  publishChallenge: (
    challenge: CustodyChallengeMarker,
    anchor: HnsNodeAnchor,
    target?: HnsCustodyPublishTarget,
  ) => Promise<void>;
  replacementDnskey?: DnskeyRecord | string;
  clock?: () => number;
  generateNonceHex?: () => string;
  maxChallengeWindowSeconds?: number;
  poll?: HnsCustodyPollConfig;
}

export interface HnsCustodyAnchoredProof {
  mode: "hsd_anchored_proof";
  root: string;
  branch: "retain" | "replace";
  hsdAnchor: HnsNodeAnchor;
  dnsAuthority: { host: string; port: number };
  transportsVerified: Array<"udp" | "tcp" | "injected">;
  issuedAtSeconds: number;
  observedAtSeconds: number;
  challengeWindowSeconds: number;
  nonceHex: string;
  verifiedKskKeyTag: number;
  verifiedTxtSignerKeyTag: number;
  anchoredDs: DsRecord[];
  replacementDs?: DsRecord[];
  updateRequired: boolean;
  candidateResource?: HsdResource;
  candidateResourceSha256?: string;
  proofInputSha256: string;
  proofInput: VerifyCustodyProofInput;
  proofSha256: string;
}

function mapVerificationReasons(raw: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const item of raw) {
    let mapped = "verification_failed";
    if (
      item.startsWith("unexpected_hsd_record_type:") ||
      item.startsWith("before_unexpected_hsd_record_type:") ||
      item.startsWith("candidate_unexpected_hsd_record_type:") ||
      item.startsWith("after_unexpected_hsd_record_type:")
    ) {
      mapped = "unexpected_hsd_record_type";
    } else if (KNOWN_VERIFICATION_REASONS.has(item)) {
      mapped = item;
    } else {
      for (const prefix of ["before_", "candidate_", "after_"]) {
        if (item.startsWith(prefix) && KNOWN_VERIFICATION_REASONS.has(item.slice(prefix.length))) {
          mapped = item;
          break;
        }
      }
    }
    unique.add(mapped);
    if (unique.size >= MAX_ERROR_REASONS) break;
  }
  return Array.from(unique);
}

export class HnsCustodyGatherError extends Error {
  readonly code: string;
  readonly reasons: string[];
  constructor(code: string, reasons: readonly string[] = []) {
    const deduped = Array.from(new Set(reasons)).slice(0, MAX_ERROR_REASONS);
    super(deduped.length > 0 ? `${code}: ${deduped.join(", ")}` : code);
    this.name = "HnsCustodyGatherError";
    this.code = code;
    this.reasons = deduped;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function normalizeRoot(raw: string): string {
  if (typeof raw !== "string") throw new HnsCustodyGatherError("hns_custody_root_invalid");
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!STRICT_ROOT_RE.test(trimmed)) throw new HnsCustodyGatherError("hns_custody_root_invalid");
  return trimmed;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

export function parseTrustedHsdNodeUrl(raw: string): URL {
  if (typeof raw !== "string" || raw.trim() !== raw || raw.length === 0 || raw.includes("?") || raw.includes("#")) {
    throw new HnsCustodyGatherError("hns_custody_hsd_url_invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HnsCustodyGatherError("hns_custody_hsd_url_invalid");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new HnsCustodyGatherError("hns_custody_hsd_url_invalid");
  }
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return parsed;
  throw new HnsCustodyGatherError("hns_custody_hsd_url_invalid");
}

function readLocalClock(clock: () => number): number {
  const value = clock();
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new HnsCustodyGatherError("hns_custody_clock_invalid");
  }
  return value;
}

async function readBoundedText(response: Response, maxBytes: number, method: string): Promise<string> {
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new HnsCustodyGatherError("hns_custody_hsd_response_too_large", [method]);
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(merged);
  }
  const buf = new Uint8Array(await response.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new HnsCustodyGatherError("hns_custody_hsd_response_too_large", [method]);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(buf);
}

async function hsdRpcCall<T>(
  url: URL,
  config: HnsTrustedNodeConfig,
  method: string,
  params: readonly unknown[] = [],
): Promise<T> {
  const fetcher = config.fetcher ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_HSD_TIMEOUT_MS;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.authCredential && config.authCredential.length > 0) {
    headers.authorization = `Basic ${Buffer.from(`x:${config.authCredential}`).toString("base64")}`;
  }
  let response: Response;
  try {
    response = await fetcher(url.href, {
      method: "POST",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ method, params }),
    });
  } catch {
    throw new HnsCustodyGatherError("hns_custody_hsd_unreachable", [method]);
  }
  if (!response.ok) {
    throw new HnsCustodyGatherError("hns_custody_hsd_http_error", [method, `status_${response.status}`]);
  }
  let text: string;
  try {
    text = await readBoundedText(response, MAX_HSD_RESPONSE_BYTES, method);
  } catch (err) {
    if (err instanceof HnsCustodyGatherError) throw err;
    throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", [method]);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", [method]);
  }
  if (!isRecord(body)) throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", [method]);
  if (body.error !== undefined && body.error !== null) {
    throw new HnsCustodyGatherError("hns_custody_hsd_rpc_error", [method]);
  }
  return body.result as T;
}

function parseChainInfo(raw: unknown, expectedNetwork: "main" | "regtest") {
  if (!isRecord(raw)) throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", ["getblockchaininfo"]);
  if (raw.chain !== expectedNetwork) {
    throw new HnsCustodyGatherError("hns_custody_hsd_network_mismatch", [`expected_${expectedNetwork}`]);
  }
  if (typeof raw.blocks !== "number" || !Number.isSafeInteger(raw.blocks) || raw.blocks <= 0) {
    throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", ["invalid_blocks"]);
  }
  if (typeof raw.bestblockhash !== "string" || !HEX_64_RE.test(raw.bestblockhash.toLowerCase())) {
    throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", ["invalid_bestblockhash"]);
  }
  if (raw.initialblockdownload === true) {
    throw new HnsCustodyGatherError("hns_custody_hsd_not_synced");
  }
  const hasProgress = raw.verificationprogress !== undefined;
  const progressValid =
    typeof raw.verificationprogress === "number" &&
    Number.isFinite(raw.verificationprogress) &&
    raw.verificationprogress >= 0 &&
    raw.verificationprogress <= 1;
  if (hasProgress && !progressValid) {
    throw new HnsCustodyGatherError("hns_custody_hsd_not_synced");
  }
  if (expectedNetwork === "main") {
    if (!hasProgress || (raw.verificationprogress as number) < MIN_MAIN_SYNC_PROGRESS) {
      throw new HnsCustodyGatherError("hns_custody_hsd_not_synced");
    }
  }
  return { chain: expectedNetwork, blocks: raw.blocks, bestblockhash: raw.bestblockhash.toLowerCase(), synced: true };
}

function parseBlockHeader(raw: unknown): { hash: string; height: number; time: number } {
  if (!isRecord(raw)) throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", ["getblockheader"]);
  if (typeof raw.hash !== "string" || !HEX_64_RE.test(raw.hash.toLowerCase())) {
    throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", ["invalid_header_hash"]);
  }
  if (typeof raw.height !== "number" || !Number.isSafeInteger(raw.height) || raw.height <= 0) {
    throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", ["invalid_header_height"]);
  }
  if (typeof raw.time !== "number" || !Number.isSafeInteger(raw.time) || raw.time <= 0) {
    throw new HnsCustodyGatherError("hns_custody_hsd_invalid_response", ["invalid_header_time"]);
  }
  return { hash: raw.hash.toLowerCase(), height: raw.height, time: raw.time };
}

function resolveSafeReadFlag(config: HnsTrustedNodeConfig): boolean {
  if (config.expectedNetwork === "main") {
    if (config.useSafeTree === false) {
      throw new HnsCustodyGatherError("hns_custody_hsd_safe_tree_required");
    }
    return true;
  }
  return config.useSafeTree === true;
}

function assertHeaderFreshness(config: HnsTrustedNodeConfig, headerTimeSeconds: number): void {
  if (config.maxBlockHeaderAgeSeconds === undefined) return;
  const maxAge = config.maxBlockHeaderAgeSeconds;
  if (typeof maxAge !== "number" || !Number.isSafeInteger(maxAge) || maxAge < 1 || maxAge > 86_400) {
    throw new HnsCustodyGatherError("hns_custody_hsd_header_age_invalid");
  }
  const nowSeconds = readLocalClock(config.clock ?? (() => Math.floor(Date.now() / 1000)));
  if (nowSeconds - headerTimeSeconds > maxAge || headerTimeSeconds > nowSeconds + 7_200) {
    throw new HnsCustodyGatherError("hns_custody_hsd_header_stale");
  }
}

// Distinguish an explicit safe-tree absence from a malformed RPC reply.
// Keep the existing custody refusal and reasons for both.
export class HnsNameAbsent extends HnsCustodyGatherError {}

function buildAnchorFromSnapshot(
  url: URL,
  config: HnsTrustedNodeConfig,
  safeRead: boolean,
  chain: { chain: "main" | "regtest"; blocks: number; bestblockhash: string; synced: boolean },
  header: { time: number },
  nameInfo: unknown,
  resourceRaw: unknown,
): { anchor: HnsNodeAnchor; resource: HsdResource } {
  const rawState =
    isRecord(nameInfo) && isRecord(nameInfo.info) && typeof nameInfo.info.state === "string"
      ? nameInfo.info.state
      : "NONE";
  const nameState = KNOWN_NAME_STATES.has(rawState) ? rawState : "UNKNOWN";
  if (isRecord(nameInfo) && nameInfo.info === null)
    throw new HnsNameAbsent("hns_custody_name_not_closed", [nameState]);
  if (nameState !== "CLOSED") throw new HnsCustodyGatherError("hns_custody_name_not_closed", [nameState]);
  if (!isRecord(resourceRaw) || !Array.isArray(resourceRaw.records)) {
    throw new HnsCustodyGatherError("hns_custody_hsd_resource_missing");
  }
  const resource: HsdResource = structuredClone({ records: resourceRaw.records as HsdResourceRecord[] });
  const anchor: HnsNodeAnchor = {
    nodeOrigin: url.origin,
    provider: config.providerName ?? `hsd_json_rpc:${url.origin}`,
    network: chain.chain,
    safeRead,
    chainHeight: chain.blocks,
    bestBlockHash: chain.bestblockhash,
    blockTimeSeconds: header.time,
    nameState,
    synced: chain.synced,
    resourceSha256: sha256Canonical(resource),
  };
  return { anchor, resource };
}

export async function readTrustedHsdAnchor(
  config: HnsTrustedNodeConfig,
  rawRoot: string,
): Promise<{ anchor: HnsNodeAnchor; resource: HsdResource }> {
  const root = normalizeRoot(rawRoot);
  const url = parseTrustedHsdNodeUrl(config.nodeUrl);
  if (config.expectedNetwork !== "main" && config.expectedNetwork !== "regtest") {
    throw new HnsCustodyGatherError("hns_custody_hsd_network_invalid");
  }
  const safeRead = resolveSafeReadFlag(config);
  for (let attempt = 0; attempt < MAX_TIP_RETRIES; attempt += 1) {
    const before = parseChainInfo(await hsdRpcCall<unknown>(url, config, "getblockchaininfo"), config.expectedNetwork);
    const header = parseBlockHeader(
      await hsdRpcCall<unknown>(url, config, "getblockheader", [before.bestblockhash, true]),
    );
    const nameInfo = await hsdRpcCall<unknown>(url, config, "getnameinfo", [root, safeRead]);
    const resourceRaw = await hsdRpcCall<unknown>(url, config, "getnameresource", [root, safeRead]);
    const after = parseChainInfo(await hsdRpcCall<unknown>(url, config, "getblockchaininfo"), config.expectedNetwork);
    if (
      before.blocks !== after.blocks ||
      before.bestblockhash !== after.bestblockhash ||
      header.hash !== before.bestblockhash ||
      header.height !== before.blocks
    ) {
      continue;
    }
    assertHeaderFreshness(config, header.time);
    return buildAnchorFromSnapshot(url, config, safeRead, after, header, nameInfo, resourceRaw);
  }
  throw new HnsCustodyGatherError("hns_custody_hsd_tip_changed");
}

export async function readTrustedHsdPairSnapshot(
  config: HnsTrustedNodeConfig,
  rawRoot: string,
  rawSiblingRoot: string,
): Promise<{
  target: { anchor: HnsNodeAnchor; resource: HsdResource };
  sibling: { anchor: HnsNodeAnchor; resource: HsdResource };
}> {
  const root = normalizeRoot(rawRoot);
  const siblingRoot = normalizeRoot(rawSiblingRoot);
  if (siblingRoot === root) throw new HnsCustodyGatherError("hns_custody_sibling_root_invalid");
  const url = parseTrustedHsdNodeUrl(config.nodeUrl);
  if (config.expectedNetwork !== "main" && config.expectedNetwork !== "regtest") {
    throw new HnsCustodyGatherError("hns_custody_hsd_network_invalid");
  }
  const safeRead = resolveSafeReadFlag(config);
  for (let attempt = 0; attempt < MAX_TIP_RETRIES; attempt += 1) {
    const before = parseChainInfo(await hsdRpcCall<unknown>(url, config, "getblockchaininfo"), config.expectedNetwork);
    const header = parseBlockHeader(
      await hsdRpcCall<unknown>(url, config, "getblockheader", [before.bestblockhash, true]),
    );
    const targetInfo = await hsdRpcCall<unknown>(url, config, "getnameinfo", [root, safeRead]);
    const targetRes = await hsdRpcCall<unknown>(url, config, "getnameresource", [root, safeRead]);
    const siblingInfo = await hsdRpcCall<unknown>(url, config, "getnameinfo", [siblingRoot, safeRead]);
    const siblingRes = await hsdRpcCall<unknown>(url, config, "getnameresource", [siblingRoot, safeRead]);
    const after = parseChainInfo(await hsdRpcCall<unknown>(url, config, "getblockchaininfo"), config.expectedNetwork);
    if (
      before.blocks !== after.blocks ||
      before.bestblockhash !== after.bestblockhash ||
      header.hash !== before.bestblockhash ||
      header.height !== before.blocks
    ) {
      continue;
    }
    assertHeaderFreshness(config, header.time);
    return {
      target: buildAnchorFromSnapshot(url, config, safeRead, after, header, targetInfo, targetRes),
      sibling: buildAnchorFromSnapshot(url, config, safeRead, after, header, siblingInfo, siblingRes),
    };
  }
  throw new HnsCustodyGatherError("hns_custody_hsd_tip_changed");
}

function validateAuthoritativeResponse(
  response: DnsQueryResult,
  type: "DNSKEY" | "TXT",
  allowNxdomain: boolean,
  allowTruncated: boolean,
): { response: DnsQueryResult; truncated: boolean } {
  if (response.tc) {
    if (allowTruncated) return { response, truncated: true };
    throw new HnsCustodyGatherError("hns_custody_dns_truncated", [type.toLowerCase()]);
  }
  const safeRcode = KNOWN_RCODES.has(response.rcode) ? response.rcode : "OTHER";
  if (safeRcode !== "NOERROR" && !(allowNxdomain && safeRcode === "NXDOMAIN")) {
    throw new HnsCustodyGatherError("hns_custody_dns_query_failed", [type.toLowerCase(), safeRcode.toLowerCase()]);
  }
  if (!response.aa) throw new HnsCustodyGatherError("hns_custody_dns_not_authoritative", [type.toLowerCase()]);
  return { response, truncated: false };
}

async function queryAuthoritativeOnTransport(
  authority: HnsCustodyDnsAuthority,
  name: string,
  type: "DNSKEY" | "TXT",
  transport: "udp" | "tcp" | "injected",
  allowNxdomain = false,
): Promise<{ response: DnsQueryResult; truncated: boolean }> {
  const options: DnsWireQueryOptions = {
    host: authority.host,
    port: authority.port,
    name,
    type,
    rd: false,
    dnssecOk: true,
    timeoutMs: authority.timeoutMs ?? DEFAULT_DNS_TIMEOUT_MS,
  };
  let response: DnsQueryResult;
  try {
    if (transport === "injected") {
      if (!authority.queryDns) throw new Error("missing_query_dns");
      response = await authority.queryDns(options);
    } else if (transport === "udp") {
      response = await queryDnsUdp(options);
    } else {
      response = await queryDnsTcp(options);
    }
  } catch {
    throw new HnsCustodyGatherError("hns_custody_dns_transport_failed", [type.toLowerCase()]);
  }
  return validateAuthoritativeResponse(response, type, allowNxdomain, transport === "udp");
}

function buildProofInputFromResponses(params: {
  mode: "retain" | "replace";
  root: string;
  rootFqdn: string;
  txtOwner: string;
  issuedAtSeconds: number;
  observedAtSeconds: number;
  nonceHex: string;
  expectedNsTargets: readonly string[];
  resource: HsdResource;
  replacementDnskey?: DnskeyRecord | string;
  dnskeyRes: DnsQueryResult;
  txtRes: DnsQueryResult;
}): VerifyCustodyProofInput {
  const dnskeys = params.dnskeyRes.answers
    .filter((r) => r.type === DNS_TYPE_CODES.DNSKEY && r.name.toLowerCase() === params.rootFqdn && isDecodedDnskey(r.decoded))
    .map((r) => r.decoded as DnskeyRecord);
  const dnskeyRrsigs = extractRrsigs(params.dnskeyRes.answers, params.rootFqdn, DNS_TYPE_CODES.DNSKEY);
  const custodyTxtRecords = params.txtRes.answers
    .filter(
      (r) =>
        r.type === DNS_TYPE_CODES.TXT &&
        r.name.toLowerCase() === params.txtOwner.toLowerCase() &&
        Array.isArray(r.decoded) &&
        r.decoded.every((p) => typeof p === "string"),
    )
    .map((r) => r.decoded as string[]);
  const custodyTxtRrsigs = extractRrsigs(params.txtRes.answers, params.txtOwner, DNS_TYPE_CODES.TXT);
  return {
    mode: params.mode,
    root: params.root,
    issuedAtSeconds: params.issuedAtSeconds,
    nowSeconds: params.observedAtSeconds,
    nonceHex: params.nonceHex,
    expectedNsTargets: [...params.expectedNsTargets],
    before: structuredClone(params.resource),
    dnskeys,
    dnskeyRrsigs,
    custodyTxtRecords,
    custodyTxtRrsigs,
    ...(params.replacementDnskey !== undefined ? { replacementDnskey: params.replacementDnskey } : {}),
  };
}

function isDecodedDnskey(v: unknown): v is DnskeyRecord {
  return (
    isRecord(v) &&
    typeof v.flags === "number" &&
    typeof v.protocol === "number" &&
    typeof v.algorithm === "number" &&
    typeof v.publicKeyBase64 === "string"
  );
}

function isDecodedRrsig(v: unknown): v is ParsedRrsig {
  return (
    isRecord(v) &&
    typeof v.typeCovered === "number" &&
    typeof v.algorithm === "number" &&
    typeof v.labels === "number" &&
    typeof v.originalTtl === "number" &&
    typeof v.expiration === "number" &&
    typeof v.inception === "number" &&
    typeof v.keyTag === "number" &&
    typeof v.signerName === "string" &&
    v.signature instanceof Uint8Array
  );
}

function extractRrsigs(records: readonly ParsedDnsRecord[], expectedOwner: string, typeCovered: number): CustodyRrsigInput[] {
  const owner = expectedOwner.toLowerCase();
  const out: CustodyRrsigInput[] = [];
  for (const rec of records) {
    if (rec.type !== DNS_TYPE_CODES.RRSIG || rec.name.toLowerCase() !== owner) continue;
    if (!isDecodedRrsig(rec.decoded) || rec.decoded.typeCovered !== typeCovered) continue;
    out.push({
      typeCovered: rec.decoded.typeCovered,
      algorithm: rec.decoded.algorithm,
      labels: rec.decoded.labels,
      originalTtl: rec.decoded.originalTtl,
      expiration: rec.decoded.expiration,
      inception: rec.decoded.inception,
      keyTag: rec.decoded.keyTag,
      signerName: rec.decoded.signerName,
      signatureBase64: Buffer.from(rec.decoded.signature).toString("base64"),
    });
  }
  return out;
}

function normalizeNsFqdn(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, "");
  return trimmed.length > 0 ? `${trimmed}.` : "";
}

function precheckBeforeResourceForPublish(
  resource: HsdResource,
  expectedNsTargets: readonly string[],
  mode: "retain" | "replace",
): { nsTargets: string[]; anchoredDs: DsRecord[] } {
  const reasons: string[] = [];
  const nsTargets: string[] = [];
  const anchoredDs: DsRecord[] = [];
  if (!resource || typeof resource !== "object" || !Array.isArray(resource.records)) {
    throw new HnsCustodyGatherError("hns_custody_verification_failed", ["invalid_hsd_resource"]);
  }
  const hasEvm = (value: unknown): boolean => {
    if (typeof value === "string") return /_evm/i.test(value);
    if (Array.isArray(value)) return value.some(hasEvm);
    if (value !== null && typeof value === "object") {
      return Object.entries(value as Record<string, unknown>).some(([k, v]) => /_evm/i.test(k) || hasEvm(v));
    }
    return false;
  };
  for (const rec of resource.records) {
    if (!rec || typeof rec !== "object" || typeof rec.type !== "string") {
      reasons.push("malformed_hsd_record");
      continue;
    }
    if (rec.type === "GLUE4" || rec.type === "GLUE6") {
      reasons.push("unexpected_glue_record");
      continue;
    }
    if (hasEvm(rec)) {
      reasons.push("unexpected_evm_record");
      continue;
    }
    if (rec.type === "NS") {
      const ns = (rec as { ns?: unknown }).ns;
      const norm = typeof ns === "string" ? normalizeNsFqdn(ns) : "";
      if (norm.length === 0) {
        reasons.push("malformed_ns_record");
        continue;
      }
      nsTargets.push(norm);
    } else if (rec.type === "TXT") {
      const txt = (rec as { txt?: unknown }).txt;
      if (!Array.isArray(txt) || !txt.every((s) => typeof s === "string")) {
        reasons.push("malformed_txt_record");
      }
    } else if (rec.type === "DS") {
      const ds = rec as { keyTag?: unknown; algorithm?: unknown; digestType?: unknown; digest?: unknown };
      const digest = typeof ds.digest === "string" ? ds.digest.toLowerCase() : "";
      const validHex = /^[0-9a-f]+$/.test(digest) && digest.length % 2 === 0;
      const validLen =
        (ds.digestType === 2 && digest.length === 64) ||
        (ds.digestType === 4 && digest.length === 96) ||
        (ds.digestType !== 2 && ds.digestType !== 4 && digest.length > 0);
      if (
        typeof ds.keyTag !== "number" || !Number.isSafeInteger(ds.keyTag) || ds.keyTag < 0 || ds.keyTag > 65535 ||
        typeof ds.algorithm !== "number" || !Number.isSafeInteger(ds.algorithm) || ds.algorithm < 0 || ds.algorithm > 255 ||
        typeof ds.digestType !== "number" || !Number.isSafeInteger(ds.digestType) || ds.digestType < 0 || ds.digestType > 255 ||
        !validHex || !validLen
      ) {
        reasons.push("malformed_ds_record");
        continue;
      }
      anchoredDs.push({ keyTag: ds.keyTag, algorithm: ds.algorithm, digestType: ds.digestType, digest });
    } else {
      reasons.push(`unexpected_hsd_record_type:${rec.type}`);
    }
  }
  const normalizedExpected = expectedNsTargets.map((n) => normalizeNsFqdn(n)).filter((v) => v.length > 0);
  if (normalizedExpected.length === 0 || normalizedExpected.length !== expectedNsTargets.length) {
    reasons.push("invalid_expected_ns_targets");
  } else {
    const actualSorted = [...nsTargets].sort();
    const expectedSorted = [...normalizedExpected].sort();
    if (actualSorted.length !== expectedSorted.length || actualSorted.some((v, i) => v !== expectedSorted[i])) {
      reasons.push("unexpected_ns_targets");
    }
  }
  if (mode === "retain") {
    if (anchoredDs.length === 0) {
      reasons.push("missing_anchored_ds");
    } else {
      if (anchoredDs.some((ds) => ds.digestType !== 2 && ds.digestType !== 4)) {
        reasons.push("unsupported_anchored_ds_digest_type");
      }
      if (!anchoredDs.some((ds) => ds.digestType === 2) || !anchoredDs.some((ds) => ds.digestType === 4)) {
        reasons.push("incomplete_anchored_ds_digest_types");
      }
    }
  }
  if (reasons.length > 0) {
    throw new HnsCustodyGatherError("hns_custody_verification_failed", mapVerificationReasons(reasons));
  }
  return { nsTargets: normalizedExpected, anchoredDs };
}

async function gatherAndVerifyHnsCustodyProofInternal(
  input: HnsCustodyGatherInput,
  trustedBefore: { anchor: HnsNodeAnchor; resource: HsdResource },
): Promise<HnsCustodyAnchoredProof> {
  const root = normalizeRoot(input.root);
  if (!Array.isArray(input.expectedNsTargets) || input.expectedNsTargets.length === 0) {
    throw new HnsCustodyGatherError("hns_custody_expected_ns_required");
  }
  if (
    typeof input.dnsAuthority?.host !== "string" ||
    input.dnsAuthority.host.trim().length === 0 ||
    !Number.isSafeInteger(input.dnsAuthority.port) ||
    input.dnsAuthority.port < 1 ||
    input.dnsAuthority.port > 65535
  ) {
    throw new HnsCustodyGatherError("hns_custody_dns_authority_invalid");
  }
  const maxWindow = input.maxChallengeWindowSeconds ?? MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS;
  if (typeof maxWindow !== "number" || !Number.isSafeInteger(maxWindow) || maxWindow < 1 || maxWindow > MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS) {
    throw new HnsCustodyGatherError("hns_custody_window_invalid");
  }
  const maxAttempts = input.poll?.maxAttempts ?? 1;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_POLL_ATTEMPTS) {
    throw new HnsCustodyGatherError("hns_custody_poll_invalid");
  }
  const intervalMs = input.poll?.intervalMs ?? 1_000;
  if (typeof intervalMs !== "number" || !Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > MAX_POLL_INTERVAL_MS) {
    throw new HnsCustodyGatherError("hns_custody_poll_invalid");
  }
  const sleep = input.poll?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  const generateNonceHex = input.generateNonceHex ?? (() => randomBytes(24).toString("hex"));

  const anchor = structuredClone(trustedBefore.anchor);
  const resource = structuredClone(trustedBefore.resource);
  const prechecked = precheckBeforeResourceForPublish(resource, input.expectedNsTargets, input.mode);
  const issuedAtSeconds = readLocalClock(clock);
  const nonceHex = generateNonceHex();
  if (typeof nonceHex !== "string" || !STRICT_NONCE_HEX_RE.test(nonceHex)) {
    throw new HnsCustodyGatherError("hns_custody_nonce_invalid");
  }
  const challenge = deriveCustodyChallengeDnskey({ root, issuedAtSeconds, nonceHex });
  const publishTarget: HnsCustodyPublishTarget = {
    mode: input.mode,
    root,
    expectedNsTargets: prechecked.nsTargets,
    anchoredDs: prechecked.anchoredDs,
  };
  try {
    await input.publishChallenge(structuredClone(challenge), structuredClone(anchor), structuredClone(publishTarget));
  } catch (err) {
    if (err instanceof Error && err.message === HNS_CUSTODY_PDNS_DIRECT_DNSKEY_REQUIRED) {
      throw new HnsCustodyGatherError(HNS_CUSTODY_PDNS_DIRECT_DNSKEY_REQUIRED);
    }
    if (err instanceof Error && err.message === HNS_CUSTODY_PDNS_TIMEOUT) {
      throw new HnsCustodyGatherError(HNS_CUSTODY_PDNS_TIMEOUT);
    }
    if (err instanceof Error && err.message === HNS_CUSTODY_PDNS_ZONE_SERIAL_ZERO) {
      throw new HnsCustodyGatherError(HNS_CUSTODY_PDNS_ZONE_SERIAL_ZERO);
    }
    if (err instanceof Error && err.message === "hns_custody_challenge_journal_lock_unavailable") {
      throw new HnsCustodyGatherError("hns_custody_challenge_journal_lock_unavailable");
    }
    if (err instanceof Error && err.message === "hns_custody_challenge_existing_dnskey_conflict") {
      throw new HnsCustodyGatherError("hns_custody_challenge_existing_dnskey_conflict");
    }
    if (err instanceof Error && err.message === "hns_custody_challenge_existing_txt_conflict") {
      throw new HnsCustodyGatherError("hns_custody_challenge_existing_txt_conflict");
    }
    throw new HnsCustodyGatherError("hns_custody_challenge_publish_failed");
  }

  const rootFqdn = `${root}.`;
  let priorObservedAtSeconds = issuedAtSeconds;
  let lastReasons: string[] = [];

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const canRetry = attempt + 1 < maxAttempts;
    let primaryDnskeyRes: DnsQueryResult;
    let primaryTxtRes: DnsQueryResult;
    let udpDnskeyCheck: { response: DnsQueryResult; truncated: boolean } | undefined;
    let udpTxtCheck: { response: DnsQueryResult; truncated: boolean } | undefined;
    let transportsVerified: Array<"udp" | "tcp" | "injected">;

    if (input.dnsAuthority.queryDns) {
      primaryDnskeyRes = (await queryAuthoritativeOnTransport(input.dnsAuthority, rootFqdn, "DNSKEY", "injected", false)).response;
      primaryTxtRes = (await queryAuthoritativeOnTransport(input.dnsAuthority, challenge.txtOwner, "TXT", "injected", canRetry)).response;
      transportsVerified = ["injected"];
    } else {
      udpDnskeyCheck = await queryAuthoritativeOnTransport(input.dnsAuthority, rootFqdn, "DNSKEY", "udp", false);
      primaryDnskeyRes = (await queryAuthoritativeOnTransport(input.dnsAuthority, rootFqdn, "DNSKEY", "tcp", false)).response;
      udpTxtCheck = await queryAuthoritativeOnTransport(input.dnsAuthority, challenge.txtOwner, "TXT", "udp", canRetry);
      primaryTxtRes = (await queryAuthoritativeOnTransport(input.dnsAuthority, challenge.txtOwner, "TXT", "tcp", canRetry)).response;
      transportsVerified = !udpDnskeyCheck.truncated && !udpTxtCheck.truncated ? ["udp", "tcp"] : ["tcp"];
    }

    const observedAtSeconds = readLocalClock(clock);
    if (observedAtSeconds < issuedAtSeconds || observedAtSeconds < priorObservedAtSeconds) {
      throw new HnsCustodyGatherError("hns_custody_clock_regression");
    }
    priorObservedAtSeconds = observedAtSeconds;
    const elapsed = observedAtSeconds - issuedAtSeconds;
    if (elapsed > maxWindow) {
      throw new HnsCustodyGatherError("hns_custody_challenge_window_exceeded", [`elapsed_${elapsed}s_gt_${maxWindow}s`]);
    }

    const anyTxtNxdomain =
      primaryTxtRes.rcode === "NXDOMAIN" || (udpTxtCheck !== undefined && !udpTxtCheck.truncated && udpTxtCheck.response.rcode === "NXDOMAIN");
    if (anyTxtNxdomain) {
      lastReasons = ["custody_txt_nxdomain"];
      if (canRetry && elapsed < maxWindow) {
        await sleep(Math.min(intervalMs, (maxWindow - elapsed) * 1000));
        continue;
      }
      break;
    }

    const proofInput = buildProofInputFromResponses({
      mode: input.mode,
      root,
      rootFqdn,
      txtOwner: challenge.txtOwner,
      issuedAtSeconds,
      observedAtSeconds,
      nonceHex,
      expectedNsTargets: input.expectedNsTargets,
      resource,
      replacementDnskey: input.replacementDnskey,
      dnskeyRes: primaryDnskeyRes,
      txtRes: primaryTxtRes,
    });
    const verified = verifyNonExportCustodyProof(proofInput);
    let udpReasons: string[] = [];
    let udpOk = true;
    if (verified.ok && udpDnskeyCheck && udpTxtCheck && (!udpDnskeyCheck.truncated || !udpTxtCheck.truncated)) {
      const udpProofInput = buildProofInputFromResponses({
        mode: input.mode,
        root,
        rootFqdn,
        txtOwner: challenge.txtOwner,
        issuedAtSeconds,
        observedAtSeconds,
        nonceHex,
        expectedNsTargets: input.expectedNsTargets,
        resource,
        replacementDnskey: input.replacementDnskey,
        dnskeyRes: udpDnskeyCheck.truncated ? primaryDnskeyRes : udpDnskeyCheck.response,
        txtRes: udpTxtCheck.truncated ? primaryTxtRes : udpTxtCheck.response,
      });
      const udpVerified = verifyNonExportCustodyProof(udpProofInput);
      if (!udpVerified.ok) {
        udpOk = false;
        udpReasons = udpVerified.reasons;
      } else if (
        udpVerified.verifiedKskKeyTag !== verified.verifiedKskKeyTag ||
        udpVerified.verifiedTxtSignerKeyTag !== verified.verifiedTxtSignerKeyTag ||
        sha256Canonical(udpVerified.anchoredDs ?? []) !== sha256Canonical(verified.anchoredDs ?? [])
      ) {
        throw new HnsCustodyGatherError("hns_custody_dns_udp_tcp_mismatch");
      }
    }

    if (verified.ok && udpOk) {
      if (verified.verifiedKskKeyTag === undefined || verified.verifiedTxtSignerKeyTag === undefined || !verified.anchoredDs) {
        throw new HnsCustodyGatherError("hns_custody_verification_incomplete");
      }
      if (verified.branch === "replace" && verified.updateRequired) {
        if (
          !verified.candidateResource ||
          typeof verified.candidateResourceSha256 !== "string" ||
          sha256Canonical(verified.candidateResource) !== verified.candidateResourceSha256.toLowerCase()
        ) {
          throw new HnsCustodyGatherError("hns_custody_candidate_digest_mismatch");
        }
      }
      const proofInputSha256 = sha256Canonical(proofInput);
      const summary = {
        mode: "hsd_anchored_proof" as const,
        root: verified.root,
        branch: verified.branch,
        hsdAnchor: structuredClone(anchor),
        dnsAuthority: { host: input.dnsAuthority.host, port: input.dnsAuthority.port },
        transportsVerified,
        issuedAtSeconds,
        observedAtSeconds,
        challengeWindowSeconds: elapsed,
        nonceHex,
        verifiedKskKeyTag: verified.verifiedKskKeyTag,
        verifiedTxtSignerKeyTag: verified.verifiedTxtSignerKeyTag,
        anchoredDs: verified.anchoredDs,
        ...(verified.replacementDs ? { replacementDs: verified.replacementDs } : {}),
        updateRequired: verified.updateRequired,
        ...(verified.candidateResourceSha256 ? { candidateResourceSha256: verified.candidateResourceSha256 } : {}),
        proofInputSha256,
      };
      return {
        ...summary,
        ...(verified.candidateResource ? { candidateResource: structuredClone(verified.candidateResource) } : {}),
        proofInput,
        proofSha256: sha256Canonical({ summary, proofInput }),
      };
    }
    lastReasons = mapVerificationReasons(verified.ok ? udpReasons : verified.reasons);
    if (canRetry && elapsed < maxWindow) {
      await sleep(Math.min(intervalMs, (maxWindow - elapsed) * 1000));
      continue;
    }
    break;
  }
  throw new HnsCustodyGatherError("hns_custody_verification_failed", mapVerificationReasons(lastReasons));
}

export async function gatherAndVerifyHnsCustodyProof(
  input: HnsCustodyGatherInput,
): Promise<HnsCustodyAnchoredProof> {
  const root = normalizeRoot(input.root);
  const trustedBefore = await readTrustedHsdAnchor(input.hsdNode, root);
  return gatherAndVerifyHnsCustodyProofInternal(input, trustedBefore);
}

export async function gatherAndVerifyHnsCustodyPair(
  input: HnsCustodyGatherInput & { siblingRoot: string },
): Promise<{
  anchoredProof: HnsCustodyAnchoredProof;
  siblingBefore: { anchor: HnsNodeAnchor; resource: HsdResource };
}> {
  const root = normalizeRoot(input.root);
  const siblingRoot = normalizeRoot(input.siblingRoot);
  if (siblingRoot === root) throw new HnsCustodyGatherError("hns_custody_sibling_root_invalid");
  const pair = await readTrustedHsdPairSnapshot(input.hsdNode, root, siblingRoot);
  const anchoredProof = await gatherAndVerifyHnsCustodyProofInternal(input, pair.target);
  return { anchoredProof, siblingBefore: pair.sibling };
}

export interface HnsCustodyCommittedReplacement {
  beforeSha256: string;
  candidateSha256: string;
  afterSha256: string;
  siblingRoot: string;
  siblingBeforeSha256: string;
  siblingAfterSha256: string;
  afterHsdAnchor: HnsNodeAnchor;
  siblingBeforeAnchor: HnsNodeAnchor;
  siblingAfterAnchor: HnsNodeAnchor;
  commitDiffInput: CommittedUpdateDiffInput;
  commitDiffInputSha256: string;
  committedProofSha256: string;
}

export async function verifyAnchoredReplacementCommit(input: {
  anchoredProof: HnsCustodyAnchoredProof;
  hsdNode: HnsTrustedNodeConfig;
  siblingRoot: string;
  siblingBefore: { anchor: HnsNodeAnchor; resource: HsdResource };
  expectedNsTargets?: readonly string[];
}): Promise<HnsCustodyCommittedReplacement> {
  const { anchoredProof } = input;
  if (
    anchoredProof.mode !== "hsd_anchored_proof" ||
    anchoredProof.branch !== "replace" ||
    anchoredProof.updateRequired !== true ||
    !anchoredProof.candidateResource ||
    typeof anchoredProof.candidateResourceSha256 !== "string"
  ) {
    throw new HnsCustodyGatherError("hns_custody_replace_proof_required");
  }
  const root = normalizeRoot(anchoredProof.root);
  const siblingRoot = normalizeRoot(input.siblingRoot);
  if (siblingRoot === root) {
    throw new HnsCustodyGatherError("hns_custody_sibling_root_invalid");
  }
  const expectedCandidateSha = anchoredProof.candidateResourceSha256.toLowerCase();
  if (sha256Canonical(anchoredProof.candidateResource) !== expectedCandidateSha) {
    throw new HnsCustodyGatherError("hns_custody_candidate_digest_mismatch");
  }
  const siblingBeforeSha = sha256Canonical(input.siblingBefore.resource);
  if (siblingBeforeSha !== input.siblingBefore.anchor.resourceSha256) {
    throw new HnsCustodyGatherError("hns_custody_sibling_digest_mismatch");
  }
  if (
    input.siblingBefore.anchor.network !== anchoredProof.hsdAnchor.network ||
    input.siblingBefore.anchor.chainHeight !== anchoredProof.hsdAnchor.chainHeight ||
    input.siblingBefore.anchor.bestBlockHash !== anchoredProof.hsdAnchor.bestBlockHash
  ) {
    throw new HnsCustodyGatherError("hns_custody_before_snapshot_incoherent");
  }

  const { target: after, sibling: siblingAfter } = await readTrustedHsdPairSnapshot(
    input.hsdNode,
    root,
    siblingRoot,
  );
  if (
    after.anchor.network !== anchoredProof.hsdAnchor.network ||
    after.anchor.chainHeight <= anchoredProof.hsdAnchor.chainHeight ||
    after.anchor.bestBlockHash === anchoredProof.hsdAnchor.bestBlockHash
  ) {
    throw new HnsCustodyGatherError("hns_custody_after_tip_not_advanced");
  }
  if (
    siblingAfter.anchor.network !== after.anchor.network ||
    siblingAfter.anchor.chainHeight !== after.anchor.chainHeight ||
    siblingAfter.anchor.bestBlockHash !== after.anchor.bestBlockHash
  ) {
    throw new HnsCustodyGatherError("hns_custody_after_snapshot_incoherent");
  }

  const commitDiffInput: CommittedUpdateDiffInput = {
    before: structuredClone(anchoredProof.proofInput.before),
    candidate: structuredClone(anchoredProof.candidateResource),
    after: structuredClone(after.resource),
    siblingBefore: structuredClone(input.siblingBefore.resource),
    siblingAfter: structuredClone(siblingAfter.resource),
    ...(input.expectedNsTargets ? { expectedNsTargets: [...input.expectedNsTargets] } : {}),
  };
  const diff = verifyCommittedUpdateDiff(commitDiffInput);
  if (!diff.ok || diff.reasons.length > 0) {
    throw new HnsCustodyGatherError("hns_custody_commit_diff_failed", mapVerificationReasons(diff.reasons));
  }
  if (
    diff.beforeSha256 !== anchoredProof.hsdAnchor.resourceSha256 ||
    diff.candidateSha256 !== expectedCandidateSha ||
    diff.afterSha256 !== after.anchor.resourceSha256 ||
    diff.afterSha256 !== expectedCandidateSha ||
    diff.siblingBeforeSha256 !== siblingBeforeSha ||
    diff.siblingAfterSha256 !== siblingAfter.anchor.resourceSha256
  ) {
    throw new HnsCustodyGatherError("hns_custody_commit_digest_mismatch");
  }

  const commitDiffInputSha256 = sha256Canonical(commitDiffInput);
  const summary = {
    beforeSha256: diff.beforeSha256,
    candidateSha256: diff.candidateSha256,
    afterSha256: diff.afterSha256,
    siblingRoot,
    siblingBeforeSha256: diff.siblingBeforeSha256,
    siblingAfterSha256: diff.siblingAfterSha256,
    afterHsdAnchor: structuredClone(after.anchor),
    siblingBeforeAnchor: structuredClone(input.siblingBefore.anchor),
    siblingAfterAnchor: structuredClone(siblingAfter.anchor),
    commitDiffInputSha256,
  };
  return {
    ...summary,
    commitDiffInput,
    committedProofSha256: sha256Canonical({ summary, commitDiffInput }),
  };
}

export interface HnsAnchoredCustodyPlan {
  mode: "retain" | "replace";
  hsdNode: {
    nodeUrl: string;
    expectedNetwork: "main" | "regtest";
    authEnvVar?: string;
    providerName?: string;
    timeoutMs?: number;
  };
  expectedNsTargets: string[];
  replacementDnskey?: DnskeyRecord | string;
  siblingRoot?: string;
  maxChallengeWindowSeconds?: number;
  poll?: { maxAttempts?: number; intervalMs?: number };
}

export function parseHnsAnchoredCustodyPlan(value: unknown): HnsAnchoredCustodyPlan {
  if (!isRecord(value)) throw new HnsCustodyGatherError("hns_custody_plan_invalid");
  const allowed = new Set([
    "mode",
    "hsdNode",
    "expectedNsTargets",
    "replacementDnskey",
    "siblingRoot",
    "maxChallengeWindowSeconds",
    "poll",
  ]);
  for (const k of Object.keys(value)) {
    if (!allowed.has(k)) throw new HnsCustodyGatherError("hns_custody_plan_invalid");
  }
  const mode = value.mode;
  if (mode !== "retain" && mode !== "replace") {
    throw new HnsCustodyGatherError("hns_custody_plan_mode_invalid");
  }
  if (!isRecord(value.hsdNode)) throw new HnsCustodyGatherError("hns_custody_plan_hsd_invalid");
  const hsdAllowed = new Set(["nodeUrl", "expectedNetwork", "authEnvVar", "providerName", "timeoutMs"]);
  for (const k of Object.keys(value.hsdNode)) {
    if (!hsdAllowed.has(k)) throw new HnsCustodyGatherError("hns_custody_plan_hsd_invalid");
  }
  const nodeUrl = typeof value.hsdNode.nodeUrl === "string" ? value.hsdNode.nodeUrl : "";
  parseTrustedHsdNodeUrl(nodeUrl);
  const expectedNetwork = value.hsdNode.expectedNetwork;
  if (expectedNetwork !== "main" && expectedNetwork !== "regtest") {
    throw new HnsCustodyGatherError("hns_custody_hsd_network_invalid");
  }
  let authEnvVar: string | undefined;
  if (value.hsdNode.authEnvVar !== undefined) {
    if (typeof value.hsdNode.authEnvVar !== "string" || !ENV_VAR_RE.test(value.hsdNode.authEnvVar)) {
      throw new HnsCustodyGatherError("hns_custody_plan_hsd_env_var_invalid");
    }
    authEnvVar = value.hsdNode.authEnvVar;
  }
  let providerName: string | undefined;
  if (value.hsdNode.providerName !== undefined) {
    if (typeof value.hsdNode.providerName !== "string" || value.hsdNode.providerName.trim().length === 0 || value.hsdNode.providerName.length > 128) {
      throw new HnsCustodyGatherError("hns_custody_plan_hsd_invalid");
    }
    providerName = value.hsdNode.providerName.trim();
  }
  let timeoutMs: number | undefined;
  if (value.hsdNode.timeoutMs !== undefined) {
    if (typeof value.hsdNode.timeoutMs !== "number" || !Number.isSafeInteger(value.hsdNode.timeoutMs) || value.hsdNode.timeoutMs < 100 || value.hsdNode.timeoutMs > 60_000) {
      throw new HnsCustodyGatherError("hns_custody_plan_hsd_invalid");
    }
    timeoutMs = value.hsdNode.timeoutMs;
  }
  if (!Array.isArray(value.expectedNsTargets) || value.expectedNsTargets.length === 0) {
    throw new HnsCustodyGatherError("hns_custody_expected_ns_required");
  }
  const expectedNsTargets = value.expectedNsTargets.map((item) => {
    if (typeof item !== "string" || item.trim().length === 0 || item.length > 256) {
      throw new HnsCustodyGatherError("hns_custody_expected_ns_required");
    }
    return item.trim();
  });
  let siblingRoot: string | undefined;
  if (value.siblingRoot !== undefined) {
    siblingRoot = normalizeRoot(value.siblingRoot as string);
  }
  if (mode === "replace" && (!siblingRoot || value.replacementDnskey === undefined)) {
    throw new HnsCustodyGatherError("hns_custody_plan_replace_fields_required");
  }
  let maxChallengeWindowSeconds: number | undefined;
  if (value.maxChallengeWindowSeconds !== undefined) {
    if (
      typeof value.maxChallengeWindowSeconds !== "number" ||
      !Number.isSafeInteger(value.maxChallengeWindowSeconds) ||
      value.maxChallengeWindowSeconds < 1 ||
      value.maxChallengeWindowSeconds > MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS
    ) {
      throw new HnsCustodyGatherError("hns_custody_window_invalid");
    }
    maxChallengeWindowSeconds = value.maxChallengeWindowSeconds;
  }
  let poll: { maxAttempts?: number; intervalMs?: number } | undefined;
  if (value.poll !== undefined) {
    if (!isRecord(value.poll)) throw new HnsCustodyGatherError("hns_custody_poll_invalid");
    for (const k of Object.keys(value.poll)) {
      if (k !== "maxAttempts" && k !== "intervalMs") throw new HnsCustodyGatherError("hns_custody_poll_invalid");
    }
    poll = {};
    if (value.poll.maxAttempts !== undefined) {
      if (typeof value.poll.maxAttempts !== "number" || !Number.isSafeInteger(value.poll.maxAttempts) || value.poll.maxAttempts < 1 || value.poll.maxAttempts > MAX_POLL_ATTEMPTS) {
        throw new HnsCustodyGatherError("hns_custody_poll_invalid");
      }
      poll.maxAttempts = value.poll.maxAttempts;
    }
    if (value.poll.intervalMs !== undefined) {
      if (typeof value.poll.intervalMs !== "number" || !Number.isSafeInteger(value.poll.intervalMs) || value.poll.intervalMs < 0 || value.poll.intervalMs > MAX_POLL_INTERVAL_MS) {
        throw new HnsCustodyGatherError("hns_custody_poll_invalid");
      }
      poll.intervalMs = value.poll.intervalMs;
    }
  }
  return {
    mode,
    hsdNode: {
      nodeUrl,
      expectedNetwork,
      ...(authEnvVar !== undefined ? { authEnvVar } : {}),
      ...(providerName !== undefined ? { providerName } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    },
    expectedNsTargets,
    ...(value.replacementDnskey !== undefined ? { replacementDnskey: value.replacementDnskey as DnskeyRecord | string } : {}),
    ...(siblingRoot !== undefined ? { siblingRoot } : {}),
    ...(maxChallengeWindowSeconds !== undefined ? { maxChallengeWindowSeconds } : {}),
    ...(poll !== undefined ? { poll } : {}),
  };
}
