// Owner notices when posting funds run low, speech refuses, the Live writer's
// disk is full, or Karaoke timing fails.
//
// Ways this can fail:
//  1. A song or video waiting on low publisher ETH scans publication_jobs
//     instead of using due_publication_jobs, shows before 10 minutes, never
//     shows after 10 minutes, leaks to a member, stays after posting, or counts
//     another community's job.
//  2. A speech refusal over the real speech socket fails to notify the owner,
//     leaks a key/address/provider body, triggers on recording errors or 500s,
//     sends a paid probe on /status, triggers on a single or brief 429, clears a
//     key/credit refusal on a Karaoke token-mint 200, stays stuck after Settings
//     checks or saves a working key, or never expires.
//  3. alignWeb2Karaoke still swallows errors so "karaoke" never enters
//     ScheduledJobs.failing(), stops sibling scheduled jobs, rejects a queue
//     batch, or logs raw provider text in communityQueue.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CID } from "multiformats/cid";
import { base36 } from "multiformats/bases/base36";
import { identity } from "multiformats/hashes/identity";
import { sha256 as multiformatsSha256 } from "multiformats/hashes/sha2";
import { getAddress, keccak256, stringToHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  createOriginMirrorAdmissionVerifier,
  createWeb2EnsMirrorSetup,
} from "../apps/community-wizard/server/web2-ens-mirror.ts";
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import {
  createCommunitySpeechCredential,
  type CommunitySpeechCredentialInputs,
} from "../deploy/linux/community-speech-credential.ts";
import {
  communitySpeechService,
  SPEECH_LIMIT_HOLD_MS,
  SPEECH_REFUSAL_RECENT_MS,
} from "../deploy/linux/community-speech-service.ts";
import {
  fetchCommunitySpeechSocket,
  listenCommunitySpeech,
} from "../deploy/linux/community-speech-socket.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  bindMemberAction,
  loginChallenge,
  loginVerify,
  type AccountSession,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { CommunityError, hashJson, publicId } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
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
import {
  communityNotificationsApi,
  SONG_CHECK_LATE_MS,
  SONGS_WAITING_FOR_CHECK_SQL,
  SONGS_WAITING_FOR_FUNDS_SQL,
  STORAGE_WAIT_LATE_MS,
} from "../services/community-notifications.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import type { CommunityPrivateDance } from "../services/community-private-dance.ts";
import { alignUntimedSongs } from "../services/karaoke-auto-alignment.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";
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

test("songs and videos waiting on ETH use the index, notify the owner after 10 minutes, and clear by themselves", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db } = runtime;
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  const baseNow = Date.now();
  const owner = await signIn(db, context, controllerAccount, baseNow);
  const member = await signIn(db, context, memberAccount, baseNow);

  // The songs-waiting-for-funds query must use due_publication_jobs instead of
  // scanning publication_jobs, and check error_code before parsing JSON.
  const plan = (
    await db
      .prepare(`EXPLAIN QUERY PLAN ${SONGS_WAITING_FOR_FUNDS_SQL}`)
      .bind(baseNow, COMMUNITY_ID.toLowerCase())
      .all<{ detail: string }>()
  ).results.map((row) => row.detail);
  assert.ok(
    plan.some((detail) => /USING INDEX due_publication_jobs/.test(detail)),
    `expected due_publication_jobs index, got: ${plan.join("; ")}`,
  );
  assert.equal(
    plan.some((detail) => /\bSCAN\b/.test(detail)),
    false,
    `expected no table scan, got: ${plan.join("; ")}`,
  );
  assert.ok(
    SONGS_WAITING_FOR_FUNDS_SQL.indexOf("error_code='publication_publisher_balance_low'") <
      SONGS_WAITING_FOR_FUNDS_SQL.indexOf("json_extract"),
  );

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

  const addSong = async (input: {
    id: string;
    communityId?: string;
    phase: string;
    errorCode?: string | null;
    createdAt: number;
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
        "{}",
        input.createdAt,
        input.errorCode ?? null,
        input.createdAt,
        input.createdAt,
      )
      .run();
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
  // or a video waiting on something else.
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
  await addVideo("v-other", "publishing", {
    readyAt: baseNow - 30 * MINUTE,
    error: "media_publication_pending",
  });
  assert.deepEqual(await read(owner.cookie, baseNow), []);

  // Song waiting on publisher ETH: silent at 9 min, shown at 10 min, clears on publish.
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

  // Video waiting on publisher ETH: silent at 9 min, shown at 10 min, clears when ready.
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
});

test("speech refusals require sustained 429s, ignore Karaoke token 200 for key/credit refusals, and clear when Settings verifies a key", async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "speech-notice-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const vaultDir = join(folder, "vault");
  await mkdir(vaultDir, { mode: 0o700 });
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db } = runtime;
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  let clock = Date.now();
  const owner = await signIn(db, context, controllerAccount, clock);
  const member = await signIn(db, context, memberAccount, clock);

  const secretKey = "sk-secret-elevenlabs-fixture-key";
  const replacementKey = "sk-replacement-elevenlabs-fixture-key";
  const masterKey = randomBytes(32);
  let settingsReply: () => Response = () => Response.json({ token: "tok" });
  let settingsProbes = 0;
  const vault = await createCommunitySpeechCredential({
    directory: vaultDir,
    lease: { assertHeld: async () => {} },
    channel: {
      withKey: (_ref: string, _generation: number, use: (key: Buffer) => unknown) =>
        use(masterKey),
    },
    keyRef: "speech-key",
    keyGeneration: 1,
    installationId: "installation-fixture",
    now: () => Math.floor(clock / 1000),
    send: async () => {
      settingsProbes++;
      return settingsReply();
    },
  } as unknown as CommunitySpeechCredentialInputs);

  const initialSave = await vault.checkAndSave({
    requestId: "a".repeat(32),
    apiKey: secretKey,
    baseGeneration: null,
  });
  assert.equal(initialSave.state, "saved");

  let upstreamCalls = 0;
  let upstreamReply: () => Response = () => Response.json({ token: "tok" });
  const listener = await listenCommunitySpeech(
    join(folder, "readback"),
    communitySpeechService({
      vault,
      now: () => clock,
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
  const speechCall = (path = "/v1/speech-to-text?enable_logging=true") =>
    speechBinding.fetch(`https://api.elevenlabs.io${path}`, { method: "POST" });
  const readNotices = async (cookie: string) => {
    const callsBefore = upstreamCalls;
    const probesBefore = settingsProbes;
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
          assert.equal(body.includes(replacementKey), false);
          assert.equal(body.includes("provider-secret-text"), false);
          const { refusedAt } = JSON.parse(body) as { refusedAt?: unknown };
          return typeof refusedAt === "number" ? refusedAt : null;
        },
      },
    );
    assert.deepEqual([upstreamCalls, settingsProbes], [callsBefore, probesBefore]);
    const raw = await response.text();
    assert.equal(raw.includes(secretKey), false);
    assert.equal(raw.includes(replacementKey), false);
    assert.equal(raw.includes(owner.wallet), false);
    assert.equal(raw.includes("provider-secret-text"), false);
    return (JSON.parse(raw) as CommunityNotifications).items;
  };

  assert.deepEqual(await readNotices(owner.cookie), []);
  assert.equal(upstreamCalls, 0);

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

  // A single 429 or brief 429s under two minutes do not notify, and a 200
  // between 429s resets the two-minute window.
  upstreamReply = () => new Response("provider-secret-text", { status: 429 });
  clock += 1_000;
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), []);
  clock += SPEECH_LIMIT_HOLD_MS + MINUTE;
  assert.deepEqual(await readNotices(owner.cookie), [], "one lone 429 must never notify even after 2 minutes");

  // Reset cleanly with a success, then test <2m, interrupted by success, and >=2m.
  upstreamReply = () => Response.json({ text: "ok" });
  await speechCall();
  upstreamReply = () => new Response("limit", { status: 429 });
  clock += 1_000;
  await speechCall();
  clock += MINUTE;
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), [], "429s lasting only 1 minute must not notify");
  upstreamReply = () => Response.json({ text: "ok" });
  clock += 10_000;
  await speechCall();
  upstreamReply = () => new Response("limit", { status: 429 });
  clock += MINUTE;
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), [], "a success between 429s resets the 2-minute window");

  // Sustained 429s across 2+ minutes with no success between them notify only the owner.
  const limitStart = clock;
  clock += SPEECH_LIMIT_HOLD_MS;
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(limitStart), at: limitStart },
  ]);
  assert.deepEqual(await readNotices(member.cookie), []);
  // A token-mint 200 does not clear a 429 rate-limit notice; a real speech 200 does.
  upstreamReply = () => Response.json({ token: "tok" });
  await speechCall("/v1/single-use-token/realtime_scribe");
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(limitStart), at: limitStart },
  ]);
  upstreamReply = () => Response.json({ text: "ok" });
  await speechCall("/v1/speech-to-text?enable_logging=true");
  assert.deepEqual(await readNotices(owner.cookie), []);

  // Refused realtime WebSocket upgrades report through /upgrade: sustained 429s
  // notify after 2+ minutes (unaffected by good token mints), key/credit
  // refusals notify immediately, 500 does not notify, and { ok: true } clears.
  const upgradeCall = (body: unknown) =>
    speechBinding.fetch("https://api.elevenlabs.io/upgrade", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await upgradeCall({ bad: true })).status, 400);
  assert.equal((await upgradeCall({ httpStatus: 500 })).status, 200);
  assert.deepEqual(await readNotices(owner.cookie), []);

  clock += 1_000;
  const upgradeLimitStart = clock;
  assert.equal((await upgradeCall({ httpStatus: 429 })).status, 200);
  assert.deepEqual(await readNotices(owner.cookie), []);
  upstreamReply = () => Response.json({ token: "tok" });
  await speechCall("/v1/single-use-token/realtime_scribe");
  clock += SPEECH_LIMIT_HOLD_MS;
  assert.equal((await upgradeCall({ httpStatus: 429 })).status, 200);
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(upgradeLimitStart), at: upgradeLimitStart },
  ]);
  assert.deepEqual(await readNotices(member.cookie), []);
  await speechCall("/v1/single-use-token/realtime_scribe");
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(upgradeLimitStart), at: upgradeLimitStart },
  ]);
  assert.equal((await upgradeCall({ ok: true })).status, 200);
  assert.deepEqual(await readNotices(owner.cookie), []);

  for (const payload of [
    { httpStatus: 401 },
    { httpStatus: 402 },
    { httpStatus: 403 },
    { httpStatus: 400, code: "quota_exceeded" },
  ]) {
    clock += 1_000;
    const upAt = clock;
    assert.equal((await upgradeCall(payload)).status, 200);
    assert.deepEqual(await readNotices(owner.cookie), [
      { kind: "speech_refused", id: String(upAt), at: upAt },
    ]);
    assert.deepEqual(await readNotices(member.cookie), []);
    upstreamReply = () => Response.json({ token: "tok" });
    await speechCall("/v1/single-use-token/realtime_scribe");
    assert.deepEqual(await readNotices(owner.cookie), [
      { kind: "speech_refused", id: String(upAt), at: upAt },
    ]);
    assert.equal((await upgradeCall({ ok: true })).status, 200);
    assert.deepEqual(await readNotices(owner.cookie), []);
  }

  // Key/credit refusals notify immediately, keep a stable id across repeats,
  // are NOT cleared by a Karaoke single-use token 200, and clear on a real
  // speech/alignment 200 even at the exact same timestamp.
  for (const reply of [
    () => Response.json({ detail: { status: "invalid_api_key", message: "provider-secret-text" } }, { status: 401 }),
    () => new Response("provider-secret-text", { status: 402 }),
    () => new Response("provider-secret-text", { status: 403 }),
    () => Response.json({ detail: { status: "quota_exceeded", message: "provider-secret-text" } }, { status: 400 }),
  ]) {
    clock += 1_000;
    const firstAt = clock;
    upstreamReply = reply;
    await speechCall();
    assert.deepEqual(await readNotices(owner.cookie), [
      { kind: "speech_refused", id: String(firstAt), at: firstAt },
    ]);
    assert.deepEqual(await readNotices(member.cookie), []);

    // A second refusal keeps the original id so the bell does not re-alert.
    clock += 5_000;
    await speechCall();
    assert.deepEqual(await readNotices(owner.cookie), [
      { kind: "speech_refused", id: String(firstAt), at: firstAt },
    ]);

    // A Karaoke single-use token 200 must NOT end a refusal for key or credits.
    upstreamReply = () => Response.json({ token: "tok" });
    await speechCall("/v1/single-use-token/realtime_scribe");
    assert.deepEqual(await readNotices(owner.cookie), [
      { kind: "speech_refused", id: String(firstAt), at: firstAt },
    ]);

    // A Study speech-to-text 200 at the exact same timestamp clears it immediately.
    upstreamReply = () => Response.json({ text: "ok" });
    await speechCall("/v1/speech-to-text?enable_logging=true");
    assert.deepEqual(await readNotices(owner.cookie), []);
  }

  // Settings checking ("Check again") or saving a working key clears speech_refused
  // immediately without sending any extra probe on /status; a declined recheck does not.
  clock += 1_000;
  const creditAt = clock;
  upstreamReply = () => new Response("no credits", { status: 402 });
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(creditAt), at: creditAt },
  ]);
  settingsReply = () => new Response("no credits", { status: 402 });
  assert.equal((await vault.recheckActive()).state, "declined");
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(creditAt), at: creditAt },
  ]);
  settingsReply = () => Response.json({ token: "tok" });
  assert.equal((await vault.recheckActive()).state, "ok");
  assert.deepEqual(await readNotices(owner.cookie), []);

  // A new refusal after the Settings check notifies again, and saving a replacement key clears it.
  clock += 1_000;
  const keyAt = clock;
  upstreamReply = () => new Response("invalid key", { status: 401 });
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(keyAt), at: keyAt },
  ]);
  const saved = await vault.checkAndSave({
    requestId: "b".repeat(32),
    apiKey: replacementKey,
    baseGeneration: 1,
  });
  assert.equal(saved.state, "saved");
  assert.deepEqual(await readNotices(owner.cookie), []);

  // Without a later success or Settings check, a refusal expires on its own.
  clock += 1_000;
  const expiredAt = clock;
  upstreamReply = () => new Response("no credits", { status: 402 });
  await speechCall();
  assert.deepEqual(await readNotices(owner.cookie), [
    { kind: "speech_refused", id: String(expiredAt), at: expiredAt },
  ]);
  clock += SPEECH_REFUSAL_RECENT_MS + 1;
  assert.deepEqual(await readNotices(owner.cookie), []);
});

test("Karaoke timing failures reach ScheduledJobs without stopping other jobs and log only a bounded code in communityQueue", async (t) => {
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

  // An overdue backup copy from the host socket surfaces in the owner's bell only and clears once copied.
  let hostReply: "healthy" | "overdue" | "timeout" | "http503" = "overdue";
  const copyEnv = {
    ...env(null),
    COMMUNITY_PIN_SERVICE: {
      fetch: async () => {
        if (hostReply === "timeout") throw new DOMException("The operation was aborted", "TimeoutError");
        if (hostReply === "http503") return new Response(null, { status: 503 });
        return Response.json({
          bytes: 100 * 1024 ** 3,
          uploads: 50 * 1024 ** 3,
          below: 0,
          ...(hostReply === "overdue" ? { copyOverdue: true } : {}),
        });
      },
    },
  } as unknown as CommunityEnv;
  const backupFailing = () => jobs.failing().filter(({ job }) => job === "backup_copy");
  const readBackupNotices = async (cookie: string) => {
    const reply = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie } }),
      { db, context, rewards: null, dance: true, failing: () => jobs.failing(), controller: async () => owner.wallet, now: () => clock },
    );
    return ((await reply.json()) as CommunityNotifications).items.filter(
      (item) => item.kind === "site_job_failing" && item.job === "backup_copy",
    );
  };
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing().map(({ job }) => job), ["backup_copy"]);
  assert.deepEqual(
    (await readBackupNotices(owner.cookie)).map((item) => item.kind === "site_job_failing" ? [item.job, item.reason ?? null] : []),
    [["backup_copy", null]],
  );
  assert.deepEqual(await readBackupNotices(member.cookie), []);
  hostReply = "healthy";
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(jobs.failing(), []);

  // One slow/timed-out backup check rings nothing, even if an hour passes without another failure.
  hostReply = "timeout";
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), []);
  clock += 61 * MINUTE;
  assert.deepEqual(backupFailing(), []);
  hostReply = "healthy";
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(jobs.failing(), []);

  // Staying unanswered for an hour alerts the owner only as backup_copy_unreadable, then clears once healthy.
  hostReply = "http503";
  clock += MINUTE;
  const unansweredStart = clock;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), []);
  clock = unansweredStart + 59 * MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), []);
  hostReply = "timeout";
  clock = unansweredStart + 60 * MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), [{ job: "backup_copy", since: unansweredStart, code: "backup_copy_unreadable" }]);
  assert.deepEqual(await readBackupNotices(owner.cookie), [
    { kind: "site_job_failing", id: `backup_copy:${unansweredStart}:backup_copy_unreadable`, at: unansweredStart, job: "backup_copy", reason: "backup_copy_unreadable" },
  ]);
  assert.deepEqual(await readBackupNotices(member.cookie), []);
  hostReply = "healthy";
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(jobs.failing(), []);

  // An unanswered check never counts as healthy: it cannot reset an overdue backup,
  // and only switches to backup_copy_unreadable after staying unanswered for a full hour.
  hostReply = "overdue";
  clock += MINUTE;
  const overdueStart = clock;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), []);
  hostReply = "timeout";
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), [{ job: "backup_copy", since: overdueStart }]);
  hostReply = "overdue";
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), [{ job: "backup_copy", since: overdueStart }]);
  hostReply = "http503";
  clock += MINUTE;
  const silentAfterOverdue = clock;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), [{ job: "backup_copy", since: overdueStart }]);
  clock = silentAfterOverdue + 60 * MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(backupFailing(), [{ job: "backup_copy", since: silentAfterOverdue, code: "backup_copy_unreadable" }]);
  hostReply = "healthy";
  clock += MINUTE;
  await communityScheduled(copyEnv, ports, jobs);
  assert.deepEqual(jobs.failing(), []);

  // Less than POST_ROOM_LOW (5 GiB) left for posts rings the owner's bell before posting stops.
  let uploads = POST_ROOM_LOW - 1;
  const roomEnv = {
    ...env(null),
    COMMUNITY_PIN_SERVICE: {
      fetch: async () => Response.json({ bytes: 100 * 1024 ** 3, uploads, below: 0 }),
    },
  } as unknown as CommunityEnv;
  clock += MINUTE;
  await communityScheduled(roomEnv, ports, jobs);
  clock += MINUTE;
  await communityScheduled(roomEnv, ports, jobs);
  assert.deepEqual(jobs.failing().map(({ job, code }) => ({ job, code })), [{ job: "media_space", code: "post_room_low" }]);
  const ownerLowReply = await communityNotificationsApi(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: owner.cookie } }),
    { db, context, rewards: null, dance: true, failing: () => jobs.failing(), controller: async () => owner.wallet, now: () => clock },
  );
  const memberLowReply = await communityNotificationsApi(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: member.cookie } }),
    { db, context, rewards: null, dance: true, failing: () => jobs.failing(), controller: async () => owner.wallet, now: () => clock },
  );
  const ownerLowItems = ((await ownerLowReply.json()) as CommunityNotifications).items;
  assert.deepEqual(
    ownerLowItems.map((item) =>
      item.kind === "site_job_failing" ? { job: item.job, reason: item.reason } : item.kind,
    ),
    [{ job: "media_space", reason: "post_room_low" }],
  );
  const lowId = ownerLowItems[0]!.id;
  assert.match(lowId, /^media_space:\d+:post_room_low$/);
  assert.deepEqual(((await memberLowReply.json()) as CommunityNotifications).items, []);

  // Escalating from low room to a full disk keeps since but changes the notice id so the bell lights again.
  uploads = 0;
  clock += MINUTE;
  await communityScheduled(roomEnv, ports, jobs);
  const ownerFullReply = await communityNotificationsApi(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: owner.cookie } }),
    { db, context, rewards: null, dance: true, failing: () => jobs.failing(), controller: async () => owner.wallet, now: () => clock },
  );
  const ownerFullItems = ((await ownerFullReply.json()) as CommunityNotifications).items;
  assert.deepEqual(
    ownerFullItems.map((item) =>
      item.kind === "site_job_failing" ? { job: item.job, reason: item.reason } : item.kind,
    ),
    [{ job: "media_space", reason: undefined }],
  );
  assert.notEqual(ownerFullItems[0]!.id, lowId);
  assert.equal(ownerFullItems[0]!.at, ownerLowItems[0]!.at);

  uploads = POST_ROOM_LOW;
  clock += MINUTE;
  await communityScheduled(roomEnv, ports, jobs);
  assert.deepEqual(jobs.failing(), []);

  // On an empty database alignUntimedSongs skips chain reads; with a published
  // vocal song waiting in D1, sweep-level failures still surface instead of
  // being swallowed.
  const leakedText = "https://secret.rpc.example/key=secret provider-body-leak";
  const brokenClient = new Proxy(
    {},
    {
      get() {
        return async () => {
          throw new Error(leakedText);
        };
      },
    },
  ) as NonNullable<CommunityDependencies["publicReads"]>["client"];
  assert.deepEqual(
    await alignUntimedSongs({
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
    [],
  );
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
  await db
    .prepare(
      `INSERT INTO media_stems(
        submission_id,slot,sha256,byte_length,state,object_key,created_at,sealed_at
      ) VALUES('sub-q1','vocals',?,1024,'sealed','uploads/q1-vocals.mp3',?,?)`,
    )
    .bind(h("vocals-q1"), clock, clock)
    .run();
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
    /secret\.rpc\.example/,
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

  // communityQueue still finishes cleanly when Karaoke alignment fails after a
  // song publishes, and logs a bounded failure code rather than provider text.
  const speechPolicy = {
    communityId: COMMUNITY_ID,
    keyGeneration: "gen-1",
    dailyUnits: 10,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 0,
  };
  const studyProfile = {
    schema: "pirate.study-private-runtime/5",
    version: 5,
    chainId: 6343,
    communityId: COMMUNITY_ID,
    sourceChainId: 6343,
    contract: config.learningRecords,
    releaseHash: h("offline-private-runtime"),
    speechPolicyHash: hashJson(speechPolicy),
  };
  const karaokeQueueEnv = {
    ...env(hashJson(studyProfile)),
    STUDY_RUNTIME: "private-v5",
    STUDY_PRIVATE_V5_PROFILE: JSON.stringify(studyProfile),
    SPEECH_ADMISSION_CONFIG: JSON.stringify(speechPolicy),
    SPEECH_BUDGET: {},
    KARAOKE_SERVICE_MODE: "internal",
    KARAOKE_OPERATOR: { fetch: async () => new Response("{}") },
    KARAOKE_OPERATOR_ADDRESS: controllerAccount.address,
    KARAOKE_OPERATOR_ORIGIN: ORIGIN,
    KARAOKE_SIGNER_PRIVATE_KEY: h("karaoke-signer"),
    KARAOKE_COMMUNITY_ADDRESS: controllerAccount.address,
    KARAOKE_PAYMENT_CHAIN_ID: "6343",
    KARAOKE_PAYMENT_ASSET: "native",
    KARAOKE_RPC_URL: deployment.rpcUrl,
    COMMUNITY_SPEECH_SERVICE: { fetch: async () => Response.json({ ready: true }) },
  } as unknown as CommunityEnv;
  const warned: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warned.push(args.map(String).join(" "));
  };
  let acked = false;
  try {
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
      karaokeQueueEnv,
      {
        ...ports,
        publicReads: {
          client: brokenClient,
          profile: ports.publicReads!.profile,
        },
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
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(acked, true);
  const alignmentLogs = warned
    .filter((line) => line.includes("karaoke_alignment_unavailable"))
    .map((line) => JSON.parse(line) as { event: string; code: string });
  assert.deepEqual(alignmentLogs, [{ event: "karaoke_alignment_unavailable", code: "Error" }]);
  assert.equal(warned.some((line) => line.includes("secret.rpc.example") || line.includes("provider-body-leak")), false);
});

// Ways this can fail:
//  1. When the chain cannot be read, communityScheduled returns before running
//     media_space, live_storage, ens_page, and backup_copy, hiding host faults.
//  2. Chain-backed jobs run during a chain outage instead of waiting.
//  3. Unattended .eth IPNS renewal stops past the 90s client-config cache TTL
//     during a chain outage, or weakens mirror/origin/external/refusal checks.
test("host checks and .eth IPNS renewal continue while the chain cannot be read without weakening mirror checks", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db, media } = runtime;
  const deployment = validateCommunityDeploymentProfile({
    schema: "pirate.community-deployment/2",
    name: "Chain outage host test",
    planId: "c".repeat(64),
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
      installationId: h("install-outage"),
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
    app: { origin: ORIGIN, label: "Chain outage host test" },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
      moderationSigner: "0x0000000000000000000000000000000000000014" as Address,
      recognition: { ...recognition, sha256: hashJson(recognition) },
    },
    publisherRevocations: [],
  });

  let clock = Date.now();
  let chainDown = false;
  let chainCalls = 0;
  let mediaTicks = 0;
  let hostFaults = true;
  const car = new TextEncoder().encode("fixture-ens-car-outage");
  const carSha256 = createHash("sha256").update(car).digest("hex");
  const rootCid = CID.createV1(0x70, await multiformatsSha256.digest(car)).toString();
  const otherCid = CID.createV1(0x70, await multiformatsSha256.digest(new TextEncoder().encode("other-mirror"))).toString();
  let activeMirrors: string[] = [rootCid];

  const store = new PublicResultStore({
    now: () => clock,
    unreachable: (error) => error instanceof CommunityError && error.code === "community_authority_unavailable",
  });
  const jobs = new ScheduledJobs(() => clock, () => {});
  const makeEnv = () =>
    ({
      DB: db,
      MEDIA: media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("fixture") },
      PUBLIC_RESULTS: store,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      COMMUNITY_MIRRORS_JSON: JSON.stringify(activeMirrors),
      COMMUNITY_PIN_SERVICE: {
        fetch: async () =>
          Response.json({
            bytes: 100 * 1024 ** 3,
            uploads: hostFaults ? POST_ROOM_LOW - 1 : 50 * 1024 ** 3,
            below: 0,
            ...(hostFaults ? { writerFull: true, ensOverdue: true, copyOverdue: true } : {}),
          }),
      },
    }) as unknown as CommunityEnv;
  const readConfig = async () => {
    chainCalls++;
    if (chainDown) throw new CommunityError("community_authority_unavailable", 503);
    return config;
  };
  const ports: CommunityDependencies = {
    deployment,
    configuration: readConfig,
    freshConfiguration: readConfig,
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
        requireSpace: async () => {},
        tick: async () => {
          mediaTicks++;
        },
      }) as unknown as CommunityPrivateDance,
  };

  // Seed lastController via one healthy public read while the chain works.
  const warm = await communityFetch(new Request(`${ORIGIN}/.well-known/pirate-client.json`), makeEnv(), ports);
  assert.equal(warm.status, 200);

  // Now the chain goes completely unreadable.
  chainDown = true;
  await assert.rejects(communityScheduled(makeEnv(), ports, jobs), /community_authority_unavailable/);
  clock += MINUTE;
  await assert.rejects(communityScheduled(makeEnv(), ports, jobs), /community_authority_unavailable/);
  assert.equal(mediaTicks, 0, "chain-backed media job must stay paused while chain is unreadable");

  // All four no-chain host looks (media_space, live_storage, ens_page, backup_copy) ran and raised notices.
  const failing = jobs.failing().sort((a, b) => a.job.localeCompare(b.job));
  assert.deepEqual(
    failing.map(({ job, code }) => ({ job, code: code ?? null })),
    [
      { job: "authority", code: null },
      { job: "backup_copy", code: null },
      { job: "ens_page", code: null },
      { job: "live_storage", code: "live_disk_full" },
      { job: "media_space", code: "post_room_low" },
    ],
  );

  // Once host conditions clear, all four clear even while the chain remains down.
  hostFaults = false;
  clock += MINUTE;
  await assert.rejects(communityScheduled(makeEnv(), ports, jobs), /community_authority_unavailable/);
  assert.deepEqual(jobs.failing().map(({ job }) => job), ["authority"]);

  // Advance well past PublicResultStore's 90s cache TTL while the chain is still down.
  clock += 5 * MINUTE;
  // External callers (even spoofing X-Pirate-Ens-Mirror) and plain loopback callers still get 503.
  const external = await communityFetch(
    new Request(`${ORIGIN}/.well-known/pirate-client.json`, { headers: { "X-Pirate-Ens-Mirror": "1" } }),
    makeEnv(),
    ports,
  );
  assert.equal(external.status, 503);
  const plainLoopback = await communityFetch(
    new Request(`${ORIGIN}/.well-known/pirate-client.json`, { headers: { "X-Pirate-Setup-Peer": "loopback" } }),
    makeEnv(),
    ports,
  );
  assert.equal(plainLoopback.status, 503);

  // Real unattended .eth IPNS renewal uses loopback + X-Pirate-Ens-Mirror and succeeds without touching the chain.
  const ensDir = await mkdtemp(join(tmpdir(), "ens-outage-renewal-"));
  t.after(() => rm(ensDir, { recursive: true, force: true }));
  const pub = new Uint8Array(36);
  pub.set([0x08, 0x01, 0x12, 0x20], 0);
  pub.fill(11, 4);
  const ipnsKey = CID.createV1(0x72, identity.digest(pub)).toString(base36);
  const publishedAt = Math.floor(clock / 1000) - 25 * 3600;
  let nowSec = Math.floor(clock / 1000);
  let publishedPath = `/ipfs/${rootCid}`;
  await writeFile(
    join(ensDir, "web2-ens-mirror-original.json"),
    JSON.stringify({
      schema: "pirate.web2-ens-mirror-original/1",
      revision: 2,
      communityId: COMMUNITY_ID,
      canonicalOrigin: ORIGIN,
      ens: "harbor.eth",
      published: {
        ipns: ipnsKey,
        rootCid,
        carSha256,
        sourceCommit: "b".repeat(40),
        publishedAt,
        ttlSeconds: 168 * 3600,
      },
      check: { outcome: "found", checkedAt: publishedAt + 10 },
      renewal: null,
    }),
    { mode: 0o600 },
  );
  const ensSetup = await createWeb2EnsMirrorSetup({
    directory: ensDir,
    ipnsCredential: {
      isConfigured: async () => true,
      useIpnsToken: async (action) => action("filebase-token"),
    },
    checkedListener: {
      receipt: {
        schema: "pirate.listener-offline-check/1",
        canonicalOrigin: ORIGIN,
        expectedCommunityId: COMMUNITY_ID,
        sourceCommit: "b".repeat(40),
        rootCid,
        carSha256,
        releaseManifestSha256: "f".repeat(64),
      },
      loadCar: async () => car,
    },
    ensConfig: { rpcUrl: "https://rpc.example.invalid", keyLabel: "community-listener", expectedIpns: ipnsKey, allowCreate: false },
    mirrorAdmission: createOriginMirrorAdmissionVerifier({
      transport: async (request) => {
        // Simulate Caddy setting X-Pirate-Setup-Peer: loopback for 127.0.0.1.
        const headers = new Headers(request.headers);
        headers.set("X-Pirate-Setup-Peer", "loopback");
        return communityFetch(new Request(request.url, { method: request.method, headers }), makeEnv(), ports);
      },
    }),
    fetcher: async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      const url = new URL(req.url);
      if (url.pathname === "/api/v0/key/list") return Response.json({ Keys: [{ Name: "community-listener", Id: ipnsKey }] });
      if (url.pathname === "/api/v0/pin/ls") return Response.json({ Keys: { [rootCid]: { Type: "recursive" } } });
      if (url.pathname === "/api/v0/name/resolve") return Response.json({ Path: publishedPath });
      if (url.pathname === "/api/v0/name/publish") {
        publishedPath = url.searchParams.get("arg") ?? "";
        return Response.json({ Name: ipnsKey, Value: publishedPath });
      }
      throw new Error(`unexpected ${url.pathname}`);
    },
    clock: () => nowSec,
  });

  // If COMMUNITY_MIRRORS_JSON does not admit rootCid, renewal is still skipped (not weakened).
  activeMirrors = [otherCid];
  const callsBeforePending = chainCalls;
  assert.deepEqual(await ensSetup.renewIfDue(), { outcome: "skipped", reason: "mirror_pending" });
  assert.equal(chainCalls, callsBeforePending, "loopback ENS mirror check must not hit the chain");

  // With rootCid admitted, renewal succeeds cleanly during the chain outage.
  activeMirrors = [rootCid];
  const callsBeforeRenew = chainCalls;
  const renewed = await ensSetup.renewIfDue();
  assert.equal(renewed.outcome, "renewed");
  assert.equal(chainCalls, callsBeforeRenew);

  // If the chain actively refused this community's configuration (not merely unreachable), renewal is refused.
  nowSec += 25 * 3600;
  store.refuse(`configuration:${COMMUNITY_ID}`, clock);
  assert.deepEqual(await ensSetup.renewIfDue(), { outcome: "skipped", reason: "origin_unavailable" });
});

// Ways this can fail:
//  1. A claimed prize does not notify the rewards operator, leaks to a member,
//     re-rings with a different id across payment preparation or cancellation,
//     or stays after confirmation.
//  2. ScheduledJobs drops drawing_balance_low so the bell falls back to generic text.
//  3. Storage plan HTTP 402 from the host socket does not reach /api/notifications.
//  4. A song stuck in catalog_reserve scans publication_jobs, fires at <= 1h,
//     matches catalog_confirm or permission-ended rows, leaks to a member, or
//     stays after advancing past catalog_reserve.
//  5. The host's late phone certificate does not reach /api/notifications, leaks
//     to a member, or stays after the host stops reporting it.
test("bell notices cover claimed prizes, low drawing ETH, full storage plan, songs waiting over an hour for check, and a late phone certificate", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db, media } = runtime;
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  let clock = Date.now();
  const owner = await signIn(db, context, controllerAccount, clock);
  const member = await signIn(db, context, memberAccount, clock);

  // 1. SONGS_WAITING_FOR_CHECK_SQL uses due_publication_jobs with no table scan
  //    and tests created_at and error_code before parsing JSON.
  const plan = (
    await db
      .prepare(`EXPLAIN QUERY PLAN ${SONGS_WAITING_FOR_CHECK_SQL}`)
      .bind(clock, COMMUNITY_ID.toLowerCase())
      .all<{ detail: string }>()
  ).results.map((row) => row.detail);
  assert.ok(
    plan.some((detail) => /USING INDEX due_publication_jobs/.test(detail)),
    `expected due_publication_jobs index, got: ${plan.join("; ")}`,
  );
  assert.equal(
    plan.some((detail) => /\bSCAN\b/.test(detail)),
    false,
    `expected no table scan, got: ${plan.join("; ")}`,
  );
  assert.ok(
    SONGS_WAITING_FOR_CHECK_SQL.indexOf("created_at<?") <
      SONGS_WAITING_FOR_CHECK_SQL.indexOf("json_extract"),
  );
  assert.ok(
    SONGS_WAITING_FOR_CHECK_SQL.indexOf("error_code") <
      SONGS_WAITING_FOR_CHECK_SQL.indexOf("json_extract"),
  );

  // 2. Claimed prizes waiting for payment (once per prize, until paid or cancelled).
  const rewardsProfile: RewardsProfile = {
    schema: "pirate.manual-rewards/1",
    programId: "prog-1",
    mode: "quicknet-6343",
    chainId: 6343,
    token: "0x0000000000000000000000000000000000000020",
    decimals: 6,
    operatorWallet: owner.wallet,
    payoutWallet: owner.wallet,
    ticketWallet: owner.wallet,
    veryAppId: "fixture-very",
    rpcUrl: "http://127.0.0.1:8545",
    resultSourceHash: h("result-source"),
  };
  await db
    .prepare("INSERT INTO reward_programs(program_id,profile_hash,revision) VALUES(?,?,0)")
    .bind(rewardsProfile.programId, h("profile"))
    .run();
  const settledAt = clock - 5 * MINUTE;
  await db
    .prepare(
      `INSERT INTO reward_offers(
        program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,
        ticket_ids_json,input_hash,purchase_evidence,state,settled_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,'settled',?)`,
    )
    .bind(
      rewardsProfile.programId,
      "offer-1",
      "draw-1",
      h("song-1"),
      settledAt,
      settledAt - 3_600_000,
      h("purchase"),
      "[]",
      h("input"),
      "{}",
      settledAt,
    )
    .run();
  await db
    .prepare(
      `INSERT INTO reward_credits(
        credit_id,program_id,offer_id,account_id,wallet,amount_atomic,paid_atomic,claim_state,payment_id
      ) VALUES(?,?,?,?,?,?,'0','unclaimed',NULL)`,
    )
    .bind("credit-1", rewardsProfile.programId, "offer-1", member.accountId, member.wallet, "5000000")
    .run();

  const jobs = new ScheduledJobs(() => clock, () => {});
  let storageFullAt: number | null = null;
  let storageWaitAt: number | null = null;
  const read = async (cookie: string, now = clock) => {
    const reply = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie } }),
      {
        db,
        context,
        rewards: rewardsProfile,
        dance: false,
        failing: () => jobs.failing(),
        storagePlanFull: async () => storageFullAt,
        storageWaiting: async () => storageWaitAt,
        controller: async () => owner.wallet,
        now: () => now,
      },
    );
    assert.equal(reply.status, 200);
    return ((await reply.json()) as CommunityNotifications).items;
  };

  // Unclaimed prize notifies the winner (claim_ready), not the operator (prize_claimed).
  assert.deepEqual(await read(owner.cookie), []);
  assert.deepEqual(
    (await read(member.cookie)).map((item) => item.kind),
    ["claim_ready"],
  );

  // Winner claims -> operator sees prize_claimed once with stable id credit-1; member does not.
  await db
    .prepare("UPDATE reward_credits SET claim_state='accepted' WHERE credit_id='credit-1'")
    .run();
  assert.deepEqual(await read(owner.cookie), [
    {
      kind: "prize_claimed",
      id: "credit-1",
      at: settledAt,
      amountAtomic: "5000000",
      tokenDecimals: 6,
    },
  ]);
  assert.deepEqual(await read(member.cookie), []);

  // Preparing and cancelling a payment keeps the exact same id (still waiting, never re-rings).
  await db
    .prepare(
      `INSERT INTO reward_payments(
        payment_id,program_id,account_id,sender,recipient,amount_atomic,state,minimum_block,prepared_at,guard_nonce
      ) VALUES(?,?,?,?,?,?,'prepared','1',?,?)`,
    )
    .bind("pay-1", rewardsProfile.programId, member.accountId, owner.wallet, member.wallet, "5000000", clock, "1")
    .run();
  await db
    .prepare("UPDATE reward_credits SET payment_id='pay-1' WHERE credit_id='credit-1'")
    .run();
  assert.deepEqual((await read(owner.cookie)).map((item) => [item.kind, item.id]), [["prize_claimed", "credit-1"]]);
  await db.prepare("UPDATE reward_payments SET state='cancelled' WHERE payment_id='pay-1'").run();
  await db.prepare("UPDATE reward_credits SET payment_id=NULL WHERE credit_id='credit-1'").run();
  assert.deepEqual((await read(owner.cookie)).map((item) => [item.kind, item.id]), [["prize_claimed", "credit-1"]]);

  // Confirming payment clears the notice automatically.
  await db.prepare("UPDATE reward_payments SET state='confirmed' WHERE payment_id='pay-1'").run();
  await db.prepare("UPDATE reward_credits SET payment_id='pay-1', paid_atomic=amount_atomic WHERE credit_id='credit-1'").run();
  assert.deepEqual(await read(owner.cookie), []);

  // 3. Low drawing ETH preserves code drawing_balance_low through ScheduledJobs into the bell.
  const drawingStart = clock;
  await jobs.run("drawing", async () => {
    throw new CommunityError("drawing_balance_low", 503);
  });
  clock += MINUTE;
  await jobs.run("drawing", async () => {
    throw new CommunityError("drawing_balance_low", 503);
  });
  assert.deepEqual(await read(owner.cookie), [
    {
      kind: "site_job_failing",
      id: `drawing:${drawingStart}:drawing_balance_low`,
      at: drawingStart,
      job: "drawing",
      reason: "drawing_balance_low",
    },
  ]);
  assert.deepEqual(await read(member.cookie), []);
  clock += MINUTE;
  await jobs.run("drawing", async () => {});
  assert.deepEqual(await read(owner.cookie), []);

  // 3b. On-chain seal found after a copy return preserves reward_seal_found_on_chain into the bell
  // and backs off instead of repeating 60 quick tries and every minute.
  clock += MINUTE;
  const sealStart = clock;
  let sealCalls = 0;
  const sealQuick = await jobs.run("drawing", async () => {
    sealCalls += 1;
    throw new CommunityError("reward_seal_found_on_chain", 409);
  }, () => ({ quick: 60, longestMs: MINUTE }));
  assert.deepEqual(sealQuick, []);
  clock += MINUTE;
  await jobs.run("drawing", async () => {
    sealCalls += 1;
    throw new CommunityError("reward_seal_found_on_chain", 409);
  }, () => ({ quick: 60, longestMs: MINUTE }));
  assert.equal(sealCalls, 2);
  // After the second failure the backoff is 2 minutes, so a 1-minute tick is skipped.
  clock += MINUTE;
  await jobs.run("drawing", async () => {
    sealCalls += 1;
    throw new CommunityError("reward_seal_found_on_chain", 409);
  }, () => ({ quick: 60, longestMs: MINUTE }));
  assert.equal(sealCalls, 2);
  assert.deepEqual(await read(owner.cookie), [
    {
      kind: "site_job_failing",
      id: `drawing:${sealStart}:reward_seal_found_on_chain`,
      at: sealStart,
      job: "drawing",
      reason: "reward_seal_found_on_chain",
    },
  ]);
  assert.deepEqual(await read(member.cookie), []);
  clock += 2 * MINUTE;
  await jobs.run("drawing", async () => {});
  assert.deepEqual(await read(owner.cookie), []);

  // 3c. High drawing fees preserve drawing_fee_ceiling into the bell.
  clock += MINUTE;
  const feeStart = clock;
  await jobs.run("drawing", async () => {
    throw new CommunityError("drawing_fee_ceiling", 503);
  });
  clock += MINUTE;
  await jobs.run("drawing", async () => {
    throw new CommunityError("drawing_fee_ceiling", 503);
  });
  assert.deepEqual(await read(owner.cookie), [
    {
      kind: "site_job_failing",
      id: `drawing:${feeStart}:drawing_fee_ceiling`,
      at: feeStart,
      job: "drawing",
      reason: "drawing_fee_ceiling",
    },
  ]);
  assert.deepEqual(await read(member.cookie), []);
  clock += MINUTE;
  await jobs.run("drawing", async () => {});
  assert.deepEqual(await read(owner.cookie), []);

  // 4. Full storage plan (HTTP 402) reaches the owner's bell via storagePlanFull and mounted /api/notifications.
  storageFullAt = clock - 2 * MINUTE;
  assert.deepEqual(await read(owner.cookie), [
    { kind: "storage_plan_full", id: String(storageFullAt), at: storageFullAt },
  ]);
  assert.deepEqual(await read(member.cookie), []);
  // Also verify mounted communityFetch wires GET /api/notifications to COMMUNITY_PIN_SERVICE /v1/media-room.
  const deployment = validateCommunityDeploymentProfile({
    schema: "pirate.community-deployment/2",
    name: "Mounted storage notice test",
    planId: "d".repeat(64),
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
      installationId: h("install-402"),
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
  const mountedConfig = parseWeb2Configuration({
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: deployment.directoryProfile.directory,
    communityKey: deployment.directoryProfile.communityKey,
    communityId: COMMUNITY_ID,
    installationId: deployment.directoryProfile.installationId,
    configurationRevision: 1,
    postsContract: deployment.posts.address,
    controller: owner.wallet,
    publisher: publisherAccount.address.toLowerCase() as Address,
    operatorPayments: "0x0000000000000000000000000000000000000000" as Address,
    learningRecords: "0x0000000000000000000000000000000000000013" as Address,
    app: { origin: ORIGIN, label: "Mounted storage notice test" },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
      moderationSigner: "0x0000000000000000000000000000000000000014" as Address,
      recognition: { ...recognition, sha256: hashJson(recognition) },
    },
    publisherRevocations: [],
  });
  let pinServiceCalls = 0;
  const waitingStartedAt = clock - STORAGE_WAIT_LATE_MS - 1;
  let phoneLateAt: number | undefined = clock - 60 * MINUTE;
  const mounted = (cookie: string) => communityFetch(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie } }),
    {
      DB: db,
      MEDIA: media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("fixture") },
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      COMMUNITY_PIN_SERVICE: {
        fetch: async () => {
          pinServiceCalls++;
          return Response.json({
            bytes: 100 * 1024 ** 3,
            uploads: 50 * 1024 ** 3,
            below: 0,
            storagePlanFullAt: storageFullAt,
            storageWaitingAt: waitingStartedAt,
            phoneCertificateLateAt: phoneLateAt,
          });
        },
      },
    } as unknown as CommunityEnv,
    {
      deployment,
      configuration: async () => mountedConfig,
      freshConfiguration: async () => mountedConfig,
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
      now: () => clock,
    },
  );
  const mountedReply = await mounted(owner.cookie);
  assert.equal(mountedReply.status, 200);
  assert.equal(pinServiceCalls, 1, "all notices of the host must share one /v1/media-room call");
  assert.deepEqual(((await mountedReply.json()) as CommunityNotifications).items, [
    { kind: "storage_plan_full", id: String(storageFullAt), at: storageFullAt },
    { kind: "storage_waiting", id: String(waitingStartedAt), at: waitingStartedAt },
    { kind: "phone_certificate_late", id: String(phoneLateAt), at: phoneLateAt },
  ]);
  const kinds = async (cookie: string) =>
    ((await (await mounted(cookie)).json()) as CommunityNotifications).items.map((item) => item.kind);
  assert.deepEqual(await kinds(member.cookie), []);
  phoneLateAt = undefined;
  assert.deepEqual(await kinds(owner.cookie), ["storage_plan_full", "storage_waiting"]);
  storageFullAt = null;
  assert.deepEqual(await read(owner.cookie), []);

  // 4b. Storage waiting notice fires strictly after 30 minutes for the owner only and clears once posts go on.
  storageWaitAt = clock;
  assert.deepEqual(
    await read(owner.cookie, storageWaitAt + STORAGE_WAIT_LATE_MS),
    [],
    "exactly 30 minutes is not longer than 30 minutes",
  );
  assert.deepEqual(
    await read(owner.cookie, storageWaitAt + STORAGE_WAIT_LATE_MS + 1),
    [{ kind: "storage_waiting", id: String(storageWaitAt), at: storageWaitAt }],
  );
  assert.deepEqual(
    await read(member.cookie, storageWaitAt + STORAGE_WAIT_LATE_MS + 1),
    [],
  );
  storageWaitAt = null;
  assert.deepEqual(await read(owner.cookie), []);

  // 5. A song waiting longer than an hour for its recognition check notifies the owner only and clears when it advances.
  const insertJob = async (input: {
    id: string;
    communityId?: string;
    phase: string;
    progressJson?: string;
    errorCode?: string | null;
    createdAt: number;
  }) => {
    const subId = `sub-check-${input.id}`;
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
        h(`post-check-${input.id}`),
        `idem-check-${input.id}`,
        h(`req-check-${input.id}`),
        "{}",
        member.wallet,
        "{}",
        h(`audio-check-${input.id}`),
        1024,
        `uploads/check-${input.id}.mp3`,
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
        h(`in-check-${input.id}`),
        JSON.stringify({ communityId: input.communityId ?? COMMUNITY_ID }),
        input.phase,
        input.progressJson ?? "{}",
        input.createdAt,
        input.errorCode ?? null,
        input.createdAt,
        input.createdAt,
      )
      .run();
  };

  // Non-matching rows older than an hour must NOT trigger the notice.
  const old = clock - 2 * SONG_CHECK_LATE_MS;
  await insertJob({
    id: "other-community-check",
    communityId: OTHER_COMMUNITY,
    phase: "uncertain",
    progressJson: JSON.stringify({ resumePhase: "catalog_reserve" }),
    errorCode: "catalog_pending",
    createdAt: old,
  });
  await insertJob({
    id: "confirm-phase",
    phase: "uncertain",
    progressJson: JSON.stringify({ resumePhase: "catalog_confirm" }),
    errorCode: "catalog_pending",
    createdAt: old,
  });
  await insertJob({
    id: "permission-ended",
    phase: "catalog_reserve",
    errorCode: "publication_permission_ended",
    createdAt: old,
  });
  assert.deepEqual(await read(owner.cookie), []);

  // A song in catalog_reserve (parked as uncertain/catalog_pending) fires strictly after 1 hour.
  const checkStartedAt = clock;
  await insertJob({
    id: "hung-song",
    phase: "uncertain",
    progressJson: JSON.stringify({ resumePhase: "catalog_reserve" }),
    errorCode: "catalog_pending",
    createdAt: checkStartedAt,
  });
  assert.deepEqual(await read(owner.cookie, checkStartedAt + SONG_CHECK_LATE_MS), [], "exactly 1h is not longer than an hour");
  assert.deepEqual(await read(owner.cookie, checkStartedAt + SONG_CHECK_LATE_MS + 1), [
    { kind: "song_check_waiting", id: String(checkStartedAt), at: checkStartedAt },
  ]);
  assert.deepEqual(await read(member.cookie, checkStartedAt + SONG_CHECK_LATE_MS + 1), []);

  // Once the song moves past catalog_reserve (e.g. to pin_audio), the notice clears.
  await db
    .prepare("UPDATE publication_jobs SET phase='pin_audio', progress_json='{}', error_code=NULL WHERE job_id='hung-song'")
    .run();
  assert.deepEqual(await read(owner.cookie, checkStartedAt + SONG_CHECK_LATE_MS + 1), []);

  // Late acceptance can leave all 50 marks unchanged. Tied draws must keep distinct
  // marks, and a larger operator list must not leak claims or widen the winner's list.
  await t.test("an older claim adds one operator mark after 50 newer draws, up to 500", async () => {
    const seq = "WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<500)";
    await db.prepare(`${seq} INSERT INTO reward_offers(
      program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,
      ticket_ids_json,input_hash,purchase_evidence,state,settled_at)
      SELECT ?1,'late-'||n,'draw-late-'||n,'song',?2-(n=0),?2-60000,'purchase-'||n,
        '[]','input-'||n,'{}','settled',?2-(n=0) FROM seq`)
      .bind(rewardsProfile.programId, settledAt).run();
    await db.prepare(`${seq} INSERT INTO reward_credits(
      credit_id,program_id,offer_id,account_id,wallet,amount_atomic,claim_state)
      SELECT printf('late-%03d',n),?,'late-'||n,?,?,'1',
        CASE WHEN n BETWEEN 1 AND 50 THEN 'accepted' ELSE 'unclaimed' END FROM seq`)
      .bind(rewardsProfile.programId, member.accountId, member.wallet).run();

    const marks = async () => (await read(owner.cookie)).map(({ kind, id }) => `${kind}:${id}`);
    const newer = Array.from({ length: 500 }, (_, i) => `prize_claimed:late-${String(i + 1).padStart(3, "0")}`);
    assert.deepEqual(await marks(), newer.slice(0, 50));
    await db.prepare("UPDATE reward_credits SET claim_state='accepted' WHERE credit_id='late-000'").run();
    const current = [...newer.slice(0, 50), "prize_claimed:late-000"];
    assert.deepEqual(await marks(), current);
    assert.deepEqual(await marks(), current, "a repeat read at the same clock keeps every mark");
    assert.deepEqual((await read(member.cookie)).map((item) => item.kind), Array(50).fill("claim_ready"));

    await db.prepare("UPDATE reward_credits SET claim_state='accepted' WHERE credit_id BETWEEN 'late-051' AND 'late-499'").run();
    assert.deepEqual(await marks(), [...newer.slice(0, 499), "prize_claimed:late-000"]);
    await db.prepare("UPDATE reward_credits SET claim_state='accepted' WHERE credit_id='late-500'").run();
    assert.deepEqual(await marks(), newer);
    assert.deepEqual(await read(member.cookie), []);
  });
});

test("owner and prize notices reach the owner at the .eth page by the owner-moderation check, carry live fee addresses, keep members side-channel-free, and leak nothing", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db } = runtime;
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  const baseNow = Date.now();
  const owner = await signIn(db, context, controllerAccount, baseNow);
  const member = await signIn(db, context, memberAccount, baseNow);
  const oldPublisher = privateKeyToAccount(h("owner-notices-old-publisher"));
  const drawingAccount = privateKeyToAccount(h("owner-notices-drawing"));
  const otherRewardsOp = privateKeyToAccount(h("owner-notices-other-rewards"));
  const otherOp = await signIn(db, context, otherRewardsOp, baseNow);

  const rewardsProfile: RewardsProfile = {
    schema: "pirate.manual-rewards/1",
    programId: "prog-eth",
    mode: "quicknet-6343",
    chainId: 6343,
    token: "0x0000000000000000000000000000000000000020",
    decimals: 6,
    operatorWallet: owner.wallet,
    payoutWallet: owner.wallet,
    ticketWallet: owner.wallet,
    drawingWallet: drawingAccount.address.toLowerCase(),
    veryAppId: "fixture-very",
    rpcUrl: "http://127.0.0.1:8545",
    resultSourceHash: h("result-source-eth"),
  };
  await db
    .prepare("INSERT INTO reward_programs(program_id,profile_hash,revision) VALUES(?,?,0)")
    .bind(rewardsProfile.programId, h("profile-eth"))
    .run();
  const settledAt = baseNow - 5 * MINUTE;
  await db
    .prepare(
      `INSERT INTO reward_offers(
        program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,
        ticket_ids_json,input_hash,purchase_evidence,state,settled_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,'settled',?)`,
    )
    .bind(
      rewardsProfile.programId,
      "offer-eth",
      "draw-eth",
      h("song-eth"),
      settledAt,
      settledAt - 3_600_000,
      h("purchase-eth"),
      "[]",
      h("input-eth"),
      "{}",
      settledAt,
    )
    .run();
  await db
    .prepare(
      `INSERT INTO reward_credits(
        credit_id,program_id,offer_id,account_id,wallet,amount_atomic,paid_atomic,claim_state,payment_id
      ) VALUES(?,?,?,?,?,?,'0','accepted',NULL)`,
    )
    .bind("credit-eth", rewardsProfile.programId, "offer-eth", member.accountId, member.wallet, "7000000")
    .run();

  // An old waiting song row carries the OLD publisher in authority_json.
  // The notice must only ever show the live publisher from ports.publisher (or none), never the old row's address.
  const songFundsAt = baseNow - 15 * MINUTE;
  await db
    .prepare(
      `INSERT INTO media_submissions(
        submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
        metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
        object_key,upload_state,created_at,sealed_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      "sub-eth-funds",
      member.accountId,
      publicId(),
      h("post-eth-funds"),
      "idem-eth-funds",
      h("req-eth-funds"),
      "{}",
      member.wallet,
      "{}",
      h("audio-eth-funds"),
      1024,
      "uploads/eth-funds.mp3",
      "sealed",
      songFundsAt,
      songFundsAt,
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
      "job-eth-funds",
      "sub-eth-funds",
      h("in-eth-funds"),
      JSON.stringify({
        communityId: COMMUNITY_ID,
        publisher: oldPublisher.address.toLowerCase(),
      }),
      "publication",
      "{}",
      songFundsAt,
      "publication_publisher_balance_low",
      songFundsAt,
      songFundsAt,
    )
    .run();

  const namedRequest = (
    who: { accountId: string; wallet: Address },
    blocked = false,
  ) => {
    const req = new Request(`${ORIGIN}/api/notifications`);
    const session: AccountSession = {
      session_hash: h(`sess-${who.accountId}-${blocked}`),
      account_id: who.accountId,
      author_id: publicId(),
      binding_id: h(`bind-${who.accountId}`),
      wallet: who.wallet,
      csrf_token: "",
      expires_at: baseNow + 3_600_000,
      ...(blocked ? { blocked: true as const } : {}),
    };
    bindMemberAction(req, context, session);
    return req;
  };

  const drawingSince = baseNow - 20 * MINUTE;
  const storageFullAt = baseNow - 8 * MINUTE;
  const readNamed = async (
    who: { accountId: string; wallet: Address },
    options: {
      blocked?: boolean;
      rewards?: RewardsProfile;
      withPublisher?: boolean;
      withKnownController?: boolean;
      withWarnings?: boolean;
      extraFailing?: { job: "drawing" | "posts"; since: number; code?: string }[];
    } = {},
  ) => {
    let controllerCalls = 0;
    let ownerPortCalls = 0;
    const withWarnings = options.withWarnings ?? true;
    const response = await communityNotificationsApi(namedRequest(who, options.blocked), {
      db,
      context,
      rewards: options.rewards ?? rewardsProfile,
      dance: true,
      failing: () => {
        ownerPortCalls++;
        return withWarnings
          ? [
              { job: "drawing", since: drawingSince, code: "drawing_balance_low" },
              ...(options.extraFailing ?? []),
            ]
          : [];
      },
      storagePlanFull: async () => {
        ownerPortCalls++;
        return withWarnings ? storageFullAt : null;
      },
      speechRefused: async () => {
        ownerPortCalls++;
        return withWarnings ? baseNow - 10 * MINUTE : null;
      },
      knownController: options.withKnownController === false ? undefined : () => owner.wallet,
      controller: async () => {
        controllerCalls++;
        return owner.wallet;
      },
      publisher: options.withPublisher === false
        ? undefined
        : async () => {
            ownerPortCalls++;
            return publisherAccount.address.toLowerCase();
          },
      now: () => baseNow,
    });
    assert.equal(response.status, 200);
    const raw = await response.text();
    return {
      raw,
      items: (JSON.parse(raw) as CommunityNotifications).items,
      controllerCalls,
      ownerPortCalls,
    };
  };

  // Owner at .eth page receives owner notices + prize_claimed_at_site (never prize_claimed,
  // so old .eth pages 202dbf89c / 6f88ae7ac never render a dead /operator/rewards link),
  // carries the live publisher (never the old row's publisher), and strips unsafe failure codes.
  const ownerNamed = await readNamed(owner, {
    extraFailing: [{ job: "posts", since: baseNow - 25 * MINUTE, code: "/etc/secrets/key.pem sk-secret" }],
  });
  assert.equal(ownerNamed.controllerCalls, 1, "known owner is checked freshly");
  assert.equal(ownerNamed.raw.includes("/etc/secrets"), false);
  assert.equal(ownerNamed.raw.includes("sk-secret"), false);
  assert.equal(ownerNamed.raw.toLowerCase().includes(oldPublisher.address.toLowerCase()), false);
  assert.equal(ownerNamed.raw.toLowerCase().includes(member.wallet), false);
  assert.equal(ownerNamed.raw.includes(member.accountId), false);
  assert.deepEqual(ownerNamed.items, [
    { kind: "prize_claimed_at_site", id: "credit-eth", at: settledAt, amountAtomic: "7000000", tokenDecimals: 6 },
    { kind: "storage_plan_full", id: String(storageFullAt), at: storageFullAt },
    { kind: "speech_refused", id: String(baseNow - 10 * MINUTE), at: baseNow - 10 * MINUTE },
    {
      kind: "posting_funds_low",
      id: String(songFundsAt),
      at: songFundsAt,
      account: getAddress(publisherAccount.address),
    },
    {
      kind: "site_job_failing",
      id: `drawing:${drawingSince}:drawing_balance_low`,
      at: drawingSince,
      job: "drawing",
      reason: "drawing_balance_low",
      account: getAddress(drawingAccount.address),
    },
    {
      kind: "site_job_failing",
      id: `posts:${baseNow - 25 * MINUTE}`,
      at: baseNow - 25 * MINUTE,
      job: "posts",
    },
  ]);

  // Without ports.publisher, posting_funds_low omits account completely (never falls back to oldPublisher).
  const ownerNoPublisher = await readNamed(owner, { withPublisher: false });
  assert.equal(ownerNoPublisher.raw.toLowerCase().includes(oldPublisher.address.toLowerCase()), false);
  assert.deepEqual(
    ownerNoPublisher.items.find((item) => item.kind === "posting_funds_low"),
    { kind: "posting_funds_low", id: String(songFundsAt), at: songFundsAt },
  );

  // Ordinary member at .eth page with knownController makes ZERO controller calls and ZERO owner-port
  // calls, with identical calls and answers whether warnings exist or not.
  const memberWithWarnings = await readNamed(member, { withWarnings: true });
  const memberWithoutWarnings = await readNamed(member, { withWarnings: false });
  assert.deepEqual(memberWithWarnings.items, []);
  assert.deepEqual(memberWithoutWarnings.items, []);
  assert.equal(memberWithWarnings.controllerCalls, 0);
  assert.equal(memberWithoutWarnings.controllerCalls, 0);
  assert.equal(memberWithWarnings.ownerPortCalls, 0);
  assert.equal(memberWithoutWarnings.ownerPortCalls, 0);

  // Even without knownController, an ordinary member makes the exact same calls with or without warnings.
  const memberUnknownWith = await readNamed(member, { withKnownController: false, withWarnings: true });
  const memberUnknownWithout = await readNamed(member, { withKnownController: false, withWarnings: false });
  assert.equal(memberUnknownWith.controllerCalls, memberUnknownWithout.controllerCalls);
  assert.equal(memberUnknownWith.ownerPortCalls, 0);
  assert.equal(memberUnknownWithout.ownerPortCalls, 0);

  // Blocked owner fails the owner-moderation check: zero controller calls, zero owner notices.
  const blockedOwner = await readNamed(owner, { blocked: true });
  assert.deepEqual(blockedOwner.items, []);
  assert.equal(blockedOwner.controllerCalls, 0);
  assert.equal(blockedOwner.ownerPortCalls, 0);

  // A separate rewards operator who is NOT the controller does not receive prize_claimed_at_site at .eth,
  // while still receiving prize_claimed on the canonical site.
  const separateRewards: RewardsProfile = { ...rewardsProfile, operatorWallet: otherOp.wallet };
  assert.deepEqual((await readNamed(otherOp, { rewards: separateRewards })).items, []);
  const canonicalOther = await communityNotificationsApi(
    new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: otherOp.cookie } }),
    {
      db,
      context,
      rewards: separateRewards,
      dance: true,
      knownController: () => owner.wallet,
      controller: async () => owner.wallet,
      now: () => baseNow,
    },
  );
  assert.deepEqual(((await canonicalOther.json()) as CommunityNotifications).items, [
    { kind: "prize_claimed", id: "credit-eth", at: settledAt, amountAtomic: "7000000", tokenDecimals: 6 },
  ]);

  // Withdrawn song file removals surface to the owner at .eth as retrying or impossible,
  // never to members or blocked owners, and clear as soon as the files are gone.
  const withdrawnPostId = h("post-eth-funds");
  const songStateKey = `publicSong:${COMMUNITY_ID}:${withdrawnPostId}`;
  await db
    .prepare(
      `INSERT INTO external_operations(
        operation_id,job_id,step,request_hash,request_json,status,started_at,completed_at
      ) VALUES(?,?,?,?,?,?,?,?)`,
    )
    .bind("op-eth-pin-audio", "job-eth-funds", "pin_audio", h("op-req"), "{}", "confirmed", songFundsAt, songFundsAt)
    .run();
  const unpinFailedAt = baseNow - 6 * MINUTE;
  await db
    .prepare("INSERT INTO karaoke_state(key,value,updated_at) VALUES(?,?,?)")
    .bind(songStateKey, JSON.stringify({ withdrawnAt: baseNow - 20 * MINUTE, unpinFailedAt }), baseNow)
    .run();
  const retryingOwner = await readNamed(owner, { withWarnings: false });
  assert.deepEqual(retryingOwner.items, [
    { kind: "prize_claimed_at_site", id: "credit-eth", at: settledAt, amountAtomic: "7000000", tokenDecimals: 6 },
    { kind: "posting_funds_low", id: String(songFundsAt), at: songFundsAt, account: getAddress(publisherAccount.address) },
    { kind: "song_removal_unfinished", id: `song-unpin:${withdrawnPostId}`, at: unpinFailedAt },
  ]);
  assert.deepEqual((await readNamed(member, { withWarnings: false })).items, []);
  assert.deepEqual((await readNamed(owner, { blocked: true, withWarnings: false })).items, []);

  // Once the files are marked unpinned, the retrying notice disappears at once.
  await db
    .prepare("UPDATE karaoke_state SET value=json_set(value,'$.unpinned_pin_audio',?) WHERE key=?")
    .bind(baseNow, songStateKey)
    .run();
  assert.equal(
    (await readNamed(owner, { withWarnings: false })).items.some((item) => item.kind === "song_removal_unfinished"),
    false,
  );

  // An impossible removal emits song_removal_impossible to the owner at .eth only.
  const unpinImpossibleAt = baseNow - 4 * MINUTE;
  await db
    .prepare("UPDATE karaoke_state SET value=? WHERE key=?")
    .bind(JSON.stringify({ withdrawnAt: baseNow - 20 * MINUTE, unpinImpossibleAt }), songStateKey)
    .run();
  const impossibleOwner = await readNamed(owner, { withWarnings: false });
  assert.deepEqual(
    impossibleOwner.items.find((item) => item.kind === "song_removal_impossible"),
    { kind: "song_removal_impossible", id: `song-unpin:${withdrawnPostId}`, at: unpinImpossibleAt },
  );
  assert.deepEqual((await readNamed(member, { withWarnings: false })).items, []);
});

test("mounted /api/notifications wires live publisher without cached fallback and skips configuration() for ordinary members via knownController", async (t) => {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db, media } = runtime;
  const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };
  const clock = Date.now();
  const owner = await signIn(db, context, controllerAccount, clock);
  const member = await signIn(db, context, memberAccount, clock);
  const oldPublisher = privateKeyToAccount(h("mounted-old-publisher"));

  const songFundsAt = clock - 15 * MINUTE;
  await db
    .prepare(
      `INSERT INTO media_submissions(
        submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
        metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
        object_key,upload_state,created_at,sealed_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      "sub-mounted-funds",
      member.accountId,
      publicId(),
      h("post-mounted-funds"),
      "idem-mounted-funds",
      h("req-mounted-funds"),
      "{}",
      member.wallet,
      "{}",
      h("audio-mounted-funds"),
      1024,
      "uploads/mounted-funds.mp3",
      "sealed",
      songFundsAt,
      songFundsAt,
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
      "job-mounted-funds",
      "sub-mounted-funds",
      h("in-mounted-funds"),
      JSON.stringify({ communityId: COMMUNITY_ID, publisher: oldPublisher.address.toLowerCase() }),
      "publication",
      "{}",
      songFundsAt,
      "publication_publisher_balance_low",
      songFundsAt,
      songFundsAt,
    )
    .run();

  const deployment = validateCommunityDeploymentProfile({
    schema: "pirate.community-deployment/2",
    name: "Mounted wiring test",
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
      installationId: h("install-mounted-wiring"),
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
  const mountedConfig = parseWeb2Configuration({
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: deployment.directoryProfile.directory,
    communityKey: deployment.directoryProfile.communityKey,
    communityId: COMMUNITY_ID,
    installationId: deployment.directoryProfile.installationId,
    configurationRevision: 1,
    postsContract: deployment.posts.address,
    controller: owner.wallet,
    publisher: publisherAccount.address.toLowerCase() as Address,
    operatorPayments: "0x0000000000000000000000000000000000000000" as Address,
    learningRecords: "0x0000000000000000000000000000000000000013" as Address,
    app: { origin: ORIGIN, label: "Mounted wiring test" },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
      moderationSigner: "0x0000000000000000000000000000000000000014" as Address,
      recognition: { ...recognition, sha256: hashJson(recognition) },
    },
    publisherRevocations: [],
  });

  let configCalls = 0;
  let configDown = false;
  const ask = (cookie: string) =>
    communityFetch(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie } }),
      {
        DB: db,
        MEDIA: media,
        JOBS: { send: async () => {} },
        ASSETS: { fetch: async () => new Response("fixture") },
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      } as unknown as CommunityEnv,
      {
        deployment,
        configuration: async () => {
          configCalls++;
          if (configDown) throw new Error("rpc_down");
          return mountedConfig;
        },
        freshConfiguration: async () => mountedConfig,
        verifyLogin: verifyLoginOffline,
        creatorHealth: async () => false,
        now: () => clock,
      },
    );

  // Owner gets the live publisher from configuration() (never oldPublisher), and populates lastController.
  const ownerOk = await ask(owner.cookie);
  assert.equal(ownerOk.status, 200);
  assert.deepEqual(((await ownerOk.json()) as CommunityNotifications).items, [
    {
      kind: "posting_funds_low",
      id: String(songFundsAt),
      at: songFundsAt,
      account: getAddress(publisherAccount.address),
    },
  ]);

  // Ordinary member makes zero configuration() calls once lastController is known, even while a warning is active.
  const callsBeforeMember = configCalls;
  const memberRes = await ask(member.cookie);
  assert.equal(memberRes.status, 200);
  assert.deepEqual(((await memberRes.json()) as CommunityNotifications).items, []);
  assert.equal(configCalls, callsBeforeMember, "ordinary member must not call configuration()");

  // When configuration() fails, controller falls back to lastController, but publisher has no cached fallback so account is omitted.
  configDown = true;
  const ownerDown = await ask(owner.cookie);
  assert.equal(ownerDown.status, 200);
  assert.deepEqual(((await ownerDown.json()) as CommunityNotifications).items, [
    { kind: "posting_funds_low", id: String(songFundsAt), at: songFundsAt },
  ]);
});
