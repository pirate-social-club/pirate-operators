import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { validateWeb2Configuration, type Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { hashPrivateDanceCaptureV2 } from "../packages/dance/capture-v2.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { recordLaunchDays, type LaunchAuthority, type LaunchReplay } from "../services/launch-leaderboard-host.ts";
import { danceCaptureV2Fixture, word } from "./fixtures/dance-capture-v2.ts";
import { a, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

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
  const { profile, config: initial } = await web2DirectoryFixture(0, "", undefined, {
    chainId: 6343, controller: a("4"), publisher: f.legacy.source.publisher,
  });
  const { chainId, communityId, installationId } = profile;
  const postId = f.wire.song.postId;
  const song = { chainId, posts: f.pin.posts, communityId, postId };
  // Bind both the capture and its verdict source to the directory's community.
  const sourceHash = danceSourceHash({ ...f.domain, communityId }, {
    ...f.pin, directory: profile.directory, directoryRuntimeHash: profile.directoryCodeHash,
  });
  const snapshot = { ...f.privateSnapshot, communityId, songKey: songKeyOf(song),
    reservedAtMs: friday - 40000, expiresAtMs: friday + 20000, offer: null };
  const capture = { ...snapshot, captureHash: hashPrivateDanceCaptureV2(snapshot), consent: null };
  const consent = f.receipt(capture);
  const { learner, captureId } = capture;
  const { accountId, wallet } = learner;
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2", origin, name: "Community", planId: "1".repeat(64),
    postingPeriod: "weekly", rpcUrl: "https://rpc.example", managedOrigin: "https://managed.example",
    ipfsGateways: ["https://gateway.example"], directoryProfile: web2ProfileDocument(profile),
    posts: { address: song.posts, runtimeCodeHash: f.pin.postsRuntimeHash, deploymentBlock: "1" },
    freshness: { maxSafeBlockAgeSeconds: "100" },
  };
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
    source: { ...f.legacy.source, communityId, sourceHash }, evidenceHash: word(84) };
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
    sourceHash, evidence: hashJson({ receipt, preimage, observation }),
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
  return { sqlite, db, get, board, record, observe, replay, authority, ports, path, cookie, entry, song,
    deployment, profile, initial: { ...initial, postsContract: song.posts, learningRecords: f.pin.learningRecords } };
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

async function namedFixture(t: TestContext) {
  const base = await fixture(t);
  const { db, ports, get, song, path, entry, deployment, profile, initial } = base;
  const page = "https://page.example", other = "https://second.example";
  const config = validateWeb2Configuration({
    ...initial, configurationRevision: 2,
    app: { origin, label: deployment.name, memberOrigins: [page, other] },
  } satisfies Web2CommunityConfig, profile);
  ports.settledConfiguration = async () => config;
  const token = "b".repeat(64);
  const scope = "named-member:" + hashJson([deployment.planId, config, page]);
  const until = friday + 30000;
  await db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,'binding',?,?)")
    .bind(hashText(token), song.communityId, scope, entry.accountId, "until:" + until + ":" + entry.learner, until).run();
  const headers = { origin: page, authorization: "Bearer " + token };
  const target = "/api/named/actions/" + path.slice(5);
  const read = (extra = {}, suffix = "") => get({ headers: { ...headers, ...extra } }, target + suffix);
  const preflight = (fields = "authorization") => get({ method: "OPTIONS", headers: {
    origin: page, "access-control-request-method": "GET", "access-control-request-headers": fields,
  } }, target);
  return { ...base, read, preflight, target, headers, other, config, scope, until };
}

test("named standings require the exact private GET and a configured host, even on preflight", async t => {
  const { read, preflight, ports, authority, other, headers, cookie, get, target, path } = await namedFixture(t);
  delete ports.launchLeaderboard;
  delete ports.settledConfiguration;
  assert.equal((await read()).status, 404);
  assert.equal((await preflight()).status, 404);
  ports.launchLeaderboard = authority;
  assert.equal((await read()).status, 503);
  for (const suffix of ["?view=vote", "?cursor=" + "a".repeat(64), "?viewer=other&postId=other", "?"])
    assert.equal((await read({}, suffix)).status, 404);
  assert.equal((await read({ cookie })).status, 404);
  assert.equal((await get({ headers: { origin: other } }, target)).status, 404);
  assert.equal((await get({ method: "POST", headers }, target)).status, 404);
  assert.equal((await get({ headers }, target.replace(/0x[0-9a-f]{64}/, word(0)))).status, 404);
  assert.equal((await preflight("authorization, x-csrf-token")).status, 404);
  assert.equal((await get({ headers }, path)).status, 403);
});

test("a named board reads only recorded days and never renews or repairs on GET", async t => {
  const { read, preflight, headers, other, sqlite, record, board } = await namedFixture(t);
  const options = await preflight();
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-methods"), "GET");
  assert.equal(options.headers.get("access-control-allow-headers"), "authorization");
  assert.equal((await read({ origin: other })).status, 401);
  assert.equal((await read({ origin })).status, 403);
  assert.equal((await read({ authorization: "Bearer " + "a".repeat(64) })).status, 401);
  await sqlite.exec("PRAGMA query_only=ON");
  assert.deepEqual(await (await read()).json(), unavailable);
  await sqlite.exec("PRAGMA query_only=OFF");
  await record();
  await sqlite.exec("PRAGMA query_only=ON");
  const result = await read();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("access-control-allow-origin"), headers.origin);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("set-cookie"), null);
  assert.equal(result.headers.get("access-control-allow-credentials"), null);
  const standing = { rank: 1, handle: "member-1", current: 1 };
  const expected = { kind: "ready", rows: [standing],
    viewer: { ...standing, best: 1, days: 1, week: [false, false, false, true, false, false, false] } };
  assert.deepEqual(await board(), expected);
  assert.deepEqual(await result.json(), expected);
});

test("a Dance pass orphaned during the named authority refresh withholds standings", async t => {
  const { record, read, ports, config, replay, observe } = await namedFixture(t);
  await record();
  assert.partialDeepStrictEqual(await (await read()).json(), {
    kind: "ready", rows: [{ rank: 1, handle: "member-1", current: 1 }],
  });

  let reads = 0, orphaned = false;
  replay.stillCurrent = async () => !orphaned;
  ports.settledConfiguration = async () => {
    if (++reads === 2) {
      await observe("orphan", false);
      orphaned = true;
    }
    return config;
  };
  assert.deepEqual(await (await read()).json(), unavailable);
  assert.equal(orphaned, true);
});

test("a newer configuration during the final replay withholds only named standings", async t => {
  const { record, read, board, db, ports, config, replay, other } = await namedFixture(t);
  await record();
  const ready = await (await read()).json();
  assert.partialDeepStrictEqual(ready, {
    kind: "ready", rows: [{ rank: 1, handle: "member-1", current: 1 }],
  });

  let checks = 0, recorded = false;
  replay.stillCurrent = async () => {
    if (++checks === 3) {
      const next = { ...config, configurationRevision: 3, app: { ...config.app, memberOrigins: [other] } };
      ports.settledConfiguration = async () => next;
      const manifest = JSON.stringify(next);
      const result = await db.prepare(
        "INSERT INTO public_configurations VALUES(?,?,'publisher','fixture',?,?,'3',?,?)",
      ).bind(next.communityId, next.configurationRevision, hashText(manifest), manifest, word(111), word(112)).run();
      recorded = result.success && result.meta.changes === 1;
    }
    return true;
  };
  assert.deepEqual(await (await read()).json(), unavailable);
  assert.equal(recorded, true);
  assert.deepEqual(await board(), ready);
});

for (const change of ["config", "logout", "deadline", "installation", "withdrawal", "block"] as const) {
  test(`a late ${change} withholds named standings even with a valid cookie session on file`, async t => {
    const { record, read, db, config, replay, scope, song, entry } = await namedFixture(t);
    await record();
    let checks = 0;
    replay.stillCurrent = async () => {
      if (++checks !== 2) return true;
      if (change === "config") config.app.label += " changed";
      if (change === "logout") await db.prepare("DELETE FROM community_sessions WHERE community_origin=?").bind(scope).run();
      if (change === "deadline") await db.prepare("UPDATE community_sessions SET csrf_token=? WHERE community_origin=?")
        .bind("until:" + friday + ":" + entry.learner, scope).run();
      if (change === "installation") await db.prepare("UPDATE application_identity SET community_origin=?").bind(scope).run();
      if (change === "withdrawal") await db.prepare("INSERT INTO karaoke_state VALUES(?,?)")
        .bind(`publicSong:${song.communityId}:${song.postId}`, JSON.stringify({ withdrawnAt: friday })).run();
      if (change === "block") await db.prepare("INSERT INTO karaoke_state VALUES(?,?)").bind("blocked:" + entry.accountId, "{}").run();
      return true;
    };
    assert.deepEqual(await (await read()).json(), unavailable);
    assert.ok(checks >= 2);
  });
}

test("blocked learners disappear for another viewer and a blocked or expired viewer cannot rank", async t => {
  const { read, db, record, entry, scope, until, ports, authority } = await namedFixture(t);
  await record();
  const wallet = "0x" + "ab".repeat(20);
  await db.prepare("INSERT INTO community_accounts VALUES('viewer',?,0)").bind(word(101)).run();
  await db.prepare("INSERT INTO credential_bindings VALUES('view','viewer','moss',6343,?,0)").bind(wallet).run();
  await db.prepare("UPDATE community_sessions SET account_id='viewer',binding_id='view',csrf_token=? WHERE community_origin=?")
    .bind("until:" + until + ":" + wallet, scope).run();
  await db.prepare("INSERT INTO karaoke_state VALUES(?,?)").bind("blocked:" + entry.accountId, "{}").run();
  assert.deepEqual(await (await read()).json(), { kind: "ready", rows: [] });
  let ranked = false;
  authority.replay = async () => { ranked = true; return null; };
  await db.prepare("INSERT INTO karaoke_state VALUES('blocked:viewer','{}')").run();
  assert.equal((await read()).status, 403);
  ports.now = () => until;
  assert.equal((await read()).status, 401);
  assert.equal(ranked, false);
});
