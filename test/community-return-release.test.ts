/** The owner lets a community that came back begin its work again. Ways to fail:
 * a member releases it; the operator's wallet or an old session is enough; an
 * unreadable hold, database or chain counts as free; one release frees all; a
 * release that came in a copy frees the next return; drawings are released
 * unseen while Rewards is still off; a hold that is lost, or is not the one of
 * this return, frees everything while the permit still says that the site came
 * back, and the owner is told that nothing is held. Losing both files or the
 * binding can look like a fresh install. Replaying a pair for the same copy can
 * revive old releases. A failed release must leave all evidence unchanged. */
import assert from "node:assert/strict";
import test from "node:test";
import { HELD_WORK, heldAfterReturn, returnHold, returnReleaseApi } from "../services/return-hold.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import { plansFolder, returnPermit } from "./fixtures/return-files.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

/** The digest stays: a choices file of an earlier return can name it again. */
const file = (id: string) => ({ schema: "pirate.community-return-hold/1" as const, copySha256: "c".repeat(64), returnId: id.repeat(64) });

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

  const saved = () => db.prepare("SELECT key,value FROM karaoke_state WHERE key LIKE 'communityReturn:%' ORDER BY key").all();
  // A site that never came back.
  assert.equal(await returnHold(env), null);
  assert.equal(await held(), "0000");
  assert.deepEqual(await read(owner.cookie), [200, { held: [], drawings: [] }]);
  assert.deepEqual(await release(owner, { work: "payouts" }), [409, { error: "community_return_not_held" }]);

  let answer = (): unknown => undefined, permit = (): unknown => undefined;
  env.UPGRADE_HOLD = plansFolder((name) => name === RETURN_HOLD ? answer() : name === "web2-return.json" ? permit() : undefined);
  assert.equal(await held(), "0000");
  assert.deepEqual(await read(owner.cookie), [200, { held: [], drawings: [] }]);
  assert.deepEqual(await release(owner, { work: "payouts" }), [409, { error: "community_return_not_held" }]);

  assert.deepEqual((await saved()).results, []);
  const mark = (id: string) => db.prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES('communityReturn:current',?)")
    .bind(JSON.stringify({ returnId: file(id).returnId, copySha256: file(id).copySha256,
      permitSha256: canonicalDigest(returnPermit(file(id))) })).run();
  const blocked = async (error = "community_return_hold_unconfirmed", status = 409) => {
    const before = (await saved()).results;
    assert.equal(await held(), "1111");
    await assert.rejects(returnHold(env), { code: error, status });
    assert.deepEqual(await read(owner.cookie), [status, { error }]);
    assert.deepEqual(await release(owner, { work: "payouts" }), [status, { error }]);
    assert.deepEqual((await saved()).results, before);
  };
  await mark("a");
  await blocked();
  answer = () => file("a");
  permit = () => returnPermit(file("a"));
  assert.equal(await held(), "1111");
  assert.equal((await read())[0], 401);
  assert.deepEqual(await read(member.cookie), [403, { error: "community_owner_required" }]);
  for (const work of HELD_WORK)
    assert.deepEqual(await release(member, { work, ...(work === "drawings" && { offerIds: [] }) }), [403, { error: "community_owner_required" }]);
  const forged = await f.application.fetch(path + "/release", { method: "POST", body: JSON.stringify({ work: "payouts" }),
    headers: { cookie: owner.cookie, origin: f.application.configuration().app.origin, "content-type": "application/json" } });
  assert.equal(forged.status, 403, "no CSRF token");
  assert.equal((await release(owner, { work: "everything" }))[0], 400);
  assert.equal(await held(), "1111");

  assert.deepEqual(await read(owner.cookie), [200, { held: ["broadcasts", "comments", "payouts", "drawings"], drawings: [] }]);
  assert.deepEqual(await release(owner, { work: "payouts" }), [200, { held: ["broadcasts", "comments", "drawings"], drawings: [] }]);
  assert.equal(await held(), "1101");
  // This is not the drawing that the owner was shown, because there is none.
  assert.deepEqual(await release(owner, { work: "drawings", offerIds: ["drawing_01"] }), [409, { error: "community_return_drawing_changed" }]);
  // The copy had Rewards, and this site has not switched it on yet: nobody can say what is unfinished.
  await db.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES('program','hash')").run();
  assert.deepEqual(await release(owner, { work: "drawings", offerIds: [] }), [409, { error: "community_return_rewards_off" }]);
  assert.deepEqual(await read(owner.cookie), [200, { held: ["broadcasts", "comments", "drawings"], drawings: [], rewardsOff: true }]);
  assert.equal(await held(), "1101");
  await db.prepare("DELETE FROM reward_programs").run();
  assert.equal((await release(owner, { work: "drawings", offerIds: [] }))[0], 200);
  assert.equal((await release(owner, { work: "broadcasts" }))[0], 200);
  assert.equal(await held(), "0100", "comments wait for a press of their own");
  // The time of the copy is shown with what comes back from it.
  answer = () => ({ ...file("a"), copiedAt: "2026-12-28T03:00:00.000Z" });
  assert.deepEqual(await read(owner.cookie), [200, { held: ["comments"], drawings: [], copiedAt: "2026-12-28T03:00:00.000Z" }]);
  answer = () => file("a");
  assert.deepEqual(await release(owner, { work: "comments" }), [200, { held: [], drawings: [] }]);
  const first = (await saved()).results;
  assert.equal((await release(owner, { work: "broadcasts" }))[0], 200, "again");
  assert.deepEqual((await saved()).results, first);
  assert.equal(await held(), "0000");

  // Even a fully released site cannot lose the pair or its binding.
  const folder = env.UPGRADE_HOLD;
  delete env.UPGRADE_HOLD;
  await blocked();
  env.UPGRADE_HOLD = folder;
  permit = () => undefined;
  await blocked();
  answer = () => undefined;
  await blocked();
  answer = () => file("a");
  permit = () => ({ ...returnPermit(file("a")), signature: "changed" });
  await blocked();
  permit = () => returnPermit(file("a"));
  await db.prepare("UPDATE karaoke_state SET value='{}' WHERE key='communityReturn:current'").run();
  await blocked("community_return_unread", 503);
  await mark("a");

  // Nothing that cannot be read is free.
  for (const unread of [() => new Response("{"), () => new Response(null, { status: 500 }), () => Response.json({}),
    () => Response.json({ ...file("a"), returnId: undefined }), () => { throw Error("gone"); }]) {
    answer = unread;
    assert.equal(await held(), "1111");
    assert.equal((await release(owner, { work: "payouts" }))[0], 503);
  }
  // The permit still says that this site came back, and the hold is gone or not the one of this return.
  for (const [name, hold, signed] of [
    ["gone", undefined, returnPermit(file("a"))],
    ["gone, with a permit that says nothing", undefined, {}],
    ["of another copy", { ...file("a"), copySha256: "d".repeat(64) }, returnPermit(file("a"))],
    ["of no copy", { ...file("a"), copySha256: undefined }, { body: { schema: "pirate.web2-community-return/1" } }],
    ["beside a damaged permit", file("a"), "{"],
  ] as const) {
    answer = () => hold;
    permit = () => signed === "{" ? new Response(signed) : signed;
    assert.equal(await held(), "1111", name);
    const unconfirmed = [409, { error: "community_return_hold_unconfirmed" }];
    assert.deepEqual(await read(owner.cookie), unconfirmed, name);
    for (const work of HELD_WORK) assert.deepEqual(await release(owner, { work }), unconfirmed, name);
    assert.deepEqual(await read(member.cookie), [403, { error: "community_owner_required" }], name);
  }
  // A permit that could not be read proves nothing in either direction.
  for (const hold of [undefined, file("a")]) for (const unread of [() => new Response(null, { status: 500 }), () => { throw Error("gone"); }]) {
    answer = () => hold;
    permit = unread;
    assert.equal(await held(), "1111");
    assert.deepEqual(await read(owner.cookie), [503, { error: "community_return_unread" }]);
  }
  assert.deepEqual((await saved()).results, first, "none of this released or forgot anything");
  answer = () => file("a");
  permit = () => returnPermit(file("a"));
  assert.equal(await held(), "0000", "the same hold is back, with what the owner had released");
  const broken = { UPGRADE_HOLD: env.UPGRADE_HOLD, DB: { withSession() { throw Error("no database"); } } as unknown as D1Database };
  assert.equal(await heldAfterReturn(broken, "payouts"), true);

  // The database with these releases came back once more, and setup was given the old digest.
  await mark("b");
  await blocked(); // The old pair still names the fully released return.
  answer = () => file("b");
  permit = () => undefined;
  await blocked();
  permit = () => returnPermit(file("b"));
  assert.equal(await held(), "1111");

  // Without the chain nobody is known to be the owner.
  const context = { communityId: f.application.configuration().communityId, origin: f.application.configuration().app.origin };
  await assert.rejects(returnReleaseApi(new Request(context.origin + path + "/release", { method: "POST", body: JSON.stringify({ work: "payouts" }),
    headers: { cookie: owner.cookie, origin: context.origin, "x-csrf-token": owner.session.csrf, "content-type": "application/json" } }), env,
  { context, freshController: async () => { throw Error("no chain"); }, rewards: () => null }), /no chain/);
  assert.equal(await held(), "1111");

  // A session that is gone, as after a return, releases nothing.
  await db.prepare("DELETE FROM community_sessions").run();
  assert.equal((await release(owner, { work: "payouts" }))[0], 401);
  assert.equal(await held(), "1111");
  assert.equal((await release(await f.login("controller"), { work: "payouts" }))[0], 200);
  assert.equal(await held(), "1101");
});
