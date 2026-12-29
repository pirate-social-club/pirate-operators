// A member hears that somebody replied to their comment or commented on their song.
// Ways to fail: my own words are told to me; a reply that was deleted, removed or comes
// from a blocked account counts, or stays away once the block ends; my deleted comment
// still gets a notice; several replies become several notices, or one for the whole song;
// somebody else's replies reach me; comments that wait after a return, are turned off or
// belong to a withdrawn or quarantined song are told; a site without the comment tables
// loses its whole list; a long history slows every read of the bell; many new replies push
// a warning that the owner must act on down the list, or change the order of the rest.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashText } from "../packages/community/common.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { plansFolder, returnFiles } from "./fixtures/return-files.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";

// The real handlers and SQLite. Verification and publication facts are fixtures.
async function talkingSite(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const site = await discussionSite(db), { communityId } = site.config;
  const clock = { time: Date.now() };
  const verify: SongVerification = async scope =>
    ({ ...scope, subject: scope.accountId, expiresAt: clock.time + 60_000 });
  const env = { DB: sqliteD1(db) as unknown as D1Database, COMMUNITY_NAME: "Discussion",
    SONG_ENGAGEMENT: verify } as CommunityEnv;
  const ports = { ...site.ports, now: () => clock.time };
  type Actor = typeof site.member;
  const act = async (actor: Actor, action: object, postId: string = site.song.postId) => {
    clock.time += 1000;
    const response = await communityFetch(new Request(`${site.origin}/api/posts/${postId}/engagement`, {
      method: "POST", headers: actor.headers,
      body: JSON.stringify({ communityId, authorId: actor.authorId, requestId: crypto.randomUUID(), ...action }),
    }), env, ports);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { targetId: string }).targetId;
  };
  const say = (actor: Actor, body: string, parentId: string | null = null, postId?: string) =>
    act(actor, { kind: "comment", parentId, body }, postId);
  const block = async (author: string, blocked: boolean) => {
    const response = await communityFetch(new Request(`${site.origin}/api/profile/operator/block/${author}`,
      { method: "POST", headers: site.operator.headers, body: JSON.stringify({ blocked }) }), env, ports);
    assert.equal(response.status, 200, await response.clone().text());
  };
  const told = async (actor: Actor, bindings: CommunityEnv = env) => {
    const response = await communityFetch(new Request(site.origin + "/api/notifications",
      { headers: { cookie: actor.headers.cookie } }), bindings, ports);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as CommunityNotifications).items;
  };
  return { ...site, communityId, db, env, clock, act, say, block, told };
}

test("replies to one comment are one notice, without my own, deleted, removed or blocked ones", async t => {
  const site = await talkingSite(t), { member, reader, operator, song, control, clock } = site;
  const mine = await site.say(member, "My comment");
  await site.say(member, "My own reply", mine);
  assert.deepEqual(await site.told(member), []);

  await site.say(reader, "First reply", mine);
  const first = clock.time;
  const removed = await site.say(reader, "Second reply", mine);
  const last = await site.say(operator, "Third reply", mine), third = clock.time;
  const notice = (count: number, at: number) =>
    ({ kind: "comment_reply", id: `${mine}:${at}`, at, count, postId: song.postId });
  assert.deepEqual(await site.told(member), [notice(3, third)]);
  assert.deepEqual(await site.told(reader), [], "somebody else's comment");

  await site.act(operator, { kind: "remove", commentId: removed });
  assert.deepEqual(await site.told(member), [notice(2, third)]);
  await site.act(operator, { kind: "delete", commentId: last });
  assert.deepEqual(await site.told(member), [notice(1, first)]);
  await site.block(reader.authorId, true);
  assert.deepEqual(await site.told(member), []);
  await site.block(reader.authorId, false);
  assert.deepEqual(await site.told(member), [notice(1, first)]);

  // Another comment is another notice, the newest first.
  const other = await site.say(member, "Elsewhere", null, control.postId);
  await site.say(reader, "Reply elsewhere", other, control.postId);
  assert.deepEqual(await site.told(member), [
    { kind: "comment_reply", id: `${other}:${clock.time}`, at: clock.time, count: 1, postId: control.postId },
    notice(1, first),
  ]);
  await site.act(member, { kind: "delete", commentId: mine });
  assert.deepEqual((await site.told(member)).map(item => item.id), [`${other}:${clock.time - 1000}`]);
  await site.block(member.authorId, true);
  assert.deepEqual(await site.told(member), [], "a blocked member's comment is not shown either");
});

test("whoever posted a song hears of comments on it, and of a reply only once", async t => {
  const site = await talkingSite(t), { member, reader, operator, song, clock } = site;
  const mine = await site.say(operator, "Thanks for listening");
  assert.deepEqual(await site.told(operator), []);
  const theirs = await site.say(member, "Good song");
  await site.say(reader, "Great song");
  const commented = clock.time;
  // A talk between two others is not told to the poster.
  await site.say(reader, "It is", theirs);
  await site.say(member, "Welcome", mine);
  assert.deepEqual(await site.told(operator), [
    { kind: "comment_reply", id: `${mine}:${clock.time}`, at: clock.time, count: 1, postId: song.postId },
    { kind: "song_comment", id: `${song.postId}:${commented}`, at: commented, count: 2, postId: song.postId },
  ]);
});

test("warnings the owner must act on stand above 50 newer replies, the newest first in each group", async t => {
  const site = await talkingSite(t), { operator, member, song, communityId, db, env, clock } = site;
  const seed = db.prepare(`INSERT INTO song_comments(id,community_id,post_id,account_id,parent_id,created_at,body)
    VALUES(?,?,?,?,?,?,'Busy')`);
  const id = (name: string) => hashText(name).slice(2);
  for (let index = 0; index < 50; index++) {
    seed.run(id("mine" + index), communityId, song.postId, "operator", null, clock.time);
    seed.run(id("reply" + index), communityId, song.postId, "member", id("mine" + index), clock.time + index);
  }
  const refusedAt = clock.time - 86_400_000, fullAt = refusedAt - 86_400_000;
  const answers = (body: object) => ({ fetch: async () => Response.json(body) }) as unknown as Fetcher;
  const warned = { ...env, COMMUNITY_SPEECH_SERVICE: answers({ refusedAt }),
    COMMUNITY_PIN_SERVICE: answers({ bytes: 1e12, uploads: 1e12, storagePlanFullAt: fullAt }) } as CommunityEnv;
  const items = await site.told(operator, warned);
  assert.deepEqual(items.slice(0, 2).map(item => [item.kind, item.at]),
    [["speech_refused", refusedAt], ["storage_plan_full", fullAt]]);
  assert.deepEqual(items.slice(2).map(item => [item.kind, item.at]),
    Array.from({ length: 50 }, (_, index) => ["comment_reply", clock.time + 49 - index]));
  assert.deepEqual(await site.told(member, warned), [], "warnings are for the owner");
});

test("nothing is told of comments that nobody can read now", async t => {
  const site = await talkingSite(t), { member, reader, song, communityId, db, env } = site;
  const mine = await site.say(member, "My comment");
  await site.say(reader, "A reply", mine);
  const count = async (bindings?: CommunityEnv) => (await site.told(member, bindings)).length;
  assert.equal(await count(), 1);

  const returnId = "a".repeat(64);
  const returned = { ...env, UPGRADE_HOLD: plansFolder(returnFiles(
    { schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId })) } as CommunityEnv;
  assert.equal(await count(returned), 0, "held after a return");
  const state = db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)");
  state.run(`communityReturn:${returnId}:comments`, "{}");
  assert.equal(await count(returned), 1, "comments were started again");

  for (const [key, value] of [[`communityReturn:songComments:${communityId}:${song.postId}`, "{}"],
    [`publicSong:${communityId}:${song.postId}`, '{"withdrawnAt":1}']]) {
    state.run(key, value);
    assert.equal(await count(), 0, key);
    db.prepare("DELETE FROM karaoke_state WHERE key=?").run(key);
    assert.equal(await count(), 1);
  }
  db.prepare("UPDATE public_post_revisions SET quarantined=1 WHERE post_id=?").run(song.postId);
  assert.equal(await count(), 0, "quarantined");
});

test("a site without the comment tables keeps its list", async t => {
  const site = await talkingSite(t);
  site.db.exec("PRAGMA foreign_keys=OFF");
  for (const table of ["song_memberships", "song_votes", "song_comments", "song_commands", "song_participants"])
    site.db.exec(`DROP TABLE ${table}`);
  assert.deepEqual(await site.told(site.member), []);
});

test("only the newest 1,000 of 10,000 comments are read", async t => {
  const site = await talkingSite(t), { member, reader, control, communityId, db, clock } = site;
  const old = await site.say(member, "Long ago");
  await site.say(reader, "An old reply", old);
  const seed = db.prepare(`INSERT INTO song_comments(id,community_id,post_id,account_id,created_at,body)
    VALUES(?,?,?,'reader',?,'Busy')`);
  db.exec("BEGIN");
  for (let index = 0; index < 10_000; index++)
    seed.run(hashText("busy" + index).slice(2), communityId, control.postId, clock.time - 2 * 3_600_000);
  db.exec("COMMIT");
  const recent = await site.say(member, "Just now");
  await site.say(reader, "A new reply", recent);
  const started = performance.now();
  assert.deepEqual((await site.told(member)).map(item => item.id), [`${recent}:${clock.time}`]);
  t.diagnostic(`the list took ${(performance.now() - started).toFixed(1)} ms`);
});
