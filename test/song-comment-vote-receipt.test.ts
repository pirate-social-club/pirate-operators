import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { actionPrefix, memberAction } from "../packages/community/member-actions.ts";
import { publicRead } from "../packages/community/member-reads.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { HELD_WORK } from "../services/return-hold.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";

const voteQuery = (
  requestId: string, commentId: string, vote: "up" | "down" | null, version: number,
  communityId: string, authorId: string,
) => `?receipt=${requestId}&kind=vote&commentId=${commentId}&vote=${vote ?? "null"}&version=${version}` +
  `&communityId=${communityId}&authorId=${authorId}`;

const discussionTables = (db: DatabaseSync) => [
  "song_comments", "song_commands", "song_votes", "song_participants", "song_memberships",
].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

test("authenticated read-only comment vote receipt resolves after deletion, removal and author block without exposing deleted text", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => { if (db.isOpen) db.close(); });
  const { ports, config, origin, operator, member, reader, song } = await discussionSite(db);
  const { communityId } = config, { postId } = song;
  const path = "/api/posts/" + postId + "/engagement";
  const publicPath = "/api/public/posts/" + postId + "/engagement";
  const namedOrigin = "https://discussion.eth.limo";
  const namedConfig = { ...config, configurationRevision: 2, app: { ...config.app, memberOrigins: [namedOrigin] } };
  const namedPorts = {
    ...ports,
    configuration: async () => namedConfig,
    freshConfiguration: async () => namedConfig,
    settledConfiguration: async () => namedConfig,
    publicReads: { ...ports.publicReads!, configurationHistory: async () => [config, namedConfig] },
  };
  const namedScope = "named-member:" + hashJson([ports.deployment!.planId, namedConfig, namedOrigin]);
  const namedToken = hashText("named-comment-vote-receipt").slice(2);
  const memberWallet = "0x" + "6".repeat(40);
  const until = Date.now() + 300_000;
  db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
    .run(hashText(namedToken), communityId, namedScope, `until:${until}:${memberWallet}`, until);

  const DB = sqliteD1(db) as unknown as D1Database;
  let verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  const baseEnv = () => ({ DB, COMMUNITY_NAME: "Discussion", SONG_ENGAGEMENT: verify }) as CommunityEnv;
  const send = (actor: typeof member, action: object, requestId = crypto.randomUUID(), suffix = "") =>
    communityFetch(new Request(origin + path + suffix, {
      method: "POST", headers: actor.headers,
      body: JSON.stringify({ communityId, authorId: actor.authorId, requestId, ...action }),
    }), baseEnv(), ports);
  const write = async (actor: typeof member, action: object, requestId = crypto.randomUUID()) => {
    const response = await send(actor, action, requestId);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { requestId: string; targetId: string };
  };
  const lookup = (actor: typeof member, suffix: string) =>
    communityFetch(new Request(origin + path + suffix, { headers: { cookie: actor.headers.cookie } }), baseEnv(), ports);
  const namedLookup = (suffix: string) =>
    communityFetch(new Request(origin + actionPrefix + "posts/" + postId + "/engagement" + suffix, {
      headers: { origin: namedOrigin, authorization: "Bearer " + namedToken },
    }), baseEnv(), namedPorts);

  const deletedText = "Author deleted secret text";
  const removedText = "Operator removed secret text";
  const blockedText = "Blocked author secret text";
  const deletedComment = await write(member, { kind: "comment", parentId: null, body: deletedText });
  const removedComment = await write(reader, { kind: "comment", parentId: null, body: removedText });
  const blockedComment = await write(reader, { kind: "comment", parentId: null, body: blockedText });
  await write(operator, { kind: "comment", parentId: null, body: "Surviving comment" });

  const upDeletedId = crypto.randomUUID();
  const downDeletedId = crypto.randomUUID();
  const clearDeletedId = crypto.randomUUID();
  const upRemovedId = crypto.randomUUID();
  const downBlockedId = crypto.randomUUID();
  const songVoteId = crypto.randomUUID();
  await write(member, { kind: "vote", commentId: deletedComment.targetId, vote: "up", version: 0 }, upDeletedId);
  await write(member, { kind: "vote", commentId: deletedComment.targetId, vote: "down", version: 1 }, downDeletedId);
  await write(member, { kind: "vote", commentId: deletedComment.targetId, vote: null, version: 2 }, clearDeletedId);
  await write(member, { kind: "vote", commentId: removedComment.targetId, vote: "up", version: 0 }, upRemovedId);
  await write(member, { kind: "vote", commentId: blockedComment.targetId, vote: "down", version: 0 }, downBlockedId);
  await write(member, { kind: "vote", commentId: null, vote: "up", version: 0 }, songVoteId);

  const deleteReceiptId = crypto.randomUUID();
  await write(member, { kind: "delete", commentId: deletedComment.targetId }, deleteReceiptId);
  await write(operator, { kind: "remove", commentId: removedComment.targetId });
  db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").run(blockKey("reader"));

  const guestAfter = await communityFetch(new Request(origin + publicPath), baseEnv(), ports);
  assert.equal(guestAfter.status, 200);
  const guestText = await guestAfter.text();
  for (const secret of [deletedText, removedText, blockedText]) assert.equal(guestText.includes(secret), false);

  const snapshot = discussionTables(db);
  const upDeletedSuffix = voteQuery(upDeletedId, deletedComment.targetId, "up", 0, communityId, member.authorId);
  const downDeletedSuffix = voteQuery(downDeletedId, deletedComment.targetId, "down", 1, communityId, member.authorId);
  const clearDeletedSuffix = voteQuery(clearDeletedId, deletedComment.targetId, null, 2, communityId, member.authorId);
  const upRemovedSuffix = voteQuery(upRemovedId, removedComment.targetId, "up", 0, communityId, member.authorId);
  const downBlockedSuffix = voteQuery(downBlockedId, blockedComment.targetId, "down", 0, communityId, member.authorId);

  for (const [suffix, requestId, targetId, vote, version] of [
    [upDeletedSuffix, upDeletedId, deletedComment.targetId, "up", 0],
    [downDeletedSuffix, downDeletedId, deletedComment.targetId, "down", 1],
    [clearDeletedSuffix, clearDeletedId, deletedComment.targetId, null, 2],
    [upRemovedSuffix, upRemovedId, removedComment.targetId, "up", 0],
    [downBlockedSuffix, downBlockedId, blockedComment.targetId, "down", 0],
  ] as const) {
    const expected = { communityId, postId, authorId: member.authorId, kind: "vote", requestId, targetId, vote, version };
    const response = await lookup(member, suffix);
    assert.equal(response.status, 200, suffix);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const raw = await response.text();
    for (const secret of [deletedText, removedText, blockedText]) assert.equal(raw.includes(secret), false);
    assert.deepEqual(JSON.parse(raw), expected);

    const namedPath = actionPrefix + "posts/" + postId + "/engagement" + suffix;
    const headers = new Headers({ authorization: "Bearer " + namedToken });
    const admitted = memberAction(namedPath, "GET", headers);
    assert.ok(admitted);
    assert.equal(admitted.evenBlocked, undefined);
    assert.equal(memberAction(namedPath, "GET", new Headers()), undefined);
    assert.equal(publicRead(publicPath + suffix), false);

    const namedResponse = await namedLookup(suffix);
    assert.equal(namedResponse.status, 200, "named:" + suffix);
    assert.equal(namedResponse.headers.get("cache-control"), "no-store");
    assert.deepEqual(await namedResponse.json(), expected);
  }

  // Reject public, malformed, non-comment, extra-query and POST receipt requests.
  assert.equal((await communityFetch(new Request(origin + publicPath + upDeletedSuffix), baseEnv(), ports)).status, 400);
  assert.equal((await communityFetch(new Request(origin + path + upDeletedSuffix), baseEnv(), ports)).status, 401);
  assert.equal((await send(member, { kind: "vote", commentId: deletedComment.targetId, vote: "up", version: 0 },
    upDeletedId, upDeletedSuffix)).status, 400);
  for (const bad of [
    `?receipt=${songVoteId}&kind=vote&commentId=null&vote=up&version=0&communityId=${communityId}&authorId=${member.authorId}`,
    `?receipt=${songVoteId}&kind=vote&commentId=${postId}&vote=up&version=0&communityId=${communityId}&authorId=${member.authorId}`,
    upDeletedSuffix.replace("vote=up", "vote=clear"),
    upDeletedSuffix.replace("version=0", "version=01"),
    upDeletedSuffix.replace("version=0", "version=10000000000000000"),
    upDeletedSuffix + "&view=vote",
  ]) {
    assert.equal(memberAction(actionPrefix + "posts/" + postId + "/engagement" + bad, "GET",
      new Headers({ authorization: "Bearer " + namedToken })), undefined, bad);
    assert.equal((await lookup(member, bad)).status, 400, bad);
  }
  assert.equal((await lookup(member, upDeletedSuffix.replace("version=0", "version=9007199254740991"))).status, 400);

  // Enforce author, community and exact payload_hash isolation without leaking or mutating.
  assert.equal((await lookup(operator, upDeletedSuffix)).status, 403);
  assert.equal((await lookup(member, upDeletedSuffix.replace(communityId, hashText("other-community")))).status, 409);
  for (const [actor, suffix] of [
    [operator, voteQuery(upDeletedId, deletedComment.targetId, "up", 0, communityId, operator.authorId)],
    [member, voteQuery(upDeletedId, deletedComment.targetId, "down", 0, communityId, member.authorId)],
    [member, voteQuery(upDeletedId, deletedComment.targetId, "up", 1, communityId, member.authorId)],
    [member, voteQuery(upDeletedId, removedComment.targetId, "up", 0, communityId, member.authorId)],
    [member, voteQuery(songVoteId, postId.slice(2), "up", 0, communityId, member.authorId)],
    [member, voteQuery(deleteReceiptId, deletedComment.targetId, "up", 0, communityId, member.authorId)],
    [member, voteQuery(crypto.randomUUID(), deletedComment.targetId, "up", 0, communityId, member.authorId)],
  ] as const) {
    const miss = await lookup(actor, suffix);
    assert.equal(miss.status, 200);
    assert.deepEqual(await miss.json(), {});
  }

  // Enforce blocked voter, missing verification, expired grant and session expiry during verification.
  db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").run(blockKey("member"));
  assert.equal((await lookup(member, upDeletedSuffix)).status, 403);
  db.prepare("DELETE FROM karaoke_state WHERE key=?").run(blockKey("member"));

  const originalVerify = verify;
  verify = async () => null;
  assert.equal((await lookup(member, upDeletedSuffix)).status, 403);
  verify = async scope => ({ ...scope, subject: scope.accountId, expiresAt: 0 });
  assert.equal((await lookup(member, upDeletedSuffix)).status, 503);

  const expiringToken = hashText("expiring-vote-receipt").slice(2);
  db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
    .run(hashText(expiringToken), communityId, origin, member.headers["x-csrf-token"], Date.now() + 300_000);
  verify = async (scope, signal) => {
    db.prepare("UPDATE community_sessions SET expires_at=0 WHERE session_hash=?").run(hashText(expiringToken));
    return originalVerify(scope, signal);
  };
  assert.equal((await communityFetch(new Request(origin + path + upDeletedSuffix, {
    headers: { cookie: "__Host-community_session=" + expiringToken },
  }), baseEnv(), ports)).status, 401);
  verify = originalVerify;

  assert.deepEqual(discussionTables(db), snapshot);

  // Withdrawing the song hides its receipts with 404.
  db.prepare("UPDATE public_post_revisions SET quarantined=1 WHERE post_id=?").run(postId);
  assert.equal((await lookup(member, upDeletedSuffix)).status, 404);
  assert.deepEqual(discussionTables(db), snapshot);
});

test("return holds gate comment vote receipts across discussion hold and durable UPGRADE_HOLD", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => { if (db.isOpen) db.close(); });
  const { ports, config, origin, member, song } = await discussionSite(db);
  const { communityId } = config, { postId } = song;
  const path = "/api/posts/" + postId + "/engagement";
  const namedOrigin = "https://discussion.eth.limo";
  const namedConfig = { ...config, configurationRevision: 2, app: { ...config.app, memberOrigins: [namedOrigin] } };
  const namedPorts = {
    ...ports,
    configuration: async () => namedConfig,
    freshConfiguration: async () => namedConfig,
    settledConfiguration: async () => namedConfig,
    publicReads: { ...ports.publicReads!, configurationHistory: async () => [config, namedConfig] },
  };
  const namedScope = "named-member:" + hashJson([ports.deployment!.planId, namedConfig, namedOrigin]);
  const namedToken = hashText("named-return-vote-receipt").slice(2);
  const until = Date.now() + 300_000;
  db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
    .run(hashText(namedToken), communityId, namedScope, `until:${until}:${"0x" + "6".repeat(40)}`, until);

  const DB = sqliteD1(db) as unknown as D1Database;
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  const absentHold = { fetch: async () => new Response(null, { status: 404 }) } as unknown as Fetcher;
  const envWith = (upgradeHold: Fetcher) => ({
    DB, COMMUNITY_NAME: "Discussion", SONG_ENGAGEMENT: verify, UPGRADE_HOLD: upgradeHold,
  }) as CommunityEnv;
  const postAction = async (action: object, requestId = crypto.randomUUID()) => {
    const response = await communityFetch(new Request(origin + path, {
      method: "POST", headers: member.headers,
      body: JSON.stringify({ communityId, authorId: member.authorId, requestId, ...action }),
    }), envWith(absentHold), ports);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { requestId: string; targetId: string };
  };

  const comment = await postAction({ kind: "comment", parentId: null, body: "Held after return" });
  const voteId = crypto.randomUUID();
  await postAction({ kind: "vote", commentId: comment.targetId, vote: "up", version: 0 }, voteId);
  await postAction({ kind: "delete", commentId: comment.targetId });
  const suffix = voteQuery(voteId, comment.targetId, "up", 0, communityId, member.authorId);
  const snapshot = discussionTables(db);

  const readOrdinary = (hold: Fetcher) =>
    communityFetch(new Request(origin + path + suffix, { headers: { cookie: member.headers.cookie } }), envWith(hold), ports);
  const readNamed = (hold: Fetcher) =>
    communityFetch(new Request(origin + actionPrefix + "posts/" + postId + "/engagement" + suffix, {
      headers: { origin: namedOrigin, authorization: "Bearer " + namedToken },
    }), envWith(hold), namedPorts);

  assert.equal((await readOrdinary(absentHold)).status, 200);
  assert.equal((await readNamed(absentHold)).status, 200);

  async function expectHeld(pending: Promise<Response>, label: string) {
    const response = await pending;
    assert.equal(response.status, 503, label);
    assert.equal(response.headers.get("cache-control"), "no-store", label);
    assert.deepEqual(await response.json(), { error: "song_discussion_temporarily_unavailable" }, label);
  }

  // Comment discussion hold in karaoke_state withholds comment vote receipts.
  const discussionHold = "communityReturn:songComments:" + communityId + ":" + postId;
  db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").run(discussionHold);
  await expectHeld(readOrdinary(absentHold), "discussion-hold:ordinary");
  await expectHeld(readNamed(absentHold), "discussion-hold:named");
  db.prepare("DELETE FROM karaoke_state WHERE key=?").run(discussionHold);
  assert.equal((await readOrdinary(absentHold)).status, 200);

  // Durable UPGRADE_HOLD return evidence withholds comment vote receipts even after ordinary return releases.
  const returnId = "b".repeat(64);
  for (const work of HELD_WORK.filter(work => work !== "comments"))
    db.prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
      .run(`communityReturn:${returnId}:${work}`, JSON.stringify({ releasedAt: Date.now() }));
  const holdBody = { schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId };
  const modes: [string, Fetcher][] = [
    ["return-hold", { fetch: async (url: string) => url.endsWith("/" + RETURN_HOLD)
      ? Response.json(holdBody) : new Response(null, { status: 404 }) } as unknown as Fetcher],
    ["return-permit-only", { fetch: async (url: string) => url.endsWith("/web2-return.json")
      ? Response.json({ schema: "pirate.community-return/1" }) : new Response(null, { status: 404 }) } as unknown as Fetcher],
    ["corrupt-return-hold", { fetch: async () => Response.json({ bad: true }) } as unknown as Fetcher],
    ["unreadable-hold", { fetch: async () => { throw new Error("unreadable"); } } as unknown as Fetcher],
  ];
  for (const [label, hold] of modes) {
    await expectHeld(readOrdinary(hold), `${label}:ordinary`);
    await expectHeld(readNamed(hold), `${label}:named`);
  }
  assert.deepEqual(discussionTables(db), snapshot);
});
