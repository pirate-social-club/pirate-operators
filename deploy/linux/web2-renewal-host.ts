import {
  inspectPromotionWitness,
  type PromotionTransition,
} from "./web2-renewal-applied.ts";
import {
  inspectAppliedActivation,
  type RenewalController,
} from "./web2-renewal-installed.ts";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hashJson, insist } from "../../packages/community/common.ts";
import type { HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import { readWeb2RenewalRegistration } from "./web2-renewal-registration.ts";
import type { Web2PublishingRenewal } from "../../apps/community-wizard/server/web2-publishing-renewal.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
} from "../../packages/community/web2-native-business-binding.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../../packages/community-setup/linux-web2-profile.ts";
import {
  rawDigest,
  privateDirectory,
  type OperationLease,
} from "./backend-state.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import type { FullRelease, Web2BootstrapRelease } from "./installed-release.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import {
  readWeb2HostAdmission,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import { requiresWeb2RecoveryOriginal } from "./web2-recovery-journal.ts";
import {
  applyWeb2PolicyFeatures,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import type { Web2NativeUpgrade } from "../../packages/community/web2-native-business-binding.ts";
import {
  readVerifiedCompletedWeb2Upgrade,
  type CompletedWeb2UpgradeReceipt,
  type UpgradePredecessor,
  type Web2RestoreCompletedReceipt,
} from "./web2-state-preserving-upgrade.ts";

type Host = Awaited<ReturnType<Web2PublishingRenewal["inspect"]>>["host"];
export interface Web2RenewalHostInputs {
  lease: Pick<OperationLease, "assertHeld" | "installationId">;
  now(): number; // Host clock in milliseconds.
  wizardDirectory: string;
  trust: TrustAnchor;
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  /** Exact release already verified by the foreground installation owner.
   * Never select this from the launch file being inspected. */
  runningRelease: SignedRecord<FullRelease>;
  publisherPolicy: Readonly<HostedPolicy>;
  managedInputsTrust: TrustAnchor;
  previous: SignedRecord<InstalledWeb2ManagedServiceInputs>;
}
const unsettled = "web2_renewal_host_unsettled";
const same = (a: unknown, b: unknown) =>
  canonicalDigest(a) === canonicalDigest(b);
const limit = 16 * 1024 ** 2;

// Check directory entries, including null files, broken symlinks and staging
// remnants. The binder deliberately creates one empty activation slot.
export function cutoverFence(digest: string) {
  insist(rawDigest(digest), unsettled, 409);
  return (
    JSON.stringify({
      schema: "pirate.web2-renewal-cutover/1",
      archiveDigest: digest,
    }) + "\n"
  );
}

// Recovery keeps immutable predecessors even when a later attempt rolls back.
// Accept only the current upgrade and its linked ancestors. The installed
// projection separately authenticates the active signed records under lease.
async function checkRecoveryHistory(p: Web2RuntimeBindingPolicy, names: string[]) {
  const read = <T>(name: string, max = limit) => readPrivateJSON<T>(join(p.bindingDirectory, name), max);
  const current = await read<CompletedWeb2UpgradeReceipt>("web2-upgrade-completed.json");
  const upgrade = await read<Web2NativeUpgrade>("web2-upgrade.json");
  insist(current.installationId === p.installationId &&
    current.durableScope === p.graph.durableScope && current.generation === p.generation &&
    current.upgradeDigest === nativeDigest(upgrade), unsettled, 409);
  const archives = new Map<string, UpgradePredecessor>();
  const restored = "web2-restore-completed.json";
  for (const name of names) {
    if (name === restored) continue;
    const saved = await read<UpgradePredecessor>(name);
    const digest = canonicalDigest(saved);
    insist(name === "web2-upgrade-predecessor-" + digest + ".json" &&
      rawDigest(saved.launchDigest) && rawDigest(saved.successorPolicyDigest) &&
      saved.receipt.upgradeDigest === nativeDigest(saved.upgrade), unsettled, 409);
    archives.set(digest, saved);
  }
  const lineage = new Map<number, CompletedWeb2UpgradeReceipt>();
  let receipt = current, record = upgrade;
  for (;;) {
    lineage.set(receipt.generation, receipt);
    if (!receipt.predecessorDigest) break;
    const prior = archives.get(receipt.predecessorDigest);
    insist(prior && prior.receipt.generation < receipt.generation &&
      prior.receipt.generation === record.previousGeneration &&
      prior.receipt.upgradeDigest === record.previousUpgradeDigest &&
      prior.receipt.successorPolicyDigest === receipt.priorPolicyDigest &&
      prior.successorPolicyDigest === receipt.successorPolicyDigest, unsettled, 409);
    receipt = prior.receipt;
    record = prior.upgrade;
  }
  // Recreating the same generation changes its applied container lifetimes.
  const identity = ({ activationPin: _, ...rest }: CompletedWeb2UpgradeReceipt) => rest;
  for (const saved of archives.values()) {
    const linked = lineage.get(saved.receipt.generation);
    insist(linked && same(identity(saved.receipt), identity(linked)) &&
      linked.originalDigest === current.originalDigest &&
      linked.originalPlanDigest === current.originalPlanDigest &&
      linked.installationId === p.installationId &&
      linked.durableScope === p.graph.durableScope, unsettled, 409);
  }
  if (names.includes(restored)) {
    // It lists every object stored since the upgrade.
    const done = await read<Web2RestoreCompletedReceipt>(restored, Number.POSITIVE_INFINITY);
    const prior = done.predecessorDigest && archives.get(done.predecessorDigest);
    insist(done.schema === "pirate.web2-pre-migration-restore-completed/1" &&
      prior && prior.receipt.generation === p.generation &&
      done.restoredReceiptDigest === canonicalDigest(current) &&
      done.originalDigest === current.originalDigest &&
      done.installationId === p.installationId && done.durableScope === p.graph.durableScope &&
      done.restoredGeneration === p.generation && done.priorPolicyDigest === current.successorPolicyDigest &&
      done.successorPolicyDigest === prior.successorPolicyDigest &&
      done.targetGeneration !== undefined && done.targetGeneration > p.generation &&
      done.upgradeDigest && rawDigest(done.upgradeDigest) &&
      rawDigest(done.backupManifestSha256), unsettled, 409);
  }
}

async function checkIdle(
  p: Web2RuntimeBindingPolicy,
  wizard: string,
  installed: boolean,
  cutover?: string,
) {
  const admission = dirname(p.currentAdmissionFile);
  const conflicts = [
    "web2-renewal-cutover",
    "web2-upgrade",
    "web2-restore",
    "web2-original-native",
    "web2-publishing-activation",
    "web2-private-practice-activation",
    "web2-activation-sidecar",
    "maintenance-guard.json",
    "web2-signing-sidecar.json.",
  ];
  for (const directory of new Set([
    p.bindingDirectory,
    admission,
    wizard,
    p.target.maintenanceDirectory,
  ])) {
    await privateDirectory(directory);
    const history: string[] = [];
    for (const name of await readdir(directory)) {
      if (installed && p.generation > 1 && directory === p.bindingDirectory &&
        (name === "web2-restore-completed.json" ||
          /^web2-upgrade-predecessor-[a-f0-9]{64}\.json$/.test(name))) {
        history.push(name);
        continue;
      }
      if (
        cutover &&
        directory === p.bindingDirectory &&
        name === "web2-renewal-cutover.json"
      ) {
        insist(
          (await readPrivateText(join(directory, name))) ===
            cutoverFence(cutover),
          unsettled,
          409,
        );
        continue;
      }
      if (
        installed &&
        p.generation > 1 &&
        directory === p.bindingDirectory &&
        (name === "web2-original-native.json" ||
          name === "web2-upgrade.json" ||
          name === "web2-upgrade-completed.json")
      )
        continue;
      if (
        installed &&
        p.privatePracticeTemplate &&
        ((directory === p.bindingDirectory &&
          name === "web2-private-practice-activation-applied.json") ||
          (directory === admission &&
            name === "web2-private-practice-activation.json") ||
          (directory === wizard && name === "web2-activation-sidecar.json"))
      )
        continue;
      if (
        installed &&
        directory === p.bindingDirectory &&
        name === "web2-publishing-activation-applied.json"
      )
        continue;
      if (directory === admission && name === "web2-publishing-activation.json")
        continue;
      insist(
        !conflicts.some((prefix) => name.startsWith(prefix)) &&
          !/^\.web2-.*\.tmp/.test(name),
        unsettled,
        409,
      );
    }
    if (history.length) {
      try {
        await checkRecoveryHistory(p, history);
      } catch {
        insist(false, unsettled, 409);
      }
    }
  }
  if (!installed)
    insist(
      (await readPrivateText(
        join(admission, "web2-publishing-activation.json"),
      )) === "",
      unsettled,
      409,
    );
}

/** Read-only projection for a registered-before-install gen-1 host. The caller
 * serializes the full action under the foreground lease and Wizard busy guard.
 * No runtime probing, recovery, managed calls or signing. */
export async function inspectWeb2RenewalHost(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
): Promise<Host> {
  return inspectOriginal(input, value, null);
}

/** Install-first only. Hold the foreground lease and Wizard busy guard for
 * the entire action. Never retry with a different plan shape after refusal. */
export async function inspectInstalledWeb2RenewalHost(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController,
): Promise<Host> {
  insist(typeof controller?.inspect === "function", unsettled, 409);
  return inspectOriginal(input, value, controller);
}

// Reconstruct the historical host fields of an approved intent only after
// verifying the live, restarted successor. Never use as a current host read.
export async function inspectAppliedRenewalWitness(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController,
  transition: PromotionTransition,
): Promise<Host> {
  insist(
    typeof controller?.inspect === "function" && transition,
    unsettled,
    409,
  );
  return inspectOriginal(input, value, controller, structuredClone(transition));
}

// Only the target signing records come from the pinned archive. Keep
// registration, plan, admission, application and running observations live.
export async function inspectCutoverTarget(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController,
  pin: string,
) {
  insist(
    rawDigest(pin) && typeof controller?.inspect === "function",
    unsettled,
    409,
  );
  return inspectOriginal(input, value, controller, undefined, pin);
}

async function inspectOriginal(
  input: Web2RenewalHostInputs,
  value: LinuxWeb2Draft,
  controller: RenewalController | null,
  transition?: PromotionTransition,
  targetPin?: string,
): Promise<Host> {
  const installed = controller !== null;
  const { lease, now, ...records } = input;
  const captured = structuredClone(records);
  const { trust, runningRelease, wizardDirectory } = captured;
  const current = linuxWeb2DraftFrom(value);
  await lease.assertHeld();
  const p = verifyRecord(captured.policy, trust),
    bootstrap = verifyRecord(captured.bootstrap, trust);
  const {
    installationId,
    bindingDirectory: dir,
    currentAdmissionFile,
    hostFingerprint,
    generation,
  } = p;
  const ingress = publicIngressFrom(p.ingress);
  const targetDigest = web2TargetDigest(
    p.target,
    ingress,
    p.nativeRuntimeDirectory,
  );
  insist(
    p.schema === "pirate.web2-runtime-binding-policy/1" &&
      (generation === 1 ||
        (installed && Number.isSafeInteger(generation) && generation > 1)) &&
      !requiresWeb2RecoveryOriginal(p) &&
      !p.privatePractice &&
      (!p.privatePracticeTemplate ||
        (installed &&
          p.publisherCustody &&
          p.preassignedCommunityKey)) &&
      bootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
      p.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      p.bootstrapSourceDigest === bootstrap.sourceDigest &&
      installationId === lease.installationId &&
      p.target.installationId === installationId &&
      p.graph.installationId === installationId &&
      p.graph.releaseRoot === bootstrap.root &&
      p.graph.stateRoots.configuration === dir &&
      p.origin === current.origin &&
      ingress.origin === p.origin &&
      basename(currentAdmissionFile) === "web2-host-admission.json",
    unsettled,
    409,
  );
  await checkIdle(
    p,
    wizardDirectory,
    installed,
    targetPin ?? transition?.cutoverDigest,
  );
  const read = <T>(name: string) =>
    readPrivateJSON<T>(join(dir, "web2-" + name + ".json"), limit);
  const record = await read<SignedRecord<Web2InstallPlan>>("original");
  const plan = verifyRecord(record, trust);
  const { planId } = plan;
  const draft = linuxWeb2DraftFrom(plan.draft);
  const planDigest = canonicalDigest(plan);
  insist(
    same(plan.draft, draft) &&
      plan.installationId === installationId &&
      plan.generation === 1 &&
      plan.hostFingerprint === hostFingerprint &&
      (generation === 1 ? plan.targetDigest === targetDigest : true) &&
      (installed
        ? plan.enrollment.schema ===
            "pirate.linux-web2-installation-authorization/1" &&
          !Object.hasOwn(plan, "publishingAttachmentDigest") &&
          same(draft, {
            ...current,
            enrollment: { ...current.enrollment, operations: [] },
          })
        : plan.enrollment.schema ===
            "pirate.linux-web2-enrollment-evidence/1" &&
          same(draft, current)) &&
      (p.preassignedCommunityKey === undefined ||
        p.preassignedCommunityKey === draft.configuration.communityKey),
    unsettled,
    409,
  );
  const { attachment, registrationTransaction } =
    await readWeb2RenewalRegistration(
      plan,
      captured,
      current,
      targetPin
        ? join(dir, "renewal-archives", targetPin, "successor")
        : undefined,
    );
  const { selection } = attachment;
  const activationFile = join(
    dirname(currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  let activePlanDigest = planDigest;
  let activeUpgradeDigest: string | null = null;
  let originalAdmission: Web2HostAdmission | undefined;
  if (generation === 1) {
    const launch = await read<Web2LaunchConfiguration>("launch");
    const release = verifyRecord(runningRelease, trust);
    const graph = applyWeb2PolicyFeatures(
      {
        ...p.graph,
        directoryRuntimeBinding: JSON.stringify(draft.deployment),
        applicationBindings: [
          ...p.graph.applicationBindings,
          { name: "COMMUNITY_NAME", text: draft.name },
          { name: "PLAN_ID", text: draft.deployment.planId },
          { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile },
          ...(installed
            ? []
            : [
                {
                  name: "OWNER_GRANT_JSON",
                  text: JSON.stringify(selection.grant),
                },
                {
                  name: "OWNER_AUTHORIZATION_JSON",
                  text: JSON.stringify(attachment.authorization),
                },
                {
                  name: "WEB2_PUBLISHING_ATTACHMENT_SHA256",
                  text: attachment.digest,
                },
                {
                  name: "WEB2_PUBLISHING_ATTACHMENT_JSON",
                  text: JSON.stringify(attachment),
                },
                {
                  name: "WEB2_PUBLISHING_SELECTION_SHA256",
                  text: selection.selectionDigest,
                },
                {
                  name: "OWNER_GRANT_ADMISSION_REFERENCE",
                  text: selection.admissionReference,
                },
              ]),
        ],
      },
      p,
      draft,
    );
    insist(
      same(release, {
        ...bootstrap,
        schema: "pirate.complete-linux-web2-release/1",
        graph,
        requiredRoles: graph.requiredRoles,
      }) &&
        same(launch, {
          schema: "pirate.linux-web2-launch/1",
          release: runningRelease,
          applicationRelease: launch.applicationRelease,
          trust,
          currentAdmissionFile,
          minimumGeneration: generation,
          privateRuntimeDirectory: p.nativeRuntimeDirectory,
          maintenanceDirectory: p.target.maintenanceDirectory,
        }) &&
        same(
          verifyRecord(launch.applicationRelease, trust),
          web2ApplicationReleaseBody(release),
        ),
      unsettled,
      409,
    );
    await web2NativeOriginal(
      JSON.stringify({
        schema: "pirate.web2-native-application-original/1",
        record,
        release: launch.applicationRelease,
        trust,
        durableScope: graph.durableScope,
      }),
    );
    const bound = await read<{ admission: SignedRecord<Web2HostAdmission> }>(
      "bound-runtime",
    );
    originalAdmission = verifyRecord(bound.admission, trust);
    const intent = {
      schema: "pirate.web2-runtime-binding-intent/1",
      bootstrapDigest: canonicalDigest(captured.bootstrap),
      policyDigest: canonicalDigest(captured.policy),
      draft,
      ...(installed ? {} : { publishingAttachment: attachment }),
      release,
      admission: originalAdmission,
    };
    insist(
      same(await read("binding-intent"), intent) &&
        same(bound, {
          schema: "pirate.web2-bound-runtime/1",
          intent,
          release: runningRelease,
          applicationRelease: launch.applicationRelease,
          admission: bound.admission,
        }) &&
        same(await read("start-intent"), {
          planId,
          planDigest,
          installationId,
          targetDigest,
        }),
      unsettled,
      409,
    );
  } else {
    let verifiedUpgrade: Awaited<
      ReturnType<typeof readVerifiedCompletedWeb2Upgrade>
    >;
    try {
      verifiedUpgrade = await readVerifiedCompletedWeb2Upgrade({
        policy: captured.policy,
        bootstrap: captured.bootstrap,
        trust,
      });
    } catch {
      insist(false, unsettled, 409);
    }
    insist(
      verifiedUpgrade !== null &&
        same(verifiedUpgrade.launch.release, runningRelease) &&
        same(verifiedUpgrade.originalPlan, plan) &&
        verifiedUpgrade.upgradePlan.planId === planId &&
        same(verifiedUpgrade.upgradePlan.draft, draft),
      unsettled,
      409,
    );
    activePlanDigest = canonicalDigest(verifiedUpgrade.upgradePlan);
    activeUpgradeDigest = verifiedUpgrade.upgradeDigest;
  }
  let activation: Pick<
    Host,
    "activationDigest" | "privatePracticeActivationDigest"
  > = { activationDigest: null };
  if (controller) {
    await lease.assertHeld();
    activation = transition
      ? await inspectPromotionWitness(
          { ...captured, lease, now },
          current,
          transition,
          record,
          attachment,
          activationFile,
          controller,
        )
      : await inspectAppliedActivation(
          captured,
          record,
          attachment,
          activationFile,
          controller,
        );
    insist(same(await read("original"), record), unsettled, 409);
  }
  await checkIdle(
    p,
    wizardDirectory,
    installed,
    targetPin ?? transition?.cutoverDigest,
  );
  const admission = await readWeb2HostAdmission({
    path: currentAdmissionFile,
    trust,
    now,
    installationId,
    draft,
    releaseArtifactDigest: bootstrap.artifactDigest,
    targetDigest,
    hostFingerprint,
    minimumGeneration: generation,
    planId,
  });
  await lease.assertHeld();
  const time = now();
  insist(
    (originalAdmission === undefined
      ? p.issuedAt <= admission.issuedAt
      : // Only the current admission may have been refreshed. Reconstruct
        // the signed original under the unchanged policy and installation.
        same(originalAdmission, {
          ...admission,
          issuedAt: originalAdmission.issuedAt,
          expiresAt: p.expiresAt,
          revokedPlanIds: [],
        }) &&
        Number.isSafeInteger(originalAdmission.issuedAt) &&
        p.issuedAt <= originalAdmission.issuedAt &&
        originalAdmission.issuedAt <= admission.issuedAt) &&
      admission.generation === generation &&
      Number.isSafeInteger(p.issuedAt) &&
      Number.isSafeInteger(p.expiresAt) &&
      p.expiresAt <= admission.expiresAt &&
      Number.isSafeInteger(time) &&
      time < p.expiresAt &&
      admission.issuedAt <= time &&
      time < admission.expiresAt,
    unsettled,
    409,
  );
  return {
    state: "settled",
    installationId,
    planId,
    originalPlanDigest: planDigest,
    activePlanDigest: activePlanDigest,
    upgradeDigest: activeUpgradeDigest,
    ...activation,
    attachmentDigest: attachment.digest,
    draftDigest: hashJson(current),
    registrationTransaction,
  };
}
