import type { Address, Hex } from "viem";
import { canonical, digest } from "../packages/protocol/index.ts";
import {
  CommunityError,
  bytes32,
  insist,
  jsonBody,
} from "../packages/community/common.ts";
import type { DanceFence } from "../packages/dance/contracts.ts";
import type { StudyCommunityPorts } from "./study-community.ts";
import { studyV5Database } from "./study-v5-database.ts";
import { studyCommunityAuthorizedApi } from "./study-community-api.ts";
import { publicSongs } from "./community-public.ts";
import { ensureCommunityIdentity } from "../packages/community/accounts.ts";

export interface GuestStudyPolicy {
  schema: "pirate.guest-study-policy/1";
  enabled: true;
  listenerOrigin: string;
  chainId: 6343 | 31337;
  postsContract: Address;
  communityId: Hex;
  postId: Hex;
  lyricRevision: number;
  audioSha256: Hex;
  lyricsSha256: Hex;
  bearerTtlMs: number;
}

export function guestStudyPolicy(
  value: string | undefined,
): GuestStudyPolicy | null {
  if (value === undefined) return null;
  const policy = JSON.parse(value) as GuestStudyPolicy;
  insist(
    policy.schema === "pirate.guest-study-policy/1" &&
      policy.enabled === true &&
      new URL(policy.listenerOrigin).origin === policy.listenerOrigin &&
      [31337, 6343].includes(policy.chainId) &&
      /^0x[0-9a-f]{40}$/.test(policy.postsContract) &&
      /^0x[0-9a-f]{64}$/.test(policy.communityId) &&
      /^0x[0-9a-f]{64}$/.test(policy.postId) &&
      Number.isSafeInteger(policy.lyricRevision) &&
      policy.lyricRevision > 0 &&
      /^0x[0-9a-f]{64}$/.test(policy.audioSha256) &&
      /^0x[0-9a-f]{64}$/.test(policy.lyricsSha256) &&
      Number.isSafeInteger(policy.bearerTtlMs) &&
      policy.bearerTtlMs >= 60000 &&
      policy.bearerTtlMs <= 3600000,
    "guest_study_policy_invalid",
    503,
  );
  return Object.freeze({ ...policy });
}

const hashBearer = (bearer: string) => digest({ guestBearer: bearer });
function uuid(hash: string) {
  const hex = hash.slice(2);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const wallet = (hash: string) => ("0x" + hash.slice(26, 66)) as Address;
const json = (origin: string, status: number, value: unknown) =>
  Response.json(value, {
    status,
    headers: {
      "access-control-allow-origin": origin,
      "cache-control": "no-store",
      vary: "Origin",
    },
  });
const failure = (origin: string, error: unknown) => {
  const e = error as Partial<CommunityError>;
  return json(origin, typeof e.status === "number" ? e.status : 503, {
    error: e instanceof Error ? e.message : "guest_study_unavailable",
  });
};

function guestResponse(origin: string, response: Response) {
  const wrapped = new Response(response.body, response);
  wrapped.headers.set("access-control-allow-origin", origin);
  wrapped.headers.set("vary", "Origin");
  wrapped.headers.set("cache-control", "no-store");
  wrapped.headers.delete("set-cookie");
  return wrapped;
}

/** Cookie-free browser admission over the real private-V5 Study service. The
 * bearer only selects a pseudonymous owner; catalog, lesson, grading, operator
 * binding, speech idempotency and admission accounting remain the installed
 * implementations. The route is dark unless the operator supplies the exact
 * policy object. */
export async function guestStudyApi(
  request: Request,
  inputPorts: StudyCommunityPorts,
  context: { communityId: Hex; origin: string },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/guest/study/")) return null;
  const policy = guestStudyPolicy(inputPorts.env.GUEST_STUDY_POLICY);
  if (!policy) return null;
  const vary = {
    vary: "Origin",
    "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
    "access-control-allow-headers":
      "authorization,content-type,x-study-duration-ms",
  };
  if (request.method === "OPTIONS") {
    if (request.headers.get("origin") !== policy.listenerOrigin)
      return new Response(null, { status: 403, headers: { vary: "Origin" } });
    return new Response(null, {
      status: 204,
      headers: {
        ...vary,
        "access-control-allow-origin": policy.listenerOrigin,
        "access-control-max-age": "600",
      },
    });
  }
  if (request.headers.get("origin") !== policy.listenerOrigin)
    return failure(
      policy.listenerOrigin,
      new CommunityError("wrong_origin", 403),
    );
  try {
    insist(
      policy.communityId === context.communityId,
      "guest_wrong_community",
      403,
    );
    await ensureCommunityIdentity(inputPorts.db, context);
    const header = request.headers.get("authorization") ?? "";
    insist(header.startsWith("Bearer "), "guest_bearer_required", 401);
    const bearer = header.slice(7);
    insist(
      /^[A-Za-z0-9_-]{32,128}$/.test(bearer),
      "guest_bearer_required",
      401,
    );
    const bearerHash = hashBearer(bearer);
    const now = (inputPorts.now ?? Date.now)();
    const create =
      request.method === "POST" && url.pathname === "/api/guest/study/lessons";
    const existing = await inputPorts.db
      .prepare(
        "SELECT account_id,wallet,expires_at FROM guest_study_bearers WHERE bearer_hash=?",
      )
      .bind(bearerHash)
      .first<{ account_id: string; wallet: Address; expires_at: number }>();
    if (!existing) {
      insist(create, "guest_bearer_required", 401);
      await inputPorts.db
        .prepare("INSERT INTO guest_study_bearers VALUES(?,?,?,?,?)")
        .bind(
          bearerHash,
          uuid(bearerHash),
          wallet(bearerHash),
          now,
          now + policy.bearerTtlMs,
        )
        .run();
    } else insist(existing.expires_at > now, "guest_bearer_expired", 401);
    const principal = {
      account_id: existing?.account_id ?? uuid(bearerHash),
      wallet: existing?.wallet ?? wallet(bearerHash),
    };
    if (create) {
      const body = await jsonBody(request.clone());
      insist(
        body.song &&
          canonical(body.song) ===
            canonical({
              chainId: policy.chainId,
              postsContract: policy.postsContract,
              communityId: policy.communityId,
              postId: policy.postId,
              lyricRevision: policy.lyricRevision,
            }),
        "guest_song_binding_mismatch",
        409,
      );
      await publicSongs(
        inputPorts.db,
        inputPorts.config,
        inputPorts.reads,
        policy.postId,
      );
      const indexed = await inputPorts.db
        .prepare(
          "SELECT revision,manifest_json FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1",
        )
        .bind(policy.communityId, policy.postId)
        .first<{ revision: number; manifest_json: string }>();
      const manifest = indexed && JSON.parse(indexed.manifest_json);
      const media = Array.isArray(manifest?.media) ? manifest.media : [];
      insist(
        indexed?.revision === policy.lyricRevision &&
          media.some(
            (m: any) => m.role === "audio" && m.sha256 === policy.audioSha256,
          ) &&
          media.some(
            (m: any) => m.role === "lyrics" && m.sha256 === policy.lyricsSha256,
          ),
        "guest_song_binding_mismatch",
        409,
      );
    }
    const sourceFences: DanceFence[] = [];
    const authority = {
      fences: [
        {
          sql: "EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?)",
          values: [context.communityId, context.origin],
        },
      ],
      async check() {
        const row = await inputPorts.db
          .prepare(
            "SELECT community_id,community_origin FROM application_identity WHERE id=1",
          )
          .first<{ community_id: string; community_origin: string }>();
        insist(
          row?.community_id === context.communityId &&
            row.community_origin === context.origin,
          "guest_study_authority_changed",
          409,
        );
      },
    };
    const db = studyV5Database(
      inputPorts.db,
      authority,
      () => undefined,
      () => sourceFences,
    );
    const sessionActor = {
      accountId: principal.account_id,
      wallet: principal.wallet,
      bindingId: bearerHash,
      authorId: bytes32(bearerHash),
    };
    const ports: StudyCommunityPorts = {
      ...inputPorts,
      db,
      privateV5: {
        session: { actor: sessionActor } as never,
        check: authority.check,
        accept: (fence) => sourceFences.push(fence),
      },
    };
    const inner = new URL(request.url);
    inner.pathname = inner.pathname.replace("/api/guest/study/", "/api/study/");
    const body = ["GET", "HEAD"].includes(request.method)
      ? undefined
      : await request.arrayBuffer();
    const forwarded = new Request(inner, {
      method: request.method,
      headers: request.headers,
      body,
    });
    const response = await studyCommunityAuthorizedApi(
      forwarded,
      ports,
      context,
      new Headers(),
      {
        ...principal,
        session_hash: bearerHash,
        binding_id: bearerHash,
        author_id: bytes32(bearerHash),
        csrf_token: "guest",
        expires_at: now + policy.bearerTtlMs,
      },
    );
    return response
      ? guestResponse(policy.listenerOrigin, response)
      : json(policy.listenerOrigin, 404, {
          error: "guest_study_route_not_found",
        });
  } catch (error) {
    return failure(policy.listenerOrigin, error);
  }
}
