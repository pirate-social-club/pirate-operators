/** Fresh private profile at the same normal Dance HTTP routes. Existing V1
 * profiles retain their dispatcher; unimplemented V2 publication/verdict paths
 * cannot fall through to a V4 authorization or V1 contract. */
import type { AuthContext } from "../packages/community/accounts.ts";
import {
  bytes32,
  CommunityError,
  exact,
  insist,
  integer,
  jsonBody,
  object,
  text,
} from "../packages/community/common.ts";
import { parseCaptureRequestV2 } from "../packages/dance/capture-v2.ts";
import { decodePrivateDanceDecision } from "../packages/dance/commands.ts";
import type { DanceFence } from "../packages/dance/contracts.ts";
import { DanceStore } from "../packages/dance/store.ts";
import { danceId } from "../packages/dance/validation.ts";
import type { CommunityMedia } from "./community-media.ts";
import { DancePrivateRequestSession } from "./dance-private-session.ts";
import { DancePrivateCaptureService } from "./dance-private-capture.ts";
import { classifyDanceGuardRefusal } from "./dance-guard-refusal.ts";
import type { createDancePrivateCatalogue } from "./dance-private-catalogue.ts";
import { DancePrivateReviewService } from "./dance-private-review.ts";
import type { DancePrivateVerdictPublisher } from "./dance-private-verdict-publisher.ts";
import { requireProductionTarget } from "./dance-production.ts";
import type { DanceSource3Bindings } from "./dance-source3-bindings.ts";
import type { RequestTiming } from "./request-timing.ts";

export interface DancePrivateApiOptions {
  media?: CommunityMedia;
  source3?: DanceSource3Bindings;
  now?: () => number;
  verdictPublisher?: DancePrivateVerdictPublisher;
  measure?: RequestTiming["measure"];
}

/** The published verdicts. Needs the current configuration, not the policy. */
export async function dancePublicVerdictsApi(
  request: Request,
  db: D1Database,
  configurationFence: () => Promise<DanceFence>,
  context: Pick<AuthContext, "communityId">,
  headers: Headers,
) {
  insist(request.method === "GET", "method_not_allowed", 405);
  const query = new URL(request.url).searchParams,
    publicHeaders = new Headers(headers);
  publicHeaders.set("cache-control", "no-store");
  const page = await DancePrivateReviewService.publicVerdicts({
    db,
    communityId: context.communityId,
    configurationFence,
    wallet: query.get("wallet"),
    songKey: query.get("songKey"),
  });
  return Response.json(page, { headers: publicHeaders });
}

export async function dancePrivateCommunityApi(
  request: Request,
  db: D1Database,
  catalogue: ReturnType<typeof createDancePrivateCatalogue>,
  context: AuthContext,
  headers: Headers,
  options: DancePrivateApiOptions = {},
) {
  const url = new URL(request.url);
  if (url.pathname === "/api/public/dance/verdicts")
    return dancePublicVerdictsApi(request, db, catalogue.configurationFence, context, headers);
  const measure: RequestTiming["measure"] = options.measure ?? ((_name, work) => work());
  const session = await measure("dance_session", () => DancePrivateRequestSession.open(request, db, context)),
    store = new DanceStore(db);
  const now = options.now ?? catalogue.now;
  const service = new DancePrivateCaptureService({
    db,
    session,
    catalogue,
    communityId: context.communityId,
    now,
  });
  const reviewService = () => {
    insist(
      options.media && options.source3,
      "dance_v2_review_unavailable",
      503,
    );
    return new DancePrivateReviewService({
      db,
      session,
      catalogue,
      media: options.media,
      source3: options.source3,
      communityId: context.communityId,
      now,
      verdictPublisher: options.verdictPublisher,
    });
  };
  const privateHeaders = new Headers(headers);
  privateHeaders.set("cache-control", "no-store, private");
  privateHeaders.set("vary", "Cookie");
  const reply = async (
    value: unknown,
    fences: readonly import("../packages/dance/contracts.ts").DanceFence[] = [],
  ) => {
    await session.check();
    await store.assert([...session.fences, ...fences]);
    await session.check();
    return Response.json(value, { headers: privateHeaders });
  };
  if (url.pathname === "/api/dance/captures") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const body = parseCaptureRequestV2(await jsonBody(request));
    await session.check();
    return reply(await service.capture(body));
  }
  const read =
    /^\/api\/dance\/captures\/(0x[0-9a-f]{64})\/(access|guide)$/.exec(
      url.pathname,
    );
  if (read) {
    insist(request.method === "GET", "method_not_allowed", 405);
    let capture: Awaited<ReturnType<DancePrivateCaptureService["access"]>> | null =
      null;
    try {
      capture = await service.access(read[1]);
      await session.check();
      return await reply(
        read[2] === "access"
          ? { version: "pirate.dance-capture-access/2", capture }
          : await catalogue.guide(session.actor, capture),
      );
    } catch (error) {
      throw await classifyDanceGuardRefusal({
        db,
        store,
        communityId: context.communityId,
        accountId: session.actor.accountId,
        capture,
        captureId: read[1],
        error,
        observe: () => session.check(),
      });
    }
  }
  const song = /^\/api\/dance\/songs\/(0x[0-9a-f]{64})$/.exec(url.pathname);
  if (song) {
    if (request.method === "GET") {
      return reply({
        version: "pirate.dance-song-key/1",
        communityId: context.communityId,
        accountId: session.actor.accountId,
        postId: song[1],
        songKey: catalogue.songKeyForPost(song[1]),
        bindingOnly: true,
      });
    }
    insist(request.method === "POST", "method_not_allowed", 405);
    const rawBody = await request.text();
    let bodyObj: Record<string, unknown> = {};
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new CommunityError("invalid_json", 400);
      }
      bodyObj = object(parsed);
      for (const key of Object.keys(bodyObj)) {
        insist(
          key === "startSample" ||
            key === "durationSamples" ||
            key === "offerId" ||
            key === "referenceId",
          "invalid_fields",
          400,
        );
      }
    }
    const startSample =
      bodyObj.startSample === undefined
        ? undefined
        : integer(bodyObj.startSample, 0, Number.MAX_SAFE_INTEGER);
    const durationSamples =
      bodyObj.durationSamples === undefined
        ? undefined
        : integer(bodyObj.durationSamples, 1, Number.MAX_SAFE_INTEGER);
    const offerId =
      bodyObj.offerId === undefined ? undefined : danceId(bodyObj.offerId);
    const referenceId =
      bodyObj.referenceId === undefined
        ? undefined
        : bytes32(bodyObj.referenceId);
    await session.check();
    const selected = await catalogue.selectPublishedSong(
      session.actor,
      song[1]!,
      {
        startSample,
        durationSamples,
        offerId,
        referenceId,
        sessionFences: session.fences,
      },
    );
    return reply(selected.body, selected.fences);
  }
  const songSwitch = /^\/api\/dance\/songs\/(0x[0-9a-f]{64})\/switch$/.exec(
    url.pathname,
  );
  if (songSwitch) {
    insist(request.method === "POST", "method_not_allowed", 405);
    const body = object(await jsonBody(request));
    exact(body, ["enabled"]);
    insist(typeof body.enabled === "boolean", "invalid_fields", 400);
    await session.check();
    const switched = await catalogue.switchSong(
      session.actor,
      songSwitch[1]!,
      body.enabled,
      session.fences,
    );
    return reply(switched.body, switched.fences);
  }
  if (url.pathname === "/api/dance/catalogue") {
    insist(request.method === "GET", "method_not_allowed", 405);
    const cursor = url.searchParams.get("cursor");
    insist(cursor === null || cursor.length <= 2048, "dance_invalid_cursor");
    const songKey = text(url.searchParams.get("songKey"), 128),
      selected = await measure("dance_list", () => catalogue.list(session.actor, songKey, cursor));
    return measure("dance_confirm", () => reply(selected.page, selected.fences));
  }
  if (
    url.pathname === "/api/dance/reference" ||
    url.pathname === "/api/dance/latest"
  ) {
    insist(request.method === "GET", "method_not_allowed", 405);
    let target: unknown;
    try {
      target = JSON.parse(text(url.searchParams.get("target"), 2048));
    } catch {
      throw new CommunityError("dance_invalid_target");
    }
    const t = requireProductionTarget(target, context.communityId);
    if (url.pathname === "/api/dance/reference") {
      try {
        const selected = await catalogue.select(session.actor, t);
        insist(selected.referenceGrant, "dance_reference_unavailable", 404);
        return await reply(selected.referenceGrant, selected.fences);
      } catch (error) {
        throw await classifyDanceGuardRefusal({
          db,
          store,
          communityId: context.communityId,
          accountId: session.actor.accountId,
          offerId: t.offerId,
          error,
          observe: () => session.check(),
        });
      }
    }
    if (options.media && options.source3) {
      return reply(await reviewService().latest(t));
    }
    const row = await db
      .prepare(
        `SELECT r.review_id FROM dance_reviews r JOIN dance_captures c ON c.capture_id=r.review_id
      WHERE r.community_id=? AND r.account_id=? AND json_extract(c.capture_json,'$.songKey')=? LIMIT 1`,
      )
      .bind(context.communityId, session.actor.accountId, t.songKey)
      .first();
    insist(!row, "dance_v2_review_unavailable", 503);
    return reply(null);
  }
  if (url.pathname === "/api/dance/queue") {
    insist(request.method === "GET", "method_not_allowed", 405);
    const cursor = url.searchParams.get("cursor");
    insist(cursor === null || cursor.length <= 2048, "dance_invalid_cursor");
    return reply(await reviewService().queue(cursor));
  }
  const queueDetailMatch = /^\/api\/dance\/queue\/(0x[0-9a-f]{64})$/.exec(
    url.pathname,
  );
  if (queueDetailMatch) {
    insist(request.method === "GET", "method_not_allowed", 405);
    return reply(await reviewService().operatorReview(queueDetailMatch[1]!));
  }
  if (url.pathname === "/api/dance/reviews") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const body = await jsonBody(request);
    await session.check();
    return reply(await reviewService().submit(body));
  }
  const reviewMatch =
    /^\/api\/dance\/reviews\/(0x[0-9a-f]{64})(?:\/(withdraw|verdict|visibility))?$/.exec(
      url.pathname,
    );
  if (reviewMatch) {
    if (!reviewMatch[2]) {
      insist(request.method === "GET", "method_not_allowed", 405);
      return reply(await reviewService().get(reviewMatch[1]!));
    }
    if (reviewMatch[2] === "withdraw") {
      insist(request.method === "POST", "method_not_allowed", 405);
      const body = object(await jsonBody(request));
      exact(body, ["commandId", "revision"]);
      return reply(
        await reviewService().withdraw(
          danceId(body.commandId),
          reviewMatch[1]!,
          integer(body.revision, 1, Number.MAX_SAFE_INTEGER),
        ),
      );
    }
    if (reviewMatch[2] === "visibility") {
      insist(request.method === "POST", "method_not_allowed", 405);
      const body = object(await jsonBody(request));
      exact(body, ["commandId", "revision", "showPubliclyIfPassed",
        ...(body.renewalToken !== undefined && body.showPubliclyIfPassed === true ? ["renewalToken"] : []),
        ...(body.publicationConsent === "pirate.public-video/1" ? ["publicationConsent"] : [])]);
      if ((options.media?.ports.video || body.renewalToken !== undefined) && body.showPubliclyIfPassed === true)
        insist(body.publicationConsent === "pirate.public-video/1", "dance_public_choice_required", 400);
      insist(
        typeof body.showPubliclyIfPassed === "boolean",
        "dance_public_choice_required",
        400,
      );
      return reply(
        await reviewService().updateVisibility(
          danceId(body.commandId),
          reviewMatch[1]!,
          integer(body.revision, 1, Number.MAX_SAFE_INTEGER),
          body.showPubliclyIfPassed,
          body.renewalToken === undefined ? undefined : bytes32(body.renewalToken),
        ),
      );
    }
    insist(request.method === "POST", "method_not_allowed", 405);
    insist(options.verdictPublisher, "dance_v2_verdict_unavailable", 503);
    const decoded = decodePrivateDanceDecision(await jsonBody(request));
    return reply(
      await reviewService().decide(
        decoded.commandId,
        reviewMatch[1]!,
        decoded.revision,
        decoded.verdict,
        decoded.consentVersion,
      ),
    );
  }
  throw new CommunityError("dance_v2_review_unavailable", 503);
}
