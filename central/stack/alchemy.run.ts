import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { encryptedLocalState } from "../../apps/managed-moderation/encrypted-state.ts";
import type { SignedRecord, TrustAnchor } from "../record-signing.ts";
import { canonical, exact, hashText, insist, integer, object, text } from "../../packages/community/common.ts";
import { address, decimal, httpsOrigin } from "../../packages/community/manifest-core.ts";
import type { ManagedPublishingConfiguration } from "../../packages/release/managed-publishing-admission.ts";
import { hostedCommunityConfiguration } from "../../services/hosted-community-runtime.ts";
import {
  operatorSigningClosure,
  operatorSigningClosureSha256,
  type OperatorSigningClosure,
} from "../../services/managed-publishing-worker.ts";
import {
  trustedRecognitionServicePolicy,
  type SharedRecognitionServicePolicy,
} from "../../services/shared-recognition-configuration.ts";
import type { DeploymentTemplate } from "../grants/grants.ts";
import { CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256, selectedNetwork, type ActiveNetworkProfile } from "../network.ts";

export interface SharedStackConfiguration {
  schema: "pirate.central-shared-stack/1";
  network: string;
  /** Operator-verified on-chain registrar validUntil (Unix seconds) after limit increase. */
  registrarValidUntil: number;
  registration: unknown;
  serviceTrust: TrustAnchor;
  verifier: {
    verifierId: string;
    endpoint: string;
    /** Private Cloudflare VPC Service ID pointing at the stage-wide private Node verifier. */
    vpcServiceId: string;
  };
  signingPage: {
    closure: OperatorSigningClosure;
    closureSha256: string;
    assetsDirectory: string;
  };
  publishing: {
    origin: string;
    profileHash: `0x${string}`;
    budgetPeriod: string;
    requestCap: number;
    journal: ManagedPublishingConfiguration["journal"];
    deployment: DeploymentTemplate;
    acrHost: string;
    maxCommunities: number;
  };
  recognition: {
    servicePolicy: SignedRecord<SharedRecognitionServicePolicy>;
    acrHost: string;
  };
  hostSettings: {
    sourceHead: string;
    shipmentSha256: string;
    serviceInterfaceSha256?: string;
    publisherMinimumWei: string;
    notice: string;
    signingKeyId: string;
    moderationSigner: `0x${string}`;
  };
}

function parseSharedStackConfig(raw: unknown, network: ActiveNetworkProfile) {
  const { stage, chainId } = network;
  const row = object(raw);
  // Support legacy registration-only input for backwards-compatible offline checks.
  if (row.schema === "pirate.hosted-community-runtime/1") {
    const registration = hostedCommunityConfiguration(row);
    insist(
      registration.policy.deployment.chainId === chainId &&
        registration.primary &&
        !registration.primary.installations?.length,
      "central_network_configuration_invalid",
    );
    return { mode: "registration-only" as const, registration };
  }
  exact(row, [
    "schema", "network", "registrarValidUntil", "registration", "serviceTrust",
    "verifier", "signingPage", "publishing", "recognition", "hostSettings",
  ]);
  insist(row.schema === "pirate.central-shared-stack/1" && row.network === stage, "central_network_configuration_invalid");
  const registrarValidUntil = integer(row.registrarValidUntil, 1_000_000_000, network.registrar.validUntil);
  const registration = hostedCommunityConfiguration(row.registration);
  insist(
    registration.policy.deployment.chainId === chainId &&
      registration.primary &&
      !registration.primary.installations?.length,
    "central_network_configuration_invalid",
  );
  // Require explicit verified registrar revision from network profile; reject stale revisions (e.g. rev 9).
  insist(
    registration.policy.registrarRevision === String(network.registrar.revision),
    "registrar_revision_stale",
  );
  const serviceTrust = object(row.serviceTrust) as unknown as TrustAnchor;
  exact(object(serviceTrust), ["keyId", "spki"]);
  text(serviceTrust.keyId, 128);
  text(serviceTrust.spki, 4096);

  const verifier = object(row.verifier);
  exact(verifier, ["verifierId", "endpoint", "vpcServiceId"]);
  const verifierId = text(verifier.verifierId, 128);
  const verifierEndpoint = text(verifier.endpoint, 300);
  const verifierVpcServiceId = text(verifier.vpcServiceId, 128);
  const verifierUrl = new URL(verifierEndpoint);
  insist(
    /^[a-zA-Z0-9_.-]{1,128}$/.test(verifierId) &&
      /^[a-zA-Z0-9_-]{8,128}$/.test(verifierVpcServiceId) &&
      verifierUrl.protocol === "https:" &&
      verifierUrl.origin !== registration.policy.serviceOrigin &&
      verifierEndpoint === verifierUrl.origin + verifierUrl.pathname,
    "central_verifier_configuration_invalid",
  );

  const signingPage = object(row.signingPage);
  exact(signingPage, ["closure", "closureSha256", "assetsDirectory"]);
  const closure = operatorSigningClosure(signingPage.closure as OperatorSigningClosure);
  const closureSha256 = text(signingPage.closureSha256, 66);
  const assetsDirectory = text(signingPage.assetsDirectory, 256);
  insist(operatorSigningClosureSha256(closure) === closureSha256, "operator_signing_closure_mismatch");

  const publishing = object(row.publishing) as unknown as SharedStackConfiguration["publishing"];
  exact(object(publishing), [
    "origin", "profileHash", "budgetPeriod", "requestCap", "journal", "deployment", "acrHost", "maxCommunities",
  ]);
  const publishingOrigin = httpsOrigin(publishing.origin);
  insist(closure.origin !== publishingOrigin, "operator_signing_origin_conflict");
  insist(publishing.deployment.managedOrigin === publishingOrigin, "central_publishing_origin_mismatch");
  integer(publishing.requestCap, 1, 100);
  integer(publishing.maxCommunities, 1, 10_000);

  const recognition = object(row.recognition) as unknown as SharedStackConfiguration["recognition"];
  exact(object(recognition), ["servicePolicy", "acrHost"]);
  const policy = trustedRecognitionServicePolicy(recognition.servicePolicy, serviceTrust);
  insist(
    policy.publishingOrigin === publishingOrigin &&
      canonical(policy.publishingJournal) === canonical(publishing.journal),
    "central_recognition_policy_mismatch",
  );
  // Admission cap must fit inside the signed recognition service community limit so
  // an extra registration can never shut down recognition for existing sites.
  const recognitionMaxCommunities = policy.maxCommunities ?? 1000;
  insist(
    publishing.maxCommunities <= recognitionMaxCommunities,
    "central_admission_cap_exceeds_recognition_limit",
  );
  const recognitionOrigin = httpsOrigin(policy.profile.origin);
  insist(
    new Set([
      registration.policy.serviceOrigin,
      closure.origin,
      publishingOrigin,
      recognitionOrigin,
    ]).size === 4,
    "central_public_origins_must_be_distinct",
  );

  const hs = object(row.hostSettings);
  exact(hs, [
    "sourceHead", "shipmentSha256", "publisherMinimumWei", "notice", "signingKeyId", "moderationSigner",
    ...(Object.hasOwn(hs, "serviceInterfaceSha256") ? ["serviceInterfaceSha256"] : []),
  ]);
  const sourceHead = text(hs.sourceHead, 40);
  const shipmentSha256 = text(hs.shipmentSha256, 64);
  const serviceInterfaceSha256 = Object.hasOwn(hs, "serviceInterfaceSha256")
    ? text(hs.serviceInterfaceSha256, 64)
    : CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256;
  insist(
    /^[0-9a-f]{40}$/.test(sourceHead) &&
      /^[0-9a-f]{64}$/.test(shipmentSha256) &&
      /^[0-9a-f]{64}$/.test(serviceInterfaceSha256),
    "central_host_settings_configuration_invalid",
  );
  const hostSettingsConfig = {
    schema: "pirate.central-host-settings-config/1" as const,
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256,
    signingOrigin: closure.origin,
    signingClosureSha256: closureSha256,
    publisherMinimumWei: decimal(hs.publisherMinimumWei),
    notice: text(hs.notice, 1024),
    signingKeyId: text(hs.signingKeyId, 128),
    moderationSigner: address(hs.moderationSigner),
    recognition: {
      profile: policy.profile,
      binding: policy.binding,
    },
  };
  insist(hashText(hostSettingsConfig.notice) === registration.policy.noticeSha256, "central_host_settings_notice_mismatch");
  insist(
    publishing.deployment.freshness.maxSafeBlockAgeSeconds === String(registration.policy.maxSafeBlockAgeSeconds),
    "central_host_settings_freshness_mismatch",
  );

  return {
    mode: "full" as const,
    registrarValidUntil,
    registration,
    serviceTrust,
    verifier: { verifierId, endpoint: verifierEndpoint, vpcServiceId: verifierVpcServiceId },
    signingPage: { closure, closureSha256, assetsDirectory },
    publishing: { ...publishing, origin: publishingOrigin },
    recognition: { servicePolicy: recognition.servicePolicy, acrHost: text(recognition.acrHost, 256), origin: recognitionOrigin },
    hostSettingsConfig,
  };
}

// One Alchemy program per stage using central/network.ts. No community,
// installation, or enrollment identifiers participate in resource identity.
// Mainnet refuses to start until enabled and completed in central/network.ts.
export const resources = Effect.gen(function* () {
  const network = selectedNetwork((yield* StackContext).stage);
  const input = yield* Config.String(network.configKey);
  const parsed = parseSharedStackConfig(JSON.parse(input), network);
  const config = parsed.registration;
  const regJson = canonical(config);
  const res = network.resources;

  const journal = yield* Cloudflare.D1.Database("Registrar", {
    name: res.databases.registrar,
    migrations: "./central/stack/migrations/registrar",
  });
  const communities = yield* Cloudflare.D1.Database("Communities", {
    name: res.databases.communities,
    migrations: "./central/migrations",
  });
  const vpcBindings = Object.fromEntries(
    config.primary!.routes.map(({ binding, serviceId }) => [
      binding,
      { Type: "Cloudflare.VpcService.VpcService", serviceId },
    ]),
  );

  if (parsed.mode === "registration-only") {
    const registration = yield* Cloudflare.Worker("Registration", {
      name: res.workers.registration,
      main: "./central/worker.ts",
      compatibility: { date: "2026-08-06", flags: ["nodejs_compat", "global_fetch_strictly_public"] },
      workersDev: { enabled: false, previewsEnabled: false },
      domain: new URL(config.policy.serviceOrigin).hostname,
      env: {
        NETWORK: network.stage,
        DB: journal,
        COMMUNITIES: communities,
        DAILY_SETTINGS_READS: "60",
        HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
        HOSTED_COMMUNITY_CONFIGURATION_JSON: regJson,
        HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(regJson),
        ...vpcBindings,
      },
    });
    return {
      registration: registration.workerName,
      journal: journal.databaseId,
      communities: communities.databaseId,
    };
  }

  const availability = yield* Cloudflare.D1.Database("Availability", {
    name: res.databases.availability,
    migrations: "./central/stack/migrations/availability",
  });
  const publishingDb = yield* Cloudflare.D1.Database("PublishingDatabase", {
    name: res.databases.publishing,
    migrations: "./central/stack/migrations/publishing",
  });
  const recognitionDb = yield* Cloudflare.D1.Database("RecognitionDatabase", {
    name: res.databases.recognition,
    migrations: "./central/stack/migrations/recognition",
  });
  const media = yield* Cloudflare.R2.Bucket("PublishingMedia", {
    name: res.buckets.media,
    publicAccess: false,
  });
  const publishingJobs = yield* Cloudflare.Queues.Queue("PublishingJobs", {
    name: res.queues.publishingJobs,
  });
  const recognitionJobs = yield* Cloudflare.Queues.Queue("RecognitionJobs", {
    name: res.queues.recognitionJobs,
  });

  // Optional redacted secrets: disarmed when omitted (offline proof stays clean;
  // every Worker fails closed until operator supplies live stage secrets).
  const verifierKeysSecret = yield* Config.option(Config.Redacted("INSTALLATION_VERIFIER_KEYS"));
  const registrarKey = yield* Config.option(Config.Redacted("HOSTED_REGISTRAR_PRIVATE_KEY"));
  const registrarUntil = yield* Config.option(Config.String("HOSTED_REGISTRAR_UNTIL"));
  const funderKey = yield* Config.option(Config.Redacted("HOSTED_FUNDER_PRIVATE_KEY"));
  const primaryKeys = yield* Config.option(Config.Redacted("HOSTED_PRIMARY_KEYS"));
  const serviceSigningKey = yield* Config.option(Config.Redacted("CENTRAL_SERVICE_SIGNING_KEY"));
  const approvedReleases = yield* Config.option(Config.String("INSTALL_APPROVED_RELEASES"));
  const moderationSignerKey = yield* Config.option(Config.Redacted("MODERATION_SIGNER_PRIVATE_KEY"));
  const filebaseToken = yield* Config.option(Config.Redacted("FILEBASE_IPFS_TOKEN"));
  const recognitionSignerKey = yield* Config.option(Config.Redacted("RECOGNITION_SIGNER_PRIVATE_KEY"));
  const acrAccessKey = yield* Config.option(Config.Redacted("ACRCLOUD_ACCESS_KEY"));
  const acrAccessSecret = yield* Config.option(Config.Redacted("ACRCLOUD_ACCESS_SECRET"));
  const acrCatalogToken = yield* Config.option(Config.Redacted("ACRCLOUD_CATALOG_TOKEN"));
  const disarmedVerifierProbe = yield* Config.option(Config.String("DISARMED_VERIFIER_PROBE"));

  if (Option.isSome(disarmedVerifierProbe)) {
    const rawProbe = disarmedVerifierProbe.value;
    insist(rawProbe === "" || rawProbe === "0" || rawProbe === "1", "disarmed_verifier_probe_invalid");
    if (rawProbe === "1") {
      insist(network.stage === "testnet", "disarmed_verifier_probe_testnet_only");
      const activeConfigs: ReadonlyArray<Option.Option<unknown>> = [
        verifierKeysSecret,
        registrarKey,
        registrarUntil,
        funderKey,
        primaryKeys,
        serviceSigningKey,
        approvedReleases,
        moderationSignerKey,
        filebaseToken,
        recognitionSignerKey,
        acrAccessKey,
        acrAccessSecret,
        acrCatalogToken,
      ];
      const anyActiveConfig = activeConfigs.some((opt) => Option.isSome(opt));
      insist(!anyActiveConfig, "disarmed_verifier_probe_active_config_forbidden");
    }
  }

  if (Option.isSome(registrarKey) !== Option.isSome(registrarUntil)) {
    throw new Error("registrar_end_time_required");
  }
  if (Option.isSome(registrarUntil)) {
    insist(
      /^[1-9][0-9]{9}$/.test(registrarUntil.value) && Number(registrarUntil.value) <= parsed.registrarValidUntil,
      "registrar_until_exceeds_contract",
    );
  }

  const verifierConfigJson = canonical({
    network: network.stage,
    verifierId: parsed.verifier.verifierId,
    endpoint: parsed.verifier.endpoint,
  });
  // Private Node Installation Verifier behind Cloudflare VPC Service Binding
  // (preserves Node TLS 1.3 peer leaf X.509 certificate checks; no public route).
  const verifierVpcBinding = {
    Type: "Cloudflare.VpcService.VpcService" as const,
    serviceId: parsed.verifier.vpcServiceId,
  };

  const serviceTrustJson = canonical(parsed.serviceTrust);
  const primaryTrustJson = canonical({ keyId: config.primary!.keyId, spki: config.primary!.spki });
  const grantServiceConfigJson = canonical({
    publishingOrigin: parsed.publishing.origin,
    journal: parsed.publishing.journal,
    managedProfileHash: parsed.publishing.profileHash,
    deployment: parsed.publishing.deployment,
    moderation: {
      budgetPeriod: parsed.publishing.budgetPeriod,
      requestCap: parsed.publishing.requestCap,
    },
    maxCommunities: parsed.publishing.maxCommunities,
  });
  const hostSettingsConfigJson = canonical(parsed.hostSettingsConfig);

  // Isolated Approval Signing Page Worker on its own origin: static assets only.
  const signingPage = yield* Cloudflare.Worker("SigningPage", {
    name: res.workers.signingPage,
    main: "./central/publishing/signing-worker.ts",
    assets: {
      directory: parsed.signingPage.assetsDirectory,
      runWorkerFirst: true,
      htmlHandling: "none",
      notFoundHandling: "none",
    },
    compatibility: { date: "2026-08-06", flags: ["nodejs_compat", "global_fetch_strictly_public"] },
    workersDev: { enabled: false, previewsEnabled: false },
    domain: new URL(parsed.signingPage.closure.origin).hostname,
    env: {
      NETWORK: network.stage,
      PUBLISHING_ORIGIN: parsed.publishing.origin,
      OPERATOR_SIGNING_PROFILE_JSON: canonical(parsed.signingPage.closure),
      OPERATOR_SIGNING_CLOSURE_SHA256: parsed.signingPage.closureSha256,
    },
  });

  // Shared Publishing Worker: catalogOwner songs-only requires no OPENAI_API_KEY;
  // FILEBASE_IPFS_TOKEN is required for owner releases and availability readiness.
  const publishing = yield* Cloudflare.Worker("Publishing", {
    name: res.workers.publishing,
    main: "./central/publishing/worker.ts",
    compatibility: { date: "2026-08-06", flags: ["nodejs_compat", "global_fetch_strictly_public"] },
    workersDev: { enabled: false, previewsEnabled: false },
    domain: new URL(parsed.publishing.origin).hostname,
    crons: ["* * * * *"],
    env: {
      NETWORK: network.stage,
      DB: publishingDb,
      REGISTRAR_DB: journal,
      COMMUNITIES: communities,
      MEDIA: media,
      JOBS: publishingJobs,
      SERVICE_ORIGIN: parsed.publishing.origin,
      SERVICE_PROFILE_HASH: parsed.publishing.profileHash,
      SERVICE_BUDGET_PERIOD: parsed.publishing.budgetPeriod,
      SERVICE_REQUEST_CAP: String(parsed.publishing.requestCap),
      ACRCLOUD_HOST: parsed.publishing.acrHost,
      SERVICE_CONFIGURATION_TRUST_JSON: serviceTrustJson,
      PRIMARY_TRUST_JSON: primaryTrustJson,
      PUBLISHING_JOURNAL_JSON: canonical(parsed.publishing.journal),
      ...(Option.isSome(moderationSignerKey) ? { MODERATION_SIGNER_PRIVATE_KEY: moderationSignerKey.value } : {}),
      ...(Option.isSome(filebaseToken) ? { FILEBASE_IPFS_TOKEN: filebaseToken.value } : {}),
    },
  });
  yield* Cloudflare.Queues.Consumer("PublishingConsumer", {
    queueId: publishingJobs.queueId,
    scriptName: publishing.workerName,
    settings: { batchSize: 1, maxConcurrency: 1, maxRetries: 3, maxWaitTimeMs: 1000, retryDelay: 60 },
  });

  // Shared Recognition Worker: one signed static policy, communities read from ADMISSION_DB.
  const recognition = yield* Cloudflare.Worker("Recognition", {
    name: res.workers.recognition,
    main: "./central/recognition/worker.ts",
    compatibility: { date: "2026-08-06", flags: ["nodejs_compat", "global_fetch_strictly_public"] },
    workersDev: { enabled: false, previewsEnabled: false },
    domain: new URL(parsed.recognition.origin).hostname,
    crons: ["* * * * *"],
    env: {
      NETWORK: network.stage,
      DB: recognitionDb,
      ADMISSION_DB: publishingDb,
      JOBS: recognitionJobs,
      RECOGNITION_MAILBOX: Cloudflare.DurableObject("RECOGNITION_MAILBOX", {
        className: res.durableObjects.recognitionMailbox,
        storage: "sqlite",
      }),
      RECOGNITION_SERVICE_POLICY_JSON: canonical(parsed.recognition.servicePolicy),
      SERVICE_CONFIGURATION_TRUST_JSON: serviceTrustJson,
      ACRCLOUD_HOST: parsed.recognition.acrHost,
      ...(Option.isSome(recognitionSignerKey) ? { RECOGNITION_SIGNER_PRIVATE_KEY: recognitionSignerKey.value } : {}),
      ...(Option.isSome(acrAccessKey) ? { ACRCLOUD_ACCESS_KEY: acrAccessKey.value } : {}),
      ...(Option.isSome(acrAccessSecret) ? { ACRCLOUD_ACCESS_SECRET: acrAccessSecret.value } : {}),
      ...(Option.isSome(acrCatalogToken) ? { ACRCLOUD_CATALOG_TOKEN: acrCatalogToken.value } : {}),
    },
  });
  yield* Cloudflare.Queues.Consumer("RecognitionConsumer", {
    queueId: recognitionJobs.queueId,
    scriptName: recognition.workerName,
    settings: { batchSize: 1, maxConcurrency: 1, maxRetries: 3, maxWaitTimeMs: 1000, retryDelay: 60 },
  });

  const registration = yield* Cloudflare.Worker("Registration", {
    name: res.workers.registration,
    main: "./central/worker.ts",
    compatibility: { date: "2026-08-06", flags: ["nodejs_compat", "global_fetch_strictly_public"] },
    workersDev: { enabled: false, previewsEnabled: false },
    domain: new URL(config.policy.serviceOrigin).hostname,
    crons: ["* * * * *"],
    env: {
      NETWORK: network.stage,
      DB: journal,
      COMMUNITIES: communities,
      INSTALL_AVAILABILITY: availability,
      PUBLISHING_DB: publishingDb,
      INSTALLATION_VERIFIER: verifierVpcBinding,
      SIGNING_SERVICE: signingPage,
      PUBLISHING_SERVICE: publishing,
      RECOGNITION_SERVICE: recognition,
      INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
      CONTRACT_REGISTRAR_VALID_UNTIL: String(parsed.registrarValidUntil),
      DAILY_SETTINGS_READS: "60",
      REQUIRE_CREDENTIAL_BINDING: "true",
      HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
      HOSTED_COMMUNITY_CONFIGURATION_JSON: regJson,
      HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(regJson),
      SERVICE_CONFIGURATION_TRUST_JSON: serviceTrustJson,
      GRANT_SERVICE_CONFIG_JSON: grantServiceConfigJson,
      HOST_SETTINGS_CONFIG_JSON: hostSettingsConfigJson,
      ACRCLOUD_HOST: parsed.recognition.acrHost,
      ...(Option.isSome(acrAccessKey) ? { ACRCLOUD_ACCESS_KEY: acrAccessKey.value } : {}),
      ...(Option.isSome(verifierKeysSecret) ? { INSTALLATION_VERIFIER_KEYS: verifierKeysSecret.value } : {}),
      ...(Option.isSome(registrarKey) && Option.isSome(registrarUntil)
        ? { HOSTED_REGISTRAR_PRIVATE_KEY: registrarKey.value, HOSTED_REGISTRAR_UNTIL: registrarUntil.value }
        : {}),
      ...(Option.isSome(funderKey) ? { HOSTED_FUNDER_PRIVATE_KEY: funderKey.value } : {}),
      ...(Option.isSome(primaryKeys) ? { HOSTED_PRIMARY_KEYS: primaryKeys.value } : {}),
      ...(Option.isSome(serviceSigningKey) ? { CENTRAL_SERVICE_SIGNING_KEY: serviceSigningKey.value } : {}),
      ...(Option.isSome(approvedReleases) ? { INSTALL_APPROVED_RELEASES: approvedReleases.value } : {}),
      ...(Option.isSome(disarmedVerifierProbe) && disarmedVerifierProbe.value === "1"
        ? { DISARMED_VERIFIER_PROBE: "1" }
        : {}),
      ...vpcBindings,
    },
  });

  return {
    registration: registration.workerName,
    verifierVpcServiceId: parsed.verifier.vpcServiceId,
    signingPage: signingPage.workerName,
    publishing: publishing.workerName,
    recognition: recognition.workerName,
    journal: journal.databaseId,
    communities: communities.databaseId,
    availability: availability.databaseId,
    publishingDb: publishingDb.databaseId,
    recognitionDb: recognitionDb.databaseId,
    media: media.bucketName,
    publishingJobs: publishingJobs.queueId,
    recognitionJobs: recognitionJobs.queueId,
  };
});

// Deliberately disarmed. No provider runs or secret inputs in the offline proof.
export default Alchemy.Stack(
  "pirate-central",
  { providers: Cloudflare.providers(), state: encryptedLocalState() },
  resources,
);
