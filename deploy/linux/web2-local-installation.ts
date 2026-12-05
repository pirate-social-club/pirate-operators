import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { checkRegisteredInstallApproval } from "./web2-installation-reselection.ts";
import { dirname, join } from "node:path";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {needsRegistrationWitness} from "./web2-plan-signing.ts";
import type { Hex } from "viem";
import { canonical, CommunityError, insist } from "../../packages/community/common.ts";
import {
  retainWeb2Record as retain,
  optionalWeb2Record as optionalRecord,
  web2TargetDigest,
} from "./web2-runtime-binding.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
  type LinuxWeb2Installation,
  type LinuxWeb2Observation,
  type LinuxWeb2PlanSelection,
  type LinuxWeb2PlanSummary,
} from "../../packages/community-setup/linux-web2-profile.ts";
import {
  verifyInstalledRelease,
  installedExecutionPaths,
  type FullRelease,
} from "./installed-release.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  privateDirectory,
  processIdentity,
  sameProcess,
  syncDirectory,
  type OperationLease,
} from "./backend-state.ts";
import {
  CONTAINER_START_BUDGET_MS,
  CONTAINER_STOP_BUDGET_MS,
  createLocalController,
  type InstalledTarget,
} from "./local-target-controller.ts";
import {
  authenticateWeb2InstallEnrollment,
  ownWeb2ChainAuthority,
  readWeb2HostAdmission,
  type Web2ChainAuthority,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import {
  INSTALLATION_INGRESS_WAIT_MS,
  IngressStartupFailure,
  PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
  REGISTERED_INGRESS_WAIT_MS,
  inspectCommunityCapabilities,
  inspectCommunityIngress,
  publicIngressFrom,
  retainPublicIngress,
  startPublicIngress,
  waitForCommunityIngress,
  waitForPublishingCapabilities,
  type CommunityIngressWaitObservation,
  type PublicIngress,
} from "./public-ingress.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
} from "../../packages/community/web2-native-business-binding.ts";

export const PUBLISHING_ACTIVATION_SAFETY_MARGIN_MS = 30_000;

/** Minimum host-admission time remaining (ms) required before starting a
 * previously stopped container to activate publishing and verify capabilities. */
export function publishingActivationStartAdmissionBufferMs(
  hasInstallationProbe: boolean,
  containerCount = 1,
) {
  const count = Math.max(1, containerCount);
  const readinessMs = hasInstallationProbe
    ? INSTALLATION_INGRESS_WAIT_MS
    : REGISTERED_INGRESS_WAIT_MS;
  return (
    CONTAINER_START_BUDGET_MS * count +
    readinessMs +
    PUBLISHING_CAPABILITY_PROBE_BUDGET_MS +
    PUBLISHING_ACTIVATION_SAFETY_MARGIN_MS
  );
}

/** Minimum host-admission time remaining (ms) required before stopping a
 * running community container to apply a newly written publishing activation. */
export function publishingActivationAdmissionBufferMs(
  hasInstallationProbe: boolean,
  containerCount = 1,
) {
  const count = Math.max(1, containerCount);
  return (
    CONTAINER_STOP_BUDGET_MS * count +
    publishingActivationStartAdmissionBufferMs(hasInstallationProbe, count)
  );
}

interface PublishingActivationRestartIntent {
  schema: "pirate.web2-publishing-activation-restart/1";
  planId: string;
  planDigest: string;
  activationDigest: string;
  containers: Array<{
    key: string;
    id: string;
    running: boolean;
    startedAt: string;
  }>;
}

async function writeAtomicPrivateJson(path: string, value: unknown) {
  const temporary = path + ".tmp-" + randomBytes(12).toString("hex");
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(canonical(value) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Installed host-only inputs. No request can replace these with browser fields. */
export interface Web2InstallationHostInputs {
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  trust: TrustAnchor;
  lease: OperationLease;
  target: InstalledTarget;
  ingress: PublicIngress;
  chain: Web2ChainAuthority;
  currentAdmissionFile: string;
  minimumGeneration: number;
  planDirectory: string;
  hostFingerprint: string;
  nativeRuntimeDirectory: string;
  now: () => number;
  checkVacancy?(plan: Web2InstallPlan, created: boolean): Promise<void>;
  signProfile(
    body: Web2InstallPlan,
    generation: number,
    registrationWitness?: Hex,
  ): Promise<SignedRecord<Web2InstallPlan>>;
}
export interface Web2InstalledService extends LinuxWeb2Installation {
  resumeOriginal(): Promise<LinuxWeb2Observation | null>;
  shutdownService(): Promise<void>;
}
export async function createWeb2Installation(
  input: Web2InstallationHostInputs,
  signal?: AbortSignal,
): Promise<Web2InstalledService> {
  const { lease, signProfile, now, checkVacancy } = input;
  const selected = structuredClone({
    release: input.release,
    applicationRelease: input.applicationRelease,
    trust: input.trust,
    target: input.target,
    currentAdmissionFile: input.currentAdmissionFile,
    minimumGeneration: input.minimumGeneration,
    planDirectory: input.planDirectory,
    hostFingerprint: input.hostFingerprint,
    nativeRuntimeDirectory: input.nativeRuntimeDirectory,
  });
  const chain = ownWeb2ChainAuthority(input.chain),
    ingress = publicIngressFrom(input.ingress);
  const release = await verifyInstalledRelease(
    selected.release,
    selected.trust,
  );
  assert(
    release.schema === "pirate.complete-linux-web2-release/1",
    "explicit_web2_release_required",
  );
  assert(
    canonicalDigest(
      verifyRecord(selected.applicationRelease, selected.trust),
    ) === canonicalDigest(web2ApplicationReleaseBody(release)),
    "application_release_identity_changed",
  );
  assert(
    lease.installationId === release.graph.installationId &&
      selected.target.installationId === lease.installationId,
  );
  assert(
    Number.isSafeInteger(selected.minimumGeneration) &&
      selected.minimumGeneration > 0 &&
      typeof now === "function",
  );
  assert(
    selected.planDirectory === release.graph.stateRoots.configuration,
    "owned_install_configuration_root_required",
  );
  assert(
    selected.target.containers.every((c) =>
      c.ports.every((p) => p.ip === "127.0.0.1"),
    ),
    "private_application_ports_required",
  );
  assert(
    selected.target.containers.some(
      (c) =>
        c.imageId === release.imageId &&
        c.ports.some((p) => p.host === Number(new URL(ingress.upstream).port)),
    ),
    "actual_private_application_upstream_required",
  );
  await privateDirectory(selected.nativeRuntimeDirectory);
  assert(
    selected.target.allowedWritableRoots.some(
      (root) =>
        selected.nativeRuntimeDirectory === root ||
        selected.nativeRuntimeDirectory.startsWith(root + "/"),
    ),
    "owned_native_runtime_directory_required",
  );
  const nativeLaunchFile = join(selected.planDirectory, "web2-launch.json"),
    execution = installedExecutionPaths(release);
  assert(
    selected.target.containers.some(
      (c) =>
        c.imageId === release.imageId &&
        canonicalDigest(c.argv) ===
          canonicalDigest([
            execution.node,
            join(release.root, "full-launch.mjs"),
            nativeLaunchFile,
          ]),
    ),
    "exact_web2_native_launch_required",
  );
  const targetDigest = web2TargetDigest(
      selected.target,
      ingress,
      selected.nativeRuntimeDirectory,
    ),
    originalPath = join(selected.planDirectory, "web2-original.json");
  const controller = await createLocalController(selected.target, lease);
  let closed = false,
    busy = false,
    edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  let ingressFailure: IngressStartupFailure | undefined;
  let inFlightActivation:
    | { key: string; promise: Promise<LinuxWeb2Observation> }
    | undefined;
  let idle = Promise.resolve(),
    finish: () => void = () => {};
  const open = async () => {
    assert(!closed && !signal?.aborted, "web2_installer_closed_or_cancelled");
    await lease.assertHeld();
  };
  const exclusive = async <T>(action: () => Promise<T>) => {
    assert(!busy, "web2_installation_operation_in_progress");
    busy = true;
    idle = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      return await action();
    } finally {
      busy = false;
      finish();
    }
  };
  async function authorize(
    draft: LinuxWeb2Draft,
    planId?: string,
    retainedGeneration = selected.minimumGeneration,
  ) {
    await open();
    assert(
      draft.origin === ingress.origin &&
        canonicalDigest(draft.deployment) ===
          canonicalDigest(JSON.parse(release.graph.directoryRuntimeBinding)),
      "installed_web2_deployment_changed",
    );
    await verifyInstalledRelease(selected.release, selected.trust);
    const host = () =>
      readWeb2HostAdmission({
        path: selected.currentAdmissionFile,
        trust: selected.trust,
        now,
        installationId: lease.installationId,
        draft,
        releaseArtifactDigest: release.artifactDigest,
        targetDigest,
        hostFingerprint: selected.hostFingerprint,
        minimumGeneration: Math.max(
          selected.minimumGeneration,
          retainedGeneration,
        ),
        ...(planId ? { planId } : {}),
      });
    await host();
    let registrationWitness: Hex | undefined;
    const evidence = await authenticateWeb2InstallEnrollment(chain, draft, raw => {
      if (needsRegistrationWitness(draft)) registrationWitness = raw;
    });
    const admission = await host();
    const actual = await controller.inspectHost(AbortSignal.timeout(45000));
    assert(
      actual.supported && actual.fingerprint === selected.hostFingerprint,
      "web2_installed_host_changed",
    );
    await host();
    await open();
    return { evidence, admission, registrationWitness };
  }
  async function load(selection: LinuxWeb2PlanSelection) {
    await open();
    assert(Object.keys(selection).sort().join(",") === "planDigest,planId");
    const record =
        await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath),
      body = verifyRecord(record, selected.trust);
    assert.deepEqual(Object.keys(body).sort(), ["schema","planId","installationId","durableScope","generation","draft","releaseArtifactDigest","releaseSourceDigest","targetDigest","hostFingerprint","enrollment","registrationAuthority",...(Object.hasOwn(body,"publishingAttachmentDigest") ? ["publishingAttachmentDigest"] : [])].sort(),"original_web2_installation_fields_changed");
    assert(
      body.schema === "pirate.linux-web2-install-plan/1" &&
        body.planId === selection.planId &&
        canonicalDigest(body) === selection.planDigest &&
        body.installationId === lease.installationId &&
        body.durableScope === release.graph.durableScope &&
        body.releaseArtifactDigest === release.artifactDigest &&
        body.releaseSourceDigest === release.sourceDigest &&
        body.publishingAttachmentDigest === selected.applicationRelease.body.publishingAttachmentDigest &&
        body.targetDigest === targetDigest &&
        body.hostFingerprint === selected.hostFingerprint,
      "original_web2_installation_changed",
    );
    assert(
      Number.isSafeInteger(body.generation) &&
        body.generation >= selected.minimumGeneration,
      "original_web2_generation_invalid",
    );
    assert(
      canonicalDigest(linuxWeb2DraftFrom(body.draft)) ===
        canonicalDigest(body.draft),
    );
    return { record, body };
  }
  const selectionFor = (p: Web2InstallPlan) => ({
    planId: p.planId,
    planDigest: canonicalDigest(p),
  });
  function summary(p: Web2InstallPlan): LinuxWeb2PlanSummary {
    return {
      ...selectionFor(p),
      installationId: p.installationId,
      binding: {
        generation: p.generation,
        planId: p.planId,
        durableScope: p.durableScope,
        releaseArtifactDigest: p.releaseArtifactDigest as Hex,
        releaseSourceDigest: p.releaseSourceDigest as Hex,
        targetDigest: p.targetDigest,
        hostFingerprint: p.hostFingerprint,
      },
      summary: {
        name: p.draft.name,
        origin: p.draft.origin,
        communityId: p.draft.enrollment.communityId,
        controller: p.draft.configuration.controller,
        publisher: p.draft.configuration.publisher,
        registrationTransaction:
          p.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
            ? p.enrollment.transactionHash
            : null,
        verifiedListing: false,
        namesEnabled: false,
        learningEnabled: false,
        danceEnabled: false,
      },
    };
  }
  function installationProbe(body: Web2InstallPlan) {
    return body.enrollment.schema ===
      "pirate.linux-web2-installation-authorization/1"
      ? {
          enrollmentId: body.enrollment.enrollmentId,
          configuration: body.draft.configuration,
          generation: body.generation,
          planId: body.planId,
          durableScope: body.durableScope,
          releaseArtifactDigest: body.releaseArtifactDigest as Hex,
          releaseSourceDigest: body.releaseSourceDigest as Hex,
          targetDigest: body.targetDigest,
          hostFingerprint: body.hostFingerprint,
        }
      : undefined;
  }
  async function observation(
    selection: LinuxWeb2PlanSelection,
  ): Promise<LinuxWeb2Observation> {
    const { body } = await load(structuredClone(selection));
    const base = { ...selectionFor(body), installationId: body.installationId };
    try {
      await authorize(body.draft, body.planId, body.generation);
      const state = await controller.inspect(AbortSignal.timeout(45000));
      const intent = await optionalRecord(
        join(selected.planDirectory, "web2-start-intent.json"),
      );
      if (!intent) {
        assert(
          state.resources.every((r) => r.actual === null),
          "unrecorded_installation_effect",
        );
        return { ...base, state: "prepared" };
      }
      if (!state.resources.every((r) => r.actual?.State.Running))
        return {
          ...base,
          state: "unavailable",
          reason: "original_resources_not_running",
        };
      assert(
        edge &&
          sameProcess(
            edge.identity,
            await processIdentity(edge.identity.hostPid),
          ),
        "original_ingress_not_running",
      );
      await inspectCommunityIngress(
        ingress,
        body.draft.enrollment.communityId,
        true,
        undefined,
        installationProbe(body),
      );
      await authorize(body.draft, body.planId, body.generation);
      assert(
        sameProcess(
          edge.identity,
          await processIdentity(edge.identity.hostPid),
        ),
        "original_ingress_not_running",
      );
      return { ...base, state: "running" };
    } catch {
      return {
        ...base,
        state: "unavailable",
        reason: "installation_authority_or_readback_unavailable",
      };
    }
  }
  async function ensurePublicIngress(current: () => Promise<void>) {
    if (edge) {
      const actual = await processIdentity(edge.identity.hostPid);
      if (actual === null) edge = undefined;
      else
        assert(
          sameProcess(edge.identity, actual),
          "original_ingress_identity_unavailable",
        );
    }
    if (!edge) {
      try {
        edge = await startPublicIngress(ingress, lease, current);
      } catch (error) {
        if (error instanceof IngressStartupFailure) ingressFailure = error;
        throw error;
      }
    }
  }
  async function waitForUpstreamReadiness(
    body: Web2InstallPlan,
    current: () => Promise<void>,
  ) {
    let ingressWait: CommunityIngressWaitObservation | undefined;
    try {
      await waitForCommunityIngress(
        ingress,
        body.draft.enrollment.communityId,
        current,
        installationProbe(body),
        { observe: (obs) => { ingressWait = obs; } },
      );
    } finally {
      if (ingressWait)
        await writeFile(
          join(selected.planDirectory, "web2-ingress-wait-observation.json"),
          JSON.stringify(ingressWait, null, 2) + "\n",
          { mode: 0o600 },
        ).catch(() => {});
    }
  }
  const service: Web2InstalledService = {
    checkRegisteredApproval: (selection, commitment) =>
      exclusive(async () => {
        const { body } = await load(structuredClone(selection));
        const { evidence } = await authorize(body.draft, body.planId, body.generation);
        assert(evidence.schema === "pirate.linux-web2-enrollment-evidence/1", "registration_not_confirmed");
        await checkRegisteredInstallApproval(chain, body.draft, summary(body), commitment, evidence);
      }),
    prepare: (value) =>
      exclusive(async () => {
        const draft = linuxWeb2DraftFrom(value),
          planId = "web2-" + draft.enrollment.enrollmentId.slice(2);
        const current = await authorize(draft, planId);
        const old =
          await optionalRecord<SignedRecord<Web2InstallPlan>>(originalPath);
        if (old) {
          const prior = verifyRecord(old, selected.trust);
          assert(
            canonicalDigest(prior.draft) === canonicalDigest(draft),
            "original_web2_draft_changed",
          );
          await load(selectionFor(prior));
          await authorize(draft, prior.planId, prior.generation);
          await retain(selected.planDirectory, "web2-original", old);
          return summary(prior);
        }
        const plan: Web2InstallPlan = {
          schema: "pirate.linux-web2-install-plan/1",
          planId,
          installationId: lease.installationId,
          durableScope: release.graph.durableScope,
          generation: current.admission.generation,
          draft,
          releaseArtifactDigest: release.artifactDigest,
          releaseSourceDigest: release.sourceDigest,
          ...(selected.applicationRelease.body.publishingAttachmentDigest ? {publishingAttachmentDigest:selected.applicationRelease.body.publishingAttachmentDigest} : {}),
          targetDigest,
          hostFingerprint: selected.hostFingerprint,
          enrollment: current.evidence,
          registrationAuthority: {
            registrar: chain.registrar,
            registrarRevision: String(chain.registrarRevision),
            maxSafeBlockAgeSeconds: String(chain.maxSafeBlockAgeSeconds),
          },
        };
        const signed = await signProfile(
          structuredClone(plan),
          plan.generation,
          current.registrationWitness,
        );
        assert(
          canonicalDigest(verifyRecord(signed, selected.trust)) ===
            canonicalDigest(plan),
          "web2_profile_signer_changed_body",
        );
        await authorize(draft, planId, plan.generation);
        await retain(selected.planDirectory, "web2-original", signed);
        await lease.record("web2-original-profile-retained", summary(plan));
        return summary(plan);
      }),
    apply: (selection) =>
      exclusive(async () => {
        const owned = structuredClone(selection),
          { body } = await load(owned);
        assert(!ingressFailure, "original_ingress_custody_unresolved");
        const current = async () => {
          await authorize(body.draft, body.planId, body.generation);
        };
        await current();
        const intent = {
          ...selectionFor(body),
          targetDigest,
          installationId: body.installationId,
        };
        const prior = await optionalRecord(
          join(selected.planDirectory, "web2-start-intent.json"),
        );
        if (!prior) await checkVacancy?.(body, false);
        let neverStarted = !prior;
        await retain(selected.planDirectory, "web2-launch", {
          schema: "pirate.linux-web2-launch/1",
          release: selected.release,
          applicationRelease: selected.applicationRelease,
          trust: selected.trust,
          currentAdmissionFile: selected.currentAdmissionFile,
          minimumGeneration: body.generation,
          privateRuntimeDirectory: selected.nativeRuntimeDirectory,
          maintenanceDirectory: selected.target.maintenanceDirectory,
        });
        if (prior) {
          assert(
            canonicalDigest(prior) === canonicalDigest(intent),
            "original_start_intent_changed",
          );
          // A lost create reply does not authorize creating/adopting missing resources.
          const state = await controller.inspect(AbortSignal.timeout(45000));
          assert(
            state.resources.every((r) => r.actual !== null),
            "original_start_effect_uncertain",
          );
          neverStarted = state.resources.every((r) => r.actual.State.Status === "created");
        } else {
          await retain(selected.planDirectory, "web2-start-intent", intent);
          await current();
          await controller.create(AbortSignal.timeout(180000), current);
        }
        await retainPublicIngress(ingress, lease);
        await current();
        if (neverStarted) await checkVacancy?.(body, true);
        await controller.start(AbortSignal.timeout(120000), current);
        await waitForUpstreamReadiness(body, current);
        await current();
        await ensurePublicIngress(current);
        return observation(owned);
      }),
    activatePublishing(selection, activationDigest) {
      assert(
        typeof activationDigest === "string" &&
          activationDigest.length > 0 &&
          activationDigest.length <= 256,
        "web2_publishing_activation_digest_invalid",
      );
      const owned = structuredClone(selection);
      const key = `${owned.planId}:${owned.planDigest}:${activationDigest}`;
      if (inFlightActivation && inFlightActivation.key === key)
        return inFlightActivation.promise;
      const run = exclusive(async () => {
        const { body } = await load(owned);
        assert(!ingressFailure, "original_ingress_custody_unresolved");
        const startIntent = await optionalRecord(
          join(selected.planDirectory, "web2-start-intent.json"),
        );
        if (!startIntent) return observation(owned);
        const probe = installationProbe(body);
        const checkCurrent = async () =>
          (await authorize(body.draft, body.planId, body.generation)).admission;
        const current = async () => {
          await checkCurrent();
        };
        const admission = await checkCurrent();
        const before = await controller.inspect(
          AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
        );
        for (const row of before.resources) {
          insist(
            row.actual !== null &&
              !row.actual.State.Paused &&
              !row.actual.State.Restarting &&
              !row.actual.State.Dead,
            "web2_publishing_activation_state_ambiguous",
            409,
          );
        }
        const intentPath = join(
          selected.planDirectory,
          "web2-publishing-activation-restart.json",
        );
        const rawIntent =
          await optionalRecord<PublishingActivationRestartIntent>(intentPath);
        const matchingIntent =
          rawIntent &&
          rawIntent.schema === "pirate.web2-publishing-activation-restart/1" &&
          rawIntent.planId === body.planId &&
          rawIntent.planDigest === canonicalDigest(body) &&
          rawIntent.activationDigest === activationDigest
            ? rawIntent
            : null;
        if (matchingIntent) {
          insist(
            Array.isArray(matchingIntent.containers) &&
              matchingIntent.containers.length === before.resources.length &&
              before.resources.every((r) => {
                const recorded = matchingIntent.containers.find(
                  (c) => c.key === r.spec.key,
                );
                return recorded !== undefined && recorded.id === r.actual!.Id;
              }),
            "web2_publishing_activation_state_ambiguous",
            409,
          );
        }
        const containerCount = Math.max(1, before.resources.length);
        const fullBufferMs = publishingActivationAdmissionBufferMs(
          Boolean(probe),
          containerCount,
        );
        const startBufferMs = publishingActivationStartAdmissionBufferMs(
          Boolean(probe),
          containerCount,
        );
        const allStopped = before.resources.every(
          (r) => !r.actual!.State.Running,
        );
        const alreadyRestarted =
          matchingIntent !== null &&
          before.resources.every((r) => {
            const recorded = matchingIntent.containers.find(
              (c) => c.key === r.spec.key,
            )!;
            return (
              r.actual!.State.Running &&
              typeof r.actual!.State.StartedAt === "string" &&
              r.actual!.State.StartedAt.length > 0 &&
              r.actual!.State.StartedAt !== recorded.startedAt
            );
          });
        if (alreadyRestarted) {
          // Container already advanced past the pre-restart StartedAt; observe
          // readiness and verify capabilities without issuing a second stop.
        } else if (matchingIntent !== null && allStopped) {
          insist(
            admission.expiresAt - now() >= startBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          await controller.start(
            AbortSignal.timeout(CONTAINER_START_BUDGET_MS * containerCount),
            current,
          );
        } else {
          if (matchingIntent !== null) {
            const allOriginalRunning = before.resources.every((r) => {
              const recorded = matchingIntent.containers.find(
                (c) => c.key === r.spec.key,
              )!;
              return (
                r.actual!.State.Running &&
                String(r.actual!.State.StartedAt ?? "") === recorded.startedAt
              );
            });
            insist(
              allOriginalRunning,
              "web2_publishing_activation_state_ambiguous",
              409,
            );
            if (edge) {
              const actualEdge = await processIdentity(edge.identity.hostPid);
              if (actualEdge && sameProcess(edge.identity, actualEdge)) {
                try {
                  const caps = await inspectCommunityCapabilities(
                    ingress,
                    AbortSignal.timeout(5000),
                  );
                  if (caps.upload === true && caps.publication === true) {
                    await current();
                    const ready = await observation(owned);
                    if (ready.state === "running") return ready;
                  }
                } catch {
                  /* Capabilities not yet active; proceed with controlled restart. */
                }
              }
            }
          }
          const requiredBufferMs = allStopped ? startBufferMs : fullBufferMs;
          insist(
            admission.expiresAt - now() >= requiredBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          if (!matchingIntent) {
            const restartIntent: PublishingActivationRestartIntent = {
              schema: "pirate.web2-publishing-activation-restart/1",
              planId: body.planId,
              planDigest: canonicalDigest(body),
              activationDigest,
              containers: before.resources.map((r) => ({
                key: r.spec.key,
                id: String(r.actual!.Id),
                running: Boolean(r.actual!.State.Running),
                startedAt: String(r.actual!.State.StartedAt ?? ""),
              })),
            };
            await writeAtomicPrivateJson(intentPath, restartIntent);
            await lease.record(
              "web2-publishing-activation-restart-intent",
              restartIntent,
            );
          }
          if (!allStopped) {
            const preStopAdmission = await checkCurrent();
            insist(
              preStopAdmission.expiresAt - now() >= fullBufferMs,
              "web2_host_admission_buffer_insufficient",
              409,
            );
            await controller.stopForRestart(
              AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS * containerCount),
              current,
            );
          }
          const preStartAdmission = await checkCurrent();
          insist(
            preStartAdmission.expiresAt - now() >= startBufferMs,
            "web2_host_admission_buffer_insufficient",
            409,
          );
          await controller.start(
            AbortSignal.timeout(CONTAINER_START_BUDGET_MS * containerCount),
            current,
          );
        }
        await waitForUpstreamReadiness(body, current);
        await current();
        await ensurePublicIngress(current);
        await waitForPublishingCapabilities(
          ingress,
          current,
          PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
        );
        const result = await observation(owned);
        insist(
          result.state === "running",
          "web2_publishing_capabilities_inactive",
          503,
        );
        await lease.record("web2-publishing-activation-verified", {
          planId: body.planId,
          planDigest: canonicalDigest(body),
          activationDigest,
        });
        return result;
      }).finally(() => {
        if (inFlightActivation?.key === key) inFlightActivation = undefined;
      });
      inFlightActivation = { key, promise: run };
      return run;
    },
    status: (selection) => observation(structuredClone(selection)),
    async resumeOriginal() {
      await open();
      const retained =
        await optionalRecord<SignedRecord<Web2InstallPlan>>(originalPath);
      if (!retained) return null;
      const original = verifyRecord(retained, selected.trust),
        selection = selectionFor(original);
      await load(selection);
      // Retaining a prepared plan alone is not approval to start installation.
      if (
        !(await optionalRecord(
          join(selected.planDirectory, "web2-start-intent.json"),
        ))
      )
        return observation(selection);
      return service.apply(selection);
    },
    async close() {
      assert(!busy, "installation_operation_not_quiescent");
      closed = true;
      // Setup lifetime ends; the explicit installed host service still owns
      // Caddy and keeps the community running. No resource or lease is released.
    },
    async shutdownService() {
      closed = true;
      await Promise.race([
        idle,
        delay(200000, undefined, { ref: false }).then(() => {
          throw Error("web2_service_operation_not_quiescent");
        }),
      ]);
      if (ingressFailure) {
        const terminal = await ingressFailure.custody.stop(),
          pid = ingressFailure.custody.pid;
        assert(
          !pid || (await processIdentity(pid)) === null,
          "ingress_failure_lifetime_remains",
        );
        if (terminal.code !== 0 || terminal.signal !== null)
          process.exitCode = 1;
        ingressFailure = undefined;
      }
      const terminal = await edge?.stop();
      if (terminal && (terminal.code !== 0 || terminal.signal !== null))
        process.exitCode = 1;
      edge = undefined;
      await controller.dispose();
    },
  };
  return service;
}
