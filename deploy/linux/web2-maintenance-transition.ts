import assert from "node:assert/strict";
import { profileDigest } from "./profile-canonical.ts";
import type { NativeGraph } from "./full-native-config.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import type { Web2MaintenanceConfiguration } from "./web2-live-upgrade-plan.ts";
import type { RewardsProfile } from "../../packages/rewards/contracts.ts";

type Policy = Web2RuntimeBindingPolicy;
type Clock = Web2MaintenanceConfiguration;
const refusal = "web2_maintenance_transition_invalid";
const binding = "MAINTENANCE_PREDECESSOR_CONFIGURATION";

/** The complete selection is part of the target signed by the controller. */
export interface Web2MaintenanceTransition {
  schema: "pirate.web2-maintenance-transition/1";
  installationId: string;
  priorGeneration: number;
  targetGeneration: number;
  schedulerRoot: string;
  priorPolicyBodyDigest: string;
  prior: Clock;
  successor: Clock;
}

function source(value: unknown, scope: string): Clock {
  const c = value as Clock;
  assert(c && typeof c === "object" && !Array.isArray(c) &&
    Object.keys(c).length === 6 && c.version === 1 && c.scope === scope &&
    /^[0-9a-f]{64}$/.test(scope) && typeof c.name === "string" &&
    /^[a-z][a-z0-9_-]{0,63}$/.test(c.name) && c.intervalSeconds === 300 &&
    Number.isSafeInteger(c.retryDelaySeconds) && c.retryDelaySeconds >= 1 && c.retryDelaySeconds <= 86400 &&
    Number.isSafeInteger(c.leaseMs) && c.leaseMs >= 30_000 && c.leaseMs <= 3_600_000, refusal);
  return { version: 1, scope, name: c.name, intervalSeconds: 300,
    retryDelaySeconds: c.retryDelaySeconds, leaseMs: c.leaseMs };
}

type ClockGraph = Policy["graph"];

function checkBindings(graph: ClockGraph) {
  assert(graph && Array.isArray(graph.applicationBindings) && Array.isArray(graph.secretBindings) &&
    Array.isArray(graph.actors) && graph.actors.every(actor => actor && Array.isArray(actor.bindings)), refusal);
  assert(![...graph.applicationBindings, ...graph.secretBindings,
    ...graph.actors.flatMap(actor => actor.bindings)].some(b => !b || b.name === binding), refusal);
}

/** A managed drawing closes and seals on this clock alone. The time between its
 * cutoff and seal deadline must outlast a run that hangs until its lease ends,
 * one retry delay and two more ticks. */
function requireDrawingClock(value: unknown, profile?: Pick<RewardsProfile, "drawingWallet" | "quicknet"> | null) {
  if (!profile || profile.drawingWallet === undefined) return;
  const clock = value as Clock | undefined, policy = profile.quicknet;
  assert(clock?.intervalSeconds === 60, "web2_drawing_requires_60s");
  assert(policy?.sealMarginMs !== undefined && policy.delayMs - policy.sealMarginMs >=
    clock.leaseMs + (clock.retryDelaySeconds + 120) * 1000, "web2_drawing_window_too_short");
}

/** The application refuses a profile it cannot parse, so only a readable one matters. */
function boundRewards(graph: ClockGraph): RewardsProfile[] {
  return graph.applicationBindings.flatMap(b => {
    if (b.name !== "REWARDS_PROFILE_JSON" || typeof b.text !== "string") return [];
    try { return [JSON.parse(b.text) as RewardsProfile]; } catch { return []; }
  });
}

/** Validate prior and current values even for a cold start from a signed release. */
export function validateMaintenanceGraph(graph: ClockGraph) {
  checkBindings(graph);
  for (const profile of boundRewards(graph)) requireDrawingClock(graph.maintenanceConfiguration, profile);
  if (!Object.hasOwn(graph, "maintenancePredecessorConfiguration")) return;
  const prior = source(graph.maintenancePredecessorConfiguration, graph.durableScope);
  assert(graph.maintenanceConfiguration && profileDigest(graph.maintenanceConfiguration) ===
    profileDigest({ ...prior, intervalSeconds: 60 }), refusal);
}

function selection(policy: Policy, priorGeneration: number, priorPolicyBodyDigest: string, value: unknown): Web2MaintenanceTransition {
  const { durableScope, stateRoots } = policy.graph;
  const prior = source(value, durableScope);
  assert(Number.isSafeInteger(priorGeneration) && priorGeneration > 0 &&
    Number.isSafeInteger(priorGeneration + 1) && /^[0-9a-f]{64}$/.test(priorPolicyBodyDigest) &&
    typeof stateRoots?.scheduler === "string" && stateRoots.scheduler.startsWith("/"), refusal);
  return { schema: "pirate.web2-maintenance-transition/1", installationId: policy.installationId,
    priorGeneration, targetGeneration: priorGeneration + 1, schedulerRoot: stateRoots.scheduler,
    priorPolicyBodyDigest, prior, successor: { ...prior, intervalSeconds: 60 } };
}

export function deriveMaintenanceTransition(prior: Policy, seconds: number) {
  assert(seconds === 60, refusal);
  return selection(prior, prior.generation, profileDigest(prior), prior.graph.maintenanceConfiguration);
}

/** The predecessor is derived when materializing the verified graph. It is
 * never accepted as an application binding or supplied by a raw policy graph. */
export function policyMaintenance(policy: Policy): Web2MaintenanceTransition | undefined {
  const { graph, target } = policy;
  assert(target && typeof target === "object" && !Array.isArray(target), refusal);
  checkBindings(graph);
  assert(!Object.hasOwn(graph, "maintenancePredecessorConfiguration"), refusal);
  // Refuse before signing. Every rendered graph is checked again above.
  for (const selection of [policy.privatePracticeTemplate, policy.privatePractice])
    requireDrawingClock(graph.maintenanceConfiguration, selection?.rewards?.profile);
  if (!Object.hasOwn(target, "maintenanceTransition")) return;
  const change = target.maintenanceTransition;
  assert(change, refusal);
  const expected = selection(policy, policy.generation - 1, change.priorPolicyBodyDigest, change.prior);
  assert(graph.maintenanceConfiguration && profileDigest(change) === profileDigest(expected) &&
    profileDigest(graph.maintenanceConfiguration) === profileDigest(expected.successor), refusal);
  return expected;
}

export function requireMaintenanceContinuity(prior: Policy, next: Policy) {
  // An upgrade happens in the middle of a day, so neither limit may fall then.
  const before = policySpeechUnits(prior), after = policySpeechUnits(next);
  for (const key of ["speechMemberDailyUnits", "speechGuestDailyUnits"] as const)
    assert((after[key] ?? 0) >= (before[key] ?? 0), "web2_speech_units_lowered");
  policyMaintenance(prior);
  const change = policyMaintenance(next);
  if (change) {
    assert(profileDigest(change) === profileDigest(deriveMaintenanceTransition(prior, 60)), refusal);
  } else {
    assert(profileDigest(prior.graph.maintenanceConfiguration) ===
      profileDigest(next.graph.maintenanceConfiguration), "web2_maintenance_changed_without_transition");
  }
}

/** Speech units a day that an upgrade may raise, and how the ledger reads each. */
export const SPEECH_RAISES = {
  speechDailyUnits: "SPEECH_DAILY_UNITS",
  speechMemberDailyUnits: "SPEECH_MEMBER_DAILY_UNITS",
  speechGuestDailyUnits: "SPEECH_GUEST_DAILY_UNITS",
} as const;
export type SpeechRaises = { [key in keyof typeof SPEECH_RAISES]?: number };
export const speechRaiseKeys = Object.keys(SPEECH_RAISES) as (keyof SpeechRaises)[];
/** Only the amounts that the value names. */
export const speechRaises = (value: SpeechRaises): SpeechRaises =>
  Object.fromEntries(speechRaiseKeys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));

/** The raised amounts. One that is absent stays as signed. */
export function policySpeechUnits(
  policy: Pick<Policy, keyof SpeechRaises | "privatePractice" | "privatePracticeTemplate">,
): SpeechRaises {
  if (!speechRaiseKeys.some((key) => Object.hasOwn(policy, key))) return {};
  const learning = (policy.privatePractice ?? policy.privatePracticeTemplate)?.learning;
  assert(learning?.speechBudget.className === "SpeechBudget", "web2_speech_units_invalid");
  const signed = learning.speechAdmission, total = policy.speechDailyUnits ?? signed.dailyUnits;
  // A site signed without a limit for one member cannot be given one here.
  const range = {
    speechDailyUnits: [signed.dailyUnits, Infinity],
    speechMemberDailyUnits: [signed.perAccountDailyUnits ?? Infinity, total],
    speechGuestDailyUnits: [signed.telegramTrialUnits, total - signed.websiteStudyReservedUnits],
  } as const;
  for (const key of speechRaiseKeys) {
    if (!Object.hasOwn(policy, key)) continue;
    const units = policy[key], [least, most] = range[key];
    assert(typeof units === "number" && Number.isSafeInteger(units) && units >= least && units <= most,
      "web2_speech_units_invalid");
  }
  return speechRaises(policy);
}

/** What the policy adds to the graph at materialization, and nothing else. */
export function requireMaintenanceGraph(policy: Policy, graph: NativeGraph) {
  const raised = policySpeechUnits(policy);
  assert(speechRaiseKeys.every((key) => graph[key] === raised[key]), "web2_speech_units_launch_mismatch");
  const change = policyMaintenance(policy);
  validateMaintenanceGraph(graph);
  assert(graph.installationId === policy.installationId &&
    graph.durableScope === policy.graph.durableScope &&
    typeof graph.stateRoots?.scheduler === "string" && graph.stateRoots.scheduler === policy.graph.stateRoots?.scheduler &&
    graph.maintenanceConfiguration && policy.graph.maintenanceConfiguration &&
    profileDigest(graph.maintenanceConfiguration) === profileDigest(policy.graph.maintenanceConfiguration) &&
    (change ? graph.maintenancePredecessorConfiguration &&
      profileDigest(graph.maintenancePredecessorConfiguration) === profileDigest(change.prior)
      : !Object.hasOwn(graph, "maintenancePredecessorConfiguration")), "web2_maintenance_launch_mismatch");
}
