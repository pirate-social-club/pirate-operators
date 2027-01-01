/** Production Web2 bootstrap composition. Dynamic issuer signatures stay inside
 * the already installed managed key agent; absent admission fails closed. */
import { songsWaitingToPost } from "./web2-waiting-songs.ts";
import { readBackupCopy } from "./community-copy-status.ts";
import { readPostRoom } from "./community-post-room.ts";
import assert from "node:assert/strict";
import { policyDockerBinary } from "./web2-docker-transition.ts";
import { policyMaintenance, policySpeechUnits } from "./web2-maintenance-transition.ts";
import { resolveWeb2BootstrapSpeechDecision } from "./web2-production-speech.ts";
import { verifyDirectPaidStepBalance } from "./web2-direct-balance.ts";
import { verifyBeeShipment } from "./web2-bee-shipment.ts";
import { validateBeeSelection } from "./web2-bee-pack.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { dirname, isAbsolute, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { createPublicClient, http, type Hex } from "viem";
import { readBatchingFetch, readRetryingFetch } from "../../packages/community/chain.ts";
import { batchLimitsAsStatus } from "../../packages/community/chain-batch-limits.ts";
import { canonical, CommunityError, hashJson, insist } from "../../packages/community/common.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import { assertDeployment, parsePlan, parsePolicyDocument, planDocument, policyDocument } from "../../packages/community/hosted-enrollment.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { web2PublishingActivationBody, web2PublishingActivationBodyFor } from "../../packages/community/web2-publishing-activation.ts";
import { web2PrivatePracticeActivationBody, web2PrivatePracticeActivationBodyFor } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PrivatePracticeRevisionBinding } from "./web2-private-practice-release.ts";
import { readConfirmedPendingPrivatePracticeActivation } from "./web2-pending-private-practice.ts";
import { memoryIpfsCache, type IpfsTransport } from "../../packages/community/ipfs.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import { createWeb2DnsSetup, type DnsResolver } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import { handshakeRecords } from "../../apps/community-wizard/server/web2-handshake-records.ts";
import { ownHostedOriginPorts, requireHostedOriginPorts } from "../../apps/community-wizard/server/web2-hosted-origin.ts";
import { createWeb2WizardRuntime } from "../../apps/community-wizard/server/web2-runtime.ts";
import { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import type { Web2SetupInputs } from "../../apps/community-wizard/server/web2-setup.ts";
import { assertIndependentTrustAnchors, canonicalDigest, readPrivateJSON, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import { renewalCutoverPin } from "./web2-renewal-cutover.ts";
import { resumePublishingBeforeBinding } from "./web2-renewal-boot.ts";
import { CollectorClosed } from "./web2-collector-installation.ts";
import type { CollectorChange } from "./web2-collector-revocation.ts";
import type { CollectorConfigurationPin, CollectorManagedReading } from "./web2-collector-source.ts";
import { acquireWeb2BootstrapControl } from "./web2-service-lease.ts";
import { createManagedKeyClient, type Web2SigningPurpose } from "./managed-key-channel.ts";
import { acceptImport, firstImport, installedPublishingTerms, publishingDelivery, type AttendedReceiver } from "./web2-attended-import.ts";
import { createWeb2GrantClient, GrantTransportUnknown } from "./web2-grant-client.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS, type ReviewedPublishingWindow } from "./web2-grant-contract.ts";
import { createFirstGrantTransport } from "./web2-grant-transport.ts";
import { authenticateInstalledWeb2ManagedServiceInputs, createWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { readWeb2Community } from "../../packages/community/web2-directory-reader.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { createWeb2PublisherProofSigner } from "./web2-publisher-proof.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import { discussionRequest } from "./full-native-config.ts";
import { openCommunitySpeechVault } from "./community-speech-bootstrap.ts";
import { communitySpeechSocket } from "./community-release-path.ts";
import { fetchCommunitySpeechSocket } from "./community-speech-socket.ts";
import { openCommunityTelegramSetup } from "./community-telegram-bootstrap.ts";
import { openWeb2EnsMirrorOrDisable, readMemberPageForRecovery } from "./web2-ens-mirror.ts";
import type { EnsListenerProvider } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import type { SpeechProbeTransport } from "./community-speech-credential.ts";
import { primaryCa } from "./primary-admission.ts";
import { readFileNow } from "./private-files-now.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { hasManualEntrance, policyPrimary, reportRedirectDisabled, verifySharedBinding } from "./shared-ingress.ts";
import { collectorForPolicy, verifyPaidLiveRelease, web2TargetDigest, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import {
  validateWeb2TelegramPolicy,
  web2TelegramPolicyIsWizardManaged,
} from "./web2-telegram-release.ts";
import { validateLiveTarget, validateWeb2LivePolicy } from "./web2-live-release.ts";
import {
  assertDurablePirateNamesSigningKeyStorage,
  validateWeb2PirateNamesPolicy,
} from "./web2-pirate-names-release.ts";
import { openWeb2ConfigurationPins, type Web2ConfigurationPins } from "./web2-configuration-pins.ts";
import { authenticateWeb2InstallEnrollment, pendingWeb2Activation, pendingWeb2Setup, registrationRecordedOnInclusion, type Web2InstallPlan } from "./web2-profile-authority.ts";
import { readVerifiedCompletedWeb2Upgrade } from "./web2-state-preserving-upgrade.ts";
import type { ManagedOwnerGrantPort, Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import type { Web2BootstrapInputs, SelectWeb2HostedOrigin, Web2BootstrapStart } from "./web2-service.ts";

type KeyClient = Awaited<ReturnType<typeof createManagedKeyClient>>;
interface Configuration {
  schema: "pirate.production-web2-bootstrap/1";
  installationId: string;
  controlDirectory: string;
  bootstrap: Web2BootstrapInputs["binding"]["bootstrap"];
  trust: Web2BootstrapInputs["binding"]["trust"];
  bindingPolicy: Web2BootstrapInputs["binding"]["policy"];
  keyAuthenticationFile: string;
  keyAgent: { socket: string; web2SigningDirectory: string };
  managedInputsFile: string;
  managedInputsTrust: TrustAnchor;
  rpcTransportUrl: string;
  signingOrigin: string;
  wizardDirectory: string;
  media: { keyRef: string; keyGeneration: number };
  speech: { keyRef: string; keyGeneration: number };
  dns: { serverIpv4: string };
  canonicalIngress: { port: number; caFile: string };
  ensMirrorAdmissionFile?: string;
  publisherMinimumWei?: string;
  firstGrant?: {
    stateDirectory: string;
    serviceOrigin: string;
    managedOrigin: string;
    credentialSha256: Hex;
    publishingWindow: ReviewedPublishingWindow;
  };
  wizard: Pick<Web2SetupInputs, "notice" | "deployment" | "configuration" | "controller"> & { policy: unknown };
}

/** Disposable in-process test seam only. The installed factory never receives
 * it: production routing, DNS and provider egress remain the default network. */
export interface Web2ProductionProofSeam {
  managedTransport?: IpfsTransport;
  hostedTransport?: typeof fetch;
  contentTransport?: IpfsTransport;
  pinTransport?: IpfsTransport;
  speechTransport?: SpeechProbeTransport;
  telegramTransport?: typeof fetch;
  dnsResolver?: DnsResolver;
  ensMirrorProvider?: EnsListenerProvider;
  ensTransport?: typeof fetch;
  ensClientBootstrapTransport?: (request: Request) => Promise<Response>;
}

/** Verified public configuration bytes for this warm host process only;
 * every chain read and enrollment check remains live. */
const configurationBytes = memoryIpfsCache({ entries: 64, bytes: 1024 * 1024 });

/** Cap slow Pinata gateway fetches so fetchPublicIpfs falls back promptly to
 * ipfs.filebase.io while keeping full CID and SHA-256 verification and leaving
 * all non-Pinata RPC/gateway signals untouched. */
export function pinataFallbackTransport(
  send: IpfsTransport = (request) => fetch(request, { redirect: "manual" }),
  pinataTimeoutMs = 2000,
): IpfsTransport {
  return (request: Request) => {
    const url = new URL(request.url);
    if (
      request.method === "GET" &&
      url.origin === "https://gateway.pinata.cloud" &&
      url.pathname.startsWith("/ipfs/")
    ) {
      const timeout = AbortSignal.timeout(pinataTimeoutMs);
      const signal = request.signal
        ? AbortSignal.any([request.signal, timeout])
        : timeout;
      return send(new Request(request, { signal, redirect: "manual" }));
    }
    return send(request);
  };
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), "production_web2_configuration_keys_changed");
}

/** Project intent from the verified policy only, without exposing entrance files or pins. */
export function wizardPrimaryChoice(
  policy: Pick<Web2RuntimeBindingPolicy, "origin" | "ingress" | "installationId"> & { graph: { installationId: string } },
  installationId: string,
): Web2SetupInputs["primaryChoice"] {
  assert(installationId && policy.installationId === installationId && policy.graph?.installationId === installationId,
    "production_install_binding_changed");
  const primary = policyPrimary(policy);
  return primary && { hostnameMode: "hns-primary", hostname: primary.hnsHostname };
}

interface ManagedHost {
  bindingPolicy: Web2RuntimeBindingPolicy;
  managedInputsTrust: TrustAnchor;
  policy: ReturnType<typeof parsePolicyDocument>;
}

/** The host policy has already been verified under the bootstrap trust.
 * Neither the packet nor a pending practice activation chooses the target. */
export function authenticateHostManagedInputs(
  record: SignedRecord<InstalledWeb2ManagedServiceInputs>,
  host: ManagedHost,
) {
  const { bindingPolicy, managedInputsTrust, policy } = host;
  const route = collectorForPolicy(bindingPolicy), custody = bindingPolicy.publisherCustody;
  const { body, r, policy: installedPolicy } = authenticateInstalledWeb2ManagedServiceInputs(
    record, managedInputsTrust, bindingPolicy.installationId,
    { selected: !!route, expectedLearningRecords: route?.expectedLearningRecords },
  );
  insist(custody && r.custody.keyReference === custody.keyReference &&
    r.custody.generation === custody.generation && r.custody.installationId === bindingPolicy.installationId &&
    r.custody.publisher.toLowerCase() === custody.publisher.toLowerCase() &&
    canonical(policyDocument(installedPolicy)) === canonical(policyDocument(policy)),
    "managed_installed_custody_changed", 409);

  function requireOriginal(
    { draft, transactionHash }: { draft: LinuxWeb2Draft; transactionHash: Hex },
    attachment?: Pick<Web2PublishingAttachment, "selection" | "custodyBindingDigest">,
  ) {
    insist(r.registrationOriginal.transactionHash === transactionHash.toLowerCase(),
      "web2_publishing_original_transaction_changed", 409);
    const plan = parsePlan(r.registrationOriginal.plan), config = draft.configuration, scope = r.scope;
    assertDeployment(policy, plan);
    insist(canonical(plan.config) === canonical(config) && plan.uri === draft.enrollment.configurationUri &&
      canonical(planDocument(plan).profile) === canonical(draft.enrollment.profile) &&
      r.configurationSha256 === hashJson(config) && canonical(r.deployment) === canonical(draft.deployment) &&
      scope.enrollmentId === draft.enrollment.enrollmentId && scope.installationId === config.installationId &&
      scope.communityId === config.communityId && scope.origin === draft.origin && draft.origin === bindingPolicy.origin &&
      scope.controller === config.controller && scope.publisher === config.publisher && scope.postsContract === config.postsContract &&
      canonical(scope.policy) === canonical(config.policies.admission) &&
      (bindingPolicy.preassignedCommunityKey === undefined || bindingPolicy.preassignedCommunityKey === config.communityKey),
      "web2_original_installation_changed", 409);
    if (attachment) insist(canonical(attachment.selection) === canonical(selectionFor(r)) &&
      attachment.custodyBindingDigest === r.custody.custodyBindingDigest, "collector_attachment_changed", 409);
  }
  return { body, requireOriginal };
}

/** The installed managed record for the collector. It asks no clock. */
export async function readCollectorManaged(
  read: () => Promise<SignedRecord<InstalledWeb2ManagedServiceInputs>>, host: ManagedHost,
): Promise<CollectorManagedReading> {
  let record: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  try { record = await read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CollectorClosed("managed_registration_missing");
    throw error;
  }
  const { body } = authenticateHostManagedInputs(record, host);
  if (!body.collector || !body.managedProfileHash || !body.managedProfileGeneration)
    throw new CollectorClosed("managed_collector_missing");
  return { managedTrust: body.serviceTrust, managedProfileHash: body.managedProfileHash,
    managedProfileGeneration: body.managedProfileGeneration, registration: body.registration, slots: body.collector };
}

/** Which of these files the active storage holds, by the local journal alone. */
export function readCollectorPins(
  pins: Pick<Web2ConfigurationPins, "confirmedNow">,
  storage: { activeGenerationNow(): number | null },
  expected: CollectorConfigurationPin[],
) {
  const generation = storage.activeGenerationNow();
  if (generation === null) return [];
  return expected.filter(({ operationId, sha256 }) => pins.confirmedNow(operationId, generation) === sha256).map(e => e.sha256);
}

/** The same for a running service, which opens the journal only when it needs
 * it: a service that did no setup has not. An existing one is opened and never
 * created. A file caught between its two names is read the ordinary way, which
 * finishes it. Any other refusal comes back from there. */
export function collectorPins(
  directory: string,
  opened: () => Pick<Web2ConfigurationPins, "confirmedNow"> | undefined,
  open: () => Promise<Pick<Web2ConfigurationPins, "confirmedNow">>,
  storage: { activeGenerationNow(): number | null; activeGeneration(): Promise<number | null> },
) {
  return (expected: CollectorConfigurationPin[]): string[] | Promise<string[]> => {
    const pins = opened();
    try { if (pins) return readCollectorPins(pins, storage, expected); }
    catch { /* Read again below. */ }
    return (async () => {
      if (!existsSync(join(directory, "web2-configuration-pins", "configuration-pins.sqlite")))
        throw new CollectorClosed("storage_not_opened");
      const own = await open();
      await storage.activeGeneration();
      return readCollectorPins(own, storage, expected);
    })();
  };
}

// Preview and staging can check the host choice before any registration is
// consumed. Admission still requires the exact original and the agent proof.
function checkDelivery(record: SignedRecord<InstalledWeb2ManagedServiceInputs>, host: ManagedHost) {
  const { bindingPolicy, policy } = host;
  if (!bindingPolicy.publisherCustody) {
    insist(!collectorForPolicy(bindingPolicy), "web2_publisher_custody_selection_required", 409);
    insist(!Object.hasOwn(record.body, "collector"), "collector_selection_unexpected", 409);
    return;
  }
  const { body } = authenticateHostManagedInputs(record, host);
  const r = body.registration.body, plan = parsePlan(r.registrationOriginal.plan);
  assertDeployment(policy, plan);
  insist(r.scope.origin === bindingPolicy.origin && plan.config.app.origin === bindingPolicy.origin &&
    (bindingPolicy.preassignedCommunityKey === undefined || bindingPolicy.preassignedCommunityKey === plan.config.communityKey),
    "web2_original_installation_changed", 409);
}

export function hostPublishingDelivery(managedInputsFile: string, host: ManagedHost) {
  const { bindingPolicy, managedInputsTrust: inputsTrust } = host;
  const read = bindingPolicy.publisherCustody && bindingPolicy.generation === 1 ? publishingDelivery : installedPublishingTerms;
  return () => read({ managedInputsFile, inputsTrust }, bindingPolicy.installationId, record => checkDelivery(record, host));
}

function verifiedBinding(cfg: Configuration) {
  const bootstrapBody = verifyRecord(cfg.bootstrap, cfg.trust),
    bindingPolicy = verifyRecord(cfg.bindingPolicy, cfg.trust);
  assert(bootstrapBody.schema === "pirate.linux-web2-bootstrap-release/1" &&
    bindingPolicy.schema === "pirate.web2-runtime-binding-policy/1" &&
    bindingPolicy.bootstrapArtifactDigest === bootstrapBody.artifactDigest &&
    bindingPolicy.bootstrapSourceDigest === bootstrapBody.sourceDigest &&
    bindingPolicy.installationId === cfg.installationId &&
    bindingPolicy.graph?.installationId === cfg.installationId,
    "production_install_binding_changed");
  return { bootstrapBody, bindingPolicy };
}

export function checkStagingPolicy(cfg: Configuration, receiver: AttendedReceiver, record: SignedRecord<InstalledWeb2ManagedServiceInputs>) {
  insist(cfg.schema === "pirate.production-web2-bootstrap/1" && cfg.installationId === receiver.installationId &&
    cfg.managedInputsFile === receiver.managedInputsFile && canonical(cfg.managedInputsTrust) === canonical(receiver.inputsTrust),
    "install_receiver_changed", 409);
  const { bindingPolicy } = verifiedBinding(cfg);
  insist(bindingPolicy.publisherCustody && bindingPolicy.generation === 1, "install_receiver_changed", 409);
  checkDelivery(record, { bindingPolicy, managedInputsTrust: cfg.managedInputsTrust, policy: parsePolicyDocument(cfg.wizard.policy) });
}

export async function validateProductionWeb2BootstrapConfiguration(
  raw: unknown,
  selectHostedOrigin?: SelectWeb2HostedOrigin,
) {
  assert(
    raw !== null && typeof raw === "object" && !Array.isArray(raw),
    "production_web2_configuration_keys_changed",
  );
  const cfg = raw as Configuration;
  const allowedKeys = [
    "schema", "installationId", "controlDirectory", "bootstrap", "trust", "bindingPolicy",
    "keyAuthenticationFile", "keyAgent", "managedInputsFile", "managedInputsTrust", "rpcTransportUrl", "signingOrigin", "wizardDirectory",
    "media", "speech", "dns", "canonicalIngress", "wizard",
    ...(Object.hasOwn(cfg, "ensMirrorAdmissionFile") ? ["ensMirrorAdmissionFile"] : []),
    ...(Object.hasOwn(cfg, "publisherMinimumWei") ? ["publisherMinimumWei"] : []),
    ...(Object.hasOwn(cfg, "firstGrant") ? ["firstGrant"] : []),
  ];
  exactKeys(cfg as unknown as Record<string, unknown>, allowedKeys);
  assert(cfg.schema === "pirate.production-web2-bootstrap/1");
  if (cfg.publisherMinimumWei !== undefined) {
    assert(
      typeof cfg.publisherMinimumWei === "string" &&
        /^[1-9][0-9]{0,30}$/.test(cfg.publisherMinimumWei),
      "production_web2_publisher_minimum_wei_invalid",
    );
  }
  if (cfg.firstGrant !== undefined) {
    assert(
      cfg.firstGrant !== null &&
        typeof cfg.firstGrant === "object" &&
        !Array.isArray(cfg.firstGrant),
      "production_web2_first_grant_invalid",
    );
    exactKeys(cfg.firstGrant as unknown as Record<string, unknown>, [
      "stateDirectory",
      "serviceOrigin",
      "managedOrigin",
      "credentialSha256",
      "publishingWindow",
    ]);
    assert(
      typeof cfg.firstGrant.stateDirectory === "string" &&
        cfg.firstGrant.stateDirectory.startsWith("/") &&
        cfg.firstGrant.stateDirectory.length <= 1024 &&
        !/[\x00-\x1f\x7f]/.test(cfg.firstGrant.stateDirectory) &&
        typeof cfg.firstGrant.serviceOrigin === "string" &&
        cfg.firstGrant.serviceOrigin.startsWith("https://") &&
        new URL(cfg.firstGrant.serviceOrigin).origin === cfg.firstGrant.serviceOrigin &&
        typeof cfg.firstGrant.managedOrigin === "string" &&
        cfg.firstGrant.managedOrigin.startsWith("https://") &&
        new URL(cfg.firstGrant.managedOrigin).origin === cfg.firstGrant.managedOrigin &&
        typeof cfg.firstGrant.credentialSha256 === "string" &&
        /^0x[0-9a-f]{64}$/.test(cfg.firstGrant.credentialSha256) &&
        cfg.firstGrant.publishingWindow !== null &&
        typeof cfg.firstGrant.publishingWindow === "object" &&
        !Array.isArray(cfg.firstGrant.publishingWindow),
      "production_web2_first_grant_invalid",
    );
    exactKeys(
      cfg.firstGrant.publishingWindow as unknown as Record<string, unknown>,
      ["validFrom", "expiresAt"],
    );
    assert(
      Number.isSafeInteger(cfg.firstGrant.publishingWindow.validFrom) &&
        Number.isSafeInteger(cfg.firstGrant.publishingWindow.expiresAt) &&
        cfg.firstGrant.publishingWindow.expiresAt -
          cfg.firstGrant.publishingWindow.validFrom ===
          TEN_YEAR_OWNER_WINDOW_SECONDS,
      "production_web2_first_grant_invalid",
    );
  }
  if (cfg.ensMirrorAdmissionFile !== undefined) {
    assert(
      selectHostedOrigin === undefined,
      "web2_ens_mirror_ordinary_web2_only",
    );
    assert(
      typeof cfg.ensMirrorAdmissionFile === "string" &&
        cfg.ensMirrorAdmissionFile.startsWith("/") &&
        cfg.ensMirrorAdmissionFile.length <= 1024 &&
        !/[\x00-\x1f\x7f]/.test(cfg.ensMirrorAdmissionFile),
      "production_web2_ens_mirror_admission_file_invalid",
    );
  }
  assert(
    cfg.speech &&
      typeof cfg.speech === "object" &&
      !Array.isArray(cfg.speech) &&
      typeof cfg.speech.keyRef === "string" &&
      cfg.speech.keyRef.length > 0 &&
      cfg.speech.keyRef.length <= 256 &&
      !/[\x00-\x1f\x7f\u2028\u2029]/.test(cfg.speech.keyRef) &&
      Number.isSafeInteger(cfg.speech.keyGeneration) &&
      cfg.speech.keyGeneration > 0,
    "production_web2_speech_configuration_required",
  );
  exactKeys(cfg.speech as unknown as Record<string, unknown>, ["keyRef", "keyGeneration"]);
  assert(
    cfg.media &&
      typeof cfg.media === "object" &&
      !Array.isArray(cfg.media) &&
      typeof cfg.media.keyRef === "string" &&
      cfg.media.keyRef.length > 0 &&
      cfg.media.keyRef.length <= 256 &&
      !/[\x00-\x1f\x7f\u2028\u2029]/.test(cfg.media.keyRef) &&
      Number.isSafeInteger(cfg.media.keyGeneration) &&
      cfg.media.keyGeneration > 0,
    "production_web2_media_configuration_required",
  );
  exactKeys(cfg.media as unknown as Record<string, unknown>, ["keyRef", "keyGeneration"]);
  assert(
    cfg.speech.keyRef !== cfg.media.keyRef,
    "production_web2_speech_media_key_ref_reused",
  );
  // Signed inventory keys are public filenames. Keep screening their values
  // and the rest of the configuration for embedded private signing material.
  const screenedConfiguration = JSON.stringify(cfg, function (this: unknown, key, value: unknown) {
    if (this === cfg.bootstrap?.body && (key === "files" || key === "sourceHashes") &&
        value !== null && typeof value === "object") return Object.values(value);
    return value;
  });
  assert(!/fixtureIssuerKey|issuerPrivateKey|privateKey/i.test(screenedConfiguration), "production_issuer_private_key_refused");
  exactKeys(cfg.keyAgent as unknown as Record<string, unknown>, ["socket", "web2SigningDirectory"]);
  assert(cfg.keyAgent.socket.startsWith("/") && cfg.keyAgent.web2SigningDirectory.startsWith("/") &&
    cfg.managedInputsFile.startsWith("/") && cfg.keyAuthenticationFile.startsWith("/"));
  const { bootstrapBody, bindingPolicy } = verifiedBinding(cfg);
  if (cfg.firstGrant !== undefined) {
    assert(
      bindingPolicy.generation === 1 &&
        Boolean(bindingPolicy.publisherCustody) &&
        bindingPolicy.graph.allowedOrigins.includes(cfg.firstGrant.serviceOrigin) &&
        bindingPolicy.graph.allowedOrigins.includes(cfg.firstGrant.managedOrigin),
      "production_web2_first_grant_invalid",
    );
  }
  if (bindingPolicy.ingress && hasManualEntrance(bindingPolicy.ingress)) {
    assert(cfg.canonicalIngress, "shared_ingress_binding_changed");
    // An admission path that leads nowhere exposes nothing. It switches the
    // mirror off later and must not stop the site here.
    const admission = cfg.ensMirrorAdmissionFile;
    const reachable = admission !== undefined && await realpath(admission).then(() => true, () => false);
    const ingress = publicIngressFrom(bindingPolicy.ingress);
    if (ingress.tls.kind === "hns-primary")
      assert(ingress.tls.placement?.ipv4 === cfg.dns.serverIpv4 &&
        cfg.wizardDirectory === join(dirname(ingress.configurationFile), "wizard"), "hns_primary_binding_changed");
    const reason = await verifySharedBinding(ingress, bindingPolicy, cfg.canonicalIngress, [
      cfg.controlDirectory, cfg.wizardDirectory, cfg.keyAgent.web2SigningDirectory,
      dirname(cfg.keyAgent.socket), dirname(cfg.keyAuthenticationFile), dirname(cfg.managedInputsFile),
      ...(reachable ? [admission] : []),
    ], "restart");
    if (reason) reportRedirectDisabled(ingress.hnsRedirect!.hnsHostname, reason);
  }
  policyMaintenance(bindingPolicy);
  policySpeechUnits(bindingPolicy);
  policyDockerBinary(bindingPolicy);
  validateLiveTarget(bindingPolicy);
  await verifyPaidLiveRelease(bindingPolicy, bootstrapBody);
  if (Object.hasOwn(bindingPolicy, "publisherCustody")) {
    const policyCustody = bindingPolicy.publisherCustody;
    assert(policyCustody && typeof policyCustody.keyReference === "string" &&
      policyCustody.keyReference.length > 0 && policyCustody.keyReference.length <= 256 &&
      Number.isSafeInteger(policyCustody.generation) && policyCustody.generation > 0 &&
      typeof policyCustody.publisher === "string", "web2_publisher_custody_selection_required");
    assert(
      cfg.speech.keyRef !== policyCustody.keyReference,
      "production_web2_speech_publisher_key_ref_reused",
    );
  }
  const wizardManagedTelegram = web2TelegramPolicyIsWizardManaged(
    bindingPolicy.telegram,
  )
    ? bindingPolicy.telegram
    : undefined;
  if (bindingPolicy.telegram) {
    validateWeb2TelegramPolicy(bindingPolicy.telegram);
    if (
      bindingPolicy.telegram.enabled &&
      (bindingPolicy.telegram.speech?.mode ?? "community-speech-service") ===
        "community-speech-service"
    ) {
      assert(cfg.speech, "web2_telegram_community_speech_required");
    }
  }
  validateBeeSelection(bindingPolicy);
  if (bindingPolicy.liveClient?.shipmentSha256)
    await verifyBeeShipment(bootstrapBody, bindingPolicy.liveClient.shipmentSha256);
  if (bindingPolicy.live) {
    validateWeb2LivePolicy(bindingPolicy.live);
  }
  if (bindingPolicy.pirateNames) {
    validateWeb2PirateNamesPolicy(bindingPolicy.pirateNames, bindingPolicy.origin);
    if (bindingPolicy.pirateNames.enabled) {
      await assertDurablePirateNamesSigningKeyStorage(
        bindingPolicy.pirateNames.signingKeyFile,
      );
    }
  }
  if (bindingPolicy.privatePracticeTemplate) {
    assert(
      !bindingPolicy.privatePractice,
      "web2_private_practice_template_conflict",
    );
  }
  const activeOrTemplateDance = (
    bindingPolicy.privatePractice ?? bindingPolicy.privatePracticeTemplate
  )?.dance;
  const danceRendererEnabled = Boolean(activeOrTemplateDance);
  if (danceRendererEnabled) {
    assert(
      activeOrTemplateDance?.rendererUpstreamUrl === undefined,
      "web2_dance_renderer_upstream_url_forbidden_in_production",
    );
  }
  const speechDecision = resolveWeb2BootstrapSpeechDecision(bindingPolicy);
  const speechRequired = speechDecision.required;
  const policy = parsePolicyDocument(cfg.wizard.policy);
  assert(policy.deployment.chainId === 6343, "production_wrong_application_chain");
  let hostedOrigin: Web2SetupInputs["hostedOrigin"];
  if (selectHostedOrigin !== undefined) {
    assert(
      cfg.ensMirrorAdmissionFile === undefined,
      "web2_ens_mirror_ordinary_web2_only",
    );
    hostedOrigin = ownHostedOriginPorts(selectHostedOrigin(cfg.installationId));
    assert(hostedOrigin, "web2_hosted_origin_required");
    assert(hostedOrigin.expectedOrigin === bindingPolicy.origin &&
      publicIngressFrom(bindingPolicy.ingress).origin === bindingPolicy.origin,
      "web2_binding_origin_changed");
    const { issuer, verifier } = hostedOrigin;
    assert(Array.isArray(verifier.kinds) && verifier.kinds.length, "web2_hosted_origin_required");
    for (const kind of verifier.kinds) {
      assert(kind === "ens" || kind === "hns", "web2_hosted_origin_required");
      requireHostedOriginPorts(hostedOrigin, kind);
    }
    assertIndependentTrustAnchors(issuer.trust, verifier.trust);
  }
  return { cfg, bootstrapBody, bindingPolicy, policy, wizardManagedTelegram, danceRendererEnabled, speechRequired, speechDecision, hostedOrigin };
}

export async function createProductionWeb2BootstrapInputs(
  configurationFile: string,
  proofSeam: Web2ProductionProofSeam = {},
  selectHostedOrigin?: SelectWeb2HostedOrigin,
  start?: Web2BootstrapStart,
): Promise<Web2BootstrapInputs> {
  assert(
    selectHostedOrigin === undefined ||
      (!proofSeam.dnsResolver &&
        !proofSeam.ensMirrorProvider &&
        !proofSeam.ensTransport &&
        !proofSeam.ensClientBootstrapTransport),
    "web2_address_mode_conflict",
  );
  const raw = await readPrivateJSON<unknown>(configurationFile, 16 * 1024 ** 2);
  const { cfg, bootstrapBody, bindingPolicy, policy, wizardManagedTelegram, danceRendererEnabled, speechRequired, hostedOrigin: named } =
    await validateProductionWeb2BootstrapConfiguration(raw, selectHostedOrigin);
  const control = await acquireWeb2BootstrapControl(
    cfg.controlDirectory, cfg.installationId, bindingPolicy.target.maintenanceDirectory, start,
  ), lease = control.lease;
  let authFile: Awaited<ReturnType<typeof privateFile>> | undefined, authentication: Buffer | undefined;
  let key: KeyClient | undefined, closed = false, closing: Promise<void> | undefined;
  const closeCallbacks: Array<() => Promise<void>> = [];
  async function closeOwned() {
    if (closed) return;
    closing ??= (async () => {
      const failures: unknown[] = [];
      authentication?.fill(0); authentication = undefined;
      for (const close of closeCallbacks.splice(0))
        try { await close(); } catch (error) { failures.push(error); }
      if (authFile) try { await authFile.close(); authFile = undefined; } catch (error) { failures.push(error); }
      if (key) try { key.dispose(); key = undefined; } catch (error) { failures.push(error); }
      try { await control.closeControl(); } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, "production_web2_backend_cleanup_failed");
      closed = true;
    })().finally(() => { closing = undefined; });
    await closing;
  }
  try {
    authFile = await privateFile(cfg.keyAuthenticationFile, 32);
    authentication = await authFile.readFile(); assert.equal(authentication.length, 32);
    key = await createManagedKeyClient({ socket: cfg.keyAgent.socket, installationId: cfg.installationId, authenticationKey: authentication,
      lease, web2SigningDirectory: cfg.keyAgent.web2SigningDirectory,
      ...(start?.serviceStart ? { reattach: { trust: cfg.trust } } : {}) });
    authentication.fill(0); authentication = undefined;
    await authFile.close(); authFile = undefined;
    const channel = key;
    const signDynamic = async <T>(purpose: Web2SigningPurpose, body: T, generation: number, registrationWitness?: Hex): Promise<SignedRecord<T>> => {
      const signed = await channel.signWeb2Record({ purpose, body: structuredClone(body), generation, ...(registrationWitness ? {registrationWitness} : {}) }) as SignedRecord<T>;
      insist(canonical(verifyRecord(signed, cfg.trust)) === canonical(body), "web2_dynamic_record_signer_changed_body", 503);
      return signed;
    };
    const managedRecord = async () => readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(cfg.managedInputsFile, 16 * 1024 ** 2);
    const now = () => Math.floor(Date.now() / 1000);
    const openManaged = (record: SignedRecord<InstalledWeb2ManagedServiceInputs>) =>
      createWeb2ManagedServiceInputs({ record, trust: cfg.managedInputsTrust, key: channel, lease,
        now, currentInstalled: managedRecord,
        ...(proofSeam.managedTransport ? { transport: proofSeam.managedTransport } : {}) });
    // A publisher key can be selected before the community exists. The managed
    // service record is issued later, against the consumed registration.
    const policyCustody = bindingPolicy.publisherCustody;
    if (Object.hasOwn(bindingPolicy, "publisherCustody")) {
      assert(policyCustody && typeof policyCustody.keyReference === "string" &&
        policyCustody.keyReference.length > 0 && policyCustody.keyReference.length <= 256 &&
        Number.isSafeInteger(policyCustody.generation) && policyCustody.generation > 0 &&
        typeof policyCustody.publisher === "string", "web2_publisher_custody_selection_required");
    }
    // Older policies still open and validate the same installed adapter at boot.
    // Neither its publisher nor its grant port accepts a replacement record.
    const initialManagedRecord = policyCustody ? null : await managedRecord();
    const legacyInputs = initialManagedRecord ? verifyRecord(initialManagedRecord, cfg.managedInputsTrust) : null;
    if (legacyInputs) {
      insist(!collectorForPolicy(bindingPolicy), "web2_publisher_custody_selection_required", 409);
      insist(!Object.hasOwn(legacyInputs, "collector"), "collector_selection_unexpected", 409);
    }
    const legacy = initialManagedRecord ? await openManaged(initialManagedRecord) : null;
    const selection = policyCustody ?? verifyRecord(legacyInputs!.registration, legacyInputs!.serviceTrust).custody;
    const custodyBinding = Object.freeze({
      keyReference: selection.keyReference, generation: selection.generation,
      installationId: cfg.installationId, publisher: selection.publisher.toLowerCase() as `0x${string}`,
    });
    const publisherProof = legacy?.publisher ?? createWeb2PublisherProofSigner({
      key: channel, ...custodyBinding, lease, policy, now,
      currentBinding: async () => structuredClone(custodyBinding),
    });
    const managedHost = { bindingPolicy, managedInputsTrust: cfg.managedInputsTrust, policy };
    let managedLate: { bytes: string; grant: ManagedOwnerGrantPort } | undefined;
    const fixtureTransport = bindingPolicy.graph.fixtureTransport;
    const rawFetch: typeof fetch = (input, init) => {
      const request = new Request(input, init);
      if (!fixtureTransport) return fetch(request, { redirect: "manual" });
      const url = new URL(request.url);
      const route = fixtureTransport.routes.find((row) => row.origin === url.origin);
      if (!route) return fetch(request, { redirect: "manual" });
      assert(bindingPolicy.graph.allowedOrigins.includes(url.origin), "unconfigured_native_fixture_origin");
      return fetch(new Request(route.upstream + url.pathname + url.search, request), { redirect: "manual" });
    };
    const client = createPublicClient({
      transport: http(cfg.rpcTransportUrl, {
        retryCount: 0,
        fetchFn: readBatchingFetch(readRetryingFetch(batchLimitsAsStatus(rawFetch))),
      }),
      cacheTime: 0,
    });
    const baseContentTransport = pinataFallbackTransport(
      (request: Request) => rawFetch(request),
    );
    const defaultContentTransport =
      fixtureTransport &&
      Array.isArray(cfg.wizard?.deployment?.ipfsGateways) &&
      cfg.wizard.deployment.ipfsGateways.length > 0
        ? communityIpfsTransport(
            cfg.wizard.deployment as unknown as Parameters<
              typeof communityIpfsTransport
            >[0],
            baseContentTransport,
          )
        : baseContentTransport;
    const activationFile = join(dirname(cfg.bindingPolicy.body.currentAdmissionFile), "web2-publishing-activation.json");
    const privatePracticeActivationFile = join(dirname(cfg.bindingPolicy.body.currentAdmissionFile), "web2-private-practice-activation.json");
    const originalPath = join(bindingPolicy.bindingDirectory, "web2-original.json");
    const readOriginalPlan = async () => {
      try {
        return verifyRecord(await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath), cfg.trust);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    };
    // The signed records are read again every time. The release's own files are
    // read once, by the start that hands over its scope, as on a site that was
    // never upgraded. Without a start, every call reads them.
    const completedUpgrade = () => readVerifiedCompletedWeb2Upgrade({
      policy: cfg.bindingPolicy, bootstrap: cfg.bootstrap, trust: cfg.trust,
      verificationScope: start?.verificationScope,
    });
    let settled = bindingPolicy.generation !== 1;
    const initialSetupPending = async () => {
      if (settled) return false;
      const plan = await readOriginalPlan();
      const pending = await pendingWeb2Setup(client, plan);
      if (!pending || (plan && await completedUpgrade())) settled = true;
      return !settled;
    };
    const chain = { client, send: proofSeam.contentTransport ?? defaultContentTransport,
      initialSetup: await initialSetupPending(),
      cache: configurationBytes,
      now: () => BigInt(Math.floor(Date.now() / 1000)), maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
      deployment: policyDocument(policy).deployment, registrar: policy.registrar, registrarRevision: BigInt(policy.registrarRevision) };
    // The signed generation-one plan keeps its inclusion record after setup.
    // Live publishing and every nested grant read must use safe authority even
    // while the Wizard is open and using the same bootstrap inputs.
    const liveChain = { ...chain, initialSetup: false };
    const attachmentCallScope = new AsyncLocalStorage<AttachmentCallScope>();
    const authorityForRead = async () => attachmentCallScope.getStore() || !(await initialSetupPending())
      ? liveChain : chain;
    function verifiedPracticeActivation(raw: string, plan: Web2InstallPlan) {
      insist(bindingPolicy.privatePracticeTemplate, "web2_private_practice_template_unavailable", 409);
      try {
        return web2PrivatePracticeActivationBody(
          verifyRecord(JSON.parse(raw) as SignedRecord<unknown>, cfg.trust),
          plan, bindingPolicy.privatePracticeTemplate,
        );
      } catch (error) {
        if (error instanceof CommunityError) throw error;
        throw new CommunityError("web2_private_practice_activation_changed", 409);
      }
    }
    async function activationRecorded() {
      try {
        // A dormant template can keep a private, zero-byte slot.
        return (await readPrivateText(privatePracticeActivationFile)).length > 0;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
    // The first activation reads the current block only while the registration
    // is still confirming, or while this exact transaction is ahead of safe.
    // A dormant template on a settled host uses safe like every later read.
    async function firstActivation(hash?: Hex) {
      if (bindingPolicy.generation !== 1 || bindingPolicy.privatePractice ||
          !bindingPolicy.privatePracticeTemplate) return false;
      const plan = await readOriginalPlan();
      if ((plan && plan.generation !== 1) || await completedUpgrade()) return false;
      let raw = "";
      try {
        raw = await readPrivateText(privatePracticeActivationFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // Plan signing permits a private, zero-byte slot for a dormant template.
      if (raw.length === 0)
        return await initialSetupPending() || Boolean(hash && await pendingWeb2Activation(client, hash));
      if (!plan || !hash) return false;
      const retained = verifiedPracticeActivation(raw, plan);
      return retained.configurationRevision === 2 && retained.activationTransactionHash === hash &&
        await pendingWeb2Activation(client, hash);
    }
    const resolvePrivatePracticeRevision = async (draftForPending?: LinuxWeb2Draft) => {
      if (bindingPolicy.privatePractice) {
        return web2PrivatePracticeRevisionBinding(bindingPolicy.privatePractice);
      }
      if (!bindingPolicy.privatePracticeTemplate) return undefined;
      let raw: string;
      try {
        raw = await readPrivateText(privatePracticeActivationFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") raw = "";
        else throw error;
      }
      if (!raw.length) {
        const candidateDraft = draftForPending ?? (await readOriginalPlan())?.draft;
        if (!candidateDraft) return undefined;
        const pending = await readConfirmedPendingPrivatePracticeActivation({
          wizardDirectory: cfg.wizardDirectory,
          privatePracticeActivationFile,
          privatePracticeTemplate: bindingPolicy.privatePracticeTemplate,
          draft: linuxWeb2DraftFrom(candidateDraft),
          chain: await authorityForRead(),
        });
        return pending?.revisionBinding;
      }
      const plan = await readOriginalPlan();
      insist(plan, "web2_private_practice_activation_plan_missing", 409);
      const verified = verifiedPracticeActivation(raw, plan);
      return {
        ...web2PrivatePracticeRevisionBinding(verified.privatePractice),
        activation: {
          digest: canonicalDigest(verified),
          configurationSha256: verified.configurationSha256,
        },
      };
    };
    const draftIdentity = (draft: LinuxWeb2Draft) => ({
      ...draft, enrollment: { ...draft.enrollment, operations: [] },
    });
    const consumedRegistrationHash = (draft: LinuxWeb2Draft) => draft.enrollment.operations.find(op =>
      op.kind === "registration" && op.state === "consumed" && op.receipt !== null)?.transactionHash;
    function assertSameRegistration(retained: LinuxWeb2Draft, current: LinuxWeb2Draft) {
      insist(canonical(draftIdentity(retained)) === canonical(draftIdentity(current)), "web2_post_receipt_draft_changed", 409);
      const transactionHash = consumedRegistrationHash(retained);
      insist(transactionHash && transactionHash === consumedRegistrationHash(current), "web2_post_receipt_draft_changed", 409);
    }
    interface AttachmentCallScope {
      draftCanonical?: string;
      consumed?: Promise<{
        plan: Web2InstallPlan | null;
        draft: LinuxWeb2Draft;
        transactionHash: Hex;
      }>;
    }
    async function consumedOriginalUncached(value?: LinuxWeb2Draft, options?: { activationTransaction: Hex }) {
      const plan = await readOriginalPlan();
      let wizard: Pick<Journal, "schema" | "pending" | "installDraft" | "installPlan" | "enrollment">;
      try {
        wizard = await readPrivateJSON(join(cfg.wizardDirectory, "web2-wizard-original.json"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new CommunityError("web2_publishing_registration_required", 409);
        }
        throw error;
      }
      insist(wizard.schema === "pirate.web2-wizard-original/1" && wizard.enrollment,
        "web2_publishing_registration_required", 409);

      let firstGeneration = bindingPolicy.generation === 1 && (!plan || plan.generation === 1);
      if (plan && policyCustody) {
        const targetDigest = web2TargetDigest(
          bindingPolicy.target, publicIngressFrom(bindingPolicy.ingress), bindingPolicy.nativeRuntimeDirectory);
        const upgraded = await completedUpgrade();
        const activePlan = upgraded ? upgraded.upgradePlan : plan;
        if (upgraded) firstGeneration = false;
        const summary = wizard.installPlan;
        // Prepare retains the signed plan before its summary returns to the
        // Wizard. A restart at that cut may revalidate the same original draft.
        const matchesSelection = summary === null
          ? wizard.pending === "installation-prepare"
          : summary && plan.planId === summary.planId &&
            (canonicalDigest(plan) === summary.planDigest ||
              canonicalDigest(activePlan) === summary.planDigest) &&
            summary.installationId === cfg.installationId &&
            (plan.generation === summary.binding.generation ||
              activePlan.generation === summary.binding.generation);
        insist(activePlan.schema === "pirate.linux-web2-install-plan/1" && matchesSelection &&
          activePlan.planId === "web2-" + wizard.enrollment.enrollmentId.slice(2) &&
          activePlan.installationId === cfg.installationId &&
          activePlan.durableScope === bindingPolicy.graph.durableScope &&
          Number.isSafeInteger(activePlan.generation) && activePlan.generation >= bindingPolicy.generation &&
          activePlan.releaseArtifactDigest === bootstrapBody.artifactDigest &&
          activePlan.releaseSourceDigest === bootstrapBody.sourceDigest &&
          activePlan.targetDigest === targetDigest && activePlan.hostFingerprint === bindingPolicy.hostFingerprint &&
          activePlan.registrationAuthority.registrar === chain.registrar &&
          activePlan.registrationAuthority.registrarRevision === String(chain.registrarRevision) &&
          activePlan.registrationAuthority.maxSafeBlockAgeSeconds === String(chain.maxSafeBlockAgeSeconds),
          "web2_original_installation_changed", 409);
      }
      let draft: LinuxWeb2Draft;
      if (plan) {
        insist(wizard.installDraft, "web2_publishing_registration_required", 409);
        const planDraft = linuxWeb2DraftFrom(plan.draft);
        const installDraft = linuxWeb2DraftFrom(wizard.installDraft);
        insist(canonical(installDraft) === canonical(planDraft), "web2_post_receipt_draft_changed", 409);
        draft = linuxWeb2DraftFrom({ ...installDraft, enrollment: wizard.enrollment });
        if (consumedRegistrationHash(planDraft)) assertSameRegistration(planDraft, draft);
        else insist(canonical(draftIdentity(planDraft)) === canonical(draftIdentity(draft)), "web2_post_receipt_draft_changed", 409);
        if (value) assertSameRegistration(linuxWeb2DraftFrom(value), draft);
      } else {
        // An already-registered Wizard can attach before installation creates
        // a signed plan. A retained selection forbids using this earlier path.
        insist(value && wizard.installPlan === null, "web2_publishing_registration_required", 409);
        const selected = linuxWeb2DraftFrom(value);
        draft = linuxWeb2DraftFrom({ ...selected, enrollment: wizard.enrollment });
        assertSameRegistration(selected, draft);
        if (wizard.installDraft) assertSameRegistration(linuxWeb2DraftFrom(wizard.installDraft), draft);
      }
      if (policyCustody) {
        insist(draft.origin === bindingPolicy.origin && draft.configuration.publisher === custodyBinding.publisher,
          "web2_original_installation_changed", 409);
      }
      insist(draft.enrollment.operations.some(op => op.kind === "registration" && op.state === "consumed"),
        "web2_publishing_registration_required", 409);
      const activePpRev = (await resolvePrivatePracticeRevision(draft)) ??
        (options?.activationTransaction && bindingPolicy.privatePracticeTemplate
          ? web2PrivatePracticeRevisionBinding(bindingPolicy.privatePracticeTemplate)
          : undefined);
      const selectedChain = await authorityForRead();
      const authority = await authenticateWeb2InstallEnrollment(
        { ...selectedChain, ...(activePpRev ? { privatePracticeRevision: activePpRev } : {}),
          ...(options && plan && firstGeneration && !attachmentCallScope.getStore() &&
              await firstActivation(options.activationTransaction)
            ? { activationTransaction: options.activationTransaction } : {}),
          registrationMayMove: registrationRecordedOnInclusion(plan),
          initialSetup: firstGeneration && selectedChain.initialSetup && (!plan || "includedBlock" in plan.enrollment) },
        draft,
      );
      insist(authority.schema === "pirate.linux-web2-enrollment-evidence/1", "web2_publishing_registration_required", 409);
      return { plan, draft, transactionHash: authority.transactionHash };
    }
    async function consumedOriginal(value?: LinuxWeb2Draft, options?: { activationTransaction: Hex }) {
      const scope = attachmentCallScope.getStore();
      if (!scope || options?.activationTransaction) return consumedOriginalUncached(value, options);
      if (scope.consumed) {
        const result = await scope.consumed;
        if (value) assertSameRegistration(linuxWeb2DraftFrom(value), result.draft);
        return result;
      }
      const pending = consumedOriginalUncached(value, options);
      scope.consumed = pending;
      try {
        const result = await pending;
        scope.draftCanonical = canonical(result.draft);
        return result;
      } catch (error) {
        if (scope.consumed === pending) scope.consumed = undefined;
        throw error;
      }
    }
    const requireExactOriginal = async (draft?: LinuxWeb2Draft, attachment?: Web2PublishingAttachment) => {
      let record: SignedRecord<InstalledWeb2ManagedServiceInputs>;
      try { record = await managedRecord(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CommunityError("managed_inputs_unavailable", 503);
        throw error;
      }
      const { body, requireOriginal } = authenticateHostManagedInputs(record, managedHost);
      const original = await consumedOriginal(draft);
      requireOriginal(original, attachment);
      // Only reuse the grant port. Every read checks the signed slots and the consumed installation.
      const bytes = canonical(record);
      if (managedLate?.bytes !== bytes) managedLate = { bytes, grant: (await openManaged(record)).managedGrant };
      return { ...managedLate, plan: original.plan,
        managedProfileHash: body.managedProfileHash, managedProfileGeneration: body.managedProfileGeneration };
    };
    const firstGrantCfg = cfg.firstGrant;
    const openFirstGrantClient = async (draft?: LinuxWeb2Draft) => {
      insist(
        firstGrantCfg && policyCustody && bindingPolicy.generation === 1,
        "first_grant_transport_unavailable",
        503,
      );
      const original = await consumedOriginal(draft);
      insist(
        original.plan?.generation === 1,
        "web2_original_installation_changed",
        409,
      );
      const planDigest = canonicalDigest(original.plan);
      const transport = createFirstGrantTransport(channel);
      return createWeb2GrantClient({
        stateDirectory: firstGrantCfg.stateDirectory,
        managedInputsFile: cfg.managedInputsFile,
        pinnedOrigin: firstGrantCfg.managedOrigin,
        credentialSha256: firstGrantCfg.credentialSha256,
        reviewedWindow: firstGrantCfg.publishingWindow,
        host: managedHost,
        installation: {
          draft: original.draft,
          transactionHash: original.transactionHash,
          planDigest,
        },
        lease,
        publisherProof,
        ownerVerification: {
          client,
          now,
          maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
          async currentConfiguration() {
            const read = await readWeb2Community(
              client,
              parseWeb2ProfileDocument(original.draft.deployment.directoryProfile),
              {
                now: chain.now,
                maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
              },
              chain.send,
              chain.cache,
              undefined,
              "safe",
            );
            insist(
              read.eligibility.status === "available",
              "web2_publishing_authority_unavailable",
              503,
            );
            return read.config;
          },
        },
        transport,
        now,
      });
    };
    const grants: ManagedOwnerGrantPort = legacy?.managedGrant ?? {
      async prepare(scope, draft) {
        // Only first-generation installation may import. Existing managed
        // inputs, renewals and reconciliation keep the original read path.
        if (policyCustody && bindingPolicy.generation === 1) {
          const staged = await firstImport({
            managedInputsFile: cfg.managedInputsFile, inputsTrust: cfg.managedInputsTrust,
          }, cfg.installationId);
          if (staged) {
            const { request: { receiver, packet }, r } = staged;
            const { requireOriginal } = authenticateHostManagedInputs(packet.record, managedHost);
            insist(canonical(scope) === canonical(r.scope), "managed_scope_changed", 409);
            const original = await consumedOriginal(draft);
            requireOriginal(original);
            insist(original.plan?.generation === 1 && canonicalDigest(original.plan) === receiver.planDigest &&
              original.transactionHash.toLowerCase() === receiver.registrationHash,
              "web2_original_installation_changed", 409);
            const actual = await publisherProof.selected();
            insist(actual.custodyBindingDigest === r.custody.custodyBindingDigest, "managed_custody_changed", 409);
            await acceptImport(staged, lease, channel.attestImport);
          } else if (firstGrantCfg && !existsSync(cfg.managedInputsFile)) {
            const grantClient = await openFirstGrantClient(draft);
            await grantClient.fetchOffer();
            const selection = await grantClient.preparedSelection();
            insist(canonical(selection.scope) === canonical(scope), "managed_scope_changed", 409);
            return selection;
          }
        }
        const { grant } = await requireExactOriginal(draft);
        return grant.prepare(scope);
      },
      ...(firstGrantCfg && policyCustody && bindingPolicy.generation === 1
        ? {
            async deliver(signed, draft) {
              if (existsSync(cfg.managedInputsFile)) return;
              const grantClient = await openFirstGrantClient(draft);
              await grantClient.recordConsent(signed);
              await grantClient.deliverAndStage();
              await grantClient.completeAttendedImport(channel.attestImport);
            },
          }
        : {}),
      attach: (digest, draft) => requireExactOriginal(draft).then(({ grant }) => grant.attach(digest)),
      reconcile: (digest, draft) => requireExactOriginal(draft).then(({ grant }) => grant.reconcile(digest)),
    };
    // Known once the service opens the Wizard, the only caller of what uses it.
    let collectorChange: CollectorChange = (_reason, action) => action();
    let confirmedPins: ((expected: CollectorConfigurationPin[]) => string[] | Promise<string[]>) | undefined;
    async function activate(attachment: Web2PublishingAttachment, draft: LinuxWeb2Draft) {
      const exactOriginal = policyCustody ? await requireExactOriginal(draft, attachment) : null;
      const plan = exactOriginal ? exactOriginal.plan : await readOriginalPlan();
      const managedProfileHash = exactOriginal?.managedProfileHash ?? legacyInputs?.managedProfileHash;
      const managedProfileGeneration = exactOriginal?.managedProfileGeneration ?? legacyInputs?.managedProfileGeneration;
      // The chain-first path embeds its attachment in the signed release when
      // the install plan is created. Only a previously installed plan is activated.
      if (!plan && policyCustody) return;
      insist(plan, "web2_publishing_registration_required", 409);
      const body = web2PublishingActivationBodyFor({ plan, attachment,
        managedProfileHash: managedProfileHash as `0x${string}` | undefined, managedProfileGeneration });
      async function readActivation() {
        try { return await readPrivateText(activationFile); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
      }
      // Wizard actions and the foreground service lease serialize writes to this file.
      const current = await readActivation();
      if (current.length > 0) {
        const retained = web2PublishingActivationBody(
          verifyRecord(JSON.parse(current) as SignedRecord<unknown>, cfg.trust), plan);
        if (canonical(retained) === canonical(body)) return canonicalDigest(retained);
        const { managedProfileHash: previousHash, managedProfileGeneration: previousGeneration, ...retainedScope } = retained;
        const { managedProfileHash: nextHash, managedProfileGeneration: nextGeneration, ...nextScope } = body;
        const previous = previousGeneration ?? (previousHash ? 1 : 0);
        insist(exactOriginal && nextHash && nextGeneration !== undefined && nextGeneration > previous &&
          canonical(retainedScope) === canonical(nextScope), "web2_publishing_activation_changed", 409);
      }
      await lease.assertHeld();
      const signed = await signDynamic("publishing-activation", body, body.generation), bytes = canonical(signed) + "\n";
      const temporary = activationFile + ".tmp-" + randomBytes(12).toString("hex");
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally { await file.close(); }
        await collectorChange("publishing_activation_changed", async () => {
          if (exactOriginal)
            insist(canonical(await managedRecord()) === exactOriginal.bytes, "managed_installed_binding_changed", 409);
          await lease.assertHeld();
          insist(await readActivation() === current, "web2_publishing_activation_changed", 409);
          await rename(temporary, activationFile);
          await syncDirectory(dirname(activationFile));
        });
      } finally { await rm(temporary, { force: true }); }
      return canonicalDigest(body);
    }
    const registrationMayMove = async () => registrationRecordedOnInclusion(await readOriginalPlan());
    const publishing = { chain, grants, activate, initialSetupPending, registrationMayMove, resolvePrivatePracticeRevision };
    const settledGrants: ManagedOwnerGrantPort = {
      prepare: (target, draft) => attachmentCallScope.run({}, () => grants.prepare(target, draft)),
      attach: (digest, draft) => attachmentCallScope.run({}, () => grants.attach(digest, draft)),
      reconcile: (digest, draft) => attachmentCallScope.run({}, () => grants.reconcile(digest, draft)),
    };
    const activatePrivatePractice = async (
      activationInput: {
        configurationRevision: number;
        configurationUri: string;
        configurationSha256: Hex;
        activationTransactionHash: Hex;
        danceOwnerContextExpiresAtSeconds: number;
      },
      draft: LinuxWeb2Draft,
    ) => {
      insist(
        bindingPolicy.privatePracticeTemplate,
        "web2_private_practice_template_unavailable",
        409,
      );
      const { plan } = await consumedOriginal(draft, { activationTransaction: activationInput.activationTransactionHash });
      insist(plan, "web2_publishing_registration_required", 409);
      const body = web2PrivatePracticeActivationBodyFor({
        plan,
        configurationRevision: activationInput.configurationRevision,
        configurationUri: activationInput.configurationUri,
        configurationSha256: activationInput.configurationSha256,
        activationTransactionHash: activationInput.activationTransactionHash,
        danceOwnerContextExpiresAtSeconds:
          activationInput.danceOwnerContextExpiresAtSeconds,
        privatePractice: bindingPolicy.privatePracticeTemplate,
      });
      async function readCurrent() {
        try {
          return await readPrivateText(privatePracticeActivationFile);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
          throw error;
        }
      }
      const current = await readCurrent();
      if (current.length > 0) {
        const retained = verifiedPracticeActivation(current, plan);
        insist(
          canonical(retained) === canonical(body),
          "web2_private_practice_activation_changed",
          409,
        );
        return canonicalDigest(retained);
      }
      await lease.assertHeld();
      const signed = await signDynamic(
        "private-practice-activation",
        body,
        body.generation,
      );
      const bytes = canonical(signed) + "\n";
      const temporary =
        privatePracticeActivationFile +
        ".tmp-" +
        randomBytes(12).toString("hex");
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await collectorChange("practice_activation_changed", async () => {
          await lease.assertHeld();
          insist(
            (await readCurrent()) === current,
            "web2_private_practice_activation_changed",
            409,
          );
          await rename(temporary, privatePracticeActivationFile);
          await syncDirectory(dirname(privatePracticeActivationFile));
        });
      } finally {
        await rm(temporary, { force: true });
      }
      return canonicalDigest(body);
    };
    const authenticateScopedEnrollment = async (draft: LinuxWeb2Draft) => {
      const scope = attachmentCallScope.getStore();
      if (scope?.consumed && scope.draftCanonical === canonical(draft))
        return scope.consumed;
      const activePpRev = await resolvePrivatePracticeRevision();
      return authenticateWeb2InstallEnrollment(
        { ...liveChain, ...(activePpRev ? { privatePracticeRevision: activePpRev } : {}),
          registrationMayMove: await registrationMayMove() },
        draft,
      );
    };
    const openReader = () => createWeb2PublishingSetup(cfg.wizardDirectory, {
      hostInstallationId: cfg.installationId, publisher: publisherProof,
      publishing: { chain: liveChain, grants, authenticateEnrollment: authenticateScopedEnrollment, resolvePrivatePracticeRevision },
      now: () => Math.floor(Date.now() / 1000),
    });
    const pendingCutover = await renewalCutoverPin(bindingPolicy.bindingDirectory);
    let publishingReader = pendingCutover ? null : await openReader();
    let recoveryStarted = false;
    const currentAttachment = async () =>
      attachmentCallScope.run({}, async () => {
        insist(publishingReader, "web2_renewal_recovery_required", 409);
        const { plan, draft } = await consumedOriginal();
        insist(plan, "web2_publishing_registration_required", 409);
        const activationRecord = await readPrivateJSON<SignedRecord<unknown>>(activationFile),
          activation = web2PublishingActivationBody(verifyRecord(activationRecord, cfg.trust), plan),
          attachment = await publishingReader.attachment(draft);
        insist(activation.attachmentDigest === attachment.digest && canonical(activation.attachment) === canonical(attachment), "web2_publishing_activation_attachment_changed", 409);
        insist(activation.installationId === cfg.installationId && activation.generation === plan.generation,
          "web2_publishing_activation_generation_changed", 409);
        if (policyPrimary(bindingPolicy)) {
          const installed = await requireExactOriginal(draft, attachment);
          insist(activation.managedProfileHash === installed.managedProfileHash &&
            activation.managedProfileGeneration === installed.managedProfileGeneration, "collector_attachment_changed", 409);
        }
        return attachment;
      });
    return {
      ...(pendingCutover ? {
        async resumeRenewalCutover(wizardDirectory: string) {
          insist(!recoveryStarted && wizardDirectory === cfg.wizardDirectory, "web2_renewal_cutover_changed", 409);
          recoveryStarted = true;
          await resumePublishingBeforeBinding({
            wizardDirectory, lease, trust: cfg.trust, bootstrap: cfg.bootstrap, policy: cfg.bindingPolicy,
            managedInputsTrust: cfg.managedInputsTrust, publisherPolicy: policy, now: Date.now,
          }, cfg.managedInputsFile, pendingCutover);
          publishingReader = await openReader();
        },
      } : {}),
      communityStorage: { channel, keyRef: cfg.media.keyRef, keyGeneration: cfg.media.keyGeneration,
        send: proofSeam.pinTransport ?? pinataFallbackTransport((request: Request) => fetch(request)),
        registeredAttachment: currentAttachment,
        canonicalTransport: async (request: Request) => {
          const url = new URL(request.url), ingress = cfg.canonicalIngress;
          assert.equal(url.origin, cfg.bindingPolicy.body.origin);
          assert.equal(url.pathname, "/api/internal/community-pin-source");
          assert.equal(request.method, "POST");
          const ca = bindingPolicy.ingress.tls.kind === "hns-primary"
            ? await primaryCa(bindingPolicy.ingress) : await readFile(ingress.caFile);
          const payload = Buffer.from(await request.arrayBuffer());
          return new Promise<Response>((resolve, reject) => {
            const call = httpsRequest({ hostname: "127.0.0.1", port: ingress.port, servername: url.hostname, ca, agent: false,
              method: request.method, path: url.pathname, headers: { ...Object.fromEntries(request.headers), host: url.host } }, (reply) => {
              const parts: Buffer[] = []; reply.on("error", reject); reply.on("data", (chunk) => parts.push(chunk));
              reply.on("end", () => { const headers = new Headers(); for (const [name, value] of Object.entries(reply.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(",") : value);
                resolve(new Response(new Uint8Array(Buffer.concat(parts)), { status: reply.statusCode!, headers })); });
            });
            call.setTimeout(30000, () => call.destroy(Error("canonical_readback_timeout"))); call.on("error", reject); call.end(payload);
          });
        },
        publisherKey: { reference: custodyBinding.keyReference, generation: custodyBinding.generation } },
      ...(speechRequired
        ? {
            communitySpeech: {
              channel,
              keyRef: cfg.speech.keyRef,
              keyGeneration: cfg.speech.keyGeneration,
              ...(proofSeam.speechTransport ? { send: proofSeam.speechTransport } : {}),
            },
          }
        : {}),
      ...(wizardManagedTelegram
        ? {
            communityTelegram: {
              ...(wizardManagedTelegram.apiOrigin
                ? { apiOrigin: wizardManagedTelegram.apiOrigin }
                : {}),
              ...(proofSeam.telegramTransport
                ? { transport: proofSeam.telegramTransport }
                : {}),
            },
          }
        : {}),
      ...(danceRendererEnabled
        ? {
            communityDanceRenderer: {
              ipfsGateways: cfg.wizard.deployment.ipfsGateways,
            },
          }
        : {}),
      ...(!named
        ? {
            communityEnsMirror: {
              ...(cfg.ensMirrorAdmissionFile
                ? { admissionFile: cfg.ensMirrorAdmissionFile }
                : {}),
              canonicalIngress: cfg.canonicalIngress,
              ...(proofSeam.ensMirrorProvider
                ? { provider: proofSeam.ensMirrorProvider }
                : {}),
              ...(proofSeam.ensTransport
                ? { fetcher: proofSeam.ensTransport }
                : {}),
              ...(proofSeam.ensClientBootstrapTransport
                ? {
                    clientBootstrapTransport:
                      proofSeam.ensClientBootstrapTransport,
                  }
                : {}),
            },
          }
        : {}),
      collector: {
        managed: { bytes: () => readFileNow(cfg.managedInputsFile, 16 * 1024 ** 2), read: () => readCollectorManaged(managedRecord, managedHost) },
        confirmedPins(expected) {
          if (!confirmedPins) throw new CollectorClosed("storage_not_opened");
          return confirmedPins(expected);
        },
      },
      binding: { bootstrap: cfg.bootstrap, trust: cfg.trust, policy: cfg.bindingPolicy, lease, now: Date.now, chain,
        publishing: { directory: cfg.wizardDirectory, grants, settledGrants, publisher: publisherProof },
        signRelease: (body) => signDynamic("full-release", body, cfg.bindingPolicy.body.generation),
        signApplicationRelease: (body) => signDynamic("application-release", body, cfg.bindingPolicy.body.generation),
        signAdmission: (body) => signDynamic("host-admission", body, body.generation),
        signProfile: (body, generation, witness) => signDynamic("install-plan", body, generation, witness) },
      async createWizard(input) {
        insist(publishingReader, "web2_renewal_recovery_required", 409);
        if (input.collectorChange) collectorChange = input.collectorChange;
        await privateDirectory(input.directory);
        let dns: Web2SetupInputs["dns"];
        if (!named && !policyPrimary(bindingPolicy)) {
          const dnsDirectory = join(input.directory, "dns-journal");
          await mkdir(dnsDirectory, { recursive: true, mode: 0o700 });
          await privateDirectory(dnsDirectory);
          dns = await createWeb2DnsSetup({ directory: dnsDirectory, serverIpv4: cfg.dns.serverIpv4,
            hostname: new URL(cfg.bindingPolicy.body.origin).hostname,
            ...(proofSeam.dnsResolver ? { resolver: proofSeam.dnsResolver } : {}) });
        }
        const mediaStorage = input.mediaStorage ?? await openCommunityMediaVault({ stateRoot: input.directory, lease, channel,
          keyRef: cfg.media.keyRef, keyGeneration: cfg.media.keyGeneration, installationId: cfg.installationId,
          ...(proofSeam.pinTransport ? { send: proofSeam.pinTransport } : {}) });
        const openSpeechVault = () =>
          openCommunitySpeechVault({
            stateRoot: input.directory,
            lease,
            channel,
            keyRef: cfg.speech.keyRef,
            keyGeneration: cfg.speech.keyGeneration,
            installationId: cfg.installationId,
            ...(proofSeam.speechTransport ? { send: proofSeam.speechTransport } : {}),
          });
        const speechCredential =
          input.speechCredential ??
          (speechRequired || existsSync(join(input.directory, "community-speech-vault"))
            ? await openSpeechVault()
            : undefined);
        assert(
          wizardManagedTelegram || !input.telegram,
          "web2_telegram_wizard_managed_policy_required",
        );
        const telegram = wizardManagedTelegram
          ? (input.telegram ??
            await openCommunityTelegramSetup({
              stateRoot: input.directory,
              ...(wizardManagedTelegram.apiOrigin
                ? { apiOrigin: wizardManagedTelegram.apiOrigin }
                : {}),
              ...(proofSeam.telegramTransport
                ? { transport: proofSeam.telegramTransport }
                : {}),
            }))
          : undefined;
        const ensMirror = !named
          ? (input.ensMirror !== undefined ? input.ensMirror :
            await openWeb2EnsMirrorOrDisable({
              wizardDirectory: input.directory,
              ...(cfg.ensMirrorAdmissionFile
                ? { admissionFile: cfg.ensMirrorAdmissionFile }
                : {}),
              trust: cfg.trust,
              installationId: cfg.installationId,
              signedPolicy: cfg.bindingPolicy,
              canonicalIngress: cfg.canonicalIngress,
              lease,
              mediaStorage,
              ...(proofSeam.ensMirrorProvider
                ? { provider: proofSeam.ensMirrorProvider }
                : {}),
              ...(proofSeam.ensTransport
                ? { fetcher: proofSeam.ensTransport }
                : {}),
              ...(proofSeam.ensClientBootstrapTransport
                ? {
                    clientBootstrapTransport:
                      proofSeam.ensClientBootstrapTransport,
                  }
                : {}),
            }))
          : undefined;
        const ensMirrorDown = !named && !ensMirror && bindingPolicy.ensMirrorAdmissionSha256 !== undefined;
        const redirect = bindingPolicy.ingress?.hnsRedirect;
        let pins: Web2ConfigurationPins | undefined, openingPins: Promise<Web2ConfigurationPins> | undefined;
        // The Wizard and the collector may both ask first.
        const getPins = async () => pins ?? (openingPins ??= (async () => {
          const owned = await openWeb2ConfigurationPins({ stateRoot: input.directory, vault: mediaStorage, lease,
            installationId: cfg.installationId, ...(proofSeam.pinTransport ? { send: proofSeam.pinTransport } : {}) });
          closeCallbacks.push(() => owned.close());
          return pins = owned;
        })().finally(() => { openingPins = undefined; }));
        confirmedPins = collectorPins(input.directory, () => pins, getPins, mediaStorage);
        const speechService =
          input.speechService ??
          (speechRequired
            ? (request: Request) =>
                fetchCommunitySpeechSocket(
                  communitySpeechSocket(bindingPolicy.graph.readbackKeyFile),
                  request,
                )
            : undefined);
        const requiredPublisherWei =
          cfg.publisherMinimumWei !== undefined
            ? BigInt(cfg.publisherMinimumWei)
            : undefined;
        const checkPaidStepBalance =
          requiredPublisherWei !== undefined
            ? async (req: {
                role: "publisher";
                payer: `0x${string}`;
                communityId: `0x${string}`;
                installationId: `0x${string}`;
                controller: `0x${string}`;
                publisher: `0x${string}`;
              }) => {
                insist(
                  req.publisher.toLowerCase() === custodyBinding.publisher.toLowerCase() &&
                    req.payer.toLowerCase() === custodyBinding.publisher.toLowerCase() &&
                    (!cfg.wizard.controller ||
                      req.controller.toLowerCase() === cfg.wizard.controller.toLowerCase()),
                  "web2_balance_payer_mismatch",
                  409,
                );
                const verified = await verifyDirectPaidStepBalance({
                  client,
                  expectedChainId: policy.deployment.chainId,
                  directory: policy.deployment.directory,
                  communityId: req.communityId,
                  controller: req.controller,
                  publisher: custodyBinding.publisher,
                  payer: custodyBinding.publisher,
                  role: "publisher",
                  minimumWei: requiredPublisherWei,
                  maxSafeBlockAgeSeconds: policy.maxSafeBlockAgeSeconds,
                });
                return {
                  payer: verified.payer,
                  chainId: verified.chainId,
                  minimumWei: String(verified.minimumWei),
                  balanceWei: String(verified.effectiveWei),
                };
              }
            : undefined;
        const runtime = await createWeb2WizardRuntime({ ...cfg.wizard, policy, ...input, mediaStorage, speechRequired, speechCredential, speechService, ...(checkPaidStepBalance ? { checkPaidStepBalance } : {}), telegram, dns, hostedOrigin: named, hostInstallationId: cfg.installationId,
          primaryChoice: wizardPrimaryChoice(bindingPolicy, cfg.installationId),
          ...(policyPrimary(bindingPolicy) ? { primaryIngress: bindingPolicy.ingress } : {}),
          // Only this start's guard can supply the comparison. Missing evidence fails closed.
          serviceHomeMatched: input.serviceHomeMatched === true,
          ensMirror: ensMirror ?? undefined,
          waitingSongs: (communityId) => songsWaitingToPost(bindingPolicy.graph.stateRoots.database!, communityId),
          postRoom: () => readPostRoom(bindingPolicy),
          backupCopy: () => readBackupCopy(bindingPolicy.target.stateRoot),
          comments: discussionRequest(bindingPolicy.graph, { dormant: true }) !== undefined,
          ...(existsSync(join(bindingPolicy.bindingDirectory, "web2-return.json")) ? { returned: true } : {}),
          // The site runs without it, but Status must not hide that.
          ensMirrorDown,
          ...(ensMirrorDown && bindingPolicy.ingress?.phone ? {
            readMemberPageForRecovery: () => readMemberPageForRecovery({
              bindingPolicy, trust: cfg.trust, lease, wizardDirectory: input.directory, admissionFile: cfg.ensMirrorAdmissionFile,
            }),
          } : {}),
          ...(named ? {} : { handshake: redirect ? handshakeRecords(redirect, cfg.dns.serverIpv4) : null }),
          custody: { assertHeld: () => lease.assertHeld() }, publisherProof, signingOrigin: cfg.signingOrigin, publishing,
          publishingDelivery: async () => {
            const installed = await hostPublishingDelivery(cfg.managedInputsFile, managedHost)();
            if (installed !== "waiting" || !firstGrantCfg || !policyCustody || bindingPolicy.generation !== 1) {
              return installed;
            }
            let original: Awaited<ReturnType<typeof consumedOriginal>>;
            try {
              original = await consumedOriginal();
            } catch (error) {
              if (
                (error as NodeJS.ErrnoException)?.code === "ENOENT" ||
                (error instanceof CommunityError &&
                  (error.message === "web2_original_installation_required" ||
                    error.message === "web2_publishing_registration_required"))
              ) {
                return "waiting";
              }
              throw error;
            }
            if (original.plan?.generation !== 1) return "waiting";
            try {
              const grantClient = await openFirstGrantClient(original.draft);
              const offer = await grantClient.fetchOffer();
              return offer.terms ?? "waiting";
            } catch (error) {
              if (
                error instanceof GrantTransportUnknown ||
                (error instanceof CommunityError && error.status === 503)
              ) {
                return "waiting";
              }
              throw error;
            }
          },
          ...(bindingPolicy.preassignedCommunityKey
            ? { preassignedCommunityKey: bindingPolicy.preassignedCommunityKey }
            : {}),
          ...(bindingPolicy.privatePracticeTemplate
            ? {
                activation: {
                  template: bindingPolicy.privatePracticeTemplate,
                  chain,
                  firstActivation,
                  activationRecorded,
                  registrationMayMove,
                  activate: activatePrivatePractice,
                },
              }
            : {}),
          ...(proofSeam.hostedTransport ? { transport: proofSeam.hostedTransport } : {}),
          pinConfiguration: async (pin) => {
            await collectorChange("storage_pins_changed", async () => (await getPins()).pin(pin));
          },
          configurationPins: {
            stageWithToken: async (pin, token) => (await getPins()).stageWithToken(pin, token),
            commitGeneration: async (entries, generation) => (await getPins()).commitGeneration(entries, generation),
            isConfirmedAt: async (operationId, generation) => (await getPins()).isConfirmedAt(operationId, generation),
            journal: async (operationId) => (await getPins()).journal(operationId),
          } });
        const closeRuntime = runtime.close.bind(runtime);
        runtime.close = async () => {
          const failures: unknown[] = [];
          try { await closeRuntime(); } catch (error) { failures.push(error); }
          if (failures.length) throw new AggregateError(failures, "production_web2_wizard_cleanup_failed");
        };
        return runtime;
      },
      closeControl: closeOwned,
    };
  } catch (error) {
    try { await closeOwned(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "production_web2_backend_initialization_and_cleanup_failed", { cause: error }); }
    throw error;
  }
}

export async function createWeb2BootstrapInputs(backendFile: string, start?: Web2BootstrapStart): Promise<Web2BootstrapInputs> {
  assert(typeof backendFile === "string" && isAbsolute(backendFile), "installed_web2_service_configuration_required");
  return createProductionWeb2BootstrapInputs(backendFile, {}, undefined, start);
}

export async function createHostedWeb2BootstrapInputs(backendFile: string, select: SelectWeb2HostedOrigin, start?: Web2BootstrapStart): Promise<Web2BootstrapInputs> {
  assert(typeof backendFile === "string" && isAbsolute(backendFile), "installed_web2_service_configuration_required");
  assert(typeof select === "function", "web2_hosted_origin_required");
  return createProductionWeb2BootstrapInputs(backendFile, {}, select, start);
}
