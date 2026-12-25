// Owner notices when posting funds run low, storage or speech refuses, the Live
// writer's disk is full, or Karaoke timing fails.
//
// Ways this can fail:
//  1. A song or video waiting on low publisher ETH shows before 10 minutes, never
//     shows after 10 minutes, leaks to a member, stays after posting, or counts
//     another community's job.
//  2. A song or video waiting because storage refuses fails to show after 10
//     minutes, triggers on owner-permission waits, daily video quota waits, or
//     post-pin chain waits, leaks to a member, or stays after recovery.
//  3. A speech refusal (401/402/403/429 or 400 quota_exceeded) over the real
//     speech socket fails to notify the owner, leaks a key/address/provider body,
//     triggers on recording errors or 500s, sends a paid probe on /status, fails
//     to clear on a later 200 (even at the same timestamp), or never expires.
//  4. alignWeb2Karaoke still swallows errors so "karaoke" never enters
//     ScheduledJobs.failing(), stops sibling scheduled jobs, or rejects a queue batch.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keccak256, stringToHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import {
  communitySpeechService,
  SPEECH_REFUSAL_RECENT_MS,
} from "../deploy/linux/community-speech-service.ts";
import {
  fetchCommunitySpeechSocket,
  listenCommunitySpeech,
} from "../deploy/linux/community-speech-socket.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  loginChallenge,
  loginVerify,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { hashJson, publicId } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  communityFetch,
  communityQueue,
  communityScheduled,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import {
  isWeb2Deployment,
  validateCommunityDeploymentProfile,
} from "../services/community-deployment-profile.ts";
import { communityNotificationsApi } from "../services/community-notifications.ts";
import type { CommunityPrivateDance } from "../services/community-private-dance.ts";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";
import { alignUntimedSongs } from "../services/karaoke-auto-alignment.ts";
import { communityRuntime } from "./community-runtime.ts";

const h = (value: string) => keccak256(stringToHex(value));
const MINUTE = 60_000;
const ORIGIN = "https://owner-notices.test";
const COMMUNITY_KEY = h("owner-notices-community");
const COMMUNITY_ID = directoryInstanceId(6343, COMMUNITY_KEY);
const OTHER_COMMUNITY = h("other-community");
const controllerAccount = privateKeyToAccount(h("owner-notices-controller"));
const memberAccount = privateKeyToAccount(h("owner-notices-member"));
const publisherAccount = privateKeyToAccount(h("owner-notices-publisher"));

async function signIn(
  db: D1Database,
  context: AuthContext,
  account: ReturnType<typeof privateKeyToAccount>,
  now: number,
) {
  const challenge = await loginChallenge(db, context, account.address, now);
  const signature = await account.signMessage({ message: challenge.message });
  const verified = await loginVerify(
    db,
    context,
    challenge.id,
    signature,
    verifyLoginOffline,
    now,
  );
  const cookie = verified.cookie.split(";")[0]!;
  const bound = await db
    .prepare(
      "SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?",
    )
    .bind(account.address.toLowerCase())
    .first<{ account_id: string }>();
  assert.ok(bound);
  return { cookie, accountId: bound.account_id, wallet: account.address.toLowerCase() as Address };
}

test("songs and videos waiting on ETH or storage notify the owner after 10 minutes and clear by themselves", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db } = runtime;
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  const baseNow = Date.now();
  const owner = await signIn(db, context, controllerAccount, baseNow);
  const member = await signIn(db, context, memberAccount, baseNow);

  const read = async (cookie: string, now: number) => {
    const response = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie } }),
      {
        db,
        context,
        rewards: null,
        dance: true,
        controller: async () => owner.wallet,
        now: () => now,
      },
    );
    assert.equal(response.status, 200);
    return ((await response.json()) as CommunityNotifications).items;
  };
  await assert.rejects(
    communityNotificationsApi(new Request(`${ORIGIN}/api/notifications`), {
      db,
      context,
      rewards: null,
      dance: true,
      controller: async () => owner.wallet,
      now: () => baseNow,
    }),
  );

  // Seed a song submission + job helper.
  const addSong = async (input: {
    id: string;
    communityId?: string;
    phase: string;
    errorCode?: string | null;
    progress?: Record<string, unknown>;
    createdAt: number;
    opStep?: string;
    opStatus?: string;
    opStartedAt?: number | null;
  }) => {
    const subId = `sub-${input.id}`;
    await db
      .prepare(
        `INSERT INTO media_submissions(
          submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
          metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
          object_key,upload_state,created_at,sealed_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        subId,
        member.accountId,
        publicId(),
        h(`post-${input.id}`),
        `idem-${input.id}`,
        h(`req-${input.id}`),
        "{}",
        member.wallet,
        "{}",
        h(`audio-${input.id}`),
        1024,
        `uploads/${input.id}.mp3`,
        "sealed",
        input.createdAt,
        input.createdAt,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO publication_jobs(
          job_id,submission_id,input_hash,authority_json,phase,progress_json,
          due_at,error_code,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        input.id,
        subId,
        h(`in-${input.id}`),
        JSON.stringify({ communityId: input.communityId ?? COMMUNITY_ID }),
        input.phase,
        JSON.stringify(input.progress ?? {}),
        input.createdAt,
        input.errorCode ?? null,
        input.createdAt,
        input.createdAt,
      )
      .run();
    if (input.opStep) {
      await db
        .prepare(
          `INSERT INTO external_operations(
            operation_id,job_id,step,request_hash,request_json,status,started_at
          ) VALUES(?,?,?,?,?,?,?)`,
        )
        .bind(
          h(`op-${input.id}-${input.opStep}`),
          input.id,
          input.opStep,
          h(`opreq-${input.id}`),
          "{}",
          input.opStatus ?? "uncertain",
          input.opStartedAt ?? null,
        )
        .run();
    }
  };

  const addVideo = async (
    id: string,
    state: string,
    body: Record<string, unknown>,
    communityId = COMMUNITY_ID,
  ) => {
    await db
      .prepare(
        `INSERT INTO community_media(
          id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body
        ) VALUES(?,?,?,?,1,?,'public-feed',?,?,?)`,
      )
      .bind(
        id,
        communityId,
        member.accountId,
        `req-${id}`,
        state,
        baseNow + 86_400_000,
        typeof body.readyAt === "number" ? body.readyAt : 0,
        JSON.stringify({
          id,
          communityId,
          accountId: member.accountId,
          state,
          purpose: "public-feed",
          createdAt: baseNow,
          ...body,
        }),
      )
      .run();
  };

  // Noise that must never notify: other community, published/failed songs,
  // permission-ended song, daily video quota, pre-pin RPC wait, post-pin chain wait.
  await addSong({
    id: "other-eth",
    communityId: OTHER_COMMUNITY,
    phase: "publication",
    errorCode: "publication_publisher_balance_low",
    createdAt: baseNow - 30 * MINUTE,
  });
  await addSong({
    id: "published-eth",
    phase: "published",
    errorCode: "publication_publisher_balance_low",
    createdAt: baseNow - 30 * MINUTE,
  });
  await addSong({
    id: "permission-pin",
    phase: "uncertain",
    errorCode: "publication_permission_ended",
    progress: { resumePhase: "pin_audio" },
    createdAt: baseNow - 30 * MINUTE,
    opStep: "pin_audio",
    opStatus: "uncertain",
    opStartedAt: baseNow - 30 * MINUTE,
  });
  await addVideo("v-quota", "publishing", {
    readyAt: baseNow - 30 * MINUTE,
    waitingSince: baseNow - 30 * MINUTE,
    error: "media_waiting_for_storage",
    videoPost: { postId: h("v-quota") },
  });
  await addVideo("v-pre-pin", "publishing", {
    readyAt: baseNow - 30 * MINUTE,
    error: "media_publication_pending",
  });
  await addVideo("v-post-pin", "publishing", {
    readyAt: baseNow - 30 * MINUTE,
    error: "media_publication_pending",
    videoPost: { postId: h("v-post-pin"), operation: { operation_id: "op1" } },
  });
  assert.deepEqual(await read(owner.cookie, baseNow), []);

  // 1a. Song waiting on publisher ETH: silent at 9 min, shown at 10 min, clears on publish.
  const songEthAt = baseNow;
  await addSong({
    id: "song-eth",
    phase: "publication",
    errorCode: "publication_publisher_balance_low",
    createdAt: songEthAt,
  });
  assert.deepEqual(await read(owner.cookie, songEthAt + 9 * MINUTE), []);
  assert.deepEqual(await read(owner.cookie, songEthAt + 10 * MINUTE), [
    { kind: "posting_funds_low", id: String(songEthAt), at: songEthAt },
  ]);
  assert.deepEqual(await read(member.cookie, songEthAt + 10 * MINUTE), []);
  await db
    .prepare("UPDATE publication_jobs SET phase='published',error_code=NULL WHERE job_id='song-eth'")
    .run();
  assert.deepEqual(await read(owner.cookie, songEthAt + 11 * MINUTE), []);

  // 1b. Video waiting on publisher ETH: silent at 9 min, shown at 10 min, clears when ready.
  const videoEthAt = baseNow + 20 * MINUTE;
  await addVideo("v-eth", "publishing", {
    readyAt: videoEthAt,
    error: "publication_publisher_balance_low",
  });
  assert.deepEqual(await read(owner.cookie, videoEthAt + 9 * MINUTE), []);
  assert.deepEqual(await read(owner.cookie, videoEthAt + 10 * MINUTE), [
    { kind: "posting_funds_low", id: String(videoEthAt), at: videoEthAt },
  ]);
  assert.deepEqual(await read(member.cookie, videoEthAt + 10 * MINUTE), []);
  await db.prepare("UPDATE community_media SET state='ready' WHERE id='v-eth'").run();
  assert.deepEqual(await read(owner.cookie, videoEthAt + 11 * MINUTE), []);

  // 1c. Song waiting on storage refusal: measured from external_operations.started_at,
  // stays visible during a brief retry lease, and clears once pinned.
  const songPinAt = baseNow + 40 * MINUTE;
  await addSong({
    id: "song-pin",
    phase: "uncertain",
    errorCode: "external_result_uncertain",
    progress: { resumePhase: "pin_audio" },
    createdAt: songPinAt - 30 * MINUTE,
    opStep: "pin_audio",
    opStatus: "uncertain",
    opStartedAt: songPinAt,
  });
  assert.deepEqual(await read(owner.cookie, songPinAt + 9 * MINUTE), []);
  assert.deepEqual(await read(owner.cookie, songPinAt + 10 * MINUTE), [
    { kind: "storage_refused", id: String(songPinAt), at: songPinAt },
  ]);
  assert.deepEqual(await read(member.cookie, songPinAt + 10 * MINUTE), []);
  await db
    .prepare("UPDATE publication_jobs SET phase='pin_audio',error_code=NULL WHERE job_id='song-pin'")
    .run();
  await db
    .prepare("UPDATE external_operations SET status='running' WHERE job_id='song-pin'")
    .run();
  assert.deepEqual(await read(owner.cookie, songPinAt + 10 * MINUTE), [
    { kind: "storage_refused", id: String(songPinAt), at: songPinAt },
  ]);
  await db
    .prepare("UPDATE external_operations SET status='confirmed' WHERE job_id='song-pin'")
    .run();
  await db
    .prepare("UPDATE publication_jobs SET phase='publication' WHERE job_id='song-pin'")
    .run();
  assert.deepEqual(await read(owner.cookie, songPinAt + 11 * MINUTE), []);

  // 1d. Video waiting on storage refusal: silent at 9 min, shown at 10 min, clears once operation prepared.
  const videoPinAt = baseNow + 60 * MINUTE;
  await addVideo("v-pin", "publishing", {
    readyAt: videoPinAt,
    error: "media_publication_pending",
    videoPost: { postId: h("v-pin") },
  });
  assert.deepEqual(await read(owner.cookie, videoPinAt + 9 * MINUTE), []);
  assert.deepEqual(await read(owner.cookie, videoPinAt + 10 * MINUTE), [
    { kind: "storage_refused", id: String(videoPinAt), at: videoPinAt },
  ]);
  assert.deepEqual(await read(member.cookie, videoPinAt + 10 * MINUTE), []);
  await db
    .prepare(
      "UPDATE community_media SET body=json_set(body,'$.videoPost.operation',json('{\"operation_id\":\"op2\"}')) WHERE id='v-pin'",
    )
    .run();
  assert.deepEqual(await read(owner.cookie, videoPinAt + 11 * MINUTE), []);
});

test("speech refusals over the speech socket notify only the owner without paid probes and clear on success or age", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "speech-notice-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db } = runtime;
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  let clock = Date.now();
  const owner = await signIn(db, context, controllerAccount, clock);
  const member = await signIn(db, context, memberAccount, clock);

  const secretKey = "sk-secret-elevenlabs-fixture-key";
  let upstreamCalls = 0;
  let vaultReads = 0;
  let upstreamReply: () => Response = () => Response.json({ token: "tok" });
  const listener = await listenCommunitySpeech(
    join(folder, "readback"),
    communitySpeechService({
      now: () => clock,
      vault: {
        async useApiKey(use) {
          vaultReads++;
          return use(secretKey);
        },
      },
      send: async () => {
        upstreamCalls++;
        return upstreamReply();
      },
    }),
  );
  t.after(() => listener.close());

  const speechBinding = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      fetchCommunitySpeechSocket(listener.socketPath, new Request(input, init)),
  };
  const speechCall = () =>
    speechBinding.fetch("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", {
      method: "POST",
    });
  const readNotices = async (cookie: string) => {
    const response = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie } }),
      {
        db,
        context,
        rewards: null,
        dance: false,
        controller: async () => owner.wallet,
        now: () => clock,
        speechRefused: async () => {
          const reply = await speechBinding.fetch("https://api.elevenlabs.io/status", {
            method: "POST",
          });
          if (reply.status !== 200) return null;
          const body = await reply.text();
          assert.equal(body.includes(secretKey), false);
          assert.equal(body.includes("provider-secret-text"), false);
          const { refusedAt } = JSON.parse(body) as { refusedAt?: unknown };
          return typeof refusedAt === "number" ? refusedAt : null;
        },
      },
    );
    const raw = await response.text();
    assert.equal(raw.includes(secretKey), false);
    assert.equal(raw.includes(owner.wallet), false);
    assert.equal(raw.includes("provider-secret-text"), false);
    return (JSON.parse(raw) as CommunityNotifications).items;
  };

  // Reading /status performs zero upstream probes and zero vault reads.
  assert.deepEqual(await readNotices(owner.cookie), []);
  assert.deepEqual([upstreamCalls, vaultReads], [0, 0]);

  // Recording and server errors do not raise a refusal notice.
  for (const reply of [
    () => Response.json({ detail: { status: "invalid_audio", message: "provider-secret-text" } }, { status: 400 }),
    () => Response.json({ detail: [{ loc: ["body", "file"], msg: "no speech" }] }, { status: 422 }),
    () => new Response("provider-secret-text", { status: 500 }),
  ]) {
    upstreamReply = reply;
    await speechCall();
    assert.deepEqual(await readNotices(owner.cookie), []);
  }

  // Every key/credit/limit refusal raises speech_refused for the owner only,
  // keeps its id stable across repeated refusals, and clears immediately on 200
  // even at the exact same timestamp.
  for (const reply of [
    () => Response.json({ detail: { status: "invalid_api_key", message: "provider-secret-text" } }, { status: 401 }),
    () => new Response("provider-secret-text", { status: 402 }),
    () => new Response("provider-secret-text", { status: 403 }),
    () => new Response("provider-secret-text", { status: 429 }),
    () => Response.json({ detail: { status: "quota_exceeded", message: "provider-secret-text" } }, { status: 400 }),
  ]) {
    clock += 1_000;
    const firstAt = clock;
    upstreamReply = reply;
    await speechCall();
    const callsAfterRefusal = upstreamCalls;
    const vaultAfterRefusal = vaultReads;
    assert.deepEqual(await readNotices(owner.cookie), [
      { kind: "speech_refused", id: String(firstAt), at: firstAt },
    ]);
    assert.deepEqual(await readNotices(member.cookie), []);
    assert.deepEqual([upstreamCalls, vaultReads], [callsAfterRefusal, vaultAfterRefusal]);

    // A second refusal keeps the original id so the bell does not re-alert.
    clock += 5_000;
    await speechCall();
    assert.deepEqual(await readNotices(owner.cookie), [
      { kind: "speech_refused", id: String(firstAt), at: firstAt },
    ]);

    // A success at the exact same timestamp clears the notice immediately.
    upstreamReply = () => Response.json({ token: "ok" });
    await speechCall();
    assert.deepEqual(await readNotices(owner.cookie), []);
  }

  // Without a later success, a refusal expires on its own after the window.
  clock += 1_000;
  const expiredAt = clock;
  upstreamReply = () => new Response("limit", { status: 429 });
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(expiredAt), at: expiredAt },
  ]);
  clock += SPEECH_REFUSAL_RECENT_MS + 1;
  assert.deepEqual(await readNotices(owner.cookie), []);
});

test("Karaoke timing failures reach ScheduledJobs and the owner bell without stopping other jobs or rejecting queue batches", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db, media } = runtime;
  const deployment = validateCommunityDeploymentProfile({
    schema: "pirate.community-deployment/2",
    name: "Karaoke notice test",
    planId: "a".repeat(64),
    postingPeriod: "2026-12",
    origin: ORIGIN,
    managedOrigin: "https://managed.example",
    rpcUrl: "http://127.0.0.1:8545",
    directoryProfile: web2ProfileDocument({
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x0000000000000000000000000000000000000010" as Address,
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "b".repeat(40),
      deploymentBlock: 1n,
      communityKey: COMMUNITY_KEY,
      communityId: COMMUNITY_ID,
      installationId: h("install"),
    }),
    posts: {
      address: "0x0000000000000000000000000000000000000011" as Address,
      runtimeCodeHash: h("posts-code"),
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
    ipfsGateways: ["https://ipfs.example"],
  });
  assert(isWeb2Deployment(deployment));
  const recognition = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: h("ns"),
    origin: "https://recognition.example",
    signer: "0x0000000000000000000000000000000000000012" as Address,
    providerBindingSha256: h("provider"),
  };
  const config = parseWeb2Configuration({
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: deployment.directoryProfile.directory,
    communityKey: deployment.directoryProfile.communityKey,
    communityId: COMMUNITY_ID,
    installationId: deployment.directoryProfile.installationId,
    configurationRevision: 1,
    postsContract: deployment.posts.address,
    controller: controllerAccount.address.toLowerCase() as Address,
    publisher: publisherAccount.address.toLowerCase() as Address,
    operatorPayments: "0x0000000000000000000000000000000000000000" as Address,
    learningRecords: "0x0000000000000000000000000000000000000013" as Address,
    app: { origin: ORIGIN, label: "Karaoke notice test" },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
      moderationSigner: "0x0000000000000000000000000000000000000014" as Address,
      recognition: { ...recognition, sha256: hashJson(recognition) },
    },
    publisherRevocations: [],
  });
  const dancePolicyHash = h("dance-policy");
  const practiceProfile = (karaokeHash: Hex | null) =>
    JSON.stringify({
      schema: "pirate.community-private-practice/1",
      communityId: COMMUNITY_ID,
      installationId: deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(deployment),
      activities: {
        study: null,
        karaoke: karaokeHash ? { kind: "private-v5", profileHash: karaokeHash } : null,
        dance: { kind: "private-v2", policyHash: dancePolicyHash },
      },
    });
  let clock = Date.now();
  let mediaTicks = 0;
  const jobs = new ScheduledJobs(() => clock, () => {});
  const env = (karaokeHash: Hex | null) =>
    ({
      DB: db,
      MEDIA: media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("fixture") },
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: practiceProfile(karaokeHash),
    }) as unknown as CommunityEnv;
  const ports: CommunityDependencies = {
    deployment,
    configuration: async () => config,
    freshConfiguration: async () => config,
    publicReads: {
      client: {} as NonNullable<CommunityDependencies["publicReads"]>["client"],
      profile: {
        address: deployment.posts.address,
        runtimeCodeHash: deployment.posts.runtimeCodeHash,
        deploymentBlock: 1n,
      },
    },
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => false,
    now: () => clock,
    privateDance: async () =>
      ({
        communityId: COMMUNITY_ID,
        privateV2: { policyHash: dancePolicyHash, enableWaitingSong: async () => {} },
        requireSpace: async () => {},
        tick: async () => {
          mediaTicks++;
        },
      }) as unknown as CommunityPrivateDance,
  };

  // Broken Karaoke configuration fails the "karaoke" scheduled job while sibling
  // jobs (like media.tick) still run on every tick.
  const brokenEnv = env(h("broken-karaoke-profile"));
  await assert.rejects(
    communityScheduled(brokenEnv, ports, jobs),
    /karaoke_private_v5_runtime_required/,
  );
  assert.equal(mediaTicks, 1);
  clock += MINUTE;
  await assert.rejects(
    communityScheduled(brokenEnv, ports, jobs),
    /karaoke_private_v5_runtime_required/,
  );
  assert.equal(mediaTicks, 2);
  assert.deepEqual(
    jobs.failing().map(({ job }) => job),
    ["karaoke"],
  );

  // The owner sees the "karaoke" notice in /api/notifications; a member does not.
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  const owner = await signIn(db, context, controllerAccount, clock);
  const member = await signIn(db, context, memberAccount, clock);
  const ownerReply = await communityNotificationsApi(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: owner.cookie } }),
    {
      db,
      context,
      rewards: null,
      dance: true,
      failing: () => jobs.failing(),
      controller: async () => owner.wallet,
      now: () => clock,
    },
  );
  const memberReply = await communityNotificationsApi(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: member.cookie } }),
    {
      db,
      context,
      rewards: null,
      dance: true,
      failing: () => jobs.failing(),
      controller: async () => owner.wallet,
      now: () => clock,
    },
  );
  assert.deepEqual(
    ((await ownerReply.json()) as CommunityNotifications).items.map((item) =>
      item.kind === "site_job_failing" ? item.job : item.kind,
    ),
    ["karaoke"],
  );
  assert.deepEqual(((await memberReply.json()) as CommunityNotifications).items, []);

  // Once Karaoke is working (or off), the notice clears by itself.
  clock += MINUTE;
  await communityScheduled(env(null), ports, jobs);
  assert.deepEqual(jobs.failing(), []);

  // Sweep-level failures in alignUntimedSongs surface instead of being swallowed.
  const brokenClient = new Proxy(
    {},
    {
      get() {
        return async () => {
          throw new Error("chain_read_broken");
        };
      },
    },
  ) as NonNullable<CommunityDependencies["publicReads"]>["client"];
  await assert.rejects(
    alignUntimedSongs({
      env: {
        COMMUNITY_SPEECH_SERVICE: { fetch: async () => Response.json({ ready: true }) },
      },
      db,
      media,
      config,
      reads: {
        client: brokenClient,
        profile: ports.publicReads!.profile,
      },
      now: () => clock,
    }),
    /chain_read_broken/,
  );

  // A mounted GET /api/notifications wires speechRefused through communityFetch
  // for the owner only, and stays 200 when the speech socket is unavailable.
  const withSpeech = await communityFetch(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: owner.cookie } }),
    {
      ...env(null),
      COMMUNITY_SPEECH_SERVICE: {
        fetch: async (input: RequestInfo | URL) => {
          assert.equal(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname, "/status");
          return Response.json({ refusedAt: clock - 5_000 });
        },
      },
    } as unknown as CommunityEnv,
    ports,
  );
  assert.equal(withSpeech.status, 200);
  assert.deepEqual(((await withSpeech.json()) as CommunityNotifications).items, [
    { kind: "speech_refused", id: String(clock - 5_000), at: clock - 5_000 },
  ]);
  const memberWithSpeech = await communityFetch(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: member.cookie } }),
    {
      ...env(null),
      COMMUNITY_SPEECH_SERVICE: {
        fetch: async () => Response.json({ refusedAt: clock - 5_000 }),
      },
    } as unknown as CommunityEnv,
    ports,
  );
  assert.equal(memberWithSpeech.status, 200);
  assert.deepEqual(((await memberWithSpeech.json()) as CommunityNotifications).items, []);
  const speechDown = await communityFetch(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: owner.cookie } }),
    {
      ...env(null),
      COMMUNITY_SPEECH_SERVICE: {
        fetch: async () => {
          throw new Error("socket_closed");
        },
      },
    } as unknown as CommunityEnv,
    ports,
  );
  assert.equal(speechDown.status, 200);
  assert.deepEqual(((await speechDown.json()) as CommunityNotifications).items, []);

  // communityQueue still finishes cleanly when Karaoke alignment fails after a song publishes.
  await db
    .prepare(
      `INSERT INTO media_submissions(
        submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
        metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
        object_key,upload_state,created_at,sealed_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      "sub-q1",
      member.accountId,
      publicId(),
      h("post-q1"),
      "idem-q1",
      h("req-q1"),
      "{}",
      member.wallet,
      "{}",
      h("audio-q1"),
      1024,
      "uploads/q1.mp3",
      "sealed",
      clock,
      clock,
    )
    .run();
  await db
    .prepare(
      `INSERT INTO publication_jobs(
        job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at
      ) VALUES('job-q1','sub-q1',?,?, 'published', ?, ?, ?)`,
    )
    .bind(h("in-q1"), JSON.stringify({ communityId: COMMUNITY_ID }), clock, clock, clock)
    .run();
  let acked = false;
  await communityQueue(
    {
      messages: [
        {
          id: "m1",
          timestamp: new Date(clock),
          attempts: 1,
          body: { jobId: "job-q1", revision: 0 },
          ack() {
            acked = true;
          },
          retry() {
            assert.fail("published song must not retry");
          },
        },
      ],
    },
    brokenEnv,
    {
      ...ports,
      releaseRuntime: () =>
        ({
          db,
          media,
          managed: { origin: ORIGIN, publisher: publisherAccount, configuration: config },
          release: { client: { origin: ORIGIN, publisher: publisherAccount, configuration: config }, grantHash: h("g") },
          posting: { db, client: {} as never, profile: ports.publicReads!.profile, publisher: publisherAccount, config, bounds: {} as never },
          acrEndpoint: "",
          checkServices: async () => {},
        }) as never,
    },
  );
  assert.equal(acked, true);
});
