import type {
  CommunityClientConfig,
  CommunityFeed,
  PublicSongView,
} from "../api-contract.ts";
import type { PublicProfile } from "../../../../packages/community-profile/contracts.ts";
import { decodeProfile } from "../shell/profiles/client.ts";
import type { ShellPostAuthors } from "../shell/interfaces.ts";
import type { SongPlaybackGrant } from "../shell/playback-access.ts";
import { songArtworkSrc } from "../shell/song-artwork.ts";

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
  readonly avatarUrl?: string;
  readonly coverUrl?: string;
}

/** A list in its order, with null for a song that this page cannot show. */
export type ListenerRows = readonly (PublicSongView | null)[];

export interface ListenerSnapshot {
  readonly boot: CommunityClientConfig;
  readonly community: ListenerCommunitySummary;
  readonly feed: CommunityFeed;
  readonly rows: ListenerRows;
  readonly authors?: ShellPostAuthors;
}

const BYTES32 = /^0x[0-9a-f]{64}$/;
const isMark = (value: unknown): value is string =>
  typeof value === "string" && BYTES32.test(value);
export const LISTENER_READ_TIMEOUT_MS = 10_000;
const COMMUNITY_AVATAR_PATH = "/api/public/community/avatar.jpg";
const COMMUNITY_COVER_PATH = "/api/public/community/cover.jpg";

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

export function activeSongPostId(hash: string): string | null {
  if (!hash.startsWith("#song-")) return null;
  const postId = hash.slice(6);
  return BYTES32.test(postId) ? postId : "invalid";
}

/** Only carry a song identity across origins. Gateway paths and queries stay local. */
export function canonicalCommunityHref(
  canonicalOrigin: string,
  hash = "",
): string {
  const id = activeSongPostId(hash);
  return id && id !== "invalid"
    ? canonicalSongHref(canonicalOrigin, id)
    : `${requireHttpsOrigin(canonicalOrigin)}/#/`;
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

async function fetchPublic<T>(
  fetcher: typeof fetch,
  url: string,
  accept: string,
  read: (response: Response) => Promise<T>,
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
      headers: { accept },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`listener_read_failed:${response.status}`);
    }
    return await read(response);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

const fetchPublicJson = <T>(
  fetcher: typeof fetch,
  url: string,
  signal?: AbortSignal,
  timeoutMs?: number,
) =>
  fetchPublic(
    fetcher,
    url,
    "application/json",
    async (response) => (await response.json()) as T,
    signal,
    timeoutMs,
  );

/**
 * The community picture as a data URL. The shared avatar's <img> cannot leave
 * cookies out, so the page reads the picture itself. Undefined when it cannot.
 */
export async function fetchCommunityPicture(
  url: string,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const bytes = await fetchPublic(
      fetcher,
      url,
      "image/jpeg",
      async (response) => new Uint8Array(await response.arrayBuffer()),
      signal,
    );
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `data:image/jpeg;base64,${btoa(binary)}`;
  } catch {
    return undefined;
  }
}

function parseSongView(
  canonicalOrigin: string,
  raw: unknown,
): PublicSongView | null {
  if (!isRecord(raw) || !isRecord(raw.manifest)) {
    return null;
  }
  const manifest = raw.manifest;
  const schema = manifest.schema;
  if (
    schema !== "pirate.community-post/1" &&
    schema !== "pirate.community-post/2" &&
    schema !== "pirate.community-post/3" &&
    schema !== "pirate.community-post/4"
  )
    return null;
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
    !manifest.language.trim() ||
    (manifest.rating !== "general" && manifest.rating !== "adult") ||
    typeof raw.audioUrl !== "string" ||
    typeof raw.transactionHash !== "string" ||
    !BYTES32.test(raw.transactionHash)
  ) {
    return null;
  }
  try {
    new URL(raw.audioUrl, canonicalOrigin);
  } catch {
    return null;
  }
  let audioUrl: string;
  try {
    audioUrl = canonicalAudioUrl(canonicalOrigin, postId, raw.audioUrl);
  } catch (error) {
    if (error instanceof Error && error.message === "invalid_audio_url")
      return null;
    throw error;
  }
  const artwork = songArtworkSrc({
    manifest: { postId },
    ...(typeof raw.artworkUrl === "string"
      ? { artworkUrl: raw.artworkUrl }
      : {}),
  });
  const artist = typeof raw.artist === "string" ? raw.artist.trim() : "";
  return {
    manifest: {
      schema,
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
    audioUrl,
    postUrl: canonicalSongHref(canonicalOrigin, postId),
    transactionHash: raw.transactionHash,
    ...(artwork ? { artworkUrl: canonicalOrigin + artwork } : {}),
    ...(artist ? { artist } : {}),
    ...(typeof raw.lyricsText === "string"
      ? { lyricsText: raw.lyricsText }
      : {}),
  };
}

function parseSongs(
  origin: string,
  communityId: string,
  raw: readonly unknown[],
) {
  const rows = raw.map((row) => {
    // Optional identity fields are authoritative even on an unusable post.
    for (const part of [row, isRecord(row) ? row.manifest : undefined]) {
      if (
        isRecord(part) &&
        ((part.communityId !== undefined && part.communityId !== communityId) ||
          (part.canonicalOrigin !== undefined &&
            part.canonicalOrigin !== origin))
      )
        throw new Error("invalid_public_feed");
    }
    return parseSongView(origin, row);
  });
  return { rows, posts: rows.filter((song) => song !== null) };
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
        !Array.isArray(body.profiles) ||
        body.profiles.length > slice.length
      ) {
        return undefined;
      }
      const pending = new Set(slice);
      for (const entry of body.profiles) {
        const profile = decodeProfile(entry, communityId);
        if (!pending.delete(profile.authorId)) return undefined;
        profiles.push(profile);
      }
    }
    // Members' own pictures stay on their profile page.
    return {
      communityId,
      rows: profiles.map((profile) => ({
        authorId: profile.authorId,
        displayName: profile.displayName ?? undefined,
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
  const origin = requireHttpsOrigin(config.canonicalOrigin);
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
    (rawCommunity.canonicalOrigin !== undefined &&
      rawCommunity.canonicalOrigin !== origin) ||
    typeof rawCommunity.name !== "string" ||
    typeof rawCommunity.description !== "string"
  ) {
    throw new Error("invalid_public_community");
  }

  if (
    !isRecord(rawFeed) ||
    rawFeed.schema !== "pirate.community-feed/1" ||
    rawFeed.communityId !== boot.communityId ||
    (rawFeed.canonicalOrigin !== undefined &&
      rawFeed.canonicalOrigin !== origin) ||
    !Array.isArray(rawFeed.posts)
  ) {
    throw new Error("invalid_public_feed");
  }

  const { rows, posts } = parseSongs(origin, boot.communityId, rawFeed.posts);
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
      ...(rawCommunity.avatarUrl === COMMUNITY_AVATAR_PATH
        ? { avatarUrl: origin + COMMUNITY_AVATAR_PATH }
        : {}),
      ...(rawCommunity.coverUrl === COMMUNITY_COVER_PATH
        ? { coverUrl: origin + COMMUNITY_COVER_PATH }
        : {}),
    },
    rows,
    feed: {
      schema: "pirate.community-feed/1",
      communityId: boot.communityId,
      posts,
      ...(isMark(rawFeed.older) ? { older: rawFeed.older } : {}),
    },
    authors,
  };
}

export interface ListenerSongs {
  readonly rows: ListenerRows;
  readonly posts: readonly PublicSongView[];
  /** Only the authors that were not known yet. */
  readonly authors?: ShellPostAuthors;
}
type Known = (authorId: string) => boolean;

async function readSongs<T>(
  { boot }: ListenerSnapshot,
  path: string,
  rowsOf: (answer: unknown) => { rows: readonly unknown[] } & T,
  known: Known,
  fetcher: typeof fetch,
  signal?: AbortSignal,
) {
  const { canonicalOrigin, communityId } = boot,
    { rows: raw, ...rest } = rowsOf(
      await fetchPublicJson<unknown>(fetcher, canonicalOrigin + path, signal, 20_000),
    ),
    { rows, posts } = parseSongs(canonicalOrigin, communityId, raw);
  return {
    ...rest,
    rows,
    posts,
    authors: await fetchPublicAuthors(
      canonicalOrigin,
      communityId,
      posts.map((song) => song.manifest.authorId).filter((id) => !known(id)),
      fetcher,
      signal,
    ),
  };
}

/** The songs behind this one in the list, newest first. */
export const fetchOlderSongs = (
  snapshot: ListenerSnapshot,
  after: string,
  known: Known,
  signal?: AbortSignal,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<ListenerSongs & { readonly next: string | null }> =>
  readSongs(
    snapshot,
    `/api/public/songs?after=${after}`,
    (page) => {
      if (
        !isRecord(page) ||
        page.schema !== "pirate.community-songs/1" ||
        page.communityId !== snapshot.boot.communityId ||
        !Array.isArray(page.posts) ||
        !(page.next === null || (isMark(page.next) && page.next !== after))
      )
        throw new Error("invalid_public_songs");
      return { rows: page.posts, next: page.next };
    },
    known,
    fetcher,
    signal,
  );

/** One song, however old. Null when the community does not have it (any more),
 * and no song when this page does not know its format. */
export async function fetchLinkedSong(
  snapshot: ListenerSnapshot,
  postId: string,
  known: Known,
  signal?: AbortSignal,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<ListenerSongs | null> {
  try {
    const found = await readSongs(
      snapshot,
      `/api/public/posts/${postId}`,
      (song) => ({ rows: [song] }),
      known,
      fetcher,
      signal,
    );
    if (found.posts.some((song) => song.manifest.postId !== postId))
      throw new Error("invalid_public_song");
    return found;
  } catch (error) {
    if (error instanceof Error && error.message === "listener_read_failed:404")
      return null;
    throw error;
  }
}
