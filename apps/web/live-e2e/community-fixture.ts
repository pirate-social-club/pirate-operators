// Explicit HTTP protocol fixture for the actual built App. No SDK substitute,
// cryptography/D1/provider/publication acceptance, external audio or real funds.
import { openingAnswer } from "./capabilities-fixture.ts";
import { expect, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CommunityFeed, CommunityNotification, PublicSongView } from "../src/api-contract.ts";
import type { PirateNameClaimView } from "../src/shell/pirate-names.ts";
import {
  fixtureClaim, fixtureMine, fixtureQuote, fixtureSuggestion,
} from "../test/pirate-names-fixtures.ts";

export const origin = "https://community.example";
export const communityId = "0x" + "2".repeat(64);
export const ownerAuthorId = "0x" + "1".repeat(64);
export const catalogPostId = "0x" + "3".repeat(64);
export const catalogAuthorId = "0x" + "4".repeat(64);
export const catalogAudioPath = `/api/public/posts/${catalogPostId}/audio`;
export const policy = "pirate-owner-curated/2026-11-08/1";
const hash = (body: Buffer | string) =>
  "0x" + createHash("sha256").update(body).digest("hex");
export type ReleasePhase =
  | "admission"
  | "publication"
  | "uncertain"
  | "held"
  | "failed"
  | "published";
interface Intent {
  title: string;
  lyrics: string;
  language: string;
  original: true;
  acceptedPolicy: string;
  audioSha256: string;
  audioBytes: number;
  rating: "general" | "adult";
}
interface Release {
  key: string;
  rawBody: string;
  bodyDigest: string;
  body: Intent;
  submissionId: string;
  postId: string;
  jobId: string;
  phase: ReleasePhase;
  /** Set where a test needs a particular reason for a job that ended. */
  errorCode?: string;
  master: Buffer | null;
  artwork: Buffer | null;
  artworkRemoved: boolean;
  /** Empty once it was taken away. */
  artist?: string;
  /** The version of the artist and cover together. */
  revision: string;
  sealed: boolean;
  stems: Map<
    string,
    { slot: string; state: string; sha256: string; byteLength: number }
  >;
}
export function wav() {
  const samples = 16000,
    bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    bytes.writeInt16LE(
      Math.round(Math.sin((i * 440 * Math.PI * 2) / 16000) * 1000),
      44 + i * 2,
    );
  return bytes;
}
export interface LiveFixtureSetup {
  id: string;
  communityId: string;
  accountId: string;
  title: string;
  createdAtMs: number;
}
export interface LiveFixtureBroadcast {
  id: string;
  setupId: string;
  postId: string;
  title: string;
  state: "live" | "ended";
  startedAtMs: number;
  endedAtMs?: number;
  replayUntilMs: number;
  replayPending?: boolean;
  files: Map<string, Buffer>;
  reportUrl?: string;
}
export interface LiveFixtureStore {
  setups: Map<string, LiveFixtureSetup>;
  broadcasts: Map<string, LiveFixtureBroadcast>;
  broadcastsByPost: Map<string, string>;
}
export function createLiveFixtureStore(): LiveFixtureStore {
  return {
    setups: new Map(),
    broadcasts: new Map(),
    broadcastsByPost: new Map(),
  };
}
export function liveSetupView(setup: LiveFixtureSetup) {
  return {
    schema: "pirate.community-live/1",
    id: setup.id,
    communityId: setup.communityId,
    accountId: setup.accountId,
    title: setup.title,
    replayHours: 72,
    createdAtMs: setup.createdAtMs,
    updatedAtMs: Date.now(),
  };
}
export function liveBroadcastView(broadcast: LiveFixtureBroadcast) {
  return {
    schema: "pirate.community-live-broadcast/1",
    id: broadcast.id,
    setupId: broadcast.setupId,
    communityId,
    accountId: "fixture-account",
    postId: broadcast.postId,
    slug: `fixture-live-${broadcast.postId.slice(2, 10)}`,
    postPath: `/posts/fixture-live-${broadcast.postId.slice(2, 10)}/`,
    title: broadcast.title,
    authorId: ownerAuthorId,
    state: broadcast.state,
    ...(broadcast.reportUrl ? { reportUrl: broadcast.reportUrl } : {}),
    startedAtMs: broadcast.startedAtMs,
    ...(broadcast.endedAtMs ? { endedAtMs: broadcast.endedAtMs } : {}),
    replayUntilMs: broadcast.replayUntilMs,
    ...(broadcast.replayPending ? { replayPending: true } : {}),
    playlistPath: "live.m3u8",
    createdAtMs: broadcast.startedAtMs,
    updatedAtMs: broadcast.endedAtMs ?? broadcast.startedAtMs,
  };
}

export async function serveCommunity(
  page: Page,
  authenticated = false,
  directoryOutage = false,
  releasing = false,
  referrerPolicy = "strict-origin",
  options: {
    songs?: boolean;
    /** Enable ordinary member verification on this community. */
    boundedSession?: boolean;
    /** The catalog song names its contract, as an installed site's songs do. */
    songContract?: string;
    rewards?: boolean;
    feedOutage?: boolean;
    profile?: "loaded" | "unavailable";
    joined?: boolean;
    membership?: boolean;
    liveStore?: LiveFixtureStore;
    /** Designated live host; defaults to the publisher. */
    liveHost?: boolean;
    liveInvitation?: string;
    /** Controller on a community with private-v2 Dance configured (display only). */
    danceBootstrap?: boolean;
    /** What GET /api/notifications lists for the signed-in member. */
    notifications?: readonly CommunityNotification[];
    /** Dynamic Dance capability returned on GET /api/capabilities (null/undefined = pre-bootstrap). */
    getDanceCapability?: () => Record<string, unknown> | null | undefined;
    /** Optional override for GET /api/capabilities HTTP status/body. */
    capabilitiesUnavailable?: () => boolean;
    /** Songs that do not offer Dance, as GET /api/capabilities reports them. */
    getDanceSongs?: () => { off: string[]; unsupported: string[] } | undefined;
    /** Optional handler for POST /api/dance/songs/:postId/switch. */
    onDanceSongSwitch?: (input: {
      postId: string;
      csrfToken: string | undefined;
      body: string | null;
      method: string;
    }) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
    /** Signed in as the controller, who may retitle and withdraw a song. */
    operator?: boolean;
    /** Signed in with the wallet that pays the prizes. */
    rewardsOperator?: boolean;
    /** What the server's saved changes make of the catalog song; null once withdrawn. */
    catalogTitle?: () => string | null;
    /** Mounts /api/pirate-names/* with the claim service's response shapes. */
    pirateNames?: boolean;
    /** Initial owner profile displayName; defaults to "Fixture member". Pass null for a fresh account. */
    ownerDisplayName?: string | null;
    /** Pre-existing .pirate claim returned by GET /api/pirate-names/mine (e.g., later sign-in). */
    initialHandleClaim?: PirateNameClaimView | null;
    /** Whether the first audio PUT resets once (default true to test upload resume). */
    loseMasterAck?: boolean;
    /** Sent with every page, as the community's own server does. */
    contentSecurityPolicy?: string;
    /** Pre-seed a published song authored by ownerAuthorId on the public feed. */
    initialOwnerSong?: boolean;
  } = {},
) {
  const liveStore = options.liveStore ?? createLiveFixtureStore();
  const accountId = randomUUID(),
    releases: Release[] = [],
    byKey = new Map<string, Release>();
  let handleClaim: PirateNameClaimView | null =
    options.initialHandleClaim ?? null;
  const initialOwnerDisplayName =
    options.ownerDisplayName === undefined
      ? "Fixture member"
      : options.ownerDisplayName;
  let ownerProfileState = {
    schema: "pirate.community-profile/1" as const,
    communityId,
    authorId: ownerAuthorId,
    revision: initialOwnerDisplayName === null ? 0 : 1,
    displayName: initialOwnerDisplayName,
    bio: null as string | null,
    avatarRef: null as string | null,
    coverRef: null as string | null,
  };
  const profileReceipts = new Map<
    string,
    {
      schema: "pirate.community-profile-mutation/1";
      mutationId: string;
      profile: typeof ownerProfileState;
    }
  >();
  const profileMutations: Array<{
    mutationId: string;
    expectedRevision: number;
    displayName: string | null;
    bio: string | null;
    avatarRef: string | null;
    coverRef: string | null;
  }> = [];
  const events: { path: string; method: string }[] = [],
    reservationRequests: { key: string; rawBody: string; digest: string }[] =
      [];
  const counts = {
    creator: 0,
    stored: 0,
    upload: 0,
    seals: 0,
    resumes: 0,
    logout: 0,
    proofs: 0,
    stems: 0,
  };
  let refuseArtwork: string | null = null;
  let feedDown = !!options.feedOutage,
    exposePublished = true,
    loseMasterAck = options.loseMasterAck ?? true;
  const catalogBytes = wav();
  const current = () => releases.at(-1);
  const ownerSeedPostId = "0x" + "7".repeat(64);
  const ownerSeedSong: PublicSongView = {
    manifest: {
      schema: "pirate.community-post/3",
      postId: ownerSeedPostId,
      authorId: ownerAuthorId,
      title: "Earlier owner song",
      language: "en",
      rating: "general",
    },
    audioUrl: `/api/public/posts/${ownerSeedPostId}/audio`,
    postUrl: `/#song-${ownerSeedPostId}`,
    transactionHash: "0x" + "6".repeat(64),
    lyricsText: "An earlier lyric line",
  };
  const catalog: PublicSongView = {
    manifest: {
      schema: "pirate.community-post/3",
      postId: catalogPostId,
      authorId: catalogAuthorId,
      title: "Published fixture song",
      language: "en",
      rating: "general",
    },
    audioUrl: catalogAudioPath,
    postUrl: `/#song-${catalogPostId}`,
    transactionHash: "0x" + "5".repeat(64),
    lyricsText: "A fixture lyric line",
    ...(options.songContract ? { practice: { chainId: 6343, postsContract: options.songContract } } : {}),
  };
  const publicRelease = (release: Release): PublicSongView => ({
    manifest: {
      schema: "pirate.community-post/3",
      postId: release.postId,
      authorId: ownerAuthorId,
      title: release.body.title,
      language: release.body.language,
      rating: release.body.rating,
      declarationSource: "operator_declared",
      automatedContent: "deferred",
    },
    audioUrl: `/api/public/posts/${release.postId}/audio`,
    ...(release.artwork
      ? { artworkUrl: `/api/public/posts/${release.postId}/artwork` }
      : {}),
    ...(release.artist ? { artist: release.artist } : {}),
    postUrl: `/#song-${release.postId}`,
    transactionHash: hash("publication:" + release.jobId),
    lyricsText: release.body.lyrics,
  });
  const liveFeedPosts = () => [...liveStore.broadcasts.values()]
    .sort((a, b) => b.startedAtMs - a.startedAtMs)
    .map((broadcast) => ({
      schema: "pirate.community-live-post/1" as const,
      postId: broadcast.postId,
      slug: `fixture-live-${broadcast.postId.slice(2, 10)}`,
      title: broadcast.title,
      authorId: ownerAuthorId,
      state: broadcast.state,
      postUrl: `/posts/fixture-live-${broadcast.postId.slice(2, 10)}/`,
      startedAtMs: broadcast.startedAtMs,
      ...(broadcast.endedAtMs ? { endedAtMs: broadcast.endedAtMs } : {}),
      replayUntilMs: broadcast.replayUntilMs,
    }));
  const shownCatalog = (): PublicSongView[] => {
    if (!options.catalogTitle) return [catalog];
    const title = options.catalogTitle();
    return title === null
      ? []
      : [{ ...catalog, manifest: { ...catalog.manifest, title } }];
  };
  const feed = (): CommunityFeed => ({
    schema: "pirate.community-feed/1",
    communityId,
    livePosts: liveFeedPosts(),
    posts: [
      ...(exposePublished
        ? releases
            .filter((row) => row.phase === "published" && row.sealed)
            .map(publicRelease)
        : []),
      ...(options.initialOwnerSong ? [ownerSeedSong] : []),
      ...(options.songs ? shownCatalog() : []),
    ],
  });
  const profile = (authorId: string) =>
    authorId === ownerAuthorId
      ? { ...ownerProfileState }
      : {
          schema: "pirate.community-profile/1",
          communityId,
          authorId,
          revision: 1,
          displayName: null,
          bio: null,
          avatarRef: null,
          coverRef: null,
        };
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === origin)
      events.push({ path: url.pathname, method: request.method() });
  });
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname,
      method = request.method();
    const json = (value: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(value),
      });
    const csrf = () => {
      expect(authenticated).toBe(true);
      expect(request.headers()["x-csrf-token"]).toBe("fixture-csrf");
    };
    if (path === "/.well-known/pirate-client.json")
      return directoryOutage
        ? json({ error: "fixture_directory_unavailable" }, 503)
        : json({
            schema: "pirate.community-client-config/1",
            communityId,
            canonicalOrigin: origin,
            apiBase: "/api",
            protocolVersions: [1],
            defaultLanguage: "en",
            supportedLanguages: ["en"],
            mirrors: [],
          });
    if (path === "/api/public/community")
      return json({ communityId, name: "Browser Fixture Community" });
    if (path === "/api/capabilities" || path === "/api/capabilities/opening") {
      const quick = path.endsWith("/opening");
      if (!quick && options.capabilitiesUnavailable?.())
        return json({ error: "capabilities_unavailable" }, 503);
      const dance = options.getDanceCapability?.(),
        danceSongs = options.getDanceSongs?.();
      const full = {
        schema: "pirate.community-capabilities/1",
        signIn: true,
        creatorConnection: false,
        upload: releasing,
        publication: releasing,
        policyVersion: policy,
        rewards: !!options.rewards,
        study: false,
        ...(dance ? { dance } : {}),
        ...(danceSongs ? { danceSongs } : {}),
        ...(options.membership === undefined ? {} : {membership: options.membership}),
      };
      return json(quick ? openingAnswer(full) : full);
    }
    if (path === "/api/live/posts")
      return json({
        schema: "pirate.community-live-posts/1",
        communityId,
        livePosts: liveFeedPosts(),
      });
    if (path === "/api/media/feed")
      return json({ error: "not_found" }, 404);
    // This fixture has no discussion service. Writes remain unexpected.
    if (method === "GET" && path.endsWith("/engagement") && feed().posts.some(({ manifest }) =>
      path === `/api/public/posts/${manifest.postId}/engagement` ||
      path === `/api/posts/${manifest.postId}/engagement`))
      return route.fulfill({ status: 404, body: "not_found" });
    if (path === "/api/feed")
      return feedDown
        ? json({ error: "fixture_feed_unavailable" }, 503)
        : json(feed());
    // One song as the feed shows it. The server says the same 404 for a
    // withdrawn song as for one that never existed.
    if (method === "GET" && /^\/api\/public\/posts\/0x[0-9a-f]{64}$/.test(path)) {
      const found = feed().posts.find((post) => path.endsWith(`/${post.manifest.postId}`));
      return found ? json(found) : json({ error: "public_song_not_found" }, 404);
    }
    if (path === "/api/rewards/offers") return json({ offers: [] });
    if (path === "/api/notifications")
      return authenticated
        ? json({ schema: "pirate.community-notifications/1", communityId, viewerAuthorId: ownerAuthorId, items: options.notifications ?? [] })
        : json({ error: "session_required" }, 401);
    // Membership is independent of the Study/publication behavior under test.
    // Only its authenticated read is simulated; no join or name write is accepted.
    if (path === "/api/community/join") {
      if (options.membership === false) return json({error: "feature_unavailable"}, 404);
      expect(request.method()).toBe("GET");
      return authenticated
        ? json({ schema: "pirate.community-join/1", ownerScope: accountId, revision: 0,
            ...(options.joined
              ? { state: "accepted", receipt: { joinId: "fixture-membership", acceptedAtMs: 1800000000000 } }
              : { state: "not_joined" }) })
        : json({ error: "session_required" }, 401);
    }
    if (path === "/api/session")
      return authenticated
        ? json({
            authenticated: true,
            ...(options.boundedSession ? { communityId, expiresInMs: 60_000 } : {}),
            authorId: ownerAuthorId,
            mossAddress: "0x" + "2".repeat(40),
            csrf: "fixture-csrf",
            creator: null,
            pendingConnection: null,
            publisher: releasing,
            ...(options.operator ? { operator: true } : {}),
            ...(options.rewardsOperator ? { rewardsOperator: true } : {}),
            liveHost: options.liveHost ?? releasing,
            ...(options.liveInvitation && options.liveHost ? {livePaid: true} : {}),
            danceBootstrap: options.danceBootstrap ?? false,
            publicResults: "unavailable",
          })
        : json({ error: "session_required" }, 401);
    if (path === "/api/profile/owner") {
      if (!authenticated) return json({ error: "session_required" }, 401);
      if (options.profile === "unavailable")
        return json({ error: "fixture_profile_unavailable" }, 503);
      if (method === "PUT") {
        csrf();
        const body = request.postDataJSON() as {
          mutationId: string;
          expectedRevision: number;
          displayName: string | null;
          bio: string | null;
          avatarRef: string | null;
          coverRef: string | null;
        };
        profileMutations.push(body);
        const existing = profileReceipts.get(body.mutationId);
        if (existing) return json(existing);
        if (body.expectedRevision !== ownerProfileState.revision) {
          return json({ error: "profile_revision_conflict" }, 409);
        }
        ownerProfileState = {
          ...ownerProfileState,
          revision: ownerProfileState.revision + 1,
          displayName: body.displayName,
          bio: body.bio,
          avatarRef: body.avatarRef,
          coverRef: body.coverRef,
        };
        const receipt = {
          schema: "pirate.community-profile-mutation/1" as const,
          mutationId: body.mutationId,
          profile: { ...ownerProfileState },
        };
        profileReceipts.set(body.mutationId, receipt);
        return json(receipt);
      }
      return json({
        schema: "pirate.community-profile-owner/1",
        communityId,
        accountId,
        profile: profile(ownerAuthorId),
        capabilities: { metadata: true, handles: false, publicMedia: false },
      });
    }
    if (path === "/api/profile/operator/blocked") {
      if (method !== "GET") return json({ error: "method_not_allowed" }, 405);
      if (!authenticated) return json({ error: "session_required" }, 401);
      if (!options.operator)
        return json({ error: "profile_operator_required" }, 403);
      return json({ accounts: [] });
    }
    const profileReceipt =
      /^\/api\/profile\/owner\/mutations\/([0-9a-f-]{36})$/.exec(path);
    if (profileReceipt) {
      if (!authenticated) return json({ error: "session_required" }, 401);
      expect(method).toBe("GET");
      return json({
        schema: "pirate.community-profile-receipt-read/1",
        receipt: profileReceipts.get(profileReceipt[1]!) ?? null,
      });
    }
    if (path === "/api/public/authors") {
      const ids = (url.searchParams.get("ids") ?? "")
        .split(",")
        .filter(Boolean);
      expect(ids.every((id) => /^0x[0-9a-f]{64}$/.test(id))).toBe(true);
      return json({
        schema: "pirate.community-profile-list/1",
        communityId,
        profiles: ids.includes(ownerAuthorId) ? [profile(ownerAuthorId)] : [],
      });
    }
    const author =
      /^\/api\/public\/authors\/(0x[0-9a-f]{64})(\/activity)?$/.exec(path);
    if (author)
      return author[2]
        ? json({
            schema: "pirate.community-profile-activity/1",
            communityId,
            authorId: author[1],
            profile: profile(author[1]),
            items: feed().posts.filter(
              (post) => post.manifest.authorId === author[1],
            ),
            nextCursor: null,
            window: "current-public-catalogue",
          })
        : json(profile(author[1]));
    if (path === "/api/logout") {
      csrf();
      expect(method).toBe("POST");
      authenticated = false;
      counts.logout++;
      return json({ signedOut: true });
    }
    if (path.startsWith("/api/creator/")) {
      counts.creator++;
      return json({ error: "fixture_creator_unused" }, 410);
    }
    if (
      (path.startsWith("/api/uploads") || path.startsWith("/api/jobs/")) &&
      !authenticated
    )
      return json({ error: "session_required" }, 401);
    const danceSongMatch = /^\/api\/dance\/songs\/(0x[0-9a-f]{64})\/switch$/.exec(path);
    if (danceSongMatch && options.onDanceSongSwitch) {
      const result = await options.onDanceSongSwitch({
        postId: danceSongMatch[1]!,
        csrfToken: request.headers()["x-csrf-token"],
        body: request.postData(),
        method,
      });
      return json(result.body, result.status);
    }
    if (path === "/api/uploads" && method === "GET")
      return json({
        uploads: [...releases].reverse().map((row) => ({
          submissionId: row.submissionId,
          postId: row.postId,
          title: row.body.title,
          state: row.sealed ? row.phase : row.master ? "uploaded" : "reserved",
          jobId: row.sealed ? row.jobId : null,
        })),
      });
    if (path === "/api/uploads" && method === "POST") {
      csrf();
      expect(releasing).toBe(true);
      const key = request.headers()["idempotency-key"]!,
        rawBody = request.postData()!,
        body = request.postDataJSON() as Intent;
      expect(Object.keys(body).sort()).toEqual(
        [
          "title",
          "language",
          "lyrics",
          "original",
          "acceptedPolicy",
          "audioSha256",
          "audioBytes",
          "rating",
        ].sort(),
      );
      expect(key).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.original).toBe(true);
      expect(body.acceptedPolicy).toBe(policy);
      expect(body.rating).toBe("general");
      expect(body.audioSha256).toMatch(/^0x[0-9a-f]{64}$/);
      reservationRequests.push({ key, rawBody, digest: hash(rawBody) });
      const existing = byKey.get(key);
      if (existing) {
        expect(existing.rawBody).toBe(rawBody);
        return json(
          {
            submissionId: existing.submissionId,
            postId: existing.postId,
            state: "reserved",
          },
          201,
        );
      }
      if (current())
        expect(["failed", "published"]).toContain(current()!.phase);
      const submissionId = randomUUID(),
        row: Release = {
          key,
          rawBody,
          bodyDigest: hash(rawBody),
          body,
          submissionId,
          postId: hash(submissionId),
          jobId: "publication:" + submissionId,
          phase: "admission",
          master: null,
          artwork: null,
          artworkRemoved: false,
          revision: "initial",
          sealed: false,
          stems: new Map(),
        };
      releases.push(row);
      byKey.set(key, row);
      return json({ submissionId, postId: row.postId, state: "reserved" }, 201);
    }
    const single = /^\/api\/uploads\/([^/]+)$/.exec(path);
    if (single) {
      expect(method).toBe("GET");
      const row = releases.find((value) => value.submissionId === single[1]);
      if (!row) return json({ error: "submission_not_found" }, 404);
      return json({
        submissionId: row.submissionId,
        postId: row.postId,
        state: row.sealed ? "sealed" : row.master ? "uploaded" : "reserved",
        ...(row.sealed ? {} : { choices: {
          artist: row.artist || null,
          artwork: row.artwork && hash(row.artwork),
          artworkMissing: false,
          revision: row.revision,
          artistRemoved: row.artist === "",
          artworkRemoved: row.artworkRemoved,
        } }),
      });
    }
    const upload =
      /^\/api\/uploads\/([^/]+)\/(audio|artwork|artist|seal|stems)(?:\/(instrumental|vocals))?$/.exec(
        path,
      );
    if (upload) {
      const row = releases.find((value) => value.submissionId === upload[1]);
      expect(row).toBeTruthy();
      if (!row) throw new Error("Foreign fixture submission");
      // As in the service: a change or seal names the version it was based on.
      const expected = request.headers()["x-pirate-song-revision"],
        stale = expected !== undefined && expected !== row.revision,
        revised = () => (expected === undefined ? {} : { revision: row.revision });
      if (upload[2] === "audio") {
        csrf();
        expect(method).toBe("PUT");
        counts.upload++;
        expect(request.headers()["content-type"]).toBe("audio/mpeg");
        const bytes = request.postDataBuffer()!;
        expect(bytes.byteLength).toBe(row.body.audioBytes);
        expect(hash(bytes)).toBe(row.body.audioSha256);
        if (!row.master) {
          row.master = Buffer.from(bytes);
          counts.stored++;
          if (loseMasterAck) {
            loseMasterAck = false;
            return route.abort("connectionreset");
          }
        } else expect(bytes.equals(row.master)).toBe(true);
        return json({ uploaded: true });
      }
      if (upload[2] === "artwork") {
        csrf();
        expect(["PUT", "DELETE"]).toContain(method);
        expect(row.sealed).toBe(false);
        if (refuseArtwork) return json({ error: refuseArtwork }, 415);
        if (stale) return json({ error: "song_choices_changed" }, 409);
        const before = row.artwork;
        row.artwork =
          method === "PUT" ? Buffer.from(request.postDataBuffer()!) : null;
        if (row.artwork) {
          expect(request.headers()["content-type"]).toBe("image/jpeg");
          expect(row.artwork.subarray(0, 3)).toEqual(
            Buffer.from([0xff, 0xd8, 0xff]),
          );
        }
        row.artworkRemoved = !row.artwork;
        // Sending the kept cover again changes nothing.
        if (expected === undefined || !row.artwork || !before?.equals(row.artwork))
          row.revision = randomUUID();
        return json({
          ...revised(),
          artwork: row.artwork && {
            sha256: hash(row.artwork),
            byteLength: row.artwork.byteLength,
          },
        });
      }
      if (upload[2] === "artist") {
        csrf();
        expect(method).toBe("PUT");
        expect(row.sealed).toBe(false);
        if (stale) return json({ error: "song_choices_changed" }, 409);
        row.artist = request.postDataJSON().artist.trim();
        row.revision = randomUUID();
        return json({ artist: row.artist, ...revised() });
      }
      if (upload[2] === "stems") {
        if (!upload[3]) {
          expect(method).toBe("GET");
          return json({ stems: [...row.stems.values()] });
        }
        csrf();
        const slot = upload[3],
          existing = row.stems.get(slot);
        if (method === "POST") {
          const input = request.postDataJSON();
          if (existing)
            expect({
              sha256: existing.sha256,
              byteLength: existing.byteLength,
            }).toEqual(input);
          else row.stems.set(slot, { slot, state: "reserved", ...input });
          return json({ stem: row.stems.get(slot) }, 201);
        }
        expect(method).toBe("PUT");
        expect(request.headers()["content-type"]).toBe("audio/mpeg");
        expect(existing).toBeTruthy();
        const bytes = request.postDataBuffer()!;
        expect(hash(bytes)).toBe(existing!.sha256);
        expect(bytes.byteLength).toBe(existing!.byteLength);
        existing!.state = "sealed";
        counts.stems++;
        return json({ sealed: true });
      }
      csrf();
      expect(method).toBe("POST");
      expect(row.master).toBeTruthy();
      expect(
        ["instrumental", "vocals"].every(
          (slot) => row.stems.get(slot)?.state === "sealed",
        ),
      ).toBe(true);
      if (!row.sealed && stale) return json({ error: "song_choices_changed" }, 409);
      counts.seals++;
      expect(request.postDataJSON()).toEqual({});
      row.sealed = true;
      return json({ jobId: row.jobId, postId: row.postId }, 202);
    }
    if (path.startsWith("/api/jobs/")) {
      const native = /^\/api\/jobs\/([^/]+)(\/resume)?$/.exec(path)!;
      const row = releases.find(
        (value) => value.jobId === decodeURIComponent(native[1]),
      );
      expect(row?.sealed).toBe(true);
      if (!row) throw new Error("Foreign fixture job");
      if (native[2]) {
        csrf();
        expect(method).toBe("POST");
        expect(row.phase).toBe("uncertain");
        expect(request.postDataJSON()).toEqual({});
        counts.resumes++;
        row.phase = "publication";
        return json({ resuming: true });
      }
      expect(method).toBe("GET");
      return json({
        schema: "pirate.publication-job-view/1",
        jobId: row.jobId,
        submissionId: row.submissionId,
        postId: row.postId,
        phase: row.phase,
        errorCode: row.errorCode ??
          (row.phase === "failed"
            ? "fixture_rejected"
            : row.phase === "held"
              ? "fixture_held"
              : null),
        resumable: row.phase === "uncertain",
      });
    }
    const media =
      /^\/api\/public\/posts\/(0x[0-9a-f]{64})\/(audio|artwork|proof)$/.exec(
        path,
      );
    if (
      path === "/fixture-song.wav" ||
      (media?.[1] === catalogPostId && media[2] === "audio")
    )
      return route.fulfill({ contentType: "audio/wav", body: catalogBytes });
    if (media?.[1] === catalogPostId && media[2] === "proof")
      return json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: catalog.transactionHash,
        post: {
          ...catalog.manifest,
          communityId,
          revision: 1,
          media: [
            {
              role: "audio",
              sha256: hash(catalogBytes),
              byteLength: catalogBytes.byteLength,
            },
          ],
        },
      });
    if (media) {
      const row = releases.find((value) => value.postId === media[1]);
      if (!row || row.phase !== "published" || !row.sealed || !exposePublished)
        return json({ error: "post_not_published" }, 404);
      expect(row.master).toBeTruthy();
      if (media[2] === "artwork")
        return row.artwork
          ? route.fulfill({ contentType: "image/jpeg", body: row.artwork })
          : json({ error: "artwork_not_found" }, 404);
      if (media[2] === "audio")
        return route.fulfill({ contentType: "audio/mpeg", body: row.master! });
      counts.proofs++;
      const view = publicRelease(row);
      return json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: view.transactionHash,
        post: {
          ...view.manifest,
          communityId,
          revision: 1,
          media: [
            {
              role: "audio",
              sha256: hash(row.master!),
              byteLength: row.master!.byteLength,
            },
          ],
        },
      });
    }
    if (path === "/api/live/active") {
      expect(method).toBe("GET");
      return json({ active: null });
    }
    if (path === "/api/live/setup") {
      csrf();
      expect(method).toBe("POST");
      const body = JSON.parse(request.postData() ?? "{}");
      const id = randomUUID();
      const setup: LiveFixtureSetup = {
        id,
        communityId,
        accountId,
        title: body.title,
        createdAtMs: Date.now() - 9_000,
      };
      liveStore.setups.set(id, setup);
      return json({ setup: liveSetupView(setup),
        ...(options.liveInvitation ? { reservationPath: "/api/live/setup/reserve/" + options.liveInvitation } : {}),
      }, 201);
    }
    const liveSetup = /^\/api\/live\/setup\/([a-f0-9-]{36})(\/go-live)?$/.exec(path);
    if (liveSetup) {
      csrf();
      const setup = liveStore.setups.get(liveSetup[1]!);
      expect(setup).toBeTruthy();
      if (!liveSetup[2]) {
        expect(method).toBe("GET");
        return json({ setup: liveSetupView(setup!) });
      }
      expect(method).toBe("POST");
      const existing = [...liveStore.broadcasts.values()].find((row) => row.setupId === setup!.id);
      if (existing) return json({ setup: liveSetupView(setup!), broadcast: liveBroadcastView(existing) });
      const broadcast: LiveFixtureBroadcast = {
        id: randomUUID(),
        setupId: setup!.id,
        postId: hash(`live-post:${setup!.id}`),
        title: setup!.title,
        state: "live",
        startedAtMs: Date.now(),
        replayUntilMs: Date.now() + 72 * 60 * 60 * 1000,
        files: new Map(),
      };
      liveStore.broadcasts.set(broadcast.id, broadcast);
      liveStore.broadcastsByPost.set(broadcast.postId, broadcast.id);
      return json({ setup: liveSetupView(setup!), broadcast: liveBroadcastView(broadcast) }, 201);
    }
    const liveFile = /^\/api\/live\/broadcast\/([a-f0-9-]{36})\/file\/([^/]+)$/.exec(path);
    if (liveFile) {
      csrf();
      expect(method).toBe("PUT");
      const broadcast = liveStore.broadcasts.get(liveFile[1]!);
      expect(broadcast).toBeTruthy();
      expect(broadcast!.state).toBe("live");
      const body = request.postDataBuffer();
      if (!body?.byteLength) return json({ error: "live_media_body_missing" }, 400);
      broadcast!.files.set(decodeURIComponent(liveFile[2]!), Buffer.from(body));
      return json({ stored: true }, 201);
    }
    if (/^\/api\/live\/broadcast\/[a-f0-9-]{36}\/heartbeat$/.test(path)) {
      csrf();
      expect(method).toBe("POST");
      expect(liveStore.broadcasts.has(path.split("/")[4]!)).toBe(true);
      return json({ received: true });
    }
    const liveBroadcast = /^\/api\/live\/broadcast\/([a-f0-9-]{36})(\/end)?$/.exec(path);
    if (liveBroadcast) {
      csrf();
      const broadcast = liveStore.broadcasts.get(liveBroadcast[1]!);
      expect(broadcast).toBeTruthy();
      if (!liveBroadcast[2]) {
        expect(method).toBe("GET");
        return json({ broadcast: liveBroadcastView(broadcast!) });
      }
      expect(method).toBe("POST");
      broadcast!.state = "ended";
      broadcast!.endedAtMs = Date.now();
      return json({ broadcast: liveBroadcastView(broadcast!) });
    }
    const publicLiveSlug = /^\/api\/public\/live-post\/([a-z0-9][a-z0-9-]{1,80})$/.exec(path);
    if (publicLiveSlug) {
      expect(method).toBe("GET");
      const broadcast = [...liveStore.broadcasts.values()].find((row) =>
        `fixture-live-${row.postId.slice(2, 10)}` === publicLiveSlug[1]
      );
      if (!broadcast) return json({ error: "live_broadcast_not_found" }, 404);
      return json({ broadcast: liveBroadcastView(broadcast) });
    }
    const publicLive = /^\/api\/public\/live\/(0x[0-9a-f]{64})(?:\/([^/]+))?$/.exec(path);
    if (publicLive) {
      expect(method).toBe("GET");
      const id = liveStore.broadcastsByPost.get(publicLive[1]!);
      const broadcast = id ? liveStore.broadcasts.get(id) : undefined;
      if (!broadcast) return json({ error: "live_broadcast_not_found" }, 404);
      if (!publicLive[2]) return json({ broadcast: liveBroadcastView(broadcast) });
      const file = broadcast.files.get(decodeURIComponent(publicLive[2]!));
      if (!file) return json({ error: "live_media_not_found" }, 404);
      return route.fulfill({
        status: 200,
        contentType: publicLive[2]!.endsWith(".m3u8")
          ? "application/vnd.apple.mpegurl"
          : "video/mp4",
        body: file,
      });
    }
    if (options.pirateNames && path.startsWith("/api/pirate-names/")) {
      if (!authenticated) return json({ error: "unauthorized" }, 401);
      if (path === "/api/pirate-names/mine" && method === "GET")
        return json(fixtureMine(handleClaim));
      if (path === "/api/pirate-names/suggest" && method === "GET")
        return json(fixtureSuggestion());
      if (path === "/api/pirate-names/quote" && method === "GET")
        return json(fixtureQuote(url.searchParams.get("label") ?? ""));
      if (path === "/api/pirate-names/claims" && method === "POST") {
        csrf();
        const body = JSON.parse(request.postData() ?? "{}");
        expect(Object.keys(body).sort()).toEqual(["idempotencyKey", "label"]);
        handleClaim = fixtureClaim(body.label, "pending");
        return json(handleClaim);
      }
      if (handleClaim && path === "/api/pirate-names/claims/" + handleClaim.requestId && method === "GET") {
        handleClaim = fixtureClaim(handleClaim.label, "consumed");
        return json(handleClaim);
      }
      throw new Error(`Unexpected names fixture call: ${method} ${path}`);
    }
    // The .pirate handle route is not mounted yet; the worker's plain 404
    // keeps the handle step off (apps/web/src/shell/pirate-names.ts).
    if (path === "/api/pirate-names/mine")
      return route.fulfill({ status: 404, body: "not_found" });
    if (path.startsWith("/api/"))
      throw new Error(`Unexpected fixture call: ${method} ${path}`);
    const filename = path.startsWith("/app/assets/")
        ? path.slice(1)
        : "index.html",
      file = resolve("dist/live", filename);
    expect(file.startsWith(resolve("dist/live") + "/")).toBe(true);
    return route.fulfill({
      contentType: filename.endsWith(".js")
        ? "application/javascript"
        : filename.endsWith(".css")
          ? "text/css"
          : "text/html",
      body: await readFile(file),
      headers: {
        "referrer-policy": referrerPolicy,
        ...(options.contentSecurityPolicy
          ? { "content-security-policy": options.contentSecurityPolicy }
          : {}),
      },
    });
  });
  return {
    accountId,
    events,
    profileMutations,
    reservationRequests,
    creatorCalls: () => counts.creator,
    reservations: () => releases.length,
    storedUploads: () => counts.stored,
    uploadCalls: () => counts.upload,
    counts,
    phase(value: ReleasePhase, errorCode?: string) {
      if (!current()) throw new Error("No fixture job");
      if (value === "published") {
        expect(current()!.sealed).toBe(true);
        expect(current()!.master).toBeTruthy();
      }
      current()!.phase = value;
      if (errorCode) current()!.errorCode = errorCode;
    },
    /** The server deletes an old upload that was never sent for publishing. */
    expireUpload() {
      const row = releases.pop();
      if (!row || row.sealed) throw new Error("No unfinished fixture upload");
      byKey.delete(row.key);
    },
    publishedFacts(value: boolean) {
      exposePublished = value;
    },
    /** The newest release's cover, as the community keeps it. */
    artwork: () => current()?.artwork ?? null,
    refuseArtwork(code: string | null) {
      refuseArtwork = code;
    },
    feedOutage(value: boolean) {
      feedDown = value;
    },
    feed,
    releases: () =>
      releases.map(({ stems, master, artwork: _artwork, ...row }) => ({
        ...row,
        audioSha256: master ? hash(master) : null,
        audioBytes: master?.byteLength,
        stems: [...stems.values()],
      })),
    liveStore,
    liveBroadcasts: () => [...liveStore.broadcasts.values()].map((row) => ({
      ...row,
      files: [...row.files.keys()],
    })),
    audioRequests: () =>
      events.filter(
        (event) =>
          event.path === catalogAudioPath || event.path === "/fixture-song.wav",
      ).length,
  };
}
