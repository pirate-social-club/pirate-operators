import {
  canonical,
  exact,
  insist,
  integer,
  text,
  bytes32,
} from "../packages/community/common.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  localCanonicalCommunity,
  type CanonicalSnapshot,
} from "../packages/recognition/canonical-community.ts";
import {
  acceptedIntent,
  type AcceptedIntent,
  type PostingBinding,
} from "../packages/recognition/intent.ts";
import { verifiedPublication } from "../packages/recognition/model.ts";
import { readCanonicalIntent, sharedIntentAuthority } from "../packages/recognition/canonical-intent.ts";
import {
  authorizeCanonicalRequest,
  canonicalPath, communityPinSourcePath,
  canonicalResponse,
  canonicalRequestBody,
} from "../packages/recognition/canonical-protocol.ts";
import { reservationClient } from "../packages/recognition/reservation-client.ts";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";

/** The reader derives the owner window from the owner record it verifies
 * itself, so the snapshot leaves without the host's copy of it. */
function wireSnapshot({ ownerWindow: _ownerWindow, ...snapshot }: CanonicalSnapshot) {
  return snapshot;
}
/** Reverse service protocol. Only the current pinned managed signers may call
 * it. Browser cookies and owner signatures are not service authority.
 * `opening` is the configuration the caller read for this request, or for the
 * running delivery it serves. The closing read below is always a new one.
 * `wake` queues the next look at a song whose recognition has ended. */
export async function communityCanonicalFetch(
  request: Request,
  ports: CatalogPublicationPorts,
  sourceRole: "managed" | "community-pinner" = "managed",
  opening?: CommunityConfig,
  wake?: (jobId: string) => Promise<void>,
) {
  const config = opening ?? (await ports.currentConfiguration()),
    url = new URL(request.url);
  insist(
    url.origin === config.app.origin &&
      url.pathname === (sourceRole === "managed" ? canonicalPath : communityPinSourcePath) &&
      !url.search &&
      request.method === "POST",
    "not_found",
    404,
  );
  const wire = await authorizeCanonicalRequest(
      await canonicalRequestBody(request),
      config, undefined, sourceRole,
    ),
    body = wire.body;
  const fixedConfig = async () => config;
  const attemptPorts: CatalogPublicationPorts = sharedIntentAuthority(Object.create(ports, {
    currentConfiguration: { value: fixedConfig, enumerable: true },
    ownerVerification: {
      value: ports.ownerVerification
        ? { ...ports.ownerVerification, currentConfiguration: fixedConfig }
        : undefined,
      enumerable: true,
    },
  }) as CatalogPublicationPorts);
  const source = localCanonicalCommunity(attemptPorts);
  const readyEvidence = async (p: AcceptedIntent) => {
    await source.source(p);
    const original = await readCanonicalIntent(attemptPorts, p.jobId),
      lease = original.input.job.lease_token,
      phase = original.input.job.phase;
    insist(
      lease && original.input.job.lease_until > Date.now(),
      "publication_lease_lost",
      409,
    );
    const current = async () => {
      const live = await readCanonicalIntent(attemptPorts, p.jobId);
      insist(
        canonical(live.intent) === canonical(p),
        "recognition_intent_changed",
        409,
      );
    };
    const fence = async () => {
      const row = await ports.db
        .withSession("first-primary")
        .prepare(
          `SELECT job_id FROM publication_jobs
        WHERE job_id=? AND input_hash=? AND phase=? AND lease_token=? AND lease_until>?`,
        )
        .bind(p.jobId, p.inputHash, phase, lease, Date.now())
        .first();
      insist(row, "publication_lease_lost", 409);
    };
    insist(config.policies.recognition, "recognition_profile_required", 503);
    const result = await reservationClient({
      profile: config.policies.recognition,
      publisher: ports.publisher,
      transport: ports.transport,
      now: ports.now,
      current,
      beforeSend: fence,
    }).readyEvidence(p, wire.payload.nonce);
    await source.source(p);
    return { request: result.request, receipt: result.receipt };
  };
  const intent = () => acceptedIntent(body.intent);
  const publicationSource = () => {
    const value = body.source;
    return value && typeof value === "object" && "schema" in value
      ? acceptedIntent(value)
      : verifiedPublication(value);
  };
  let result: unknown;
  switch (wire.payload.action) {
    case "read":
      exact(body, ["jobId"]);
      result = wireSnapshot(await source.read(text(body.jobId, 128)));
      break;
    case "source":
      exact(body, ["source"]);
      result = wireSnapshot(
        await source.read((await source.source(publicationSource())).jobId),
      );
      break;
    case "posting":
      exact(body, ["intent", "posting"]);
      result = await source.posting(intent(), body.posting as PostingBinding);
      break;
    case "publication":
      exact(body, ["intent", "posting"]);
      result = {
        intent: intent(),
        posting: body.posting,
        ownerAuthorization: await ports.ownerAuthorization(),
        publication: await source.publication(
          intent(),
          body.posting as PostingBinding,
        ),
      };
      break;
    case "find_publication":
      exact(body, ["postId", "revision"]);
      const publication = await source.findPublication(
        bytes32(body.postId),
        integer(body.revision, 1, 2147483647),
      );
      if (publication) {
        const p = await source.source(publication),
          obligation = await catalogObligation(ports.db, p.jobId);
        insist(
          obligation.posting_json,
          "recognition_local_posting_journal_missing",
          409,
        );
        result = {
          intent: p,
          posting: JSON.parse(obligation.posting_json),
          publication,
          ownerAuthorization: await ports.ownerAuthorization(),
        };
      } else result = null;
      break;
    case "audio":
      exact(body, ["source"]);
      result = await source.audio(publicationSource(), request.signal);
      break;
    case "authorize":
      exact(body, ["source", "operationId"]);
      result = {
        authorized: true,
        ...(await source.authorize(
          publicationSource(),
          bytes32(body.operationId),
        )),
      };
      break;
    case "ready":
      exact(body, ["intent"]);
      result = await readyEvidence(intent());
      break;
    case "wake":
      exact(body, ["jobId"]);
      insist(wake, "canonical_action_unavailable", 503);
      await wake(text(body.jobId, 128));
      result = { accepted: true };
      break;
  }
  // Nothing leaves on the opening read alone.
  insist(
    canonical(await ports.currentConfiguration()) === canonical(config),
    "canonical_authority_changed",
    403,
  );
  insist(
    wire.payload.expiresAt > Math.floor(Date.now() / 1000),
    "canonical_request_scope_changed",
    403,
  );
  request.signal.throwIfAborted();
  return canonicalResponse(wire, config, ports.publisher, result);
}
