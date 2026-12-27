import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { hashPrivateDanceCaptureV2 } from "../packages/dance/capture-v2.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { recordLaunchDays, type LaunchAuthority, type LaunchReplay } from "../services/launch-leaderboard-host.ts";
import { danceCaptureV2Fixture, word } from "./fixtures/dance-capture-v2.ts";

const origin = "https://community.example";
const friday = Date.parse("2027-01-15T17:00:00Z");
const launchAt = friday / 1000 - 86400;
const unavailable = { kind: "unavailable" };

// Synthetic private verifier output only. No chain, operator or production authority.
async function fixture(t: TestContext) {
  const sqlite = openSqliteD1(":memory:");
  t.after(() => sqlite.close());
  for (const migration of ["0001_setup", "0002_first_song", "0008_karaoke", "0009_study", "0010_study_retention", "0016_dance"]) {
    await sqlite.exec(await readFile(new URL(
      "../apps/community-wizard/infra/migrations/" + migration + ".sql", import.meta.url), "utf8"));
  }
  const db = sqlite as unknown as D1Database;
  const f = danceCaptureV2Fixture();
  const snapshot = { ...f.privateSnapshot, reservedAtMs: friday - 40000, expiresAtMs: friday + 20000, offer: null };
  const capture = { ...snapshot, captureHash: hashPrivateDanceCaptureV2(snapshot), consent: null };
  const consent = f.receipt(capture);
  const { communityId, learner, captureId } = capture;
  const { accountId, wallet } = learner;
  const installationId = word(81), postId = f.wire.song.postId;
  const song = { chainId: 6343, posts: f.pin.posts, communityId, postId };
  const deployment = {
    schema: "pirate.community-deployment/2", origin, posts: { address: song.posts, deploymentBlock: "1" },
    directoryProfile: { chainId: song.chainId, communityId, installationId },
  } as Web2CommunityDeploymentProfile;
  const token = "a".repeat(64);
  await db.prepare("INSERT INTO application_identity VALUES(1,?,?)").bind(communityId, origin).run();
  await db.prepare("INSERT INTO community_accounts VALUES(?,?,0)").bind(accountId, word(83)).run();
  await db.prepare("INSERT INTO credential_bindings VALUES('binding',?,'moss',6343,?,0)").bind(accountId, wallet).run();
  await db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,'binding','csrf',?)")
    .bind(hashText(token), communityId, origin, accountId, friday + 172800000).run();

  const receipt = { communityId, accountId, submissionId: captureId, trustedSubmittedAtMs: friday - 1,
    sealedAtMs: friday - 2000, reviewDeadlineMs: friday - 2000 + 604800000 };
  const preimage = { submissionId: captureId, commandId: "decision", capture: { ...capture, consent },
    trustedSubmittedAtMs: friday - 1, reviewDeadlineMs: receipt.reviewDeadlineMs, verdict: "pass", publicationMode: "canonical-chain/1" };
  const observation = { submissionId: captureId, commandId: "decision", intentIntegrityHash: hashJson(preimage),
    verdict: "pass", canonical: true, removed: false, finality: "safe", verification: "coordinator-validated/1",
    source: f.legacy.source, evidenceHash: word(84) };
  await db.prepare("INSERT INTO dance_captures VALUES(?,?,?,'capture','request',?)")
    .bind(captureId, communityId, accountId, JSON.stringify(capture)).run();
  await db.prepare("INSERT INTO dance_consents VALUES(?,?)").bind(captureId, JSON.stringify(consent)).run();
  await db.prepare("INSERT INTO dance_reviews VALUES(?,?,?,'media','recording','{}',?,1,'decision_pending',0)")
    .bind(captureId, communityId, accountId, JSON.stringify(receipt)).run();
  await db.prepare("INSERT INTO dance_decision_intents VALUES(?,'decision',?,?)")
    .bind(captureId, JSON.stringify(preimage), hashJson(preimage)).run();
  async function observe(id: string, canonical: boolean) {
    await db.prepare("INSERT INTO dance_chain_observations VALUES(?,?,'decision',?,?)")
      .bind(id, captureId, JSON.stringify({ ...observation, canonical }), friday + 5000).run();
  }
  await observe("first", true);
  const entry = {
    activity: "dance", sourceId: captureId, accountId, bindingId: "binding", learner: wallet,
    version: 1, verified: true, outcome: "qualified", handle: "member-1", policy: word(85),
    sourceHash: f.legacy.source.sourceHash, evidence: hashJson({ receipt, preimage, observation }),
  } as const;
  const replay: LaunchReplay = {
    installationId, song, readable: true, complete: true, from: launchAt, through: friday / 1000 + 10,
    attributionVerified: true, entries: [entry], stillCurrent: async () => true,
  };
  const authority: LaunchAuthority = {
    verified: true, installationId, config: { ...song, launchAt, policies: new Map([[word(85), "dance" as const]]) },
    replay: async () => replay,
  };
  const now = () => friday + 10000;
  const unexpected = async (): Promise<never> => { throw new Error("unexpected external read"); };
  const ports: CommunityDependencies = {
    deployment, now, launchLeaderboard: authority, freshConfiguration: unexpected,
    configuration: unexpected, verifyLogin: unexpected, creatorHealth: unexpected,
  };
  const path = "/api/posts/" + postId + "/leaderboard";
  const cookie = "__Host-community_session=" + token;
  const get = (init: RequestInit = { headers: { cookie } }, url = path) =>
    communityFetch(new Request(origin + url, init), { DB: db } as CommunityEnv, ports);
  const record = () => recordLaunchDays(db, deployment, postId, authority, now);
  const board = async () => (await get()).json();
  return { sqlite, db, get, board, record, observe, replay, authority, ports, path, cookie, entry, song };
}

test("only same-origin session GET can read a configured song, with no identity parameters", async t => {
  const { get, ports, path, cookie, authority } = await fixture(t);
  delete ports.launchLeaderboard;
  assert.equal((await get()).status, 404);
  ports.launchLeaderboard = authority;
  assert.equal((await get({ method: "POST" })).status, 405);
  assert.equal((await get({ headers: { cookie } }, path + "?viewer=other")).status, 400);
  assert.equal((await get({ headers: { cookie, origin: "https://other.example" } })).status, 403);
  const response = await get({});
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(await response.json(), { kind: "signed-out" });
});

test("a late pass uses submission time, requires durable replay and never exposes private fields", async t => {
  const { board, record, replay, entry, observe, db } = await fixture(t);
  assert.deepEqual(await board(), unavailable);
  await record();
  await record();
  const standing = { rank: 1, handle: "member-1", current: 1 };
  assert.deepEqual(await board(), { kind: "ready", rows: [standing],
    viewer: { ...standing, best: 1, days: 1, week: [false, false, false, true, false, false, false] } });
  replay.entries = [{ ...entry, handle: null }];
  assert.deepEqual(await board(), { kind: "ready", rows: [] });
  replay.entries = [{ ...entry, version: 2 }];
  assert.deepEqual(await board(), unavailable);
  replay.entries = [];
  assert.deepEqual(await board(), unavailable);
  replay.entries = [entry];
  await db.prepare("UPDATE dance_reviews SET local_denied=1").run();
  assert.deepEqual(await board(), unavailable);
  await db.prepare("UPDATE dance_reviews SET local_denied=0").run();
  await observe("orphan", false);
  assert.deepEqual(await board(), unavailable);
  await assert.rejects(record);
  assert.equal(await db.prepare("SELECT count(*) FROM karaoke_state WHERE key LIKE 'launchDay:%'").first("count(*)"), 1);
});

test("missing authority, changed scope, stale attribution or a lost session withhold the answer", async t => {
  const { record, board, authority, replay, entry, db, song, ports } = await fixture(t);
  await record();
  const initial = { ...replay };
  authority.replay = async () => null;
  assert.deepEqual(await board(), unavailable);
  authority.replay = async () => replay;
  for (const change of [
    { complete: false }, { attributionVerified: false }, { readable: false }, { from: launchAt + 1 },
    { through: replay.through - 1 }, { song: { ...song, postId: word(97) } }, { installationId: word(98) },
    { entries: [{ ...entry, evidence: word(100) }] }, { entries: [entry, entry] },
    { entries: [{ ...entry, verified: false }] }, { entries: [{ ...entry, handle: undefined }] },
    { entries: [{ ...entry, bindingId: "replacement" }] }, { entries: [{ ...entry, policy: word(90) }] },
    { stillCurrent: async () => false },
  ]) {
    Object.assign(replay, initial, change);
    assert.deepEqual(await board(), unavailable);
  }
  Object.assign(replay, initial);
  Object.assign(authority, { verified: false });
  assert.deepEqual(await board(), unavailable);
  Object.assign(authority, { verified: true });
  let time = friday + 10000;
  ports.now = () => time;
  replay.stillCurrent = async () => { time = friday + 86400000; return true; };
  assert.deepEqual(await board(), unavailable);
  time = friday + 10000;
  replay.stillCurrent = async () => {
    await db.prepare("INSERT INTO karaoke_state VALUES(?,?)")
      .bind("blocked:" + entry.accountId, "{}").run();
    return true;
  };
  assert.deepEqual(await board(), unavailable);
  await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind("blocked:" + entry.accountId).run();
  replay.stillCurrent = async () => {
    await db.prepare("DELETE FROM community_sessions").run();
    return true;
  };
  assert.deepEqual(await board(), unavailable);
});

for (const change of ["withdrawal", "block", "generation"] as const) {
  test(`a ${change} during the second attribution scan withholds the board`, async t => {
    const { sqlite, db, record, board, entry, song, replay } = await fixture(t);
    // The viewer stays signed in even if the ranked learner is blocked.
    await db.prepare("INSERT INTO community_accounts VALUES('viewer',?,0)").bind(word(101)).run();
    await db.prepare("INSERT INTO credential_bindings VALUES('view','viewer','moss',6343,?,0)")
      .bind("0x" + "ab".repeat(20)).run();
    await db.prepare("UPDATE community_sessions SET account_id='viewer', binding_id='view'").run();
    await record();
    assert.deepEqual(await board(), { kind: "ready", rows: [{ rank: 1, handle: "member-1", current: 1 }] });

    let scanning = false, changed = false;
    replay.stillCurrent = async () => {
      scanning = true;
      return !changed || change !== "generation";
    };
    // Delay delivery of the first binding result after the initial freshness check.
    const prepare = sqlite.prepare;
    sqlite.prepare = sql => {
      const statement = prepare(sql);
      if (scanning && !changed) {
        const all = statement.all.bind(statement);
        statement.all = async <T>() => {
          const rows = await all<T>();
          if (change === "withdrawal") {
            await db.prepare("INSERT INTO karaoke_state VALUES(?,?)")
              .bind(`publicSong:${song.communityId}:${song.postId}`, JSON.stringify({ withdrawnAt: friday + 10000 })).run();
          } else if (change === "block") {
            await db.prepare("INSERT INTO karaoke_state VALUES(?,?)").bind("blocked:" + entry.accountId, "{}").run();
          }
          changed = true;
          return rows;
        };
      }
      return statement;
    };
    assert.deepEqual(await board(), unavailable);
    assert.equal(changed, true);
  });
}

test("a replay cannot replace a missing signed result with a claimed pass", async t => {
  const { authority, record, replay, board, entry } = await fixture(t);
  for (const activity of ["study", "karaoke"] as const) {
    authority.config.policies = new Map([[entry.policy, activity]]);
    replay.entries = [activity === "study"
      ? { ...entry, activity, operator: entry.learner, profileHash: word(80) }
      : { ...entry, activity, issuer: entry.learner, operator: entry.learner }];
    await assert.rejects(record);
    assert.deepEqual(await board(), unavailable);
  }
});
