/** Single-issuer first publishing grants with one capped database record per community.
 * Replaces the five-key allocation/binding/bootstrap ceremony while preserving:
 * - settled safe on-chain registration and verified installation admission
 * - bound generation-1 host credential digest lookup from `community_credentials`
 * - global community cap in `publishing_grant_pool` (atomic CAS + guard)
 * - fixed ten-year term (`CENTRAL_TEN_YEAR_SECONDS`) and fixed `CENTRAL_FIXED_GRANT_LIMITS`
 * - no expiry reset, budget reset, or revocation revival on replay
 * - live on-chain controller EIP-712 `SignedOwnerAuthorization` consent */
import type { Address, Hex } from "viem";
import type { InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import { signRecord, verifyRecord, type SignedRecord, type TrustAnchor } from "../record-signing.ts";
import { megaethReadClient } from "../../packages/community/chain.ts";
import { web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import {
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  integer,
  jsonBody,
  object,
  token,
} from "../../packages/community/common.ts";
import { planDocument, policyDocument } from "../../packages/community/hosted-enrollment.ts";
import { allOperations, loadEnrollment, loadOriginalPolicy } from "../../packages/community/hosted-enrollment-store.ts";
import { requireAuthorizedOwner } from "../../packages/community/owner-authorization.ts";
import { ownerAuthorizationRecord } from "../../packages/community/owner-authorization-typed-data.ts";
import {
  authenticateManagedCredential,
  authenticatedManagedRegistration,
  managedDigest,
  ManagedPublishingJournal,
  selectionFor,
  type ManagedPublishingConfiguration,
  type ManagedPublishingRegistration,
} from "../../packages/release/managed-publishing-admission.ts";
import {
  ownerBudgetCeiling,
  ownerBudgetKey,
  ownerLimitsDigest,
  requireOwnerGrantTime,
} from "../../packages/release/owner-grant.ts";
import type { Web2CommunityDeploymentProfile } from "../../services/community-deployment-profile.ts";
import { readPinnedManagedCommunity } from "../../services/shared-recognition-configuration.ts";
import type { CollectorSelection } from "../../packages/recognition/collector-channel.ts";
import {
  CENTRAL_FIXED_GRANT_LIMITS,
  CENTRAL_TEN_YEAR_SECONDS,
  selectedNetwork,
} from "../network.ts";
import type { createPublishing } from "../publishing/publishing.ts";
import { registered, type RegistrationSource } from "../publishing/registration.ts";
import {
  assertTenYearTerm,
  checkedDelivery,
  consentFor,
  registrationFor,
  verifyInstalledManagedInputs,
  type Delivery,
  type GrantTerms,
} from "./delivery.ts";

export interface DeploymentTemplate {
  rpcUrl: string;
  managedOrigin: string;
  ipfsGateways: string[];
  postingPeriod: string;
  freshness: { maxSafeBlockAgeSeconds: string };
  posts: { address: Address; runtimeCodeHash: Hex; deploymentBlock: string };
}

export interface GrantsInputs extends RegistrationSource {
  network?: string;
  /** Central service origin serving /v1/publishing-grants/{offer,deliver}. */
  origin: string;
  /** Publishing D1 database where managed_publishing_registrations and budgets live. */
  publishingDb: D1Database;
  journal: ManagedPublishingConfiguration["journal"];
  managedProfileHash: Hex;
  /** Single scoped Ed25519 service issuer for this stage. */
  serviceTrust: TrustAnchor;
  signing: {
    withSecret<T>(keyReference: string, generation: number, fn: (bytes: Uint8Array) => Promise<T> | T): Promise<T>;
  };
  /** Deployment template for building each community's Web2CommunityDeploymentProfile. */
  deployment: DeploymentTemplate;
  moderation: { budgetPeriod: string; requestCap: number };
  /** Maximum number of communities that may hold first publishing grants on this stage. */
  maxCommunities: number;
  /** Optional clock override in Unix seconds. */
  now?: () => number;
  /** Optional collector lookup for Handshake communities (undefined for ordinary HTTPS). */
  collector?(communityId: Hex): Promise<GrantTerms["collector"] | undefined>;
  provision: ReturnType<typeof createPublishing>["provision"];
}

interface CredentialRow {
  community_id: string;
  enrollment_id: string;
  installation_id: string;
  host_installation_id: string;
  credential_sha256: Hex;
  plan_digest: string;
  reviewed_valid_from: number | null;
  reviewed_expires_at: number | null;
}

interface GrantRow {
  community_id: string;
  enrollment_id: string;
  installation_id: string;
  host_installation_id: string;
  credential_sha256: Hex;
  plan_digest: string;
  commitment: Hex;
  valid_from: number;
  expires_at: number;
  limits_json: string;
  registration_json: string | null;
  packet_json: string | null;
  state: "offered" | "delivered" | "revoked";
}

type Original = SignedRecord<ManagedPublishingRegistration>;
const headers = { "cache-control": "no-store" };
const BUDGET_ASSETS = ["songs", "pin_adds", "pin_bytes", "recognition_requests", "post_fee_wei"] as const;

export function createGrants(input: GrantsInputs) {
  const network = selectedNetwork(input.network ?? "testnet");
  const { origin, registrar, communities, publishingDb, signing, provision } = input;
  const serviceTrust = structuredClone(input.serviceTrust);
  const primaryTrust = structuredClone(input.primaryTrust);
  const journal = structuredClone(input.journal);
  const managedProfileHash = managedDigest(input.managedProfileHash);
  const deploymentTemplate = structuredClone(input.deployment);
  const moderation = structuredClone(input.moderation);
  const maxCommunities = integer(input.maxCommunities, 1, 100_000);
  const now = input.now ?? (() => Math.floor(Date.now() / 1000));
  const source: RegistrationSource = { registrar, communities, primaryTrust };

  async function ensurePool() {
    await communities
      .prepare("INSERT INTO publishing_grant_pool(id, max_communities, used_communities, version) VALUES(1, ?, 0, 0) ON CONFLICT(id) DO NOTHING")
      .bind(maxCommunities)
      .run();
    const pool = await communities
      .prepare("SELECT max_communities, used_communities, version FROM publishing_grant_pool WHERE id=1")
      .first<{ max_communities: number; used_communities: number; version: number }>();
    insist(pool && pool.max_communities === maxCommunities, "grant_pool_changed", 409);
    return pool;
  }

  function buildDeployment(
    e: Awaited<ReturnType<typeof loadEnrollment>>,
  ): Web2CommunityDeploymentProfile {
    return {
      schema: "pirate.community-deployment/2",
      name: e.plan.config.app.label,
      origin: e.plan.config.app.origin,
      planId: e.id.slice(2),
      postingPeriod: deploymentTemplate.postingPeriod,
      managedOrigin: deploymentTemplate.managedOrigin,
      rpcUrl: deploymentTemplate.rpcUrl,
      ipfsGateways: [...deploymentTemplate.ipfsGateways],
      directoryProfile: web2ProfileDocument(e.plan.profile),
      posts: { ...deploymentTemplate.posts },
      freshness: { ...deploymentTemplate.freshness },
    };
  }

  async function loadSettledCommunity(communityId: Hex) {
    const site = await registered(source, communityId, network.stage);
    const cred = await communities
      .prepare(
        `SELECT community_id, enrollment_id, installation_id, host_installation_id,
                credential_sha256, plan_digest, reviewed_valid_from, reviewed_expires_at
         FROM community_credentials WHERE community_id=?`,
      )
      .bind(communityId)
      .first<CredentialRow>();
    insist(
      cred &&
        cred.enrollment_id === site.enrollmentId &&
        cred.installation_id === site.installationId,
      "grant_credential_unavailable",
      403,
    );
    const e = await loadEnrollment(registrar, site.enrollmentId);
    const policy = await loadOriginalPolicy(registrar, e);
    const op = (await allOperations(registrar, site.enrollmentId)).find((row) => row.kind === "registration");
    insist(
      op?.state === "consumed" &&
        op.chain_id === network.chainId &&
        op.raw &&
        op.tx_hash &&
        e.plan.config.publisher !== e.plan.config.controller,
      "grant_registration_unavailable",
      409,
    );
    const deployment = buildDeployment(e);
    const deploymentDigest = hashJson(deployment);
    const scope = {
      schema: "pirate.web2-owner-grant-scope/1" as const,
      enrollmentId: e.id,
      installationId: e.plan.profile.installationId,
      hostInstallationId: cred.host_installation_id,
      deploymentDigest,
      communityId: e.plan.profile.communityId,
      origin: e.plan.config.app.origin,
      controller: e.plan.config.controller,
      ownerWallet: e.plan.config.controller,
      policy: e.plan.config.policies.admission,
      chainId: network.chainId as 6343,
      postsContract: e.plan.config.postsContract,
      publisher: e.plan.config.publisher,
    };
    const custodyBase = {
      keyReference: "publisher",
      generation: 1,
      installationId: cred.host_installation_id,
      publisher: e.plan.config.publisher,
    };
    const custody = { ...custodyBase, custodyBindingDigest: hashJson(custodyBase) };
    const credential = {
      keyReference: "service-auth",
      generation: 1,
      sha256: cred.credential_sha256,
    };
    const original = {
      plan: planDocument(e.plan),
      rawTransaction: op.raw,
      transactionHash: op.tx_hash,
    };
    const collector = input.collector ? await input.collector(communityId) : undefined;
    return { site, cred, e, policy, op, deployment, scope, custody, credential, original, collector };
  }

  function buildTerms(
    settled: Awaited<ReturnType<typeof loadSettledCommunity>>,
    validFrom: number,
    expiresAt: number,
  ): GrantTerms {
    assertTenYearTerm(validFrom, expiresAt);
    return {
      schema: "pirate.publishing-grant-terms/1",
      network: network.stage,
      scope: settled.scope,
      deployment: settled.deployment,
      configurationSha256: hashJson(settled.e.plan.config),
      custody: settled.custody,
      credential: settled.credential,
      moderation,
      transactionHash: settled.original.transactionHash,
      policyHash: settled.e.policyHash,
      planDigest: settled.cred.plan_digest,
      validFrom,
      expiresAt,
      limits: { ...CENTRAL_FIXED_GRANT_LIMITS },
      journal,
      managedProfileHash,
      serviceTrust,
      ...(settled.collector ? { collector: settled.collector } : {}),
    };
  }

  function authenticateHost(request: Request, r: ManagedPublishingRegistration) {
    // Allow requests addressed to this grant origin even when publishing runs on a separate origin.
    const authReg: ManagedPublishingRegistration = { ...r, serviceOrigin: origin };
    authenticateManagedCredential(request, authReg);
    insist(
      request.headers.get("authorization")!.length === "Bearer ".length + 43,
      "managed_service_authentication_failed",
      403,
    );
  }

  async function reserveOrLoadGrant(settled: Awaited<ReturnType<typeof loadSettledCommunity>>, currentNow: number) {
    const communityId = settled.scope.communityId;
    await ensurePool();
    for (let attempt = 0; attempt < 8; attempt++) {
      const existing = await communities
        .prepare("SELECT * FROM publishing_grants WHERE community_id=?")
        .bind(communityId)
        .first<GrantRow>();
      if (existing) {
        insist(existing.state !== "revoked", "managed_admission_revoked", 403);
        // Never reset validFrom or extend expiresAt on replay.
        assertTenYearTerm(existing.valid_from, existing.expires_at);
        const terms = buildTerms(settled, existing.valid_from, existing.expires_at);
        const commitment = hashJson(terms);
        insist(
          existing.enrollment_id === settled.scope.enrollmentId &&
            existing.installation_id === settled.scope.installationId &&
            existing.host_installation_id === settled.scope.hostInstallationId &&
            existing.credential_sha256 === settled.credential.sha256 &&
            existing.plan_digest === settled.cred.plan_digest &&
            existing.commitment === commitment &&
            existing.limits_json === canonical(CENTRAL_FIXED_GRANT_LIMITS),
          "grant_record_conflict",
          409,
        );
        return { row: existing, terms, commitment };
      }
      const pool = await ensurePool();
      insist(pool.used_communities < pool.max_communities, "grant_pool_exhausted", 409);
      insist(
        settled.cred.reviewed_valid_from !== null &&
          settled.cred.reviewed_expires_at !== null,
        "central_host_settings_required",
        409,
      );
      const validFrom = settled.cred.reviewed_valid_from;
      const expiresAt = settled.cred.reviewed_expires_at;
      assertTenYearTerm(validFrom, expiresAt);
      const terms = buildTerms(settled, validFrom, expiresAt);
      const commitment = hashJson(terms);
      const guardId = `grant:${token()}`;
      try {
        await communities.batch([
          communities
            .prepare(
              `INSERT INTO publishing_grant_guards(guard_id, valid) VALUES(?, CASE WHEN
                EXISTS(SELECT 1 FROM publishing_grant_pool WHERE id=1 AND version=? AND used_communities < max_communities)
                AND NOT EXISTS(SELECT 1 FROM publishing_grants WHERE community_id=? OR enrollment_id=? OR installation_id=? OR credential_sha256=? OR plan_digest=? OR commitment=?)
              THEN 1 ELSE 0 END)`,
            )
            .bind(
              guardId,
              pool.version,
              communityId,
              settled.scope.enrollmentId,
              settled.scope.installationId,
              settled.credential.sha256,
              settled.cred.plan_digest,
              commitment,
            ),
          communities
            .prepare("UPDATE publishing_grant_pool SET used_communities=used_communities+1, version=version+1 WHERE id=1 AND version=?")
            .bind(pool.version),
          communities
            .prepare(
              `INSERT INTO publishing_grants
                (community_id, enrollment_id, installation_id, host_installation_id,
                 credential_sha256, plan_digest, commitment, valid_from, expires_at,
                 limits_json, state)
               VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offered')`,
            )
            .bind(
              communityId,
              settled.scope.enrollmentId,
              settled.scope.installationId,
              settled.scope.hostInstallationId,
              settled.credential.sha256,
              settled.cred.plan_digest,
              commitment,
              validFrom,
              expiresAt,
              canonical(CENTRAL_FIXED_GRANT_LIMITS),
            ),
          communities.prepare("DELETE FROM publishing_grant_guards WHERE guard_id=?").bind(guardId),
        ]);
      } catch (error) {
        const msg = error instanceof Error ? error.message : "";
        if (msg.includes("CHECK constraint failed") || msg.includes("UNIQUE constraint failed")) {
          continue;
        }
        throw error;
      }
    }
    insist(false, "grant_pool_busy", 409);
  }

  async function verifyPublishingBudgets(r: ManagedPublishingRegistration, record: Original) {
    const config: ManagedPublishingConfiguration = {
      schema: "pirate.managed-publishing-service/1",
      origin: r.serviceOrigin,
      journal,
      registrations: [record],
      disabledAdmissionReferences: [],
    };
    const store = new ManagedPublishingJournal(publishingDb, config);
    await store.registration(r, true);
    const key = ownerBudgetKey(r.grant, "songs");
    const windowRow = await publishingDb
      .withSession("first-primary")
      .prepare("SELECT valid_from, expires_at, limits_sha256 FROM owner_budget_windows WHERE scope=?")
      .bind(key.scope)
      .first<{ valid_from: number; expires_at: number; limits_sha256: string }>();
    insist(
      windowRow &&
        windowRow.valid_from === r.grant.validFrom &&
        windowRow.expires_at === r.grant.expiresAt &&
        windowRow.limits_sha256 === ownerLimitsDigest(r.grant),
      "grant_delivery_conflict",
      409,
    );
    const budgets = await publishingDb
      .withSession("first-primary")
      .prepare("SELECT asset, ceiling FROM spending_budgets WHERE scope=? AND period=?")
      .bind(key.scope, key.period)
      .all<{ asset: string; ceiling: string }>();
    for (const asset of BUDGET_ASSETS) {
      const found = budgets.results.find((b) => b.asset === asset);
      insist(found && found.ceiling === ownerBudgetCeiling(r.grant, asset), "grant_delivery_conflict", 409);
    }
    requireOwnerGrantTime(r.grant, now());
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const base = origin + "/v1/publishing-grants/";
    const isOffer = request.url === base + "offer";
    insist(
      request.method === "POST" &&
        (isOffer || request.url === base + "deliver") &&
        !request.headers.has("cookie") &&
        !request.headers.has("origin") &&
        (!request.headers.has("host") || request.headers.get("host") === url.host),
      "not_found",
      404,
    );
    const body = await jsonBody(request, 40 * 1024);
    exact(body, isOffer ? ["communityId"] : ["communityId", "commitment", "signed", "requestDigest"]);
    const communityId = managedDigest(body.communityId);
    const settled = await loadSettledCommunity(communityId);
    const currentNow = now();

    // Authenticate host credential before reserving or mutating any DB state.
    const probeValidFrom = settled.cred.reviewed_valid_from ?? currentNow;
    const probeTerms = buildTerms(settled, probeValidFrom, probeValidFrom + CENTRAL_TEN_YEAR_SECONDS);
    const probeReg = registrationFor(probeTerms, settled.original, currentNow);
    authenticateHost(request, probeReg);

    const { row, terms, commitment } = await reserveOrLoadGrant(settled, currentNow);
    const r = registrationFor(terms, settled.original, currentNow);
    settled.site.match(r);

    if (terms.collector) {
      const expectedConfig = hashJson(settled.e.plan.config);
      for (const [slot, rec] of Object.entries(terms.collector)) {
        const checked = verifyRecord<CollectorSelection>(rec, serviceTrust);
        insist(
          checked.schema === "pirate.recognition-collector/1" &&
            (slot === "original") === (checked.configurationSha256 === expectedConfig) &&
            checked.communityId === r.scope.communityId &&
            checked.installationId === r.scope.installationId &&
            checked.publisher === r.scope.publisher &&
            checked.siteOrigin === r.scope.origin,
          "grant_collector_invalid",
          409,
        );
      }
    }

    const selection = selectionFor(r);
    const consent = consentFor(terms);

    if (isOffer) {
      // If already delivered, verify existing admission state is still intact and not revoked.
      if (row.registration_json) {
        const storedRecord = JSON.parse(row.registration_json) as Original;
        const verified = authenticatedManagedRegistration(storedRecord, serviceTrust);
        insist(canonical(verified) === canonical(r), "grant_delivery_conflict", 409);
        const existingAdmission = await publishingDb
          .withSession("first-primary")
          .prepare("SELECT state, record_json FROM managed_publishing_registrations WHERE admission_reference=?")
          .bind(r.admissionReference)
          .first<{ state: string; record_json: string }>();
        if (existingAdmission) {
          insist(
            existingAdmission.state === "active" && existingAdmission.record_json === row.registration_json,
            existingAdmission.state === "revoked" ? "managed_admission_revoked" : "grant_delivery_conflict",
            existingAdmission.state === "revoked" ? 403 : 409,
          );
        }
      }
      requireOwnerGrantTime(r.grant, currentNow);
      return new Response(
        JSON.stringify({ selection, commitment, requestDigest: consent.requestDigest }),
        { status: 200, headers: { ...headers, "content-type": "application/json" } },
      );
    }

    // Deliver path: verify commitment, requestDigest, and live on-chain owner consent.
    insist(
      body.commitment === commitment && body.requestDigest === consent.requestDigest,
      "grant_offer_changed",
      409,
    );
    const signedConsent = ownerAuthorizationRecord(body.signed);
    insist(canonical(signedConsent.authorization) === canonical(consent.authorization), "grant_consent_mismatch", 409);
    const liveConfig = await readPinnedManagedCommunity(r);
    const client = megaethReadClient(undefined, r.deployment.rpcUrl);
    await requireAuthorizedOwner(
      body.signed,
      liveConfig,
      r.grant.ownerWallet,
      undefined,
      {
        client,
        currentConfiguration: () => readPinnedManagedCommunity(r),
        now: () => now(),
        maxSafeBlockAgeSeconds: BigInt(r.deployment.freshness.maxSafeBlockAgeSeconds),
      },
    );
    requireOwnerGrantTime(r.grant, now());

    // Sign registration once and store durably in publishing_grants.
    let registrationRecord: Original;
    if (row.registration_json) {
      registrationRecord = JSON.parse(row.registration_json) as Original;
      const verified = authenticatedManagedRegistration(registrationRecord, serviceTrust);
      insist(canonical(verified) === canonical(r), "grant_delivery_conflict", 409);
    } else {
      registrationRecord = await signing.withSecret(serviceTrust.keyId, 1, async (bytes) =>
        signRecord(r, serviceTrust, bytes),
      );
      await communities
        .prepare(
          "UPDATE publishing_grants SET registration_json=? WHERE community_id=? AND commitment=? AND registration_json IS NULL AND state='offered'",
        )
        .bind(canonical(registrationRecord), communityId, commitment)
        .run();
      const reloaded = await communities
        .prepare("SELECT registration_json, state FROM publishing_grants WHERE community_id=?")
        .bind(communityId)
        .first<{ registration_json: string | null; state: string }>();
      insist(reloaded && reloaded.state !== "revoked" && reloaded.registration_json, "grant_delivery_conflict", 409);
      registrationRecord = JSON.parse(reloaded.registration_json) as Original;
      const verified = authenticatedManagedRegistration(registrationRecord, serviceTrust);
      insist(canonical(verified) === canonical(r), "grant_delivery_conflict", 409);
    }

    // Provision in publishing DB if not already active (refusing revoked).
    const existingReg = await publishingDb
      .withSession("first-primary")
      .prepare("SELECT state, record_json FROM managed_publishing_registrations WHERE admission_reference=?")
      .bind(r.admissionReference)
      .first<{ state: string; record_json: string }>();
    if (existingReg) {
      insist(existingReg.state !== "revoked", "managed_admission_revoked", 403);
      if (existingReg.state !== "active") {
        insist(!row.packet_json, "grant_delivery_conflict", 409);
        await provision(registrationRecord);
      }
    } else {
      insist(!row.packet_json, "grant_delivery_conflict", 409);
      await provision(registrationRecord);
    }
    await verifyPublishingBudgets(r, registrationRecord);

    // Seal delivery packet once; replays return the identical packet without resetting anything.
    const latest = await communities
      .prepare("SELECT packet_json, state FROM publishing_grants WHERE community_id=?")
      .bind(communityId)
      .first<{ packet_json: string | null; state: string }>();
    insist(latest && latest.state !== "revoked", "managed_admission_revoked", 403);

    let delivery: Delivery;
    if (latest.packet_json) {
      delivery = JSON.parse(latest.packet_json) as Delivery;
    } else {
      const inputsBody: InstalledWeb2ManagedServiceInputs = {
        schema: "pirate.linux-web2-managed-service-inputs/1",
        installationId: r.scope.hostInstallationId,
        serviceTrust,
        registration: registrationRecord,
        publisherPolicy: policyDocument(settled.policy),
        managedProfileHash,
        managedProfileGeneration: 1,
        ...(terms.collector ? { collector: terms.collector } : {}),
      };
      const inputsRecord = await signing.withSecret(serviceTrust.keyId, 1, async (bytes) =>
        signRecord(inputsBody, serviceTrust, bytes),
      );
      verifyInstalledManagedInputs(inputsRecord, serviceTrust, r.scope.hostInstallationId);
      const packet = {
        commitment,
        initialized: hashJson({ journal, registration: registrationRecord }),
        record: inputsRecord,
      };
      delivery = { packet, sealDigest: hashJson(packet) };
      await communities
        .prepare(
          `UPDATE publishing_grants
           SET packet_json=?, state='delivered'
           WHERE community_id=? AND commitment=? AND packet_json IS NULL AND state='offered'`,
        )
        .bind(canonical(delivery), communityId, commitment)
        .run();
      const reloaded = await communities
        .prepare("SELECT packet_json, state FROM publishing_grants WHERE community_id=?")
        .bind(communityId)
        .first<{ packet_json: string | null; state: string }>();
      insist(reloaded && reloaded.state === "delivered" && reloaded.packet_json, "grant_delivery_conflict", 409);
      delivery = JSON.parse(reloaded.packet_json) as Delivery;
    }

    checkedDelivery(delivery, terms, now());
    return new Response(JSON.stringify(delivery), {
      status: 200,
      headers: { ...headers, "content-type": "application/json" },
    });
  }

  async function revoke(communityId: Hex) {
    const id = managedDigest(communityId);
    await communities
      .prepare("UPDATE publishing_grants SET state='revoked' WHERE community_id=?")
      .bind(id)
      .run();
  }

  return {
    async fetch(request: Request): Promise<Response> {
      try {
        return await handle(request);
      } catch (error) {
        if (error instanceof CommunityError) {
          return Response.json({ error: error.code }, { status: error.status, headers });
        }
        return Response.json({ error: "grant_service_unavailable" }, { status: 503, headers });
      }
    },
    revoke,
  };
}
