import { bytes32, canonical, hashJson, CommunityError, exact, insist, jsonBody, object } from "../packages/community/common.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import {
  claimOwnerWindow,
  ownerBudgetCeiling,
  ownerBudgetKey,
  ownerWindowCondition,
  requireOwnerGrantTime,
  verifyOwnerEarlySupersessionPermit,
} from "../packages/release/owner-grant.ts";
import { authenticatedManagedRegistration, authenticateManagedCredential, managedGrantScope, managedPrivatePracticeTarget, managedPublishingConfiguration,
  ManagedPublishingJournal, managedDigest, selectionFor, type ManagedPublishingConfiguration, type ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { readPinnedManagedCommunity } from "./shared-recognition-configuration.ts";
import type { ManagedEnv } from "./managed-moderation.ts";
import type { ReservationCondition } from "../packages/community/budgets.ts";
import type { GrantAttachmentObservation } from "../deploy/linux/web2-operator-inputs.ts";
import type { SignedRecord, TrustAnchor } from "../deploy/linux/installed-records.ts";

export interface ManagedPublishingAdmissionEnv {
  DB: D1Database;
  MANAGED_PUBLISHING_CONFIGURATION_JSON: string;
  SERVICE_CONFIGURATION_TRUST_JSON: string;
}
export function configuredPublishingAdmission(env: ManagedPublishingAdmissionEnv) {
  insist(typeof env.MANAGED_PUBLISHING_CONFIGURATION_JSON === "string" && env.MANAGED_PUBLISHING_CONFIGURATION_JSON.length <= 1024 * 1024 &&
    typeof env.SERVICE_CONFIGURATION_TRUST_JSON === "string" && env.SERVICE_CONFIGURATION_TRUST_JSON.length <= 8192,
    "managed_service_configuration_unavailable", 503);
  const trust: TrustAnchor = JSON.parse(env.SERVICE_CONFIGURATION_TRUST_JSON),
    input: ManagedPublishingConfiguration = JSON.parse(env.MANAGED_PUBLISHING_CONFIGURATION_JSON),
    config = managedPublishingConfiguration(input, trust), journal = new ManagedPublishingJournal(env.DB, config);
  const registration = (reference: string) => {
    const record = config.registrations.find(r => r.body.admissionReference === reference);
    insist(record, "managed_admission_unavailable", 403);
    return authenticatedManagedRegistration(record, trust);
  };
  function unchanged() {
    insist(canonical(JSON.parse(env.MANAGED_PUBLISHING_CONFIGURATION_JSON)) === canonical(config), "managed_configuration_changed", 409);
  }
  async function identity(r: ManagedPublishingRegistration) {
    unchanged();
    const selected = config.registrations.find(value => value.body.admissionReference === r.admissionReference);
    if (selected) insist(canonical(authenticatedManagedRegistration(selected, trust)) === canonical(r), "managed_original_conflict", 409);
    await journal.registration(r, false);
    // A retained prepare was written only after the real canonical observer.
    // Historical identity/readback must survive a current RPC outage. This is
    // retained service evidence, not a fresh claim about external chain state.
    const plan = parsePlan(r.registrationOriginal.plan);
    insist(hashJson(plan.config) === r.configurationSha256, "managed_original_conflict", 409);
    await journal.registration(r, false); unchanged(); return plan.config;
  }
  async function configuration(r: ManagedPublishingRegistration, initialSetup = false) {
    await identity(r);
    const c = await readPinnedManagedCommunity(r, {
      expectedLearningRecords: managedPrivatePracticeTarget(config, r.scope.communityId),
      initialSetup,
    });
    await journal.registration(r, false); unchanged(); return c;
  }
  async function current(r: ManagedPublishingRegistration, initialSetup = false) {
    insist(canonical(registration(r.admissionReference)) === canonical(r), "managed_original_conflict", 409);
    const c = await configuration(r, initialSetup);
    await journal.registration(r); requireOwnerGrantTime(r.grant); unchanged(); return c;
  }
  // Only the sole original may be prepared, attached and checked for
  // readiness on inclusion. Prior windows, replacements and every spending
  // boundary use current() with its safe default.
  async function setup(r: ManagedPublishingRegistration) {
    if (r.grant.earlySupersession) return current(r);
    const other = await env.DB.withSession("first-primary").prepare(
      "SELECT 1 FROM managed_publishing_registrations WHERE json_extract(record_json,'$.body.scope.communityId')=? AND admission_reference<>? LIMIT 1",
    ).bind(r.scope.communityId, r.admissionReference).first();
    return current(r, !other);
  }
  /** A retained prepare/reconcile is historical. Renewal needs the live observer
   * and one primary snapshot after it, including a positive registration row
   * even when the successor has no admission yet. This read never prepares. */
  async function renewal(r: ManagedPublishingRegistration, body: Record<string, unknown>,
    action: "renewal" | "renewal-attachment" | "renewal-attach") {
    exact(body, ["scope", "previousSelectionDigest", "selectionDigest", "previousRegistrationDigest", "registrationDigest"]);
    insist(canonical(managedGrantScope(body.scope)) === canonical(r.scope), "managed_scope_changed", 409);
    const previousDigest = managedDigest(body.previousSelectionDigest), digest = managedDigest(body.selectionDigest),
      previousRecord = managedDigest(body.previousRegistrationDigest),
      selected = config.registrations.find(value => value.body.admissionReference === r.admissionReference);
    insist(selected && hashJson(selected) === managedDigest(body.registrationDigest) &&
      digest === selectionFor(r).selectionDigest && previousDigest !== digest, "managed_original_conflict", 409);
    await current(r);

    const window = ownerWindowCondition(r.grant);
    const snapshot = await env.DB.withSession("first-primary").prepare(`SELECT
        p.admission_reference,p.record_json,p.state AS registration_state,
        a.admission_reference AS prepared_reference,a.original_id,a.selection_digest,a.selection_json,
        a.registration_json,a.state,a.attached_at
      FROM managed_publishing_registrations p
      JOIN managed_publishing_installation i ON i.origin=? AND i.epoch=? AND i.restore_anchor_sha256=?
      LEFT JOIN managed_publishing_admissions a ON a.admission_reference=p.admission_reference
      WHERE p.original_id=? AND ${window.clause} AND unixepoch()>=? AND unixepoch()<?
        AND NOT EXISTS(SELECT 1 FROM managed_publishing_admissions WHERE selection_digest=? AND admission_reference IS NOT ?)
      ORDER BY json_extract(p.record_json,'$.body.grant.validFrom')`)
      .bind(config.origin, config.journal.epoch, config.journal.restoreAnchorSha256, r.scope.enrollmentId,
        ...window.binds, r.grant.validFrom, r.grant.expiresAt, digest, r.admissionReference)
      .all<{ admission_reference: string; record_json: string; registration_state: string;
        prepared_reference: string | null; original_id: string | null; selection_digest: string | null;
        selection_json: string | null; registration_json: string | null; state: string | null; attached_at: number | null }>();
    const rows = snapshot.results;
    insist(snapshot.success && rows.length >= 2, "managed_renewal_unavailable", 503);
    // Provisioning appends strictly ordered windows (non-overlapping or
    // owner-signed early supersession). Require the immediate predecessor, so
    // an older attached selection cannot skip a rotation.
    let previousOriginal: ManagedPublishingRegistration | undefined;
    const observations: (GrantAttachmentObservation | null)[] = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      const signed: SignedRecord<ManagedPublishingRegistration> = JSON.parse(row.record_json);
      const original = authenticatedManagedRegistration(signed, trust), selection = selectionFor(original);
      const successor = index === rows.length - 1, predecessor = index === rows.length - 2;
      insist(row.admission_reference === original.admissionReference && original.serviceOrigin === config.origin &&
        canonical(original.scope) === canonical(r.scope) && original.configurationSha256 === r.configurationSha256 &&
        canonical(original.registrationOriginal) === canonical(r.registrationOriginal) &&
        row.registration_state === (successor ? "active" : "superseded"), "managed_original_conflict", 409);
      if (previousOriginal) {
        if (previousOriginal.grant.expiresAt > original.grant.validFrom) {
          insist(original.grant.earlySupersession, "owner_budget_window_overlap", 409);
          await verifyOwnerEarlySupersessionPermit(previousOriginal.grant, original.grant, {
            previousAdmissionReference: previousOriginal.admissionReference,
            successorAdmissionReference: original.admissionReference,
          });
        }
      }
      previousOriginal = original;
      if (successor) insist(canonical(signed) === canonical(selected), "managed_original_conflict", 409);
      if (predecessor) {
        insist(selection.selectionDigest === previousDigest && hashJson(signed) === previousRecord &&
          canonical(original.custody) === canonical(r.custody), "managed_original_conflict", 409);
        if (original.grant.expiresAt > r.grant.validFrom) {
          insist(config.disabledAdmissionReferences.includes(original.admissionReference), "managed_early_supersession_prior_not_disabled", 409);
        } else {
          insist(!config.disabledAdmissionReferences.includes(original.admissionReference), "managed_admission_revoked", 403);
        }
      }
      if (row.prepared_reference === null) {
        insist(!predecessor && !(successor && action !== "renewal"), "managed_original_unavailable", 503);
        observations.push(null);
        continue;
      }
      insist(row.original_id === r.scope.enrollmentId && row.selection_digest === selection.selectionDigest &&
        row.registration_json === canonical(original) && row.selection_json === canonical(selection),
        "managed_original_conflict", 409);
      const prepared = successor && row.state === "prepared" && row.attached_at === null;
      const attached = row.state === "attached" && row.attached_at !== null && Number.isSafeInteger(row.attached_at) &&
        row.attached_at >= original.grant.validFrom && row.attached_at < original.grant.expiresAt;
      insist(prepared || (attached && (!successor || action !== "renewal")), "managed_attachment_unknown", 503);
      observations.push({ selectionDigest: selection.selectionDigest, grantDigest: original.grant.sha256,
        admissionReference: original.admissionReference, state: prepared ? "absent" : "attached" });
    }
    unchanged();
    insist(canonical(JSON.parse(env.SERVICE_CONFIGURATION_TRUST_JSON)) === canonical(trust), "managed_configuration_changed", 409);
    requireOwnerGrantTime(r.grant);
    const previousAdmission = observations.at(-2), successorAdmission = observations.at(-1);
    insist(previousAdmission && successorAdmission !== undefined, "managed_renewal_unavailable", 503);
    if (action === "renewal-attach") {
      // Provisioning already claimed this window and all five ceilings.
      // Recheck them in the same statement as the only change. An interruption
      // cannot leave a new partial attachment or recreate a missing budget.
      insist(successorAdmission?.state === "absent", "managed_renewal_changed", 409);
      const prior = rows.at(-2)!, key = ownerBudgetKey(r.grant, "songs");
      const assets = ["songs", "pin_adds", "pin_bytes", "recognition_requests", "post_fee_wei"] as const;
      const result = await env.DB.prepare(`UPDATE managed_publishing_admissions
        SET state='attached', attached_at=unixepoch()
        WHERE original_id=? AND admission_reference=? AND selection_digest=?
          AND registration_json=? AND selection_json=? AND state='prepared' AND attached_at IS NULL
          AND unixepoch()>=? AND unixepoch()<? AND ${window.clause}
          AND EXISTS(SELECT 1 FROM managed_publishing_installation WHERE origin=? AND epoch=? AND restore_anchor_sha256=?)
          AND EXISTS(SELECT 1 FROM managed_publishing_registrations
            WHERE original_id=? AND admission_reference=? AND state='active' AND record_json=?)
          AND EXISTS(SELECT 1 FROM managed_publishing_registrations p JOIN managed_publishing_admissions a
            ON a.admission_reference=p.admission_reference AND a.original_id=p.original_id
            WHERE p.original_id=? AND p.admission_reference=? AND p.state='superseded' AND p.record_json=?
              AND a.selection_digest=? AND a.selection_json=? AND a.registration_json=? AND a.state='attached' AND a.attached_at=?)
          AND (SELECT count(*) FROM managed_publishing_registrations WHERE original_id=?)=?
          AND (SELECT count(*) FROM spending_budgets WHERE scope=? AND period=? AND
            (${assets.map(() => "(asset=? AND ceiling=?)").join(" OR ")}))=?`)
        .bind(r.scope.enrollmentId, r.admissionReference, digest, canonical(r), canonical(selectionFor(r)),
          r.grant.validFrom, r.grant.expiresAt, ...window.binds,
          config.origin, config.journal.epoch, config.journal.restoreAnchorSha256,
          r.scope.enrollmentId, r.admissionReference, canonical(selected),
          r.scope.enrollmentId, prior.admission_reference, prior.record_json, previousDigest,
          prior.selection_json, prior.registration_json, prior.attached_at, r.scope.enrollmentId, rows.length,
          key.scope, key.period, ...assets.flatMap(asset => [asset, ownerBudgetCeiling(r.grant, asset)]), assets.length)
        .run();
      insist(result.success && result.meta.changes === 1, "managed_renewal_changed", 409);
    }
    return { journal: config.journal, previousAdmission, currentSelectionDigest: digest, successorAdmission };
  }
  // W1 owns ManagedEnv.MANAGED_ADMISSION_GATE and its final shared definition.
  // This indexed type deliberately requires that exact join; no local substitute.
  function gate(r: ManagedPublishingRegistration): NonNullable<ManagedEnv["MANAGED_ADMISSION_GATE"]> {
    const original = structuredClone(r), digest = selectionFor(original).selectionDigest, revision = canonical(original),
      record = canonical(original);
    const grantIdentity = (grant: Readonly<ManagedPublishingRegistration["grant"]>) =>
      insist(canonical(grant) === canonical(original.grant), "managed_gate_grant_changed", 409);
    return {
      async reservationCondition(grant, operation): Promise<ReservationCondition> {
        grantIdentity(grant); managedDigest(operation.requestHash);
        insist(operation.operationId.length > 0 && operation.operationId.length <= 256 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(operation.operationId), "managed_gate_original_invalid", 409);
        await current(original);
        insist((await journal.observation(original, digest)).state === "attached", "managed_attachment_unavailable", 503);
        requireOwnerGrantTime(original.grant); unchanged();
        // The captured predicate can wait before reserveBudget commits. Fence
        // the exact original window with D1 time in that SAME transaction.
        return { clause: `EXISTS(SELECT 1 FROM managed_publishing_registrations r
          JOIN managed_publishing_admissions a ON a.admission_reference=r.admission_reference
          JOIN managed_publishing_installation i ON i.origin=?
          WHERE r.admission_reference=? AND json_extract(r.record_json,'$.body')=? AND r.state='active' AND a.state='attached'
          AND a.selection_digest=? AND a.registration_json=? AND i.epoch=? AND i.restore_anchor_sha256=?
          AND unixepoch()>=? AND unixepoch()<?)`,
          binds: [config.origin, original.admissionReference, record, digest, revision, config.journal.epoch, config.journal.restoreAnchorSha256,
            original.grant.validFrom, original.grant.expiresAt],
          code: "managed_admission_not_current" };
      },
      async beforeDispatch(grant, operation) {
        grantIdentity(grant); managedDigest(operation.requestHash);
        insist(operation.operationId.length > 0 && operation.operationId.length <= 256 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(operation.operationId), "managed_gate_original_invalid", 409);
        await current(original);
        insist((await journal.observation(original, digest)).state === "attached", "managed_attachment_unavailable", 503);
        await journal.registration(original); requireOwnerGrantTime(original.grant); unchanged();
      },
    };
  }
  /** The community's one active attached original and the live configuration
   * that proved it, so a caller needing both reads the Directory once. */
  async function attached(communityId: string, health = false) {
    const rows = await env.DB.withSession("first-primary").prepare(`SELECT r.record_json FROM managed_publishing_registrations r
      JOIN managed_publishing_admissions a ON a.admission_reference=r.admission_reference
      WHERE json_extract(r.record_json,'$.body.scope.communityId')=? AND r.state='active' AND a.state='attached' LIMIT 101`)
      .bind(communityId).all<{ record_json: string }>();
    insist(rows.results.length === 1, "managed_attachment_unavailable", 403);
    const signed: SignedRecord<ManagedPublishingRegistration> = JSON.parse(rows.results[0]!.record_json), registration = authenticatedManagedRegistration(signed, trust);
    const configuration = await (health ? setup : current)(registration), observation = await journal.observation(registration, selectionFor(registration).selectionDigest);
    insist(observation.state === "attached", "managed_attachment_unavailable", 503);
    return { registration, configuration, observation };
  }
  return { config, journal, registration, identity, configuration, current, gate, attached,
    async forCommunity(communityId: string, mode: "read" | "effect" = "effect", jobId?: string) {
      if (mode === "effect") return (await attached(communityId)).registration;
      const db = env.DB.withSession("first-primary");
      let reservation: { scope: string; period: string } | undefined;
      if (typeof jobId === "string" && jobId.length > 0 && jobId.length <= 128) {
        const reserved = await db.prepare(
          "SELECT scope,period FROM spending_reservations WHERE reservation_id=? AND asset='songs' LIMIT 2",
        ).bind(`owner-song:${jobId}`).all<{ scope: string; period: string }>();
        insist(reserved.success && reserved.results.length <= 1, "managed_original_conflict", 409);
        reservation = reserved.results[0];
      }
      // Filter before limiting. Two rows expose a duplicate budget key, two
      // active originals, or multiple retained originals with no active one.
      const query = `SELECT r.admission_reference,r.original_id,r.record_json,r.state FROM managed_publishing_registrations r
        JOIN managed_publishing_admissions a ON a.admission_reference=r.admission_reference
        WHERE json_extract(r.record_json,'$.body.scope.communityId')=? AND a.state='attached'`;
      const candidates = reservation
        ? db.prepare(`${query}
            AND 'owner:' || json_extract(r.record_json,'$.body.grant.communityId') || ':' ||
              json_extract(r.record_json,'$.body.grant.ownerWallet') || ':' || json_extract(r.record_json,'$.body.grant.policy.version')=?
            AND json_extract(r.record_json,'$.body.grant.validFrom') || '-' || json_extract(r.record_json,'$.body.grant.expiresAt')=?
            LIMIT 2`).bind(communityId, reservation.scope, reservation.period)
        : db.prepare(`${query} ORDER BY (r.state='active') DESC LIMIT 2`).bind(communityId);
      const rows = await candidates.all<{ admission_reference: string; original_id: string; record_json: string; state: string }>();
      const [first, second] = rows.results;
      insist(rows.success && first && (!second || (!reservation && first.state === "active" && second.state !== "active")),
        "managed_attachment_unavailable", 403);
      const selected = authenticatedManagedRegistration(JSON.parse(first.record_json), trust);
      insist(selected.scope.communityId === communityId && selected.serviceOrigin === config.origin &&
        selected.admissionReference === first.admission_reference && selected.scope.enrollmentId === first.original_id,
        "managed_original_conflict", 409);
      if (reservation) {
        const key = ownerBudgetKey(selected.grant, "songs");
        insist(key.scope === reservation.scope && key.period === reservation.period, "managed_attachment_unavailable", 403);
      }
      await identity(selected);
      insist((await journal.observation(selected, selectionFor(selected).selectionDigest)).state === "attached", "managed_attachment_unavailable", 503);
      return selected;
    },
    async fetch(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url), action = url.pathname.slice("/v1/managed-publishing/".length);
        insist(url.origin === config.origin && !url.search && request.method === "POST" &&
          url.pathname === "/v1/managed-publishing/" + action && ["prepare", "attach", "reconcile", "renewal", "renewal-attachment", "renewal-attach"].includes(action), "not_found", 404);
        const reference = request.headers.get("x-pirate-admission") ?? "",
          r = await retainedManagedRegistration(env.DB, reference, trust);
        authenticateManagedCredential(request, r);
        await journal.registration(r, false);
        const body = await jsonBody(request, 32 * 1024);
        if (action === "renewal-attach") {
          insist(reference === r.admissionReference, "managed_original_conflict", 409);
          const { journal: expected, ...requestBody } = body;
          insist(canonical(object(expected)) === canonical(config.journal), "managed_renewal_changed", 409);
          await renewal(r, requestBody, action);
          const after = await renewal(r, requestBody, "renewal-attachment");
          insist(after.successorAdmission?.state === "attached", "managed_attachment_unknown", 503);
          return Response.json(after.successorAdmission, { headers: { "cache-control": "no-store" } });
        }
        if (action === "renewal" || action === "renewal-attachment") {
          insist(reference === r.admissionReference, "managed_original_conflict", 409);
          return Response.json(await renewal(r, body, action), { headers: { "cache-control": "no-store" } });
        }
        if (action === "prepare") {
          exact(body, ["scope"]);
          // The request may identify an original; only the signed server record selects it.
          const scope = managedGrantScope(body.scope);
          insist(canonical(scope) === canonical(r.scope), "managed_scope_changed", 409);
          const retained = await journal.retainedSelection(r);
          if (retained) { await identity(r); return Response.json(retained, { headers: { "cache-control": "no-store" } }); }
          await setup(r);
          const selection = await journal.prepare(r);
          await setup(r);
          return Response.json(selection, { headers: { "cache-control": "no-store" } });
        }
        exact(body, ["selectionDigest"]); const digest = managedDigest(body.selectionDigest);
        insist(digest === selectionFor(r).selectionDigest, "managed_selection_changed", 409);
        if (action === "reconcile") {
          // Past acknowledgements remain evidence after expiry/revocation. They
          // do not authorize new work or imply application-side attachment.
          await identity(r);
          return Response.json(await journal.observation(r, digest), { headers: { "cache-control": "no-store" } });
        }
        const past = await journal.observation(r, digest);
        if (past.state === "attached") { await identity(r); return Response.json(past, { headers: { "cache-control": "no-store" } }); }
        insist(!r.grant.earlySupersession, "managed_renewal_attach_required", 409);
        await setup(r);
        if (past.state === "unknown") return Response.json(past, { headers: { "cache-control": "no-store" } });
        await journal.beginAttach(r, digest);
        await setup(r);
        await claimOwnerWindow(env.DB, r.grant);
        await setup(r);
        const observation = await journal.finishAttach(r, digest, Math.floor(Date.now() / 1000));
        await setup(r);
        return Response.json(observation, { headers: { "cache-control": "no-store" } });
      } catch (error) {
        return Response.json({ error: error instanceof CommunityError ? error.code : "managed_service_unavailable" }, {
          status: error instanceof CommunityError ? error.status : 503, headers: { "cache-control": "no-store" },
        });
      }
    },
  };
}
/** Retrieve a retained original using a configured issuer, never trust its hash
 * as authentication. Used by controlled provisioning/reconciliation tools. */
export async function retainedManagedRegistration(db: D1Database, reference: string, trust: TrustAnchor) {
  const row = await db.withSession("first-primary").prepare("SELECT record_json FROM managed_publishing_registrations WHERE admission_reference=?")
    .bind(reference).first<{ record_json: string }>();
  insist(row, "managed_original_unavailable", 503);
  const record: SignedRecord<ManagedPublishingRegistration> = JSON.parse(row.record_json);
  return authenticatedManagedRegistration(record, trust);
}
