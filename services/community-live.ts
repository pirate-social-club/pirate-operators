import {
  accountSession,
  authenticatedWrite,
  type AccountSession,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { CommunityError, exact, insist, jsonBody, object, publicId, text } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  LIVE_BROADCAST_VERSION,
  LIVE_VERSION,
  type LiveBroadcastView,
  type LiveSetupView,
  type PublicLiveBroadcastView,
} from "../packages/community/live.ts";
import { requireAuthorizedOwner } from "../packages/community/owner-authorization.ts";
import type { OwnerVerification } from "../packages/community/owner-authorization-verifier.ts";
import { ownerOnly } from "../packages/community/owner-policy.ts";
import { localPublication, type LiveMediaTransport } from "./community-live-transport.ts";

interface LiveEnv {
  DB: D1Database;
  MEDIA: R2Bucket;
  LIVE_FUNDING_ADDRESS?: string;
  LIVE_SWARM_RECEIPT_DEBUG?: string;
}
interface LiveAuthorityRuntime {
  readonly config: CommunityConfig;
  readonly ports: {
    readonly ownerAuthorization?: unknown;
    readonly ownerVerification?: OwnerVerification;
    readonly liveTransport?: LiveMediaTransport;
  };
}
type LiveAuthority = () => Promise<LiveAuthorityRuntime>;

interface StoredLiveSetup extends Omit<LiveSetupView, "phase" | "confirmations" | "updatedAtMs"> {
  readonly updatedAtMs: number;
}
type StoredLiveBroadcast = LiveBroadcastView & { authorId?: string };

const REQUIRED_CONFIRMATIONS = 3;
const REPLAY_HOURS = 72;
const AMOUNT_DISPLAY = "1.11 xBZZ";
const DEFAULT_FUNDING_ADDRESS = "0x0000000000000000000000000000000000000001";
const CONFIRMING_AFTER_MS = 2_000;
const PREPARING_AFTER_MS = 5_000;
const READY_AFTER_MS = 8_000;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function key(communityId: string, id: string) {
  return `live/${communityId}/setup/${id}.json`;
}
function requestKey(communityId: string, accountId: string, requestId: string) {
  return `live/${communityId}/setup-request/${accountId}/${requestId}.json`;
}
function broadcastKey(communityId: string, id: string) {
  return `live/${communityId}/broadcast/${id}/broadcast.json`;
}
function broadcastFileKey(communityId: string, id: string, path: string) {
  return `live/${communityId}/broadcast/${id}/media/${path}`;
}
async function readJson<T>(bucket: R2Bucket, objectKey: string): Promise<T | null> {
  const stored = await bucket.get(objectKey);
  if (!stored) return null;
  return JSON.parse(await stored.text()) as T;
}
async function writeJson(bucket: R2Bucket, objectKey: string, value: unknown) {
  await bucket.put(objectKey, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json" },
  });
}
function phaseAt(createdAtMs: number, nowMs: number) {
  const elapsed = Math.max(0, nowMs - createdAtMs);
  if (elapsed >= READY_AFTER_MS)
    return { phase: "ready" as const, confirmations: REQUIRED_CONFIRMATIONS };
  if (elapsed >= PREPARING_AFTER_MS)
    return { phase: "preparing" as const, confirmations: REQUIRED_CONFIRMATIONS };
  if (elapsed >= CONFIRMING_AFTER_MS) {
    const count = Math.min(
      REQUIRED_CONFIRMATIONS,
      1 + Math.floor((elapsed - CONFIRMING_AFTER_MS) / 1_000),
    );
    return { phase: "confirming" as const, confirmations: count };
  }
  return { phase: "waiting" as const, confirmations: 0 };
}
function setupView(stored: StoredLiveSetup, nowMs: number): LiveSetupView {
  const progress = phaseAt(stored.createdAtMs, nowMs);
  return {
    ...stored,
    phase: progress.phase,
    confirmations: progress.confirmations,
    updatedAtMs: nowMs,
  };
}
function validSetup(value: StoredLiveSetup | null): StoredLiveSetup | null {
  if (
    !value ||
    value.schema !== LIVE_VERSION ||
    typeof value.id !== "string" ||
    typeof value.communityId !== "string" ||
    typeof value.accountId !== "string" ||
    typeof value.title !== "string" ||
    typeof value.createdAtMs !== "number" ||
    typeof value.paymentAddress !== "string"
  )
    return null;
  return value;
}
function validBroadcast(value: StoredLiveBroadcast | null): StoredLiveBroadcast | null {
  if (
    !value ||
    value.schema !== LIVE_BROADCAST_VERSION ||
    typeof value.id !== "string" ||
    typeof value.setupId !== "string" ||
    typeof value.communityId !== "string" ||
    typeof value.accountId !== "string" ||
    typeof value.postId !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(value.postId) ||
    typeof value.title !== "string" ||
    (value.state !== "live" && value.state !== "ended") ||
    typeof value.startedAtMs !== "number" ||
    typeof value.replayUntilMs !== "number"
  )
    return null;
  const slug = value.slug ?? liveSlug(value.title, value.postId);
  return { ...value, slug, postPath: livePostPath(slug), mediaTransport: value.mediaTransport ?? "local-service" };
}

type AdmissionState = "preparing" | "live" | "ended" | "unpublished";
interface BroadcastAuthority {
  readonly admissionState: AdmissionState;
  readonly revision: number;
  readonly broadcast: StoredLiveBroadcast;
}
function authorityFromRow(row: Record<string, unknown> | null | undefined): BroadcastAuthority | null {
  if (!row) return null;
  try {
    const broadcast = validBroadcast(JSON.parse(String(row.broadcast_json)) as StoredLiveBroadcast);
    const admissionState = String(row.admission_state) as AdmissionState;
    if (!broadcast || !["preparing", "live", "ended", "unpublished"].includes(admissionState)) return null;
    return { admissionState, revision: Number(row.revision), broadcast };
  } catch {
    return null;
  }
}
async function liveBroadcastTableExists(db: D1Database) {
  const row = await db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='live_broadcasts'`,
  ).first<Record<string, unknown>>();
  return !!row;
}
async function legacyBroadcastById(bucket: R2Bucket, communityId: string, id: string) {
  return validBroadcast(await readJson<StoredLiveBroadcast>(bucket, broadcastKey(communityId, id)));
}
async function legacyBroadcastByPostId(bucket: R2Bucket, communityId: string, postId: string) {
  const pointer = await readJson<{ id?: unknown }>(bucket, `live/${communityId}/post/${postId}/broadcast.json`);
  if (!pointer || typeof pointer.id !== "string") return null;
  const stored = await legacyBroadcastById(bucket, communityId, pointer.id);
  return stored?.postId === postId ? stored : null;
}
async function legacyBroadcastBySlug(bucket: R2Bucket, communityId: string, slug: string) {
  const id = /-([0-9a-f]{64})$/.exec(slug)?.[1];
  if (id) {
    const stored = await legacyBroadcastByPostId(bucket, communityId, `0x${id}`);
    if (stored?.slug === slug) return stored;
  }
  const pointer = await readJson<{ id?: unknown }>(bucket, `live/${communityId}/post-slug/${slug}/broadcast.json`);
  if (!pointer || typeof pointer.id !== "string") return null;
  const stored = await legacyBroadcastById(bucket, communityId, pointer.id);
  return stored?.slug === slug ? stored : null;
}
async function adoptLegacyBroadcast(db: D1Database, broadcast: StoredLiveBroadcast | null) {
  if (!broadcast || !(await liveBroadcastTableExists(db))) return;
  const admissionState = broadcast.state === "live" ? "live" : "ended";
  await db.prepare(
    `INSERT OR IGNORE INTO live_broadcasts
     (community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?)`,
  ).bind(
    broadcast.communityId, broadcast.id, broadcast.setupId, broadcast.accountId, broadcast.authorId ?? null,
    broadcast.postId, broadcast.slug, admissionState, JSON.stringify(broadcast),
    broadcast.startedAtMs, broadcast.createdAtMs, broadcast.updatedAtMs,
  ).run();
}
async function legacyLiveBroadcasts(bucket: R2Bucket, communityId: string) {
  const rows: StoredLiveBroadcast[] = [];
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({ prefix: `live/${communityId}/broadcast/`, delimiter: "/", cursor });
    for (const prefix of page.delimitedPrefixes) {
      const stored = validBroadcast(await readJson<StoredLiveBroadcast>(bucket, prefix + "broadcast.json"));
      if (stored?.communityId === communityId) rows.push(stored);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return rows;
}
async function broadcastAuthority(db: D1Database, communityId: string, id: string) {
  if (!(await liveBroadcastTableExists(db))) return null;
  const row = await db.prepare(
    `SELECT admission_state,broadcast_json,revision FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
  ).bind(communityId, id).first<Record<string, unknown>>();
  return authorityFromRow(row);
}
async function broadcastAuthorityBySetup(db: D1Database, communityId: string, setupId: string) {
  if (!(await liveBroadcastTableExists(db))) return null;
  const row = await db.prepare(
    `SELECT admission_state,broadcast_json,revision FROM live_broadcasts WHERE community_id=? AND setup_id=?`,
  ).bind(communityId, setupId).first<Record<string, unknown>>();
  return authorityFromRow(row);
}
async function visibleBroadcastAuthority(db: D1Database, communityId: string, column: "post_id" | "slug", value: string) {
  if (!(await liveBroadcastTableExists(db))) return null;
  const row = await db.prepare(
    `SELECT admission_state,broadcast_json,revision FROM live_broadcasts
     WHERE community_id=? AND ${column}=? AND admission_state IN ('live','ended')`,
  ).bind(communityId, value).first<Record<string, unknown>>();
  return authorityFromRow(row);
}
function playlistHasFirstPlayableMedia(playlist: string) {
  const init = /^#EXT-X-MAP:URI="init\.m4s"/m.test(playlist);
  const firstSegment = playlist.split(/\r?\n/).some((line) => line.trim() === "segment-1.m4s");
  return init && firstSegment;
}
async function admitAuthority(db: D1Database, broadcast: StoredLiveBroadcast) {
  if (!(await liveBroadcastTableExists(db))) return false;
  const now = Date.now();
  const result = await db.prepare(
    `UPDATE live_broadcasts SET admission_state='live', admitted_at_ms=?, revision=revision+1, updated_at_ms=?
     WHERE community_id=? AND broadcast_id=? AND admission_state='preparing'`,
  ).bind(now, now, broadcast.communityId, broadcast.id).run();
  return result.meta.changes === 1;
}
async function admitIfPlayable(
  db: D1Database,
  bucket: R2Bucket,
  configuredTransport: LiveMediaTransport | undefined,
  broadcast: StoredLiveBroadcast,
) {
  const authority = await broadcastAuthority(db, broadcast.communityId, broadcast.id);
  if (!authority || authority.admissionState !== "preparing") return false;
  let ready = false;
  if (broadcast.mediaTransport === "swarm") {
    ready = !!configuredTransport?.admissionReady && await configuredTransport.admissionReady(broadcast);
  } else {
    const object = await bucket.get(broadcastFileKey(broadcast.communityId, broadcast.id, "live.m3u8"));
    if (object) {
      const playlist = await object.text();
      const init = playlistHasFirstPlayableMedia(playlist)
        ? await bucket.head(broadcastFileKey(broadcast.communityId, broadcast.id, "init.m4s"))
        : null;
      const segment = init
        ? await bucket.head(broadcastFileKey(broadcast.communityId, broadcast.id, "segment-1.m4s"))
        : null;
      ready = !!init && !!segment;
    }
  }
  return ready ? await admitAuthority(db, broadcast) : false;
}
function validFileName(value: string | undefined): value is string {
  return !!value && FILE_NAME.test(value) && value !== "." && value !== ".." && !value.includes("%");
}
function liveSlug(title: string, postId: string) {
  const base = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/g, "") || "live";
  return `${base}-${postId.slice(2)}`;
}
function livePostPath(slug: string) {
  return `/posts/${slug}/`;
}
async function requireLiveOwner(
  authority: LiveAuthority,
  session: AccountSession,
) {
  const runtime = await authority();
  insist(
    ownerOnly(runtime.config.policies.admission),
    "live_unavailable",
    403,
  );
  insist(
    runtime.ports.ownerAuthorization !== undefined,
    "owner_authorization_unavailable",
    503,
  );
  await requireAuthorizedOwner(
    runtime.ports.ownerAuthorization,
    runtime.config,
    session.wallet,
    undefined,
    runtime.ports.ownerVerification,
  );
}
function contentType(path: string) {
  if (path.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (path.endsWith(".m4s") || path.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}
function broadcastTransport(
  broadcast: StoredLiveBroadcast,
  configured: LiveMediaTransport | undefined,
) {
  if (broadcast.mediaTransport !== "swarm") return null;
  insist(configured, "live_swarm_transport_unavailable", 503);
  return configured;
}
function publicBroadcast(row: StoredLiveBroadcast): PublicLiveBroadcastView {
  const { schema, communityId, postId, slug, postPath, title, state, startedAtMs, endedAtMs, replayUntilMs, playlistPath } = row;
  return { schema, communityId, postId, slug, postPath, title, state, startedAtMs, endedAtMs, replayUntilMs, playlistPath };
}
function publicExpiryReply(broadcast: StoredLiveBroadcast, nowMs: number) {
  return broadcast.state === "ended" && nowMs >= broadcast.replayUntilMs;
}

export async function findLiveBroadcastBySlug(
  db: D1Database,
  bucket: R2Bucket,
  communityId: string,
  slug: string,
): Promise<StoredLiveBroadcast | null> {
  insist(/^[a-z0-9][a-z0-9-]{1,80}$/.test(slug), "invalid_request", 400);
  const authority = await visibleBroadcastAuthority(db, communityId, "slug", slug);
  const legacy = authority ? null : await legacyBroadcastBySlug(bucket, communityId, slug);
  if (legacy) await adoptLegacyBroadcast(db, legacy);
  return authority?.broadcast ?? legacy;
}

/** List admitted broadcasts, carrying forward publicly admitted pre-authority R2 rows. */
export async function liveFeedPosts(db: D1Database, bucket: R2Bucket, communityId: string) {
  const rows: StoredLiveBroadcast[] = [];
  const represented = new Set<string>();
  if (await liveBroadcastTableExists(db)) {
    const result = await db.prepare(
      `SELECT admission_state,broadcast_json,revision FROM live_broadcasts
       WHERE community_id=? AND admission_state IN ('live','ended') ORDER BY created_at_ms DESC LIMIT 100`,
    ).bind(communityId).all<Record<string, unknown>>();
    for (const authority of result.results.map(authorityFromRow).filter((row): row is BroadcastAuthority => !!row)) {
      rows.push(authority.broadcast);
      represented.add(authority.broadcast.id);
      represented.add(authority.broadcast.postId);
    }
  }
  for (const legacy of await legacyLiveBroadcasts(bucket, communityId)) {
    if (!represented.has(legacy.id) && !represented.has(legacy.postId)) {
      await adoptLegacyBroadcast(db, legacy);
      rows.push(legacy);
    }
  }
  rows.sort((a, b) => b.startedAtMs - a.startedAtMs);
  return rows.map((row) => ({
    schema: "pirate.community-live-post/1" as const,
    postId: row.postId,
    slug: row.slug,
    title: row.title,
    ...(row.authorId ? { authorId: row.authorId } : {}),
    state: row.state,
    postUrl: row.postPath,
    startedAtMs: row.startedAtMs,
    ...(row.endedAtMs ? { endedAtMs: row.endedAtMs } : {}),
    replayUntilMs: row.replayUntilMs,
  }));
}

/** Local live setup and broadcast publication. The funding progression remains
 * an explicit fixture and never checks or moves real funds. Publication files
 * are local service objects in this slice, not a funded Swarm purchase. */
export async function communityLiveApi(
  request: Request,
  env: LiveEnv,
  context: AuthContext,
  reply: (body: unknown, status?: number) => Response,
  authority: LiveAuthority,
) {
  const url = new URL(request.url);
  const setupItem = /^\/api\/live\/setup\/([a-f0-9-]{36})(\/go-live)?$/.exec(url.pathname);
  const broadcastItem = /^\/api\/live\/broadcast\/([a-f0-9-]{36})(\/end|\/journal)?$/.exec(url.pathname);
  const broadcastFile = /^\/api\/live\/broadcast\/([a-f0-9-]{36})\/file\/([^/]+)$/.exec(url.pathname);
  const publicLive = /^\/api\/public\/live\/(0x[0-9a-f]{64})(?:\/([^/]+))?$/.exec(url.pathname);
  const publicLiveSlug = /^\/api\/public\/live-post\/([a-z0-9][a-z0-9-]{1,80})$/.exec(url.pathname);
  if (
    url.pathname !== "/api/live/setup" &&
    !setupItem &&
    !broadcastItem &&
    !broadcastFile &&
    !publicLive &&
    !publicLiveSlug
  )
    return null;
  insist(!url.search, "invalid_request", 400);
  const nowMs = Date.now();
  const liveRuntime = await authority();
  const configuredTransport = liveRuntime.ports.liveTransport;

  if (publicLiveSlug) {
    insist(request.method === "GET", "method_not_allowed", 405);
    const stored = await findLiveBroadcastBySlug(env.DB, env.MEDIA, context.communityId, publicLiveSlug[1]!);
    insist(stored && stored.slug === publicLiveSlug[1], "live_broadcast_not_found", 404);
    return reply({ broadcast: publicBroadcast(stored) });
  }

  if (publicLive) {
    insist(request.method === "GET" || request.method === "HEAD", "method_not_allowed", 405);
    const postId = publicLive[1]!;
    const visibleAuthority = await visibleBroadcastAuthority(env.DB, context.communityId, "post_id", postId);
    const legacyStored = visibleAuthority ? null : await legacyBroadcastByPostId(env.MEDIA, context.communityId, postId);
    if (legacyStored) await adoptLegacyBroadcast(env.DB, legacyStored);
    const stored = visibleAuthority?.broadcast ?? legacyStored;
    insist(stored && stored.postId === postId, "live_broadcast_not_found", 404);
    if (!publicLive[2]) return reply({ broadcast: publicBroadcast(stored) });
    const path = publicLive[2]!;
    insist(validFileName(path), "invalid_request", 400);
    insist(!publicExpiryReply(stored, nowMs), "live_replay_expired", 410);
    const headers = new Headers({
      "cache-control": path.endsWith(".m3u8") ? "no-store" : "public, max-age=31536000, immutable",
      "content-type": contentType(path),
    });
    const playbackTransport = broadcastTransport(stored, configuredTransport);
    if (playbackTransport) {
      const bytes = path.endsWith(".m3u8")
        ? await playbackTransport.readPlaylist(stored)
        : await playbackTransport.readMedia(stored, path);
      insist(bytes, "live_media_not_found", 404);
      const bodyBytes = new Uint8Array(bytes.byteLength);
      bodyBytes.set(bytes);
      return new Response(request.method === "HEAD" ? null : bodyBytes, { headers });
    }
    const objectKey = broadcastFileKey(context.communityId, stored.id, path);
    const media = await env.MEDIA.get(objectKey);
    insist(media, "live_media_not_found", 404);
    if (media.etag) headers.set("etag", media.etag);
    return new Response(request.method === "HEAD" ? null : media.body, { headers });
  }

  if (url.pathname === "/api/live/setup") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const session = await authenticatedWrite(request, env.DB, context);
    await requireLiveOwner(authority, session);
    const body = object(await jsonBody(request));
    exact(body, ["requestId", "title"]);
    const requestId = text(body.requestId, 128);
    insist(/^[a-zA-Z0-9_-]{16,128}$/.test(requestId), "invalid_request", 400);
    const title = text(body.title, 300).trim();
    insist(title, "invalid_request", 400);
    const idemKey = requestKey(context.communityId, session.account_id, requestId);
    const existingPointer = await readJson<{ id?: unknown }>(env.MEDIA, idemKey);
    if (existingPointer && typeof existingPointer.id === "string") {
      const existing = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(context.communityId, existingPointer.id)));
      insist(existing, "live_setup_not_found", 404);
      return reply({ setup: setupView(existing, nowMs) });
    }
    const id = crypto.randomUUID();
    const stored: StoredLiveSetup = {
      schema: LIVE_VERSION,
      id,
      communityId: context.communityId,
      accountId: session.account_id,
      title,
      requiredConfirmations: REQUIRED_CONFIRMATIONS,
      amountDisplay: AMOUNT_DISPLAY,
      network: "Gnosis",
      paymentAddress: env.LIVE_FUNDING_ADDRESS ?? DEFAULT_FUNDING_ADDRESS,
      fundedUntilMs: nowMs + REPLAY_HOURS * 60 * 60 * 1000,
      replayHours: REPLAY_HOURS,
      fundingMode: "local-fixture",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    await writeJson(env.MEDIA, key(context.communityId, id), stored);
    await writeJson(env.MEDIA, idemKey, { id });
    return reply({ setup: setupView(stored, nowMs) }, 201);
  }

  if (setupItem) {
    const id = setupItem[1]!;
    const read = request.method === "GET";
    const session = read
      ? await accountSession(request, env.DB, context)
      : await authenticatedWrite(request, env.DB, context);
    const stored = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(context.communityId, id)));
    insist(
      stored && stored.accountId === session.account_id && stored.communityId === context.communityId,
      "live_setup_not_found",
      404,
    );
    if (!setupItem[2]) {
      insist(read, "method_not_allowed", 405);
      return reply({ setup: setupView(stored, nowMs) });
    }
    insist(request.method === "POST", "method_not_allowed", 405);
    await requireLiveOwner(authority, session);
    const current = setupView(stored, nowMs);
    insist(current.phase === "ready", "live_setup_not_ready", 409);
    const authorityTable = await liveBroadcastTableExists(env.DB);
    if (authorityTable) {
      const existingAuthority = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
      if (existingAuthority) return reply({ setup: current, broadcast: existingAuthority.broadcast });
    } else {
      const pointer = await readJson<{ id?: unknown }>(env.MEDIA, `live/${context.communityId}/setup/${id}/broadcast.json`);
      if (pointer && typeof pointer.id === "string") {
        const existing = await legacyBroadcastById(env.MEDIA, context.communityId, pointer.id);
        insist(existing, "live_broadcast_not_found", 404);
        return reply({ setup: current, broadcast: existing });
      }
      insist(false, "live_admission_migration_required", 503);
    }
    const broadcastId = crypto.randomUUID();
    const postId = publicId();
    const slug = liveSlug(stored.title, postId);
    const broadcast: StoredLiveBroadcast = {
      schema: LIVE_BROADCAST_VERSION,
      id: broadcastId,
      setupId: id,
      authorId: session.author_id,
      communityId: context.communityId,
      accountId: session.account_id,
      postId,
      slug,
      postPath: livePostPath(slug),
      title: stored.title,
      state: "live",
      startedAtMs: nowMs,
      replayUntilMs: nowMs + stored.replayHours * 60 * 60 * 1000,
      playlistPath: "live.m3u8",
      mediaTransport: configuredTransport ? "swarm" : "local-service",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    for (const legacy of await legacyLiveBroadcasts(env.MEDIA, context.communityId))
      await adoptLegacyBroadcast(env.DB, legacy);
    const upgradedExisting = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
    if (upgradedExisting) return reply({ setup: current, broadcast: upgradedExisting.broadcast });
    const active = await env.DB.prepare(
      `SELECT broadcast_id FROM live_broadcasts WHERE community_id=? AND admission_state IN ('preparing','live') LIMIT 1`,
    ).bind(context.communityId).first<Record<string, unknown>>();
    insist(!active, "live_broadcast_active", 409);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO live_broadcasts
       (community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,created_at_ms,updated_at_ms)
       VALUES (?,?,?,?,?,?,?,'preparing',?,0,?,?)`,
    ).bind(
      context.communityId, broadcastId, id, session.account_id, session.author_id ?? null,
      postId, slug, JSON.stringify(broadcast), nowMs, nowMs,
    ).run();
    const admittedAuthority = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
    if (!admittedAuthority) {
      const conflictingActive = await env.DB.prepare(
        `SELECT broadcast_id FROM live_broadcasts WHERE community_id=? AND admission_state IN ('preparing','live') LIMIT 1`,
      ).bind(context.communityId).first<Record<string, unknown>>();
      insist(!conflictingActive, "live_broadcast_active", 409);
      insist(false, "live_broadcast_not_found", 404);
    }
    return reply({ setup: current, broadcast: admittedAuthority.broadcast },
      admittedAuthority.broadcast.id === broadcastId ? 201 : 200);
  }

  const item = broadcastItem ?? broadcastFile;
  const id = item![1]!;
  const read = request.method === "GET";
  const session = read
    ? await accountSession(request, env.DB, context)
    : await authenticatedWrite(request, env.DB, context);
  const broadcastOwnerAuthority = await broadcastAuthority(env.DB, context.communityId, id);
  const stored = broadcastOwnerAuthority?.broadcast ?? await legacyBroadcastById(env.MEDIA, context.communityId, id);
  insist(
    stored && stored.accountId === session.account_id && stored.communityId === context.communityId,
    "live_broadcast_not_found",
    404,
  );
  if (broadcastFile) {
    insist(request.method === "PUT", "method_not_allowed", 405);
    insist(stored.state === "live", "live_broadcast_ended", 409);
    const path = broadcastFile[2]!;
    insist(validFileName(path), "invalid_request", 400);
    const length = Number(request.headers.get("content-length") ?? "0");
    insist(Number.isSafeInteger(length) && length > 0 && length <= 16 * 1024 * 1024, "invalid_live_media", 400);
    const body = await request.arrayBuffer();
    insist(body.byteLength === length, "invalid_live_media", 400);
    await env.MEDIA.put(broadcastFileKey(context.communityId, id, path), body, {
      httpMetadata: { contentType: contentType(path) },
    });
    const uploadTransport = broadcastTransport(stored, configuredTransport);
    const captureHeader = Number(request.headers.get("x-live-capture-completed-at-ms"));
    const captureCompletedAtMs = Number.isSafeInteger(captureHeader) && captureHeader > 0 ? captureHeader : undefined;
    if (uploadTransport)
      await uploadTransport.accept({
        broadcast: stored,
        path,
        bytes: new Uint8Array(body),
        contentType: contentType(path),
        ...(captureCompletedAtMs ? { captureCompletedAtMs } : {}),
      });
    await admitIfPlayable(env.DB, env.MEDIA, configuredTransport, stored);
    return reply({ stored: true }, 201);
  }
  if (!broadcastItem![2]) {
    insist(read, "method_not_allowed", 405);
    await admitIfPlayable(env.DB, env.MEDIA, configuredTransport, stored);
    const readTransport = broadcastTransport(stored, configuredTransport);
    const publication = readTransport ? await readTransport.status(stored) : localPublication();
    return reply({ broadcast: { ...stored, publication } });
  }
  if (broadcastItem![2] === "/journal") {
    insist(read, "method_not_allowed", 405);
    insist(env.LIVE_SWARM_RECEIPT_DEBUG === "1", "live_broadcast_not_found", 404);
    const journalTransport = broadcastTransport(stored, configuredTransport);
    insist(journalTransport?.journal, "live_publication_journal_unavailable", 404);
    return reply(await journalTransport.journal(stored));
  }
  insist(request.method === "POST", "method_not_allowed", 405);
  exact(await jsonBody(request), []);
  if (stored.state === "ended") return reply({ broadcast: stored });
  const endTransport = broadcastTransport(stored, configuredTransport);
  let finalizationError: CommunityError | undefined;
  if (endTransport) {
    try {
      await endTransport.finalize(stored);
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
      finalizationError = error;
    }
  }
  await admitIfPlayable(env.DB, env.MEDIA, configuredTransport, stored);
  let cancelUnpublished = false;
  if (finalizationError) {
    const currentAuthority = await broadcastAuthority(env.DB, context.communityId, id);
    if (currentAuthority?.admissionState !== "preparing") throw finalizationError;
    cancelUnpublished = true;
  }
  const terminalWriteAtMs = Date.now();
  const ended: StoredLiveBroadcast = {
    ...stored,
    state: "ended",
    endedAtMs: terminalWriteAtMs,
    updatedAtMs: terminalWriteAtMs,
  };
  const terminalJson = JSON.stringify(ended);
  if (broadcastOwnerAuthority) {
    const writeResult = await env.DB.prepare(
      `UPDATE live_broadcasts SET broadcast_json=?,
       admission_state=CASE WHEN admission_state IN ('live','ended') THEN 'ended' ELSE 'unpublished' END,
       revision=revision+1, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=?${cancelUnpublished ? " AND admission_state='preparing'" : ""}`,
    ).bind(terminalJson, terminalWriteAtMs, context.communityId, id).run();
    if (writeResult.meta.changes !== 1 && cancelUnpublished && finalizationError) throw finalizationError;
    insist(writeResult.meta.changes === 1, "live_broadcast_not_found", 404);
  } else {
    await writeJson(env.MEDIA, broadcastKey(context.communityId, id), ended);
  }
  const terminalWriteCompletedAtMs = Date.now();
  const publication = endTransport ? await endTransport.status(ended) : localPublication();
  return reply({ broadcast: { ...ended, terminalWriteCompletedAtMs, publication } });
}
