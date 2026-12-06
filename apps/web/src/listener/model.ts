import type {
  CommunityClientConfig,
  CommunityFeed,
  PublicSongView,
} from "../api-contract.ts";
import type { PublicProfile } from "../../../../packages/community-profile/contracts.ts";
import type { ShellPostAuthors } from "../shell/interfaces.ts";
import type { SongPlaybackGrant } from "../shell/playback-access.ts";

export interface ListenerEntranceConfig {
  readonly schema: "pirate.listener-entrance-config/1";
  readonly canonicalOrigin: string;
  readonly expectedCommunityId?: string;
}

export interface ListenerCommunitySummary {
  readonly communityId: string;
  readonly name: string;
  readonly description: string;
  readonly lang: string;
  readonly dir: "ltr" | "rtl";
}

export interface ListenerSnapshot {
  readonly boot: CommunityClientConfig;
  readonly community: ListenerCommunitySummary;
  readonly feed: CommunityFeed;
  readonly authors?: ShellPostAuthors;
}

const BYTES32 = /^0x[0-9a-f]{64}$/;
export const LISTENER_READ_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function requireHttpsOrigin(value: unknown): string {
  if (typeof value !== "string" || !value || /[\s\\]/.test(value)) {
    throw new Error("invalid_canonical_origin");
  }
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.origin !== value
  ) {
    throw new Error("invalid_canonical_origin");
  }
  return url.origin;
}

export function parseListenerConfig(raw: unknown): ListenerEntranceConfig {
  if (!isRecord(raw) || raw.schema !== "pirate.listener-entrance-config/1") {
    throw new Error("invalid_listener_config");
  }
  const canonicalOrigin = requireHttpsOrigin(raw.canonicalOrigin);
  const expectedCommunityId = raw.expectedCommunityId;
  if (
    expectedCommunityId !== undefined &&
    (typeof expectedCommunityId !== "string" ||
      !BYTES32.test(expectedCommunityId))
  ) {
    throw new Error("invalid_expected_community_id");
  }
  return Object.freeze({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    ...(expectedCommunityId !== undefined ? { expectedCommunityId } : {}),
  });
}

export function verifyListenerBootstrap(
  raw: unknown,
  config: ListenerEntranceConfig,
): CommunityClientConfig {
  if (!isRecord(raw)) throw new Error("invalid_client_bootstrap");
  if (
    raw.schema !== "pirate.community-client-config/1" ||
    raw.canonicalOrigin !== config.canonicalOrigin ||
    raw.apiBase !== "/api" ||
    raw.fixture === true ||
    typeof raw.communityId !== "string" ||
    !BYTES32.test(raw.communityId) ||
    (config.expectedCommunityId !== undefined &&
      raw.communityId !== config.expectedCommunityId) ||
    !Array.isArray(raw.protocolVersions) ||
    !raw.protocolVersions.includes(1) ||
    typeof raw.defaultLanguage !== "string" ||
    !Array.isArray(raw.supportedLanguages) ||
    !Array.isArray(raw.mirrors)
  ) {
    throw new Error("invalid_client_bootstrap");
  }
  return raw as unknown as CommunityClientConfig;
}

/**
 * Collapse leading slashes and backslashes before assigning to the canonical
 * HTTPS origin so a gateway path like //outside.invalid/x cannot change host.
 */
export function canonicalCommunityHref(
  canonicalOrigin: string,
  pathname = "/",
): string {
  const origin = requireHttpsOrigin(canonicalOrigin);
  const cleaned = pathname.replace(/^[/\\]+/, "");
  const url = new URL(origin);
  url.pathname = `/${cleaned}`;
  if (url.origin !== origin) return `${origin}/#/`;
  if (!cleaned) url.hash = "#/";
  return url.href;
}

export function canonicalSongHref(
  canonicalOrigin: string,
  postId: string,
): string {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(postId)) throw new Error("invalid_post_id");
  return `${origin}/#song-${postId}`;
}

export function canonicalSongProofHref(
  canonicalOrigin: string,
  postId: string,
): string {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(postId)) throw new Error("invalid_post_id");
  return `${origin}/api/public/posts/${postId}/proof`;
}

export function canonicalSongSingHref(
  canonicalOrigin: string,
  postId: string,
): string {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(postId)) throw new Error("invalid_post_id");
  return `${origin}/?sing=${postId}#song-${postId}`;
}

export function canonicalProfileHref(
  canonicalOrigin: string,
  authorId: string,
): string {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(authorId)) throw new Error("invalid_author_id");
  return `${origin}/#profile-${authorId}`;
}

export function canonicalAudioUrl(
  canonicalOrigin: string,
  postId: string,
  audioUrl: string,
): string {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(postId)) throw new Error("invalid_post_id");
  if (
    typeof audioUrl !== "string" ||
    !audioUrl ||
    audioUrl.startsWith("//") ||
    audioUrl.includes("\\")
  ) {
    throw new Error("invalid_audio_url");
  }
  const resolved = new URL(audioUrl, origin);
  if (
    resolved.origin !== origin ||
    resolved.protocol !== "https:" ||
    resolved.username ||
    resolved.password ||
    resolved.search ||
    resolved.hash ||
    resolved.pathname !== `/api/public/posts/${postId}/audio`
  ) {
    throw new Error("invalid_audio_url");
  }
  return resolved.href;
}

export function canonicalPublicMediaUrl(
  canonicalOrigin: string,
  mediaPath: string | null | undefined,
): string | undefined {
  if (!mediaPath || typeof mediaPath !== "string") return undefined;
  if (
    !mediaPath.startsWith("/api/public/") ||
    mediaPath.startsWith("//") ||
    mediaPath.includes("\\") ||
    mediaPath.includes("?") ||
    mediaPath.includes("#") ||
    /%2f|%5c/i.test(mediaPath)
  ) {
    return undefined;
  }
  try {
    const origin = requireHttpsOrigin(canonicalOrigin);
    const resolved = new URL(mediaPath, origin);
    return resolved.origin === origin && resolved.pathname === mediaPath
      ? resolved.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function canonicalPlaybackAccess(
  canonicalOrigin: string,
  postId: string,
  audioUrl: string,
): SongPlaybackGrant {
  return {
    playback_url: canonicalAudioUrl(canonicalOrigin, postId, audioUrl),
  };
}

/**
 * Meta Content-Security-Policy for the IPFS listener mirror. Meta elements
 * cannot carry frame-ancestors; connect-src, media-src and img-src allow only
 * 'self' and the fixed canonical HTTPS origin.
 */
export function listenerContentSecurityPolicy(canonicalOrigin: string): string {
  const origin = requireHttpsOrigin(canonicalOrigin);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: ${origin}`,
    `media-src 'self' ${origin}`,
    "font-src 'self'",
    `connect-src 'self' ${origin}`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
  ].join("; ");
}

async function fetchPublicJson<T>(
  fetcher: typeof fetch,
  url: string,
  signal?: AbortSignal,
  timeoutMs = LISTENER_READ_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const response = await fetcher(url, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`listener_read_failed:${response.status}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function validateSongView(
  canonicalOrigin: string,
  raw: unknown,
): PublicSongView {
  if (!isRecord(raw) || !isRecord(raw.manifest)) {
    throw new Error("invalid_public_song");
  }
  const manifest = raw.manifest;
  const postId = manifest.postId;
  const authorId = manifest.authorId;
  if (
    typeof postId !== "string" ||
    !BYTES32.test(postId) ||
    typeof authorId !== "string" ||
    !BYTES32.test(authorId) ||
    typeof manifest.title !== "string" ||
    !manifest.title.trim() ||
    typeof manifest.language !== "string" ||
    (manifest.rating !== "general" && manifest.rating !== "adult") ||
    typeof raw.audioUrl !== "string" ||
    typeof raw.transactionHash !== "string" ||
    !BYTES32.test(raw.transactionHash)
  ) {
    throw new Error("invalid_public_song");
  }
  return {
    manifest: {
      schema: manifest.schema as PublicSongView["manifest"]["schema"],
      postId,
      authorId,
      title: manifest.title,
      language: manifest.language,
      rating: manifest.rating,
      ...(manifest.declarationSource === "operator_declared"
        ? { declarationSource: "operator_declared" }
        : {}),
      ...(manifest.automatedContent === "deferred"
        ? { automatedContent: "deferred" }
        : {}),
    },
    audioUrl: canonicalAudioUrl(canonicalOrigin, postId, raw.audioUrl),
    postUrl: canonicalSongHref(canonicalOrigin, postId),
    transactionHash: raw.transactionHash,
    ...(typeof raw.lyricsText === "string" ? { lyricsText: raw.lyricsText } : {}),
  };
}

async function fetchPublicAuthors(
  canonicalOrigin: string,
  communityId: string,
  authorIds: readonly string[],
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<ShellPostAuthors | undefined> {
  const unique = [...new Set(authorIds)];
  if (unique.length === 0 || unique.length > 100) return undefined;
  try {
    const profiles: PublicProfile[] = [];
    for (let start = 0; start < unique.length; start += 32) {
      const slice = unique.slice(start, start + 32);
      const body = await fetchPublicJson<{
        schema?: unknown;
        communityId?: unknown;
        profiles?: unknown;
      }>(
        fetcher,
        `${canonicalOrigin}/api/public/authors?ids=${slice.join(",")}`,
        signal,
      );
      if (
        body.schema !== "pirate.community-profile-list/1" ||
        body.communityId !== communityId ||
        !Array.isArray(body.profiles)
      ) {
        return undefined;
      }
      for (const entry of body.profiles) {
        if (
          isRecord(entry) &&
          entry.schema === "pirate.community-profile/1" &&
          entry.communityId === communityId &&
          typeof entry.authorId === "string" &&
          BYTES32.test(entry.authorId)
        ) {
          profiles.push(entry as unknown as PublicProfile);
        }
      }
    }
    return {
      communityId,
      rows: profiles.map((profile) => ({
        authorId: profile.authorId,
        displayName: profile.displayName ?? undefined,
        avatarRef: canonicalPublicMediaUrl(canonicalOrigin, profile.avatarRef),
        profileHref: canonicalProfileHref(canonicalOrigin, profile.authorId),
      })),
    };
  } catch {
    return undefined;
  }
}

/**
 * Fetch only the signed-out public resources the listener page uses, with
 * credentials omitted. Never calls /api/session or /api/capabilities.
 */
export async function fetchListenerCommunity(
  config: ListenerEntranceConfig,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
  signal?: AbortSignal,
): Promise<ListenerSnapshot> {
  const origin = config.canonicalOrigin;
  const [rawBoot, rawCommunity, rawFeed] = await Promise.all([
    fetchPublicJson<unknown>(
      fetcher,
      `${origin}/.well-known/pirate-client.json`,
      signal,
    ),
    fetchPublicJson<unknown>(fetcher, `${origin}/api/public/community`, signal),
    fetchPublicJson<unknown>(fetcher, `${origin}/api/feed`, signal),
  ]);

  const boot = verifyListenerBootstrap(rawBoot, config);
  if (
    !isRecord(rawCommunity) ||
    rawCommunity.communityId !== boot.communityId ||
    typeof rawCommunity.name !== "string" ||
    typeof rawCommunity.description !== "string"
  ) {
    throw new Error("invalid_public_community");
  }

  if (
    !isRecord(rawFeed) ||
    rawFeed.schema !== "pirate.community-feed/1" ||
    rawFeed.communityId !== boot.communityId ||
    !Array.isArray(rawFeed.posts)
  ) {
    throw new Error("invalid_public_feed");
  }

  const posts = rawFeed.posts.map((song) => validateSongView(origin, song));
  const authors =
    posts.length > 0
      ? await fetchPublicAuthors(
          origin,
          boot.communityId,
          posts.map((song) => song.manifest.authorId),
          fetcher,
          signal,
        )
      : undefined;

  return {
    boot,
    community: {
      communityId: boot.communityId,
      name: rawCommunity.name,
      description: rawCommunity.description,
      lang: typeof rawCommunity.lang === "string" ? rawCommunity.lang : "en",
      dir: rawCommunity.dir === "rtl" ? "rtl" : "ltr",
    },
    feed: {
      schema: "pirate.community-feed/1",
      communityId: boot.communityId,
      posts,
    },
    authors,
  };
}
