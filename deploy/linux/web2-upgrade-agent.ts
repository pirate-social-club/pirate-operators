import assert from "node:assert/strict";
import type { NativeGraph } from "./full-native-config.ts";
import { requireMaintenanceGraph } from "./web2-maintenance-transition.ts";
import { requireLiveGraph, verifyLiveSigningPolicy } from "./web2-live-release.ts";
import { join } from "node:path";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord } from "./installed-records.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import type { Web2UpgradeJournal } from "./web2-state-preserving-upgrade.ts";
import {
  optionalWeb2Record, optionalWeb2RestoreRecord, requireWeb2CollectorSelection, web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";
import type { Web2HostAgentConfig } from "./web2-host-agent.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "./web2-profile-authority.ts";

type UpgradeAgentInputs = Pick<Web2HostAgentConfig,
  "trust" | "installationId" | "registrationAuthority" | "upgrade" | "bootstrapFile" | "bindingPolicyFile"
>;

/** Before promotion, only the next generation may be issued. Once the host
 * admission is promoted, a restart retains the original activation purposes
 * without reopening upgrade signing. */
async function upgradePending(
  cfg: UpgradeAgentInputs,
  policy: Web2RuntimeBindingPolicy,
  now: () => number,
  candidate?: Record<string, unknown>,
) {
  const original = verifyRecord(
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
      join(policy.bindingDirectory, "web2-original.json"), 16 * 1024 ** 2,
    ), cfg.trust,
  );
  const live = verifyRecord(
    await readPrivateJSON<SignedRecord<Web2HostAdmission>>(policy.currentAdmissionFile),
    cfg.trust,
  );
  const pending = live.generation === policy.generation - 1;
  const at = now();
  assert(
    original.schema === "pirate.linux-web2-install-plan/1" &&
    original.generation === 1 &&
    cfg.upgrade?.originalPlanDigest === canonicalDigest(original) &&
    original.installationId === cfg.installationId &&
    original.durableScope === policy.graph.durableScope &&
    original.hostFingerprint === policy.hostFingerprint &&
    original.draft.origin === policy.origin &&
    canonicalDigest(original.registrationAuthority) === canonicalDigest(cfg.registrationAuthority) &&
    live.schema === "pirate.linux-web2-host-admission/1" &&
    live.installationId === cfg.installationId &&
    live.hostFingerprint === policy.hostFingerprint &&
    live.directoryInstallationId === original.draft.enrollment.installationId &&
    live.communityId === original.draft.enrollment.communityId &&
    live.draftDigest === canonicalDigest(original.draft) &&
    live.issuedAt <= at && live.issuedAt < live.expiresAt &&
    Array.isArray(live.revokedPlanIds) && !live.revokedPlanIds.includes(original.planId) &&
    (pending || (live.generation === policy.generation &&
      live.releaseArtifactDigest === policy.bootstrapArtifactDigest &&
      live.targetDigest === web2TargetDigest(policy.target, publicIngressFrom(policy.ingress), policy.nativeRuntimeDirectory))),
    "web2_agent_upgrade_lineage_mismatch",
  );
  if (candidate?.schema === "pirate.linux-web2-host-admission/1") {
    assert(
      candidate.communityId === live.communityId &&
      candidate.directoryInstallationId === live.directoryInstallationId &&
      candidate.draftDigest === live.draftDigest &&
      typeof candidate.issuedAt === "number" && Number.isSafeInteger(candidate.issuedAt) &&
      candidate.issuedAt >= policy.issuedAt && candidate.issuedAt <= at &&
      candidate.expiresAt === policy.expiresAt &&
      Array.isArray(candidate.revokedPlanIds) && candidate.revokedPlanIds.length === 0,
      "web2_agent_upgrade_admission_mismatch",
    );
  }
  return pending;
}

export async function upgradeSigningGuard(
  cfg: UpgradeAgentInputs,
  policy: Web2RuntimeBindingPolicy,
  now: () => number,
  bootstrapDigest: string,
) {
  const pendingAtOpen = policy.generation === 1 || await upgradePending(cfg, policy, now);
  const beforeSign = async (generation: number, body: Record<string, unknown>) => {
    // Also bind to the policy retained when the agent opened, including on generation one.
    if (body.schema === "pirate.complete-linux-web2-release/1" && Object.hasOwn(body, "requiredRoles")) {
      requireMaintenanceGraph(policy, body.graph as NativeGraph);
      await verifyLiveSigningPolicy(policy, cfg.trust);
      requireLiveGraph(policy, body.graph as NativeGraph);
      requireWeb2CollectorSelection(policy, body.graph as NativeGraph);
    }
    if (policy.generation === 1) return;
    const current = await readPrivateJSON<unknown>(cfg.bindingPolicyFile, 16 * 1024 ** 2);
    assert(cfg.upgrade && cfg.upgrade.successorPolicyDigest === canonicalDigest(current), "web2_agent_policy_binding_mismatch");
    const bootstrap = await readPrivateJSON<unknown>(cfg.bootstrapFile, 16 * 1024 ** 2);
    assert(bootstrapDigest === canonicalDigest(bootstrap), "web2_agent_bootstrap_changed");
    const at = now();
    assert(policy.issuedAt <= at && at < policy.expiresAt, "web2_agent_policy_window_inactive");
    const pending = await upgradePending(cfg, policy, now, body);
    if (generation === 1) return;
    assert(pending, "web2_agent_upgrade_already_promoted");
    const refusal = "web2_agent_upgrade_operation_mismatch";
    const directory = policy.bindingDirectory;
    assert(await optionalWeb2RestoreRecord(join(directory, "web2-restore-journal.json")) === null, refusal);
    // The runner persists prepared before the first signature and advances
    // to staged only after all four. A rolled-back admission alone grants nothing.
    const op = await optionalWeb2Record<Web2UpgradeJournal>(join(directory, "web2-upgrade-journal.json"));
    assert(
      op?.schema === "pirate.web2-state-preserving-upgrade-journal/1" &&
      op.phase === "prepared" &&
      op.installationId === cfg.installationId &&
      op.durableScope === policy.graph.durableScope &&
      op.previousGeneration === policy.generation - 1 &&
      op.targetGeneration === policy.generation &&
      op.targetDigest === web2TargetDigest(policy.target, publicIngressFrom(policy.ingress), policy.nativeRuntimeDirectory) &&
      op.originalPlanDigest === cfg.upgrade.originalPlanDigest &&
      op.priorPolicyDigest === cfg.upgrade.priorPolicyDigest &&
      op.successorPolicyDigest === cfg.upgrade.successorPolicyDigest &&
      op.successorBootstrapDigest === cfg.upgrade.successorBootstrapDigest &&
      op.controllerApprovalDigest === cfg.upgrade.controllerApprovalDigest,
      refusal,
    );
  };
  return { pendingAtOpen, beforeSign };
}

/** Keep the prior emitted unit for rollback. The installed unit name is stable. */
export function emittedAgentPath(directory: string, unit: string, generation: number) {
  return join(directory, generation === 1 ? unit : "gen-" + generation + "-" + unit);
}
