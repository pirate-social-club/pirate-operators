import { createPrivateKey, createPublicKey } from "node:crypto";
import { keccak256, type Address, type Hex } from "viem";
import {
  canonicalDigest,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./record-signing.ts";
import {
  bytes32,
  canonical,
  exact,
  hashJson,
  insist,
  integer,
  object,
  text,
} from "../packages/community/common.ts";
import { verifierKeys } from "../packages/community/hns-verifier-exchange.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import { address, decimal, httpsOrigin } from "../packages/community/manifest-core.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import type { ManagedPublishingConfiguration } from "../packages/release/managed-publishing-admission.ts";
import { hostedError } from "../services/hosted-community-enrollment.ts";
import {
  configuredHostedRuntime,
  hostedCommunityConfiguration,
  type HostedCommunityEnv,
} from "../services/hosted-community-runtime.ts";
import hostedWorker from "../services/hosted-community-worker.ts";
import {
  installRoute,
  refreshAvailability,
  validRegistrarUntil,
  type AvailabilityBindings,
  type AvailabilityObservations,
} from "./availability-route/route.ts";
import { PUBLISHED_AVAILABILITY_MAX_AGE_SECONDS } from "./availability/availability.ts";
import { createGrants, type DeploymentTemplate } from "./grants/grants.ts";
import { hostSettings, type Intent, type SettingsSource } from "./host-settings/index.ts";
import { observeSiteViaBinding } from "./installation-verifier/site-client.ts";
import {
  CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
  CENTRAL_TEN_YEAR_SECONDS,
  selectedNetwork,
  type ActiveNetworkProfile,
} from "./network.ts";
import { createPublishing } from "./publishing/publishing.ts";
import { createRegistration, type SharedVerifier } from "./registration.ts";
import {
  createSiteIssuer,
  siteEvidenceLoginRoute,
  siteEvidenceLogoutRoute,
  siteEvidenceRoute,
  validateSiteRequest,
  type SiteEvidence,
  type SiteLogin,
  type SiteRelease,
} from "./site-evidence/issuer.ts";
import { createPublisherTopup } from "./topup.ts";

export interface SharedVerifierBinding {
  fetch(url: string | Request, init?: RequestInit): Promise<Response>;
}

export interface VerifierBindings {
  INSTALLATION_VERIFIER?: SharedVerifierBinding;
  INSTALLATION_VERIFIER_CONFIG?: string;
  INSTALLATION_VERIFIER_KEYS?: string;
  DISARMED_VERIFIER_PROBE?: string;
}

export interface GrantServiceConfig {
  publishingOrigin: string;
  journal: ManagedPublishingConfiguration["journal"];
  managedProfileHash: Hex;
  deployment: DeploymentTemplate;
  moderation: { budgetPeriod: string; requestCap: number };
  maxCommunities: number;
}

export interface HostSettingsConfig {
  schema: "pirate.central-host-settings-config/1";
  sourceHead: string;
  shipmentSha256: string;
  serviceInterfaceSha256: string;
  signingOrigin: string;
  signingClosureSha256: Hex;
  publisherMinimumWei: string;
  notice: string;
  signingKeyId: string;
  moderationSigner: Address;
  recognition: {
    profile: {
      schema: "pirate.recognition-profile/1";
      namespace: Hex;
      origin: string;
      signer: Address;
      providerBindingSha256: Hex;
      sha256: Hex;
    };
    binding: Record<string, unknown>;
  };
}

export interface GrantBindings {
  PUBLISHING_DB?: D1Database;
  SERVICE_CONFIGURATION_TRUST_JSON?: string;
  CENTRAL_SERVICE_SIGNING_KEY?: string;
  GRANT_SERVICE_CONFIG_JSON?: string;
  HOST_SETTINGS_CONFIG_JSON?: string;
  ACRCLOUD_HOST?: string;
  ACRCLOUD_ACCESS_KEY?: string;
  SIGNING_SERVICE?: SharedVerifierBinding;
  PUBLISHING_SERVICE?: SharedVerifierBinding;
  RECOGNITION_SERVICE?: SharedVerifierBinding;
}

export type Env = HostedCommunityEnv & AvailabilityBindings & VerifierBindings & GrantBindings & {
  NETWORK: string;
  COMMUNITIES: D1Database;
  DAILY_SETTINGS_READS: string;
  REQUIRE_CREDENTIAL_BINDING?: string;
};

export interface CentralWorkerOverrides {
  now?: () => number;
  disarmedProbeTimeoutMs?: number;
}

const DISARMED_VERIFIER_PROBE_TIMEOUT_MS = 5_000;
const ACTIVE_REGISTRATION_CONFIG_KEYS = [
  "INSTALLATION_VERIFIER_KEYS",
  "HOSTED_REGISTRAR_PRIVATE_KEY",
  "HOSTED_REGISTRAR_UNTIL",
  "HOSTED_FUNDER_PRIVATE_KEY",
  "HOSTED_PRIMARY_KEYS",
  "CENTRAL_SERVICE_SIGNING_KEY",
  "INSTALL_APPROVED_RELEASES",
  "ACRCLOUD_ACCESS_KEY",
] as const;

function parseDisarmedProbeFlag(value: string | undefined): "off" | "on" | "invalid" {
  if (value === undefined || value === "" || value === "0") return "off";
  if (value === "1") return "on";
  return "invalid";
}

function hasActiveRegistrationConfig(env: Env): boolean {
  return ACTIVE_REGISTRATION_CONFIG_KEYS.some((key) => secretPresent(env, key));
}

function logDisarmedProbeResult(result: {
  event: "disarmed_verifier_probe";
  outcome: "closed_verified" | "failed" | "rejected";
  network?: string;
  verifierId?: string;
  status?: number;
  verifierHeader?: "central_verifier_unavailable";
  verifierState?: "disarmed";
  reason?:
    | "invalid_flag"
    | "testnet_only"
    | "active_config_forbidden"
    | "binding_or_config_invalid"
    | "unexpected_redirect"
    | "unexpected_response"
    | "timeout"
    | "transport_error";
}) {
  console.info(JSON.stringify(result));
}

async function runDisarmedVerifierProbe(env: Env, overrides: CentralWorkerOverrides) {
  const mode = parseDisarmedProbeFlag(env.DISARMED_VERIFIER_PROBE);
  if (mode === "off") return;
  if (mode === "invalid") {
    logDisarmedProbeResult({ event: "disarmed_verifier_probe", outcome: "rejected", reason: "invalid_flag" });
    return;
  }
  let network: ActiveNetworkProfile;
  try {
    network = selectedNetwork(env.NETWORK);
  } catch {
    logDisarmedProbeResult({
      event: "disarmed_verifier_probe",
      outcome: "rejected",
      reason: "binding_or_config_invalid",
    });
    return;
  }
  if (network.stage !== "testnet") {
    logDisarmedProbeResult({
      event: "disarmed_verifier_probe",
      network: network.stage,
      outcome: "rejected",
      reason: "testnet_only",
    });
    return;
  }
  if (hasActiveRegistrationConfig(env)) {
    logDisarmedProbeResult({
      event: "disarmed_verifier_probe",
      network: network.stage,
      outcome: "rejected",
      reason: "active_config_forbidden",
    });
    return;
  }
  let binding: SharedVerifierBinding;
  let verifierId: string;
  let endpoint: string;
  try {
    const { runtime } = baseRuntime(env);
    const candidate = env.INSTALLATION_VERIFIER;
    insist(candidate && typeof candidate.fetch === "function", "central_verifier_unavailable", 503);
    const parsed = parseVerifierConfig(env.INSTALLATION_VERIFIER_CONFIG, network.stage, runtime.policy.serviceOrigin);
    binding = candidate;
    verifierId = parsed.verifierId;
    endpoint = parsed.endpoint;
  } catch {
    logDisarmedProbeResult({
      event: "disarmed_verifier_probe",
      network: network.stage,
      outcome: "rejected",
      reason: "binding_or_config_invalid",
    });
    return;
  }
  const timeoutMs =
    typeof overrides.disarmedProbeTimeoutMs === "number" &&
      Number.isFinite(overrides.disarmedProbeTimeoutMs) &&
      overrides.disarmedProbeTimeoutMs >= 1
      ? Math.min(Math.floor(overrides.disarmedProbeTimeoutMs), DISARMED_VERIFIER_PROBE_TIMEOUT_MS)
      : DISARMED_VERIFIER_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("disarmed_verifier_probe_timeout"));
      reject(new Error("disarmed_verifier_probe_timeout"));
    }, timeoutMs);
  });
  try {
    const fetchPromise = Promise.resolve().then(() =>
      binding.fetch(endpoint, {
        method: "POST",
        redirect: "manual",
        cache: "no-store",
        signal: controller.signal,
        body: new Uint8Array(0),
      }),
    );
    fetchPromise.catch(() => {});
    const response = await Promise.race([fetchPromise, timeoutPromise]);
    void response.body?.cancel().catch(() => {});
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      logDisarmedProbeResult({
        event: "disarmed_verifier_probe",
        network: network.stage,
        verifierId,
        outcome: "failed",
        reason: "unexpected_redirect",
        status: response.status,
      });
      return;
    }
    const header = response.headers.get("x-pirate-verifier");
    const state = response.headers.get("x-pirate-verifier-state");
    const cacheControl = response.headers.get("cache-control");
    if (
      response.status === 503 &&
      header === "central_verifier_unavailable" &&
      state === "disarmed" &&
      cacheControl === "no-store"
    ) {
      logDisarmedProbeResult({
        event: "disarmed_verifier_probe",
        network: network.stage,
        verifierId,
        outcome: "closed_verified",
        status: 503,
        verifierHeader: "central_verifier_unavailable",
        verifierState: "disarmed",
      });
      return;
    }
    logDisarmedProbeResult({
      event: "disarmed_verifier_probe",
      network: network.stage,
      verifierId,
      outcome: "failed",
      reason: "unexpected_response",
      status: response.status,
    });
  } catch (error) {
    const aborted =
      timedOut ||
      controller.signal.aborted ||
      (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
    logDisarmedProbeResult({
      event: "disarmed_verifier_probe",
      network: network.stage,
      verifierId,
      outcome: "failed",
      reason: aborted ? "timeout" : "transport_error",
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function secretPresent(env: object, key: string) {
  const descriptor = Object.getOwnPropertyDescriptor(env, key);
  return descriptor !== undefined &&
    ("get" in descriptor && descriptor.get !== undefined ||
      typeof descriptor.value === "string" && descriptor.value.length > 0);
}

function parseVerifierConfig(input: unknown, network: string, serviceOrigin: string) {
  const value = object(JSON.parse(text(input, 4096)));
  exact(value, ["network", "verifierId", "endpoint"]);
  const verifierId = text(value.verifierId, 128);
  const endpoint = text(value.endpoint, 300);
  const target = new URL(endpoint);
  const service = new URL(serviceOrigin);
  const validHost = target.hostname.length <= 253 && !/^[0-9.]+$/.test(target.hostname) &&
    target.hostname.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
  insist(value.network === network && /^[a-zA-Z0-9_.-]{1,128}$/.test(verifierId) &&
    target.protocol === "https:" && !target.username && !target.password && !target.search && !target.hash &&
    endpoint === target.origin + target.pathname && target.pathname.startsWith("/") &&
    validHost && target.origin !== service.origin, "central_verifier_unavailable", 503);
  return { verifierId, endpoint };
}

function parseVerifierSecrets(input: unknown, verifierId: string) {
  const keys = object(JSON.parse(text(input, 4096)));
  exact(keys, ["verifierId", "requestKey", "answerKey"]);
  insist(keys.verifierId === verifierId, "central_verifier_unavailable", 503);
  const requestKey = text(keys.requestKey, 64);
  const answerKey = text(keys.answerKey, 64);
  verifierKeys({ requestKey, answerKey });
  return { requestKey, answerKey };
}

function parseHostSettingsConfig(input: unknown): HostSettingsConfig {
  const row = object(JSON.parse(text(input, 32 * 1024)));
  exact(row, [
    "schema", "sourceHead", "shipmentSha256", "serviceInterfaceSha256",
    "signingOrigin", "signingClosureSha256", "publisherMinimumWei",
    "notice", "signingKeyId", "moderationSigner", "recognition",
  ]);
  insist(row.schema === "pirate.central-host-settings-config/1", "settings_unavailable", 503);
  const sourceHead = text(row.sourceHead, 40);
  const shipmentSha256 = text(row.shipmentSha256, 64);
  const serviceInterfaceSha256 = text(row.serviceInterfaceSha256, 64);
  insist(
    /^[0-9a-f]{40}$/.test(sourceHead) &&
      /^[0-9a-f]{64}$/.test(shipmentSha256) &&
      /^[0-9a-f]{64}$/.test(serviceInterfaceSha256),
    "settings_unavailable",
    503,
  );
  const signingOrigin = httpsOrigin(row.signingOrigin);
  const signingClosureSha256 = bytes32(row.signingClosureSha256);
  const publisherMinimumWei = decimal(row.publisherMinimumWei);
  const notice = text(row.notice, 1024);
  const signingKeyId = text(row.signingKeyId, 128);
  const moderationSigner = address(row.moderationSigner);
  const rec = object(row.recognition);
  exact(rec, ["profile", "binding"]);
  const profile = object(rec.profile);
  const binding = object(rec.binding);
  insist(
    profile.schema === "pirate.recognition-profile/1" &&
      typeof profile.origin === "string" &&
      httpsOrigin(profile.origin) === profile.origin &&
      bytes32(profile.namespace) === profile.namespace &&
      bytes32(profile.sha256) === profile.sha256 &&
      bytes32(profile.providerBindingSha256) === profile.providerBindingSha256 &&
      address(profile.signer) === profile.signer,
    "settings_unavailable",
    503,
  );
  return {
    schema: "pirate.central-host-settings-config/1",
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256,
    signingOrigin,
    signingClosureSha256,
    publisherMinimumWei,
    notice,
    signingKeyId,
    moderationSigner,
    recognition: {
      profile: profile as HostSettingsConfig["recognition"]["profile"],
      binding,
    },
  };
}

function verifierReadyForGet(env: Env, network: ActiveNetworkProfile, serviceOrigin: string) {
  try {
    if (parseDisarmedProbeFlag(env.DISARMED_VERIFIER_PROBE) !== "off") return false;
    const binding = env.INSTALLATION_VERIFIER;
    if (!binding || typeof binding.fetch !== "function") return false;
    parseVerifierConfig(env.INSTALLATION_VERIFIER_CONFIG, network.stage, serviceOrigin);
    if (!secretPresent(env, "INSTALLATION_VERIFIER_KEYS") || !secretPresent(env, "HOSTED_PRIMARY_KEYS")) return false;
    if (env.GRANT_SERVICE_CONFIG_JSON !== undefined) {
      if (
        !env.PUBLISHING_DB ||
        !env.SERVICE_CONFIGURATION_TRUST_JSON ||
        !secretPresent(env, "CENTRAL_SERVICE_SIGNING_KEY") ||
        !env.HOST_SETTINGS_CONFIG_JSON ||
        !env.ACRCLOUD_HOST ||
        !secretPresent(env, "ACRCLOUD_ACCESS_KEY") ||
        !env.SIGNING_SERVICE ||
        !env.PUBLISHING_SERVICE ||
        !env.RECOGNITION_SERVICE
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function sharedVerifier(env: Env, network: ActiveNetworkProfile, serviceOrigin: string): SharedVerifier {
  try {
    const binding = env.INSTALLATION_VERIFIER;
    insist(binding && typeof binding.fetch === "function", "central_verifier_unavailable", 503);
    const { verifierId, endpoint } = parseVerifierConfig(env.INSTALLATION_VERIFIER_CONFIG, network.stage, serviceOrigin);
    const { requestKey, answerKey } = parseVerifierSecrets(env.INSTALLATION_VERIFIER_KEYS, verifierId);
    const exchange = binding.fetch.bind(binding);
    return { verifierId, requestKey, answerKey, exchange: init => exchange(endpoint, init) };
  } catch {
    insist(false, "central_verifier_unavailable", 503);
  }
}

function parseServiceTrust(input: unknown): TrustAnchor {
  const trust = object(JSON.parse(text(input, 8192)));
  exact(trust, ["keyId", "spki"]);
  return { keyId: text(trust.keyId, 128), spki: text(trust.spki, 4096) };
}

function parseServiceKey(input: unknown, trust: TrustAnchor): Uint8Array {
  const row = object(JSON.parse(text(input, 8192)));
  exact(row, ["keyId", "pkcs8"]);
  insist(row.keyId === trust.keyId, "grant_service_unavailable", 503);
  const bytes = Buffer.from(text(row.pkcs8, 4096), "base64");
  insist(bytes.length > 0 && bytes.toString("base64") === row.pkcs8, "grant_service_unavailable", 503);
  let derivedSpki: Buffer;
  let trustedSpki: Buffer;
  try {
    const privateKey = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
    const publicKey = createPublicKey({ key: Buffer.from(trust.spki, "base64"), format: "der", type: "spki" });
    insist(
      privateKey.asymmetricKeyType === "ed25519" && publicKey.asymmetricKeyType === "ed25519",
      "grant_service_unavailable",
      503,
    );
    derivedSpki = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
    trustedSpki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  } catch {
    insist(false, "grant_service_unavailable", 503);
  }
  insist(derivedSpki.equals(trustedSpki), "grant_service_unavailable", 503);
  return new Uint8Array(bytes);
}

function baseRuntime(env: Env) {
  const network = selectedNetwork(env.NETWORK);
  const runtime = configuredHostedRuntime(env);
  const config = hostedCommunityConfiguration(JSON.parse(env.HOSTED_COMMUNITY_CONFIGURATION_JSON));
  insist(config.policy.deployment.chainId === network.chainId, "central_network_disabled", 503);
  insist(config.primary && !config.primary.installations?.length, "central_routes_required", 503);
  return { network, runtime, config, primary: config.primary };
}

function buildGrants(
  env: Env,
  network: ActiveNetworkProfile,
  serviceOrigin: string,
  primaryTrust: TrustAnchor,
  now?: () => number,
) {
  insist(
    env.PUBLISHING_DB &&
      env.GRANT_SERVICE_CONFIG_JSON &&
      env.SERVICE_CONFIGURATION_TRUST_JSON &&
      env.CENTRAL_SERVICE_SIGNING_KEY,
    "grant_service_unavailable",
    503,
  );
  const serviceTrust = parseServiceTrust(env.SERVICE_CONFIGURATION_TRUST_JSON);
  const keyBytes = parseServiceKey(env.CENTRAL_SERVICE_SIGNING_KEY, serviceTrust);
  const grantConfig: GrantServiceConfig = JSON.parse(text(env.GRANT_SERVICE_CONFIG_JSON, 32 * 1024));
  const publishing = createPublishing({
    network: network.stage,
    communities: env.COMMUNITIES,
    registrar: env.DB,
    primaryTrust,
    trust: serviceTrust,
    origin: grantConfig.publishingOrigin,
    journal: grantConfig.journal,
    runtime: {
      DB: env.PUBLISHING_DB,
      SERVICE_ORIGIN: grantConfig.publishingOrigin,
    } as Parameters<typeof createPublishing>[0]["runtime"],
  });
  const signing = {
    async withSecret<T>(keyReference: string, generation: number, fn: (bytes: Uint8Array) => Promise<T> | T): Promise<T> {
      insist(keyReference === serviceTrust.keyId && generation === 1, "grant_service_unavailable", 503);
      return await fn(new Uint8Array(keyBytes));
    },
  };
  return createGrants({
    network: network.stage,
    origin: serviceOrigin,
    registrar: env.DB,
    communities: env.COMMUNITIES,
    primaryTrust,
    publishingDb: env.PUBLISHING_DB,
    journal: grantConfig.journal,
    managedProfileHash: grantConfig.managedProfileHash,
    serviceTrust,
    signing,
    deployment: grantConfig.deployment,
    moderation: grantConfig.moderation,
    maxCommunities: grantConfig.maxCommunities,
    now,
    provision: publishing.provision,
  });
}

function siteEvidencePrerequisites(env: Env) {
  const { network, runtime } = baseRuntime(env);
  const serviceTrust = parseServiceTrust(env.SERVICE_CONFIGURATION_TRUST_JSON);
  const keyBytes = parseServiceKey(env.CENTRAL_SERVICE_SIGNING_KEY, serviceTrust);
  const settingsCfg = parseHostSettingsConfig(env.HOST_SETTINGS_CONFIG_JSON);
  const verifierBinding = env.INSTALLATION_VERIFIER;
  insist(verifierBinding && typeof verifierBinding.fetch === "function", "site_evidence_unavailable", 503);
  const { verifierId, endpoint } = parseVerifierConfig(
    env.INSTALLATION_VERIFIER_CONFIG,
    network.stage,
    runtime.policy.serviceOrigin,
  );
  const { requestKey, answerKey } = parseVerifierSecrets(env.INSTALLATION_VERIFIER_KEYS, verifierId);
  const release: SiteRelease = {
    network: network.stage,
    audience: runtime.policy.serviceOrigin,
    sourceHead: settingsCfg.sourceHead,
    shipmentSha256: settingsCfg.shipmentSha256,
    trust: serviceTrust,
  };
  return {
    network,
    runtime,
    serviceTrust,
    keyBytes,
    verifierBinding,
    verifierId,
    endpoint,
    requestKey,
    answerKey,
    release,
  };
}

function buildSiteLoginSource(env: Env, clock?: () => number) {
  const { runtime, release } = siteEvidencePrerequisites(env);
  return {
    release,
    verifyLogin: (account: Address, message: string, signature: Hex) =>
      runtime.client.verifyMessage({ address: account, message, signature }),
    async readLoginState(requestSha256: string) {
      const row = await env.COMMUNITIES.prepare(
        `SELECT request_sha256, origin, controller, signature, issued_at, expires_at, revoked
         FROM site_evidence_logins
         WHERE request_sha256=?`,
      )
        .bind(requestSha256)
        .first<{
          request_sha256: string;
          origin: string;
          controller: string;
          signature: Hex;
          issued_at: number;
          expires_at: number;
          revoked: number;
        }>();
      if (!row) return null;
      return {
        requestSha256: row.request_sha256,
        origin: row.origin,
        controller: row.controller,
        signature: row.signature,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
        revoked: row.revoked !== 0,
      };
    },
    async saveLogin(record: SiteLogin & { origin: string }) {
      const load = () =>
        env.COMMUNITIES.prepare(
          `SELECT request_sha256, origin, controller, signature, issued_at, expires_at, revoked
           FROM site_evidence_logins
           WHERE request_sha256=?`,
        )
          .bind(record.requestSha256)
          .first<{
            request_sha256: string;
            origin: string;
            controller: string;
            signature: Hex;
            issued_at: number;
            expires_at: number;
            revoked: number;
          }>();
      const before = await load();
      if (!before) {
        await env.COMMUNITIES.prepare(
          `INSERT INTO site_evidence_logins(request_sha256, origin, controller, signature, issued_at, expires_at, revoked)
           VALUES(?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(request_sha256) DO NOTHING`,
        )
          .bind(
            record.requestSha256,
            record.origin,
            record.controller,
            record.signature,
            record.issuedAt,
            record.expiresAt,
          )
          .run();
        const afterInsert = await load();
        if (
          afterInsert &&
          afterInsert.revoked === 0 &&
          afterInsert.origin === record.origin &&
          afterInsert.controller === record.controller &&
          afterInsert.signature === record.signature &&
          afterInsert.issued_at === record.issuedAt &&
          afterInsert.expires_at === record.expiresAt
        ) {
          return;
        }
        insist(afterInsert !== null, "site_evidence_unavailable", 503);
        insist(
          afterInsert.revoked === 0 &&
            afterInsert.origin === record.origin &&
            afterInsert.controller === record.controller &&
            record.issuedAt > afterInsert.issued_at &&
            record.signature !== afterInsert.signature,
          "site_login_invalid",
          403,
        );
      } else {
        insist(
          before.revoked === 0 &&
            before.origin === record.origin &&
            before.controller === record.controller &&
            record.issuedAt > before.issued_at &&
            record.signature !== before.signature,
          "site_login_invalid",
          403,
        );
      }
      await env.COMMUNITIES.prepare(
        `UPDATE site_evidence_logins
         SET signature=?, issued_at=?, expires_at=?
         WHERE request_sha256=? AND revoked=0 AND origin=? AND controller=? AND issued_at < ? AND signature != ?`,
      )
        .bind(
          record.signature,
          record.issuedAt,
          record.expiresAt,
          record.requestSha256,
          record.origin,
          record.controller,
          record.issuedAt,
          record.signature,
        )
        .run();
      const afterUpdate = await load();
      insist(
        afterUpdate !== null &&
          afterUpdate.revoked === 0 &&
          afterUpdate.origin === record.origin &&
          afterUpdate.controller === record.controller &&
          afterUpdate.signature === record.signature &&
          afterUpdate.issued_at === record.issuedAt &&
          afterUpdate.expires_at === record.expiresAt,
        "site_login_invalid",
        403,
      );
    },
    async readLogin(requestSha256: string) {
      const row = await env.COMMUNITIES.prepare(
        `SELECT request_sha256, origin, controller, signature, issued_at, expires_at
         FROM site_evidence_logins
         WHERE request_sha256=? AND revoked=0`,
      )
        .bind(requestSha256)
        .first<{
          request_sha256: string;
          origin: string;
          controller: string;
          signature: Hex;
          issued_at: number;
          expires_at: number;
        }>();
      if (!row) return null;
      return {
        requestSha256: row.request_sha256,
        origin: row.origin,
        controller: row.controller,
        signature: row.signature,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
      };
    },
    async revokeLogin(requestSha256: string) {
      await env.COMMUNITIES.prepare(
        "UPDATE site_evidence_logins SET revoked=1 WHERE request_sha256=?",
      )
        .bind(requestSha256)
        .run();
    },
    now: clock,
  };
}

function buildSiteEvidenceSource(env: Env, clock?: () => number) {
  const {
    network,
    runtime,
    serviceTrust,
    keyBytes,
    verifierBinding,
    verifierId,
    endpoint,
    requestKey,
    answerKey,
    release,
  } = siteEvidencePrerequisites(env);
  const now = clock ?? (() => Math.floor(Date.now() / 1000));

  return {
    origin: runtime.policy.serviceOrigin,
    async issue(input: unknown): Promise<SignedRecord<SiteEvidence>> {
      validateSiteRequest(input, release, network.chainId);
      const req = input;
      const reqSha256 = canonicalDigest(req);
      let observationPromise: ReturnType<typeof observeSiteViaBinding> | undefined;
      const observeOnce = () => {
        observationPromise ??= observeSiteViaBinding({
          binding: verifierBinding,
          endpoint,
          verifierId,
          requestKey,
          answerKey,
          network: network.stage,
          chainId: network.chainId,
          serviceOrigin: runtime.policy.serviceOrigin,
          requestSha256: reqSha256,
          hostname: req.draft.hostname,
          expectedIpv4: req.draft.serverIpv4,
          now,
        });
        return observationPromise;
      };
      const issuer = createSiteIssuer(release, {
        async currentLogin(id: string) {
          const row = await env.COMMUNITIES.prepare(
            `SELECT request_sha256, controller, signature, issued_at, expires_at
             FROM site_evidence_logins
             WHERE request_sha256=? AND revoked=0`,
          )
            .bind(id)
            .first<{
              request_sha256: string;
              controller: string;
              signature: Hex;
              issued_at: number;
              expires_at: number;
            }>();
          if (!row) return null;
          return {
            requestSha256: row.request_sha256,
            controller: row.controller,
            signature: row.signature,
            issuedAt: row.issued_at,
            expiresAt: row.expires_at,
          };
        },
        verifyLogin: (account, message, signature) =>
          runtime.client.verifyMessage({ address: account, message, signature }),
        async dns(id: string) {
          if (id !== reqSha256) return null;
          const obs = await observeOnce();
          return {
            requestSha256: obs.requestSha256,
            hostname: obs.hostname,
            observedAt: obs.observedAt,
            expiresAt: obs.expiresAt,
            addresses: obs.addresses,
            txt: obs.txt,
          };
        },
        async reachability(id: string) {
          if (id !== reqSha256) return null;
          const obs = await observeOnce();
          return {
            requestSha256: obs.requestSha256,
            hostname: obs.hostname,
            observedAt: obs.observedAt,
            expiresAt: obs.expiresAt,
            peerIpv4: obs.peerIpv4,
            http: obs.http,
            https: obs.https,
          };
        },
        sign: (body) => signRecord(body, serviceTrust, keyBytes),
        now,
      });
      const signed = await issuer(req);
      const body = signed.body;
      await env.COMMUNITIES.prepare(
        `INSERT INTO site_evidence_records(
           request_sha256, origin, controller, hostname_mode, shipment_sha256, issued_at, expires_at, record_json
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(request_sha256) DO UPDATE SET
           origin=excluded.origin,
           controller=excluded.controller,
           hostname_mode=excluded.hostname_mode,
           shipment_sha256=excluded.shipment_sha256,
           issued_at=excluded.issued_at,
           expires_at=excluded.expires_at,
           record_json=excluded.record_json`,
      )
        .bind(
          reqSha256,
          body.request.origin,
          body.controller,
          body.request.hostnameMode,
          body.request.shipmentSha256,
          body.issuedAt,
          body.expiresAt,
          JSON.stringify(signed),
        )
        .run();
      return signed;
    },
  };
}

async function* siteEvidenceCandidates(db: D1Database, intent: Intent, current: number) {
  const pageSize = 32;
  let cursor: [number, number, number] | undefined;
  for (;;) {
    // Follow the complete descending order so approvals issued in the same second cannot be skipped.
    const page = await db
      .prepare(
        `SELECT r.issued_at, r.expires_at, r.rowid AS id, r.record_json, l.expires_at AS login_expires_at
         FROM site_evidence_records r
         JOIN site_evidence_logins l ON l.request_sha256 = r.request_sha256
           AND l.origin = r.origin AND l.controller = r.controller
         WHERE r.origin=? AND r.controller=? AND r.hostname_mode=? AND r.shipment_sha256=? AND r.expires_at>?
           AND l.revoked=0 AND l.expires_at>?
           ${cursor ? "AND (r.issued_at, r.expires_at, r.rowid) < (?, ?, ?)" : ""}
         ORDER BY r.issued_at DESC, r.expires_at DESC, r.rowid DESC
         LIMIT ?`,
      )
      .bind(
        intent.origin,
        intent.controller,
        intent.hostnameMode,
        intent.shipmentSha256,
        current,
        current,
        ...(cursor ?? []),
        pageSize,
      )
      .all<{
        issued_at: number;
        expires_at: number;
        id: number;
        record_json: string;
        login_expires_at: number;
      }>();
    yield* page.results;
    if (page.results.length < pageSize) return;
    const last = page.results[pageSize - 1];
    cursor = [last.issued_at, last.expires_at, last.id];
  }
}

function buildHostSettingsSource(env: Env, clock?: () => number): SettingsSource {
  const { network, runtime, config } = baseRuntime(env);
  const serviceTrust = parseServiceTrust(env.SERVICE_CONFIGURATION_TRUST_JSON);
  const keyBytes = parseServiceKey(env.CENTRAL_SERVICE_SIGNING_KEY, serviceTrust);
  const settingsCfg = parseHostSettingsConfig(env.HOST_SETTINGS_CONFIG_JSON);
  const grantConfig: GrantServiceConfig = JSON.parse(text(env.GRANT_SERVICE_CONFIG_JSON, 32 * 1024));
  const acrHost = text(env.ACRCLOUD_HOST, 256);
  const acrAccessKey = text(env.ACRCLOUD_ACCESS_KEY, 1024);
  const policyDoc = policyDocument(runtime.policy);
  const policySha256 = canonicalDigest(policyDoc);
  const now = clock ?? (() => Math.floor(Date.now() / 1000));

  return {
    network: network.stage,
    origin: runtime.policy.serviceOrigin,
    shipmentSha256: settingsCfg.shipmentSha256,
    policySha256,
    serviceInterfaceSha256: settingsCfg.serviceInterfaceSha256,
    trust: serviceTrust,
    key: keyBytes,
    now,
    recognition: {
      binding: settingsCfg.recognition.binding,
      host: acrHost,
      accessKey: acrAccessKey,
    },
    async available() {
      try {
        if (!env.INSTALL_AVAILABILITY || !secretPresent(env, "HOSTED_REGISTRAR_PRIVATE_KEY")) return false;
        if (!verifierReadyForGet(env, network, runtime.policy.serviceOrigin)) return false;
        const until = validRegistrarUntil(env.HOSTED_REGISTRAR_UNTIL, env.CONTRACT_REGISTRAR_VALID_UNTIL);
        const snapRaw = await env.INSTALL_AVAILABILITY.prepare(
          "SELECT snapshot FROM install_state WHERE id=1 AND registrar_until=?",
        )
          .bind(env.HOSTED_REGISTRAR_UNTIL)
          .first<string>("snapshot");
        if (!snapRaw) return false;
        const snap = object(JSON.parse(snapRaw));
        const time = now();
        const oldest = integer(snap.oldestObservation, 1, time);
        integer(snap.validUntil, time + 1, until);
        integer(snap.availableSlots, 1, Number.MAX_SAFE_INTEGER);
        return (
          time - oldest < PUBLISHED_AVAILABILITY_MAX_AGE_SECONDS &&
          snap.schema === "pirate.install-availability/1" &&
          snap.serviceOrigin === runtime.policy.serviceOrigin &&
          snap.chainId === network.chainId &&
          snap.configurationSha256 === env.HOSTED_COMMUNITY_CONFIGURATION_SHA256 &&
          snap.serviceInterfaceSha256 === settingsCfg.serviceInterfaceSha256 &&
          snap.registration === "open" &&
          snap.signing === true &&
          snap.publishing === true &&
          snap.recognition === true
        );
      } catch {
        return false;
      }
    },
    site: {
      trust: serviceTrust,
      async read(intentSha256: string, intent: Intent) {
        const current = now();
        const inFeatures = [...intent.features].sort();
        let evidence: SiteEvidence | undefined;
        let loginExpiresAt = 0;
        for await (const row of siteEvidenceCandidates(env.COMMUNITIES, intent, current)) {
          if (typeof row.login_expires_at !== "number") continue;
          let candidate: SiteEvidence;
          try {
            candidate = verifyRecord(JSON.parse(row.record_json), serviceTrust) as SiteEvidence;
          } catch {
            continue;
          }
          if (
            candidate.schema !== "pirate.web2-site-evidence/1" ||
            candidate.nameControlled !== true ||
            candidate.reachable !== true ||
            candidate.controller !== intent.controller ||
            candidate.request.origin !== intent.origin ||
            candidate.request.chainId !== network.chainId ||
            candidate.request.audience !== runtime.policy.serviceOrigin ||
            candidate.request.hostnameMode !== intent.hostnameMode ||
            candidate.request.shipmentSha256 !== intent.shipmentSha256 ||
            candidate.request.draft.comments !== intent.discussion ||
            candidate.expiresAt <= current
          ) {
            continue;
          }
          const evFeatures = [...candidate.request.draft.features].sort();
          if (evFeatures.length !== inFeatures.length || evFeatures.some((f, i) => f !== inFeatures[i])) {
            continue;
          }
          evidence = candidate;
          loginExpiresAt = row.login_expires_at;
          break;
        }
        if (!evidence) return undefined;
        const candidateValidFrom = current - 1;
        const expiresAt = Math.min(evidence.expiresAt, loginExpiresAt, current + 300);
        if (expiresAt <= current) return undefined;
        // Keep one reviewed ten-year publishingWindow per bound installation both before and after
        // settlement. A pre-registration refresh for the exact same identity reuses the stored
        // dates so services bytes stay identical; any conflicting identity for community_id is refused.
        const existingCred = await env.COMMUNITIES.prepare(
          `SELECT host_installation_id, reviewed_valid_from, reviewed_expires_at
           FROM community_credentials
           WHERE community_id=?`,
        )
          .bind(intent.communityId)
          .first<{
            host_installation_id: string;
            reviewed_valid_from: number | null;
            reviewed_expires_at: number | null;
          }>()
          .catch(() => null);
        let windowValidFrom: number;
        let windowExpiresAt: number;
        if (existingCred) {
          insist(existingCred.host_installation_id === intent.installationId, "host_settings_conflict", 409);
          const settledCommunity = await env.COMMUNITIES.prepare(
            "SELECT settings FROM communities WHERE community_id=?",
          )
            .bind(intent.communityId)
            .first<{ settings: string }>()
            .catch(() => null);
          if (settledCommunity) {
            const settledSettings = object(JSON.parse(settledCommunity.settings));
            insist(
              settledSettings.origin === intent.origin &&
                settledSettings.publisher === intent.addresses.publisher,
              "host_settings_conflict",
              409,
            );
          }
          const existingWin = await env.COMMUNITIES.prepare(
            `SELECT origin, controller, publisher, host_installation_id, reviewed_valid_from, reviewed_expires_at
             FROM host_settings_windows
             WHERE community_id=?`,
          )
            .bind(intent.communityId)
            .first<{
              origin: string;
              controller: string;
              publisher: string;
              host_installation_id: string;
              reviewed_valid_from: number;
              reviewed_expires_at: number;
            }>()
            .catch(() => null);
          if (existingWin) {
            insist(
              existingWin.origin === intent.origin &&
                existingWin.controller === intent.controller &&
                existingWin.publisher === intent.addresses.publisher &&
                existingWin.host_installation_id === intent.installationId,
              "host_settings_conflict",
              409,
            );
          }
          insist(
            existingCred.reviewed_valid_from !== null &&
              existingCred.reviewed_expires_at !== null &&
              existingCred.reviewed_expires_at - existingCred.reviewed_valid_from === CENTRAL_TEN_YEAR_SECONDS,
            "settings_unavailable",
            503,
          );
          windowValidFrom = existingCred.reviewed_valid_from;
          windowExpiresAt = existingCred.reviewed_expires_at;
        } else {
          await env.COMMUNITIES.prepare(
            `INSERT INTO host_settings_windows(
               community_id, origin, controller, publisher, host_installation_id,
               reviewed_valid_from, reviewed_expires_at, settings_expires_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(community_id) DO NOTHING`,
          )
            .bind(
              intent.communityId,
              intent.origin,
              intent.controller,
              intent.addresses.publisher,
              intent.installationId,
              candidateValidFrom,
              candidateValidFrom + CENTRAL_TEN_YEAR_SECONDS,
              expiresAt,
              current,
            )
            .run();
          const persisted = await env.COMMUNITIES.prepare(
            `SELECT origin, controller, publisher, host_installation_id,
                    reviewed_valid_from, reviewed_expires_at
             FROM host_settings_windows
             WHERE community_id=?`,
          )
            .bind(intent.communityId)
            .first<{
              origin: string;
              controller: string;
              publisher: string;
              host_installation_id: string;
              reviewed_valid_from: number;
              reviewed_expires_at: number;
            }>();
          insist(persisted !== null, "settings_unavailable", 503);
          insist(
            persisted.origin === intent.origin &&
              persisted.controller === intent.controller &&
              persisted.publisher === intent.addresses.publisher &&
              persisted.host_installation_id === intent.installationId,
            "host_settings_conflict",
            409,
          );
          insist(
            persisted.reviewed_expires_at - persisted.reviewed_valid_from === CENTRAL_TEN_YEAR_SECONDS,
            "settings_unavailable",
            503,
          );
          windowValidFrom = persisted.reviewed_valid_from;
          windowExpiresAt = persisted.reviewed_expires_at;
          await env.COMMUNITIES.prepare(
            `UPDATE host_settings_windows
             SET settings_expires_at=?, updated_at=?
             WHERE community_id=? AND origin=? AND controller=? AND publisher=? AND host_installation_id=?`,
          )
            .bind(
              expiresAt,
              current,
              intent.communityId,
              intent.origin,
              intent.controller,
              intent.addresses.publisher,
              intent.installationId,
            )
            .run();
        }
        const installationId = hashJson({
          schema: "pirate.web2-verified-site/1",
          requestSha256: canonicalDigest(evidence.request),
          controller: evidence.controller,
        });
        const services: Record<string, unknown> = {
          schema: "pirate.web2-host-services/1",
          communityId: intent.communityId,
          chainRpcUrl: config.rpcUrl,
          signing: {
            origin: settingsCfg.signingOrigin,
            closureSha256: settingsCfg.signingClosureSha256,
          },
          managedInputsTrust: serviceTrust,
          enrollment: {
            notice: settingsCfg.notice,
            policy: policyDoc,
          },
          deployment: {
            freshness: grantConfig.deployment.freshness,
            ipfsGateways: grantConfig.deployment.ipfsGateways,
            managedOrigin: grantConfig.publishingOrigin,
            postingPeriod: grantConfig.deployment.postingPeriod,
            posts: grantConfig.deployment.posts,
          },
          signingKeyId: settingsCfg.signingKeyId,
          moderationSigner: settingsCfg.moderationSigner,
          recognition: settingsCfg.recognition.profile,
          controller: intent.controller,
          funding: {
            publisherMinimumWei: settingsCfg.publisherMinimumWei,
          },
          publishingWindow: {
            validFrom: windowValidFrom,
            expiresAt: windowExpiresAt,
          },
        };
        return signRecord(
          {
            schema: "pirate.host-settings-site/1",
            state: "approved",
            intentSha256,
            installationId,
            issuedAt: current,
            expiresAt,
            services,
          },
          serviceTrust,
          keyBytes,
        );
      },
    },
  };
}

async function observeStackAvailability(
  env: Env,
  network: ActiveNetworkProfile,
  runtime: ReturnType<typeof baseRuntime>["runtime"],
  now: () => number,
): Promise<AvailabilityObservations> {
  const started = now();
  const cutoff = validRegistrarUntil(env.HOSTED_REGISTRAR_UNTIL, env.CONTRACT_REGISTRAR_VALID_UNTIL);
  const serviceOrigin = runtime.policy.serviceOrigin;
  const configurationSha256 = env.HOSTED_COMMUNITY_CONFIGURATION_SHA256;
  const settingsCfg = parseHostSettingsConfig(env.HOST_SETTINGS_CONFIG_JSON);
  const grantConfig: GrantServiceConfig = JSON.parse(text(env.GRANT_SERVICE_CONFIG_JSON, 32 * 1024));
  const serviceInterfaceSha256 = settingsCfg.serviceInterfaceSha256 ?? CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256;
  const validUntil = Math.min(cutoff, started + PUBLISHED_AVAILABILITY_MAX_AGE_SECONDS);
  const fact = (condition: string, value: unknown) =>
    JSON.stringify({
      condition,
      value,
      chainId: network.chainId,
      serviceOrigin,
      configurationSha256,
      serviceInterfaceSha256,
      observedAt: started,
      validUntil,
    });

  // 1 & 2. Registration + capacity from live on-chain DirectoryV3.registrarPermission() and grant pool
  let registrationObs: string | null = null;
  let capacityObs: string | null = null;
  try {
    const [chainId, dirCode, perm, poolRow] = await Promise.all([
      runtime.client.getChainId(),
      runtime.client.getCode({ address: runtime.policy.deployment.directory }),
      runtime.client.readContract({
        address: runtime.policy.deployment.directory,
        abi: directoryV3Abi,
        functionName: "registrarPermission",
      }),
      env.COMMUNITIES.prepare(
        "SELECT max_communities, used_communities FROM publishing_grant_pool WHERE id=1",
      ).first<{ max_communities: number; used_communities: number }>(),
    ]);
    const dirHash = dirCode && dirCode !== "0x" ? keccak256(dirCode) : null;
    const permOk =
      chainId === network.chainId &&
      dirHash === runtime.policy.deployment.directoryCodeHash &&
      perm.account.toLowerCase() === runtime.policy.registrar &&
      perm.revision === BigInt(runtime.policy.registrarRevision) &&
      perm.validUntil >= BigInt(cutoff) &&
      perm.validUntil <= BigInt(network.registrar.validUntil);
    if (permOk) {
      registrationObs = fact("registration", "open");
      const chainRemaining = perm.totalLimit > perm.totalRegistered
        ? Number(perm.totalLimit - perm.totalRegistered)
        : 0;
      const grantRemaining = poolRow
        ? Math.max(0, poolRow.max_communities - poolRow.used_communities)
        : grantConfig.maxCommunities;
      const availableSlots = Math.min(chainRemaining, grantRemaining);
      capacityObs = fact("capacity", availableSlots);
    }
  } catch {
    registrationObs = null;
    capacityObs = null;
  }

  // 3. Signing page worker health & exact pinned closure digest
  let signingObs: string | null = null;
  try {
    if (env.SIGNING_SERVICE) {
      const res = await env.SIGNING_SERVICE.fetch(
        new Request(`${settingsCfg.signingOrigin}/operator-signing/manifest.json`, {
          method: "GET",
          cache: "no-store",
        }),
      );
      if (res.status === 200 && res.headers.get("cache-control") === "no-store") {
        const body = object(await res.json());
        if (
          body.schema === "pirate.operator-signing-manifest/1" &&
          body.closureSha256 === settingsCfg.signingClosureSha256 &&
          body.origin === settingsCfg.signingOrigin &&
          settingsCfg.signingOrigin !== grantConfig.publishingOrigin
        ) {
          signingObs = fact("signing", true);
        }
      }
    }
  } catch {
    signingObs = null;
  }

  // 4. Shared Publishing worker internal availability (DB, journal anchor, signer, R2, queue)
  let publishingObs: string | null = null;
  try {
    if (env.PUBLISHING_SERVICE) {
      const res = await env.PUBLISHING_SERVICE.fetch(
        new Request(`${grantConfig.publishingOrigin}/v1/internal/availability`, {
          method: "GET",
          cache: "no-store",
        }),
      );
      if (res.status === 200) {
        const body = object(await res.json());
        if (
          body.ok === true &&
          body.origin === grantConfig.publishingOrigin &&
          body.epoch === grantConfig.journal.epoch &&
          body.restoreAnchorSha256 === grantConfig.journal.restoreAnchorSha256
        ) {
          publishingObs = fact("publishing", true);
        }
      }
    }
  } catch {
    publishingObs = null;
  }

  // 5. Shared Recognition worker internal availability (signed policy, DB, ADMISSION_DB, signer, ACRCloud bindings)
  let recognitionObs: string | null = null;
  try {
    if (env.RECOGNITION_SERVICE) {
      const res = await env.RECOGNITION_SERVICE.fetch(
        new Request(`${settingsCfg.recognition.profile.origin}/v1/internal/availability`, {
          method: "GET",
          cache: "no-store",
        }),
      );
      if (res.status === 200) {
        const body = object(await res.json());
        if (
          body.ok === true &&
          body.namespace === settingsCfg.recognition.profile.namespace &&
          body.profileSha256 === settingsCfg.recognition.profile.sha256
        ) {
          recognitionObs = fact("recognition", true);
        }
      }
    }
  } catch {
    recognitionObs = null;
  }

  return {
    registration: registrationObs,
    capacity: capacityObs,
    signing: signingObs,
    publishing: publishingObs,
    recognition: recognitionObs,
  };
}

function registration(env: Env) {
  const { network, runtime, primary } = baseRuntime(env);
  const hasAnyVerifier = env.INSTALLATION_VERIFIER !== undefined ||
    env.INSTALLATION_VERIFIER_CONFIG !== undefined ||
    secretPresent(env, "INSTALLATION_VERIFIER_KEYS");
  const verifier = hasAnyVerifier ? sharedVerifier(env, network, runtime.policy.serviceOrigin) : undefined;
  const requireCredentialBinding = env.REQUIRE_CREDENTIAL_BINDING === "true" ||
    (env.REQUIRE_CREDENTIAL_BINDING !== "false" && env.GRANT_SERVICE_CONFIG_JSON !== undefined);
  const register = createRegistration(runtime, env.COMMUNITIES, primary, Number(env.DAILY_SETTINGS_READS), verifier, {
    network: network.stage,
    requireCredentialBinding,
    openPublisherTopup: requireCredentialBinding,
  });
  return { network, runtime, primary, verifier, register };
}

export function createCentralWorker(overrides: CentralWorkerOverrides = {}) {
  const clock = overrides.now ?? (() => Math.floor(Date.now() / 1000));
  return {
    async scheduled(_event: ScheduledController, env: Env) {
      const sharedStackConfigured =
        env.GRANT_SERVICE_CONFIG_JSON !== undefined ||
        env.HOST_SETTINGS_CONFIG_JSON !== undefined ||
        env.SIGNING_SERVICE !== undefined ||
        env.PUBLISHING_SERVICE !== undefined ||
        env.RECOGNITION_SERVICE !== undefined;
      await refreshAvailability(
        env,
        async () => {
          insist(parseDisarmedProbeFlag(env.DISARMED_VERIFIER_PROBE) === "off", "central_verifier_unavailable", 503);
          const { network, runtime, primary } = baseRuntime(env);
          validRegistrarUntil(env.HOSTED_REGISTRAR_UNTIL, env.CONTRACT_REGISTRAR_VALID_UNTIL);
          const verifier = sharedVerifier(env, network, runtime.policy.serviceOrigin);
          const requireCredentialBinding = env.REQUIRE_CREDENTIAL_BINDING === "true" ||
            (env.REQUIRE_CREDENTIAL_BINDING !== "false" && env.GRANT_SERVICE_CONFIG_JSON !== undefined);
          createRegistration(runtime, env.COMMUNITIES, primary, Number(env.DAILY_SETTINGS_READS), verifier, {
            network: network.stage,
            requireCredentialBinding,
            openPublisherTopup: requireCredentialBinding,
          });
          await runtime.primary!.sign({ schema: "pirate.availability-check/1" });
          if (sharedStackConfigured) {
            buildGrants(env, network, runtime.policy.serviceOrigin, { keyId: primary.keyId, spki: primary.spki }, overrides.now);
            buildHostSettingsSource(env, overrides.now);
          }
          return overrides.now ? { ...runtime, now: overrides.now } : runtime;
        },
        sharedStackConfigured
          ? async (runtime) => observeStackAvailability(env, selectedNetwork(env.NETWORK), runtime, clock)
          : undefined,
      );
      await runDisarmedVerifierProbe(env, overrides);
    },
    async fetch(request: Request, env: Env) {
      const path = new URL(request.url).pathname;
      const install = path.startsWith("/install/v1/");
      try {
        if (install) {
          const { network, runtime, primary } = baseRuntime(env);
          const requireCredentialBinding = env.REQUIRE_CREDENTIAL_BINDING === "true" ||
            (env.REQUIRE_CREDENTIAL_BINDING !== "false" && env.GRANT_SERVICE_CONFIG_JSON !== undefined);
          createRegistration(runtime, env.COMMUNITIES, primary, Number(env.DAILY_SETTINGS_READS), undefined, {
            network: network.stage,
            requireCredentialBinding,
            openPublisherTopup: requireCredentialBinding,
          });
          const admissionReady = verifierReadyForGet(env, network, runtime.policy.serviceOrigin);
          const rt = overrides.now ? { ...runtime, now: overrides.now } : runtime;
          return await installRoute(request, env, rt, admissionReady);
        }
        if (path === "/readiness") {
          const { network, runtime, primary } = baseRuntime(env);
          const requireCredentialBinding = env.REQUIRE_CREDENTIAL_BINDING === "true" ||
            (env.REQUIRE_CREDENTIAL_BINDING !== "false" && env.GRANT_SERVICE_CONFIG_JSON !== undefined);
          createRegistration(runtime, env.COMMUNITIES, primary, Number(env.DAILY_SETTINGS_READS), undefined, {
            network: network.stage,
            requireCredentialBinding,
            openPublisherTopup: requireCredentialBinding,
          });
          let ready = false;
          try {
            insist(parseDisarmedProbeFlag(env.DISARMED_VERIFIER_PROBE) === "off", "central_verifier_unavailable", 503);
            validRegistrarUntil(env.HOSTED_REGISTRAR_UNTIL, env.CONTRACT_REGISTRAR_VALID_UNTIL);
            sharedVerifier(env, network, runtime.policy.serviceOrigin);
            await runtime.primary!.sign({ schema: "pirate.availability-check/1" });
            if (env.GRANT_SERVICE_CONFIG_JSON !== undefined) {
              buildGrants(env, network, runtime.policy.serviceOrigin, { keyId: primary.keyId, spki: primary.spki }, overrides.now);
            }
            ready = true;
          } catch {
            ready = false;
          }
          return await hostedWorker.fetch(request, ready ? env : { ...env, HOSTED_REGISTRAR_PRIVATE_KEY: undefined });
        }
        if (path === "/v1/site-evidence/login") {
          let source;
          try { source = buildSiteLoginSource(env, overrides.now); } catch { source = undefined; }
          return await siteEvidenceLoginRoute(request, source);
        }
        if (path === "/v1/site-evidence/logout") {
          let source;
          try { source = buildSiteLoginSource(env, overrides.now); } catch { source = undefined; }
          return await siteEvidenceLogoutRoute(request, source);
        }
        if (path === "/v1/site-evidence") {
          let source;
          try { source = buildSiteEvidenceSource(env, overrides.now); } catch { source = undefined; }
          return await siteEvidenceRoute(request, source);
        }
        if (path === "/v1/host-settings") {
          let source;
          try { source = buildHostSettingsSource(env, overrides.now); } catch { source = undefined; }
          return await hostSettings(request, source);
        }
        if (path === "/v1/publishing-grants/offer" || path === "/v1/publishing-grants/deliver") {
          const { network, runtime, primary } = baseRuntime(env);
          const grants = buildGrants(
            env,
            network,
            runtime.policy.serviceOrigin,
            { keyId: primary.keyId, spki: primary.spki },
            overrides.now,
          );
          return await grants.fetch(request);
        }
        if (path === "/initial-topup") {
          const { network, runtime } = baseRuntime(env);
          sharedVerifier(env, network, runtime.policy.serviceOrigin);
          const topup = createPublisherTopup(runtime, env.COMMUNITIES, { network: network.stage });
          return await topup(request);
        }
        const { register } = registration(env);
        return await register(request);
      } catch (error) {
        if (install) return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
        return hostedError(error);
      }
    },
  } satisfies ExportedHandler<Env>;
}

export default createCentralWorker();
