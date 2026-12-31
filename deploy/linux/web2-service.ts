#!/usr/bin/env node
/** Explicit persistent host-service entrypoint. Closing the paired setup is
 * separate from stopping this service. No detach, systemd mutation or adoption. */
import assert from "node:assert/strict";
import { CommunityError, insist } from "../../packages/community/common.ts";
import { appFailureReason } from "./web2-app-watch.ts";
import type { ContainerInstance } from "./container-lifetime.ts";
import { listenCollectorAuthority } from "./web2-collector-authority.ts";
import { collectorCustody, type CollectorCustody } from "./web2-collector-custody.ts";
import { CollectorClosed } from "./web2-collector-installation.ts";
import { collectorRevocation, type CollectorChange } from "./web2-collector-revocation.ts";
import { installedCollectorSource, type CollectorEvidencePorts } from "./web2-collector-source.ts";
import { foregroundCollector, type CollectorSource } from "./web2-foreground-collector.ts";
import { clearCopyWork } from "./community-copy.ts";
import { pathToFileURL } from "node:url";
import { fstatSync, writeFileSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { relative, isAbsolute, join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  canonicalDigest,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  verifyWeb2BootstrapRelease,
  installedExecutionPaths,
  type Web2BootstrapRelease,
} from "./installed-release.ts";
import { parseInstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import { readConsumedWeb2Original, requiresWeb2RecoveryOriginal } from "./web2-recovery-journal.ts";
import type { HostedOriginPorts } from "../../apps/community-wizard/server/web2-hosted-origin.ts";
import { checkSavedWeb2Selection, type Journal, type PrimaryChoice } from "../../apps/community-wizard/server/web2-journal.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { acceptStartHandover, scopeAfterStart } from "./web2-start-handover.ts";
import { readOwnerLinkRequest } from "./web2-owner-link.ts";
import { assertSharedDirectories, manualEntrance, policyPrimary } from "./shared-ingress.ts";
import { requireBootParent } from "./local-installation.ts";
import {
  startPairedOperator,
  PairedOperatorStartupFailure,
  type PairedOperatorRuntime,
  type PairedOperatorInputs,
} from "./bootstrap-local-target.ts";
import {
  attachInteractivePairingTerminal,
  type PairingRenewalState,
  type ReissuedPairingCode,
} from "./paired-operator-session.ts";
import {
  forwardingOutput,
  pairingLink,
  sshForwardingHint,
} from "./operator-forwarding.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Installation,
  type LinuxWeb2Observation,
} from "../../packages/community-setup/linux-web2-profile.ts";
import {
  createWeb2Installation,
  type Web2InstalledService,
} from "./web2-local-installation.ts";
import {
  createInstalledArtifactVerificationScope,
  createWeb2RuntimeBinder,
  optionalWeb2Record,
  type InstalledArtifactVerificationScope,
  type Web2RuntimeBindingInputs,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";
import {
  assertWeb2DockerSocketAccess,
  WEB2_DOCKER_SOCKET_ACCESS_DENIED,
  WEB2_DOCKER_SOCKET_ACCESS_DENIED_STATUS,
} from "./web2-docker-socket.ts";
import {
  createStaleSafeWaitingError,
  isStaleSafeError,
  WEB2_STALE_SAFE_MAX_WAIT_MS,
  WEB2_STALE_SAFE_POLL_INTERVAL_MS,
  WEB2_STALE_SAFE_WAITING_CODE,
} from "./web2-profile-authority.ts";

import { openInstalledCommunityStorage, type CommunityPackageStorage } from "./community-release-bootstrap.ts";
import { repairWeb2ConfigurationPins } from "./web2-configuration-pin-repair.ts";
import { openInstalledCommunitySpeech, type CommunityPackageSpeech } from "./community-speech-bootstrap.ts";
import { fetchCommunitySpeechSocket } from "./community-speech-socket.ts";
import { openInstalledCommunityTelegram, type CommunityPackageTelegram } from "./community-telegram-bootstrap.ts";
import {
  ONE_SHOT_DANCE_RENDERER_START_ATTEMPTS,
  openInstalledCommunityDanceRenderer,
  type CommunityPackageDanceRenderer,
} from "./community-dance-renderer-bootstrap.ts";
import {
  openInstalledCommunityEnsMirror,
  type CommunityPackageEnsMirror,
} from "./web2-ens-mirror.ts";
import type { CommunityMediaStorage } from "./community-media-storage.ts";
import type { CommunitySpeechCredential } from "./community-speech-credential.ts";
import type { Web2TelegramSetup } from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import type { Web2EnsMirrorSetup } from "../../apps/community-wizard/server/web2-ens-mirror.ts";

/** In-process only. Resolve already provisioned ports for this installation.
 * The issuer's candidate must match the signed ingress before allocation. */
export type SelectWeb2HostedOrigin = (
  installationId: string,
) => HostedOriginPorts & { expectedOrigin: string };

export interface Web2LocalInstallationConfiguration {
  schema: "pirate.web2-local-installation/1";
  release: SignedRecord<Web2BootstrapRelease>;
  trust: TrustAnchor;
  runtimeProfileFile: string;
}
/** Only a service start may take over the control lock of a dead service. An
 * offline tool that opens the same inputs refuses any existing lock. */
export interface Web2BootstrapStart {
  serviceStart: boolean;
  /** The release files this start has read. The backend's later reads of an
   * upgrade's records rest on it, and do not read those files again. */
  verificationScope?: InstalledArtifactVerificationScope;
}
/** W1 supplies the Wizard implementation; this module owns the paired transport. */
export interface Web2BootstrapInputs {
  binding: Web2RuntimeBindingInputs;
  /** Read-only evidence for the collector's source. */
  collector?: Pick<CollectorEvidencePorts, "managed" | "confirmedPins">;
  resumeRenewalCutover?(wizardDirectory: string): Promise<void>;
  communityStorage?: CommunityPackageStorage;
  communitySpeech?: CommunityPackageSpeech;
  communityTelegram?: CommunityPackageTelegram;
  communityDanceRenderer?: CommunityPackageDanceRenderer;
  communityEnsMirror?: CommunityPackageEnsMirror;
  /** Release only the foreground control lock after its listeners have stopped.
   * Persistent containers and whole-writer backup barriers remain untouched. */
  closeControl(): Promise<void>;
  createWizard(input: {
    serviceHomeMatched?: boolean;
    directory: string;
    dist: string;
    installation: LinuxWeb2Installation;
    mediaStorage?: CommunityMediaStorage;
    speechCredential?: CommunitySpeechCredential;
    speechService?: (request: Request) => Promise<Response>;
    telegram?: Web2TelegramSetup;
    /** Null when the service found no usable mirror, so it is not opened again. */
    ensMirror?: Web2EnsMirrorSetup | null;
    collectorChange?: CollectorChange;
    authorization: Parameters<PairedOperatorInputs["createRuntime"]>[0];
  }): Promise<PairedOperatorRuntime>;
}
/** A successor opens its consumed original to select the retired predecessor. Once it
 * has bound a runtime, require the saved selection before inspecting that
 * runtime: restoring a binding can itself materialize missing host records. */
export async function resumeWithWeb2Journal(
  wizardDirectory: string,
  policy: Pick<Web2RuntimeBindingPolicy, "bindingDirectory" | "retiredBindingPolicyFile" | "retiredBindingPolicyDigest">,
  resume: (journal: Journal | null) => Promise<void>,
) {
  const recovery = requiresWeb2RecoveryOriginal(policy);
  const journal = recovery ? await readConsumedWeb2Original(wizardDirectory)
    : await optionalWeb2Record<Journal>(join(wizardDirectory, "web2-wizard-original.json"));
  if (!journal)
    assert(!await optionalWeb2Record(join(wizardDirectory, "web2-wizard-initialized.json")), "web2_original_missing");
  if (recovery && !journal?.installationReselection) {
    assert(!await optionalWeb2Record(join(policy.bindingDirectory, "web2-bound-runtime.json")),
      "web2_installation_reselection_required");
    return;
  }
  await resume(journal);
}
export const WEB2_SERVICE_STALE_SAFE_POLL_INTERVAL_MS =
  WEB2_STALE_SAFE_POLL_INTERVAL_MS;
export const WEB2_SERVICE_STALE_SAFE_MAX_WAIT_MS = WEB2_STALE_SAFE_MAX_WAIT_MS;

export interface Web2ServiceStaleSafeWaitEvent {
  attempt: number;
  elapsedMs: number;
  remainingMs: number;
  delayMs: number;
  error: unknown;
}

export interface Web2ServiceStaleSafeWaitOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
  signal?: AbortSignal;
  assertHeld?: () => Promise<void> | void;
  nowMs?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWait?: (event: Web2ServiceStaleSafeWaitEvent) => void;
}

export function isTransientStaleSafeServiceError(error: unknown): boolean {
  // As in the launcher: a replaced block can briefly take a signed first
  // activation off the chain.
  return isStaleSafeError(error) ||
    (error instanceof CommunityError && error.code === "web2_activation_transaction_pending");
}

/** Bounded, cancellable wait for transient stale-safe 503 errors during
 * foreground service startup/resume. Uses a referenced timer so standalone
 * startup never drains the Node event loop while waiting for freshness. */
export async function waitForFreshWeb2ServiceResume<T>(
  action: () => Promise<T>,
  options: Web2ServiceStaleSafeWaitOptions = {},
): Promise<T> {
  const pollIntervalMs =
    options.pollIntervalMs ?? WEB2_SERVICE_STALE_SAFE_POLL_INTERVAL_MS;
  const maxWaitMs = options.maxWaitMs ?? WEB2_SERVICE_STALE_SAFE_MAX_WAIT_MS;
  assert(
    Number.isFinite(pollIntervalMs) && pollIntervalMs >= 0,
    "invalid_stale_safe_poll_interval",
  );
  assert(
    Number.isFinite(maxWaitMs) && maxWaitMs >= 0,
    "invalid_stale_safe_max_wait",
  );
  const signal = options.signal;
  const nowMs = options.nowMs ?? Date.now;
  const sleep =
    options.sleep ??
    (async (ms: number, waitSignal?: AbortSignal) => {
      try {
        await delay(
          ms,
          undefined,
          waitSignal ? { signal: waitSignal } : undefined,
        );
      } catch (error) {
        if (waitSignal?.aborted) throw waitSignal.reason ?? error;
        throw error;
      }
    });
  const startedAt = nowMs();
  let attempt = 0;
  for (;;) {
    signal?.throwIfAborted();
    if (options.assertHeld) await options.assertHeld();
    signal?.throwIfAborted();
    attempt++;
    try {
      return await action();
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      if (!isTransientStaleSafeServiceError(error)) throw error;
      const elapsedMs = Math.max(0, nowMs() - startedAt);
      const remainingMs = maxWaitMs - elapsedMs;
      if (remainingMs <= 0) {
        throw createStaleSafeWaitingError({
          waitedMs: elapsedMs,
          budgetMs: maxWaitMs,
          ...(typeof (error as { code?: unknown }).code === "string"
            ? { lastCode: (error as { code: string }).code }
            : {}),
        });
      }
      const delayMs = Math.min(pollIntervalMs, remainingMs);
      options.onWait?.({
        attempt,
        elapsedMs,
        remainingMs,
        delayMs,
        error,
      });
      signal?.throwIfAborted();
      await sleep(delayMs, signal);
      signal?.throwIfAborted();
    }
  }
}

/** A return can lose power after creating the containers. The Wizard must
 * be able to recheck its approval. This never grants access to members. */
export async function requirePrimaryResume(
  planDirectory: string, startRequired: boolean, observed: LinuxWeb2Observation | LinuxWeb2Observation["state"] | null,
) {
  const state = typeof observed === "object" ? observed?.state ?? null : observed;
  if (state === "running") return;
  if (observed && typeof observed === "object" && observed.state === "unavailable") {
    const intent = await readPrivateJSON<Pick<LinuxWeb2Observation, "planId" | "planDigest" | "installationId">>(
      join(planDirectory, "web2-start-intent.json"));
    assert(intent && intent.planId === observed.planId && intent.planDigest === observed.planDigest &&
      intent.installationId === observed.installationId, "hns_primary_resume_refused");
    return;
  }
  assert(!startRequired && (state === null || state === "prepared"), "hns_primary_resume_refused");
  const saved = await readdir(planDirectory);
  assert(!saved.includes("web2-start-intent.json") &&
    (state !== null || !saved.includes("web2-original.json")), "hns_primary_resume_refused");
}

/** The setup port is available before enrollment exists. Only its
 * prepare method may bind the real persisted enrollment to a strict runtime. */
export async function createWeb2BootstrapInstallation(
  inputs: Web2RuntimeBindingInputs,
  wizardDirectory: string,
  signal?: AbortSignal,
  verificationScope?: InstalledArtifactVerificationScope,
  staleSafeWait?: Web2ServiceStaleSafeWaitOptions,
  collector?: ReturnType<typeof foregroundCollector>,
  revocation?: ReturnType<typeof collectorRevocation>,
) {
  const { bindingDirectory, retiredBindingPolicyFile, retiredBindingPolicyDigest } = inputs.policy.body;
  const recoveryPolicy = { bindingDirectory, retiredBindingPolicyFile, retiredBindingPolicyDigest };
  const binder = await createWeb2RuntimeBinder(
    inputs,
    wizardDirectory,
    verificationScope,
    signal,
  );
  let installation: Web2InstalledService | undefined,
    closed = false,
    busy = false,
    inFlightActivation:
      | { key: string; promise: Promise<LinuxWeb2Observation> }
      | undefined,
    inFlightPrivatePracticeActivation:
      | {
          key: string;
          promise: Promise<LinuxWeb2Observation & { restartElapsedMs?: number }>;
        }
      | undefined;
  let idle = Promise.resolve(),
    finish: () => void = () => {};
  async function exclusive<T>(action: () => Promise<T>) {
    assert(!closed && !signal?.aborted && !busy, "web2_setup_closed_or_busy");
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
  }
  function changing<T>(action: () => Promise<T>) {
    return exclusive(() => {
      // A failed change of the installation keeps the holder closed.
      revocation?.revoke("installation_changed");
      return collector ? collector.change(action) : action();
    });
  }
  // The page repeats the reads that only observe every few seconds. They compare
  // every release path with the check of the service start and read all bytes
  // only if one moved. Everything that writes, starts or activates reads all
  // release files itself, as does a service whose start handed no check over.
  const observingScope = () => verificationScope
    ? scopeAfterStart(verificationScope) : createInstalledArtifactVerificationScope();
  const port: LinuxWeb2Installation = {
    handshakeRedirectServed: () => installation?.handshakeRedirectServed?.(),
    stateWriterConflicts: () => exclusive(() => binder.stateWriterConflicts()),
    checkRegisteredApproval: (selection, commitment) =>
      exclusive(async () => {
        insist(
          installation?.checkRegisteredApproval,
          "original_web2_runtime_unavailable",
          503,
        );
        const scope = observingScope();
        insist(
          await binder.retained(undefined, undefined, scope),
          "original_web2_runtime_unavailable",
          503,
        );
        await installation.checkRegisteredApproval(selection, commitment, scope);
      }),
    checkReselection: (draft, prior, commitment) =>
      exclusive(async () => {
        assert(!installation, "original_web2_runtime_still_attached");
        return binder.checkReselection(draft, prior, commitment);
      }),
    prepare: (value, reselection) =>
      changing(async () => {
        const scope = createInstalledArtifactVerificationScope();
        const draft = linuxWeb2DraftFrom(value);
        const host = await binder.bind(draft, reselection, scope);
        installation ??= await createWeb2Installation(host, signal, scope, revocation?.revoke);
        const plan = await installation.prepare(draft, undefined, scope);
        await installation.openPublicAddress({ planId: plan.planId, planDigest: plan.planDigest }, scope);
        return plan;
      }),
    apply: (selection) =>
      changing(async () => {
        insist(installation, "original_web2_runtime_unavailable", 503);
        const scope = createInstalledArtifactVerificationScope();
        insist(
          await binder.retained(undefined, undefined, scope),
          "original_web2_runtime_unavailable",
          503,
        );
        return installation.apply(selection, scope);
      }),
    checkPublishingActivation: (selection) =>
      exclusive(async () => {
        insist(
          installation?.checkPublishingActivation,
          "original_web2_runtime_unavailable",
          503,
        );
        const scope = createInstalledArtifactVerificationScope();
        insist(
          await binder.retained(undefined, undefined, scope),
          "original_web2_runtime_unavailable",
          503,
        );
        return installation.checkPublishingActivation(selection, scope);
      }),
    activatePublishing: (selection, activationDigest) => {
      const key = `${selection.planId}:${selection.planDigest}:${activationDigest}`;
      if (inFlightActivation && inFlightActivation.key === key)
        return inFlightActivation.promise;
      const run = changing(async () => {
        insist(
          installation?.activatePublishing,
          "original_web2_runtime_unavailable",
          503,
        );
        const scope = createInstalledArtifactVerificationScope();
        insist(
          await binder.retained(undefined, undefined, scope),
          "original_web2_runtime_unavailable",
          503,
        );
        return installation.activatePublishing(
          selection,
          activationDigest,
          scope,
        );
      }).finally(() => {
        if (inFlightActivation?.key === key) inFlightActivation = undefined;
      });
      inFlightActivation = { key, promise: run };
      return run;
    },
    checkPrivatePracticeActivation: (selection) =>
      exclusive(async () => {
        insist(
          installation?.checkPrivatePracticeActivation,
          "original_web2_runtime_unavailable",
          503,
        );
        const scope = createInstalledArtifactVerificationScope();
        insist(
          await binder.retained(
            undefined,
            // Before safe reaches it, this activation's own confirmed
            // transaction is the only proof that permits a current read.
            { expectTemplateRevision: true, allowPendingActivation: true },
            scope,
          ),
          "original_web2_runtime_unavailable",
          503,
        );
        return installation.checkPrivatePracticeActivation(selection, scope);
      }),
    activatePrivatePractice: (selection, activationDigest) => {
      const key = `${selection.planId}:${selection.planDigest}:${activationDigest}`;
      if (
        inFlightPrivatePracticeActivation &&
        inFlightPrivatePracticeActivation.key === key
      )
        return inFlightPrivatePracticeActivation.promise;
      const run = changing(async () => {
        insist(
          installation?.activatePrivatePractice,
          "original_web2_runtime_unavailable",
          503,
        );
        const scope = createInstalledArtifactVerificationScope();
        insist(
          await binder.retained(
            undefined,
            { allowPendingActivation: true },
            scope,
          ),
          "original_web2_runtime_unavailable",
          503,
        );
        return installation.activatePrivatePractice(
          selection,
          activationDigest,
          scope,
        );
      }).finally(() => {
        if (inFlightPrivatePracticeActivation?.key === key)
          inFlightPrivatePracticeActivation = undefined;
      });
      inFlightPrivatePracticeActivation = { key, promise: run };
      return run;
    },
    status: (selection) =>
      exclusive(async () => {
        insist(installation, "original_web2_runtime_unavailable", 503);
        const scope = observingScope();
        insist(
          await binder.retained(
            undefined,
            { allowPendingActivation: true },
            scope,
          ),
          "original_web2_runtime_unavailable",
          503,
        );
        return installation.status(selection, scope);
      }),
    async close() {
      assert(!busy, "web2_setup_operation_not_quiescent");
      closed = true;
      await installation?.close();
    },
  };
  // Not `exclusive`: a lookup must neither refuse nor hold up a Wizard action.
  // Any change revokes what these reads would admit.
  const attached = () => {
    if (closed || !installation) throw new CollectorClosed("installation_not_attached");
    return installation.collector;
  };
  return {
    port,
    collector: {
      live: async () => attached().live(),
      bytes: () => attached().bytes(),
      read: async () => attached().read(),
      inspect: async (stop: AbortSignal) => attached().inspect(stop),
      ended: async (application: ContainerInstance, stop: AbortSignal) => attached().ended(application, stop),
    },
    resumeOriginal: (resumeVerificationScope?: InstalledArtifactVerificationScope) => {
      const waitSignal =
        signal && staleSafeWait?.signal
          ? AbortSignal.any([signal, staleSafeWait.signal])
          : (staleSafeWait?.signal ?? signal);
      return waitForFreshWeb2ServiceResume(
        () =>
          resumeWithWeb2Journal(wizardDirectory, recoveryPolicy, async (journal) => {
            assert(!closed && !signal?.aborted, "web2_setup_closed_or_busy");
            const scope =
              resumeVerificationScope ?? createInstalledArtifactVerificationScope();
            const fence = journal?.installationReselection;
            const host = await binder.retained(
              fence,
              !fence ? { allowPendingActivation: true } : undefined,
              scope,
            );
            if (host) {
              installation ??= await createWeb2Installation(host, signal, scope, revocation?.revoke);
              if (fence) {
                // A completed prepare or interrupted binding does not approve a start.
                // If an intent exists the Wizard must retain approval for this exact successor.
                const intent = await optionalWeb2Record<{planId: string; planDigest: string}>(join(host.planDirectory, "web2-start-intent.json"));
                if (!intent) return;
                const plan = journal.installPlan;
                assert(plan && plan.planDigest !== fence.previousPlanDigest &&
                  canonicalDigest(plan.binding) === canonicalDigest(fence.binding) &&
                  plan.planId === intent.planId && plan.planDigest === intent.planDigest &&
                  installation.checkRegisteredApproval, "web2_installation_context_changed");
                await installation.checkRegisteredApproval(
                  {planId: plan.planId, planDigest: plan.planDigest},
                  parseInstallationPlanCommitment(journal.installationCommitment),
                  scope,
                );
              }
              const observed = await installation.resumeOriginal(scope);
              if (host.ingress?.tls?.kind === "hns-primary")
                await requirePrimaryResume(host.planDirectory, Boolean(fence || host.activeUpgrade), observed);
            }
          }),
        {
          ...staleSafeWait,
          signal: waitSignal,
          assertHeld: async () => {
            assert(!closed && !signal?.aborted, "web2_setup_closed_or_busy");
            await inputs.lease.assertHeld();
            await staleSafeWait?.assertHeld?.();
          },
        },
      );
    },
    async shutdownService() {
      closed = true;
      await idle;
      await installation?.shutdownService();
    },
  };
}
export class Web2ServiceStartupFailure extends AggregateError {
  readonly shutdownService: () => Promise<void>;
  constructor(errors: unknown[], shutdownService: () => Promise<void>) {
    super(errors, "web2_service_startup_custody_retained");
    this.shutdownService = shutdownService;
  }
}
interface ServiceGuard {
  homeMatched: boolean;
  policyDigest: string | null;
  primaryChoice?: PrimaryChoice;
}

/** Acquire the verified foreground lease without starting any listeners or jobs.
 * Offline tools run no service guard and omit it. */
export async function openWeb2ServiceInputs(
  config: Web2LocalInstallationConfiguration,
  configurationFile: string,
  selectHostedOrigin?: SelectWeb2HostedOrigin,
  verificationScope?: InstalledArtifactVerificationScope,
  guarded?: ServiceGuard,
) {
  assert(config.schema === "pirate.web2-local-installation/1");
  assert.deepEqual(Object.keys(config).sort(), [
    "release",
    "runtimeProfileFile",
    "schema",
    "trust",
  ]);
  const scope =
    verificationScope ?? createInstalledArtifactVerificationScope();
  const release = await verifyWeb2BootstrapRelease(
    config.release,
    config.trust,
    scope,
  );
  const selected = await readPrivateJSON<Record<string, unknown>>(
    config.runtimeProfileFile,
  );
  assert(
    selected.schema === "pirate.linux-web2-runtime/1",
    "explicit_web2_launch_selection_required",
  );
  // Reuse only the unsigned path/port validator. This does not convert a
  // community profile, Directory identity, authority proof or old journal.
  const runtime = linuxCreateRuntimeProfileFrom({
    ...selected,
    schema: "pirate.linux-create-runtime/1",
  });
  const execution = installedExecutionPaths(release);
  assert(
    runtime.backendConfigurationFile === execution.backend,
    "create_runtime_backend_changed",
  );
  for (const path of [runtime.wizardDirectory, runtime.pairingNonceDirectory]) {
    const rel = relative(release.root, path);
    assert(
      rel === ".." || rel.startsWith("../") || isAbsolute(rel),
      "mutable_operator_state_outside_release_required",
    );
  }
  assert(
    process.version === release.execution.nodeVersion &&
      (await realpath(process.execPath)) === execution.node,
    "installed_web2_node_required",
  );
  assert.deepEqual(
    process.execArgv,
    ["--import", execution.loader],
    "installed_web2_loader_required",
  );
  assert(
    !process.env.NODE_PATH && !process.env.NODE_OPTIONS,
    "ambient_node_loader_refused",
  );
  for (const path of [runtime.wizardDirectory, runtime.pairingNonceDirectory])
    await privateDirectory(path);
  assert(isAbsolute(configurationFile), "installed_web2_service_configuration_required");
  // The backend can write boot evidence as soon as it takes the lease.
  if (guarded) await checkSavedWeb2Selection(runtime.wizardDirectory, guarded.primaryChoice);
  const backendFile = join(dirname(configurationFile), "service-secrets/backend.json");
  const loaded: {
    createWeb2BootstrapInputs(backendFile: string, start?: Web2BootstrapStart): Promise<Web2BootstrapInputs>;
    createHostedWeb2BootstrapInputs?(backendFile: string, select: SelectWeb2HostedOrigin, start?: Web2BootstrapStart): Promise<Web2BootstrapInputs>;
  } = await import(pathToFileURL(execution.backend).href);
  assert(
    typeof loaded.createWeb2BootstrapInputs === "function",
    "genuine_web2_installed_backend_required",
  );
  const start: Web2BootstrapStart = {
    serviceStart: guarded !== undefined,
    verificationScope: scope,
  };
  let inputs: Web2BootstrapInputs;
  if (selectHostedOrigin === undefined) {
    inputs = await loaded.createWeb2BootstrapInputs(backendFile, start);
  } else {
    assert(typeof loaded.createHostedWeb2BootstrapInputs === "function", "web2_hosted_backend_required");
    inputs = await loaded.createHostedWeb2BootstrapInputs(backendFile, (installationId) => {
      assert.equal(installationId, runtime.installationId, "installed_web2_backend_changed");
      return selectHostedOrigin(installationId);
    }, start);
  }
  try {
    assert(
      canonicalDigest(inputs.binding.bootstrap) ===
        canonicalDigest(config.release) &&
        canonicalDigest(inputs.binding.trust) === canonicalDigest(config.trust) &&
        inputs.binding.lease.installationId === runtime.installationId,
      "installed_web2_backend_changed",
    );
    // The backend read its policy again. Continue only with the exact signed
    // record the guard checked. A policy that appeared since was never checked.
    if (guarded !== undefined)
      assert(
        canonicalDigest(inputs.binding.policy) === guarded.policyDigest,
        "web2_service_policy_changed",
      );
    const ingress = inputs.binding.policy?.body?.ingress;
    const entrance = ingress && manualEntrance(ingress);
    if (entrance) {
      await assertSharedDirectories(entrance, [
        dirname(configurationFile), dirname(config.runtimeProfileFile),
        runtime.wizardDirectory, runtime.pairingNonceDirectory,
      ]);
    }
    assert.deepEqual(
      await readPrivateJSON(config.runtimeProfileFile),
      selected,
      "web2_launch_selection_changed",
    );
    await verifyWeb2BootstrapRelease(config.release, config.trust, scope);
    return { inputs, runtime, execution };
  } catch (error) {
    await inputs.closeControl();
    throw error;
  }
}

// The binder itself reads the signing journal. Finish local recovery before
// constructing it, before opening vaults and before paired setup can listen.
export async function openForegroundInstallation(
  inputs: Web2BootstrapInputs,
  directory: string,
  signal?: AbortSignal,
  verificationScope?: InstalledArtifactVerificationScope,
  staleSafeWait?: Web2ServiceStaleSafeWaitOptions,
  collector?: ReturnType<typeof foregroundCollector>,
  revocation?: ReturnType<typeof collectorRevocation>,
) {
  try {
    signal?.throwIfAborted();
    let bindingScope = verificationScope;
    if (inputs.resumeRenewalCutover) {
      await inputs.resumeRenewalCutover(directory);
      bindingScope = undefined;
    }
    signal?.throwIfAborted();
    return await createWeb2BootstrapInstallation(
      inputs.binding,
      directory,
      signal,
      bindingScope,
      staleSafeWait,
      collector,
      revocation,
    );
  } catch (error) {
    const cleanup = () => inputs.closeControl();
    try { await cleanup(); }
    catch (failure) { throw new Web2ServiceStartupFailure([error, failure], cleanup); }
    throw error;
  }
}

const INVALID_RUNTIME = "web2_service_runtime_directory_invalid";
const WEB2_SERVICE_HOME_MISMATCH = "web2_service_home_mismatch";
/** Fixed text, so neither HOME value reaches the journal. */
const WEB2_SERVICE_HOME_MISMATCH_STATUS =
  WEB2_SERVICE_HOME_MISMATCH +
  ": this process did not receive the HOME that its signed target requires. " +
  "Set that exact value with Environment=HOME= in a drop-in for this unit only, then start it again. " +
  "An attended start needs the same value for its own unit. Do not change the signed policy.";

/** Each control lease leaves a boot evidence directory, and a refused unit
 * restarts every few seconds. Check the signed policy's HOME, boot parent and socket before
 * taking the lease or opening the key client. Only a service start runs this,
 * so a local tool that shares openWeb2ServiceInputs needs no Docker access.
 * homeMatched is true only if a signed HOME was compared and matched.
 * policyDigest covers the whole signed record, or is null without a file. */
async function assertServiceDockerAccess(
  config: Web2LocalInstallationConfiguration,
  configurationFile: string,
): Promise<ServiceGuard> {
  assert(isAbsolute(configurationFile), "installed_web2_service_configuration_required");
  let backend: { bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> };
  try {
    backend = await readPrivateJSON(
      join(dirname(configurationFile), "service-secrets/backend.json"),
      16 * 1024 ** 2,
    );
  } catch (error) {
    // The installed backend reports its own missing configuration.
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { homeMatched: false, policyDigest: null };
    throw error;
  }
  const policy = verifyRecord(backend.bindingPolicy, config.trust);
  const { target, nativeRuntimeDirectory } = policy;
  // Every Docker command requires this same exact match (backend-command.ts).
  // Refuse here, before pairing, instead of at the first command after it. A
  // target without a HOME is not compared. The Docker controller refuses it.
  const signedHome = target?.environment?.HOME;
  if (signedHome && signedHome !== process.env.HOME)
    throw new CommunityError(WEB2_SERVICE_HOME_MISMATCH, 503);
  // The launcher repeats this check inside the container on every boot.
  // Catch an unusable signed host path before requesting either signature.
  if (nativeRuntimeDirectory !== undefined) {
    try {
      await requireBootParent(nativeRuntimeDirectory);
    } catch {
      throw new CommunityError(INVALID_RUNTIME, 503);
    }
  }
  await assertWeb2DockerSocketAccess(target?.socket);
  const primary = policyPrimary(policy);
  return {
    primaryChoice: primary && { hostnameMode: "hns-primary", hostname: primary.hnsHostname },
    homeMatched: Boolean(signedHome),
    policyDigest: canonicalDigest(backend.bindingPolicy),
  };
}

// In-process only. The service owns the listener, never the source or
// the child. Open it lazily after startup and the holder's first inspection.
export function serviceCollector(lease: OperationLease, signal?: AbortSignal,
  lookup?: (signal: AbortSignal) => Promise<{
    source: Omit<CollectorSource, "bind">;
    target: Parameters<typeof listenCollectorAuthority>[1];
    readbackKeyFile: string;
  } | undefined>, custody?: CollectorCustody) {
  return foregroundCollector(lease, signal, lookup && (async stop => {
    const current = await lookup(stop);
    if (!current || stop.aborted) return;
    const { source, readbackKeyFile } = current, target = structuredClone(current.target);
    assert(!("bind" in source), "collector_private_source_required");
    return { ...source, read: source.read.bind(source), observe: source.observe.bind(source),
      listen: () => listenCollectorAuthority(lease, target, readbackKeyFile) };
  }), custody);
}

/** The service's collector, its revocation and, only when connected, its
 * installed source. Unconnected it reads nothing and never collects. */
export function installedCollection(
  { binding, collector: evidence }: Pick<Web2BootstrapInputs, "binding" | "collector">,
  signal: AbortSignal | undefined,
  connected: boolean,
  options?: Parameters<typeof installedCollectorSource>[3],
) {
  let installation: CollectorEvidencePorts["installation"] | undefined;
  const attached = () => {
    if (!installation) throw new CollectorClosed("installation_not_attached");
    return installation;
  };
  const revocation = collectorRevocation(() => collector);
  const source = connected && evidence ? installedCollectorSource({
    policy: binding.policy.body, bootstrap: binding.bootstrap.body, trust: binding.trust, chain: binding.chain, ...evidence,
    installation: { live: async () => attached().live(), bytes: () => attached().bytes(),
      read: async () => attached().read(), inspect: async stop => attached().inspect(stop),
      ended: async (application, stop) => attached().ended(application, stop) },
  }, revocation, () => collector.run(), options) : undefined;
  const collector = serviceCollector(binding.lease, signal, source?.lookup,
    source && collectorCustody(binding.lease, (application, stop) => attached().ended(application, stop)));
  return {
    collector, revocation,
    attach(value: CollectorEvidencePorts["installation"]) { installation = value; },
    async close() {
      source?.stop();
      await collector.close();
    },
  };
}

/** Collection ends first. If its end stays unconfirmed, as after a crash of the
 * application, the ingress, the storage and the lease still have to close. The
 * next service proves it before it collects or changes anything, so this only
 * reports it last and goes on. */
export async function closeAfterCollection(
  collection: { close(): Promise<void> },
  rest: () => Promise<void>,
  report = (reason: string) => { process.stderr.write(JSON.stringify({ event: "web2_collector_stop_failed", reason }) + "\n"); },
) {
  let failure: { error: unknown } | undefined;
  try { await collection.close(); }
  catch (error) { failure = { error }; }
  try { await rest(); }
  finally { if (failure) report(appFailureReason(failure.error)); }
}

export async function launchWeb2LocalInstallation(
  config: Web2LocalInstallationConfiguration,
  configurationFile: string,
  signal?: AbortSignal,
  selectHostedOrigin?: SelectWeb2HostedOrigin,
) {
  const guarded = await assertServiceDockerAccess(config, configurationFile);
  const startupScope = createInstalledArtifactVerificationScope();
  acceptStartHandover(startupScope);
  const { inputs, runtime, execution } = await openWeb2ServiceInputs(
    config,
    configurationFile,
    selectHostedOrigin,
    startupScope,
    guarded,
  );
  // Readable databases of a copy that a power cut ended. The start never waits for
  // this, and no failure in it reaches the start.
  void (async () => clearCopyWork(inputs.binding.policy.body.target.stateRoot))().catch(() => {});
  const hadRenewalCutover = inputs.resumeRenewalCutover !== undefined;
  // The renderer needs only the verified release and the lease, so it starts
  // while the installation is checked. After an interrupted renewal it waits:
  // that recovery comes before everything else.
  const openRenderer = () => inputs.communityDanceRenderer
    ? openInstalledCommunityDanceRenderer(
        runtime.wizardDirectory,
        inputs.binding,
        inputs.communityDanceRenderer,
        // systemd restarts the permanent unit, but not the attended one.
        process.env.PIRATE_WEB2_ATTENDED === "1"
          ? { attempts: ONE_SHOT_DANCE_RENDERER_START_ATTEMPTS, signal }
          : {},
      )
    : undefined;
  let danceRenderer = hadRenewalCutover ? undefined : openRenderer();
  danceRenderer?.catch(() => {}); // Awaited below, after the installation.
  /** Also ends one that is still starting. Always before the lease is given back. */
  const closeRenderer = async () => {
    await (await danceRenderer?.catch(() => undefined))?.close();
  };
  // This `false` keeps installed collection off. `true` connects its source.
  const collection = installedCollection(inputs, signal, false);
  const { collector, revocation } = collection;
  const installation = await openForegroundInstallation(
      {
        ...inputs,
        async closeControl() {
          await closeRenderer();
          await inputs.closeControl();
        },
      },
      runtime.wizardDirectory,
      signal,
      hadRenewalCutover ? undefined : startupScope,
      undefined,
      collector,
      revocation,
    ),
    secret = randomBytes(32);
  collection.attach(installation.collector);
  let storage: Awaited<ReturnType<typeof openInstalledCommunityStorage>> | undefined;
  let speech: Awaited<ReturnType<typeof openInstalledCommunitySpeech>> | undefined;
  let telegram: Awaited<ReturnType<typeof openInstalledCommunityTelegram>> | undefined;
  let ensMirror:
    | Awaited<ReturnType<typeof openInstalledCommunityEnsMirror>>
    | undefined;
  try {
    if (inputs.communityStorage) storage = await openInstalledCommunityStorage(runtime.wizardDirectory, inputs.binding, inputs.communityStorage, startupScope);
    if (inputs.communitySpeech) {
      speech = await openInstalledCommunitySpeech(
        runtime.wizardDirectory,
        inputs.binding,
        inputs.communitySpeech,
      );
    }
    if (inputs.communityTelegram) {
      telegram = await openInstalledCommunityTelegram(
        runtime.wizardDirectory,
        inputs.binding,
        inputs.communityTelegram,
      );
    }
    // No container starts before the renderer it uses is ready.
    danceRenderer ??= openRenderer();
    await danceRenderer;
    if (inputs.communityEnsMirror) {
      ensMirror = await openInstalledCommunityEnsMirror(
        runtime.wizardDirectory,
        inputs.binding,
        inputs.communityEnsMirror,
        storage?.vault,
      );
    }
    if (storage && inputs.communityStorage) {
      const policyBody = inputs.binding.policy.body;
      await repairWeb2ConfigurationPins({
        wizardDirectory: runtime.wizardDirectory,
        ...(typeof policyBody.bindingDirectory === "string"
          ? { planDirectory: policyBody.bindingDirectory }
          : {}),
        ...(typeof policyBody.currentAdmissionFile === "string"
          ? {
              privatePracticeActivationFile: join(
                dirname(policyBody.currentAdmissionFile),
                "web2-private-practice-activation.json",
              ),
            }
          : {}),
        ...(policyBody.privatePractice
          ? { privatePracticePolicy: policyBody.privatePractice }
          : {}),
        trust: inputs.binding.trust,
        vault: storage.vault,
        lease: inputs.binding.lease,
        installationId: runtime.installationId,
        ...(inputs.communityStorage.send ? { send: inputs.communityStorage.send } : {}),
      }).catch((error) => {
        const code =
          error instanceof CommunityError
            ? error.code
            : "web2_configuration_pin_repair_failed";
        console.error(
          JSON.stringify({ event: "web2_configuration_pin_repair_failed", code }),
        );
      });
    }
    const paired = await startPairedOperator({
      installationId: runtime.installationId,
      frontPort: runtime.frontPort,
      innerPort: runtime.innerPort,
      setup: "linux-web2",
      serviceHomeMatched: guarded.homeMatched,
      pairingSecret: secret,
      pairingNonceDirectory: runtime.pairingNonceDirectory,
      ownerLink: () => readOwnerLinkRequest(runtime.installationId),
      // The attended setup shows its code in a terminal or in its private file.
      siteRuns: !(process.stdin.isTTY === true && process.stdout.isTTY === true) && !isPrivateOutputFile(1),
      assertHeld: () => inputs.binding.lease.assertHeld(),
      beforeListen: async () => {
        await installation.resumeOriginal(hadRenewalCutover ? undefined : startupScope);
        await telegram?.start();
      },
      createRuntime: (authorization) =>
        inputs.createWizard({
          directory: runtime.wizardDirectory,
          serviceHomeMatched: guarded.homeMatched,
          dist: execution.wizardDist,
          installation: installation.port,
          authorization,
          ...(storage ? {mediaStorage:storage.vault} : {}),
          ...(speech
            ? {
                speechCredential: speech.vault,
                speechService: (request: Request) =>
                  fetchCommunitySpeechSocket(speech!.socketPath, request),
              }
            : {}),
          ...(telegram ? {telegram:telegram.setup} : {}),
          ...(inputs.communityEnsMirror ? {ensMirror:ensMirror?.setup ?? null} : {}),
          collectorChange: revocation.before,
        }),
    });
    // Start unattended IPNS renewal only after paired operator + runtime resume succeed.
    ensMirror?.start();
    collector.start();
    const pairingCode = secret.toString("base64url");
    secret.fill(0);
    let setupClose: Promise<void> | undefined,
      serviceStop: Promise<void> | undefined;
    const closeSetup = () =>
      (setupClose ??= paired
        .close(() => installation.port.close())
        .catch((error) => {
          setupClose = undefined;
          throw error;
        }));
    return {
      origin: paired.origin + "/?setup=linux-web2",
      pairingCode,
      reissuePairing: () => paired.reissuePairing(),
      pairingRenewal: () => paired.pairingRenewal(),
      renewExpiredPairing: (canIssue: () => boolean) =>
        paired.renewExpiredPairing(canIssue),
      ...(speech ? { speechCredential: speech.vault } : {}),
      ...(telegram ? { telegramSetup: telegram.setup } : {}),
      runtime: { close: closeSetup },
      shutdownService: () =>
        (serviceStop ??= (async () => {
          const steps: Record<string, number> = {};
          const step = async (name: string, close: () => unknown) => {
            const began = performance.now();
            try { await close(); }
            finally { steps[name] = Math.round(performance.now() - began); }
          };
          try {
            await closeAfterCollection(collection, async () => {
              await telegram?.stop();
              // Stop and drain unattended IPNS renewal before ingress/storage/lease disposal.
              await step("renewal", () => ensMirror?.close());
              // Stop explicit service ingress first; closing only setup never does so.
              await step("ingress", () => installation.shutdownService());
              await step("setup", closeSetup);
              await step("renderer", closeRenderer);
              await step("telegram", () => telegram?.close());
              await step("speech", () => speech?.close());
              await step("storage", () => storage?.close());
              await step("control", () => inputs.closeControl());
            });
          } finally {
            process.stderr.write(JSON.stringify({ event: "web2-service-stop", ms: steps }) + "\n");
          }
        })().catch((error) => {
          serviceStop = undefined;
          throw error;
        })),
    };
  } catch (error) {
    secret.fill(0);
    const cleanup = () => closeAfterCollection(collection, async () => {
      await telegram?.stop();
      await ensMirror?.close();
      await installation.shutdownService();
      if (error instanceof PairedOperatorStartupFailure) await error.close();
      await closeRenderer();
      await telegram?.close();
      await speech?.close();
      await storage?.close();
      await inputs.closeControl();
    });
    try {
      await cleanup();
    } catch (failure) {
      throw new Web2ServiceStartupFailure([error, failure], cleanup);
    }
    throw error;
  }
}

const PAIRING_RENEWAL_CHECK_MS = 15_000;

/** A replacement code may go only to a file that this service user alone can
 * read. This refuses the journal, pipes, terminals and /dev/null, which the
 * permanent units use, and a file that is shared, linked twice or deleted. */
function isPrivateOutputFile(fd: number): boolean {
  try {
    const info = fstatSync(fd);
    return (
      info.isFile() &&
      info.uid === process.getuid?.() &&
      (info.mode & 0o7777) === 0o600 &&
      info.nlink === 1
    );
  } catch {
    return false;
  }
}

/** Without a terminal nobody can type `pair`, so replace a code that expired
 * unused. This polls because a request can clear an expired code and cancel
 * its timer. It ends for good after the first pairing. The file is only ever
 * appended to: systemd's StandardOutput=file: is not opened with O_APPEND, so
 * truncating or renaming it would lose later output. The last line is current. */
export function startUnattendedPairingRenewal(options: {
  session: {
    /** Where the page is. A renewed code then also comes as a link. */
    origin?: string;
    pairingRenewal(): PairingRenewalState;
    renewExpiredPairing(canIssue: () => boolean): Promise<ReissuedPairingCode | null>;
  };
  writeError(text: string): void;
  intervalMs?: number;
  fd?: number;
}): () => void {
  const { session, writeError, intervalMs = PAIRING_RENEWAL_CHECK_MS, fd = 1 } = options;
  if (!isPrivateOutputFile(fd)) return () => {};
  let stopped = false,
    inFlight = false,
    failing = false,
    tornLine = false;
  const stop = () => {
    stopped = true;
    clearInterval(interval);
  };
  const canIssue = () => !stopped && isPrivateOutputFile(fd);
  const check = async () => {
    const state = session.pairingRenewal();
    if (state === "finished" || !canIssue()) return stop();
    if (state !== "due" || inFlight) return;
    inFlight = true;
    try {
      const issued = await session.renewExpiredPairing(canIssue);
      if (issued) {
        const line = `Private pairing code (expires ${new Date(issued.expiresAt).toISOString()}): ${issued.pairingCode}\n`;
        const link = session.origin ? `Then open ${pairingLink(session.origin, issued.pairingCode)}\n` : "";
        const start = tornLine ? "\n" : "";
        tornLine = true; // Until the whole line is written.
        // Not process.stdout: a full disk there is an unhandled stream error.
        writeFileSync(fd, start + link + line);
        tornLine = false;
      }
      failing = false;
    } catch {
      // The error itself is never printed, and a repeated failure is not repeated.
      if (!stopped && !failing)
        writeError("Could not renew the expired pairing code; check service custody and its output file.\n");
      failing = true;
    } finally {
      inFlight = false;
    }
  };
  const interval = setInterval(() => void check(), intervalMs);
  return stop;
}

export async function runWeb2Service(
  configurationFile: string,
  selectHostedOrigin?: SelectWeb2HostedOrigin,
  pairingRenewalCheckMs = PAIRING_RENEWAL_CHECK_MS,
) {
  const cancellation = new AbortController();
  let owner: { shutdownService(): Promise<void> } | undefined,
    stopping = false;
  let held: ReturnType<typeof setInterval> | undefined, finished!: () => void;
  const terminal = new Promise<void>((resolve) => {
    finished = resolve;
  });
  const retain = () => {
    process.exitCode = 1;
    held ??= setInterval(() => {}, 60000);
    process.stderr.write(
      "Service still owns unresolved process custody. Correct the failure, then signal this same service to retry cleanup.\n",
    );
  };
  let detachTerminal: (() => void) | undefined;
  const ignoreLostTerminal = () => {};
  let stopRenewal: (() => void) | undefined;
  const stop = () => {
    // The terminal may be gone. A failed status write must not abort cleanup.
    for (const stream of [process.stdout, process.stderr])
      if (!stream.listeners("error").includes(ignoreLostTerminal))
        stream.on("error", ignoreLostTerminal);
    detachTerminal?.();
    detachTerminal = undefined;
    stopRenewal?.();
    stopRenewal = undefined;
    cancellation.abort(Error("installed_service_shutdown"));
    if (!owner || stopping) return;
    stopping = true;
    void owner.shutdownService().then(
      () => {
        if (held) clearInterval(held);
        finished();
      },
      () => {
        stopping = false;
        retain();
      },
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  try {
    const config = await readPrivateJSON<Web2LocalInstallationConfiguration>(
      configurationFile,
      16 * 1024 ** 2,
    );
    try {
      const session = await launchWeb2LocalInstallation(
        config,
        configurationFile,
        cancellation.signal,
        selectHostedOrigin,
      );
      owner = session;
      if (cancellation.signal.aborted) stop();
      else {
        const port = Number(new URL(session.origin).port);
        process.stdout.write(
          forwardingOutput(
            sshForwardingHint(port, process.env),
            session.pairingCode,
          ),
        );
        if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
          process.stdout.write(
            "Type pair and press Enter in this terminal to issue a fresh 30-minute pairing code without restarting.\n",
          );
          detachTerminal = attachInteractivePairingTerminal({
            input: process.stdin,
            output: process.stdout,
            isStopped: () => cancellation.signal.aborted || stopping,
            reissuePairing: () => session.reissuePairing(),
            onError: () => {
              process.stderr.write(
                "Could not issue a fresh pairing code; check service custody.\n",
              );
            },
          });
        } else {
          stopRenewal = startUnattendedPairingRenewal({
            session,
            writeError: (text) => process.stderr.write(text),
            intervalMs: pairingRenewalCheckMs,
          });
        }
      }
    } catch (error) {
      if (!(error instanceof Web2ServiceStartupFailure)) throw error;
      owner = error;
      retain(); // Do not discard the still-reachable startup child.
    }
    // Foreground ownership survives both setup closure and failed shutdown.
    // A failed cleanup waits for an explicit signal; it does not retry/spawn.
    await terminal;
  } finally {
    detachTerminal?.();
    detachTerminal = undefined;
    stopRenewal?.();
    stopRenewal = undefined;
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGHUP", stop);
  }
}
export async function runWeb2ServiceCli(
  configurationFile: string,
  options?: {
    run?: (configurationFile: string) => Promise<void>;
    writeStderr?: (chunk: string, onDone: () => void) => unknown;
    exit?: (code: number) => void;
  },
): Promise<void> {
  const run = options?.run ?? runWeb2Service;
  const writeStderr =
    options?.writeStderr ??
    ((chunk: string, onDone: () => void) => {
      process.stderr.write(chunk, () => onDone());
    });
  const exit =
    options?.exit ??
    ((code: number) => {
      process.exit(code);
    });
  // systemd starts the unit again only after a failure, so the code is set before
  // the line is written: whoever ends the process first ends it with 1.
  const refuse = (line: string) => {
    if (!options?.exit) process.exitCode = 1;
    writeStderr(line, () => exit(1));
  };
  try {
    await run(configurationFile);
  } catch (error) {
    if (
      error instanceof CommunityError &&
      error.status === 503 &&
      error.code === WEB2_STALE_SAFE_WAITING_CODE &&
      isStaleSafeError(error)
    ) {
      return refuse(
        "Waiting for network confirmation; service will retry startup.\n",
      );
    }
    if (error instanceof CommunityError && error.code === INVALID_RUNTIME) {
      return refuse(
        INVALID_RUNTIME + ": the signed native runtime directory must be a private directory under /run " +
          "owned by the service user. Check the host binding and mount before pairing.\n",
      );
    }
    // The unit sends stderr to the journal, so systemctl status shows this line.
    if (
      error instanceof CommunityError &&
      error.code === WEB2_DOCKER_SOCKET_ACCESS_DENIED
    ) {
      return refuse(WEB2_DOCKER_SOCKET_ACCESS_DENIED_STATUS + "\n");
    }
    if (
      error instanceof CommunityError &&
      error.code === WEB2_SERVICE_HOME_MISMATCH
    ) {
      return refuse(WEB2_SERVICE_HOME_MISMATCH_STATUS + "\n");
    }
    throw error;
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert(
    process.argv.length === 3 && process.argv[2]?.startsWith("/"),
    "supply_private_web2_service_configuration",
  );
  await runWeb2ServiceCli(process.argv[2]);
  // The lease is back and every child has ended. A read of a stalled chain that
  // the stop gave up on may still be open, and must not keep the unit alive.
  process.exit();
}
