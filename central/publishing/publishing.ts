import type { Address, Hex } from "viem";
import { signingWire } from "../../apps/community-wizard/src/web2-moss-window.ts";
import type { SignedRecord, TrustAnchor } from "../record-signing.ts";
import { megaethReadClient } from "../../packages/community/chain.ts";
import { bytes32, canonical, CommunityError, hashJson, insist, jsonBody, object } from "../../packages/community/common.ts";
import { requireAuthorizedOwner } from "../../packages/community/owner-authorization.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import { recoverAdmissions } from "../../packages/moderation/service.ts";
import { authenticatedManagedRegistration, managedDigest, provisionManagedPublishingInputs,
  type ManagedPublishingConfiguration, type ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import type { ManagedEnv } from "../../services/managed-moderation.ts";
import { configuredPublishingAdmission, retainedManagedRegistration } from "../../services/managed-publishing-admission.ts";
import worker from "../../services/managed-publishing-worker.ts";
import { selectedNetwork } from "../network.ts";
import { registered, type RegistrationSource } from "./registration.ts";

type Original = SignedRecord<ManagedPublishingRegistration>;
type LearningScope = { chainId: number; directory: Address; communityId: Hex; installationId: Hex };
type Inputs = RegistrationSource & {
  network?: string;
  // Private service lookup backed by verified activity receipts, never by the request or settings row.
  verifiedLearning?: (scope: LearningScope) => Promise<(LearningScope & { learningRecords: Address }) | undefined>;
  trust: TrustAnchor;
  origin: string;
  journal: ManagedPublishingConfiguration["journal"];
  runtime: Omit<ManagedEnv, "PAIRINGS_JSON" | "DIRECTORY_PROFILES_JSON">;
};

export function createPublishing(input: Inputs) {
  const network = selectedNetwork(input.network ?? "testnet");
  const { runtime, origin, verifiedLearning } = input, db = runtime.DB;
  const { trust, primaryTrust, journal } = structuredClone({
    trust: input.trust, primaryTrust: input.primaryTrust, journal: input.journal,
  });
  const source = { communities: input.communities, registrar: input.registrar, primaryTrust };
  insist(runtime.SERVICE_ORIGIN === origin, "managed_service_origin_changed", 503);
  function configuration(registrations: Original[]): ManagedPublishingConfiguration {
    return { schema: "pirate.managed-publishing-service/1", origin, journal, registrations,
      disabledAdmissionReferences: registrations.flatMap(r => r.body.grant.earlySupersession
        ? [r.body.grant.earlySupersession.priorAdmissionReference] : []) };
  }

  // Derive a fresh one-community configuration on every request. Retained
  // originals remain readable by the existing handler after revocation.
  async function scoped(communityId: Hex, requested?: ManagedPublishingRegistration) {
    const site = await registered(source, communityId, network.stage);
    if (requested) site.match(requested);
    const rows = await db.withSession("first-primary").prepare(`SELECT admission_reference,record_json
      FROM managed_publishing_registrations WHERE original_id=? AND state='active' LIMIT 2`)
      .bind(site.enrollmentId).all<{ admission_reference: string; record_json: string }>();
    insist(rows.success && rows.results.length <= 1, "managed_original_conflict", 409);
    const records = rows.results.map(row => {
      const signed: Original = JSON.parse(row.record_json);
      const r = authenticatedManagedRegistration(signed, trust);
      insist(row.admission_reference === r.admissionReference, "managed_original_conflict", 409);
      site.match(r);
      return signed;
    });
    const config = configuration(records), active = records[0]?.body;
    if (active && verifiedLearning) {
      const { chainId, installationId } = active.scope, { directory } = active.deployment.directoryProfile;
      const target = await verifiedLearning({ chainId, directory, communityId, installationId });
      if (target !== undefined) {
        insist(target.chainId === chainId && target.directory === directory &&
          target.communityId === communityId && target.installationId === installationId,
          "central_learning_scope_changed", 409);
        config.privatePracticeTargets = { [communityId]: target.learningRecords };
      }
    }
    return { DB: db, SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(config) };
  }

  // Private installation seam. HTTP never supplies an issuer, a grant, or
  // provisioning access. The existing producer owns windows and counters.
  async function provision(record: Original) {
    const signed = structuredClone(record);
    const r = authenticatedManagedRegistration(signed, trust);
    (await registered(source, r.scope.communityId, network.stage)).match(r);
    return provisionManagedPublishingInputs(db, configuration([signed]), trust);
  }

  // The paired caller supplies the signed v2 result and its request digest.
  // Neither the signing helper nor a settings read can obtain this capability.
  async function authorize(communityId: Hex, signed: unknown, requestDigest: Hex) {
    const admission = configuredPublishingAdmission(await scoped(managedDigest(communityId)));
    const { registration: r, configuration: config } = await admission.attached(communityId);
    const { grant, deployment } = r;
    const authorization = await requireAuthorizedOwner(signed, config, grant.ownerWallet, undefined, {
      client: megaethReadClient(undefined, deployment.rpcUrl), currentConfiguration: () => admission.current(r),
      now: () => Math.floor(Date.now() / 1000), maxSafeBlockAgeSeconds: BigInt(deployment.freshness.maxSafeBlockAgeSeconds),
    });
    insist(authorization.validFrom === grant.validFrom && authorization.expiresAt === grant.expiresAt &&
      requestDigest === hashJson(signingWire(ownerAuthorizationTypedData(authorization, config))),
      "managed_selection_changed", 409);
    return { grant, gate: admission.gate(r) };
  }

  async function fetch(request: Request) {
    try {
      const url = new URL(request.url);
      insist(url.origin === origin && !url.hash && !url.search &&
        (!request.headers.has("host") || request.headers.get("host") === url.host), "not_found", 404);
      if (url.pathname.startsWith("/v1/managed-publishing/")) {
        const reference = request.headers.get("x-pirate-admission") ?? "";
        const r = await retainedManagedRegistration(db, reference, trust);
        insist(r.admissionReference === reference, "managed_original_conflict", 409);
        const env = await scoped(r.scope.communityId, r);
        return await configuredPublishingAdmission(env).fetch(request);
      }
      const health = url.pathname === "/health" && request.method === "GET";
      insist(health || url.pathname.startsWith("/v1/owner-releases/"), "not_found", 404);
      const communityId = managedDigest(health ? request.headers.get("x-pirate-community")
        : object((await jsonBody(request.clone(), 256 * 1024)).authorization).communityId);
      return await worker.fetch(request as Parameters<typeof worker.fetch>[0], { ...runtime, ...await scoped(communityId),
        PAIRINGS_JSON: "[]", DIRECTORY_PROFILES_JSON: "[]", MANAGED_PUBLISHING_PROFILE: "managed-web2" });
    } catch (error) {
      return Response.json({ error: error instanceof CommunityError ? error.code : "managed_service_unavailable" },
        { status: error instanceof CommunityError ? error.status : 503, headers: { "cache-control": "no-store" } });
    }
  }
  async function queue(batch: MessageBatch<{ admissionId: string }>) {
    for (const message of batch.messages) {
      try {
        const admissionId = bytes32(message.body.admissionId);
        const row = await db
          .withSession("first-primary")
          .prepare("SELECT community_id FROM managed_admissions WHERE admission_id=?")
          .bind(admissionId)
          .first<{ community_id: string }>();
        insist(row, "managed_original_unavailable", 503);
        const scopedEnv = await scoped(managedDigest(row.community_id));
        await worker.queue(
          { ...batch, messages: [message] },
          {
            ...runtime,
            ...scopedEnv,
            PAIRINGS_JSON: "[]",
            DIRECTORY_PROFILES_JSON: "[]",
            MANAGED_PUBLISHING_PROFILE: "managed-web2",
          },
        );
      } catch {
        message.retry({ delaySeconds: 60 });
      }
    }
  }

  async function scheduled(_event: ScheduledController) {
    const row = await db
      .withSession("first-primary")
      .prepare("SELECT origin, epoch, restore_anchor_sha256 FROM managed_publishing_installation WHERE origin=?")
      .bind(origin)
      .first<{ origin: string; epoch: string; restore_anchor_sha256: string }>();
    insist(
      row !== null &&
        row.origin === origin &&
        row.epoch === journal.epoch &&
        row.restore_anchor_sha256 === journal.restoreAnchorSha256,
      "managed_service_origin_changed",
      503,
    );
    await recoverAdmissions(db, async (admissionId) => {
      await runtime.JOBS.send({ admissionId });
    });
  }

  return { fetch, queue, scheduled, provision, authorize };
}
