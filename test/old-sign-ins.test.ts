// Old sign-in rows, through the site's own sign-in and its minute job.
//
// Ways this can fail:
// - unused challenges or ended sessions stay for ever;
// - a member who is signed in is signed out;
// - a live session loses its challenge, so the host can no longer confirm it;
// - a challenge that somebody is answering now goes;
// - a full table holds the minute job up.
import assert from "node:assert/strict";
import test from "node:test";
import { object } from "../packages/community/common.ts";
import { communityScheduled } from "../services/community-application.ts";
import { nativeProducerFixture } from "./application-native-producer-fixture.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** Everything saved so far happened this much earlier. */
const age = (db: D1Database, ms: number) =>
  db.batch(["login_challenges", "community_sessions"].map((table) =>
    db.prepare(`UPDATE ${table} SET expires_at=expires_at-?`).bind(ms)));
const count = async (db: D1Database, sql: string) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).first<number>("n"))!;

test("the minute job deletes unused challenges after a day and the rest after the session", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, nativeOriginal: true });
  t.after(f.close);
  const { env, db } = f.application;
  const ask = async () => {
    const response = await f.application.fetch("/api/auth/challenge", {
      method: "POST",
      headers: { origin: f.application.deployment.origin, "content-type": "application/json" },
      body: JSON.stringify({ address: "0x" + "77".repeat(20) }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { id: string }).id;
  };
  const ended = await f.login();
  await age(db, 29 * DAY);
  const unused = await ask();
  const live = await f.login();
  await age(db, 25 * HOUR);
  const open = await ask();
  assert.equal(await count(db, "login_challenges"), 4);

  await communityScheduled(env);
  const left = (await db.prepare("SELECT challenge_id FROM login_challenges").all<{ challenge_id: string }>())
    .results.map((row) => row.challenge_id);
  assert.deepEqual(left.sort(), [live.challenge.id, open].sort(), `${unused} and ${ended.challenge.id} are gone`);
  assert.equal(await count(db, "community_sessions"), 1);
  assert.equal(await count(db, "native_business_bindings WHERE kind='session'"), 1);
  const session = await f.application.fetch("/api/session", { headers: { cookie: live.cookie } });
  assert.equal(session.status, 200, await session.clone().text());

  // A script asked for many. Each run takes a part, until none is left.
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)
    INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at)
    SELECT 'flood-'||i,'c','o','s','m',0 FROM n`).run();
  await communityScheduled(env);
  const rest = await count(db, "login_challenges");
  assert.ok(rest > 2 && rest < 1502, String(rest));
  await communityScheduled(env);
  assert.equal(await count(db, "login_challenges"), 2);
});

test("the host can still confirm a live session after the cleanup, and not an ended one", async () => {
  const f = await nativeProducerFixture();
  try {
    const login = await f.login();
    const confirmed = async () => f.call("/api/session", { headers: await f.signed(login.cookie) });
    await age(f.db, 29 * DAY);
    await communityScheduled(f.env, f.ports);
    const response = await confirmed();
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(object(object(await response.json()).nativeReadback).requestId, login.id);

    await age(f.db, DAY + HOUR);
    await communityScheduled(f.env, f.ports);
    assert.equal((await confirmed()).status, 401);
    for (const table of ["login_challenges", "community_sessions", "native_business_bindings"])
      assert.equal(await count(f.db, table), 0, table);
    assert.equal(await count(f.db, "community_accounts"), 1, "the account stays");
  } finally {
    await f.dispose();
  }
});
