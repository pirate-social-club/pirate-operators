/** The owner lets a community that came back begin its work again. Ways to fail:
 * a member releases it; the operator's wallet or an old session is enough; an
 * unreadable hold, database or chain counts as free; one release frees all; a
 * release that came in a copy frees the next return; drawings are released
 * unseen while Rewards is still off. */
import assert from "node:assert/strict";
import test from "node:test";
import { HELD_WORK, heldAfterReturn, returnReleaseApi } from "../services/return-hold.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

/** The digest stays: a choices file of an earlier return can name it again. */
const file = (id: string) => ({ schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId: id.repeat(64) });

test("only the owner releases held work, each by itself, and only for this return", { timeout: 180_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application, path = "/api/operator/return";
  const owner = await f.login("controller"), member = await f.login("other");
  assert.equal(owner.session.mossAddress.toLowerCase(), f.application.configuration().controller.toLowerCase());
  const read = async (cookie?: string) => {
    const answer = await f.application.fetch(path, cookie ? { headers: { cookie } } : undefined);
    return [answer.status, await answer.json()];
  };
  const release = async (account: typeof owner, body: object) => {
    const answer = await account.write(path + "/release", "POST", JSON.stringify(body), { "content-type": "application/json" });
    return [answer.status, await answer.json()];
  };
  const held = async () => (await Promise.all(HELD_WORK.map((work) => heldAfterReturn(env, work)))).map(Number).join("");

  // A site that never came back.
  assert.deepEqual(await read(owner.cookie), [200, { held: [], drawings: [] }]);
  assert.deepEqual(await release(owner, { work: "payouts" }), [409, { error: "community_return_not_held" }]);

  let answer = (): Response => Response.json(file("a"));
  env.UPGRADE_HOLD = { fetch: async () => answer() } as unknown as Fetcher;
  assert.equal(await held(), "111");
  assert.equal((await read())[0], 401);
  assert.deepEqual(await read(member.cookie), [403, { error: "community_owner_required" }]);
  for (const work of HELD_WORK)
    assert.deepEqual(await release(member, { work, ...(work === "drawings" && { offerIds: [] }) }), [403, { error: "community_owner_required" }]);
  const forged = await f.application.fetch(path + "/release", { method: "POST", body: JSON.stringify({ work: "payouts" }),
    headers: { cookie: owner.cookie, origin: f.application.configuration().app.origin, "content-type": "application/json" } });
  assert.equal(forged.status, 403, "no CSRF token");
  assert.equal((await release(owner, { work: "everything" }))[0], 400);
  assert.equal(await held(), "111");

  assert.deepEqual(await read(owner.cookie), [200, { held: ["broadcasts", "payouts", "drawings"], drawings: [] }]);
  assert.deepEqual(await release(owner, { work: "payouts" }), [200, { held: ["broadcasts", "drawings"], drawings: [] }]);
  assert.equal(await held(), "101");
  // This is not the drawing that the owner was shown, because there is none.
  assert.deepEqual(await release(owner, { work: "drawings", offerIds: ["drawing_01"] }), [409, { error: "community_return_drawing_changed" }]);
  // The copy had Rewards, and this site has not switched it on yet: nobody can say what is unfinished.
  await db.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES('program','hash')").run();
  assert.deepEqual(await release(owner, { work: "drawings", offerIds: [] }), [409, { error: "community_return_rewards_off" }]);
  assert.deepEqual(await read(owner.cookie), [200, { held: ["broadcasts", "drawings"], drawings: [], rewardsOff: true }]);
  assert.equal(await held(), "101");
  await db.prepare("DELETE FROM reward_programs").run();
  assert.equal((await release(owner, { work: "drawings", offerIds: [] }))[0], 200);
  assert.equal((await release(owner, { work: "broadcasts" }))[0], 200);
  const saved = () => db.prepare("SELECT key,value FROM karaoke_state WHERE key LIKE 'communityReturn:%' ORDER BY key").all();
  const first = (await saved()).results;
  assert.equal((await release(owner, { work: "broadcasts" }))[0], 200, "again");
  assert.deepEqual((await saved()).results, first);
  assert.equal(await held(), "000");

  // Nothing that cannot be read is free.
  for (const unread of [() => new Response("{"), () => new Response(null, { status: 500 }), () => Response.json({}),
    () => Response.json({ ...file("a"), returnId: undefined }), () => { throw Error("gone"); }]) {
    answer = unread;
    assert.equal(await held(), "111");
    assert.equal((await release(owner, { work: "payouts" }))[0], 503);
  }
  answer = () => Response.json(file("a"));
  const broken = { UPGRADE_HOLD: env.UPGRADE_HOLD, DB: { withSession() { throw Error("no database"); } } as unknown as D1Database };
  assert.equal(await heldAfterReturn(broken, "payouts"), true);

  // The database with these releases came back once more, and setup was given the old digest.
  answer = () => Response.json(file("b"));
  assert.equal(await held(), "111");

  // Without the chain nobody is known to be the owner.
  const context = { communityId: f.application.configuration().communityId, origin: f.application.configuration().app.origin };
  await assert.rejects(returnReleaseApi(new Request(context.origin + path + "/release", { method: "POST", body: JSON.stringify({ work: "payouts" }),
    headers: { cookie: owner.cookie, origin: context.origin, "x-csrf-token": owner.session.csrf, "content-type": "application/json" } }), env,
  { context, freshController: async () => { throw Error("no chain"); }, rewards: () => null }), /no chain/);
  assert.equal(await held(), "111");

  // A session that is gone, as after a return, releases nothing.
  await db.prepare("DELETE FROM community_sessions").run();
  assert.equal((await release(owner, { work: "payouts" }))[0], 401);
  assert.equal(await held(), "111");
  assert.equal((await release(await f.login("controller"), { work: "payouts" }))[0], 200);
  assert.equal(await held(), "101");
});
