// Idle-site chain quietness, fast wake after a pause, shared song lookups within
// a video page, cached diagnostics, capabilities configuration reuse, and
// concurrency bounds on uncached public routes.
//
// Ways this can fail:
//  1. Idle minute ticks still renew /api/feed or /api/media/feed after 10
//     minutes without a visitor, or /health or configuration-diagnostics count
//     as visitors, or the first visitor after a pause waits for full receipt
//     verification instead of opening the saved state in two chain rounds.
//  2. Idle minute maintenance re-reads the Directory or syncs public posts when
//     D1 has nothing waiting, or skips urgent work (public clip withdrawals,
//     waiting songs needing Dance or Karaoke, or due publication jobs).
//  3. Multiple videos of the same song on one page look up that song once per
//     clip instead of sharing one lookup, or a shared timeout marks clips
//     refused instead of unreachable.
//  4. /api/public/configuration-diagnostics runs concurrent gateway fetches,
//     re-fetches within a minute, or hangs waiting callers forever.
//  5. /api/capabilities makes an extra fresh configuration read when quicknet
//     rewards are enabled, or uncached paginated feeds, single posts, and
//     sign-in endpoints allow unbounded concurrent chain work or block normal
//     visitors.
//  6. Logical JSON-RPC calls per minute exceed the quiet-site budget on an
//     empty site or on a site with ten songs and ten videos.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
  object,
} from "../packages/community/common.ts";
import { preparePin, publicGateways } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import type { PostManifest } from "../packages/community/post-manifest.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import type {
  MediaRecord,
  PublishedMediaSong,
} from "../packages/community-media/contracts.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { RewardChain, RewardsProfile } from "../packages/rewards/contracts.ts";
import { quicknetOffchainSource } from "../packages/rewards/quicknet-authority.ts";
import {
  communityFetch,
  communityTick,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { PUBLIC_WARM_IDLE_MS } from "../services/public-result-warmup.ts";
import {
  CommunityMedia,
  createPublicPageLook,
  type CommunityMediaPorts,
} from "../services/community-media.ts";
import type { CommunityPrivateDance } from "../services/community-private-dance.ts";
import {
  ConcurrentPlaces,
  PUBLIC_REQUEST_LIMITS,
} from "../services/concurrent-places.ts";
import {
  CONFIGURATION_HEALTH_TTL_MS,
  createConfigurationHealth,
} from "../services/configuration-health.ts";
import { DANCE_HOST_INPUTS_SCHEMA_PROPOSAL } from "../services/dance-account-facts-store.ts";
import { DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL } from "../services/dance-source3-bindings.ts";
import { publicPostsProfile } from "../services/first-song-runtime.ts";
import { ChainUnreachable } from "../services/public-chain-watch.ts";
import { loadCheckedState } from "../services/public-checked-state.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { quicknetOperatorAuthority } from "../services/quicknet-offchain-authority.ts";
import { communityRuntime } from "./community-runtime.ts";
import { postNewer } from "./fixtures/newer-songs.ts";
import { clipHost, clipSong } from "./fixtures/published-clips.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Publisher } from "./fixtures/web2-first-song-chain.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";
import { installedEvidence } from "./quicknet-installed-evidence.ts";

const MINUTE = 60_000;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function applySql(db: D1Database, sql: string) {
  await db.batch(
    sql
      .replace(/--[^\n]*/g, "")
      .trim()
      .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => db.prepare(s)),
  );
}

/** Installs Dance V2 (including verdictPublisher), Karaoke, and Study bindings
 * onto a Web2 fixture environment for scheduled-tick measurements. */
async function installAllActivities(
  f: Awaited<ReturnType<typeof web2FirstSongFixture>>,
  options: { withDanceSchema?: boolean } = {},
) {
  const { env, deployment, db } = f.application;
  const config = f.application.configuration();
  if (options.withDanceSchema) {
    const hasMedia = await db
      .prepare("SELECT 1 AS found FROM sqlite_schema WHERE name='community_media_recovery'")
      .first();
    for (const sql of [
      ...(hasMedia
        ? []
        : [
            await readFile(
              new URL("../apps/community-wizard/infra/migrations/0015_community_media.sql", import.meta.url),
              "utf8",
            ),
          ]),
      await readFile(new URL("../packages/dance/schema.sql", import.meta.url), "utf8"),
      DANCE_HOST_INPUTS_SCHEMA_PROPOSAL,
      DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL,
    ])
      await applySql(db, sql);
  }
  const hasReleases = await db
    .prepare("SELECT 1 AS found FROM sqlite_schema WHERE name='dance_private_video_releases'")
    .first();
  if (!hasReleases)
    await applySql(
      db,
      await readFile(
        new URL("../apps/community-wizard/infra/migrations/0023_dance_private_verdict_release.sql", import.meta.url),
        "utf8",
      ),
    );
  const consent = "Private recordings stay private to your account.";
  const policy = {
    version: "pirate.dance-private-policy/2" as const,
    configurationRevision: config.configurationRevision,
    rulesEpoch: 1,
    mediaEpoch: 1,
    captureTtlMs: 900_000,
    consent: {
      version: "pirate.dance-private-consent/2",
      termsHash: hashText(consent),
      publicityPolicyHash: hashText("private-only"),
      text: consent,
      admission: "admitted" as const,
    },
    rulesDocument: "Follow the selected routine.",
    rubricText: "Private practice take.",
    mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
  };
  const speechPolicy = {
    communityId: config.communityId,
    keyGeneration: "quiet-site-gen-1",
    dailyUnits: 10,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 0,
  };
  const studyContract: Address =
    config.learningRecords === "0x0000000000000000000000000000000000000000"
      ? ("0x0000000000000000000000000000000000000013" as Address)
      : config.learningRecords;
  const studyProfile = {
    schema: "pirate.study-private-runtime/5" as const,
    version: 5 as const,
    chainId: 6343 as const,
    communityId: config.communityId,
    sourceChainId: 6343 as const,
    contract: studyContract,
    releaseHash: hashText("quiet-site-study-v5"),
    speechPolicyHash: hashJson(speechPolicy),
  };
  const studyProfileHash = hashJson(studyProfile);
  let speechChecks = 0;
  Object.assign(env, {
    DANCE_PRIVATE_V2_INPUTS: {
      policy,
      renderer: { fetch: async () => assert.fail("quiet ticks never render") },
      verdictPublisher: {
        mode: "canonical-chain/1",
        async publish() {
          throw new Error("unexpected_verdict_publish");
        },
      },
    },
    STUDY_RUNTIME: "private-v5",
    STUDY_PRIVATE_V5_PROFILE: JSON.stringify(studyProfile),
    SPEECH_ADMISSION_CONFIG: JSON.stringify(speechPolicy),
    SPEECH_BUDGET: {},
    KARAOKE_SERVICE_MODE: "internal",
    KARAOKE_OPERATOR: { fetch: async () => Response.json({}) },
    KARAOKE_OPERATOR_ADDRESS: config.controller,
    KARAOKE_OPERATOR_ORIGIN: deployment.origin,
    KARAOKE_SIGNER_PRIVATE_KEY: hashText("quiet-site-karaoke-signer"),
    KARAOKE_COMMUNITY_ADDRESS: config.controller,
    KARAOKE_PAYMENT_CHAIN_ID: "6343",
    KARAOKE_PAYMENT_ASSET: "native",
    KARAOKE_RPC_URL: deployment.rpcUrl,
    COMMUNITY_SPEECH_SERVICE: {
      fetch: async () => {
        speechChecks++;
        return Response.json({ ready: true });
      },
    },
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-private-practice/1",
      communityId: config.communityId,
      installationId: deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(deployment),
      activities: {
        study: { kind: "private-v5", profileHash: studyProfileHash },
        karaoke: { kind: "private-v5", profileHash: studyProfileHash },
        dance: { kind: "private-v2", policyHash: hashJson(policy) },
      },
    }),
  });
  return { speechChecks: () => speechChecks };
}

test("configuration-diagnostics keeps one answer for a minute and runs one gateway check at a time", async (t) => {
  let now = 1_000_000;
  let fetches = 0;
  let active = 0;
  let maxActive = 0;
  let gate = Promise.withResolvers<void>();
  const sampleBody = JSON.stringify({ ok: true });
  const health = createConfigurationHealth({
    now: () => now,
    wait: settle,
    transport: async () => {
      fetches++;
      active++;
      maxActive = Math.max(maxActive, active);
      await gate.promise;
      active--;
      return new Response(sampleBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  // Ten concurrent callers trigger only one gateway sweep.
  const backgroundWork: Promise<unknown>[] = [];
  const calls = Array.from({ length: 10 }, () =>
    health((work) => {
      backgroundWork.push(work);
    }),
  );
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(fetches, publicGateways.length);
  assert.equal(maxActive, publicGateways.length);
  gate.resolve();
  const answers = await Promise.all(calls);
  await Promise.all(backgroundWork);
  assert.equal(fetches, publicGateways.length);
  for (const answer of answers) assert.deepEqual(answer, answers[0]);

  // Calls inside the 60-second window hit memory without fetching gateways.
  now += CONFIGURATION_HEALTH_TTL_MS - 1;
  const cached = await health();
  assert.deepEqual(cached, answers[0]);
  assert.equal(fetches, publicGateways.length);

  // At 60 seconds a fresh probe runs.
  now += 1;
  gate = Promise.withResolvers<void>();
  gate.resolve();
  await health();
  assert.equal(fetches, publicGateways.length * 2);

  // A hung probe fails waiting callers cleanly once the wait limit passes, and
  // a later caller reclaims the stale slot and succeeds.
  now += CONFIGURATION_HEALTH_TTL_MS;
  const hungGate = Promise.withResolvers<void>();
  gate = hungGate;
  const hung = health();
  for (let i = 0; i < 10; i++) await settle();
  const waiter = health();
  for (let i = 0; i < 5; i++) await settle();
  now += 17_000;
  await assert.rejects(
    waiter,
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "configuration_diagnostics_busy" &&
      error.status === 503,
  );
  gate = Promise.withResolvers<void>();
  gate.resolve();
  const recovered = await health();
  assert.deepEqual(recovered, answers[0]);
  hungGate.resolve();
  await hung;

  // Mounted HTTP route GET /api/public/configuration-diagnostics also coalesces
  // and caches per PUBLIC_RESULTS store.
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const f = installedAuthorityFixture();
  let httpNow = 2_000_000;
  let httpFetches = 0;
  const httpGate = Promise.withResolvers<void>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (publicGateways.some((gw) => url.startsWith(gw))) {
      httpFetches++;
      await httpGate.promise;
      return new Response(sampleBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input, init);
  };
  try {
    const httpBg: Promise<unknown>[] = [];
    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(f.deployment),
      PUBLIC_RESULTS: createPublicResults(() => httpNow, settle),
      LIVE_WAIT_UNTIL: (work: Promise<unknown>) => {
        httpBg.push(work);
      },
    } as unknown as CommunityEnv;
    const ports: CommunityDependencies = {
      deployment: f.deployment,
      configuration: async () => assert.fail("diagnostics must not read chain"),
      freshConfiguration: async () =>
        assert.fail("diagnostics must not read chain"),
      verifyLogin: async () => false,
      creatorHealth: async () => false,
      now: () => httpNow,
    };
    const pending = Array.from({ length: 6 }, () =>
      communityFetch(
        new Request(
          `${f.deployment.origin}/api/public/configuration-diagnostics`,
        ),
        env,
        ports,
      ),
    );
    for (let i = 0; i < 20; i++) await settle();
    assert.equal(httpFetches, publicGateways.length);
    httpGate.resolve();
    const responses = await Promise.all(pending);
    await Promise.all(httpBg);
    assert.deepEqual(
      responses.map((r) => r.status),
      [200, 200, 200, 200, 200, 200],
    );
    assert.equal(httpFetches, publicGateways.length);

    httpNow += CONFIGURATION_HEALTH_TTL_MS - 1;
    const second = await communityFetch(
      new Request(`${f.deployment.origin}/api/public/configuration-diagnostics`),
      env,
      ports,
    );
    assert.equal(second.status, 200);
    assert.equal(httpFetches, publicGateways.length);

    httpNow += 1;
    const third = await communityFetch(
      new Request(`${f.deployment.origin}/api/public/configuration-diagnostics`),
      env,
      ports,
    );
    assert.equal(third.status, 200);
    assert.equal(httpFetches, publicGateways.length * 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("ConcurrentPlaces bounds active work, lets normal bursts wait, rejects excess with 503, and reclaims lost slots", async () => {
  let now = 5_000_000;
  const places = new ConcurrentPlaces({
    limits: { page: { active: 2, waiting: 4 } },
    now: () => now,
    wait: settle,
    waitMs: 5_000,
  });
  let running = 0;
  let maxRunning = 0;
  const gate = Promise.withResolvers<void>();
  const outcomes = Array.from({ length: 8 }, (_, index) =>
    places
      .run("page", async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await gate.promise;
        running--;
        return index;
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({
          ok: false as const,
          code: error instanceof CommunityError ? error.code : "other",
          status: error instanceof CommunityError ? error.status : 0,
        }),
      ),
  );
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(maxRunning, 2);
  gate.resolve();
  const settled = await Promise.all(outcomes);
  assert.equal(maxRunning, 2);
  assert.equal(settled.filter((item) => item.ok).length, 6);
  const rejected = settled.filter((item) => !item.ok);
  assert.deepEqual(
    rejected,
    [
      { ok: false, code: "public_result_busy", status: 503 },
      { ok: false, code: "public_result_busy", status: 503 },
    ],
  );

  // A waiter whose active slots stay blocked past waitMs fails cleanly.
  const stuck = Promise.withResolvers<void>();
  const hold1 = places.run("page", () => stuck.promise);
  const hold2 = places.run("page", () => stuck.promise);
  for (let i = 0; i < 10; i++) await settle();
  const waiter = places.run("page", async () => "late");
  for (let i = 0; i < 5; i++) await settle();
  now += 5_001;
  await assert.rejects(
    waiter,
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "public_result_busy" &&
      error.status === 503,
  );

  // A lost slot (never finishing) is reclaimed after 60 s.
  now += 60_000;
  assert.equal(
    await places.run("page", async () => "recovered"),
    "recovered",
  );
  stuck.resolve();
  await Promise.all([hold1, hold2]);
});

test("capabilities reuses the kept configuration for quicknet rewards and uncached public routes bound concurrency", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db, media } = runtime;
  const f = installedAuthorityFixture();
  const { deployment } = f;
  const op = f.learning.karaokeOperator;
  const directory = deployment.directoryProfile;
  const recognition = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("quiet-site-namespace"),
    origin: "https://recognition.example",
    signer: ("0x" + "3a".repeat(20)) as Address,
    providerBindingSha256: hashText("quiet-site-provider"),
  };
  const config = parseWeb2Configuration({
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: directory.directory,
    communityKey: directory.communityKey,
    communityId: directory.communityId,
    installationId: directory.installationId,
    configurationRevision: 2,
    postsContract: deployment.posts.address,
    controller: op.communityAddress,
    publisher: op.issuerAddress,
    operatorPayments: ("0x" + "00".repeat(20)) as Address,
    learningRecords: f.learning.contract,
    app: { origin: deployment.origin, label: "Quiet site cap test" },
    feed: { endpoint: `${deployment.origin}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner: ("0x" + "3b".repeat(20)) as Address,
      recognition: { ...recognition, sha256: hashJson(recognition) },
    },
    publisherRevocations: [],
  });
  const profile: RewardsProfile = {
    ...f.profile,
    resultSourceHash: quicknetOffchainSource({
      operator: op.address,
      issuer: config.publisher,
      contract: f.learning.contract,
      token: op.paymentToken,
    }),
  };
  const release = buildWeb2PrivatePracticeFromPolicy(
    deployment,
    f.baseGraph.durableScope,
    {
      schema: "pirate.web2-private-practice-policy/1",
      learning: f.learning,
      rewards: { profile },
    },
  );
  const remote = Object.fromEntries(
    release.actors
      .find((a) => a.service === op.service)!
      .bindings.map((b) => [b.name, b.text]),
  );
  const appBindings = Object.fromEntries(
    release.applicationBindings.map((b) => [b.name, b.text]),
  );
  const practice = object(
    JSON.parse(appBindings.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON!),
  );
  const dancePolicyHash = hashText("quiet-site-dance-policy");
  object(practice.activities).dance = {
    kind: "private-v2",
    policyHash: dancePolicyHash,
  };
  const cutoffAt = Math.floor(Date.now() / 1000) * 1000 + 180 * MINUTE;
  let now = cutoffAt - 60 * MINUTE;
  const { client, pool } = await installedEvidence(
    profile,
    { outgoing: async () => [], guard: async () => null } as unknown as RewardChain,
    cutoffAt,
  );
  const rewardChainPort: RewardChain = { ...pool, balance: async () => "500" };
  const store = createPublicResults(() => now, settle);
  const env = {
    ...appBindings,
    DB: db,
    MEDIA: media,
    JOBS: { async send() {} },
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify(practice),
    KARAOKE_SIGNER_PRIVATE_KEY: hashText("inert-quiet-site"),
    SPEECH_BUDGET: {},
    PUBLIC_RESULTS: store,
    LIVE_WAIT_UNTIL: () => {},
    KARAOKE_OPERATOR: {
      async fetch() {
        return quicknetOperatorAuthority(remote);
      },
    },
  } as unknown as CommunityEnv;

  // Create one author account so /api/public/authors/<id>/activity reaches its
  // publicPosts handler.
  const memberAccount = privateKeyToAccount(hashText("quiet-site-member"));
  const challenge = await loginChallenge(
    db,
    { communityId: config.communityId, origin: deployment.origin },
    memberAccount.address,
    now,
  );
  const signature = await memberAccount.signMessage({
    message: challenge.message,
  });
  await loginVerify(
    db,
    { communityId: config.communityId, origin: deployment.origin },
    challenge.id,
    signature,
    verifyLoginOffline,
    now,
  );
  const authorRow = await db
    .prepare("SELECT author_id FROM community_accounts LIMIT 1")
    .first<{ author_id: string }>();
  assert.ok(authorRow);

  let configCalls = 0;
  let freshCalls = 0;
  let active = 0;
  let maxActive = 0;
  let gate: PromiseWithResolvers<void> | undefined;
  let onActive: (() => void) | undefined;
  const ports: CommunityDependencies = {
    deployment,
    configuration: async () => {
      configCalls++;
      active++;
      maxActive = Math.max(maxActive, active);
      onActive?.();
      try {
        if (gate) await gate.promise;
        return config;
      } finally {
        active--;
      }
    },
    freshConfiguration: async () => {
      freshCalls++;
      return config;
    },
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => false,
    now: () => now,
    publicReads: {
      profile: publicPostsProfile(deployment),
      client,
    } as CommunityDependencies["publicReads"],
    rewards: { chain: rewardChainPort },
    privateDance: async () =>
      ({
        communityId: config.communityId,
        hasPublicPosting: true,
        privateV2: {
          policyHash: dancePolicyHash,
          songExceptions: async () => ({ off: [], unsupported: [] }),
        },
        media: { publishingAvailable: () => true },
        danceCapability: async () => ({ version: "pirate.dance-capability/2" }),
        fetch: async () =>
          Response.json({
            version: "pirate.community-media/1",
            items: [],
            cursor: null,
          }),
        requireSpace: async () => {},
        tick: async () => {},
      }) as unknown as CommunityPrivateDance,
  };

  // Part A: /api/capabilities reuses config for quicknet-6343 rewards (0 fresh calls).
  const capRes = await communityFetch(
    new Request(`${deployment.origin}/api/capabilities`),
    env,
    ports,
  );
  assert.equal(capRes.status, 200, await capRes.clone().text());
  const capBody = (await capRes.json()) as { rewards?: boolean };
  assert.equal(capBody.rewards, true);
  assert.equal(configCalls, 1);
  assert.equal(freshCalls, 0, "capabilities must not call freshConfiguration");

  // Part B: Concurrency limits on paginated feeds, single posts, and sign-in.
  const checkLimit = async (
    label: string,
    kind: keyof typeof PUBLIC_REQUEST_LIMITS,
    makeRequest: () => Request,
    expectedOkStatus?: number,
  ) => {
    const { active: cap, waiting } = PUBLIC_REQUEST_LIMITS[kind];
    const total = cap + waiting + 2;
    active = 0;
    maxActive = 0;
    gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let earlyBusy = 0;
    const maybeReady = () => {
      if (active === cap && earlyBusy === 2) ready.resolve();
    };
    onActive = maybeReady;
    const pending = Array.from({ length: total }, () =>
      communityFetch(makeRequest(), env, ports).then(async (response) => {
        const body = (await response.clone().json().catch(() => ({}))) as {
          error?: string;
        };
        if (response.status === 503 && body.error === "public_result_busy") {
          earlyBusy++;
          maybeReady();
        }
        return { response, body };
      }),
    );
    await ready.promise;
    onActive = undefined;
    assert.equal(maxActive, cap, `${label}: active work must stay at ${cap}`);
    gate.resolve();
    const responses = await Promise.all(pending);
    gate = undefined;
    assert.equal(maxActive, cap, `${label}: active work never exceeded ${cap}`);
    const busy: Response[] = [];
    const admitted: Response[] = [];
    for (const { response, body } of responses) {
      if (response.status === 503 && body.error === "public_result_busy")
        busy.push(response);
      else admitted.push(response);
    }
    assert.equal(busy.length, 2, `${label}: excess requests fail busy`);
    for (const response of busy)
      assert.equal(response.headers.get("retry-after"), "5", label);
    assert.equal(admitted.length, cap + waiting, `${label}: admitted count`);
    if (expectedOkStatus !== undefined)
      for (const response of admitted)
        assert.equal(response.status, expectedOkStatus, label);
  };

  const cursor = btoa(JSON.stringify({ readyAt: 1, id: "clip-1" }));
  await checkLimit(
    "paged media feed",
    "feed_page",
    () =>
      new Request(
        `${deployment.origin}/api/media/feed?cursor=${encodeURIComponent(cursor)}`,
      ),
    200,
  );
  await checkLimit(
    "older song page",
    "feed_page",
    () =>
      new Request(
        `${deployment.origin}/api/public/songs?after=${hashText("song-cursor")}`,
      ),
  );
  await checkLimit(
    "author activity",
    "feed_page",
    () =>
      new Request(
        `${deployment.origin}/api/public/authors/${authorRow.author_id}/activity`,
      ),
  );
  await checkLimit(
    "single post",
    "post",
    () =>
      new Request(
        `${deployment.origin}/api/public/posts/${hashText("single-post")}`,
      ),
  );
  await checkLimit(
    "auth challenge",
    "auth",
    () =>
      new Request(`${deployment.origin}/api/auth/challenge`, {
        method: "POST",
        headers: {
          origin: deployment.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ address: memberAccount.address }),
      }),
    200,
  );

  // Wrong Origin on sign-in is refused immediately without touching configuration.
  const beforeWrong = configCalls;
  const badOrigin = await communityFetch(
    new Request(`${deployment.origin}/api/auth/challenge`, {
      method: "POST",
      headers: {
        origin: "https://other.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ address: memberAccount.address }),
    }),
    env,
    ports,
  );
  assert.equal(badOrigin.status, 403);
  assert.equal(configCalls, beforeWrong);
});

test("videos of the same song share one song lookup within a page", async () => {
  const communityId = hashText("shared-song-community");
  const makeRecord = (id: string, songKey: string, readyAt: number): MediaRecord =>
    ({
      version: "pirate.community-media/1",
      id,
      communityId,
      accountId: "acc-1",
      requestId: `req-${id}`,
      revision: 1,
      state: "ready",
      purpose: "public-feed",
      publicConsent: true,
      songKey,
      songRevision: 1,
      audioSha256: "ab".repeat(32),
      recordingSha256: "cd".repeat(32),
      startSample: 0,
      durationSamples: 288_000,
      mediaPolicyVersion: "song-clip/1",
      sourceBytes: 1024,
      createdAt: 1,
      uploadExpiresAt: 100_000,
      expiresAt: 9_999_999_999,
      attempts: 1,
      renditionKey: `rendition/${id}`,
      readyAt,
      rendition: {
        sha256: "cd".repeat(32),
        bytes: 1024,
        durationMs: 6000,
        width: 320,
        height: 240,
        videoCodec: "h264",
        audioCodec: "aac",
      },
    }) as MediaRecord;

  const songA = hashText("song-a");
  const songB = hashText("song-b");
  const songC = hashText("song-c");
  const makeSong = (songKey: string, title: string): PublishedMediaSong => ({
    communityId,
    songKey,
    songRevision: 1,
    audioSha256: "ab".repeat(32),
    durationSamples: 1_843_200,
    title,
    allowsDerivatives: true,
  });

  // 10 clips of one song share 1 lookup; 5 of A + 5 of B share 2 lookups;
  // 3 clips of 3 distinct songs create no shared wrapper.
  assert.equal(
    createPublicPageLook([
      makeRecord("c1", songA, 1),
      makeRecord("c2", songB, 2),
      makeRecord("c3", songC, 3),
    ]),
    undefined,
  );

  for (const [label, rows, expectedLookups] of [
    [
      "ten clips of one song",
      Array.from({ length: 10 }, (_, i) => makeRecord(`a-${i}`, songA, 100 - i)),
      1,
    ],
    [
      "five clips each of two songs",
      [
        ...Array.from({ length: 5 }, (_, i) => makeRecord(`a-${i}`, songA, 200 - i)),
        ...Array.from({ length: 5 }, (_, i) => makeRecord(`b-${i}`, songB, 100 - i)),
      ],
      2,
    ],
  ] as const) {
    let lookups = 0;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const media = new CommunityMedia({
      repository: {
        communityId,
        get: async (id: string) => byId.get(id)!,
        feed: async () => rows,
      },
      bucket: {},
      now: () => 1_000,
      active: async () => true,
      publicPosting: async () => ({ allowed: true }),
      song: async (songKey: string) => {
        lookups++;
        await settle();
        return makeSong(songKey, songKey === songA ? "Song A" : "Song B");
      },
      quota: {
        maxActivePerAccount: 10,
        maxAccountBytes: 10_000_000,
        maxCommunityBytes: 100_000_000,
      },
      enqueue: async () => {},
      reviewAuthority: async () => false,
    } as unknown as CommunityMediaPorts);

    // Direct page-1 provePublicClip path with shared PublicPageLook.
    const page = createPublicPageLook(rows);
    assert.ok(page);
    const proved = await Promise.all(
      rows.map((row) => media.provePublicClip(row.id, page)),
    );
    assert.equal(proved.length, 10, label);
    assert.equal(lookups, expectedLookups, `${label}: provePublicClip`);

    // Direct page-2+ CommunityMedia.feed path.
    lookups = 0;
    const listed = await media.feed(10);
    assert.equal(listed.items.length, 10, label);
    assert.equal(lookups, expectedLookups, `${label}: feed`);
  }

  // A shared timeout propagates as unreachable (not refused) and a real refusal
  // propagates the refusal to every sharing clip.
  const pair = [makeRecord("p1", songA, 2), makeRecord("p2", songA, 1)];
  const byId = new Map(pair.map((row) => [row.id, row]));
  for (const mode of ["timeout", "refusal"] as const) {
    let lookups = 0;
    const media = new CommunityMedia({
      repository: { communityId, get: async (id: string) => byId.get(id)! },
      bucket: {},
      now: () => 1_000,
      active: async () => true,
      publicPosting: async () => ({ allowed: true }),
      song: async () => {
        lookups++;
        await settle();
        if (mode === "timeout")
          throw new ChainUnreachable("chain_unreachable");
        throw new CommunityError("dance_song_not_found", 404);
      },
      quota: {
        maxActivePerAccount: 10,
        maxAccountBytes: 10_000_000,
        maxCommunityBytes: 100_000_000,
      },
      enqueue: async () => {},
      reviewAuthority: async () => false,
    } as unknown as CommunityMediaPorts);
    const page = createPublicPageLook(pair)!;
    const results = await Promise.allSettled(
      pair.map((row) => media.provePublicClip(row.id, page)),
    );
    assert.equal(lookups, 1, mode);
    for (const outcome of results) {
      assert.equal(outcome.status, "rejected", mode);
      if (mode === "timeout") assert.ok(outcome.reason instanceof ChainUnreachable);
      else {
        assert.ok(outcome.reason instanceof CommunityError);
        assert.equal(outcome.reason.code, "dance_song_not_found");
      }
    }
  }
});

test(
  "an empty site stays quiet on idle ticks with Dance, Karaoke and Study configured",
  { timeout: 240_000 },
  async (t) => {
    const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
    t.after(f.close);
    const { env } = f.application;
    const { speechChecks } = await installAllActivities(f, {
      withDanceSchema: true,
    });
    let now = Date.now();
    const refreshes: Promise<unknown>[] = [];
    env.PUBLIC_RESULTS = createPublicResults(() => now);
    env.LIVE_WAIT_UNTIL = (work) => {
      refreshes.push(work);
    };

    // First idle tick warms the directory checkpoint; second measures steady-state
    // logical JSON-RPC calls per minute on an empty site.
    await communityTick(env);
    now += MINUTE;
    const rpcStart = f.chain.rpcMethods.length;
    const tagStart = f.chain.blockTags.length;
    await communityTick(env);
    const emptyIdleRpc = f.chain.rpcMethods.slice(rpcStart);
    const emptyIdleTags = f.chain.blockTags.slice(tagStart);
    t.diagnostic(
      JSON.stringify({
        scenario: "empty-site-idle-minute",
        logicalRpcCalls: emptyIdleRpc.length,
        safeReads: emptyIdleTags.filter((tag) => tag === "safe").length,
        logScans: emptyIdleRpc.filter((m) => m === "eth_getLogs").length,
      }),
    );
    assert.equal(
      emptyIdleTags.filter((tag) => tag === "safe").length,
      1,
      "only the single authority check reads safe on an empty idle minute",
    );
    assert.equal(
      emptyIdleRpc.filter((m) => m === "eth_getLogs").length,
      0,
      "empty idle tick runs no song or video log scans",
    );
    assert.ok(
      emptyIdleRpc.length <= 25,
      `empty idle minute used ${emptyIdleRpc.length} RPCs (expected <= 25)`,
    );
    assert.equal(speechChecks(), 0, "empty idle tick never probes speech");

    // Health and configuration-diagnostics must not mark a visitor or wake feed
    // renewals on the next minute tick.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (publicGateways.some((gw) => url.startsWith(gw)))
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      return realFetch(input, init);
    };
    try {
      assert.equal((await f.application.fetch("/health")).status, 200);
      assert.equal(
        (await f.application.fetch("/api/public/configuration-diagnostics"))
          .status,
        200,
      );
      await Promise.allSettled(refreshes.splice(0));
    } finally {
      globalThis.fetch = realFetch;
    }
    now += MINUTE;
    const afterProbeStart = f.chain.rpcMethods.length;
    await communityTick(env);
    const afterProbeRpcs = f.chain.rpcMethods.length - afterProbeStart;
    assert.ok(
      afterProbeRpcs <= 25,
      `probes woke feed renewal (${afterProbeRpcs} RPCs)`,
    );
  },
);

test(
  "ten songs with ten videos stay quiet after ten idle minutes, wake fast for the first visitor, share song looks, and keep urgent jobs on time",
  { timeout: 420_000 },
  async (t) => {
    const f = await web2FirstSongFixture({
      http: true,
      authorizationVersion: 2,
      allowsDerivatives: true,
      song: clipSong,
    });
    t.after(f.close);
    const { env, db } = f.application;
    const owner = await f.login();
    const { submissionId } = await f.publish(owner);
    const firstId = (
      await db
        .prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
        .bind(submissionId)
        .first<{ post_id: Hex }>()
    )!.post_id;
    const firstProofRes = await f.application.fetch(
      `/api/public/posts/${firstId}/proof`,
    );
    assert.equal(firstProofRes.status, 200);
    const { post: firstPost } = (await firstProofRes.json()) as {
      post: PostManifest;
    };

    // Add 9 more published songs on chain + in the catalogue (10 songs total).
    await postNewer(f, firstPost, 9, db);
    const tenSongsFeed = (await (
      await f.application.fetch("/api/feed")
    ).json()) as { posts: { manifest: PostManifest }[] };
    assert.equal(tenSongsFeed.posts.length, 10);

    // Install Dance + Karaoke + Study and publish 10 videos (5 on song 0, 5 on song 1).
    const { config, row, audioPin, save } = await clipHost(f);
    await installAllActivities(f);
    const songIds = [
      tenSongsFeed.posts[0]!.manifest.postId,
      tenSongsFeed.posts[1]!.manifest.postId,
    ] as const;
    const songPosts = await Promise.all(
      songIds.map(async (postId) => ({
        postId,
        songKey: songKeyOf({
          chainId: 6343,
          posts: config.postsContract,
          communityId: config.communityId,
          postId,
        }),
        onChain: await f.chain.client.readContract({
          address: config.postsContract,
          abi: postsAbi,
          functionName: "getPost",
          args: [config.communityId, postId],
        }),
      })),
    );
    const clipIds: string[] = [];
    for (let index = 0; index < 10; index++) {
      const target = songPosts[index < 5 ? 0 : 1]!;
      const id = crypto.randomUUID();
      const bytes = new TextEncoder().encode(`quiet site clip ${index} ${id}`);
      const { uri, sha256, byteLength } = await preparePin(bytes, "video/mp4");
      const video = { uri, sha256, byteLength, mediaType: "video/mp4" as const };
      const postId = hashText(`quiet site video post ${id}`);
      const manifest = new TextEncoder().encode(
        canonical({
          schema: "pirate.community-video/1",
          chainId: 6343,
          postsContract: config.postsContract,
          communityId: config.communityId,
          postId,
          authorId: row.author_id,
          configurationRevision: config.configurationRevision,
          kind: 1,
          revision: 1,
          visibility: "public",
          video,
          song: {
            postId: target.postId,
            manifestSha256: target.onChain.manifestSha256,
            revision: 1,
            audioSha256: audioPin.sha256,
            startSample: 0,
            durationSamples: 6 * 48_000,
            sampleRate: 48_000,
          },
          clip: "song",
          referenceId: null,
        }),
      );
      const pin = await preparePin(manifest, "application/json");
      f.chain.contents.set(pin.uri.slice(7), manifest);
      const transactionHash = await f.chain.client.sendRawTransaction({
        serializedTransaction: await web2Publisher.signTransaction({
          chainId: 6343,
          type: "eip1559",
          nonce: await f.chain.client.getTransactionCount({
            address: web2Publisher.address,
            blockTag: "pending",
          }),
          gas: 1_000_000n,
          maxFeePerGas: 10_000_000_000n,
          maxPriorityFeePerGas: 0n,
          to: config.postsContract,
          data: encodeFunctionData({
            abi: postsAbi,
            functionName: "publishRevision",
            args: [
              config.communityId,
              postId,
              0n,
              BigInt(config.configurationRevision),
              row.author_id,
              1,
              pin.sha256,
              pin.uri,
            ],
          }),
        }),
      });
      const receipt = await f.chain.client.waitForTransactionReceipt({
        hash: transactionHash,
      });
      assert.equal(receipt.status, "success");
      await save(id, bytes, {
        requestId: `quiet_clip_${index}`,
        songKey: target.songKey,
        publicSong: {
          postId: target.postId,
          manifestSha256: target.onChain.manifestSha256,
          durationSamples: 1600 * 1152,
        },
        videoPost: {
          postId,
          authorId: row.author_id,
          configurationRevision: config.configurationRevision,
          video,
          manifest: pin,
          transactionHash,
        },
        readyAt: Date.now() + index,
      });
      clipIds.unshift(id);
    }
    await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);

    // Install PUBLIC_RESULTS with fake clock so we control minute ticks and the
    // 10-minute idle cutoff deterministically.
    let now = Date.now();
    let refreshes: Promise<unknown>[] = [];
    const store = createPublicResults(() => now);
    env.PUBLIC_RESULTS = store;
    env.LIVE_WAIT_UNTIL = (work) => {
      refreshes.push(work);
    };
    const settleRefreshes = async () => {
      await Promise.allSettled(refreshes);
      refreshes = [];
    };

    // Mark song 0's vocal alignment complete (and judged) and let Dance enable
    // all 10 songs so the site reaches steady state before counting idle ticks.
    const song0Lyrics = firstPost.media.find((m) => m.role === "lyrics")!;
    const alignmentRequest = JSON.stringify({
      intent: { lyricsSha256: song0Lyrics.sha256 },
    });
    await db
      .prepare(
        `INSERT INTO song_alignments(
          operation_id,community_id,post_id,lyrics_revision,grant_hash,
          request_hash,request_json,state,result_json,started_at,completed_at
        ) VALUES('op-quiet-0',?,?,1,?,?,?,'complete','{}',1,1)`,
      )
      .bind(
        config.communityId,
        row.post_id,
        hashText("quiet-align-grant"),
        hashText(alignmentRequest),
        alignmentRequest,
      )
      .run();
    await db
      .prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
      .bind("karaokeVerdict:2:op-quiet-0", JSON.stringify("usable"))
      .run();
    for (let i = 0; i < 10; i++) {
      await communityTick(env);
      now += MINUTE;
    }
    const danceCount = await db
      .prepare("SELECT COUNT(*) AS n FROM dance_host_selections")
      .first<number>("n");
    assert.equal(danceCount, 10, "all 10 songs received Dance selections");

    // Cold page-1 video check over 10 clips of 2 songs (5+5): shared song look
    // saves 8 redundant song projections (~112 RPCs).
    const pageStart = f.chain.rpcMethods.length;
    const coldClipsRes = await f.application.fetch("/api/media/feed");
    assert.equal(coldClipsRes.status, 200);
    const coldClips = (await coldClipsRes.json()) as {
      items: { id: string }[];
    };
    assert.equal(coldClips.items.length, 10);
    await settleRefreshes();
    const coldClipsRpcs = f.chain.rpcMethods.slice(pageStart);
    assert.ok(
      coldClipsRpcs.length < 210,
      `10-clip shared-song page used ${coldClipsRpcs.length} RPCs (unshared was ~280+)`,
    );

    // Page-2 cursor path over 5 clips of the same song also shares its song look.
    const page1HalfRes = await f.application.fetch("/api/media/feed?limit=5");
    assert.equal(page1HalfRes.status, 200);
    const page1Half = (await page1HalfRes.json()) as {
      items: { id: string }[];
      cursor: string | null;
    };
    assert.ok(page1Half.cursor);
    await settleRefreshes();
    const page2Start = f.chain.rpcMethods.length;
    const page2Res = await f.application.fetch(
      `/api/media/feed?limit=5&cursor=${encodeURIComponent(page1Half.cursor)}`,
    );
    assert.equal(page2Res.status, 200);
    const page2Body = (await page2Res.json()) as { items: { id: string }[] };
    assert.equal(page2Body.items.length, 5);
    const page2Rpcs = f.chain.rpcMethods.slice(page2Start);
    assert.ok(
      page2Rpcs.length < 130,
      `5-clip same-song cursor page used ${page2Rpcs.length} RPCs`,
    );

    // Active minute tick (visitor arrived 1 minute ago): renews feeds and saves
    // checked state to R2.
    assert.equal((await f.application.fetch("/api/feed")).status, 200);
    await settleRefreshes();
    now += MINUTE;
    const activeTickStart = f.chain.rpcMethods.length;
    await communityTick(env);
    const activeTickRpcs = f.chain.rpcMethods.slice(activeTickStart);
    const saved = await loadCheckedState(env.MEDIA, config.communityId, () => {});
    assert.ok(saved, "active tick saved CheckedState");
    assert.equal(saved.songs.posts.length, 10);
    assert.equal(saved.clips.length, 10);

    // Idle minute tick (10 minutes without a visitor): feeds expired and are
    // NOT renewed; only the single authority check runs.
    now += PUBLIC_WARM_IDLE_MS;
    assert.equal(store.peek(`songs:${config.communityId}`), undefined);
    assert.equal(store.peek(`clips:${config.communityId}:20`), undefined);
    const idleTickStart = f.chain.rpcMethods.length;
    const idleTagStart = f.chain.blockTags.length;
    await communityTick(env);
    const idleTickRpcs = f.chain.rpcMethods.slice(idleTickStart);
    const idleTickTags = f.chain.blockTags.slice(idleTagStart);
    t.diagnostic(
      JSON.stringify({
        scenario: "ten-songs-ten-videos",
        coldTenClipsRpcs: coldClipsRpcs.length,
        cursorFiveSameSongClipsRpcs: page2Rpcs.length,
        activeMinuteRpcs: activeTickRpcs.length,
        idleMinuteRpcs: idleTickRpcs.length,
        idleSafeReads: idleTickTags.filter((tag) => tag === "safe").length,
        idleLogScans: idleTickRpcs.filter((m) => m === "eth_getLogs").length,
      }),
    );
    assert.equal(store.peek(`songs:${config.communityId}`), undefined);
    assert.equal(store.peek(`clips:${config.communityId}:20`), undefined);
    assert.equal(idleTickTags.filter((tag) => tag === "safe").length, 1);
    assert.equal(
      idleTickRpcs.filter((m) => m === "eth_getLogs").length,
      0,
    );
    assert.ok(
      idleTickRpcs.length <= 25,
      `10+10 idle minute used ${idleTickRpcs.length} RPCs (expected <= 25)`,
    );

    // First visitor after the 10-minute pause: even with every
    // eth_getTransactionReceipt held at a gate (so no full cold check can
    // complete), both /api/feed and /api/media/feed return 200 with all 10
    // songs and all 10 videos from the 2-round openPublicPage check, and the
    // full refresh completes behind them once the gate opens.
    const receiptGate = Promise.withResolvers<void>();
    let blockedReceipts = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (
        typeof init?.body === "string" &&
        init.body.includes("eth_getTransactionReceipt")
      ) {
        if (!store.peek(`songs:${config.communityId}`)) {
          receiptGate.resolve();
          throw new Error(
            "visitor fell back to cold receipt check instead of openPublicPage",
          );
        }
        blockedReceipts++;
        await receiptGate.promise;
      }
      return realFetch(input, init);
    };
    try {
      const wakeStart = f.chain.rpcMethods.length;
      const wakeFeedRes = await f.application.fetch("/api/feed");
      const wakeClipsRes = await f.application.fetch("/api/media/feed");
      assert.equal(wakeFeedRes.status, 200);
      assert.equal(wakeClipsRes.status, 200);
      const wakeSongs = (await wakeFeedRes.json()) as { posts: unknown[] };
      const wakeClips = (await wakeClipsRes.json()) as { items: unknown[] };
      assert.equal(wakeSongs.posts.length, 10);
      assert.equal(wakeClips.items.length, 10);
      assert.equal(
        store.peek<{ opened?: true }>(`songs:${config.communityId}`)?.opened,
        true,
        "first visitor answered from opened saved state",
      );
      assert.equal(
        store.peek<{ opened?: true }>(`playback:${config.communityId}:${clipIds[0]}`)
          ?.opened,
        true,
      );
      t.diagnostic(
        JSON.stringify({
          scenario: "first-visitor-after-pause",
          rpcsBeforeReceiptGate: f.chain.rpcMethods.length - wakeStart,
          backgroundRefreshesQueued: refreshes.length,
        }),
      );
    } finally {
      receiptGate.resolve();
      await settleRefreshes();
      globalThis.fetch = realFetch;
    }
    assert.ok(blockedReceipts > 0, "full refresh ran behind the first visitor");
    assert.equal(
      store.peek<{ opened?: true }>(`songs:${config.communityId}`)?.opened,
      undefined,
      "background refresh replaced opened state with a full proof",
    );

    // Next minute tick resumes renewing feeds because a visitor arrived.
    now += MINUTE;
    await communityTick(env);
    assert.ok(store.peek(`songs:${config.communityId}`));

    // Advance past 10 idle minutes again and verify urgent maintenance jobs
    // still run on the next minute tick even while feeds stay quiet:
    //  (a) a waiting song without Dance selection gets enabled,
    //  (b) a withdrawn public clip with erasePending gets finalized,
    //  (c) a due publication job gets re-enqueued.
    now += PUBLIC_WARM_IDLE_MS;
    await db
      .prepare("DELETE FROM dance_host_selections WHERE song_key=?")
      .bind(songPosts[0]!.songKey)
      .run();
    const withdrawnClipId = clipIds[0]!;
    await db
      .prepare(
        `UPDATE community_media
         SET state='withdrawn',
             body=json_remove(
               json_set(body,'$.state','withdrawn','$.erasePending',json('true'),'$.removedAt',?),
               '$.videoPost'
             )
         WHERE id=?`,
      )
      .bind(now, withdrawnClipId)
      .run();
    const enqueued: unknown[] = [];
    const realJobs = env.JOBS;
    env.JOBS = {
      send: async (job: unknown) => {
        enqueued.push(job);
      },
    } as unknown as CommunityEnv["JOBS"];
    const dueSubId = "sub-due-quiet-1";
    const realAt = Date.now();
    await db
      .prepare(
        `INSERT INTO media_submissions(
          submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
          metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
          object_key,upload_state,created_at,sealed_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        dueSubId,
        row.account_id,
        row.author_id,
        hashText("due-quiet-post"),
        "idem-due-quiet-1",
        hashText("req-due-quiet-1"),
        "{}",
        owner.session.mossAddress,
        "{}",
        audioPin.sha256,
        1024,
        "uploads/due-quiet.mp3",
        "sealed",
        realAt - MINUTE,
        realAt - MINUTE,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO publication_jobs(
          job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at
        ) VALUES('job-due-quiet-1',?,?,?,'pin_audio',?,?,?)`,
      )
      .bind(
        dueSubId,
        hashText("in-due-quiet-1"),
        JSON.stringify({ communityId: config.communityId }),
        realAt - 1_000,
        realAt - MINUTE,
        realAt - MINUTE,
      )
      .run();
    try {
      await communityTick(env);
    } finally {
      env.JOBS = realJobs;
    }
    assert.equal(
      store.peek(`songs:${config.communityId}`),
      undefined,
      "feeds remain quiet during idle urgent tick",
    );
    assert.ok(
      enqueued.some(
        (job) =>
          typeof job === "object" &&
          job !== null &&
          "jobId" in job &&
          (job as { jobId: string }).jobId === "job-due-quiet-1",
      ),
      "due publication job was recovered on the idle tick",
    );
    const restoredDance = await db
      .prepare("SELECT 1 AS found FROM dance_host_selections WHERE song_key=?")
      .bind(songPosts[0]!.songKey)
      .first();
    // Dance yields while a publication job is active (pin_audio); mark it held
    // and verify the next idle tick immediately restores Dance selection.
    if (!restoredDance) {
      await db
        .prepare("UPDATE publication_jobs SET phase='held' WHERE job_id='job-due-quiet-1'")
        .run();
      now += MINUTE;
      await communityTick(env);
    }
    assert.ok(
      await db
        .prepare("SELECT 1 AS found FROM dance_host_selections WHERE song_key=?")
        .bind(songPosts[0]!.songKey)
        .first(),
      "waiting song received its Dance selection on the idle tick",
    );
    const withdrawnRow = await db
      .prepare("SELECT body FROM community_media WHERE id=?")
      .bind(withdrawnClipId)
      .first<{ body: string }>();
    assert.ok(withdrawnRow);
    const withdrawnBody = JSON.parse(withdrawnRow.body) as {
      erasePending?: boolean;
      renditionKey?: string;
    };
    assert.equal(
      withdrawnBody.erasePending,
      false,
      "withdrawn public clip finished erasing on the idle tick",
    );
    assert.equal(
      withdrawnBody.renditionKey,
      undefined,
      "withdrawn public clip removed local rendition on the idle tick",
    );
  },
);
