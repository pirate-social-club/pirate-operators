// @ts-nocheck
// Throwaway measurement, never merged.
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { launchSongBoard as newBoard } from "../services/probe-new-host.ts";
import { songBoardAuthority as newAuthority } from "../services/probe-new-days.ts";
import { launchSongBoard as oldBoard } from "../services/launch-leaderboard-host.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { privateKeyToAccount } from "viem/accounts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { fallbackUserName } from "../packages/community/fallback-name.ts";
import { validateWeb2Configuration, type Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { hashPrivateDanceCaptureV2 } from "../packages/dance/capture-v2.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { countLaunchDays, songBoardAuthority, takeStreak } from "../services/launch-days.ts";
import { recordLaunchDays, type LaunchAuthority, type LaunchReplay } from "../services/launch-leaderboard-host.ts";
import { danceCaptureV2Fixture, word } from "./fixtures/dance-capture-v2.ts";
import { a, web2DirectoryFixture } from "./fixtures/web2-directory.ts";
import { offchainFixture } from "./quicknet-offchain-fixture.ts";

const origin = "https://community.example";
const friday = Date.parse("2027-01-15T17:00:00Z");
const launchAt = friday / 1000 - 86400;
const unavailable = { kind: "unavailable" };

// Synthetic private verifier output only. No chain, operator or production authority.
async function fixture(t: TestContext) {
  const sqlite = openSqliteD1(":memory:");
  t.after(() => sqlite.close());
  for (const migration of ["0001_setup", "0002_first_song", "0008_karaoke", "0009_study", "0010_study_retention", "0016_dance", "0019_community_profiles"]) {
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

async function installed(t: TestContext) {
  const f = await fixture(t);
  const { db, deployment, song, ports } = f;
  await db.prepare(`INSERT INTO public_post_revisions VALUES(?,?,1,?,1,'','','{}','1','','',0,0)`)
    .bind(song.communityId, song.postId, word(83)).run();
  const operatorSeed = word(71), issuerSeed = word(72);
  const operator = privateKeyToAccount(operatorSeed).address, issuer = privateKeyToAccount(issuerSeed).address;
  const count = (time = friday + 10000, dance = true, limit?: number) =>
    countLaunchDays(db, deployment, { operator, issuer, dance }, () => time, limit);
  const board = async () => {
    ports.launchLeaderboard = await songBoardAuthority(db, deployment, song.postId, async () => true);
    const answer = await f.board() as {
      kind: string; rows: { handle: string }[]; viewer: { best: number; days: number };
    };
    assert.equal(answer.kind, "ready");
    return answer;
  };
  const put = (key: string, value: unknown) => db.prepare("INSERT OR REPLACE INTO karaoke_state VALUES(?,?)")
    .bind(key, JSON.stringify(value)).run();
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  return { ...f, count, board, put, warnings, operator, issuer, operatorSeed, issuerSeed };
}

const SIZES = (process.env.SIZES ?? "300,2000,5000").split(",").map(Number);
const say = line => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
const versions = { old: oldBoard, new: newBoard };
const at = friday + 10000;
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function grow(db, from, members) {
  const add = (sql) => db.prepare("WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i+1 FROM n WHERE i<?) " + sql).bind(from, members - 1).run();
  await add("INSERT INTO community_accounts SELECT 'many-'||i,'0x'||printf('%064x',i+1000),0 FROM n");
  await add("INSERT INTO credential_bindings SELECT 'tie-'||i,'many-'||i,'moss',6343,'0xc'||printf('%039x',i),0 FROM n");
  await add(`INSERT INTO karaoke_state SELECT substr(d.key,1,length(d.key)-64)||printf('%064x',i),
    json_set(d.value,'$.learner','0xc'||printf('%039x',i),'$.id','0x'||printf('%064x',i)) FROM n
    JOIN (SELECT key,value FROM karaoke_state WHERE key LIKE 'launchDay:v1:%' ORDER BY key DESC LIMIT 1) d`);
}

test("PROBE board cost, old and new", { timeout: 420000 }, async t => {
  const { count, db, sqlite, deployment, song, cookie } = await installed(t);
  await sqlite.exec("CREATE INDEX learning_authority_credential_subject ON credential_bindings(namespace,network,subject COLLATE NOCASE)");
  await count(launchAt * 1000);
  await count();

  // The same database inside workerd, as an installed site has it.
  const { outputFiles } = await build({
    stdin: { resolveDir: new URL("..", import.meta.url).pathname, loader: "ts", contents: `
      import { launchSongBoard as newBoard } from "./services/probe-new-host.ts";
      import { launchSongBoard as oldBoard } from "./services/launch-leaderboard-host.ts";
      import { songBoardAuthority as oldAuthority } from "./services/launch-days.ts";
      import { songBoardAuthority as newAuthority } from "./services/probe-new-days.ts";
      const { deployment, postId, cookie, at } = JSON.parse(SETUP);
      export default { async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === "/ping") return new Response("ok");
        if (url.pathname === "/db") return Response.json(await env.DB.prepare("SELECT 1 AS ok").first());
        const old = url.searchParams.get("v") === "old";
        const authority = await (old ? oldAuthority : newAuthority)(env.DB, deployment, postId, async () => true);
        const read = old ? oldBoard : newBoard;
        return Response.json(await read(new Request(deployment.origin + "/board", { headers: { cookie } }),
          env.DB, deployment, postId, authority, () => at));
      } };` },
    define: { SETUP: JSON.stringify(JSON.stringify({ deployment, postId: song.postId, cookie, at })) },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
    external: ["node:*"], logLevel: "error",
  });
  const runtime = new Miniflare({ modules: true, script: outputFiles[0].text, compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"], d1Databases: ["DB"] });
  t.after(() => runtime.dispose());
  say("runtime made");
  const d1 = await runtime.getD1Database("DB");
  const tables = (await db.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all()).results
    .filter(({ name }) => !name.startsWith("sqlite_"));
  for (const { sql } of tables.filter(({ type }) => type !== "trigger")) await d1.prepare(sql).run();
  for (const { name } of tables.filter(({ type }) => type === "table")) {
    for (const row of (await db.prepare(`SELECT * FROM "${name}"`).all()).results) {
      const columns = Object.keys(row);
      await d1.prepare(`INSERT INTO "${name}"(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).bind(...Object.values(row)).run();
    }
  }
  say("tables copied");
  const url = "https://community.example";
  const ask = async path => {
    const started = performance.now(), response = await runtime.dispatchFetch(url + path, { signal: AbortSignal.timeout(150000) }), body = await response.json().catch(() => null);
    return { took: performance.now() - started, status: response.status, body };
  };
  const ping = async path => {
    const started = performance.now(); await (await runtime.dispatchFetch(url + path, { signal: AbortSignal.timeout(150000) })).text(); return performance.now() - started;
  };

  let from = 1;
  for (const members of SIZES) {
    await grow(db, from, members);
    await grow(d1, from, members);
    say(`${members} members in both databases`);
    from = members;
    const boards = {};
    for (const [version, read] of Object.entries(versions)) {
      const rounds = version === "old" && members > 300 ? 1 : 7, times = [];
      const slow = new Map();
      for (let round = 0; round < rounds; round++) {
        const timed = { ...sqlite, withSession: () => timed, prepare(sql) {
          const statement = sqlite.prepare(sql);
          for (const how of ["all", "first"]) {
            const run = statement[how].bind(statement);
            statement[how] = async (...rest) => {
              const begun = performance.now();
              try { return await run(...rest); } finally {
                const name = sql.replace(/\s+/g, " ").slice(0, 60);
                slow.set(name, (slow.get(name) ?? 0) + performance.now() - begun);
              }
            };
          }
          return statement;
        } };
        const authority = await (version === "old" ? songBoardAuthority : newAuthority)(timed, deployment, song.postId, async () => true);
        const started = performance.now();
        boards[version] = await read(new Request(deployment.origin + "/board", { headers: { cookie } }), timed, deployment, song.postId, authority, () => at);
        times.push(performance.now() - started);
      }
      assert.equal(boards[version].kind, "ready");
      const top = [...slow].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, ms]) => `${Math.round(ms / rounds)} ms ${name}`);
      say(`NODE ${members} ${version}: median ${median(times).toFixed(1)} ms of ${rounds}; ${top.join(" | ")}`);
    }
    assert.deepEqual(boards.new, boards.old);

    for (const version of ["new", "old"]) try {
      const rounds = version === "old" && members > 300 ? 1 : 7, times = [];
      const calm = { app: [], db: [] }, busy = { app: [], db: [] };
      for (let i = 0; i < 20; i++) { calm.app.push(await ping("/ping")); calm.db.push(await ping("/db")); }
      for (let round = 0; round < rounds; round++) {
        let done = false;
        const loops = Object.entries({ app: "/ping", db: "/db" }).map(async ([kind, path]) => {
          while (!done) busy[kind].push(await ping(path));
        });
        let answer;
        try { answer = await ask("/board?v=" + version); } finally { done = true; }
        await Promise.all(loops);
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        assert.deepEqual(answer.body, boards.new);
        times.push(answer.took);
      }
      const quiet = [];
      if (rounds > 1) for (let round = 0; round < rounds; round++) quiet.push((await ask("/board?v=" + version)).took);
      say(`WORKERD ${members} ${version}: alone ${quiet.length ? median(quiet).toFixed(1) : "not timed"} ms, beside others ${median(times).toFixed(1)} ms of ${rounds}; ` +
        `longest wait of another request: page ${Math.max(...busy.app).toFixed(1)} (calm ${Math.max(...calm.app).toFixed(1)}), ` +
        `database ${Math.max(...busy.db).toFixed(1)} (calm ${Math.max(...calm.db).toFixed(1)}) ms; answered meanwhile ${busy.app.length}/${busy.db.length}`);
    } catch (error) {
      say(`WORKERD ${members} ${version} FAILED: ${error}`);
      if (version === "new") throw error;
    }
  }
});
