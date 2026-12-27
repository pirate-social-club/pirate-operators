/** Cohesive read-only continuity snapshot capture for installed Linux Web2
 * hosts. Issues GET requests ONLY to the signed canonical HTTPS community
 * origin with redirect:"manual" and bounded time/body limits. Never reads
 * browser cookies, session files, or token files, and never emits raw private
 * identity, profile, or credential material. */
import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { checkServerIdentity } from "node:tls";
import type { PublicIngress } from "./public-ingress.ts";
import { primaryLocalEndpoint, requirePrimarySelection } from "./shared-ingress.ts";
import { canonical, exact, object } from "../../packages/community/common.ts";
import { Web2HostInspectError } from "./web2-host-inspect.ts";
import {
  BYTES32_RE,
  CONTENT_RANGE_RE,
  DEFAULT_AUDIO_RANGE,
  validateCanonicalOrigin,
} from "./web2-host-inspect-continuity-baseline.ts";

export {
  compareContinuityBaseline,
  parseContinuityBaseline,
  readContinuityBaselineFile,
} from "./web2-host-inspect-continuity-baseline.ts";

const CONTINUITY_TIMEOUT_MS = 10_000;
/** The feed carries 100 songs with up to 32,768 characters of lyrics each. */
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_RANGE_BYTES = 64 * 1024;
const MAX_AUTH_STDIN_BYTES = 4 * 1024;
const SESSION_TOKEN_RE = /^[a-f0-9]{64}$/;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const DECIMAL_RE = /^\d+$/;

export interface ContinuityHostContext {
  ingress?: PublicIngress;
  capturedAt: number;
  identity: {
    installationId: string;
    communityId: string | null;
    canonicalOrigin: string;
    generation: number;
    durableScope: string;
    activeConfigurationRevision: number | null;
  };
  wizard: {
    originalPresent: boolean;
    initializedMarkerPresent: boolean;
    initializedMarkerValid: boolean | null;
    phase: string;
    registrationState: string | null;
  };
}

export interface ContinuitySamplePost {
  postId: string;
  transactionHash: string;
  blockNumber: string;
  audioByteLengthInProof: number;
  stableProofSha256: string;
  audioRange: string;
  contentRange: string;
  audioTotalBytes: number;
  audioByteLength: number;
  audioRangeSha256: string;
}

export type ContinuityAuthenticatedView =
  | { status: "not_requested" }
  | { status: "sign_in_pending"; reason: "guest_or_expired_session" | "missing_runtime_auth" }
  | {
      status: "verified";
      authorIdSha256: string;
      accountIdSha256: string;
      walletSha256: string;
      profileRevision: number;
      profileSha256: string;
      hasDisplayName: boolean;
      hasBio: boolean;
      hasAvatar: boolean;
      hasCover: boolean;
    };

export interface Web2HostContinuitySnapshot {
  schema: "pirate.web2-host-continuity/1";
  capturedAt: number;
  identity: ContinuityHostContext["identity"];
  wizard: ContinuityHostContext["wizard"];
  public: {
    community: {
      status: "ok";
      communityId: string;
      nameSha256: string;
      postCount: number;
    };
    feed: {
      status: "empty" | "populated";
      postCount: number;
    };
    samplePost: ContinuitySamplePost | null;
  };
  authenticated: ContinuityAuthenticatedView;
}

export interface ContinuityDifference {
  field: string;
  code: string;
  explanation: string;
}

export interface Web2HostContinuityDiff {
  matched: boolean;
  differences: ContinuityDifference[];
}

export interface RuntimeCommunitySession {
  expectedOrigin: string;
  sessionToken: string;
}

export interface ContinuityInspectOptions {
  enabled: boolean;
  baseline?: Web2HostContinuitySnapshot;
  samplePostId?: string;
  transport?: (request: Request) => Promise<Response>;
  /** Agent-controlled authenticated GET transport bound only to the signed origin. */
  authenticatedTransport?: (request: Request) => Promise<Response>;
  /** Runtime-only origin-bound community session; null marks requested-but-missing. */
  runtimeSession?: RuntimeCommunitySession | null;
  authRequested?: boolean;
}

const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export function parseRuntimeCommunitySession(raw: string): RuntimeCommunitySession | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_AUTH_STDIN_BYTES || /\x00/.test(trimmed)) {
    throw new Web2HostInspectError("continuity_auth_invalid", "continuity", "runtimeSession", "Runtime session payload exceeded size limit or contained NUL bytes.");
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = object(JSON.parse(trimmed));
    exact(parsed, ["expectedOrigin", "sessionToken"]);
  } catch {
    throw new Web2HostInspectError("continuity_auth_invalid", "continuity", "runtimeSession", "Runtime session must be JSON with exact expectedOrigin and sessionToken fields.");
  }
  if (typeof parsed.expectedOrigin !== "string" || typeof parsed.sessionToken !== "string" || !SESSION_TOKEN_RE.test(parsed.sessionToken)) {
    throw new Web2HostInspectError("continuity_auth_invalid", "continuity", "runtimeSession", "Runtime session requires a bare HTTPS expectedOrigin and a 64-hex community session token.");
  }
  const validated = validateCanonicalOrigin(parsed.expectedOrigin);
  return { expectedOrigin: validated.origin, sessionToken: parsed.sessionToken };
}

async function readBoundedBytes(response: Response, maxBytes: number, field: string): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && DECIMAL_RE.test(contentLength) && Number(contentLength) > maxBytes) {
    throw new Web2HostInspectError("continuity_response_too_large", "continuity", field, `Continuity response for ${field} exceeded byte cap.`);
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Web2HostInspectError("continuity_response_too_large", "continuity", field, `Continuity response for ${field} exceeded byte cap.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out;
}

async function originGet(
  canonicalOrigin: URL,
  path: string,
  transport: (request: Request) => Promise<Response>,
  headers: Record<string, string>,
  field: string,
): Promise<Response> {
  const target = new URL(path, canonicalOrigin);
  if (target.origin !== canonicalOrigin.origin) {
    throw new Web2HostInspectError("continuity_origin_invalid", "continuity", field, "Continuity path escaped signed canonical origin.");
  }
  let res: Response;
  try {
    res = await transport(
      new Request(target.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(CONTINUITY_TIMEOUT_MS),
      }),
    );
  } catch (err) {
    if (err instanceof Web2HostInspectError) throw err;
    throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", field, `Failed to reach canonical origin for ${field}.`);
  }
  if (res.status >= 300 && res.status < 400) {
    throw new Web2HostInspectError("continuity_redirect_refused", "continuity", field, `Redirect status ${res.status} refused for ${field}.`);
  }
  return res;
}

async function readJsonResponse(res: Response, field: string): Promise<Record<string, unknown>> {
  const bytes = await readBoundedBytes(res, MAX_JSON_BYTES, field);
  try {
    return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", field, `Malformed JSON response for ${field}.`);
  }
}

/** Keep the signed Host and SNI, even for private reads. Pin the exact
 * leaf before sending any request and leave the body limits to the reader. */
async function primaryTransport(ingress: PublicIngress) {
  requirePrimarySelection(ingress);
  if (ingress.tls.kind !== "hns-primary") throw Error("hns_primary_selection_invalid");
  const endpoint = await primaryLocalEndpoint(ingress.tls.entrance);
  return (req: Request) => new Promise<Response>((resolve, reject) => {
    const url = new URL(req.url);
    if (url.origin !== ingress.origin || req.method !== "GET") throw Error("continuity_origin_invalid");
    httpsRequest({
      hostname: endpoint.address, port: ingress.httpsPort, servername: endpoint.name,
      ca: endpoint.certificate, agent: false, signal: req.signal, path: url.pathname + url.search,
      headers: { ...Object.fromEntries(req.headers), host: endpoint.name },
      checkServerIdentity: (name, peer) => sha256Hex(peer.raw) === endpoint.peerCertSha256
        ? checkServerIdentity(name, peer) : Error("hns_tls_cert_changed"),
    }, reply => {
      const headers = new Headers();
      for (let i = 0; i < reply.rawHeaders.length; i += 2)
        headers.append(reply.rawHeaders[i]!, reply.rawHeaders[i + 1]!);
      const status = reply.statusCode!;
      if (status < 200 || status > 599) {
        reply.destroy();
        reject(Error("continuity_origin_unavailable"));
        return;
      }
      const empty = [204, 205, 304].includes(status);
      if (empty) reply.resume();
      resolve(new Response(empty ? null : Readable.toWeb(reply) as ReadableStream<Uint8Array>, { status, headers }));
    }).once("error", reject).end();
  });
}

export async function captureWeb2HostContinuity(
  context: ContinuityHostContext,
  options: ContinuityInspectOptions,
): Promise<Web2HostContinuitySnapshot> {
  const canonicalOrigin = validateCanonicalOrigin(context.identity.canonicalOrigin);
  const expectedCommunityId = context.identity.communityId?.toLowerCase();
  if (!expectedCommunityId || !BYTES32_RE.test(expectedCommunityId)) {
    throw new Web2HostInspectError("identity_mismatch", "continuity", "communityId", "Signed host communityId is required for continuity inspection.");
  }
  // Validate runtime session origin binding and token format BEFORE any network call.
  if (options.runtimeSession) {
    if (options.runtimeSession.expectedOrigin !== canonicalOrigin.origin) {
      throw new Web2HostInspectError(
        "continuity_auth_origin_mismatch",
        "continuity",
        "runtimeSession.expectedOrigin",
        "Runtime session expectedOrigin disagrees with signed canonical installation origin.",
      );
    }
    if (!SESSION_TOKEN_RE.test(options.runtimeSession.sessionToken)) {
      throw new Web2HostInspectError(
        "continuity_auth_invalid",
        "continuity",
        "runtimeSession.sessionToken",
        "Runtime session token must be a 64-hex community session.",
      );
    }
  }
  const transport = context.ingress?.tls?.kind === "hns-primary"
    ? await primaryTransport(context.ingress) : options.transport ?? ((r: Request) => fetch(r));

  // 1. Public community summary
  const commRes = await originGet(canonicalOrigin, "/api/public/community", transport, { accept: "application/json" }, "/api/public/community");
  if (commRes.status !== 200) {
    throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/public/community", `Community endpoint returned HTTP ${commRes.status}.`);
  }
  const commJson = await readJsonResponse(commRes, "/api/public/community");
  if (
    typeof commJson.communityId !== "string" ||
    commJson.communityId.toLowerCase() !== expectedCommunityId ||
    typeof commJson.name !== "string" ||
    !Array.isArray(commJson.posts)
  ) {
    throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/public/community", "Community response failed identity or schema validation.");
  }

  // 2. Public feed (distinguishes empty 200 from outage)
  const feedRes = await originGet(canonicalOrigin, "/api/feed", transport, { accept: "application/json" }, "/api/feed");
  if (feedRes.status !== 200) {
    throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/feed", `Feed endpoint returned HTTP ${feedRes.status}.`);
  }
  const feedJson = await readJsonResponse(feedRes, "/api/feed");
  if (
    feedJson.schema !== "pirate.community-feed/1" ||
    typeof feedJson.communityId !== "string" ||
    feedJson.communityId.toLowerCase() !== expectedCommunityId ||
    !Array.isArray(feedJson.posts)
  ) {
    throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/feed", "Feed response failed schema or communityId validation.");
  }
  const feedEntries: Array<{ postId: string; authorId: string; transactionHash: string }> = [];
  for (const item of feedJson.posts) {
    const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    const manifest = entry?.manifest && typeof entry.manifest === "object"
      ? (entry.manifest as Record<string, unknown>) : null;
    if (
      typeof manifest?.postId !== "string" || !BYTES32_RE.test(manifest.postId) ||
      typeof manifest?.authorId !== "string" || !BYTES32_RE.test(manifest.authorId) ||
      typeof entry?.transactionHash !== "string" || !BYTES32_RE.test(entry.transactionHash)
    ) {
      throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/feed", "Feed post entry missing valid postId, authorId, or transactionHash.");
    }
    feedEntries.push({
      postId: manifest.postId.toLowerCase(),
      authorId: manifest.authorId.toLowerCase(),
      transactionHash: entry.transactionHash.toLowerCase(),
    });
  }

  // 3. Select sample post: explicit samplePostId must exist (fail closed if missing);
  // baseline samplePostId is preserved by ID across reorder/additions.
  const explicitPostId = options.samplePostId?.toLowerCase();
  if (explicitPostId !== undefined && !BYTES32_RE.test(explicitPostId)) {
    throw new Web2HostInspectError("continuity_baseline_invalid", "continuity", "samplePostId", "Requested sample postId must be a 32-byte hex digest.");
  }
  const baselinePostId = options.baseline?.public.samplePost?.postId?.toLowerCase();
  const targetPostId = explicitPostId ?? baselinePostId;
  const selectedEntry = targetPostId !== undefined
    ? (feedEntries.find((e) => e.postId === targetPostId) ?? null)
    : (feedEntries[0] ?? null);
  if (explicitPostId !== undefined && selectedEntry === null) {
    throw new Web2HostInspectError("continuity_proof_invalid", "continuity", "samplePostId", "Explicitly requested sample postId was not found in /api/feed.");
  }

  let samplePost: ContinuitySamplePost | null = null;
  if (selectedEntry !== null) {
    const proofPath = `/api/public/posts/${selectedEntry.postId}/proof`;
    const proofRes = await originGet(canonicalOrigin, proofPath, transport, { accept: "application/json" }, proofPath);
    if (proofRes.status !== 200) {
      throw new Web2HostInspectError("continuity_proof_invalid", "continuity", proofPath, `Proof endpoint returned HTTP ${proofRes.status}.`);
    }
    const proofJson = await readJsonResponse(proofRes, proofPath);
    const post = proofJson.post && typeof proofJson.post === "object" && !Array.isArray(proofJson.post)
      ? (proofJson.post as Record<string, unknown>) : null;
    const media = Array.isArray(post?.media) ? (post.media as Array<Record<string, unknown>>) : null;
    const audioMedia = media?.find((m) => m && typeof m === "object" && m.role === "audio");
    const txHash = typeof proofJson.transactionHash === "string" ? proofJson.transactionHash.toLowerCase() : null;
    const blockNumber = typeof proofJson.blockNumber === "string" && DECIMAL_RE.test(proofJson.blockNumber) ? proofJson.blockNumber : null;
    if (
      proofJson.schema !== "pirate.community-publication-proof/1" ||
      !post || !txHash || txHash !== selectedEntry.transactionHash ||
      blockNumber === null ||
      typeof post.postId !== "string" || post.postId.toLowerCase() !== selectedEntry.postId ||
      typeof post.communityId !== "string" || post.communityId.toLowerCase() !== expectedCommunityId ||
      typeof post.authorId !== "string" || post.authorId.toLowerCase() !== selectedEntry.authorId ||
      !audioMedia || typeof audioMedia.uri !== "string" || audioMedia.uri.length === 0 ||
      typeof audioMedia.sha256 !== "string" || !BYTES32_RE.test(audioMedia.sha256) ||
      typeof audioMedia.byteLength !== "number" || !Number.isSafeInteger(audioMedia.byteLength) || audioMedia.byteLength <= 0
    ) {
      throw new Web2HostInspectError("continuity_proof_invalid", "continuity", proofPath, "Proof response failed stable field or feed cross-check verification.");
    }
    const proofAudioSha = audioMedia.sha256.toLowerCase();
    const stableProofSha256 = sha256Hex(
      canonical({
        postId: selectedEntry.postId,
        communityId: expectedCommunityId,
        authorId: selectedEntry.authorId,
        transactionHash: txHash,
        blockNumber,
        audio: {
          role: "audio",
          uri: audioMedia.uri,
          sha256: proofAudioSha,
          byteLength: audioMedia.byteLength,
        },
      }),
    );

    const audioPath = `/api/public/posts/${selectedEntry.postId}/audio`;
    const audioRes = await originGet(canonicalOrigin, audioPath, transport, { range: DEFAULT_AUDIO_RANGE }, audioPath);
    if (audioRes.status !== 206) {
      throw new Web2HostInspectError("continuity_audio_invalid", "continuity", audioPath, `Audio range request returned HTTP ${audioRes.status} instead of 206.`);
    }
    const audioMime = (audioRes.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (audioMime !== "audio/mpeg") {
      throw new Web2HostInspectError("continuity_audio_invalid", "continuity", audioPath, "Audio 206 response must have Content-Type audio/mpeg.");
    }
    const contentRange = audioRes.headers.get("content-range") ?? "";
    const crMatch = CONTENT_RANGE_RE.exec(contentRange);
    const audioBytes = await readBoundedBytes(audioRes, MAX_AUDIO_RANGE_BYTES, audioPath);
    if (!crMatch) {
      throw new Web2HostInspectError("continuity_audio_invalid", "continuity", audioPath, "Audio 206 response missing valid Content-Range header.");
    }
    const crStart = Number(crMatch[1]);
    const crEnd = Number(crMatch[2]);
    const crTotal = Number(crMatch[3]);
    const expectedEnd = Math.min(1023, crTotal - 1);
    const audioRangeSha256 = sha256Hex(audioBytes);
    if (
      crStart !== 0 || crTotal <= 0 || crTotal !== audioMedia.byteLength ||
      crEnd !== expectedEnd || audioBytes.byteLength !== crEnd - crStart + 1
    ) {
      throw new Web2HostInspectError("continuity_audio_invalid", "continuity", audioPath, "Audio 206 Content-Range disagreed with proof byteLength or requested range.");
    }
    if (crTotal === audioBytes.byteLength && `0x${audioRangeSha256}` !== proofAudioSha) {
      throw new Web2HostInspectError("continuity_audio_invalid", "continuity", audioPath, "Full short audio range SHA-256 disagreed with proof audio sha256.");
    }
    samplePost = {
      postId: selectedEntry.postId,
      transactionHash: txHash,
      blockNumber,
      audioByteLengthInProof: audioMedia.byteLength,
      stableProofSha256,
      audioRange: DEFAULT_AUDIO_RANGE,
      contentRange,
      audioTotalBytes: crTotal,
      audioByteLength: audioBytes.byteLength,
      audioRangeSha256,
    };
  }

  // 4. Optional runtime-only authenticated continuity (/api/session + /api/profile/owner)
  let authenticated: ContinuityAuthenticatedView = { status: "not_requested" };
  const authRequested = Boolean(options.authenticatedTransport || options.runtimeSession || options.authRequested);
  if (authRequested) {
    if (!options.authenticatedTransport && !options.runtimeSession) {
      authenticated = { status: "sign_in_pending", reason: "missing_runtime_auth" };
    } else {
      const authTransport = options.authenticatedTransport ?? ((req: Request) => {
        const target = new URL(req.url);
        if (target.origin !== canonicalOrigin.origin) {
          throw new Web2HostInspectError("continuity_auth_origin_mismatch", "continuity", "runtimeSession", "Refused to send community session outside signed canonical origin.");
        }
        const hdrs = new Headers(req.headers);
        hdrs.set("cookie", `__Host-community_session=${options.runtimeSession!.sessionToken}`);
        return transport(new Request(req, { headers: hdrs }));
      });
      const sessRes = await originGet(canonicalOrigin, "/api/session", authTransport, { accept: "application/json" }, "/api/session");
      if (sessRes.headers.get("access-control-allow-origin") !== null) {
        throw new Web2HostInspectError("continuity_private_cors_refused", "continuity", "/api/session", "Private session response must not emit Access-Control-Allow-Origin.");
      }
      if (sessRes.status === 401 || sessRes.status === 403) {
        authenticated = { status: "sign_in_pending", reason: "guest_or_expired_session" };
      } else if (sessRes.status !== 200) {
        throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/session", `Session endpoint returned HTTP ${sessRes.status}.`);
      } else {
        const sessJson = await readJsonResponse(sessRes, "/api/session");
        if (sessJson.authenticated !== true) {
          authenticated = { status: "sign_in_pending", reason: "guest_or_expired_session" };
        } else {
          if (
            typeof sessJson.authorId !== "string" || !BYTES32_RE.test(sessJson.authorId) ||
            typeof sessJson.mossAddress !== "string" || !ADDRESS_RE.test(sessJson.mossAddress)
          ) {
            throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/session", "Session response missing valid typed authorId or mossAddress.");
          }
          const profRes = await originGet(canonicalOrigin, "/api/profile/owner", authTransport, { accept: "application/json" }, "/api/profile/owner");
          if (profRes.headers.get("access-control-allow-origin") !== null) {
            throw new Web2HostInspectError("continuity_private_cors_refused", "continuity", "/api/profile/owner", "Private owner profile response must not emit Access-Control-Allow-Origin.");
          }
          if (profRes.status === 401 || profRes.status === 403) {
            authenticated = { status: "sign_in_pending", reason: "guest_or_expired_session" };
          } else if (profRes.status !== 200) {
            throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/profile/owner", `Owner profile endpoint returned HTTP ${profRes.status}.`);
          } else {
            const profJson = await readJsonResponse(profRes, "/api/profile/owner");
            const nested = profJson.profile && typeof profJson.profile === "object" && !Array.isArray(profJson.profile)
              ? (profJson.profile as Record<string, unknown>) : null;
            if (
              profJson.schema !== "pirate.community-profile-owner/1" ||
              typeof profJson.communityId !== "string" || profJson.communityId.toLowerCase() !== expectedCommunityId ||
              typeof profJson.accountId !== "string" || profJson.accountId.length === 0 || !nested ||
              nested.schema !== "pirate.community-profile/1" ||
              typeof nested.communityId !== "string" || nested.communityId.toLowerCase() !== expectedCommunityId ||
              typeof nested.authorId !== "string" || nested.authorId.toLowerCase() !== sessJson.authorId.toLowerCase() ||
              typeof nested.revision !== "number" || !Number.isSafeInteger(nested.revision) || nested.revision < 0 ||
              (nested.displayName !== null && typeof nested.displayName !== "string") ||
              (nested.bio !== null && typeof nested.bio !== "string") ||
              (nested.avatarRef !== null && typeof nested.avatarRef !== "string") ||
              (nested.coverRef !== null && typeof nested.coverRef !== "string")
            ) {
              throw new Web2HostInspectError("continuity_origin_unavailable", "continuity", "/api/profile/owner", "Owner profile response failed schema, communityId, or session identity validation.");
            }
            const stableProfile = {
              revision: nested.revision,
              displayName: nested.displayName,
              bio: nested.bio,
              avatarRef: nested.avatarRef,
              coverRef: nested.coverRef,
            };
            authenticated = {
              status: "verified",
              authorIdSha256: sha256Hex(sessJson.authorId.toLowerCase()),
              accountIdSha256: sha256Hex(profJson.accountId),
              walletSha256: sha256Hex(sessJson.mossAddress.toLowerCase()),
              profileRevision: stableProfile.revision,
              profileSha256: sha256Hex(canonical(stableProfile)),
              hasDisplayName: stableProfile.displayName !== null,
              hasBio: stableProfile.bio !== null,
              hasAvatar: stableProfile.avatarRef !== null,
              hasCover: stableProfile.coverRef !== null,
            };
          }
        }
      }
    }
  }

  return {
    schema: "pirate.web2-host-continuity/1",
    capturedAt: context.capturedAt,
    identity: { ...context.identity, communityId: expectedCommunityId },
    wizard: { ...context.wizard },
    public: {
      community: {
        status: "ok",
        communityId: expectedCommunityId,
        nameSha256: sha256Hex(commJson.name),
        postCount: commJson.posts.length,
      },
      feed: {
        status: feedEntries.length === 0 ? "empty" : "populated",
        postCount: feedEntries.length,
      },
      samplePost,
    },
    authenticated,
  };
}
