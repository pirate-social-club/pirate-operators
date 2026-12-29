#!/usr/bin/env node
/** Supported installed operator entrypoint for same-installation Linux Web2
 * state-preserving upgrades and pre-retirement rollbacks. Uses normal service
 * control lease, signed host/bootstrap policies, and the installed managed key
 * agent over Unix socket (no embedded private keys or fixture callbacks). */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { web2TelegramPolicyIsWizardManaged } from "./web2-telegram-release.ts";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createPublicClient, http, type Hex } from "viem";
import { canonical, exact, object } from "../../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../../packages/community/hosted-enrollment.ts";
import { memoryIpfsCache, type IpfsTransport } from "../../packages/community/ipfs.ts";
import { parseInstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import { privateFile } from "./backend-state.ts";
import {
  readPrivateJSON,
  readPrivateBytes,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import {
  createManagedKeyClient,
  type Web2SigningPurpose,
} from "./managed-key-channel.ts";
import { pinataFallbackTransport } from "./web2-production-bootstrap.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import { repairWeb2ConfigurationPins } from "./web2-configuration-pin-repair.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { openUpgradeTelegram, type TelegramExpectation } from "./web2-upgrade-telegram.ts";
import { acquireWeb2ServiceControl } from "./web2-service-lease.ts";
import {
  endAbandonedWeb2UpgradeRenderers,
  installedWeb2UpgradeDanceRenderer,
} from "./web2-upgrade-dance-renderer.ts";
import {
  abortPreSwapWeb2Restore,
  executeWeb2StatePreservingUpgrade,
  insistPolicyInstallation,
  inspectWeb2UpgradeStatus,
  removeUnfinishedUpgradeRecords,
  restoreWeb2PreMigrationBackup,
  rollbackStoppedWeb2Upgrade,
  tryRecoverCompletedWeb2Upgrade,
  type Web2AbortPreSwapRestoreOutcome,
  type Web2RestoreOutcome,
  type Web2ServiceSpeechKeyReference,
  type Web2StatePreservingUpgradeOutcome,
  type Web2UpgradeOfflineStatus,
  type Web2UpgradeReadbackExpectation,
} from "./web2-state-preserving-upgrade.ts";

export interface Web2UpgradeOperationConfiguration {
  schema: "pirate.linux-web2-upgrade-operation/1";
  installationId: string;
  controlDirectory: string;
  trust: TrustAnchor;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorBootstrap?: SignedRecord<Web2BootstrapRelease>;
  successorPolicy?: SignedRecord<Web2RuntimeBindingPolicy>;
  controllerApproval?: unknown;
  keyAuthenticationFile?: string;
  keyAgent?: { socket: string; web2SigningDirectory: string };
  rpcTransportUrl?: string;
  policy?: unknown;
  serviceConfigurationFile?: string;
  serviceSpeech?: Web2ServiceSpeechKeyReference;
  ensMirrorAdmissionFile?: string;
  allowHeadlessWithoutServiceBoot?: boolean;
  backupManifestPath?: string;
  expectedBackupManifestSha256?: string;
  readback?: Web2UpgradeReadbackExpectation;
  expectedTelegram?: TelegramExpectation;
}

export type Web2UpgradeOperationAction =
  | "upgrade"
  | "rollback"
  | "status"
  | "restore-backup"
  | "abort-restore-pre-swap"
  | "release-control";

/** Who holds the control lock, dead or alive. Its record is always complete. */
async function controlOwner(directory: string): Promise<string | null> {
  try {
    const text = await readFile(join(directory, "active-web2-service.json"), "utf8");
    return (JSON.parse(text) as { ownerKind?: string }).ownerKind ?? "unknown";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const configurationBytes = memoryIpfsCache({
  entries: 64,
  bytes: 1024 * 1024,
});

function screenConfiguration(cfg: Web2UpgradeOperationConfiguration) {
  const screened = JSON.stringify(cfg, function (this: unknown, key, value: unknown) {
    if (
      this === cfg.successorBootstrap?.body &&
      (key === "files" || key === "sourceHashes") &&
      value !== null &&
      typeof value === "object"
    )
      return Object.values(value);
    if (this === cfg.readback && key === "sessionCookieFile")
      return "<redacted-private-path>";
    return value;
  });
  assert(
    !/fixtureIssuerKey|issuerPrivateKey|privateKey/i.test(screened),
    "production_issuer_private_key_refused",
  );
  assert(
    !/\bsessionCookie\b|sessionSecret|sessionToken|pirate_session/i.test(screened),
    "web2_upgrade_embedded_session_secret_refused",
  );
}

/** Run an installed state-preserving upgrade, pre-start rollback, or read-only
 * offline status check. Upgrade replay verifies local completion evidence before
 * contacting the managed key agent or remote chain RPC. */
export async function runWeb2UpgradeOperation(
  configurationFile: string,
  action: Web2UpgradeOperationAction,
  signal?: AbortSignal,
  restoreOverrides?: {
    backupManifestPath?: string;
    expectedBackupManifestSha256?: string;
    allowAbsentPreSwapSuccessor?: boolean;
    successorNeverOpened?: boolean;
  },
  expectedOperationSha256?: string,
  waitForChainUntil?: number,
  startStoppedPredecessor?: boolean,
  allowDrawingInterruption?: boolean,
  siteDownLive?: boolean,
  giveUpLiveId?: string,
  giveUpLiveNonce?: string,
): Promise<
  | Web2StatePreservingUpgradeOutcome
  | Web2UpgradeOfflineStatus
  | Web2RestoreOutcome
  | Web2AbortPreSwapRestoreOutcome
  | { rolledBack: true; installationId: string; restoredGeneration: number }
  | { controlReleased: boolean }
> {
  assert(
    action === "upgrade" ||
      action === "rollback" ||
      action === "status" ||
      action === "restore-backup" ||
      action === "abort-restore-pre-swap" ||
      action === "release-control",
    "web2_upgrade_cli_action_invalid",
  );
  const operation = await readPrivateBytes(configurationFile, 16 * 1024 ** 2);
  if (expectedOperationSha256 !== undefined) {
    assert(createHash("sha256").update(operation).digest("hex") === expectedOperationSha256,
      "web2_upgrade_operation_pin_mismatch");
  }
  const cfg = JSON.parse(operation.toString("utf8")) as Web2UpgradeOperationConfiguration;
  const row = object(cfg);
  exact(row, [
    "schema",
    "installationId",
    "controlDirectory",
    "trust",
    "priorPolicy",
    ...(Object.hasOwn(row, "successorBootstrap") ? ["successorBootstrap"] : []),
    ...(Object.hasOwn(row, "successorPolicy") ? ["successorPolicy"] : []),
    ...(Object.hasOwn(row, "controllerApproval") ? ["controllerApproval"] : []),
    ...(Object.hasOwn(row, "keyAuthenticationFile")
      ? ["keyAuthenticationFile"]
      : []),
    ...(Object.hasOwn(row, "keyAgent") ? ["keyAgent"] : []),
    ...(Object.hasOwn(row, "rpcTransportUrl") ? ["rpcTransportUrl"] : []),
    ...(Object.hasOwn(row, "policy") ? ["policy"] : []),
    ...(Object.hasOwn(row, "serviceConfigurationFile")
      ? ["serviceConfigurationFile"]
      : []),
    ...(Object.hasOwn(row, "serviceSpeech") ? ["serviceSpeech"] : []),
    ...(Object.hasOwn(row, "ensMirrorAdmissionFile") ? ["ensMirrorAdmissionFile"] : []),
    ...(Object.hasOwn(row, "allowHeadlessWithoutServiceBoot")
      ? ["allowHeadlessWithoutServiceBoot"]
      : []),
    ...(Object.hasOwn(row, "backupManifestPath") ? ["backupManifestPath"] : []),
    ...(Object.hasOwn(row, "expectedBackupManifestSha256")
      ? ["expectedBackupManifestSha256"]
      : []),
    ...(Object.hasOwn(row, "readback") ? ["readback"] : []),
    ...(Object.hasOwn(row, "expectedTelegram") ? ["expectedTelegram"] : []),
  ]);
  assert(
    cfg.schema === "pirate.linux-web2-upgrade-operation/1" &&
      typeof cfg.installationId === "string" &&
      cfg.installationId.length > 0 &&
      typeof cfg.controlDirectory === "string" &&
      cfg.controlDirectory.startsWith("/") &&
      (cfg.serviceConfigurationFile === undefined ||
        (typeof cfg.serviceConfigurationFile === "string" &&
          cfg.serviceConfigurationFile.startsWith("/"))) &&
      (cfg.ensMirrorAdmissionFile === undefined ||
        (typeof cfg.ensMirrorAdmissionFile === "string" &&
          cfg.ensMirrorAdmissionFile.startsWith("/") &&
          cfg.serviceConfigurationFile !== undefined)) &&
      (cfg.allowHeadlessWithoutServiceBoot === undefined ||
        typeof cfg.allowHeadlessWithoutServiceBoot === "boolean"),
    "web2_upgrade_cli_configuration_invalid",
  );
  screenConfiguration(cfg);

  const priorPolicy = verifyRecord(cfg.priorPolicy, cfg.trust);
  assert(
    priorPolicy.installationId === cfg.installationId,
    "web2_upgrade_cli_installation_mismatch",
  );

  // Offline strictly read-only status inspection: no lease mutation, no key agent, no RPC.
  if (action === "status") {
    return await inspectWeb2UpgradeStatus({
      ...(cfg.serviceConfigurationFile ? { serviceConfigurationFile: cfg.serviceConfigurationFile } : {}),
      trust: cfg.trust,
      priorPolicy: cfg.priorPolicy,
      ...(cfg.successorPolicy ? { successorPolicy: cfg.successorPolicy } : {}),
    });
  }

  if (cfg.expectedTelegram !== undefined ||
      web2TelegramPolicyIsWizardManaged(priorPolicy.telegram) ||
      (cfg.successorPolicy && web2TelegramPolicyIsWizardManaged(verifyRecord(cfg.successorPolicy, cfg.trust).telegram))) {
    assert(expectedOperationSha256, "web2_upgrade_operation_pin_required");
  }
  // The service takes over only a lock of its own kind, so one that a killed
  // upgrade left would keep it down. A service's own lock is not ours to touch.
  if (action === "release-control" && await controlOwner(cfg.controlDirectory) !== "web2-upgrade-cli")
    return { controlReleased: false };
  const control = await acquireWeb2ServiceControl(
    cfg.controlDirectory,
    cfg.installationId,
    {
      ownerKind: "web2-upgrade-cli",
      reclaimDeadOwnerKind: "web2-upgrade-cli",
    },
  );
  const lease = control.lease;
  const openDanceRenderer = cfg.serviceConfigurationFile
    ? installedWeb2UpgradeDanceRenderer({
        serviceConfigurationFile: cfg.serviceConfigurationFile,
        installationId: cfg.installationId,
        trust: cfg.trust,
        lease,
      })
    : undefined;
  let telegram: Awaited<ReturnType<typeof openUpgradeTelegram>>;
  let keyClient: Awaited<ReturnType<typeof createManagedKeyClient>> | undefined;
  let authFile: Awaited<ReturnType<typeof privateFile>> | undefined;
  let authentication: Buffer | undefined;

  try {
    // A killed command leaves its renderer running. End it whatever this action
    // goes on to do, because the control service opens its own next. A headless
    // deployment has no control service and runs its renderer separately. The
    // lease covers one installation, so signal nothing for a policy of another.
    if (cfg.serviceConfigurationFile) {
      const policies = [priorPolicy];
      if (cfg.successorPolicy)
        policies.push(verifyRecord(cfg.successorPolicy, cfg.trust));
      for (const policy of policies)
        insistPolicyInstallation(policy, lease.installationId);
      await endAbandonedWeb2UpgradeRenderers({
        serviceConfigurationFile: cfg.serviceConfigurationFile,
        controlDirectory: cfg.controlDirectory,
        trust: cfg.trust,
        lease,
        policies,
      });
    }

    // Taking the lock over has proven that its owner is gone. `finally` releases it.
    if (action === "release-control") return { controlReleased: true };
    await removeUnfinishedUpgradeRecords(
      priorPolicy.bindingDirectory, priorPolicy.target.maintenanceDirectory,
    );

    const openTelegram = () => openUpgradeTelegram({
      usePrior: action === "rollback" || action === "restore-backup",
      expected: cfg.expectedTelegram,
      serviceConfigurationFile: cfg.serviceConfigurationFile,
      controlDirectory: cfg.controlDirectory,
      lease, trust: cfg.trust,
      policies: cfg.successorPolicy ? [cfg.priorPolicy, cfg.successorPolicy] : [cfg.priorPolicy],
    });
    if (action !== "upgrade") telegram = await openTelegram();
    if (action === "rollback") {
      await rollbackStoppedWeb2Upgrade(
        {
          lease,
          trust: cfg.trust,
          priorPolicy: cfg.priorPolicy,
          ...(cfg.successorPolicy
            ? { successorPolicy: cfg.successorPolicy }
            : {}),
          now: Date.now,
          ...(openDanceRenderer ? { openDanceRenderer } : {}),
        },
        signal,
      );
      return {
        rolledBack: true,
        installationId: cfg.installationId,
        restoredGeneration: priorPolicy.generation,
      };
    }

    if (action === "abort-restore-pre-swap") {
      return await abortPreSwapWeb2Restore(
        {
          lease,
          trust: cfg.trust,
          priorPolicy: cfg.priorPolicy,
          ...(cfg.successorPolicy
            ? { successorPolicy: cfg.successorPolicy }
            : {}),
          now: Date.now,
          ...(openDanceRenderer ? { openDanceRenderer } : {}),
        },
        signal,
      );
    }

    if (action === "restore-backup") {
      return await restoreWeb2PreMigrationBackup(
        {
          lease,
          trust: cfg.trust,
          priorPolicy: cfg.priorPolicy,
          ...(cfg.successorPolicy
            ? { successorPolicy: cfg.successorPolicy }
            : {}),
          ...(restoreOverrides?.backupManifestPath ?? cfg.backupManifestPath
            ? {
                backupManifestPath:
                  restoreOverrides?.backupManifestPath ??
                  cfg.backupManifestPath,
              }
            : {}),
          ...(restoreOverrides?.expectedBackupManifestSha256 ??
          cfg.expectedBackupManifestSha256
            ? {
                expectedBackupManifestSha256:
                  restoreOverrides?.expectedBackupManifestSha256 ??
                  cfg.expectedBackupManifestSha256,
              }
            : {}),
          ...(restoreOverrides?.allowAbsentPreSwapSuccessor === true
            ? { allowAbsentPreSwapSuccessor: true }
            : {}),
          ...(restoreOverrides?.successorNeverOpened === true
            ? { successorNeverOpened: true }
            : {}),
          ...(cfg.readback ? { readback: cfg.readback } : {}),
          now: Date.now,
          ...(openDanceRenderer ? { openDanceRenderer } : {}),
        },
        signal,
      );
    }

    assert(
      cfg.successorBootstrap &&
        cfg.successorPolicy &&
        cfg.controllerApproval,
      "web2_upgrade_cli_upgrade_inputs_required",
    );
    const approval = parseInstallationPlanCommitment(cfg.controllerApproval);

    // Verify local durable completion evidence BEFORE opening the managed key
    // agent or remote RPC so lost replies and cleanup-tail retries recover offline
    // without requiring live remote authority or repeating any signing/container effects.
    const recovered = await tryRecoverCompletedWeb2Upgrade(
      {
        lease,
        trust: cfg.trust,
        priorPolicy: cfg.priorPolicy,
        successorBootstrap: cfg.successorBootstrap,
        successorPolicy: cfg.successorPolicy,
        controllerApproval: approval,
        ...(cfg.serviceConfigurationFile
          ? { serviceConfigurationFile: cfg.serviceConfigurationFile }
          : {}),
        ...(cfg.serviceSpeech ? { serviceSpeech: cfg.serviceSpeech } : {}),
        ...(cfg.ensMirrorAdmissionFile ? { ensMirrorAdmissionFile: cfg.ensMirrorAdmissionFile } : {}),
        ...(cfg.allowHeadlessWithoutServiceBoot !== undefined
          ? {
              allowHeadlessWithoutServiceBoot:
                cfg.allowHeadlessWithoutServiceBoot,
            }
          : {}),
        ...(cfg.readback ? { readback: cfg.readback } : {}),
        ...(openDanceRenderer ? { openDanceRenderer } : {}),
        openTelegram: async () => { telegram ??= await openTelegram(); },
      },
      signal,
    );
    if (recovered.recovered) return recovered.outcome;
    telegram ??= await openTelegram();

    assert(
      typeof cfg.keyAuthenticationFile === "string" &&
        cfg.keyAuthenticationFile.startsWith("/") &&
        cfg.keyAgent &&
        typeof cfg.keyAgent.socket === "string" &&
        cfg.keyAgent.socket.startsWith("/") &&
        typeof cfg.keyAgent.web2SigningDirectory === "string" &&
        cfg.keyAgent.web2SigningDirectory.startsWith("/") &&
        typeof cfg.rpcTransportUrl === "string" &&
        cfg.rpcTransportUrl.length > 0 &&
        cfg.policy !== undefined,
      "web2_upgrade_cli_upgrade_inputs_required",
    );

    const parsedPolicy = parsePolicyDocument(cfg.policy);
    assert(
      parsedPolicy.deployment.chainId === 6343,
      "production_wrong_application_chain",
    );
    const successorPolicy = verifyRecord(cfg.successorPolicy, cfg.trust);

    authFile = await privateFile(cfg.keyAuthenticationFile, 32);
    authentication = await authFile.readFile();
    assert.equal(authentication.length, 32, "web2_upgrade_key_auth_invalid");
    keyClient = await createManagedKeyClient({
      socket: cfg.keyAgent.socket,
      installationId: cfg.installationId,
      authenticationKey: authentication,
      lease,
      web2SigningDirectory: cfg.keyAgent.web2SigningDirectory,
    });
    authentication.fill(0);
    authentication = undefined;
    await authFile.close();
    authFile = undefined;

    const channel = keyClient;
    const signDynamic = async <T>(
      purpose: Web2SigningPurpose,
      body: T,
      generation: number,
      registrationWitness?: Hex,
    ): Promise<SignedRecord<T>> => {
      const signed = (await channel.signWeb2Record({
        purpose,
        body: structuredClone(body),
        generation,
        ...(registrationWitness ? { registrationWitness } : {}),
      })) as SignedRecord<T>;
      assert.equal(
        canonical(verifyRecord(signed, cfg.trust)),
        canonical(body),
        "web2_dynamic_record_signer_changed_body",
      );
      return signed;
    };

    const signedOriginalPlan = await readPrivateJSON<
      SignedRecord<Web2InstallPlan>
    >(join(successorPolicy.bindingDirectory, "web2-original.json"));
    const originalPlan = verifyRecord(signedOriginalPlan, cfg.trust);
    const fixtureTransport = successorPolicy.graph.fixtureTransport;
    const rawFetch: typeof fetch = (input, init) => {
      const request = new Request(input, init);
      if (!fixtureTransport) return fetch(request, { redirect: "manual" });
      const url = new URL(request.url);
      const route = fixtureTransport.routes.find(
        (row) => row.origin === url.origin,
      );
      if (!route) return fetch(request, { redirect: "manual" });
      assert(
        successorPolicy.graph.allowedOrigins.includes(url.origin),
        "unconfigured_native_fixture_origin",
      );
      return fetch(
        new Request(route.upstream + url.pathname + url.search, request),
        { redirect: "manual" },
      );
    };
    const client = createPublicClient({
      transport: http(cfg.rpcTransportUrl, {
        retryCount: 0,
        fetchFn: rawFetch,
      }),
      cacheTime: 0,
    });
    const send = communityIpfsTransport(
      originalPlan.draft.deployment,
      pinataFallbackTransport((request: Request) => rawFetch(request)),
    );
    const chain = {
      client,
      send,
      cache: configurationBytes,
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: BigInt(parsedPolicy.maxSafeBlockAgeSeconds),
      deployment: policyDocument(parsedPolicy).deployment,
      registrar: parsedPolicy.registrar,
      registrarRevision: BigInt(parsedPolicy.registrarRevision),
    };

    return await executeWeb2StatePreservingUpgrade(
      {
        lease,
        trust: cfg.trust,
        chain,
        now: Date.now,
        ...(waitForChainUntil === undefined ? {} : { waitForChainUntil }),
        ...(startStoppedPredecessor ? { startStoppedPredecessor: true } : {}),
        ...(allowDrawingInterruption ? { allowDrawingInterruption: true } : {}),
        ...(siteDownLive ? { siteDownLive: true } : {}),
        ...(siteDownLive && giveUpLiveId ? { giveUpLiveId } : {}),
        ...(siteDownLive && giveUpLiveId && giveUpLiveNonce ? { giveUpLiveNonce } : {}),
        ...(openDanceRenderer ? { openDanceRenderer } : {}),
        priorPolicy: cfg.priorPolicy,
        successorBootstrap: cfg.successorBootstrap,
        successorPolicy: cfg.successorPolicy,
        controllerApproval: approval,
        ...(cfg.serviceConfigurationFile
          ? {
              serviceConfigurationFile: cfg.serviceConfigurationFile,
              verifyServiceSpeechKey: async (ref) => {
                await channel.withKey(ref.keyRef, ref.keyGeneration, async (key) => {
                  assert.equal(
                    key.byteLength,
                    32,
                    "web2_upgrade_service_speech_key_length_invalid",
                  );
                });
              },
              repairConfigurationPins: async (repair) => {
                if (
                  !repair.media ||
                  !existsSync(join(repair.wizardDirectory, "community-media-vault"))
                )
                  return;
                const pinSend: IpfsTransport = (request) =>
                  new URL(request.url).origin === "https://rpc.filebase.io"
                    ? rawFetch(request)
                    : send(request);
                const vault = await openCommunityMediaVault({
                  stateRoot: repair.wizardDirectory,
                  lease,
                  channel,
                  keyRef: repair.media.keyRef,
                  keyGeneration: repair.media.keyGeneration,
                  installationId: cfg.installationId,
                  send: pinSend,
                });
                try {
                  await repairWeb2ConfigurationPins({
                    wizardDirectory: repair.wizardDirectory,
                    vault,
                    lease,
                    installationId: cfg.installationId,
                    send: pinSend,
                    originalPlan: repair.originalPlan,
                    activePrivatePractice: repair.activePrivatePractice,
                    privatePracticePolicy: repair.privatePracticePolicy,
                  });
                } finally {
                  vault.dispose();
                }
              },
            }
          : {}),
        ...(cfg.serviceSpeech ? { serviceSpeech: cfg.serviceSpeech } : {}),
        ...(cfg.ensMirrorAdmissionFile ? { ensMirrorAdmissionFile: cfg.ensMirrorAdmissionFile } : {}),
        ...(cfg.allowHeadlessWithoutServiceBoot !== undefined
          ? {
              allowHeadlessWithoutServiceBoot:
                cfg.allowHeadlessWithoutServiceBoot,
            }
          : {}),
        ...(cfg.readback ? { readback: cfg.readback } : {}),
        signRelease: (body) =>
          signDynamic("full-release", body, successorPolicy.generation),
        signApplicationRelease: (body) =>
          signDynamic("application-release", body, successorPolicy.generation),
        signAdmission: (body) =>
          signDynamic("host-admission", body, successorPolicy.generation),
        signProfile: (body, generation, registrationWitness) =>
          signDynamic("install-plan", body, generation, registrationWitness),
      },
      signal,
    );
  } finally {
    authentication?.fill(0);
    if (authFile) await authFile.close().catch(() => {});
    keyClient?.dispose();
    try {
      await telegram?.close();
    } finally {
      await control.closeControl();
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  let configArg: string | undefined;
  let operationDigest: string | undefined;
  let actionArg: string | undefined;
  let backupArg: string | undefined;
  let expectedDigestArg: string | undefined;
  let allowAbsentPreSwapSuccessor = false;
  let successorNeverOpened = false;
  let startStoppedPredecessor = false;
  let allowDrawingInterruption = false;
  let siteDownLive = false;
  let giveUpLiveId: string | undefined;
  let giveUpLiveNonce: string | undefined;
  let waitForChainUntil: number | undefined;
  for (let i = 0; i < args.length; ) {
    const flag = args[i];
    if (flag === "--allow-absent-pre-swap-successor") {
      allowAbsentPreSwapSuccessor = true;
      i += 1;
      continue;
    }
    if (flag === "--successor-never-opened") {
      successorNeverOpened = true;
      i += 1;
      continue;
    }
    if (flag === "--start-stopped-predecessor") {
      startStoppedPredecessor = true;
      i += 1;
      continue;
    }
    if (flag === "--allow-drawing-interruption") {
      allowDrawingInterruption = true;
      i += 1;
      continue;
    }
    if (flag === "--site-down-live") {
      siteDownLive = true;
      i += 1;
      continue;
    }
    const value = args[i + 1];
    assert(typeof value === "string" && value.length > 0, "web2_upgrade_cli_args_invalid");
    if (flag === "--config") configArg = value;
    else if (flag === "--operation-sha256" && operationDigest === undefined) operationDigest = value;
    else if (flag === "--action") actionArg = value;
    else if (flag === "--backup") backupArg = value;
    else if (flag === "--expected-manifest-sha256") expectedDigestArg = value;
    else if (flag === "--wait-for-chain-until" && /^[0-9]{13}$/.test(value)) waitForChainUntil = Number(value);
    else if (flag === "--give-up-live" && giveUpLiveId === undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) giveUpLiveId = value;
    else if (flag === "--give-up-live-nonce" && giveUpLiveNonce === undefined && /^[0-9a-f]{64}$/.test(value)) giveUpLiveNonce = value;
    else assert(false, "web2_upgrade_cli_args_invalid");
    i += 2;
  }
  assert(
    !(allowAbsentPreSwapSuccessor || successorNeverOpened) || actionArg === "restore-backup",
    "web2_upgrade_cli_args_invalid",
  );
  assert(
    (waitForChainUntil === undefined && !startStoppedPredecessor && !allowDrawingInterruption && !siteDownLive && giveUpLiveId === undefined && giveUpLiveNonce === undefined) || actionArg === "upgrade",
    "web2_upgrade_cli_args_invalid",
  );
  assert(
    (giveUpLiveId === undefined && giveUpLiveNonce === undefined) || (siteDownLive && giveUpLiveId !== undefined && giveUpLiveNonce !== undefined),
    "web2_upgrade_cli_args_invalid",
  );
  assert(
    configArg?.startsWith("/") &&
      (actionArg === "upgrade" ||
        actionArg === "rollback" ||
        actionArg === "status" ||
        actionArg === "restore-backup" ||
        actionArg === "abort-restore-pre-swap" ||
        actionArg === "release-control"),
    "usage: web2-upgrade-cli.ts --config <absolute-private-json> --action <upgrade|rollback|status|restore-backup|abort-restore-pre-swap|release-control> [--operation-sha256 <sha256>] [--backup <path>] [--expected-manifest-sha256 <sha256>] [--allow-absent-pre-swap-successor] [--successor-never-opened] [--wait-for-chain-until <unix-ms>] [--start-stopped-predecessor] [--allow-drawing-interruption] [--site-down-live] [--give-up-live <live-id> --give-up-live-nonce <sha256>]",
  );
  const cancellation = new AbortController();
  const abort = () =>
    cancellation.abort(new Error("web2_upgrade_cli_cancelled"));
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    const result = await runWeb2UpgradeOperation(
      configArg!,
      actionArg,
      cancellation.signal,
      backupArg || expectedDigestArg || allowAbsentPreSwapSuccessor || successorNeverOpened
        ? {
            ...(backupArg ? { backupManifestPath: backupArg } : {}),
            ...(expectedDigestArg
              ? { expectedBackupManifestSha256: expectedDigestArg }
              : {}),
            ...(allowAbsentPreSwapSuccessor
              ? { allowAbsentPreSwapSuccessor: true }
              : {}),
            ...(successorNeverOpened ? { successorNeverOpened: true } : {}),
          }
        : undefined,
      operationDigest,
      waitForChainUntil,
      startStoppedPredecessor,
      allowDrawingInterruption,
      siteDownLive,
      giveUpLiveId,
      giveUpLiveNonce,
    );
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
