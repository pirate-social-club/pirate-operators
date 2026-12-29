// The song leaderboard from a real lesson: signed by the operator, counted by
// the site's own minute job and read back over HTTP.
//
// Ways this can fail:
// - nobody counts, or a lesson counts before the first count began;
// - the streak screen appears for a second lesson of the same day, for another
//   member's lesson, or not at all;
// - after thirty days the emptied lesson takes the day, or the whole board, away;
// - a late count of an already emptied lesson finds nothing;
// - a member without a result, a visitor or a withdrawn song gets a wrong board.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import test from "node:test";
import type { Address, Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { hashJson } from "../packages/community/common.ts";
import { fallbackUserName } from "../packages/community/fallback-name.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { digest } from "../packages/protocol/index.ts";
import { RECORDS_EPOCH_START, RECORDS_PERIOD_SECONDS } from "../packages/protocol/records.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type { StudyLesson, StudyLessonSubmission } from "../packages/study/lesson.ts";
import { communityFetch, communityScheduled, type CommunityEnv } from "../services/community-application.ts";
import { publicSongs } from "../services/community-public.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { json, path, privateStudyV5Fixture, recording } from "./study-private-v5-runtime-fixture.ts";

const DAY = 86_400_000;
const word = (byte: string) => ("0x" + byte.repeat(32)) as Hex;
const wallet = (byte: string) => ("0x" + byte.repeat(20)) as Address;

async function freePort() {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise(done => server.close(done));
  return port;
}

test("a finished lesson earns its day once and keeps it after the thirty-day clean-up", { timeout: 180_000 }, async t => {
  const f = await privateStudyV5Fixture(await freePort(), { dailyUnits: 100, perAccountDailyUnits: 100 });
  t.after(() => f.dispose());
  // An installed site signs for its own chain.
  Object.assign(f.env, { KARAOKE_SIGNATURE_CHAIN_ID: "6343" });
  Object.assign(f.operatorEnv, { SIGNATURE_CHAIN_ID: "6343" });
  const communityId = f.config.communityId as Hex, { origin } = f.config.app;
  const directoryProfile = {
    schema: "pirate.web2-directory/3" as const, chainId: 6343 as const, directory: f.config.directory as Address,
    directoryCodeHash: directoryV3Build.runtimeCodeHash, directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "d".repeat(40), deploymentBlock: "1", communityId, communityKey: word("65"), installationId: word("66"),
  };
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2", origin, name: "Streaks", planId: "launch-days", postingPeriod: "2026-12",
    rpcUrl: "http://127.0.0.1:8545", ipfsGateways: ["https://ipfs.example/ipfs/"], managedOrigin: "https://managed.example",
    directoryProfile, posts: { address: f.config.postsContract as Address, deploymentBlock: "1", runtimeCodeHash: word("31") },
    freshness: { maxSafeBlockAgeSeconds: "3600" },
  };
  const recognition = { schema: "pirate.recognition-profile/1" as const, namespace: word("32"),
    origin: "https://recognition.example", signer: wallet("28"), providerBindingSha256: word("33") };
  const profile = JSON.parse(f.env.STUDY_PRIVATE_V5_PROFILE!);
  const config = {
    schema: "pirate.community-config/4" as const, chainId: 6343 as const, directory: directoryProfile.directory,
    communityKey: directoryProfile.communityKey, communityId, installationId: directoryProfile.installationId,
    configurationRevision: 2, postsContract: f.config.postsContract as Address, controller: f.config.controller as Address,
    publisher: f.config.publisher as Address, operatorPayments: wallet("00"), learningRecords: profile.contract as Address,
    app: { origin, label: "Streaks" }, feed: { endpoint: origin + "/api/feed", signingKeyId: "fixture" },
    policies: {
      admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
      moderationSigner: wallet("25"), recognition: { ...recognition, sha256: hashJson(recognition) },
    },
    publisherRevocations: [],
  };
  const env = {
    ...f.env, DB: f.db, JOBS: { send: async () => {} }, ASSETS: { fetch: async () => new Response("", { status: 404 }) },
    COMMUNITY_NAME: "Streaks", PLAN_ID: deployment.planId, APPLICATION_PROFILE_HASH: word("aa"), MANAGED_PROFILE_HASH: word("bb"),
    COMMUNITY_PUBLISHER_PRIVATE_KEY: generatePrivateKey(), COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-private-practice/1", communityId, installationId: directoryProfile.installationId,
      deploymentDigest: hashJson(deployment),
      activities: { study: { kind: "private-v5", profileHash: digest(profile) }, karaoke: null, dance: null, rewards: null },
    }),
    KARAOKE_OPERATOR: { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return new URL(request.url).pathname === "/practice-cleanup" ? Response.json({}) : f.operatorCall(request);
    } },
  } as unknown as CommunityEnv;
  // The song was published under the fixture's own configuration.
  const publicReads = { ...f.ports.publicReads!, configurationHistory: async () => [f.config, config] };
  const ports = {
    deployment, configuration: async () => config, freshConfiguration: async () => config,
    verifyLogin: async () => true, creatorHealth: async () => false, publicReads, now: f.clock,
  };
  const tick = () => communityScheduled(env, ports);
  type Auth = Record<string, string>;
  const get = async (url: string, headers: Auth = {}) => {
    const response = await communityFetch(new Request(origin + url, { headers }), env, ports);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  async function lesson(auth: Auth) {
    const { lesson: opened, song } = await f.start(auth);
    let now: StudyLesson = opened;
    while (now.current) {
      f.advance(3_000);
      const { attempt } = await json<{ attempt: StudyAttempt }>(await f.post(path(opened.lessonId) + "/attempts", {
        presentationNumber: now.current.presentationNumber, takeNumber: now.current.takeNumber,
      }, auth));
      f.heard(attempt.line.text);
      now = (await json<StudyLessonSubmission>(await f.call(
        path(opened.lessonId) + "/attempts/" + attempt.attemptId + "/audio", recording(auth)))).lesson;
    }
    assert.equal(now.status, "completed");
    return { id: opened.lessonId, board: "/api/posts/" + song.postId + "/leaderboard", postId: song.postId };
  }
  const streak = (id: string, auth: Auth) => get(path(id) + "/streak", auth);

  // What the set-up of every installed site leaves behind.
  const profiles = await readFile(new URL("../apps/community-wizard/infra/migrations/0019_community_profiles.sql", import.meta.url), "utf8");
  for (const statement of profiles.replace(/--[^\n]*/g, "").split(";").map(part => part.trim()).filter(Boolean))
    await f.db.prepare(statement).run();
  await f.db.prepare("INSERT OR IGNORE INTO application_identity VALUES(1,?,?)").bind(communityId, origin).run();

  // The day changes at 17:00 UTC. Never start so late that it changes on the way.
  const left = RECORDS_PERIOD_SECONDS - (Math.floor(f.clock() / 1000) - RECORDS_EPOCH_START) % RECORDS_PERIOD_SECONDS;
  if (left < 1200) f.advance((left + 1) * 1000);

  const auth = await f.login();
  const before = await lesson(auth);
  assert.equal((await publicSongs(f.db, config, publicReads, before.postId)).length, 1, "the song can be read");
  assert.equal((await get(before.board, auth)).status, 404, "nothing has been counted yet");
  assert.deepEqual((await streak(before.id, auth)).body, { kind: "none" });
  f.advance(5_000);
  await tick();
  assert.deepEqual((await get(before.board, auth)).body, { kind: "ready", rows: [] }, "earlier lessons do not count");

  f.advance(60_000);
  const first = await lesson(auth);
  // Before the minute job, as the page asks right after the last answer.
  const earned = (await streak(first.id, auth)).body;
  const today = earned.today as number;
  assert.deepEqual(earned, { kind: "earned", lessonId: first.id, postId: first.postId, current: 1, today,
    week: Array.from({ length: 7 }, (_, i) => i === today) });
  assert.deepEqual((await streak(first.id, auth)).body, earned, "asking again changes nothing");
  await tick();
  const second = await lesson(auth);
  await tick();
  assert.deepEqual((await streak(second.id, auth)).body, { kind: "none" }, "the day was already earned");

  const { author_id: author } = (await f.db.prepare(
    `SELECT a.author_id FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE b.subject=?`,
  ).bind(auth["x-study-account"].toLowerCase()).first<{ author_id: string }>())!;
  const standing = { rank: 1, current: 1, handle: fallbackUserName(author) };
  const board = (await get(first.board, auth)).body;
  assert.deepEqual(board, { kind: "ready", rows: [standing], viewer: { ...standing, best: 1, days: 1, week: earned.week } });
  assert.deepEqual((await get(first.board)).body, { kind: "signed-out" });
  assert.equal((await streak(first.id, {})).status, 401);

  // This lesson is finished and never counted before the site stands still.
  f.advanceDay();
  const third = await lesson(await f.login());
  f.advance(31 * DAY);
  const later = await f.login();
  await tick();
  await tick();
  const emptied = await f.db.prepare("SELECT count(*) AS n FROM study_lessons WHERE state_json='{}' AND lesson_id IN (?,?,?)")
    .bind(first.id, second.id, third.id).first<{ n: number }>();
  assert.equal(emptied?.n, 3, "the clean-up has emptied the lessons");
  const kept = (await get(first.board, later)).body as { rows: unknown[]; viewer: { current: number; best: number; days: number } };
  assert.equal(kept.rows.length, 1);
  assert.deepEqual([kept.viewer.current, kept.viewer.best, kept.viewer.days], [0, 2, 2]);

  await f.db.prepare("INSERT INTO karaoke_state VALUES(?,?)")
    .bind(`publicSong:${communityId}:${first.postId}`, JSON.stringify({ withdrawnAt: f.clock() })).run();
  assert.deepEqual((await get(first.board, later)).body, { kind: "unavailable" });
});
