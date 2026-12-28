import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashText } from "../packages/community/common.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";

const HOUR = 3_600_000;
const tooFast = { error: "song_comments_too_fast" };

// The real handler and SQLite. Verification and publication facts are fixtures.
async function limitedSite(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const site = await discussionSite(db), { communityId } = site.config;
  // Only the comment window moves here, never the end of a sign-in.
  db.prepare("UPDATE community_sessions SET expires_at=?").run(Date.now() + 1000 * HOUR);
  const clock = { time: Date.now(), backwards: false };
  const verify: SongVerification = async scope =>
    ({ ...scope, subject: scope.accountId, expiresAt: clock.time + 60_000 });
  const env = { DB: sqliteD1(db) as unknown as D1Database, COMMUNITY_NAME: "Discussion",
    SONG_ENGAGEMENT: verify } as CommunityEnv;
  const ports = { ...site.ports, now: () => clock.backwards ? clock.time-- : clock.time };
  type Actor = typeof site.member;
  const path = (postId: string) => "/api/posts/" + postId + "/engagement";
  const command = (actor: Actor, action: object) =>
    ({ communityId, authorId: actor.authorId, requestId: crypto.randomUUID(), ...action });
  const comment = (actor: Actor, body: string, parentId: string | null = null) =>
    command(actor, { kind: "comment", parentId, body });
  const send = async (actor: Actor, body: object, postId: string = site.song.postId) => {
    const response = await communityFetch(new Request(site.origin + path(postId), {
      method: "POST", headers: actor.headers, body: JSON.stringify(body),
    }), env, ports);
    return { status: response.status, body: await response.json() as { error?: string; targetId?: string } };
  };
  const saved = async (actor: Actor, body: object, postId?: string) => {
    const answer = await send(actor, body, postId);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.ok(answer.body.targetId);
    return { ...answer.body, targetId: answer.body.targetId };
  };
  const read = async (actor: Actor, query = "") => {
    const response = await communityFetch(new Request(site.origin + path(site.song.postId) + query, {
      headers: { cookie: actor.headers.cookie },
    }), env, ports);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as Record<string, unknown> & { viewer?: { access: string } };
  };
  const rows = () => ["song_comments", "song_commands", "song_participants", "song_votes"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  /** A refusal names the limit and leaves no trace, not even an enrollment. */
  const refused = async (actor: Actor, body: object, postId?: string) => {
    const before = rows();
    assert.deepEqual(await send(actor, body, postId), { status: 429, body: tooFast });
    assert.deepEqual(rows(), before);
  };
  return { ...site, db, clock, comment, command, send, saved, read, refused };
}

test("one member has 30 comments and replies an hour across the site", async t => {
  const site = await limitedSite(t), { member, reader, operator, control, clock } = site;
  const start = clock.time;
  const first = site.comment(member, "Comment 1");
  const root = await site.saved(member, first);
  const reply = site.comment(member, "Reply 2", root.targetId);
  let answered: { targetId: string } | undefined;
  for (let place = 2; place <= 30; place++) {
    clock.time += 1000;
    if (place === 2) answered = await site.saved(member, reply);
    else if (place % 2) await site.saved(member, site.comment(member, "Elsewhere " + place), control.postId);
    else await site.saved(member, site.comment(member, "Reply " + place, root.targetId));
  }
  const waiting = site.comment(member, "One too many");
  await site.refused(member, waiting);
  await site.refused(member, site.comment(member, "Reply too many", root.targetId));
  await site.refused(member, site.comment(member, "Elsewhere too many"), control.postId);

  // A saved request keeps its receipt, and its identity still allows no other text.
  assert.deepEqual(await site.saved(member, first), root);
  assert.deepEqual(await site.saved(member, reply), answered);
  assert.equal((await site.send(member, { ...first, body: "Changed" })).status, 409);
  const lookup = new URLSearchParams({ receipt: reply.requestId, kind: "comment", parentId: root.targetId,
    bodyHash: hashText("Reply 2"), communityId: reply.communityId, authorId: member.authorId });
  assert.equal((await site.read(member, "?" + lookup)).targetId, answered!.targetId);
  // Waiting cannot repair a missing parent, so that keeps its own answer.
  assert.equal((await site.send(member, site.comment(member, "Lost", "0".repeat(64)))).status, 409);

  // Everything else goes on, and giving up a comment does not return its place.
  assert.equal((await site.read(member)).viewer?.access, "verified");
  await site.saved(member, site.command(member, { kind: "vote", commentId: null, vote: "up", version: 0 }));
  await site.saved(member, site.command(member, { kind: "delete", commentId: answered!.targetId }));
  await site.saved(operator, site.command(operator, { kind: "remove", commentId: root.targetId }));
  await site.refused(member, waiting);
  const other = await site.saved(reader, site.comment(reader, "Another member"));

  // One hour after a comment its place is free, for the same unsaved request.
  clock.time = start + HOUR - 1;
  await site.refused(member, waiting);
  clock.time = start + HOUR;
  await site.saved(member, waiting);
  await site.refused(member, site.comment(member, "The next place", other.targetId));
  clock.time += 1000;
  await site.saved(member, site.comment(member, "The next place", other.targetId));

  // Rows from a clock that was wrong by a day cannot hold anyone back.
  clock.time = start - 24 * HOUR;
  await site.saved(member, site.comment(member, "After the clock was corrected"));
  t.diagnostic("30 places, their replays, one hour of waiting and a corrected clock checked");
});

test("simultaneous submissions share the places, and a duplicate takes none", async t => {
  const site = await limitedSite(t), { member, db, clock } = site;
  // Each request reads an earlier time than the one before it.
  clock.backwards = true;
  const commands = Array.from({ length: 40 }, (_, index) => site.comment(member, "Together " + index));
  const answers = await Promise.all([...commands, ...commands].map(body => site.send(member, body)));
  const accepted = commands.filter((_, index) => {
    assert.deepEqual(answers[index], answers[index + commands.length]);
    if (answers[index].status !== 200) assert.deepEqual(answers[index], { status: 429, body: tooFast });
    return answers[index].status === 200;
  });
  assert.equal(accepted.length, 30);
  assert.deepEqual(
    db.prepare("SELECT request_id FROM song_commands ORDER BY request_id").all().map(row => row.request_id),
    accepted.map(body => body.requestId).sort());
  assert.deepEqual({ ...db.prepare("SELECT count(*) AS n, count(DISTINCT body) AS bodies FROM song_comments").get() },
    { n: 30, bodies: 30 });
  t.diagnostic("80 overlapping requests for 40 comments: 30 saved once, 10 refused");
});

test("the community has 600 comments an hour, and only new ones wait", async t => {
  const site = await limitedSite(t), { member, reader, operator, db, clock, control } = site;
  const start = clock.time;
  db.prepare("INSERT INTO community_accounts VALUES('crowd',?,1)").run(hashText("crowd"));
  const seed = db.prepare(`INSERT INTO song_comments(id,community_id,post_id,account_id,created_at,body)
    VALUES(?,?,?,'crowd',?,'Busy')`);
  const fill = (name: string, count: number, at: number) => {
    for (let index = 0; index < count; index++)
      seed.run(hashText(name + index).slice(2), site.config.communityId, control.postId, at);
  };
  // A long history outside the hour is no reason to wait.
  fill("old", 700, start - HOUR);
  fill("new", 599, start);
  const last = site.comment(member, "The last place");
  const root = await site.saved(member, last);
  const waiting = site.comment(reader, "Still outside", root.targetId);
  await site.refused(reader, waiting);
  await site.refused(operator, site.comment(operator, "No exception"));

  assert.deepEqual(await site.saved(member, last), root);
  assert.equal((await site.read(reader)).commentCount, 1);
  await site.saved(reader, site.command(reader, { kind: "vote", commentId: root.targetId, vote: "up", version: 0 }));
  await site.saved(operator, site.command(operator, { kind: "remove", commentId: root.targetId }));

  clock.time = start + HOUR - 1;
  await site.refused(reader, site.comment(reader, "Still waiting"));
  clock.time = start + HOUR;
  await site.saved(reader, site.comment(reader, "Open again"));
  t.diagnostic("599 seeded rows, one real last place, both refusals and the reopening checked");
});
