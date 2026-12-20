/** Offline-testable, read-only Linux Web2 Live host preflight, Swarm postage
 * inspector, and anonymous post-broadcast readback verifier. Pure library with
 * injectable fetch, zero side effects on import, and zero secret/path echoes. */
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { requirePaidLivePlan } from "./web2-live-paid-ledger.ts";
import { privateFile } from "./backend-state.ts";
import type { NativeGraph } from "./full-native-config.ts";
import { validateLiveMigrations, verifyWeb2LiveSecretCustody, WEB2_LIVE_REQUIRED_MIGRATIONS } from "./web2-live-release.ts";
export interface FetchResponseLike { readonly ok: boolean; readonly status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; }
export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; redirect?: "error" | "manual" | "follow" }) => Promise<FetchResponseLike>;
export interface PreflightCheck { readonly name: string; readonly ok: boolean; readonly code: string; }
export interface InspectInstalledLiveReadinessOptions {
  readonly graphFile: string; readonly migrationPlanFile?: string;
  readonly releaseManifestFile?: string; readonly maxMaintenanceIntervalSeconds?: number;
}
export interface InstalledLiveReadinessReport {
  readonly schema: "pirate.web2-live-preflight/1"; readonly mode: "install-check";
  readonly ok: boolean; readonly liveConfigured: boolean;
  readonly swarmNodeOrigin: string | null; readonly swarmGatewayOrigin: string | null;
  readonly allowedOriginsIncludesSwarmNode: boolean; readonly secretCustodyVerified: boolean;
  readonly maintenance: { readonly intervalSeconds: number | null; readonly maxIntervalSeconds: number; readonly worstCaseGraceExpirySeconds: number | null };
  readonly migrations: { readonly ok: boolean; readonly mode: "0029_live.sql" | "0025-0027" | "none"; readonly code: string };
  readonly checks: readonly PreflightCheck[];
}
export interface InspectSwarmNodeAndPostageOptions {
  readonly nodeUrl: string; readonly gatewayUrl?: string; readonly postageBatchId: string;
  readonly authTokenFile?: string; readonly authorizationHeader?: string;
  readonly minDepth?: number; readonly minTtlSeconds?: number; readonly maxUtilization?: number;
  readonly allowLoopbackHttpForTest?: boolean; readonly fetchImpl?: FetchLike;
}
export interface SwarmPostageReport {
  readonly schema: "pirate.web2-live-preflight/1"; readonly mode: "swarm-check";
  readonly ok: boolean; readonly nodeOrigin: string | null; readonly gatewayOrigin: string | null;
  readonly peerCount: number | null;
  readonly postage: {
    readonly usable: boolean | null; readonly exists: boolean | null; readonly depth: number | null;
    readonly batchTTL: number | null; readonly utilization: number | null;
    readonly thresholds: { readonly minDepth: number; readonly minTtlSeconds: number; readonly maxUtilization: number };
  };
  readonly checks: readonly PreflightCheck[];
}
export type ExpectedLiveReadbackState = "live" | "ended" | "expired";
export interface VerifyLiveBroadcastReadbackOptions {
  readonly publicBaseUrl: string; readonly gatewayUrl?: string; readonly postId: string;
  readonly expectedState: ExpectedLiveReadbackState;
  readonly allowLoopbackHttpForTest?: boolean; readonly fetchImpl?: FetchLike;
}
export interface LiveReadbackReport {
  readonly schema: "pirate.web2-live-preflight/1"; readonly mode: "readback-check";
  readonly ok: boolean; readonly postId: string | null;
  readonly expectedState: ExpectedLiveReadbackState; readonly observedState: string | null;
  readonly publicOrigin: string | null; readonly gatewayOrigin: string | null;
  readonly endlistPresent: boolean | null;
  readonly segmentsVerified: number; readonly publicJsonClean: boolean;
  readonly checks: readonly PreflightCheck[];
}

const SCHEMA = "pirate.web2-live-preflight/1" as const;
const LIVE_SILENCE_PLUS_GRACE_SECONDS = 40;
const MAX_JSON_FILE_BYTES = 1_048_576;
const SAFE_CODE_RE = /^[a-z0-9_:,.-]{1,120}$/i;
const FORBIDDEN_PUBLIC_KEY_RE = /^(hostcapture|feedprivatekey|feedkey|privatekey|secret|secretkey|apikey|password|authorization|cookie|live_swarm_feed_private_key)$/i;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const addCheck = (checks: PreflightCheck[], name: string, ok: boolean, failCode: string) => checks.push({ name, ok, code: ok ? "ok" : failCode });
const safeErrorCode = (err: unknown, fallback: string) => {
  const raw = err instanceof Error ? err.message : "";
  return raw && SAFE_CODE_RE.test(raw) && !raw.includes("/") && !raw.includes("\\") ? raw : fallback;
};
const isLoopbackHost = (h: string) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(h.toLowerCase());
const normalizePostId = (raw: unknown): string | null =>
  typeof raw === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : null;

function parseEndpointUrl(raw: unknown, allowLoopbackHttpForTest: boolean): URL | null {
  if (typeof raw !== "string" || !raw || raw.length > 2048 || raw !== raw.trim() ||
      /[\x00-\x1f\x7f]/.test(raw) || raw.includes("?") || raw.includes("#")) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === "https:") return url;
  return allowLoopbackHttpForTest && url.protocol === "http:" && isLoopbackHost(url.hostname) ? url : null;
}

function normalizeBatchId(raw: unknown): string | null {
  if (typeof raw !== "string" || raw !== raw.trim() || !/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) return null;
  const hex = raw.replace(/^0x/i, "").toLowerCase();
  return /^0+$/.test(hex) ? null : hex;
}

async function readRegularJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse((await readRegularBytes(filePath)).toString("utf8")) as unknown;
}

async function readRegularBytes(filePath: string) {
  if (typeof filePath !== "string" || !isAbsolute(filePath) || normalize(filePath) !== filePath ||
      filePath === "/" || /[\x00-\x1f\x7f]/.test(filePath)) throw new Error("invalid_file_path");
  if ((await realpath(filePath)) !== filePath) throw new Error("path_not_canonical");
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_JSON_FILE_BYTES) throw new Error("regular_file_required");
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.size > MAX_JSON_FILE_BYTES) throw new Error("regular_file_required");
    return await handle.readFile();
  } finally { await handle.close(); }
}

function extractMigrationFiles(doc: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const addName = (name: unknown) => {
    if (typeof name !== "string" || !name.trim()) return;
    const clean = name.trim().replace(/^sql\//, "");
    if (clean.endsWith(".sql") && !clean.includes("/")) out["sql/" + clean] = true;
  };
  if (Array.isArray(doc)) { for (const item of doc) addName(isPlainObject(item) ? item.name : item); return out; }
  if (!isPlainObject(doc)) return out;
  if (isPlainObject(doc.files)) for (const k of Object.keys(doc.files)) if (k.startsWith("sql/") && k.endsWith(".sql")) out[k] = true;
  for (const f of ["migrations", "overlays"] as const) if (Array.isArray(doc[f])) for (const item of doc[f]) addName(isPlainObject(item) ? item.name : item);
  return out;
}
export async function inspectInstalledLiveReadiness(options: InspectInstalledLiveReadinessOptions): Promise<InstalledLiveReadinessReport> {
  const maxInterval = typeof options.maxMaintenanceIntervalSeconds === "number" &&
    Number.isInteger(options.maxMaintenanceIntervalSeconds) && options.maxMaintenanceIntervalSeconds >= 1
    ? options.maxMaintenanceIntervalSeconds : 60;
  const checks: PreflightCheck[] = [];
  let graph: NativeGraph;
  try {
    const raw = await readRegularJsonFile(options.graphFile);
    if (!isPlainObject(raw) || !Array.isArray(raw.applicationBindings) ||
        !Array.isArray(raw.secretBindings) || !Array.isArray(raw.allowedOrigins)) {
      throw new Error("native_graph_invalid");
    }
    graph = raw as unknown as NativeGraph;
    addCheck(checks, "native_graph_valid", true, "ok");
  } catch (err) {
    addCheck(checks, "native_graph_valid", false, safeErrorCode(err, "native_graph_unreadable"));
    return {
      schema: SCHEMA, mode: "install-check", ok: false, liveConfigured: false,
      swarmNodeOrigin: null, swarmGatewayOrigin: null, allowedOriginsIncludesSwarmNode: false,
      secretCustodyVerified: false,
      maintenance: { intervalSeconds: null, maxIntervalSeconds: maxInterval, worstCaseGraceExpirySeconds: null },
      migrations: { ok: false, mode: "none", code: "native_graph_unreadable" }, checks,
    };
  }

  const hasLive = graph.applicationBindings.some((b) => b.name.startsWith("LIVE_")) ||
    graph.secretBindings.some((b) => b.name.startsWith("LIVE_"));
  addCheck(checks, "live_bindings_present", hasLive, "live_bindings_not_configured");
  const nodeUrl = parseEndpointUrl(graph.applicationBindings.find((b) => b.name === "LIVE_SWARM_NODE_URL")?.text, false);
  const gatewayUrl = parseEndpointUrl(graph.applicationBindings.find((b) => b.name === "LIVE_SWARM_GATEWAY_URL")?.text, false);
  const allowedOriginsOk = nodeUrl !== null && graph.allowedOrigins.includes(nodeUrl.origin);
  addCheck(checks, "allowed_origins_swarm_node", allowedOriginsOk, "web2_live_swarm_node_origin_not_allowed");

  let secretCustodyVerified = false;
  if (hasLive) {
    try { await verifyWeb2LiveSecretCustody(graph); secretCustodyVerified = true; addCheck(checks, "live_secret_custody", true, "ok"); }
    catch (err) { addCheck(checks, "live_secret_custody", false, safeErrorCode(err, "live_secret_custody_failed")); }
  } else addCheck(checks, "live_secret_custody", false, "live_bindings_not_configured");

  const rawInterval = isPlainObject(graph.maintenanceConfiguration) ? graph.maintenanceConfiguration.intervalSeconds : undefined;
  const intervalSeconds = typeof rawInterval === "number" && Number.isInteger(rawInterval) && rawInterval >= 1 ? rawInterval : null;
  const worstCaseGraceExpirySeconds = intervalSeconds !== null ? LIVE_SILENCE_PLUS_GRACE_SECONDS + intervalSeconds : null;
  addCheck(checks, "maintenance_interval", intervalSeconds !== null && intervalSeconds <= maxInterval,
    intervalSeconds === null ? "maintenance_interval_missing" : "maintenance_interval_too_high");

  const metadataPaths = [
    options.releaseManifestFile, options.migrationPlanFile,
    !options.releaseManifestFile && !options.migrationPlanFile ? graph.migrationPlanFile : undefined,
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  let migrationOk = false;
  let migrationMode: "0029_live.sql" | "0025-0027" | "none" = "none";
  let migrationCode = "live_migration_metadata_missing";
  const paid = graph.applicationBindings.some(b => b.name === "LIVE_PAID_OWNER");
  if (paid) {
    try {
      // Never infer executable paid migrations from a union of file names.
      const file = graph.migrationPlanFile;
      if (!options.releaseManifestFile || !file ||
          (options.migrationPlanFile !== undefined && options.migrationPlanFile !== file))
        throw new Error("web2_live_paid_ledger_required");
      const manifest = await readRegularJsonFile(options.releaseManifestFile);
      if (!isPlainObject(manifest) || !isPlainObject(manifest.files))
        throw new Error("web2_live_paid_ledger_required");
      requirePaidLivePlan(manifest.files as Record<string, string>, await readRegularBytes(file));
      migrationOk = true;
      migrationMode = "0029_live.sql";
      migrationCode = "ok";
    } catch (err) { migrationCode = safeErrorCode(err, "live_migration_invalid"); }
  } else if (metadataPaths.length > 0) {
    try {
      const merged: Record<string, boolean> = {};
      for (const path of metadataPaths) Object.assign(merged, extractMigrationFiles(await readRegularJsonFile(path)));
      validateLiveMigrations(merged);
      migrationOk = true;
      migrationMode = Object.hasOwn(merged, "sql/0029_live.sql")
        ? "0029_live.sql"
        : WEB2_LIVE_REQUIRED_MIGRATIONS.every((m) => Object.hasOwn(merged, "sql/" + m)) ? "0025-0027" : "none";
      migrationCode = "ok";
    } catch (err) { migrationCode = safeErrorCode(err, "live_migration_invalid"); }
  }
  addCheck(checks, "live_migrations", migrationOk, migrationCode);

  return {
    schema: SCHEMA, mode: "install-check", ok: checks.every((c) => c.ok), liveConfigured: hasLive,
    swarmNodeOrigin: nodeUrl?.origin ?? null, swarmGatewayOrigin: gatewayUrl?.origin ?? null,
    allowedOriginsIncludesSwarmNode: allowedOriginsOk, secretCustodyVerified,
    maintenance: { intervalSeconds, maxIntervalSeconds: maxInterval, worstCaseGraceExpirySeconds },
    migrations: { ok: migrationOk, mode: migrationMode, code: migrationCode }, checks,
  };
}

// Bee v2.8.5 reports a maximum bucket count. The preflight report and
// --max-utilization use a fraction. Never guess units from a value of 0 or 1.
function stampUtilizationRatio(stamp: Record<string, unknown>): number | null {
  const { depth, bucketDepth, utilization, utilizationRatio, bucketUpperBound } = stamp;
  if (typeof depth !== "number" || !Number.isInteger(depth) || depth > 255 ||
      typeof bucketDepth !== "number" || !Number.isInteger(bucketDepth) || bucketDepth < 1 || bucketDepth > 32 ||
      bucketDepth >= depth || depth - bucketDepth >= 32) return null;
  // The bucket limit must fit uint32. Division by a power of two is exact.
  const capacity = 2 ** (depth - bucketDepth);
  if (bucketUpperBound !== undefined && bucketUpperBound !== capacity) return null;
  if (typeof utilization !== "number" || !Number.isSafeInteger(utilization) ||
      utilization < 0 || utilization > capacity || utilizationRatio !== utilization / capacity) return null;
  return utilization / capacity;
}

export async function inspectSwarmNodeAndPostage(options: InspectSwarmNodeAndPostageOptions): Promise<SwarmPostageReport> {
  const allowLoopback = options.allowLoopbackHttpForTest === true;
  const minDepth = options.minDepth ?? 21;
  const minTtlSeconds = options.minTtlSeconds ?? 604_800;
  const maxUtilization = options.maxUtilization ?? 0.9;
  const fetchFn = options.fetchImpl ?? defaultFetch;
  const checks: PreflightCheck[] = [];

  const nodeUrl = parseEndpointUrl(options.nodeUrl, allowLoopback);
  addCheck(checks, "swarm_node_url", nodeUrl !== null, "swarm_node_url_invalid");
  const gatewayUrl = options.gatewayUrl !== undefined ? parseEndpointUrl(options.gatewayUrl, allowLoopback) : null;
  if (options.gatewayUrl !== undefined) addCheck(checks, "swarm_gateway_url", gatewayUrl !== null, "swarm_gateway_url_invalid");
  const batchId = normalizeBatchId(options.postageBatchId);
  addCheck(checks, "postage_batch_id", batchId !== null, "postage_batch_id_invalid");

  let bearerHeader: string | undefined;
  let authOk = true;
  if (options.authTokenFile !== undefined && options.authorizationHeader !== undefined) {
    authOk = false; addCheck(checks, "swarm_auth", false, "swarm_auth_ambiguous");
  } else if (options.authTokenFile !== undefined) {
    try {
      const handle = await privateFile(options.authTokenFile, 4096);
      try {
        const token = (await handle.readFile()).toString("utf8").replace(/\r?\n$/, "");
        if (!token || token !== token.trim() || /[\x00-\x1f\x7f]/.test(token)) throw new Error("swarm_auth_token_invalid");
        bearerHeader = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
      } finally { await handle.close(); }
      addCheck(checks, "swarm_auth", true, "ok");
    } catch (err) { authOk = false; addCheck(checks, "swarm_auth", false, safeErrorCode(err, "swarm_auth_file_invalid")); }
  } else if (options.authorizationHeader !== undefined) {
    const h = options.authorizationHeader;
    authOk = typeof h === "string" && h.startsWith("Bearer ") && h.length > 7 && h === h.trim() && !/[\x00-\x1f\x7f]/.test(h);
    if (authOk) bearerHeader = h;
    addCheck(checks, "swarm_auth", authOk, "swarm_auth_header_invalid");
  }

  let peerCount: number | null = null;
  const postage = {
    usable: null as boolean | null, exists: null as boolean | null, depth: null as number | null,
    batchTTL: null as number | null, utilization: null as number | null,
    thresholds: { minDepth, minTtlSeconds, maxUtilization },
  };
  if (nodeUrl && batchId && authOk && (options.gatewayUrl === undefined || gatewayUrl)) {
    const base = nodeUrl.toString().replace(/\/+$/, "");
    const getNodeJson = async (path: string): Promise<{ ok: boolean; body: unknown }> => {
      const target = `${base}${path}`;
      const headers: Record<string, string> = {};
      if (bearerHeader && new URL(target).origin === nodeUrl.origin) headers.authorization = bearerHeader;
      const res = await fetchFn(target, { method: "GET", headers, redirect: "error" });
      if (!res.ok) return { ok: false, body: null };
      try { return { ok: true, body: JSON.parse(await res.text()) as unknown }; } catch { return { ok: false, body: null }; }
    };
    try {
      const health = await getNodeJson("/health");
      addCheck(checks, "swarm_health", health.ok && (!isPlainObject(health.body) || typeof health.body.status !== "string" || health.body.status.toLowerCase() === "ok"), "swarm_health_failed");
    } catch { addCheck(checks, "swarm_health", false, "swarm_health_request_failed"); }
    try {
      const peers = await getNodeJson("/peers");
      peerCount = isPlainObject(peers.body) && Array.isArray(peers.body.peers) ? peers.body.peers.length : null;
      addCheck(checks, "swarm_peers", peers.ok && peerCount !== null && peerCount > 0, "swarm_peers_unavailable");
    } catch { addCheck(checks, "swarm_peers", false, "swarm_peers_request_failed"); }
    try {
      const stamp = await getNodeJson(`/stamps/${batchId}`);
      if (!stamp.ok || !isPlainObject(stamp.body)) addCheck(checks, "swarm_postage_stamp", false, "swarm_stamp_fetch_failed");
      else {
        const s = stamp.body;
        postage.usable = typeof s.usable === "boolean" ? s.usable : null;
        postage.exists = typeof s.exists === "boolean" ? s.exists : null;
        postage.depth = typeof s.depth === "number" && Number.isInteger(s.depth) && s.depth > 0 && s.depth <= 255 ? s.depth : null;
        postage.batchTTL = typeof s.batchTTL === "number" && Number.isSafeInteger(s.batchTTL) ? s.batchTTL : null;
        postage.utilization = stampUtilizationRatio(s);
        addCheck(checks, "stamp_batch_id", normalizeBatchId(s.batchID) === batchId, "stamp_batch_id_mismatch");
        addCheck(checks, "stamp_usable", postage.usable === true, "stamp_not_usable");
        addCheck(checks, "stamp_exists", postage.exists === true, "stamp_not_found");
        addCheck(checks, "stamp_depth", postage.depth !== null && postage.depth >= minDepth, "stamp_depth_too_low");
        addCheck(checks, "stamp_ttl", postage.batchTTL !== null && postage.batchTTL >= minTtlSeconds, "stamp_ttl_too_low");
        const validLimit = Number.isFinite(maxUtilization) && maxUtilization >= 0 && maxUtilization <= 1;
        addCheck(checks, "stamp_utilization",
          validLimit && postage.utilization !== null && postage.utilization <= maxUtilization,
          !validLimit || postage.utilization === null ? "stamp_utilization_invalid" : "stamp_utilization_too_high");
      }
    } catch { addCheck(checks, "swarm_postage_stamp", false, "swarm_stamp_request_failed"); }
  }
  return {
    schema: SCHEMA, mode: "swarm-check", ok: checks.every((c) => c.ok),
    nodeOrigin: nodeUrl?.origin ?? null, gatewayOrigin: gatewayUrl?.origin ?? null,
    peerCount, postage, checks,
  };
}

function hasForbiddenPublicLeak(value: unknown, depth = 0): boolean {
  if (depth > 16) return true;
  if (typeof value === "string") return PEM_KEY_RE.test(value);
  if (Array.isArray(value)) return value.some((v) => hasForbiddenPublicLeak(v, depth + 1));
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([k, v]) =>
    FORBIDDEN_PUBLIC_KEY_RE.test(k) || /private[_-]?key/i.test(k) || hasForbiddenPublicLeak(v, depth + 1));
}

function parseHlsPlaylist(text: string) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let endlist = false; let initUri: string | null = null; const segments: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    if (line === "#EXT-X-ENDLIST") endlist = true;
    else if (line.startsWith("#EXT-X-MAP:")) { const m = /URI="([^"]+)"/.exec(line); if (m?.[1] && !initUri) initUri = m[1]; }
    else if (!line.startsWith("#")) segments.push(line);
  }
  return { validHeader: lines[0] === "#EXTM3U", endlist, initUri, segments };
}

export async function verifyLiveBroadcastReadback(options: VerifyLiveBroadcastReadbackOptions): Promise<LiveReadbackReport> {
  const allowLoopback = options.allowLoopbackHttpForTest === true;
  const fetchFn = options.fetchImpl ?? defaultFetch;
  const checks: PreflightCheck[] = [];
  const anonGet = (url: string): Promise<FetchResponseLike> =>
    fetchFn(url, { method: "GET", headers: {}, redirect: "error" });

  const publicUrl = parseEndpointUrl(options.publicBaseUrl, allowLoopback);
  const gatewayUrl = options.gatewayUrl !== undefined ? parseEndpointUrl(options.gatewayUrl, allowLoopback) : null;
  const postId = normalizePostId(options.postId);
  addCheck(checks, "public_url", publicUrl !== null, "public_url_invalid");
  addCheck(checks, "post_id", postId !== null, "post_id_invalid");
  if (options.gatewayUrl !== undefined) addCheck(checks, "gateway_url", gatewayUrl !== null, "gateway_url_invalid");

  let observedState: string | null = null; let endlistPresent: boolean | null = null;
  let segmentsVerified = 0; let publicJsonClean = false;

  if (publicUrl && postId && (options.gatewayUrl === undefined || gatewayUrl)) {
    const metaUrl = `${publicUrl.toString().replace(/\/+$/, "")}/api/public/live/${postId}`;
    const playlistUrl = `${metaUrl}/live.m3u8`;
    try {
      const metaRes = await anonGet(metaUrl);
      const metaText = await metaRes.text();
      let metaJson: unknown = null;
      try { metaJson = JSON.parse(metaText) as unknown; } catch { metaJson = null; }
      const direct410 = options.expectedState === "expired" && metaRes.status === 410 && metaText.includes("live_replay_expired");
      publicJsonClean = metaJson !== null
        ? !hasForbiddenPublicLeak(metaJson)
        : direct410 && !PEM_KEY_RE.test(metaText) && !/hostCapture|privateKey|feedPrivateKey/i.test(metaText);
      addCheck(checks, "public_json_clean", publicJsonClean, "public_json_leaks_private_fields");

      const broadcast = isPlainObject(metaJson) && isPlainObject(metaJson.broadcast) ? metaJson.broadcast : null;
      observedState = typeof broadcast?.state === "string" ? broadcast.state : direct410 ? "expired" : null;

      if (options.expectedState === "expired") {
        if (direct410) addCheck(checks, "expired_status", true, "ok");
        else {
          const stateOk = metaRes.ok && (observedState === "ended" || observedState === "expired");
          const plRes = await anonGet(playlistUrl);
          const plText = await plRes.text();
          addCheck(checks, "expired_status", stateOk && plRes.status === 410 && plText.includes("live_replay_expired"), "expected_410_live_replay_expired");
        }
      } else {
        addCheck(checks, "broadcast_state", metaRes.ok && observedState === options.expectedState, "broadcast_state_mismatch");
        const plRes = await anonGet(playlistUrl);
        const parsed = parseHlsPlaylist(plRes.ok ? await plRes.text() : "");
        endlistPresent = plRes.ok ? parsed.endlist : null;
        addCheck(checks, "playlist_fetch", plRes.ok && parsed.validHeader, "playlist_invalid");
        const wantEndlist = options.expectedState === "ended";
        addCheck(checks, "playlist_endlist", plRes.ok && parsed.endlist === wantEndlist, wantEndlist ? "endlist_missing" : "unexpected_endlist");

        const rawTargets = [
          ...(parsed.initUri ? [parsed.initUri] : []),
          ...(parsed.segments.length > 0 ? [parsed.segments[0]!, parsed.segments[parsed.segments.length - 1]!] : []),
        ];
        let allSegmentsOk = parsed.segments.length > 0 && parsed.initUri !== null;
        for (const rawTarget of new Set(rawTargets)) {
          let resolved: URL | null = null;
          try { resolved = parseEndpointUrl(new URL(rawTarget, playlistUrl).toString(), allowLoopback); } catch { resolved = null; }
          if (resolved && gatewayUrl && resolved.origin !== gatewayUrl.origin) resolved = null;
          if (!resolved) { allSegmentsOk = false; continue; }
          const segRes = await anonGet(resolved.toString());
          const bytes = segRes.ok ? await segRes.arrayBuffer() : new ArrayBuffer(0);
          if (segRes.ok && bytes.byteLength > 0) segmentsVerified += 1;
          else allSegmentsOk = false;
        }
        addCheck(checks, "gateway_segments", allSegmentsOk, "segment_readback_failed");
      }
    } catch { addCheck(checks, "readback_request", false, "readback_request_failed"); }
  }
  return {
    schema: SCHEMA, mode: "readback-check", ok: checks.every((c) => c.ok),
    postId, expectedState: options.expectedState, observedState,
    publicOrigin: publicUrl?.origin ?? null, gatewayOrigin: gatewayUrl?.origin ?? null,
    endlistPresent, segmentsVerified, publicJsonClean, checks,
  };
}
