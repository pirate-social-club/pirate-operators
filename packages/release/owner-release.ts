import type {ManagedAdmissionGate} from "./managed-admission-gate.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  jsonBody,
  object,
  text,
} from "../community/common.ts";
import { address } from "../community/manifest-core.ts";
import { validateLyrics } from "../community/lyric-manifest.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import {
  unregisteredOwner, ownerOnly, catalogOwner,
  UNREGISTERED_OWNER_POLICY,
} from "../community/owner-policy.ts";
import { canonicalCommunity } from "../recognition/canonical-community.ts";
import { reservationId } from "../recognition/intent.ts";
import {
  establishCatalogOwnerRelease,
  type CatalogOwnerReleaseInputs,
  type CatalogOwnerReleaseOptions,
} from "./catalog-owner-release.ts";
import { selectedAdmission } from "../moderation/curated-admission.ts";
import { verifyAdmission } from "../moderation/admission.ts";
import type { PreparedAdmission } from "../moderation/prepare-admission.ts";
import type { EvidenceRecord } from "../moderation/evidence.ts";
import type { AdmissionMedia } from "../moderation/prepare-admission.ts";
import {
  authorizeServiceRequest,
  type ManagedPairing,
} from "../moderation/pairing.ts";
import type { IpfsTransport, PinIntent } from "../community/ipfs.ts";
import type { AdmittedRelease, ReleaseContext } from "./authority.ts";
import { fundedPin, type PinGrant, type PinStatus } from "./pin-operations.ts";
import {
  pinOperationId,
  releaseArtifact,
  type ReleaseRole,
} from "./artifacts.ts";
import {
  ownerBudgetKey,
  reserveOwnerBudget,
  settleOwnerBudget,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "./owner-grant.ts";

/** Roles an unregistered owner release pins. No registration metadata exists. */
export const ownerReleaseRoles = ["audio", "lyrics", "post_manifest"] as const;
/** Per-job release key: the existing per-release pin and artifact tables key on it. */
export const ownerReleaseKey = (grant: OwnerBudgetGrant, jobId: string) =>
  hashJson({ owner: ownerBudgetKey(grant, "songs").scope, jobId });

/** The grant must describe this community, policy and MegaETH destination. */
export function requireOwnerGrantScope(
  grant: OwnerBudgetGrant,
  config: CommunityConfig,
) {
  insist(
    ownerOnly(config.policies.admission) &&
      grant.communityId === config.communityId &&
      grant.communityOrigin === config.app.origin &&
      grant.policy.version === config.policies.admission.version &&
      grant.policy.sha256 === config.policies.admission.sha256 &&
      grant.destination.chainId === config.chainId &&
      grant.destination.postsContract === config.postsContract &&
      grant.destination.publisher === config.publisher,
    "owner_grant_scope_mismatch",
    403,
  );
}

function ownerContext(value: unknown): ReleaseContext {
  const o = object(value);
  exact(o, [
    "jobId",
    "admissionId",
    "postId",
    "authorId",
    "recipient",
    "lineage",
    "lyrics",
    "rating",
  ]);
  insist(o.lineage === "root", "derivative_registration_requires_parent", 409);
  insist(o.rating === "general" || o.rating === "adult", "invalid_rating");
  const context: ReleaseContext = {
    jobId: text(o.jobId, 128),
    admissionId: bytes32(o.admissionId),
    postId: bytes32(o.postId),
    authorId: bytes32(o.authorId),
    recipient: address(o.recipient),
    lineage: "root",
    lyrics: validateLyrics(o.lyrics),
    rating: o.rating,
  };
  insist(
    /^[A-Za-z0-9:_-]{1,128}$/.test(context.jobId),
    "invalid_release_identity",
    400,
  );
  return context;
}

/**
 * Admits one owner release under the bounded owner grant. In execute mode it
 * claims the window and reserves one song before any pin can spend. In
 * reconcile mode it never reserves and returns null for an unknown job.
 */
export async function establishOwnerRelease(
  db: D1Database,
  input: unknown,
  grant: OwnerBudgetGrant,
  config: CommunityConfig,
  providerEndpoint: string,
  now: number | undefined = undefined,
  mode: "execute" | "reconcile" = "execute",
  catalog?: CatalogOwnerReleaseInputs,
  admissionGate?: ManagedAdmissionGate,
  catalogOptions?: CatalogOwnerReleaseOptions,
): Promise<AdmittedRelease | null> {
  requireOwnerGrantScope(grant, config);
  const observedAt=now ?? Math.floor(Date.now()/1000);
  const context = ownerContext(input);
  insist(
    context.recipient === grant.ownerWallet,
    "owner_release_recipient_mismatch",
    403,
  );
  insist(
    context.lyrics.communityId === config.communityId &&
      context.lyrics.postsContract === config.postsContract &&
      context.lyrics.chainId === config.chainId &&
      context.lyrics.postId === context.postId,
    "release_lyrics_identity_mismatch",
    409,
  );
  if (catalogOwner(config.policies.admission)) {
    insist(catalog,"recognition_release_unconfigured",503);
    return establishCatalogOwnerRelease(db,context,grant,config,catalog,now,mode,admissionGate,catalogOptions);
  }
  const key = ownerReleaseKey(grant, context.jobId),
    scope = ownerBudgetKey(grant, "songs").scope;
  const prior = await db
    .prepare("SELECT * FROM owner_releases WHERE job_id=?")
    .bind(context.jobId)
    .first<{
      release_key: string;
      request_hash: string;
      context_json: string;
      admission_sha256: string;
      created_at: number;
    }>();
  if (mode === "reconcile" && !prior) return null;
  const { admission } = await selectedAdmission(
    db,
    context.admissionId,
    config,
  );
  insist(
    admission.job_id === context.jobId &&
      admission.state === "complete" &&
      admission.prepared_json &&
      admission.result_json,
    "release_admission_unavailable",
    409,
  );
  const prepared = JSON.parse(admission.prepared_json!) as PreparedAdmission,
    result = object(JSON.parse(admission.result_json!)),
    request = object(JSON.parse(admission.request_json)),
    declared = object(request.declared);
  insist(
    result.schema === "pirate.owner-recognition/1" &&
      prepared.lyrics === context.lyrics.sourceText,
    "release_content_mismatch",
    409,
  );
  const contentSha256 = bytes32(declared.songSha256);
  const decision = await verifyAdmission(
    {
      communityId: config.communityId,
      submissionId: admission.submission_id,
      jobId: context.jobId,
      songSha256: contentSha256,
      songByteLength: object(object(request.inputs).song).byteLength as number,
      title: prepared.title,
      lyrics: prepared.lyrics,
      songType: "original",
      declaredRating: context.rating === "adult" ? "adult_18" : "general",
      windows: prepared.windows.map(
        ({ objectKey, byteLength, ...window }) => window,
      ),
      providerEndpoint,
    },
    result.evidence as EvidenceRecord[],
    {
      operators: [config.policies.moderationSigner],
      maxAgeSeconds: UNREGISTERED_OWNER_POLICY.recognition.maximumAgeSeconds,
      policyVersion: config.policies.admission.version,
    },
    mode === "reconcile" ? prior!.created_at : observedAt,
  );
  insist(
    decision.decision === "publish",
    decision.decision === "block" ? "release_rejected" : "release_held",
    409,
  );
  // Not keyed by grant hash: a replacement grant in the same window replays.
  const requestHash = hashJson({
      context,
      scope,
      period: ownerBudgetKey(grant, "songs").period,
      configuration: hashJson(config),
    }),
    evidenceSha256 = hashJson(result);
  if (mode === "execute") {
    // Claims the window (binding every ceiling) only for a new reservation.
    await reserveOwnerBudget(
      db,
      grant,
      "songs",
      `owner-song:${context.jobId}`,
      requestHash,
      "1",
      now,
      admissionGate ? ()=>admissionGate.reservationCondition(grant,{operationId:`owner-song:${context.jobId}`,requestHash,asset:"songs",requested:"1"}) : undefined,
    );
    await db
      .prepare(
        "INSERT INTO owner_releases(job_id,release_key,owner_scope,request_hash,context_json,admission_sha256,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      )
      .bind(
        context.jobId,
        key,
        scope,
        requestHash,
        canonical(context),
        evidenceSha256,
        observedAt,
      )
      .run();
  }
  const saved = await db
    .prepare("SELECT * FROM owner_releases WHERE job_id=?")
    .bind(context.jobId)
    .first<{
      release_key: string;
      request_hash: string;
      context_json: string;
      admission_sha256: string;
      created_at: number;
    }>();
  insist(
    saved?.release_key === key &&
      saved.request_hash === requestHash &&
      saved.context_json === canonical(context) &&
      saved.admission_sha256 === evidenceSha256,
    "owner_release_already_bound",
    409,
  );
  return {
    context,
    grant: { sha256: key, contentSha256 },
    unregistered: true,
    config,
    prepared,
    decision,
    evidenceSha256,
    createdAt: saved.created_at,
    sourceAdmissionId: context.admissionId,
  };
}

export type LocalPinDispatch = (id: string, grant: PinGrant, intent: PinIntent, bytes: Uint8Array, mode: "execute" | "reconcile", beforeAdd: () => Promise<void>) => Promise<PinStatus>;

/** `beforeLocalPurchase` must prove the owner's signature and then the live
 * configuration, unchanged since the request opened. It is the last call before
 * the add, and the only proof of current authority that a local add rests on. */
export type OwnerReleaseService = ({ filebaseCredential: string; localPin?: never; beforeLocalPurchase?: never } | { localPin: LocalPinDispatch; beforeLocalPurchase: () => Promise<void>; filebaseCredential?: never }) & {
  origin: string;
  ownerGrant: unknown;
  pairings: ManagedPairing[];
  currentConfiguration(pairing: ManagedPairing): Promise<CommunityConfig>;
  acrEndpoint: string;
  pinTransport?: IpfsTransport;
  catalog?: CatalogOwnerReleaseInputs;
  admissionGate?: ManagedAdmissionGate;
}
const reply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });

/**
 * Owner-policy release operations: pins only. There is no registration route,
 * registration signer, registration client or Aeneid dependency.
 */
export async function ownerReleaseFetch(
  request: Request,
  db: D1Database,
  media: Pick<AdmissionMedia, "get"> | null,
  service: OwnerReleaseService,
) {
  try {
    const url = new URL(request.url),
      routes = {
        "/v1/owner-releases/pin": { action: "release_pin", mode: "execute" },
        "/v1/owner-releases/pin/status": {
          action: "release_pin_status",
          mode: "reconcile",
        },
      } as const;
    const route = routes[url.pathname as keyof typeof routes];
    insist(
      url.origin === service.origin &&
        request.method === "POST" &&
        route &&
        !url.search,
      "not_found",
      404,
    );
    const { body, current, pairing, authorization } =
      await authorizeServiceRequest(
        db,
        await jsonBody(request),
        route.action,
        service.origin,
        service.pairings,
        service.currentConfiguration,
      );
    exact(body, ["context", "role"]);
    const grant = validateOwnerGrant(service.ownerGrant);
    requireOwnerGrantScope(grant, current);
    const capturedConfig = hashJson(current),
      capturedPairing = hashJson(pairing);
    let dispatchOriginal:{operationId:string;requestHash:`0x${string}`}|undefined;
    let admittedRelease: AdmittedRelease | null = null;
    let purchaseAuthorized = false;
    const verifyCatalogFresh = async (requireLiveReady: boolean) => {
      insist(service.catalog && admittedRelease?.catalog, "recognition_release_unconfigured", 503);
      const p = admittedRelease.catalog.intent;
      const canonicalPorts = canonicalCommunity(await service.catalog.canonical(current.communityId));
      const nowSec = Math.floor(Date.now() / 1000);
      if (requireLiveReady || !admittedRelease.catalog.recordingId) {
        const freshReady = await (await service.catalog.recognition(current.communityId)).ready(p);
        insist(
          freshReady.intentSha256 === hashJson(p) &&
            freshReady.reservationId === reservationId(p) &&
            freshReady.recordingId &&
            freshReady.expiresAt > nowSec,
          "catalog_pending",
          503,
        );
        insist(
          !admittedRelease.catalog.recordingId ||
            freshReady.recordingId === admittedRelease.catalog.recordingId,
          "catalog_release_changed",
          409,
        );
      } else {
        // Ready receipt was already cryptographically verified in this same request;
        // enforce that its signed validity window is still live before pinning.
        insist(
          typeof admittedRelease.catalog.readyExpiresAt === "number" &&
            admittedRelease.catalog.readyExpiresAt > nowSec,
          "catalog_pending",
          503,
        );
      }
      insist(
        canonical((await canonicalPorts.read(p.jobId)).intent) === canonical(p),
        "catalog_release_changed",
        409,
      );
    };
    const authorizePurchase = async () => {
      if (catalogOwner(current.policies.admission)) {
        await verifyCatalogFresh(!admittedRelease?.catalog?.recordingId);
      }
      // A local pin service ends beforeLocalPurchase, below, with a newer read
      // of its own, so this one would only be repeated.
      const fresh = service.beforeLocalPurchase
          ? current
          : await service.currentConfiguration(pairing),
        active = service.pairings.find(
          (p) => p.communityId === pairing.communityId,
        );
      insist(
        active?.enabled && hashJson(active) === capturedPairing,
        "managed_pairing_changed",
        403,
      );
      insist(
        hashJson(fresh) === capturedConfig,
        "community_authority_changed",
        403,
      );
      if(service.admissionGate) {
        insist(dispatchOriginal,"managed_admission_original_unavailable",503);
        await service.admissionGate.beforeDispatch(grant,dispatchOriginal);
      }
      await service.beforeLocalPurchase?.();
      const now = Math.floor(Date.now() / 1000);
      insist(
        grant.expiresAt > now && authorization.expiresAt > now,
        "owner_grant_outside_window",
        403,
      );
      purchaseAuthorized = true;
    };
    let refusal: { error: unknown } | undefined;
    const pinTransport: IpfsTransport = async (request) => {
      if (new URL(request.url).pathname === "/api/v0/add") {
        try {
          await authorizePurchase();
        } catch (error) {
          refusal = { error };
          throw error;
        }
      }
      return service.pinTransport
        ? service.pinTransport(request)
        : fetch(request);
    };
    const requestedRole = typeof body.role === "string" ? body.role : "";
    const release = await establishOwnerRelease(
      db,
      body.context,
      grant,
      current,
      service.acrEndpoint,
      undefined,
      route.mode,
      service.catalog,
      service.admissionGate,
      {
        includeAudio: requestedRole === "audio",
        deferReadyWhenPriorExists:
          route.mode === "execute" && requestedRole === "lyrics",
        skipPostReadyReanchor: route.mode === "execute",
      },
    );
    if (!release) return reply({ state: "absent" }, 404);
    admittedRelease = release;
    const role = text(body.role, 32) as ReleaseRole;
    insist(
      (ownerReleaseRoles as readonly string[]).includes(role),
      "unsupported_release_artifact",
      400,
    );
    const artifactMedia = release.catalog ? { async get(key:string) {
      insist(key===release.audioObjectKey,"catalog_private_media_changed",409);
      const bytes = release.catalog!.audioBytes ??
        await canonicalCommunity(await service.catalog!.canonical(current.communityId)).audio(release.catalog!.intent);
      return {async arrayBuffer(){return bytes.slice().buffer as ArrayBuffer;}};
    }} : media;
    insist(artifactMedia, "release_media_unavailable", 503);
    const artifact = await releaseArtifact(db, artifactMedia, release, role);
    const operationId = pinOperationId(release.grant.sha256, role),
      reservation = hashJson({ operationId, intent: artifact.intent });
    dispatchOriginal={operationId,requestHash:reservation};
    if (route.mode === "execute") {
      await reserveOwnerBudget(
        db,
        grant,
        "pin_adds",
        `${operationId}:adds`,
        reservation,
        "1",
        undefined,
        service.admissionGate ? ()=>service.admissionGate!.reservationCondition(grant,{operationId:`${operationId}:adds`,requestHash:reservation,asset:"pin_adds",requested:"1"}) : undefined,
      );
      await reserveOwnerBudget(
        db,
        grant,
        "pin_bytes",
        `${operationId}:bytes`,
        reservation,
        String(artifact.bytes.length),
        undefined,
        service.admissionGate ? ()=>service.admissionGate!.reservationCondition(grant,{operationId:`${operationId}:bytes`,requestHash:reservation,asset:"pin_bytes",requested:String(artifact.bytes.length)}) : undefined,
      );
    }
    const pinGrant = {
      sha256: release.grant.sha256,
      period: ownerBudgetKey(grant, "songs").period,
      maximumAdds: 5,
    };
    const result = service.localPin
      ? await service.localPin(operationId, pinGrant, artifact.intent, artifact.bytes, route.mode, authorizePurchase)
      : await fundedPin(db, operationId, pinGrant, artifact.intent, artifact.bytes, service.filebaseCredential, pinTransport, route.mode);
    if (refusal) {
      // This caller owned the claim and never invoked the provider transport.
      await db
        .prepare(
          "UPDATE funded_pins SET state='prepared' WHERE operation_id=? AND state='uncertain' AND provider_receipt_json IS NULL AND result_json IS NULL",
        )
        .bind(operationId)
        .run();
      throw refusal.error;
    }
    if (route.mode === "execute" && release.catalog && !purchaseAuthorized && result.state !== "lost") {
      // Replay or reconcile-within-execute skipped authorizePurchase; enforce
      // any deferred ready receipt check and final canonical re-anchor now.
      await verifyCatalogFresh(!release.catalog.recordingId);
    }
    if (result.state === "confirmed") {
      // Settlement needs only the reservation, so it also works after expiry.
      const settled = await db
        .prepare(
          "SELECT status FROM spending_reservations WHERE reservation_id=? AND asset='pin_bytes'",
        )
        .bind(`${operationId}:bytes`)
        .first<{ status: string }>();
      if (settled?.status === "reserved") {
        await settleOwnerBudget(
          db,
          grant,
          "pin_adds",
          `${operationId}:adds`,
          "1",
        );
        await settleOwnerBudget(
          db,
          grant,
          "pin_bytes",
          `${operationId}:bytes`,
          String(artifact.bytes.length),
        );
      }
    }
    return reply(
      {
        schema: "pirate.managed-release-operation/1",
        operationId,
        grantSha256: grant.sha256,
        result,
      },
      result.state === "confirmed"
        ? 200
        : result.state === "absent"
          ? 404
          : 202,
    );
  } catch (error) {
    return reply(
      {
        error:
          error instanceof CommunityError
            ? error.code
            : "release_service_unavailable",
      },
      error instanceof CommunityError ? error.status : 503,
    );
  }
}
