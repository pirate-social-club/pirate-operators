/**
 * Failure modes enumerated before implementation (per repository testing rules):
 *
 * 1. Origin and transport safety:
 *    - Issuing requests to any URL other than the signed canonical HTTPS origin.
 *    - Following HTTP redirects (3xx must fail closed).
 *    - Accepting non-HTTPS origins or oversized responses.
 * 2. Public continuity and feed/proof/audio verification:
 *    - Conflating an empty feed (200 with posts: []) with an origin outage (503 / transport error / malformed JSON).
 *    - Picking posts[0] instead of preserving baseline.samplePost.postId across feed reorder or new post additions.
 *    - Hashing volatile proof metadata instead of stable proof fields (postId, communityId, authorId, transactionHash, blockNumber, audio role/uri/sha256/byteLength).
 *    - Accepting 200 instead of 206 Partial Content or invalid/mismatched Content-Range on audio range reads, or failing when audio is shorter than 1024 bytes (clipped valid 206).
 * 3. Optional runtime-only authenticated continuity:
 *    - Reading browser cookies, session files, or token files.
 *    - Emitting raw authorId, accountId, mossAddress, displayName, bio, csrf, or auth header values in reports or errors.
 *    - Failing to distinguish guest/expired/missing session (sign_in_pending) from verified authenticated continuity.
 *    - Failing to detect drift in hashed author, account, wallet, or stable profile fields across baseline diff.
 * 4. Baseline schema and CLI validation:
 *    - Accepting malformed or wrong-schema baseline files.
 *    - Accepting invalid CLI flag combinations, relative baseline paths, or arbitrary URL flags.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Web2HostInspectError } from "../deploy/linux/web2-host-inspect.ts";
import {
  captureWeb2HostContinuity,
  compareContinuityBaseline,
  parseContinuityBaseline,
  parseRuntimeCommunitySession,
  readContinuityBaselineFile,
  type ContinuityHostContext,
} from "../deploy/linux/web2-host-inspect-continuity.ts";
import { parseInspectCliArgs } from "../deploy/linux/web2-host-inspect-cli.ts";

const CANONICAL_ORIGIN = "https://community.fixture.example";
const COMMUNITY_ID = "0x" + "66".repeat(32);
const POST_A_ID = "0x" + "aa".repeat(32);
const POST_B_ID = "0x" + "bb".repeat(32);
const TX_A_HASH = "0x" + "11".repeat(32);
const TX_B_HASH = "0x" + "22".repeat(32);
const AUTHOR_ID = "0x" + "33".repeat(32);
const ACCOUNT_ID = "acct-private-uuid-987654321";
const MOSS_ADDRESS = "0x00000000000000000000000000000000000000ee";
const SECRET_CSRF = "csrf-secret-token-never-emit";
const SECRET_SESSION_TOKEN = "fa3b".repeat(16);
const SECRET_COOKIE = `__Host-community_session=${SECRET_SESSION_TOKEN}`;
const PRIVATE_DISPLAY_NAME = "Private Operator Handle";
const PRIVATE_BIO = "Private continuity test bio";

const AUDIO_A_BYTES = new Uint8Array(600).fill(0x41); // < 1024 bytes -> clipped 206 range
const AUDIO_B_BYTES = new Uint8Array(2048).fill(0x42);

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hostContext(overrides: Partial<ContinuityHostContext> = {}): ContinuityHostContext {
  return {
    capturedAt: 1_765_000_000_000,
    identity: {
      installationId: "inst-continuity-01",
      communityId: COMMUNITY_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      generation: 2,
      durableScope: "0x" + "77".repeat(32),
      activeConfigurationRevision: 1,
    },
    wizard: {
      originalPresent: true,
      initializedMarkerPresent: true,
      initializedMarkerValid: true,
      phase: "running",
      registrationState: "consumed",
    },
    ...overrides,
  };
}

interface MockOriginState {
  communityName: string;
  posts: Array<{
    postId: string;
    transactionHash: string;
    blockNumber: string;
    audio: Uint8Array;
    volatileProofMeta?: string;
    extraAudioLenOverride?: number;
  }>;
  redirectFeed?: boolean;
  feedOutage?: boolean;
  badAudioStatus?: number;
  badContentRange?: string;
  sessionState: "verified" | "guest" | "expired";
  privateCorsLeak?: boolean;
  sessionAuthorId: string;
  sessionWallet: string;
  profileAccountId: string;
  profileDisplayName: string | null;
  profileBio: string | null;
  profileRevision: number;
}

function makeOriginTransport(state: MockOriginState) {
  const seen: Array<{ method: string; path: string; hasAuth: boolean; range: string | null }> = [];
  const transport = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    assert.equal(url.origin, CANONICAL_ORIGIN, "transport must only target signed canonical origin");
    assert.equal(request.method, "GET", "continuity must issue GET requests only");
    assert.equal(request.redirect, "manual", "continuity must refuse redirects");
    seen.push({
      method: request.method,
      path: url.pathname,
      hasAuth: Boolean(request.headers.get("cookie") || request.headers.get("authorization")),
      range: request.headers.get("range"),
    });

    if (url.pathname === "/api/public/community") {
      return Response.json({
        communityId: COMMUNITY_ID,
        name: state.communityName,
        posts: state.posts.map((p) => ({ manifest: { postId: p.postId } })),
      });
    }
    if (url.pathname === "/api/feed") {
      if (state.redirectFeed) {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/feed" } });
      }
      if (state.feedOutage) {
        return new Response("upstream unavailable", { status: 503 });
      }
      return Response.json({
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY_ID,
        posts: state.posts.map((p) => ({
          manifest: { schema: "pirate.community-post/4", postId: p.postId, authorId: AUTHOR_ID },
          audioUrl: `/api/public/posts/${p.postId}/audio`,
          transactionHash: p.transactionHash,
        })),
      });
    }
    const proofMatch = /^\/api\/public\/posts\/(0x[0-9a-f]{64})\/proof$/.exec(url.pathname);
    if (proofMatch) {
      const post = state.posts.find((p) => p.postId === proofMatch[1]);
      if (!post) return new Response("not found", { status: 404 });
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: post.transactionHash,
        blockNumber: post.blockNumber,
        observedAt: post.volatileProofMeta ?? "2026-12-15T19:00:00Z",
        post: {
          schema: "pirate.community-post/4",
          communityId: COMMUNITY_ID,
          postId: post.postId,
          authorId: AUTHOR_ID,
          configurationRevision: 1,
          media: [
            {
              role: "audio",
              uri: `ipfs://bafyfixture${post.postId.slice(2, 10)}`,
              sha256: "0x" + sha256Hex(post.audio),
              byteLength: post.extraAudioLenOverride ?? post.audio.byteLength,
              mediaType: "audio/mpeg",
            },
          ],
        },
      });
    }
    const audioMatch = /^\/api\/public\/posts\/(0x[0-9a-f]{64})\/audio$/.exec(url.pathname);
    if (audioMatch) {
      const post = state.posts.find((p) => p.postId === audioMatch[1]);
      if (!post) return new Response("not found", { status: 404 });
      if (state.badAudioStatus) {
        return new Response(Uint8Array.from(post.audio), { status: state.badAudioStatus });
      }
      const range = request.headers.get("range") ?? "bytes=0-1023";
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(m);
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), post.audio.byteLength - 1);
      const slice = post.audio.subarray(start, end + 1);
      return new Response(Uint8Array.from(slice), {
        status: 206,
        headers: {
          "content-type": "audio/mpeg",
          "content-range": state.badContentRange ?? `bytes ${start}-${end}/${post.audio.byteLength}`,
        },
      });
    }
    if (url.pathname === "/api/session") {
      if (state.privateCorsLeak) {
        return Response.json({ authenticated: true }, { headers: { "access-control-allow-origin": "*" } });
      }
      if (state.sessionState !== "verified") {
        return Response.json({ error: "session_required" }, { status: 401 });
      }
      return Response.json({
        authenticated: true,
        authorId: state.sessionAuthorId,
        mossAddress: state.sessionWallet,
        csrf: SECRET_CSRF,
      });
    }
    if (url.pathname === "/api/profile/owner") {
      if (state.sessionState !== "verified") {
        return Response.json({ error: "session_required" }, { status: 401 });
      }
      return Response.json({
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY_ID,
        accountId: state.profileAccountId,
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY_ID,
          authorId: state.sessionAuthorId,
          revision: state.profileRevision,
          displayName: state.profileDisplayName,
          bio: state.profileBio,
          avatarRef: null,
          coverRef: null,
        },
        capabilities: { metadata: true, publicMedia: true, handles: false },
      });
    }
    return new Response("not found", { status: 404 });
  };
  return { transport, seen };
}

test("public continuity verifies clipped 206 audio, ignores volatile proof metadata, and preserves sample post across feed reorder and additions", async () => {
  const state: MockOriginState = {
    communityName: "Harbor Songs",
    posts: [{ postId: POST_A_ID, transactionHash: TX_A_HASH, blockNumber: "105", audio: AUDIO_A_BYTES, volatileProofMeta: "2026-12-15T19:00:00Z" }],
    sessionState: "guest",
    sessionAuthorId: AUTHOR_ID,
    sessionWallet: MOSS_ADDRESS,
    profileAccountId: ACCOUNT_ID,
    profileDisplayName: PRIVATE_DISPLAY_NAME,
    profileBio: PRIVATE_BIO,
    profileRevision: 1,
  };
  const { transport, seen } = makeOriginTransport(state);

  const baseline = await captureWeb2HostContinuity(hostContext(), { enabled: true, transport });
  assert.equal(baseline.schema, "pirate.web2-host-continuity/1");
  assert.equal(baseline.public.feed.status, "populated");
  assert.equal(baseline.public.samplePost?.postId, POST_A_ID);
  assert.equal(baseline.public.samplePost?.audioByteLength, 600);
  assert.equal(baseline.public.samplePost?.audioTotalBytes, 600);
  assert.equal(baseline.public.samplePost?.contentRange, "bytes 0-599/600");
  assert.equal(baseline.authenticated.status, "not_requested");
  assert.ok(seen.every((r) => !r.hasAuth));

  // Add a newer post at index 0 and change volatile proof metadata: baseline diff still samples POST_A_ID and matches.
  state.posts = [
    { postId: POST_B_ID, transactionHash: TX_B_HASH, blockNumber: "106", audio: AUDIO_B_BYTES },
    { postId: POST_A_ID, transactionHash: TX_A_HASH, blockNumber: "105", audio: AUDIO_A_BYTES, volatileProofMeta: "2026-12-15T20:30:00Z" },
  ];
  const after = await captureWeb2HostContinuity(hostContext(), { enabled: true, transport, baseline });
  assert.equal(after.public.feed.postCount, 2);
  assert.equal(after.public.samplePost?.postId, POST_A_ID);
  assert.deepEqual(compareContinuityBaseline(baseline, after), { matched: true, differences: [] });

  // Mutating audio length in proof surfaces a continuity diff (and mismatches range total -> fail closed).
  state.posts[1]!.extraAudioLenOverride = 601;
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), { enabled: true, transport, baseline }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_audio_invalid",
  );
  state.posts[1]!.extraAudioLenOverride = undefined;

  // Explicitly requested missing samplePostId must fail closed (no success via null).
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport,
      samplePostId: "0x" + "ff".repeat(32),
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_proof_invalid",
  );

  // Full short audio SHA-256 mismatch against proof audio sha256 fails closed (with valid audio/mpeg MIME).
  const tamperedAudio = new Uint8Array(AUDIO_A_BYTES);
  tamperedAudio[0] ^= 0xff;
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport: async (req) =>
        new URL(req.url).pathname.endsWith("/audio")
          ? new Response(Uint8Array.from(tamperedAudio), {
              status: 206,
              headers: {
                "content-type": "audio/mpeg",
                "content-range": `bytes 0-${tamperedAudio.byteLength - 1}/${tamperedAudio.byteLength}`,
              },
            })
          : transport(req),
      baseline,
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_audio_invalid",
  );

  // Non-audio/mpeg MIME type on 206 audio fails closed.
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport: async (req) =>
        new URL(req.url).pathname.endsWith("/audio")
          ? new Response(Uint8Array.from(AUDIO_A_BYTES), {
              status: 206,
              headers: {
                "content-type": "text/plain",
                "content-range": `bytes 0-${AUDIO_A_BYTES.byteLength - 1}/${AUDIO_A_BYTES.byteLength}`,
              },
            })
          : transport(req),
      baseline,
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_audio_invalid",
  );

  // Non-clipped 206 readback (bytes 0-1023/2048) on larger audio, plus missing-sample and changed-range diffs.
  const largerSnap = await captureWeb2HostContinuity(hostContext(), {
    enabled: true,
    transport,
    samplePostId: POST_B_ID,
  });
  assert.equal(largerSnap.public.samplePost?.contentRange, "bytes 0-1023/2048");
  assert.equal(largerSnap.public.samplePost?.audioByteLength, 1024);
  assert.equal(largerSnap.public.samplePost?.audioTotalBytes, 2048);

  state.posts = [state.posts[1]!]; // Remove POST_B_ID from feed -> baseline diff reports sample_post_missing.
  const missingSample = await captureWeb2HostContinuity(hostContext(), {
    enabled: true,
    transport,
    baseline: largerSnap,
  });
  const missingDiff = compareContinuityBaseline(largerSnap, missingSample);
  assert.equal(missingDiff.matched, false);
  assert.ok(missingDiff.differences.some((d) => d.code === "sample_post_missing"));

  const changedRangeDiff = compareContinuityBaseline(largerSnap, {
    ...largerSnap,
    public: {
      ...largerSnap.public,
      samplePost: { ...largerSnap.public.samplePost!, audioTotalBytes: 2049, contentRange: "bytes 0-1023/2049" },
    },
  });
  assert.equal(changedRangeDiff.matched, false);
  assert.ok(changedRangeDiff.differences.some((d) => d.code === "sample_post_audio_range_changed"));
  state.posts = [
    { postId: POST_B_ID, transactionHash: TX_B_HASH, blockNumber: "106", audio: AUDIO_B_BYTES },
    { postId: POST_A_ID, transactionHash: TX_A_HASH, blockNumber: "105", audio: AUDIO_A_BYTES },
  ];

  // Feed vs proof transactionHash mismatch fails closed.
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport: async (req) => {
        const res = await transport(req);
        if (!new URL(req.url).pathname.endsWith("/proof")) return res;
        const body = (await res.json()) as Record<string, unknown>;
        return Response.json({ ...body, transactionHash: "0x" + "99".repeat(32) });
      },
      baseline,
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_proof_invalid",
  );

  // Expected generation increment is permitted in diff, while Wizard phase change is flagged.
  const upgradedSame = await captureWeb2HostContinuity(
    hostContext({ identity: { ...hostContext().identity, generation: 3 } }),
    { enabled: true, transport, baseline },
  );
  assert.deepEqual(compareContinuityBaseline(baseline, upgradedSame), { matched: true, differences: [] });

  const wizardPhaseDrifted = await captureWeb2HostContinuity(
    hostContext({ wizard: { ...hostContext().wizard, phase: "unknown" } }),
    { enabled: true, transport, baseline },
  );
  const wizardDiff = compareContinuityBaseline(baseline, wizardPhaseDrifted);
  assert.equal(wizardDiff.matched, false);
  assert.ok(wizardDiff.differences.some((d) => d.code === "wizard_phase_changed"));
});

test("continuity distinguishes empty feed from outage and fails closed on redirects, non-HTTPS origin, invalid 206, or bad baseline", async () => {
  const state: MockOriginState = {
    communityName: "Harbor Songs",
    posts: [],
    sessionState: "guest",
    sessionAuthorId: AUTHOR_ID,
    sessionWallet: MOSS_ADDRESS,
    profileAccountId: ACCOUNT_ID,
    profileDisplayName: null,
    profileBio: null,
    profileRevision: 0,
  };
  const { transport } = makeOriginTransport(state);

  const empty = await captureWeb2HostContinuity(hostContext(), { enabled: true, transport });
  assert.equal(empty.public.feed.status, "empty");
  assert.equal(empty.public.feed.postCount, 0);
  assert.equal(empty.public.samplePost, null);

  // Non-HTTPS origin is refused before any network call.
  await assert.rejects(
    captureWeb2HostContinuity(
      hostContext({ identity: { ...hostContext().identity, canonicalOrigin: "http://insecure.example" } }),
      { enabled: true, transport },
    ),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_origin_invalid",
  );

  // Feed outage (503) fails closed, never reported as empty.
  state.feedOutage = true;
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), { enabled: true, transport }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_origin_unavailable",
  );
  state.feedOutage = false;

  // Redirect fails closed.
  state.redirectFeed = true;
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), { enabled: true, transport }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_redirect_refused",
  );
  state.redirectFeed = false;

  // Non-206 audio response fails closed.
  state.posts = [{ postId: POST_A_ID, transactionHash: TX_A_HASH, blockNumber: "105", audio: AUDIO_A_BYTES }];
  state.badAudioStatus = 200;
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), { enabled: true, transport }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_audio_invalid",
  );
  state.badAudioStatus = undefined;

  // Invalid baseline schemas fail closed (wrong schema, populated feed with null sample, arbitrary audio range).
  assert.throws(
    () => parseContinuityBaseline({ schema: "wrong/1" }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_baseline_invalid",
  );
  const validSnapshot = await captureWeb2HostContinuity(hostContext(), { enabled: true, transport });
  assert.throws(
    () =>
      parseContinuityBaseline({
        ...validSnapshot,
        public: { ...validSnapshot.public, feed: { status: "populated", postCount: 1 }, samplePost: null },
      }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_baseline_invalid",
  );
  assert.throws(
    () =>
      parseContinuityBaseline({
        ...validSnapshot,
        public: {
          ...validSnapshot.public,
          samplePost: { ...validSnapshot.public.samplePost!, audioRange: "bytes=0-2047" },
        },
      }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_baseline_invalid",
  );
});

test("readContinuityBaselineFile enforces private 0600 file checks and parses valid baselines", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-baseline-file-"));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state: MockOriginState = {
    communityName: "Harbor Songs",
    posts: [],
    sessionState: "guest",
    sessionAuthorId: AUTHOR_ID,
    sessionWallet: MOSS_ADDRESS,
    profileAccountId: ACCOUNT_ID,
    profileDisplayName: null,
    profileBio: null,
    profileRevision: 0,
  };
  const { transport } = makeOriginTransport(state);
  const snap = await captureWeb2HostContinuity(hostContext(), { enabled: true, transport });
  const okPath = join(dir, "baseline.json");
  await writeFile(okPath, JSON.stringify(snap), { mode: 0o600 });
  const parsed = await readContinuityBaselineFile(okPath);
  assert.deepEqual(parsed, snap);

  const worldReadable = join(dir, "loose.json");
  await writeFile(worldReadable, JSON.stringify(snap), { mode: 0o644 });
  await chmod(worldReadable, 0o644);
  await assert.rejects(
    readContinuityBaselineFile(worldReadable),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_baseline_invalid",
  );
});

test("runtime-only authenticated continuity hashes private fields, never leaks raw material, and detects guest or profile drift", async () => {
  const state: MockOriginState = {
    communityName: "Harbor Songs",
    posts: [{ postId: POST_A_ID, transactionHash: TX_A_HASH, blockNumber: "105", audio: AUDIO_A_BYTES }],
    sessionState: "guest",
    sessionAuthorId: AUTHOR_ID,
    sessionWallet: MOSS_ADDRESS,
    profileAccountId: ACCOUNT_ID,
    profileDisplayName: PRIVATE_DISPLAY_NAME,
    profileBio: PRIVATE_BIO,
    profileRevision: 2,
  };
  const { transport, seen } = makeOriginTransport(state);

  const guest = await captureWeb2HostContinuity(hostContext(), {
    enabled: true,
    transport,
    runtimeSession: { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
  });
  assert.equal(guest.authenticated.status, "sign_in_pending");
  // Public endpoints never receive auth headers while private /api/session does.
  assert.ok(seen.filter((r) => r.path.startsWith("/api/public/") || r.path === "/api/feed").every((r) => !r.hasAuth));
  assert.ok(seen.some((r) => r.path === "/api/session" && r.hasAuth));

  state.sessionState = "verified";
  const baseline = await captureWeb2HostContinuity(hostContext(), {
    enabled: true,
    transport,
    runtimeSession: { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
  });
  const serialized = JSON.stringify(baseline);
  for (const forbidden of [
    AUTHOR_ID,
    ACCOUNT_ID,
    MOSS_ADDRESS,
    PRIVATE_DISPLAY_NAME,
    PRIVATE_BIO,
    SECRET_CSRF,
    SECRET_SESSION_TOKEN,
    SECRET_COOKIE,
  ]) {
    assert.equal(serialized.includes(forbidden), false, `snapshot must never leak ${forbidden}`);
  }
  assert.equal(baseline.authenticated.status, "verified");
  assert.equal(baseline.authenticated.profileRevision, 2);
  assert.deepEqual(compareContinuityBaseline(baseline, baseline), { matched: true, differences: [] });

  // Author, account, and wallet drift codes are each reported distinctly.
  assert.ok(
    compareContinuityBaseline(baseline, {
      ...baseline,
      authenticated: { ...baseline.authenticated, authorIdSha256: "0".repeat(64) },
    }).differences.some((d) => d.code === "authenticated_author_changed"),
  );
  assert.ok(
    compareContinuityBaseline(baseline, {
      ...baseline,
      authenticated: { ...baseline.authenticated, accountIdSha256: "0".repeat(64) },
    }).differences.some((d) => d.code === "authenticated_account_changed"),
  );
  assert.ok(
    compareContinuityBaseline(baseline, {
      ...baseline,
      authenticated: { ...baseline.authenticated, walletSha256: "0".repeat(64) },
    }).differences.some((d) => d.code === "authenticated_wallet_changed"),
  );

  state.profileDisplayName = "Changed Name";
  const drifted = await captureWeb2HostContinuity(hostContext(), {
    enabled: true,
    transport,
    runtimeSession: { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
    baseline,
  });
  const profileDiff = compareContinuityBaseline(baseline, drifted);
  assert.equal(profileDiff.matched, false);
  assert.ok(profileDiff.differences.some((d) => d.code === "authenticated_profile_changed"));

  // Pending auth on EITHER side of comparison must report a difference, never silently match.
  assert.ok(compareContinuityBaseline(baseline, guest).differences.some((d) => d.code === "authenticated_sign_in_pending"));
  assert.ok(compareContinuityBaseline(guest, baseline).differences.some((d) => d.code === "authenticated_sign_in_pending"));
  assert.ok(compareContinuityBaseline(guest, guest).differences.some((d) => d.code === "authenticated_sign_in_pending"));

  // Missing runtime session when auth is requested reports sign_in_pending.
  const missingAuth = await captureWeb2HostContinuity(hostContext(), {
    enabled: true,
    transport,
    authRequested: true,
    runtimeSession: null,
  });
  assert.equal(missingAuth.authenticated.status, "sign_in_pending");

  // Runtime session expectedOrigin mismatch is refused BEFORE any network call.
  const beforeMismatchCount = seen.length;
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport,
      runtimeSession: { expectedOrigin: "https://other.example", sessionToken: SECRET_SESSION_TOKEN },
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_auth_origin_mismatch",
  );
  assert.equal(seen.length, beforeMismatchCount);

  // Private CORS header leak on /api/session is refused.
  state.privateCorsLeak = true;
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport,
      runtimeSession: { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_private_cors_refused",
  );
  state.privateCorsLeak = false;

  // 401 expired at /api/profile/owner also reports sign_in_pending.
  const profileExpired = await captureWeb2HostContinuity(hostContext(), {
    enabled: true,
    transport: async (req) =>
      new URL(req.url).pathname === "/api/profile/owner"
        ? Response.json({ error: "session_required" }, { status: 401 })
        : transport(req),
    runtimeSession: { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
  });
  assert.equal(profileExpired.authenticated.status, "sign_in_pending");

  // Private CORS leak or mismatched profile.communityId on /api/profile/owner fails closed.
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport: async (req) =>
        new URL(req.url).pathname === "/api/profile/owner"
          ? Response.json({ schema: "pirate.community-profile-owner/1" }, { headers: { "access-control-allow-origin": "*" } })
          : transport(req),
      runtimeSession: { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_private_cors_refused",
  );
  await assert.rejects(
    captureWeb2HostContinuity(hostContext(), {
      enabled: true,
      transport: async (req) => {
        const res = await transport(req);
        if (new URL(req.url).pathname !== "/api/profile/owner") return res;
        const body = (await res.json()) as { profile: Record<string, unknown> };
        return Response.json({ ...body, profile: { ...body.profile, communityId: "0x" + "99".repeat(32) } });
      },
      runtimeSession: { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
    }),
    (err: unknown) => err instanceof Web2HostInspectError && err.code === "continuity_origin_unavailable",
  );

  // Runtime session parser accepts only origin-bound community session JSON and rejects arbitrary cookies/headers.
  assert.equal(parseRuntimeCommunitySession("  \n"), null);
  assert.deepEqual(
    parseRuntimeCommunitySession(
      JSON.stringify({ expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN }),
    ),
    { expectedOrigin: CANONICAL_ORIGIN, sessionToken: SECRET_SESSION_TOKEN },
  );
  assert.throws(() => parseRuntimeCommunitySession("Cookie: a=1"), Web2HostInspectError);
  assert.throws(
    () => parseRuntimeCommunitySession(JSON.stringify({ expectedOrigin: CANONICAL_ORIGIN, sessionToken: "not-hex" })),
    Web2HostInspectError,
  );
});

test("CLI parser accepts continuity and baseline flags and refuses invalid combinations", () => {
  const basic = parseInspectCliArgs(["/var/lib/pirate/web2-local-installation.json", "--continuity"]);
  assert.equal(basic.continuity, true);
  assert.equal(basic.baselineFile, undefined);
  assert.equal(basic.authSessionStdin, false);

  const withBaseline = parseInspectCliArgs([
    "/var/lib/pirate/web2-local-installation.json",
    "--baseline",
    "/tmp/baseline.json",
    "--auth-session-stdin",
    "--sample-post",
    POST_A_ID,
  ]);
  assert.equal(withBaseline.continuity, true);
  assert.equal(withBaseline.baselineFile, "/tmp/baseline.json");
  assert.equal(withBaseline.authSessionStdin, true);
  assert.equal(withBaseline.samplePostId, POST_A_ID);

  assert.throws(
    () => parseInspectCliArgs(["/var/lib/pirate/web2-local-installation.json", "--auth-session-stdin"]),
    /invalid_cli_arguments/,
  );
  assert.throws(
    () => parseInspectCliArgs(["/var/lib/pirate/web2-local-installation.json", "--baseline", "relative.json"]),
    /invalid_cli_arguments/,
  );
  assert.throws(
    () => parseInspectCliArgs(["/var/lib/pirate/web2-local-installation.json", "--url", "https://evil.example"]),
    /invalid_cli_arguments/,
  );
  // Repeated --continuity is refused even after --baseline.
  assert.throws(
    () =>
      parseInspectCliArgs([
        "/var/lib/pirate/web2-local-installation.json",
        "--baseline",
        "/tmp/baseline.json",
        "--continuity",
        "--continuity",
      ]),
    /invalid_cli_arguments/,
  );
});
