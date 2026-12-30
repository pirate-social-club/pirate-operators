import { ORIGINAL_UNRESOLVED } from "../packages/recognition/reservation-receipt.ts";
import { requireAuthorizedOwner, requireOwnerIdentity, type OwnerAuthorization } from "../packages/community/owner-authorization.ts";
import type { ReservationCondition } from "../packages/community/budgets.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { ownerAuthorizationRecord } from "../packages/community/owner-authorization-typed-data.ts";
import type { OwnerVerification } from "../packages/community/owner-authorization-verifier.ts";
import { catalogOwner } from "../packages/community/owner-policy.ts";
import { catalogPublication, type CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { reservationReceipt } from "../packages/recognition/reservation-receipt.ts";
import {
  canonicalPosting,
  canonicalPublication,
  readCanonicalIntent,
  sharedIntentAuthority,
  type IntentAuthority,
} from "../packages/recognition/canonical-intent.ts";
import { requireExecutionProfile } from "../packages/community/publication-profile.ts";
import { requireStems } from "../packages/community/stems.ts";
import {
  canonical,
  hashJson,
  insist,
  object,
} from "../packages/community/common.ts";
import {
  publicationInput,
  type PublicationInput,
} from "../packages/community/publication-input.ts";
import type { ManagedClient } from "../packages/community/managed-client.ts";
import {
  executeAdmission,
  reconcileAdmission,
  validateAdmissionResult,
  resumeAdmissionProcessing,
} from "../packages/community/publication-admission.ts";
import {
  releasePin,
  releaseRegistration,
  validateReleaseResult,
  validateRetainedPin,
  type ReleasePorts,
} from "../packages/community/publication-release.ts";
import {
  reconcilePosting,
  validatePosting,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import { preparePostingWithReserve } from "./posting-gas-reserve.ts";
import { executePostingAndLook, type ReceiptPause } from "./posting-receipt.ts";
import type {
  ExternalOperation,
  PublicationJob,
  PublicationStep,
} from "../packages/community/publication-store.ts";
import { activeAdmissionOperation } from "../packages/community/publication-store.ts";
import { preparedOperation, STORAGE_REPLACED } from "../packages/community/publication.ts";
import { originalOperationId } from "../packages/recognition/intent.ts";
import { ownerBudgetKey, settleOwnerBudget } from "../packages/release/owner-grant.ts";
import type {
  PublicationDriver,
  OperationResult,
  Reconciliation,
} from "../packages/community/publication.ts";

export interface FirstSongDriverPorts {
  db: D1Database;
  media: R2Bucket;
  managed: ManagedClient;
  release: ReleasePorts;
  posting: PostingPorts;
  acrEndpoint: string;
  checkServices(): Promise<void>;
  /** Controller-signed owner authorization; required under the unregistered owner policy. */
  ownerAuthorization?: unknown;
  ownerVerification?: OwnerVerification;
  liveTransport?: import("./community-live-transport.ts").LiveMediaTransport;
  catalog?: CatalogPublicationPorts;
  clock?: import("../packages/community/publication.ts").PublicationClock;
  /** Waits between looks for the receipt of a post just sent. */
  receiptPause?: ReceiptPause;
  /** Per-step timing; defaults to one JSON line on console.info. */
  postTiming?: import("./post-timing.ts").PostTimingSink;
}
const roleFor = (step: PublicationStep) =>
  step === "pin_audio"
    ? "audio"
    : step === "pin_lyrics"
      ? "lyrics"
      : "post_manifest";
function requestValue(
  input: PublicationInput,
  step: PublicationStep,
  grantHash: string,
  serviceOrigin: string,
) {
  const base = {
    schema: "pirate.first-song-publication-request/1",
    grantHash,
    serviceOrigin,
    step,
    inputHash: input.job.input_hash,
    context: input.context,
  };
  if (step !== "publication") return base;
  const pin = object(object(input.progress.pin_manifest).pin);
  return {
    ...base,
    publication: {
      communityId: input.context.lyrics.communityId,
      postId: input.context.postId,
      authorId: input.context.authorId,
      configurationRevision: input.authority.configurationRevision,
      manifestSha256: pin.sha256,
      manifestURI: pin.uri,
    },
  };
}
function confirmed(result: Reconciliation): OperationResult {
  insist(
    result.kind !== "absent" && result.kind !== "unknown",
    "release_result_pending",
    503,
  );
  return result;
}
function pinResult(value: unknown): OperationResult {
  const v = object(value),
    pin = object(v.pin);
  return { kind: "confirmed", providerId: String(pin.uri), value: v };
}
/** Owner jobs bind the owner scope and window so a replacement grant replays. */
const releaseBinding = (ports: FirstSongDriverPorts) => {
  const grant = ports.release.ownerGrant;
  if (!grant) return ports.release.grantHash;
  const key = ownerBudgetKey(grant, "songs");
  return hashJson({ ownerScope: key.scope, ownerWindow: key.period });
};
/** Proves a confirmed publication transaction was mined within the original
 * owner authorization and budget grant window before allowing catalog_confirm
 * settlement after window expiry. */
export async function verifyMinedCatalogConfirmWithinOwnerWindow(input: {
  catalog: CatalogPublicationPorts;
  jobId: string;
  owner: { validFrom: number; expiresAt: number };
  grant: { validFrom: number; expiresAt: number };
}): Promise<void> {
  const windowStart = Math.max(input.owner.validFrom, input.grant.validFrom);
  const windowEnd = Math.min(input.owner.expiresAt, input.grant.expiresAt);
  insist(windowStart < windowEnd, "owner_authorization_outside_window", 403);
  const attempt = sharedIntentAuthority(input.catalog);
  const obligation = await catalogObligation(attempt.db, input.jobId);
  insist(obligation.posting_json, "owner_authorization_outside_window", 403);
  const { intent } = await readCanonicalIntent(attempt, input.jobId);
  const posting = await canonicalPosting(
    attempt,
    intent,
    JSON.parse(obligation.posting_json),
  );
  const publication = await canonicalPublication(attempt, intent, posting);
  const pubOp = await attempt.db
    .withSession("first-primary")
    .prepare(
      "SELECT result_json FROM external_operations WHERE operation_id=? AND job_id=? AND step='publication' AND status='confirmed'",
    )
    .bind(posting.operationId, input.jobId)
    .first<{ result_json: string | null }>();
  insist(pubOp?.result_json, "owner_authorization_outside_window", 403);
  const receipt = object(JSON.parse(pubOp.result_json));
  insist(
    hashJson(receipt) === publication.publicationEvidenceSha256 &&
      typeof receipt.blockNumber === "string" &&
      /^\d+$/.test(receipt.blockNumber) &&
      typeof receipt.blockHash === "string",
    "owner_authorization_outside_window",
    403,
  );
  const expectedBlockNumber = BigInt(receipt.blockNumber);
  const block = await attempt.posting.client.getBlock({
    blockNumber: expectedBlockNumber,
  });
  insist(
    block.number === expectedBlockNumber &&
      block.hash === receipt.blockHash &&
      typeof block.timestamp === "bigint" &&
      block.timestamp >= 0n &&
      block.timestamp <= BigInt(Number.MAX_SAFE_INTEGER),
    "owner_authorization_outside_window",
    403,
  );
  const minedAt = Number(block.timestamp);
  insist(
    minedAt >= windowStart && minedAt < windowEnd,
    "owner_authorization_outside_window",
    403,
  );
}
/** Whether the catalogue has already committed this song to this very post, and
 * the network has moved the post to another block since. The service compares the
 * block too and would refuse it, so its signed answer, which the site verified
 * and kept, stands. The new receipt was read from the chain before (replaced-posts.ts). */
async function keptCatalogCommit(db: D1Database, jobId: string, result: OperationResult) {
  const post = await db
    .withSession("first-primary")
    .prepare("SELECT operation_id,prepared_json,result_json FROM external_operations WHERE job_id=? AND step='publication' AND status='confirmed'")
    .bind(jobId)
    .first<{ operation_id: string; prepared_json: string; result_json: string }>();
  if (!post) return false;
  const kept = await catalogObligation(db, jobId);
  if (kept.state !== "complete" || !kept.posting_json || !kept.promotion_receipt_json ||
    kept.chain_receipt_json === post.result_json) return false;
  const posting = object(JSON.parse(kept.posting_json)),
    { replay } = JSON.parse(post.prepared_json) as { replay: { transactionHash?: string } },
    receipt = reservationReceipt(object(JSON.parse(kept.promotion_receipt_json)).payload);
  return posting.operationId === post.operation_id && posting.transactionHash === replay.transactionHash &&
    receipt.state === "committed" && receipt.postingSha256 === hashJson(posting) &&
    receipt.reservationId === kept.reservation_id && receipt.intentSha256 === kept.intent_sha256 &&
    result.value.reservationId === receipt.reservationId && result.value.intentSha256 === receipt.intentSha256 &&
    result.value.recordingId === receipt.recordingId && result.value.publicationSha256 === receipt.publicationSha256;
}
/** Limits a new owner reservation to the window both owner records allow. */
export function ownerSpendingCondition(
  owner: { validFrom: number; expiresAt: number },
  grant: { validFrom: number; expiresAt: number },
): ReservationCondition {
  return {
    clause: "unixepoch()>=? AND unixepoch()<?",
    binds: [Math.max(owner.validFrom, grant.validFrom), Math.min(owner.expiresAt, grant.expiresAt)],
    code: "owner_authorization_outside_window",
  };
}
/** What one queue delivery read from the Directory before it started. */
export interface DeliveryOpening {
  readonly configuration: CommunityConfig;
}
/** The delivery's opening proof: its own Directory read and one check of the
 * owner's signature against it. Steps that only observe, plan or sign locally
 * may rest on it. It lives in this driver, so it ends with the delivery.
 *
 * It is offered only where every effect still ends in a live Directory read of
 * its own. That needs the authorization that is checked on chain, and a
 * broadcast that proves it. Other jobs prove authority as often as before. */
function openingAuthority(ports: FirstSongDriverPorts, opening: DeliveryOpening | undefined) {
  const verification = ports.ownerVerification, grant = ports.release.ownerGrant;
  if (!opening || !verification || !grant || !ports.posting.beforeBroadcast) return null;
  const config = opening.configuration;
  const record = ownerAuthorizationRecord(ports.ownerAuthorization);
  if (record.authorization.schema !== "pirate.owner-publishing-authorization/2" ||
    canonical(config) !== canonical(ports.managed.configuration)) return null;
  let owner: Promise<OwnerAuthorization> | undefined;
  return {
    config,
    async prove(): Promise<IntentAuthority> {
      const attempt = owner ??= requireOwnerIdentity(record, config, grant.ownerWallet,
        { ...verification, currentConfiguration: async () => config });
      // A failure is reported to whoever asked and never remembered.
      attempt.catch(() => { if (owner === attempt) owner = undefined; });
      return { config, ownerRecord: canonical(record), owner: await attempt };
    },
  };
}
export function firstSongDriver(
  ports: FirstSongDriverPorts,
  opening?: DeliveryOpening,
): PublicationDriver {
  let openingView: ReturnType<typeof openingAuthority> | undefined;
  const opened = () => openingView === undefined ? (openingView = openingAuthority(ports, opening)) : openingView;
  // One leased step proves authority at most once for its catalog intent; the
  // last check before each reservation request that may change state is new.
  let catalogAttempt: { lease: string | null | undefined; operation: string; ports: CatalogPublicationPorts } | undefined;
  const catalogStep = async (operation: ExternalOperation, job: PublicationJob | undefined) => {
    insist(ports.catalog, "recognition_runtime_unconfigured", 503);
    const lease = job?.lease_token;
    if (!lease || catalogAttempt?.lease !== lease || catalogAttempt.operation !== operation.operation_id)
      catalogAttempt = { lease, operation: operation.operation_id,
        ports: sharedIntentAuthority(ports.catalog, await opened()?.prove()) };
    return catalogPublication(ports.catalog, operation, lease, catalogAttempt.ports);
  };
  // Reads that only decide whether a leased step may begin are made once per
  // lease: preparing and executing a step, or two pins side by side, ask the
  // same question moments apart. Every effect still proves its owner itself.
  const onceUnderLease = <T, A extends unknown[]>(read: (...args: A) => Promise<T>) => {
    let held: { lease: string; result: Promise<T> } | undefined;
    return (job: PublicationJob | undefined, ...args: A): Promise<T> => {
      const lease = job?.lease_token;
      if (!lease) return read(...args);
      if (held?.lease !== lease) {
        const opened = { lease, result: read(...args) };
        held = opened;
        // A failure is reported to whoever asked and never remembered.
        opened.result.catch(() => { if (held === opened) held = undefined; });
      }
      return held.result;
    };
  };
  const servicesReady = onceUnderLease(() => ports.checkServices());
  const ownerOnce = onceUnderLease(() => authorizeOwner());
  const ownerReady = (job: PublicationJob | undefined) => opened() ? ownerForPlanning() : ownerOnce(job);
  const sharesReadiness = (step: PublicationStep) => step.startsWith("pin_") || step.startsWith("catalog_") ||
    (step === "publication" && !!opened());
  /** For steps that send nothing themselves. The clock is read every time. */
  async function ownerForPlanning() {
    const held = opened();
    if (!held) return authorizeOwner();
    const { owner } = await held.prove(), now = ports.ownerVerification!.now();
    insist(now >= owner.validFrom && now < owner.expiresAt, "owner_authorization_outside_window", 403);
    return owner;
  }
  /** Building and checking a posting rests on the opening read. Its broadcast
   * is preceded by beforeBroadcast, which never does. */
  function plannedPosting(): PostingPorts {
    const held = opened(), grant = ports.release.ownerGrant;
    if (!held || !grant) return ports.posting;
    return { ...ports.posting, currentConfiguration: async () => held.config,
      ownerReservationCondition: async () => ownerSpendingCondition((await ownerForPlanning())!, grant) };
  }
  async function authorizeOwner() {
    if (!ports.release.ownerGrant) return;
    return requireAuthorizedOwner(ports.ownerAuthorization, ports.managed.configuration,
      ports.release.ownerGrant.ownerWallet, undefined, ports.ownerVerification);
  }
  async function authorizeExpiredCatalogConfirm(operation: ExternalOperation) {
    if (!ports.release.ownerGrant) return false;
    const now = ports.ownerVerification?.now() ?? Math.floor(Date.now() / 1000);
    let authExpiresAt = ports.release.ownerGrant.expiresAt;
    try {
      authExpiresAt = ownerAuthorizationRecord(ports.ownerAuthorization).authorization.expiresAt;
    } catch {
      return false;
    }
    const windowEnd = Math.min(authExpiresAt, ports.release.ownerGrant.expiresAt);
    if (now < windowEnd) return false;
    const owner = await requireOwnerIdentity(
      ports.ownerAuthorization,
      ports.managed.configuration,
      ports.release.ownerGrant.ownerWallet,
      ports.ownerVerification,
    );
    const attestedWindowEnd = Math.min(owner.expiresAt, ports.release.ownerGrant.expiresAt);
    insist(now >= attestedWindowEnd, "owner_authorization_outside_window", 403);
    insist(ports.catalog, "recognition_runtime_unconfigured", 503);
    await verifyMinedCatalogConfirmWithinOwnerWindow({
      catalog: ports.catalog,
      jobId: operation.job_id,
      owner,
      grant: ports.release.ownerGrant,
    });
    return true;
  }
  const load = async (operation: ExternalOperation) => {
    const input = await publicationInput(
      ports.db,
      ports.media,
      operation.job_id,
      ports.managed.configuration,
    );
    requireExecutionProfile(input.authority, ports);
    if (operation.step !== "admission")
      await requireStems(ports.db, ports.media, input.row.submission_id);
    insist(
      operation.request_hash ===
        hashJson(
          requestValue(
            input,
            operation.step,
            releaseBinding(ports),
            operation.step.startsWith("pin_") ? ports.release.client.origin : ports.managed.origin,
          ),
        ) &&
        canonical(JSON.parse(operation.request_json)) ===
          canonical(
            requestValue(
              input,
              operation.step,
              releaseBinding(ports),
              operation.step.startsWith("pin_") ? ports.release.client.origin : ports.managed.origin,
            ),
          ),
      "publication_operation_input_changed",
      503,
    );
    return input;
  };
  const validateMedia = async (input: PublicationInput) => {
    // Owner jobs have no registration step or receipt to replay.
    if (!ports.release.ownerGrant) {
      const registration = object(input.progress.registration),
        receipt = object(registration.receipt);
      await validateReleaseResult(input, ports.release, "registration", {
        kind: "confirmed",
        providerId: String(receipt.transactionHash),
        value: registration,
      });
    }
    await Promise.all((["pin_audio", "pin_lyrics", "pin_manifest"] as const).map((step) =>
      validateReleaseResult(
        input,
        ports.release,
        step,
        pinResult(input.progress[step]),
      )));
  };
  // Pinned bytes are named by their own digest, so bytes proved public while
  // preparing a posting need no second download to broadcast it.
  const mediaPublic = onceUnderLease(validateMedia);
  /** Signed answers this delivery has just received and checked: a "ready"
   * status, or the reply to the commit it sent itself. The key is the answer
   * itself: a result read back from the journal is never here. */
  const justAnswered = new WeakMap<object, string>();
  /** Files an identified song may store while its catalog entry is still open.
   * Only a community's own pinner takes them so early, on its own proof. */
  const unstoredFiles = async (jobId: string): Promise<PublicationStep[]> => {
    if (!ports.release.communityStorage || !ports.release.ownerGrant) return [];
    const { results } = await ports.db.withSession("first-primary")
      .prepare("SELECT step FROM external_operations WHERE job_id=? AND status IN ('confirmed','failed')")
      .bind(jobId).all<{ step: string }>();
    return (["pin_audio", "pin_lyrics", "pin_manifest"] as const)
      .filter((step) => !results.some((row) => row.step === step));
  };
  const askedUnder = (operation: ExternalOperation, job: PublicationJob | undefined) =>
    job?.lease_token ? `${job.lease_token}:${operation.operation_id}` : null;
  return {
    async request(job: PublicationJob, step: PublicationStep) {
      const input = await publicationInput(
        ports.db,
        ports.media,
        job.job_id,
        ports.managed.configuration,
      );
      requireExecutionProfile(input.authority, ports);
      if (step !== "admission")
        await requireStems(ports.db, ports.media, input.row.submission_id);
      if(ports.release.ownerGrant) {
        const original=(await opened()?.prove())?.owner ??
          await requireOwnerIdentity(ports.ownerAuthorization,ports.managed.configuration,ports.release.ownerGrant.ownerWallet,ports.ownerVerification);
        insist(Math.floor(input.createdAt/1000)>=original.validFrom&&Math.floor(input.createdAt/1000)<original.expiresAt,"publication_original_owner_window_changed",403);
      }
      return requestValue(
        input,
        step,
        releaseBinding(ports),
        step.startsWith("pin_") ? ports.release.client.origin : ports.managed.origin,
      );
    },
    /** Lyrics and audio are sealed together and neither pin reads the other's
     * result. An owner song's manifest names both by addresses that follow from
     * their bytes, so it waits for neither. A registered song's manifest names
     * its registration and stays last. */
    companions(step) {
      if (step !== "pin_audio") return [];
      return ports.release.ownerGrant ? ["pin_lyrics", "pin_manifest"] : ["pin_lyrics"];
    },
    async prepare(operation,job) {
      const input = await load(operation);
      const settledAfterExpiry =
        operation.step === "catalog_confirm" &&
        (await authorizeExpiredCatalogConfirm(operation));
      if (!settledAfterExpiry) {
        if (sharesReadiness(operation.step)) {
          await servicesReady(job);
          await ownerReady(job);
        } else {
          await ports.checkServices();
          await authorizeOwner();
        }
      }
      if (operation.step === "catalog_reserve" || operation.step === "catalog_confirm") {
        insist(ports.catalog, "recognition_runtime_unconfigured",503);
        return {replay:{kind:"provider_idempotency",provider:"pirate-recognition-reservation/1",key:operation.operation_id},payload:{intentHash:input.job.input_hash}};
      }
      if (operation.step === "publication") {
        try {
          await mediaPublic(job, input);
        } catch (error) {
          // The files cannot be read. If their bucket is gone, they never will be.
          const asked = ports.release.communityStorage && ports.release.ownerGrant &&
            await releasePin(input, ports.release, "audio", "reconcile").catch(() => null);
          insist(!asked || asked.kind !== "rejected", STORAGE_REPLACED, 409);
          throw error;
        }
        await ownerForPlanning();
        return preparePostingWithReserve(operation, { ...plannedPosting(), transport: ports.release.ipfs });
      }
      return {
        replay: {
          kind: "provider_idempotency",
          provider:
            operation.step === "admission"
              ? "pirate-managed-admission/1"
              : "pirate-managed-release/1",
          key: operation.operation_id,
        },
        payload: { grantHash: releaseBinding(ports) },
      };
    },
    async execute(operation,job) {
      const input = await load(operation);
      const settledAfterExpiry =
        operation.step === "catalog_confirm" &&
        (await authorizeExpiredCatalogConfirm(operation));
      if (!settledAfterExpiry) {
        if (sharesReadiness(operation.step)) await servicesReady(job);
        else await ports.checkServices();
        // Catalog requests and the broadcast are proved where they are sent.
        // Anything else leaves this host next, so it is proved here.
        if (operation.step.startsWith("catalog_") || operation.step === "publication") await ownerForPlanning();
        else await authorizeOwner();
      }
      if (operation.step === "catalog_reserve" || operation.step === "catalog_confirm") {
        const c=await catalogStep(operation,job);
        if (operation.step === "catalog_reserve") return confirmed(await c.reserve("execute"));
        const answer = confirmed(await c.commit("execute")), under = askedUnder(operation, job);
        if (answer.kind === "confirmed" && under) justAnswered.set(answer, under);
        return answer;
      }
      if (operation.step === "admission")
        return executeAdmission(
          ports.db,
          input,
          ports.managed,
          ports.acrEndpoint,
        );
      if (operation.step === "registration")
        return confirmed(
          await releaseRegistration(input, ports.release, "execute"),
        );
      if (operation.step === "publication") {
        await mediaPublic(job, input);
        const owner=await ownerForPlanning();
        const beforeBroadcast=async()=>{
          // A new proof on every path, after the last remote work and with only
          // local lease and nonce checks between it and the send.
          if(ports.posting.beforeBroadcast)await ports.posting.beforeBroadcast(operation);
          else await authorizeOwner();
          if(!owner)return;
          insist(job?.lease_token,"publication_lease_lost",409);
          const held=await ports.db.withSession("first-primary").prepare(`SELECT e.request_hash,e.prepared_json FROM external_operations e
            JOIN publication_jobs j ON j.job_id=e.job_id WHERE e.operation_id=? AND e.job_id=? AND j.phase='publication'
            AND j.lease_token=? AND j.lease_until>? AND e.status IN ('running','uncertain')`)
            .bind(operation.operation_id,operation.job_id,job.lease_token,Date.now()).first<{request_hash:string;prepared_json:string|null}>();
          insist(held?.request_hash===operation.request_hash&&held.prepared_json===operation.prepared_json,"publication_lease_lost",409);
          const now=ports.ownerVerification?.now() ?? Math.floor(Date.now()/1000);
          insist(now>=owner.validFrom&&now<owner.expiresAt,"owner_authorization_outside_window",403);
        };
        if (catalogOwner(ports.managed.configuration.policies.admission)) {
          insist(ports.catalog,"recognition_runtime_unconfigured",503);
          return executePostingAndLook(operation,{...plannedPosting(),beforeBroadcast,catalogBeforeBroadcast:async()=>{await (await catalogStep(operation,job)).bind();}},ports.receiptPause);
        }
        return executePostingAndLook(operation, {...plannedPosting(),beforeBroadcast}, ports.receiptPause);
      }
      return confirmed(
        await releasePin(
          input,
          ports.release,
          roleFor(operation.step),
          "execute",
        ),
      );
    },
    async reconcile(operation,job) {
      const input = await load(operation);
      if (operation.step === "catalog_confirm")
        await authorizeExpiredCatalogConfirm(operation);
      if (operation.step === "catalog_reserve" || operation.step === "catalog_confirm") {
        const c=await catalogStep(operation,job);
        if (operation.step === "catalog_confirm") return c.commit("reconcile");
        const open = await unstoredFiles(operation.job_id),
          { identified, ...answer } = await c.reserve("reconcile", open.length > 0), under = askedUnder(operation, job);
        if (answer.kind === "unknown" && identified && open.length) return { ...answer, meanwhile: open };
        if (answer.kind === "confirmed" && under) justAnswered.set(answer, under);
        return answer;
      }
      if (operation.step === "admission")
        return reconcileAdmission(input, ports.managed, ports.acrEndpoint);
      if (operation.step === "registration")
        return releaseRegistration(input, ports.release, "reconcile");
      if (operation.step === "publication")
        return reconcilePosting(operation, ports.posting);
      return releasePin(
        input,
        ports.release,
        roleFor(operation.step),
        "reconcile",
      );
    },
    async validate(operation, result,job) {
      const input = await load(operation);
      if (operation.step === "catalog_confirm" && await keptCatalogCommit(ports.db, operation.job_id, result)) return;
      if (operation.step === "catalog_confirm")
        await authorizeExpiredCatalogConfirm(operation);
      if (operation.step === "catalog_reserve" || operation.step === "catalog_confirm") {
        // Asking the same question again, with nothing in between, proves nothing
        // more, and neither does asking after a commit that was just answered.
        // Anything else is asked for anew, also a commit found only by asking.
        const under = askedUnder(operation, job);
        let fresh: Reconciliation;
        if (under && justAnswered.get(result) === under) {
          justAnswered.delete(result);
          fresh = result;
        } else {
          const c=await catalogStep(operation,job);
          fresh=await (operation.step === "catalog_reserve" ? c.reserve("reconcile") : c.commit("reconcile"));
        }
        insist(canonical(fresh)===canonical(result),"catalog_receipt_changed",503);
        if (operation.step === "catalog_reserve" && (fresh.kind === "confirmed" || fresh.kind === "rejected")) {
          // Only a reverified original decision proves that the lookup ran.
          // Reconcile its existing charge even after expiry. Never reserve here.
          const grant = ports.release.ownerGrant;
          insist(grant && typeof fresh.value.reservationId === "string", "recognition_grant_window_unavailable", 503);
          const id = originalOperationId(fresh.value.reservationId);
          const key = ownerBudgetKey(grant, "recognition_requests");
          const charge = await ports.db.withSession("first-primary").prepare(
            "SELECT request_hash,amount FROM spending_reservations WHERE reservation_id=? AND scope=? AND period=? AND asset=?",
          ).bind(id, key.scope, key.period, key.asset).first<{request_hash: string; amount: string}>();
          // A song that was cancelled before its lookup was never charged.
          if (!charge && fresh.kind === "rejected" && fresh.code === ORIGINAL_UNRESOLVED) return;
          insist(charge?.request_hash === fresh.value.intentSha256 && charge?.amount === "1", "reservation_conflict", 409);
          await settleOwnerBudget(ports.db, grant, "recognition_requests", id, "1");
        }
        return;
      }
      if (operation.step === "admission")
        return validateAdmissionResult(
          input,
          ports.managed,
          ports.acrEndpoint,
          result,
        );
      if (operation.step === "publication")
        return validatePosting(operation, ports.posting, result);
      // A registered song still reads its files back here: its registration
      // names them on another chain before any posting is prepared.
      if (ports.release.ownerGrant && operation.step !== "registration")
        return validateRetainedPin(input, ports.release, operation.step, result);
      return validateReleaseResult(
        input,
        ports.release,
        operation.step,
        result,
      );
    },
  };
}

/** Used by the authenticated resume route and the owned cron/queue wakeup.
 * This continuation is distinct from the driver's read-only reconcile method. */
export async function resumeFirstSongAdmission(
  ports: FirstSongDriverPorts,
  jobId: string,
) {
  const input = await publicationInput(
    ports.db,
    ports.media,
    jobId,
    ports.managed.configuration,
  );
  requireExecutionProfile(input.authority, ports);
  if (
    input.job.phase !== "uncertain" ||
    input.progress.resumePhase !== "admission"
  )
    return false;
  const operation = await activeAdmissionOperation(ports.db, jobId);
  insist(
    operation &&
      (operation.status === "running" || operation.status === "uncertain") &&
      operation.request_hash ===
        hashJson(
          requestValue(
            input,
            "admission",
            releaseBinding(ports),
            ports.managed.origin,
          ),
        ),
    "admission_resume_intent_changed",
    409,
  );
  const preparation = preparedOperation(operation);
  insist(
    preparation.replay.kind === "provider_idempotency" &&
      preparation.replay.key === operation.operation_id,
    "admission_resume_not_idempotent",
    503,
  );
  // Observe the immutable original before asking for NEW processing authority.
  // A lost completed reply needs neither a new window nor provider dispatch.
  const observation=await reconcileAdmission(input,ports.managed,ports.acrEndpoint);
  if(observation.kind!=="unknown"&&observation.kind!=="absent")return false;
  if(ports.release.ownerGrant) {
    const owner=await requireOwnerIdentity(ports.ownerAuthorization,ports.managed.configuration,ports.release.ownerGrant.ownerWallet,ports.ownerVerification);
    const now=ports.ownerVerification?.now() ?? Math.floor(Date.now()/1000);
    if(now<owner.validFrom||now>=owner.expiresAt)return false;
  }
  await ports.checkServices();
  const proof = {
    schema: "pirate.admission-resume-intent/1",
    operationId: operation.operation_id,
    admissionId: input.context.admissionId,
    requestHash: operation.request_hash,
    serviceOrigin: ports.managed.origin,
  };
  await ports.db
    .prepare(
      "INSERT INTO external_operation_reconciliations(operation_id,proof_sha256,proof_json,observed_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
    )
    .bind(operation.operation_id, hashJson(proof), canonical(proof), Date.now())
    .run();
  if(ports.release.ownerGrant) await requireAuthorizedOwner(ports.ownerAuthorization,ports.managed.configuration,ports.release.ownerGrant.ownerWallet,undefined,ports.ownerVerification);
  return resumeAdmissionProcessing(
    ports.db,
    input,
    ports.managed,
    ports.acrEndpoint,
  );
}
