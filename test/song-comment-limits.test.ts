import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashText } from "../packages/community/common.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { songEngagementScope, songVerification } from "../services/song-verification.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";

const HOUR = 3_600_000;
const tooFast = (retryAfter: number) => ({ error: "song_comments_too_fast", retryAfter });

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
  const rows = () => ["song_comments", "song_commands", "song_participants", "song_memberships", "song_votes"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  /** A refusal names the limit and the seconds to wait, and leaves no trace, not even an enrollment. */
  const refused = async (actor: Actor, body: object, retryAfter: number, postId?: string) => {
    const before = rows();
    assert.deepEqual(await send(actor, body, postId), { status: 429, body: tooFast(retryAfter) });
    assert.deepEqual(rows(), before);
  };
  return { ...site, env, db, clock, comment, command, send, saved, read, refused };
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
  // The first comment is 29 seconds old, and its place is the next to open.
  const waiting = site.comment(member, "One too many");
  await site.refused(member, waiting, 3571);
  await site.refused(member, site.comment(member, "Reply too many", root.targetId), 3571);
  await site.refused(member, site.comment(member, "Elsewhere too many"), 3571, control.postId);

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
  await site.refused(member, waiting, 3571);
  const other = await site.saved(reader, site.comment(reader, "Another member"));

  // One hour after a comment its place is free, for the same unsaved request.
  clock.time = start + HOUR - 1;
  await site.refused(member, waiting, 1);
  clock.time = start + HOUR;
  await site.saved(member, waiting);
  await site.refused(member, site.comment(member, "The next place", other.targetId), 1);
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
    if (answers[index].status !== 200) {
      assert.equal(answers[index].status, 429);
      const { error, retryAfter } = answers[index].body as { error?: string; retryAfter?: number };
      // The order of these clocks moves the hour by a few milliseconds.
      assert.ok(error === "song_comments_too_fast" && (retryAfter === 3600 || retryAfter === 3601));
    }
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
  await site.refused(reader, waiting, 3600);
  await site.refused(operator, site.comment(operator, "No exception"), 3600);

  assert.deepEqual(await site.saved(member, last), root);
  assert.equal((await site.read(reader)).commentCount, 1);
  await site.saved(reader, site.command(reader, { kind: "vote", commentId: root.targetId, vote: "up", version: 0 }));
  await site.saved(operator, site.command(operator, { kind: "remove", commentId: root.targetId }));

  clock.time = start + HOUR - 1;
  await site.refused(reader, site.comment(reader, "Still waiting"), 1);
  clock.time = start + HOUR;
  await site.saved(reader, site.comment(reader, "Open again"));
  t.diagnostic("599 seeded rows, one real last place, both refusals and the reopening checked");
});

test("a comment without a place is refused before a scan is opened", async t => {
  const site = await limitedSite(t), { member, reader, env, db, clock, control } = site;
  const { communityId } = site.config, start = clock.time;
  db.prepare("INSERT INTO community_accounts VALUES('crowd',?,1)").run(hashText("crowd"));
  const seed = db.prepare(`INSERT INTO song_comments(id,community_id,post_id,account_id,created_at,body)
    VALUES(?,?,?,'crowd',?,'Busy')`);
  const fill = (name: string, count: number, at: number) => {
    for (let index = 0; index < count; index++)
      seed.run(hashText(name + index).slice(2), communityId, control.postId, at);
  };
  // The real scan adapter. Only the provider behind it is a fixture.
  let opens = 0, subject = "123456789";
  const scan = (membership: boolean) => songVerification({ purpose: "song-engagement", communityId,
    appId: "offline-engagement", scope: songEngagementScope(communityId), enabled: () => true,
    ...(membership && { membership: { database: env.DB, current: () => true } }) }, {
    async open() { return { id: "local-" + ++opens, launchUrl: "fixture://scan" }; },
    async subject() { return subject; },
  }, () => clock.time);
  const step = async (actor: typeof member, body: object, verification: string) => {
    const { status, body: answer } = await site.send(actor, { ...body, verification });
    return { status, state: (answer as { state?: string }).state };
  };
  const prove = async (actor: typeof member, body: object) => {
    assert.deepEqual(await step(actor, body, "open"), { status: 200, state: "pending" });
    assert.deepEqual(await step(actor, body, "poll"), { status: 200, state: "complete" });
    // The page reads the thread before it sends, which confirms the scan.
    assert.equal((await site.read(actor)).viewer?.access, "verified");
  };

  // Full: no provider call for a comment. A vote, and a reply that waiting cannot repair, go on.
  env.SONG_ENGAGEMENT = scan(true);
  fill("full", 600, start);
  const comment = site.comment(member, "First words");
  await site.refused(member, { ...comment, verification: "open" }, 3600);
  assert.equal(opens, 0);
  const vote = site.command(member, { kind: "vote", commentId: null, vote: "up", version: 0 });
  assert.equal((await step(member, vote, "open")).state, "pending");
  assert.equal((await step(member, site.comment(member, "Lost", "0".repeat(64)), "open")).state, "pending");
  assert.equal(opens, 2);

  // A place taken during the scan still counts when the comment is saved, and enrolls nobody.
  clock.time = start + HOUR;
  await prove(member, comment);
  fill("late", 600, clock.time);
  await site.refused(member, comment, 3600);
  clock.time += HOUR;
  await prove(member, comment);
  const receipt = await site.saved(member, comment);
  assert.equal(db.prepare("SELECT count(*) AS n FROM song_memberships").get()!.n, 1);

  // A member needs no scan, so only the comment itself is refused.
  fill("again", 600, clock.time);
  const count = opens, next = site.comment(member, "Next words");
  assert.deepEqual(await step(member, next, "open"), { status: 200, state: "complete" });
  await site.refused(member, next, 3600);
  assert.deepEqual(await site.saved(member, comment), receipt);
  assert.equal(opens, count);

  // Without stored memberships a saved comment still needs a scan to read its
  // receipt. That comment has its place already.
  db.exec("DELETE FROM song_memberships; DELETE FROM song_participants");
  env.SONG_ENGAGEMENT = scan(false);
  subject = "987654321";
  clock.time += HOUR;
  const other = site.comment(reader, "Saved, answer lost");
  await prove(reader, other);
  const saved = await site.saved(reader, other);
  fill("busy", 600, clock.time);
  clock.time += 300_000;
  // While the 15-minute check for `other` is still live, it admits no other
  // comment, account, place or kind.
  assert.equal((await site.send(reader, site.comment(reader, "Second comment"))).status, 403);
  assert.equal((await site.send(member, site.comment(member, "Other account"))).status, 403);
  assert.equal((await site.send(reader, site.comment(reader, "Other song"), control.postId)).status, 403);
  assert.equal((await site.send(reader, site.command(reader, { kind: "vote", commentId: null, vote: "up", version: 0 }))).status, 403);
  await site.refused(reader, { ...site.comment(reader, "New"), verification: "open" }, 3300);
  // After the 15-minute scan lifetime (TASK-SCAN.md), reading back the saved
  // comment opens a fresh scan even while the hour is full.
  clock.time += 600_000;
  await site.refused(reader, { ...site.comment(reader, "New"), verification: "open" }, 2700);
  await prove(reader, other);
  assert.deepEqual(await site.saved(reader, other), saved);
  t.diagnostic("no scan for a full hour; votes, saved requests and members unaffected");
});
