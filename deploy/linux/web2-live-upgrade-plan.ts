/** Pure, zero-import-side-effect offline Live generation-2 upgrade planner and
 * validator. Composes with validateAppendOnlyMigrationTransition,
 * validateWeb2LivePolicy, applyWeb2LiveToGraph, and verifyWeb2LiveSecretCustody
 * without modifying any existing deployment module. */
import assert from "node:assert/strict";
import type { LiveBroadcastView } from "../../packages/community/live.ts";
import type { NativeGraph } from "./full-native-config.ts";
import { canonicalProfile, profileDigest } from "./profile-canonical.ts";
import {
  LIVE_QUICKNET_AFTER_STUDY_PROFILE_ID,
  validateAppendOnlyMigrationTransition,
  type MigrationPlanEntry,
  type ValidatedAppendOnlyTransition,
} from "./web2-append-only-migrations.ts";
import {
  applyWeb2LiveToGraph,
  validateLiveMigrations,
  validateWeb2LivePolicy,
  verifyWeb2LiveSecretCustody,
  type Web2LivePolicySelection,
} from "./web2-live-release.ts";

export const LIVE_AFTER_STUDY_PROFILE_ID = "live-after-study-v1";
export const LIVE_AFTER_STUDY_MIGRATION_NAME = "0029_live.sql";
export const LIVE_HOST_LOSS_GRACE_SECONDS = 40;
export const LIVE_MAINTENANCE_INTERVAL_WARNING_THRESHOLD_SECONDS = 60;

const PRIOR_LIVE_APP_BINDINGS = new Set([
  "LIVE_HOST_WALLET",
  "LIVE_SWARM_NODE_URL",
  "LIVE_SWARM_GATEWAY_URL",
  "LIVE_SWARM_POSTAGE_BATCH_ID",
]);
const PRIOR_LIVE_SECRET_BINDINGS = new Set([
  "LIVE_SWARM_FEED_PRIVATE_KEY",
  "LIVE_SWARM_NODE_AUTH_TOKEN",
]);

export interface Web2MaintenanceConfiguration {
  version: 1;
  scope: string;
  name: string;
  intervalSeconds: number;
  retryDelaySeconds: number;
  leaseMs: number;
}

export interface Web2LiveUpgradeWarning {
  code: "web2_live_upgrade_maintenance_interval_elevated";
  intervalSeconds: number;
  thresholdSeconds: number;
  worstCaseHostLossGraceExpirySeconds: number;
  message: string;
}

export interface Web2LiveMaintenanceAssessment {
  immutable: true;
  configuration: Web2MaintenanceConfiguration;
  configurationDigest: string;
  intervalSeconds: number;
  worstCaseHostLossGraceExpirySeconds: number;
  warnings: Web2LiveUpgradeWarning[];
}

export interface Web2LiveTransportStabilityAssessment {
  evaluated: boolean;
  hasActiveLiveBroadcast: boolean;
  withinReplayWindow: boolean;
  transportLocked: boolean;
  maxEndedReplayUntilMs: LiveBroadcastView["replayUntilMs"] | null;
  remainingReplayWindowMs: number;
  feedOwnerChanged: boolean;
  swarmGatewayUrlChanged: boolean;
  postageBatchIdChanged: boolean;
  swarmNodeUrlChanged: boolean;
}

export interface Web2LiveUpgradePlanInput {
  baseGraph: NativeGraph;
  priorMigrations: ReadonlyArray<{ name: string; sha256: string }>;
  successorMigrations: readonly MigrationPlanEntry[];
  priorLive?: Web2LivePolicySelection;
  successorLive: Web2LivePolicySelection;
  successorMaintenanceConfiguration?: unknown;
  extraAllowedOrigins?: readonly string[];
  transportStability?: {
    priorFeedOwner?: string;
    successorFeedOwner?: string;
    hasActiveLiveBroadcast: boolean;
    maxEndedReplayUntilMs: LiveBroadcastView["replayUntilMs"] | null;
    nowMs: number;
  };
  verifySecretCustody?: boolean;
}

export interface Web2LiveUpgradePlanBody {
  schema: "pirate.web2-live-upgrade-plan/1";
  liveEnabled: boolean;
  migrationTransition: {
    mode: "same_schema" | "append_only";
    profileId: string | null;
    requiresPrivateDance: boolean;
    allowedAlteredTables: string[];
    priorCount: number;
    successorCount: number;
    priorLedgerDigest: string;
    successorLedgerDigest: string;
    appendedNames: string[];
    appendedDigest: string | null;
  };
  maintenance: {
    immutable: true;
    configurationDigest: string;
    intervalSeconds: number;
    worstCaseHostLossGraceExpirySeconds: number;
  };
  transportStability: Web2LiveTransportStabilityAssessment;
  allowedOrigins: string[];
  extraAllowedOrigins: string[];
  livePolicy: Web2LivePolicySelection;
  secretCustodyVerified: boolean;
  warnings: Web2LiveUpgradeWarning[];
  successorGraphDigest: string;
}

export interface Web2LiveUpgradePlanResult {
  plan: Web2LiveUpgradePlanBody;
  planDigest: string;
  successorGraph: NativeGraph;
  transition: ValidatedAppendOnlyTransition;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isSafeInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const normalizeBatchId = (v: string) => v.replace(/^0x/, "").toLowerCase();
const normalizeGatewayUrl = (v: string) => v.replace(/\/+$/, "");

function normalizeAddress(value: unknown, code: string): string {
  if (typeof value !== "string" || value !== value.trim() || !/^0x[0-9a-fA-F]{40}$/.test(value) || /^0x0{40}$/.test(value)) {
    throw new Error(code);
  }
  return value.toLowerCase();
}

function migrationFilesMap(entries: ReadonlyArray<{ name: string; sha256: string }>): Record<string, string> {
  return Object.fromEntries(entries.map((entry) => ["sql/" + entry.name, entry.sha256]));
}

function hasLiveSchema(entries: ReadonlyArray<{ name: string; sha256: string }>): boolean {
  try {
    validateLiveMigrations(migrationFilesMap(entries));
    return true;
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" || lower.endsWith(".localhost") || lower === "0.0.0.0" ||
    lower === "[::1]" || lower === "[0:0:0:0:0:0:0:1]" || lower === "[::]" ||
    /^127(?:\.\d{1,3}){3}$/.test(lower) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(lower)
  );
}

function parseMaintenanceConfiguration(value: unknown, code: string): Web2MaintenanceConfiguration {
  if (!isPlainObject(value) || Object.keys(value).length !== 6) throw new Error(code);
  const { version, scope, name, intervalSeconds, retryDelaySeconds, leaseMs } = value;
  if (
    version !== 1 ||
    typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope) ||
    typeof name !== "string" || name.length === 0 || name.length > 64 || !/^[a-z][a-z0-9_-]*$/.test(name) ||
    !isSafeInt(intervalSeconds, 1, 86400) || !isSafeInt(retryDelaySeconds, 1, 86400) || !isSafeInt(leaseMs, 30_000, 3_600_000)
  ) {
    throw new Error(code);
  }
  return { version: 1, scope, name, intervalSeconds, retryDelaySeconds, leaseMs };
}

/** Enforce generation-1 maintenanceConfiguration immutability matching
 * durable-maintenance-worker.ts:67-73 and compute worst-case host-loss
 * grace-expiry latency (40 + intervalSeconds seconds). */
export function validateMaintenanceConfigurationImmutability(
  currentRaw: unknown,
  successorRaw: unknown,
): Web2LiveMaintenanceAssessment {
  const current = parseMaintenanceConfiguration(currentRaw, "web2_live_upgrade_maintenance_config_invalid");
  const successor = parseMaintenanceConfiguration(successorRaw, "web2_live_upgrade_maintenance_config_invalid");
  assert(canonicalProfile(current) === canonicalProfile(successor), "web2_live_upgrade_maintenance_config_immutable");
  const worstCaseHostLossGraceExpirySeconds = LIVE_HOST_LOSS_GRACE_SECONDS + current.intervalSeconds;
  const warnings: Web2LiveUpgradeWarning[] =
    current.intervalSeconds > LIVE_MAINTENANCE_INTERVAL_WARNING_THRESHOLD_SECONDS
      ? [{
          code: "web2_live_upgrade_maintenance_interval_elevated",
          intervalSeconds: current.intervalSeconds,
          thresholdSeconds: LIVE_MAINTENANCE_INTERVAL_WARNING_THRESHOLD_SECONDS,
          worstCaseHostLossGraceExpirySeconds,
          message:
            `Generation-1 maintenanceConfiguration intervalSeconds=${current.intervalSeconds}s exceeds ` +
            `${LIVE_MAINTENANCE_INTERVAL_WARNING_THRESHOLD_SECONDS}s; worst-case host-loss grace expiry is ${worstCaseHostLossGraceExpirySeconds}s.`,
        }]
      : [];
  return {
    immutable: true,
    configuration: current,
    configurationDigest: profileDigest(current),
    intervalSeconds: current.intervalSeconds,
    worstCaseHostLossGraceExpirySeconds,
    warnings,
  };
}

/** Enforce Swarm transport immutability from services/community-live-swarm.ts:378-380
 * and services/community-live.ts:360-361,391-392. Callers upgrading an already-Live host
 * must pass both hasActiveLiveBroadcast (any broadcast in state === "live", which stays
 * active even after replayUntilMs) and maxEndedReplayUntilMs (the latest replayUntilMs
 * across all ended community broadcasts regardless of start order, null only when none
 * exist); unknown or omitted transport stability fails closed. */
export function validateLiveTransportStability(input: {
  priorLive?: Web2LivePolicySelection;
  successorLive: Web2LivePolicySelection;
  priorFeedOwner?: string;
  successorFeedOwner?: string;
  hasActiveLiveBroadcast?: boolean;
  maxEndedReplayUntilMs?: LiveBroadcastView["replayUntilMs"] | null;
  nowMs?: number;
}): Web2LiveTransportStabilityAssessment {
  if (!input.priorLive?.enabled || !input.successorLive.enabled) {
    return {
      evaluated: false, hasActiveLiveBroadcast: false, withinReplayWindow: false, transportLocked: false,
      maxEndedReplayUntilMs: null, remainingReplayWindowMs: 0, feedOwnerChanged: false,
      swarmGatewayUrlChanged: false, postageBatchIdChanged: false, swarmNodeUrlChanged: false,
    };
  }
  assert(input.priorLive.paidOwner === undefined && input.successorLive.paidOwner === undefined,
    "web2_live_paid_fresh_only");
  const hasOwners = input.priorFeedOwner !== undefined || input.successorFeedOwner !== undefined;
  const priorOwner = hasOwners ? normalizeAddress(input.priorFeedOwner, "web2_live_upgrade_feed_owner_invalid") : null;
  const nextOwner = hasOwners ? normalizeAddress(input.successorFeedOwner, "web2_live_upgrade_feed_owner_invalid") : null;
  const feedOwnerChanged = priorOwner !== null && nextOwner !== null && priorOwner !== nextOwner;
  const swarmGatewayUrlChanged = normalizeGatewayUrl(input.priorLive.swarmGatewayUrl) !== normalizeGatewayUrl(input.successorLive.swarmGatewayUrl);
  const postageBatchIdChanged = normalizeBatchId(input.priorLive.postageBatchId) !== normalizeBatchId(input.successorLive.postageBatchId);
  const swarmNodeUrlChanged = input.priorLive.swarmNodeUrl !== input.successorLive.swarmNodeUrl;

  const { hasActiveLiveBroadcast, maxEndedReplayUntilMs, nowMs } = input;
  if (typeof hasActiveLiveBroadcast !== "boolean") {
    throw new Error("web2_live_upgrade_active_live_state_required");
  }
  if (maxEndedReplayUntilMs === undefined) {
    throw new Error("web2_live_upgrade_replay_until_required");
  }
  if (!isSafeInt(nowMs, 0, Number.MAX_SAFE_INTEGER)) {
    throw new Error("web2_live_upgrade_stability_timestamp_invalid");
  }
  if (maxEndedReplayUntilMs !== null && !isSafeInt(maxEndedReplayUntilMs, 0, Number.MAX_SAFE_INTEGER)) {
    throw new Error("web2_live_upgrade_stability_timestamp_invalid");
  }
  const feedKeyFileChanged = input.priorLive.feedKeyFile !== input.successorLive.feedKeyFile;
  const withinReplayWindow = maxEndedReplayUntilMs !== null && nowMs < maxEndedReplayUntilMs;
  const remainingReplayWindowMs = withinReplayWindow && maxEndedReplayUntilMs !== null ? maxEndedReplayUntilMs - nowMs : 0;
  const transportLocked = hasActiveLiveBroadcast || withinReplayWindow;
  assert(!(transportLocked && feedKeyFileChanged && !hasOwners), "web2_live_upgrade_feed_owner_required");
  assert(!(transportLocked && (feedOwnerChanged || swarmGatewayUrlChanged)), "web2_live_upgrade_transport_stability_window");
  return {
    evaluated: true, hasActiveLiveBroadcast, withinReplayWindow, transportLocked, maxEndedReplayUntilMs,
    remainingReplayWindowMs, feedOwnerChanged, swarmGatewayUrlChanged, postageBatchIdChanged, swarmNodeUrlChanged,
  };
}

/** Validate strict HTTPS extraAllowedOrigins (supporting Topology A :443 and
 * Topology B explicit non-443 ports such as :8443/:8444) and merge them onto
 * baseAllowedOrigins without mutating the caller's array. */
export function validateAndMergeExtraAllowedOrigins(
  baseAllowedOrigins: readonly string[],
  extraAllowedOrigins: readonly string[] = [],
): { allowedOrigins: string[]; extraAllowedOrigins: string[] } {
  assert(Array.isArray(extraAllowedOrigins), "web2_live_upgrade_origin_invalid");
  const seenExtra = new Set<string>();
  const validatedExtra: string[] = [];
  for (const raw of extraAllowedOrigins) {
    if (
      typeof raw !== "string" || raw.length === 0 || raw.length > 2048 ||
      raw !== raw.trim() || /[\x00-\x1f\x7f]/.test(raw) || raw.includes("?") || raw.includes("#")
    ) {
      throw new Error("web2_live_upgrade_origin_invalid");
    }
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error("web2_live_upgrade_origin_invalid"); }
    assert(
      url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password && !url.search && !url.hash && url.origin === raw,
      "web2_live_upgrade_origin_invalid",
    );
    assert(!isLoopbackHostname(url.hostname), "web2_live_upgrade_origin_loopback_refused");
    assert(!seenExtra.has(raw), "web2_live_upgrade_origin_duplicate");
    seenExtra.add(raw);
    validatedExtra.push(raw);
  }
  const merged = [...baseAllowedOrigins];
  const baseSet = new Set(baseAllowedOrigins);
  for (const origin of validatedExtra) {
    if (!baseSet.has(origin)) { baseSet.add(origin); merged.push(origin); }
  }
  return { allowedOrigins: merged, extraAllowedOrigins: validatedExtra };
}

/** Plan and validate an offline Web2 Live generation-2 upgrade, returning a
 * deterministic canonical plan, SHA-256 planDigest, and cloned successor
 * NativeGraph without echoing private key bytes. */
export async function planWeb2LiveUpgrade(input: Web2LiveUpgradePlanInput): Promise<Web2LiveUpgradePlanResult> {
  if (input.priorLive !== undefined) validateWeb2LivePolicy(input.priorLive);
  validateWeb2LivePolicy(input.successorLive);
  assert(!(input.priorLive?.enabled && input.priorLive.paidOwner !== undefined) &&
    !(input.successorLive.enabled && input.successorLive.paidOwner !== undefined),
    "web2_live_paid_fresh_only");
  if (input.priorLive?.enabled) assert(input.successorLive.enabled, "web2_upgrade_live_changed");

  const transition = await validateAppendOnlyMigrationTransition(input.priorMigrations, input.successorMigrations);
  const priorHasLive = hasLiveSchema(input.priorMigrations);
  if (input.successorLive.enabled) {
    validateLiveMigrations(migrationFilesMap(input.successorMigrations));
    if (transition.mode === "append_only" && !priorHasLive) {
      assert(
        transition.profileId === LIVE_AFTER_STUDY_PROFILE_ID ||
          transition.profileId === LIVE_QUICKNET_AFTER_STUDY_PROFILE_ID,
        "web2_live_upgrade_migration_profile_invalid",
      );
    }
  } else {
    assert(!transition.appended.some((m) => m.name === LIVE_AFTER_STUDY_MIGRATION_NAME),
      "web2_live_upgrade_policy_required_for_0029");
  }

  const maintenance = validateMaintenanceConfigurationImmutability(
    input.baseGraph.maintenanceConfiguration,
    input.successorMaintenanceConfiguration ?? input.baseGraph.maintenanceConfiguration,
  );
  if (input.priorLive?.enabled && input.successorLive.enabled) {
    assert(input.transportStability !== undefined, "web2_live_upgrade_transport_stability_required");
  }
  const transportStability = validateLiveTransportStability({
    priorLive: input.priorLive,
    successorLive: input.successorLive,
    priorFeedOwner: input.transportStability?.priorFeedOwner,
    successorFeedOwner: input.transportStability?.successorFeedOwner,
    hasActiveLiveBroadcast: input.transportStability?.hasActiveLiveBroadcast,
    maxEndedReplayUntilMs: input.transportStability?.maxEndedReplayUntilMs,
    nowMs: input.transportStability?.nowMs,
  });
  const origins = validateAndMergeExtraAllowedOrigins(input.baseGraph.allowedOrigins, input.extraAllowedOrigins ?? []);

  const preparedGraph = structuredClone(input.baseGraph);
  preparedGraph.allowedOrigins = origins.allowedOrigins;
  if (input.priorLive?.enabled) {
    preparedGraph.applicationBindings = preparedGraph.applicationBindings.filter((b) => !PRIOR_LIVE_APP_BINDINGS.has(b.name));
    preparedGraph.secretBindings = preparedGraph.secretBindings.filter((b) => !PRIOR_LIVE_SECRET_BINDINGS.has(b.name));
  }

  const applied = applyWeb2LiveToGraph(preparedGraph, input.successorLive);
  let secretCustodyVerified = false;
  if (input.verifySecretCustody) {
    await verifyWeb2LiveSecretCustody(applied.graph);
    secretCustodyVerified = true;
  }

  const plan: Web2LiveUpgradePlanBody = {
    schema: "pirate.web2-live-upgrade-plan/1",
    liveEnabled: applied.liveEnabled,
    migrationTransition: {
      mode: transition.mode,
      profileId: transition.profileId,
      requiresPrivateDance: transition.requiresPrivateDance,
      allowedAlteredTables: [...transition.allowedAlteredTables],
      priorCount: transition.priorCount,
      successorCount: transition.successorCount,
      priorLedgerDigest: transition.priorLedgerDigest,
      successorLedgerDigest: transition.successorLedgerDigest,
      appendedNames: transition.appended.map((m) => m.name),
      appendedDigest: transition.appendedDigest,
    },
    maintenance: {
      immutable: maintenance.immutable,
      configurationDigest: maintenance.configurationDigest,
      intervalSeconds: maintenance.intervalSeconds,
      worstCaseHostLossGraceExpirySeconds: maintenance.worstCaseHostLossGraceExpirySeconds,
    },
    transportStability,
    allowedOrigins: [...applied.graph.allowedOrigins],
    extraAllowedOrigins: [...origins.extraAllowedOrigins],
    livePolicy: structuredClone(input.successorLive),
    secretCustodyVerified,
    warnings: maintenance.warnings,
    successorGraphDigest: profileDigest(JSON.parse(JSON.stringify(applied.graph))),
  };
  return { plan, planDigest: profileDigest(plan), successorGraph: applied.graph, transition };
}
