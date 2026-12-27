#!/usr/bin/env node
/** Installed Web2 process owner. No default profile, HNS adapter or shell. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants, existsSync, readFileSync } from "node:fs";
import { lstat, open, readFile, realpath, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { initializeWeb2Socket } from "./web2-initialize.ts";
import { randomBytes } from "node:crypto";
import { createPublicClient, http } from "viem";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  web2PrivatePracticeActivationBody,
  type Web2PrivatePracticeActivation,
} from "../../packages/community/web2-private-practice-activation.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeFromPolicy,
} from "./web2-private-practice-release.ts";
import {
  createInstalledArtifactVerificationScope,
  verifyInstalledRelease,
  type FullRelease,
} from "./installed-release.ts";
import { createBootDirectory } from "./local-installation.ts";
import {
  hash,
  privateDirectory,
  processIdentity,
  sameProcess,
  syncDirectory,
} from "./backend-state.ts";
import { communitySpeechSocket } from "./community-release-path.ts";
import {
  PINNED_FFMPEG_MAJOR,
  PINNED_FFMPEG_MINOR,
  REQUIRED_FFMPEG_ENCODERS,
  type PinnedFfmpegObservation,
} from "./community-dance-renderer-service.ts";
import {
  fetchCommunityDanceRendererSocket,
  verifyCommunityDanceRendererSocket,
} from "./community-dance-renderer-socket.ts";
import { waitForCommunityTelegramSocket } from "./community-telegram-socket.ts";
import { renderFullNativeConfig } from "./full-native-config.ts";
import {
  verifyWeb2TelegramSecretCustody,
  web2TelegramIsWizardManaged,
  web2TelegramUsesSpeechService,
} from "./web2-telegram-release.ts";
import { privateKeyToAccount } from "viem/accounts";
import { connectAuthor, openAuthor } from "./private-live-author-launcher.ts";
import { liveRecords } from "./private-live-installed.ts";
import { startPrivatePlayback } from "./private-live-launcher.ts";
import { refuseLegacyRight, verifyWeb2LiveSecretCustody } from "./web2-live-release.ts";
import { verifyWeb2DrawingKeyCustody } from "./web2-drawing-key.ts";
import { verifyWeb2PirateNamesSecretCustody } from "./web2-pirate-names-release.ts";
import { assertStartAllowed } from "./maintenance-guard.ts";
import { READ_RETRY_DELAYS_MS, RETRYABLE_READ_METHODS, readBatchingFetch } from "../../packages/community/chain.ts";
import { normalizeBatchRpcResponse } from "../../packages/community/chain-batch-limits.ts";
import { CommunityError } from "../../packages/community/common.ts";
import { readBounded } from "../../packages/community/ipfs.ts";
import {
  approvalAcceptedAt,
  authenticateWeb2InstallEnrollment,
  pendingWeb2Setup,
  registrationRecordedOnInclusion,
  createStaleSafeWaitingError,
  isStaleSafeError,
  readWeb2HostAdmission,
  WEB2_STALE_SAFE_MAX_WAIT_MS,
  WEB2_STALE_SAFE_POLL_INTERVAL_MS,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import {
  web2NativeOriginal,
  web2NativeUpgrade,
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import {
  communityIpfsTransport,
  type CommunityDeploymentProfile,
} from "../../services/community-deployment-profile.ts";
import { setTimeout as delay } from "node:timers/promises";

export interface Web2LaunchConfiguration {
  schema: "pirate.linux-web2-launch/1";
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  trust: TrustAnchor;
  currentAdmissionFile: string;
  minimumGeneration: number;
  privateRuntimeDirectory: string;
  maintenanceDirectory: string;
  upgradeDigest?: string;
}
async function writeExclusive(path: string, value: string) {
  const file = await open(
    path,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(value);
    await file.sync();
  } finally {
    await file.close();
  }
}

// Exact labels only. Even a short code or assertion message can contain input.
const launchErrors = new Set([
  "ENOENT", "EACCES", "EPERM", "EEXIST", "ENOSPC", "EIO",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE",
  "web2_pirate_names_signing_key_lost_public_key_exists",
  "exact_web2_launch_configuration_required", "backend_private_file_required",
  "record_issuer_mismatch", "record_signature_invalid", "web2_release_required",
  "application_release_identity_changed", "web2_upgrade_digest_invalid",
  "web2_launch_upgrade_binding_changed", "web2_launch_upgrade_release_mismatch",
  "web2_launch_private_practice_learning_contract_mismatch",
  "web2_launch_private_practice_learning_contract_required",
  "deployment_in_maintenance_reconcile_original_operation",
  "web2_host_admission_binding_changed", "web2_host_admission_expired",
  "web2_install_plan_revoked", "install_safe_view_unavailable",
  "web2_safe_block_stale", "web2_waiting_network_confirmation",
  "web2_activation_transaction_pending", "web2_activation_receipt_mismatch", "install_chain_reorganized",
  "install_directory_unavailable",
  "install_authority_expired_during_read",
  "install_current_authority_changed", "install_posts_source_changed",
  "install_enrollment_authorization_changed", "install_enrollment_authorization_expired",
  "install_registration_event_missing", "removed_install_registration_event",
  "ambiguous_install_registration", "registration_not_confirmed", "controller_proof_invalid",
  "original_install_registration_not_safe", "original_install_transaction_mismatch",
  "original_install_transaction_unavailable", "unadmitted_install_deployment",
  "web2_activation_transaction_mismatch", "wrong_application_chain", "public_ipfs_unavailable",
  "directory_binding_changed", "directory_code_changed", "directory_not_confirmed",
  "directory_chain_reorganized", "directory_checkpoint_reorganized",
  "directory_registration_event_missing", "directory_registration_event_mismatch",
  "directory_state_event_mismatch", "directory_verification_snapshot_mismatch",
  "directory_safe_block_unavailable", "directory_receipt_authentication_failed",
  "directory_receipt_status_unknown", "directory_registration_origin_or_registrar_missing",
  "original_directory_transaction_mismatch", "registration_plan_changed",
  "configuration_event_mismatch", "configuration_history_conflict", "configuration_history_missing",
  "configuration_not_canonical", "invalid_directory_configuration",
  "origin_configuration_event_missing", "origin_event_provenance_changed",
  "web2_live_feed_key_invalid", "web2_pirate_names_signing_key_invalid",
  "web2_drawing_key_conflict", "web2_drawing_key_location_refused",
  "web2_drawing_key_private_file_required", "web2_drawing_key_mismatch",
  "web2_telegram_bot_token_invalid", "web2_telegram_webhook_secret_invalid",
  "community_telegram_socket_required",
  "community_dance_renderer_socket_required", "unconfigured_native_fixture_origin",
  "community_dance_renderer_unhealthy", "community_dance_renderer_ffmpeg_unpinned",
  "web2_native_binary_changed", "web2_native_cancelled", "native_child_pid_unavailable",
  "native_birth_unavailable_custody_retained", "native_process_identity_changed",
  "native_spawn_unknown_custody_retained", "native_terminal_unknown_custody_retained",
  "web2_native_lifetime_remains", "web2_native_unclean_exit", "actual_native_process_unavailable",
  "web2_initialize_response_limit", "web2_initialize_request_timeout",
  "web2_initialize_http_non_200", "actual_web2_startup_required",
  "web2_upgrade_initialize_receipt_mismatch", "unexpected_web2_native_exit",
]);

export function launchDiagnostics() {
  const started = performance.now();
  return {
    phase: "preflight",
    step: "configuration",
    reported: false,
    failure(error: unknown) {
      this.reported = true;
      let reason = "unknown";
      try {
        const { code, message } = (error ?? {}) as NodeJS.ErrnoException;
        if (code && launchErrors.has(code)) reason = code;
        else if (launchErrors.has(message)) reason = message;
      } catch {
        // A thrown value can have throwing accessors.
      }
      try {
        console.error(JSON.stringify({
          event: "web2-launch-failed",
          phase: this.phase,
          step: this.step,
          elapsedMs: Math.min(2_147_483_647, Math.floor(performance.now() - started)),
          error: reason,
        }));
      } catch {
        // Diagnostics must never interfere with ownership or replace the failure.
      }
    },
  };
}

export const DEFAULT_STALE_SAFE_POLL_MS = WEB2_STALE_SAFE_POLL_INTERVAL_MS;
export const DEFAULT_STALE_SAFE_MAX_WAIT_MS = WEB2_STALE_SAFE_MAX_WAIT_MS;

export interface Web2StaleSafeWaitOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
  signal?: AbortSignal;
  nowMs?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWait?: (info: {
    attempt: number;
    code: string;
    elapsedMs: number;
    waitMs: number;
  }) => void;
}

export function isTransientStaleSafeLaunchError(error: unknown): boolean {
  // A replaced block can briefly take a first activation off the chain. The
  // signed record names that transaction, so wait for it like a late block.
  return isStaleSafeError(error) ||
    (error instanceof CommunityError && error.code === "web2_activation_transaction_pending");
}

async function defaultStaleSafeSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw error;
  }
}

export async function waitForFreshWeb2Enrollment<T>(
  authenticate: () => Promise<T>,
  options: Web2StaleSafeWaitOptions = {},
): Promise<T> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_STALE_SAFE_POLL_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_STALE_SAFE_MAX_WAIT_MS;
  const nowMs = options.nowMs ?? Date.now;
  const sleep = options.sleep ?? defaultStaleSafeSleep;
  const signal = options.signal;
  assert(
    Number.isFinite(pollIntervalMs) && pollIntervalMs > 0,
    "invalid_stale_safe_poll_interval",
  );
  assert(
    Number.isFinite(maxWaitMs) && maxWaitMs >= 0,
    "invalid_stale_safe_max_wait",
  );
  const startedAt = nowMs();
  let attempt = 0;
  for (;;) {
    if (signal?.aborted) {
      throw signal.reason ?? Error("web2_native_cancelled");
    }
    attempt += 1;
    try {
      return await authenticate();
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? Error("web2_native_cancelled");
      }
      if (!isTransientStaleSafeLaunchError(error)) {
        throw error;
      }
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
      const waitMs = Math.min(pollIntervalMs, remainingMs);
      options.onWait?.({
        attempt,
        code: (error as { code: string }).code,
        elapsedMs,
        waitMs,
      });
      try {
        await sleep(waitMs, signal);
      } catch (sleepError) {
        if (signal?.aborted) {
          throw signal.reason ?? Error("web2_native_cancelled");
        }
        throw sleepError;
      }
    }
  }
}

/** The same wait beside an app that already serves. A slow chain is no reason to
 * stop that one, so this has no limit of its own. It ends with the app, with a
 * cancelled launch, and with every answer other than a safe block that is late. */
export async function waitBesideWeb2App<T>(
  authenticate: () => Promise<T>,
  ended: Promise<unknown>,
  options: Web2StaleSafeWaitOptions = {},
): Promise<T> {
  const app = new AbortController();
  void ended.then(() => app.abort(Error("unexpected_web2_native_exit")));
  return waitForFreshWeb2Enrollment(authenticate, {
    ...options,
    maxWaitMs: Number.MAX_SAFE_INTEGER,
    signal: options.signal ? AbortSignal.any([options.signal, app.signal]) : app.signal,
  });
}

export async function runWeb2Native(
  configPath: string,
  options?: Web2StaleSafeWaitOptions,
) {
  const progress = launchDiagnostics();
  try {
    await launch(configPath, progress, options);
  } catch (error) {
    if (!progress.reported) progress.failure(error);
    throw error;
  }
}

/** The node or a gateway gave no answer. fetch reports a lost connection or
 * body as TypeError and an attempt's own deadline as TimeoutError. */
const unanswered = (error: unknown) => error instanceof TypeError ||
  (error instanceof DOMException && error.name === "TimeoutError");

/** Ask again a bounded number of times when a read got no answer. Any answer,
 * including a revert, a refusal or wrong content, returns on first sight. */
async function readAgain(
  read: () => Promise<Response>,
  sleep: typeof defaultStaleSafeSleep,
  signal?: AbortSignal | null,
) {
  for (let attempt = 0; ; attempt++) {
    const wait = READ_RETRY_DELAYS_MS[attempt];
    try {
      const response = await read();
      if (wait === undefined || !(response.status === 429 || response.status >= 500))
        return response;
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      if (wait === undefined || signal?.aborted || !unanswered(error)) throw error;
    }
    await sleep(wait, signal ?? undefined);
  }
}

const RPC_ATTEMPT_MS = 10_000;
const CONFIGURATION_BYTES = 65_536;

const retryableRpcBody = (body: unknown): boolean => {
  try {
    const parsed: unknown = JSON.parse(String(body));
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    return (
      calls.length > 0 &&
      calls.every((call) =>
        RETRYABLE_READ_METHODS.has(String((call as { method?: unknown })?.method)),
      )
    );
  } catch {
    return false;
  }
};

/** Batched read-only RPC fetch for startup: retries only retryable read methods
 * with a per-attempt deadline, enforces the 10 MiB cap inside each batch
 * attempt, and normalizes whole-batch throttling and batch-size refusals. */
export function startupRpcFetch(
  send: typeof fetch,
  sleep = defaultStaleSafeSleep,
): typeof fetch {
  const once = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const deadline = AbortSignal.timeout(RPC_ATTEMPT_MS);
    const response = await send(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
    if (String(init?.body).startsWith("[")) {
      return normalizeBatchRpcResponse(response, init);
    }
    // Read the body here, so a connection lost halfway is also retried.
    if (!response.ok) return response;
    return new Response(await response.arrayBuffer(), response);
  };
  const retryRead: typeof fetch = (input, init) =>
    retryableRpcBody(init?.body)
      ? readAgain(() => once(input, init), sleep, init?.signal)
      : once(input, init);
  return readBatchingFetch(retryRead);
}

/** Startup reads the chain and the configuration many times, so one lost read
 * must not stop it. Callers still verify every answer. This client only reads. */
export function startupReads(
  deployment: CommunityDeploymentProfile,
  send: typeof fetch,
  sleep = defaultStaleSafeSleep,
) {
  return {
    client: createPublicClient({
      transport: http(deployment.rpcUrl, {
        // viem would also repeat some JSON-RPC errors, which are answers.
        retryCount: 0,
        timeout: 35_000,
        fetchFn: startupRpcFetch(send, sleep),
      }),
    }),
    content: communityIpfsTransport(deployment, (request) => readAgain(async () => {
      const response = await send(request);
      return response.ok
        ? new Response(await readBounded(response, CONFIGURATION_BYTES), response)
        : response;
    }, sleep, request.signal)),
  };
}

/** The installer writes a restart record before it restarts the site for an
 * approval and a receipt afterwards. Both stay with the installed plan. */
async function publishingRestartApproved(planDirectory: string) {
  for (const name of [
    "web2-publishing-activation-applied.json",
    "web2-publishing-activation-restart.json",
  ])
    try {
      await readPrivateText(join(planDirectory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  return false;
}

async function launch(
  configPath: string,
  progress: ReturnType<typeof launchDiagnostics>,
  options?: Web2StaleSafeWaitOptions,
) {
  const config = await readPrivateJSON<Web2LaunchConfiguration>(
    configPath,
    16 * 1024 ** 2,
  );
  assert(config.schema === "pirate.linux-web2-launch/1");
  assert.deepEqual(Object.keys(config).sort(), [
    "applicationRelease",
    "currentAdmissionFile",
    "maintenanceDirectory",
    "minimumGeneration",
    "privateRuntimeDirectory",
    "release",
    "schema",
    "trust",
    ...(Object.hasOwn(config, "upgradeDigest") ? ["upgradeDigest"] : []),
  ]);
  progress.step = "release";
  const verificationScope = createInstalledArtifactVerificationScope();
  const release = await verifyInstalledRelease(
    config.release,
    config.trust,
    verificationScope,
  );
  assert(
    release.schema === "pirate.complete-linux-web2-release/1",
    "web2_release_required",
  );
  assert(
    canonicalDigest(config.applicationRelease.body) ===
      canonicalDigest(web2ApplicationReleaseBody(release)),
    "application_release_identity_changed",
  );
  progress.step = "original";
  const signed = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(release.graph.stateRoots.configuration!, "web2-original.json"),
  );
  let original: Web2NativeOriginal;
  let upgradeRaw: string | undefined;
  let activePlan: Web2InstallPlan;
  if (config.upgradeDigest !== undefined) {
    progress.step = "upgrade";
    assert(/^[a-f0-9]{64}$/.test(config.upgradeDigest), "web2_upgrade_digest_invalid");
    const originalRecord = await readPrivateJSON<Web2NativeOriginal>(
      join(release.graph.stateRoots.configuration!, "web2-original-native.json"),
    );
    const upgradeRecord = await readPrivateJSON<Web2NativeUpgrade>(
      join(release.graph.stateRoots.configuration!, "web2-upgrade.json"),
    );
    const originalJson = nativeCanonical(originalRecord);
    upgradeRaw = nativeCanonical(upgradeRecord);
    const verified = await web2NativeUpgrade(upgradeRaw, originalJson);
    assert(
      verified.upgradeDigest === config.upgradeDigest &&
        canonicalDigest(verified.original.record) === canonicalDigest(signed) &&
        canonicalDigest(verified.upgrade.release) === canonicalDigest(config.applicationRelease) &&
        verified.upgrade.record.body.releaseArtifactDigest === release.artifactDigest &&
        verified.upgrade.record.body.releaseSourceDigest === release.sourceDigest &&
        canonicalDigest(verified.original.trust) === canonicalDigest(config.trust),
      "web2_launch_upgrade_binding_changed",
    );
    assert(
      (await realpath(release.graph.migrationPlanFile)) === release.graph.migrationPlanFile,
      "web2_launch_upgrade_release_mismatch",
    );
    const migrationBytes = await readFile(release.graph.migrationPlanFile);
    assert.equal(
      hash(migrationBytes),
      release.files["migration-plan.json"],
      "web2_launch_upgrade_release_mismatch",
    );
    const migrationPlan = JSON.parse(migrationBytes.toString("utf8")) as {
      releaseSha256?: string;
    };
    assert(
      migrationPlan.releaseSha256 === verified.upgrade.releaseSha256,
      "web2_launch_upgrade_release_mismatch",
    );
    original = verified.original;
    activePlan = verified.upgrade.record.body;
  } else {
    original = {
      schema: "pirate.web2-native-application-original/1",
      record: signed,
      release: config.applicationRelease,
      trust: config.trust,
      durableScope: release.graph.durableScope,
    };
    await web2NativeOriginal(JSON.stringify(original));
    activePlan = original.record.body;
  }
  const plan = activePlan,
    deployment = plan.draft.deployment;
  const privatePracticeActivationFile = join(
    dirname(config.currentAdmissionFile),
    "web2-private-practice-activation.json",
  );
  const readPrivatePracticeActivation =
    async (): Promise<Web2PrivatePracticeActivation | null> => {
      let raw: string;
      try {
        raw = await readPrivateText(privatePracticeActivationFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      if (raw.length === 0) return null;
      // The activation binds the immutable original plan, which an upgraded
      // generation's active plan supersedes without replacing.
      return web2PrivatePracticeActivationBody(
        verifyRecord(JSON.parse(raw) as SignedRecord<unknown>, config.trust),
        original.record.body,
      );
    };
  progress.step = "private-practice";
  const activePrivatePractice = await readPrivatePracticeActivation();
  let graph = release.graph;
  // Approval 3 leaves its signed grant beside a running site that still waits
  // for approval 4. A restart in between must not open posting early. Only the
  // installer's restart for an approval, or a signed approval 4, may load it.
  progress.step = "publishing";
  if (!activePrivatePractice && !(await publishingRestartApproved(release.graph.stateRoots.configuration!)))
    graph = {
      ...graph,
      applicationBindings: graph.applicationBindings.filter(
        (binding) => binding.name !== "WEB2_PUBLISHING_ACTIVATION_JSON",
      ),
    };
  if (activePrivatePractice) {
    const produced = buildWeb2PrivatePracticeFromPolicy(
      deployment,
      release.graph.durableScope,
      activePrivatePractice.privatePractice,
    );
    graph = applyWeb2PrivatePracticeToGraph(graph, produced).graph;
    if (activePrivatePractice.danceOwnerContextExpiresAtSeconds !== undefined) {
      graph = {
        ...graph,
        applicationBindings: [
          ...graph.applicationBindings,
          {
            name: "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT",
            text: String(activePrivatePractice.danceOwnerContextExpiresAtSeconds),
          },
        ],
      };
    }
  }
  const {
    communityId: _id,
    communityKey: _key,
    installationId: _installation,
    ...directory
  } = deployment.directoryProfile;
  // The same explicit signed qualification mapping must reach Node's pre-start
  // RPC/content reads as well as Worker egress. Container loopback is not the
  // host fixture. Production graphs have no mapping and keep normal fetch.
  const send: typeof fetch = (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url);
    if (!graph.fixtureTransport) return fetch(request);
    const route = graph.fixtureTransport.routes.find(
      (row) => row.origin === url.origin,
    );
    assert(
      route && graph.allowedOrigins.includes(url.origin),
      "unconfigured_native_fixture_origin",
    );
    return fetch(
      new Request(route.upstream + url.pathname + url.search, request),
      { redirect: "manual" },
    );
  };
  progress.step = "rpc-client";
  const { client, content } = startupReads(deployment, send);
  const launchAbort = new AbortController();
  const waitSignal = options?.signal
    ? AbortSignal.any([launchAbort.signal, options.signal])
    : launchAbort.signal;
  const admission = () =>
    readWeb2HostAdmission({
      path: config.currentAdmissionFile,
      trust: config.trust,
      now: Date.now,
      installationId: plan.installationId,
      draft: plan.draft,
      releaseArtifactDigest: release.artifactDigest,
      targetDigest: plan.targetDigest,
      hostFingerprint: plan.hostFingerprint,
      minimumGeneration: Math.max(config.minimumGeneration, plan.generation),
      planId: plan.planId,
    });
  const current = async (
    stage: "preflight" | "pre-config" | "pre-spawn" | "post-ready",
    wait: typeof waitForFreshWeb2Enrollment = waitForFreshWeb2Enrollment,
  ) => {
    progress.step = stage + "-maintenance";
    await assertStartAllowed(config.maintenanceDirectory);
    progress.step = stage + "-release";
    await verifyInstalledRelease(config.release, config.trust, verificationScope);
    progress.step = stage + "-admission";
    await admission();
    // The chain is read first of all, right before each process starts, and once
    // more when the application is ready. In between nothing starts or opens
    // before the next of these reads, so one here would only repeat the last.
    if (stage === "pre-config" || (stage === "post-ready" && progress.phase === "initialize")) return;
    progress.step = stage + "-practice-binding";
    const privatePracticeBinding = (() => {
      const hasProfile = graph.applicationBindings.some(
        (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
      );
      if (!hasProfile) return undefined;
      const studyText = graph.applicationBindings.find(
        (entry) => entry.name === "STUDY_PRIVATE_V5_PROFILE",
      )?.text;
      const danceSourceText = graph.applicationBindings.find(
        (entry) => entry.name === "DANCE_PRIVATE_V2_SOURCE_JSON",
      )?.text;
      const dancePolicyText = graph.applicationBindings.find(
        (entry) => entry.name === "DANCE_PRIVATE_V2_POLICY_JSON",
      )?.text;
      const studyContract = studyText
        ? (JSON.parse(studyText) as { contract?: string }).contract
        : undefined;
      const danceContract = danceSourceText
        ? (
            JSON.parse(danceSourceText) as {
              pin?: { learningRecords?: string };
            }
          ).pin?.learningRecords
        : undefined;
      if (studyContract && danceContract) {
        assert(
          studyContract.toLowerCase() === danceContract.toLowerCase(),
          "web2_launch_private_practice_learning_contract_mismatch",
        );
      }
      const learningContract = (studyContract ?? danceContract) as
        | `0x${string}`
        | undefined;
      assert(
        learningContract && /^0x[0-9a-fA-F]{40}$/.test(learningContract),
        "web2_launch_private_practice_learning_contract_required",
      );
      const configurationRevision = dancePolicyText
        ? (JSON.parse(dancePolicyText) as { configurationRevision?: number })
            .configurationRevision
        : undefined;
      return {
        learningContract: learningContract.toLowerCase() as `0x${string}`,
        ...(configurationRevision !== undefined
          ? { configurationRevision }
          : {}),
      };
    })();
    progress.step = stage + "-enrollment";
    await wait(
      async () => {
        await assertStartAllowed(config.maintenanceDirectory);
        await admission();
        return authenticateWeb2InstallEnrollment(
          {
            client,
            initialSetup: config.minimumGeneration === 1 && await pendingWeb2Setup(client, plan),
            registrationMayMove: registrationRecordedOnInclusion(plan),
            ...(config.minimumGeneration === 1 && plan.generation === 1 &&
              activePrivatePractice?.configurationRevision === 2
              ? { activationTransaction: activePrivatePractice.activationTransactionHash }
              : {}),
            send: content,
            now: () => BigInt(Math.floor(Date.now() / 1000)),
            maxSafeBlockAgeSeconds: BigInt(
              plan.registrationAuthority.maxSafeBlockAgeSeconds,
            ),
            deployment: directory,
            registrar: plan.registrationAuthority.registrar,
            registrarRevision: BigInt(plan.registrationAuthority.registrarRevision),
            ...(privatePracticeBinding
              ? { privatePracticeRevision: privatePracticeBinding }
              : { unsignedActivation: true }),
          },
          plan.draft,
          undefined,
          approvalAcceptedAt(plan),
        );
      },
      {
        ...options,
        signal: waitSignal,
      },
    );
    progress.step = stage + "-admission-recheck";
    await admission();
  };
  let stopped = false,
    active: { stop(): Promise<void>; absent(): boolean } | undefined,
    custodyCleared: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    launchAbort.abort(Error("web2_native_cancelled"));
    const owner = active;
    void owner?.stop().then(
      () => custodyCleared?.(),
      () => {
        process.exitCode = 1;
        if (owner.absent()) {
          custodyCleared?.();
          return;
        }
        process.stderr.write(
          "Native process custody remains held; correct the failure before signalling cleanup again.\n",
        );
      },
    );
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
  await current("preflight");
  progress.step = "state-roots";
  for (const root of Object.values(graph.stateRoots))
    await privateDirectory(root);
  progress.step = "telegram-custody";
  await verifyWeb2TelegramSecretCustody(graph);
  if (web2TelegramIsWizardManaged(graph)) {
    progress.step = "telegram-socket";
    await waitForCommunityTelegramSocket(graph.readbackKeyFile);
  }
  progress.step = "live-custody";
  await verifyWeb2LiveSecretCustody(graph);
  progress.step = "drawing-custody";
  await verifyWeb2DrawingKeyCustody(graph);
  progress.step = "names-custody";
  await verifyWeb2PirateNamesSecretCustody(
    graph,
    deployment.directoryProfile.communityId,
    deployment.origin,
  );
  const communityDanceRenderer = graph.actors.some((actor) =>
    actor.bindings.some((b) => b.service === "community-dance-renderer"),
  );
  if (communityDanceRenderer) {
    progress.step = "dance-renderer";
    const rendererSocket = await verifyCommunityDanceRendererSocket(
      graph.readbackKeyFile,
    );
    const healthRes = await fetchCommunityDanceRendererSocket(
      rendererSocket,
      new Request("https://community-dance-renderer.internal/health", {
        method: "GET",
      }),
      5_000,
    );
    assert(healthRes.ok, "community_dance_renderer_unhealthy");
    const health = (await healthRes.json()) as {
      ok?: boolean;
      ffmpeg?: PinnedFfmpegObservation;
    };
    assert(
      health.ok === true &&
        health.ffmpeg &&
        health.ffmpeg.major === PINNED_FFMPEG_MAJOR &&
        health.ffmpeg.minor === PINNED_FFMPEG_MINOR &&
        typeof health.ffmpeg.ffmpegVersion === "string" &&
        health.ffmpeg.ffmpegVersion === health.ffmpeg.ffprobeVersion &&
        Array.isArray(health.ffmpeg.encoders) &&
        REQUIRED_FFMPEG_ENCODERS.every((enc) =>
          health.ffmpeg!.encoders.includes(enc),
        ),
      "community_dance_renderer_ffmpeg_unpinned",
    );
    process.stderr.write(
      JSON.stringify({
        event: "web2-launch-dance-renderer-verified",
        socketPath: rendererSocket,
        ffmpegVersion: health.ffmpeg.ffmpegVersion,
        ffprobeVersion: health.ffmpeg.ffprobeVersion,
        encoders: health.ffmpeg.encoders,
        at: Date.now(),
      }) + "\n",
    );
  }
  progress.step = "boot-directory";
  const scratch = await createBootDirectory(config.privateRuntimeDirectory);
  const nativeOriginalFile = join(scratch, "web2-original.json");
  await writeExclusive(nativeOriginalFile, JSON.stringify(original) + "\n");
  let nativeUpgradeFile: string | undefined;
  if (upgradeRaw) {
    nativeUpgradeFile = join(scratch, "web2-upgrade.json");
    await writeExclusive(nativeUpgradeFile, upgradeRaw + "\n");
  }
  await syncDirectory(scratch);
  progress.step = "native-binary";
  const executable = join(release.root, "workerd");
  assert(
    (await realpath(executable)) === executable &&
      hash(await readFile(executable)) === release.files.workerd,
    "web2_native_binary_changed",
  );
  let author: Awaited<ReturnType<typeof openAuthor>> | undefined;
  let playback: Awaited<ReturnType<typeof startPrivatePlayback>> | undefined;
  async function phase(mode: "initialize" | "serve") {
    progress.phase = mode;
    progress.step = "start";
    assert(!stopped, "web2_native_cancelled");
    await current("pre-config");
    progress.step = "native-config";
    const placement = mode === "serve" ? graph.privatePlayback : undefined;
    const privateLive = placement && { generation: plan.generation, originalDigest: nativeDigest(original),
      feedOwner: placement.feedOwner.slice(2) };
    const bootId = randomBytes(32).toString("hex"), socket = join(scratch, mode + ".sock");
    if (placement && privateLive) {
      const setting = (name: string) => graph.applicationBindings.find(b => b.name === name)!.text!;
      const feedFile = graph.secretBindings.find(b => b.name === "LIVE_SWARM_FEED_PRIVATE_KEY")!.path;
      const feedIdentity = async () => {
        const { dev, ino, ctimeNs } = await lstat(feedFile, { bigint: true });
        return [dev, ino, ctimeNs];
      };
      const pinned = await feedIdentity();
      const reload = () => liveRecords(configPath, graph.stateRoots.configuration!, config.currentAdmissionFile);
      const records = await reload();
      assert.deepEqual(records.launch, config);
      assert.deepEqual(records.record, signed);
      if (upgradeRaw) {
        assert.equal(nativeCanonical(JSON.parse(records.upgrade!)), upgradeRaw);
        assert.deepEqual(JSON.parse(records.original!), original);
      }
      const custody = async () => {
        await refuseLegacyRight(dirname(feedFile));
        const feed = await readPrivateText(feedFile, 4096);
        assert(privateKeyToAccount(feed as `0x${string}`).address.toLowerCase() === placement.feedOwner, "private_live_custody_changed");
        assert.deepEqual(await feedIdentity(), pinned);
        assert.equal((await admission()).generation, plan.generation, "private_live_generation_changed");
        assert.deepEqual(await reload(), records);
      };
      await custody();
      const identity = {
        ...privateLive, hostInstallationId: plan.installationId, durableScope: plan.durableScope,
        nodeUrl: setting("LIVE_SWARM_NODE_URL"), gatewayUrl: setting("LIVE_SWARM_GATEWAY_URL"),
        paidOwner: setting("LIVE_PAID_OWNER"), hostWallet: setting("LIVE_HOST_WALLET"),
      };
      author = await openAuthor(await connectAuthor(plan.installationId), { ...identity, bootId }, records, custody);
      playback = await startPrivatePlayback(scratch, config.privateRuntimeDirectory, bootId, identity, placement, author.custody);
      await author.listen(scratch, playback);
    }
    const file = join(scratch, mode + ".capnp");
    const communitySpeech =
      graph.applicationBindings.some(
        (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
      ) ||
      web2TelegramUsesSpeechService(graph) ||
      (!graph.secretBindings.some(
        (entry) => entry.name === "ALIGNMENT_ELEVENLABS_API_KEY",
      ) &&
        existsSync(communitySpeechSocket(graph.readbackKeyFile)));
    const communityTelegram = web2TelegramIsWizardManaged(graph);
    await writeExclusive(
      file,
      renderFullNativeConfig(
        graph,
        mode,
        bootId,
        nativeOriginalFile,
        socket,
        true,
        communitySpeech,
        communityTelegram,
        communityDanceRenderer,
        nativeUpgradeFile,
        graph.stateRoots.configuration!,
        privateLive && { ...privateLive, bootLocal: true, author: true },
      ),
    );
    await syncDirectory(scratch);
    await current("pre-spawn");
    progress.step = "spawn";
    assert(!stopped, "web2_native_cancelled");
    // The signed graph uses absolute schema/module paths. Cap'n Proto resolves
    // leading-slash imports against an explicit import root, not the host root.
    // Docker does not inherit the host service's UMask. Both workerd
    // phases create durable namespaces lazily, including D1 and the queue.
    // Limit the process-wide change to the synchronous spawn.
    const previousMask = process.umask(0o077);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, ["serve", "--experimental", "--import-path", "/", file], {
        cwd: release.root,
        env: { PATH: "/usr/bin:/bin", TZ: "UTC" },
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      });
    } finally {
      process.umask(previousMask);
    }
    const terminal = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", (error) =>
        resolve({ code: null, signal: null, error }),
      );
    });
    let birth: { pid: number; start: string; parent: number } | undefined;
    const lifetime = () => {
      assert(child.pid, "native_child_pid_unavailable");
      const raw = readFileSync(`/proc/${child.pid}/stat`, "utf8"),
        fields = raw.slice(raw.lastIndexOf(")") + 2).split(/\s+/);
      return { pid: child.pid, start: fields[19]!, parent: Number(fields[1]) };
    };
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => {
        try {
          birth = lifetime();
          assert.equal(birth.parent, process.pid);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    void spawned.catch(() => undefined);
    const owned = () => {
      assert(
        birth && birth.parent === process.pid,
        "native_birth_unavailable_custody_retained",
      );
      assert.deepEqual(lifetime(), birth, "native_process_identity_changed");
    };
    let stopping: Promise<void> | undefined,
      custodyAbsent = false;
    const owner = {
      absent: () => custodyAbsent,
      stop() {
        if (stopping) return stopping;
        stopping = (async () => {
          if (child.exitCode === null && child.signalCode === null) {
            await Promise.race([
              spawned,
              delay(3000, undefined, { ref: false }).then(() => {
                throw Error("native_spawn_unknown_custody_retained");
              }),
            ]);
            owned();
            child.kill("SIGTERM");
            const graceful = await Promise.race([
              terminal,
              // Docker kills the container after 30 s.
              delay(25_000, null, { ref: false }),
            ]);
            if (!graceful) {
              owned();
              child.kill("SIGKILL");
            }
          }
          const result = await Promise.race([
            terminal,
            delay(3000, null, { ref: false }),
          ]);
          assert(result, "native_terminal_unknown_custody_retained");
          if (!child.pid && result.error) {
            custodyAbsent = true;
            throw result.error;
          }
          assert(
            child.pid && (await processIdentity(child.pid)) === null,
            "web2_native_lifetime_remains",
          );
          custodyAbsent = true;
          if (result.error) throw result.error;
          assert(
            result.code === 0 && result.signal === null,
            "web2_native_unclean_exit",
          );
        })().catch((error) => {
          stopping = undefined;
          throw error;
        });
        return stopping;
      },
    };
    // Ownership is reachable before any asynchronous identity or disk read.
    active = owner;
    let primaryFailed = false;
    try {
      await spawned;
      progress.step = "identity";
      const identity = await processIdentity(child.pid!);
      assert(identity && birth, "actual_native_process_unavailable");
      assert.equal(identity.hostStartTicks, birth.start);
      owned();
      await writeExclusive(
        join(scratch, mode + "-process.json"),
        JSON.stringify(identity) + "\n",
      );
      progress.step = "initialize-request";
      const reply = await initializeWeb2Socket(socket, terminal);
      progress.step = "initialize-reply";
      assert(
        reply.initialized === true &&
          (mode === "initialize" || reply.bootId === bootId),
        "actual_web2_startup_required",
      );
      if (mode === "initialize" && config.upgradeDigest !== undefined) {
        assert(
          reply.upgraded === true &&
            reply.upgradeDigest === config.upgradeDigest &&
            reply.generation === activePlan.generation,
          "web2_upgrade_initialize_receipt_mismatch",
        );
      }
      await current("post-ready", mode === "serve"
        ? (authenticate, wait) => waitBesideWeb2App(authenticate, terminal, wait)
        : undefined);
      await author?.custody();
      progress.step = "readback";
      await writeExclusive(
        join(scratch, mode + "-readback.json"),
        JSON.stringify({
          installationId: plan.installationId,
          ...(privateLive && { generation: plan.generation, originalDigest: privateLive.originalDigest }),
          planDigest: canonicalDigest(plan),
          artifactDigest: release.artifactDigest,
          ...(activePrivatePractice
            ? {
                privatePracticeActivation: {
                  configurationRevision: activePrivatePractice.configurationRevision,
                  activationTransactionHash:
                    activePrivatePractice.activationTransactionHash,
                  learningRecords: activePrivatePractice.learningRecords,
                  ...(activePrivatePractice.danceVerdicts
                    ? { danceVerdicts: activePrivatePractice.danceVerdicts }
                    : {}),
                  ...(activePrivatePractice.danceOwnerContextExpiresAtSeconds !==
                  undefined
                    ? {
                        danceOwnerContextExpiresAtSeconds:
                          activePrivatePractice.danceOwnerContextExpiresAtSeconds,
                      }
                    : {}),
                },
              }
            : {}),
          reply,
        }) + "\n",
      );
      if (mode === "initialize" && graph.stateRoots.readiness) {
        progress.step = "receipt";
        const receiptPath = join(
          graph.stateRoots.readiness,
          "web2-initialize-receipt.json",
        );
        const receiptTmp = join(
          graph.stateRoots.readiness,
          `.web2-init-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
        );
        const receiptBody =
          JSON.stringify({
            schema: "pirate.web2-initialize-receipt/1",
            installationId: plan.installationId,
            durableScope: graph.durableScope,
            generation: activePlan.generation,
            planDigest: canonicalDigest(activePlan),
            artifactDigest: release.artifactDigest,
            releaseSha256: reply.releaseSha256,
            originalDigest: nativeDigest(original),
            upgradeDigest: config.upgradeDigest ?? null,
            reply,
          }) + "\n";
        await writeExclusive(receiptTmp, receiptBody);
        await rename(receiptTmp, receiptPath);
        await syncDirectory(dirname(receiptPath));
      }
      await syncDirectory(scratch);
      if (mode === "serve") {
        playback?.start(launchAbort.signal);
        progress.step = "terminal";
        const result = await terminal;
        assert(
          stopped && result.code === 0 && result.signal === null,
          "unexpected_web2_native_exit",
        );
      }
    } catch (error) {
      primaryFailed = true;
      progress.failure(error);
      throw error;
    } finally {
      try {
        await owner.stop();
      } catch (error) {
        // Report both before a possible custody hold. Keep the first rejection.
        progress.step = "cleanup";
        progress.failure(error);
        if (!primaryFailed) throw error;
      } finally {
        if (custodyAbsent) active = undefined;
      }
    }
  }
  try {
    // The real idempotent initializer checks the retained ledger/original on every
    // boot before queue/scheduler ingress opens. It does not reset application data.
    await phase("initialize");
    try { await phase("serve"); } finally { await Promise.all([author?.close(), playback?.close()]); }
  } catch (error) {
    if (active) {
      // Keep the actual owner reachable on uncertain cleanup. No fresh process,
      // adoption, automatic retry or false terminal proof follows this failure.
      process.exitCode = 1;
      process.stderr.write(
        "Native launcher retains unresolved child custody; signal this same owner after correcting the failure.\n",
      );
      const hold = setInterval(() => {}, 60000);
      try {
        await new Promise<void>((resolve) => {
          custodyCleared = resolve;
        });
      } finally {
        clearInterval(hold);
      }
    }
    throw error;
  }
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.length !== 3) {
    launchDiagnostics().failure(Error("exact_web2_launch_configuration_required"));
    process.exitCode = 1;
  } else {
    // The CLI must not let Node print the raw rejection, its stack or its cause.
    try {
      await runWeb2Native(process.argv[2]!);
    } catch {
      process.exitCode = 1;
    }
  }
}
