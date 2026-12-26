import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalAudioUrl,
  canonicalCommunityHref,
  canonicalProfileHref,
  canonicalSongHref,
  canonicalSongProofHref,
  fetchLinkedSong,
  fetchListenerCommunity,
  fetchOlderSongs,
  listenerContentSecurityPolicy,
  parseListenerConfig,
  verifyListenerBootstrap,
} from "../src/listener/model.ts";
import {
  allocateBuildOutDir,
  resolveListenerProvenance,
} from "../scripts/build-listener.ts";

const canonicalOrigin = "https://community.example";
const communityId = "0x" + "2".repeat(64);
const postId = "0x" + "3".repeat(64);
const authorId = "0x" + "4".repeat(64);

test("listener config accepts only an exact HTTPS canonical origin and optional 32-byte communityId", () => {
  const parsed = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    expectedCommunityId: communityId,
  });
  assert.equal(parsed.canonicalOrigin, canonicalOrigin);
  assert.equal(parsed.expectedCommunityId, communityId);

  for (const invalid of [
    null,
    {},
    { schema: "wrong/1", canonicalOrigin },
    {
      schema: "pirate.listener-entrance-config/1",
      canonicalOrigin: "http://community.example",
    },
    {
      schema: "pirate.listener-entrance-config/1",
      canonicalOrigin: "https://community.example/",
    },
    {
      schema: "pirate.listener-entrance-config/1",
      canonicalOrigin: "https://user:pass@community.example",
    },
    {
      schema: "pirate.listener-entrance-config/1",
      canonicalOrigin,
      expectedCommunityId: "not-hex",
    },
  ]) {
    assert.throws(() => parseListenerConfig(invalid));
  }
});

test("bootstrap verification pins canonicalOrigin, communityId, protocol v1 and rejects fixtures", () => {
  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    expectedCommunityId: communityId,
  });
  const validBoot = {
    schema: "pirate.community-client-config/1",
    communityId,
    canonicalOrigin,
    apiBase: "/api",
    protocolVersions: [1],
    defaultLanguage: "en",
    supportedLanguages: ["en"],
    mirrors: [],
  };
  assert.equal(
    verifyListenerBootstrap(validBoot, config).communityId,
    communityId,
  );

  for (const bad of [
    { ...validBoot, canonicalOrigin: "https://other.example" },
    { ...validBoot, communityId: "0x" + "9".repeat(64) },
    { ...validBoot, fixture: true },
    { ...validBoot, protocolVersions: [2] },
    { ...validBoot, apiBase: "/v2" },
  ]) {
    assert.throws(() => verifyListenerBootstrap(bad, config));
  }
});

test("canonical URL helpers resolve onto canonicalOrigin and prevent network-path origin escapes", () => {
  assert.equal(
    canonicalSongHref(canonicalOrigin, postId),
    `${canonicalOrigin}/#song-${postId}`,
  );
  assert.equal(
    canonicalSongProofHref(canonicalOrigin, postId),
    `${canonicalOrigin}/api/public/posts/${postId}/proof`,
  );
  assert.equal(
    canonicalProfileHref(canonicalOrigin, authorId),
    `${canonicalOrigin}/#profile-${authorId}`,
  );
  assert.equal(
    canonicalAudioUrl(
      canonicalOrigin,
      postId,
      `/api/public/posts/${postId}/audio`,
    ),
    `${canonicalOrigin}/api/public/posts/${postId}/audio`,
  );

  assert.equal(
    canonicalCommunityHref(canonicalOrigin, `#song-${postId}`),
    `${canonicalOrigin}/#song-${postId}`,
  );
  for (const malicious of [
    "//outside.invalid/path",
    "/\\outside.invalid/path",
    "\\\\outside.invalid/path",
  ]) {
    const resolved = new URL(
      canonicalCommunityHref(canonicalOrigin, malicious),
    );
    assert.equal(resolved.origin, canonicalOrigin);
  }

  for (const badAudio of [
    `https://outside.invalid/api/public/posts/${postId}/audio`,
    `//outside.invalid/api/public/posts/${postId}/audio`,
    `/api/public/posts/${"0x" + "9".repeat(64)}/audio`,
    `/api/public/posts/${postId}/audio?token=secret`,
  ]) {
    assert.throws(() => canonicalAudioUrl(canonicalOrigin, postId, badAudio));
  }

  assert.equal(
    canonicalCommunityHref(canonicalOrigin, "/api/session"),
    `${canonicalOrigin}/#/`,
  );
});

test("meta CSP excludes frame-ancestors and scopes connect-src, media-src and img-src to canonicalOrigin", () => {
  const csp = listenerContentSecurityPolicy(canonicalOrigin);
  assert.equal(csp.includes("frame-ancestors"), false);
  assert.match(csp, /script-src 'self'(?:;| )/);
  assert.match(csp, /connect-src 'self' https:\/\/community\.example(?:;|$)/);
  assert.match(csp, /media-src 'self' https:\/\/community\.example(?:;|$)/);
  assert.match(csp, /img-src 'self' data: https:\/\/community\.example(?:;|$)/);
});

test("fetchListenerCommunity omits credentials, skips session/capabilities, skips authors on empty feed, and separates outage from empty feed", async () => {
  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
  });
  const calls: Array<{
    url: string;
    credentials?: RequestCredentials;
    redirect?: RequestRedirect;
  }> = [];
  let invalidAuthor = false;
  let feedMode: "empty" | "song" | "outage" = "empty";
  let artworkPath = `/api/public/posts/${postId}/artwork`;

  const mockFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    calls.push({
      url,
      credentials: init?.credentials,
      redirect: init?.redirect,
    });
    const path = new URL(url).pathname + new URL(url).search;
    if (path === "/.well-known/pirate-client.json") {
      return Response.json({
        schema: "pirate.community-client-config/1",
        communityId,
        canonicalOrigin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      });
    }
    if (path === "/api/public/community") {
      return Response.json({
        communityId,
        name: "Jazz Club",
        description: "Songs released by this community.",
        lang: "en",
        dir: "ltr",
        revision: 1,
        avatarUrl: "/api/public/community/avatar.jpg",
        coverUrl: "https://outside.invalid/cover.jpg",
        posts: [],
      });
    }
    if (path === "/api/feed") {
      if (feedMode === "outage")
        return Response.json(
          { error: "public_index_catching_up" },
          { status: 503 },
        );
      return Response.json({
        schema: "pirate.community-feed/1",
        communityId,
        posts:
          feedMode === "empty"
            ? []
            : [
                {
                  manifest: {
                    schema: "pirate.community-post/4",
                    postId,
                    authorId,
                    title: "Opening Tune",
                    language: "en",
                    rating: "general",
                  },
                  audioUrl: `/api/public/posts/${postId}/audio`,
                  postUrl: "//outside.invalid/other",
                  transactionHash: "0x" + "5".repeat(64),
                  lyricsText: "First line",
                  artworkUrl: artworkPath,
                },
              ],
      });
    }
    if (path === `/api/public/authors?ids=${authorId}`) {
      return Response.json({
        schema: "pirate.community-profile-list/1",
        communityId,
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId,
            authorId,
            revision: 1,
            displayName: invalidAuthor ? 42 : "Club Musician",
            bio: null,
            avatarRef: `/api/public/authors/${authorId}/media/avatar/${"a".repeat(64)}.png`,
            coverRef: null,
          },
        ],
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const empty = await fetchListenerCommunity(config, mockFetch);
  assert.equal(empty.feed.posts.length, 0);
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    ["/.well-known/pirate-client.json", "/api/public/community", "/api/feed"],
  );
  assert.ok(
    calls.every((c) => c.credentials === "omit" && c.redirect === "error"),
  );

  calls.length = 0;
  feedMode = "song";
  const withSong = await fetchListenerCommunity(config, mockFetch);
  assert.equal(withSong.feed.posts.length, 1);
  assert.equal(
    withSong.feed.posts[0]?.audioUrl,
    `${canonicalOrigin}/api/public/posts/${postId}/audio`,
  );
  assert.equal(
    withSong.feed.posts[0]?.postUrl,
    `${canonicalOrigin}/#song-${postId}`,
  );
  assert.equal(withSong.authors?.rows[0]?.displayName, "Club Musician");
  assert.equal(
    calls.some(
      (c) =>
        c.url.includes("/api/session") || c.url.includes("/api/capabilities"),
    ),
    false,
  );

  assert.deepEqual(withSong.authors?.rows, [
    {
      authorId,
      displayName: "Club Musician",
      profileHref: `${canonicalOrigin}/#profile-${authorId}`,
    },
  ]);
  assert.ok(
    calls.every((c) => c.credentials === "omit" && c.redirect === "error"),
  );
  // Pictures come only from the community's own addresses.
  assert.equal(withSong.community.avatarUrl, `${canonicalOrigin}/api/public/community/avatar.jpg`);
  assert.equal(withSong.community.coverUrl, undefined);
  assert.equal(withSong.feed.posts[0]?.artworkUrl, canonicalOrigin + artworkPath);
  for (const other of [`https://outside.invalid${artworkPath}`, `/api/public/posts/${"0x" + "9".repeat(64)}/artwork`]) {
    artworkPath = other;
    const shown = await fetchListenerCommunity(config, mockFetch);
    assert.equal(shown.feed.posts.length, 1);
    assert.equal(shown.feed.posts[0]?.artworkUrl, undefined);
  }
  invalidAuthor = true;
  const withoutAuthor = await fetchListenerCommunity(config, mockFetch);
  assert.equal(withoutAuthor.authors, undefined);
  assert.equal(withoutAuthor.feed.posts[0]?.manifest.postId, postId);

  feedMode = "outage";
  await assert.rejects(() => fetchListenerCommunity(config, mockFetch));
});

test("builder provenance reports dirty trees even when SOURCE_COMMIT is supplied and never deletes existing output dirs", async () => {
  const head = "5b4fd47403eb5cd0d870a15d2cb9fe0603618394";
  const other = "96d2658d173f38e777d8660e8b3bef4451368580";

  assert.deepEqual(
    resolveListenerProvenance({ gitHead: head, gitStatusPorcelain: "" }),
    { sourceCommit: head, sourceTreeDirty: false },
  );
  assert.deepEqual(
    resolveListenerProvenance({
      overrideCommit: head,
      gitHead: head,
      gitStatusPorcelain: "",
    }),
    { sourceCommit: head, sourceTreeDirty: false },
  );
  assert.deepEqual(
    resolveListenerProvenance({
      overrideCommit: head,
      gitHead: head,
      gitStatusPorcelain: " M apps/web/src/listener/entry.tsx",
    }),
    { sourceCommit: head, sourceTreeDirty: true },
  );
  assert.deepEqual(
    resolveListenerProvenance({
      overrideCommit: other,
      gitHead: head,
      gitStatusPorcelain: "",
    }),
    { sourceCommit: other, sourceTreeDirty: true },
  );
  assert.deepEqual(
    resolveListenerProvenance({
      overrideCommit: head,
      gitHead: undefined,
      gitStatusPorcelain: undefined,
    }),
    { sourceCommit: head, sourceTreeDirty: true },
  );

  const scratch = await mkdtemp(join(tmpdir(), "listener-builder-safe-"));
  try {
    const existing = join(scratch, "occupied");
    const created = await allocateBuildOutDir(existing, scratch);
    assert.equal(created, existing);
    const sentinel = join(existing, "keep.txt");
    await writeFile(sentinel, "preserve-me");

    await assert.rejects(
      () => allocateBuildOutDir(existing, scratch),
      /build_refused:out_dir_exists/,
    );
    assert.equal(await readFile(sentinel, "utf8"), "preserve-me");

    const runA = await allocateBuildOutDir(undefined, scratch);
    const runB = await allocateBuildOutDir(undefined, scratch);
    assert.notEqual(runA, runB);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("mixed feeds keep valid songs in order and reject identity or origin drift", async () => {
  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    expectedCommunityId: communityId,
  });
  const nextId = "0x" + "6".repeat(64);
  const song = (id: string) => ({
    manifest: {
      schema: "pirate.community-post/4",
      postId: id,
      authorId,
      title: "Track",
      language: "en",
      rating: "general",
    },
    audioUrl: `/api/public/posts/${id}/audio`,
    transactionHash: "0x" + "7".repeat(64),
  });
  const first = song(postId);
  const boot = {
    schema: "pirate.community-client-config/1",
    communityId,
    canonicalOrigin,
    apiBase: "/api",
    protocolVersions: [1],
    defaultLanguage: "en",
    supportedLanguages: ["en"],
    mirrors: [],
  };
  const community = { communityId, name: "Music Club", description: "Songs" };
  const feed = {
    schema: "pirate.community-feed/1",
    communityId,
    posts: [
      null,
      first,
      {},
      {
        ...first,
        manifest: { ...first.manifest, authorId: nextId, title: " " },
      },
      { ...first, manifest: { ...first.manifest, schema: "unknown" } },
      { ...first, audioUrl: "https://[" },
      { ...first, audioUrl: "//outside.invalid/song" },
      song(nextId),
    ],
  };
  const authors: string[] = [];
  const read = (b: unknown, c: unknown, f: unknown) =>
    fetchListenerCommunity(config, async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/.well-known/pirate-client.json")
        return Response.json(b);
      if (url.pathname === "/api/public/community") return Response.json(c);
      if (url.pathname === "/api/feed") return Response.json(f);
      authors.push(url.pathname + url.search);
      return Response.json({
        schema: "pirate.community-profile-list/1",
        communityId,
        profiles: [],
      });
    });
  const snapshot = await read(boot, community, feed);
  assert.deepEqual(
    snapshot.feed.posts.map((s) => s.manifest.postId),
    [postId, nextId],
  );
  assert.deepEqual(authors, [`/api/public/authors?ids=${authorId}`]);
  assert.deepEqual(
    snapshot.rows.map((song) => song?.manifest.postId ?? null),
    [null, postId, null, null, null, null, null, nextId],
  );
  const future = await read(boot, community, {
    ...feed,
    posts: [
      {
        ...first,
        manifest: { ...first.manifest, schema: "pirate.community-post/5" },
      },
    ],
  });
  assert.equal(future.feed.posts.length, 0);
  assert.deepEqual(future.rows, [null]);
  assert.deepEqual(
    (await read(boot, community, { ...feed, posts: [] })).rows,
    [],
  );
  assert.equal(
    (await read(boot, community, { ...feed, posts: [null, {}] })).feed.posts
      .length,
    0,
  );
  await assert.rejects(
    read(
      { ...boot, canonicalOrigin: "https://other.example" },
      community,
      feed,
    ),
    /invalid_client_bootstrap/,
  );
  await assert.rejects(
    read({ ...boot, communityId: nextId }, community, feed),
    /invalid_client_bootstrap/,
  );
  await assert.rejects(
    read(boot, { ...community, communityId: nextId }, feed),
    /invalid_public_community/,
  );
  await assert.rejects(
    read(boot, community, { ...feed, communityId: nextId }),
    /invalid_public_feed/,
  );
  await assert.rejects(
    read(boot, community, { ...feed, posts: null }),
    /invalid_public_feed/,
  );
  await assert.rejects(
    read(boot, community, {
      ...feed,
      posts: [first, { manifest: { communityId: nextId } }],
    }),
    /invalid_public_feed/,
  );
  await assert.rejects(
    fetchListenerCommunity(
      { ...config, canonicalOrigin: "http://community.example" },
      async () => {
        throw Error("unexpected read");
      },
    ),
    /invalid_canonical_origin/,
  );
});

test("listener model loads songs and refuses bad audio addresses when URL.canParse is missing", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(URL, "canParse");
  delete (URL as { canParse?: unknown }).canParse;
  try {
    assert.equal((URL as { canParse?: unknown }).canParse, undefined);
    const config = parseListenerConfig({
      schema: "pirate.listener-entrance-config/1",
      canonicalOrigin,
      expectedCommunityId: communityId,
    });
    const validId = postId;
    const badSyntaxId = "0x" + "8".repeat(64);
    const foreignId = "0x" + "9".repeat(64);
    const makeSong = (id: string, audioUrl: string) => ({
      manifest: {
        schema: "pirate.community-post/4",
        postId: id,
        authorId,
        title: "Track",
        language: "en",
        rating: "general",
      },
      audioUrl,
      transactionHash: "0x" + "7".repeat(64),
    });

    assert.throws(() =>
      canonicalAudioUrl(canonicalOrigin, badSyntaxId, "https://["),
    );

    const snapshot = await fetchListenerCommunity(config, async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/.well-known/pirate-client.json") {
        return Response.json({
          schema: "pirate.community-client-config/1",
          communityId,
          canonicalOrigin,
          apiBase: "/api",
          protocolVersions: [1],
          defaultLanguage: "en",
          supportedLanguages: ["en"],
          mirrors: [],
        });
      }
      if (url.pathname === "/api/public/community") {
        return Response.json({
          communityId,
          name: "Music Club",
          description: "Songs",
        });
      }
      if (url.pathname === "/api/feed") {
        return Response.json({
          schema: "pirate.community-feed/1",
          communityId,
          posts: [
            makeSong(validId, `/api/public/posts/${validId}/audio`),
            makeSong(badSyntaxId, "https://["),
            makeSong(
              foreignId,
              `https://outside.invalid/api/public/posts/${foreignId}/audio`,
            ),
            makeSong(
              foreignId,
              `//outside.invalid/api/public/posts/${foreignId}/audio`,
            ),
          ],
        });
      }
      if (url.pathname === "/api/public/authors") {
        return Response.json({
          schema: "pirate.community-profile-list/1",
          communityId,
          profiles: [],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    assert.equal(snapshot.feed.posts.length, 1);
    assert.equal(snapshot.feed.posts[0]?.manifest.postId, validId);
    assert.equal(
      snapshot.feed.posts[0]?.audioUrl,
      `${canonicalOrigin}/api/public/posts/${validId}/audio`,
    );
    assert.deepEqual(
      snapshot.rows.map((song) => song?.manifest.postId ?? null),
      [validId, null, null, null],
    );
  } finally {
    if (descriptor) Object.defineProperty(URL, "canParse", descriptor);
    else delete (URL as { canParse?: unknown }).canParse;
  }
});

test("listener model preserves artist across feed, older pages and linked songs while keeping missing artist optional", async () => {
  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    expectedCommunityId: communityId,
  });
  const olderId = "0x" + "6".repeat(64);
  const linkedId = "0x" + "7".repeat(64);
  const blankId = "0x" + "8".repeat(64);
  const song = (id: string, artist?: unknown) => ({
    manifest: {
      schema: "pirate.community-post/4",
      postId: id,
      authorId,
      title: `Song ${id.slice(-2)}`,
      language: "en",
      rating: "general",
    },
    audioUrl: `/api/public/posts/${id}/audio`,
    transactionHash: "0x" + "5".repeat(64),
    ...(artist !== undefined ? { artist } : {}),
  });
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/pirate-client.json") {
      return Response.json({
        schema: "pirate.community-client-config/1",
        communityId,
        canonicalOrigin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      });
    }
    if (url.pathname === "/api/public/community") {
      return Response.json({
        communityId,
        name: "Music Club",
        description: "Songs",
      });
    }
    if (url.pathname === "/api/feed") {
      return Response.json({
        schema: "pirate.community-feed/1",
        communityId,
        posts: [song(postId, "  Harbor Quartet  "), song(blankId, "   ")],
        older: blankId,
      });
    }
    if (url.pathname === "/api/public/songs") {
      return Response.json({
        schema: "pirate.community-songs/1",
        communityId,
        posts: [song(olderId, "Older Duo")],
        next: null,
      });
    }
    if (url.pathname === `/api/public/posts/${linkedId}`) {
      return Response.json(song(linkedId, "Linked Solo"));
    }
    if (url.pathname === "/api/public/authors") {
      return Response.json({
        schema: "pirate.community-profile-list/1",
        communityId,
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId,
            authorId,
            revision: 1,
            displayName: "Community Account",
            bio: null,
            avatarRef: null,
            coverRef: null,
          },
        ],
      });
    }
    throw new Error(`unexpected fetch: ${url.href}`);
  };

  const snapshot = await fetchListenerCommunity(config, fetcher);
  assert.equal(snapshot.feed.posts[0]?.artist, "Harbor Quartet");
  assert.equal(snapshot.feed.posts[1]?.artist, undefined);

  const older = await fetchOlderSongs(snapshot, blankId, () => true, undefined, fetcher);
  assert.equal(older.posts[0]?.artist, "Older Duo");

  const linked = await fetchLinkedSong(snapshot, linkedId, () => true, undefined, fetcher);
  assert.equal(linked?.posts[0]?.artist, "Linked Solo");
});
