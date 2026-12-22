// FROZEN. Do not edit, format or regenerate to make a test pass.
// How the first shipped .eth page reads a community: src/listener/model.ts and
// the profile decoder it uses, unchanged since 71b183cb, with types removed.
// Published pages stay online after an upgrade, so a newer server must still
// answer this code. Add a listener-page-v2 beside it when a release ships a
// page that reads differently.
const BYTES32 = /^0x[0-9a-f]{64}$/;
export const LISTENER_READ_TIMEOUT_MS = 10_000;

function isRecord(value         )                                   {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function requireHttpsOrigin(value         )         {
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

export function parseListenerConfig(raw         )                         {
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
  raw         ,
  config                        ,
)                        {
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
  return raw                                    ;
}

export function activeSongPostId(hash        )                {
  if (!hash.startsWith("#song-")) return null;
  const postId = hash.slice(6);
  return BYTES32.test(postId) ? postId : "invalid";
}

/** Only carry a song identity across origins. Gateway paths and queries stay local. */
export function canonicalCommunityHref(
  canonicalOrigin        ,
  hash = "",
)         {
  const id = activeSongPostId(hash);
  return id && id !== "invalid"
    ? canonicalSongHref(canonicalOrigin, id)
    : `${requireHttpsOrigin(canonicalOrigin)}/#/`;
}

export function canonicalSongHref(
  canonicalOrigin        ,
  postId        ,
)         {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(postId)) throw new Error("invalid_post_id");
  return `${origin}/#song-${postId}`;
}

export function canonicalSongProofHref(
  canonicalOrigin        ,
  postId        ,
)         {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(postId)) throw new Error("invalid_post_id");
  return `${origin}/api/public/posts/${postId}/proof`;
}

export function canonicalProfileHref(
  canonicalOrigin        ,
  authorId        ,
)         {
  const origin = requireHttpsOrigin(canonicalOrigin);
  if (!BYTES32.test(authorId)) throw new Error("invalid_author_id");
  return `${origin}/#profile-${authorId}`;
}

export function canonicalAudioUrl(
  canonicalOrigin        ,
  postId        ,
  audioUrl        ,
)         {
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
  canonicalOrigin        ,
  postId        ,
  audioUrl        ,
)                    {
  return {
    playback_url: canonicalAudioUrl(canonicalOrigin, postId, audioUrl),
  };
}

/**
 * Meta Content-Security-Policy for the IPFS listener mirror. Meta elements
 * cannot carry frame-ancestors; connect-src and media-src allow only
 * 'self' and the fixed canonical HTTPS origin.
 */
export function listenerContentSecurityPolicy(canonicalOrigin        )         {
  const origin = requireHttpsOrigin(canonicalOrigin);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `media-src 'self' ${origin}`,
    "font-src 'self'",
    `connect-src 'self' ${origin}`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
  ].join("; ");
}

async function fetchPublicJson   (
  fetcher              ,
  url        ,
  signal              ,
  timeoutMs = LISTENER_READ_TIMEOUT_MS,
)             {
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
    return (await response.json())     ;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function parseSongView(
  canonicalOrigin        ,
  raw         ,
)                        {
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
  if (!URL.canParse(raw.audioUrl, canonicalOrigin)) return null;
  let audioUrl        ;
  try {
    audioUrl = canonicalAudioUrl(canonicalOrigin, postId, raw.audioUrl);
  } catch (error) {
    if (error instanceof Error && error.message === "invalid_audio_url")
      return null;
    throw error;
  }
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
    ...(typeof raw.lyricsText === "string"
      ? { lyricsText: raw.lyricsText }
      : {}),
  };
}

async function fetchPublicAuthors(
  canonicalOrigin        ,
  communityId        ,
  authorIds                   ,
  fetcher              ,
  signal              ,
)                                        {
  const unique = [...new Set(authorIds)];
  if (unique.length === 0 || unique.length > 100) return undefined;
  try {
    const profiles                  = [];
    for (let start = 0; start < unique.length; start += 32) {
      const slice = unique.slice(start, start + 32);
      const body = await fetchPublicJson

        (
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
    // A cross-site <img> can send cookies. Keep uploaded images on the profile page.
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
  config                        ,
  fetcher               = globalThis.fetch.bind(globalThis),
  signal              ,
)                            {
  const origin = requireHttpsOrigin(config.canonicalOrigin);
  const [rawBoot, rawCommunity, rawFeed] = await Promise.all([
    fetchPublicJson         (
      fetcher,
      `${origin}/.well-known/pirate-client.json`,
      signal,
    ),
    fetchPublicJson         (fetcher, `${origin}/api/public/community`, signal),
    fetchPublicJson         (fetcher, `${origin}/api/feed`, signal),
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

  const posts                   = [];
  for (const row of rawFeed.posts) {
    // Optional identity fields are authoritative even on an unusable post.
    for (const part of [row, isRecord(row) ? row.manifest : undefined]) {
      if (
        isRecord(part) &&
        ((part.communityId !== undefined &&
          part.communityId !== boot.communityId) ||
          (part.canonicalOrigin !== undefined &&
            part.canonicalOrigin !== origin))
      )
        throw new Error("invalid_public_feed");
    }
    const song = parseSongView(origin, row);
    if (song) posts.push(song);
  }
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
    skippedPostCount: rawFeed.posts.length - posts.length,
    feed: {
      schema: "pirate.community-feed/1",
      communityId: boot.communityId,
      posts,
    },
    authors,
  };
}

export class ProfileRequestError extends Error {
           status        ;
           code        ;
  constructor(status        , code        ) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
const fail = ()        => {
  throw new ProfileRequestError(503, "profile_response_unavailable");
};
const record = (value         )                          =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value                           )
    : fail();
const nullable = (value         , max        )                =>
  value === null
    ? null
    : typeof value === "string" && value.length <= max
      ? value
      : fail();
const author = (value         )         =>
  typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) ? value : fail();
const media = (value         ) => {
  const path = nullable(value, 512);
  if (path !== null) {
    const parsed = new URL(path, "https://profile.invalid");
    if (
      parsed.origin !== "https://profile.invalid" ||
      parsed.pathname !== path ||
      /%2f|%5c/i.test(path)
    )
      fail();
  }
  if (
    path !== null &&
    (!path.startsWith("/api/public/") ||
      path.includes("\\") ||
      path.includes("?") ||
      path.includes("#"))
  )
    fail();
  return path;
};
export function decodeProfile(
  value         ,
  communityId        ,
  authorId         ,
)                {
  const row = record(value);
  if (
    row.schema !== "pirate.community-profile/1" ||
    row.communityId !== communityId ||
    (authorId !== undefined && row.authorId !== authorId) ||
    !Number.isSafeInteger(row.revision) ||
    Number(row.revision) < 0
  )
    fail();
  return {
    schema: "pirate.community-profile/1",
    communityId,
    authorId: author(row.authorId),
    revision: Number(row.revision),
    displayName: nullable(row.displayName, 160),
    bio: nullable(row.bio, 4000),
    avatarRef: media(row.avatarRef),
    coverRef: media(row.coverRef),
  };
}
