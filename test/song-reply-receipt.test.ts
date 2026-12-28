import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const replyQuery = (
  requestId: string, parentId: string, bodyHash: string, communityId: string, authorId: string,
) => `?receipt=${requestId}&kind=comment&parentId=${parentId}&bodyHash=${bodyHash}` +
  `&communityId=${communityId}&authorId=${authorId}`;

const discussionTables = (db: DatabaseSync) => [
  "song_comments", "song_commands", "song_votes", "song_participants", "song_memberships",
].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

test("authenticated read-only reply receipt resolves after parent disappearance and restart without leaking text", async t => {
  const dir = await mkdtemp(join(tmpdir(), "song-reply-receipt-"));
  const dbPath = join(dir, "discussion.sqlite");
  let db = new DatabaseSync(dbPath);
  t.after(async () => {
    if (db.isOpen) db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { ports, config, origin, operator, member, reader, song, control } = await discussionSite(db);
  const { communityId } = config, { postId } = song;
  const path = "/api/posts/" + postId + "/engagement";
  const publicPath = "/api/public/posts/" + postId + "/engagement";
  const namedOrigin = "https://discussion.eth.limo";
  let allowNamedOrigin = true, rotatedController = false;
  const namedConfig = () => ({
    ...config,
    controller: rotatedController ? config.publisher : config.controller,
    configurationRevision: 2,
    app: { ...config.app, memberOrigins: allowNamedOrigin ? [namedOrigin] : ["https://other.eth.limo"] },
  });
  const namedPorts = {
    ...ports,
    configuration: async () => namedConfig(),
    freshConfiguration: async () => namedConfig(),
    settledConfiguration: async () => namedConfig(),
    publicReads: { ...ports.publicReads!, configurationHistory: async () => [config, namedConfig()] },
  };
  const namedScope = "named-member:" + hashJson([ports.deployment!.planId, namedConfig(), namedOrigin]);
  const namedToken = hashText("named-reply-receipt").slice(2);
  const memberWallet = "0x" + "6".repeat(40);
  const until = Date.now() + 300_000;
  db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
    .run(hashText(namedToken), communityId, namedScope, `until:${until}:${memberWallet}`, until);

  let DB = sqliteD1(db) as unknown as D1Database;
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
  const lookup = (actor: typeof member, suffix: string, targetPath = path) =>
    communityFetch(new Request(origin + targetPath + suffix, { headers: { cookie: actor.headers.cookie } }), baseEnv(), ports);
  const namedLookup = (suffix: string) =>
    communityFetch(new Request(origin + actionPrefix + "posts/" + postId + "/engagement" + suffix, {
      headers: { origin: namedOrigin, authorization: "Bearer " + namedToken },
    }), baseEnv(), namedPorts);

  const deletedParentSecret = "Author deleted parent secret";
  const removedParentSecret = "Operator removed parent secret";
  const blockedParentSecret = "Blocked author parent secret";
  const deletedParent = await write(operator, { kind: "comment", parentId: null, body: deletedParentSecret });
  const removedParent = await write(reader, { kind: "comment", parentId: null, body: removedParentSecret });
  const blockedParent = await write(reader, { kind: "comment", parentId: null, body: blockedParentSecret });

  const replyToDeletedText = "Surviving reply after deletion café 🎵";
  const replyToRemovedText = "Surviving reply after removal";
  const replyToBlockedText = "Surviving reply after block";
  const deletedReplyText = "Reply that was also deleted";
  const replyToDeletedReq = crypto.randomUUID();
  const replyToRemovedReq = crypto.randomUUID();
  const replyToBlockedReq = crypto.randomUUID();
  const deletedReplyReq = crypto.randomUUID();
  const rootCommentReq = crypto.randomUUID();

  const replyToDeleted = await write(member, {
    kind: "comment", parentId: deletedParent.targetId, body: replyToDeletedText,
  }, replyToDeletedReq);
  const replyToRemoved = await write(member, {
    kind: "comment", parentId: removedParent.targetId, body: replyToRemovedText,
  }, replyToRemovedReq);
  const replyToBlocked = await write(member, {
    kind: "comment", parentId: blockedParent.targetId, body: replyToBlockedText,
  }, replyToBlockedReq);
  const deletedReply = await write(member, {
    kind: "comment", parentId: deletedParent.targetId, body: deletedReplyText,
  }, deletedReplyReq);
  await write(member, { kind: "comment", parentId: null, body: "Root comment text" }, rootCommentReq);

  const voteOnReplyReq = crypto.randomUUID();
  await write(member, { kind: "vote", commentId: replyToDeleted.targetId, vote: "up", version: 0 }, voteOnReplyReq);
  const deleteOwnReplyReq = crypto.randomUUID();
  await write(member, { kind: "delete", commentId: deletedReply.targetId }, deleteOwnReplyReq);

  await write(operator, { kind: "delete", commentId: deletedParent.targetId });
  await write(operator, { kind: "remove", commentId: removedParent.targetId });
  db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").run(blockKey("reader"));

  // Simulate process/store restart: close SQLite and reopen from disk with fresh D1 handle and verifier.
  db.close();
  db = new DatabaseSync(dbPath);
  DB = sqliteD1(db) as unknown as D1Database;
  verify = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });

  const guestAfter = await communityFetch(new Request(origin + publicPath), baseEnv(), ports);
  assert.equal(guestAfter.status, 200);
  const guestJson = await guestAfter.json() as { comments: { id: string; parentId: string | null; body: string }[] };
  const guestRaw = JSON.stringify(guestJson);
  for (const secret of [deletedParentSecret, removedParentSecret, blockedParentSecret, deletedReplyText])
    assert.equal(guestRaw.includes(secret), false);
  for (const surviving of [replyToDeleted.targetId, replyToRemoved.targetId, replyToBlocked.targetId]) {
    const row = guestJson.comments.find(item => item.id === surviving);
    assert.ok(row, surviving);
    assert.equal(row.parentId, null);
  }

  const snapshot = discussionTables(db);
  const deletedSuffix = replyQuery(replyToDeletedReq, deletedParent.targetId, hashText(replyToDeletedText), communityId, member.authorId);
  const removedSuffix = replyQuery(replyToRemovedReq, removedParent.targetId, hashText(replyToRemovedText), communityId, member.authorId);
  const blockedSuffix = replyQuery(replyToBlockedReq, blockedParent.targetId, hashText(replyToBlockedText), communityId, member.authorId);
  const deletedOwnSuffix = replyQuery(deletedReplyReq, deletedParent.targetId, hashText(deletedReplyText), communityId, member.authorId);

  for (const [suffix, requestId, targetId, parentId, bodyText] of [
    [deletedSuffix, replyToDeletedReq, replyToDeleted.targetId, deletedParent.targetId, replyToDeletedText],
    [removedSuffix, replyToRemovedReq, replyToRemoved.targetId, removedParent.targetId, replyToRemovedText],
    [blockedSuffix, replyToBlockedReq, replyToBlocked.targetId, blockedParent.targetId, replyToBlockedText],
  ] as const) {
    const expected = {
      communityId, postId, authorId: member.authorId, kind: "comment", requestId, targetId,
      parentId, bodyHash: hashText(bodyText),
    };
    const response = await lookup(member, suffix);
    assert.equal(response.status, 200, suffix);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const raw = await response.text();
    for (const secret of [deletedParentSecret, removedParentSecret, blockedParentSecret, deletedReplyText, bodyText])
      assert.equal(raw.includes(secret), false);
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

  // A reply whose own body was deleted/removed returns {} without leaking text or moderation state.
  const deletedOwnResponse = await lookup(member, deletedOwnSuffix);
  assert.equal(deletedOwnResponse.status, 200);
  assert.deepEqual(await deletedOwnResponse.json(), {});

  // Reject public, unauthenticated, malformed, non-reply, extra-query and POST receipt requests.
  assert.equal((await communityFetch(new Request(origin + publicPath + deletedSuffix), baseEnv(), ports)).status, 400);
  assert.equal((await communityFetch(new Request(origin + path + deletedSuffix), baseEnv(), ports)).status, 401);
  assert.equal((await send(member, {
    kind: "comment", parentId: deletedParent.targetId, body: replyToDeletedText,
  }, replyToDeletedReq, deletedSuffix)).status, 400);
  for (const bad of [
    `?receipt=${rootCommentReq}&kind=comment&parentId=null&bodyHash=${hashText("Root comment text")}&communityId=${communityId}&authorId=${member.authorId}`,
    `?receipt=${replyToDeletedReq}&kind=comment&parentId=${postId}&bodyHash=${hashText(replyToDeletedText)}&communityId=${communityId}&authorId=${member.authorId}`,
    deletedSuffix.replace(hashText(replyToDeletedText), hashText(replyToDeletedText).toUpperCase()),
    deletedSuffix.replace(hashText(replyToDeletedText), "short"),
    deletedSuffix.replace("&bodyHash=" + hashText(replyToDeletedText), ""),
    deletedSuffix + "&view=vote",
  ]) {
    assert.equal(memberAction(actionPrefix + "posts/" + postId + "/engagement" + bad, "GET",
      new Headers({ authorization: "Bearer " + namedToken })), undefined, bad);
    assert.equal((await lookup(member, bad)).status, 400, bad);
  }

  // Enforce author, community, post, parent, bodyHash and command-kind isolation without mutating.
  assert.equal((await lookup(operator, deletedSuffix)).status, 403);
  assert.equal((await lookup(member, deletedSuffix.replace(communityId, hashText("other-community")))).status, 409);
  for (const [actor, suffix, targetPath] of [
    [operator, replyQuery(replyToDeletedReq, deletedParent.targetId, hashText(replyToDeletedText), communityId, operator.authorId), path],
    [member, replyQuery(replyToDeletedReq, deletedParent.targetId, hashText("Different text"), communityId, member.authorId), path],
    [member, replyQuery(replyToDeletedReq, removedParent.targetId, hashText(replyToDeletedText), communityId, member.authorId), path],
    [member, deletedSuffix, "/api/posts/" + control.postId + "/engagement"],
    [member, replyQuery(rootCommentReq, deletedParent.targetId, hashText("Root comment text"), communityId, member.authorId), path],
    [member, replyQuery(voteOnReplyReq, deletedParent.targetId, hashText(replyToDeletedText), communityId, member.authorId), path],
    [member, replyQuery(deleteOwnReplyReq, deletedParent.targetId, hashText(deletedReplyText), communityId, member.authorId), path],
    [member, replyQuery(crypto.randomUUID(), deletedParent.targetId, hashText(replyToDeletedText), communityId, member.authorId), path],
  ] as const) {
    const miss = await lookup(actor, suffix, targetPath);
    assert.equal(miss.status, 200);
    assert.deepEqual(await miss.json(), {});
  }

  // Enforce fresh authority: blocked author, unverified, expired grant, session expiry and named origin drift.
  db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").run(blockKey("member"));
  assert.equal((await lookup(member, deletedSuffix)).status, 403);
  db.prepare("DELETE FROM karaoke_state WHERE key=?").run(blockKey("member"));

  const originalVerify = verify;
  verify = async () => null;
  assert.equal((await lookup(member, deletedSuffix)).status, 403);
  verify = async scope => ({ ...scope, subject: scope.accountId, expiresAt: 0 });
  assert.equal((await lookup(member, deletedSuffix)).status, 503);

  const expiringToken = hashText("expiring-reply-receipt").slice(2);
  db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
    .run(hashText(expiringToken), communityId, origin, member.headers["x-csrf-token"], Date.now() + 300_000);
  verify = async (scope, signal) => {
    db.prepare("UPDATE community_sessions SET expires_at=0 WHERE session_hash=?").run(hashText(expiringToken));
    return originalVerify(scope, signal);
  };
  assert.equal((await communityFetch(new Request(origin + path + deletedSuffix, {
    headers: { cookie: "__Host-community_session=" + expiringToken },
  }), baseEnv(), ports)).status, 401);

  verify = async (scope, signal) => {
    allowNamedOrigin = false;
    return originalVerify(scope, signal);
  };
  const droppedOrigin = await namedLookup(deletedSuffix);
  assert.equal(droppedOrigin.status, 403);
  allowNamedOrigin = true;
  verify = async (scope, signal) => {
    rotatedController = true;
    return originalVerify(scope, signal);
  };
  const rotated = await namedLookup(deletedSuffix);
  assert.equal(rotated.status, 409);
  rotatedController = false;
  verify = originalVerify;

  assert.deepEqual(discussionTables(db), snapshot);

  // Withdrawing the song hides its reply receipts with 404.
  db.prepare("UPDATE public_post_revisions SET quarantined=1 WHERE post_id=?").run(postId);
  assert.equal((await lookup(member, deletedSuffix)).status, 404);
  assert.deepEqual(discussionTables(db), snapshot);
});

test("return holds gate reply receipts across discussion hold and durable UPGRADE_HOLD", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => { if (db.isOpen) db.close(); });
  const { ports, config, origin, operator, member, song } = await discussionSite(db);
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
  const namedToken = hashText("named-return-reply-receipt").slice(2);
  const until = Date.now() + 300_000;
  db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
    .run(hashText(namedToken), communityId, namedScope, `until:${until}:${"0x" + "6".repeat(40)}`, until);

  const DB = sqliteD1(db) as unknown as D1Database;
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  const absentHold = { fetch: async () => new Response(null, { status: 404 }) } as unknown as Fetcher;
  const envWith = (upgradeHold: Fetcher) => ({
    DB, COMMUNITY_NAME: "Discussion", SONG_ENGAGEMENT: verify, UPGRADE_HOLD: upgradeHold,
  }) as CommunityEnv;
  const postAction = async (actor: typeof member, action: object, requestId = crypto.randomUUID()) => {
    const response = await communityFetch(new Request(origin + path, {
      method: "POST", headers: actor.headers,
      body: JSON.stringify({ communityId, authorId: actor.authorId, requestId, ...action }),
    }), envWith(absentHold), ports);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { requestId: string; targetId: string };
  };

  const parent = await postAction(operator, { kind: "comment", parentId: null, body: "Parent held after return" });
  const replyId = crypto.randomUUID();
  const replyText = "Reply held after return";
  await postAction(member, { kind: "comment", parentId: parent.targetId, body: replyText }, replyId);
  await postAction(operator, { kind: "delete", commentId: parent.targetId });
  const suffix = replyQuery(replyId, parent.targetId, hashText(replyText), communityId, member.authorId);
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

  const discussionHold = "communityReturn:songComments:" + communityId + ":" + postId;
  db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").run(discussionHold);
  await expectHeld(readOrdinary(absentHold), "discussion-hold:ordinary");
  await expectHeld(readNamed(absentHold), "discussion-hold:named");
  db.prepare("DELETE FROM karaoke_state WHERE key=?").run(discussionHold);
  assert.equal((await readOrdinary(absentHold)).status, 200);

  const returnId = "d".repeat(64);
  for (const work of HELD_WORK.filter(work => work !== "comments"))
    db.prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
      .run(`communityReturn:${returnId}:${work}`, JSON.stringify({ releasedAt: Date.now() }));
  const holdBody = { schema: "pirate.community-return-hold/1", copySha256: "e".repeat(64), returnId };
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
